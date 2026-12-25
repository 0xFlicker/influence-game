"use client";

import Link from "next/link";
import { useEffect, useId, useRef } from "react";
import { gameHref, gameReplayHref } from "@/lib/game-links";
import type { UserProductionTaskItem } from "@/lib/production-upgrade-api";

export interface ProductionTasksModalProps {
  tasks: UserProductionTaskItem[];
  onClose: () => void;
  onUpgradeGame: (task: UserProductionTaskItem) => void;
}

/**
 * When retrying an incomplete (`failed`) task, default the upgrade modal selection
 * strictly to the modality (or modalities) that actually failed so retrying an audio
 * task does not pre-select visuals (and vice versa).
 */
export function resolveTaskRetrySelection(
  task: UserProductionTaskItem,
): { audio: boolean; visuals: boolean } | undefined {
  if (task.status !== "failed") return undefined;
  const audioFailed = task.audio?.status === "failed";
  const visualsFailed = (task.visuals?.failed ?? 0) > 0;
  if (!audioFailed && !visualsFailed) return undefined;
  return { audio: audioFailed, visuals: visualsFailed };
}

export function formatProductionTaskSummary(task: UserProductionTaskItem): string {
  const parts: string[] = [];
  if (task.visuals) {
    if (task.visuals.active > 0) {
      parts.push(`Visuals ${task.visuals.ready}/${task.visuals.total} scenes`);
    } else if (task.visuals.failed > 0) {
      parts.push(
        task.reconciling
          ? `Visuals ${task.visuals.ready}/${task.visuals.total} (reconciling)`
          : `Visuals ${task.visuals.ready}/${task.visuals.total} (${task.visuals.failed} incomplete)`,
      );
    } else {
      parts.push(`Visuals ready (${task.visuals.ready}/${task.visuals.total})`);
    }
  }
  if (task.audio) {
    const readyClips = task.audio.readyClips ?? 0;
    const totalClips = task.audio.totalClips ?? 0;
    if (task.audio.status === "queued") {
      parts.push(totalClips > 0 ? `Audio queued (${readyClips}/${totalClips} clips)` : "Audio queued");
    } else if (task.audio.status === "running") {
      parts.push(
        totalClips > 0 ? `Audio ${readyClips}/${totalClips} clips` : "Audio generating…",
      );
    } else if (task.audio.status === "failed") {
      parts.push(
        totalClips > 0 ? `Audio ${readyClips}/${totalClips} clips (incomplete)` : "Audio failed",
      );
    } else {
      parts.push(totalClips > 0 ? `Audio ready (${totalClips} clips)` : "Audio ready");
    }
  }
  return parts.join(" · ") || "Production updated";
}

