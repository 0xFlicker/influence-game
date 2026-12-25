import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import {
  getCloudAuthStateTransport,
  isCloudAuthStateActive,
  type CloudShellStateKey,
  type CloudUserAuthSnapshot,
} from "../lib/aws-dynamodb-auth-state.js";
import {
  enqueueAsyncJobWithOutboxFallback,
  registerPostCommitDbTask,
} from "./cloud-job-dispatcher.js";
import {
  getAccountNextActionSummary,
  loadActiveSeasonMetaFromDb,
  loadUserNextActionsStateFromDb,
  projectAccountNextActionSummary,
  type AccountNextActionSummary,
  type ActiveSeasonMetaState,
  type UserNextActionsRawState,
} from "./browser-notifications.js";
import {
  loadModerationPendingCountsRaw,
  moderationAuthority,
  moderationAuthorityFromSnapshot,
  projectModerationPendingCountResponse,
  readModerationPendingCount,
  type RawModerationPendingCounts,
} from "./moderation-intake.js";
import {
  loadOwnerLearningEligibleInputsWithMeta,
  projectOwnerLearningEligibleInputsAtTime,
  type OwnerLearningEligibleInputs,
  type OwnerLearningEligibleInputsCachedState,
} from "./owner-learning-eligibility.js";
import {
  loadUserProductionTasksWithMeta,
  projectUserProductionTasksAtTime,
  type UserProductionTasksCachedState,
  type UserProductionTasksResponse,
} from "./production-upgrade.js";

type DbOrTx = Pick<DrizzleDB, "select" | "execute">;

export const MODERATION_PENDING_COUNT_SHELL_KEY = "meta:moderation-pending-count:v1" as const;
export const ACTIVE_SEASON_SHELL_KEY = "meta:active-season:v1" as const;
export const userProductionTasksShellKey = (userId: string): CloudShellStateKey =>
  `shell:prod-tasks:${userId}`;
export const userNextActionsShellKey = (userId: string): CloudShellStateKey =>
  `shell:next-actions:${userId}`;
export const userOwnerLearningShellKey = (userId: string): CloudShellStateKey =>
  `shell:learning-eligible:${userId}`;

/** 30-day TTL for per-user shell cache items so dormant accounts self-expire while active users stay hot. */
const USER_SHELL_ITEM_TTL_SECONDS = 30 * 24 * 60 * 60;

export type CloudShellSyncScope =
  | "moderation_pending_count"
  | "active_season"
  | "user_next_actions"
  | "user_production_tasks"
  | "user_owner_learning"
  | "audio_track_production_tasks"
  | "game_shell_fanout";

async function enqueueDurableShellReconciliation(
  scope: CloudShellSyncScope,
  targetId: string,
  payload: Record<string, unknown> = {},
): Promise<"queued" | "unconfigured" | "failed"> {
  try {
    const outcome = await enqueueAsyncJobWithOutboxFallback(
      "auth_state_shell_sync",
      `${scope}:${targetId}`,
      {
        delaySeconds: 2,
        payload: {
          scope,
          targetId,
          ...payload,
        },
      },
    );
    if (outcome === "unconfigured") {
      console.error(
        `[shell-state-sync] Durable reconciliation queue unconfigured for ${scope} (${targetId}); run auth:backfill-state --reconcile to repair if stale`,
      );
    }
    return outcome;
  } catch (enqueueError) {
    console.error(
      `[shell-state-sync] CRITICAL: failed to durably enqueue reconciliation for ${scope} (${targetId}):`,
      enqueueError instanceof Error ? enqueueError.message : enqueueError,
    );
    return "failed";
  }
}

function userShellTtl(nowMs: number): number {
  return Math.floor(nowMs / 1000) + USER_SHELL_ITEM_TTL_SECONDS;
}

interface EpochSyncOptions {
  scope: CloudShellSyncScope;
  targetId: string;
  ttlEpochSeconds?: number;
  nowMs?: number;
  strict?: boolean;
  enqueueReconciliationOnFailure?: boolean;
}

