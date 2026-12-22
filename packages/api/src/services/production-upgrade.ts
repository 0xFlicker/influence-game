import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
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
import { isViewerGame, ordinaryGameFilter } from "./game-visibility.js";
import { readHouseCreditWallet } from "./house-credits.js";
import { buildInfluenceProductionSourceSnapshot } from "./influence-production-source.js";
import {
  enqueueStudioMedia,
  planStudioMedia,
  StudioMediaPlanConflictError,
} from "./production-media-planner.js";
import { StudioInputError } from "./production-export-selection.js";
import { sha256StableJson } from "./stable-hash.js";
import { buildWerewolfProductionSourceSnapshot } from "./werewolf-production-source.js";

const PRODUCTION_UPGRADE_LOCK_TTL_MS = 120_000;
const PRODUCTION_UPGRADE_LOCK_HEARTBEAT_MS = 15_000;
const PRODUCTION_TASKS_RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const USER_AUDIO_ATTRIBUTION_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_USER_PRODUCTION_TASK_GAMES = 20;

export type ProductionUpgradeErrorCode =
  | "invalid_request"
  | "request_conflict"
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
  reconciling: boolean;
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

interface StoredUpgradeReceipt {
  gameId: string;
  userId: string;
  requestId: string;
  fingerprint: string;
  response: Omit<EnqueueProductionUpgradeResponse, "ok" | "wallet">;
  createdAt: string;
}

interface StoredVisualTargetMarker {
  expectedScenes: number;
  updatedAt: string;
}

interface StoredFullAudioMarker {
  trackId: string;
  updatedAt: string;
}

interface StoredAudioOwnerMarker {
  payerUserId: string;
  gameId: string;
  updatedAt: string;
}

interface StoredUserAudioEntry {
  trackId: string;
  gameId: string;
  updatedAt: string;
}

function millicreditsToWholeCreditsCeil(millicredits: number): number {
  if (!Number.isFinite(millicredits) || millicredits <= 0) return 0;
  return Math.ceil(millicredits / MILLICREDITS_PER_CREDIT);
}

function lockKeyForGame(gameId: string): string {
  return `production_upgrade_lock:${gameId}`;
}

function receiptKey(gameId: string, userId: string, requestId: string): string {
  const digest = sha256StableJson({ gameId, userId, requestId }).replace(/^sha256:/, "");
  return `production_upgrade_receipt:${digest}`;
}

function visualTargetKey(gameId: string): string {
  return `production_upgrade_visual_target:${gameId}`;
}

function fullAudioKey(gameId: string): string {
  return `production_upgrade_audio_full:${gameId}`;
}

function audioOwnerKey(trackId: string): string {
  return `production_upgrade_audio_owner:${trackId}`;
}

function userAudioListKey(userId: string): string {
  return `production_upgrade_user_audio:${userId}`;
}

function safeParseJson<T>(raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function upsertAppSetting(
  db: Pick<DrizzleDB, "insert">,
  key: string,
  value: unknown,
): Promise<void> {
  const nowIso = new Date().toISOString();
  const payload = JSON.stringify(value);
  await db
    .insert(schema.appSettings)
    .values({ key, value: payload, updatedAt: nowIso })
    .onConflictDoUpdate({
      target: schema.appSettings.key,
      set: { value: payload, updatedAt: nowIso },
    });
}

async function readUpgradeReceipt(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
  userId: string,
  requestId: string,
): Promise<StoredUpgradeReceipt | null> {
  const key = receiptKey(gameId, userId, requestId);
  const [row] = await db
    .select({ value: schema.appSettings.value })
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, key))
    .limit(1);
  return safeParseJson<StoredUpgradeReceipt>(row?.value);
}

