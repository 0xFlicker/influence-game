import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { schema } from "../db";
import { runFargateJobWorker } from "../scripts/run-job";
import { executeAsyncJob, parseAsyncJobEnvelope } from "../services/async-job-runner";
import {
  drainCloudWakeupOutbox, schedulePuzzlerJob, setCloudJobTransportForTests, setCloudWakeupOutboxStoreForTests,
  type PersistedCloudWakeup,
} from "../services/cloud-job-dispatcher";
import { readPuzzlerScenePage } from "../services/puzzler/scene-source";
import { queueReplay, runReplayJob, type ReplayRequest } from "../services/puzzler/replay-jobs";
import { runNamedPuzzlerLibraryJob } from "../services/puzzler/library-worker";
import { createRecordedGame } from "./puzzler-presenter-fixture";
import { grantTestAuthority } from "./rbac-fixtures";
import { setupTestDB } from "./test-utils";

const oldQueue = process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
const jobs = schema.puzzlerReplayJobs;
afterEach(() => {
  setCloudJobTransportForTests(null);
  setCloudWakeupOutboxStoreForTests(null);
  if (oldQueue === undefined) delete process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
  else process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = oldQueue;
});

async function setup() {
  const db = await setupTestDB();
  const actor = crypto.randomUUID();
  await db.insert(schema.users).values({ id: actor });
  await grantTestAuthority(db, actor, ["manage_competitions"]);
  const { gameId, versionDigest } = await createRecordedGame(db, actor);
  const [match] = await db.select().from(schema.puzzlerMatches).where(eq(schema.puzzlerMatches.gameId, gameId));
  const request: ReplayRequest = { gameId, versionDigest, head: match!.head, headHash: match!.headHash,
    audience: { kind: "public" }, revision: null };
  const sent: { jobKind: string; targetId: string; schema: string; delay: number; requestedAt: string }[] = [];
  process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = "https://sqs.example.test/launch";
  const transport = { async send({ body, delaySeconds }: { body: string; delaySeconds?: number }) {
    sent.push({ ...JSON.parse(body), delay: delaySeconds });
    return { messageId: String(sent.length) };
  } };
  setCloudJobTransportForTests(transport);
  return { db, request, sent, transport };
}

test("Puzzler replay joins concurrent cold reads, pins audience and skips work on warm reads and duplicate deliveries", async () => {
  const { db, request, sent } = await setup();
  const read = () => readPuzzlerScenePage(db, request.gameId, request.audience);
  expect(await Promise.all([read(), read()])).toEqual([undefined, undefined]);
  const targetId = canonicalDigest(request);
  expect(sent).toEqual([{ schema: "house.fargate-job.v1", jobKind: "puzzler_replay", targetId, delay: 0, requestedAt: expect.any(String) }]);
  expect(await db.select().from(jobs)).toHaveLength(1);
  const envelope = parseAsyncJobEnvelope(JSON.stringify({ schema: "house.async-job.v1", kind: "puzzler_replay", targetId }))!;
  expect((await executeAsyncJob(db, envelope, {runtime: "fargate"})).status).toBe("ready");
  expect(await read()).toMatchObject({ gameId: request.gameId, audience: request.audience, status: "completed" });
  expect((await executeAsyncJob(db, envelope, {runtime: "fargate"})).status).toBe("ready");
  expect(sent).toHaveLength(1);
  expect(await readPuzzlerScenePage(db, request.gameId, { kind: "seat", playerId: "p1" })).toBeUndefined();
  expect(sent[1]!.targetId).not.toBe(targetId);
  expect(await runReplayJob(db)).toBeTrue();
  expect(await readPuzzlerScenePage(db, request.gameId, { kind: "seat", playerId: "p1" })).toMatchObject({
    audience: { kind: "seat", playerId: "p1" },
  });
  expect(await db.select().from(schema.providerCallAttempts)).toHaveLength(0);
});

test("Lambda forwards replay work to the Fargate launcher without consuming the recorded job", async () => {
  const { db, request, sent } = await setup();
  await queueReplay(db, request);
  const targetId = canonicalDigest(request);
  const envelope = { schema: "house.async-job.v1", kind: "puzzler_replay", targetId } as const;
  expect((await executeAsyncJob(db, envelope, { runtime: "lambda" })).status).toBe("dispatched_to_fargate");
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatchObject({ schema: "house.fargate-job.v1", jobKind: "puzzler_replay", targetId });
  expect(await db.select().from(jobs)).toMatchObject([{ stage: "queued", ownerEpoch: null }]);
});

