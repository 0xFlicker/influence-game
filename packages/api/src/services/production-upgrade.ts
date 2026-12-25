import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { GameMediaProductionFlags } from "@influence/engine/house-participation";
import { MILLICREDITS_PER_CREDIT } from "@influence/engine/credit-metering";
import { DEFAULT_VISUAL_IMAGE_MODEL } from "@influence/engine/visual-mode";
import { schema, type DrizzleDB } from "../db/index.js";
import { userHasAnyRole } from "../db/rbac.js";
import { AudioTrackConflict, preflightSparseAudioGenerate } from "./audio-tracks.js";
import {
  combineCreditQuotes,
  computeFixedAudioUpgradeMillicredits,
  computeFixedPlayerUpgradeCredits,
  CreditAccountPausedError,
  estimateVisualSceneQuote,
  InsufficientCreditsError,
} from "./credit-metering.js";
import { readEpisodePresentations } from "./episode-presentation.js";
import { isViewerGame, ordinaryGameFilter } from "./game-visibility.js";
import { readHouseCreditWallet } from "./house-credits.js";
import { buildInfluenceProductionSourceSnapshot } from "./influence-production-source.js";
import { loadPayloads } from "./payload-storage.js";
import {
  enqueueStudioMedia,
  planStudioMedia,
  StudioMediaPlanConflictError,
} from "./production-media-planner.js";
import { StudioInputError } from "./production-export-selection.js";
import { sha256StableJson } from "./stable-hash.js";
import { VisualLeaseLostError } from "./visual-media-repair.js";
import { buildWerewolfProductionSourceSnapshot } from "./werewolf-production-source.js";
import { syncUserProductionTasksBestEffort } from "./shell-state-sync.js";

const PRODUCTION_UPGRADE_LOCK_TTL_MS = 120_000;
const PRODUCTION_UPGRADE_LOCK_HEARTBEAT_MS = 15_000;
export const PRODUCTION_TASKS_RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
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
  readyClips: number;
  totalClips: number;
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
    code: "insufficient_credits" | "account_paused" | "conflict" | "interrupted";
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
  /** True ONLY when every failed modality on this task had a released fixed-price hold (100% refunded). */
  refundedAutomatically?: boolean;
  visuals: {
    total: number;
    ready: number;
    active: number;
    failed: number;
  } | null;
  audio: {
    status: "queued" | "running" | "ready" | "failed";
    readyClips: number;
    totalClips: number;
  } | null;
  updatedAt: string;
}

export interface UserProductionTasksResponse {
  tasks: UserProductionTaskItem[];
  activeCount: number;
}

type StoredUpgradeReceipt =
  | {
      status: "pending";
      gameId: string;
      gameSlug: string;
      userId: string;
      requestId: string;
      fingerprint: string;
      includeVisuals: boolean;
      includeAudio: boolean;
      willQueueVisuals: boolean;
      willQueueAudio: boolean;
      totalCatalogScenes: number;
      expectedAudioClipCount: number;
      expectedAudioHoldSuffix: string | null;
      targetSceneRequestIds: string[];
      createdAt: string;
    }
  | {
      status: "accepted";
      gameId: string;
      gameSlug: string;
      userId: string;
      requestId: string;
      fingerprint: string;
      response: Omit<EnqueueProductionUpgradeResponse, "ok" | "wallet">;
      createdAt: string;
    };

interface StoredVisualTargetMarker {
  expectedScenes: number;
  updatedAt: string;
}

interface StoredFullAudioMarker {
  trackId: string;
  updatedAt: string;
}

function millicreditsToWholeCreditsCeil(millicredits: number): number {
  if (!Number.isFinite(millicredits) || millicredits <= 0) return 0;
  return Math.ceil(millicredits / MILLICREDITS_PER_CREDIT);
}

/**
 * Binds the public upgrade `planHash` to the authenticated user and effective
 * billing exemption so cross-tab account switches or role revocations fail
 * closed with `stale_plan` instead of silently charging a different payer/rate.
 */
function computeUpgradePlanHash(
  userId: string,
  operatorExempt: boolean,
  mediaPlanHash: string,
): string {
  return sha256StableJson({
    version: 1,
    scope: "postgame-production-upgrade",
    userId,
    operatorExempt,
    mediaPlanHash,
  });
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
  const parsed = safeParseJson<Record<string, unknown>>(row?.value);
  if (!parsed) return null;
  if (!parsed.status && "response" in parsed) {
    return { ...parsed, status: "accepted" } as unknown as StoredUpgradeReceipt;
  }
  return parsed as unknown as StoredUpgradeReceipt;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function assertLeaseOwnedInTx(
  tx: Pick<DrizzleDB, "select">,
  leaseFence: { key: string; token: string },
): Promise<void> {
  const [row] = await tx
    .select({ value: schema.appSettings.value })
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, leaseFence.key))
    .for("update");
  const parsed = safeParseJson<{ token?: string; expiresAt?: string }>(row?.value);
  const expiresAtMs = parsed?.expiresAt ? Date.parse(parsed.expiresAt) : Number.NaN;
  if (!parsed || parsed.token !== leaseFence.token || !Number.isFinite(expiresAtMs) || expiresAtMs < Date.now()) {
    throw new ProductionUpgradeError(
      "Production lock expired during dispatch. Refresh to review live state and try again.",
      409,
      "already_in_progress",
    );
  }
}

