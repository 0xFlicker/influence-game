import { beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { HOUSE_VOICE, assignPlayerVoice } from "@influence/engine/voice-catalog";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB, withTestDiscordAnnouncementChannel } from "./test-utils.js";
import { storeJson, readPayload } from "../services/payload-storage.js";
import { audioRecipe, audioSourceHash, type AudioSourceManifest } from "../services/audio-source.js";
import { sha256StableJson } from "../services/stable-hash.js";
import { runAudioTrack, retryAudioTrack } from "../services/audio-tracks.js";
import { AudioProviderFailure, type AudioProvider } from "../services/audio-provider.js";
import { audioRange, readAudioPublication, readPublishedAudioBytes } from "../services/audio-publication.js";
let db: DrizzleDB;
beforeEach(async () => { db = await setupTestDB(); });
async function fixture() {
  const gameId = "audio-fixture";
  await db.insert(schema.games).values({ id: gameId, slug: gameId, gameKind: "werewolf", status: "completed", config: '{"visibility":"public"}' });
  const voices = { house: HOUSE_VOICE, player: assignPlayerVoice("agent", "female", "ara") };
  const source: AudioSourceManifest = { version: 1, gameId, throughEventSequence: 20, lines: [
    { momentId: "speech", speakerId: "player", text: "I saw a wolf.", synthesisText: "<soft>I saw a wolf.</soft>", context: "speech", eventSequence: 10, audiences: ["mystery", "omniscient"] },
    { momentId: "thought", speakerId: "player", text: "I should tell them.", synthesisText: "<higher-pitch>I should tell them.</higher-pitch>", context: "thinking", eventSequence: 10, audiences: ["omniscient"] },
  ] };
  const [track] = await db.insert(schema.gameAudioTracks).values({ gameId, mode: "backfill", voices: await storeJson(voices), manifest: await storeJson(source), budgetUsd: 1, throughEventSequence: 20 }).returning();
  for (const line of source.lines) {
    const recipe = audioRecipe(line, voices.player);
    await db.insert(schema.gameAudioClips).values({ trackId: track!.id, momentId: line.momentId, sourceHash: audioSourceHash(line), recipeHash: sha256StableJson(recipe), recipe: await storeJson(recipe) });
  }
  return track!;
}
const success: AudioProvider = async recipe => ({ bytes: new TextEncoder().encode(`mock MP3 ${recipe.synthesisText}`), durationMs: 1234, evidence: { status: 200 } });
test("existing Influence audio gains game-local live coordinates without changing stored evidence", async () => {
  const gameId = "audio-live-coordinates", otherGameId = "audio-other-game";
  await db.insert(schema.games).values([gameId, otherGameId].map(id => ({ id, slug: id, gameKind: "influence" as const, status: "in_progress" as const, config: '{"visibility":"public"}' })));
  const entries = await db.insert(schema.transcripts).values([
    { gameId, entrySequence: 11, text: "Player speech" },
    { gameId, entrySequence: 12, text: "House announcement" },
    { gameId, entrySequence: null, text: "Legacy speech" },
    { gameId: otherGameId, entrySequence: 99, text: "Other game" },
  ].map(row => ({ ...row, round: 1, phase: "lobby", timestamp: Date.now() }))).returning();
  const voices = { house: HOUSE_VOICE, player: assignPlayerVoice("agent", "female", "ara") };
  const source: AudioSourceManifest = { version: 1, gameId, throughEventSequence: 20, lines: [
    { momentId: "speech", transcriptId: String(entries[0]!.id), speakerId: "player", context: "speech" },
    { momentId: "thought", transcriptId: String(entries[0]!.id), speakerId: "player", context: "thinking" },
    { momentId: "house", transcriptId: String(entries[1]!.id), speakerId: "house", context: "speech" },
    { momentId: "legacy", transcriptId: String(entries[2]!.id), speakerId: "player", context: "speech" },
    { momentId: "foreign", transcriptId: String(entries[3]!.id), speakerId: "player", context: "speech" },
    { momentId: "event", speakerId: "house", context: "speech" },
  ].map(({ transcriptId, ...line }) => ({ ...line, context: line.context as "speech" | "thinking", text: line.momentId, synthesisText: line.momentId,
    eventSequence: 10, audiences: ["public"], watch: { public: { kind: "influence", ...(transcriptId && { transcriptId }), eventSequence: 10,
      actorId: line.speakerId === "house" ? null : line.speakerId, part: line.context as "speech" | "thinking" } } })) };
  const [track] = await db.insert(schema.gameAudioTracks).values({ gameId, mode: "backfill", voices: await storeJson(voices), manifest: await storeJson(source), budgetUsd: 1, throughEventSequence: 20 }).returning();
  for (const line of source.lines) {
    const recipe = audioRecipe(line, line.speakerId === "house" ? voices.house : voices.player);
    await db.insert(schema.gameAudioClips).values({ trackId: track!.id, momentId: line.momentId, sourceHash: audioSourceHash(line), recipeHash: sha256StableJson(recipe), recipe: await storeJson(recipe) });
  }
  await runAudioTrack(db, success);
  await db.update(schema.gameAudioTracks).set({ mode: "live" }).where(eq(schema.gameAudioTracks.id, track!.id));
  const before = { tracks: await db.select().from(schema.gameAudioTracks), clips: await db.select().from(schema.gameAudioClips), versions: await db.select().from(schema.gameAudioVersions) };
  const bytes = await Promise.all(before.versions.map(version => readPayload(version.audio)));
  const publication = await readAudioPublication(db, gameId, "public", true, true);
  expect(publication!.clips).toHaveLength(6);
  for (const [index, line] of source.lines.entries()) {
    expect(publication!.clips[index]!.watch).toEqual({ ...line.watch!.public!, ...(index < 3 && { entrySequence: index === 2 ? 12 : 11 }) });
  }
  expect((await readAudioPublication(db, gameId, "public", false, true))!.clips.map(clip => clip.momentId)).toEqual(["speech", "house", "legacy", "foreign", "event"]);
  expect(await readAudioPublication(db, gameId, "omniscient", true)).toBeNull();
  for (const clip of publication!.clips) {
    const index = before.versions.findIndex(version => version.id === clip.versionId);
    expect(clip.sha256).toBe(before.versions[index]!.audio.sha256);
    expect(await readPublishedAudioBytes(db, gameId, clip.versionId, "public", true)).toEqual(bytes[index]!);
  }
  expect({ tracks: await db.select().from(schema.gameAudioTracks), clips: await db.select().from(schema.gameAudioClips), versions: await db.select().from(schema.gameAudioVersions) }).toEqual(before);
  expect(await readPayload(track!.manifest!)).toEqual(await readPayload(before.tracks[0]!.manifest!));
});
test("complete tracks publish durable bytes with audience and thinking filtering", async () => {
  const track = await fixture();
  expect(await readAudioPublication(db, track.gameId, "omniscient", true)).toBeNull();
  expect(await runAudioTrack(db, success)).toBe(true);
  expect(await runAudioTrack(db, success)).toBe(false);
  const full = await readAudioPublication(db, track.gameId, "omniscient", true, true);
  expect(full?.clips).toHaveLength(2);
  expect((await readAudioPublication(db, track.gameId, "mystery", false, true))?.clips.map(c => c.momentId)).toEqual(["speech"]);
  const thought = full!.clips.find(c => c.momentId === "thought")!;
  expect(await readPublishedAudioBytes(db, track.gameId, thought.versionId, "mystery", false)).toBeNull();
  expect(await readPublishedAudioBytes(db, track.gameId, thought.versionId, "omniscient", false)).toBeNull();
  expect(await readPublishedAudioBytes(db, track.gameId, thought.versionId, "omniscient", true)).not.toBeNull();
  const [version] = await db.select().from(schema.gameAudioVersions);
  expect(version!.audio.storage).toBe("private-payload-v1");
  expect((await readPayload(version!.audio)).length).toBeGreaterThan(0);
  await db.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(eq(schema.games.id, track.gameId));
  expect(await readPublishedAudioBytes(db, track.gameId, thought.versionId, "omniscient", true)).toBeNull();
});
test("terminal failure preserves ready clips and explicit retry generates only missing audio", async () => {
  const track = await fixture(); let calls = 0;
  await runAudioTrack(db, async recipe => { if (++calls === 2) throw new AudioProviderFailure("unavailable", false, { status: 400 }); return success(recipe); });
  expect((await db.select().from(schema.gameAudioVersions))).toHaveLength(1);
  expect(await readAudioPublication(db, track.gameId, "omniscient", true)).toBeNull();
  expect((await db.select().from(schema.games))[0]!.status).toBe("completed");
  await retryAudioTrack(db, track.gameId, track.id);
  await runAudioTrack(db, async recipe => { calls++; return success(recipe); });
  expect(calls).toBe(3);
  expect((await db.select().from(schema.gameAudioVersions))).toHaveLength(2);
});
test("unknown dispatch after lease expiry does not automatically spend again", async () => {
  const track = await fixture();
  await db.update(schema.gameAudioTracks).set({ status: "running", leaseId: crypto.randomUUID(), leaseExpiresAt: new Date(0) }).where(eq(schema.gameAudioTracks.id, track.id));
  await db.update(schema.gameAudioClips).set({ status: "generating", attempts: 1 }).where(eq(schema.gameAudioClips.trackId, track.id));
  let calls = 0; await runAudioTrack(db, async recipe => { calls++; return success(recipe); });
  expect(calls).toBe(0);
  expect((await db.select().from(schema.gameAudioTracks))[0]!.status).toBe("failed");
});
test("concurrent workers cannot dispatch the same track", async () => {
  const track = await fixture(); let release!: () => void; let enter!: () => void;
  const entered = new Promise<void>(r => { enter = r; }); const gate = new Promise<void>(r => { release = r; });
  const first = runAudioTrack(db, async recipe => { enter(); await gate; return success(recipe); });
  await entered;
  expect(await runAudioTrack(db, success)).toBe(false);
  release(); await first;
  expect((await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track.id)))[0]!.status).toBe("ready");
});
test("single byte ranges support offsets, suffixes and reject malformed requests", () => {
  expect(audioRange("bytes=2-5", 10)).toEqual({ start: 2, end: 5 });
  expect(audioRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
  expect(audioRange("bytes=4-", 10)).toEqual({ start: 4, end: 9 });
  for (const range of ["bytes=-0", "bytes=20-", "bytes=4-2", "bytes=0-2,4-5", "bytes=-"]) expect(audioRange(range, 10)).toBeNull();
});

test("real Werewolf production moments produce a complete frozen audio backfill", async () => {
  const { completedWerewolfResultsFixture } = await import("@influence/engine/fixtures/werewolf-results");
  const { previewAudioTrack, queueAudioBackfill } = await import("../services/audio-tracks.js");
  const gameId = "audio-source-wolf", events = await completedWerewolfResultsFixture("saved",gameId,2);
  await db.insert(schema.users).values({id:"producer"});
  await db.insert(schema.games).values({id:gameId,slug:gameId,gameKind:"werewolf",status:"completed",startedAt:"2026-10-24T00:00:00.000Z",config:"{}"});
  await db.insert(schema.werewolfEvents).values(events.map(event => ({gameId,sequence:event.sequence,event})));
  const preview = await previewAudioTrack(db,gameId);
  expect(preview.source.lines.length).toBeGreaterThan(1);
  expect(preview.voices.house!.voiceId).toBe("helios");
  expect(Object.entries(preview.voices).filter(([id]) => id !== "house").every(([,voice]) => voice.voiceId !== "helios")).toBe(true);
  expect((await db.select().from(schema.gameAudioTracks))).toHaveLength(0);
  await expect(queueAudioBackfill(db,gameId,"producer","stale")).rejects.toThrow("changed");
  const id = await queueAudioBackfill(db,gameId,"producer",preview.previewHash);
  expect(await queueAudioBackfill(db,gameId,"producer",preview.previewHash)).toBe(id);
  await runAudioTrack(db,success);
  expect((await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id,id)))[0]!.status).toBe("ready");
  expect((await readAudioPublication(db,gameId,"omniscient",true))!.clips).toHaveLength(preview.source.lines.filter(line => line.audiences.includes("omniscient")).length);
}, 30_000);