/**
 * Epoch-stamped linearizable write-through:
 * 1. Atomically increment `generation` and set `dirty = true` in DynamoDB AFTER
 *    the PostgreSQL mutation has committed.
 * 2. Read fresh canonical state from PostgreSQL.
 * 3. Conditionally commit the payload ONLY if `generation == targetGeneration`
 *    so a slower writer can never overwrite a newer concurrent mutation.
 * On failure, leaves `dirty = true` (when Phase 1 succeeded) and enqueues a
 * durable `auth_state_shell_sync` SQS/outbox reconciliation job.
 */
async function syncShellKeyWithEpoch<T>(
  pk: CloudShellStateKey,
  loadFromPg: () => Promise<T>,
  options: EpochSyncOptions,
): Promise<void> {
  const transport = getCloudAuthStateTransport();
  if (!transport) return;

  const nowMs = options.nowMs ?? Date.now();
  const ttlOptions = options.ttlEpochSeconds !== undefined
    ? { ttlEpochSeconds: options.ttlEpochSeconds }
    : undefined;
  try {
    const targetGen = await transport.markShellStateDirty(pk, nowMs, ttlOptions);
    const fresh = await loadFromPg();
    await transport.commitShellStateIfGeneration(
      pk,
      targetGen,
      fresh,
      Math.max(nowMs, Date.now()),
      ttlOptions,
    );
  } catch (error) {
    console.warn(
      `[shell-state-sync] Failed to sync ${options.scope} (${options.targetId}) to DynamoDB:`,
      error instanceof Error ? error.message : error,
    );
    if (options.enqueueReconciliationOnFailure !== false) {
      await enqueueDurableShellReconciliation(options.scope, options.targetId);
    }
    if (options.strict) {
      throw error;
    }
  }
}

async function readShellKeyWithLazyPopulate<T, R>(
  pk: CloudShellStateKey,
  loadFromPg: () => Promise<T>,
  project: (payload: T, nowMs: number) => { hit: true; value: R } | { hit: false },
  options: {
    nowMs?: number;
    ttlEpochSeconds?: number;
    ensureDatabaseReady?: () => Promise<unknown>;
  } = {},
): Promise<R> {
  const transport = getCloudAuthStateTransport();
  const nowMs = options.nowMs ?? Date.now();
  if (!transport) {
    const fresh = await loadFromPg();
    const projected = project(fresh, nowMs);
    if (projected.hit) return projected.value;
    throw new Error(`Fresh shell state failed projection for ${pk}`);
  }

  const record = await transport.getShellState<T>(pk);
  if (record && !record.dirty && !record.oversized && record.payload !== null) {
    const projected = project(record.payload, nowMs);
    if (projected.hit) {
      return projected.value;
    }
  }

  const observedGen = record ? record.generation : null;
  await options.ensureDatabaseReady?.();
  const fresh = await loadFromPg();
  const ttlOptions = options.ttlEpochSeconds !== undefined
    ? { ttlEpochSeconds: options.ttlEpochSeconds }
    : undefined;
  await transport
    .commitShellStateIfGeneration(pk, observedGen, fresh, Math.max(nowMs, Date.now()), ttlOptions)
    .catch((error) => {
      console.warn(
        `[shell-state-sync] Best-effort lazy populate failed for ${pk}:`,
        error instanceof Error ? error.message : error,
      );
    });

  const projected = project(fresh, nowMs);
  if (projected.hit) return projected.value;
  throw new Error(`Fresh shell state failed projection for ${pk}`);
}

// ---------------------------------------------------------------------------
// Zero-wake reads
// ---------------------------------------------------------------------------