async function recordAudioPayerAttribution(
  db: DrizzleDB,
  params: { userId: string; gameId: string; trackId: string },
): Promise<void> {
  const nowIso = new Date().toISOString();
  const cutoffMs = Date.now() - USER_AUDIO_ATTRIBUTION_RETENTION_MS;
  await upsertAppSetting(db, audioOwnerKey(params.trackId), {
    payerUserId: params.userId,
    gameId: params.gameId,
    updatedAt: nowIso,
  } satisfies StoredAudioOwnerMarker);

  const listKey = userAudioListKey(params.userId);
  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ value: schema.appSettings.value })
      .from(schema.appSettings)
      .where(eq(schema.appSettings.key, listKey))
      .for("update");
    const parsed = safeParseJson<StoredUserAudioEntry[]>(existing?.value);
    const retained = (Array.isArray(parsed) ? parsed : []).filter(
      (entry) =>
        entry.trackId !== params.trackId &&
        Date.parse(entry.updatedAt) >= cutoffMs,
    );
    retained.unshift({
      trackId: params.trackId,
      gameId: params.gameId,
      updatedAt: nowIso,
    });
    const nextValue = JSON.stringify(retained.slice(0, 100));
    await tx
      .insert(schema.appSettings)
      .values({ key: listKey, value: nextValue, updatedAt: nowIso })
      .onConflictDoUpdate({
        target: schema.appSettings.key,
        set: { value: nextValue, updatedAt: nowIso },
      });
  });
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

