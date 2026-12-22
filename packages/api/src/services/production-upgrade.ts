import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, or, sql } from "drizzle-orm";
import type { GameMediaProductionFlags } from "@influence/engine/house-participation";
import { MILLICREDITS_PER_CREDIT } from "@influence/engine/credit-metering";
import { schema, type DrizzleDB } from "../db/index.js";
import { userHasAnyRole } from "../db/rbac.js";
import { AudioTrackConflict } from "./audio-tracks.js";
import {
  CreditAccountPausedError,
  estimateVisualSceneQuote,
  InsufficientCreditsError,
} from "./credit-metering.js";
import { readEpisodePresentations } from "./episode-presentation.js";
import { ordinaryGameFilter } from "./game-visibility.js";
import { readHouseCreditWallet } from "./house-credits.js";
import { buildInfluenceProductionSourceSnapshot } from "./influence-production-source.js";
import {
  enqueueStudioMedia,
  planStudioMedia,
  StudioMediaPlanConflictError,
} from "./production-media-planner.js";
import { StudioInputError } from "./production-export-selection.js";
import { buildWerewolfProductionSourceSnapshot } from "./werewolf-production-source.js";

const PRODUCTION_UPGRADE_LOCK_TTL_MS = 30_000;
const PRODUCTION_TASKS_RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_USER_PRODUCTION_TASK_GAMES = 20;

export type ProductionUpgradeErrorCode =
  | "invalid_request"
  | "game_not_found"
  | "game_not_completed"
  | "already_complete"
  | "already_in_progress"
  | "stale_plan"
  | "insufficient_credits"
  | "credit_account_paused";

export class ProductionUpgradeError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 402 | 403 | 404 | 409,
    public readonly code: ProductionUpgradeErrorCode,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ProductionUpgradeError";
  }
}

export interface ProductionUpgradeVisualStatus {
  totalScenes: number;
  readyScenes: number;
  activeScenes: number;
  missingScenes: number;
  failedScenes: number;
  alreadyComplete: boolean;
  inProgress: boolean;
  credits: number;
  estimatedMillicredits: number;
  maxHoldMillicredits: number;
}

export interface ProductionUpgradeAudioStatus {
  totalMoments: number;
  voicedMoments: number;
  unvoicedMoments: number;
  activeTrackId: string | null;
  activeTrackStatus: "queued" | "running" | "failed" | "ready" | null;
  alreadyComplete: boolean;
  inProgress: boolean;
  credits: number;
  estimatedMillicredits: number;
  maxHoldMillicredits: number;
}

export interface ProductionUpgradeQuoteResponse {
  gameId: string;
  gameSlug: string;
  gameKind: "influence" | "werewolf";
  gameTitle: string;
  planHash: string;
  visuals: ProductionUpgradeVisualStatus;
  audio: ProductionUpgradeAudioStatus;
  combinedCredits: number;
  alreadyComplete: boolean;
  anyActive: boolean;
  operatorExempt: boolean;
  wallet: {
    totalCredits: number;
    monthlyBalance: number;
    purchasedGrant: number;
    paused: boolean;
  };
}

export interface EnqueueProductionUpgradeInput {
  includeVisuals: boolean;
  includeAudio: boolean;
  planHash: string;
  requestId: string;
}

export interface EnqueueProductionUpgradeResponse {
  ok: true;
  gameId: string;
  gameSlug: string;
  queuedVisualCount: number;
  skippedVisualCount: number;
  queuedAudioClipCount: number;
  audioTrackId: string | null;
  audioError?: {
    code: "insufficient_credits" | "account_paused" | "conflict";
    message: string;
  };
  wallet: {
    totalCredits: number;
    monthlyBalance: number;
    purchasedGrant: number;
  };
}

export interface UserProductionTaskItem {
  gameId: string;
  gameSlug: string;
  gameKind: "influence" | "werewolf";
  gameTitle: string;
  status: "active" | "ready" | "failed";
  visuals: {
    total: number;
    ready: number;
    active: number;
    failed: number;
  } | null;
  audio: {
    status: "queued" | "running" | "ready" | "failed";
  } | null;
  updatedAt: string;
}

