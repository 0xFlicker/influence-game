import { storeFields } from "../services/payload-storage.js";
import { beforeEach, expect, test } from "bun:test";
import { buildFormalSpeechCorrelationKey, GameState, Phase, type CanonicalGameEvent, type GameTurnIntentV1 } from "@influence/engine";
import { planVisualScene } from "@influence/engine/visual-scene-plan";
import { and, eq, gt } from "drizzle-orm";
import sharp from "sharp";
import { schema, type DrizzleDB } from "../db/index.js";
import { buildInfluenceProductionSourceSnapshot, decodeInfluenceProductionSnapshot, readInfluenceProductionSource } from "../services/influence-production-source.js";
import { appendGameEvents, hashCanonicalEvent } from "../services/game-events.js";
import { createInitialGameExecutionStateV1, initializeGameExecutionAuthority } from "../services/game-turn-commit.js";
import { initialGameTranscriptStateValues } from "../services/transcript-capture.js";
import { acceptVisualScene, prepareVisualScene, storeVisualArtifact } from "../services/visual-scene-store.js";
import { readViewerMedia } from "../services/visual-media-viewer.js";
import { createCanonicalEventFixture, createResolvedRoundCanonicalEventFixture, insertGame, insertOwner, withJuryWinner, withRetrospective, insertRetrospectiveTranscriptFixture } from "./durable-run-test-utils.js";
import { setupTestDB } from "./test-utils.js";
import { createVisualRoutes } from "../routes/visual.js";
import { sha256StableJson } from "../services/stable-hash.js";
import { deleteAccount } from "../services/account-deletion.js";
import { readAudioSource } from "../services/audio-source.js";
import { readGamePresentation } from "../services/game-presentation.js";
import { createGameRoutes } from "../routes/games.js";

let db: DrizzleDB;
beforeEach(async () => { db = await setupTestDB(); });

test("account deletion preserves accepted Influence source, dialogue, and frozen character identity", async () => {
  const { gameId } = await fixture();
  await db.insert(schema.users).values({ id: "character-owner", displayName: "Former owner" });
  await db.insert(schema.agentProfiles).values({ id: "owned-character", userId: "character-owner", name: "Current Atlas", personality: "Patient" });
  await db.update(schema.gamePlayers).set({ userId: "character-owner", agentProfileId: "owned-character" }).where(eq(schema.gamePlayers.id, "atlas"));
  const before = await buildInfluenceProductionSourceSnapshot(db, gameId);
  await deleteAccount(db, "character-owner");
  const after = await buildInfluenceProductionSourceSnapshot(db, gameId, { snapshot: before.snapshot });
  expect(after.snapshot).toEqual(before.snapshot);
  expect(after.frames).toEqual(before.frames);
  expect(after.messages).toEqual(before.messages);
  expect(after.catalog).toEqual(before.catalog);
  expect(after.visual).toEqual(before.visual);
  expect(after.game).toEqual(before.game);
});

test("current builds retain alliance presentation and pinned v6–v8 source identities", async () => {
  const { gameId, events } = await fixture();
  await db.insert(schema.transcripts).values({ gameId, round: 1, phase: Phase.FORMAT_MINGLE, scope: "huddle", text: "Our promises still matter.",
    timestamp: Date.now(), entrySequence: 1, firstDurableEventSequence: events[5]!.sequence, speakerPlayerId: "atlas", fromPlayerId: "atlas",
    audiencePlayerIds: ["atlas", "echo"], toPlayerIds: '["echo"]', captureVersion: 1, dialogueKind: "huddle_speech",
    safeContext: { version: 1, allianceId: "ae", allianceName: "Night Shift", sessionId: "meeting-ae", sessionAudiencePlayerIds: ["atlas", "echo"] } });
  const current = await buildInfluenceProductionSourceSnapshot(db, gameId);
  expect(current.snapshot.projectionVersion).toBe(11);
  expect(current.messages.find(row => row.entrySequence === 1)?.allianceSession?.allianceName).toBe("Night Shift");
  expect(current.catalog.moments.every(moment => moment.chapter !== undefined)).toBe(true);
  const legacyCatalog = { ...current.catalog, moments: current.catalog.moments.map(({ chapter: _chapter, ...moment }) => { void _chapter; return moment; }) };
  const { gameKind, audience, throughEventSequence, throughTurnSequence, transcriptPrefix, acceptedCutoff } = current.snapshot;
  for (const projectionVersion of [6, 7, 8] as const) {
  const acceptedBoundary = { gameId, gameKind, audience, projectionVersion, throughEventSequence, throughTurnSequence, transcriptPrefix, acceptedCutoff };
  const messages = projectionVersion >= 8 ? current.messages : current.messages.map(({ allianceSession: _session, allianceIntroduction: _intro, ...row }) => { void _session; void _intro; return row; });
  const acceptedSourceHash = sha256StableJson({ acceptedBoundary, game: { ...current.game, status: undefined }, messages, frames: current.frames, acceptedThoughts: current.acceptedThoughts, catalog: legacyCatalog });
  const { fullBodies: _bodies, fullBodyHeads: _heads, ...mediaFacts } = current.snapshot.mediaReferences;
  const { fullBodies: _images, fullBodyHeads: _imageHeads, ...visualFacts } = current.visual;
  void _bodies; void _heads; void _images; void _imageHeads;
  const boundary = { ...acceptedBoundary, acceptedSourceHash, publicationCutoff: current.snapshot.publicationCutoff, mediaReferences: current.snapshot.mediaReferences };
  const snapshot = { ...boundary, sourceHash: sha256StableJson({ boundary: { ...boundary, mediaReferences: mediaFacts }, visual: visualFacts }) };
  const frozen = await buildInfluenceProductionSourceSnapshot(db, gameId, { snapshot });
  expect(frozen.snapshot).toEqual(snapshot);
  expect(frozen.messages.some(row => "allianceSession" in row || "allianceIntroduction" in row)).toBe(projectionVersion >= 8);
  expect(frozen.catalog.moments.every(moment => moment.chapter === undefined)).toBe(true);
  expect(frozen.catalog.moments.map(moment => moment.id)).toEqual(current.catalog.moments.map(moment => moment.id));
  }
});

