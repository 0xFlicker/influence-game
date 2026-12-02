import { loadPayloads, storeFields } from "../services/payload-storage.js";
import { beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { completedWerewolfResultsFixture as werewolfResultsFixture } from "@influence/engine/fixtures/werewolf-results";
import { cutInfluenceFixture } from "@influence/engine/house-cuts/fixtures";
import { insertGame, insertOwner, insertCanonicalEventRows } from "./durable-run-test-utils";
import { discoverCuts } from "@influence/engine/house-cuts/editorial";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { queueHouseCuts } from "../services/house-cut-queue.js";
import { runHouseCutJob } from "../services/house-cut-worker.js";
import { readHouseCuts } from "../services/house-cut-publication.js";
import { createGameResultsRoutes } from "../routes/game-results.js";
import { houseContent, validateHouseInput } from "../game-mcp/house-contracts.js";
let db: DrizzleDB;
beforeEach(async () => { db = await setupTestDB(); });
async function fixture() {
  const id = "cut-job-game", slug = "cut-job-slug";
  const events = await werewolfResultsFixture("village", id);
  await db.insert(schema.games).values({ id, slug, gameKind: "werewolf", status: "completed", config: '{"visibility":"public"}' });
  await db.insert(schema.werewolfEvents).values(events.map(event => ({ gameId: id, sequence: event.sequence, event })));
  return { id, slug };
}
const generate: NonNullable<Parameters<typeof runHouseCutJob>[1]> = async ({ source }) => ({
  report: await discoverCuts(source, async r => ({ decoded: { sourceHash: source.hash, windowId: r.window.id, candidates: [] }, kind: "fixture", costUsd: 0 }), { maxCalls: 100, maxInputBytesPerCall: 32000, maxOutputTokensPerCall: 4000 }), selection: { sourceHash: source.hash, windowId: "selection", candidates: [] },
});
test("completion enqueue is idempotent; direct reads and MCP never queue paid work", async () => {
  const { id, slug } = await fixture();
  const data = await readHouseCuts(db, slug);
  expect(data?.status).toBe("not_prepared");
  houseContent("read_game_cuts", data);
  validateHouseInput("read_game_cuts", { gameIdOrSlug: slug, audience: "mystery" });
  expect((await loadPayloads(db.select().from(schema.houseCutJobs)))).toHaveLength(0);
  await queueHouseCuts(db, id); await queueHouseCuts(db, id);
  expect((await loadPayloads(db.select().from(schema.houseCutJobs))).map(r => r.audience).sort()).toEqual(["mystery", "omniscient"]);
});
test("workers claim serially and publish only after validation, keeping audiences isolated", async () => {
  const { id, slug } = await fixture(); await queueHouseCuts(db, id);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; });
  const work = runHouseCutJob(db, async options => { entered(); await gate; return generate(options); });
  await started;
  expect(await runHouseCutJob(db, generate)).toBe(false);
  expect((await readHouseCuts(db, slug))?.publication).toBeNull();
  release(); await work; await runHouseCutJob(db, generate);
  for (const audience of ["mystery", "omniscient"] as const) {
    const result = await readHouseCuts(db, slug, audience);
    expect(result?.status).toBe("ready"); expect(result?.publication?.audience).toBe(audience);
    houseContent("read_game_cuts", result);
    expect(JSON.stringify(result)).not.toMatch(/journal|leaseToken|sourceHash|PRIVATE_|failure/);
  }
  expect(await runHouseCutJob(db, generate)).toBe(false);
  const [media] = await loadPayloads(db.select().from(schema.gamePostgameMedia).where(eq(schema.gamePostgameMedia.gameId, id)));
  expect(media?.status).toBe("queued");
  expect(media?.musicAssetId).toBe("werewolf-suno-trailer-v1");
});
test("hidden and cross-audience reads fail; linked Unlisted works without generation", async () => {
  const { id, slug } = await fixture();
  const app = createGameResultsRoutes(db);
  await db.update(schema.games).set({ config: '{"visibility":"unlisted"}' }).where(eq(schema.games.id, id));
  const response = await app.request(`/api/games/${slug}/cuts?audience=omniscient`);
  expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toContain("no-store");
  expect((await app.request(`/api/games/${slug}/cuts?audience=public`)).status).toBe(404);
  await db.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(eq(schema.games.id, id));
  expect((await app.request(`/api/games/${slug}/cuts`)).status).toBe(404);
  await queueHouseCuts(db, id);
  expect(await loadPayloads(db.select().from(schema.houseCutJobs))).toHaveLength(0);
});
test("hide during generation prevents publication ", async () => {
  const { id } = await fixture(); await queueHouseCuts(db, id);
  await runHouseCutJob(db, async options => {
    await db.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(eq(schema.games.id, id));
    return generate(options);
  });
  const jobs = await loadPayloads(db.select().from(schema.houseCutJobs));
  expect(jobs.some(j => j.status === "failed")).toBe(true);
  expect(jobs.every(j => j.publication === null)).toBe(true);
});
test("completion rollback leaves no job, Influence queues only one public job", async () => {
  const { id } = await fixture();
  await expect(db.transaction(async tx => { await queueHouseCuts(tx, id); throw Error("rollback"); })).rejects.toThrow();
  expect(await loadPayloads(db.select().from(schema.houseCutJobs))).toHaveLength(0);
  await db.update(schema.games).set({ gameKind: "influence" }).where(eq(schema.games.id, id));
  await queueHouseCuts(db, id);
  expect((await loadPayloads(db.select().from(schema.houseCutJobs))).map(j => j.audience)).toEqual(["public"]);
});