export interface UserProductionTasksResponse {
  tasks: UserProductionTaskItem[];
  activeCount: number;
}

function millicreditsToWholeCreditsCeil(millicredits: number): number {
  if (!Number.isFinite(millicredits) || millicredits <= 0) return 0;
  return Math.ceil(millicredits / MILLICREDITS_PER_CREDIT);
}

function lockKeyForGame(gameId: string): string {
  return `production_upgrade_lock:${gameId}`;
}

async function acquireGameProductionLock(
  db: DrizzleDB,
  gameId: string,
): Promise<string | null> {
  const key = lockKeyForGame(gameId);
  const token = randomUUID();
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAtIso = new Date(now.getTime() + PRODUCTION_UPGRADE_LOCK_TTL_MS).toISOString();
  const payload = JSON.stringify({ token, expiresAt: expiresAtIso });

  const acquired = await db
    .insert(schema.appSettings)
    .values({ key, value: payload, updatedAt: nowIso })
    .onConflictDoUpdate({
      target: schema.appSettings.key,
      set: { value: payload, updatedAt: nowIso },
      where: sql`((${schema.appSettings.value})::jsonb->>'expiresAt')::timestamptz < now()`,
    })
    .returning({ key: schema.appSettings.key });

  return acquired.length > 0 ? token : null;
}

async function releaseGameProductionLock(
  db: DrizzleDB,
  gameId: string,
  token: string,
): Promise<void> {
  const key = lockKeyForGame(gameId);
  await db
    .delete(schema.appSettings)
    .where(
      and(
        eq(schema.appSettings.key, key),
        sql`((${schema.appSettings.value})::jsonb->>'token') = ${token}`,
      ),
    );
}

async function resolveOrdinaryCompletedGame(
  db: Pick<DrizzleDB, "select" | "selectDistinctOn">,
  gameIdOrSlug: string,
) {
  const [game] = await db
    .select()
    .from(schema.games)
    .where(
      and(
        ordinaryGameFilter(),
        or(eq(schema.games.id, gameIdOrSlug), eq(schema.games.slug, gameIdOrSlug)),
      ),
    )
    .limit(1);

  if (!game || (game.gameKind !== "influence" && game.gameKind !== "werewolf")) {
    throw new ProductionUpgradeError("Game not found.", 404, "game_not_found");
  }
  if (game.status !== "completed") {
    throw new ProductionUpgradeError(
      "Visual and audio upgrades are available once a game is completed.",
      409,
      "game_not_completed",
    );
  }
  return game as typeof game & { gameKind: "influence" | "werewolf" };
}

async function resolveFullGameMomentIds(
  db: DrizzleDB,
  game: { id: string; gameKind: "influence" | "werewolf" },
): Promise<{
  audience: "public" | "omniscient";
  momentIds: string[];
}> {
  if (game.gameKind === "werewolf") {
    const source = await buildWerewolfProductionSourceSnapshot(db, game.id, {
      audience: "omniscient",
      thinking: true,
    });
    return {
      audience: "omniscient",
      momentIds: source.catalog.moments.map((moment) => moment.id),
    };
  }
  const source = await buildInfluenceProductionSourceSnapshot(db, game.id, {});
  return {
    audience: "public",
    momentIds: source.catalog.moments.map((moment) => moment.id),
  };
}