export async function readModerationPendingCountZeroWake(
  db: DrizzleDB,
  userId: string,
  snapshot: CloudUserAuthSnapshot | undefined,
  options: {
    nowMs?: number;
    ensureDatabaseReady?: () => Promise<unknown>;
  } = {},
) {
  if (!isCloudAuthStateActive()) {
    return readModerationPendingCount(db, userId);
  }
  const authority = snapshot
    ? moderationAuthorityFromSnapshot(snapshot)
    : await (async () => {
      await options.ensureDatabaseReady?.();
      return moderationAuthority(db, userId);
    })();
  const nowMs = options.nowMs ?? Date.now();

  return readShellKeyWithLazyPopulate<
    RawModerationPendingCounts,
    ReturnType<typeof projectModerationPendingCountResponse>
  >(
    MODERATION_PENDING_COUNT_SHELL_KEY,
    () => loadModerationPendingCountsRaw(db),
    (counts, tsMs) => ({
      hit: true,
      value: projectModerationPendingCountResponse(counts, authority, new Date(tsMs).toISOString()),
    }),
    {
      nowMs,
      ensureDatabaseReady: options.ensureDatabaseReady,
    },
  );
}

export async function readUserProductionTasksZeroWake(
  db: DrizzleDB,
  userId: string,
  options: {
    nowMs?: number;
    ensureDatabaseReady?: () => Promise<unknown>;
  } = {},
): Promise<UserProductionTasksResponse> {
  const nowMs = options.nowMs ?? Date.now();
  return readShellKeyWithLazyPopulate<UserProductionTasksCachedState, UserProductionTasksResponse>(
    userProductionTasksShellKey(userId),
    () => loadUserProductionTasksWithMeta(db, userId, nowMs),
    (cached, tsMs) => {
      const projected = projectUserProductionTasksAtTime(cached, tsMs);
      return projected.hit ? { hit: true, value: projected.response } : { hit: false };
    },
    {
      nowMs,
      ttlEpochSeconds: userShellTtl(nowMs),
      ensureDatabaseReady: options.ensureDatabaseReady,
    },
  );
}

export async function readAccountNextActionSummaryZeroWake(
  db: DrizzleDB,
  userId: string,
  options: {
    now?: Date;
    ensureDatabaseReady?: () => Promise<unknown>;
  } = {},
): Promise<AccountNextActionSummary> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const transport = getCloudAuthStateTransport();
  if (!transport) {
    return getAccountNextActionSummary(db, userId, now);
  }

  const userPk = userNextActionsShellKey(userId);
  const fetched = await transport.batchGetShellStates([userPk, ACTIVE_SEASON_SHELL_KEY]);
  const userRecord = fetched.get(userPk) ?? null;
  const seasonRecord = fetched.get(ACTIVE_SEASON_SHELL_KEY) ?? null;

  const userHit = Boolean(
    userRecord && !userRecord.dirty && !userRecord.oversized && userRecord.payload !== null,
  );
  const seasonHit = Boolean(
    seasonRecord && !seasonRecord.dirty && !seasonRecord.oversized && seasonRecord.payload !== null,
  );

  if (userHit && seasonHit) {
    return projectAccountNextActionSummary(
      userRecord!.payload as UserNextActionsRawState,
      seasonRecord!.payload as ActiveSeasonMetaState,
      now,
    );
  }

  await options.ensureDatabaseReady?.();
  const [userState, seasonMeta] = await Promise.all([
    userHit
      ? Promise.resolve(userRecord!.payload as UserNextActionsRawState)
      : loadUserNextActionsStateFromDb(db, userId),
    seasonHit
      ? Promise.resolve(seasonRecord!.payload as ActiveSeasonMetaState)
      : loadActiveSeasonMetaFromDb(db),
  ]);

  const commits: Promise<unknown>[] = [];
  if (!userHit) {
    commits.push(
      transport
        .commitShellStateIfGeneration(
          userPk,
          userRecord ? userRecord.generation : null,
          userState,
          Math.max(nowMs, Date.now()),
          { ttlEpochSeconds: userShellTtl(nowMs) },
        )
        .catch((error) => {
          console.warn(
            `[shell-state-sync] Best-effort lazy populate failed for ${userPk}:`,
            error instanceof Error ? error.message : error,
          );
        }),
    );
  }
  if (!seasonHit) {
    commits.push(
      transport
        .commitShellStateIfGeneration(
          ACTIVE_SEASON_SHELL_KEY,
          seasonRecord ? seasonRecord.generation : null,
          seasonMeta,
          Math.max(nowMs, Date.now()),
        )
        .catch((error) => {
          console.warn(
            `[shell-state-sync] Best-effort lazy populate failed for ${ACTIVE_SEASON_SHELL_KEY}:`,
            error instanceof Error ? error.message : error,
          );
        }),
    );
  }
  if (commits.length > 0) {
    await Promise.all(commits);
  }

  return projectAccountNextActionSummary(userState, seasonMeta, now);
}