test("expired jobs resume saved work; unknown dispatches stop without calling a provider", async () => {
  const { id } = await fixture(); await queueHouseCuts(db, id);
  await runHouseCutJob(db, generate);
  const [ready] = await loadPayloads(db.select().from(schema.houseCutJobs).where(eq(schema.houseCutJobs.status, "ready")));
  await db.update(schema.houseCutJobs).set({status:"running",leaseUntil:new Date(0),createdAt:new Date(0)}).where(eq(schema.houseCutJobs.id,ready!.id));
  expect(await runHouseCutJob(db, generate)).toBe(true);
  await db.update(schema.houseCutJobs).set(await storeFields({ status: "running", leaseUntil: new Date("2000-01-01"),
    journal: { ...ready!.journal!, attempts: [{ windowId: "selection", reservedUsd: 0.2, intent: {
      coordinate: { actor: { name: "House", role: "house" }, action: "cut", semantic: { version: 1, kind: "durable_turn", turnId: "cut", subcallSlot: 0 } },
      attemptOrdinal: 1, attemptId: "interrupted", startedAt: "2000-01-01T00:00:00.000Z",
      preparedRequest: { transport: "fixture", providerProfileId: "openai", model: "gpt-6-luna", body: {} },
    } }] } }, { journal: "json-gzip" })).where(eq(schema.houseCutJobs.id, ready!.id));
  let invoked = false;
  await runHouseCutJob(db, async options => { invoked = true; return generate(options); });
  expect(invoked).toBe(false);
  const [failed] = await loadPayloads(db.select().from(schema.houseCutJobs).where(eq(schema.houseCutJobs.id,ready!.id)));
  expect(failed!.status).toBe("failed");
  expect(failed!.publication).toEqual(ready!.publication);
  expect(failed!.failure).toContain("unknown outcome");
});
test("MCP advertises and reads published Cuts without extra scopes or side effects", async () => {
  const { slug } = await fixture();
  const { ProductionGameMcpJsonRpcServer } = await import("../game-mcp/server");
  const { ProductionGameMcpReadModel } = await import("../game-mcp/read-model");
  const server = new ProductionGameMcpJsonRpcServer(new ProductionGameMcpReadModel(db), db, async () => ({clientScopes:["games:read"],hasProducerRole:false,hasModerationRole:false}));
  const auth = { userId:"cut-reader",clientId:"test",resource:"http://localhost:3000/mcp",scope:"games:read",scopes:["games:read"] as const,authProfile:"subject" as const,expiresAt:1800000000 };
  const listed = await server.handle({jsonrpc:"2.0",id:1,method:"tools/list"}, {...auth,scopes:[...auth.scopes]});
  expect(JSON.stringify(listed)).toContain('"name":"read_game_cuts"');
  const result = await server.handle({jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"read_game_cuts",arguments:{gameIdOrSlug:slug,audience:"mystery"}}}, {...auth,scopes:[...auth.scopes]});
  expect(result?.error).toBeUndefined();
  expect(JSON.stringify(result)).toContain('"status":"not_prepared"');
  expect(await loadPayloads(db.select().from(schema.houseCutJobs))).toHaveLength(0);
});


