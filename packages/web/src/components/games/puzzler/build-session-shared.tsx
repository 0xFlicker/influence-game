"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { HouseSelectBadgeTone } from "@/components/house-select";
import { resolveApiUrl } from "@/lib/api";
import {
  buildStreamPath,
  getPuzzlerBuildActivity,
  type PuzzlerBuild,
  type PuzzlerBuildActivityResponse,
  type PuzzlerBuildCostPhase,
  type PuzzlerBuildPhaseCostEntry,
} from "@/lib/puzzler-api";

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
    || (isActiveBuild(build)
      ? "Naming session…"
      : build.kind === "presentation_edit"
        ? "Presentation edit session"
        : build.baseVersionDigest
          ? "Rules revision session"
          : "Untitled game session");
}

export function stageBadgeTone(stage: PuzzlerBuild["stage"]): HouseSelectBadgeTone {
  if (stage === "review_ready") return "emerald";
  if (stage === "failed") return "red";
  if (stage === "needs_revision" || stage === "interrupted") return "amber";
  if (stage === "cancelled") return "neutral";
  return "cyan";
}

export function effectivePhaseCost(entry: PuzzlerBuildPhaseCostEntry): number {
  if (entry.effectiveCostUsd !== undefined) return entry.effectiveCostUsd;
  if (entry.reportedSpendUsd !== null && entry.reportedSpendUsd > 0) {
    return Math.max(entry.estimatedCostUsd, entry.reportedSpendUsd);
  }
  return entry.estimatedCostUsd;
}

function shortModelName(model?: string): string {
  if (!model) return "—";
  return model.includes(":") ? model.split(":")[1]! : model;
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
  const queryClient = useQueryClient();
  const active = isActiveBuild(build);
  const [streamConnected, setStreamConnected] = useState(false);
  const activityQueryKey = useMemo(
    () => ["admin", "puzzler-build-activity", build.id] as const,
    [build.id],
  );
  const streamVersionRef = useRef<{ buildId: string; seq: number }>({ buildId: build.id, seq: 0 });
  useEffect(() => {
    streamVersionRef.current = { buildId: build.id, seq: 0 };
  }, [build.id]);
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
        if (parsed.activity) {
          const prevSeq = streamVersionRef.current.buildId === build.id ? streamVersionRef.current.seq : 0;
          streamVersionRef.current = { buildId: build.id, seq: prevSeq + 1 };
          void queryClient.cancelQueries({ queryKey: activityQueryKey, exact: true });
          queryClient.setQueryData<PuzzlerBuildActivityResponse>(activityQueryKey, parsed.activity);
        }
      } catch {
        // Ignore malformed SSE payload
      }
    };
    source.addEventListener("open", () => {
      if (closed) return;
      void queryClient.cancelQueries({ queryKey: activityQueryKey, exact: true });
      setStreamConnected(true);
    });
    source.addEventListener("snapshot", handlePayload as EventListener);
    source.addEventListener("update", handlePayload as EventListener);
    source.addEventListener("error", () => { if (!closed) setStreamConnected(false); });
    return () => {
      closed = true;
      setStreamConnected(false);
      source.close();
    };
  }, [build.id, activityQueryKey, active, enabled, queryClient]);

  const effectiveStreamConnected = enabled && active && streamConnected;

  const polled = useQuery({
    queryKey: activityQueryKey,
    enabled: enabled && (!effectiveStreamConnected || !active),
    retry: false,
    queryFn: async ({ signal }) => {
      const startSeq = streamVersionRef.current.seq;
      const fetched = await getPuzzlerBuildActivity(build.id, signal);
      // Guard against an earlier in-flight poll resolving after a newer SSE snapshot already updated the cache.
      if (streamVersionRef.current.buildId === build.id && streamVersionRef.current.seq !== startSeq) {
        const latest = queryClient.getQueryData<PuzzlerBuildActivityResponse>(activityQueryKey);
        if (latest) return latest;
      }
      return fetched;
    },
    refetchInterval: active && !effectiveStreamConnected ? 4000 : false,
  });

  const activity = polled.data;

  return {
    entries: activity?.entries ?? [],
    queuedSteering: activity?.queuedSteering ?? null,
    updatedAt: activity?.updatedAt ?? build.live?.updatedAt,
    streamConnected: effectiveStreamConnected,
    loading: !activity && polled.isPending,
    error: polled.error instanceof Error ? polled.error.message : null,
  };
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