export async function readOwnerLearningEligibleInputsZeroWake(
  db: DrizzleDB,
  ownerUserId: string,
  options: {
    now?: Date;
    ensureDatabaseReady?: () => Promise<unknown>;
  } = {},
): Promise<OwnerLearningEligibleInputs> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  return readShellKeyWithLazyPopulate<
    OwnerLearningEligibleInputsCachedState,
    OwnerLearningEligibleInputs
  >(
    userOwnerLearningShellKey(ownerUserId),
    () => loadOwnerLearningEligibleInputsWithMeta(db, { ownerUserId, now }),
    (cached, tsMs) => {
      const projected = projectOwnerLearningEligibleInputsAtTime(cached, tsMs);
      return projected.hit ? { hit: true, value: projected.data } : { hit: false };
    },
    {
      nowMs,
      ttlEpochSeconds: userShellTtl(nowMs),
      ensureDatabaseReady: options.ensureDatabaseReady,
    },
  );
}

// ---------------------------------------------------------------------------
// Direct write-through helpers (invoked post-commit or via SQS reconciliation)
// ---------------------------------------------------------------------------

export async function syncModerationPendingCountToCloud(
  db: DrizzleDB,
  options: { strict?: boolean; enqueueReconciliationOnFailure?: boolean; nowMs?: number } = {},
): Promise<void> {
  await syncShellKeyWithEpoch(
    MODERATION_PENDING_COUNT_SHELL_KEY,
    () => loadModerationPendingCountsRaw(db),
    {
      scope: "moderation_pending_count",
      targetId: "global",
      strict: options.strict,
      enqueueReconciliationOnFailure: options.enqueueReconciliationOnFailure,
      nowMs: options.nowMs,
    },
  );
}

export async function syncActiveSeasonToCloud(
  db: DrizzleDB,
  options: { strict?: boolean; enqueueReconciliationOnFailure?: boolean; nowMs?: number } = {},
): Promise<void> {
  await syncShellKeyWithEpoch(
    ACTIVE_SEASON_SHELL_KEY,
    () => loadActiveSeasonMetaFromDb(db),
    {
      scope: "active_season",
      targetId: "global",
      strict: options.strict,
      enqueueReconciliationOnFailure: options.enqueueReconciliationOnFailure,
      nowMs: options.nowMs,
    },
  );
}

export async function syncUserNextActionsToCloud(
  db: DrizzleDB,
  userId: string,
  options: { strict?: boolean; enqueueReconciliationOnFailure?: boolean; nowMs?: number } = {},
): Promise<void> {
  const nowMs = options.nowMs ?? Date.now();
  await syncShellKeyWithEpoch(
    userNextActionsShellKey(userId),
    () => loadUserNextActionsStateFromDb(db, userId),
    {
      scope: "user_next_actions",
      targetId: userId,
      ttlEpochSeconds: userShellTtl(nowMs),
      strict: options.strict,
      enqueueReconciliationOnFailure: options.enqueueReconciliationOnFailure,
      nowMs,
    },
  );
}