test("public formal captions and synthesis use the exact canonical speech while pinned v9 source still opens", async () => {
  const gameId = await insertGame(db, { id: "formal-speech", status: "completed" });
  await db.update(schema.games).set({ gameKernel: "format" }).where(eq(schema.games.id, gameId));
  const roster = [{ id: "kat", name: "Kat Voss" }, { id: "milo", name: "Milo Ledger" }, { id: "vera", name: "Vera Calder" }];
  await db.insert(schema.gamePlayers).values(roster.map(player => ({ id: player.id, gameId, persona: JSON.stringify(player), agentConfig: "{}" })));
  const game = new GameState(roster, { gameId });
  game.startRound();
  const lines = [
    { phase: Phase.ACCUSATION, kind: "accusation", actorId: "kat", targetId: "milo", prefix: "[ACCUSES Milo Ledger]", text: "Milo, people kept turning to you." },
    { phase: Phase.DEFENSE, kind: "defense", actorId: "milo", targetId: "kat", prefix: "[DEFENSE]", text: "Everyone saw my vote." },
    { phase: Phase.JURY_QUESTIONS, kind: "jury_question", actorId: "vera", targetId: "kat", prefix: "[QUESTION to Kat Voss]", text: "Why did you vote for Milo?" },
    { phase: Phase.JURY_QUESTIONS, kind: "jury_answer", actorId: "kat", targetId: "vera", prefix: "[ANSWER to Vera Calder]", text: "My notes say [Round 3]. I stood by that vote." },
  ] as const;
  for (const [index, line] of lines.entries()) {
    const usesCorrelation = line.kind === "defense" || line.kind === "jury_question";
    const correlationKey = buildFormalSpeechCorrelationKey({ kind: line.kind, playerId: line.actorId, round: 1, phase: line.phase,
      ...(line.kind === "accusation" ? { targetId: line.targetId } : { counterpartId: line.targetId }) });
    const input = { playerId: line.actorId, phase: line.phase, text: line.text, provenance: "agent" as const,
      sourcePointers: usesCorrelation ? [] : [{ kind: "transcript_entry" as const, sequence: index + 1, actorId: line.actorId }] };
    const event = line.kind === "jury_question" || line.kind === "jury_answer"
      ? game.recordJudgmentSpeech({ ...input, speechKind: line.kind, addresseeId: line.targetId })
      : game.recordEndgameSpeech({ ...input, speechKind: line.kind, correlationKey,
        ...(line.kind === "accusation" ? { targetId: line.targetId } : { counterpartId: line.targetId }) });
    await dialogue(gameId, index + 1, { phase: line.phase, speakerPlayerId: line.actorId, fromPlayerId: line.actorId,
      ...(usesCorrelation && { safeContext: { version: 1, formalSpeechCorrelationKey: correlationKey } }),
      entrySequence: index + 1, firstDurableEventSequence: event.sequence, text: `${line.prefix} ${line.text}`, thinking: null });
  }
  await dialogue(gameId, 5, { phase: Phase.DEFENSE, entrySequence: 5, fromPlayerId: "kat", text: "[DEFENSE] An older unlinked transcript." });
  await appendGameEvents(db, { gameId, ownerEpoch: await insertOwner(db, gameId), events: game.getCanonicalEvents() });
  const current = await buildInfluenceProductionSourceSnapshot(db, gameId);
  const expected = lines.map(line => ({ kind: line.kind, text: line.text, ...(line.kind !== "defense" && { targetId: line.targetId }) }));
  expect(current.messages.map(row => row.formalSpeech)).toEqual([...expected, undefined]);
  expect((await readGamePresentation(db, gameId))?.messages.map(row => row.entry.formalSpeech)).toEqual([...expected, undefined]);
  const response = await createGameRoutes(db).request(`/api/games/${gameId}/transcript`);
  expect(response.status).toBe(200);
  expect((await response.json() as { formalSpeech?: unknown }[]).map(row => row.formalSpeech)).toEqual([...expected, undefined]);
  const audio = await readAudioSource(db, gameId);
  expect(audio.lines.filter(line => line.formalSpeechText).map(line => line.synthesisText)).toEqual(lines.map(line => line.text));

  const { acceptedSourceHash: _accepted, sourceHash: _source, publicationCutoff, mediaReferences, ...acceptedBoundary } = current.snapshot;
  const messages = current.messages.map(({ formalSpeech: _formal, ...row }) => row);
  const legacyCatalog = { ...current.catalog, moments: current.catalog.moments.map(({ chapter: _chapter, ...moment }) => { void _chapter; return moment; }) };
  const boundary = { ...acceptedBoundary, projectionVersion: 9 as const,
    acceptedSourceHash: sha256StableJson({ acceptedBoundary: { ...acceptedBoundary, projectionVersion: 9 },
      game: { ...current.game, status: undefined }, messages, frames: current.frames, acceptedThoughts: current.acceptedThoughts, catalog: legacyCatalog }),
    publicationCutoff, mediaReferences };
  const { fullBodies: _bodies, fullBodyHeads: _heads, ...mediaFacts } = mediaReferences;
  const { fullBodies: _images, fullBodyHeads: _imageHeads, ...visualFacts } = current.visual;
  const pinned = await buildInfluenceProductionSourceSnapshot(db, gameId, { snapshot: { ...boundary,
    sourceHash: sha256StableJson({ boundary: { ...boundary, mediaReferences: mediaFacts }, visual: visualFacts }) } });
  expect(pinned.messages).toEqual(messages);
  expect(pinned.catalog).toEqual(legacyCatalog);
});
async function fixture(id = "production-influence", resolved = true, duplicatePointer = false) {
  const gameId = await insertGame(db, { id, slug: id, status: "completed", config: { visualMode: true, privateConfig: "CONFIG_SENTINEL" } });
  await db.insert(schema.gamePlayers).values(["atlas", "echo", "mira", "nyx"].map(id => ({ id, gameId,
    persona: JSON.stringify({ name: id === "atlas" ? "Atlas" : id, personality: "Frozen character", avatarUrl: `/avatars/${id}.png` }), agentConfig: "{}" })));
  const ownerEpoch = await insertOwner(db, gameId);
  const events = withRetrospective(withJuryWinner(resolved ? createResolvedRoundCanonicalEventFixture(gameId) : createCanonicalEventFixture(gameId), "mira"), 1000);
  const statements = events.filter(event => event.type === "retrospective.statement_recorded");
  const altered = duplicatePointer ? events.map(event => event === statements[0] ? {...event,sourcePointers:[...event.sourcePointers,
    {...statements[1]!.sourcePointers[0]!,actorId:statements[0]!.payload.actorId}]} : event === statements[1] ? {...event,sourcePointers:[]} : event) : events;
  await appendGameEvents(db, { gameId, ownerEpoch, events:altered });
  await insertRetrospectiveTranscriptFixture(db, events);
  return { gameId, events, ownerEpoch };
}
async function dialogue(gameId: string, number: number, extra: Partial<typeof schema.transcripts.$inferInsert> = {}) {
  const [row] = await db.insert(schema.transcripts).values({ gameId, round: 1, phase: Phase.LOBBY, scope: "public", fromPlayerId: "atlas",
    text: `Speech ${number}`, thinking: number === 1 ? "Independent thought" : null, timestamp: number, ...extra }).returning();
  return row!;
}
async function asset(gameId: string, color = "#223344") {
  return storeVisualArtifact(db, gameId, await sharp({ create: { width: 64, height: 64, channels: 3, background: color } }).png().toBuffer());
}
async function scene(gameId: string, image: string) {
  const row = await prepareVisualScene(db, { gameId, boundarySequence: 0, plan: planVisualScene({ roomId: "lobby", backgroundArtifactId: image,
    cast: [{ id: "atlas", name: "Atlas", referenceArtifactId: image, performanceInstructions: "Frozen" }] }) });
  return acceptVisualScene(db, { sceneId: row.id, planHash: row.planHash, imageArtifactId: image, anchors: [], verifiedParticipantIds: ["atlas"] });
}