async function readActiveGameProductionState(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
): Promise<{
  activeVisualJobCount: number;
  failedVisualJobCount: number;
  activeAudioTrackStatus: "queued" | "running" | "failed" | "ready" | null;
}> {
  const [visualCounts, latestAudio] = await Promise.all([
    db
      .select({
        activeCount: sql<number>`count(*) FILTER (WHERE ${schema.visualRepairJobs.status} IN ('queued', 'rendering', 'verifying'))::int`,
        failedCount: sql<number>`count(*) FILTER (WHERE ${schema.visualRepairJobs.status} IN ('failed', 'needs_reconciliation'))::int`,
      })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.gameId, gameId)),
    db
      .select({
        status: schema.gameAudioTracks.status,
      })
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.gameId, gameId))
      .orderBy(desc(schema.gameAudioTracks.active), desc(schema.gameAudioTracks.createdAt))
      .limit(1),
  ]);

  return {
    activeVisualJobCount: visualCounts[0]?.activeCount ?? 0,
    failedVisualJobCount: visualCounts[0]?.failedCount ?? 0,
    activeAudioTrackStatus: latestAudio[0]?.status ?? null,
  };
}

function normalizeAudioTrackStatus(
  status: string | null | undefined,
): "queued" | "running" | "failed" | "ready" | null {
  if (status === "queued" || status === "running" || status === "failed" || status === "ready") {
    return status;
  }
  return null;
}

/**
 * Fast, zero-S3 batched media production flags for completed Influence & Werewolf games.
 * Used on `/games` cards and Dashboard history so `✨` only appears on completed games
 * that still have missing visuals or audio (or are actively producing).
 */
export async function readGamesMediaProductionFlags(
  db: Pick<DrizzleDB, "select">,
  games: readonly { id: string; status: string; gameKind?: string | null }[],
): Promise<Map<string, GameMediaProductionFlags>> {
  const completedIds = games
    .filter(
      (game) =>
        game.status === "completed" &&
        (game.gameKind === undefined ||
          game.gameKind === null ||
          game.gameKind === "influence" ||
          game.gameKind === "werewolf"),
    )
    .map((game) => game.id);

  const result = new Map<string, GameMediaProductionFlags>();
  if (completedIds.length === 0) return result;

  const uniqueIds = Array.from(new Set(completedIds));
  const [sceneRows, pubRows, repairRows, audioRows] = await Promise.all([
    db
      .select({
        gameId: schema.visualScenes.gameId,
        totalScenes: sql<number>`count(*)::int`,
        readyScenes: sql<number>`count(*) FILTER (WHERE ${schema.visualScenes.status} = 'ready')::int`,
      })
      .from(schema.visualScenes)
      .where(inArray(schema.visualScenes.gameId, uniqueIds))
      .groupBy(schema.visualScenes.gameId),
    db
      .select({
        gameId: schema.visualMediaPublications.gameId,
        publishedScenes: sql<number>`count(distinct ${schema.visualMediaPublications.sceneId})::int`,
      })
      .from(schema.visualMediaPublications)
      .where(inArray(schema.visualMediaPublications.gameId, uniqueIds))
      .groupBy(schema.visualMediaPublications.gameId),
    db
      .select({
        gameId: schema.visualRepairJobs.gameId,
        activeJobs: sql<number>`count(*) FILTER (WHERE ${schema.visualRepairJobs.status} IN ('queued', 'rendering', 'verifying'))::int`,
      })
      .from(schema.visualRepairJobs)
      .where(inArray(schema.visualRepairJobs.gameId, uniqueIds))
      .groupBy(schema.visualRepairJobs.gameId),
    db
      .select({
        gameId: schema.gameAudioTracks.gameId,
        status: schema.gameAudioTracks.status,
        active: schema.gameAudioTracks.active,
      })
      .from(schema.gameAudioTracks)
      .where(inArray(schema.gameAudioTracks.gameId, uniqueIds))
      .orderBy(desc(schema.gameAudioTracks.active), desc(schema.gameAudioTracks.createdAt)),
  ]);

  const scenesByGame = new Map(sceneRows.map((row) => [row.gameId, row]));
  const pubsByGame = new Map(pubRows.map((row) => [row.gameId, row.publishedScenes]));
  const activeVisualByGame = new Map(repairRows.map((row) => [row.gameId, row.activeJobs > 0]));
  const audioByGame = new Map<string, { ready: boolean; active: boolean }>();
  for (const row of audioRows) {
    const existing = audioByGame.get(row.gameId) ?? { ready: false, active: false };
    if (row.active && row.status === "ready") existing.ready = true;
    if (row.status === "queued" || row.status === "running") existing.active = true;
    audioByGame.set(row.gameId, existing);
  }

  for (const gameId of uniqueIds) {
    const sceneInfo = scenesByGame.get(gameId);
    const publishedCount = pubsByGame.get(gameId) ?? 0;
    const visualsActive = activeVisualByGame.get(gameId) ?? false;
    // A completed game is considered visually complete when it has ready/published scenes
    // and all created scene slots are ready (with no active generation still running).
    const visualsReady =
      !visualsActive &&
      ((sceneInfo !== undefined &&
        sceneInfo.totalScenes > 0 &&
        sceneInfo.readyScenes >= sceneInfo.totalScenes) ||
        (publishedCount > 0 && (sceneInfo === undefined || sceneInfo.readyScenes >= sceneInfo.totalScenes)));
    const audioInfo = audioByGame.get(gameId);
    const audioReady = Boolean(audioInfo?.ready && !audioInfo.active);
    const audioActive = Boolean(audioInfo?.active);

    result.set(gameId, {
      visualsReady,
      audioReady,
      active: visualsActive || audioActive,
    });
  }

  return result;
}

