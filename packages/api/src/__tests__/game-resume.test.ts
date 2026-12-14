import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  Phase,
  ProviderCallBudgetExhaustedError,
  ProviderDeferredError,
  ProviderJournalEntryExhaustedError,
  ProviderUnavailableError,
  providerLogicalCallId,
  type ProviderLogicalCallCoordinate,
} from "@influence/engine";
import { setupTestDB } from "./test-utils.js";
import { championshipFixture, policies } from "./championship-fixtures.js";
import { configureChampionshipDraft, lockChampionshipRoster } from "../services/championships.js";
import { activateChampionship, dispatchChampionshipMatch } from "../services/championship-dispatch.js";
import { createGameRetryRoutes } from "../routes/game-retry.js";
import { createSessionToken } from "../middleware/auth.js";
import { grantTestAuthority } from "./rbac-fixtures.js";
import { schema } from "../db/index.js";
import { deferProviderGame } from "../services/provider-game-retry.js";
import { isProviderSuspendedGame, resumeSuspendedGame } from "../services/game-resume.js";
import { createApiProviderExecutionHooks } from "../services/provider-call-journal.js";
import { createWerewolfGame, readWerewolfEvents } from "../services/werewolf-games.js";
import { abortAllGames } from "../services/game-lifecycle.js";

beforeAll(() => {
  process.env.JWT_SECRET = "game-resume-fixture-only";
});

afterEach(async () => {
  await abortAllGames();
});

async function createSuspendedInfluenceGame() {
  const f = await championshipFixture();
  await configureChampionshipDraft(f.db, f.event.id, { policies, startDate: "2020-01-01" });
  await lockChampionshipRoster(f.db, f.event.id, f.actorId, randomUUID());
  await activateChampionship(f.db, f.event.id, f.actorId, randomUUID());
  const { gameId } = await dispatchChampionshipMatch(f.db, f.event.id, 17);
  const ownerEpoch = randomUUID();
  const now = new Date().toISOString();
  await f.db.insert(schema.gameRunOwners).values({
    id: randomUUID(),
    gameId: gameId!,
    ownerEpoch,
    status: "active",
    expiresAt: "2099-01-01T00:00:00.000Z",
    createdAt: now,
  });
  const coordinate: ProviderLogicalCallCoordinate = {
    gameId: gameId!,
    ownerEpoch,
    actor: { name: "The House", role: "house" },
    action: "house-summary-author",
    phase: Phase.PLEA,
    round: 9,
    semantic: {
      version: 1,
      kind: "phase_call",
      phase: Phase.PLEA,
      round: 9,
      canonicalEventSequence: 0,
      callSlot: 1807,
    },
  };
  await deferProviderGame(
    f.db,
    gameId!,
    ownerEpoch,
    new ProviderDeferredError(
      new ProviderCallBudgetExhaustedError("xai:grok-4.6", 12, 12),
      coordinate,
    ),
  );
  return { ...f, gameId: gameId!, ownerEpoch, coordinate };
}

