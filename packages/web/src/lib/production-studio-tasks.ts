import type { QueryClient } from "@tanstack/react-query";
import { formatCredits } from "@influence/engine/credit-metering";
import {
  decodeBulkMomentAnnotationRequest,
  decodeBulkMomentAnnotationResponse,
  decodeStudioTaskQueueResponse,
  isActiveStudioTaskStatus,
  type BulkMomentAnnotationRequest,
  type BulkMomentAnnotationResponse,
  type StudioTaskItem,
  type StudioTaskKind,
  type StudioTaskQueueResponse,
  type StudioTaskStatus,
} from "@influence/engine/production-studio-contracts";
import { productionGameRoot } from "./production-studio";
import { updateStudioSessionSpend } from "./studio-session";

export const STUDIO_TASKS_POLL_MS = 4000;

/**
 * Immediately refreshes active Studio Task Queue queries after any task-creating mutation.
 * Preserves Aurora 0-ACU safety: polling starts ONLY if the server returns summary.active > 0.
 */
export async function invalidateStudioTasks(
  client: Pick<QueryClient, "invalidateQueries">,
  scope: string,
  gameId?: string,
): Promise<void> {
  await client.invalidateQueries({
    predicate: (query) => {
      if (query.queryKey[0] !== "admin" || query.queryKey[1] !== scope) return false;
      const resource = String(query.queryKey[2] ?? "");
      if (!resource.startsWith("/api/admin/production/tasks")) return false;
      if (!gameId) return true;
      try {
        const parsed = new URL(resource, "http://studio.local");
        const queryGameId = parsed.searchParams.get("gameId");
        return !queryGameId || queryGameId === gameId;
      } catch {
        return true;
      }
    },
  });
}

export interface StudioTasksQueryParams {
  gameId?: string;
  status?: "active" | "failed" | "all";
  kind?: StudioTaskKind;
  limit?: number;
  visualPublishedCutoff?: string | null;
  audioUpdatedCutoff?: string | null;
}

/**
 * Aurora auto-pause guard: poll ONLY while at least one background Studio task is active.
 * Idle tabs must emit zero periodic SQL queries.
 */
export function studioTasksRefetchInterval(data: StudioTaskQueueResponse | undefined): number | false {
  return (data?.summary.active ?? 0) > 0 ? STUDIO_TASKS_POLL_MS : false;
}

export function buildStudioTasksUrl(params: StudioTasksQueryParams = {}): string {
  const query = new URLSearchParams();
  if (params.gameId) query.set("gameId", params.gameId);
  if (params.status && params.status !== "all") query.set("status", params.status);
  if (params.kind) query.set("kind", params.kind);
  if (typeof params.limit === "number" && Number.isSafeInteger(params.limit) && params.limit > 0) {
    query.set("limit", String(params.limit));
  }
  if (params.visualPublishedCutoff) query.set("visualPublishedCutoff", params.visualPublishedCutoff);
  if (params.audioUpdatedCutoff) query.set("audioUpdatedCutoff", params.audioUpdatedCutoff);
  const qs = query.toString();
  return qs ? `/api/admin/production/tasks?${qs}` : "/api/admin/production/tasks";
}

export async function fetchStudioTasks(
  read: <T>(url: string, signal?: AbortSignal) => Promise<T>,
  params: StudioTasksQueryParams = {},
  signal?: AbortSignal,
): Promise<StudioTaskQueueResponse> {
  const url = buildStudioTasksUrl(params);
  const payload = await read<unknown>(url, signal);
  const decoded = decodeStudioTaskQueueResponse(payload);
  if (decoded.sessionSpend) {
    updateStudioSessionSpend(decoded.sessionSpend);
  }
  return decoded;
}

export async function submitBulkMomentAnnotations(
  execute: <T>(
    key: string,
    url: string,
    body: Record<string, unknown>,
    retryUnknown?: boolean,
  ) => Promise<T | undefined>,
  gameId: string,
  request: BulkMomentAnnotationRequest,
): Promise<BulkMomentAnnotationResponse | undefined> {
  const validated = decodeBulkMomentAnnotationRequest(request);
  const root = productionGameRoot(gameId);
  const url = `${root}/annotations/bulk`;
  const operationKey = `operation:${url}:${crypto.randomUUID()}`;
  const body: Record<string, unknown> = {
    snapshot: validated.snapshot,
    audience: validated.audience,
    thinking: validated.thinking,
    momentIds: [...validated.momentIds],
    ...(validated.addTags !== undefined ? { addTags: validated.addTags } : {}),
    ...(validated.removeTagKeys !== undefined ? { removeTagKeys: [...validated.removeTagKeys] } : {}),
    ...(validated.expectedRevisions !== undefined ? { expectedRevisions: validated.expectedRevisions } : {}),
  };
  const payload = await execute<unknown>(operationKey, url, body, false);
  if (payload === undefined) return undefined;
  return decodeBulkMomentAnnotationResponse(payload);
}

export const STUDIO_TASK_KIND_LABELS: Readonly<Record<StudioTaskKind, string>> = {
  render_export: "Studio Export",
  render_trailer: "Trailer Render",
  audio_track: "Audio Track",
  audio_clip_retake: "Audio Retake",
  visual_scene: "Scene Visual",
  house_cut: "House Cuts",
  episode_name: "Episode Copy",
};

export const STUDIO_TASK_STATUS_LABELS: Readonly<Record<StudioTaskStatus, string>> = {
  preparing: "Preparing",
  queued: "Queued",
  running: "Running",
  waiting_external: "Waiting",
  verifying: "Verifying",
  succeeded: "Ready",
  failed: "Failed",
  needs_reconciliation: "Needs review",
  cancelled: "Cancelled",
};

export function studioTaskTone(status: StudioTaskStatus): "active" | "success" | "danger" | "warning" | "muted" {
  if (isActiveStudioTaskStatus(status)) return "active";
  if (status === "succeeded") return "success";
  if (status === "failed") return "danger";
  if (status === "needs_reconciliation") return "warning";
  return "muted";
}

export function formatStudioTaskProgress(task: StudioTaskItem): string {
  const { completed, total, pct, step } = task.progress;
  const parts: string[] = [];
  if (total !== null && total > 0) {
    const unit = task.kind === "audio_track" || task.kind === "audio_clip_retake" ? "clips" : "steps";
    parts.push(`${completed}/${total} ${unit}`);
  }
  if (pct !== null) {
    parts.push(`${Math.round(pct)}%`);
  }
  if (step) {
    parts.push(step.replaceAll("_", " "));
  }
  return parts.join(" · ");
}

export function formatStudioTaskCost(costUsd: number | null, budgetUsd: number | null): string | null {
  if (costUsd === null && budgetUsd === null) return null;
  if (costUsd !== null && budgetUsd !== null) return `$${costUsd.toFixed(3)} / $${budgetUsd.toFixed(2)}`;
  if (costUsd !== null) return `$${costUsd.toFixed(3)}`;
  return `Budget $${budgetUsd!.toFixed(2)}`;
}

export function formatStudioTaskCreditBadge(
  task: Pick<StudioTaskItem, "billedMillicredits" | "unpriced">,
): { label: string; unpriced: boolean } | null {
  if (task.unpriced === true) {
    return { label: "Unpriced", unpriced: true };
  }
  if (typeof task.billedMillicredits === "number" && Number.isFinite(task.billedMillicredits)) {
    return { label: formatCredits(task.billedMillicredits), unpriced: false };
  }
  return null;
}
