"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery } from "@tanstack/react-query";
import { HouseSelect, type HouseSelectBadgeTone, type HouseSelectOption } from "@/components/house-select";
import { ModelCombobox } from "@/components/model-combobox";
import { modelRateLabel } from "@/components/model-pricing";
import { resolveApiUrl } from "@/lib/api";
import {
  buildStreamPath, getPuzzlerBuildActivity, getPuzzlerBuildTrace,
  type PuzzlerBuild, type PuzzlerBuildActivityEntry, type PuzzlerBuildActivityKind,
  type PuzzlerBuildActivityResponse, type PuzzlerBuildControlPayload, type PuzzlerBuildCostPhase,
  type PuzzlerBuilderModel, type PuzzlerBuildPhaseCostEntry, type PuzzlerBuildReasoningEffort,
} from "@/lib/puzzler-api";
import { BuildCheckpoints } from "./build-checkpoints";
import { reasoningOptions } from "./build-form";

const costFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
const tokenFmt = new Intl.NumberFormat("en-US");

export const stageLabels: Record<PuzzlerBuild["stage"], string> = {
  designing: "Designing rules",
  specifying_tests: "Writing checks",
  authoring: "Codex authoring",
  compiling: "Compiling",
  checking: "Running checks",
  review_ready: "Ready for review",
  needs_revision: "Needs action",
  failed: "Failed",
  interrupted: "Stopping",
  cancelled: "Cancelled",
};

export const authoringPhaseLabels: Record<NonNullable<PuzzlerBuild["authoringPhase"]>, string> = {
  engine: "Engine",
  engine_critic: "Engine critic",
  rendering: "Presentation",
  visual_critic: "Visual critic",
};

export const costPhaseLabels: Record<PuzzlerBuildCostPhase, string> = {
  naming: "Session naming",
  planning: "Planning",
  audit: "Audit",
  engine: "Engine",
  engine_critic: "Engine Critic",
  rendering: "Rendering",
  visual_critic: "Visual Critic",
  room_backgrounds: "Room Backgrounds",
  qualification_playtest: "Qualification Playtest",
};

export function isActiveBuild(build: PuzzlerBuild): boolean {
  return ["designing", "specifying_tests", "authoring", "compiling", "checking", "interrupted"].includes(build.stage);
}

export function buildDisplayName(build: PuzzlerBuild): string {
  return build.sessionTitle
    || build.title
    || (isActiveBuild(build) ? "Naming session…" : build.baseVersionDigest ? "Rules revision session" : "Untitled game session");
}

export function stageBadgeTone(stage: PuzzlerBuild["stage"]): HouseSelectBadgeTone {
  if (stage === "review_ready") return "emerald";
  if (stage === "failed") return "red";
  if (stage === "needs_revision" || stage === "interrupted") return "amber";
  if (stage === "cancelled") return "neutral";
  return "cyan";
}

function formatDurationMs(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m ${String(secs).padStart(2, "0")}s`;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

function formatRelativeAgo(iso: string | undefined, nowMs: number): string {
  if (!iso) return "—";
  const diff = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 1000));
  if (diff < 5) return "just now";
  if (diff < 60) return `${diff}s ago`;
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m ago`;
}

export function effectivePhaseCost(entry: PuzzlerBuildPhaseCostEntry): number {
  if (entry.effectiveCostUsd !== undefined) return entry.effectiveCostUsd;
  if (entry.reportedSpendUsd !== null && entry.reportedSpendUsd > 0) {
    return Math.max(entry.estimatedCostUsd, entry.reportedSpendUsd);
  }
  return entry.estimatedCostUsd;
}

/**
 * Subscribe to the authenticated SSE build stream while active or inspecting,
 * seamlessly falling back to polled activity reads.
 */
export function useBuildLiveFeed(
  build: PuzzlerBuild,
  enabled: boolean,
  onBuildUpdate: (next: PuzzlerBuild) => void,
) {
  const active = isActiveBuild(build);
  const [streamedActivity, setStreamedActivity] = useState<PuzzlerBuildActivityResponse | null>(null);
  const [streamConnected, setStreamConnected] = useState(false);
  const onUpdateRef = useRef(onBuildUpdate);
  useEffect(() => {
    onUpdateRef.current = onBuildUpdate;
  }, [onBuildUpdate]);

  useEffect(() => {
    if (!enabled || !active || typeof EventSource === "undefined") {
      return;
    }
    let closed = false;
    const url = resolveApiUrl(buildStreamPath(build.id));
    const source = new EventSource(url, { withCredentials: true });
    const handlePayload = (event: MessageEvent) => {
      if (closed) return;
      try {
        const parsed = JSON.parse(event.data) as { build?: PuzzlerBuild; activity?: PuzzlerBuildActivityResponse };
        if (parsed.build) onUpdateRef.current(parsed.build);
        if (parsed.activity) setStreamedActivity(parsed.activity);
      } catch {
        // Ignore malformed SSE payload
      }
    };
    source.addEventListener("open", () => { if (!closed) setStreamConnected(true); });
    source.addEventListener("snapshot", handlePayload as EventListener);
    source.addEventListener("update", handlePayload as EventListener);
    source.addEventListener("error", () => { if (!closed) setStreamConnected(false); });
    return () => {
      closed = true;
      setStreamConnected(false);
      source.close();
    };
  }, [build.id, active, enabled]);

  const effectiveStreamConnected = enabled && active && streamConnected;

  const polled = useQuery({
    queryKey: ["admin", "puzzler-build-activity", build.id],
    enabled: enabled && (!effectiveStreamConnected || !active),
    retry: false,
    queryFn: ({ signal }) => getPuzzlerBuildActivity(build.id, signal),
    refetchInterval: active && !effectiveStreamConnected ? 4000 : false,
  });

  const activity = streamedActivity && streamedActivity.buildId === build.id
    ? streamedActivity
    : polled.data;

  return {
    entries: activity?.entries ?? [],
    queuedSteering: activity?.queuedSteering ?? null,
    updatedAt: activity?.updatedAt ?? build.live?.updatedAt,
    streamConnected: effectiveStreamConnected,
    loading: !activity && polled.isPending,
    error: polled.error instanceof Error ? polled.error.message : null,
  };
}