test("exports the frozen revote version without changing unversioned source documents", async () => {
  const { gameId } = await fixture();
  const legacy = await readInfluenceProductionSource(db, gameId);
  expect(legacy.game).not.toHaveProperty("empowerRevoteVersion");
  for (const version of [1, 2] as const) {
    await db.update(schema.games).set({ config: JSON.stringify({ visualMode: true, empowerRevoteVersion: version }) }).where(eq(schema.games.id, gameId));
    const source = await readInfluenceProductionSource(db, gameId);
    expect(source.game.empowerRevoteVersion).toBe(version);
    expect(source.snapshot.acceptedSourceHash).not.toBe(legacy.snapshot.acceptedSourceHash);
  }
});

test("complete retrospective catalog requires exact captured canonical speech and rejects substitution or absence", async () => {
  const {gameId, events} = await fixture();
  const source = await readInfluenceProductionSource(db, gameId), retrospective = source.catalog.moments.filter(moment => moment.purpose === "retrospective");
  expect(retrospective).toHaveLength(4);
  expect(retrospective.map(moment => moment.actorId)).toEqual(events.flatMap(event => event.type === "retrospective.statement_recorded" ? [event.payload.actorId] : []));
  expect(retrospective.every(moment => moment.kind === "speech" && moment.source.kind === "influence-transcript")).toBeTrue();
  const speech = source.messages.find(message => message.retrospectiveSource)!;
  await db.update(schema.transcripts).set({text: "Substituted text"}).where(eq(schema.transcripts.id, speech.id));
  await expect(readInfluenceProductionSource(db, gameId)).rejects.toThrow("canonical speech");
  await db.delete(schema.transcripts).where(eq(schema.transcripts.id, speech.id));
  await expect(readInfluenceProductionSource(db, gameId)).rejects.toThrow("missing its captured dialogue");
});

test("a completed Influence game that entered a retrospective still requires its completion proof", async () => {
  const { gameId, events } = await fixture();
  const started = events.find(event => event.type === "game.phase_entered" && event.payload.phase === Phase.RETROSPECTIVE)!;
  await db.delete(schema.gameEvents).where(and(eq(schema.gameEvents.gameId, gameId), gt(schema.gameEvents.sequence, started.sequence)));
  await expect(readInfluenceProductionSource(db, gameId)).rejects.toThrow("retrospective completion proof");
});

test("two dialogue pointers for one statement cannot conceal another statement's missing captured dialogue",async () => {
  const {gameId,events} = await fixture("duplicate-retrospective-pointer",true,true);
  const first = events.find(event => event.type === "retrospective.statement_recorded")!;
  if (first.type !== "retrospective.statement_recorded") throw new Error("Missing fixture statement");
  await db.update(schema.transcripts).set({fromPlayerId:first.payload.actorId,speakerPlayerId:first.payload.actorId,
    text:first.payload.speech,firstDurableEventSequence:first.sequence}).where(eq(schema.transcripts.entrySequence,1001));
  await expect(readInfluenceProductionSource(db,gameId)).rejects.toThrow("captured dialogue");
});