export async function syncUserProductionTasksToCloud(
  db: DrizzleDB,
  userId: string,
  options: { strict?: boolean; enqueueReconciliationOnFailure?: boolean; nowMs?: number } = {},
): Promise<void> {
  const nowMs = options.nowMs ?? Date.now();
  await syncShellKeyWithEpoch(
    userProductionTasksShellKey(userId),
    () => loadUserProductionTasksWithMeta(db, userId, nowMs),
    {
      scope: "user_production_tasks",
      targetId: userId,
      ttlEpochSeconds: userShellTtl(nowMs),
      strict: options.strict,
      enqueueReconciliationOnFailure: options.enqueueReconciliationOnFailure,
      nowMs,
    },
  );
}

export async function syncUserOwnerLearningToCloud(
  db: DrizzleDB,
  userId: string,
  options: { strict?: boolean; enqueueReconciliationOnFailure?: boolean; nowMs?: number } = {},
): Promise<void> {
  const nowMs = options.nowMs ?? Date.now();
  await syncShellKeyWithEpoch(
    userOwnerLearningShellKey(userId),
    () => loadOwnerLearningEligibleInputsWithMeta(db, {
      ownerUserId: userId,
      now: new Date(nowMs),
    }),
    {
      scope: "user_owner_learning",
      targetId: userId,
      ttlEpochSeconds: userShellTtl(nowMs),
      strict: options.strict,
      enqueueReconciliationOnFailure: options.enqueueReconciliationOnFailure,
      nowMs,
    },
  );
}

// ---------------------------------------------------------------------------
// Transaction-aware best-effort hooks (auto-defer until commit inside db.transaction)
// ---------------------------------------------------------------------------

function dispatchShellSyncBestEffort(
  dbOrTx: DbOrTx,
  dedupeKey: string,
  run: (rootDb: DrizzleDB) => Promise<void>,
): Promise<void> {
  if (!isCloudAuthStateActive()) return Promise.resolve();
  if (registerPostCommitDbTask(dedupeKey, run)) {
    return Promise.resolve();
  }
  return run(dbOrTx as DrizzleDB);
}

export function syncModerationPendingCountBestEffort(dbOrTx: DbOrTx): Promise<void> {
  return dispatchShellSyncBestEffort(
    dbOrTx,
    "shell:moderation_pending_count",
    (rootDb) => syncModerationPendingCountToCloud(rootDb),
  );
}

export function syncActiveSeasonBestEffort(dbOrTx: DbOrTx): Promise<void> {
  return dispatchShellSyncBestEffort(
    dbOrTx,
    "shell:active_season",
    (rootDb) => syncActiveSeasonToCloud(rootDb),
  );
}

export function syncUserNextActionsBestEffort(dbOrTx: DbOrTx, userId: string): Promise<void> {
  if (!userId) return Promise.resolve();
  return dispatchShellSyncBestEffort(
    dbOrTx,
    `shell:next_actions:${userId}`,
    (rootDb) => syncUserNextActionsToCloud(rootDb, userId),
  );
}

export function syncUserProductionTasksBestEffort(dbOrTx: DbOrTx, userId: string): Promise<void> {
  if (!userId) return Promise.resolve();
  return dispatchShellSyncBestEffort(
    dbOrTx,
    `shell:prod_tasks:${userId}`,
    (rootDb) => syncUserProductionTasksToCloud(rootDb, userId),
  );
}

export function syncUserOwnerLearningBestEffort(dbOrTx: DbOrTx, userId: string): Promise<void> {
  if (!userId) return Promise.resolve();
  return dispatchShellSyncBestEffort(
    dbOrTx,
    `shell:learning_eligible:${userId}`,
    (rootDb) => syncUserOwnerLearningToCloud(rootDb, userId),
  );
}

export function syncUserShellAfterProfileMutationBestEffort(
  dbOrTx: DbOrTx,
  userId: string,
): Promise<void> {
  if (!isCloudAuthStateActive() || !userId) return Promise.resolve();
  return Promise.all([
    syncUserNextActionsBestEffort(dbOrTx, userId),
    syncUserOwnerLearningBestEffort(dbOrTx, userId),
  ]).then(() => undefined);
}

