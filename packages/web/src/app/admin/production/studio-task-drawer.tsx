"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  isActiveStudioTaskStatus,
  type StudioTaskItem,
  type StudioTaskQueueResponse,
} from "@influence/engine/production-studio-contracts";
import { apiFetch } from "@/lib/api";
import {
  STUDIO_TASK_KIND_LABELS,
  STUDIO_TASK_STATUS_LABELS,
  buildStudioTasksUrl,
  fetchStudioTasks,
  formatStudioTaskCost,
  formatStudioTaskCreditBadge,
  formatStudioTaskProgress,
  studioTaskTone,
  studioTasksRefetchInterval,
  type StudioTasksQueryParams,
} from "@/lib/production-studio-tasks";
import {
  AlertIcon,
  AudioIcon,
  CheckIcon,
  CloseIcon,
  DownloadIcon,
  ExportIcon,
  ImageIcon,
  MicIcon,
  RefreshIcon,
  ScissorsIcon,
  TagIcon,
  TasksIcon,
} from "@/components/studio/studio-icons";
import { useAdminSession } from "../admin-session";
import styles from "./workspace.module.css";

type TaskFilter = "all" | "active" | "failed" | "done";

export function useStudioTaskQueue(params: StudioTasksQueryParams, enabled: boolean) {
  const session = useAdminSession();
  const url = buildStudioTasksUrl(params);
  return useQuery<StudioTaskQueueResponse>({
    queryKey: ["admin", session.scope, url],
    enabled,
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    refetchIntervalInBackground: false,
    refetchInterval: (query) =>
      query.state.error ? false : studioTasksRefetchInterval(query.state.data),
    queryFn: ({ signal }) => fetchStudioTasks((target, abort) => session.read(target, abort), params, signal),
  });
}

export interface StudioTaskDrawerProps {
  open: boolean;
  gameId: string;
  data: StudioTaskQueueResponse | undefined;
  isFetching: boolean;
  error: Error | null;
  warningBanner?: string | null;
  onDismissWarning?: () => void;
  refreshingPins: boolean;
  onRefreshQueue: () => Promise<unknown>;
  onRefreshPins: () => Promise<void>;
  onClose: () => void;
  onJumpToVisual?: (sceneKey?: string) => void;
  onJumpToAudioBeat?: (momentId?: string) => void;
  onJumpToHouseCuts?: () => void;
}

function TaskKindIcon({ kind }: { kind: StudioTaskItem["kind"] }) {
  switch (kind) {
    case "audio_clip_retake":
      return <MicIcon size={12} />;
    case "audio_track":
      return <AudioIcon size={12} />;
    case "visual_scene":
      return <ImageIcon size={12} />;
    case "render_export":
    case "render_trailer":
      return <ExportIcon size={12} />;
    case "house_cut":
      return <ScissorsIcon size={12} />;
    case "episode_name":
      return <TagIcon size={12} />;
  }
}