test("bounded source and moment pages share one accepted snapshot and independent thought identity", async () => {
  const { gameId, events } = await fixture();
  const firstRow = await dialogue(gameId, 1);
  await dialogue(gameId, 2); await dialogue(gameId, 3); await dialogue(gameId, 4);
  const first = await readInfluenceProductionSource(db, gameId, { limit: 2 });
  expect(first.frames).toHaveLength(2); expect(first.messages).toHaveLength(2); expect(first.catalog.moments.length).toBeLessThanOrEqual(2);
  expect(first.snapshot.throughEventSequence).toBe(events.at(-1)!.sequence);
  expect(first.nextSequence).toBe(2); expect(first.nextMessageOffset).toBe(2);
  const second = await readInfluenceProductionSource(db, gameId, { limit: 2, snapshot: first.snapshot, afterSequence: first.nextSequence!, offset: first.nextMessageOffset!, catalogOffset: first.nextCatalogOffset! });
  expect(second.snapshot).toEqual(first.snapshot); expect(second.messages.map(row => row.text)).toEqual(["Speech 3", "Speech 4"]);
  expect(second.frames.map(row => row.sequence)).toEqual([3, 4]);
  const full = await db.transaction(tx => buildInfluenceProductionSourceSnapshot(tx, gameId, { snapshot: first.snapshot }), { isolationLevel: "repeatable read", accessMode: "read only" });
  const responseMoments = full.catalog.moments.filter(moment => moment.source.kind === "influence-transcript" && moment.source.transcriptId === String(firstRow.id));
  expect(responseMoments.map(moment => moment.kind)).toEqual(["thinking", "speech"]);
  expect(responseMoments[0]!.id).not.toBe(responseMoments[1]!.id);
  await expect(readInfluenceProductionSource(db, gameId, { limit: 257 })).rejects.toThrow("1 to 256");
  await expect(readInfluenceProductionSource(db, gameId, { offset: -1 })).rejects.toThrow("page position");
});

test("late transcript/evidence and copy edits cannot advance or invalidate the pinned accepted source", async () => {
  const { gameId, events } = await fixture();
  await dialogue(gameId, 1);
  await db.insert(schema.gameEpisodePresentations).values({ gameId, title: "Original copy", status: "ready" });
  const first = await readInfluenceProductionSource(db, gameId);
  await dialogue(gameId, 2, { text: "LATE_SPEECH" });
  await db.insert(schema.gameCognitiveArtifacts).values(await storeFields({ id: "late", gameId, eventSequence: events[0]!.sequence, actorRole: "player", actorPlayerId: "atlas",
    artifactType: "thinking", action: "intro", payload: { thinking: "LATE_THOUGHT" }, payloadByteLength: 32, createdAt: new Date(Date.parse(first.snapshot.acceptedCutoff) + 1).toISOString() }, {"payload":"json-gzip"}));
  await db.update(schema.gameEpisodePresentations).set({ title: "Updated copy" }).where(eq(schema.gameEpisodePresentations.gameId, gameId));
  const pinned = await readInfluenceProductionSource(db, gameId, { snapshot: first.snapshot });
  expect(pinned.snapshot).toEqual(first.snapshot); expect(pinned.title).toBe("Updated copy");
  expect(JSON.stringify(pinned)).not.toContain("LATE_SPEECH"); expect(JSON.stringify(pinned)).not.toContain("LATE_THOUGHT");
  const refreshed = await readInfluenceProductionSource(db, gameId, { snapshot: first.snapshot, refreshVisuals: true });
  expect(refreshed.snapshot.acceptedSourceHash).toBe(first.snapshot.acceptedSourceHash);
  expect(refreshed.snapshot.transcriptPrefix).toEqual(first.snapshot.transcriptPrefix); expect(refreshed.snapshot.throughEventSequence).toBe(first.snapshot.throughEventSequence);
  expect(JSON.stringify(refreshed)).not.toContain("LATE_SPEECH"); expect(JSON.stringify(refreshed)).not.toContain("LATE_THOUGHT");
});

test("source allowlists accepted thinking and omits raw reasoning, scratch transcript and configuration", async () => {
  const { gameId, events, ownerEpoch } = await fixture();
  await dialogue(gameId, 1);
  const execution = createInitialGameExecutionStateV1({ gameId, ownerEpoch, xstateSnapshot: { value: "lobby" }, cursor: { version: 1, kind: "phase_enter", actor: "lobby" } });
  const intent: GameTurnIntentV1 = { version: 1, gameId, turnId: "uncommitted", turnSequence: 1, seed: "fixture", baseHeads: execution.heads,
    branch: { version: 1, kind: "engine", action: "round_start" }, actorIds: [], targetIds: [], handles: [], participantIds: [], providerSubcalls: [] };
  await db.insert(schema.gameTurns).values(await storeFields({ id: intent.turnId, gameId, turnSequence: 1, plannedOwnerEpoch: ownerEpoch,
    baseEventSequence: 0, baseDialogueSequence: 0, basePublicationSequence: 0, intent, intentHash: `sha256:${"a".repeat(64)}`, status: "planned" }, {"intent":"json-gzip","commitResult":"json-gzip"}));
  await dialogue(gameId, 2, { gameTurnId: "uncommitted", gameTurnTranscriptOrdinal: 1, text: "SCRATCH_SPEECH" });
  await db.insert(schema.gameCognitiveArtifacts).values(await storeFields([
    { id: "accepted", gameId, eventSequence: events[0]!.sequence, actorRole: "player", actorPlayerId: "atlas", artifactType: "thinking", action: "intro",
      payload: { thinking: "Accepted extra thought", reasoningContext: "NATIVE_CONTEXT", providerRequest: "RAW_REQUEST" }, payloadByteLength: 100, createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "pending", gameId, eventSequence: null, actorRole: "player", actorPlayerId: "atlas", artifactType: "thinking", action: "pending", payload: { thinking: "PENDING_THOUGHT" }, payloadByteLength: 50 },
    { id: "native", gameId, eventSequence: events[0]!.sequence, actorRole: "player", actorPlayerId: "atlas", artifactType: "reasoning", action: "intro", payload: { reasoningContext: "RAW_REASONING" }, payloadByteLength: 50 },
  ], {"payload":"json-gzip"}));
  const source = await readInfluenceProductionSource(db, gameId);
  expect(source.acceptedThoughts.map(thought => thought.thinking)).toEqual(["Accepted extra thought"]);
  expect(source.catalog.moments.some(moment => moment.source.kind === "influence-event" && moment.kind === "thinking" && moment.defaultIncluded === false)).toBe(true);
  const json = JSON.stringify(source);
  for (const text of ["NATIVE_CONTEXT", "RAW_REQUEST", "PENDING_THOUGHT", "RAW_REASONING", "SCRATCH_SPEECH", "CONFIG_SENTINEL", "currentAgent\":{"]) expect(json).not.toContain(text);
});