async function syncAudioTrackOwnerProductionTasksWithDb(
  rootDb: DrizzleDB,
  trackId: string,
  fallbackCreatedById?: string | null,
  options: { strict?: boolean; enqueueReconciliationOnFailure?: boolean } = {},
): Promise<void> {
  try {
    const [hold] = await rootDb
      .select({ userId: schema.creditHolds.userId })
      .from(schema.creditHolds)
      .where(and(
        eq(schema.creditHolds.operationKind, "audio_track"),
        eq(schema.creditHolds.targetId, trackId),
      ))
      .orderBy(sql`${schema.creditHolds.createdAt} DESC, ${schema.creditHolds.id} DESC`)
      .limit(1);
    let ownerUserId = hold?.userId ?? fallbackCreatedById ?? null;
    if (!ownerUserId) {
      const [track] = await rootDb
        .select({ createdById: schema.gameAudioTracks.createdById })
        .from(schema.gameAudioTracks)
        .where(eq(schema.gameAudioTracks.id, trackId))
        .limit(1);
      ownerUserId = track?.createdById ?? null;
    }
    if (ownerUserId) {
      await syncUserProductionTasksToCloud(rootDb, ownerUserId, options);
    }
  } catch (error) {
    console.warn(
      `[shell-state-sync] Failed to resolve or sync audio track owner (${trackId}):`,
      error instanceof Error ? error.message : error,
    );
    if (options.enqueueReconciliationOnFailure !== false) {
      await enqueueDurableShellReconciliation("audio_track_production_tasks", trackId, {
        ...(fallbackCreatedById ? { fallbackCreatedById } : {}),
      });
    }
    if (options.strict) {
      throw error;
    }
  }
}

export async function syncAudioTrackOwnerProductionTasksBestEffort(
  dbOrTx: DbOrTx,
  trackId: string,
  fallbackCreatedById?: string | null,
): Promise<void> {
  if (!isCloudAuthStateActive()) return;
  await dispatchShellSyncBestEffort(
    dbOrTx,
    `shell:audio_track_prod_tasks:${trackId}`,
    (rootDb) => syncAudioTrackOwnerProductionTasksWithDb(rootDb, trackId, fallbackCreatedById),
  );
}

