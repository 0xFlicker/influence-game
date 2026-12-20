import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { isActiveRenderJobState } from "@influence/engine/render-job";
import {
  isActiveStudioTaskStatus,
  isStudioTaskKind,
  mapRenderJobStateToStudioTaskStatus,
  type StudioStalePins,
  type StudioTaskItem,
  type StudioTaskKind,
  type StudioTaskQueueResponse,
  type StudioTaskQueueSummary,
  type StudioTaskStatus,
} from "@influence/engine/production-studio-contracts";
import { VISUAL_ROOMS, type VisualRoomId } from "@influence/engine/visual-mode";
import { schema, type DrizzleDB } from "../db/index.js";
import { operatorInspectionGameFilter, ordinaryGameFilter } from "./game-visibility.js";
import { sha256StableJson } from "./stable-hash.js";

export class ProductionTasksInputError extends Error {}

export type ProductionTasksStatusFilter = "active" | "failed" | "all";

export interface ProductionTasksQuery {
  gameId?: string;
  status: ProductionTasksStatusFilter;
  kinds?: readonly StudioTaskKind[];
  limit: number;
  visualPublishedCutoff?: string;
  audioUpdatedCutoff?: string;
}

const ALLOWED_QUERY_KEYS = new Set([
  "gameId",
  "status",
  "kind",
  "limit",
  "visualPublishedCutoff",
  "audioUpdatedCutoff",
]);

function parseIsoCutoff(value: string | undefined, label: string): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (value.length > 64 || !Number.isFinite(Date.parse(value))) {
    throw new ProductionTasksInputError(`Invalid ${label}`);
  }
  return new Date(value).toISOString();
}

export function parseProductionTasksQuery(raw: Record<string, string>): ProductionTasksQuery {
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_QUERY_KEYS.has(key)) {
      throw new ProductionTasksInputError(`Unsupported tasks query parameter: ${key}`);
    }
  }

  let gameId: string | undefined;
  if (raw.gameId !== undefined && raw.gameId !== "") {
    if (raw.gameId.length > 200 || /[\u0000-\u001f]/.test(raw.gameId)) {
      throw new ProductionTasksInputError("Invalid gameId filter");
    }
    gameId = raw.gameId;
  }

  const rawStatus = raw.status === undefined || raw.status === "" ? "all" : raw.status;
  if (rawStatus !== "active" && rawStatus !== "failed" && rawStatus !== "all") {
    throw new ProductionTasksInputError("Invalid status filter; expected active, failed, or all");
  }

  let kinds: StudioTaskKind[] | undefined;
  if (raw.kind !== undefined && raw.kind !== "") {
    const parts = raw.kind.split(",").map(part => part.trim()).filter(Boolean);
    if (parts.length === 0 || parts.length > 16) {
      throw new ProductionTasksInputError("Invalid kind filter");
    }
    const unique = new Set<StudioTaskKind>();
    for (const part of parts) {
      if (!isStudioTaskKind(part)) {
        throw new ProductionTasksInputError(`Invalid task kind: ${part}`);
      }
      unique.add(part);
    }
    kinds = [...unique];
  }

  const limit = raw.limit === undefined || raw.limit === "" ? 50 : Number(raw.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new ProductionTasksInputError("Task limit must be an integer from 1 to 200");
  }

  return {
    ...(gameId !== undefined ? { gameId } : {}),
    status: rawStatus,
    ...(kinds !== undefined ? { kinds } : {}),
    limit,
    ...(raw.visualPublishedCutoff !== undefined && raw.visualPublishedCutoff !== ""
      ? { visualPublishedCutoff: parseIsoCutoff(raw.visualPublishedCutoff, "visualPublishedCutoff") }
      : {}),
    ...(raw.audioUpdatedCutoff !== undefined && raw.audioUpdatedCutoff !== ""
      ? { audioUpdatedCutoff: parseIsoCutoff(raw.audioUpdatedCutoff, "audioUpdatedCutoff") }
      : {}),
  };
}

function toIsoTimestamp(value: Date | string | null | undefined, fallbackIso: string): string {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : fallbackIso;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return fallbackIso;
}