/**
 * Computes an exact pre-flight credit quote and readiness breakdown for upgrading
 * a completed Influence or Werewolf game with Visuals, Audio, or both.
 */
export async function quoteGameProductionUpgrade(
  db: DrizzleDB,
  gameIdOrSlug: string,
  userId: string,
): Promise<ProductionUpgradeQuoteResponse> {
  const game = await resolveOrdinaryCompletedGame(db, gameIdOrSlug);
  const [{ audience, momentIds }, episodes, operatorExempt, wallet, activeState] =
    await Promise.all([
      resolveFullGameMomentIds(db, game),
      readEpisodePresentations(db, [game], { includeEpisodeNumbers: false }),
      userHasAnyRole(db, userId, ["admin", "sysop", "producer"]),
      readHouseCreditWallet(db, userId, { ledgerLimit: 0 }),
      readActiveGameProductionState(db, game.id),
    ]);

  const plan = await planStudioMedia(db, game.id, {
    momentIds,
    audience,
    thinking: true,
    visuals: true,
    audio: true,
    autoPublishVerified: true,
  });

  const missingScenesCount = plan.visuals.missingScenes.length + plan.visuals.staleScenes.length;
  const readyScenesCount = plan.visuals.readyScenes.length;
  const activeScenesCount = Math.max(
    plan.visuals.activeScenes.length,
    activeState.activeVisualJobCount,
  );
  const totalScenesCount =
    missingScenesCount +
    plan.visuals.activeScenes.length +
    readyScenesCount;

  const visualsInProgress = activeScenesCount > 0;
  const visualsAlreadyComplete = !visualsInProgress && missingScenesCount === 0;
  const effectiveVisualQuote =
    plan.visuals.staleScenes.length > 0
      ? estimateVisualSceneQuote({ sceneCount: missingScenesCount })
      : plan.visuals.quote;
  const visualCredits = visualsAlreadyComplete
    ? 0
    : millicreditsToWholeCreditsCeil(effectiveVisualQuote.maxHoldMillicredits);

  const audioTrackStatus = normalizeAudioTrackStatus(
    plan.audio.activeTrackStatus ?? activeState.activeAudioTrackStatus,
  );
  const audioInProgress = audioTrackStatus === "queued" || audioTrackStatus === "running";
  const unvoicedCount = plan.audio.unvoicedMomentIds.length;
  const voicedCount = plan.audio.voicedMomentIds.length;
  const audioAlreadyComplete = !audioInProgress && unvoicedCount === 0;
  const audioCredits = audioAlreadyComplete
    ? 0
    : millicreditsToWholeCreditsCeil(plan.audio.quote.maxHoldMillicredits);

  const combinedCredits = visualCredits + audioCredits;

  return {
    gameId: game.id,
    gameSlug: game.slug,
    gameKind: game.gameKind,
    gameTitle: episodes.get(game.id)?.title ?? game.slug,
    planHash: plan.planHash,
    visuals: {
      totalScenes: totalScenesCount,
      readyScenes: readyScenesCount,
      activeScenes: activeScenesCount,
      missingScenes: missingScenesCount,
      failedScenes: activeState.failedVisualJobCount,
      alreadyComplete: visualsAlreadyComplete,
      inProgress: visualsInProgress,
      credits: visualCredits,
      estimatedMillicredits: effectiveVisualQuote.minMillicredits,
      maxHoldMillicredits: effectiveVisualQuote.maxHoldMillicredits,
    },
    audio: {
      totalMoments: voicedCount + unvoicedCount,
      voicedMoments: voicedCount,
      unvoicedMoments: unvoicedCount,
      activeTrackId: plan.audio.activeTrackId,
      activeTrackStatus: audioTrackStatus,
      alreadyComplete: audioAlreadyComplete,
      inProgress: audioInProgress,
      credits: audioCredits,
      estimatedMillicredits: plan.audio.quote.minMillicredits,
      maxHoldMillicredits: plan.audio.quote.maxHoldMillicredits,
    },
    combinedCredits,
    alreadyComplete: visualsAlreadyComplete && audioAlreadyComplete,
    anyActive: visualsInProgress || audioInProgress,
    operatorExempt,
    wallet: {
      totalCredits: wallet.totalCredits,
      monthlyBalance: wallet.monthlyBalance,
      purchasedGrant: wallet.purchasedGrant,
      paused: wallet.paused,
    },
  };
}