test("live final audio failure holds the accepted game, retries missing clips and resumes explicitly", async () => {
  const {completedWerewolfResultsFixture} = await import("@influence/engine/fixtures/werewolf-results");
  const {freezeLiveAudio,ensureLiveAudio,pauseLiveAudio,resumeLiveAudio} = await import("../services/audio-live.js");
  const {completeWerewolfAudioGame} = await import("../services/werewolf-games.js");
  const {audioReadySequence} = await import("../services/audio-frontier.js");
  const gameId="audio-live-final",epoch=crypto.randomUUID(),events=await completedWerewolfResultsFixture("saved",gameId,2);
  await db.insert(schema.games).values({id:gameId,slug:gameId,gameKind:"werewolf",status:"in_progress",startedAt:new Date().toISOString(),config:'{"audioMode":true}'});
  await db.insert(schema.werewolfEvents).values(events.map(event=>({gameId,sequence:event.sequence,event})));
  await db.insert(schema.gameRunOwners).values({id:crypto.randomUUID(),gameId,ownerEpoch:epoch,processId:"audio-test",expiresAt:new Date(Date.now()+60_000).toISOString()});
  await freezeLiveAudio(db,gameId);
  let finished=false;
  const boundary=ensureLiveAudio(db,gameId,epoch).then(()=>{finished=true;return null;},error=>error);
  for (let i=0;i<100;i++) {
    const [track]=await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.gameId,gameId));
    if (track?.status==="queued") break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  expect(finished).toBe(false);
  expect(await audioReadySequence(db,gameId)).toBe(0);
  const {readWerewolfWatch}=await import("../services/werewolf-presentation.js");
  const held=await readWerewolfWatch(db,gameId,"mystery",1,32);
  expect(held.moments).toEqual([]);expect(held.latestCursor).toBe(0);expect(held.playback).toEqual([]);
  await runAudioTrack(db,async()=>{throw new AudioProviderFailure("provider down",false,{status:400});});
  expect((await boundary)?.message).toBe("provider down");
  await pauseLiveAudio(db,gameId,epoch);
  expect((await db.select().from(schema.games).where(eq(schema.games.id,gameId)))[0]!.status).toBe("suspended");
  expect((await db.select().from(schema.werewolfEvents).where(eq(schema.werewolfEvents.gameId,gameId)))).toHaveLength(events.length);
  await expect(resumeLiveAudio(db,gameId,epoch)).rejects.toThrow("changed");
  const [track]=await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.gameId,gameId));
  await retryAudioTrack(db,gameId,track!.id);await runAudioTrack(db,success);
  expect(await audioReadySequence(db,gameId)).toBe(events.at(-1)!.sequence);
  expect((await db.select().from(schema.games).where(eq(schema.games.id,gameId)))[0]!.status).toBe("suspended");
  await resumeLiveAudio(db,gameId,epoch);
  const {claimWerewolfGame}=await import("../services/werewolf-games.js");
  const claimed=await claimWerewolfGame(db,gameId,"recovery-test");
  expect(claimed.ok).toBe(true);if(!claimed.ok) throw new Error(claimed.error);
  await ensureLiveAudio(db,gameId,claimed.claim.ownerEpoch);
  await withTestDiscordAnnouncementChannel(() => completeWerewolfAudioGame(db, gameId, claimed.claim.ownerEpoch));
  expect((await db.select().from(schema.games).where(eq(schema.games.id,gameId)))[0]!.status).toBe("completed");
  expect((await db.select().from(schema.gameAudioTracks))).toHaveLength(1);
  expect(await db.select({ kind: schema.discordAnnouncementJobs.kind }).from(schema.discordAnnouncementJobs)
    .where(eq(schema.discordAnnouncementJobs.gameId, gameId))).toEqual([{ kind: "finish" }]);
}, 30_000);

