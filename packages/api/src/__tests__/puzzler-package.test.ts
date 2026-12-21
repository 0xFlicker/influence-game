import { test, expect, afterEach } from "bun:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { DEFAULT_MODEL_CATALOG_ID } from "@influence/engine";
import { schema } from "../db";
import { createSessionToken, type AuthEnv } from "../middleware/auth";
import { createGameEntryRoutes } from "../routes/game-entries";
import { createMemoryPublicProjectionStore } from "../services/public-read-projections";
import { createPuzzlerRoutes } from "../routes/puzzler";
import { createPuzzlerLibraryRoutes } from "../routes/puzzler-library";
import { runSingleGameWorker } from "../scripts/run-single-game";
import { executeAsyncJob } from "../services/async-job-runner";
import { flushPendingCloudDispatches, setCloudJobTransportForTests } from "../services/cloud-job-dispatcher";
import { storePayload } from "../services/payload-storage";
import { setupTestDB } from "./test-utils";
import { grantTestAuthority } from "./rbac-fixtures";

const original = { JWT_SECRET: process.env.JWT_SECRET, OPENAI_API_KEY: process.env.OPENAI_API_KEY, HOUSE_GAME_LAUNCH_QUEUE_URL: process.env.HOUSE_GAME_LAUNCH_QUEUE_URL };
afterEach(() => {
  setCloudJobTransportForTests(null);
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const base = "/api/admin/puzzler";
async function setup() {
  const db = await setupTestDB();
  process.env.JWT_SECRET = "puzzler-test-session";
  const operator = crypto.randomUUID(), other = crypto.randomUUID();
  await db.insert(schema.users).values([{ id: operator }, { id: other }]);
  await grantTestAuthority(db, operator, ["manage_competitions"]);
  const app = new Hono<AuthEnv>()
    .route("/", createPuzzlerLibraryRoutes(db))
    .route("/", createPuzzlerRoutes(db))
    .route("/", createGameEntryRoutes(db, { store: createMemoryPublicProjectionStore() }));
  const headers = { Authorization: "Bearer " + await createSessionToken(operator) };
  const guest = { Authorization: "Bearer " + await createSessionToken(other) };
  return { db, app, operator, headers, guest };
}

test("Puzzler protects both library and watch routes with current grants", async () => {
  const { db, app, operator, headers, guest } = await setup();
  for (const url of [base + "/library", base + "/models", base + "/package-jobs", ...["source","renderer","assets/a","results"].map(path => "/api/puzzler/test/" + path)]) {
    expect((await app.request(url)).status).toBe(401);
    expect((await app.request(url, { headers: guest })).status).toBe(403);
  }
  expect((await app.request(base + "/library", { headers })).status).toBe(200);
  const upload = (auth: typeof headers) => app.request(base + "/packages/import", {
    method: "POST", headers: { ...auth, "Content-Type": "application/zip" }, body: "invalid",
  });
  await db.insert(schema.games).values({ gameKind: "puzzler", id: "puzzler-id", slug: "puzzler-slug", hiddenAt: new Date().toISOString(), config: "{}" });
  for (const key of ["puzzler-id", "puzzler-slug"]) {
    const url = "/api/game-entries/" + key;
    expect((await app.request(url)).status).toBe(404);
    expect((await app.request(url, { headers: guest })).status).toBe(404);
    expect(await (await app.request(url, { headers })).json()).toMatchObject({ gameKind: "puzzler", id: "puzzler-id" });
    expect((await app.request(url + "/card", { headers })).status).toBe(404);
  }
  expect((await upload(guest)).status).toBe(403);
  expect((await upload(headers)).status).toBe(400);
  await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, operator));
  expect((await upload(headers)).status).toBe(403);
  expect(await db.select().from(schema.puzzlerPackageJobs)).toHaveLength(0);
});

test("Puzzler keys checks by exact version and rejects missing version identities", async () => {
  const { db, operator } = await setup();
  const archive = await storePayload<Buffer>(Buffer.from("test"), "binary");
  const jobs = schema.puzzlerPackageJobs;
  const job = { actorId: operator, sourceDigest: "same", baseDigest: "same", archive, stage: "queued" as const };
  await db.insert(jobs).values({ ...job, kind: "install", id: "one" });
  await expect(db.insert(jobs).values({ ...job, kind: "install", id: "two" }).execute()).rejects.toThrow();
  await expect(db.insert(jobs).values({ ...job, kind: "qualify", id: "missing" }).execute()).rejects.toThrow();
});