test("exact decision provenance attaches accepted thinking to a speech sibling without event duplication", async () => {
  const { gameId, events } = await fixture();
  const row = await dialogue(gameId, 1, { thinking: null, entrySequence: 1, speakerPlayerId: "atlas", audiencePlayerIds: [], captureVersion: 1,
    firstDurableEventSequence: events[0]!.sequence, safeContext: { version: 1, decisionId: "accepted-response" } });
  await db.insert(schema.gameCognitiveArtifacts).values(await storeFields({ id: "accepted-response-thought", gameId, eventSequence: events[0]!.sequence, decisionId: "accepted-response",
    actorRole: "player", actorPlayerId: "atlas", artifactType: "thinking", action: "intro", payload: { thinking: "Exactly accepted" }, payloadByteLength: 50, createdAt: "2026-01-01T00:00:00.000Z" }, {"payload":"json-gzip"}));
  const source = await readInfluenceProductionSource(db, gameId);
  expect(source.messages[0]!.thinking).toBe("Exactly accepted"); expect(source.acceptedThoughts).toEqual([]);
  expect(source.catalog.moments.filter(moment => moment.source.kind === "influence-transcript" && moment.source.transcriptId === String(row.id)).map(moment => moment.kind)).toEqual(["thinking", "speech"]);
  await db.update(schema.gameCognitiveArtifacts).set({ actorPlayerId: "echo" }).where(eq(schema.gameCognitiveArtifacts.id, "accepted-response-thought"));
  await expect(readInfluenceProductionSource(db, gameId)).rejects.toThrow("inconsistent actor provenance");
});

test("unrevealed accepted sealed-ballot thinking never enters source pages", async () => {
  const { gameId, events } = await fixture("sealed-influence", false);
  const vote = events.find(event => event.type === "vote.cast")!;
  await db.insert(schema.gameCognitiveArtifacts).values(await storeFields({ id: "sealed-thought", gameId, eventSequence: vote.sequence, actorRole: "player", actorPlayerId: "atlas",
    artifactType: "thinking", action: "vote", payload: { thinking: "SEALED_THOUGHT" }, payloadByteLength: 30, createdAt: "2026-01-01T00:00:00.000Z" }, {"payload":"json-gzip"}));
  const source = await readInfluenceProductionSource(db, gameId);
  expect(source.acceptedThoughts).toEqual([]); expect(JSON.stringify(source)).not.toContain("SEALED_THOUGHT");
});

test("saved cast art updates without refresh while scene publication stays pinned", async () => {
  const { gameId } = await fixture(); await dialogue(gameId, 1);
  const first = await readInfluenceProductionSource(db, gameId);
  expect(first.visual.scenes).toEqual([]); expect(first.visual.fullBodies).toEqual({});
  const image = await asset(gameId), savedScene = await scene(gameId, image);
  await db.insert(schema.visualGameAssets).values({ gameId, profiles: [], cast: [{ id: "atlas", name: "Atlas", referenceArtifactId: image, portraitFallback: false, performanceInstructions: "Frozen" }], portraits: { atlas: image } });
  const pinned = await readInfluenceProductionSource(db, gameId, { snapshot: first.snapshot });
  expect(pinned.snapshot.acceptedSourceHash).toBe(first.snapshot.acceptedSourceHash); expect(pinned.visual.scenes).toEqual([]); expect(pinned.visual.fullBodies.atlas).toEndWith(image); expect(pinned.visual.portraits).toEqual({});
  const refreshed = await readInfluenceProductionSource(db, gameId, { snapshot: first.snapshot, refreshVisuals: true });
  expect(refreshed.snapshot.acceptedSourceHash).toBe(first.snapshot.acceptedSourceHash);
  expect(refreshed.visual.scenes.map(row => row.id)).toEqual([savedScene.id]);
  expect(refreshed.visual.fullBodies.atlas).toEndWith(image); expect(refreshed.visual.portraits.atlas).toEndWith(image);
  expect((await readInfluenceProductionSource(db, gameId, { snapshot: refreshed.snapshot })).snapshot).toEqual(refreshed.snapshot);
});

test("public and producer readers keep hidden-game media permission boundaries separate", async () => {
  const { gameId } = await fixture(); await dialogue(gameId, 1);
  const image = await asset(gameId); await scene(gameId, image);
  await db.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(eq(schema.games.id, gameId));
  expect((await readViewerMedia(db, gameId)).scenes).toEqual([]);
  const source = await readInfluenceProductionSource(db, gameId);
  expect(source.visual.scenes).toHaveLength(1); expect(source.visual.scenes[0]!.imageUrl).toContain("/api/admin/production/games/");
  const serialized = JSON.stringify(source);
  for (const secret of ["performanceInstructions", "backgroundArtifactId", "image\":", "agentConfig", "privateConfig"]) expect(serialized).not.toContain(secret);
});

test("visual publications pin exact original or numbered versions without automatic adoption", async () => {
  const { gameId } = await fixture(); await dialogue(gameId, 1);
  const image = await asset(gameId), saved = await scene(gameId, image);
  const first = await readInfluenceProductionSource(db, gameId);
  const changed = await asset(gameId, "#887766"), publishedAt = new Date().toISOString();
  await db.insert(schema.visualMediaVersions).values({ id: "fixed-version", gameId, sceneId: saved.id, version: 1, plan: saved.plan,
    imageArtifactId: changed, annotatedArtifactId: changed, localization: { count: 1, verifiedParticipantIds: ["atlas"], anchors: [] }, verificationVersion: "fixture", createdAt: publishedAt });
  await db.insert(schema.visualMediaPublications).values({ id: "fixed-publication", gameId, sceneId: saved.id, versionId: "fixed-version", revision: 1, operatorId: "fixture", createdAt: publishedAt });
  const pinned = await readInfluenceProductionSource(db, gameId, { snapshot: first.snapshot });
  expect(pinned.visual.scenes[0]!.imageUrl).toEndWith(image); expect(pinned.visual.scenes[0]!.publicationRevision).toBe(0); expect(pinned.snapshot).toEqual(first.snapshot);
  const refreshed = await readInfluenceProductionSource(db, gameId, { snapshot: first.snapshot, refreshVisuals: true });
  expect(refreshed.visual.scenes[0]).toMatchObject({ mediaVersionId: "fixed-version", publicationRevision: 1 }); expect(refreshed.visual.scenes[0]!.imageUrl).toEndWith(changed);
  expect(refreshed.snapshot.sourceHash).not.toBe(first.snapshot.sourceHash);
});