test("cancellation stops a claimed track before another paid dispatch",async()=>{
  const track=await fixture();let calls=0;
  await runAudioTrack(db,async recipe=>{calls++;await db.update(schema.games).set({status:"cancelled"}).where(eq(schema.games.id,track.gameId));return success(recipe);});
  expect(calls).toBe(1);
  expect((await db.select().from(schema.gameAudioTracks))[0]!.status).toBe("failed");
});

test("HTTP ranges recheck audience permissions for every media request",async()=>{
 const {createAudioRoutes}=await import("../routes/audio.js");
 const track=await fixture();await runAudioTrack(db,success);const app=createAudioRoutes(db);
 const full=(await readAudioPublication(db,track.gameId,"omniscient",true))!;
 const publicClip=(await readAudioPublication(db,track.gameId,"mystery",false))!.clips[0]!;
 const privateClip=full.clips.find(c=>c.versionId!==publicClip.versionId)!;
 const response=await app.request(publicClip.url,{headers:{Range:"bytes=2-5"}});
 expect(response.status).toBe(206);expect(response.headers.get("content-length")).toBe("4");expect((await response.arrayBuffer()).byteLength).toBe(4);
 expect((await app.request(privateClip.url.replace("omniscient","mystery"))).status).toBe(404);
 expect((await app.request(privateClip.url.replace("thinking=on","thinking=off"))).status).toBe(404);
 expect((await app.request(publicClip.url,{headers:{Range:"bytes=99999-"}})).status).toBe(416);
});