/**
 * Enqueues a player-funded post-game Visuals and/or Audio upgrade under a
 * cross-process per-game Postgres mutex so concurrent viewers can never split
 * batches or double-bill a game.
 */
export async function enqueueGameProductionUpgrade(
  db: DrizzleDB,
  gameIdOrSlug: string,
  userId: string,
  input: EnqueueProductionUpgradeInput,
): Promise<EnqueueProductionUpgradeResponse> {
  if (!input.includeVisuals && !input.includeAudio) {
    throw new ProductionUpgradeError(
      "Choose at least one option (Visuals or Audio) to produce.",
      400,
      "invalid_request",
    );
  }
  const requestId = input.requestId.trim();
  if (requestId.length < 8 || requestId.length > 128) {
    throw new ProductionUpgradeError(
      "requestId must be between 8 and 128 characters.",
      400,
      "invalid_request",
    );
  }
  const planHash = input.planHash.trim();
  if (!planHash) {
    throw new ProductionUpgradeError("planHash is required.", 400, "invalid_request");
  }

  const game = await resolveOrdinaryCompletedGame(db, gameIdOrSlug);
  const lockToken = await acquireGameProductionLock(db, game.id);
  if (!lockToken) {
    throw new ProductionUpgradeError(
      "Production is already being queued for this game. Refresh to view live progress.",
      409,
      "already_in_progress",
    );
  }

  try {
    const [{ audience, momentIds }, isProducer, activeState] = await Promise.all([
      resolveFullGameMomentIds(db, game),
      userHasAnyRole(db, userId, ["admin", "sysop", "producer"]),
      readActiveGameProductionState(db, game.id),
    ]);

    // Check whether this exact (gameId, userId, requestId) was already accepted so safe retries
    // don't trip the cross-user already_in_progress guard.
    const existingVisualReplay = await db
      .select({ id: schema.visualMediaRequests.id })
      .from(schema.visualMediaRequests)
      .where(
        and(
          eq(schema.visualMediaRequests.gameId, game.id),
          eq(schema.visualMediaRequests.operatorId, userId),
          sql`${schema.visualMediaRequests.requestId} LIKE ${`${requestId}:%`}`,
        ),
      )
      .limit(1);
    const isVisualReplay = existingVisualReplay.length > 0;

    if (input.includeVisuals && activeState.activeVisualJobCount > 0 && !isVisualReplay) {
      throw new ProductionUpgradeError(
        "Visual scenes are already being produced for this game.",
        409,
        "already_in_progress",
      );
    }
    const audioActiveNow =
      activeState.activeAudioTrackStatus === "queued" ||
      activeState.activeAudioTrackStatus === "running";
    if (input.includeAudio && audioActiveNow) {
      throw new ProductionUpgradeError(
        "Voice audio is already being produced for this game.",
        409,
        "already_in_progress",
      );
    }

    // Verify the combined quote planHash against live state before dispatching.
    const freshFullPlan = await planStudioMedia(db, game.id, {
      momentIds,
      audience,
      thinking: true,
      visuals: true,
      audio: true,
      autoPublishVerified: true,
    });
    if (freshFullPlan.planHash !== planHash) {
      throw new ProductionUpgradeError(
        "Media state or pricing changed while the window was open. Review the updated quote and try again.",
        409,
        "stale_plan",
      );
    }

    const visualsNothingToDo =
      !input.includeVisuals ||
      freshFullPlan.visuals.missingScenes.length + freshFullPlan.visuals.staleScenes.length === 0;
    const audioNothingToDo =
      !input.includeAudio || freshFullPlan.audio.unvoicedMomentIds.length === 0;
    if (visualsNothingToDo && audioNothingToDo) {
      throw new ProductionUpgradeError(
        "The selected media is already produced for this game.",
        409,
        "already_complete",
      );
    }

    const targetPlan =
      input.includeVisuals && input.includeAudio
        ? freshFullPlan
        : await planStudioMedia(db, game.id, {
            momentIds,
            audience,
            thinking: true,
            visuals: input.includeVisuals,
            audio: input.includeAudio,
            autoPublishVerified: true,
          });

    let enqueued;
    try {
      enqueued = await enqueueStudioMedia(
        db,
        game.id,
        userId,
        {
          requestId,
          planHash: targetPlan.planHash,
          momentIds,
          audience,
          thinking: true,
          visuals: input.includeVisuals,
          audio: input.includeAudio,
          includeStaleVisuals: input.includeVisuals,
          autoPublishVerified: true,
        },
        { isProducer },
      );
    } catch (error) {
      if (error instanceof InsufficientCreditsError) {
        throw new ProductionUpgradeError(
          error.message,
          402,
          "insufficient_credits",
          {
            requiredCredits: millicreditsToWholeCreditsCeil(error.requiredMillicredits),
            availableCredits: Math.floor(
              error.availableMillicredits / MILLICREDITS_PER_CREDIT,
            ),
          },
        );
      }
      if (error instanceof CreditAccountPausedError) {
        throw new ProductionUpgradeError(error.message, 403, "credit_account_paused");
      }
      if (error instanceof StudioMediaPlanConflictError) {
        throw new ProductionUpgradeError(error.message, 409, "stale_plan");
      }
      if (error instanceof AudioTrackConflict) {
        throw new ProductionUpgradeError(error.message, 409, "already_in_progress");
      }
      if (error instanceof StudioInputError) {
        throw new ProductionUpgradeError(error.message, 400, "invalid_request");
      }
      throw error;
    }

    const updatedWallet = await readHouseCreditWallet(db, userId, { ledgerLimit: 0 });
    return {
      ok: true,
      gameId: game.id,
      gameSlug: game.slug,
      queuedVisualCount: enqueued.queuedVisualJobs.length,
      skippedVisualCount: enqueued.skippedVisualScenes.length,
      queuedAudioClipCount: enqueued.audioQueuedClipCount,
      audioTrackId: enqueued.audioTrackId,
      ...(enqueued.audioError
        ? {
            audioError: {
              code: enqueued.audioError.code,
              message: enqueued.audioError.message,
            },
          }
        : {}),
      wallet: {
        totalCredits: updatedWallet.totalCredits,
        monthlyBalance: updatedWallet.monthlyBalance,
        purchasedGrant: updatedWallet.purchasedGrant,
      },
    };
  } finally {
    await releaseGameProductionLock(db, game.id, lockToken).catch(() => {});
  }
}