export function StudioTaskDrawer({
  open,
  gameId,
  data,
  isFetching,
  error,
  warningBanner,
  onDismissWarning,
  refreshingPins,
  onRefreshQueue,
  onRefreshPins,
  onClose,
  onJumpToVisual,
  onJumpToAudioBeat,
  onJumpToHouseCuts,
}: StudioTaskDrawerProps) {
  const session = useAdminSession();
  const client = useQueryClient();
  const [filter, setFilter] = useState<TaskFilter>("all");
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  if (!open) return null;

  const tasks = data?.tasks ?? [];
  const summary = data?.summary ?? { active: 0, failed: 0, needsReconciliation: 0, succeeded: 0 };
  const stalePins = data?.stalePins ?? { visualsBehind: false, audioBehind: false };
  const hasStalePins = stalePins.visualsBehind || stalePins.audioBehind;

  const filtered = tasks.filter((task) => {
    if (filter === "active") return isActiveStudioTaskStatus(task.status);
    if (filter === "failed") return task.status === "failed" || task.status === "needs_reconciliation";
    if (filter === "done") return task.status === "succeeded" || task.status === "cancelled";
    return true;
  });

  async function handleRenderAction(task: StudioTaskItem, action: "retry" | "cancel") {
    const jobId = task.target.jobId ?? task.id;
    setActionBusyId(task.id);
    setActionError(null);
    try {
      let body: Record<string, unknown> = {};
      let opSuffix = task.updatedAt;
      if (action === "retry") {
        const detail = await session.read<{ executionId: string }>(
          `/api/admin/renders/${encodeURIComponent(jobId)}`,
        );
        if (!detail?.executionId) {
          throw new Error("Render execution ID unavailable for retry.");
        }
        body = { executionId: detail.executionId };
        opSuffix = detail.executionId;
      }
      await session.execute(
        `operation:/api/admin/renders/${jobId}/${action}:${opSuffix}`,
        `/api/admin/renders/${encodeURIComponent(jobId)}/${action}`,
        body,
      );
      await onRefreshQueue();
      await client.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === "admin" &&
          query.queryKey[1] === session.scope &&
          String(query.queryKey[2]).startsWith("/api/admin/renders/jobs"),
      });
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Task action failed.");
    } finally {
      setActionBusyId(null);
    }
  }

  async function handleDownloadRender(task: StudioTaskItem) {
    const jobId = task.target.jobId ?? task.id;
    setActionBusyId(task.id);
    setActionError(null);
    try {
      const path = `/api/admin/renders/${encodeURIComponent(jobId)}/download`;
      const result = await session.read<{ url: string }>(path, undefined, () => apiFetch(path, { method: "POST" }));
      window.open(result.url, "_blank", "noopener,noreferrer");
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Download link unavailable.");
    } finally {
      setActionBusyId(null);
    }
  }

  async function handleRetryAudio(task: StudioTaskItem) {
    const trackId = task.target.trackId;
    if (!trackId) return;
    setActionBusyId(task.id);
    setActionError(null);
    try {
      const root = `/api/admin/production/games/${encodeURIComponent(gameId)}`;
      await session.execute(
        `operation:${root}/audio:${trackId}:retry:${task.updatedAt}`,
        `${root}/audio/${encodeURIComponent(trackId)}/retry`,
        {},
      );
      await onRefreshQueue();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Audio retry failed.");
    } finally {
      setActionBusyId(null);
    }
  }

  return (
    <aside className={styles.taskDrawer} aria-label="Studio task queue" data-studio-task-drawer>
      <header className={styles.drawerHeader}>
        <div className={styles.drawerTitle}>
          <TasksIcon size={15} />
          <h2>Task queue</h2>
          <span className={styles.drawerSubtitle}>
            {summary.active > 0 ? `${summary.active} active · polling every 4s` : "Idle · live polling paused"}
          </span>
        </div>
        <div className={styles.drawerHeaderActions}>
          <button
            type="button"
            className={styles.iconBtnSmall}
            aria-label="Refresh task queue"
            title="Refresh task queue"
            disabled={isFetching}
            onClick={() => void onRefreshQueue()}
          >
            <RefreshIcon size={14} />
          </button>
          <button
            type="button"
            className={styles.iconBtnSmall}
            aria-label="Close task queue"
            onClick={onClose}
          >
            <CloseIcon size={14} />
          </button>
        </div>
      </header>

      {/* Partial-Success / Enqueue Warning Banner */}
      {warningBanner && (
        <div className={styles.staleBanner} role="alert" data-studio-task-warning>
          <AlertIcon size={15} className={styles.staleIcon} />
          <div>
            <strong>Partial media queue notice</strong>
            <p>{warningBanner}</p>
          </div>
          {onDismissWarning && (
            <button
              type="button"
              className={styles.iconBtnSmall}
              aria-label="Dismiss notice"
              onClick={onDismissWarning}
            >
              <CloseIcon size={12} />
            </button>
          )}
        </div>
      )}

      {/* Stale Pins Banner */}
      {hasStalePins && (
        <div className={styles.staleBanner} role="status">
          <AlertIcon size={15} className={styles.staleIcon} />
          <div>
            <strong>New published media ready</strong>
            <p>
              {stalePins.visualsBehind && stalePins.audioBehind
                ? "New visuals and audio tracks finished after this workspace pinned."
                : stalePins.visualsBehind
                  ? "New published scene visuals are available at this source boundary."
                  : "Updated audio recordings are ready to load into preview."}
            </p>
          </div>
          <button
            type="button"
            className={styles.primarySmall}
            disabled={refreshingPins}
            onClick={() => void onRefreshPins()}
          >
            {refreshingPins ? "Refreshing…" : "Refresh Studio pins"}
          </button>
        </div>
      )}

      {/* Filter Pills */}
      <div className={styles.taskFilters} role="tablist" aria-label="Filter tasks">
        {(
          [
            { id: "all", label: "All", count: tasks.length },
            { id: "active", label: "Active", count: summary.active },
            { id: "failed", label: "Issues", count: summary.failed + summary.needsReconciliation },
            { id: "done", label: "Done", count: summary.succeeded },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={filter === tab.id}
            onClick={() => setFilter(tab.id)}
          >
            <span>{tab.label}</span>
            <span className={styles.tabularPill}>{tab.count}</span>
          </button>
        ))}
      </div>

      {error && (
        <p role="alert" className={styles.warning}>
          Task queue unavailable: {error.message}
        </p>
      )}
      {actionError && (
        <p role="alert" className={styles.warning}>
          {actionError}
        </p>
      )}

      <div className={styles.taskList}>
        {filtered.length === 0 ? (
          <div className={styles.emptyCompact}>
            <CheckIcon size={18} />
            <p>{filter === "all" ? "No production tasks recorded for this game yet." : `No ${filter} tasks.`}</p>
          </div>
        ) : (
          filtered.map((task) => {
            const tone = studioTaskTone(task.status);
            const progressLabel = formatStudioTaskProgress(task);
            const creditBadge = formatStudioTaskCreditBadge(task);
            const costLabel = formatStudioTaskCost(task.costUsd, task.budgetUsd);
            const busy = actionBusyId === task.id;
            const isRender = task.kind === "render_export" || task.kind === "render_trailer";
            const visualJumpable = task.kind === "visual_scene" && Boolean(onJumpToVisual);
            const retakeJumpable = task.kind === "audio_clip_retake" && Boolean(onJumpToAudioBeat);
            const cardClickable = visualJumpable || retakeJumpable;
            return (
              <article
                key={task.id}
                className={styles.taskCard}
                data-tone={tone}
                data-task-kind={task.kind}
                data-task-id={task.id}
                data-clickable={cardClickable || undefined}
                onClick={
                  cardClickable
                    ? (event) => {
                        if (event.target instanceof Element && event.target.closest("button,a")) return;
                        if (visualJumpable) onJumpToVisual?.(task.target.sceneKey);
                        else if (retakeJumpable) onJumpToAudioBeat?.(task.target.momentId);
                      }
                    : undefined
                }
              >
                <div className={styles.taskCardHead}>
                  <div>
                    <span className={styles.taskKind} data-kind={task.kind}>
                      <TaskKindIcon kind={task.kind} />
                      <span>{STUDIO_TASK_KIND_LABELS[task.kind]}</span>
                    </span>
                    {task.target.label && <strong className={styles.taskTarget}>{task.target.label}</strong>}
                  </div>
                  <div className={styles.taskHeadBadges}>
                    {creditBadge && (
                      <span
                        className={creditBadge.unpriced ? styles.unpricedBadge : styles.taskCreditBadge}
                        data-studio-task-credit-badge
                      >
                        {creditBadge.label}
                      </span>
                    )}
                    <span className={styles.taskStatusBadge} data-tone={tone}>
                      {STUDIO_TASK_STATUS_LABELS[task.status]}
                    </span>
                  </div>
                </div>

                {(progressLabel || task.progress.pct !== null) && (
                  <div className={styles.taskProgress}>
                    {task.progress.pct !== null && (
                      <div className={styles.progressTrack} aria-hidden="true">
                        <div
                          className={styles.progressFill}
                          data-tone={tone}
                          style={{ width: `${Math.max(2, Math.min(100, task.progress.pct))}%` }}
                        />
                      </div>
                    )}
                    {progressLabel && <span>{progressLabel}</span>}
                  </div>
                )}

                {task.failure && <p className={styles.taskFailure}>{task.failure}</p>}

                <div className={styles.taskCardFoot}>
                  <span className={styles.taskMeta}>
                    {costLabel ? `${costLabel} · ` : ""}
                    {new Date(task.updatedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                  </span>
                  <div className={styles.taskActions}>
                    {task.kind === "render_export" && task.status === "succeeded" && (
                      <button
                        type="button"
                        className={styles.primarySmall}
                        disabled={busy}
                        onClick={() => void handleDownloadRender(task)}
                      >
                        <DownloadIcon size={12} /> Download
                      </button>
                    )}
                    {isRender && task.retryable && (
                      <button
                        type="button"
                        className={styles.subtleButton}
                        disabled={busy}
                        onClick={() => void handleRenderAction(task, "retry")}
                      >
                        Retry
                      </button>
                    )}
                    {isRender && task.cancellable && (
                      <button
                        type="button"
                        className={styles.subtleButton}
                        disabled={busy}
                        onClick={() => void handleRenderAction(task, "cancel")}
                      >
                        Cancel
                      </button>
                    )}
                    {task.kind === "audio_track" && task.retryable && task.target.trackId && (
                      <button
                        type="button"
                        className={styles.subtleButton}
                        disabled={busy}
                        onClick={() => void handleRetryAudio(task)}
                      >
                        Retry clips
                      </button>
                    )}
                    {task.kind === "visual_scene" && onJumpToVisual && (
                      <button
                        type="button"
                        className={styles.subtleButton}
                        onClick={() => onJumpToVisual(task.target.sceneKey)}
                      >
                        Inspect scene
                      </button>
                    )}
                    {task.kind === "audio_clip_retake" && onJumpToAudioBeat && (
                      <button
                        type="button"
                        className={styles.subtleButton}
                        onClick={() => onJumpToAudioBeat(task.target.momentId)}
                      >
                        Open beat audio
                      </button>
                    )}
                    {task.kind === "house_cut" && onJumpToHouseCuts && (
                      <button
                        type="button"
                        className={styles.subtleButton}
                        onClick={onJumpToHouseCuts}
                      >
                        Open Cuts
                      </button>
                    )}
                  </div>
                </div>
              </article>
            );
          })
        )}
      </div>
    </aside>
  );
}