async function syncUsersShellStateForGameWithDb(
  rootDb: DrizzleDB,
  gameId: string,
  scopes: {
    nextActions?: boolean;
    ownerLearning?: boolean;
    productionTasks?: boolean;
    knownOwnerUserIds?: readonly string[];
  },
  options: { strict?: boolean; enqueueReconciliationOnFailure?: boolean } = {},
): Promise<void> {
  try {
    const seatOwners = new Set<string>(scopes.knownOwnerUserIds ?? []);
    const prodTaskOwners = new Set<string>();

    const lookups: Promise<void>[] = [];
    if ((scopes.nextActions || scopes.ownerLearning) && seatOwners.size === 0) {
      lookups.push(
        Promise.all([
          rootDb
            .selectDistinct({ userId: schema.gamePlayers.userId })
            .from(schema.gamePlayers)
            .where(and(
              eq(schema.gamePlayers.gameId, gameId),
              isNotNull(schema.gamePlayers.userId),
            )),
          rootDb
            .selectDistinct({ userId: schema.agentProfiles.userId })
            .from(schema.werewolfLobbySeats)
            .innerJoin(
              schema.agentProfiles,
              eq(schema.werewolfLobbySeats.agentProfileId, schema.agentProfiles.id),
            )
            .where(eq(schema.werewolfLobbySeats.gameId, gameId)),
        ]).then(([influenceRows, werewolfRows]) => {
          for (const row of influenceRows) if (row.userId) seatOwners.add(row.userId);
          for (const row of werewolfRows) if (row.userId) seatOwners.add(row.userId);
        }),
      );
    }
    if (scopes.productionTasks) {
      lookups.push(
        Promise.all([
          rootDb
            .selectDistinct({ userId: schema.visualRepairJobs.operatorId })
            .from(schema.visualRepairJobs)
            .where(and(
              eq(schema.visualRepairJobs.gameId, gameId),
              isNotNull(schema.visualRepairJobs.operatorId),
            )),
          rootDb
            .selectDistinct({ userId: schema.gameAudioTracks.createdById })
            .from(schema.gameAudioTracks)
            .where(and(
              eq(schema.gameAudioTracks.gameId, gameId),
              isNotNull(schema.gameAudioTracks.createdById),
            )),
          rootDb
            .selectDistinct({ userId: schema.creditHolds.userId })
            .from(schema.creditHolds)
            .where(and(
              eq(schema.creditHolds.gameId, gameId),
              inArray(schema.creditHolds.operationKind, ["visual_scene", "audio_track"]),
            )),
        ]).then(([visualRows, audioRows, holdRows]) => {
          for (const row of visualRows) if (row.userId) prodTaskOwners.add(row.userId);
          for (const row of audioRows) if (row.userId) prodTaskOwners.add(row.userId);
          for (const row of holdRows) if (row.userId) prodTaskOwners.add(row.userId);
        }),
      );
    }
    await Promise.all(lookups);

    const syncs: Promise<void>[] = [];
    for (const userId of seatOwners) {
      if (scopes.nextActions) syncs.push(syncUserNextActionsToCloud(rootDb, userId, options));
      if (scopes.ownerLearning) syncs.push(syncUserOwnerLearningToCloud(rootDb, userId, options));
    }
    for (const userId of prodTaskOwners) {
      syncs.push(syncUserProductionTasksToCloud(rootDb, userId, options));
    }
    if (syncs.length > 0) {
      await Promise.all(syncs);
    }
  } catch (error) {
    console.warn(
      `[shell-state-sync] Failed to resolve or sync game shell fanout (${gameId}):`,
      error instanceof Error ? error.message : error,
    );
    if (options.enqueueReconciliationOnFailure !== false) {
      await enqueueDurableShellReconciliation("game_shell_fanout", gameId, {
        nextActions: scopes.nextActions === true,
        ownerLearning: scopes.ownerLearning === true,
        productionTasks: scopes.productionTasks === true,
        ...(scopes.knownOwnerUserIds?.length ? { knownOwnerUserIds: [...scopes.knownOwnerUserIds] } : {}),
      });
    }
    if (options.strict) {
      throw error;
    }
  }
}

export function syncUsersShellStateForGameBestEffort(
  dbOrTx: DbOrTx,
  gameId: string,
  scopes: {
    nextActions?: boolean;
    ownerLearning?: boolean;
    productionTasks?: boolean;
    knownOwnerUserIds?: readonly string[];
  },
): Promise<void> {
  if (!isCloudAuthStateActive() || !gameId) return Promise.resolve();
  const key = `shell:game:${gameId}:${scopes.nextActions ? "n" : ""}${scopes.ownerLearning ? "l" : ""}${scopes.productionTasks ? "p" : ""}`;
  return dispatchShellSyncBestEffort(
    dbOrTx,
    key,
    (rootDb) => syncUsersShellStateForGameWithDb(rootDb, gameId, scopes),
  );
}

// ---------------------------------------------------------------------------
// Backfill & durable SQS reconciliation
// ---------------------------------------------------------------------------

/**
 * Safely seeds global zero-wake shell metadata (`meta:moderation-pending-count:v1`
 * and `meta:active-season:v1`) during `backfill-auth-state` without overwriting
 * newer live mutations. When `reconcile: true`, refreshes existing clean records
 * under generation CAS so stale global metadata is repaired while concurrent live
 * mutations (which increment `generation` via `markShellStateDirty`) still win.
 */