/**
 * Recovers an interrupted (`pending`) upgrade receipt directly from durable
 * `visual_media_requests` and `credit_holds` rows so a crash between job
 * admission and receipt finalization still replays cleanly without double-billing.
 */
async function tryRecoverPendingReceipt(
  db: DrizzleDB,
  pending: Extract<StoredUpgradeReceipt, { status: "pending" }>,
  leaseFence: { key: string; token: string },
): Promise<Omit<EnqueueProductionUpgradeResponse, "ok" | "wallet"> | null> {
  const expectedAudioPattern =
    pending.willQueueAudio && pending.expectedAudioHoldSuffix
      ? new RegExp(
          `^(?:opexempt:|enforced:|fixed:)?audio_track:[^:]+:${escapeRegExp(pending.expectedAudioHoldSuffix)}$`,
        )
      : null;

  const [visualReqs, audioHolds] = await Promise.all([
    pending.targetSceneRequestIds.length > 0
      ? loadPayloads(
          db
            .select()
            .from(schema.visualMediaRequests)
            .where(
              and(
                eq(schema.visualMediaRequests.gameId, pending.gameId),
                eq(schema.visualMediaRequests.operatorId, pending.userId),
                inArray(schema.visualMediaRequests.requestId, pending.targetSceneRequestIds),
              ),
            ),
        )
      : Promise.resolve([]),
    expectedAudioPattern
      ? db
          .select({
            targetId: schema.creditHolds.targetId,
            idempotencyKey: schema.creditHolds.idempotencyKey,
          })
          .from(schema.creditHolds)
          .where(
            and(
              eq(schema.creditHolds.operationKind, "audio_track"),
              eq(schema.creditHolds.gameId, pending.gameId),
              eq(schema.creditHolds.userId, pending.userId),
            ),
          )
      : Promise.resolve([]),
  ]);

  const matchedAudioHold = expectedAudioPattern
    ? audioHolds.find((hold) => expectedAudioPattern.test(hold.idempotencyKey))
    : undefined;
  const acceptedVisualReqs = visualReqs.filter((row) => row.receipt.accepted && row.receipt.jobId);
  // Only recover when at least one durable visual job or exact-selection audio hold was admitted;
  // rejected-only rows or unrelated audio selections must not be promoted into an accepted receipt.
  if (acceptedVisualReqs.length === 0 && !matchedAudioHold) {
    return null;
  }

  const queuedVisualCount = acceptedVisualReqs.length;
  const plannedVisualCount = pending.willQueueVisuals ? pending.targetSceneRequestIds.length : 0;
  const skippedVisualCount = Math.max(0, plannedVisualCount - queuedVisualCount);
  const audioTrackId = pending.willQueueAudio ? (matchedAudioHold?.targetId ?? null) : null;
  const queuedAudioClipCount =
    audioTrackId !== null ? Math.max(0, pending.expectedAudioClipCount ?? 0) : 0;
  const audioInterrupted = pending.willQueueAudio && !matchedAudioHold;

  const recovered: Omit<EnqueueProductionUpgradeResponse, "ok" | "wallet"> = {
    gameId: pending.gameId,
    gameSlug: pending.gameSlug,
    queuedVisualCount,
    skippedVisualCount,
    queuedAudioClipCount,
    audioTrackId,
    ...(audioInterrupted
      ? {
          audioError: {
            code: "interrupted",
            message:
              "Voice audio did not finish queueing before interruption. Retry to add voice audio.",
          },
        }
      : {}),
  };

  // Atomically verify lease ownership, ensure we never overwrite an already-accepted receipt,
  // and finalize the recovered accepted receipt + completion markers together.
  const nowIso = new Date().toISOString();
  const rKey = receiptKey(pending.gameId, pending.userId, pending.requestId);
  return db.transaction(async (tx) => {
    await assertLeaseOwnedInTx(tx, leaseFence);

    const [existingRow] = await tx
      .select({ value: schema.appSettings.value })
      .from(schema.appSettings)
      .where(eq(schema.appSettings.key, rKey))
      .for("update");
    const existingParsed = safeParseJson<StoredUpgradeReceipt>(existingRow?.value);
    if (existingParsed && existingParsed.status === "accepted") {
      return existingParsed.response;
    }

    await upsertAppSetting(tx, rKey, {
      status: "accepted",
      gameId: pending.gameId,
      gameSlug: pending.gameSlug,
      userId: pending.userId,
      requestId: pending.requestId,
      fingerprint: pending.fingerprint,
      response: recovered,
      createdAt: pending.createdAt,
    } satisfies StoredUpgradeReceipt);

    if (pending.willQueueVisuals && queuedVisualCount > 0 && (pending.totalCatalogScenes ?? 0) > 0) {
      await upsertAppSetting(tx, visualTargetKey(pending.gameId), {
        expectedScenes: pending.totalCatalogScenes,
        updatedAt: nowIso,
      } satisfies StoredVisualTargetMarker);
    }

    if (pending.willQueueAudio && audioTrackId && !audioInterrupted) {
      await upsertAppSetting(tx, fullAudioKey(pending.gameId), {
        trackId: audioTrackId,
        updatedAt: nowIso,
      } satisfies StoredFullAudioMarker);
    }

    await syncUserProductionTasksBestEffort(tx, pending.userId);
    return recovered;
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
 * Matches `planStudioMedia`'s audience, publication revision, latest-version, and
 * unresolved-attention rules so `✨` triggers agree with exact upgrade eligibility.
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
    // Match classifySceneStatus & publishedWerewolfScenes: all viewer-visible scenes
    // (including Werewolf pack & hunt scenes gated by Omniscient mode) require an
    // `audience = 'public'` publication with latestVersion <= publicPubVersion.
    db
      .select({
        gameId: schema.visualScenes.gameId,
        originalStatus: schema.visualScenes.status,
        gameKind: schema.games.gameKind,
        publicPubVersion: sql<number | null>`(
          SELECT vmv.version
          FROM visual_media_publications vmp
          INNER JOIN visual_media_versions vmv ON vmv.id = vmp.version_id
          WHERE vmp.game_id = "visual_scenes"."game_id"
            AND vmp.scene_id = "visual_scenes"."id"
            AND vmp.audience = 'public'
          ORDER BY vmp.revision DESC, vmp.id DESC
          LIMIT 1
        )`,
        latestVersion: sql<number | null>`(
          SELECT MAX(vmv.version)
          FROM visual_media_versions vmv
          WHERE vmv.game_id = "visual_scenes"."game_id"
            AND vmv.scene_id = "visual_scenes"."id"
        )`,
        hasActiveJob: sql<boolean>`EXISTS (
          SELECT 1
          FROM visual_repair_jobs vrj
          WHERE vrj.game_id = "visual_scenes"."game_id"
            AND vrj.scene_id = "visual_scenes"."id"
            AND vrj.status IN ('queued', 'rendering', 'verifying')
        )`,
        latestJobStatus: sql<string | null>`(
          SELECT vrj.status
          FROM visual_repair_jobs vrj
          WHERE vrj.game_id = "visual_scenes"."game_id"
            AND vrj.scene_id = "visual_scenes"."id"
          ORDER BY vrj.version DESC, vrj.created_at DESC
          LIMIT 1
        )`,
      })
      .from(schema.visualScenes)
      .innerJoin(schema.games, eq(schema.games.id, schema.visualScenes.gameId))
      .where(inArray(schema.visualScenes.gameId, uniqueIds)),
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
  const scenesByGame = new Map<string, { totalScenes: number; effectiveReadyScenes: number }>();
  for (const row of sceneRows) {
    const entry = scenesByGame.get(row.gameId) ?? { totalScenes: 0, effectiveReadyScenes: 0 };
    entry.totalScenes += 1;
    const latestVersion = row.latestVersion ?? 0;
    const attention =
      row.latestJobStatus === "failed" || row.latestJobStatus === "needs_reconciliation";
    let sceneReady = false;
    if (!row.hasActiveJob && !attention) {
      if (row.gameKind === "werewolf") {
        sceneReady = row.publicPubVersion !== null && latestVersion <= row.publicPubVersion;
      } else {
        // Match classifySceneStatus for Influence: if no public publication exists yet,
        // an available original scene (`status === 'ready'`) counts as ready even if an
        // unpublished replacement version exists; once published, latestVersion <= pubVersion.
        sceneReady =
          (row.publicPubVersion !== null && latestVersion <= row.publicPubVersion) ||
          (row.publicPubVersion === null && row.originalStatus === "ready");
      }
    }
    if (sceneReady) entry.effectiveReadyScenes += 1;
    scenesByGame.set(row.gameId, entry);
  }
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
    imageModel: DEFAULT_VISUAL_IMAGE_MODEL,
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
  const billableVisualScenes = [
    ...plan.visuals.missingScenes,
    ...plan.visuals.staleScenes,
  ];
  const effectiveVisualQuote =
    billableVisualScenes.length > 0
      ? combineCreditQuotes(billableVisualScenes.map((scene) => scene.quote))
      : estimateVisualSceneQuote({ sceneCount: 0 });
  const visualFixedMillicredits = visualsAlreadyComplete
    ? 0
    : billableVisualScenes.reduce(
        (sum, scene) =>
          sum +
          computeFixedPlayerUpgradeCredits(scene.quote.minMillicredits) *
            MILLICREDITS_PER_CREDIT,
        0,
      );
  const visualCredits = millicreditsToWholeCreditsCeil(visualFixedMillicredits);

  const audioTrackStatus = normalizeAudioTrackStatus(
    plan.audio.activeTrackStatus ?? activeState.activeAudioTrackStatus,
  );
  const audioInProgress = audioTrackStatus === "queued" || audioTrackStatus === "running";
  const unvoicedCount = plan.audio.unvoicedMomentIds.length;
  const voicedCount = plan.audio.voicedMomentIds.length;
  let audioReadyClips = voicedCount;
  let audioTotalClips = voicedCount + unvoicedCount;
  if (plan.audio.activeTrackId) {
    const [clipCounts] = await db
      .select({
        totalClips: sql<number>`count(*)::int`,
        readyClips: sql<number>`count(*) FILTER (WHERE ${schema.gameAudioClips.status} = 'ready' OR ${schema.gameAudioClips.activeVersionId} IS NOT NULL)::int`,
      })
      .from(schema.gameAudioClips)
      .where(eq(schema.gameAudioClips.trackId, plan.audio.activeTrackId));
    if ((clipCounts?.totalClips ?? 0) > 0) {
      audioReadyClips = clipCounts?.readyClips ?? 0;
      audioTotalClips = clipCounts?.totalClips ?? 0;
    }
  }
  const audioAlreadyComplete = !audioInProgress && unvoicedCount === 0;
  const audioFixedMillicredits = audioAlreadyComplete
    ? 0
    : computeFixedAudioUpgradeMillicredits(plan.audio.quote.minMillicredits);
  const audioCredits = millicreditsToWholeCreditsCeil(audioFixedMillicredits);

  const combinedCredits = visualCredits + audioCredits;

  return {
    gameId: game.id,
    gameSlug: game.slug,
    gameKind: game.gameKind,
    gameTitle: episodes.get(game.id)?.title ?? game.slug,
    planHash: computeUpgradePlanHash(userId, operatorExempt, plan.planHash),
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
      maxHoldMillicredits: visualFixedMillicredits,
    },
    audio: {
      totalMoments: voicedCount + unvoicedCount,
      voicedMoments: voicedCount,
      unvoicedMoments: unvoicedCount,
      readyClips: audioReadyClips,
      totalClips: audioTotalClips,
      activeTrackId: plan.audio.activeTrackId,
      activeTrackStatus: audioTrackStatus,
      alreadyComplete: audioAlreadyComplete,
      inProgress: audioInProgress,
      credits: audioCredits,
      estimatedMillicredits: plan.audio.quote.minMillicredits,
      maxHoldMillicredits: audioFixedMillicredits,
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
 * renewable, per-unit ownership-fenced cross-process per-game Postgres mutex
 * and two-phase durable request receipts.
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

  const handleExistingReceipt = async (
    existing: StoredUpgradeReceipt,
    leaseFence: { key: string; token: string },
  ): Promise<EnqueueProductionUpgradeResponse | null> => {
    if (existing.fingerprint !== fingerprint) {
      throw new ProductionUpgradeError(
        "Request ID was already used with different upgrade options.",
        409,
        "request_conflict",
      );
    }
    if (existing.status === "accepted") {
      const wallet = await readHouseCreditWallet(db, userId, { ledgerLimit: 0 });
      return {
        ok: true,
        ...existing.response,
        wallet: {
          totalCredits: wallet.totalCredits,
          monthlyBalance: wallet.monthlyBalance,
          purchasedGrant: wallet.purchasedGrant,
        },
      };
    }
    const recovered = await tryRecoverPendingReceipt(db, existing, leaseFence);
    if (recovered) {
      const wallet = await readHouseCreditWallet(db, userId, { ledgerLimit: 0 });
      return {
        ok: true,
        ...recovered,
        wallet: {
          totalCredits: wallet.totalCredits,
          monthlyBalance: wallet.monthlyBalance,
          purchasedGrant: wallet.purchasedGrant,
        },
      };
    }
    return null;
  };

  // Fast-path replay BEFORE acquiring the lock is strictly limited to already-accepted
  // receipts; pending receipts are only recovered under exclusive per-game lock ownership.
  const preLockReceipt = await readUpgradeReceipt(db, game.id, userId, requestId);
  if (preLockReceipt) {
    if (preLockReceipt.fingerprint !== fingerprint) {
      throw new ProductionUpgradeError(
        "Request ID was already used with different upgrade options.",
        409,
        "request_conflict",
      );
    }
    if (preLockReceipt.status === "accepted") {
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

  const assertLeaseOwned = async (): Promise<void> => {
    if (leaseLost || !(await renewGameProductionLock(db, game.id, lockToken))) {
      leaseLost = true;
      throw new ProductionUpgradeError(
        "Production lock expired during dispatch. Refresh to review live state and try again.",
        409,
        "already_in_progress",
      );
    }
  };

  const leaseFence = { key: lockKeyForGame(game.id), token: lockToken };

  try {
    // Re-check exact idempotent receipt inside the lock in case a sibling request finished just before us.
    const lockedReceipt = await readUpgradeReceipt(db, game.id, userId, requestId);
    if (lockedReceipt) {
      const replayed = await handleExistingReceipt(lockedReceipt, leaseFence);
      if (replayed) return replayed;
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

    // Verify the user- and exemption-bound planHash against live state before dispatching.
    const freshFullPlan = await planStudioMedia(db, game.id, {
      momentIds,
      audience,
      thinking: true,
      visuals: true,
      audio: true,
      imageModel: DEFAULT_VISUAL_IMAGE_MODEL,
      autoPublishVerified: true,
    });
    const expectedUpgradePlanHash = computeUpgradePlanHash(
      userId,
      isProducer,
      freshFullPlan.planHash,
    );
    if (expectedUpgradePlanHash !== planHash) {
      throw new ProductionUpgradeError(
        "Media state, account, or pricing changed while the window was open. Review the updated quote and try again.",
        409,
        "stale_plan",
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
            imageModel: DEFAULT_VISUAL_IMAGE_MODEL,
            autoPublishVerified: true,
          });

    // Reject if the requested medium's selection drifted between freshFullPlan and targetPlan
    // so pending-receipt recovery metadata and enqueueStudioMedia always bind to the exact same selection.
    const fullVisualKeys = input.includeVisuals
      ? [...freshFullPlan.visuals.missingScenes, ...freshFullPlan.visuals.staleScenes].map(
          (scene) => scene.key,
        )
      : [];
    const targetVisualScenes = input.includeVisuals
      ? [...targetPlan.visuals.missingScenes, ...targetPlan.visuals.staleScenes]
      : [];
    const targetVisualKeys = targetVisualScenes.map((scene) => scene.key);
    const visualSelectionDrifted =
      input.includeVisuals &&
      (fullVisualKeys.length !== targetVisualKeys.length ||
        fullVisualKeys.some((key, idx) => key !== targetVisualKeys[idx]));
    const fullAudioMomentIds = input.includeAudio ? freshFullPlan.audio.unvoicedMomentIds : [];
    const targetAudioMomentIds = input.includeAudio ? targetPlan.audio.unvoicedMomentIds : [];
    const audioSelectionDrifted =
      input.includeAudio &&
      (fullAudioMomentIds.length !== targetAudioMomentIds.length ||
        fullAudioMomentIds.some((id, idx) => id !== targetAudioMomentIds[idx]));
    if (visualSelectionDrifted || audioSelectionDrifted) {
      throw new ProductionUpgradeError(
        "Media state changed while preparing this upgrade. Review the updated quote and try again.",
        409,
        "stale_plan",
      );
    }

    const willQueueVisuals = targetVisualScenes.length > 0;
    const willQueueAudio = input.includeAudio && targetAudioMomentIds.length > 0;
    if (!willQueueVisuals && !willQueueAudio) {
      throw new ProductionUpgradeError(
        "The selected media is already produced for this game.",
        409,
        "already_complete",
      );
    }

    // Fencing check + persist durable pending receipt BEFORE any paid job admission so
    // an interruption mid-dispatch or before receipt finalization still replays cleanly.
    const totalCatalogScenes =
      freshFullPlan.visuals.missingScenes.length +
      freshFullPlan.visuals.staleScenes.length +
      freshFullPlan.visuals.activeScenes.length +
      freshFullPlan.visuals.readyScenes.length;
    const expectedAudioClipCount = willQueueAudio ? targetAudioMomentIds.length : 0;

    // Preflight sparse audio BEFORE writing the durable pending receipt so a reused requestId
    // from an earlier partial Studio operation fails closed immediately and recovery binds to
    // the exact selection-hashed audio hold identity.
    let expectedAudioHoldSuffix: string | null = null;
    if (willQueueAudio) {
      try {
        const audioPreflight = await preflightSparseAudioGenerate(db, game.id, userId, {
          requestId,
          coverage: "partial",
          momentIds: targetAudioMomentIds,
          audience,
          thinking: true,
          geminiDeliveryMode: "standard",
          allowResetInterruptedClips: true,
        });
        expectedAudioHoldSuffix = audioPreflight.expectedHoldSuffix;
      } catch (error) {
        if (error instanceof AudioTrackConflict) {
          throw new ProductionUpgradeError(error.message, 409, "already_in_progress");
        }
        if (error instanceof StudioInputError) {
          throw new ProductionUpgradeError(error.message, 400, "invalid_request");
        }
        throw error;
      }
    }

    // Transactionally verify lease ownership and persist durable pending receipt BEFORE any paid
    // admission, refusing to downgrade an already-accepted receipt back to pending.
    await assertLeaseOwned();
    const pendingCreatedAt = new Date().toISOString();
    const rKey = receiptKey(game.id, userId, requestId);
    const alreadyAcceptedResponse = await db.transaction(async (tx) => {
      await assertLeaseOwnedInTx(tx, leaseFence);
      const [existingRow] = await tx
        .select({ value: schema.appSettings.value })
        .from(schema.appSettings)
        .where(eq(schema.appSettings.key, rKey))
        .for("update");
      const existingParsed = safeParseJson<StoredUpgradeReceipt>(existingRow?.value);
      if (existingParsed) {
        if (existingParsed.fingerprint !== fingerprint) {
          throw new ProductionUpgradeError(
            "Request ID was already used with different upgrade options.",
            409,
            "request_conflict",
          );
        }
        if (existingParsed.status === "accepted") {
          return existingParsed.response;
        }
      }
      await upsertAppSetting(tx, rKey, {
        status: "pending",
        gameId: game.id,
        gameSlug: game.slug,
        userId,
        requestId,
        fingerprint,
        includeVisuals: input.includeVisuals,
        includeAudio: input.includeAudio,
        willQueueVisuals,
        willQueueAudio,
        totalCatalogScenes,
        expectedAudioClipCount,
        expectedAudioHoldSuffix,
        targetSceneRequestIds: targetVisualScenes.map(
          (scene) => `${requestId}:${scene.key.slice(0, 32)}`,
        ),
        createdAt: pendingCreatedAt,
      } satisfies StoredUpgradeReceipt);
      return null;
    });
    if (alreadyAcceptedResponse) {
      const wallet = await readHouseCreditWallet(db, userId, { ledgerLimit: 0 });
      return {
        ok: true,
        ...alreadyAcceptedResponse,
        wallet: {
          totalCredits: wallet.totalCredits,
          monthlyBalance: wallet.monthlyBalance,
          purchasedGrant: wallet.purchasedGrant,
        },
      };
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
          imageModel: DEFAULT_VISUAL_IMAGE_MODEL,
          includeStaleVisuals: input.includeVisuals,
          autoPublishVerified: true,
        },
        {
          isProducer,
          bypassCreditEnforcement: isProducer,
          forceCreditEnforcement: !isProducer,
          fixedPrice: !isProducer,
          allowResetInterruptedClips: true,
          onBeforeUnitDispatch: assertLeaseOwned,
          leaseFence,
        },
      );
    } catch (error) {
      if (error instanceof ProductionUpgradeError) {
        throw error;
      }
      if (error instanceof VisualLeaseLostError) {
        throw new ProductionUpgradeError(error.message, 409, "already_in_progress");
      }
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

    const responseBody: Omit<EnqueueProductionUpgradeResponse, "ok" | "wallet"> = {
      gameId: game.id,
      gameSlug: game.slug,
      queuedVisualCount: enqueued.queuedVisualJobs.length,
      skippedVisualCount: enqueued.skippedVisualScenes.length,
      queuedAudioClipCount: enqueued.audioQueuedClipCount,
      audioTrackId: willQueueAudio ? enqueued.audioTrackId : null,
      ...(enqueued.audioError
        ? {
            audioError: {
              code: enqueued.audioError.code,
              message: enqueued.audioError.message,
            },
          }
        : {}),
    };

    // Atomically verify lease ownership and finalize accepted receipt + completion markers together.
    const finalizedAtIso = new Date().toISOString();
    await db.transaction(async (tx) => {
      await assertLeaseOwnedInTx(tx, leaseFence);
      await upsertAppSetting(tx, rKey, {
        status: "accepted",
        gameId: game.id,
        gameSlug: game.slug,
        userId,
        requestId,
        fingerprint,
        response: responseBody,
        createdAt: pendingCreatedAt,
      } satisfies StoredUpgradeReceipt);

      if (willQueueVisuals && totalCatalogScenes > 0) {
        await upsertAppSetting(tx, visualTargetKey(game.id), {
          expectedScenes: totalCatalogScenes,
          updatedAt: finalizedAtIso,
        } satisfies StoredVisualTargetMarker);
      }

      if (willQueueAudio && enqueued.audioTrackId && !enqueued.audioError) {
        await upsertAppSetting(tx, fullAudioKey(game.id), {
          trackId: enqueued.audioTrackId,
          updatedAt: finalizedAtIso,
        } satisfies StoredFullAudioMarker);
      }
      await syncUserProductionTasksBestEffort(tx, userId);
    });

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
  non_refunded_failed: number;
  min_terminal_created_at: string | null;
  max_terminal_created_at: string | null;
  updated_at: string;
}

export interface UserProductionTaskCacheEntry {
  task: UserProductionTaskItem;
  /** Non-null when this non-active task can be dropped cleanly at read time with 0 DB queries. */
  simpleDropAtMs: number | null;
  /** Non-null when partial modality expiry requires a single DB revalidation at/after this time. */
  revalidateAtMs: number | null;
}

export interface UserProductionTasksCachedState {
  entries: UserProductionTaskCacheEntry[];
  activeCount: number;
  hasOverflow: boolean;
}

export function projectUserProductionTasksAtTime(
  cached: UserProductionTasksCachedState,
  nowMs = Date.now(),
): { hit: true; response: UserProductionTasksResponse } | { hit: false } {
  let droppedAny = false;
  const tasks: UserProductionTaskItem[] = [];
  for (const entry of cached.entries) {
    // Authoritative SQL includes rows with created_at/updated_at >= cutoff, so
    // an entry remains valid inclusively at `nowMs === expiry` and only drops
    // or revalidates strictly after (`nowMs > expiry`).
    if (entry.revalidateAtMs !== null && nowMs > entry.revalidateAtMs) {
      return { hit: false };
    }
    if (entry.simpleDropAtMs !== null && nowMs > entry.simpleDropAtMs) {
      droppedAny = true;
      continue;
    }
    tasks.push(entry.task);
  }
  if (droppedAny && cached.hasOverflow) {
    return { hit: false };
  }
  return {
    hit: true,
    response: {
      tasks,
      activeCount: cached.activeCount,
    },
  };
}

interface AudioTaskRow {
  game_id: string;
  status: "queued" | "running" | "ready" | "failed";
  ready_clips: number;
  total_clips: number;
  hold_state: string | null;
  hold_key: string | null;
  updated_at: string | Date;
  game_slug: string;
  game_kind: string;
  game_config: string;
  game_status: string;
  season_id: string | null;
}

/**
 * Zero-S3 SQL-aggregated read of the signed-in user's active and recent (7-day)
 * post-game production upgrade tasks.
 * - Visuals: deduplicated per `(game_id, scene_id)` in SQL before limiting.
 * - Audio: attributed relationally via the latest `credit_holds` row per `audio_track`
 *   (falling back to `created_by_id` when no hold exists), eliminating list truncation
 *   and concurrent-upsert races.
 * - Excludes hidden and invalid-visibility games while preserving valid unlisted games.
 */
export async function loadUserProductionTasksWithMeta(
  db: DrizzleDB,
  userId: string,
  nowMs = Date.now(),
): Promise<UserProductionTasksCachedState> {
  const cutoffDate = new Date(nowMs - PRODUCTION_TASKS_RECENT_WINDOW_MS);
  const cutoffIso = cutoffDate.toISOString();

  const [visualAggResult, audioAggResult] = await Promise.all([
    db.execute(sql`
      WITH latest_scene_jobs AS (
        SELECT DISTINCT ON (vrj.game_id, COALESCE(vrj.scene_id, vrj.id))
          vrj.id AS job_id,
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
      ),
      latest_visual_hold AS (
        SELECT DISTINCT ON (ch.target_id)
          ch.target_id,
          ch.state,
          ch.idempotency_key
        FROM credit_holds ch
        WHERE ch.operation_kind = 'visual_scene'
        ORDER BY ch.target_id, ch.created_at DESC, ch.id DESC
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
        COUNT(*) FILTER (
          WHERE lsj.status IN ('failed', 'needs_reconciliation')
            AND (
              lvh.state IS DISTINCT FROM 'released'
              OR COALESCE(lvh.idempotency_key, '') NOT LIKE 'fixed:%'
            )
        )::int AS non_refunded_failed,
        MIN(lsj.created_at) FILTER (WHERE lsj.status NOT IN ('queued', 'rendering', 'verifying')) AS min_terminal_created_at,
        MAX(lsj.created_at) FILTER (WHERE lsj.status NOT IN ('queued', 'rendering', 'verifying')) AS max_terminal_created_at,
        MAX(lsj.event_at) AS updated_at
      FROM latest_scene_jobs lsj
      INNER JOIN games g ON g.id = lsj.game_id
      LEFT JOIN latest_visual_hold lvh ON lvh.target_id = lsj.job_id
      WHERE lsj.status IN ('queued', 'rendering', 'verifying')
         OR lsj.created_at >= ${cutoffIso}
      GROUP BY lsj.game_id, g.slug, g.game_kind, g.config, g.status, g.season_id
    `),
    db.execute(sql`
      WITH latest_audio_hold AS (
        SELECT DISTINCT ON (ch.target_id)
          ch.target_id,
          ch.user_id,
          ch.state,
          ch.idempotency_key
        FROM credit_holds ch
        WHERE ch.operation_kind = 'audio_track'
        ORDER BY ch.target_id, ch.created_at DESC, ch.id DESC
      )
      SELECT DISTINCT ON (gat.game_id)
        gat.game_id,
        gat.status,
        (
          SELECT COUNT(*) FILTER (WHERE gac.status = 'ready' OR gac.active_version_id IS NOT NULL)::int
          FROM game_audio_clips gac
          WHERE gac.track_id = gat.id
        ) AS ready_clips,
        (
          SELECT COUNT(*)::int
          FROM game_audio_clips gac
          WHERE gac.track_id = gat.id
        ) AS total_clips,
        lah.state AS hold_state,
        lah.idempotency_key AS hold_key,
        gat.updated_at,
        g.slug AS game_slug,
        g.game_kind,
        g.config AS game_config,
        g.status AS game_status,
        g.season_id
      FROM game_audio_tracks gat
      INNER JOIN games g ON g.id = gat.game_id
      LEFT JOIN latest_audio_hold lah ON lah.target_id = gat.id::text
      WHERE COALESCE(lah.user_id, gat.created_by_id) = ${userId}
        AND g.game_kind IN ('influence', 'werewolf')
        AND g.hidden_at IS NULL
        AND (
          gat.status IN ('queued', 'running')
          OR gat.updated_at >= ${cutoffIso}::timestamptz
        )
      ORDER BY gat.game_id, gat.updated_at DESC, gat.created_at DESC
    `),
  ]);

  type Bucket = {
    gameId: string;
    gameSlug: string;
    gameKind: "influence" | "werewolf";
    gameConfig: string;
    gameStatus: string;
    seasonId: string | null;
    reconciling: boolean;
    visualFailedAllRefunded: boolean;
    audioFailedRefunded: boolean;
    visuals: { total: number; ready: number; active: number; failed: number } | null;
    audio: { status: "queued" | "running" | "ready" | "failed"; readyClips: number; totalClips: number } | null;
    visualMinTerminalMs: number | null;
    visualMaxTerminalMs: number | null;
    audioTerminalMs: number | null;
    updatedAt: string;
  };

  const buckets = new Map<string, Bucket>();

  const visualAggRows = Array.from(visualAggResult) as unknown as VisualTaskAggregateRow[];
  for (const row of visualAggRows) {
    if (row.game_kind !== "influence" && row.game_kind !== "werewolf") continue;
    if (!isViewerGame({ id: row.game_id, hiddenAt: null, config: row.game_config, gameKind: row.game_kind })) {
      continue;
    }
    const failedCount = Number(row.failed);
    const nonRefundedFailed = Number(row.non_refunded_failed ?? 0);
    const minTerminalMs = row.min_terminal_created_at ? Date.parse(row.min_terminal_created_at) : Number.NaN;
    const maxTerminalMs = row.max_terminal_created_at ? Date.parse(row.max_terminal_created_at) : Number.NaN;
    buckets.set(row.game_id, {
      gameId: row.game_id,
      gameSlug: row.game_slug,
      gameKind: row.game_kind,
      gameConfig: row.game_config,
      gameStatus: row.game_status,
      seasonId: row.season_id,
      reconciling: Number(row.reconciling) > 0,
      visualFailedAllRefunded: failedCount === 0 || nonRefundedFailed === 0,
      audioFailedRefunded: true,
      visuals: {
        total: Number(row.total),
        ready: Number(row.ready),
        active: Number(row.active),
        failed: failedCount,
      },
      audio: null,
      visualMinTerminalMs: Number.isFinite(minTerminalMs) ? minTerminalMs : null,
      visualMaxTerminalMs: Number.isFinite(maxTerminalMs) ? maxTerminalMs : null,
      audioTerminalMs: null,
      updatedAt: String(row.updated_at),
    });
  }

  const audioRows = Array.from(audioAggResult) as unknown as AudioTaskRow[];
  for (const row of audioRows) {
    if (row.game_kind !== "influence" && row.game_kind !== "werewolf") continue;
    if (!isViewerGame({ id: row.game_id, hiddenAt: null, config: row.game_config, gameKind: row.game_kind })) {
      continue;
    }
    const rowTime =
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : new Date(row.updated_at).toISOString();
    const rowTimeMs = Date.parse(rowTime);
    const audioProgress = {
      status: row.status,
      readyClips: Number(row.ready_clips ?? 0),
      totalClips: Number(row.total_clips ?? 0),
    };
    const audioFailedRefunded =
      row.status !== "failed"
      || (row.hold_state === "released" && (row.hold_key ?? "").startsWith("fixed:"));
    const isAudioTerminal = row.status !== "queued" && row.status !== "running";
    const audioTerminalMs = isAudioTerminal && Number.isFinite(rowTimeMs) ? rowTimeMs : null;
    let bucket = buckets.get(row.game_id);
    if (!bucket) {
      bucket = {
        gameId: row.game_id,
        gameSlug: row.game_slug,
        gameKind: row.game_kind,
        gameConfig: row.game_config,
        gameStatus: row.game_status,
        seasonId: row.season_id,
        reconciling: false,
        visualFailedAllRefunded: true,
        audioFailedRefunded,
        visuals: null,
        audio: audioProgress,
        visualMinTerminalMs: null,
        visualMaxTerminalMs: null,
        audioTerminalMs,
        updatedAt: rowTime,
      };
      buckets.set(row.game_id, bucket);
    } else if (!bucket.audio) {
      bucket.audio = audioProgress;
      bucket.audioFailedRefunded = audioFailedRefunded;
      bucket.audioTerminalMs = audioTerminalMs;
    }
    if (rowTime > bucket.updatedAt) bucket.updatedAt = rowTime;
  }

  if (buckets.size === 0) {
    return { entries: [], activeCount: 0, hasOverflow: false };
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

  const hasOverflow = allSortedBuckets.length > MAX_USER_PRODUCTION_TASK_GAMES;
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

  const entries: UserProductionTaskCacheEntry[] = displayedBuckets.map((bucket) => {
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
    const refundedAutomatically =
      status === "failed"
      && !bucket.reconciling
      && bucket.visualFailedAllRefunded
      && bucket.audioFailedRefunded;

    const terminalTimestamps: number[] = [];
    if (bucket.visualMinTerminalMs !== null) terminalTimestamps.push(bucket.visualMinTerminalMs);
    if (bucket.visualMaxTerminalMs !== null) terminalTimestamps.push(bucket.visualMaxTerminalMs);
    if (bucket.audioTerminalMs !== null) terminalTimestamps.push(bucket.audioTerminalMs);

    let simpleDropAtMs: number | null = null;
    let revalidateAtMs: number | null = null;
    if (!isActive) {
      if (bucket.visuals && !bucket.audio && bucket.visualMinTerminalMs !== null) {
        if (bucket.visualMinTerminalMs === bucket.visualMaxTerminalMs) {
          simpleDropAtMs = bucket.visualMinTerminalMs + PRODUCTION_TASKS_RECENT_WINDOW_MS;
        } else {
          revalidateAtMs = bucket.visualMinTerminalMs + PRODUCTION_TASKS_RECENT_WINDOW_MS;
        }
      } else if (bucket.audio && !bucket.visuals && bucket.audioTerminalMs !== null) {
        simpleDropAtMs = bucket.audioTerminalMs + PRODUCTION_TASKS_RECENT_WINDOW_MS;
      } else if (terminalTimestamps.length > 0) {
        revalidateAtMs = Math.min(...terminalTimestamps) + PRODUCTION_TASKS_RECENT_WINDOW_MS;
      }
    } else if (terminalTimestamps.length > 0) {
      revalidateAtMs = Math.min(...terminalTimestamps) + PRODUCTION_TASKS_RECENT_WINDOW_MS;
    }

    return {
      task: {
        gameId: bucket.gameId,
        gameSlug: bucket.gameSlug,
        gameKind: bucket.gameKind,
        gameTitle: episodes.get(bucket.gameId)?.title ?? bucket.gameSlug,
        status,
        reconciling: bucket.reconciling,
        ...(refundedAutomatically ? { refundedAutomatically: true } : {}),
        visuals: bucket.visuals,
        audio: bucket.audio,
        updatedAt: bucket.updatedAt,
      },
      simpleDropAtMs,
      revalidateAtMs,
    };
  });

  return {
    entries,
    activeCount: totalActiveCount,
    hasOverflow,
  };
}

export async function readUserProductionTasks(
  db: DrizzleDB,
  userId: string,
): Promise<UserProductionTasksResponse> {
  const cached = await loadUserProductionTasksWithMeta(db, userId);
  return {
    tasks: cached.entries.map((entry) => entry.task),
    activeCount: cached.activeCount,
  };
}