test("audio source keeps accepted night speech tags at their later reveal",async()=>{
 const {completedCurrentWerewolfFixture}=await import("@influence/engine/fixtures/werewolf-results");
 const {readAudioSource}=await import("../services/audio-source.js");
 const {compileAudioDelivery}=await import("@influence/engine/audio-delivery");
 const gameId="audio-tag-source",events=await completedCurrentWerewolfFixture(gameId,10);
 await db.insert(schema.games).values({id:gameId,slug:gameId,gameKind:"werewolf",status:"completed",startedAt:new Date().toISOString(),config:"{}"});
 await db.insert(schema.werewolfEvents).values(events.map(event=>({gameId,sequence:event.sequence,event})));
 const before=await readAudioSource(db,gameId);
 const line=before.lines.find(line=>line.context==="night-speech" && line.annotationSequence!==line.eventSequence);
 if (!line) throw new Error("Fixture must include a spoken private night decision");
 const delivery=compileAudioDelivery(`<soft>${line.text}</soft>`,"night-speech");
 await db.insert(schema.providerLogicalCalls).values({id:"night-call",gameId,actorId:line.speakerId,actorName:"Player",actorRole:"player",action:"werewolf.protect",semanticCoordinate:{version:1,kind:"werewolf_action",eventSequence:line.annotationSequence},semanticCoordinateHash:"fixture",acceptedAttemptId:"fixture-attempt",acceptedCatalogId:"openai:gpt-6-sol",acceptedValue:await storeJson({text:line.text}),acceptedValueSha256:sha256StableJson({text:line.text}),acceptedAt:new Date().toISOString(),audioDelivery:await storeJson({version:1,fields:[{path:["text"],delivery}]})});
 const after=await readAudioSource(db,gameId);
 expect(after.lines.find(row=>row.momentId===line.momentId)?.synthesisText).toBe(delivery.synthesisText);
 expect(after.lines.find(row=>row.momentId===line.momentId)?.text).toBe(line.text);
 // Older private annotations can contain unsupported wrappers. Clean new
 // synthesis from them without replacing the saved annotation or source text.
 const historical = {...delivery, synthesisText:`<warm>${delivery.synthesisText}</warm>`};
 await db.update(schema.providerLogicalCalls).set({audioDelivery:await storeJson({version:1,fields:[{path:["text"],delivery:historical}]})}).where(eq(schema.providerLogicalCalls.id,"night-call"));
 const cleaned=await readAudioSource(db,gameId);
 expect(cleaned.lines.find(row=>row.momentId===line.momentId)?.synthesisText).toBe(delivery.synthesisText);
 expect(cleaned.lines.find(row=>row.momentId===line.momentId)?.text).toBe(line.text);
});

test("a newly started Influence audio game can pass its empty accepted prefix",async()=>{
 const {insertGame,insertOwner}=await import("./durable-run-test-utils.js");
 const {freezeLiveAudio,ensureLiveAudio}=await import("../services/audio-live.js");
 const gameId=await insertGame(db,{id:"audio-empty-prefix",status:"in_progress"});
 await db.update(schema.games).set({config:'{"audioMode":true}'}).where(eq(schema.games.id,gameId));
 const epoch=await insertOwner(db,gameId);await freezeLiveAudio(db,gameId);
 await ensureLiveAudio(db,gameId,epoch);
 expect((await db.select().from(schema.gameAudioTracks))[0]!.readyEventSequence).toBe(0);
 expect((await db.select().from(schema.gameAudioClips))).toHaveLength(0);
});