export async function backfillGlobalCloudShellStateFromDb(
  db: DrizzleDB,
  options: { nowMs?: number; reconcile?: boolean } = {},
): Promise<{ moderationPendingSynced: boolean; activeSeasonSynced: boolean }> {
  const transport = getCloudAuthStateTransport();
  if (!transport) {
    return { moderationPendingSynced: false, activeSeasonSynced: false };
  }
  const nowMs = options.nowMs ?? Date.now();
  const reconcile = options.reconcile === true;
  const existing = await transport.batchGetShellStates([
    MODERATION_PENDING_COUNT_SHELL_KEY,
    ACTIVE_SEASON_SHELL_KEY,
  ]);
  const modRec = existing.get(MODERATION_PENDING_COUNT_SHELL_KEY) ?? null;
  const seasonRec = existing.get(ACTIVE_SEASON_SHELL_KEY) ?? null;

  let moderationPendingSynced = false;
  if (reconcile || !modRec || modRec.dirty || modRec.payload === null) {
    const counts = await loadModerationPendingCountsRaw(db);
    moderationPendingSynced = await transport.commitShellStateIfGeneration(
      MODERATION_PENDING_COUNT_SHELL_KEY,
      modRec ? modRec.generation : null,
      counts,
      Math.max(nowMs, Date.now()),
    );
  }

  let activeSeasonSynced = false;
  if (reconcile || !seasonRec || seasonRec.dirty || seasonRec.payload === null) {
    const meta = await loadActiveSeasonMetaFromDb(db);
    activeSeasonSynced = await transport.commitShellStateIfGeneration(
      ACTIVE_SEASON_SHELL_KEY,
      seasonRec ? seasonRec.generation : null,
      meta,
      Math.max(nowMs, Date.now()),
    );
  }

  return { moderationPendingSynced, activeSeasonSynced };
}

export async function reconcileCloudShellStateJob(
  db: DrizzleDB,
  scope: string,
  targetId: string,
  payload?: Record<string, unknown>,
): Promise<string> {
  if (!isCloudAuthStateActive()) return "skipped_inactive";
  const strictOpts = { strict: true, enqueueReconciliationOnFailure: false };
  switch (scope) {
    case "moderation_pending_count":
      await syncModerationPendingCountToCloud(db, strictOpts);
      return "synced:moderation_pending_count";
    case "active_season":
      await syncActiveSeasonToCloud(db, strictOpts);
      return "synced:active_season";
    case "user_next_actions":
      if (!targetId) return "ignored:missing_target";
      await syncUserNextActionsToCloud(db, targetId, strictOpts);
      return "synced:user_next_actions";
    case "user_production_tasks":
      if (!targetId) return "ignored:missing_target";
      await syncUserProductionTasksToCloud(db, targetId, strictOpts);
      return "synced:user_production_tasks";
    case "user_owner_learning":
      if (!targetId) return "ignored:missing_target";
      await syncUserOwnerLearningToCloud(db, targetId, strictOpts);
      return "synced:user_owner_learning";
    case "audio_track_production_tasks": {
      if (!targetId) return "ignored:missing_target";
      const fallbackCreatedById = typeof payload?.fallbackCreatedById === "string"
        ? payload.fallbackCreatedById
        : null;
      await syncAudioTrackOwnerProductionTasksWithDb(db, targetId, fallbackCreatedById, strictOpts);
      return "synced:audio_track_production_tasks";
    }
    case "game_shell_fanout": {
      if (!targetId) return "ignored:missing_target";
      const knownOwnerUserIds = Array.isArray(payload?.knownOwnerUserIds)
        ? payload.knownOwnerUserIds.filter((id): id is string => typeof id === "string" && id.length > 0)
        : undefined;
      await syncUsersShellStateForGameWithDb(
        db,
        targetId,
        {
          nextActions: payload?.nextActions === true,
          ownerLearning: payload?.ownerLearning === true,
          productionTasks: payload?.productionTasks === true,
          ...(knownOwnerUserIds?.length ? { knownOwnerUserIds } : {}),
        },
        strictOpts,
      );
      return "synced:game_shell_fanout";
    }
    default:
      return `ignored:unknown_scope:${scope}`;
  }
}
