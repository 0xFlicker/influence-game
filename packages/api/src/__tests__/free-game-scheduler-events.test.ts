import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { createLambdaSqsEventRoutes } from "../routes/lambda-sqs-events.js";
import { executeFreeGameStart, resolveScheduledFreeGameDrawKey } from "../services/free-queue-scheduler.js";
import { abortAllGames } from "../services/game-lifecycle.js";
import { recordProviderHealthOutcomeInTransaction } from "../services/provider-health.js";
import { createSeason } from "../services/seasons.js";
import { contentImageFixture, headPositionFixture } from "./content-image-fixture.js";
import {
  createAcceptedTestProfile as createOwnedAgentProfile,
  setupTestDB,
} from "./test-utils.js";

const savedMockRunner = process.env.INFLUENCE_API_TEST_MOCK_RUNNER;

beforeAll(() => {
  process.env.INFLUENCE_API_TEST_MOCK_RUNNER = "true";
});

afterAll(async () => {
  await abortAllGames();
  if (savedMockRunner === undefined) delete process.env.INFLUENCE_API_TEST_MOCK_RUNNER;
  else process.env.INFLUENCE_API_TEST_MOCK_RUNNER = savedMockRunner;
});

async function insertUser(db: DrizzleDB, suffix: string): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.users).values({
    id,
    displayName: `SchedUser-${suffix}`,
  });
  return id;
}

async function addQueuedAgents(db: DrizzleDB, prefix: string, count: number): Promise<void> {
  const fullBodyReferenceUrl = await contentImageFixture(`pfp/${prefix}.png`);
  const headPosition = await headPositionFixture(fullBodyReferenceUrl);
  for (let i = 0; i < count; i += 1) {
    const userId = await insertUser(db, `${prefix}-${i}`);
    const profile = (await createOwnedAgentProfile(db, { userId }, {
      name: `${prefix} Agent ${i}`,
      personality: "Analytical",
      fullBodyReferenceUrl,
      headPosition,
    })).profile;
    await db.insert(schema.freeGameQueue).values({
      id: randomUUID(),
      userId,
      agentProfileId: profile.id,
    });
  }
}

async function invokeInternalEvent(
  db: DrizzleDB,
  payload: Record<string, unknown>,
  options: { apiRuntimeRole?: "job-worker" | "gateway"; headers?: Record<string, string> } = {},
) {
  const app = createLambdaSqsEventRoutes(db, {
    apiRuntimeRole: options.apiRuntimeRole ?? "job-worker",
  });
  return app.request(
    new Request("http://127.0.0.1/api/internal/lambda-sqs-events", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(options.headers ?? {}),
      },
      body: JSON.stringify(payload),
    }),
    undefined,
    { clientAddress: "127.0.0.1" },
  );
}