test("new alliance narration at an already-ready event head waits for its own audio without regenerating earlier clips", async () => {
  const { seedFormatAwareGameViewerFixtures } = await import("../e2e/format-aware-game-viewer-fixture.js");
  const { insertOwner } = await import("./durable-run-test-utils.js");
  const { freezeLiveAudio, ensureLiveAudio } = await import("../services/audio-live.js");
  const { readAudioSource } = await import("../services/audio-source.js");
  await seedFormatAwareGameViewerFixtures(db);
  const gameId = "e2e-dark-coral-horn";
  const [game] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
  await db.update(schema.games).set({ status: "in_progress", config: JSON.stringify({ ...JSON.parse(game!.config), audioMode: true }) }).where(eq(schema.games.id, gameId));
  const epoch = await insertOwner(db, gameId, { expiresAt: new Date(Date.now() + 60_000).toISOString() });
  await freezeLiveAudio(db, gameId);
  const head = (await readAudioSource(db, gameId, true)).throughEventSequence;
  const seats = await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, gameId));
  const members = seats.slice(0, 2).map(seat => seat.id);
  const originalRows = await db.select().from(schema.transcripts).where(eq(schema.transcripts.gameId, gameId));
  const lastOriginal = Math.max(...originalRows.map(row => row.entrySequence ?? 0));
  const [anchor] = await db.insert(schema.transcripts).values({ gameId, round: 1, phase: "FORMAT_MINGLE", scope: "huddle", text: "Our promises still matter.",
    fromPlayerId: members[0], speakerPlayerId: members[0], toPlayerIds: JSON.stringify(members.slice(1)), timestamp: Date.now(), entrySequence: lastOriginal + 1,
    firstDurableEventSequence: head, audiencePlayerIds: members, captureVersion: 1, dialogueKind: "huddle_speech",
    safeContext: { version: 1, sessionId: "meeting-ab", allianceId: "ab", allianceName: "Night Shift", sessionAudiencePlayerIds: members } }).returning();
  const flush = async () => {
    const abort = new AbortController();
    let finished = false;
    const pending = ensureLiveAudio(db, gameId, epoch, abort.signal).then(() => { finished = true; return null; }, error => error);
    try {
      for (let index = 0; index < 500; index++) {
        const [track] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.gameId, gameId));
        if (track?.status === "queued" || finished) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(finished).toBeFalse();
      await runAudioTrack(db, success);
      expect(await pending).toBeNull();
    } finally { abort.abort(); await pending; }
  };
  await flush();
  const initial = await readAudioSource(db, gameId, true);
  const prior = await db.select().from(schema.gameAudioClips);
  const transcripts = await db.select().from(schema.transcripts).where(eq(schema.transcripts.gameId, gameId));
  const lastSequence = Math.max(...transcripts.map(row => row.entrySequence ?? 0));
  await db.insert(schema.transcripts).values({ gameId, round: anchor!.round, phase: anchor!.phase, scope: "system", text: "A shared pact, and competing promises.",
    timestamp: Date.now(), entrySequence: lastSequence + 1, firstDurableEventSequence: initial.throughEventSequence, audiencePlayerIds: [], captureVersion: 1,
    dialogueKind: "house_summary", safeContext: { version: 1, allianceIntroduction: { sessionId: "meeting-ab", allianceId: "ab", allianceName: "Night Shift",
      memberIds: members, beforeEntrySequence: anchor!.entrySequence! } } });
  expect((await readAudioSource(db, gameId, true)).throughEventSequence).toBe(initial.throughEventSequence);
  await flush();
  const after = await db.select().from(schema.gameAudioClips);
  expect(after).toHaveLength(prior.length + 1);
  for (const clip of prior) expect(after.find(row => row.id === clip.id)?.activeVersionId).toBe(clip.activeVersionId);
}, 30_000);

test("previewAudioTrack reports per-clip status counts across queued, partial-failure, interrupted, and ready tracks", async () => {
  const { previewAudioTrack, retryAudioTrack } = await import("../services/audio-tracks.js");
  const track = await fixture();

  const initialPreview = await previewAudioTrack(db, track.gameId);
  const totalClips = initialPreview.source.lines.length;
  expect(totalClips).toBeGreaterThanOrEqual(2);
  expect(initialPreview.existing).toHaveLength(1);
  expect(initialPreview.existing[0]).toMatchObject({
    id: track.id,
    status: "queued",
    clipCounts: {
      total: totalClips,
      ready: 0,
      pending: totalClips,
      generating: 0,
      failed: 0,
    },
  });

  // Complete first clip and fail second clip -> ready: 1, failed: 1
  let callIndex = 0;
  await runAudioTrack(db, async (recipe) => {
    callIndex++;
    if (callIndex === 1) return success(recipe);
    throw new AudioProviderFailure("fixture failure", false, {});
  }, undefined, track.id);

  const failedPreview = await previewAudioTrack(db, track.gameId);
  expect(failedPreview.existing[0]).toMatchObject({
    id: track.id,
    status: "failed",
    clipCounts: {
      total: totalClips,
      ready: 1,
      failed: 1,
      generating: 0,
      pending: totalClips - 2,
    },
  });

  // Simulate an interrupted mid-clip worker crash (clip left in generating without activeVersionId)
  const clipRows = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.trackId, track.id));
  const missingClip = clipRows.find((clip) => clip.activeVersionId === null)!;
  await db.update(schema.gameAudioClips).set({ status: "generating" }).where(eq(schema.gameAudioClips.id, missingClip.id));

  const interruptedPreview = await previewAudioTrack(db, track.gameId);
  expect(interruptedPreview.existing[0]).toMatchObject({
    id: track.id,
    status: "failed",
    clipCounts: {
      total: totalClips,
      ready: 1,
      failed: 0,
      generating: 1,
      pending: totalClips - 2,
    },
  });

  await retryAudioTrack(db, track.gameId, track.id);
  await runAudioTrack(db, success, undefined, track.id);
  const readyPreview = await previewAudioTrack(db, track.gameId);
  expect(readyPreview.existing[0]).toMatchObject({
    id: track.id,
    status: "ready",
    clipCounts: {
      total: totalClips,
      ready: totalClips,
      pending: 0,
      generating: 0,
      failed: 0,
    },
  });
});