// An operator-supplied archive stays outside Git. This runs in the disposable
// PostgreSQL suite. No external model transport or shared match is started.
const archivePath = process.env.PUZZLER_TEST_ZIP;
test.skipIf(!archivePath)("Puzzler portable ZIP through Fargate checks, download, cast and match admission", async () => {
  const { db, app, operator, headers } = await setup();
  const bytes = await Bun.file(archivePath!).bytes();
  const sent: { schema: string; jobKind: string; targetId: string; gameId?: string }[] = [];
  process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = "https://sqs.example.test/game-launch";
  setCloudJobTransportForTests({ async send({body}) { sent.push(JSON.parse(body)); return {messageId: String(sent.length)}; } });
  const get = (path: string) => app.request(base + path, { headers });
  const post = (path: string, body: unknown) => app.request(base + path, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const finish = async (res: Response) => {
    if (res.status !== 202) throw new Error("Package job returned HTTP " + res.status + " " + await res.text());
    const { id } = await res.json() as {id:string};
    await flushPendingCloudDispatches();
    expect(sent.at(-1)).toMatchObject({schema:"house.fargate-job.v1", jobKind:"puzzler_portable_package", targetId:id});
    const job = { schema: "house.async-job.v1", kind: "puzzler_portable_package", targetId: id } as const;
    await executeAsyncJob(db, job, {runtime: "fargate"});
    const receipt = await (await get("/package-jobs/" + id)).json() as {id:string; versionDigest:string; error:string|null; stage:string};
    expect(receipt.error).toBeNull();
    expect(receipt.stage).toBe("ready");
    expect((await executeAsyncJob(db, job, {runtime: "fargate"})).status).toBe("ready");
    return receipt;
  };
  const upload = () => app.request(base + "/packages/import", {
    method: "POST", headers: { ...headers, "Content-Type": "application/zip" }, body: bytes,
  });
  const install = await finish(await upload());
  expect(await (await upload()).json()).toMatchObject({ id: install.id });
  const version = "/versions/" + install.versionDigest;
  expect(new Uint8Array(await (await get(version + "/export")).arrayBuffer())).toEqual(bytes);
  await finish(await post(version + "/qualify", {}));
  const [check] = await db.select().from(schema.puzzlerPackageJobs).where(eq(schema.puzzlerPackageJobs.kind, "qualify"));
  await expect(db.insert(schema.puzzlerPackageJobs).values({ ...check!, id: "duplicate" }).execute()).rejects.toThrow();
  expect(await db.select().from(schema.games)).toHaveLength(0);
  const { versions } = await (await get("/library")).json() as Awaited<ReturnType<typeof import("../services/puzzler/operations").listCompetitionLibrary>>;
  const entry = versions[0]!;
  expect(entry).toMatchObject({ checked: true, status: "candidate" });
  const seats = Array.from({ length: entry.playerCount }, () => ({
    agentProfileId: crypto.randomUUID(), model: DEFAULT_MODEL_CATALOG_ID,
  }));
  await db.insert(schema.agentProfiles).values(seats.map((seat, i) => ({ id:seat.agentProfileId, userId:operator, name:"Player " + (i + 1), personality:"Friendly" })));
  process.env.OPENAI_API_KEY = "test-configuration-only";
  const input = { requestId: "test", versionDigest: entry.digest, qualification: true, seed: "test", seats,
    commission: { criteriaId:entry.criteriaId, tiePolicyId:entry.tiePolicyId, outcome:entry.checkedOutcome, consequence:{ kind:"record_result" } } };
  expect((await post("/matches", { ...input, seats: seats.map(() => seats[0]) })).status).toBe(400);
  expect((await post("/matches", { ...input, seats: seats.map(seat => ({ ...seat, id: seat.agentProfileId })) })).status).toBe(400);
  const created = await post("/matches", input);
  const match = await created.json() as { gameId:string };
  expect(match.gameId).toBeString();
  expect(await (await post("/matches", input)).json()).toEqual(match);
  expect((await post("/matches", { ...input, seats: [...seats].reverse() })).status).toBe(409);
  expect((await post("/matches", { ...input, maxProviderCostUsd: 1 })).status).toBe(409);
  const capped = { ...input, requestId: "budgeted", maxProviderCostUsd: 0.000001 };
  const cappedMatch = await (await post("/matches", capped)).json() as { gameId: string };
  expect(cappedMatch.gameId).toBeString();
  expect(await (await post("/matches", capped)).json()).toEqual(cappedMatch);
  expect((await post("/matches", { ...input, requestId: "budgeted" })).status).toBe(409);
  expect((await post("/matches/" + match.gameId + "/run", { policy: "models" })).status).toBe(202);
  await flushPendingCloudDispatches();
  expect(sent.at(-1)?.gameId).toBe(match.gameId);
  expect((await post(version + "/release", match)).ok).toBe(false);
  const read = () => app.request("/api/puzzler/" + match.gameId + "/source", { headers });
  expect((await read()).status).toBe(202);
  expect(await db.select().from(schema.puzzlerEvents)).toHaveLength(0);
  expect(await db.select().from(schema.puzzlerReplayJobs)).toHaveLength(0);
  expect((await app.request("/api/puzzler/" + match.gameId + "/renderer", {headers})).ok).toBe(true);
  expect((await post("/matches/" + cappedMatch.gameId + "/run", { policy: "models" })).status).toBe(202);
  await flushPendingCloudDispatches();
  await verifyWorkerLimits(db, match.gameId, cappedMatch.gameId);
  expect((await read()).status).toBe(202);
  const replay = sent.at(-1)!;
  expect(replay.jobKind).toBe("puzzler_replay");
  expect((await executeAsyncJob(db, { schema: "house.async-job.v1", kind: "puzzler_replay", targetId: replay.targetId },
    { runtime: "fargate" })).status).toBe("ready");
  const source = await (await read()).json() as import("../services/puzzler/scene-source").PuzzlerSceneSource;
  expect(source).toMatchObject({ gameId: match.gameId, versionDigest: entry.digest });
  expect(source.seats.map(({ id, name }) => ({ id, name }))).toEqual(seats.map((_, i) => ({ id: "p" + (i + 1), name: "Player " + (i + 1) })));
}, 60_000);

/** An invalid output always needs a correction, independent of this plugin's rules. */
async function verifyWorkerLimits(db: Awaited<ReturnType<typeof setupTestDB>>, uncapped: string, capped: string) {
  const oldFetch = globalThis.fetch;
  let calls = 0;
  let cancelled = false;
  globalThis.fetch = Object.assign(async (input: Request | URL | string, options?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), options);
    if (!req.url.endsWith("/responses")) throw new Error("Unexpected outbound request in match test");
    const { model } = await req.json() as { model: string };
    if (++calls === 2) {
      const wait = AbortSignal.any([req.signal, AbortSignal.timeout(10_000)]);
      if (!wait.aborted) await new Promise<void>(resolve => wait.addEventListener("abort", () => resolve(), { once: true }));
      cancelled = req.signal.aborted;
      throw wait.reason;
    }
    return Response.json({ id: "resp_" + calls, object: "response", model, status: "completed",
      output: [{ type: "message", id: "msg_" + calls, role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "{}", annotations: [] }] }],
      usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
    });
  }, { preconnect: oldFetch.preconnect });
  try {
    const [game] = await db.select().from(schema.games).where(eq(schema.games.id, uncapped));
    const config = JSON.stringify({ ...JSON.parse(game!.config), executionDeadlineMs: Date.now() + 5_000 });
    await db.update(schema.games).set({ config }).where(eq(schema.games.id, uncapped));
    expect((await runSingleGameWorker(uncapped, { db })).finalStatus).toBe("suspended");
    expect(cancelled).toBe(true);
    expect(calls).toBe(2);
    const matches = schema.puzzlerMatches;
    const [paused] = await db.select().from(matches).where(eq(matches.gameId, uncapped));
    expect(paused?.failure).toContain("360 minutes");
    const costs = await db.select().from(schema.gameCostRollups).where(eq(schema.gameCostRollups.gameId, uncapped));
    expect(costs.find(row => row.rollupScope === "game")?.estimatedCostMicrousd).toBeGreaterThan(0);
    await expect(runSingleGameWorker(capped, { db })).rejects.toThrow("budget is exhausted");
    expect(calls).toBe(3);
    const [stopped] = await db.select().from(matches).where(eq(matches.gameId, capped));
    expect(stopped?.failure).toContain("spending limit");
  } finally {
    globalThis.fetch = oldFetch;
  }
}