test("validated visual pause freezes the accepted turn and excludes pending work", async () => {
  const gameId = await insertGame(db, { id: "paused", status: "in_progress" });
  const ownerEpoch = await insertOwner(db, gameId);
  await db.insert(schema.gameTranscriptStates).values(initialGameTranscriptStateValues(gameId));
  await initializeGameExecutionAuthority(db, createInitialGameExecutionStateV1({ gameId, ownerEpoch, xstateSnapshot: { value: "lobby" }, cursor: { version: 1, kind: "phase_enter", actor: "lobby" } }));
  await db.update(schema.games).set({ status: "suspended", config: JSON.stringify({ visualMode: true, visualPause: { boundarySequence: 0, reason: "PRIVATE_PAUSE" } }) }).where(eq(schema.games.id, gameId));
  await dialogue(gameId, 1, { text: "PENDING_DRAFT" });
  const source = await readInfluenceProductionSource(db, gameId);
  expect(source.snapshot.throughTurnSequence).toBe(0); expect(source.snapshot.throughEventSequence).toBe(0); expect(source.frames).toEqual([]); expect(source.messages).toEqual([]);
  expect(JSON.stringify(source)).not.toContain("PRIVATE_PAUSE"); expect(JSON.stringify(source)).not.toContain("PENDING_DRAFT");
  await db.update(schema.games).set({ config: JSON.stringify({ visualMode: true, visualPause: { boundarySequence: 999, reason: "Forged" } }) }).where(eq(schema.games.id, gameId));
  await expect(readInfluenceProductionSource(db, gameId, { snapshot: source.snapshot })).rejects.toThrow("validated visual pause");
});

test.each(["waiting", "in_progress", "cancelled", "suspended"] as const)("%s games do not acquire source authority", async status => {
  const gameId = await insertGame(db, { status });
  await expect(readInfluenceProductionSource(db, gameId)).rejects.toThrow("validated visual pause");
});

test("forged game, audience, head, hash and reference snapshots cannot enter a source", async () => {
  const { gameId } = await fixture(); await dialogue(gameId, 1);
  const first = await readInfluenceProductionSource(db, gameId);
  expect(() => decodeInfluenceProductionSnapshot({ ...first.snapshot, audience: "mystery" })).toThrow("Invalid Influence");
  await expect(readInfluenceProductionSource(db, gameId, { snapshot: { ...first.snapshot, gameId: "another" } })).rejects.toThrow("another game");
  await expect(readInfluenceProductionSource(db, gameId, { snapshot: { ...first.snapshot, throughEventSequence: 99999 } })).rejects.toThrow("accepted event prefix");
  await expect(readInfluenceProductionSource(db, gameId, { snapshot: { ...first.snapshot, sourceHash: `sha256:${"0".repeat(64)}` } })).rejects.toThrow("production source changed");
  const alteredArt = await readInfluenceProductionSource(db, gameId, { snapshot: { ...first.snapshot, mediaReferences: { ...first.snapshot.mediaReferences, fullBodies: { atlas: "https://example.test/forged.png" } } } });
  expect(alteredArt.visual.fullBodies).toEqual(first.visual.fullBodies);
  await expect(readInfluenceProductionSource(db, gameId, { snapshot: { ...first.snapshot, acceptedSourceHash: `sha256:${"0".repeat(64)}` }, refreshVisuals: true })).rejects.toThrow("accepted source changed");
});


test.each(["transcript", "cognition"])("huddles replay with %s thinking and silent conversation decisions never create moments", async (thinkingSource) => {
  const { gameId, events } = await fixture("private-conversation-playback");
  const speech = await dialogue(gameId, 1, { scope: "huddle", phase: Phase.FORMAT_MINGLE,
    speakerPlayerId: "atlas", audiencePlayerIds: ["atlas", "echo"], captureVersion: 1,
    dialogueKind: "huddle_speech", entrySequence: 1, firstDurableEventSequence: events[0]!.sequence,
    text: "We can compare our options here.", thinking: thinkingSource === "transcript" ? "HUDDLE_THINKING" : null,
    safeContext: { version: 1, sessionId: "session-one", sessionAudiencePlayerIds: ["atlas", "echo"], decisionId: "huddle-spoken" } });
  await db.insert(schema.gameCognitiveArtifacts).values(await storeFields([
    { id: "huddle-thought", gameId, eventSequence: events[0]!.sequence, decisionId: "huddle-spoken", actorRole: "player", actorPlayerId: "atlas",
      artifactType: "thinking", action: "alliance-huddle-turn", payload: { thinking: "HUDDLE_THINKING" }, payloadByteLength: 100 },
    ...["lobby", "lobby-message", "mingle-turn", "alliance-huddle-turn"].map((action, i) => ({ id: `pass-${i}`, gameId,
      eventSequence: events[0]!.sequence, decisionId: `silent-${i}`, actorRole: "player" as const, actorPlayerId: "atlas",
      artifactType: "thinking" as const, action, payload: { thinking: "PRIVATE_PASS_THINKING" }, payloadByteLength: 100 })),
  ], { payload: "json-gzip" }));
  const source = await readInfluenceProductionSource(db, gameId);
  expect(source.messages.find(m => m.id === speech.id)?.thinking).toBe("HUDDLE_THINKING");
  expect(source.catalog.moments.filter(m => m.source.kind === "influence-transcript" && m.source.transcriptId === String(speech.id)).map(m => m.kind)).toEqual(["thinking", "speech"]);
  expect(JSON.stringify(source)).not.toContain("PRIVATE_PASS_THINKING");
  expect(await db.select().from(schema.gameCognitiveArtifacts).where(eq(schema.gameCognitiveArtifacts.gameId, gameId))).toHaveLength(5);
});