test("backfill continues past isolated clip failures and circuit-breaks after 5 consecutive provider failures", async () => {
  const { previewAudioTrack, retryAudioTrack } = await import("../services/audio-tracks.js");
  const { HOUSE_VOICE, assignPlayerVoice } = await import("@influence/engine/voice-catalog");
  const { audioRecipe, audioSourceHash } = await import("../services/audio-source.js");

  // 1) Isolated clip #1 failure does not block clips #2 and #3 on a backfill track.
  const gameId = crypto.randomUUID();
  await db.insert(schema.games).values({ id: gameId, slug: `iso-${gameId.slice(0, 8)}`, gameKind: "werewolf", status: "completed", config: "{}" });
  const playerVoice = assignPlayerVoice("iso-player", "male", "orion");
  const voices = { house: HOUSE_VOICE, p1: playerVoice };
  const lines = [1, 2, 3].map((n) => ({
    momentId: `clip-${n}`,
    speakerId: "p1",
    context: "speech" as const,
    text: `Line ${n}`,
    synthesisText: `Line ${n}`,
    eventSequence: n * 10,
    audiences: ["public" as const],
  }));
  const [track] = await db.insert(schema.gameAudioTracks).values({
    gameId,
    mode: "backfill",
    voices: await storeJson(voices),
    manifest: await storeJson({ version: 1, gameId, throughEventSequence: 30, lines }),
    budgetUsd: 5,
    throughEventSequence: 30,
  }).returning();
  for (const line of lines) {
    const recipe = audioRecipe(line, playerVoice);
    await db.insert(schema.gameAudioClips).values({
      trackId: track!.id,
      momentId: line.momentId,
      sourceHash: audioSourceHash(line),
      recipeHash: sha256StableJson(recipe),
      recipe: await storeJson(recipe),
    });
  }

  let calls = 0;
  await runAudioTrack(db, async (recipe) => {
    calls++;
    if (recipe.text === "Line 1") throw new AudioProviderFailure("xAI audio request failed (400): invalid text", false, { status: 400 }, { status: 400 });
    return success(recipe);
  }, undefined, track!.id);

  expect(calls).toBe(3);
  const partial = await previewAudioTrack(db, gameId);
  expect(partial.existing[0]).toMatchObject({
    id: track!.id,
    status: "failed",
    error: "xAI audio request failed (400): invalid text",
    clipCounts: { total: 3, ready: 2, failed: 1, pending: 0, generating: 0 },
  });

  // Explicit retry generates only the 1 failed clip.
  await retryAudioTrack(db, gameId, track!.id);
  await runAudioTrack(db, async (recipe) => { calls++; return success(recipe); }, undefined, track!.id);
  expect(calls).toBe(4);
  const done = await previewAudioTrack(db, gameId);
  expect(done.existing[0]).toMatchObject({ status: "ready", clipCounts: { total: 3, ready: 3, failed: 0, pending: 0, generating: 0 } });

  // 2) 5 consecutive hard failures on the same provider trip the breaker and leave remaining clips pending.
  const breakerGameId = crypto.randomUUID();
  await db.insert(schema.games).values({ id: breakerGameId, slug: `brk-${breakerGameId.slice(0, 8)}`, gameKind: "werewolf", status: "completed", config: "{}" });
  const breakerLines = [1, 2, 3, 4, 5, 6, 7].map((n) => ({
    momentId: `brk-${n}`,
    speakerId: "p1",
    context: "speech" as const,
    text: `Breaker ${n}`,
    synthesisText: `Breaker ${n}`,
    eventSequence: n * 10,
    audiences: ["public" as const],
  }));
  const [breakerTrack] = await db.insert(schema.gameAudioTracks).values({
    gameId: breakerGameId,
    mode: "backfill",
    voices: await storeJson(voices),
    manifest: await storeJson({ version: 1, gameId: breakerGameId, throughEventSequence: 70, lines: breakerLines }),
    budgetUsd: 5,
    throughEventSequence: 70,
  }).returning();
  for (const line of breakerLines) {
    const recipe = audioRecipe(line, playerVoice);
    await db.insert(schema.gameAudioClips).values({
      trackId: breakerTrack!.id,
      momentId: line.momentId,
      sourceHash: audioSourceHash(line),
      recipeHash: sha256StableJson(recipe),
      recipe: await storeJson(recipe),
    });
  }

  let breakerCalls = 0;
  await runAudioTrack(db, async () => {
    breakerCalls++;
    throw new AudioProviderFailure("xAI audio request failed (400): bad request", false, { status: 400 }, { status: 400 });
  }, undefined, breakerTrack!.id);

  expect(breakerCalls).toBe(5);
  const breakerPreview = await previewAudioTrack(db, breakerGameId);
  expect(breakerPreview.existing[0]).toMatchObject({
    status: "failed",
    clipCounts: { total: 7, ready: 0, failed: 5, pending: 2, generating: 0 },
  });

  // 3) Local worker infrastructure errors (e.g. ENOSPC / missing binary) abort the track immediately
  // after 1 clip without purchasing more audio, while invalid provider MP3 bytes isolate only the bad clip.
  const localErrGameId = crypto.randomUUID();
  await db.insert(schema.games).values({ id: localErrGameId, slug: `loc-${localErrGameId.slice(0, 8)}`, gameKind: "werewolf", status: "completed", config: "{}" });
  const localLines = [1, 2, 3].map((n) => ({
    momentId: `loc-${n}`,
    speakerId: "p1",
    context: "speech" as const,
    text: `Local ${n}`,
    synthesisText: `Local ${n}`,
    eventSequence: n * 10,
    audiences: ["public" as const],
  }));
  const [localTrack] = await db.insert(schema.gameAudioTracks).values({
    gameId: localErrGameId,
    mode: "backfill",
    voices: await storeJson(voices),
    manifest: await storeJson({ version: 1, gameId: localErrGameId, throughEventSequence: 30, lines: localLines }),
    budgetUsd: 5,
    throughEventSequence: 30,
  }).returning();
  for (const line of localLines) {
    const recipe = audioRecipe(line, playerVoice);
    await db.insert(schema.gameAudioClips).values({
      trackId: localTrack!.id,
      momentId: line.momentId,
      sourceHash: audioSourceHash(line),
      recipeHash: sha256StableJson(recipe),
      recipe: await storeJson(recipe),
    });
  }

  let localErrCalls = 0;
  await runAudioTrack(db, async () => {
    localErrCalls++;
    throw new Error("ENOSPC: no space left on device");
  }, undefined, localTrack!.id);
  expect(localErrCalls).toBe(1);
  const localErrPreview = await previewAudioTrack(db, localErrGameId);
  expect(localErrPreview.existing[0]).toMatchObject({
    status: "failed",
    error: "ENOSPC: no space left on device",
    clipCounts: { total: 3, ready: 0, failed: 1, pending: 2, generating: 0 },
  });

  // Corrupt provider MP3 bytes (InvalidAudioArtifactError from ffprobe) isolate clip 1 and still finish clips 2-3.
  await retryAudioTrack(db, localErrGameId, localTrack!.id);
  let probeCalls = 0;
  await runAudioTrack(db, async (recipe) => {
    probeCalls++;
    if (recipe.text === "Local 1") {
      return { bytes: new TextEncoder().encode("not-a-valid-mp3"), evidence: { fixture: true } };
    }
    return success(recipe);
  }, undefined, localTrack!.id);
  expect(probeCalls).toBe(3);
  const corruptPreview = await previewAudioTrack(db, localErrGameId);
  expect(corruptPreview.existing[0]).toMatchObject({
    status: "failed",
    clipCounts: { total: 3, ready: 2, failed: 1, pending: 0, generating: 0 },
  });

  // 4) Local measureAudio() infrastructure failure (e.g. broken TMPDIR / mkdtemp ENOENT) also aborts immediately
  // after 1 clip rather than isolating and buying clips 2-3.
  const probeInfraGameId = crypto.randomUUID();
  await db.insert(schema.games).values({ id: probeInfraGameId, slug: `pinf-${probeInfraGameId.slice(0, 8)}`, gameKind: "werewolf", status: "completed", config: "{}" });
  const [probeInfraTrack] = await db.insert(schema.gameAudioTracks).values({
    gameId: probeInfraGameId,
    mode: "backfill",
    voices: await storeJson(voices),
    manifest: await storeJson({ version: 1, gameId: probeInfraGameId, throughEventSequence: 30, lines: localLines }),
    budgetUsd: 5,
    throughEventSequence: 30,
  }).returning();
  for (const line of localLines) {
    const recipe = audioRecipe(line, playerVoice);
    await db.insert(schema.gameAudioClips).values({
      trackId: probeInfraTrack!.id,
      momentId: line.momentId,
      sourceHash: audioSourceHash(line),
      recipeHash: sha256StableJson(recipe),
      recipe: await storeJson(recipe),
    });
  }

  let probeInfraCalls = 0;
  const previousTmpDir = process.env.TMPDIR;
  process.env.TMPDIR = `/nonexistent-house-audio-tmp-${crypto.randomUUID()}`;
  try {
    await runAudioTrack(db, async (recipe) => {
      probeInfraCalls++;
      return { bytes: (await success(recipe)).bytes, evidence: { fixture: true } };
    }, undefined, probeInfraTrack!.id);
  } finally {
    if (previousTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpDir;
  }
  expect(probeInfraCalls).toBe(1);
  const probeInfraPreview = await previewAudioTrack(db, probeInfraGameId);
  expect(probeInfraPreview.existing[0]).toMatchObject({
    status: "failed",
    clipCounts: { total: 3, ready: 0, failed: 0, pending: 2, generating: 1 },
  });

  // 5) Provider circuit breaker persists across delayed requeues (e.g. 503 with Retry-After > defer threshold)
  // so a sustained outage trips at 5 consecutive failed clips instead of retrying every remaining clip.
  const delayedBreakerGameId = crypto.randomUUID();
  await db.insert(schema.games).values({ id: delayedBreakerGameId, slug: `dbrk-${delayedBreakerGameId.slice(0, 8)}`, gameKind: "werewolf", status: "completed", config: "{}" });
  const delayedBreakerLines = [1, 2, 3, 4, 5, 6, 7].map((n) => ({
    momentId: `dbrk-${n}`,
    speakerId: "p1",
    context: "speech" as const,
    text: `Delayed breaker ${n}`,
    synthesisText: `Delayed breaker ${n}`,
    eventSequence: n * 10,
    audiences: ["public" as const],
  }));
  const [delayedBreakerTrack] = await db.insert(schema.gameAudioTracks).values({
    gameId: delayedBreakerGameId,
    mode: "backfill",
    voices: await storeJson(voices),
    manifest: await storeJson({ version: 1, gameId: delayedBreakerGameId, throughEventSequence: 70, lines: delayedBreakerLines }),
    budgetUsd: 5,
    throughEventSequence: 70,
  }).returning();
  for (const line of delayedBreakerLines) {
    const recipe = audioRecipe(line, playerVoice);
    await db.insert(schema.gameAudioClips).values({
      trackId: delayedBreakerTrack!.id,
      momentId: line.momentId,
      sourceHash: audioSourceHash(line),
      recipeHash: sha256StableJson(recipe),
      recipe: await storeJson(recipe),
    });
  }

  let delayedBreakerCalls = 0;
  let invocations = 0;
  while (invocations < 30) {
    invocations++;
    await db.update(schema.gameAudioTracks).set({ retryAfterAt: null }).where(eq(schema.gameAudioTracks.id, delayedBreakerTrack!.id));
    await runAudioTrack(
      db,
      async () => {
        delayedBreakerCalls++;
        throw new AudioProviderFailure("xAI audio request failed (503)", true, { status: 503 }, { status: 503, retryAfterMs: 90_000 });
      },
      undefined,
      delayedBreakerTrack!.id,
      { deferBackoffThresholdMs: 65_000 },
    );
    const [row] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, delayedBreakerTrack!.id));
    if (row!.status === "failed") break;
  }
  // 5 clips x 3 attempts each = 15 calls total; clips 6 and 7 are never dispatched.
  expect(delayedBreakerCalls).toBe(15);
  const delayedBreakerPreview = await previewAudioTrack(db, delayedBreakerGameId);
  expect(delayedBreakerPreview.existing[0]).toMatchObject({
    status: "failed",
    clipCounts: { total: 7, ready: 0, failed: 5, pending: 2, generating: 0 },
  });

  // Explicit retryAudioTrack resets the failed clips and failure streak, allowing a recovered provider to finish.
  await retryAudioTrack(db, delayedBreakerGameId, delayedBreakerTrack!.id);
  await runAudioTrack(db, success, undefined, delayedBreakerTrack!.id, { deferBackoffThresholdMs: 65_000 });
  const recoveredDelayedPreview = await previewAudioTrack(db, delayedBreakerGameId);
  expect(recoveredDelayedPreview.existing[0]).toMatchObject({
    status: "ready",
    clipCounts: { total: 7, ready: 7, failed: 0, pending: 0, generating: 0 },
  });

  // 6) A successful clip mid-run resets the reconstructed failure streak across subsequent delayed requeues.
  const streakResetGameId = crypto.randomUUID();
  await db.insert(schema.games).values({ id: streakResetGameId, slug: `srst-${streakResetGameId.slice(0, 8)}`, gameKind: "werewolf", status: "completed", config: "{}" });
  const [streakResetTrack] = await db.insert(schema.gameAudioTracks).values({
    gameId: streakResetGameId,
    mode: "backfill",
    voices: await storeJson(voices),
    manifest: await storeJson({ version: 1, gameId: streakResetGameId, throughEventSequence: 70, lines: delayedBreakerLines }),
    budgetUsd: 5,
    throughEventSequence: 70,
  }).returning();
  for (const line of delayedBreakerLines) {
    const recipe = audioRecipe(line, playerVoice);
    await db.insert(schema.gameAudioClips).values({
      trackId: streakResetTrack!.id,
      momentId: line.momentId,
      sourceHash: audioSourceHash(line),
      recipeHash: sha256StableJson(recipe),
      recipe: await storeJson(recipe),
    });
  }
  const seenOrder: string[] = [];
  let resetInvocations = 0;
  while (resetInvocations < 35) {
    resetInvocations++;
    await db.update(schema.gameAudioTracks).set({ retryAfterAt: null }).where(eq(schema.gameAudioTracks.id, streakResetTrack!.id));
    await runAudioTrack(
      db,
      async (recipe) => {
        if (!seenOrder.includes(recipe.text)) seenOrder.push(recipe.text);
        const ordinal = seenOrder.indexOf(recipe.text) + 1;
        // Clips 1-4 fail across delayed requeues, clip 5 succeeds (resetting streak),
        // clip 6 fails across delayed requeues (streak = 1, not 5), and clip 7 still runs and succeeds.
        if (ordinal === 5 || ordinal === 7) return success(recipe);
        throw new AudioProviderFailure("xAI audio request failed (503)", true, { status: 503 }, { status: 503, retryAfterMs: 90_000 });
      },
      undefined,
      streakResetTrack!.id,
      { deferBackoffThresholdMs: 65_000 },
    );
    const [row] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, streakResetTrack!.id));
    if (row!.status === "failed") break;
  }
  expect(seenOrder.length).toBe(7);
  const streakResetPreview = await previewAudioTrack(db, streakResetGameId);
  expect(streakResetPreview.existing[0]).toMatchObject({
    status: "failed",
    clipCounts: { total: 7, ready: 2, failed: 5, pending: 0, generating: 0 },
  });
});