function useClockTick(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [enabled]);
  return now;
}

const badgeToneClasses: Record<HouseSelectBadgeTone, string> = {
  cyan: "border-cyan-400/35 bg-cyan-400/10 text-cyan-100",
  emerald: "border-emerald-400/35 bg-emerald-400/10 text-emerald-100",
  amber: "border-amber-400/35 bg-amber-400/10 text-amber-100",
  red: "border-red-400/35 bg-red-400/10 text-red-100",
  neutral: "border-white/15 bg-white/5 text-white/75",
};

const statusDotClasses: Record<HouseSelectBadgeTone, string> = {
  cyan: "bg-cyan-300",
  emerald: "bg-emerald-400",
  amber: "bg-amber-300",
  red: "bg-red-400",
  neutral: "bg-white/40",
};

function shortModelName(model?: string): string {
  if (!model) return "—";
  return model.includes(":") ? model.split(":")[1]! : model;
}

export function BuildCostBreakdownTable({ entries, totalBuildCostUsd }: {
  entries: readonly PuzzlerBuildPhaseCostEntry[];
  totalBuildCostUsd?: number;
}) {
  const totalCalls = entries.reduce((sum, item) => sum + item.calls, 0);
  const totalEstimated = entries.reduce((sum, item) => sum + item.estimatedCostUsd, 0);
  const totalReported = entries.reduce((sum, item) => sum + (item.reportedSpendUsd ?? 0), 0);
  const totalEffective = entries.reduce((sum, item) => sum + effectivePhaseCost(item), 0);
  const hasReported = entries.some(item => item.reportedSpendUsd !== null);
  const totalUnpriced = entries.reduce((sum, item) => sum + item.unpricedCalls, 0);

  return <section aria-label="Build cost breakdown" className="overflow-x-auto rounded-lg border border-white/10 bg-white/[0.02] p-3">
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-xs font-medium uppercase tracking-wider text-white/70">Cost accounting by phase</h3>
      {totalBuildCostUsd !== undefined && (
        <span className="font-mono text-xs tabular-nums text-white/80">Reconciled total: {costFmt.format(Math.max(totalBuildCostUsd, totalEffective))}</span>
      )}
    </div>
    <table className="w-full border-collapse text-left text-xs text-white/80">
      <thead>
        <tr className="border-b border-white/10 text-white/60">
          <th className="py-1.5 pr-3 font-medium">Phase</th>
          <th className="py-1.5 pr-3 font-medium">Model</th>
          <th className="py-1.5 pr-3 text-right font-medium">Calls</th>
          <th className="py-1.5 pr-3 text-right font-medium">Tokens (in / cached / out / reason)</th>
          <th className="py-1.5 pr-3 text-right font-medium">Token est.</th>
          <th className="py-1.5 pr-3 text-right font-medium">Reported</th>
          <th className="py-1.5 text-right font-medium">Effective</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-white/5 tabular-nums">
        {entries.map((entry, index) => <tr key={`${entry.phase}-${entry.model}-${index}`}>
          <td className="py-1.5 pr-3 font-medium text-white">{costPhaseLabels[entry.phase]}</td>
          <td className="py-1.5 pr-3 font-mono text-[11px] text-white/75">{shortModelName(entry.model)}</td>
          <td className="py-1.5 pr-3 text-right">{entry.calls}{entry.unpricedCalls > 0 ? <span className="text-amber-200"> ({entry.unpricedCalls} unpriced)</span> : ""}</td>
          <td className="py-1.5 pr-3 text-right font-mono text-[11px] text-white/70">
            {entry.promptTokens + entry.completionTokens + entry.reasoningTokens > 0
              ? `${tokenFmt.format(entry.promptTokens)} / ${tokenFmt.format(entry.cachedTokens)} / ${tokenFmt.format(entry.completionTokens)} / ${tokenFmt.format(entry.reasoningTokens)}`
              : "—"}
          </td>
          <td className="py-1.5 pr-3 text-right">{entry.estimatedCostUsd > 0 ? costFmt.format(entry.estimatedCostUsd) : "—"}</td>
          <td className="py-1.5 pr-3 text-right">{entry.reportedSpendUsd !== null ? costFmt.format(entry.reportedSpendUsd) : "—"}</td>
          <td className="py-1.5 text-right font-medium text-white">{costFmt.format(effectivePhaseCost(entry))}</td>
        </tr>)}
      </tbody>
      <tfoot className="tabular-nums">
        <tr className="border-t border-white/15 font-medium text-white">
          <td className="pt-2 pr-3" colSpan={2}>Total</td>
          <td className="pt-2 pr-3 text-right">{totalCalls}{totalUnpriced > 0 ? ` (${totalUnpriced} unpriced)` : ""}</td>
          <td className="pt-2 pr-3 text-right" />
          <td className="pt-2 pr-3 text-right">{costFmt.format(totalEstimated)}</td>
          <td className="pt-2 pr-3 text-right">{hasReported ? costFmt.format(totalReported) : "—"}</td>
          <td className="pt-2 text-right">{costFmt.format(totalEffective)}</td>
        </tr>
      </tfoot>
    </table>
  </section>;
}

/**
 * Compact operational summary inside the existing Puzzler builder panel,
 * with live metrics, recent command/activity preview, quick controls, and fullscreen pop-out.
 */