/**
 * Zero-S3 indexed SQL read of the signed-in user's active and recent (7-day)
 * post-game production upgrade tasks, grouped cleanly by game for the CTA area
 * and task list modal.
 */
export async function readUserProductionTasks(
  db: Pick<DrizzleDB, "select" | "selectDistinctOn">,
  userId: string,
): Promise<UserProductionTasksResponse> {
  const cutoffDate = new Date(Date.now() - PRODUCTION_TASKS_RECENT_WINDOW_MS);
  const cutoffIso = cutoffDate.toISOString();

  const [visualRows, audioRows] = await Promise.all([
    db
      .select({
        jobId: schema.visualRepairJobs.id,
        sceneId: schema.visualRepairJobs.sceneId,
        version: schema.visualRepairJobs.version,
        gameId: schema.visualRepairJobs.gameId,
        status: schema.visualRepairJobs.status,
        createdAt: schema.visualRepairJobs.createdAt,
        finishedAt: schema.visualRepairJobs.finishedAt,
        gameSlug: schema.games.slug,
        gameKind: schema.games.gameKind,
        gameConfig: schema.games.config,
        gameStatus: schema.games.status,
        seasonId: schema.games.seasonId,
      })
      .from(schema.visualRepairJobs)
      .innerJoin(schema.games, eq(schema.games.id, schema.visualRepairJobs.gameId))
      .where(
        and(
          eq(schema.visualRepairJobs.operatorId, userId),
          ordinaryGameFilter(),
          or(
            inArray(schema.visualRepairJobs.status, ["queued", "rendering", "verifying"]),
            gte(schema.visualRepairJobs.createdAt, cutoffIso),
          ),
        ),
      )
      .orderBy(desc(schema.visualRepairJobs.version), desc(schema.visualRepairJobs.createdAt))
      .limit(400),
    db
      .select({
        gameId: schema.gameAudioTracks.gameId,
        status: schema.gameAudioTracks.status,
        createdAt: schema.gameAudioTracks.createdAt,
        updatedAt: schema.gameAudioTracks.updatedAt,
        gameSlug: schema.games.slug,
        gameKind: schema.games.gameKind,
        gameConfig: schema.games.config,
        gameStatus: schema.games.status,
        seasonId: schema.games.seasonId,
      })
      .from(schema.gameAudioTracks)
      .innerJoin(schema.games, eq(schema.games.id, schema.gameAudioTracks.gameId))
      .where(
        and(
          eq(schema.gameAudioTracks.createdById, userId),
          ordinaryGameFilter(),
          or(
            inArray(schema.gameAudioTracks.status, ["queued", "running"]),
            gte(schema.gameAudioTracks.updatedAt, cutoffDate),
          ),
        ),
      )
      .orderBy(desc(schema.gameAudioTracks.updatedAt))
      .limit(100),
  ]);

  type Bucket = {
    gameId: string;
    gameSlug: string;
    gameKind: "influence" | "werewolf";
    gameConfig: string;
    gameStatus: string;
    seasonId: string | null;
    visuals: { total: number; ready: number; active: number; failed: number } | null;
    audio: { status: "queued" | "running" | "ready" | "failed" } | null;
    updatedAt: string;
  };

  const buckets = new Map<string, Bucket>();
  const seenVisualScenes = new Set<string>();

  for (const row of visualRows) {
    if (row.gameKind !== "influence" && row.gameKind !== "werewolf") continue;
    // Rows are ordered by version DESC, createdAt DESC so we keep only the latest
    // attempt per (gameId, sceneId) — successful retries clear earlier failed jobs.
    const sceneDedupKey = row.sceneId
      ? `${row.gameId}:${row.sceneId}`
      : `${row.gameId}:job:${row.jobId}`;
    if (seenVisualScenes.has(sceneDedupKey)) continue;
    seenVisualScenes.add(sceneDedupKey);

    const rowTime = row.finishedAt ?? row.createdAt;
    let bucket = buckets.get(row.gameId);
    if (!bucket) {
      bucket = {
        gameId: row.gameId,
        gameSlug: row.gameSlug,
        gameKind: row.gameKind,
        gameConfig: row.gameConfig,
        gameStatus: row.gameStatus,
        seasonId: row.seasonId,
        visuals: { total: 0, ready: 0, active: 0, failed: 0 },
        audio: null,
        updatedAt: rowTime,
      };
      buckets.set(row.gameId, bucket);
    }
    if (!bucket.visuals) {
      bucket.visuals = { total: 0, ready: 0, active: 0, failed: 0 };
    }
    bucket.visuals.total += 1;
    if (row.status === "ready") bucket.visuals.ready += 1;
    else if (row.status === "queued" || row.status === "rendering" || row.status === "verifying") {
      bucket.visuals.active += 1;
    } else {
      bucket.visuals.failed += 1;
    }
    if (rowTime > bucket.updatedAt) bucket.updatedAt = rowTime;
  }

  for (const row of audioRows) {
    if (row.gameKind !== "influence" && row.gameKind !== "werewolf") continue;
    const rowTime =
      row.updatedAt instanceof Date
        ? row.updatedAt.toISOString()
        : String(row.updatedAt ?? row.createdAt);
    let bucket = buckets.get(row.gameId);
    if (!bucket) {
      bucket = {
        gameId: row.gameId,
        gameSlug: row.gameSlug,
        gameKind: row.gameKind,
        gameConfig: row.gameConfig,
        gameStatus: row.gameStatus,
        seasonId: row.seasonId,
        visuals: null,
        audio: { status: row.status },
        updatedAt: rowTime,
      };
      buckets.set(row.gameId, bucket);
    } else if (!bucket.audio) {
      // Rows are ordered newest-first, so the first track we encounter is the latest.
      bucket.audio = { status: row.status };
    }
    if (rowTime > bucket.updatedAt) bucket.updatedAt = rowTime;
  }

  if (buckets.size === 0) {
    return { tasks: [], activeCount: 0 };
  }

  const orderedBuckets = Array.from(buckets.values())
    .sort((a, b) => {
      const aActive =
        (a.visuals?.active ?? 0) > 0 ||
        a.audio?.status === "queued" ||
        a.audio?.status === "running";
      const bActive =
        (b.visuals?.active ?? 0) > 0 ||
        b.audio?.status === "queued" ||
        b.audio?.status === "running";
      if (aActive !== bActive) return aActive ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    })
    .slice(0, MAX_USER_PRODUCTION_TASK_GAMES);

  const episodes = await readEpisodePresentations(
    db,
    orderedBuckets.map((b) => ({
      id: b.gameId,
      slug: b.gameSlug,
      gameKind: b.gameKind,
      status: b.gameStatus as typeof schema.games.$inferSelect["status"],
      config: b.gameConfig,
      seasonId: b.seasonId,
    })),
    { includeEpisodeNumbers: false },
  );

  const tasks: UserProductionTaskItem[] = orderedBuckets.map((bucket) => {
    const isActive =
      (bucket.visuals?.active ?? 0) > 0 ||
      bucket.audio?.status === "queued" ||
      bucket.audio?.status === "running";
    const hasFailure =
      (bucket.visuals?.failed ?? 0) > 0 || bucket.audio?.status === "failed";
    const status: UserProductionTaskItem["status"] = isActive
      ? "active"
      : hasFailure
        ? "failed"
        : "ready";
    return {
      gameId: bucket.gameId,
      gameSlug: bucket.gameSlug,
      gameKind: bucket.gameKind,
      gameTitle: episodes.get(bucket.gameId)?.title ?? bucket.gameSlug,
      status,
      visuals: bucket.visuals,
      audio: bucket.audio,
      updatedAt: bucket.updatedAt,
    };
  });

  return {
    tasks,
    activeCount: tasks.filter((t) => t.status === "active").length,
  };
}