export function ProductionTasksModal({
  tasks,
  onClose,
  onUpgradeGame,
}: ProductionTasksModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    if (dialog && typeof dialog.showModal === "function" && !dialog.open) {
      dialog.showModal();
    }
    document.body.style.overflow = "hidden";
    return () => {
      if (dialog && typeof dialog.close === "function" && dialog.open) {
        dialog.close();
      }
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="m-auto w-[min(560px,calc(100%-2rem))] max-h-[85dvh] overflow-y-auto rounded-2xl border border-amber-400/25 bg-[#14110e] p-6 text-left text-[#efe8dc] shadow-2xl backdrop:bg-black/75"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[#d6b579]">
            ✨ Your production tasks
          </p>
          <h2 id={titleId} className="mt-1 font-serif text-2xl text-[#f7efe2]">
            Visuals &amp; audio upgrades
          </h2>
          <p className="mt-1 text-xs text-[#b9aa95]">
            Active and recent upgrades from the last 7 days.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close production tasks"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[#65513a] text-[#e9d1aa] transition-colors hover:bg-white/5"
        >
          ×
        </button>
      </div>

      <div className="mt-5 space-y-3">
        {tasks.length === 0 ? (
          <p className="py-6 text-center text-sm text-[#b9aa95]">
            No active or recent production tasks.
          </p>
        ) : (
          <ul className="space-y-3">
            {tasks.map((task) => {
              const visualsPct =
                task.visuals && task.visuals.total > 0
                  ? Math.round((task.visuals.ready / task.visuals.total) * 100)
                  : null;
              const audioTotal = task.audio?.totalClips ?? 0;
              const audioReady = task.audio?.readyClips ?? 0;
              const audioActive =
                task.audio?.status === "queued" || task.audio?.status === "running";
              const audioPct =
                audioActive && audioTotal > 0
                  ? Math.round((audioReady / audioTotal) * 100)
                  : null;
              const visualsActive = (task.visuals?.active ?? 0) > 0;
              return (
                <li
                  key={task.gameId}
                  className="rounded-xl border border-[#403528] bg-white/[0.025] p-4 space-y-2.5"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <Link
                        href={gameHref(task.gameSlug)}
                        onClick={onClose}
                        className="font-serif text-lg text-[#f7efe2] hover:underline underline-offset-4"
                      >
                        {task.gameTitle}
                      </Link>
                      <p className="mt-0.5 text-xs text-[#b9aa95]">
                        {formatProductionTaskSummary(task)}
                      </p>
                    </div>
                    <span
                      className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                        task.status === "active"
                          ? "border border-amber-400/40 bg-amber-950/40 text-amber-200"
                          : task.status === "failed"
                            ? "border border-red-400/40 bg-red-950/40 text-red-200"
                            : "border border-emerald-400/40 bg-emerald-950/40 text-emerald-200"
                      }`}
                    >
                      {task.status === "active"
                        ? "Producing…"
                        : task.status === "failed"
                          ? task.reconciling
                            ? "Reconciling"
                            : "Incomplete"
                          : "Ready ✓"}
                    </span>
                  </div>

                  {task.status === "active" && (visualsActive || audioActive) && (
                    <div className="space-y-2">
                      {visualsActive && visualsPct !== null && (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-[11px] text-[#b9aa95]">
                            <span>Visual scenes</span>
                            <span className="font-mono text-[#f4dfbd]">
                              {task.visuals!.ready}/{task.visuals!.total} ({visualsPct}%)
                            </span>
                          </div>
                          <div
                            className="h-1.5 w-full overflow-hidden rounded-full bg-white/10"
                            role="progressbar"
                            aria-valuenow={visualsPct}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-label={`Visual scenes progress for ${task.gameTitle}`}
                          >
                            <div
                              className="h-full rounded-full bg-[#d6b579] transition-all duration-300"
                              style={{ width: `${Math.max(4, visualsPct)}%` }}
                            />
                          </div>
                        </div>
                      )}
                      {audioActive && (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-[11px] text-[#b9aa95]">
                            <span>Voice audio</span>
                            <span className="font-mono text-[#f4dfbd]">
                              {audioTotal > 0
                                ? `${audioReady}/${audioTotal} clips (${audioPct}%)`
                                : task.audio?.status === "queued"
                                  ? "Queued…"
                                  : "Starting…"}
                            </span>
                          </div>
                          <div
                            className="h-1.5 w-full overflow-hidden rounded-full bg-white/10"
                            role="progressbar"
                            aria-valuenow={audioPct ?? 0}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-label={`Voice audio progress for ${task.gameTitle}`}
                          >
                            <div
                              className={`h-full rounded-full bg-[#d6b579] transition-all duration-300 ${
                                audioPct === null || audioPct === 0 ? "animate-pulse" : ""
                              }`}
                              style={{ width: `${Math.max(4, audioPct ?? 6)}%` }}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-3 pt-1 text-xs">
                    <Link
                      href={gameReplayHref(task.gameSlug)}
                      onClick={onClose}
                      className="text-[#e0c79e] underline underline-offset-4 hover:text-[#f7efe2]"
                    >
                      Watch replay →
                    </Link>
                    {task.status !== "active" && (
                      <button
                        type="button"
                        onClick={() => onUpgradeGame(task)}
                        className="text-[#c8bba8] hover:text-[#f7efe2] underline underline-offset-4"
                      >
                        {task.status === "failed" ? "Retry remaining ✨" : "Check / add remaining ✨"}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="mt-5 flex justify-end border-t border-[#3a3126] pt-4">
        <button
          type="button"
          onClick={onClose}
          className="influence-button-quiet rounded-lg px-4 py-2 text-xs"
        >
          Close
        </button>
      </div>
    </dialog>
  );
}