test("Two Names production binds exact speech and thought text without changing pinned v4 action content", async () => {
  const {createFormatKernelViewerScenario} = await import("@influence/engine/fixtures/format-kernel-viewer");
  const {twoNamesDecisionSpeechAction} = await import("@influence/engine/influence-decision-speech");
  const {buildInfluenceProductionSources} = await import("@influence/engine/production-moments/influence-source");
  const {assembleProductionCatalog} = await import("@influence/engine/production-moments");
  const {productionMomentContent} = await import("../services/production-moment-content.js");
  const {gameId} = await fixture();
  const base = await buildInfluenceProductionSourceSnapshot(db, gameId);
  const scenario = createFormatKernelViewerScenario("two_names_used_tie");
  const frames = scenario.decisions.map(event => ({...base.frames[0]!, sequence:event.sequence,eventType:event.type,round:event.round,phase:event.phase!,viewerDecisionEvent:event}));
  const messages = scenario.decisions.flatMap((event,index) => {
    const action = twoNamesDecisionSpeechAction(event.type);
    const actorId = "empoweredId" in event.payload ? event.payload.empoweredId : "overrideHolderId" in event.payload ? event.payload.overrideHolderId : null;
    return action && actorId ? [{...base.messages[0]!,id:100+index,entrySequence:100+index,firstDurableEventSequence:event.sequence,round:event.round,phase:event.phase!,fromPlayerId:actorId,text:`Exact public reason ${index}.`,thinking:`Exact private thought ${index}.`,decisionSpeech:{actorId,action}}] : [];
  });
  const sources = buildInfluenceProductionSources({gameId,gameKernel:"format",transcripts:messages,frames});
  const catalog = assembleProductionCatalog({gameId,gameKind:"influence",audience:"public",sources});
  const source = {...base,frames,messages,catalog,acceptedThoughts:[]};
  for (const message of messages) {
    const moments = catalog.moments.filter(moment => moment.source.kind === "influence-event" && moment.source.eventSequence === message.firstDurableEventSequence);
    const speech = moments.find(moment => moment.part.kind === "influence-presentation" && twoNamesDecisionSpeechAction(moment.part.presentation.kind) === message.decisionSpeech.action)!;
    const thought = moments.find(moment => moment.kind === "thinking")!;
    expect(productionMomentContent(source,speech).text).toBe(message.text);
    expect(productionMomentContent(source,thought).text).toBe(message.thinking);
    expect(productionMomentContent({...source,snapshot:{...source.snapshot,projectionVersion:4}},speech).text).toBeNull();
  }
});

test("historical confirmed head sources resolve derivatives in viewer and pinned Studio source without rewriting history", async () => {
  const { gameId } = await fixture();
  const imageId = await asset(gameId);
  const [artifact] = await db.select().from(schema.visualArtifacts).where(eq(schema.visualArtifacts.id, imageId));
  const sourceUrl = "/characters/original.png", transparentUrl = "/characters/cutout.png";
  const rect = { x: .3, y: .1, width: .2, height: .15 };
  const [player] = await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.id, "atlas"));
  const persona = JSON.stringify({ ...JSON.parse(player!.persona), fullBodyReferenceUrl: sourceUrl,
    headPosition: { sourceUrl, sourceHash: artifact!.image.sha256, sourceWidth: 100, sourceHeight: 150,
      rect, confirmation: { userId: "original-owner", at: "2025-01-01T00:00:00.000Z" } } });
  await db.update(schema.gamePlayers).set({ persona }).where(eq(schema.gamePlayers.id, "atlas"));
  await db.insert(schema.agentContentAssets).values({ hash: artifact!.image.sha256, bytes: artifact!.image });
  const before = await readInfluenceProductionSource(db, gameId);
  await db.update(schema.agentContentAssets).set({ transparentUrl }).where(eq(schema.agentContentAssets.hash, artifact!.image.sha256));
  const response = await createVisualRoutes(db).request(`/api/games/${gameId}/visual`);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ fullBodies: { atlas: transparentUrl }, fullBodyHeads: { atlas: rect } });
  const source = await readInfluenceProductionSource(db, gameId, { snapshot: before.snapshot });
  expect(source.visual.fullBodies.atlas).toBe(transparentUrl);
  expect(source.visual.fullBodyHeads.atlas).toEqual(rect);
  expect(source.snapshot.sourceHash).toBe(before.snapshot.sourceHash);
  expect(source.snapshot.acceptedSourceHash).toBe(before.snapshot.acceptedSourceHash);
  expect(source.catalog).toEqual(before.catalog);
  expect(source.frames).toEqual(before.frames);
  expect(source.messages).toEqual(before.messages);
  expect((await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.id, "atlas")))[0]!.persona).toBe(persona);
  expect(await db.select().from(schema.characterCutouts)).toHaveLength(0);
});

test("historical source hints require confirmation, matching URL, valid hash and head rectangle", async () => {
  const { gameId } = await fixture();
  const imageId = await asset(gameId);
  const [artifact] = await db.select().from(schema.visualArtifacts).where(eq(schema.visualArtifacts.id, imageId));
  const sourceUrl = "/characters/original.png";
  const head = { sourceUrl, sourceHash: artifact!.image.sha256, sourceWidth: 100, sourceHeight: 150,
    rect: { x: .3, y: .1, width: .2, height: .15 }, confirmation: { userId: "owner", at: "2025-01-01T00:00:00.000Z" } };
  const invalid = [ { ...head, confirmation: undefined }, { ...head, sourceUrl: "/other.png" },
    { ...head, sourceHash: "invalid" }, { ...head, rect: { ...head.rect, width: 2 } } ];
  for (const [index, id] of ["atlas", "echo", "mira", "nyx"].entries()) {
    const [player] = await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.id, id));
    await db.update(schema.gamePlayers).set({ persona: JSON.stringify({ ...JSON.parse(player!.persona),
      fullBodyReferenceUrl: sourceUrl, headPosition: invalid[index] }) }).where(eq(schema.gamePlayers.id, id));
  }
  await db.insert(schema.agentContentAssets).values({ hash: artifact!.image.sha256, bytes: artifact!.image, transparentUrl: "/cutout.png" });
  const response = await createVisualRoutes(db).request(`/api/games/${gameId}/visual`);
  expect(response.status).toBe(200);
  const visual = await response.json() as { fullBodies: Record<string, string> };
  expect(visual.fullBodies).toEqual(Object.fromEntries(["atlas", "echo", "mira", "nyx"].map(id => [id, sourceUrl])));
  const source = await readInfluenceProductionSource(db, gameId);
  expect(Object.values(source.visual.fullBodies)).toEqual([sourceUrl, sourceUrl, sourceUrl, sourceUrl]);
});

