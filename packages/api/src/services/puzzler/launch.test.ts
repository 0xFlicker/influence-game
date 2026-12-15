import { afterEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { setupTestDB } from "../../__tests__/test-utils";
import { grantTestAuthority } from "../../__tests__/rbac-fixtures";
import { randomUUID } from "node:crypto";
import { DEFAULT_MODEL_CATALOG_ID, resolveProviderManifest } from "@influence/engine";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { createDirector } from "@influence/engine/competitions/communication";
import { storeJson, storeText } from "../payload-storage";
import { schema } from "../../db";
import { setCloudJobTransportForTests } from "../cloud-job-dispatcher";
import { launchExactGameWithOutcome } from "../game-launch";
import { adoptInProgressDurableGamesOnStartup } from "../startup-durable-games";
import { isPuzzlerRunning, startPuzzlerRuntime, waitForPuzzlerCompletion } from "./controller";
import { claimPuzzler, commit, persistNewPuzzlerMatch } from "./journal";
import { createPuzzlerInputSchema, decodePuzzlerRequest, startOperatorPuzzlerMatch } from "./operations";
import { PUZZLER_EXECUTION_WINDOW_MS, PuzzlerTimeoutError } from "./execution-window";
import { interruptPuzzlerMatch } from "./failure";
import { loadPackageAdmission, loadPackageMatch } from "./package-runtime";

afterEach(() => setCloudJobTransportForTests(null));

/** Exercise launch authority only. No game implementation or provider is invoked. */
async function createPlaytestFixture(db: Awaited<ReturnType<typeof setupTestDB>>, budget: { maxProviderCostUsd?: number } = {}) {
  const owner = randomUUID(), version = canonicalDigest({ owner });
  await db.insert(schema.users).values({ id: owner });
  await grantTestAuthority(db, owner, ["manage_competitions"]);
  await db.insert(schema.competitions).values({ id: version, slug: owner, title: "Launch", ownerId: owner, specification: await storeText("Launch") });
  const body = await storeJson({});
  await db.insert(schema.competitionVersions).values({ digest: version, competitionId: version, version: 1,
    status: "qualified", manifest: body, files: body, qualification: body });
  const roster = ["p1", "p2", "p3"], model = DEFAULT_MODEL_CATALOG_ID;
  const commission = { outcome: { kind: "ranking" }, consequence: { kind: "record_result" }, criteriaId: "score", tiePolicyId: "order" } as const;
  const providerRoute = resolveProviderManifest([{ catalogId: model }])[0]!;
  const seats = roster.map(id => ({ id, name: id, ownerId: null, model, providerRoute, agentProfileId: null,
    avatarUrl: null, fullBodyReferenceUrl: null, portraitCrop: null, headPosition: null }));
  const gameId = await persistNewPuzzlerMatch(db, owner, randomUUID(), version, {
    sdk: 3, purpose: "play", initialize: { commission, roster }, seats, ...budget,
  });
  return { owner, gameId, checkpoint: { rule: { commission, roster }, director: createDirector(roster) } };
}

const input = { requestId: "new", versionDigest: "digest", seed: "seed",
  commission: { outcome: { kind: "ranking" }, consequence: { kind: "record_result" }, criteriaId: "score", tiePolicyId: "order" },
  seats: ["one", "two", "three"].map(agentProfileId => ({ model: "model", agentProfileId })) };
const decode = (request: unknown) => decodePuzzlerRequest(createPuzzlerInputSchema, request, "test");

test("match requests choose profiles and models without supplying player IDs or names", () => {
  expect(decode(input)).toEqual(input);
  for (const override of [{ id: "p3" }, { id: randomUUID() }, { name: "Not the published name" }]) {
    expect(() => decode({ ...input, seats: [{ ...input.seats[0], ...override }, ...input.seats.slice(1)] })).toThrow("Invalid test");
  }
});

test("a model budget can be omitted, but any supplied amount must be positive", () => {
  expect(decode(input)).toEqual(input);
  expect(decode({ ...input, maxProviderCostUsd: 0.01 })).toMatchObject({ maxProviderCostUsd: 0.01 });
  for (const maxProviderCostUsd of [0, -1, null, false, "", "1"]) {
    expect(() => decode({ ...input, maxProviderCostUsd })).toThrow("Invalid test");
  }
});

test("operators can resume a timed-out match and workers cannot renew the deadline", async () => {
  const db = await setupTestDB();
  setCloudJobTransportForTests({ async send() { return { messageId: "test" }; } });
  const { gameId, owner, checkpoint } = await createPlaytestFixture(db, { maxProviderCostUsd: 2 });
  const launch = () => startOperatorPuzzlerMatch(db, gameId, "models", owner);
  const game = async () => (await db.select().from(schema.games).where(eq(schema.games.id, gameId)))[0]!;
  const before = Date.now();
  await launch();
  const started = await game();
  const config = JSON.parse(started.config);
  expect(config.executionDeadlineMs).toBeGreaterThanOrEqual(before + PUZZLER_EXECUTION_WINDOW_MS);
  expect(config.executionDeadlineMs).toBeLessThanOrEqual(Date.now() + PUZZLER_EXECUTION_WINDOW_MS);
  const epoch = await claimPuzzler(db, gameId, {});
  await commit(db, gameId, epoch, 0, checkpoint, { kind: "initialized" });
  const initial = await loadPackageMatch(db, gameId);
  await interruptPuzzlerMatch(db, gameId, epoch, new Error("Temporary interruption"));
  await launch();
  expect((await game()).config).toBe(started.config);
  const next = await claimPuzzler(db, gameId, {});
  await interruptPuzzlerMatch(db, gameId, next, new Error("SIGTERM"), "shutdown");
  const expired = JSON.stringify({ ...config, executionDeadlineMs: Date.now() - 1 });
  await db.update(schema.games).set({ config: expired }).where(eq(schema.games.id, gameId));
  await launch();
  expect((await game()).config).toBe(expired);
  const replacement = await claimPuzzler(db, gameId, {});
  // The journal also refuses automatic transitions if the expiry callback has not fired yet.
  await expect(commit(db, gameId, replacement, initial.row.head, initial.checkpoint, { kind: "domain" })).rejects.toThrow(PuzzlerTimeoutError);
  startPuzzlerRuntime(db, gameId, replacement);
  await waitForPuzzlerCompletion(gameId);
  expect((await game()).status).toBe("suspended");
  const paused = await loadPackageMatch(db, gameId);
  expect(paused.row).toMatchObject({ status: "interrupted", headHash: initial.row.headHash });
  expect(paused.row.failure).toContain("360 minutes");
  expect(await db.select().from(schema.providerCallAttempts)).toHaveLength(0);
  await expect(claimPuzzler(db, gameId, {})).rejects.toThrow("no accepted execution request");
  const resumeAt = Date.now();
  await launch();
  const resumed = await game();
  expect(JSON.parse(resumed.config).executionDeadlineMs).toBeGreaterThanOrEqual(resumeAt + PUZZLER_EXECUTION_WINDOW_MS);
  expect(resumed.startedAt).toBe(started.startedAt);
  expect((await loadPackageMatch(db, gameId)).input).toEqual(initial.input);
});

test("Puzzler admits the same durable match for the local scanner and the exact cloud launcher", async () => {
  const db = await setupTestDB();
  const { gameId, owner: operator } = await createPlaytestFixture(db);
  const admission = await loadPackageAdmission(db, gameId);
  expect(admission.input).not.toHaveProperty("maxProviderCostUsd");
  expect(admission.row.head).toBe(0);
  expect(await db.select().from(schema.puzzlerEvents)).toHaveLength(0);
  await expect(loadPackageMatch(db, gameId)).rejects.toThrow("has not initialized");
  const scan = (processId: string) => adoptInProgressDurableGamesOnStartup(db, { gameId, processId, start: async () => {} });
  expect((await scan("worker-a")).adopted).toEqual([]);
  await expect(claimPuzzler(db, gameId, {})).rejects.toThrow("no accepted execution request");
  const oldUrl = process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
  const phases: string[] = [];
  let revokeBeforeCommit = true;
  try {
    process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = "https://sqs.example.test/game-launch";
    setCloudJobTransportForTests({ async send({ body }) {
      const message = JSON.parse(body) as { gameId: string; trigger: string; phase: string };
      expect(message.gameId).toBe(gameId);
      expect(message.trigger).toBe("exact_launch");
      const [game] = await db.select({ status: schema.games.status }).from(schema.games).where(eq(schema.games.id, gameId));
      phases.push(message.phase + "/" + game!.status);
      if (revokeBeforeCommit) await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, operator));
      return { messageId: String(phases.length) };
    } });
    await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, operator));
    await expect(startOperatorPuzzlerMatch(db, gameId, "models", operator)).rejects.toMatchObject({ status: 403 });
    await grantTestAuthority(db, operator, ["manage_competitions"]);
    await expect(startOperatorPuzzlerMatch(db, gameId, "models", "ungranted")).rejects.toMatchObject({ status: 403 });
    expect(phases).toEqual([]);
    // A delayed pre-commit hint cannot start a match after authority was revoked.
    await expect(startOperatorPuzzlerMatch(db, gameId, "models", operator)).rejects.toMatchObject({ status: 403 });
    expect(phases).toEqual(["pre_commit/waiting"]);
    expect((await scan("worker-a")).adopted).toEqual([]);
    await expect(claimPuzzler(db, gameId, {})).rejects.toThrow("no accepted execution request");
    revokeBeforeCommit = false;
    await grantTestAuthority(db, operator, ["manage_competitions"]);
    await expect(startOperatorPuzzlerMatch(db, gameId, "models", operator)).resolves.toEqual({ gameId, status: "running" });
    expect(phases).toEqual(["pre_commit/waiting", "pre_commit/waiting", "committed/in_progress"]);
    // Revoking the operator prevents new requests, but the admitted match still recovers.
    await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, operator));
    expect(isPuzzlerRunning(gameId)).toBe(false);
    expect(await db.select().from(schema.gameRunOwners).where(eq(schema.gameRunOwners.gameId, gameId))).toHaveLength(0);
    expect((await scan("worker-a")).adopted).toEqual([gameId]);
    const [claimed] = await db.select().from(schema.gameRunOwners).where(eq(schema.gameRunOwners.gameId, gameId));
    expect(claimed?.processId).toBe("worker-a");
    expect((await scan("worker-b")).adopted).toEqual([]);
    await db.update(schema.gameRunOwners).set({ expiresAt: new Date(0).toISOString() }).where(eq(schema.gameRunOwners.ownerEpoch, claimed!.ownerEpoch));
    let adoptedEpoch: string | undefined;
    const resumed = await launchExactGameWithOutcome(db, gameId, { start: async (_db, id, epoch) => {
      expect(id).toBe(gameId); adoptedEpoch = epoch;
      return {};
    } });
    expect(resumed).toMatchObject({ outcome: "adopted", adoptedExistingProgress: true, ownerEpoch: adoptedEpoch });
    expect(adoptedEpoch).not.toBe(claimed!.ownerEpoch);
    expect(await db.select().from(schema.gameRunOwners).where(and(eq(schema.gameRunOwners.gameId, gameId), eq(schema.gameRunOwners.status, "active")))).toHaveLength(1);
  } finally {
    if (oldUrl === undefined) delete process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
    else process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = oldUrl;
  }
});

