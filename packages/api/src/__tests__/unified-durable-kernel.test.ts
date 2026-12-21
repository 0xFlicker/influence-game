import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import OpenAI from "openai";
import {
  ProviderDeferredError,
  ProviderUnavailableError,
  createProviderAdapter,
  fixtureRetrospectiveCapacity,
  fixtureWerewolfRetrospective,
  modelCatalogEntryById,
  type LlmProviderRuntime,
  type ProviderLogicalCallCoordinate,
} from "@influence/engine";
import {
  DURABLE_GAME_KINDS,
  DurableExecutionWindowError,
  DurableShutdownError,
  DurableSoftBudgetError,
  assertExecutionWindowRemaining,
  createDurablePreemptionFence,
  evaluateContextAdaptation,
  runDurableKernelLoop,
  type DurableGameKernelAdapter,
  type DurableGameKind,
  type DurableStepPlan,
} from "@influence/engine/durable-kernel";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import {
  WerewolfModelAgent,
  advanceWerewolf,
  nextWerewolfStep,
  replayWerewolf,
  startWerewolf,
  werewolfConfig,
} from "@influence/engine/werewolf";
import { createWerewolfStore } from "../services/werewolf-games.js";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  assertDurableSoftProviderBudget,
  createSharedGameWorkerLifecycleCoordinator,
  handleDurableProviderDeferral,
  houseGameRunRegistry,
  startDurableOwnerLeaseHeartbeat,
} from "../services/durable-kernel/index.js";
import { createApiProviderExecutionHooks } from "../services/provider-call-journal.js";
import { Phase } from "@influence/engine";
import {
  abortAllGames,
  getActiveGameCount,
  isGameRunning,
  startGame,
  waitForGameCompletion,
} from "../services/game-lifecycle.js";
import { launchExactGameWithOutcome } from "../services/game-launch.js";
import { relinquishDurableGameRunOwner } from "../services/game-ownership.js";
import { adoptInProgressDurableGamesOnStartup } from "../services/startup-durable-games.js";
import {
  setPayloadObjectStoreForTests,
  storeJson,
  storeText,
} from "../services/payload-storage.js";
import {
  PuzzlerShutdownError,
  activePuzzlerCount,
  isPuzzlerRunning,
  startPuzzlerRuntime,
  waitForPuzzlerCompletion,
} from "../services/puzzler/controller.js";
import { PuzzlerBudgetError } from "../services/puzzler/failure.js";
import {
  activeWerewolfCount,
  isWerewolfRunning,
  startWerewolfRuntime,
  waitForWerewolfCompletion,
} from "../services/werewolf-runtime.js";
import { testPayloadStore } from "./payload-test-store.js";
import { setupTestDB } from "./test-utils.js";

const ZERO_DIGEST = `sha256:${"0".repeat(64)}` as const;

interface SeededTripleKernel {
  readonly influence: { gameId: string; ownerEpoch: string };
  readonly werewolf: { gameId: string; ownerEpoch: string };
  readonly puzzler: { gameId: string; ownerEpoch: string };
}

async function seedAllThreeGameKinds(db: DrizzleDB): Promise<SeededTripleKernel> {
  setPayloadObjectStoreForTests(testPayloadStore);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 120_000).toISOString();
  const userId = `kernel-user-${randomUUID().slice(0, 8)}`;
  await db.insert(schema.users).values({
    id: userId,
    displayName: "Kernel Contract Tester",
  });

  // 1) Influence in_progress game with durable execution state & active owner lease
  const influenceId = `inf-kernel-${randomUUID().slice(0, 8)}`;
  const influenceEpoch = randomUUID();
  await db.insert(schema.games).values({
    id: influenceId,
    slug: `slug-${influenceId}`,
    gameKind: "influence",
    config: JSON.stringify({ visibility: "unlisted" }),
    status: "in_progress",
    minPlayers: 2,
    maxPlayers: 6,
    startedAt: now.toISOString(),
  });
  await db.insert(schema.gameRunOwners).values({
    id: randomUUID(),
    gameId: influenceId,
    ownerEpoch: influenceEpoch,
    processId: "worker-initial",
    expiresAt,
    lastPersistedEventSequence: 0,
  });
  await db.insert(schema.gameExecutionStates).values({
    gameId: influenceId,
    ownerEpoch: influenceEpoch,
    status: "ready",
    committedTurnSequence: 3,
    xstateSnapshot: {},
    executionCursor: { version: 1, kind: "phase_enter", actor: "lobby" },
    playerContinuityCapsules: [],
    houseNarrativeContinuity: null,
    retryState: null,
  });

  // 2) Werewolf in_progress game with active owner lease
  const werewolfId = `ww-kernel-${randomUUID().slice(0, 8)}`;
  const werewolfEpoch = randomUUID();
  await db.insert(schema.games).values({
    id: werewolfId,
    slug: `slug-${werewolfId}`,
    gameKind: "werewolf",
    config: JSON.stringify({ visibility: "unlisted", rulesVersion: 14 }),
    status: "in_progress",
    minPlayers: 6,
    maxPlayers: 6,
    startedAt: now.toISOString(),
  });
  await db.insert(schema.gameRunOwners).values({
    id: randomUUID(),
    gameId: werewolfId,
    ownerEpoch: werewolfEpoch,
    processId: "worker-initial",
    expiresAt,
    lastPersistedEventSequence: 1,
  });
  const wwPlayers = Array.from({ length: 6 }, (_, index) => ({
    id: `ww-p${index + 1}`,
    name: `Villager ${index + 1}`,
    personality: "Observant",
    backstory: "House regular",
    strategy: "Track inconsistencies",
    avatarUrl: null,
  }));
  const wwStarted = startWerewolf(
    werewolfId,
    wwPlayers,
    werewolfConfig("one_wolf", 6),
    "kernel-contract-seed",
  );
  await db.insert(schema.werewolfEvents).values({
    gameId: werewolfId,
    sequence: 1,
    event: wwStarted,
  });

  // 3) Puzzler (SDK v3) in_progress game with running puzzler_matches & active owner lease
  const compId = `comp-kernel-${randomUUID().slice(0, 8)}`;
  const versionDigest = canonicalDigest({ compId });
  await db.insert(schema.competitions).values({
    id: compId,
    ownerId: userId,
    slug: `slug-${compId}`,
    title: "Kernel Contract Puzzler",
    specification: await storeText("Cross-kernel durable contract competition."),
  });
  await db.insert(schema.competitionVersions).values({
    digest: versionDigest,
    competitionId: compId,
    version: 1,
    status: "qualified",
    manifest: await storeJson({ title: "Kernel Contract Puzzler" }),
    files: await storeJson([]),
    qualification: await storeJson({ status: "passed" }),
  });

  const puzzlerId = `puz-kernel-${randomUUID().slice(0, 8)}`;
  const puzzlerEpoch = randomUUID();
  const deadlineMs = now.getTime() + 60 * 60_000;
  await db.insert(schema.games).values({
    id: puzzlerId,
    slug: `slug-${puzzlerId}`,
    gameKind: "puzzler",
    config: JSON.stringify({
      visibility: "unlisted",
      versionDigest,
      puzzlerSdk: 3,
      executionPolicy: "models",
      executionDeadlineMs: deadlineMs,
    }),
    hiddenAt: now.toISOString(),
    status: "in_progress",
    createdById: userId,
    minPlayers: 2,
    maxPlayers: 2,
    startedAt: now.toISOString(),
  });
  const payloadRef = await storeJson({ sdk: 3, purpose: "play" });
  await db.insert(schema.puzzlerMatches).values({
    gameId: puzzlerId,
    ownerId: userId,
    requestId: `req-${puzzlerId}`,
    requestHash: canonicalDigest({ puzzlerId }),
    versionDigest,
    head: 0,
    headHash: ZERO_DIGEST,
    commissionHash: canonicalDigest({ kind: "ranking" }),
    status: "running",
    input: payloadRef,
    checkpoint: payloadRef,
  });
  await db.insert(schema.gameRunOwners).values({
    id: randomUUID(),
    gameId: puzzlerId,
    ownerEpoch: puzzlerEpoch,
    processId: "worker-initial",
    expiresAt,
    lastPersistedEventSequence: 0,
  });

  return {
    influence: { gameId: influenceId, ownerEpoch: influenceEpoch },
    werewolf: { gameId: werewolfId, ownerEpoch: werewolfEpoch },
    puzzler: { gameId: puzzlerId, ownerEpoch: puzzlerEpoch },
  };
}