test("publishing the frozen image's derivative preserves an existing Studio snapshot", async () => {
  const { gameId } = await fixture();
  const imageId = await asset(gameId);
  const [artifact] = await db.select().from(schema.visualArtifacts).where(eq(schema.visualArtifacts.id, imageId));
  await db.insert(schema.visualGameAssets).values({ gameId, profiles: [], cast: [{ id: "atlas", name: "Atlas", referenceArtifactId: imageId, performanceInstructions: "", portraitFallback: false }] });
  await db.insert(schema.agentContentAssets).values({ hash: artifact!.image.sha256, bytes: artifact!.image });
  const before = await readInfluenceProductionSource(db, gameId);
  expect(before.visual.fullBodies.atlas).toBe(`/api/admin/production/games/${gameId}/visual/artifacts/${imageId}`);
  const transparentUrl = "/characters/transparent.png";
  await db.update(schema.agentContentAssets).set({ transparentUrl }).where(eq(schema.agentContentAssets.hash, artifact!.image.sha256));
  const after = await readInfluenceProductionSource(db, gameId, { snapshot: before.snapshot });
  expect(after.visual.fullBodies.atlas).toBe(transparentUrl);
  expect(after.snapshot.sourceHash).toBe(before.snapshot.sourceHash);
  expect(after.snapshot.acceptedSourceHash).toBe(before.snapshot.acceptedSourceHash);
  expect(after.catalog).toEqual(before.catalog);
  expect(await db.select().from(schema.characterCutouts)).toHaveLength(0);
  expect(await db.select().from(schema.characterCutoutDemands)).toHaveLength(0);
});

for(const actor of ["council","format_menu"] as const) test(`historical ${actor} House result recovery requires the exact accepted boundary and committing turn`, async () => {
  const {readHistoricalHouseResults} = await import("../services/house-result-association.js");
  const {createEmptyHouseNarrativeContinuity} = await import("@influence/engine");
  const {gameId,events:baseEvents,ownerEpoch} = await fixture(`historical-house-result-${actor}`);
  const council=baseEvents.find(event=>event.type === "council.elimination_resolved");
  if(!council) throw new Error("Fixture requires a resolved round");
  const event:CanonicalGameEvent=actor === "council" ? council : {...council,type:"format.menu_offered",phase:Phase.FORMAT_MENU,payload:{empoweredId:"atlas",offeredFormatIds:["safety_bounce","save_or_eliminate"]}};
  const events=baseEvents.map(row=>row.sequence===event.sequence ? event : row);
  const phase=actor === "council" ? Phase.COUNCIL : Phase.FORMAT_MENU;
  const continuity = createEmptyHouseNarrativeContinuity(gameId);
  continuity.recentBeats = [{version:2,boundary:{version:2,id:"historical-beat",gameId,actorCoordinate:actor,round:event.round,phase,beatClass:"milestone",canonicalHead:event.sequence,dialogueHead:99},publicSummary:"Original broad summary"}];
  const state = createInitialGameExecutionStateV1({gameId,ownerEpoch,xstateSnapshot:{value:actor},cursor:{version:1,kind:"phase_enter",actor},houseNarrativeContinuity:continuity});
  const intent:GameTurnIntentV1={version:1,gameId,turnId:"historical-turn",turnSequence:1,seed:"fixture",baseHeads:state.heads,branch:{version:1,kind:"engine",action:"round_start"},actorIds:[],targetIds:[],handles:[],participantIds:[],providerSubcalls:[]};
  const commitResult:import("@influence/engine").GameTurnCommitResultV1={version:1,gameId,turnId:intent.turnId,turnSequence:1,intentHash:`sha256:${"a".repeat(64)}`,effectHash:`sha256:${"b".repeat(64)}`,committedAt:new Date().toISOString(),state,canonicalEvents:[{sequence:event.sequence,eventHash:hashCanonicalEvent(event),event}],dialogueSequences:[100],publications:[],alreadyCommitted:false};
  await db.insert(schema.gameTurns).values(await storeFields({id:intent.turnId,gameId,turnSequence:1,plannedOwnerEpoch:ownerEpoch,baseEventSequence:0,baseDialogueSequence:0,basePublicationSequence:0,intent,intentHash:`sha256:${"a".repeat(64)}`,status:"committed",committedOwnerEpoch:ownerEpoch,effectHash:commitResult.effectHash,committedAt:commitResult.committedAt,commitResult},{intent:"json-gzip",commitResult:"json-gzip"}));
  const row = {id:1,gameTurnId:intent.turnId,entrySequence:100,dialogueKind:"house_summary",round:event.round,phase};
  const before = JSON.stringify(events);
  expect(await readHistoricalHouseResults(db,gameId,[row],events)).toEqual(new Map([[1,{eventSequence:event.sequence,authoringRevision:"historical"}]]));
  for (const invalid of [{...row,entrySequence:99},{...row,gameTurnId:null},{...row,round:999},{...row,dialogueKind:"public"}])
    expect((await readHistoricalHouseResults(db,gameId,[invalid],events)).size).toBe(0);
  expect(JSON.stringify(events)).toBe(before);
  expect(JSON.stringify([...(await readHistoricalHouseResults(db,gameId,[row],events)).values()])).not.toContain("Original broad summary");
});
