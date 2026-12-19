import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  ProviderDeferredError,
  ProviderUnavailableError,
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
import { startWerewolf, werewolfConfig } from "@influence/engine/werewolf";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  assertDurableSoftProviderBudget,
  handleDurableProviderDeferral,
  houseGameRunRegistry,
  startDurableOwnerLeaseHeartbeat,
} from "../services/durable-kernel/index.js";
import {
  abortAllGames,
  getActiveGameCount,
  isGameRunning,
} from "../services/game-lifecycle.js";
import { relinquishDurableGameRunOwner } from "../services/game-ownership.js";
import { adoptInProgressDurableGamesOnStartup } from "../services/startup-durable-games.js";
import {
  setPayloadObjectStoreForTests,
  storeJson,
  storeText,
} from "../services/payload-storage.js";
import {
  activePuzzlerCount,
  isPuzzlerRunning,
} from "../services/puzzler/controller.js";
import { PuzzlerBudgetError } from "../services/puzzler/failure.js";
import {
  activeWerewolfCount,
  isWerewolfRunning,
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
  const versionDigest = `sha256:${"a".repeat(64)}`;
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
});