function makeDeferredError(
  gameId: string,
  kind: "rate_limit" | "budget_exhausted" | "authentication",
): ProviderDeferredError {
  const coordinate: ProviderLogicalCallCoordinate = {
    actor: { id: "p1", name: "Aria", role: "player" },
    action: "kernel.contract.step",
    semantic: { version: 1, kind: "durable_turn", turnId: `turn-${gameId}-1`, subcallSlot: 1 },
  };
  const failure = new ProviderUnavailableError("Provider deferred for contract test", kind);
  return new ProviderDeferredError(failure, coordinate);
}

afterEach(async () => {
  await abortAllGames();
});

describe("Unified Durable Game Kernel Contract (Influence × Werewolf × Puzzler)", () => {
  test("identical owner-lease heartbeat renewal & stale-owner loss fencing across all three game kinds", async () => {
    const db = await setupTestDB();
    const games = await seedAllThreeGameKinds(db);

    for (const gameKind of DURABLE_GAME_KINDS) {
      const { gameId, ownerEpoch } = games[gameKind];
      const before = (
        await db
          .select({ expiresAt: schema.gameRunOwners.expiresAt })
          .from(schema.gameRunOwners)
          .where(
            and(
              eq(schema.gameRunOwners.gameId, gameId),
              eq(schema.gameRunOwners.ownerEpoch, ownerEpoch),
            ),
          )
      )[0]!;

      let leaseLostCalled = 0;
      const controller = new AbortController();
      const heartbeat = startDurableOwnerLeaseHeartbeat(db, {
        gameId,
        ownerEpoch,
        gameKind,
        intervalMs: 25,
        leaseMs: 300_000,
        signal: controller.signal,
        onLeaseLost: () => {
          leaseLostCalled += 1;
          controller.abort();
        },
      });

      // Wait for at least one successful renewal extending expiresAt
      await Bun.sleep(60);
      expect(heartbeat.leaseLost).toBe(false);
      const afterRenew = (
        await db
          .select({ expiresAt: schema.gameRunOwners.expiresAt })
          .from(schema.gameRunOwners)
          .where(
            and(
              eq(schema.gameRunOwners.gameId, gameId),
              eq(schema.gameRunOwners.ownerEpoch, ownerEpoch),
            ),
          )
      )[0]!;
      expect(Date.parse(afterRenew.expiresAt!)).toBeGreaterThan(Date.parse(before.expiresAt!));

      // Revoke the owner row out-of-band (simulating lease preemption by another worker)
      await db
        .update(schema.gameRunOwners)
        .set({ status: "expired", closedAt: new Date().toISOString() })
        .where(
          and(
            eq(schema.gameRunOwners.gameId, gameId),
            eq(schema.gameRunOwners.ownerEpoch, ownerEpoch),
          ),
        );

      await Bun.sleep(80);
      expect(heartbeat.leaseLost).toBe(true);
      expect(heartbeat.error).toBeTruthy();
      expect(leaseLostCalled).toBe(1);
      expect(controller.signal.aborted).toBe(true);
      heartbeat.stop();
    }
  });

  test("unified active-run registry + SIGTERM preemption relinquishes leases cleanly and re-adopts all three game kinds", async () => {
    const db = await setupTestDB();
    const games = await seedAllThreeGameKinds(db);

    const abortedByKind: Record<DurableGameKind, boolean> = {
      influence: false,
      werewolf: false,
      puzzler: false,
    };

    for (const gameKind of DURABLE_GAME_KINDS) {
      const { gameId, ownerEpoch } = games[gameKind];
      const controller = new AbortController();
      let resolveRun!: () => void;
      const promise = new Promise<void>((resolve) => {
        resolveRun = resolve;
      });
      controller.signal.addEventListener(
        "abort",
        () => {
          abortedByKind[gameKind] = true;
          void relinquishDurableGameRunOwner(db, gameId, ownerEpoch, "sigterm_preemption")
            .catch(() => false)
            .finally(() => {
              houseGameRunRegistry.unregister(gameId, promise);
              resolveRun();
            });
        },
        { once: true },
      );

      houseGameRunRegistry.register({
        gameId,
        gameKind,
        ownerEpoch,
        startedAt: new Date(),
        promise,
        abort: (reason) => controller.abort(reason ?? new DurableShutdownError()),
      });
    }

    // All three kinds reflected consistently in unified registry and per-kind facades
    expect(getActiveGameCount()).toBe(3);
    expect(isGameRunning(games.influence.gameId)).toBe(true);
    expect(isGameRunning(games.werewolf.gameId)).toBe(true);
    expect(isGameRunning(games.puzzler.gameId)).toBe(true);
    expect(isWerewolfRunning(games.werewolf.gameId)).toBe(true);
    expect(activeWerewolfCount()).toBe(1);
    expect(isPuzzlerRunning(games.puzzler.gameId)).toBe(true);
    expect(activePuzzlerCount()).toBe(1);

    // Simulate SIGTERM graceful shutdown
    await abortAllGames();
    expect(abortedByKind).toEqual({ influence: true, werewolf: true, puzzler: true });
    expect(getActiveGameCount()).toBe(0);
    expect(activeWerewolfCount()).toBe(0);
    expect(activePuzzlerCount()).toBe(0);

    // All three games remain in_progress and are atomically re-adopted by a replacement worker
    const adoptedEpochs = new Map<string, string>();
    const adoption = await adoptInProgressDurableGamesOnStartup(db, {
      processId: "replacement-worker",
      start: ({ gameId, ownerEpoch }) => {
        adoptedEpochs.set(gameId, ownerEpoch);
      },
    });
    expect(adoption.scanned).toBe(3);
    expect(adoption.skipped).toEqual([]);
    expect(new Set(adoption.adopted)).toEqual(
      new Set([games.influence.gameId, games.werewolf.gameId, games.puzzler.gameId]),
    );
    expect(adoptedEpochs.get(games.influence.gameId)).not.toBe(games.influence.ownerEpoch);
    expect(adoptedEpochs.get(games.werewolf.gameId)).not.toBe(games.werewolf.ownerEpoch);
    expect(adoptedEpochs.get(games.puzzler.gameId)).not.toBe(games.puzzler.ownerEpoch);
  });

  test("identical ProviderDeferredError deferral, retry gating, skip-on-abort, and non-retryable suspension across all three game kinds", async () => {
    const db = await setupTestDB();
    const games = await seedAllThreeGameKinds(db);

    for (const gameKind of DURABLE_GAME_KINDS) {
      const { gameId, ownerEpoch } = games[gameKind];
      const transientErr = makeDeferredError(gameId, "rate_limit");

      // Aborted / lease-lost runs never overwrite ownership via deferral
      expect(
        await handleDurableProviderDeferral(db, {
          gameId,
          ownerEpoch,
          error: transientErr,
          aborted: true,
          leaseLost: false,
        }),
      ).toBe("skipped");
      expect(
        await handleDurableProviderDeferral(db, {
          gameId,
          ownerEpoch,
          error: transientErr,
          aborted: false,
          leaseLost: true,
        }),
      ).toBe("skipped");

      // Live transient deferral keeps game in_progress with future readyAt and closes owner lease
      const deferred = await handleDurableProviderDeferral(db, {
        gameId,
        ownerEpoch,
        error: transientErr,
        aborted: false,
        leaseLost: false,
      });
      expect(deferred).toBe("deferred");

      const [row] = await db
        .select({ status: schema.games.status, config: schema.games.config })
        .from(schema.games)
        .where(eq(schema.games.id, gameId));
      expect(row?.status).toBe("in_progress");
      const cfg = JSON.parse(row!.config) as { providerRetry?: { readyAt: string; attempt: number; code: string } };
      expect(cfg.providerRetry?.attempt).toBe(1);
      expect(cfg.providerRetry?.code).toBe("rate_limit");
      expect(Date.parse(cfg.providerRetry!.readyAt)).toBeGreaterThan(Date.now());
    }

    // Re-adoption must skip all three while readyAt backoff is still pending
    const gated = await adoptInProgressDurableGamesOnStartup(db, {
      processId: "early-worker",
      start: () => {
        throw new Error("should not adopt while provider retry backoff is active");
      },
    });
    expect(gated.adopted).toEqual([]);
    expect(gated.skipped).toHaveLength(3);

    // Move readyAt into the past -> all three re-adopt and non-retryable failure suspends all three identically
    for (const gameKind of DURABLE_GAME_KINDS) {
      const { gameId } = games[gameKind];
      const [row] = await db
        .select({ config: schema.games.config })
        .from(schema.games)
        .where(eq(schema.games.id, gameId));
      const cfg = JSON.parse(row!.config) as Record<string, unknown> & {
        providerRetry?: Record<string, unknown>;
      };
      cfg.providerRetry = { ...cfg.providerRetry, readyAt: new Date(Date.now() - 1_000).toISOString() };
      await db
        .update(schema.games)
        .set({ config: JSON.stringify(cfg) })
        .where(eq(schema.games.id, gameId));
    }

    const reAdopted = new Map<string, string>();
    const resumed = await adoptInProgressDurableGamesOnStartup(db, {
      processId: "retry-worker",
      start: ({ gameId, ownerEpoch }) => {
        reAdopted.set(gameId, ownerEpoch);
      },
    });
    expect(resumed.adopted).toHaveLength(3);

    for (const gameKind of DURABLE_GAME_KINDS) {
      const { gameId } = games[gameKind];
      const freshEpoch = reAdopted.get(gameId)!;
      const suspended = await handleDurableProviderDeferral(db, {
        gameId,
        ownerEpoch: freshEpoch,
        error: makeDeferredError(gameId, "budget_exhausted"),
        aborted: false,
        leaseLost: false,
      });
      expect(suspended).toBe("suspended");
      const [row] = await db
        .select({ status: schema.games.status })
        .from(schema.games)
        .where(eq(schema.games.id, gameId));
      expect(row?.status).toBe("suspended");
    }
  });

  test("identical pre-request soft budget fencing, missing cost evidence preservation, execution window, and context-adaptation continuity across all three game kinds", async () => {
    const db = await setupTestDB();
    const games = await seedAllThreeGameKinds(db);

    for (const gameKind of DURABLE_GAME_KINDS) {
      const { gameId, ownerEpoch } = games[gameKind];

      // Seed game_cost_rollups below threshold with 2 unpriced calls preserved separately
      await db.insert(schema.gameCostRollups).values({
        id: randomUUID(),
        gameId,
        ownerEpoch: null,
        rollupScope: "game",
        callCount: 4,
        failedCallCount: 0,
        unpricedCallCount: 2,
        actualCostMicrousd: 400_000,
        estimatedCostMicrousd: 350_000,
      });

      const admitted = await assertDurableSoftProviderBudget(db, {
        gameId,
        maxProviderCostUsd: 1.0,
      });
      expect(admitted.admitted).toBe(true);
      expect(admitted.recordedUsd).toBeCloseTo(0.75, 6);
      expect(admitted.missingCostEvidenceCount).toBe(2);

      // Crossing the threshold blocks the next pre-request admission
      await db
        .update(schema.gameCostRollups)
        .set({ actualCostMicrousd: 700_000, estimatedCostMicrousd: 300_000 })
        .where(
          and(
            eq(schema.gameCostRollups.gameId, gameId),
            eq(schema.gameCostRollups.rollupScope, "game"),
          ),
        );

      await expect(
        assertDurableSoftProviderBudget(db, { gameId, maxProviderCostUsd: 1.0 }),
      ).rejects.toThrow(DurableSoftBudgetError);

      await expect(
        assertDurableSoftProviderBudget(db, {
          gameId,
          maxProviderCostUsd: 1.0,
          createError: () => new PuzzlerBudgetError(),
        }),
      ).rejects.toThrow(PuzzlerBudgetError);

      // Restart-immutable execution window fails closed once deadline passes
      expect(() => assertExecutionWindowRemaining(Date.now() - 10)).toThrow(
        DurableExecutionWindowError,
      );

      // Context-adaptation + journal replay inside runDurableKernelLoop:
      // oversized context adapts instead of failing, and step 1 replays idempotently from journal
      const journal = new Map<number, string>([[1, "replayed-from-journal"]]);
      const executedFresh: number[] = [];
      const adaptations: string[] = [];

      const controller = new AbortController();
      const fence = createDurablePreemptionFence({
        signal: controller.signal,
        getLeaseError: () => undefined,
      });

      const adapter: DurableGameKernelAdapter<{ seq: number }, DurableStepPlan, string> = {
        gameKind,
        gameId,
        ownerEpoch,
        async bootstrap() {
          return { seq: 0 };
        },
        async nextStep(state) {
          if (state.seq >= 2) return null;
          return {
            slot: state.seq + 1,
            action: `${gameKind}.turn`,
            actorId: "p1",
            baseEventSequence: state.seq,
            payload: { estimatedTokens: state.seq === 1 ? 180_000 : 4_000 },
          };
        },
        async executeStep(_state, plan) {
          const slot = Number(plan.slot);
          const cached = journal.get(slot);
          if (cached) return cached;
          const payload = plan.payload as { estimatedTokens: number };
          const directive = evaluateContextAdaptation({
            estimatedTokens: payload.estimatedTokens,
            maxInputTokens: 100_000,
            providerContextLimitHit: true,
            allowSummarization: true,
          });
          if (directive) {
            expect(directive.neverFailOnSizeAlone).toBe(true);
            expect(directive.preserveCanonicalAuthority).toBe(true);
            adaptations.push(directive.strategy);
          }
          executedFresh.push(slot);
          const value = `adapted-step-${slot}`;
          journal.set(slot, value);
          return value;
        },
        async commitStep(state, plan) {
          const slot = Number(plan.slot);
          state.seq = slot;
          return slot === 1
            ? { kind: "already_committed", nextEventSequence: 1 }
            : { kind: "committed", nextEventSequence: 2 };
        },
      };

      const outcome = await runDurableKernelLoop(adapter, {
        fence,
        executionWindow: {
          deadlineMs: Date.now() + 60_000,
          distinctFromTurnAllowance: true,
        },
      });
      expect(outcome).toEqual({ status: "completed", stepsExecuted: 2 });
      expect(executedFresh).toEqual([2]);
      expect(adaptations).toEqual(["summarize"]);
    }
  });

  test("B-1 & B-2: abortAllGames signals all kinds synchronously in one pass, carries PuzzlerShutdownError to mid-shutdown Puzzler registrations, and cancels/awaits starting reservations", async () => {
    const db = await setupTestDB();
    const seeded = await seedAllThreeGameKinds(db);

    const events: string[] = [];
    let releaseBlockedPuzzler!: () => void;
    const blockedPuzzlerDone = new Promise<void>((resolve) => {
      releaseBlockedPuzzler = resolve;
    });
    const lateReasons: unknown[] = [];

    // Register a blocked Puzzler run and an active Werewolf run
    const p1Promise = blockedPuzzlerDone.finally(() => {
      houseGameRunRegistry.unregister(seeded.puzzler.gameId, p1Promise);
    });
    houseGameRunRegistry.register({
      gameId: seeded.puzzler.gameId,
      gameKind: "puzzler",
      ownerEpoch: seeded.puzzler.ownerEpoch,
      startedAt: new Date(),
      promise: p1Promise,
      abort: (reason) => {
        events.push(`puzzler1:${reason instanceof PuzzlerShutdownError ? "shutdown" : "other"}`);
      },
    });

    let resolveWerewolf!: () => void;
    const wwPromise = new Promise<void>((resolve) => {
      resolveWerewolf = resolve;
    }).finally(() => {
      houseGameRunRegistry.unregister(seeded.werewolf.gameId, wwPromise);
    });
    houseGameRunRegistry.register({
      gameId: seeded.werewolf.gameId,
      gameKind: "werewolf",
      ownerEpoch: seeded.werewolf.ownerEpoch,
      startedAt: new Date(),
      promise: wwPromise,
      abort: (reason) => {
        events.push(`werewolf:${reason instanceof DurableShutdownError ? "shutdown" : "other"}`);
        resolveWerewolf();
      },
    });

    // Also create a starting reservation (Influence mid-construction)
    const reservation = houseGameRunRegistry.beginStarting(seeded.influence.gameId, "influence");
    expect(isGameRunning(seeded.influence.gameId)).toBe(true);
    let waitReturnedBeforeFinish = false;
    const completionWaiter = waitForGameCompletion(seeded.influence.gameId).then(() => {
      waitReturnedBeforeFinish = true;
    });

    const shutdownPromise = abortAllGames();

    // Tick 0: BOTH Puzzler AND Werewolf AND the starting Influence reservation must be signaled synchronously
    // even while Puzzler 1 is still blocked!
    expect(events).toEqual(["puzzler1:shutdown", "werewolf:shutdown"]);
    expect(reservation.signal.aborted).toBe(true);
    expect(reservation.signal.reason).toBeInstanceOf(DurableShutdownError);

    // A second Puzzler run registering mid-shutdown MUST immediately receive PuzzlerShutdownError (never undefined)
    const latePuzzlerId = `puzzler-late-${randomUUID().slice(0, 8)}`;
    let resolveLate!: () => void;
    const latePromise = new Promise<void>((resolve) => {
      resolveLate = resolve;
    }).finally(() => {
      houseGameRunRegistry.unregister(latePuzzlerId, latePromise);
    });
    houseGameRunRegistry.register({
      gameId: latePuzzlerId,
      gameKind: "puzzler",
      startedAt: new Date(),
      promise: latePromise,
      abort: (reason) => {
        lateReasons.push(reason);
        resolveLate();
      },
    });
    expect(lateReasons).toHaveLength(1);
    expect(lateReasons[0]).toBeInstanceOf(PuzzlerShutdownError);

    // Waiter on starting reservation must NOT resolve before reservation.finish()
    await Promise.resolve();
    expect(waitReturnedBeforeFinish).toBe(false);
    reservation.finish();
    await completionWaiter;
    expect(waitReturnedBeforeFinish).toBe(true);

    releaseBlockedPuzzler();
    await shutdownPromise;
    expect(getActiveGameCount()).toBe(0);

    // Startup cancellation via launchExactGameWithOutcome / startGame releases claimed owner cleanly
    const abortCtrl = new AbortController();
    abortCtrl.abort(new DurableShutdownError("SIGTERM during launch"));
    await expect(
      startGame(db, seeded.influence.gameId, seeded.influence.ownerEpoch, {
        signal: abortCtrl.signal,
      }),
    ).rejects.toThrow(DurableShutdownError);
    const [infOwnerAfterCancel] = await db
      .select()
      .from(schema.gameRunOwners)
      .where(eq(schema.gameRunOwners.ownerEpoch, seeded.influence.ownerEpoch));
    expect(infOwnerAfterCancel?.status).toBe("expired");
    expect(infOwnerAfterCancel?.failureReason).toBe("startup_cancelled_before_run");

    // Re-launch with already-aborted signal via launchExactGameWithOutcome rejects before claiming
    await expect(
      launchExactGameWithOutcome(db, seeded.influence.gameId, { signal: abortCtrl.signal }),
    ).rejects.toThrow(DurableShutdownError);
  });

  test("B-3: Werewolf initialization failure during freezeLiveAudio leaves zero running heartbeat timers", async () => {
    const db = await setupTestDB();
    const seeded = await seedAllThreeGameKinds(db);
    await db
      .update(schema.games)
      .set({ config: JSON.stringify({ visibility: "unlisted", rulesVersion: 14, audioMode: true }) })
      .where(eq(schema.games.id, seeded.werewolf.gameId));

    let renewCalls = 0;
    await expect(
      startWerewolfRuntime(
        db,
        seeded.werewolf.gameId,
        seeded.werewolf.ownerEpoch,
        {
          async decide() {
            return { kind: "speech", cue: null, text: null };
          },
          getRetrospectiveStatement: fixtureWerewolfRetrospective,
          prepareRetrospectiveCapacity: fixtureRetrospectiveCapacity,
        },
        {
          heartbeatIntervalMs: 15,
          renewLease: async () => {
            renewCalls += 1;
          },
          freezeLiveAudioFn: async () => {
            throw new Error("Simulated live audio freeze failure");
          },
        },
      ),
    ).rejects.toThrow("Simulated live audio freeze failure");

    expect(isWerewolfRunning(seeded.werewolf.gameId)).toBe(false);
    expect(activeWerewolfCount()).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(renewCalls).toBe(0);
  });

  test("B-6: Puzzler transient heartbeat renewal failure aborts promptly and relinquishes owner without suspending match, while stale replacement-owner renewal is a no-op", async () => {
    const db = await setupTestDB();
    const seeded = await seedAllThreeGameKinds(db);
    const seeded2 = await seedAllThreeGameKinds(db);

    let renewalTriggered = false;
    const prevEnv = process.env.INFLUENCE_API_TEST_MOCK_RUNNER;
    process.env.INFLUENCE_API_TEST_MOCK_RUNNER = "true";
    try {
      // Seed a real replacement-owner case vs transient-renewal case through real startPuzzlerRuntime:
      // 1) Transient failure while owner is still active: simulate heartbeat firing on interval 1ms
      await db
        .update(schema.games)
        .set({
          config: JSON.stringify({
            visibility: "unlisted",
            puzzlerSdk: 3,
            executionPolicy: "models",
            executionDeadlineMs: Date.now() + 60_000,
          }),
        })
        .where(eq(schema.games.id, seeded2.puzzler.gameId));
      // Insert a competing replacement owner for seeded.puzzler to test stale-owner fencing too
      const replacementEpoch = randomUUID();
      await db
        .update(schema.gameRunOwners)
        .set({ status: "expired", closedAt: new Date().toISOString() })
        .where(eq(schema.gameRunOwners.ownerEpoch, seeded.puzzler.ownerEpoch));
      await db.insert(schema.gameRunOwners).values({
        id: randomUUID(),
        gameId: seeded.puzzler.gameId,
        ownerEpoch: replacementEpoch,
        processId: "replacement-worker",
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        lastPersistedEventSequence: 0,
      });

      // Stale epoch relinquishing on lease loss MUST NOT touch replacement owner
      const staleRelinquished = await relinquishDurableGameRunOwner(
        db,
        seeded.puzzler.gameId,
        seeded.puzzler.ownerEpoch,
        "owner_heartbeat_failed",
      );
      expect(staleRelinquished).toBe(false);
      const [replacementOwner] = await db
        .select()
        .from(schema.gameRunOwners)
        .where(eq(schema.gameRunOwners.ownerEpoch, replacementEpoch));
      expect(replacementOwner?.status).toBe("active");

      // Active owner transient lease loss on seeded2: delay payload read slightly so 5ms heartbeat fires first!
      const slowStore = {
        async putIfAbsent(key: string, bytes: Uint8Array, contentType: string) {
          return testPayloadStore.putIfAbsent(key, bytes, contentType);
        },
        async get(key: string) {
          await new Promise((resolve) => setTimeout(resolve, 45));
          return testPayloadStore.get(key);
        },
      };
      setPayloadObjectStoreForTests(slowStore);
      startPuzzlerRuntime(db, seeded2.puzzler.gameId, seeded2.puzzler.ownerEpoch, {
        heartbeatIntervalMs: 5,
        renewLease: async () => {
          renewalTriggered = true;
          throw new Error("Simulated transient DB blip");
        },
      });
      await waitForPuzzlerCompletion(seeded2.puzzler.gameId);

      expect(renewalTriggered).toBe(true);
      const [game2After] = await db
        .select()
        .from(schema.games)
        .where(eq(schema.games.id, seeded2.puzzler.gameId));
      const [match2After] = await db
        .select()
        .from(schema.puzzlerMatches)
        .where(eq(schema.puzzlerMatches.gameId, seeded2.puzzler.gameId));
      const [owner2After] = await db
        .select()
        .from(schema.gameRunOwners)
        .where(eq(schema.gameRunOwners.ownerEpoch, seeded2.puzzler.ownerEpoch));

      // Match and game MUST remain resumable (NOT suspended / interrupted)!
      expect(game2After?.status).toBe("in_progress");
      expect(match2After?.status).toBe("running");
      expect(owner2After?.status).toBe("expired");
      expect(owner2After?.failureReason).toBe("owner_heartbeat_failed");
    } finally {
      setPayloadObjectStoreForTests(testPayloadStore);
      if (prevEnv === undefined) delete process.env.INFLUENCE_API_TEST_MOCK_RUNNER;
      else process.env.INFLUENCE_API_TEST_MOCK_RUNNER = prevEnv;
    }
  });

  test("B-8: real startWerewolfRuntime handles ProviderDeferredError backoff persistence and clean SIGTERM shutdown via abortAllGames", async () => {
    const db = await setupTestDB();
    const seeded = await seedAllThreeGameKinds(db);

    // 1. Real startWerewolfRuntime with a deterministic provider double throwing ProviderDeferredError
    const deferredError = makeDeferredError(seeded.werewolf.gameId, "rate_limit");

    await startWerewolfRuntime(db, seeded.werewolf.gameId, seeded.werewolf.ownerEpoch, {
      async decide() {
        throw deferredError;
      },
      getRetrospectiveStatement: fixtureWerewolfRetrospective,
      prepareRetrospectiveCapacity: fixtureRetrospectiveCapacity,
    });
    await waitForWerewolfCompletion(seeded.werewolf.gameId);

    const [wwGameAfterDefer] = await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, seeded.werewolf.gameId));
    const [wwOwnerAfterDefer] = await db
      .select()
      .from(schema.gameRunOwners)
      .where(eq(schema.gameRunOwners.ownerEpoch, seeded.werewolf.ownerEpoch));
    expect(wwGameAfterDefer?.status).toBe("in_progress");
    expect(JSON.parse(wwGameAfterDefer!.config).providerRetry).toBeDefined();
    expect(wwOwnerAfterDefer?.status).toBe("expired");
    expect(wwOwnerAfterDefer?.failureReason).toBe("provider_execution_deferred");

    // 2. Real startWerewolfRuntime aborted mid-decision by abortAllGames() relinquishes cleanly without suspending
    const seededSigterm = await seedAllThreeGameKinds(db);
    let decisionEntered!: () => void;
    const decisionReady = new Promise<void>((resolve) => {
      decisionEntered = resolve;
    });
    await startWerewolfRuntime(db, seededSigterm.werewolf.gameId, seededSigterm.werewolf.ownerEpoch, {
      async decide({ signal }) {
        decisionEntered();
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
        });
      },
      getRetrospectiveStatement: fixtureWerewolfRetrospective,
      prepareRetrospectiveCapacity: fixtureRetrospectiveCapacity,
    });
    await decisionReady;
    await abortAllGames();

    const [wwSigtermGame] = await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, seededSigterm.werewolf.gameId));
    const [wwSigtermOwner] = await db
      .select()
      .from(schema.gameRunOwners)
      .where(eq(schema.gameRunOwners.ownerEpoch, seededSigterm.werewolf.ownerEpoch));
    expect(wwSigtermGame?.status).toBe("in_progress");
    expect(wwSigtermOwner?.status).toBe("expired");
  });

  test("B-2: Influence mid-construction cancellation aborts before dialogue embedding backfill and relinquishes owner", async () => {
    const db = await setupTestDB();
    const seeded = await seedAllThreeGameKinds(db);
    const gameId = seeded.influence.gameId;

    // Seed an in-progress Influence game with audioMode=true, committed execution state, and unindexed historical dialogue.
    const p1 = `${gameId}-p1`;
    const p2 = `${gameId}-p2`;
    await db
      .update(schema.games)
      .set({
        config: JSON.stringify({
          visibility: "unlisted",
          audioMode: true,
          modelSelection: { catalogId: "openai:gpt-5.6-luna", reasoningPolicy: "action-policy" },
        }),
      })
      .where(eq(schema.games.id, gameId));
    await db.insert(schema.gamePlayers).values([
      { id: p1, gameId, persona: JSON.stringify({ name: "Alice", personaKey: "honest" }), agentConfig: "{}" },
      { id: p2, gameId, persona: JSON.stringify({ name: "Bob", personaKey: "strategic" }), agentConfig: "{}" },
    ]);
    await db.insert(schema.transcripts).values({
      gameId,
      entrySequence: 1,
      round: 1,
      phase: Phase.INTRODUCTION,
      scope: "public",
      fromPlayerId: p1,
      speakerPlayerId: p1,
      audiencePlayerIds: [],
      text: "Unindexed historical opening statement.",
      thinking: null,
      timestamp: Date.now(),
      safeContext: { version: 1 },
    });

    const prevMock = process.env.INFLUENCE_API_TEST_MOCK_RUNNER;
    const prevOpenAiKey = process.env.OPENAI_API_KEY;
    delete process.env.INFLUENCE_API_TEST_MOCK_RUNNER;
    process.env.OPENAI_API_KEY = "sk-test-b2";
    let embeddingDispatches = 0;
    const startupAbort = new AbortController();
    try {
      await expect(
        startGame(db, gameId, seeded.influence.ownerEpoch, {
          signal: startupAbort.signal,
          freezeLiveAudioFn: async () => {
            // Cancel startup mid-construction right before prepareDurableExecution & dialogue embedding backfill
            startupAbort.abort(new DurableShutdownError("SIGTERM during Influence construction"));
          },
          indexGameDialogueEntriesFn: async () => {
            embeddingDispatches += 1;
            return { indexedCount: 0, embeddedCount: 0 };
          },
        }),
      ).rejects.toThrow(DurableShutdownError);

      expect(embeddingDispatches).toBe(0);
      expect(isGameRunning(gameId)).toBe(false);
      const [ownerAfter] = await db
        .select()
        .from(schema.gameRunOwners)
        .where(eq(schema.gameRunOwners.ownerEpoch, seeded.influence.ownerEpoch));
      expect(ownerAfter?.status).toBe("expired");
    } finally {
      if (prevMock !== undefined) process.env.INFLUENCE_API_TEST_MOCK_RUNNER = prevMock;
      if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAiKey;
    }
  });

  test("B-9: shared game worker shutdown signals active and mid-adoption games synchronously before ancillary worker drains complete", async () => {
    const db = await setupTestDB();
    const seeded = await seedAllThreeGameKinds(db);

    // Expire the seeded owner so real adoptInProgressDurableGamesOnStartup claims the Werewolf game cleanly.
    await db
      .update(schema.gameRunOwners)
      .set({ status: "expired", expiresAt: new Date(Date.now() - 60_000).toISOString() })
      .where(eq(schema.gameRunOwners.gameId, seeded.werewolf.gameId));
    await db
      .update(schema.games)
      .set({ config: JSON.stringify({ visibility: "unlisted", rulesVersion: 14, audioMode: true }) })
      .where(eq(schema.games.id, seeded.werewolf.gameId));

    // Register a second active game whose cancellation timestamp we verify happens synchronously on tick 0.
    let activeAbortedAt: number | null = null;
    let finishActive!: () => void;
    const activePromise = new Promise<void>((resolve) => {
      finishActive = resolve;
    });
    const activeController = new AbortController();
    activeController.signal.addEventListener(
      "abort",
      () => {
        activeAbortedAt = Date.now();
        finishActive();
      },
      { once: true },
    );
    let trackedActivePromise!: Promise<void>;
    trackedActivePromise = activePromise.finally(() =>
      houseGameRunRegistry.unregister(seeded.influence.gameId, trackedActivePromise),
    );
    houseGameRunRegistry.register({
      gameId: seeded.influence.gameId,
      gameKind: "influence",
      ownerEpoch: seeded.influence.ownerEpoch,
      startedAt: new Date(),
      promise: trackedActivePromise,
      abort: (reason) => activeController.abort(reason),
    });

    const coordinator = createSharedGameWorkerLifecycleCoordinator();
    let enteredStartCallback!: () => void;
    const startEntered = new Promise<void>((resolve) => {
      enteredStartCallback = resolve;
    });
    let releaseBlockedConstruction!: () => void;
    const blockedConstruction = new Promise<void>((resolve) => {
      releaseBlockedConstruction = resolve;
    });
    let startSignalAbortedDuringConstruction = false;

    const scanPromise = coordinator.runAdoptionScan(async (scanSignal) => {
      return adoptInProgressDurableGamesOnStartup(db, {
        signal: scanSignal,
        processId: "test-worker-b9",
        isAlreadyRunning: isGameRunning,
        start: async ({ gameId, ownerEpoch }) => {
          if (gameId !== seeded.werewolf.gameId) return;
          await startWerewolfRuntime(
            db,
            gameId,
            ownerEpoch,
            {
              async decide() {
                return { kind: "speech", cue: null, text: null };
              },
              getRetrospectiveStatement: fixtureWerewolfRetrospective,
              prepareRetrospectiveCapacity: fixtureRetrospectiveCapacity,
            },
            {
              signal: scanSignal,
              freezeLiveAudioFn: async () => {
                enteredStartCallback();
                await blockedConstruction;
                startSignalAbortedDuringConstruction = scanSignal.aborted;
              },
            },
          );
        },
      });
    });

    await startEntered;

    let ancillaryDrainedAt: number | null = null;
    const stopPromise = coordinator.stop({
      abortAllGames,
      stopAncillaryWorkers: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        ancillaryDrainedAt = Date.now();
      },
    });

    // Synchronous tick-0 invariants: BOTH the active game AND the adoption signal are aborted immediately,
    // well BEFORE ancillary workers finish draining!
    expect(coordinator.isStopping()).toBe(true);
    expect(coordinator.signal.aborted).toBe(true);
    expect(activeController.signal.aborted).toBe(true);
    expect(activeAbortedAt).not.toBeNull();
    expect(ancillaryDrainedAt).toBeNull();

    // Unblock construction -> Werewolf startup sees aborted signal, skips runner start, and relinquishes owner
    releaseBlockedConstruction();
    await stopPromise;
    await scanPromise.catch(() => {});

    expect(startSignalAbortedDuringConstruction).toBe(true);
    expect(ancillaryDrainedAt).not.toBeNull();
    expect(activeAbortedAt!).toBeLessThanOrEqual(ancillaryDrainedAt!);
    expect(isWerewolfRunning(seeded.werewolf.gameId)).toBe(false);
    expect(isGameRunning(seeded.influence.gameId)).toBe(false);
    expect(getActiveGameCount()).toBe(0);
    // Subsequent scans after stopping return null without claiming
    expect(await coordinator.runAdoptionScan(async () => "should-not-run")).toBeNull();
  });

  test("B-10: targeted abort(gameId) at the former microtask yield boundary reaches the run with zero provider work or lease renewal", async () => {
    const db = await setupTestDB();
    const seeded = await seedAllThreeGameKinds(db);
    await db
      .update(schema.games)
      .set({ config: JSON.stringify({ visibility: "unlisted", rulesVersion: 14, audioMode: true }) })
      .where(eq(schema.games.id, seeded.werewolf.gameId));

    let renewCalls = 0;
    let decideCalls = 0;
    let decideStarted = false;

    // Schedule targeted abort(gameId) TWO microtasks after freezeLiveAudioFn resolves:
    // - Microtask 1 runs the continuation immediately after `await freezeLiveAudioFn(...)`.
    // - Under the pre-fix code (`await abortIfStartupCancelled()`), Microtask 1 saw `aborted === false`
    //   and yielded to Microtask 3, letting Microtask 2 abort ONLY the starting reservation while
    //   Microtask 3 went on to create an un-aborted executionController, register, and invoke `decide()`.
    // - Under the fixed synchronous gate, Microtask 1 registers synchronously, so Microtask 2 aborts
    //   the registered running controller before `runWerewolf` can call `decide()` or renew the lease.
    let abortScheduled = false;
    const startOutcome = await startWerewolfRuntime(
      db,
      seeded.werewolf.gameId,
      seeded.werewolf.ownerEpoch,
      {
        async decide() {
          decideStarted = true;
          decideCalls += 1;
          return { kind: "speech", cue: null, text: null };
        },
        getRetrospectiveStatement: fixtureWerewolfRetrospective,
        prepareRetrospectiveCapacity: fixtureRetrospectiveCapacity,
      },
      {
        heartbeatIntervalMs: 10,
        renewLease: async () => {
          renewCalls += 1;
        },
        freezeLiveAudioFn: async () => {
          queueMicrotask(() => {
            queueMicrotask(() => {
              abortScheduled = true;
              houseGameRunRegistry.abort(
                seeded.werewolf.gameId,
                new DurableShutdownError("targeted-abort-b10-microtask"),
              );
            });
          });
        },
      },
    ).catch((error) => error);

    await waitForWerewolfCompletion(seeded.werewolf.gameId);
    expect(abortScheduled).toBe(true);
    // Either rejected synchronously as startup cancellation OR registered and aborted cleanly before any work
    if (startOutcome instanceof Error) {
      expect(startOutcome.message).toContain("targeted-abort-b10-microtask");
    }
    expect(isWerewolfRunning(seeded.werewolf.gameId)).toBe(false);
    expect(decideStarted).toBe(false);
    expect(decideCalls).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(renewCalls).toBe(0);

    // Also verify DurableGameRunRegistry.register() synchronously forwards an aborted starting reservation
    const directAbortController = new AbortController();
    const reservation = houseGameRunRegistry.beginStarting(seeded.werewolf.gameId, "werewolf");
    let resolvedDirect!: () => void;
    const directBase = new Promise<void>((resolve) => {
      resolvedDirect = resolve;
    });
    let directTracked!: Promise<void>;
    directTracked = directBase.finally(() =>
      houseGameRunRegistry.unregister(seeded.werewolf.gameId, directTracked),
    );
    try {
      houseGameRunRegistry.abort(seeded.werewolf.gameId, new DurableShutdownError("pre-register-abort"));
      expect(reservation.signal.aborted).toBe(true);
      houseGameRunRegistry.register({
        gameId: seeded.werewolf.gameId,
        gameKind: "werewolf",
        ownerEpoch: seeded.werewolf.ownerEpoch,
        startedAt: new Date(),
        promise: directTracked,
        abort: (reason) => directAbortController.abort(reason),
      });
      expect(directAbortController.signal.aborted).toBe(true);
    } finally {
      reservation.finish();
      resolvedDirect();
      await directTracked;
    }
    expect(isWerewolfRunning(seeded.werewolf.gameId)).toBe(false);
  });

  test("B-8: real Puzzler shutdown, real Puzzler replacement-owner fencing, and persisted Postgres journal replay with zero duplicate provider calls", async () => {
    const db = await setupTestDB();
    const seededShutdown = await seedAllThreeGameKinds(db);
    const seededFenced = await seedAllThreeGameKinds(db);
    const seededReplay = await seedAllThreeGameKinds(db);

    const prevEnv = process.env.INFLUENCE_API_TEST_MOCK_RUNNER;
    process.env.INFLUENCE_API_TEST_MOCK_RUNNER = "true";
    try {
      // 1) Real Puzzler shutdown through startPuzzlerRuntime + abortAllGames() keeps match running & game in_progress
      let hitPuzzlerRead!: () => void;
      const puzzlerReadReached = new Promise<void>((resolve) => {
        hitPuzzlerRead = resolve;
      });
      let releasePuzzlerRead!: () => void;
      const puzzlerReadGate = new Promise<void>((resolve) => {
        releasePuzzlerRead = resolve;
      });
      setPayloadObjectStoreForTests({
        putIfAbsent: (key, bytes, contentType) => testPayloadStore.putIfAbsent(key, bytes, contentType),
        async get(key) {
          hitPuzzlerRead();
          await puzzlerReadGate;
          return testPayloadStore.get(key);
        },
      });
      await db
        .update(schema.games)
        .set({
          config: JSON.stringify({
            visibility: "unlisted",
            puzzlerSdk: 3,
            executionPolicy: "models",
            executionDeadlineMs: Date.now() + 60_000,
          }),
        })
        .where(eq(schema.games.id, seededShutdown.puzzler.gameId));

      startPuzzlerRuntime(db, seededShutdown.puzzler.gameId, seededShutdown.puzzler.ownerEpoch);
      await puzzlerReadReached;
      const shutdownPromise = abortAllGames();
      releasePuzzlerRead();
      await shutdownPromise;

      const [puzGameShut] = await db
        .select()
        .from(schema.games)
        .where(eq(schema.games.id, seededShutdown.puzzler.gameId));
      const [puzMatchShut] = await db
        .select()
        .from(schema.puzzlerMatches)
        .where(eq(schema.puzzlerMatches.gameId, seededShutdown.puzzler.gameId));
      const [puzOwnerShut] = await db
        .select()
        .from(schema.gameRunOwners)
        .where(eq(schema.gameRunOwners.ownerEpoch, seededShutdown.puzzler.ownerEpoch));
      expect(puzGameShut?.status).toBe("in_progress");
      expect(puzMatchShut?.status).toBe("running");
      expect(puzOwnerShut?.status).toBe("closed");

      // 2) Real Puzzler replacement-owner fencing: Owner 1 loses lease while paused; Owner 2 stays active!
      let hitFencedRead!: () => void;
      const fencedReadReached = new Promise<void>((resolve) => {
        hitFencedRead = resolve;
      });
      let releaseFencedRead!: () => void;
      const fencedReadGate = new Promise<void>((resolve) => {
        releaseFencedRead = resolve;
      });
      setPayloadObjectStoreForTests({
        putIfAbsent: (key, bytes, contentType) => testPayloadStore.putIfAbsent(key, bytes, contentType),
        async get(key) {
          hitFencedRead();
          await fencedReadGate;
          return testPayloadStore.get(key);
        },
      });
      await db
        .update(schema.games)
        .set({
          config: JSON.stringify({
            visibility: "unlisted",
            puzzlerSdk: 3,
            executionPolicy: "models",
            executionDeadlineMs: Date.now() + 60_000,
          }),
        })
        .where(eq(schema.games.id, seededFenced.puzzler.gameId));

      startPuzzlerRuntime(db, seededFenced.puzzler.gameId, seededFenced.puzzler.ownerEpoch, {
        heartbeatIntervalMs: 10,
      });
      await fencedReadReached;

      // Replacement worker takes ownership in Postgres while Owner 1 is mid-turn
      const replacementEpoch = randomUUID();
      await db
        .update(schema.gameRunOwners)
        .set({ status: "expired", closedAt: new Date().toISOString() })
        .where(eq(schema.gameRunOwners.ownerEpoch, seededFenced.puzzler.ownerEpoch));
      await db.insert(schema.gameRunOwners).values({
        id: randomUUID(),
        gameId: seededFenced.puzzler.gameId,
        ownerEpoch: replacementEpoch,
        processId: "replacement-puzzler-worker",
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        lastPersistedEventSequence: 0,
      });

      // Wait briefly for Owner 1's real DB lease renewal to detect fencing, then unblock payload read
      await new Promise((resolve) => setTimeout(resolve, 35));
      releaseFencedRead();
      await waitForPuzzlerCompletion(seededFenced.puzzler.gameId);

      const [fencedGameAfter] = await db
        .select()
        .from(schema.games)
        .where(eq(schema.games.id, seededFenced.puzzler.gameId));
      const [fencedMatchAfter] = await db
        .select()
        .from(schema.puzzlerMatches)
        .where(eq(schema.puzzlerMatches.gameId, seededFenced.puzzler.gameId));
      const [owner2After] = await db
        .select()
        .from(schema.gameRunOwners)
        .where(eq(schema.gameRunOwners.ownerEpoch, replacementEpoch));
      expect(fencedGameAfter?.status).toBe("in_progress");
      expect(fencedMatchAfter?.status).toBe("running");
      expect(owner2After?.status).toBe("active");

      // 3) Real restarted Werewolf runtime execution (advanceWerewolf + WerewolfModelAgent + createApiProviderExecutionHooks)
      //    replaying a persisted Postgres captured decision across worker restart with ZERO additional provider dispatches
      setPayloadObjectStoreForTests(testPayloadStore);
      const wwStore1 = createWerewolfStore(db, seededReplay.werewolf.gameId, seededReplay.werewolf.ownerEpoch);
      const wwEventsBefore = await wwStore1.read();
      const wwStateBefore = replayWerewolf(wwEventsBefore);
      const step = nextWerewolfStep(wwStateBefore);
      if (step.kind !== "action") {
        throw new Error(`Expected initial Werewolf action step, got ${step.kind}`);
      }

      let providerDispatches = 0;
      const run1Controller = new AbortController();
      const spyClient = new OpenAI({
        apiKey: "test-key",
        fetch: async () => {
          providerDispatches += 1;
          const payload = {
            thinking: "Carefully establishing baseline trust before nightfall.",
            text: "Persisted captured introduction across worker restart.",
            cue: null,
          };
          return new Response(
            JSON.stringify({
              id: `fixture-replay-${providerDispatches}`,
              object: "chat.completion",
              created: 0,
              model: "glm-5-2",
              choices: [
                {
                  index: 0,
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    reasoning_content: "Native reasoning evidence.",
                    content: JSON.stringify(payload),
                  },
                },
              ],
              usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 },
            }),
            { headers: { "content-type": "application/json" } },
          );
        },
      });
      const catalogModel = modelCatalogEntryById("katana:glm-5-2")!;
      const spyRuntime: LlmProviderRuntime = {
        adapter: createProviderAdapter("katana", spyClient),
        catalogId: catalogModel.id,
        providerProfileId: "katana",
        modelId: catalogModel.modelId,
        modelCapabilities: catalogModel.capabilities,
        reasoningPolicy: "medium",
        position: 0,
        role: "primary",
      };

      const hooks1 = createApiProviderExecutionHooks(db, {
        gameId: seededReplay.werewolf.gameId,
        ownerEpoch: seededReplay.werewolf.ownerEpoch,
      });
      // Simulate process crash right AFTER the accepted decision persists to Postgres journal
      // and BEFORE advanceWerewolf appends the canonical werewolf.action_accepted event.
      const crashingAgent1 = new WerewolfModelAgent({
        runtimes: [spyRuntime],
        ownerEpoch: seededReplay.werewolf.ownerEpoch,
        hooks: {
          ...hooks1,
          onTerminal: async (record) => {
            await hooks1.onTerminal!(record);
            run1Controller.abort(new DurableShutdownError("simulated-crash-before-event-append"));
          },
        },
      });

      await expect(
        advanceWerewolf(wwStore1, crashingAgent1, run1Controller.signal),
      ).rejects.toThrow("simulated-crash-before-event-append");
      expect(providerDispatches).toBe(1);
      expect(await wwStore1.read()).toHaveLength(wwEventsBefore.length);
      const attemptsAfterRun1 = await db
        .select()
        .from(schema.providerCallAttempts)
        .where(eq(schema.providerCallAttempts.gameId, seededReplay.werewolf.gameId));
      expect(attemptsAfterRun1).toHaveLength(1);

      // Simulate worker restart under replacement ownerEpoch: resume through production advanceWerewolf + WerewolfModelAgent
      const restartedEpoch = randomUUID();
      await db
        .update(schema.gameRunOwners)
        .set({ status: "expired", closedAt: new Date().toISOString() })
        .where(eq(schema.gameRunOwners.ownerEpoch, seededReplay.werewolf.ownerEpoch));
      await db.insert(schema.gameRunOwners).values({
        id: randomUUID(),
        gameId: seededReplay.werewolf.gameId,
        ownerEpoch: restartedEpoch,
        processId: "restarted-werewolf-worker",
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
        lastPersistedEventSequence: wwEventsBefore.length,
      });

      const restartedAgent = new WerewolfModelAgent({
        runtimes: [spyRuntime],
        ownerEpoch: restartedEpoch,
        hooks: createApiProviderExecutionHooks(db, {
          gameId: seededReplay.werewolf.gameId,
          ownerEpoch: restartedEpoch,
        }),
      });
      const wwStore2 = createWerewolfStore(db, seededReplay.werewolf.gameId, restartedEpoch);
      const stateAfterRestart = await advanceWerewolf(wwStore2, restartedAgent);

      // Zero additional provider calls, still 1 persisted attempt, and canonical werewolf.action_accepted committed!
      expect(providerDispatches).toBe(1);
      const attemptRows = await db
        .select()
        .from(schema.providerCallAttempts)
        .where(eq(schema.providerCallAttempts.gameId, seededReplay.werewolf.gameId));
      expect(attemptRows).toHaveLength(1);
      const eventsAfterRestart = await wwStore2.read();
      expect(eventsAfterRestart).toHaveLength(wwEventsBefore.length + 1);
      const committedEvent = eventsAfterRestart.at(-1)!;
      expect(committedEvent.type).toBe("werewolf.action_accepted");
      if (committedEvent.type === "werewolf.action_accepted") {
        expect(committedEvent.payload.actorId).toBe(step.request.actorId);
        expect(committedEvent.payload.action).toBe(step.request.action);
        expect(committedEvent.payload.decision).toMatchObject({
          kind: "speech",
          text: "Persisted captured introduction across worker restart.",
        });
      }
      expect(stateAfterRestart.sequence).toBe(wwStateBefore.sequence + 1);
    } finally {
      setPayloadObjectStoreForTests(testPayloadStore);
      if (prevEnv === undefined) delete process.env.INFLUENCE_API_TEST_MOCK_RUNNER;
      else process.env.INFLUENCE_API_TEST_MOCK_RUNNER = prevEnv;
    }
  });
});