describe("EventBridge native free-game scheduler events", () => {
  test("resolveScheduledFreeGameDrawKey derives stable bounded keys and ignores literal placeholders", () => {
    const fixedNow = new Date("2026-12-25T23:05:12.000Z");
    expect(resolveScheduledFreeGameDrawKey({ idempotencyKey: "  custom-key-1  " }, fixedNow))
      .toBe("custom-key-1");
    expect(resolveScheduledFreeGameDrawKey({ scheduledTime: "2026-12-25T23:00:00Z" }, fixedNow))
      .toBe("daily-free:schedule:2026-12-25T23:00:00Z");
    expect(resolveScheduledFreeGameDrawKey({ time: "2026-12-25T23:00:00Z" }, fixedNow))
      .toBe("daily-free:schedule:2026-12-25T23:00:00Z");
    expect(
      resolveScheduledFreeGameDrawKey(
        { scheduledTime: "<aws.scheduler.scheduled-time>" },
        fixedNow,
      ),
    ).toBe("daily-free:schedule:2026-12-25T23");
    expect(resolveScheduledFreeGameDrawKey({}, fixedNow))
      .toBe("daily-free:schedule:2026-12-25T23");
    expect(
      resolveScheduledFreeGameDrawKey({ scheduledTime: "x".repeat(300) }, fixedNow).length,
    ).toBe(200);
  });

  test("house.free-game-draw and house.free-game-start handle empty/closed-season no-ops safely", async () => {
    const db = await setupTestDB();

    const closedDraw = await invokeInternalEvent(db, {
      source: "house.free-game-draw",
      scheduledTime: "2026-12-25T23:00:00Z",
    });
    expect(closedDraw.status).toBe(200);
    expect(await closedDraw.json()).toMatchObject({
      ok: true,
      drawn: false,
      code: "season_intake_closed",
      idempotencyKey: "daily-free:schedule:2026-12-25T23:00:00Z",
    });

    await createSeason(db, { slug: "sched-empty-season", name: "Sched Empty Season" });
    await addQueuedAgents(db, "too-few", 3);

    const underfilledDraw = await invokeInternalEvent(db, {
      source: "house.free-game-draw",
      scheduledTime: "2026-12-25T23:00:00Z",
    });
    expect(underfilledDraw.status).toBe(200);
    expect(await underfilledDraw.json()).toMatchObject({
      ok: true,
      drawn: false,
      idempotencyKey: "daily-free:schedule:2026-12-25T23:00:00Z",
    });

    const missingStart = await invokeInternalEvent(db, {
      source: "house.free-game-start",
    });
    expect(missingStart.status).toBe(200);
    expect(await missingStart.json()).toMatchObject({
      ok: true,
      started: false,
      failureCode: "no_waiting_game",
    });
  });

  test("house.free-game-draw creates a rated waiting game idempotently and house.free-game-start launches it", async () => {
    const db = await setupTestDB();
    const season = await createSeason(db, { slug: "sched-live-season", name: "Sched Live Season" });
    await addQueuedAgents(db, "eb-draw", 12);

    const scheduledTime = "2026-12-25T23:00:00Z";
    const drawRes = await invokeInternalEvent(db, {
      source: "house.free-game-draw",
      scheduledTime,
    });
    expect(drawRes.status).toBe(201);
    const drawBody = await drawRes.json() as {
      ok: boolean;
      drawn: boolean;
      gameId: string;
      gameSlug: string;
      playersDrawn: number;
      rated: boolean;
      seasonId: string;
      idempotencyKey: string;
    };
    expect(drawBody).toMatchObject({
      ok: true,
      drawn: true,
      playersDrawn: 12,
      rated: true,
      seasonId: season.id,
      idempotencyKey: `daily-free:schedule:${scheduledTime}`,
    });

    const [gameRow] = await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, drawBody.gameId));
    expect(gameRow).toMatchObject({
      status: "waiting",
      trackType: "free",
      freeDrawRequestKey: `daily-free:schedule:${scheduledTime}`,
      createdById: null,
      seasonId: season.id,
    });

    const seatedPlayers = await db
      .select()
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, drawBody.gameId));
    expect(seatedPlayers).toHaveLength(12);

    // Retry with identical scheduledTime is a clean idempotent no-op
    const retryDrawRes = await invokeInternalEvent(db, {
      source: "house.free-game-draw",
      scheduledTime,
    });
    expect(retryDrawRes.status).toBe(200);
    expect(await retryDrawRes.json()).toMatchObject({
      ok: true,
      drawn: false,
      gameId: drawBody.gameId,
      gameSlug: drawBody.gameSlug,
    });

    // Different scheduledTime while waiting game still exists is also a clean no-op
    const secondDrawRes = await invokeInternalEvent(db, {
      source: "house.free-game-draw",
      scheduledTime: "2027-01-01T23:00:00Z",
    });
    expect(secondDrawRes.status).toBe(200);
    expect(await secondDrawRes.json()).toMatchObject({
      ok: true,
      drawn: false,
      gameId: drawBody.gameId,
      gameSlug: drawBody.gameSlug,
    });

    // Start the waiting game via EventBridge event
    const startRes = await invokeInternalEvent(db, {
      source: "house.free-game-start",
    });
    expect(startRes.status).toBe(200);
    expect(await startRes.json()).toMatchObject({
      ok: true,
      started: true,
      gameId: drawBody.gameId,
      gameSlug: drawBody.gameSlug,
      players: 12,
    });

    // Re-firing start after game already started is a safe 200 no-op
    const duplicateStartRes = await invokeInternalEvent(db, {
      source: "house.free-game-start",
    });
    expect(duplicateStartRes.status).toBe(200);
    expect(await duplicateStartRes.json()).toMatchObject({
      ok: true,
      started: false,
      failureCode: "no_waiting_game",
    });

    await abortAllGames();
  });

  test("house.free-game-start returns 503 for retryable provider circuit open so EventBridge retries", async () => {
    const db = await setupTestDB();
    await createSeason(db, { slug: "sched-retry-season", name: "Sched Retry Season" });
    await addQueuedAgents(db, "eb-retry", 12);

    const drawRes = await invokeInternalEvent(db, {
      source: "house.free-game-draw",
      scheduledTime: "2026-12-25T23:00:00Z",
    });
    expect(drawRes.status).toBe(201);
    const { gameId } = await drawRes.json() as { gameId: string };

    await db.transaction((tx) => recordProviderHealthOutcomeInTransaction(tx, {
      providerProfileId: "openai",
      catalogId: "openai:gpt-6-luna",
      outcome: { kind: "authentication", message: "expired key", retryable: false },
    }));

    const startRes = await invokeInternalEvent(db, {
      source: "house.free-game-start",
    });
    expect(startRes.status).toBe(503);
    expect(await startRes.json()).toMatchObject({
      ok: false,
      started: false,
      failureCode: "start_readiness_failed",
      code: "provider_admission_closed",
      retryable: true,
    });

    const [gameRow] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
    expect(gameRow?.status).toBe("waiting");
  });

  test("executeFreeGameStart preserves retryable=true when transactional requestGameStart returns 409 retryable", async () => {
    const db = await setupTestDB();
    await createSeason(db, { slug: "sched-tx-retry-season", name: "Sched Tx Retry Season" });
    await addQueuedAgents(db, "eb-tx-retry", 12);

    const drawRes = await invokeInternalEvent(db, {
      source: "house.free-game-draw",
      scheduledTime: "2026-12-26T23:00:00Z",
    });
    expect(drawRes.status).toBe(201);
    const { gameId } = await drawRes.json() as { gameId: string };

    // Close provider admission after preflight readiness would have succeeded,
    // exercising the transactional check inside requestGameStart (409 + retryable: true).
    await db.transaction((tx) => recordProviderHealthOutcomeInTransaction(tx, {
      providerProfileId: "openai",
      catalogId: "openai:gpt-6-luna",
      outcome: { kind: "authentication", message: "expired key", retryable: false },
    }));

    const result = await executeFreeGameStart(db, {
      gameId,
      validateReadiness: async () => ({}),
    });
    expect(result.started).toBe(false);
    if (!result.started) {
      expect(result.statusCode).toBe(409);
      expect(result.failureCode).toBe("owner_claim_failed");
      expect(result.retryable).toBe(true);
      expect(result.body).toMatchObject({
        code: "provider_admission_closed",
        retryable: true,
      });
    }

    const [gameRow] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
    expect(gameRow?.status).toBe("waiting");
  });

  test("house.free-game-start rejects malformed gameId (blank, null, non-string) without starting another waiting game", async () => {
    const db = await setupTestDB();
    await createSeason(db, { slug: "sched-bad-id-season", name: "Sched Bad ID Season" });
    await addQueuedAgents(db, "eb-bad-id", 12);

    const drawRes = await invokeInternalEvent(db, {
      source: "house.free-game-draw",
      scheduledTime: "2026-12-27T23:00:00Z",
    });
    expect(drawRes.status).toBe(201);
    const { gameId } = await drawRes.json() as { gameId: string };

    for (const malformedGameId of ["", "   ", null, 123, { id: gameId }]) {
      const res = await invokeInternalEvent(db, {
        source: "house.free-game-start",
        gameId: malformedGameId,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        ok: false,
        started: false,
      });
    }

    // Waiting game must remain untouched
    const [gameRow] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
    expect(gameRow?.status).toBe("waiting");
  });

  test("rejects external forwarded requests to /api/internal/lambda-sqs-events", async () => {
    const db = await setupTestDB();
    const res = await invokeInternalEvent(
      db,
      { source: "house.free-game-draw", scheduledTime: "2026-12-25T23:00:00Z" },
      { headers: { "x-forwarded-for": "203.0.113.10" } },
    );
    expect(res.status).toBe(403);
  });
});