async function renewGameProductionLock(
  db: DrizzleDB,
  gameId: string,
  token: string,
): Promise<boolean> {
  const key = lockKeyForGame(gameId);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAtIso = new Date(now.getTime() + PRODUCTION_UPGRADE_LOCK_TTL_MS).toISOString();
  const payload = JSON.stringify({ token, expiresAt: expiresAtIso });

  const updated = await db
    .update(schema.appSettings)
    .set({ value: payload, updatedAt: nowIso })
    .where(
      and(
        eq(schema.appSettings.key, key),
        sql`((${schema.appSettings.value})::jsonb->>'token') = ${token}`,
      ),
    )
    .returning({ key: schema.appSettings.key });

  return updated.length > 0;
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

  if (
    !game ||
    !isViewerGame(game) ||
    (game.gameKind !== "influence" && game.gameKind !== "werewolf")
  ) {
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

function parseVisualModeFromConfig(rawConfig: string | null | undefined): boolean {
  if (!rawConfig) return false;
  try {
    const parsed = JSON.parse(rawConfig) as Record<string, unknown>;
    return parsed.visualMode === true;
  } catch {
    return false;
  }
}

/**
 * Fast, zero-S3 batched media production flags for completed Influence & Werewolf games.
 * Used on `/games` cards and Dashboard history so `✨` only appears on completed games
 * that still have missing visuals or audio (or are actively producing).
 */
export async function readGamesMediaProductionFlags(
  db: Pick<DrizzleDB, "select">,
  games: readonly {
    id: string;
    status: string;
    gameKind?: string | null;
    config?: string | null;
  }[],
): Promise<Map<string, GameMediaProductionFlags>> {
  const completedGames = games.filter(
    (game) =>
      game.status === "completed" &&
      (game.gameKind === undefined ||
        game.gameKind === null ||
        game.gameKind === "influence" ||
        game.gameKind === "werewolf"),
  );

  const result = new Map<string, GameMediaProductionFlags>();
  if (completedGames.length === 0) return result;

  const uniqueIds = Array.from(new Set(completedGames.map((g) => g.id)));
  const configByGame = new Map<string, string>();
  const idsMissingConfig: string[] = [];
  for (const game of completedGames) {
    if (typeof game.config === "string") {
      configByGame.set(game.id, game.config);
    } else if (!configByGame.has(game.id)) {
      idsMissingConfig.push(game.id);
    }
  }

  const markerKeys = uniqueIds.flatMap((id) => [visualTargetKey(id), fullAudioKey(id)]);

  const [sceneRows, repairRows, audioRows, markerRows, fetchedConfigs] = await Promise.all([
    db
      .select({
        gameId: schema.visualScenes.gameId,
        totalScenes: sql<number>`count(*)::int`,
        effectiveReadyScenes: sql<number>`count(*) FILTER (
          WHERE (
            "visual_scenes"."status" = 'ready'
            OR EXISTS (
              SELECT 1 FROM visual_media_publications vmp
              WHERE vmp.scene_id = "visual_scenes"."id"
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM visual_repair_jobs vrj
            WHERE vrj.scene_id = "visual_scenes"."id"
              AND vrj.status IN ('queued', 'rendering', 'verifying', 'failed', 'needs_reconciliation')
              AND vrj.version > COALESCE(
                (
                  SELECT MAX(vmv.version)
                  FROM visual_media_publications vmp2
                  INNER JOIN visual_media_versions vmv ON vmv.id = vmp2.version_id
                  WHERE vmp2.scene_id = "visual_scenes"."id"
                ),
                0
              )
          )
        )::int`,
      })
      .from(schema.visualScenes)
      .where(inArray(schema.visualScenes.gameId, uniqueIds))
      .groupBy(schema.visualScenes.gameId),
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
        id: schema.gameAudioTracks.id,
        gameId: schema.gameAudioTracks.gameId,
        coverage: schema.gameAudioTracks.coverage,
        status: schema.gameAudioTracks.status,
        active: schema.gameAudioTracks.active,
      })
      .from(schema.gameAudioTracks)
      .where(inArray(schema.gameAudioTracks.gameId, uniqueIds))
      .orderBy(desc(schema.gameAudioTracks.active), desc(schema.gameAudioTracks.createdAt)),
    db
      .select({
        key: schema.appSettings.key,
        value: schema.appSettings.value,
      })
      .from(schema.appSettings)
      .where(inArray(schema.appSettings.key, markerKeys)),
    idsMissingConfig.length > 0
      ? db
          .select({
            id: schema.games.id,
            config: schema.games.config,
          })
          .from(schema.games)
          .where(inArray(schema.games.id, Array.from(new Set(idsMissingConfig))))
      : Promise.resolve([]),
  ]);

  for (const row of fetchedConfigs) {
    configByGame.set(row.id, row.config);
  }

  const markerMap = new Map(markerRows.map((row) => [row.key, row.value]));
  const scenesByGame = new Map(sceneRows.map((row) => [row.gameId, row]));
  const activeVisualByGame = new Map(repairRows.map((row) => [row.gameId, row.activeJobs > 0]));
  const audioByGame = new Map<
    string,
    { activeReadyTrackId: string | null; activeReadyCoverage: "full" | "partial" | null; active: boolean }
  >();
  for (const row of audioRows) {
    const existing = audioByGame.get(row.gameId) ?? {
      activeReadyTrackId: null,
      activeReadyCoverage: null,
      active: false,
    };
    if (row.active && row.status === "ready" && existing.activeReadyTrackId === null) {
      existing.activeReadyTrackId = row.id;
      existing.activeReadyCoverage = row.coverage;
    }
    if (row.status === "queued" || row.status === "running") {
      existing.active = true;
    }
    audioByGame.set(row.gameId, existing);
  }

  for (const gameId of uniqueIds) {
    const sceneInfo = scenesByGame.get(gameId);
    const visualsActive = activeVisualByGame.get(gameId) ?? false;
    const visualModeEnabled = parseVisualModeFromConfig(configByGame.get(gameId));
    const visualTarget = safeParseJson<StoredVisualTargetMarker>(
      markerMap.get(visualTargetKey(gameId)),
    );
    const expectedFromUpgrade =
      visualTarget && typeof visualTarget.expectedScenes === "number" && visualTarget.expectedScenes > 0
        ? visualTarget.expectedScenes
        : null;

    // Require either runtime visualMode (all room scenes materialized) OR a full-game
    // upgrade target count so a single partial Studio render never hides `✨`.
    const visualsReady =
      !visualsActive &&
      sceneInfo !== undefined &&
      sceneInfo.totalScenes > 0 &&
      sceneInfo.effectiveReadyScenes >= sceneInfo.totalScenes &&
      (visualModeEnabled ||
        (expectedFromUpgrade !== null && sceneInfo.effectiveReadyScenes >= expectedFromUpgrade));

    const audioInfo = audioByGame.get(gameId);
    const audioActive = Boolean(audioInfo?.active);
    const fullAudioMarker = safeParseJson<StoredFullAudioMarker>(
      markerMap.get(fullAudioKey(gameId)),
    );
    const audioReady = Boolean(
      !audioActive &&
        audioInfo?.activeReadyTrackId &&
        (audioInfo.activeReadyCoverage === "full" ||
          (fullAudioMarker !== null && fullAudioMarker.trackId === audioInfo.activeReadyTrackId)),
    );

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
 * renewable, ownership-fenced cross-process per-game Postgres mutex so
 * concurrent viewers can never split batches or double-bill a game.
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
  const fingerprint = sha256StableJson({
    includeVisuals: input.includeVisuals,
    includeAudio: input.includeAudio,
  });

  // Fast-path exact idempotent replay check before taking the per-game lock.
  const preLockReceipt = await readUpgradeReceipt(db, game.id, userId, requestId);
  if (preLockReceipt) {
    if (preLockReceipt.fingerprint !== fingerprint) {
      throw new ProductionUpgradeError(
        "Request ID was already used with different upgrade options.",
        409,
        "request_conflict",
      );
    }
    const wallet = await readHouseCreditWallet(db, userId, { ledgerLimit: 0 });
    return {
      ok: true,
      ...preLockReceipt.response,
      wallet: {
        totalCredits: wallet.totalCredits,
        monthlyBalance: wallet.monthlyBalance,
        purchasedGrant: wallet.purchasedGrant,
      },
    };
  }

  const lockToken = await acquireGameProductionLock(db, game.id);
  if (!lockToken) {
    throw new ProductionUpgradeError(
      "Production is already being queued for this game. Refresh to view live progress.",
      409,
      "already_in_progress",
    );
  }

  let leaseLost = false;
  const heartbeat = setInterval(() => {
    void renewGameProductionLock(db, game.id, lockToken)
      .then((stillOwned) => {
        if (!stillOwned) leaseLost = true;
      })
      .catch(() => {
        leaseLost = true;
      });
  }, PRODUCTION_UPGRADE_LOCK_HEARTBEAT_MS);

  try {
    // Re-check exact idempotent receipt inside the lock in case a sibling request finished just before us.
    const lockedReceipt = await readUpgradeReceipt(db, game.id, userId, requestId);
    if (lockedReceipt) {
      if (lockedReceipt.fingerprint !== fingerprint) {
        throw new ProductionUpgradeError(
          "Request ID was already used with different upgrade options.",
          409,
          "request_conflict",
        );
      }
      const wallet = await readHouseCreditWallet(db, userId, { ledgerLimit: 0 });
      return {
        ok: true,
        ...lockedReceipt.response,
        wallet: {
          totalCredits: wallet.totalCredits,
          monthlyBalance: wallet.monthlyBalance,
          purchasedGrant: wallet.purchasedGrant,
        },
      };
    }

    const [{ audience, momentIds }, isProducer, activeState] = await Promise.all([
      resolveFullGameMomentIds(db, game),
      userHasAnyRole(db, userId, ["admin", "sysop", "producer"]),
      readActiveGameProductionState(db, game.id),
    ]);

    if (input.includeVisuals && activeState.activeVisualJobCount > 0) {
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

    // Fencing check: renew and confirm lease ownership right before dispatching paid jobs.
    if (leaseLost || !(await renewGameProductionLock(db, game.id, lockToken))) {
      throw new ProductionUpgradeError(
        "Production lock expired before dispatch. Refresh to review live state and try again.",
        409,
        "already_in_progress",
      );
    }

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
        {
          isProducer,
          bypassCreditEnforcement: isProducer,
        },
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

    const totalCatalogScenes =
      freshFullPlan.visuals.missingScenes.length +
      freshFullPlan.visuals.staleScenes.length +
      freshFullPlan.visuals.activeScenes.length +
      freshFullPlan.visuals.readyScenes.length;

    const responseBody: Omit<EnqueueProductionUpgradeResponse, "ok" | "wallet"> = {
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
    };

    const metadataWrites: Promise<void>[] = [
      upsertAppSetting(db, receiptKey(game.id, userId, requestId), {
        gameId: game.id,
        userId,
        requestId,
        fingerprint,
        response: responseBody,
        createdAt: new Date().toISOString(),
      } satisfies StoredUpgradeReceipt),
    ];

    if (input.includeVisuals && totalCatalogScenes > 0) {
      metadataWrites.push(
        upsertAppSetting(db, visualTargetKey(game.id), {
          expectedScenes: totalCatalogScenes,
          updatedAt: new Date().toISOString(),
        } satisfies StoredVisualTargetMarker),
      );
    }

    if (input.includeAudio && enqueued.audioTrackId && !enqueued.audioError) {
      metadataWrites.push(
        upsertAppSetting(db, fullAudioKey(game.id), {
          trackId: enqueued.audioTrackId,
          updatedAt: new Date().toISOString(),
        } satisfies StoredFullAudioMarker),
        recordAudioPayerAttribution(db, {
          userId,
          gameId: game.id,
          trackId: enqueued.audioTrackId,
        }),
      );
    }

    await Promise.all(metadataWrites);

    const updatedWallet = await readHouseCreditWallet(db, userId, { ledgerLimit: 0 });
    return {
      ok: true,
      ...responseBody,
      wallet: {
        totalCredits: updatedWallet.totalCredits,
        monthlyBalance: updatedWallet.monthlyBalance,
        purchasedGrant: updatedWallet.purchasedGrant,
      },
    };
  } finally {
    clearInterval(heartbeat);
    try {
      await releaseGameProductionLock(db, game.id, lockToken);
    } catch (releaseErr) {
      console.error(
        `[production-upgrade] Failed to release mutex lock for game ${game.id}:`,
        releaseErr instanceof Error ? releaseErr.message : releaseErr,
      );
    }
  }
}

interface VisualTaskAggregateRow {
  game_id: string;
  game_slug: string;
  game_kind: string;
  game_config: string;
  game_status: string;
  season_id: string | null;
  total: number;
  ready: number;
  active: number;
  failed: number;
  reconciling: number;
  updated_at: string;
}

/**
 * Zero-S3 SQL-aggregated read of the signed-in user's active and recent (7-day)
 * post-game production upgrade tasks, deduplicated per scene in SQL before limiting,
 * attributing audio extensions to the actual paying user, and excluding hidden games.
 */
export async function readUserProductionTasks(
  db: DrizzleDB,
  userId: string,
): Promise<UserProductionTasksResponse> {
  const cutoffDate = new Date(Date.now() - PRODUCTION_TASKS_RECENT_WINDOW_MS);
  const cutoffIso = cutoffDate.toISOString();

  // First load payer-attributed audio track IDs via exact PK lookup on app_settings.
  const [userAudioSettingRow] = await db
    .select({ value: schema.appSettings.value })
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, userAudioListKey(userId)))
    .limit(1);
  const payerAudioEntries = safeParseJson<StoredUserAudioEntry[]>(userAudioSettingRow?.value) ?? [];
  const payerAudioTrackIds = Array.from(
    new Set(
      payerAudioEntries
        .filter((entry) => typeof entry.trackId === "string" && entry.trackId.length > 0)
        .map((entry) => entry.trackId),
    ),
  );

  // Deduplicate visual repair jobs per (game_id, scene_id) in SQL so active work can never
  // be truncated by historical attempts and successful retries clear older failed jobs.
  const [visualAggResult, audioRows] = await Promise.all([
    db.execute(sql`
      WITH latest_scene_jobs AS (
        SELECT DISTINCT ON (vrj.game_id, COALESCE(vrj.scene_id, vrj.id))
          vrj.game_id,
          vrj.status,
          COALESCE(vrj.finished_at, vrj.created_at) AS event_at,
          vrj.created_at
        FROM visual_repair_jobs vrj
        INNER JOIN games g ON g.id = vrj.game_id
        WHERE vrj.operator_id = ${userId}
          AND g.game_kind IN ('influence', 'werewolf')
          AND g.hidden_at IS NULL
        ORDER BY vrj.game_id, COALESCE(vrj.scene_id, vrj.id), vrj.version DESC, vrj.created_at DESC
      )
      SELECT
        lsj.game_id,
        g.slug AS game_slug,
        g.game_kind,
        g.config AS game_config,
        g.status AS game_status,
        g.season_id,
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE lsj.status = 'ready')::int AS ready,
        COUNT(*) FILTER (WHERE lsj.status IN ('queued', 'rendering', 'verifying'))::int AS active,
        COUNT(*) FILTER (WHERE lsj.status IN ('failed', 'needs_reconciliation'))::int AS failed,
        COUNT(*) FILTER (WHERE lsj.status = 'needs_reconciliation')::int AS reconciling,
        MAX(lsj.event_at) AS updated_at
      FROM latest_scene_jobs lsj
      INNER JOIN games g ON g.id = lsj.game_id
      WHERE lsj.status IN ('queued', 'rendering', 'verifying')
         OR lsj.created_at >= ${cutoffIso}
      GROUP BY lsj.game_id, g.slug, g.game_kind, g.config, g.status, g.season_id
    `),
    db
      .select({
        trackId: schema.gameAudioTracks.id,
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
          payerAudioTrackIds.length > 0
            ? or(
                eq(schema.gameAudioTracks.createdById, userId),
                inArray(schema.gameAudioTracks.id, payerAudioTrackIds),
              )
            : eq(schema.gameAudioTracks.createdById, userId),
          ordinaryGameFilter(),
          isNull(schema.games.hiddenAt),
          or(
            inArray(schema.gameAudioTracks.status, ["queued", "running"]),
            gte(schema.gameAudioTracks.updatedAt, cutoffDate),
          ),
        ),
      )
      .orderBy(desc(schema.gameAudioTracks.updatedAt)),
  ]);

  // Check payer ownership overrides on matched audio tracks so a track creator does not see
  // another viewer's later funded extension on that track.
  const audioOwnerMap = new Map<string, StoredAudioOwnerMarker>();
  if (audioRows.length > 0) {
    const ownerKeys = Array.from(new Set(audioRows.map((row) => audioOwnerKey(row.trackId))));
    const ownerSettingRows = await db
      .select({ key: schema.appSettings.key, value: schema.appSettings.value })
      .from(schema.appSettings)
      .where(inArray(schema.appSettings.key, ownerKeys));
    for (const row of ownerSettingRows) {
      const parsed = safeParseJson<StoredAudioOwnerMarker>(row.value);
      if (parsed) audioOwnerMap.set(row.key, parsed);
    }
  }

  type Bucket = {
    gameId: string;
    gameSlug: string;
    gameKind: "influence" | "werewolf";
    gameConfig: string;
    gameStatus: string;
    seasonId: string | null;
    reconciling: boolean;
    visuals: { total: number; ready: number; active: number; failed: number } | null;
    audio: { status: "queued" | "running" | "ready" | "failed" } | null;
    updatedAt: string;
  };

  const buckets = new Map<string, Bucket>();

  const visualAggRows = Array.from(visualAggResult) as unknown as VisualTaskAggregateRow[];
  for (const row of visualAggRows) {
    if (row.game_kind !== "influence" && row.game_kind !== "werewolf") continue;
    if (!isViewerGame({ id: row.game_id, hiddenAt: null, config: row.game_config, gameKind: row.game_kind })) {
      continue;
    }
    buckets.set(row.game_id, {
      gameId: row.game_id,
      gameSlug: row.game_slug,
      gameKind: row.game_kind,
      gameConfig: row.game_config,
      gameStatus: row.game_status,
      seasonId: row.season_id,
      reconciling: Number(row.reconciling) > 0,
      visuals: {
        total: Number(row.total),
        ready: Number(row.ready),
        active: Number(row.active),
        failed: Number(row.failed),
      },
      audio: null,
      updatedAt: String(row.updated_at),
    });
  }

  for (const row of audioRows) {
    if (row.gameKind !== "influence" && row.gameKind !== "werewolf") continue;
    if (!isViewerGame({ id: row.gameId, hiddenAt: null, config: row.gameConfig, gameKind: row.gameKind })) {
      continue;
    }
    const ownerOverride = audioOwnerMap.get(audioOwnerKey(row.trackId));
    if (ownerOverride && ownerOverride.payerUserId !== userId) {
      // Another viewer funded the latest upgrade on this track; do not attribute it to the original creator.
      continue;
    }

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
        reconciling: false,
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

  const allSortedBuckets = Array.from(buckets.values()).sort((a, b) => {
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
  });

  // Compute activeCount over the COMPLETE eligible set before slicing for UI display.
  const totalActiveCount = allSortedBuckets.filter(
    (bucket) =>
      (bucket.visuals?.active ?? 0) > 0 ||
      bucket.audio?.status === "queued" ||
      bucket.audio?.status === "running",
  ).length;

  const displayedBuckets = allSortedBuckets.slice(0, MAX_USER_PRODUCTION_TASK_GAMES);

  const episodes = await readEpisodePresentations(
    db,
    displayedBuckets.map((b) => ({
      id: b.gameId,
      slug: b.gameSlug,
      gameKind: b.gameKind,
      status: b.gameStatus as typeof schema.games.$inferSelect["status"],
      config: b.gameConfig,
      seasonId: b.seasonId,
    })),
    { includeEpisodeNumbers: false },
  );

  const tasks: UserProductionTaskItem[] = displayedBuckets.map((bucket) => {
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
      reconciling: bucket.reconciling,
      visuals: bucket.visuals,
      audio: bucket.audio,
      updatedAt: bucket.updatedAt,
    };
  });

  return {
    tasks,
    activeCount: totalActiveCount,
  };
}