test("persisted Influence dialogue uses the same generation and publication path", async () => {
  const { events, dialogue } = cutInfluenceFixture();
  const id = await insertGame(db, { id: events[0]!.gameId, slug: "influence-cut-new", status: "completed" });
  const ownerEpoch = await insertOwner(db, id);
  await insertCanonicalEventRows(db, id, ownerEpoch, events);
  const roundStart = events.find(e => e.type === "round.started" && e.round === 1)!;
  await db.insert(schema.transcripts).values(dialogue.map((entry, index) => ({
    gameId: id, round: entry.round, phase: entry.phase, text: entry.text,
    timestamp: entry.timestamp, scope: entry.scope, speakerPlayerId: entry.speakerPlayerId,
    entrySequence: 367 + index, firstDurableEventSequence: roundStart.sequence, dialogueKind: entry.dialogueKind,
    thinking: "PRIVATE_THINKING_MUST_NOT_LEAVE",
  })));
  await queueHouseCuts(db, id);
  await runHouseCutJob(db, async options => {
    expect(options.source.game.kind).toBe("influence");
    expect(options.source.audience).toBe("public");
    expect(options.source.evidence.filter(e => e.content.kind === "dialogue")).toHaveLength(2);
    expect(JSON.stringify(options.source)).not.toContain("PRIVATE_THINKING");
    const report = await discoverCuts(options.source, async r => ({
      decoded: {
        sourceHash: options.source.hash,
        windowId: r.window.id,
        candidates: r.window.evidence.some(e => e.id === "i:dialogue:367") ? [{
          id: "rumor-cut",
          title: "The Rumor Cross-Examined",
          context: "A tense lobby exchange.",
          angle: "Direct questions beat rumors.",
          payoff: null,
          sourceRefs: ["i:dialogue:367", "i:dialogue:368"],
          quotes: [{ sourceRef: "i:dialogue:367", excerpt: dialogue[0]!.text }],
          rationale: "Fixture test candidate.",
        }] : [],
      },
      kind: "fixture",
      costUsd: 0,
    }), { maxCalls: 100, maxInputBytesPerCall: 32000, maxOutputTokensPerCall: 4000 });
    return {
      report,
      selection: { sourceHash: options.source.hash, windowId: "selection", candidates: report.candidates.map(c => c.proposal) },
    };
  });
  const result = await readHouseCuts(db, id);
  expect(result?.status).toBe("ready");
  expect(result?.publication?.audience).toBe("public");
  expect(result?.publication?.cuts[0]?.replayHref).toBe(`/games/influence-cut-new/replay/${roundStart.sequence}?cue=classic%3A367%3Adone`);
  expect(await readHouseCuts(db, id, "omniscient")).toBeNull();
});

test("existing published Influence cuts resolve verified moment links on read without rewriting storage or fabricating historical anchors", async () => {
  const { events, dialogue } = cutInfluenceFixture();
  const id = await insertGame(db, { id: events[0]!.gameId, slug: "influence-cut-existing", status: "completed" });
  const ownerEpoch = await insertOwner(db, id);
  await insertCanonicalEventRows(db, id, ownerEpoch, events);
  const roundStart = events.find(e => e.type === "round.started" && e.round === 1)!;
  await db.insert(schema.transcripts).values([
    {
      gameId: id, round: dialogue[0]!.round, phase: dialogue[0]!.phase, text: "Earlier lobby banter.",
      timestamp: dialogue[0]!.timestamp, scope: "public", speakerPlayerId: dialogue[0]!.speakerPlayerId,
      entrySequence: 366, firstDurableEventSequence: roundStart.sequence, dialogueKind: "public_speech",
    },
    {
      gameId: id, round: dialogue[0]!.round, phase: dialogue[0]!.phase, text: dialogue[0]!.text,
      timestamp: dialogue[0]!.timestamp + 1, scope: "public", speakerPlayerId: dialogue[0]!.speakerPlayerId,
      entrySequence: 367, firstDurableEventSequence: roundStart.sequence, dialogueKind: "public_speech",
    },
    {
      gameId: id, round: dialogue[1]!.round, phase: dialogue[1]!.phase, text: dialogue[1]!.text,
      timestamp: dialogue[1]!.timestamp + 2, scope: "public", speakerPlayerId: dialogue[1]!.speakerPlayerId,
      entrySequence: 368, firstDurableEventSequence: roundStart.sequence, dialogueKind: "public_speech",
    },
    {
      gameId: id, round: dialogue[1]!.round, phase: dialogue[1]!.phase, text: "Historical pre-durable speech.",
      timestamp: dialogue[1]!.timestamp + 3, scope: "public", speakerPlayerId: dialogue[1]!.speakerPlayerId,
      entrySequence: 400, firstDurableEventSequence: null, dialogueKind: "public_speech",
    },
  ]);

  const storedPublication = {
    version: "existing-v1",
    audience: "public" as const,
    cuts: [
      {
        id: "existing-v1-1",
        title: "A Rumor Gets Cross-Examined",
        context: "Mid-lobby confrontation.",
        angle: "Pinned published copy.",
        payoff: null,
        participants: [{ id: dialogue[0]!.speakerPlayerId!, name: "Lilith Voss" }],
        sourceRefs: ["i:dialogue:367", "i:dialogue:368"],
        replayHref: null,
        quotes: [{ name: "Lilith Voss", text: "Pinned published quote.", sourceRef: "i:dialogue:367" }],
      },
      {
        id: "existing-v1-2",
        title: "Historical Exchange Without Anchor",
        context: "Pre-durable dialogue.",
        angle: "Should keep full-replay fallback.",
        payoff: null,
        participants: [{ id: dialogue[1]!.speakerPlayerId!, name: "Kestrel" }],
        sourceRefs: ["i:dialogue:400"],
        replayHref: null,
        quotes: [{ name: "Kestrel", text: "Historical pre-durable speech.", sourceRef: "i:dialogue:400" }],
      },
    ],
  };

  await db.insert(schema.houseCutJobs).values(await storeFields({
    gameId: id,
    audience: "public" as const,
    status: "ready" as const,
    publication: storedPublication,
  }, { publication: "json-gzip" }));

  const app = createGameResultsRoutes(db);
  const httpRes = await app.request("/api/games/influence-cut-existing/cuts?audience=public");
  expect(httpRes.status).toBe(200);
  const body = await httpRes.json() as NonNullable<Awaited<ReturnType<typeof readHouseCuts>>>;
  houseContent("read_game_cuts", body);
  expect(body.publication?.cuts[0]?.replayHref).toBe(`/games/influence-cut-existing/replay/${roundStart.sequence}?cue=classic%3A367%3Adone`);
  expect(body.publication?.cuts[0]?.quotes).toEqual(storedPublication.cuts[0]!.quotes);
  expect(body.publication?.cuts[0]?.sourceRefs).toEqual(storedPublication.cuts[0]!.sourceRefs);
  expect(body.publication?.cuts[1]?.replayHref).toBeNull();

  // Stored DB publication was never mutated on read.
  const [persisted] = await loadPayloads(db.select().from(schema.houseCutJobs).where(eq(schema.houseCutJobs.gameId, id)));
  expect(persisted?.publication).toEqual(storedPublication);

  // Hidden/private visibility boundaries remain strictly enforced.
  await db.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(eq(schema.games.id, id));
  expect((await app.request("/api/games/influence-cut-existing/cuts?audience=public")).status).toBe(404);
});