export function BuildSessionSummaryCard({
  build,
  entries,
  streamConnected,
  busy,
  onControl,
  onOpenConsole,
}: {
  build: PuzzlerBuild;
  entries: readonly PuzzlerBuildActivityEntry[];
  streamConnected: boolean;
  busy: boolean;
  onControl: (payload: PuzzlerBuildControlPayload) => void;
  onOpenConsole: (initialTab?: ConsoleTab) => void;
}) {
  const active = isActiveBuild(build);
  const warm = build.live?.workspaceStatus === "warm_paused" || build.live?.workspaceStatus === "warm_timeout";
  const now = useClockTick(active || warm);
  const live = build.live;
  const deadlineMs = live?.workspaceDeadlineAt ? new Date(live.workspaceDeadlineAt).getTime() : null;
  const remainingMs = deadlineMs !== null ? deadlineMs - now : null;
  const expiresMs = live?.workspaceExpiresAt ? new Date(live.workspaceExpiresAt).getTime() : null;
  const warmRemainingMs = expiresMs !== null ? expiresMs - now : null;
  const elapsedMs = now - new Date(build.createdAt).getTime();
  const budgetPct = build.maxBuildCostUsd && build.maxBuildCostUsd > 0
    ? Math.min(100, Math.round((build.estimatedCostUsd / build.maxBuildCostUsd) * 100))
    : null;
  const tone = stageBadgeTone(build.stage);
  const canContinue = ["needs_revision", "failed"].includes(build.stage) && Boolean(build.rules?.length || build.attempt > 0 || live?.hasWipSnapshot);
  const recentEntries = entries.slice(-3);

  return (
    <section aria-label="Agentic session status" className="rounded-xl border border-white/12 bg-black/35 p-4 space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${badgeToneClasses[tone]}`}>
            <span className={`h-1.5 w-1.5 rounded-full ${statusDotClasses[tone]} ${active ? "animate-pulse" : ""}`} />
            {build.authoringPhase && ["authoring", "compiling", "checking"].includes(build.stage)
              ? `${stageLabels[build.stage]} · ${authoringPhaseLabels[build.authoringPhase]}`
              : stageLabels[build.stage]}
          </span>
          {live?.activeModel && (
            <span className="rounded-md border border-white/10 bg-white/[0.04] px-2 py-0.5 font-mono text-[11px] text-white/80">
              {shortModelName(live.activeModel)} · {live.activeReasoning ?? "medium"}
            </span>
          )}
          {active && (
            <span className="text-[11px] text-white/55">
              {streamConnected ? "Live SSE" : "Polling"} · updated {formatRelativeAgo(live?.lastActivityAt ?? live?.updatedAt, now)}
            </span>
          )}
          {warm && (
            <span className="rounded-md border border-amber-400/30 bg-amber-400/10 px-2 py-0.5 text-[11px] text-amber-100">
              Warm workspace{warmRemainingMs && warmRemainingMs > 0 ? ` · ~${formatDurationMs(warmRemainingMs)} idle left` : ""}
            </span>
          )}
          {live?.hasWipSnapshot && (
            <span className="rounded-md border border-emerald-400/30 bg-emerald-400/10 px-2 py-0.5 text-[11px] text-emerald-100">
              WIP snapshot saved
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            href={`/admin/puzzler/builds/${encodeURIComponent(build.id)}`}
            className="inline-flex items-center gap-1 rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1.5 text-xs font-medium text-white/85 transition hover:border-white/30 hover:bg-white/[0.08] hover:text-white"
          >
            Open session ↗
          </Link>
          <button
            type="button"
            onClick={() => onOpenConsole("stream")}
            className="inline-flex items-center gap-1.5 rounded-md border border-indigo-400/40 bg-indigo-500/15 px-3 py-1.5 text-xs font-medium text-indigo-100 transition hover:border-indigo-300/60 hover:bg-indigo-500/25"
          >
            <svg width="13" height="13" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <path d="M12.5 3.5h4v4M7.5 16.5h-4v-4M16.5 3.5l-5 5M3.5 16.5l5-5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Open full console
          </button>
        </div>
      </div>

      {/* Key telemetry metrics */}
      <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4 tabular-nums">
        <div className="rounded-lg border border-white/10 bg-white/[0.025] px-3 py-2">
          <div className="text-[11px] uppercase tracking-wider text-white/55">
            {active && remainingMs !== null ? "Time remaining" : "Elapsed / window"}
          </div>
          <div className={`mt-0.5 text-sm font-semibold ${active && remainingMs !== null && remainingMs < 5 * 60_000 ? "text-amber-200" : "text-white"}`}>
            {active && remainingMs !== null
              ? (remainingMs > 0 ? formatDurationMs(remainingMs) : "Closing turn…")
              : `${formatDurationMs(elapsedMs)} · ${build.maxWorkspaceMinutes ?? 45}m window`}
          </div>
          <div className="mt-0.5 truncate text-[11px] text-white/55">
            {live?.liveStep ?? stageLabels[build.stage]}
          </div>
        </div>

        <div className="rounded-lg border border-white/10 bg-white/[0.025] px-3 py-2">
          <div className="text-[11px] uppercase tracking-wider text-white/55">Spend & budget</div>
          <div className="mt-0.5 flex items-baseline justify-between gap-2">
            <span className="text-sm font-semibold text-white">{costFmt.format(build.estimatedCostUsd)}</span>
            <span className="text-[11px] text-white/60">
              {build.maxBuildCostUsd !== undefined ? `/ ${costFmt.format(build.maxBuildCostUsd)}` : "No limit"}
            </span>
          </div>
          {budgetPct !== null ? (
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
              <div
                className={`h-full rounded-full transition-all ${budgetPct >= 90 ? "bg-amber-400" : "bg-indigo-400"}`}
                style={{ width: `${budgetPct}%` }}
              />
            </div>
          ) : (
            <div className="mt-0.5 text-[11px] text-white/50">
              {build.unpricedAttempts > 0 ? `${build.unpricedAttempts} unpriced` : "Sandbox fee separate"}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-white/10 bg-white/[0.025] px-3 py-2">
          <div className="text-[11px] uppercase tracking-wider text-white/55">Activity & tokens</div>
          <div className="mt-0.5 text-sm font-semibold text-white">
            {live?.liveItemCount ?? entries.length} events
          </div>
          <div className="mt-0.5 truncate font-mono text-[11px] text-white/55">
            {live && (live.liveTokens.prompt + live.liveTokens.completion > 0)
              ? `${tokenFmt.format(live.liveTokens.prompt)} in · ${tokenFmt.format(live.liveTokens.completion)} out`
              : `Submissions ${build.attempt}/${build.maxBuildAttempts}`}
          </div>
        </div>

        <div className="rounded-lg border border-white/10 bg-white/[0.025] px-3 py-2">
          <div className="text-[11px] uppercase tracking-wider text-white/55">Latest command</div>
          <div className="mt-0.5 truncate font-mono text-xs text-cyan-100" title={live?.liveLastCommand}>
            {live?.liveLastCommand ? `$ ${live.liveLastCommand}` : "Waiting for sandbox command…"}
          </div>
          <div className="mt-0.5 text-[11px] text-white/55">
            {live?.hasTrace ? "OTLP trace captured" : active ? "Streaming telemetry" : "Session telemetry"}
          </div>
        </div>
      </div>

      {/* Compact recent feed preview */}
      {recentEntries.length > 0 && (
        <div className="rounded-lg border border-white/10 bg-black/45 px-3 py-2 space-y-1.5">
          {recentEntries.map(entry => (
            <div key={entry.id} className="flex items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <ActivityKindPill kind={entry.kind} status={entry.status} />
                <span className={`truncate ${entry.kind === "command" ? "font-mono text-cyan-100/90" : "text-white/80"}`}>
                  {entry.kind === "command" ? `$ ${entry.title}` : entry.title}
                </span>
              </div>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-white/45">
                {entry.durationMs != null ? `${(entry.durationMs / 1000).toFixed(1)}s` : formatRelativeAgo(entry.at, now)}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Quick inline operator actions */}
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {build.stage === "authoring" && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => onControl({ action: "extend_time", addMinutes: 15 })}
              className="influence-button-secondary rounded-md px-2.5 py-1.5 text-xs"
            >
              +15m
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => onControl({ action: "extend_time", addMinutes: 30 })}
              className="influence-button-secondary rounded-md px-2.5 py-1.5 text-xs"
            >
              +30m
            </button>
            <button
              type="button"
              disabled={busy || Boolean(live?.pauseRequested)}
              onClick={() => onControl({ action: "pause" })}
              className="rounded-md border border-amber-400/35 bg-amber-400/10 px-2.5 py-1.5 text-xs font-medium text-amber-100 transition hover:bg-amber-400/20 disabled:opacity-50"
            >
              {live?.pauseRequested ? "Pausing & snapshotting…" : "Pause & snapshot"}
            </button>
          </>
        )}
        {canContinue && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => onControl({ action: "continue", addMinutes: 30 })}
              className="influence-button-primary rounded-md px-3 py-1.5 text-xs font-medium"
            >
              Continue session (+30m)
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => onOpenConsole("stream")}
              className="influence-button-secondary rounded-md px-2.5 py-1.5 text-xs"
            >
              Steer / switch model…
            </button>
          </>
        )}
        {!active && live?.hasWipSnapshot && (
          <button
            type="button"
            onClick={() => onOpenConsole("checkpoints")}
            className="influence-button-secondary rounded-md px-2.5 py-1.5 text-xs"
          >
            Inspect WIP snapshot
          </button>
        )}
        {!active && live?.hasTrace && (
          <button
            type="button"
            onClick={() => onOpenConsole("trace")}
            className="influence-button-quiet rounded-md px-2.5 py-1.5 text-xs"
          >
            Debug trace
          </button>
        )}
      </div>
    </section>
  );
}

export type ConsoleTab = "stream" | "checkpoints" | "accounting" | "trace";

const continueMinutesOptions: readonly HouseSelectOption[] = [
  { value: "15", label: "+15 min" },
  { value: "30", label: "+30 min", badge: "Default", badgeTone: "cyan" },
  { value: "45", label: "+45 min" },
  { value: "60", label: "+60 min" },
  { value: "90", label: "+90 min" },
  { value: "120", label: "+120 min" },
];

export function BuildSessionConsoleModal({
  build,
  entries,
  streamConnected,
  eligibleModels,
  available,
  busy,
  initialTab = "stream",
  controlError,
  onControl,
  onCancel,
  onAccepted,
  onClose,
}: {
  build: PuzzlerBuild;
  entries: readonly PuzzlerBuildActivityEntry[];
  streamConnected: boolean;
  eligibleModels?: PuzzlerBuilderModel[];
  available: boolean;
  busy: boolean;
  initialTab?: ConsoleTab;
  controlError?: string | null;
  onControl: (payload: PuzzlerBuildControlPayload) => Promise<void> | void;
  onCancel: () => void;
  onAccepted: (next: PuzzlerBuild) => Promise<void>;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<ConsoleTab>(initialTab);
  const [filter, setFilter] = useState<"all" | PuzzlerBuildActivityKind>("all");
  const [autoScroll, setAutoScroll] = useState(true);
  const feedRef = useRef<HTMLDivElement | null>(null);

  const active = isActiveBuild(build);
  const warm = build.live?.workspaceStatus === "warm_paused" || build.live?.workspaceStatus === "warm_timeout";
  const now = useClockTick(true);
  const live = build.live;
  const deadlineMs = live?.workspaceDeadlineAt ? new Date(live.workspaceDeadlineAt).getTime() : null;
  const remainingMs = deadlineMs !== null ? deadlineMs - now : null;
  const expiresMs = live?.workspaceExpiresAt ? new Date(live.workspaceExpiresAt).getTime() : null;
  const warmRemainingMs = expiresMs !== null ? expiresMs - now : null;
  const tone = stageBadgeTone(build.stage);
  const canContinue = ["needs_revision", "failed"].includes(build.stage) && Boolean(build.rules?.length || build.attempt > 0 || live?.hasWipSnapshot);

  // Live control state
  const [budgetInput, setBudgetInput] = useState(build.maxBuildCostUsd !== undefined ? String(build.maxBuildCostUsd) : "");
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [continueMinutes, setContinueMinutes] = useState("30");
  const [steeringNote, setSteeringNote] = useState("");
  const currentPhaseModel = build.authoringPhase === "rendering"
    ? (build.models?.rendering ?? live?.activeModel ?? "")
    : (build.models?.engine ?? live?.activeModel ?? "");
  const currentPhaseReasoning: PuzzlerBuildReasoningEffort = build.authoringPhase === "rendering"
    ? (build.reasoning?.rendering ?? live?.activeReasoning ?? "medium")
    : (build.reasoning?.engine ?? live?.activeReasoning ?? "medium");
  const [nextModel, setNextModel] = useState(currentPhaseModel);
  const [nextReasoning, setNextReasoning] = useState<PuzzlerBuildReasoningEffort>(currentPhaseReasoning);

  const modelChoices = useMemo(() => (eligibleModels ?? []).map(item => ({
    value: item.catalogId,
    label: item.displayName,
    detail: item.rateCard ? modelRateLabel(item.rateCard) : undefined,
  })), [eligibleModels]);

  // Escape to close + lock body scroll
  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const filteredEntries = useMemo(() => (
    filter === "all" ? entries : entries.filter(item => item.kind === filter)
  ), [entries, filter]);

  useEffect(() => {
    if (autoScroll && tab === "stream" && feedRef.current) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight;
    }
  }, [filteredEntries.length, autoScroll, tab]);

  const traceQuery = useQuery({
    queryKey: ["admin", "puzzler-build-trace", build.id],
    enabled: tab === "trace",
    retry: false,
    queryFn: ({ signal }) => getPuzzlerBuildTrace(build.id, signal),
  });

  const downloadTrace = useMutation({
    mutationFn: async () => {
      const data = traceQuery.data ?? await getPuzzlerBuildTrace(build.id);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `puzzler-build-${build.id}-trace.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    },
  });

  function submitBudgetUpdate(remove: boolean) {
    setBudgetError(null);
    if (remove) {
      setBudgetInput("");
      void onControl({ action: "update_budget", maxBuildCostUsd: null });
      return;
    }
    const parsed = Number(budgetInput.trim());
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setBudgetError("Enter a positive USD amount.");
      return;
    }
    void onControl({ action: "update_budget", maxBuildCostUsd: parsed });
  }

  function submitContinue() {
    const payload: PuzzlerBuildControlPayload = {
      action: "continue",
      addMinutes: Number(continueMinutes) || 30,
      ...(nextModel ? { model: nextModel } : {}),
      reasoning: nextReasoning,
      ...(steeringNote.trim() ? { steeringNote: steeringNote.trim() } : {}),
    };
    void Promise.resolve(onControl(payload)).then(() => {
      setSteeringNote("");
    });
  }

  const tabs: Array<{ id: ConsoleTab; label: string; count?: number }> = [
    { id: "stream", label: "Live stream", count: entries.length },
    { id: "checkpoints", label: "Files & WIP snapshots" },
    { id: "accounting", label: "Accounting & config" },
    { id: "trace", label: "Traces & receipts" },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Agentic session console · ${buildDisplayName(build)}`}
      className="fixed inset-0 z-50 flex flex-col bg-[#06060b]/95 text-white backdrop-blur-md"
    >
      {/* Top command header */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-white/12 bg-[#0b0c14] px-4 py-3 sm:px-6">
        <div className="flex flex-wrap items-center gap-3 min-w-0">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-base font-semibold text-white sm:text-lg">{buildDisplayName(build)}</h2>
              <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[11px] text-white/65">#{build.id.slice(0, 8)}</span>
              <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${badgeToneClasses[tone]}`}>
                <span className={`h-1.5 w-1.5 rounded-full ${statusDotClasses[tone]} ${active ? "animate-pulse" : ""}`} />
                {build.authoringPhase && ["authoring", "compiling", "checking"].includes(build.stage)
                  ? `${stageLabels[build.stage]} · ${authoringPhaseLabels[build.authoringPhase]}`
                  : stageLabels[build.stage]}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-white/60">
              {live?.liveStep ?? stageLabels[build.stage]}
              {live?.activeModel ? ` · ${shortModelName(live.activeModel)} (${live.activeReasoning ?? "medium"})` : ""}
              {active ? ` · ${streamConnected ? "SSE live" : "Polling"}` : ""}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 tabular-nums">
          {active && remainingMs !== null && (
            <div className="rounded-md border border-white/12 bg-white/[0.04] px-2.5 py-1 text-xs">
              <span className="text-white/55">Window </span>
              <span className={`font-semibold ${remainingMs < 5 * 60_000 ? "text-amber-200" : "text-cyan-100"}`}>
                {remainingMs > 0 ? formatDurationMs(remainingMs) : "Closing…"}
              </span>
            </div>
          )}
          <div className="rounded-md border border-white/12 bg-white/[0.04] px-2.5 py-1 text-xs">
            <span className="text-white/55">Spend </span>
            <span className="font-semibold text-white">{costFmt.format(build.estimatedCostUsd)}</span>
            {build.maxBuildCostUsd !== undefined && (
              <span className="text-white/55"> / {costFmt.format(build.maxBuildCostUsd)}</span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex items-center gap-1.5 rounded-md border border-white/15 bg-white/[0.06] px-3 py-1.5 text-xs font-medium text-white hover:bg-white/12"
          >
            Close <span className="rounded bg-white/10 px-1 py-0.5 font-mono text-[10px] text-white/65">Esc</span>
          </button>
        </div>
      </header>

      {/* Main split workspace */}
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_360px]">
        {/* Left main panel */}
        <div className="flex min-h-0 flex-col border-b border-white/10 lg:border-b-0 lg:border-r">
          {/* Tabs bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#090a11] px-4 py-2 sm:px-6">
            <div className="flex flex-wrap items-center gap-1" role="tablist">
              {tabs.map(item => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === item.id}
                  onClick={() => setTab(item.id)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                    tab === item.id
                      ? "bg-indigo-500/20 text-indigo-100 border border-indigo-400/40"
                      : "text-white/65 hover:text-white hover:bg-white/[0.05] border border-transparent"
                  }`}
                >
                  {item.label}
                  {item.count !== undefined && (
                    <span className="ml-1.5 rounded-full bg-white/10 px-1.5 py-0.5 font-mono text-[10px] tabular-nums">{item.count}</span>
                  )}
                </button>
              ))}
            </div>

            {tab === "stream" && (
              <div className="flex flex-wrap items-center gap-1.5">
                {(["all", "command", "reasoning", "message", "stage", "control"] as const).map(kind => (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => setFilter(kind)}
                    className={`rounded px-2 py-1 text-[11px] capitalize ${
                      filter === kind ? "bg-white/15 text-white font-medium" : "text-white/55 hover:text-white/85"
                    }`}
                  >
                    {kind}
                  </button>
                ))}
                <label className="ml-2 flex items-center gap-1.5 text-[11px] text-white/65">
                  <input type="checkbox" checked={autoScroll} onChange={e => setAutoScroll(e.target.checked)} />
                  Follow
                </label>
              </div>
            )}
          </div>

          {/* Tab content */}
          {tab === "stream" && (
            <div ref={feedRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6 space-y-2.5">
              {build.diagnostic && (
                <div className="rounded-lg border border-amber-400/35 bg-amber-500/10 p-3 text-xs text-amber-100">
                  <div className="font-semibold uppercase tracking-wider text-[10px] text-amber-200/80">Latest diagnostic</div>
                  <p className="mt-1 whitespace-pre-wrap leading-relaxed">{build.diagnostic}</p>
                </div>
              )}
              {filteredEntries.length === 0 ? (
                <div className="rounded-lg border border-dashed border-white/15 bg-white/[0.02] p-8 text-center text-sm text-white/60">
                  {active ? "Waiting for live agent events… Commands, reasoning summaries, and stage milestones will stream here." : "No activity events match this filter."}
                </div>
              ) : (
                filteredEntries.map(entry => <ActivityTimelineRow key={entry.id} entry={entry} now={now} />)
              )}
            </div>
          )}

          {tab === "checkpoints" && (
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
              <BuildCheckpoints
                build={build}
                canResume={available && ["needs_revision", "failed", "cancelled"].includes(build.stage)}
                defaultOpen
                onAccepted={async next => {
                  await onAccepted(next);
                  setTab("stream");
                }}
              />
            </div>
          )}

          {tab === "accounting" && (
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6 space-y-4">
              {build.costBreakdown?.length ? (
                <BuildCostBreakdownTable entries={build.costBreakdown} totalBuildCostUsd={build.estimatedCostUsd} />
              ) : (
                <p className="text-sm text-white/65">No billed model calls recorded yet.</p>
              )}

              {build.models && (
                <section className="rounded-lg border border-white/10 bg-white/[0.02] p-4 space-y-2.5">
                  <h3 className="text-xs font-medium uppercase tracking-wider text-white/70">Stage models & reasoning</h3>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {(["planning", "engine", "rendering", "validator"] as const).map(role => (
                      <div key={role} className="flex items-center justify-between rounded-md border border-white/10 bg-black/30 px-3 py-2 text-xs">
                        <span className="capitalize text-white/65">{role}</span>
                        <span className="font-mono text-white">
                          {shortModelName(build.models?.[role])} · <span className="text-indigo-200">{build.reasoning?.[role] ?? "medium"}</span>
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              <section className="rounded-lg border border-white/10 bg-white/[0.02] p-4 space-y-2">
                <h3 className="text-xs font-medium uppercase tracking-wider text-white/70">Submitted prompt</h3>
                <p className="whitespace-pre-wrap text-xs leading-relaxed text-white/80">{build.brief}</p>
              </section>
            </div>
          )}

          {tab === "trace" && (
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-medium text-white">Turn receipts & OTLP traces</h3>
                  <p className="text-xs text-white/60">Persisted in private object storage for operator post-mortem debugging.</p>
                </div>
                <button
                  type="button"
                  disabled={downloadTrace.isPending}
                  onClick={() => downloadTrace.mutate()}
                  className="influence-button-secondary rounded-md px-3 py-1.5 text-xs"
                >
                  {downloadTrace.isPending ? "Preparing…" : "Download trace JSON"}
                </button>
              </div>
              {traceQuery.isPending && <p className="text-xs text-white/65">Loading trace records…</p>}
              {traceQuery.isError && <p className="text-xs text-red-200">Could not load traces.</p>}
              {traceQuery.data && (
                <>
                  <div className="space-y-2">
                    <h4 className="text-xs font-medium uppercase tracking-wider text-white/65">
                      Turn receipts ({traceQuery.data.receipts.length})
                    </h4>
                    {traceQuery.data.receipts.length === 0 ? (
                      <p className="text-xs text-white/55">No completed turn receipts recorded yet.</p>
                    ) : (
                      <div className="space-y-2">
                        {traceQuery.data.receipts.map((receipt, idx) => (
                          <div key={`${receipt.turnId ?? idx}-${receipt.capturedAt}`} className="rounded-lg border border-white/10 bg-black/40 p-3 text-xs space-y-1">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-medium text-white">
                                {receipt.phase} · <span className="font-mono text-white/75">{receipt.model ?? "unknown"}</span>
                              </span>
                              <span className="font-mono text-[11px] text-white/60">
                                {receipt.status ?? "unknown"} · {receipt.spendConsumedCents != null ? costFmt.format(receipt.spendConsumedCents / 100) : "no cents"}
                              </span>
                            </div>
                            <div className="font-mono text-[11px] text-white/50">
                              Turn {receipt.turnId ?? "—"} · {new Date(receipt.capturedAt).toLocaleString()}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="space-y-2">
                    <h4 className="text-xs font-medium uppercase tracking-wider text-white/65">
                      Published OTLP traces ({traceQuery.data.traces.length})
                    </h4>
                    {traceQuery.data.traces.length === 0 ? (
                      <p className="text-xs text-white/55">No OTLP traces published by the session yet.</p>
                    ) : (
                      <pre className="max-h-96 overflow-auto rounded-lg border border-white/10 bg-black/60 p-3 font-mono text-[11px] text-white/75">
                        {JSON.stringify(traceQuery.data.traces, null, 2)}
                      </pre>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        {/* Right operator controls sidebar */}
        <aside className="min-h-0 overflow-y-auto bg-[#0a0b12] p-4 space-y-4">
          {controlError && (
            <div role="alert" className="rounded-lg border border-red-400/35 bg-red-500/10 p-2.5 text-xs text-red-100">
              {controlError}
            </div>
          )}

          {/* Time & Workspace window */}
          <section className="rounded-lg border border-white/10 bg-white/[0.02] p-3.5 space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-white/70">Workspace time</h3>
              {live?.workspaceStatus && (
                <span className="font-mono text-[11px] text-white/60">{live.workspaceStatus.replace("_", " ")}</span>
              )}
            </div>
            <div className="text-lg font-semibold tabular-nums text-white">
              {active && remainingMs !== null
                ? (remainingMs > 0 ? `${formatDurationMs(remainingMs)} left` : "Closing turn…")
                : warm && warmRemainingMs !== null && warmRemainingMs > 0
                  ? `Warm (~${formatDurationMs(warmRemainingMs)})`
                  : `${build.maxWorkspaceMinutes ?? 45}m configured`}
            </div>
            {(build.stage === "authoring" || build.stage === "needs_revision") && (
              <div className="grid grid-cols-3 gap-1.5">
                {[15, 30, 60].map(mins => (
                  <button
                    key={mins}
                    type="button"
                    disabled={busy}
                    onClick={() => void onControl({ action: "extend_time", addMinutes: mins })}
                    className="influence-button-secondary rounded-md px-2 py-1.5 text-xs font-medium tabular-nums"
                  >
                    +{mins}m
                  </button>
                ))}
              </div>
            )}
            <p className="text-[11px] text-white/55">
              Time extensions take effect live without interrupting the running Codex turn.
            </p>
          </section>

          {/* Budget controls */}
          <section className="rounded-lg border border-white/10 bg-white/[0.02] p-3.5 space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <h3 className="font-semibold uppercase tracking-wider text-white/70">Soft budget</h3>
              <span className="font-mono tabular-nums text-white/80">
                {costFmt.format(build.estimatedCostUsd)}
                {build.maxBuildCostUsd !== undefined ? ` / ${costFmt.format(build.maxBuildCostUsd)}` : " · unlimited"}
              </span>
            </div>
            <div className="flex gap-1.5">
              <input
                type="number"
                step="0.5"
                min="0.5"
                placeholder="USD limit"
                aria-label="Updated build budget in USD"
                value={budgetInput}
                onChange={e => setBudgetInput(e.target.value)}
                disabled={busy}
                className="min-w-0 flex-1 rounded-md border border-white/20 bg-surface-raised px-2.5 py-1.5 text-xs text-white focus:outline-cyan-300"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => submitBudgetUpdate(false)}
                className="influence-button-secondary rounded-md px-2.5 py-1.5 text-xs"
              >
                Set
              </button>
              {build.maxBuildCostUsd !== undefined && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => submitBudgetUpdate(true)}
                  className="influence-button-quiet rounded-md px-2 py-1.5 text-xs"
                >
                  Clear
                </button>
              )}
            </div>
            {budgetError && <p className="text-[11px] text-red-200">{budgetError}</p>}
          </section>

          {/* Active controls: Pause / Cancel */}
          {active && (
            <section className="rounded-lg border border-white/10 bg-white/[0.02] p-3.5 space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-white/70">Live intervention</h3>
              {build.stage === "authoring" && (
                <button
                  type="button"
                  disabled={busy || Boolean(live?.pauseRequested)}
                  onClick={() => void onControl({ action: "pause" })}
                  className="w-full rounded-md border border-amber-400/40 bg-amber-500/15 px-3 py-2 text-xs font-medium text-amber-100 hover:bg-amber-500/25 disabled:opacity-50"
                >
                  {live?.pauseRequested ? "Pause requested · saving WIP snapshot…" : "Pause & save WIP snapshot"}
                </button>
              )}
              {build.stage !== "interrupted" && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={onCancel}
                  className="w-full rounded-md border border-red-400/30 bg-red-500/10 px-3 py-2 text-xs font-medium text-red-100 hover:bg-red-500/20 disabled:opacity-50"
                >
                  Cancel build & close workspace
                </button>
              )}
            </section>
          )}

          {/* Steer & Continue form when parked */}
          {canContinue && (
            <section className="rounded-lg border border-indigo-400/30 bg-indigo-500/[0.06] p-3.5 space-y-3">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-indigo-100">Continue & steer session</h3>
                <p className="mt-0.5 text-[11px] text-white/65">
                  {warm
                    ? "Resumes directly in the warm /workspace with all files intact (auto-reseeds from WIP snapshot if expired)."
                    : "Reseeds a fresh workspace from the latest saved WIP snapshot or draft while keeping rules, checks, and custom rooms."}
                </p>
              </div>
              {modelChoices.length > 0 && (
                <ModelCombobox
                  label="Model for next turn"
                  options={modelChoices}
                  value={nextModel}
                  disabled={busy}
                  onChange={setNextModel}
                />
              )}
              <div className="grid grid-cols-2 gap-2">
                <HouseSelect
                  label="Reasoning"
                  value={nextReasoning}
                  options={reasoningOptions}
                  disabled={busy}
                  compact
                  minMenuWidth={190}
                  onChange={v => setNextReasoning(v as PuzzlerBuildReasoningEffort)}
                />
                <HouseSelect
                  label="Add window"
                  value={continueMinutes}
                  options={continueMinutesOptions}
                  disabled={busy}
                  compact
                  onChange={setContinueMinutes}
                />
              </div>
              <label className="block text-[11px] font-semibold text-white/70">
                Steering note (optional)
                <textarea
                  rows={3}
                  maxLength={4000}
                  value={steeringNote}
                  onInput={e => setSteeringNote(e.currentTarget.value)}
                  disabled={busy}
                  placeholder="Guide Codex on what to prioritize or fix next…"
                  className="mt-1.5 w-full rounded-md border border-white/20 bg-surface-raised px-2.5 py-2 text-xs text-white focus:outline-cyan-300"
                />
              </label>
              <button
                type="button"
                disabled={busy}
                onClick={submitContinue}
                className="influence-button-primary w-full rounded-md px-3 py-2 text-xs font-medium"
              >
                {busy ? "Continuing…" : `Continue session (+${continueMinutes}m)`}
              </button>
            </section>
          )}

          {/* Explicit workspace discard when warm */}
          {!active && warm && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onControl({ action: "discard_workspace" })}
              className="w-full rounded-md border border-white/15 bg-white/[0.03] px-3 py-2 text-xs text-white/70 hover:bg-white/[0.08] hover:text-white"
            >
              Discard parked workspace
            </button>
          )}
        </aside>
      </div>
    </div>
  );
}

function ActivityKindPill({ kind, status }: { kind: PuzzlerBuildActivityKind; status: PuzzlerBuildActivityEntry["status"] }) {
  const styles: Record<PuzzlerBuildActivityKind, string> = {
    command: status === "failed" ? "bg-red-500/20 text-red-200 border-red-400/35" : status === "in_progress" ? "bg-cyan-500/20 text-cyan-100 border-cyan-400/40" : "bg-cyan-500/10 text-cyan-200 border-cyan-400/25",
    reasoning: "bg-indigo-500/15 text-indigo-200 border-indigo-400/30",
    message: "bg-emerald-500/12 text-emerald-200 border-emerald-400/25",
    stage: "bg-white/10 text-white/80 border-white/15",
    tool: "bg-purple-500/15 text-purple-200 border-purple-400/30",
    snapshot: "bg-emerald-500/15 text-emerald-100 border-emerald-400/35",
    control: "bg-amber-500/15 text-amber-100 border-amber-400/35",
    diagnostic: "bg-red-500/15 text-red-200 border-red-400/35",
  };
  return (
    <span className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide ${styles[kind]}`}>
      {kind}
    </span>
  );
}

function ActivityTimelineRow({ entry, now }: { entry: PuzzlerBuildActivityEntry; now: number }) {
  const [expanded, setExpanded] = useState(entry.status === "failed" || entry.kind === "diagnostic");
  const hasDetails = Boolean(entry.output || entry.text || (entry.command && entry.command.length > 96));
  return (
    <div className={`rounded-lg border p-3 text-xs ${
      entry.kind === "command"
        ? "border-white/12 bg-black/55"
        : entry.kind === "reasoning"
          ? "border-indigo-400/20 bg-indigo-500/[0.05]"
          : entry.kind === "diagnostic" || entry.status === "failed"
            ? "border-red-400/30 bg-red-500/[0.06]"
            : "border-white/10 bg-white/[0.025]"
    }`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <ActivityKindPill kind={entry.kind} status={entry.status} />
          <span className={`min-w-0 break-words font-medium ${entry.kind === "command" ? "font-mono text-cyan-100" : "text-white"}`}>
            {entry.kind === "command" ? `$ ${entry.title}` : entry.title}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0 font-mono text-[11px] tabular-nums text-white/50">
          {entry.kind === "command" && entry.exitCode !== undefined && entry.exitCode !== null && (
            <span className={entry.exitCode === 0 ? "text-emerald-300" : "text-red-300"}>
              exit {entry.exitCode}
            </span>
          )}
          {entry.status === "in_progress" && <span className="text-cyan-300 animate-pulse">running</span>}
          {entry.durationMs != null && <span>{(entry.durationMs / 1000).toFixed(1)}s</span>}
          <span>{formatRelativeAgo(entry.at, now)}</span>
          {hasDetails && (
            <button
              type="button"
              onClick={() => setExpanded(!expanded)}
              className="rounded border border-white/15 px-1.5 py-0.5 text-[10px] text-white/75 hover:bg-white/10"
            >
              {expanded ? "Hide" : "Details"}
            </button>
          )}
        </div>
      </div>

      {!expanded && entry.text && entry.kind !== "command" && (
        <p className="mt-1.5 line-clamp-2 whitespace-pre-wrap text-white/75 leading-relaxed">{entry.text}</p>
      )}

      {expanded && hasDetails && (
        <div className="mt-2 space-y-2 border-t border-white/10 pt-2">
          {entry.command && entry.command !== entry.title && (
            <pre className="overflow-x-auto rounded bg-black/70 p-2 font-mono text-[11px] text-cyan-100/90">$ {entry.command}</pre>
          )}
          {entry.text && (
            <p className="whitespace-pre-wrap leading-relaxed text-white/85">{entry.text}</p>
          )}
          {entry.output && (
            <pre className="max-h-72 overflow-auto rounded bg-black/80 p-2.5 font-mono text-[11px] leading-relaxed text-white/80">
              {entry.output}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