test("Puzzler initializes once after an owner is lost before the first accepted event", async () => {
  const db = await setupTestDB();
  setCloudJobTransportForTests({ async send() { return { messageId: "test" }; } });
  const { gameId, owner, checkpoint } = await createPlaytestFixture(db);
  await startOperatorPuzzlerMatch(db, gameId, "models", owner);
  const stale = await claimPuzzler(db, gameId, {});
  await db.update(schema.gameRunOwners).set({ expiresAt: new Date(0).toISOString() }).where(eq(schema.gameRunOwners.ownerEpoch, stale));
  const current = await claimPuzzler(db, gameId, {});
  const initialize = (epoch: string) => commit(db, gameId, epoch, 0, checkpoint, { kind: "initialized" });
  await expect(initialize(stale)).rejects.toThrow("owner lease lost");
  await expect(commit(db, gameId, current, 0, checkpoint, { kind: "domain" })).rejects.toThrow("first Puzzler event");
  await initialize(current);
  await expect(initialize(current)).rejects.toThrow("accepted head changed");
  await expect(commit(db, gameId, current, 1, checkpoint, { kind: "initialized" })).rejects.toThrow("first Puzzler event");
  expect((await loadPackageMatch(db, gameId)).row.head).toBe(1);
  expect(await db.select().from(schema.puzzlerEvents)).toHaveLength(1);
  expect(await db.select().from(schema.providerCallAttempts)).toHaveLength(0);
});

test("old scripted runs cannot resume through an operator request or worker adoption", async () => {
  const db = await setupTestDB();
  const { gameId, owner: operator } = await createPlaytestFixture(db);
  const [game] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
  const config = JSON.stringify({ ...JSON.parse(game!.config), executionPolicy: "scripted" });
  await db.update(schema.games).set({ status: "in_progress", config }).where(eq(schema.games.id, gameId));
  await db.update(schema.puzzlerMatches).set({ status: "running" }).where(eq(schema.puzzlerMatches.gameId, gameId));

  await expect(startOperatorPuzzlerMatch(db, gameId, "models", operator)).rejects.toThrow("original execution policy");
  await expect(claimPuzzler(db, gameId, { processId: "legacy-adoption" })).rejects.toThrow("model execution policy");
  expect(await db.select().from(schema.gameRunOwners)).toHaveLength(0);
  expect(await db.select().from(schema.providerCallAttempts)).toHaveLength(0);
  expect(await db.select().from(schema.puzzlerEvents)).toHaveLength(0);
  expect((await db.select().from(schema.games).where(eq(schema.games.id, gameId)))[0]?.config).toBe(config);
});