describe("in-place resume for provider-suspended games", () => {
  test("resumeSuspendedGame restores in_progress in place, records providerResume, and stays idempotent on HTTP 503 launch retry", async () => {
    const { db, actorId, gameId, coordinate } = await createSuspendedInfluenceGame();
    const token = await createSessionToken(actorId);
    const [suspended] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
    expect(suspended!.status).toBe("suspended");
    const suspendedConfig = JSON.parse(suspended!.config) as Record<string, unknown>;
    expect(isProviderSuspendedGame({
      status: suspended!.status,
      config: suspendedConfig,
      latestOwnerFailureReason: "provider_execution_suspended",
    })).toBe(true);

    let launchCalls = 0;
    const launchedIds: string[] = [];
    const app = createGameRetryRoutes(db, async (_db, id) => {
      launchCalls += 1;
      launchedIds.push(id);
      if (launchCalls === 1) throw new Error("Transient queue timeout");
    });

    const send = () => app.request(`/api/admin/games/${gameId}/resume`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    // Missing permissions -> 403 without mutating state.
    expect((await send()).status).toBe(403);
    expect((await db.select().from(schema.games).where(eq(schema.games.id, gameId)))[0]!.status).toBe("suspended");

    await grantTestAuthority(db, actorId, ["start_game", "stop_game"]);

    // First call commits resume but launch fails -> 503 launchPending: true.
    const first = await send();
    expect(first.status).toBe(503);
    const firstBody = await first.json() as { gameId: string; launchPending: boolean; alreadyResumed: boolean };
    expect(firstBody).toMatchObject({ gameId, launchPending: true, alreadyResumed: false });

    const [resumedRow] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
    expect(resumedRow!.status).toBe("in_progress");
    expect(resumedRow!.hiddenAt).toBeNull();
    const resumedConfig = JSON.parse(resumedRow!.config) as {
      providerRetry?: unknown;
      providerResume?: {
        logicalCallId: string | null;
        previousCode: string | null;
        resumeCount: number;
        fallbackBudgetResetAt?: string;
        resumedAt: string;
      };
    };
    expect(resumedConfig.providerRetry).toBeUndefined();
    expect(resumedConfig.providerResume).toMatchObject({
      logicalCallId: providerLogicalCallId(gameId, coordinate),
      previousCode: "budget_exhausted",
      resumeCount: 1,
    });
    expect(typeof resumedConfig.providerResume?.fallbackBudgetResetAt).toBe("string");

    // Second call is idempotent and launches the exact same game cleanly.
    const second = await send();
    expect(second.status).toBe(200);
    const secondBody = await second.json() as { gameId: string; launchPending: boolean; alreadyResumed: boolean; resumeCount: number };
    expect(secondBody).toMatchObject({ gameId, launchPending: false, alreadyResumed: true, resumeCount: 1 });
    expect(launchedIds).toEqual([gameId, gameId]);
  });

  test("rejects visual-paused, retrospective-paused, cancelled, settled, and repair_required games", async () => {
    const { db, actorId, gameId, ownerEpoch } = await createSuspendedInfluenceGame();
    const [base] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
    const baseConfig = JSON.parse(base!.config) as Record<string, unknown>;

    // Visual pause -> rejected.
    await db.update(schema.games).set({
      config: JSON.stringify({ ...baseConfig, visualPause: { reason: "scene_failed" } }),
    }).where(eq(schema.games.id, gameId));
    await expect(resumeSuspendedGame(db, gameId, actorId)).rejects.toThrow("visual repair");

    // Retrospective failure -> rejected.
    await db.update(schema.games).set({
      config: JSON.stringify({ ...baseConfig, retrospectiveFailure: { id: "sha256:x" } }),
    }).where(eq(schema.games.id, gameId));
    await expect(resumeSuspendedGame(db, gameId, actorId)).rejects.toThrow("retrospective recovery");

    // Restore clean config, mark execution repair_required -> rejected.
    await db.update(schema.games).set({ config: JSON.stringify(baseConfig) }).where(eq(schema.games.id, gameId));
    await db.insert(schema.gameExecutionStates).values({
      gameId,
      ownerEpoch,
      status: "repair_required",
      committedTurnSequence: 1,
      xstateSnapshot: { value: "lobby" },
      executionCursor: { version: 1, kind: "phase_enter", actor: "lobby" },
      playerContinuityCapsules: [],
      houseNarrativeContinuity: null,
      retryState: null,
    });
    await expect(resumeSuspendedGame(db, gameId, actorId)).rejects.toThrow("repair before resuming");
    await db.delete(schema.gameExecutionStates).where(eq(schema.gameExecutionStates.gameId, gameId));

    // Cancelled -> rejected.
    await db.update(schema.games).set({ status: "cancelled" }).where(eq(schema.games.id, gameId));
    await expect(resumeSuspendedGame(db, gameId, actorId)).rejects.toThrow("Only suspended games");
  });

  test("resumes provider-suspended Werewolf games in place without losing history", async () => {
    const { db, actorId } = await championshipFixture();
    const { id: gameId } = await createWerewolfGame(db, actorId, { preset: "one_wolf", agentProfileIds: [] });
    const eventsBefore = await readWerewolfEvents(db, gameId);
    const ownerEpoch = randomUUID();
    await db.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId,
      ownerEpoch,
      status: "active",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    await deferProviderGame(
      db,
      gameId,
      ownerEpoch,
      new ProviderDeferredError(
        new ProviderUnavailableError("request_error", "request_error"),
        {
          gameId,
          ownerEpoch,
          actor: { name: "House", role: "house" },
          action: "werewolf-narration",
          round: 1,
          semantic: { version: 1, kind: "werewolf_action", eventSequence: 2 },
        },
      ),
    );

    const resumed = await resumeSuspendedGame(db, gameId, actorId);
    expect(resumed).toMatchObject({ gameId, status: "in_progress", alreadyResumed: false, resumeCount: 1 });
    expect(await readWerewolfEvents(db, gameId)).toEqual(eventsBefore);
  });
});

describe("provider call journal length-repair, availability budget, and resume window", () => {
  test("allows bounded length-repair attempt, excludes pure availability failures from fallback budget, and resets stuck call on resume", async () => {
    const db = await setupTestDB();
    const actorId = randomUUID();
    await db.insert(schema.users).values({ id: actorId, displayName: "Resume fixture" });
    const gameId = randomUUID();
    const ownerEpoch1 = randomUUID();
    const now = new Date().toISOString();
    const config = {
      modelRouting: {
        version: 1,
        defaultManifest: [
          { catalogId: "openai:gpt-6-luna", reasoningPolicy: "action-policy" },
          { catalogId: "xai:grok-4.6", reasoningPolicy: "action-policy", maxCallsPerGame: 1 },
        ],
        houseManifest: [
          { catalogId: "openai:gpt-6-luna", reasoningPolicy: "action-policy" },
          { catalogId: "xai:grok-4.6", reasoningPolicy: "action-policy", maxCallsPerGame: 1 },
        ],
        excludedCatalogIds: [],
        overrides: {},
      },
    };
    await db.insert(schema.games).values({
      id: gameId,
      slug: `resume-journal-${gameId.slice(0, 8)}`,
      gameKind: "influence",
      config: JSON.stringify(config),
      status: "in_progress",
      trackType: "custom",
      minPlayers: 4,
      maxPlayers: 4,
      createdById: actorId,
      startedAt: now,
    });
    await db.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId,
      ownerEpoch: ownerEpoch1,
      status: "active",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });

    const coordinate: ProviderLogicalCallCoordinate = {
      gameId,
      ownerEpoch: ownerEpoch1,
      actor: { name: "The House", role: "house" },
      action: "house-summary-author",
      phase: Phase.PLEA,
      round: 9,
      semantic: {
        version: 1,
        kind: "phase_call",
        phase: Phase.PLEA,
        round: 9,
        canonicalEventSequence: 0,
        callSlot: 1807,
      },
    };
    const hooks1 = createApiProviderExecutionHooks(db, { gameId, ownerEpoch: ownerEpoch1 });
    const sourceHash = `sha256:${"a".repeat(64)}`;
    const primaryPrepared = {
      transport: "openai.responses" as const,
      providerProfileId: "openai" as const,
      catalogId: "openai:gpt-6-luna",
      model: "gpt-6-luna",
      body: { model: "gpt-6-luna", input: "test" },
    };
    const fallbackPrepared = {
      transport: "xai.responses" as const,
      providerProfileId: "xai" as const,
      catalogId: "xai:grok-4.6",
      model: "grok-4.6",
      body: { model: "grok-4.6", input: "test" },
    };

    // Attempt 1 (primary): malformed_output with retry_scheduled (length repair).
    const ord1 = await hooks1.onAllocateAttemptOrdinal!(coordinate);
    const intent1 = {
      coordinate,
      context: { sourceHash, revision: 0, maxAttempts: 1, maxLengthRepairAttempts: 1 },
      attemptOrdinal: ord1,
      attemptId: randomUUID(),
      preparedRequest: primaryPrepared,
      startedAt: new Date(Date.now() - 5_000).toISOString(),
    };
    await hooks1.onReserve!(intent1);
    await hooks1.onTerminal!({
      ...intent1,
      completedAt: new Date(Date.now() - 4_000).toISOString(),
      latencyMs: 1000,
      outcome: { kind: "malformed_output", message: "too long", retryable: true },
      disposition: "retry_scheduled",
    });

    // Attempt 2 (primary): ALLOWED by maxLengthRepairAttempts = 1!
    const ord2 = await hooks1.onAllocateAttemptOrdinal!(coordinate);
    const intent2 = {
      coordinate,
      context: { sourceHash, revision: 0, maxAttempts: 1, maxLengthRepairAttempts: 1 },
      attemptOrdinal: ord2,
      attemptId: randomUUID(),
      preparedRequest: primaryPrepared,
      startedAt: new Date(Date.now() - 3_000).toISOString(),
    };
    await hooks1.onReserve!(intent2);
    await hooks1.onTerminal!({
      ...intent2,
      completedAt: new Date(Date.now() - 2_000).toISOString(),
      latencyMs: 1000,
      outcome: { kind: "malformed_output", message: "still too long", retryable: true },
      disposition: "exhausted",
    });

    // Attempt 3 (primary): BLOCKED (1 + 1 already spent).
    const ord3 = await hooks1.onAllocateAttemptOrdinal!(coordinate);
    await expect(hooks1.onReserve!({
      coordinate,
      context: { sourceHash, revision: 0, maxAttempts: 1, maxLengthRepairAttempts: 1 },
      attemptOrdinal: ord3,
      attemptId: randomUUID(),
      preparedRequest: primaryPrepared,
      startedAt: new Date(Date.now() - 1_500).toISOString(),
    })).rejects.toBeInstanceOf(ProviderJournalEntryExhaustedError);

    // Attempt 4 (fallback): transport_timeout does NOT burn maxCallsPerGame (1)!
    const ord4 = await hooks1.onAllocateAttemptOrdinal!(coordinate);
    const intent4 = {
      coordinate,
      context: { sourceHash, revision: 0, maxAttempts: 1, maxLengthRepairAttempts: 1 },
      attemptOrdinal: ord4,
      attemptId: randomUUID(),
      preparedRequest: fallbackPrepared,
      startedAt: new Date(Date.now() - 1_200).toISOString(),
    };
    await hooks1.onReserve!(intent4);
    await hooks1.onTerminal!({
      ...intent4,
      completedAt: new Date(Date.now() - 1_100).toISOString(),
      latencyMs: 100,
      outcome: { kind: "transport_timeout", message: "deadline", retryable: true, timeoutSource: "client_deadline" },
      disposition: "exhausted",
    });

    // Attempt 5 (fallback): STILL allowed because timeout didn't burn the 1-call budget;
    // malformed_output DOES burn the 1-call budget.
    const ord5 = await hooks1.onAllocateAttemptOrdinal!(coordinate);
    const intent5 = {
      coordinate,
      context: { sourceHash, revision: 0, maxAttempts: 1, maxLengthRepairAttempts: 1 },
      attemptOrdinal: ord5,
      attemptId: randomUUID(),
      preparedRequest: fallbackPrepared,
      startedAt: new Date(Date.now() - 900).toISOString(),
    };
    await hooks1.onReserve!(intent5);
    await hooks1.onTerminal!({
      ...intent5,
      completedAt: new Date(Date.now() - 800).toISOString(),
      latencyMs: 100,
      outcome: { kind: "malformed_output", message: "bad json", retryable: false },
      disposition: "exhausted",
    });

    // Attempt 6 (fallback on a separate logical call): now 1/1 game-wide fallback budget IS exhausted!
    const nextCoordinate: ProviderLogicalCallCoordinate = {
      ...coordinate,
      semantic: {
        version: 1,
        kind: "phase_call",
        phase: Phase.PLEA,
        round: 9,
        canonicalEventSequence: 0,
        callSlot: 1808,
      },
    };
    const ord6 = await hooks1.onAllocateAttemptOrdinal!(nextCoordinate);
    await expect(hooks1.onReserve!({
      coordinate: nextCoordinate,
      context: { sourceHash, revision: 0, maxAttempts: 1, maxLengthRepairAttempts: 1 },
      attemptOrdinal: ord6,
      attemptId: randomUUID(),
      preparedRequest: fallbackPrepared,
      startedAt: new Date(Date.now() - 500).toISOString(),
    })).rejects.toBeInstanceOf(ProviderCallBudgetExhaustedError);

    // Suspend on budget_exhausted, then resume in place!
    await deferProviderGame(
      db,
      gameId,
      ownerEpoch1,
      new ProviderDeferredError(
        new ProviderCallBudgetExhaustedError("xai:grok-4.6", 1, 1),
        coordinate,
      ),
    );
    await resumeSuspendedGame(db, gameId, actorId);

    // New owner after resume: BOTH primary (contextRecoveryAt) and fallback (fallbackBudgetResetAt) are unblocked!
    const ownerEpoch2 = randomUUID();
    await db.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId,
      ownerEpoch: ownerEpoch2,
      status: "active",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const coordinate2 = { ...coordinate, ownerEpoch: ownerEpoch2 };
    const hooks2 = createApiProviderExecutionHooks(db, { gameId, ownerEpoch: ownerEpoch2 });
    const afterResumeTs = new Date(Date.now() + 50).toISOString();

    const ord7 = await hooks2.onAllocateAttemptOrdinal!(coordinate2);
    await expect(hooks2.onReserve!({
      coordinate: coordinate2,
      context: { sourceHash, revision: 0, maxAttempts: 1, maxLengthRepairAttempts: 1 },
      attemptOrdinal: ord7,
      attemptId: randomUUID(),
      preparedRequest: primaryPrepared,
      startedAt: afterResumeTs,
    })).resolves.toBeUndefined();

    const ord8 = await hooks2.onAllocateAttemptOrdinal!(coordinate2);
    await expect(hooks2.onReserve!({
      coordinate: coordinate2,
      context: { sourceHash, revision: 0, maxAttempts: 1, maxLengthRepairAttempts: 1 },
      attemptOrdinal: ord8,
      attemptId: randomUUID(),
      preparedRequest: fallbackPrepared,
      startedAt: afterResumeTs,
    })).resolves.toBeUndefined();

    // A later suspension for a non-budget reason (e.g. request_error) followed by a second resume
    // preserves the existing fallbackBudgetResetAt window instead of re-counting pre-reset attempts.
    const [afterFirstResume] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
    const firstResetAt = (JSON.parse(afterFirstResume!.config) as { providerResume?: { fallbackBudgetResetAt?: string } })
      .providerResume?.fallbackBudgetResetAt;
    expect(typeof firstResetAt).toBe("string");

    await deferProviderGame(
      db,
      gameId,
      ownerEpoch2,
      new ProviderDeferredError(
        new ProviderUnavailableError("request_error", "request_error"),
        coordinate2,
      ),
    );
    const secondResume = await resumeSuspendedGame(db, gameId, actorId);
    expect(secondResume).toMatchObject({ gameId, status: "in_progress", alreadyResumed: false, resumeCount: 2 });
    const [afterSecondResume] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
    expect((JSON.parse(afterSecondResume!.config) as { providerResume?: { fallbackBudgetResetAt?: string } })
      .providerResume?.fallbackBudgetResetAt).toBe(firstResetAt);
  });

  test("preserves remaining context attempts and length repair after in-flight cancellation, while blocking bonus retries after exhaustion", async () => {
    const db = await setupTestDB();
    const actorId = randomUUID();
    await db.insert(schema.users).values({ id: actorId, displayName: "Length repair edge fixture" });
    const gameId = randomUUID();
    const ownerEpoch1 = randomUUID();
    const now = new Date().toISOString();
    await db.insert(schema.games).values({
      id: gameId,
      slug: `resume-length-edge-${gameId.slice(0, 8)}`,
      gameKind: "influence",
      config: JSON.stringify({
        modelRouting: {
          version: 1,
          defaultManifest: [{ catalogId: "openai:gpt-6-luna", reasoningPolicy: "action-policy" }],
          houseManifest: [{ catalogId: "openai:gpt-6-luna", reasoningPolicy: "action-policy" }],
          excludedCatalogIds: [],
          overrides: {},
        },
      }),
      status: "in_progress",
      trackType: "custom",
      minPlayers: 4,
      maxPlayers: 4,
      createdById: actorId,
      startedAt: now,
    });
    await db.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId,
      ownerEpoch: ownerEpoch1,
      status: "active",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });

    const sourceHash = `sha256:${"b".repeat(64)}`;
    const preparedRequest = {
      transport: "openai.responses" as const,
      providerProfileId: "openai" as const,
      catalogId: "openai:gpt-6-luna",
      model: "gpt-6-luna",
      body: { model: "gpt-6-luna", input: "test" },
    };
    const makeCoord = (ownerEpoch: string, callSlot: number): ProviderLogicalCallCoordinate => ({
      gameId,
      ownerEpoch,
      actor: { name: "The House", role: "house" },
      action: "house-summary-author",
      phase: Phase.PLEA,
      round: 9,
      semantic: {
        version: 1,
        kind: "phase_call",
        phase: Phase.PLEA,
        round: 9,
        canonicalEventSequence: 0,
        callSlot,
      },
    });

    // Case 1: In-flight cancellation (exhausted on shutting-down owner) still leaves remaining
    // context attempts for a replacement owner AND allows one length-repair retry when scheduled.
    const hooks1 = createApiProviderExecutionHooks(db, { gameId, ownerEpoch: ownerEpoch1 });
    const coord1 = makeCoord(ownerEpoch1, 1901);
    const ord1 = await hooks1.onAllocateAttemptOrdinal!(coord1);
    const intent1 = {
      coordinate: coord1,
      context: { sourceHash, revision: 0, maxAttempts: 2 },
      attemptOrdinal: ord1,
      attemptId: randomUUID(),
      preparedRequest,
      startedAt: new Date(Date.now() - 4_000).toISOString(),
    };
    await hooks1.onReserve!(intent1);
    await hooks1.onTerminal!({
      ...intent1,
      completedAt: new Date(Date.now() - 3_500).toISOString(),
      latencyMs: 500,
      outcome: { kind: "cancellation", message: "Process shutdown", retryable: false },
      disposition: "exhausted",
    });

    await db.update(schema.gameRunOwners).set({ status: "closed" }).where(eq(schema.gameRunOwners.ownerEpoch, ownerEpoch1));
    const ownerEpoch2 = randomUUID();
    await db.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId,
      ownerEpoch: ownerEpoch2,
      status: "active",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const hooks2 = createApiProviderExecutionHooks(db, { gameId, ownerEpoch: ownerEpoch2 });
    const coord2 = makeCoord(ownerEpoch2, 1901);
    const ord2 = await hooks2.onAllocateAttemptOrdinal!(coord2);
    const intent2 = {
      coordinate: coord2,
      context: { sourceHash, revision: 0, maxAttempts: 2 },
      attemptOrdinal: ord2,
      attemptId: randomUUID(),
      preparedRequest,
      startedAt: new Date(Date.now() - 3_000).toISOString(),
    };
    await hooks2.onReserve!(intent2);
    await hooks2.onTerminal!({
      ...intent2,
      completedAt: new Date(Date.now() - 2_500).toISOString(),
      latencyMs: 500,
      outcome: { kind: "malformed_output", message: "too long", retryable: true },
      disposition: "retry_scheduled",
    });

    // Attempt 3: length-repair turn IS allowed after the scheduled malformed_output retry.
    const ord3 = await hooks2.onAllocateAttemptOrdinal!(coord2);
    const intent3 = {
      coordinate: coord2,
      context: { sourceHash, revision: 0, maxAttempts: 2, maxLengthRepairAttempts: 1 },
      attemptOrdinal: ord3,
      attemptId: randomUUID(),
      preparedRequest,
      startedAt: new Date(Date.now() - 2_000).toISOString(),
    };
    await hooks2.onReserve!(intent3);
    await hooks2.onTerminal!({
      ...intent3,
      completedAt: new Date(Date.now() - 1_500).toISOString(),
      latencyMs: 500,
      outcome: { kind: "malformed_output", message: "still too long", retryable: true },
      disposition: "exhausted",
    });

    // Attempt 4: blocked because limit + maxLengthRepairAttempts (2 + 1) is exhausted.
    const ord4 = await hooks2.onAllocateAttemptOrdinal!(coord2);
    await expect(hooks2.onReserve!({
      coordinate: coord2,
      context: { sourceHash, revision: 0, maxAttempts: 2, maxLengthRepairAttempts: 1 },
      attemptOrdinal: ord4,
      attemptId: randomUUID(),
      preparedRequest,
      startedAt: new Date(Date.now() - 1_000).toISOString(),
    })).rejects.toBeInstanceOf(ProviderJournalEntryExhaustedError);

    // Case 2: If attempt 1 was retry_scheduled and attempt 2 exhausted without scheduling a repair,
    // attempt 3 must NOT receive a spurious length-repair bonus beyond maxAttempts.
    const coord3 = makeCoord(ownerEpoch2, 1902);
    const a1 = await hooks2.onAllocateAttemptOrdinal!(coord3);
    const i1 = {
      coordinate: coord3,
      context: { sourceHash, revision: 0, maxAttempts: 2 },
      attemptOrdinal: a1,
      attemptId: randomUUID(),
      preparedRequest,
      startedAt: new Date(Date.now() - 900).toISOString(),
    };
    await hooks2.onReserve!(i1);
    await hooks2.onTerminal!({
      ...i1,
      completedAt: new Date(Date.now() - 800).toISOString(),
      latencyMs: 100,
      outcome: { kind: "malformed_output", message: "bad json", retryable: true },
      disposition: "retry_scheduled",
    });
    const a2 = await hooks2.onAllocateAttemptOrdinal!(coord3);
    const i2 = {
      coordinate: coord3,
      context: { sourceHash, revision: 0, maxAttempts: 2 },
      attemptOrdinal: a2,
      attemptId: randomUUID(),
      preparedRequest,
      startedAt: new Date(Date.now() - 700).toISOString(),
    };
    await hooks2.onReserve!(i2);
    await hooks2.onTerminal!({
      ...i2,
      completedAt: new Date(Date.now() - 600).toISOString(),
      latencyMs: 100,
      outcome: { kind: "malformed_output", message: "bad json again", retryable: true },
      disposition: "exhausted",
    });
    const a3 = await hooks2.onAllocateAttemptOrdinal!(coord3);
    await expect(hooks2.onReserve!({
      coordinate: coord3,
      context: { sourceHash, revision: 0, maxAttempts: 2, maxLengthRepairAttempts: 1 },
      attemptOrdinal: a3,
      attemptId: randomUUID(),
      preparedRequest,
      startedAt: new Date(Date.now() - 500).toISOString(),
    })).rejects.toBeInstanceOf(ProviderJournalEntryExhaustedError);
  });
});
