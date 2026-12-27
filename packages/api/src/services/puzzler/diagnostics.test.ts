import { randomUUID } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { DEFAULT_MODEL_CATALOG_ID, ProviderCircuitOpenError, ProviderDeferredError, resolveProviderManifest } from "@influence/engine";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { eq } from "drizzle-orm";
import { schema } from "../../db";
import { createSessionToken, type AuthEnv } from "../../middleware/auth";
import { createPuzzlerRoutes } from "../../routes/puzzler";
import { SandboxPackageError } from "../../competition-sandbox/vm";
import { setCloudJobTransportForTests } from "../cloud-job-dispatcher";
import { deferProviderGame } from "../provider-game-retry";
import { storeJson, storeText } from "../payload-storage";
import { setupTestDB } from "../../__tests__/test-utils";
import { grantTestAuthority } from "../../__tests__/rbac-fixtures";
import { interruptPuzzlerMatch, sanitizedPuzzlerDiagnostic } from "./failure";
import { claimPuzzler, persistNewPuzzlerMatch } from "./journal";
import { startOperatorPuzzlerMatch } from "./operations";
import { listPresentationRecordings } from "./recordings";
import type { PuzzlerMatchDiagnostics } from "./diagnostics";

const originalJwt = process.env.JWT_SECRET;
const originalCodexKey = process.env.OPENAI_PUZZLER_API_KEY;
afterEach(() => {
  setCloudJobTransportForTests(null);
  if (originalCodexKey === undefined) delete process.env.OPENAI_PUZZLER_API_KEY;
  else process.env.OPENAI_PUZZLER_API_KEY = originalCodexKey;
  if (originalJwt === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwt;
});

async function setupFixture() {
  const db = await setupTestDB();
  process.env.JWT_SECRET = "puzzler-diagnostics-test";
  setCloudJobTransportForTests({ async send() { return { messageId: "test" }; } });
  const operator = randomUUID(), guest = randomUUID(), version = canonicalDigest({ operator });
  await db.insert(schema.users).values([{ id: operator }, { id: guest }]);
  await grantTestAuthority(db, operator, ["manage_competitions"]);
  await db.insert(schema.competitions).values({
    id: version, slug: operator, title: "Diagnostics Test", ownerId: operator, specification: await storeText("Test"),
  });
  const body = await storeJson({});
  await db.insert(schema.competitionVersions).values({
    digest: version, competitionId: version, version: 1, status: "qualified", manifest: body, files: body, qualification: body,
  });
  const roster = ["p1", "p2"];
  const model = DEFAULT_MODEL_CATALOG_ID;
  const providerRoute = resolveProviderManifest([{ catalogId: model }])[0]!;
  const seats = roster.map(id => ({
    id, name: `Player ${id}`, ownerId: null, model, providerRoute, agentProfileId: null,
    avatarUrl: null, fullBodyReferenceUrl: null, portraitCrop: null, headPosition: null,
  }));
  const commission = { outcome: { kind: "ranking" }, consequence: { kind: "record_result" }, criteriaId: "score", tiePolicyId: "order" } as const;
  const gameId = await persistNewPuzzlerMatch(db, operator, randomUUID(), version, {
    sdk: 3, purpose: "play", initialize: { commission, roster }, seats, maxProviderCostUsd: 2.5,
  });
  const app = new Hono<AuthEnv>().route("/", createPuzzlerRoutes(db));
  const operatorHeaders = { Authorization: "Bearer " + await createSessionToken(operator) };
  const guestHeaders = { Authorization: "Bearer " + await createSessionToken(guest) };
  return { db, app, operator, version, gameId, operatorHeaders, guestHeaders };
}

test("Puzzler diagnostics endpoint requires manage_competitions and exposes saved failure evidence, leases, and provider attempts", async () => {
  const { db, app, operator, version, gameId, operatorHeaders, guestHeaders } = await setupFixture();
  await startOperatorPuzzlerMatch(db, gameId, "models", operator);
  const epoch = await claimPuzzler(db, gameId, { processId: "fargate-task-1" });

  // Seed a provider logical call + failed attempt + cost rollup for this match.
  const logicalCallId = randomUUID();
  await db.insert(schema.providerLogicalCalls).values({
    id: logicalCallId,
    gameId,
    actorId: "p1",
    actorName: "Player p1",
    actorRole: "player",
    action: "puzzler.action",
    semanticCoordinate: { version: 1, kind: "puzzler_action", slot: "0:init", subcallOrdinal: 0 },
    semanticCoordinateHash: canonicalDigest({ slot: "0:init" }),
  });
  await db.insert(schema.providerCallAttempts).values({
    id: randomUUID(),
    logicalCallId,
    gameId,
    ownerEpoch: epoch,
    attemptOrdinal: 1,
    transportAttemptId: randomUUID(),
    reservationHash: canonicalDigest({ attempt: 1 }),
    terminalHash: canonicalDigest({ terminal: 1 }),
    status: "terminal",
    transport: "responses",
    providerProfileId: "openai",
    catalogId: DEFAULT_MODEL_CATALOG_ID,
    modelName: "gpt-6-luna",
    startedAt: "2026-12-13T00:00:00.000Z",
    completedAt: "2026-12-13T00:00:01.000Z",
    latencyMs: 910,
    outcomeKind: "malformed_output",
    outcomeMessage: "Schema mismatch on action field",
    disposition: "retry_scheduled",
    retryable: true,
  });
  await db.insert(schema.gameCostRollups).values({
    id: randomUUID(),
    gameId,
    rollupScope: "game",
    callCount: 1,
    failedCallCount: 1,
    unpricedCallCount: 0,
    actualCostMicrousd: 12_500,
    estimatedCostMicrousd: 0,
  });

  process.env.OPENAI_PUZZLER_API_KEY = "  test-codex-credential  ";
  const diagnostic = sanitizedPuzzlerDiagnostic(new Error("Session failed with test-codex-credential"));
  expect(diagnostic).toMatchObject({ message: "Session failed with [REDACTED]" });
  expect(JSON.stringify(diagnostic)).not.toContain("test-codex-credential");
  const error = new SandboxPackageError("Competition package failed its runtime contract", {
    cause: new Error("Missing initial state field"),
    privateDiagnostics: { operation: "initialize", role: "rules", guestErrorMessage: "TypeError: seed is undefined" },
  });
  await interruptPuzzlerMatch(db, gameId, epoch, error, "failure", { stage: "initialize" });

  // Also insert a legacy v1 failure (no context) and an unreadable evidence record to verify tolerance.
  await db.insert(schema.puzzlerFailures).values([
    {
      id: randomUUID(),
      gameId,
      ownerEpoch: "legacy-epoch",
      sourceHead: 0,
      evidence: await storeJson({
        version: 1,
        gameId,
        ownerEpoch: "legacy-epoch",
        reason: "failure",
        error: { name: "Error", message: "Legacy failure without context test-codex-credential" },
      }),
      createdAt: new Date("2026-12-12T23:00:00.000Z"),
    },
    {
      id: randomUUID(),
      gameId,
      ownerEpoch: "corrupt-epoch",
      sourceHead: 0,
      evidence: {
        storage: "private-payload-v1",
        key: `payloads/v1/json-gzip/${"a".repeat(64)}`,
        codec: "json-gzip",
        sha256: "a".repeat(64),
        byteLength: 10,
        storedSha256: "b".repeat(64),
        storedByteLength: 10,
      },
      createdAt: new Date("2026-12-12T22:00:00.000Z"),
    },
  ]);

  const url = `/api/admin/puzzler/matches/${gameId}/diagnostics`;
  const mingle = url + "/mingle";
  expect((await app.request(mingle)).status).toBe(401);
  expect((await app.request(mingle, { headers: guestHeaders })).status).toBe(403);
  const report = await app.request(mingle, { headers: operatorHeaders });
  expect(report.headers.get("cache-control")).toBe("private, no-store");
  expect(await report.json()).toEqual({ gameId, phases: [] });
  expect((await app.request(url)).status).toBe(401);
  expect((await app.request(url, { headers: guestHeaders })).status).toBe(403);
  expect((await app.request(`/api/admin/puzzler/matches/${randomUUID()}/diagnostics`, { headers: operatorHeaders })).status).toBe(404);

  const response = await app.request(url, { headers: operatorHeaders });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const payload = await response.json() as PuzzlerMatchDiagnostics;
  expect(payload).toMatchObject({
    gameId,
    slug: `puzzler-${gameId}`,
    status: "interrupted",
    gameStatus: "suspended",
    head: 0,
    purpose: "play",
    maxProviderCostUsd: 2.5,
    admissionError: null,
    cost: {
      actualCostUsd: 0.0125,
      estimatedCostUsd: 0,
      callCount: 1,
      failedCallCount: 1,
      unpricedCallCount: 0,
    },
  });
  expect(payload.seats).toHaveLength(2);
  expect(payload.failures).toHaveLength(3);
  expect(payload.failures[0]).toMatchObject({
    ownerEpoch: epoch,
    sourceHead: 0,
    reason: "failure",
    context: { stage: "initialize" },
    evidenceUnavailable: false,
    error: {
      name: "SandboxPackageError",
      message: "Competition package failed its runtime contract",
      privateDiagnostics: { operation: "initialize", role: "rules", guestErrorMessage: "TypeError: seed is undefined" },
      cause: { name: "Error", message: "Missing initial state field" },
    },
  });
  expect(payload.failures[1]).toMatchObject({
    ownerEpoch: "legacy-epoch",
    context: null,
    evidenceUnavailable: false,
    error: { name: "Error", message: "Legacy failure without context [REDACTED]" },
  });
  expect(payload.failures[2]).toMatchObject({
    ownerEpoch: "corrupt-epoch",
    evidenceUnavailable: true,
    error: null,
  });
  expect(payload.runOwners[0]).toMatchObject({
    ownerEpoch: epoch,
    status: "closed",
    processId: "fargate-task-1",
    lastPersistedEventSequence: 0,
  });
  expect(payload.providerAttempts[0]).toMatchObject({
    actorId: "p1",
    action: "puzzler.action",
    slot: "0:init",
    outcomeKind: "malformed_output",
    outcomeMessage: "Schema mismatch on action field",
  });

  // Also resolves by slug.
  const bySlug = await app.request(`/api/admin/puzzler/matches/puzzler-${gameId}/diagnostics`, { headers: operatorHeaders });
  expect(bySlug.status).toBe(200);
  expect((await bySlug.json() as PuzzlerMatchDiagnostics).gameId).toBe(gameId);

  // Recordings list reports head and failureCount.
  const { matches } = await listPresentationRecordings(db, version);
  expect(matches).toMatchObject([{ gameId, status: "interrupted", head: 0, failureCount: 3 }]);
});

test("transient ProviderDeferredError defers Puzzler matches without suspending, gates re-claim until readyAt, and surfaces retry + fallback details in diagnostics", async () => {
  const { db, app, operator, version, operatorHeaders } = await setupFixture();
  const roster = ["p1", "p2"];
  const primaryModel = DEFAULT_MODEL_CATALOG_ID;
  const fallbackModel = "openai:gpt-5.6-luna";
  const routes = resolveProviderManifest([
    { catalogId: primaryModel },
    { catalogId: fallbackModel, maxCallsPerGame: 1000 },
  ]);
  const seats = roster.map(id => ({
    id,
    name: `Player ${id}`,
    ownerId: null,
    model: primaryModel,
    fallbackModel,
    providerRoute: routes[0]!,
    providerRoutes: routes,
    agentProfileId: null,
    avatarUrl: null,
    fullBodyReferenceUrl: null,
    portraitCrop: null,
    headPosition: null,
  }));
  const commission = { outcome: { kind: "ranking" }, consequence: { kind: "record_result" }, criteriaId: "score", tiePolicyId: "order" } as const;
  const gameId = await persistNewPuzzlerMatch(db, operator, randomUUID(), version, {
    sdk: 3,
    purpose: "play",
    initialize: { commission, roster },
    seats,
    maxProviderCostUsd: 5,
    reasoningEffort: "high",
    fallbackModel,
  } as Parameters<typeof persistNewPuzzlerMatch>[4]);

  await startOperatorPuzzlerMatch(db, gameId, "models", operator);
  const epoch = await claimPuzzler(db, gameId, { processId: "worker-1" });
  const transientCircuit = new ProviderCircuitOpenError(primaryModel, `entry:${primaryModel}`, 1, false);
  const deferredError = new ProviderDeferredError(transientCircuit, {
    gameId,
    ownerEpoch: epoch,
    actor: { id: "p1", name: "Player p1", role: "player" },
    action: "puzzler.speech",
    semantic: { version: 1, kind: "puzzler_action", packageDigest: version, inputHash: canonicalDigest({ slot: "1:speech" }), slot: "1:speech", subcallOrdinal: 0 },
  });

  const outcome = await deferProviderGame(db, gameId, epoch, deferredError);
  expect(outcome).toBe("deferred");

  // Match remains in_progress / running (NOT interrupted), and claimPuzzler respects readyAt backoff.
  await expect(claimPuzzler(db, gameId, { processId: "worker-2" })).rejects.toThrow("Provider retry backoff is still pending");

  const diagRes = await app.request(`/api/admin/puzzler/matches/${gameId}/diagnostics`, { headers: operatorHeaders });
  expect(diagRes.status).toBe(200);
  const diag = await diagRes.json() as PuzzlerMatchDiagnostics;
  expect(diag.status).toBe("running");
  expect(diag.gameStatus).toBe("in_progress");
  expect(diag.reasoningEffort).toBe("high");
  expect(diag.fallbackModel).toBe(fallbackModel);
  expect(diag.seats[0]?.fallbackModels).toEqual([fallbackModel]);
  expect(diag.providerRetry).toMatchObject({
    attempt: 1,
    code: "circuit_open",
    pending: true,
  });

  // Once readyAt has passed, a worker can cleanly re-claim the running match.
  const [gameRow] = await db.select({ config: schema.games.config }).from(schema.games).where(eq(schema.games.id, gameId));
  const parsed = JSON.parse(gameRow!.config) as Record<string, unknown> & { providerRetry?: { readyAt: string } };
  parsed.providerRetry!.readyAt = new Date(Date.now() - 1_000).toISOString();
  await db.update(schema.games).set({ config: JSON.stringify(parsed) }).where(eq(schema.games.id, gameId));

  const nextEpoch = await claimPuzzler(db, gameId, { processId: "worker-2" });
  expect(nextEpoch).not.toBe(epoch);
});
