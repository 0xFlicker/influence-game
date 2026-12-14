import { beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import {
  GameState,
  Phase,
  TemplateHouseInterviewer,
  type DurableGameTurnSnapshotV1,
  type GameExecutionStateV1,
  type GameTurnIntentV1,
} from "@influence/engine";
import { VISUAL_ROOMS } from "@influence/engine/visual-mode";
import { planVisualScene } from "@influence/engine/visual-scene-plan";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { insertOwner } from "./durable-run-test-utils.js";
import { grantTestAuthority } from "./rbac-fixtures.js";
import { createSessionToken } from "../middleware/auth.js";
import { initialGameTranscriptStateValues } from "../services/transcript-capture.js";
import { createInitialGameExecutionStateV1, initializeGameExecutionAuthority } from "../services/game-turn-commit.js";
import { acceptVisualScene, prepareVisualScene, storeVisualArtifact } from "../services/visual-scene-store.js";
import { prepareCommittedDiaryScenes } from "../services/visual-diary-boundary.js";
import { readViewerMedia } from "../services/visual-media-viewer.js";
import { classifyAuthorizedTranscriptRow } from "../services/transcript-visibility-policy.js";
import { storeFields } from "../services/payload-storage.js";
import {
  DiaryHighlightRevisionConflict,
  extractDiaryExchangesFromTranscriptRows,
  publishDiaryHighlightRevision,
  readDiaryHighlightCurationState,
  runHouseDiaryHighlightBackfill,
} from "../services/diary-highlight-publications.js";
import { createProductionStudioRoutes } from "../routes/production-studio.js";
import { createGameRoutes } from "../routes/games.js";
import { buildInfluenceProductionSourceSnapshot } from "../services/influence-production-source.js";
import { readReplayVisualSceneCatalog } from "../services/visual-replay-production.js";
import { appendGameEvents, hashCanonicalEvent } from "../services/game-events.js";
import { sha256StableJson } from "../services/stable-hash.js";

let db: DrizzleDB;
let ownerEpoch: string;
let execution: GameExecutionStateV1;
let png: Buffer;

beforeEach(async () => {
  db = await setupTestDB();
  await db.insert(schema.games).values({
    id: "diary-vis",
    slug: "diary-vis",
    status: "in_progress",
    config: JSON.stringify({ visualMode: true }),
    gameKernel: "format",
    transcriptCaptureVersion: 1,
    formalSpeechCaptureVersion: 1,
  });
  ownerEpoch = await insertOwner(db, "diary-vis", { expiresAt: "2099-01-01T00:00:00.000Z" });
  await db.insert(schema.gameTranscriptStates).values(initialGameTranscriptStateValues("diary-vis"));
  execution = createInitialGameExecutionStateV1({
    gameId: "diary-vis",
    ownerEpoch,
    xstateSnapshot: { value: "lobby" },
    cursor: { version: 1, kind: "phase_enter", actor: "lobby" },
  });
  await initializeGameExecutionAuthority(db, execution);
  png = await sharp({ create: { width: 256, height: 256, channels: 3, background: "#3b2244" } }).png().toBuffer();
});

test("reuses an existing ready Visual Mode Diary Room chair scene across rounds and binds both Q and A rows", async () => {
  const artifact = await storeVisualArtifact(db, "diary-vis", png);
  const cast = [
    { id: "p1", name: "Atlas", referenceArtifactId: artifact, performanceInstructions: "Composed" },
    { id: "p2", name: "Lyra", referenceArtifactId: artifact, performanceInstructions: "Watchful" },
  ];
  const backgrounds = Object.fromEntries(Object.keys(VISUAL_ROOMS).map((room) => [room, artifact]));
  await db.insert(schema.visualGameAssets).values({
    gameId: "diary-vis",
    profiles: [],
    cast,
    portraits: { p1: artifact, p2: artifact },
    backgrounds,
    status: "ready",
  });

  // Pre-seed a ready Diary Room chair scene for p1 from Round 1
  const plan = planVisualScene({
    roomId: "diary",
    backgroundArtifactId: artifact,
    cast: [cast[0]!],
  });
  const planned = await prepareVisualScene(db, {
    gameId: "diary-vis",
    boundarySequence: 0,
    afterDialogueSequence: 0,
    plan,
  });
  const accepted = await acceptVisualScene(db, {
    sceneId: planned.id,
    planHash: planned.planHash,
    imageArtifactId: artifact,
    anchors: [
      {
        playerId: "p1",
        label: 1,
        head: { x: 0.4, y: 0.2, width: 0.2, height: 0.2 },
        confidence: "clear",
      },
    ],
  });

  const state = new GameState(cast, { gameId: "diary-vis" });
  const snapshot: DurableGameTurnSnapshotV1 = {
    version: 1,
    execution,
    canonicalEvents: [...state.getCanonicalEvents()],
    transcriptEntries: [
      {
        round: 2,
        phase: Phase.DIARY_ROOM,
        timestamp: 2000,
        from: "House",
        scope: "system",
        text: "Atlas, second time in the chair — still confident?",
        speakerPlayerId: null,
        entrySequence: 1,
        dialogueKind: "system_announcement",
        audiencePlayerIds: [],
        dialogueContext: {
          version: 1,
          diaryHighlight: {
            highlightId: "diary:2:FORMAT_RESOLVE:p1:1",
            role: "question",
            playerId: "p1",
            precedingPhase: Phase.FORMAT_RESOLVE,
            exchangeIndex: 1,
          },
        },
      },
      {
        round: 2,
        phase: Phase.DIARY_ROOM,
        timestamp: 2010,
        from: "Atlas",
        scope: "system",
        text: "More than ever.",
        speakerPlayerId: "p1",
        entrySequence: 2,
        dialogueKind: "system_announcement",
        audiencePlayerIds: [],
        dialogueContext: {
          version: 1,
          diaryHighlight: {
            highlightId: "diary:2:FORMAT_RESOLVE:p1:1",
            role: "answer",
            playerId: "p1",
            precedingPhase: Phase.FORMAT_RESOLVE,
            exchangeIndex: 1,
          },
        },
      },
    ],
  };

  // Must reuse the existing ready scene for p1 without creating a second visual_scenes row or calling a provider
  const prepared = await prepareCommittedDiaryScenes(db, {
    snapshot,
    frozenCast: cast,
    backgrounds,
    requireVisuals: true,
  });
  expect(prepared).toHaveLength(1);
  expect(prepared[0]!.id).toBe(accepted.id);
  const allDiaryScenes = await db.select().from(schema.visualScenes).where(eq(schema.visualScenes.gameId, "diary-vis"));
  expect(allDiaryScenes).toHaveLength(1);

  // Insert committed turn + transcript rows and verify readViewerMedia binds BOTH Q (speaker=null) and A (speaker=p1)
  const intent: GameTurnIntentV1 = {
    version: 1,
    gameId: "diary-vis",
    turnId: "turn:diary-vis:1",
    turnSequence: 1,
    seed: "seed:diary-vis:1",
    baseHeads: execution.heads,
    branch: { version: 1, kind: "engine", action: "diary_highlights_emit" },
    actorIds: ["p1"],
    targetIds: [],
    handles: [],
    participantIds: ["p1"],
    providerSubcalls: [],
  };
  const hash = `sha256:${"a".repeat(64)}`;
  const committedAt = new Date().toISOString();
  await db.insert(schema.gameTurns).values(await storeFields({
    id: intent.turnId,
    gameId: "diary-vis",
    turnSequence: 1,
    plannedOwnerEpoch: ownerEpoch,
    committedOwnerEpoch: ownerEpoch,
    baseEventSequence: 0,
    baseDialogueSequence: 0,
    basePublicationSequence: 0,
    intent,
    intentHash: hash,
    effectHash: hash,
    status: "committed" as const,
    committedAt,
    commitResult: {
      version: 1 as const,
      gameId: "diary-vis",
      turnId: intent.turnId,
      turnSequence: 1,
      intentHash: hash,
      effectHash: hash,
      committedAt,
      state: execution,
      canonicalEvents: [],
      dialogueSequences: [1, 2],
      publications: [],
      alreadyCommitted: false,
    },
  }, { intent: "json-gzip", commitResult: "json-gzip" }));

  await db.insert(schema.transcripts).values([
    {
      gameId: "diary-vis",
      round: 2,
      phase: Phase.DIARY_ROOM,
      fromPlayerId: null,
      speakerPlayerId: null,
      scope: "system",
      text: "Atlas, second time in the chair — still confident?",
      timestamp: 2000,
      entrySequence: 1,
      firstDurableEventSequence: 1,
      audiencePlayerIds: [],
      captureVersion: 1,
      dialogueKind: "system_announcement",
      safeContext: {
        version: 1,
        diaryHighlight: {
          highlightId: "diary:2:FORMAT_RESOLVE:p1:1",
          role: "question",
          playerId: "p1",
          precedingPhase: Phase.FORMAT_RESOLVE,
          exchangeIndex: 1,
        },
      },
      gameTurnId: intent.turnId,
      gameTurnTranscriptOrdinal: 1,
    },
    {
      gameId: "diary-vis",
      round: 2,
      phase: Phase.DIARY_ROOM,
      fromPlayerId: "Atlas",
      speakerPlayerId: "p1",
      scope: "system",
      text: "More than ever.",
      timestamp: 2010,
      entrySequence: 2,
      firstDurableEventSequence: 1,
      audiencePlayerIds: [],
      captureVersion: 1,
      dialogueKind: "system_announcement",
      safeContext: {
        version: 1,
        diaryHighlight: {
          highlightId: "diary:2:FORMAT_RESOLVE:p1:1",
          role: "answer",
          playerId: "p1",
          precedingPhase: Phase.FORMAT_RESOLVE,
          exchangeIndex: 1,
        },
      },
      gameTurnId: intent.turnId,
      gameTurnTranscriptOrdinal: 2,
    },
  ]);

  const viewerMedia = await readViewerMedia(db, "diary-vis", undefined, { includeHidden: true });
  expect(viewerMedia.bindings[1]).toBe(accepted.id);
  expect(viewerMedia.bindings[2]).toBe(accepted.id);
  expect(viewerMedia.scenes.some((s) => s.id === accepted.id && s.roomId === "diary")).toBe(true);
});

test("excludes viewer-only diaryHighlight rows from owner match-transcript lane", () => {
  const result = classifyAuthorizedTranscriptRow(
    {
      id: 99,
      entrySequence: 1,
      scope: "system",
      round: 1,
      phase: Phase.DIARY_ROOM,
      timestamp: 1000,
      fromPlayerId: "Atlas",
      toPlayerIds: null,
      speakerPlayerId: "p1",
      audiencePlayerIds: [],
      captureVersion: 1,
      dialogueKind: "system_announcement",
      safeContext: {
        version: 1,
        diaryHighlight: {
          highlightId: "diary:1:FORMAT_RESOLVE:p1:1",
          role: "answer",
          playerId: "p1",
          precedingPhase: Phase.FORMAT_RESOLVE,
          exchangeIndex: 1,
        },
      },
    },
    {
      ownedPlayerIds: new Set(["p2"]),
      resolvePlayerId: (token) => (token === "Atlas" ? "p1" : token === "Lyra" ? "p2" : null),
      trustedHuddleSessions: [],
      trustedPrefixHealthy: true,
    },
  );
  expect(result).toBeNull();
});

test("House backfill and producer revision publishing update public viewer & Studio v11 while preserving immutable raw diary rows and pinned v10 snapshots", async () => {
  await db.update(schema.games).set({ status: "completed", config: JSON.stringify({ visualMode: true }) }).where(eq(schema.games.id, "diary-vis"));
  await db.insert(schema.users).values([
    { id: "producer-1", displayName: "Producer" },
    { id: "viewer-1", displayName: "Viewer" },
  ]);
  await grantTestAuthority(db, "producer-1", [], "producer");

  await db.insert(schema.gamePlayers).values([
    { id: "p1", gameId: "diary-vis", agentConfig: "{}", persona: JSON.stringify({ name: "Atlas", personaKey: "strategic" }) },
    { id: "p2", gameId: "diary-vis", agentConfig: "{}", persona: JSON.stringify({ name: "Lyra", personaKey: "observer" }) },
  ]);

  // Seed a genuine canonical roster event so Studio production source snapshots validate
  const rosterState = new GameState([
    { id: "p1", name: "Atlas" },
    { id: "p2", name: "Lyra" },
  ], { gameId: "diary-vis" });
  const canonicalEvents = [...rosterState.getCanonicalEvents()];
  await appendGameEvents(db, { gameId: "diary-vis", ownerEpoch, events: canonicalEvents });
  const lastEvent = canonicalEvents.at(-1)!;
  const eventHash = hashCanonicalEvent(lastEvent);
  await db.update(schema.gameExecutionStates).set({
    eventHeadSequence: lastEvent.sequence,
    eventHeadHash: eventHash,
    dialogueHeadSequence: 0,
    committedTurnSequence: 1,
    status: "terminal",
    executionCursor: { version: 1, kind: "terminal", stage: "commit_game" },
  }).where(eq(schema.gameExecutionStates.gameId, "diary-vis"));

  const intent: GameTurnIntentV1 = {
    version: 1,
    gameId: "diary-vis",
    turnId: "turn:diary-vis:raw",
    turnSequence: 1,
    seed: "seed:diary-vis:raw",
    baseHeads: { version: 1, eventSequence: lastEvent.sequence, eventHash, dialogueSequence: 0, publicationSequence: 0, turnSequence: 0 },
    branch: { version: 1, kind: "engine", action: "diary_room" },
    actorIds: ["p1", "p2"],
    targetIds: [],
    handles: [],
    participantIds: ["p1", "p2"],
    providerSubcalls: [],
  };
  const hash = `sha256:${"c".repeat(64)}`;
  const committedAt = "2026-12-12T00:00:02.000Z";
  await db.insert(schema.gameTurns).values(await storeFields({
    id: intent.turnId,
    gameId: "diary-vis",
    turnSequence: 1,
    plannedOwnerEpoch: ownerEpoch,
    committedOwnerEpoch: ownerEpoch,
    baseEventSequence: lastEvent.sequence,
    baseDialogueSequence: 0,
    basePublicationSequence: 0,
    intent,
    intentHash: hash,
    effectHash: hash,
    status: "committed" as const,
    committedAt,
    commitResult: {
      version: 1 as const,
      gameId: "diary-vis",
      turnId: intent.turnId,
      turnSequence: 1,
      intentHash: hash,
      effectHash: hash,
      committedAt,
      state: { ...execution, heads: { version: 1, eventSequence: lastEvent.sequence, eventHash, dialogueSequence: 0, publicationSequence: 0, turnSequence: 1 } },
      canonicalEvents: [],
      dialogueSequences: [],
      publications: [],
      alreadyCommitted: false,
    },
  }, { intent: "json-gzip", commitResult: "json-gzip" }));

  // Historical game: ONLY raw scope="diary" rows with parallel interleaved timestamps
  // (all House questions emitted before players answer, matching real parallel Diary sessions;
  // raw diary rows always have entrySequence=null, audiencePlayerIds=null, dialogueKind=null)
  const insertedRaw = await db.insert(schema.transcripts).values([
    {
      gameId: "diary-vis", round: 1, phase: Phase.DIARY_ROOM, fromPlayerId: "House -> Atlas", speakerPlayerId: null,
      toPlayerIds: JSON.stringify(["p1"]), scope: "diary", text: "Atlas, who goes first?", timestamp: 2000,
      entrySequence: null, firstDurableEventSequence: lastEvent.sequence, audiencePlayerIds: null, captureVersion: 1,
      dialogueKind: null, gameTurnId: intent.turnId, gameTurnTranscriptOrdinal: 1,
    },
    {
      gameId: "diary-vis", round: 1, phase: Phase.DIARY_ROOM, fromPlayerId: "House -> Lyra", speakerPlayerId: null,
      toPlayerIds: JSON.stringify(["p2"]), scope: "diary", text: "Lyra, do you trust Atlas?", timestamp: 2001,
      entrySequence: null, firstDurableEventSequence: lastEvent.sequence, audiencePlayerIds: null, captureVersion: 1,
      dialogueKind: null, gameTurnId: intent.turnId, gameTurnTranscriptOrdinal: 2,
    },
    {
      gameId: "diary-vis", round: 1, phase: Phase.DIARY_ROOM, fromPlayerId: "p1", speakerPlayerId: "p1",
      toPlayerIds: null, scope: "diary", text: "Lyra thinks we are allies — she is next.",
      thinking: "Keep Lyra comfortable until vote.", timestamp: 2020,
      entrySequence: null, firstDurableEventSequence: lastEvent.sequence, audiencePlayerIds: null, captureVersion: 1,
      dialogueKind: null, gameTurnId: intent.turnId, gameTurnTranscriptOrdinal: 3,
    },
    {
      gameId: "diary-vis", round: 1, phase: Phase.DIARY_ROOM, fromPlayerId: "p2", speakerPlayerId: "p2",
      toPlayerIds: null, scope: "diary", text: "Not for a second. I am gathering numbers against him.",
      thinking: "Atlas overplayed his hand.", timestamp: 2030,
      entrySequence: null, firstDurableEventSequence: lastEvent.sequence, audiencePlayerIds: null, captureVersion: 1,
      dialogueKind: null, gameTurnId: intent.turnId, gameTurnTranscriptOrdinal: 4,
    },
  ]).returning();

  // Pre-seed a ready Diary chair scene for p2 so Visual Mode binding works once p2 is promoted
  const artifact = await storeVisualArtifact(db, "diary-vis", png);
  const castMemberP2 = { id: "p2", name: "Lyra", referenceArtifactId: artifact, performanceInstructions: "Watchful" };
  const plannedP2 = await prepareVisualScene(db, {
    gameId: "diary-vis",
    boundarySequence: 0,
    afterDialogueSequence: 0,
    plan: planVisualScene({ roomId: "diary", backgroundArtifactId: artifact, cast: [castMemberP2] }),
  });
  const acceptedP2 = await acceptVisualScene(db, {
    sceneId: plannedP2.id,
    planHash: plannedP2.planHash,
    imageArtifactId: artifact,
    anchors: [{ playerId: "p2", label: 1, head: { x: 0.4, y: 0.2, width: 0.2, height: 0.2 }, confidence: "clear" }],
  });

  // Capture a pinned v10 snapshot BEFORE any diary publication exists
  const preBackfill = await buildInfluenceProductionSourceSnapshot(db, "diary-vis");
  expect(preBackfill.snapshot.projectionVersion).toBe(12);
  expect(preBackfill.messages.some((m) => Boolean(m.diaryHighlight))).toBe(false);
  const preBackfillLegacyCatalog = {
    ...preBackfill.catalog,
    moments: preBackfill.catalog.moments.map(({ chapter: _chapter, ...moment }) => { void _chapter; return moment; }),
  };
  const v10Boundary = {
    gameId: preBackfill.snapshot.gameId,
    gameKind: "influence" as const,
    audience: "public" as const,
    projectionVersion: 10 as const,
    throughEventSequence: preBackfill.snapshot.throughEventSequence,
    throughTurnSequence: preBackfill.snapshot.throughTurnSequence,
    transcriptPrefix: preBackfill.snapshot.transcriptPrefix,
    acceptedCutoff: preBackfill.snapshot.acceptedCutoff,
  };
  const v10AcceptedHash = sha256StableJson({
    acceptedBoundary: v10Boundary,
    game: { ...preBackfill.game, status: undefined },
    messages: preBackfill.messages,
    frames: preBackfill.frames,
    acceptedThoughts: preBackfill.acceptedThoughts,
    catalog: preBackfillLegacyCatalog,
  });
  const { fullBodies: _fb, fullBodyHeads: _fbh, ...v10MediaFacts } = preBackfill.snapshot.mediaReferences;
  const { fullBodies: _vfb, fullBodyHeads: _vfbh, ...v10VisualFacts } = preBackfill.visual;
  void _fb; void _fbh; void _vfb; void _vfbh;
  const v10Base = {
    ...v10Boundary,
    acceptedSourceHash: v10AcceptedHash,
    publicationCutoff: preBackfill.snapshot.publicationCutoff,
    mediaReferences: preBackfill.snapshot.mediaReferences,
  };
  const pinnedV10 = {
    ...v10Base,
    sourceHash: sha256StableJson({ boundary: { ...v10Base, mediaReferences: v10MediaFacts }, visual: v10VisualFacts }),
  };

  // 1. Read curation state: 2 raw exchanges, 0 live, revision 0
  const initialState = await readDiaryHighlightCurationState(db, "diary-vis");
  expect(initialState.revision).toBe(0);
  expect(initialState.totalExchanges).toBe(2);
  expect(initialState.liveCount).toBe(0);
  const atlasKey = `${insertedRaw[0]!.id}:${insertedRaw[2]!.id}`;
  const lyraKey = `${insertedRaw[1]!.id}:${insertedRaw[3]!.id}`;

  // 2. Run House backfill preview (does not publish yet) then backfill & publish (Rev 1)
  const house = new TemplateHouseInterviewer();
  house.selectDiaryHighlights = async () => ({
    selected: [{ exchangeId: atlasKey, reason: "Direct betrayal confession." }],
  });
  const previewed = await runHouseDiaryHighlightBackfill(db, "diary-vis", "producer-1", {
    expectedRevision: 0,
    publish: false,
    houseInterviewer: house,
  });
  expect(previewed.suggestion.exchangeKeys).toEqual([atlasKey]);
  expect(previewed.state.revision).toBe(0);

  const backfilled = await runHouseDiaryHighlightBackfill(db, "diary-vis", "producer-1", {
    expectedRevision: 0,
    publish: true,
    houseInterviewer: house,
  });
  expect(backfilled.state.revision).toBe(1);
  expect(backfilled.state.source).toBe("house_backfill");
  expect(backfilled.state.liveCount).toBe(1);

  // 3. Stale expectedRevision fails cleanly with 409 conflict
  await expect(
    publishDiaryHighlightRevision(db, "diary-vis", "producer-1", {
      expectedRevision: 0,
      source: "producer",
      exchangeKeys: [lyraKey],
    }),
  ).rejects.toBeInstanceOf(DiaryHighlightRevisionConflict);

  // 4. Producer toggles [ ] Live to swap Atlas out and promote Lyra (Rev 2)
  const rev2 = await publishDiaryHighlightRevision(db, "diary-vis", "producer-1", {
    expectedRevision: 1,
    source: "producer",
    exchangeKeys: [lyraKey],
  });
  expect(rev2.revision).toBe(2);
  expect(rev2.source).toBe("producer");
  expect(rev2.liveCount).toBe(1);
  expect(rev2.exchanges.find((e) => e.exchangeKey === lyraKey)?.live).toBe(true);
  expect(rev2.exchanges.find((e) => e.exchangeKey === atlasKey)?.live).toBe(false);

  // Raw immutable transcripts table still contains ONLY the 4 original rows
  const dbRows = await db.select().from(schema.transcripts).where(eq(schema.transcripts.gameId, "diary-vis"));
  expect(dbRows).toHaveLength(4);

  // 5. Public viewer transcript route exposes Lyra's live Diary highlight + preserves all 4 raw scope="diary" rows
  const gameRoutes = createGameRoutes(db);
  const transcriptResp = await gameRoutes.request("/api/games/diary-vis/transcript");
  expect(transcriptResp.status).toBe(200);
  const publicTranscript = (await transcriptResp.json()) as Array<{ scope: string; diaryHighlight?: { playerId: string; role: string } }>;
  expect(publicTranscript.filter((r) => r.scope === "diary")).toHaveLength(4);
  const publicHighlights = publicTranscript.filter((r) => Boolean(r.diaryHighlight));
  expect(publicHighlights).toHaveLength(2);
  expect(publicHighlights.map((r) => `${r.diaryHighlight!.playerId}:${r.diaryHighlight!.role}`)).toEqual([
    "p2:question",
    "p2:answer",
  ]);

  // 6. Fresh Studio v11 source reflects Rev 2, while pinned v10 snapshot still opens byte-identically!
  const freshV11 = await buildInfluenceProductionSourceSnapshot(db, "diary-vis");
  expect(freshV11.messages.filter((m) => Boolean(m.diaryHighlight))).toHaveLength(2);
  expect(freshV11.catalog.moments.some((m) => m.kind === "speech" && m.actorId === "p2")).toBe(true);
  const reopenedV10 = await buildInfluenceProductionSourceSnapshot(db, "diary-vis", { snapshot: pinnedV10 });
  expect(reopenedV10.snapshot).toEqual(pinnedV10);
  expect(reopenedV10.messages.some((m) => Boolean(m.diaryHighlight))).toBe(false);

  // 7. Visual Mode exposes Lyra's existing ready Diary chair scene (resolved by playerId/roomId="diary" in viewer & Studio)
  const viewerMedia = await readViewerMedia(db, "diary-vis", undefined, { includeHidden: true });
  expect(viewerMedia.scenes.some((s) => s.id === acceptedP2.id && s.roomId === "diary" && s.participantIds[0] === "p2")).toBe(true);

  // 8. Studio HTTP routes enforce Producer RBAC and serve GET/POST cleanly
  const prevSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "diary-curation-test-secret";
  try {
    const studioApp = createProductionStudioRoutes(db);
    const viewerToken = await createSessionToken("viewer-1");
    const producerToken = await createSessionToken("producer-1");
    expect((await studioApp.request("/api/admin/production/games/diary-vis/diary-highlights")).status).toBe(401);
    expect((await studioApp.request("/api/admin/production/games/diary-vis/diary-highlights", {
      headers: { Authorization: `Bearer ${viewerToken}` },
    })).status).toBe(403);
    const getRes = await studioApp.request("/api/admin/production/games/diary-vis/diary-highlights", {
      headers: { Authorization: `Bearer ${producerToken}` },
    });
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as { revision: number; liveCount: number };
    expect(getBody).toMatchObject({ revision: 2, liveCount: 1 });
    const postRes = await studioApp.request("/api/admin/production/games/diary-vis/diary-highlights", {
      method: "POST",
      headers: { Authorization: `Bearer ${producerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: 2, exchangeKeys: [atlasKey, lyraKey] }),
    });
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { revision: number; liveCount: number };
    expect(postBody).toMatchObject({ revision: 3, liveCount: 2 });

    // 9. Parallel interleaved raw diary rows MUST emit strictly atomic Q -> A -> Q -> A
    //    in BOTH public viewer transcript AND Studio production catalog (never Q1 -> Q2 -> A1 -> A2).
    const bothTranscriptResp = await gameRoutes.request("/api/games/diary-vis/transcript");
    expect(bothTranscriptResp.status).toBe(200);
    const bothTranscript = (await bothTranscriptResp.json()) as Array<{ diaryHighlight?: { playerId: string; role: string } }>;
    expect(
      bothTranscript.filter((r) => Boolean(r.diaryHighlight)).map((r) => `${r.diaryHighlight!.playerId}:${r.diaryHighlight!.role}`),
    ).toEqual(["p1:question", "p1:answer", "p2:question", "p2:answer"]);

    const bothV11 = await buildInfluenceProductionSourceSnapshot(db, "diary-vis");
    const diaryMoments = bothV11.catalog.moments
      .filter((m) => m.source.kind === "influence-transcript")
      .map((m) => {
        const msg = bothV11.messages.find((row) => String(row.id) === (m.source.kind === "influence-transcript" ? m.source.transcriptId : ""));
        return msg?.diaryHighlight ? `${msg.diaryHighlight.playerId}:${msg.diaryHighlight.role}:${m.kind}` : null;
      })
      .filter((x): x is string => x !== null);
    expect(diaryMoments).toEqual([
      "p1:question:scene",
      "p1:answer:thinking",
      "p1:answer:speech",
      "p2:question:scene",
      "p2:answer:thinking",
      "p2:answer:speech",
    ]);
  } finally {
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});

test("pinned Visual Mode Studio sources preserve diary media bindings after a later highlight revision", async () => {
  await db.update(schema.games).set({ status: "completed", config: JSON.stringify({ visualMode: true }) }).where(eq(schema.games.id, "diary-vis"));
  await db.insert(schema.users).values({ id: "producer-pinned", displayName: "Producer" });
  await grantTestAuthority(db, "producer-pinned", [], "producer");

  await db.insert(schema.gamePlayers).values([
    { id: "p1", gameId: "diary-vis", agentConfig: "{}", persona: JSON.stringify({ name: "Atlas", personaKey: "strategic" }) },
    { id: "p2", gameId: "diary-vis", agentConfig: "{}", persona: JSON.stringify({ name: "Lyra", personaKey: "observer" }) },
  ]);

  const rosterState = new GameState([
    { id: "p1", name: "Atlas" },
    { id: "p2", name: "Lyra" },
  ], { gameId: "diary-vis" });
  const canonicalEvents = [...rosterState.getCanonicalEvents()];
  await appendGameEvents(db, { gameId: "diary-vis", ownerEpoch, events: canonicalEvents });
  const lastEvent = canonicalEvents.at(-1)!;
  const eventHash = hashCanonicalEvent(lastEvent);
  await db.update(schema.gameExecutionStates).set({
    eventHeadSequence: lastEvent.sequence,
    eventHeadHash: eventHash,
    dialogueHeadSequence: 2,
    committedTurnSequence: 1,
    status: "terminal",
    executionCursor: { version: 1, kind: "terminal", stage: "commit_game" },
  }).where(eq(schema.gameExecutionStates.gameId, "diary-vis"));

  const intent: GameTurnIntentV1 = {
    version: 1,
    gameId: "diary-vis",
    turnId: "turn:diary-vis:pinned",
    turnSequence: 1,
    seed: "seed:diary-vis:pinned",
    baseHeads: { version: 1, eventSequence: lastEvent.sequence, eventHash, dialogueSequence: 0, publicationSequence: 0, turnSequence: 0 },
    branch: { version: 1, kind: "engine", action: "diary_room" },
    actorIds: ["p1", "p2"],
    targetIds: [],
    handles: [],
    participantIds: ["p1", "p2"],
    providerSubcalls: [],
  };
  const hash = `sha256:${"d".repeat(64)}`;
  const committedAt = "2026-12-12T00:00:02.000Z";
  await db.insert(schema.gameTurns).values(await storeFields({
    id: intent.turnId,
    gameId: "diary-vis",
    turnSequence: 1,
    plannedOwnerEpoch: ownerEpoch,
    committedOwnerEpoch: ownerEpoch,
    baseEventSequence: lastEvent.sequence,
    baseDialogueSequence: 0,
    basePublicationSequence: 0,
    intent,
    intentHash: hash,
    effectHash: hash,
    status: "committed" as const,
    committedAt,
    commitResult: {
      version: 1 as const,
      gameId: "diary-vis",
      turnId: intent.turnId,
      turnSequence: 1,
      intentHash: hash,
      effectHash: hash,
      committedAt,
      state: { ...execution, heads: { version: 1, eventSequence: lastEvent.sequence, eventHash, dialogueSequence: 2, publicationSequence: 0, turnSequence: 1 } },
      canonicalEvents: [],
      dialogueSequences: [1, 2],
      publications: [],
      alreadyCommitted: false,
    },
  }, { intent: "json-gzip", commitResult: "json-gzip" }));

  await db.insert(schema.transcripts).values([
    {
      gameId: "diary-vis", round: 1, phase: Phase.DIARY_ROOM, fromPlayerId: "House -> Lyra", speakerPlayerId: null,
      toPlayerIds: JSON.stringify(["p2"]), scope: "diary", text: "Lyra, what is your read?", timestamp: 2000,
      entrySequence: null, firstDurableEventSequence: lastEvent.sequence, audiencePlayerIds: null, captureVersion: 1,
      dialogueKind: null, gameTurnId: intent.turnId, gameTurnTranscriptOrdinal: 1,
    },
    {
      gameId: "diary-vis", round: 1, phase: Phase.DIARY_ROOM, fromPlayerId: "p2", speakerPlayerId: "p2",
      toPlayerIds: null, scope: "diary", text: "Atlas is overplaying.", thinking: "Watch Atlas.", timestamp: 2010,
      entrySequence: null, firstDurableEventSequence: lastEvent.sequence, audiencePlayerIds: null, captureVersion: 1,
      dialogueKind: null, gameTurnId: intent.turnId, gameTurnTranscriptOrdinal: 2,
    },
    {
      gameId: "diary-vis", round: 1, phase: Phase.DIARY_ROOM, fromPlayerId: null, speakerPlayerId: null,
      toPlayerIds: null, scope: "system", text: "Lyra, what is your read?", timestamp: 2020,
      entrySequence: 1, firstDurableEventSequence: lastEvent.sequence, audiencePlayerIds: [], captureVersion: 1,
      dialogueKind: "system_announcement",
      safeContext: {
        version: 1,
        diaryHighlight: { highlightId: "r1:p2:0", role: "question", playerId: "p2", precedingPhase: Phase.LOBBY, exchangeIndex: 0 },
      },
      gameTurnId: intent.turnId, gameTurnTranscriptOrdinal: 3,
    },
    {
      gameId: "diary-vis", round: 1, phase: Phase.DIARY_ROOM, fromPlayerId: "Lyra", speakerPlayerId: "p2",
      toPlayerIds: null, scope: "system", text: "Atlas is overplaying.", thinking: "Watch Atlas.", timestamp: 2021,
      entrySequence: 2, firstDurableEventSequence: lastEvent.sequence, audiencePlayerIds: [], captureVersion: 1,
      dialogueKind: "system_announcement",
      safeContext: {
        version: 1,
        diaryHighlight: { highlightId: "r1:p2:0", role: "answer", playerId: "p2", precedingPhase: Phase.LOBBY, exchangeIndex: 0 },
      },
      gameTurnId: intent.turnId, gameTurnTranscriptOrdinal: 4,
    },
  ]);

  const artifact = await storeVisualArtifact(db, "diary-vis", png);
  const castMemberP2 = { id: "p2", name: "Lyra", referenceArtifactId: artifact, performanceInstructions: "Watchful" };
  const plannedP2 = await prepareVisualScene(db, {
    gameId: "diary-vis",
    boundarySequence: 0,
    afterDialogueSequence: 0,
    plan: planVisualScene({ roomId: "diary", backgroundArtifactId: artifact, cast: [castMemberP2] }),
  });
  const acceptedP2 = await acceptVisualScene(db, {
    sceneId: plannedP2.id,
    planHash: plannedP2.planHash,
    imageArtifactId: artifact,
    anchors: [{ playerId: "p2", label: 1, head: { x: 0.4, y: 0.2, width: 0.2, height: 0.2 }, confidence: "clear" }],
  });

  // Pin a v11 source snapshot BEFORE publishing an empty Diary Room revision
  const pinnedV11 = await buildInfluenceProductionSourceSnapshot(db, "diary-vis");
  expect(pinnedV11.visual.bindings).toEqual({ 1: acceptedP2.id, 2: acceptedP2.id });

  // Also construct a pinned v10 snapshot (projectionVersion < 11: no diary publication overlay)
  const pinnedLegacyCatalog = {
    ...pinnedV11.catalog,
    moments: pinnedV11.catalog.moments.map(({ chapter: _chapter, ...moment }) => { void _chapter; return moment; }),
  };
  const v10Boundary = {
    gameId: pinnedV11.snapshot.gameId,
    gameKind: "influence" as const,
    audience: "public" as const,
    projectionVersion: 10 as const,
    throughEventSequence: pinnedV11.snapshot.throughEventSequence,
    throughTurnSequence: pinnedV11.snapshot.throughTurnSequence,
    transcriptPrefix: pinnedV11.snapshot.transcriptPrefix,
    acceptedCutoff: pinnedV11.snapshot.acceptedCutoff,
  };
  const v10AcceptedHash = sha256StableJson({
    acceptedBoundary: v10Boundary,
    game: { ...pinnedV11.game, status: undefined },
    messages: pinnedV11.messages,
    frames: pinnedV11.frames,
    acceptedThoughts: pinnedV11.acceptedThoughts,
    catalog: pinnedLegacyCatalog,
  });
  const { fullBodies: _fb, fullBodyHeads: _fbh, ...v10MediaFacts } = pinnedV11.snapshot.mediaReferences;
  const { fullBodies: _vfb, fullBodyHeads: _vfbh, ...v10VisualFacts } = pinnedV11.visual;
  void _fb; void _fbh; void _vfb; void _vfbh;
  const v10Base = {
    ...v10Boundary,
    acceptedSourceHash: v10AcceptedHash,
    publicationCutoff: pinnedV11.snapshot.publicationCutoff,
    mediaReferences: pinnedV11.snapshot.mediaReferences,
  };
  const pinnedV10 = {
    ...v10Base,
    sourceHash: sha256StableJson({ boundary: { ...v10Base, mediaReferences: v10MediaFacts }, visual: v10VisualFacts }),
  };

  // Publish an empty Diary Room revision AFTER the pinned cutoff
  await new Promise((resolve) => setTimeout(resolve, 15));
  const emptyRev = await publishDiaryHighlightRevision(db, "diary-vis", "producer-pinned", {
    expectedRevision: 0,
    source: "producer",
    exchangeKeys: [],
  });
  expect(emptyRev.revision).toBe(1);
  expect(emptyRev.liveCount).toBe(0);

  // Reopening both pinned v11 and pinned v10 MUST succeed with unchanged bindings & sourceHash
  const reopenedV11 = await buildInfluenceProductionSourceSnapshot(db, "diary-vis", { snapshot: pinnedV11.snapshot });
  expect(reopenedV11.snapshot).toEqual(pinnedV11.snapshot);
  expect(reopenedV11.visual.bindings).toEqual({ 1: acceptedP2.id, 2: acceptedP2.id });

  const reopenedV10 = await buildInfluenceProductionSourceSnapshot(db, "diary-vis", { snapshot: pinnedV10 });
  expect(reopenedV10.snapshot).toEqual(pinnedV10);
  expect(reopenedV10.visual.bindings).toEqual({ 1: acceptedP2.id, 2: acceptedP2.id });

  // A fresh unpinned v11 source adopts the empty revision and drops the original highlight bindings
  const freshAfterEmpty = await buildInfluenceProductionSourceSnapshot(db, "diary-vis");
  expect(freshAfterEmpty.messages.some((m) => Boolean(m.diaryHighlight))).toBe(false);
  expect(freshAfterEmpty.visual.bindings).toEqual({});

  // Re-publishing a revision that retains Lyra's originally aired exchange MUST preserve
  // its original transcript IDs, entrySequence, and visual bindings so existing recordings stay attached.
  const curationBeforeRetain = await readDiaryHighlightCurationState(db, "diary-vis");
  const lyraExchange = curationBeforeRetain.exchanges.find((ex) => ex.playerId === "p2");
  expect(lyraExchange).toBeDefined();
  expect(lyraExchange!.originalQuestionTranscriptId).not.toBeNull();
  expect(lyraExchange!.originalAnswerTranscriptId).not.toBeNull();
  expect(lyraExchange!.publishedQuestionTranscriptId).toBe(lyraExchange!.originalQuestionTranscriptId!);
  expect(lyraExchange!.publishedAnswerTranscriptId).toBe(lyraExchange!.originalAnswerTranscriptId!);

  const retainedRev = await publishDiaryHighlightRevision(db, "diary-vis", "producer-pinned", {
    expectedRevision: 1,
    source: "producer",
    exchangeKeys: [lyraExchange!.exchangeKey],
  });
  expect(retainedRev.revision).toBe(2);

  const freshRetained = await buildInfluenceProductionSourceSnapshot(db, "diary-vis");
  const retainedHighlights = freshRetained.messages.filter((m) => Boolean(m.diaryHighlight));
  expect(retainedHighlights).toHaveLength(2);
  expect(retainedHighlights.map((m) => ({ id: m.id, entrySequence: m.entrySequence }))).toEqual([
    { id: lyraExchange!.originalQuestionTranscriptId!, entrySequence: 1 },
    { id: lyraExchange!.originalAnswerTranscriptId!, entrySequence: 2 },
  ]);
  expect(freshRetained.visual.bindings).toEqual({ 1: acceptedP2.id, 2: acceptedP2.id });
});

test("extractDiaryExchangesFromTranscriptRows resolves historical juror labels with null speakerPlayerId", () => {
  const seats = [
    { id: "p1", name: "Atlas" },
    { id: "p2", name: "Lyra" },
  ];
  const rows = [
    {
      id: 101,
      gameId: "diary-vis",
      createdAt: "2026-12-12T00:00:05.000Z",
      gameTurnId: "turn:diary-vis:juror",
      gameTurnTranscriptOrdinal: 1,
      captureVersion: 1,
      round: 5,
      phase: Phase.DIARY_ROOM,
      scope: "diary" as const,
      dialogueKind: null,
      fromPlayerId: "House -> Atlas (juror)",
      speakerPlayerId: null,
      toPlayerIds: JSON.stringify(["p1"]),
      audiencePlayerIds: null,
      text: "Atlas, who earned your final jury vote?",
      thinking: null,
      timestamp: 5000,
      entrySequence: null,
      firstDurableEventSequence: 42,
      safeContext: null,
      roomId: null,
      roomMetadata: null,
    },
    {
      id: 102,
      gameId: "diary-vis",
      createdAt: "2026-12-12T00:00:06.000Z",
      gameTurnId: "turn:diary-vis:juror",
      gameTurnTranscriptOrdinal: 2,
      captureVersion: 1,
      round: 5,
      phase: Phase.DIARY_ROOM,
      scope: "diary" as const,
      dialogueKind: null,
      fromPlayerId: "Atlas (juror)",
      speakerPlayerId: null,
      toPlayerIds: null,
      audiencePlayerIds: null,
      text: "Lyra owned every move she made.",
      thinking: "Reward clean strategy.",
      timestamp: 5010,
      entrySequence: null,
      firstDurableEventSequence: 42,
      safeContext: null,
      roomId: null,
      roomMetadata: null,
    },
  ];
  const exchanges = extractDiaryExchangesFromTranscriptRows(rows, seats);
  expect(exchanges).toHaveLength(1);
  expect(exchanges[0]).toMatchObject({
    exchangeKey: "101:102",
    playerId: "p1",
    playerName: "Atlas",
    isJuror: true,
    questionText: "Atlas, who earned your final jury vote?",
    answerText: "Lyra owned every move she made.",
    thinking: "Reward clean strategy.",
  });
});

test("readReplayVisualSceneCatalog allocates distinct stable boundaries for multiple backfilled diary players", async () => {
  await db.update(schema.games).set({ status: "completed", config: JSON.stringify({ visualMode: true }) }).where(eq(schema.games.id, "diary-vis"));
  await db.insert(schema.users).values({ id: "producer-multi", displayName: "Producer" });
  await grantTestAuthority(db, "producer-multi", [], "producer");

  await db.insert(schema.gamePlayers).values([
    { id: "p1", gameId: "diary-vis", agentConfig: "{}", persona: JSON.stringify({ name: "Atlas", personaKey: "strategic" }) },
    { id: "p2", gameId: "diary-vis", agentConfig: "{}", persona: JSON.stringify({ name: "Lyra", personaKey: "observer" }) },
  ]);

  const rosterState = new GameState([
    { id: "p1", name: "Atlas" },
    { id: "p2", name: "Lyra" },
  ], { gameId: "diary-vis" });
  const canonicalEvents = [...rosterState.getCanonicalEvents()];
  await appendGameEvents(db, { gameId: "diary-vis", ownerEpoch, events: canonicalEvents });
  const lastEvent = canonicalEvents.at(-1)!;
  const eventHash = hashCanonicalEvent(lastEvent);
  await db.update(schema.gameExecutionStates).set({
    eventHeadSequence: lastEvent.sequence,
    eventHeadHash: eventHash,
    dialogueHeadSequence: 0,
    committedTurnSequence: 1,
    status: "terminal",
    executionCursor: { version: 1, kind: "terminal", stage: "commit_game" },
  }).where(eq(schema.gameExecutionStates.gameId, "diary-vis"));

  const intent: GameTurnIntentV1 = {
    version: 1,
    gameId: "diary-vis",
    turnId: "turn:diary-vis:multi-backfill",
    turnSequence: 1,
    seed: "seed:diary-vis:multi-backfill",
    baseHeads: { version: 1, eventSequence: lastEvent.sequence, eventHash, dialogueSequence: 0, publicationSequence: 0, turnSequence: 0 },
    branch: { version: 1, kind: "engine", action: "diary_room" },
    actorIds: ["p1", "p2"],
    targetIds: [],
    handles: [],
    participantIds: ["p1", "p2"],
    providerSubcalls: [],
  };
  const hash = `sha256:${"e".repeat(64)}`;
  const committedAt = "2026-12-12T00:00:02.000Z";
  await db.insert(schema.gameTurns).values(await storeFields({
    id: intent.turnId,
    gameId: "diary-vis",
    turnSequence: 1,
    plannedOwnerEpoch: ownerEpoch,
    committedOwnerEpoch: ownerEpoch,
    baseEventSequence: lastEvent.sequence,
    baseDialogueSequence: 0,
    basePublicationSequence: 0,
    intent,
    intentHash: hash,
    effectHash: hash,
    status: "committed" as const,
    committedAt,
    commitResult: {
      version: 1 as const,
      gameId: "diary-vis",
      turnId: intent.turnId,
      turnSequence: 1,
      intentHash: hash,
      effectHash: hash,
      committedAt,
      state: { ...execution, heads: { version: 1, eventSequence: lastEvent.sequence, eventHash, dialogueSequence: 0, publicationSequence: 0, turnSequence: 1 } },
      canonicalEvents: [],
      dialogueSequences: [],
      publications: [],
      alreadyCommitted: false,
    },
  }, { intent: "json-gzip", commitResult: "json-gzip" }));

  const inserted = await db.insert(schema.transcripts).values([
    {
      gameId: "diary-vis", round: 1, phase: Phase.DIARY_ROOM, fromPlayerId: "House -> Atlas", speakerPlayerId: null,
      toPlayerIds: JSON.stringify(["p1"]), scope: "diary", text: "Atlas, who is next?", timestamp: 2000,
      entrySequence: null, firstDurableEventSequence: lastEvent.sequence, audiencePlayerIds: null, captureVersion: 1,
      dialogueKind: null, gameTurnId: intent.turnId, gameTurnTranscriptOrdinal: 1,
    },
    {
      gameId: "diary-vis", round: 1, phase: Phase.DIARY_ROOM, fromPlayerId: "p1", speakerPlayerId: "p1",
      toPlayerIds: null, scope: "diary", text: "Lyra.", timestamp: 2010,
      entrySequence: null, firstDurableEventSequence: lastEvent.sequence, audiencePlayerIds: null, captureVersion: 1,
      dialogueKind: null, gameTurnId: intent.turnId, gameTurnTranscriptOrdinal: 2,
    },
    {
      gameId: "diary-vis", round: 1, phase: Phase.DIARY_ROOM, fromPlayerId: "House -> Lyra", speakerPlayerId: null,
      toPlayerIds: JSON.stringify(["p2"]), scope: "diary", text: "Lyra, who is next?", timestamp: 2020,
      entrySequence: null, firstDurableEventSequence: lastEvent.sequence, audiencePlayerIds: null, captureVersion: 1,
      dialogueKind: null, gameTurnId: intent.turnId, gameTurnTranscriptOrdinal: 3,
    },
    {
      gameId: "diary-vis", round: 1, phase: Phase.DIARY_ROOM, fromPlayerId: "p2", speakerPlayerId: "p2",
      toPlayerIds: null, scope: "diary", text: "Atlas.", timestamp: 2030,
      entrySequence: null, firstDurableEventSequence: lastEvent.sequence, audiencePlayerIds: null, captureVersion: 1,
      dialogueKind: null, gameTurnId: intent.turnId, gameTurnTranscriptOrdinal: 4,
    },
  ]).returning();

  await publishDiaryHighlightRevision(db, "diary-vis", "producer-multi", {
    expectedRevision: 0,
    source: "producer",
    exchangeKeys: [`${inserted[0]!.id}:${inserted[1]!.id}`, `${inserted[2]!.id}:${inserted[3]!.id}`],
  });

  const catalog = await readReplayVisualSceneCatalog(db, "diary-vis");
  const diaryCandidates = catalog.scenes.filter((scene) => scene.roomId === "diary");
  expect(diaryCandidates).toHaveLength(2);
  expect(new Set(diaryCandidates.map((scene) => scene.boundarySequence)).size).toBe(2);
  expect(new Set(diaryCandidates.map((scene) => scene.key)).size).toBe(2);
  expect(diaryCandidates.map((scene) => scene.participants[0]?.id).sort()).toEqual(["p1", "p2"]);
});