test("Puzzler admission persists an exhausted send to S3 and rolls back if neither destination accepts", async () => {
  const { db, request, sent, transport } = await setup();
  const persisted = new Map<string, PersistedCloudWakeup>();
  let broken = true;
  setCloudJobTransportForTests({ async send() { throw new Error("SQS unavailable"); } });
  setCloudWakeupOutboxStoreForTests({
    async put(row) { if (broken) throw new Error("Bucket unavailable"); persisted.set(row.id, row); },
    async list() { return [...persisted.values()]; },
    async delete(id) { persisted.delete(id); },
  }, { retryDelaysMs: [] });
  await expect(queueReplay(db, request)).rejects.toThrow("both SQS and the recovery outbox");
  expect(await db.select().from(jobs)).toHaveLength(0);
  broken = false;
  await queueReplay(db, request);
  expect(persisted.size).toBe(1);
  setCloudJobTransportForTests(transport);
  expect(await drainCloudWakeupOutbox()).toMatchObject({ drained: 1, remaining: 0 });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ targetId: canonicalDigest(request), jobKind: "puzzler_replay" });
  expect(persisted.size).toBe(0);
});

test("Puzzler worker waits for admission commit and never executes a rolled back job", async () => {
  const { db, request, sent } = await setup();
  const id = canonicalDigest(request);
  for (const rollback of [true, false]) {
    let worker: Promise<string> | undefined;
    await db.transaction(async tx => {
      await tx.insert(jobs).values({ ...request, id, stage: "queued", audience: "public" });
      await schedulePuzzlerJob(tx, "puzzler_replay", id);
      expect(sent.at(-1)?.targetId).toBe(id);
      worker = runNamedPuzzlerLibraryJob(db, "puzzler_replay", id);
      expect(await Promise.race([worker, Bun.sleep(40).then(() => "waiting")])).toBe("waiting");
      if (rollback) throw new Error("Intentional rollback");
    }).catch(error => {
      if (!rollback || error.message !== "Intentional rollback") throw error;
    });
    expect(await worker).toBe(rollback ? "missing" : "ready");
  }
});

test("Puzzler replay respects live leases, reclaims expired work and bounds failures for a damaged request", async () => {
  const { db, request, sent } = await setup();
  await queueReplay(db, request);
  const id = canonicalDigest(request);
  const run = () => runNamedPuzzlerLibraryJob(db, "puzzler_replay", id);
  await db.update(jobs).set({ stage: "running", ownerEpoch: "previous", leaseUntil: new Date(Date.now() + 60_000) });
  expect(await run()).toBe("running");
  expect(sent.at(-1)!.delay).toBeGreaterThanOrEqual(55);
  await db.update(jobs).set({ leaseUntil: new Date(0), headHash: "damaged" });
  expect(await run()).toBe("queued");
  expect(sent.at(-1)!.targetId).toStartWith(id + ".");
  expect(await runNamedPuzzlerLibraryJob(db, "puzzler_replay", sent.at(-1)!.targetId)).toBe("queued");
  expect(await run()).toBe("failed");
  expect(await runReplayJob(db)).toBeFalse();
  await expect(queueReplay(db, request)).rejects.toMatchObject({ status: 503 });
  expect((await db.select().from(jobs))[0]).toMatchObject({ stage: "failed", failures: 3, ownerEpoch: null });
});

test("Puzzler replay recovers startup preemption with a fresh launch slot but the same admitted job", async () => {
  const { db, request, sent } = await setup();
  await queueReplay(db, request);
  const id = canonicalDigest(request);
  const job = { kind: "puzzler_replay", schema: "house.async-job.v1", targetId: id } as const;
  for (let i = 0; i < 2; i++) {
    const targetId = sent.at(-1)!.targetId;
    expect(await runFargateJobWorker({ ...job, targetId }, { db, signal: AbortSignal.abort() }))
      .toMatchObject({ status: "interrupted", followUpScheduled: true });
    expect(sent.at(-1)!.targetId).not.toBe(targetId);
    expect(sent.at(-1)!.targetId).toStartWith(id + ".");
    expect(sent.at(-1)!.targetId.length).toBeLessThanOrEqual(128);
  }
  await expect(runNamedPuzzlerLibraryJob(db, job.kind, ".")).rejects.toThrow("Invalid Puzzler job target");
  expect((await db.select().from(jobs))[0]).toMatchObject({ stage: "queued", failures: 0 });
  expect((await runFargateJobWorker({ ...job, targetId: sent.at(-1)!.targetId }, { db })).status).toBe("ready");
  expect(await db.select().from(jobs)).toHaveLength(1);
});