function nonEmptyBounded(value: string | null | undefined, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function nonNegativeFinite(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function taskCostFields(
  costMicrousd: number | null | undefined,
  options: { unpriced?: boolean; billedMillicredits?: number | null } = {},
): Pick<StudioTaskItem, "costUsd" | "costMicrousd" | "billedMillicredits" | "unpriced"> {
  const settledBilled = options.billedMillicredits ?? null;
  if (typeof costMicrousd === "number" && Number.isSafeInteger(costMicrousd) && costMicrousd >= 0) {
    return {
      costUsd: costMicrousd / 1_000_000,
      costMicrousd,
      // Never fabricate settled billed credits from raw COGS; `hydrateTaskLedgerBilling`
      // populates settled `billedMillicredits` strictly from `credit_ledger_entries`.
      billedMillicredits: settledBilled,
      unpriced: options.unpriced === true,
    };
  }
  return {
    costUsd: null,
    costMicrousd: null,
    billedMillicredits: settledBilled,
    unpriced: options.unpriced === true,
  };
}

function taskLedgerLookup(task: StudioTaskItem): { targetId: string; operationKinds: readonly string[] } | null {
  switch (task.kind) {
    case "render_export":
      return task.target.jobId
        ? { targetId: task.target.jobId, operationKinds: ["render_export"] }
        : null;
    case "render_trailer":
      return task.target.jobId
        ? { targetId: task.target.jobId, operationKinds: ["render_trailer"] }
        : null;
    case "audio_track":
      return task.target.trackId
        ? { targetId: task.target.trackId, operationKinds: ["audio_track"] }
        : null;
    case "visual_scene":
      return task.target.jobId
        ? { targetId: task.target.jobId, operationKinds: ["visual_scene"] }
        : null;
    case "house_cut":
      return task.target.jobId
        ? { targetId: task.target.jobId, operationKinds: ["house_cut"] }
        : null;
    case "audio_clip_retake":
      return task.target.jobId
        ? { targetId: task.target.jobId, operationKinds: ["audio_clip_retake"] }
        : null;
    default:
      return null;
  }
}

async function hydrateTaskLedgerBilling(
  db: Pick<DrizzleDB, "select">,
  items: readonly StudioTaskItem[],
): Promise<StudioTaskItem[]> {
  const lookups = items.map(taskLedgerLookup);
  const targetIds = Array.from(
    new Set(lookups.flatMap(entry => (entry ? [entry.targetId] : []))),
  );
  if (targetIds.length === 0) return [...items];

  const ledger = schema.creditLedgerEntries;
  const rows = await db
    .select({
      operationKind: ledger.operationKind,
      targetId: ledger.targetId,
      settledBilled: sql<string>`COALESCE(SUM(GREATEST(${ledger.billedMillicredits}, 0)), 0)::bigint`,
      hasUnpriced: sql<boolean>`BOOL_OR(${ledger.unpriced})`,
    })
    .from(ledger)
    .where(
      and(
        inArray(ledger.targetId, targetIds),
        inArray(ledger.entryType, ["debit", "admin_telemetry"]),
      ),
    )
    .groupBy(ledger.operationKind, ledger.targetId);

  const byKey = new Map<string, { billedMillicredits: number; hasUnpriced: boolean }>();
  for (const row of rows) {
    if (!row.targetId) continue;
    const billed = Number(row.settledBilled);
    byKey.set(`${row.operationKind}:${row.targetId}`, {
      billedMillicredits: Number.isSafeInteger(billed) && billed >= 0 ? billed : 0,
      hasUnpriced: row.hasUnpriced === true,
    });
  }

  return items.map((task, idx) => {
    const lookup = lookups[idx];
    if (!lookup) return task;
    let found = false;
    let totalBilled = 0;
    let ledgerUnpriced = false;
    for (const opKind of lookup.operationKinds) {
      const entry = byKey.get(`${opKind}:${lookup.targetId}`);
      if (!entry) continue;
      found = true;
      totalBilled += entry.billedMillicredits;
      if (entry.hasUnpriced) ledgerUnpriced = true;
    }
    if (!found) {
      return { ...task, billedMillicredits: null };
    }
    return {
      ...task,
      billedMillicredits: totalBilled,
      unpriced: task.unpriced === true || ledgerUnpriced,
    };
  });
}

function matchesStatusFilter(status: StudioTaskStatus, filter: ProductionTasksStatusFilter): boolean {
  if (filter === "all") return true;
  if (filter === "active") return isActiveStudioTaskStatus(status);
  return status === "failed" || status === "needs_reconciliation";
}

function statusSortRank(status: StudioTaskStatus): number {
  if (isActiveStudioTaskStatus(status)) return 0;
  if (status === "failed" || status === "needs_reconciliation") return 1;
  return 2;
}

function addSummary(target: StudioTaskQueueSummary, delta: StudioTaskQueueSummary): void {
  target.active += delta.active;
  target.failed += delta.failed;
  target.needsReconciliation += delta.needsReconciliation;
  target.succeeded += delta.succeeded;
}

function emptySummary(): StudioTaskQueueSummary {
  return { active: 0, failed: 0, needsReconciliation: 0, succeeded: 0 };
}

function formatVisualSceneTaskLabel(input: {
  mode: "regenerate" | "harmonize" | "verify" | "continue" | "review" | "forms" | "live";
  version: number | null;
  gameKind: string;
  roomId: VisualRoomId | null;
  boundarySequence: number | null;
  planRoomName: string | null;
  planPurpose: string | null;
  planReplayHuddle: string | null;
  planFirstCastName: string | null;
  round: number | null;
}): string {
  if (input.mode === "forms") {
    return `Wolf Forms Repair v${input.version ?? 1}`;
  }
  let roomLabel: string;
  const explicitRoomName = nonEmptyBounded(input.planRoomName, 120);
  if (explicitRoomName) {
    roomLabel = explicitRoomName;
  } else if (input.planPurpose === "werewolf-village") {
    roomLabel = "Village round table";
  } else if (input.planPurpose === "werewolf-pack") {
    roomLabel = "Private pack cellar";
  } else if (input.planPurpose === "werewolf-hunt") {
    roomLabel = "Moonlit hunt";
  } else if (input.roomId === "diary") {
    const castName = nonEmptyBounded(input.planFirstCastName, 80);
    roomLabel = castName ? `Diary Room · ${castName}` : "Diary Room";
  } else if (input.roomId && input.roomId in VISUAL_ROOMS) {
    const baseName = VISUAL_ROOMS[input.roomId].name;
    roomLabel = input.planReplayHuddle ? `Alliance huddle · ${baseName}` : baseName;
  } else if (input.roomId) {
    roomLabel = input.roomId;
  } else {
    roomLabel = "Scene Repair";
  }

  const parts: string[] = [roomLabel];
  const validRound = typeof input.round === "number" && Number.isSafeInteger(input.round) && input.round > 0
    ? input.round
    : null;
  if (validRound !== null) {
    parts.push(input.gameKind === "werewolf" ? `Day ${validRound}` : `Round ${validRound}`);
  } else if (input.roomId !== "diary" && input.boundarySequence !== null && input.boundarySequence >= 0) {
    parts.push(`#${input.boundarySequence}`);
  }
  parts.push(input.version !== null ? `v${input.version}` : "Live");
  return nonEmptyBounded(parts.join(" · "), 300) ?? "Scene Repair";
}

export interface ProductionTasksAccessScope {
  includeOrdinary?: boolean;
  includePuzzler?: boolean;
}

/**
 * Pure indexed SQL task queue across all 7 Studio background-work tables.
 * NEVER reads `payloadColumn` S3 objects.
 */
export async function readProductionTasks(
  db: Pick<DrizzleDB, "select">,
  query: ProductionTasksQuery,
  scope: ProductionTasksAccessScope = {},
): Promise<StudioTaskQueueResponse> {
  const nowIso = new Date().toISOString();
  const games = schema.games;
  const episodes = schema.gameEpisodePresentations;
  const includeOrdinary = scope.includeOrdinary ?? true;
  const includePuzzler = scope.includePuzzler ?? false;
  if (!includeOrdinary && !includePuzzler) {
    return {
      tasks: [],
      summary: emptySummary(),
      stalePins: { visualsBehind: false, audioBehind: false },
      nextCursor: null,
    };
  }
  const gameScopeFilter = includeOrdinary && includePuzzler
    ? operatorInspectionGameFilter()
    : includePuzzler
      ? eq(games.gameKind, "puzzler")
      : ordinaryGameFilter();

  let resolvedGameId: string | undefined;
  if (query.gameId !== undefined) {
    const [matched] = await db
      .select({ id: games.id })
      .from(games)
      .where(and(gameScopeFilter, or(eq(games.id, query.gameId), eq(games.slug, query.gameId))))
      .limit(1);
    if (!matched) {
      return {
        tasks: [],
        summary: emptySummary(),
        stalePins: { visualsBehind: false, audioBehind: false },
        nextCursor: null,
      };
    }
    resolvedGameId = matched.id;
  }

  const kindSet = query.kinds ? new Set(query.kinds) : null;
  const wantsKind = (kind: StudioTaskKind) => kindSet === null || kindSet.has(kind);
  const fetchLimit = query.limit;

  const [
    renderResult,
    audioResult,
    visualResult,
    houseCutResult,
    episodeResult,
    trailerMediaResult,
    audioRetakeResult,
    stalePins,
  ] = await Promise.all([
    // 1. render_jobs (studio-export & trailer)
    (async (): Promise<{ items: StudioTaskItem[]; summary: StudioTaskQueueSummary }> => {
      const wantExport = wantsKind("render_export");
      const wantTrailer = wantsKind("render_trailer");
      if (!wantExport && !wantTrailer) return { items: [], summary: emptySummary() };

      const rj = schema.renderJobs;
      const workloads: Array<"studio-export" | "trailer"> = [
        ...(wantExport ? (["studio-export"] as const) : []),
        ...(wantTrailer && includeOrdinary ? (["trailer"] as const) : []),
      ];
      if (workloads.length === 0) return { items: [], summary: emptySummary() };
      const workloadScopeFilter = workloads.length === 1
        ? workloads[0] === "trailer"
          ? and(eq(rj.workload, "trailer"), ordinaryGameFilter())
          : and(eq(rj.workload, "studio-export"), gameScopeFilter)
        : or(
            and(eq(rj.workload, "studio-export"), gameScopeFilter),
            and(eq(rj.workload, "trailer"), ordinaryGameFilter()),
          )!;
      const baseWhere = and(
        workloadScopeFilter,
        resolvedGameId ? eq(rj.gameId, resolvedGameId) : undefined,
      );
      const activeExpr = sql`${rj.state} IN ('preparing','uploading_inputs','queued','rendering','uploading','verifying')`;
      const statusWhere = query.status === "all"
        ? undefined
        : query.status === "active"
          ? activeExpr
          : eq(rj.state, "failed");
      const rankExpr = sql<number>`CASE WHEN ${activeExpr} THEN 0 WHEN ${rj.state} = 'failed' THEN 1 ELSE 2 END`;

      const [rows, [counts]] = await Promise.all([
        db
          .select({
            id: rj.id,
            gameId: rj.gameId,
            workload: rj.workload,
            state: rj.state,
            progress: rj.progress,
            failure: rj.failure,
            costMicrousd: rj.costMicrousd,
            createdAt: rj.createdAt,
            updatedAt: rj.updatedAt,
            gameSlug: games.slug,
            gameTitle: episodes.title,
          })
          .from(rj)
          .innerJoin(games, eq(games.id, rj.gameId))
          .leftJoin(episodes, eq(episodes.gameId, games.id))
          .where(and(baseWhere, statusWhere))
          .orderBy(rankExpr, desc(sql`${rj.updatedAt}::timestamptz`), desc(rj.id))
          .limit(fetchLimit),
        db
          .select({
            active: sql<number>`count(*) FILTER (WHERE ${activeExpr})::int`,
            failed: sql<number>`count(*) FILTER (WHERE ${rj.state} = 'failed')::int`,
            succeeded: sql<number>`count(*) FILTER (WHERE ${rj.state} = 'succeeded')::int`,
          })
          .from(rj)
          .innerJoin(games, eq(games.id, rj.gameId))
          .where(baseWhere),
      ]);

      const items: StudioTaskItem[] = rows.map(row => {
        const status = mapRenderJobStateToStudioTaskStatus(row.state);
        const pct = Math.max(0, Math.min(100, row.progress));
        return {
          id: `render:${row.id}`,
          kind: row.workload === "trailer" ? "render_trailer" : "render_export",
          gameId: row.gameId,
          gameSlug: row.gameSlug,
          gameTitle: nonEmptyBounded(row.gameTitle, 300),
          status,
          target: {
            workload: row.workload,
            jobId: row.id,
            label: row.workload === "trailer" ? "Highlights Trailer" : "Studio Export",
          },
          progress: {
            completed: pct,
            total: 100,
            pct,
            step: nonEmptyBounded(row.state, 256),
          },
          ...taskCostFields(row.costMicrousd, { unpriced: row.costMicrousd === null && row.state === "succeeded" }),
          budgetUsd: null,
          failure: nonEmptyBounded(row.failure, 2000),
          retryable: row.workload === "studio-export" && (row.state === "failed" || row.state === "cancelled"),
          cancellable: isActiveRenderJobState(row.state),
          createdAt: toIsoTimestamp(row.createdAt, nowIso),
          updatedAt: toIsoTimestamp(row.updatedAt, nowIso),
        };
      });

      return {
        items,
        summary: {
          active: counts?.active ?? 0,
          failed: counts?.failed ?? 0,
          needsReconciliation: 0,
          succeeded: counts?.succeeded ?? 0,
        },
      };
    })(),

    // 2. game_audio_tracks + aggregated ready/failed/total clip counts from game_audio_clips
    (async (): Promise<{ items: StudioTaskItem[]; summary: StudioTaskQueueSummary }> => {
      if (!wantsKind("audio_track")) return { items: [], summary: emptySummary() };

      const tracks = schema.gameAudioTracks;
      const clips = schema.gameAudioClips;
      const audioAttempts = schema.gameAudioAttempts;
      const baseWhere = and(
        gameScopeFilter,
        resolvedGameId ? eq(tracks.gameId, resolvedGameId) : undefined,
      );
      const activeExpr = sql`${tracks.status} IN ('queued','running')`;
      const statusWhere = query.status === "all"
        ? undefined
        : query.status === "active"
          ? activeExpr
          : eq(tracks.status, "failed");
      const rankExpr = sql<number>`CASE WHEN ${activeExpr} THEN 0 WHEN ${tracks.status} = 'failed' THEN 1 ELSE 2 END`;

      const [rows, [counts]] = await Promise.all([
        db
          .select({
            id: tracks.id,
            gameId: tracks.gameId,
            mode: tracks.mode,
            coverage: tracks.coverage,
            geminiDeliveryMode: tracks.geminiDeliveryMode,
            geminiBatchState: tracks.geminiBatchState,
            retryAfterAt: tracks.retryAfterAt,
            status: tracks.status,
            active: tracks.active,
            budgetUsd: tracks.budgetUsd,
            error: tracks.error,
            createdAt: tracks.createdAt,
            updatedAt: tracks.updatedAt,
            gameSlug: games.slug,
            gameTitle: episodes.title,
          })
          .from(tracks)
          .innerJoin(games, eq(games.id, tracks.gameId))
          .leftJoin(episodes, eq(episodes.gameId, games.id))
          .where(and(baseWhere, statusWhere))
          .orderBy(rankExpr, desc(tracks.updatedAt), desc(tracks.id))
          .limit(fetchLimit),
        db
          .select({
            active: sql<number>`count(*) FILTER (WHERE ${activeExpr})::int`,
            failed: sql<number>`count(*) FILTER (WHERE ${tracks.status} = 'failed')::int`,
            succeeded: sql<number>`count(*) FILTER (WHERE ${tracks.status} = 'ready')::int`,
          })
          .from(tracks)
          .innerJoin(games, eq(games.id, tracks.gameId))
          .where(baseWhere),
      ]);

      const trackIds = rows.map(row => row.id);
      const clipCountsByTrack = new Map<string, { total: number; ready: number; generating: number; failed: number }>();
      const attemptCostByTrack = new Map<string, { costMicrousd: number | null; unpriced: boolean }>();
      if (trackIds.length > 0) {
        const [aggRows, costRows] = await Promise.all([
          db
            .select({
              trackId: clips.trackId,
              total: sql<number>`count(*)::int`,
              ready: sql<number>`count(*) FILTER (WHERE ${clips.activeVersionId} IS NOT NULL OR ${clips.status} = 'ready')::int`,
              generating: sql<number>`count(*) FILTER (WHERE ${clips.activeVersionId} IS NULL AND ${clips.status} = 'generating')::int`,
              failed: sql<number>`count(*) FILTER (WHERE ${clips.activeVersionId} IS NULL AND ${clips.status} = 'failed')::int`,
            })
            .from(clips)
            .where(inArray(clips.trackId, trackIds))
            .groupBy(clips.trackId),
          db
            .select({
              trackId: clips.trackId,
              totalCost: sql<string | null>`SUM(${audioAttempts.costMicrousd})::bigint`,
              pricedCount: sql<number>`COUNT(${audioAttempts.costMicrousd})::int`,
              attemptCount: sql<number>`COUNT(*)::int`,
            })
            .from(audioAttempts)
            .innerJoin(clips, eq(clips.id, audioAttempts.clipId))
            .where(inArray(clips.trackId, trackIds))
            .groupBy(clips.trackId),
        ]);
        for (const agg of aggRows) {
          clipCountsByTrack.set(agg.trackId, {
            total: agg.total,
            ready: agg.ready,
            generating: agg.generating,
            failed: agg.failed,
          });
        }
        for (const cost of costRows) {
          const hasPriced = cost.pricedCount > 0;
          attemptCostByTrack.set(cost.trackId, {
            costMicrousd: hasPriced ? Number(cost.totalCost ?? 0) : null,
            unpriced: cost.attemptCount > 0 && cost.pricedCount < cost.attemptCount,
          });
        }
      }

      const items: StudioTaskItem[] = rows.map(row => {
        const clipStats = clipCountsByTrack.get(row.id) ?? { total: 0, ready: 0, generating: 0, failed: 0 };
        const batchState = row.geminiBatchState?.state;
        const waitingBatch = row.status === "running"
          && row.geminiDeliveryMode === "batch"
          && typeof batchState === "string"
          && !["JOB_STATE_SUCCEEDED", "JOB_STATE_FAILED", "JOB_STATE_CANCELLED"].includes(batchState);
        const retryBackoffActive = row.status === "queued"
          && row.retryAfterAt instanceof Date
          && row.retryAfterAt.getTime() > Date.now();
        const status: StudioTaskStatus = row.status === "ready"
          ? "succeeded"
          : row.status === "failed"
            ? "failed"
            : row.status === "queued"
              ? "queued"
              : waitingBatch
                ? "waiting_external"
                : "running";
        const pct = clipStats.total > 0
          ? clipStats.ready >= clipStats.total
            ? 100
            : Math.min(99, Math.floor((clipStats.ready / clipStats.total) * 100))
          : row.status === "ready"
            ? 100
            : 0;
        const step = batchState
          ? nonEmptyBounded(batchState, 256)
          : retryBackoffActive && clipStats.total > 0
            ? `rate-limit backoff · ${clipStats.ready}/${clipStats.total} clips`
            : retryBackoffActive
              ? "rate-limit backoff"
              : clipStats.total > 0 && clipStats.generating > 0 && row.status === "running"
                ? `${clipStats.ready}/${clipStats.total} clips (${clipStats.generating} generating)`
                : clipStats.total > 0
                  ? `${clipStats.ready}/${clipStats.total} clips`
                  : row.status;
        const failure = nonEmptyBounded(row.error, 2000)
          ?? (row.status === "failed" && clipStats.failed > 0 ? `${clipStats.failed} clip(s) failed` : null);
        const trackCost = attemptCostByTrack.get(row.id);
        return {
          id: `audio:${row.id}`,
          kind: "audio_track",
          gameId: row.gameId,
          gameSlug: row.gameSlug,
          gameTitle: nonEmptyBounded(row.gameTitle, 300),
          status,
          target: {
            trackId: row.id,
            label: `${row.coverage === "partial" ? "Selective" : row.mode === "live" ? "Live" : "Backfill"} Audio (${row.geminiDeliveryMode})`,
          },
          progress: {
            completed: clipStats.ready,
            total: clipStats.total > 0 ? clipStats.total : null,
            pct,
            step,
          },
          ...taskCostFields(trackCost?.costMicrousd ?? null, { unpriced: trackCost?.unpriced ?? false }),
          budgetUsd: nonNegativeFinite(row.budgetUsd),
          failure,
          retryable: row.status === "failed" && (row.mode === "backfill" || row.active),
          cancellable: false,
          createdAt: toIsoTimestamp(row.createdAt, nowIso),
          updatedAt: toIsoTimestamp(row.updatedAt, nowIso),
          ...(row.status === "ready" ? { latestPublicationCutoff: toIsoTimestamp(row.updatedAt, nowIso) } : {}),
        };
      });

      return {
        items,
        summary: {
          active: counts?.active ?? 0,
          failed: counts?.failed ?? 0,
          needsReconciliation: 0,
          succeeded: counts?.succeeded ?? 0,
        },
      };
    })(),

    // 3. visual_repair_jobs joined to visual_scenes + live in-progress preparing visual_scenes
    (async (): Promise<{ items: StudioTaskItem[]; summary: StudioTaskQueueSummary }> => {
      if (!wantsKind("visual_scene") || !includeOrdinary) return { items: [], summary: emptySummary() };

      const vrj = schema.visualRepairJobs;
      const vs = schema.visualScenes;
      const transcripts = schema.transcripts;
      const werewolfEvents = schema.werewolfEvents;
      const baseWhere = and(
        ordinaryGameFilter(),
        resolvedGameId ? eq(vrj.gameId, resolvedGameId) : undefined,
      );
      const activeExpr = sql`${vrj.status} IN ('queued','rendering','verifying')`;
      const failedExpr = sql`${vrj.status} IN ('failed','needs_reconciliation')`;
      const statusWhere = query.status === "all"
        ? undefined
        : query.status === "active"
          ? activeExpr
          : failedExpr;
      const rankExpr = sql<number>`CASE WHEN ${activeExpr} THEN 0 WHEN ${failedExpr} THEN 1 ELSE 2 END`;
      const updatedExpr = sql`COALESCE(${vrj.finishedAt}, ${vrj.startedAt}, ${vrj.createdAt})::timestamptz`;
      const sceneRoundSql = sql<number | null>`CASE
        WHEN ${vs.id} IS NULL THEN NULL
        WHEN ${games.gameKind} = 'werewolf' THEN (
          SELECT (${werewolfEvents.event}->'payload'->>'day')::int
          FROM ${werewolfEvents}
          WHERE ${werewolfEvents.gameId} = ${vs.gameId}
            AND ${werewolfEvents.sequence} <= ${vs.boundarySequence}
            AND ${werewolfEvents.event}->>'type' = 'werewolf.phase_started'
            AND (${werewolfEvents.event}->'payload'->>'day') ~ '^[0-9]+$'
          ORDER BY ${werewolfEvents.sequence} DESC
          LIMIT 1
        )
        WHEN ${vs.roomId} <> 'diary' AND ${vs.afterDialogueSequence} >= 0 THEN (
          SELECT ${transcripts.round}
          FROM ${transcripts}
          WHERE ${transcripts.gameId} = ${vs.gameId}
            AND ${transcripts.entrySequence} = ${vs.afterDialogueSequence} + 1
          LIMIT 1
        )
        ELSE NULL
      END`;
      const livePreparingWhere = and(
        ordinaryGameFilter(),
        eq(games.status, "in_progress"),
        eq(vs.status, "preparing"),
        resolvedGameId ? eq(vs.gameId, resolvedGameId) : undefined,
        sql`NOT EXISTS (SELECT 1 FROM ${vrj} WHERE ${vrj.sceneId} = ${vs.id})`,
      );

      const [rows, [counts], liveRows, [liveCounts]] = await Promise.all([
        db
          .select({
            id: vrj.id,
            gameId: vrj.gameId,
            gameKind: games.gameKind,
            sceneId: vrj.sceneId,
            version: vrj.version,
            mode: vrj.mode,
            status: vrj.status,
            step: vrj.step,
            failure: vrj.failure,
            costMicrousd: vrj.costMicrousd,
            createdAt: vrj.createdAt,
            startedAt: vrj.startedAt,
            finishedAt: vrj.finishedAt,
            sceneRoomId: vs.roomId,
            sceneBoundarySequence: vs.boundarySequence,
            planRoomName: sql<string | null>`COALESCE(${vs.plan}->'direction'->>'roomName', ${vrj.plan}->'direction'->>'roomName')`,
            planPurpose: sql<string | null>`COALESCE(${vs.plan}->'direction'->>'purpose', ${vrj.plan}->'direction'->>'purpose')`,
            planReplayHuddle: sql<string | null>`COALESCE(${vs.plan}->>'replayHuddleSessionId', ${vrj.plan}->>'replayHuddleSessionId')`,
            planFirstCastName: sql<string | null>`COALESCE(${vs.plan}->'cast'->0->>'name', ${vrj.plan}->'cast'->0->>'name')`,
            sceneRound: sceneRoundSql,
            gameSlug: games.slug,
            gameTitle: episodes.title,
          })
          .from(vrj)
          .innerJoin(games, eq(games.id, vrj.gameId))
          .leftJoin(vs, eq(vs.id, vrj.sceneId))
          .leftJoin(episodes, eq(episodes.gameId, games.id))
          .where(and(baseWhere, statusWhere))
          .orderBy(rankExpr, desc(updatedExpr), desc(vrj.id))
          .limit(fetchLimit),
        db
          .select({
            active: sql<number>`count(*) FILTER (WHERE ${activeExpr})::int`,
            failed: sql<number>`count(*) FILTER (WHERE ${vrj.status} = 'failed')::int`,
            needsReconciliation: sql<number>`count(*) FILTER (WHERE ${vrj.status} = 'needs_reconciliation')::int`,
            succeeded: sql<number>`count(*) FILTER (WHERE ${vrj.status} = 'ready')::int`,
          })
          .from(vrj)
          .innerJoin(games, eq(games.id, vrj.gameId))
          .where(baseWhere),
        query.status === "failed"
          ? Promise.resolve([])
          : db
              .select({
                sceneId: vs.id,
                gameId: vs.gameId,
                gameKind: games.gameKind,
                sceneRoomId: vs.roomId,
                sceneBoundarySequence: vs.boundarySequence,
                planRoomName: sql<string | null>`${vs.plan}->'direction'->>'roomName'`,
                planPurpose: sql<string | null>`${vs.plan}->'direction'->>'purpose'`,
                planReplayHuddle: sql<string | null>`${vs.plan}->>'replayHuddleSessionId'`,
                planFirstCastName: sql<string | null>`${vs.plan}->'cast'->0->>'name'`,
                sceneRound: sceneRoundSql,
                createdAt: vs.createdAt,
                gameSlug: games.slug,
                gameTitle: episodes.title,
              })
              .from(vs)
              .innerJoin(games, eq(games.id, vs.gameId))
              .leftJoin(episodes, eq(episodes.gameId, games.id))
              .where(livePreparingWhere)
              .orderBy(desc(sql`${vs.createdAt}::timestamptz`), desc(vs.id))
              .limit(fetchLimit),
        db
          .select({
            active: sql<number>`count(*)::int`,
          })
          .from(vs)
          .innerJoin(games, eq(games.id, vs.gameId))
          .where(livePreparingWhere),
      ]);

      const repairItems: StudioTaskItem[] = rows.map(row => {
        const status: StudioTaskStatus = row.status === "ready"
          ? "succeeded"
          : row.status === "rendering"
            ? "running"
            : row.status;
        const pct = row.status === "ready"
          ? 100
          : row.status === "verifying"
            ? 80
            : row.status === "rendering"
              ? 40
              : 0;
        const sceneKey = row.sceneRoomId !== null && row.sceneBoundarySequence !== null
          ? sha256StableJson({
              gameId: row.gameId,
              roomId: row.sceneRoomId,
              boundarySequence: row.sceneBoundarySequence,
            })
          : row.sceneId ?? undefined;
        const label = formatVisualSceneTaskLabel({
          mode: row.mode,
          version: row.version,
          gameKind: row.gameKind,
          roomId: row.sceneRoomId,
          boundarySequence: row.sceneBoundarySequence,
          planRoomName: row.planRoomName,
          planPurpose: row.planPurpose,
          planReplayHuddle: row.planReplayHuddle,
          planFirstCastName: row.planFirstCastName,
          round: row.sceneRound,
        });
        const step = row.status === "rendering" && row.step === "queued"
          ? "rendering"
          : (nonEmptyBounded(row.step, 256) ?? row.status);
        const updatedIso = toIsoTimestamp(row.finishedAt ?? row.startedAt ?? row.createdAt, nowIso);
        return {
          id: `visual:${row.id}`,
          kind: "visual_scene",
          gameId: row.gameId,
          gameSlug: row.gameSlug,
          gameTitle: nonEmptyBounded(row.gameTitle, 300),
          status,
          target: {
            ...(sceneKey ? { sceneKey } : {}),
            jobId: row.id,
            label,
          },
          progress: {
            completed: row.status === "ready" ? 1 : 0,
            total: 1,
            pct,
            step,
          },
          ...taskCostFields(row.costMicrousd, {
            unpriced: row.costMicrousd === null && row.status === "ready" && row.mode !== "review",
          }),
          budgetUsd: null,
          failure: nonEmptyBounded(row.failure, 2000),
          retryable: row.status === "failed",
          cancellable: false,
          createdAt: toIsoTimestamp(row.createdAt, nowIso),
          updatedAt: updatedIso,
        };
      });

      const liveItems: StudioTaskItem[] = liveRows.map(row => {
        const sceneKey = sha256StableJson({
          gameId: row.gameId,
          roomId: row.sceneRoomId,
          boundarySequence: row.sceneBoundarySequence,
        });
        const label = formatVisualSceneTaskLabel({
          mode: "live",
          version: null,
          gameKind: row.gameKind,
          roomId: row.sceneRoomId,
          boundarySequence: row.sceneBoundarySequence,
          planRoomName: row.planRoomName,
          planPurpose: row.planPurpose,
          planReplayHuddle: row.planReplayHuddle,
          planFirstCastName: row.planFirstCastName,
          round: row.sceneRound,
        });
        const createdIso = toIsoTimestamp(row.createdAt, nowIso);
        return {
          id: `visual_scene:${row.sceneId}`,
          kind: "visual_scene",
          gameId: row.gameId,
          gameSlug: row.gameSlug,
          gameTitle: nonEmptyBounded(row.gameTitle, 300),
          status: "preparing",
          target: {
            sceneKey,
            label,
          },
          progress: {
            completed: 0,
            total: 1,
            pct: 25,
            step: "preparing",
          },
          costUsd: null,
          budgetUsd: null,
          failure: null,
          retryable: false,
          cancellable: false,
          createdAt: createdIso,
          updatedAt: createdIso,
        };
      });

      return {
        items: [...repairItems, ...liveItems],
        summary: {
          active: (counts?.active ?? 0) + (liveCounts?.active ?? 0),
          failed: counts?.failed ?? 0,
          needsReconciliation: counts?.needsReconciliation ?? 0,
          succeeded: counts?.succeeded ?? 0,
        },
      };
    })(),

    // 4. house_cut_jobs
    (async (): Promise<{ items: StudioTaskItem[]; summary: StudioTaskQueueSummary }> => {
      if (!wantsKind("house_cut") || !includeOrdinary) return { items: [], summary: emptySummary() };

      const hcj = schema.houseCutJobs;
      const baseWhere = and(
        ordinaryGameFilter(),
        resolvedGameId ? eq(hcj.gameId, resolvedGameId) : undefined,
      );
      const activeExpr = sql`${hcj.status} IN ('queued','running')`;
      const statusWhere = query.status === "all"
        ? undefined
        : query.status === "active"
          ? activeExpr
          : eq(hcj.status, "failed");
      const rankExpr = sql<number>`CASE WHEN ${activeExpr} THEN 0 WHEN ${hcj.status} = 'failed' THEN 1 ELSE 2 END`;

      const [rows, [counts]] = await Promise.all([
        db
          .select({
            id: hcj.id,
            gameId: hcj.gameId,
            audience: hcj.audience,
            status: hcj.status,
            failure: hcj.failure,
            costMicrousd: hcj.costMicrousd,
            createdAt: hcj.createdAt,
            updatedAt: hcj.updatedAt,
            gameSlug: games.slug,
            gameTitle: episodes.title,
          })
          .from(hcj)
          .innerJoin(games, eq(games.id, hcj.gameId))
          .leftJoin(episodes, eq(episodes.gameId, games.id))
          .where(and(baseWhere, statusWhere))
          .orderBy(rankExpr, desc(hcj.updatedAt), desc(hcj.id))
          .limit(fetchLimit),
        db
          .select({
            active: sql<number>`count(*) FILTER (WHERE ${activeExpr})::int`,
            failed: sql<number>`count(*) FILTER (WHERE ${hcj.status} = 'failed')::int`,
            succeeded: sql<number>`count(*) FILTER (WHERE ${hcj.status} = 'ready')::int`,
          })
          .from(hcj)
          .innerJoin(games, eq(games.id, hcj.gameId))
          .where(baseWhere),
      ]);

      const items: StudioTaskItem[] = rows.map(row => {
        const status: StudioTaskStatus = row.status === "ready" ? "succeeded" : row.status;
        return {
          id: `house_cut:${row.id}`,
          kind: "house_cut",
          gameId: row.gameId,
          gameSlug: row.gameSlug,
          gameTitle: nonEmptyBounded(row.gameTitle, 300),
          status,
          target: {
            jobId: row.id,
            audience: row.audience,
            label: `House Cuts (${row.audience})`,
          },
          progress: {
            completed: row.status === "ready" ? 1 : 0,
            total: 1,
            pct: row.status === "ready" ? 100 : row.status === "running" ? 50 : 0,
            step: row.status,
          },
          ...taskCostFields(row.costMicrousd, {
            unpriced: row.costMicrousd === null && row.status === "ready",
          }),
          budgetUsd: 1,
          failure: nonEmptyBounded(row.failure, 2000),
          retryable: row.status === "failed",
          cancellable: false,
          createdAt: toIsoTimestamp(row.createdAt, nowIso),
          updatedAt: toIsoTimestamp(row.updatedAt, nowIso),
        };
      });

      return {
        items,
        summary: {
          active: counts?.active ?? 0,
          failed: counts?.failed ?? 0,
          needsReconciliation: 0,
          succeeded: counts?.succeeded ?? 0,
        },
      };
    })(),

    // 5. game_episode_presentations
    (async (): Promise<{ items: StudioTaskItem[]; summary: StudioTaskQueueSummary }> => {
      if (!wantsKind("episode_name") || !includeOrdinary) return { items: [], summary: emptySummary() };

      const baseWhere = and(
        ordinaryGameFilter(),
        resolvedGameId ? eq(episodes.gameId, resolvedGameId) : undefined,
      );
      const activeExpr = sql`${episodes.status} IN ('queued','generating')`;
      const statusWhere = query.status === "all"
        ? undefined
        : query.status === "active"
          ? activeExpr
          : eq(episodes.status, "failed");
      const rankExpr = sql<number>`CASE WHEN ${activeExpr} THEN 0 WHEN ${episodes.status} = 'failed' THEN 1 ELSE 2 END`;

      const [rows, [counts]] = await Promise.all([
        db
          .select({
            gameId: episodes.gameId,
            title: episodes.title,
            status: episodes.status,
            failure: episodes.failure,
            updatedAt: episodes.updatedAt,
            gameSlug: games.slug,
          })
          .from(episodes)
          .innerJoin(games, eq(games.id, episodes.gameId))
          .where(and(baseWhere, statusWhere))
          .orderBy(rankExpr, desc(sql`${episodes.updatedAt}::timestamptz`), desc(episodes.gameId))
          .limit(fetchLimit),
        db
          .select({
            active: sql<number>`count(*) FILTER (WHERE ${activeExpr})::int`,
            failed: sql<number>`count(*) FILTER (WHERE ${episodes.status} = 'failed')::int`,
            succeeded: sql<number>`count(*) FILTER (WHERE ${episodes.status} = 'ready')::int`,
          })
          .from(episodes)
          .innerJoin(games, eq(games.id, episodes.gameId))
          .where(baseWhere),
      ]);

      const items: StudioTaskItem[] = rows.map(row => {
        const status: StudioTaskStatus = row.status === "ready"
          ? "succeeded"
          : row.status === "generating"
            ? "running"
            : row.status;
        const cleanTitle = nonEmptyBounded(row.title, 200);
        const updatedIso = toIsoTimestamp(row.updatedAt, nowIso);
        return {
          id: `episode:${row.gameId}`,
          kind: "episode_name",
          gameId: row.gameId,
          gameSlug: row.gameSlug,
          gameTitle: nonEmptyBounded(row.title, 300),
          status,
          target: {
            label: cleanTitle ? `Episode: ${cleanTitle}` : "Episode Naming",
          },
          progress: {
            completed: row.status === "ready" ? 1 : 0,
            total: 1,
            pct: row.status === "ready" ? 100 : row.status === "generating" ? 50 : 0,
            step: row.status,
          },
          costUsd: null,
          budgetUsd: null,
          failure: nonEmptyBounded(row.failure, 2000),
          retryable: row.status === "failed",
          cancellable: false,
          createdAt: updatedIso,
          updatedAt: updatedIso,
        };
      });

      return {
        items,
        summary: {
          active: counts?.active ?? 0,
          failed: counts?.failed ?? 0,
          needsReconciliation: 0,
          succeeded: counts?.succeeded ?? 0,
        },
      };
    })(),

    // 6. game_postgame_media (non-idle trailer rows not already tracked by render_jobs)
    (async (): Promise<{ items: StudioTaskItem[]; summary: StudioTaskQueueSummary }> => {
      if (!wantsKind("render_trailer") || !includeOrdinary) return { items: [], summary: emptySummary() };

      const gpm = schema.gamePostgameMedia;
      const rj = schema.renderJobs;
      const notMirroredInRenderJobs = sql`NOT EXISTS (
        SELECT 1 FROM ${rj}
        WHERE ${rj.gameId} = ${gpm.gameId}
          AND ${rj.workload} = 'trailer'
          AND ${rj.sourceRenderVersion} = ${gpm.renderVersion}
      )`;
      const baseWhere = and(
        ordinaryGameFilter(),
        resolvedGameId ? eq(gpm.gameId, resolvedGameId) : undefined,
        sql`${gpm.status} <> 'waiting_inputs'`,
        notMirroredInRenderJobs,
      );
      const activeExpr = sql`${gpm.status} IN ('waiting_music','queued','claimed','rendering','composing','uploading')`;
      const statusWhere = query.status === "all"
        ? undefined
        : query.status === "active"
          ? activeExpr
          : eq(gpm.status, "failed");
      const rankExpr = sql<number>`CASE WHEN ${activeExpr} THEN 0 WHEN ${gpm.status} = 'failed' THEN 1 ELSE 2 END`;

      const [rows, [counts]] = await Promise.all([
        db
          .select({
            gameId: gpm.gameId,
            status: gpm.status,
            renderVersion: gpm.renderVersion,
            failureCategory: gpm.failureCategory,
            failureMessage: gpm.failureMessage,
            createdAt: gpm.createdAt,
            updatedAt: gpm.updatedAt,
            gameSlug: games.slug,
            gameTitle: episodes.title,
          })
          .from(gpm)
          .innerJoin(games, eq(games.id, gpm.gameId))
          .leftJoin(episodes, eq(episodes.gameId, games.id))
          .where(and(baseWhere, statusWhere))
          .orderBy(rankExpr, desc(sql`${gpm.updatedAt}::timestamptz`), desc(gpm.gameId))
          .limit(fetchLimit),
        db
          .select({
            active: sql<number>`count(*) FILTER (WHERE ${activeExpr})::int`,
            failed: sql<number>`count(*) FILTER (WHERE ${gpm.status} = 'failed')::int`,
            succeeded: sql<number>`count(*) FILTER (WHERE ${gpm.status} = 'ready')::int`,
          })
          .from(gpm)
          .innerJoin(games, eq(games.id, gpm.gameId))
          .where(baseWhere),
      ]);

      const items: StudioTaskItem[] = rows.map(row => {
        const status: StudioTaskStatus = row.status === "ready"
          ? "succeeded"
          : row.status === "failed"
            ? "failed"
            : row.status === "waiting_music"
              ? "waiting_external"
              : row.status === "queued"
                ? "queued"
                : "running";
        const pct = row.status === "ready"
          ? 100
          : row.status === "uploading"
            ? 85
            : row.status === "composing"
              ? 65
              : row.status === "rendering"
                ? 40
                : row.status === "claimed"
                  ? 15
                  : 0;
        const failure = nonEmptyBounded(row.failureMessage, 2000) ?? nonEmptyBounded(row.failureCategory, 2000);
        return {
          id: `trailer:${row.gameId}:v${row.renderVersion}`,
          kind: "render_trailer",
          gameId: row.gameId,
          gameSlug: row.gameSlug,
          gameTitle: nonEmptyBounded(row.gameTitle, 300),
          status,
          target: {
            workload: "trailer",
            label: `Highlights Trailer v${row.renderVersion}`,
          },
          progress: {
            completed: row.status === "ready" ? 1 : 0,
            total: 1,
            pct,
            step: row.status,
          },
          costUsd: null,
          budgetUsd: null,
          failure,
          retryable: row.status === "failed",
          cancellable: false,
          createdAt: toIsoTimestamp(row.createdAt, nowIso),
          updatedAt: toIsoTimestamp(row.updatedAt, nowIso),
        };
      });

      return {
        items,
        summary: {
          active: counts?.active ?? 0,
          failed: counts?.failed ?? 0,
          needsReconciliation: 0,
          succeeded: counts?.succeeded ?? 0,
        },
      };
    })(),

    // 7. audio_clip_retake_jobs (pure indexed SQL; ZERO payloadColumn reads)
    (async (): Promise<{ items: StudioTaskItem[]; summary: StudioTaskQueueSummary }> => {
      if (!wantsKind("audio_clip_retake")) return { items: [], summary: emptySummary() };

      const retakes = schema.audioClipRetakeJobs;
      const baseWhere = and(
        gameScopeFilter,
        resolvedGameId ? eq(retakes.gameId, resolvedGameId) : undefined,
      );
      const activeExpr = sql`${retakes.status} IN ('queued','running')`;
      const statusWhere = query.status === "all"
        ? undefined
        : query.status === "active"
          ? activeExpr
          : eq(retakes.status, "failed");
      const rankExpr = sql<number>`CASE WHEN ${activeExpr} THEN 0 WHEN ${retakes.status} = 'failed' THEN 1 ELSE 2 END`;

      const [rows, [counts]] = await Promise.all([
        db
          .select({
            id: retakes.id,
            gameId: retakes.gameId,
            trackId: retakes.trackId,
            status: retakes.status,
            momentCount: retakes.momentCount,
            primaryMomentId: retakes.primaryMomentId,
            completedCount: retakes.completedCount,
            failedCount: retakes.failedCount,
            provider: retakes.provider,
            serviceTier: retakes.serviceTier,
            costMicrousd: retakes.costMicrousd,
            failure: retakes.failure,
            createdAt: retakes.createdAt,
            updatedAt: retakes.updatedAt,
            finishedAt: retakes.finishedAt,
            gameSlug: games.slug,
            gameTitle: episodes.title,
          })
          .from(retakes)
          .innerJoin(games, eq(games.id, retakes.gameId))
          .leftJoin(episodes, eq(episodes.gameId, games.id))
          .where(and(baseWhere, statusWhere))
          .orderBy(rankExpr, desc(retakes.updatedAt), desc(retakes.id))
          .limit(fetchLimit),
        db
          .select({
            active: sql<number>`count(*) FILTER (WHERE ${activeExpr})::int`,
            failed: sql<number>`count(*) FILTER (WHERE ${retakes.status} = 'failed')::int`,
            succeeded: sql<number>`count(*) FILTER (WHERE ${retakes.status} = 'ready')::int`,
          })
          .from(retakes)
          .innerJoin(games, eq(games.id, retakes.gameId))
          .where(baseWhere),
      ]);

      const items: StudioTaskItem[] = rows.map(row => {
        const status: StudioTaskStatus = row.status === "ready" ? "succeeded" : row.status;
        const pct = row.status === "ready"
          ? 100
          : row.momentCount > 0
            ? Math.min(99, Math.floor((row.completedCount / row.momentCount) * 100))
            : 0;
        const clipNoun = row.momentCount === 1 ? "clip" : "clips";
        const providerTag = row.provider ? ` · ${row.provider}` : "";
        const step = `${row.completedCount}/${row.momentCount} ${clipNoun}`;
        const updatedIso = toIsoTimestamp(row.finishedAt ?? row.updatedAt, nowIso);
        return {
          id: `audio_retake:${row.id}`,
          kind: "audio_clip_retake",
          gameId: row.gameId,
          gameSlug: row.gameSlug,
          gameTitle: nonEmptyBounded(row.gameTitle, 300),
          status,
          target: {
            jobId: row.id,
            ...(row.trackId ? { trackId: row.trackId } : {}),
            ...(row.primaryMomentId ? { momentId: row.primaryMomentId } : {}),
            label: `Voice Retake (${row.momentCount} ${clipNoun}${providerTag})`,
          },
          progress: {
            completed: row.completedCount,
            total: row.momentCount,
            pct,
            step,
          },
          ...taskCostFields(row.costMicrousd, {
            unpriced: row.costMicrousd === null && row.status === "ready",
          }),
          budgetUsd: null,
          failure: nonEmptyBounded(row.failure, 2000),
          retryable: false,
          cancellable: false,
          createdAt: toIsoTimestamp(row.createdAt, nowIso),
          updatedAt: updatedIso,
          ...(row.status === "ready" ? { latestPublicationCutoff: updatedIso } : {}),
        };
      });

      return {
        items,
        summary: {
          active: counts?.active ?? 0,
          failed: counts?.failed ?? 0,
          needsReconciliation: 0,
          succeeded: counts?.succeeded ?? 0,
        },
      };
    })(),

    // Stale pins check (only when scoped to a single game)
    (async (): Promise<StudioStalePins> => {
      if (!resolvedGameId) {
        return { visualsBehind: false, audioBehind: false };
      }
      const pubs = schema.visualMediaPublications;
      const tracks = schema.gameAudioTracks;
      const [[latestVisual], [latestAudio]] = await Promise.all([
        db
          .select({ latest: sql<string | null>`MAX(${pubs.createdAt})` })
          .from(pubs)
          .where(and(eq(pubs.gameId, resolvedGameId), eq(pubs.audience, "public"))),
        db
          .select({ latest: sql<Date | string | null>`MAX(${tracks.updatedAt})` })
          .from(tracks)
          .where(and(eq(tracks.gameId, resolvedGameId), eq(tracks.status, "ready"))),
      ]);

      const latestVisualPublishedAt = latestVisual?.latest
        ? toIsoTimestamp(latestVisual.latest, nowIso)
        : undefined;
      const latestAudioUpdatedAt = latestAudio?.latest
        ? toIsoTimestamp(latestAudio.latest, nowIso)
        : undefined;

      const visualsBehind = Boolean(
        latestVisualPublishedAt
        && query.visualPublishedCutoff
        && Date.parse(latestVisualPublishedAt) > Date.parse(query.visualPublishedCutoff),
      );
      const audioBehind = Boolean(
        latestAudioUpdatedAt
        && query.audioUpdatedCutoff
        && Date.parse(latestAudioUpdatedAt) > Date.parse(query.audioUpdatedCutoff),
      );

      return {
        visualsBehind,
        audioBehind,
        ...(latestVisualPublishedAt !== undefined ? { latestVisualPublishedAt } : {}),
        ...(latestAudioUpdatedAt !== undefined ? { latestAudioUpdatedAt } : {}),
      };
    })(),
  ]);

  const summary = emptySummary();
  for (const part of [renderResult, audioResult, visualResult, houseCutResult, episodeResult, trailerMediaResult, audioRetakeResult]) {
    addSummary(summary, part.summary);
  }

  const combined = [
    ...renderResult.items,
    ...audioResult.items,
    ...visualResult.items,
    ...houseCutResult.items,
    ...episodeResult.items,
    ...trailerMediaResult.items,
    ...audioRetakeResult.items,
  ].filter(item => matchesStatusFilter(item.status, query.status));

  combined.sort((a, b) =>
    statusSortRank(a.status) - statusSortRank(b.status)
    || Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    || b.id.localeCompare(a.id),
  );

  const pageItems = await hydrateTaskLedgerBilling(db, combined.slice(0, query.limit));

  return {
    tasks: pageItems,
    summary,
    stalePins,
    nextCursor: null,
  };
}