for (const phase of ["before-dispatch", "accepted", "unknown"] as const) test(`shutdown preserves only replayable Cuts work: ${phase}`, async () => {
  const {id} = await fixture(); await queueHouseCuts(db, id);
  // Exercise one audience so the second worker claim resumes this exact job.
  await db.delete(schema.houseCutJobs).where(eq(schema.houseCutJobs.audience, "omniscient"));
  const controller = new AbortController();
  let jobId = "";
  await runHouseCutJob(db, async options => {
    const [running] = await loadPayloads(db.select().from(schema.houseCutJobs).where(eq(schema.houseCutJobs.status, "running")));
    jobId = running!.id;
    if (phase !== "before-dispatch") {
      const intent: import("@influence/engine").ProviderAttemptIntent = {
        coordinate: {actor:{name:"House",role:"house"},action:"cut",semantic:{version:1,kind:"durable_turn",turnId:"cut",subcallSlot:0}},
        attemptOrdinal:1,attemptId:"fixture",startedAt:new Date().toISOString(),
        preparedRequest:{transport:"fixture",providerProfileId:"openai",model:"gpt-6-luna",body:{}},
      };
      options.journal.attempts.push({windowId:"fixture",reservedUsd:0.1,intent,...(phase === "accepted" ? {terminal:{...intent,completedAt:intent.startedAt,latencyMs:0,outcome:{kind:"usable" as const},disposition:"accepted" as const,acceptedValue:{candidates:[]}}} : {})});
      await options.save(options.journal);
    }
    controller.abort(); controller.signal.throwIfAborted();
    return generate(options);
  }, controller.signal);
  const [stopped] = await loadPayloads(db.select().from(schema.houseCutJobs).where(eq(schema.houseCutJobs.id, jobId)));
  expect(stopped!.status).toBe(phase === "unknown" ? "failed" : "queued");
  expect(stopped!.leaseToken).toBeNull();
  expect(stopped!.publication).toBeNull();
  if (phase !== "unknown") {
    await runHouseCutJob(db, async options => {
      expect(options.journal).toEqual(stopped!.journal!);
      return generate(options);
    });
    const [resumed] = await loadPayloads(db.select().from(schema.houseCutJobs).where(eq(schema.houseCutJobs.id, jobId)));
    expect(resumed!.status).toBe("ready");
  }
});
