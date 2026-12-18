"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { accessDenied, useAdminSession } from "@/app/admin/admin-session";
import { HouseSelect, type HouseSelectOption } from "@/components/house-select";
import { ModelCombobox } from "@/components/model-combobox";
import { modelRateLabel } from "@/components/model-pricing";
import { apiFetch } from "@/lib/api";
import {
  applyPuzzlerBuildControl,
  buildPath,
  buildsPath,
  getPuzzlerBuild,
  getPuzzlerBuildTrace,
  getPuzzlerLibrary,
  type PuzzlerBuild,
  type PuzzlerBuildActivityEntry,
  type PuzzlerBuildControlPayload,
  type PuzzlerBuildList,
  type PuzzlerBuildReasoningEffort,
} from "@/lib/puzzler-api";
import { BuildCheckpoints } from "./build-checkpoints";
import { reasoningOptions } from "./build-form";
import {
  SessionImageLightbox,
  SessionImageThumbnails,
  type SessionLightboxImage,
} from "./build-image-lightbox";
import {
  authoringPhaseLabels,
  BuildCostBreakdownTable,
  buildDisplayName,
  isActiveBuild,
  stageBadgeTone,
  stageLabels,
  useBuildLiveFeed,
} from "./build-session-shared";
import { groupPuzzlerGames } from "./puzzler-directory";
import { presentationStudioPath } from "@/lib/puzzler-replay-paths";

const costFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });

export type SessionPageTab = "session" | "files" | "accounting" | "traces";

export interface HarnessTurnGroup {
  id: string;
  label: string;
  phase?: string;
  inputBubble?: { label: string; text: string; at?: string };
  workSteps: PuzzlerBuildActivityEntry[];
  messages: PuzzlerBuildActivityEntry[];
  finalMessage?: PuzzlerBuildActivityEntry;
  diagnostics: PuzzlerBuildActivityEntry[];
  images: SessionLightboxImage[];
  startedAtMs: number;
  endedAtMs: number;
  running: boolean;
  commandCount: number;
  hasFailure: boolean;
}

export function formatElapsedHuman(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function shortModelName(model?: string): string {
  if (!model) return "—";
  return model.includes(":") ? model.split(":")[1]! : model;
}

function isTurnBoundary(entry: PuzzlerBuildActivityEntry): boolean {
  if (entry.id.startsWith("turn:start:")) return true;
  if (entry.id.startsWith("control:continue:") || entry.id.startsWith("control:steer:")) return true;
  if (entry.id.startsWith("stage:engine_critic:") && entry.id.endsWith(":start")) return true;
  if (entry.id.startsWith("stage:visual_critic:") && entry.id.endsWith(":start")) return true;
  return false;
}

function turnLabelFor(entry: PuzzlerBuildActivityEntry): string {
  if (entry.id.startsWith("control:steer:")) return "Steered turn";
  if (entry.id.startsWith("control:continue:")) return "Continued turn";
  if (entry.phase === "rendering") return "Presentation polish";
  if (entry.phase === "visual_critic") return "Visual critic";
  if (entry.phase === "engine_critic") return "Engine critic";
  if (entry.phase === "engine") return "Engine implementation";
  if (entry.phase === "planning" || entry.phase === "audit") return "Planning & checks";
  return entry.title;
}

/**
 * Group a flat Puzzler build activity stream into modern agent-harness turns:
 *   [input bubble]
 *   Worked for Xm Ys (collapsible accordion, auto-collapsed when done)
 *   Plain-text final response + inline image thumbnails
 */
export function groupBuildActivityTurns(
  build: Pick<PuzzlerBuild, "id" | "brief" | "stage" | "createdAt" | "diagnostic">,
  entries: readonly PuzzlerBuildActivityEntry[],
): HarnessTurnGroup[] {
  const buildActive = isActiveBuild(build as PuzzlerBuild);
  const buildStartMs = Date.parse(build.createdAt) || Date.now();

  const rawGroups: Array<{
    id: string;
    label: string;
    phase?: string;
    inputBubble?: { label: string; text: string; at?: string };
    entries: PuzzlerBuildActivityEntry[];
  }> = [
    {
      id: `turn-initial-${build.id}`,
      label: "Planning & setup",
      phase: "planning",
      inputBubble: { label: "Operator brief", text: build.brief, at: build.createdAt },
      entries: [],
    },
  ];

  for (const entry of entries) {
    const current = rawGroups[rawGroups.length - 1]!;
    if (isTurnBoundary(entry) && (current.entries.length > 0 || entry.id.startsWith("control:"))) {
      const isOperatorSteer = entry.id.startsWith("control:continue:") || entry.id.startsWith("control:steer:");
      rawGroups.push({
        id: entry.id,
        label: turnLabelFor(entry),
        phase: entry.phase,
        ...(isOperatorSteer && entry.text
          ? { inputBubble: { label: entry.id.startsWith("control:steer:") ? "Operator steer" : "Operator guidance", text: entry.text, at: entry.at } }
          : {}),
        entries: [entry],
      });
    } else {
      current.entries.push(entry);
    }
  }

  return rawGroups.map((group, groupIndex) => {
    const isLast = groupIndex === rawGroups.length - 1;
    const hasInProgress = group.entries.some(e => e.status === "in_progress");
    const running = buildActive && isLast && (hasInProgress || group.entries.length > 0 || groupIndex === 0);

    const timestamps = group.entries
      .map(e => Date.parse(e.at))
      .filter(t => Number.isFinite(t));
    const startedAtMs = timestamps.length > 0
      ? Math.min(...timestamps)
      : (group.inputBubble?.at ? Date.parse(group.inputBubble.at) || buildStartMs : buildStartMs);
    const endedAtMs = timestamps.length > 0 ? Math.max(...timestamps) : startedAtMs;

    const images: SessionLightboxImage[] = [];
    const seenImages = new Set<string>();
    for (const entry of group.entries) {
      for (const img of entry.images ?? []) {
        if (seenImages.has(img.id)) continue;
        seenImages.add(img.id);
        images.push(img);
      }
    }

    const messages = group.entries.filter(e => e.kind === "message" && Boolean(e.text?.trim()));
    const diagnostics = group.entries.filter(e => e.kind === "diagnostic" && Boolean(e.text?.trim()));
    // The final concluding note of a completed turn renders outside the work accordion as plain text.
    let finalMessage: PuzzlerBuildActivityEntry | undefined;
    if (!running) {
      finalMessage = [...messages].reverse().find(m => m.text?.trim());
    }

    const workSteps = group.entries.filter(
      e => e !== finalMessage
        && !diagnostics.includes(e)
        && !(group.inputBubble && e.id === group.id && (e.id.startsWith("control:steer:") || e.id.startsWith("control:continue:"))),
    );
    const commandCount = group.entries.filter(e => e.kind === "command").length;
    const hasFailure = group.entries.some(e => e.status === "failed" || e.kind === "diagnostic");

    return {
      id: group.id,
      label: group.label,
      phase: group.phase,
      inputBubble: group.inputBubble,
      workSteps,
      messages,
      finalMessage,
      diagnostics,
      images,
      startedAtMs,
      endedAtMs,
      running,
      commandCount,
      hasFailure,
    };
  });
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

const continueMinutesOptions: readonly HouseSelectOption[] = [
  { value: "15", label: "+15m" },
  { value: "30", label: "+30m" },
  { value: "45", label: "+45m" },
  { value: "60", label: "+60m" },
  { value: "90", label: "+90m" },
];

const badgeToneClasses = {
  cyan: "border-cyan-400/35 bg-cyan-400/10 text-cyan-100",
  emerald: "border-emerald-400/35 bg-emerald-400/10 text-emerald-100",
  amber: "border-amber-400/35 bg-amber-400/10 text-amber-100",
  red: "border-red-400/35 bg-red-400/10 text-red-100",
  neutral: "border-white/15 bg-white/[0.05] text-white/75",
} as const;

function CommandStepLine({ entry }: { entry: PuzzlerBuildActivityEntry }) {
  const [open, setOpen] = useState(entry.status === "failed");
  const hasBody = Boolean(entry.output || (entry.command && entry.command !== entry.title));
  return (
    <div className="py-1 font-mono text-xs">
      <button
        type="button"
        onClick={() => hasBody && setOpen(v => !v)}
        disabled={!hasBody}
        className={`flex w-full items-baseline justify-between gap-3 text-left ${hasBody ? "cursor-pointer hover:text-white" : "cursor-default"}`}
      >
        <span className="min-w-0 truncate text-white/75">
          <span className="mr-1.5 text-cyan-300/70">$</span>
          {entry.title}
        </span>
        <span className="flex shrink-0 items-center gap-2 text-[11px] tabular-nums text-white/45">
          {entry.status === "in_progress" && <span className="animate-pulse text-cyan-300">running</span>}
          {entry.exitCode !== undefined && entry.exitCode !== null && (
            <span className={entry.exitCode === 0 ? "text-emerald-300/80" : "text-red-300"}>
              exit {entry.exitCode}
            </span>
          )}
          {entry.durationMs != null && <span>{(entry.durationMs / 1000).toFixed(1)}s</span>}
          {hasBody && <span aria-hidden="true">{open ? "▾" : "▸"}</span>}
        </span>
      </button>
      {open && hasBody && (
        <div className="mt-1.5 space-y-1.5 pl-4 text-[11px]">
          {entry.command && entry.command !== entry.title && (
            <pre className="overflow-x-auto whitespace-pre-wrap break-all text-cyan-100/80">$ {entry.command}</pre>
          )}
          {entry.output && (
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words border-l border-white/15 pl-3 leading-relaxed text-white/70">
              {entry.output}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

function StepLine({ entry }: { entry: PuzzlerBuildActivityEntry }) {
  const [open, setOpen] = useState(entry.kind === "diagnostic" || entry.status === "failed");
  if (entry.kind === "command") {
    return <CommandStepLine entry={entry} />;
  }
  if (entry.kind === "message" && entry.text) {
    return (
      <p className="py-1 whitespace-pre-wrap text-sm leading-relaxed text-white/85">
        {entry.text}
      </p>
    );
  }
  const hasDetail = Boolean(entry.text || entry.output);
  return (
    <div className="py-1 text-xs">
      <button
        type="button"
        onClick={() => hasDetail && setOpen(v => !v)}
        disabled={!hasDetail}
        className={`flex w-full items-baseline justify-between gap-3 text-left ${hasDetail ? "cursor-pointer hover:text-white" : "cursor-default"}`}
      >
        <span className={`min-w-0 break-words ${
          entry.kind === "diagnostic" || entry.status === "failed"
            ? "text-amber-200"
            : entry.kind === "reasoning"
              ? "italic text-indigo-200/80"
              : "text-white/60"
        }`}>
          {entry.title}
        </span>
        {hasDetail && <span className="shrink-0 text-[11px] text-white/40">{open ? "▾" : "▸"}</span>}
      </button>
      {open && entry.text && (
        <p className="mt-1 whitespace-pre-wrap border-l border-white/15 pl-3 leading-relaxed text-white/75">
          {entry.text}
        </p>
      )}
    </div>
  );
}

function TurnView({
  turn,
  now,
  onSelectImage,
}: {
  turn: HarnessTurnGroup;
  now: number;
  onSelectImage: (image: SessionLightboxImage) => void;
}) {
  // Completed turns start collapsed; running turns start expanded to show live commentary + latest command.
  // Keying the toggle state to `turn.running` automatically collapses the accordion the instant a turn finishes.
  const [toggleState, setToggleState] = useState<{ running: boolean; expanded: boolean; showAll: boolean }>({
    running: turn.running,
    expanded: turn.running,
    showAll: false,
  });
  const expanded = toggleState.running === turn.running ? toggleState.expanded : turn.running;
  const showAllLiveSteps = toggleState.running === turn.running ? toggleState.showAll : false;
  const setExpanded = (updater: (prev: boolean) => boolean) => {
    setToggleState(prev => {
      const currentExpanded = prev.running === turn.running ? prev.expanded : turn.running;
      const currentShowAll = prev.running === turn.running ? prev.showAll : false;
      return { running: turn.running, expanded: updater(currentExpanded), showAll: currentShowAll };
    });
  };
  const setShowAllLiveSteps = (next: boolean) => {
    setToggleState(prev => {
      const currentExpanded = prev.running === turn.running ? prev.expanded : turn.running;
      return { running: turn.running, expanded: currentExpanded, showAll: next };
    });
  };

  const elapsedMs = Math.max(0, (turn.running ? now : turn.endedAtMs) - turn.startedAtMs);
  const elapsedText = formatElapsedHuman(elapsedMs);
  const liveCommands = turn.workSteps.filter(e => e.kind === "command");
  const latestCommand = liveCommands[liveCommands.length - 1];
  const earlierLiveCount = Math.max(0, turn.workSteps.length - (latestCommand ? 1 : 0) - turn.messages.length);

  const summaryBits = [
    turn.running ? `Working · ${elapsedText}` : `Worked for ${elapsedText}`,
    turn.label,
    turn.commandCount > 0 ? `${turn.commandCount} ${turn.commandCount === 1 ? "command" : "commands"}` : null,
  ].filter(Boolean);

  return (
    <section className="space-y-3" aria-label={turn.label}>
      {/* User / steering input sits in a clean bubble */}
      {turn.inputBubble && (
        <div className="ml-auto max-w-3xl rounded-2xl bg-white/[0.07] px-4 py-3 text-sm leading-relaxed text-white/95">
          <div className="mb-1 text-[11px] font-medium text-white/50">{turn.inputBubble.label}</div>
          <p className="whitespace-pre-wrap break-words">{turn.inputBubble.text}</p>
        </div>
      )}

      {/* Borderless work summary accordion (no box!) */}
      {(turn.workSteps.length > 0 || turn.running) && (
        <div className="space-y-1.5">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(v => !v)}
            className="inline-flex items-center gap-2 text-left text-xs text-white/55 transition hover:text-white/90"
          >
            {turn.running && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-cyan-300" />}
            <span className="tabular-nums">{summaryBits.join(" · ")}</span>
            <span aria-hidden="true" className="text-[11px]">{expanded ? "▾" : "▸"}</span>
          </button>

          {expanded && (
            <div className="space-y-1 pl-3">
              {turn.running && !showAllLiveSteps ? (
                <>
                  {earlierLiveCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowAllLiveSteps(true)}
                      className="text-xs text-white/45 underline hover:text-white/80"
                    >
                      Show {earlierLiveCount} earlier {earlierLiveCount === 1 ? "step" : "steps"}
                    </button>
                  )}
                  {turn.messages.map(msg => <StepLine key={msg.id} entry={msg} />)}
                  {latestCommand && <CommandStepLine entry={latestCommand} />}
                </>
              ) : (
                turn.workSteps.map(step => <StepLine key={step.id} entry={step} />)
              )}
            </div>
          )}
        </div>
      )}

      {/* Final agent response renders directly as plain prose (no box!) */}
      {turn.finalMessage?.text && (
        <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-white/92">
          {turn.finalMessage.text}
        </div>
      )}

      {/* Gate 1 / Gate 2 diagnostics always stay visible even when the work accordion collapses */}
      {turn.diagnostics.map(diag => (
        <div key={diag.id} className="border-l-2 border-amber-400/70 pl-3 text-xs leading-relaxed text-amber-100">
          <div className="font-medium text-amber-200">{diag.title}</div>
          {diag.text && <p className="mt-1 whitespace-pre-wrap break-words">{diag.text}</p>}
        </div>
      ))}

      {/* Inline media thumbnails (custom rooms, visual critic test renders, turn images) */}
      {turn.images.length > 0 && (
        <SessionImageThumbnails
          images={turn.images}
          onSelect={idx => {
            const img = turn.images[idx];
            if (img) onSelectImage(img);
          }}
        />
      )}
    </section>
  );
}

export function PuzzlerBuildSessionPage({ buildId }: { buildId: string }) {
  const session = useAdminSession();
  const client = useQueryClient();
  const router = useRouter();
  const params = useSearchParams();
  const rawTab = params.get("tab");
  const tab: SessionPageTab = rawTab === "files" || rawTab === "accounting" || rawTab === "traces" ? rawTab : "session";

  const [buildOverride, setBuildOverride] = useState<PuzzlerBuild | null>(null);
  const [openPopover, setOpenPopover] = useState<"time" | "budget" | null>(null);
  const [budgetOverride, setBudgetOverride] = useState<string | null>(null);
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [controlError, setControlError] = useState<string | null>(null);
  const [steeringNote, setSteeringNote] = useState("");
  const [modelOverride, setModelOverride] = useState<string | null>(null);
  const [reasoningOverride, setReasoningOverride] = useState<PuzzlerBuildReasoningEffort | null>(null);
  const [continueMinutes, setContinueMinutes] = useState("45");
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const feedRef = useRef<HTMLDivElement>(null);

  const buildQuery = useQuery({
    queryKey: ["admin", session.scope, "puzzler-build", buildId],
    queryFn: ({ signal }) => getPuzzlerBuild(buildId, signal),
    retry: false,
    refetchInterval: query => query.state.data && isActiveBuild(query.state.data) ? 5000 : false,
  });

  const buildsList = useQuery({
    queryKey: ["admin", session.scope, "puzzler-builds"],
    queryFn: ({ signal }) => apiFetch<PuzzlerBuildList>(buildsPath, { signal }),
    retry: false,
  });

  const libraryQuery = useQuery({
    queryKey: ["admin", session.scope, "puzzler-library"],
    queryFn: ({ signal }) => getPuzzlerLibrary(signal),
    retry: false,
  });

  const build = buildOverride && buildOverride.id === buildId ? buildOverride : buildQuery.data;

  const liveFeed = useBuildLiveFeed(
    build ?? {
      id: buildId,
      stage: "cancelled",
      createdAt: new Date().toISOString(),
      brief: "",
      seatCount: 4,
      outcome: { kind: "ranking" },
      backgroundId: "influence/rooms-v1/lobby",
      maxBuildAttempts: 2,
      attempt: 0,
      estimatedCostUsd: 0,
      unpricedAttempts: 0,
    },
    Boolean(build),
    next => {
      setBuildOverride(next);
      client.setQueryData(["admin", session.scope, "puzzler-build", buildId], next);
    },
  );

  const active = build ? isActiveBuild(build) : false;
  const now = useClockTick(active || Boolean(build?.live?.workspaceStatus?.startsWith("warm_")));

  const defaultModel = build?.live?.activeModel
    ?? (build?.authoringPhase === "rendering" ? build?.models?.rendering : build?.models?.engine)
    ?? build?.models?.engine
    ?? "";
  const nextModel = modelOverride ?? defaultModel;
  const setNextModel = setModelOverride;

  const defaultReasoning: PuzzlerBuildReasoningEffort = build?.live?.activeReasoning
    ?? (build?.authoringPhase === "rendering" ? build?.reasoning?.rendering : build?.reasoning?.engine)
    ?? "medium";
  const nextReasoning = reasoningOverride ?? defaultReasoning;
  const setNextReasoning = setReasoningOverride;

  const defaultBudgetInput = build?.maxBuildCostUsd !== undefined ? String(build.maxBuildCostUsd) : "";
  const budgetInput = budgetOverride ?? defaultBudgetInput;
  const setBudgetInput = setBudgetOverride;

  const traceQuery = useQuery({
    queryKey: ["admin", session.scope, "puzzler-build-trace", buildId],
    enabled: Boolean(build) && tab === "traces",
    retry: false,
    queryFn: ({ signal }) => getPuzzlerBuildTrace(buildId, signal),
  });

  const controlMutation = useMutation({
    mutationFn: async (payload: PuzzlerBuildControlPayload) => {
      setControlError(null);
      return await applyPuzzlerBuildControl(buildId, payload);
    },
    onSuccess: updated => {
      setBuildOverride(updated);
      client.setQueryData(["admin", session.scope, "puzzler-build", buildId], updated);
      void client.invalidateQueries({ queryKey: ["admin", "puzzler-build-activity", buildId] });
      void client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-builds"] });
    },
    onError: error => {
      setControlError(error instanceof Error ? error.message : "Could not apply session control.");
    },
  });

  const cancelMutation = useMutation({
    mutationFn: async () => {
      setControlError(null);
      return await apiFetch<PuzzlerBuild>(`${buildPath(buildId)}/cancel`, { method: "POST" });
    },
    onSuccess: updated => {
      setBuildOverride(updated);
      client.setQueryData(["admin", session.scope, "puzzler-build", buildId], updated);
      void client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-builds"] });
    },
    onError: error => {
      setControlError(error instanceof Error ? error.message : "Could not cancel build.");
    },
  });

  const downloadTrace = useMutation({
    mutationFn: async () => {
      const data = await getPuzzlerBuildTrace(buildId);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `puzzler-build-${buildId.slice(0, 8)}-trace.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  });

  const turns = useMemo(
    () => (build ? groupBuildActivityTurns(build, liveFeed.entries) : []),
    [build, liveFeed.entries],
  );

  const allImages = useMemo(
    () => turns.flatMap(t => t.images),
    [turns],
  );

  // Auto-scroll to bottom when new entries arrive during an active build
  useEffect(() => {
    if (tab !== "session" || !active || !feedRef.current) return;
    feedRef.current.scrollTop = feedRef.current.scrollHeight;
  }, [liveFeed.entries.length, tab, active]);

  function setTab(next: SessionPageTab) {
    const nextParams = new URLSearchParams(params.toString());
    if (next === "session") nextParams.delete("tab");
    else nextParams.set("tab", next);
    const qs = nextParams.toString();
    window.history.replaceState(
      null,
      "",
      qs ? `/admin/puzzler/builds/${encodeURIComponent(buildId)}?${qs}` : `/admin/puzzler/builds/${encodeURIComponent(buildId)}`,
    );
  }

  if (buildQuery.isError && accessDenied(buildQuery.error)) {
    return (
      <div className="mx-auto max-w-4xl py-8 text-white">
        <p role="alert" className="rounded-lg border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-100">
          Puzzler access changed. Refresh to check your permissions.
        </p>
      </div>
    );
  }

  if (buildQuery.isPending && !build) {
    return (
      <div className="mx-auto max-w-4xl py-12 text-center text-sm text-white/60">
        Loading Codex session…
      </div>
    );
  }

  if (!build) {
    return (
      <div className="mx-auto max-w-4xl space-y-4 py-12 text-center text-white">
        <p role="alert" className="text-sm text-red-200">{buildQuery.error?.message ?? "Build session not found."}</p>
        <Link href="/admin/puzzler?tab=sessions" className="text-sm text-cyan-100 underline">
          ← Back to Puzzler sessions
        </Link>
      </div>
    );
  }

  const live = build.live;
  const tone = stageBadgeTone(build.stage);
  const deadlineMs = live?.workspaceDeadlineAt ? Date.parse(live.workspaceDeadlineAt) : null;
  const remainingMs = deadlineMs !== null ? Math.max(0, deadlineMs - now) : null;
  const warm = live?.workspaceStatus === "warm_paused" || live?.workspaceStatus === "warm_timeout";
  const warmExpiresMs = live?.workspaceExpiresAt ? Date.parse(live.workspaceExpiresAt) : null;
  const warmRemainingMs = warmExpiresMs !== null ? Math.max(0, warmExpiresMs - now) : null;
  const isPresentationEdit = build.kind === "presentation_edit";
  const canContinue = ["needs_revision", "failed"].includes(build.stage)
    || (isPresentationEdit && build.stage === "review_ready");
  const busy = controlMutation.isPending || cancelMutation.isPending;

  const games = groupPuzzlerGames(libraryQuery.data?.versions ?? []);
  const linkedGame = games.find(g =>
    (build.versionDigest && g.versions.some(v => v.digest === build.versionDigest))
    || (build.baseVersionDigest && g.versions.some(v => v.digest === build.baseVersionDigest)),
  );

  const modelChoices = (buildsList.data?.eligibleModels ?? []).map(item => ({
    value: item.catalogId,
    label: item.displayName,
    detail: item.rateCard ? modelRateLabel(item.rateCard) : undefined,
  }));

  function submitBudget(clear: boolean) {
    setBudgetError(null);
    if (clear) {
      controlMutation.mutate({ action: "update_budget", maxBuildCostUsd: null });
      setBudgetInput("");
      setOpenPopover(null);
      return;
    }
    const parsed = Number(budgetInput.trim());
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setBudgetError("Enter a positive USD amount.");
      return;
    }
    controlMutation.mutate({ action: "update_budget", maxBuildCostUsd: parsed });
    setOpenPopover(null);
  }

  function submitComposer(mode: "steer" | "queue" | "continue") {
    const trimmed = steeringNote.trim();
    if ((mode === "steer" || mode === "queue") && !trimmed) return;
    const payload: PuzzlerBuildControlPayload = mode === "continue"
      ? {
          action: "continue",
          addMinutes: Number(continueMinutes) || 45,
          ...(nextModel ? { model: nextModel } : {}),
          reasoning: nextReasoning,
          ...(trimmed ? { steeringNote: trimmed } : {}),
        }
      : {
          action: mode === "steer" ? "steer" : "queue_steer",
          steeringNote: trimmed,
          ...(nextModel ? { model: nextModel } : {}),
          reasoning: nextReasoning,
        };
    controlMutation.mutate(payload, {
      onSuccess: () => setSteeringNote(""),
    });
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter") return;
    if (event.shiftKey) return; // Shift+Enter inserts a newline
    event.preventDefault();
    if (busy) return;
    if (active) {
      if (event.ctrlKey || event.metaKey) {
        submitComposer("queue");
      } else if (build?.stage === "authoring") {
        submitComposer("steer");
      } else {
        submitComposer("queue");
      }
    } else if (canContinue) {
      submitComposer("continue");
    }
  }

  const timePillLabel = active && remainingMs !== null
    ? (remainingMs > 0 ? `${formatElapsedHuman(remainingMs)} left` : "Closing…")
    : warm && warmRemainingMs !== null && warmRemainingMs > 0
      ? `Warm ~${formatElapsedHuman(warmRemainingMs)}`
      : `${build.maxWorkspaceMinutes ?? 45}m window`;

  const queuedSteering = liveFeed.queuedSteering;

  return (
    <div className="flex h-[calc(100dvh-4rem)] min-h-[560px] flex-col text-white">
      {/* Compact top header with breadcrumbs, tabs, and time/budget popovers */}
      <header className="shrink-0 border-b border-white/10 bg-[#080a10] px-4 py-3 sm:px-6">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <nav className="flex flex-wrap items-center gap-2 text-xs text-white/50">
              <Link href="/admin/puzzler?tab=sessions" className="hover:text-white">← Puzzler</Link>
              {linkedGame && (
                <>
                  <span>/</span>
                  <Link href={`/admin/puzzler/games/${encodeURIComponent(linkedGame.slug)}`} className="hover:text-white">
                    {linkedGame.title}
                  </Link>
                </>
              )}
              <span>/</span>
              <span className="font-mono text-white/65">#{build.id.slice(0, 8)}</span>
            </nav>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="truncate text-lg font-semibold text-white">{buildDisplayName(build)}</h1>
              <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${badgeToneClasses[tone]}`}>
                <span className={`h-1.5 w-1.5 rounded-full ${active ? "animate-pulse bg-cyan-300" : tone === "emerald" ? "bg-emerald-400" : tone === "amber" ? "bg-amber-300" : tone === "red" ? "bg-red-400" : "bg-white/40"}`} />
                {build.authoringPhase && ["authoring", "compiling", "checking"].includes(build.stage)
                  ? `${stageLabels[build.stage]} · ${authoringPhaseLabels[build.authoringPhase]}`
                  : stageLabels[build.stage]}
              </span>
              {live?.activeModel && (
                <span className="font-mono text-xs text-white/50">
                  {shortModelName(live.activeModel)} ({live.activeReasoning ?? "medium"})
                </span>
              )}
            </div>
          </div>

          {/* Compact header popovers replacing the right sidebar */}
          <div className="relative flex flex-wrap items-center gap-2 tabular-nums">
            <div className="relative">
              <button
                type="button"
                aria-expanded={openPopover === "time"}
                onClick={() => setOpenPopover(openPopover === "time" ? null : "time")}
                className="inline-flex items-center gap-1.5 rounded-md border border-white/12 bg-white/[0.04] px-2.5 py-1.5 text-xs text-white/85 hover:bg-white/[0.08]"
              >
                <span className="text-white/50">Time</span>
                <span className={remainingMs !== null && remainingMs < 5 * 60_000 ? "font-semibold text-amber-200" : "font-medium text-cyan-100"}>
                  {timePillLabel}
                </span>
                <span aria-hidden="true" className="text-[10px] text-white/50">▾</span>
              </button>
              {openPopover === "time" && (
                <div className="absolute right-0 top-full z-40 mt-2 w-64 space-y-3 rounded-xl border border-white/15 bg-[#10131e] p-3.5 text-xs shadow-2xl">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-white">Workspace window</span>
                    <span className="font-mono text-[11px] text-white/55">{live?.workspaceStatus?.replace("_", " ") ?? "idle"}</span>
                  </div>
                  {(build.stage === "authoring" || build.stage === "needs_revision") && (
                    <div className="grid grid-cols-3 gap-1.5">
                      {[15, 30, 60].map(mins => (
                        <button
                          key={mins}
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            controlMutation.mutate({ action: "extend_time", addMinutes: mins });
                            setOpenPopover(null);
                          }}
                          className="influence-button-secondary rounded-md px-2 py-1.5 text-xs font-medium"
                        >
                          +{mins}m
                        </button>
                      ))}
                    </div>
                  )}
                  <p className="text-[11px] text-white/55">Extensions apply live without interrupting the active turn.</p>
                  {!active && Boolean(live?.workspaceId) && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        controlMutation.mutate({ action: "discard_workspace" });
                        setOpenPopover(null);
                      }}
                      className="w-full rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1.5 text-xs text-white/75 hover:bg-white/10"
                    >
                      Discard &amp; reseed workspace
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="relative">
              <button
                type="button"
                aria-expanded={openPopover === "budget"}
                onClick={() => setOpenPopover(openPopover === "budget" ? null : "budget")}
                className="inline-flex items-center gap-1.5 rounded-md border border-white/12 bg-white/[0.04] px-2.5 py-1.5 text-xs text-white/85 hover:bg-white/[0.08]"
              >
                <span className="text-white/50">Spend</span>
                <span className="font-semibold text-white">{costFmt.format(build.estimatedCostUsd)}</span>
                {build.maxBuildCostUsd !== undefined && (
                  <span className="text-white/50">/ {costFmt.format(build.maxBuildCostUsd)}</span>
                )}
                <span aria-hidden="true" className="text-[10px] text-white/50">▾</span>
              </button>
              {openPopover === "budget" && (
                <div className="absolute right-0 top-full z-40 mt-2 w-64 space-y-2.5 rounded-xl border border-white/15 bg-[#10131e] p-3.5 text-xs shadow-2xl">
                  <div className="font-medium text-white">Soft build budget (USD)</div>
                  <div className="flex gap-1.5">
                    <input
                      type="number"
                      step="0.5"
                      min="0.5"
                      placeholder="Unlimited"
                      aria-label="Updated build budget in USD"
                      value={budgetInput}
                      onChange={e => setBudgetInput(e.target.value)}
                      disabled={busy}
                      className="min-w-0 flex-1 rounded-md border border-white/20 bg-black/50 px-2.5 py-1.5 text-xs text-white focus:outline-cyan-300"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => submitBudget(false)}
                      className="influence-button-secondary rounded-md px-2.5 py-1.5 text-xs"
                    >
                      Set
                    </button>
                    {build.maxBuildCostUsd !== undefined && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => submitBudget(true)}
                        className="rounded-md px-2 py-1.5 text-xs text-white/65 hover:text-white"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  {budgetError && <p className="text-[11px] text-red-200">{budgetError}</p>}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Sub-navigation tabs */}
        <div className="mx-auto mt-3 flex max-w-5xl items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Session views">
            {([
              { id: "session", label: "Session" },
              { id: "files", label: "Files & snapshots" },
              { id: "accounting", label: "Accounting" },
              { id: "traces", label: "Traces" },
            ] as const).map(item => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                onClick={() => setTab(item.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  tab === item.id
                    ? "bg-white/12 text-white"
                    : "text-white/60 hover:bg-white/[0.05] hover:text-white"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
          {active && (
            <span className="text-[11px] text-white/45">
              {liveFeed.streamConnected ? "Live SSE" : "Live polling"}
            </span>
          )}
        </div>
      </header>

      {/* Main scrollable content area */}
      {tab === "session" && (
        <div ref={feedRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6">
          <div className="mx-auto max-w-4xl space-y-8">
            {controlError && (
              <p role="alert" className="rounded-lg border border-red-400/30 bg-red-500/10 px-4 py-3 text-xs text-red-100">
                {controlError}
              </p>
            )}

            {turns.map(turn => (
              <TurnView
                key={turn.id}
                turn={turn}
                now={now}
                onSelectImage={img => {
                  const idx = allImages.findIndex(item => item.id === img.id);
                  if (idx >= 0) setLightboxIndex(idx);
                }}
              />
            ))}

            {build.diagnostic && !turns.some(t => t.finalMessage?.text === build.diagnostic) && (
              <div className="border-l-2 border-amber-400/60 pl-4 text-sm leading-relaxed text-amber-100">
                <div className="mb-1 text-xs font-medium text-amber-200/80">Latest diagnostic</div>
                <p className="whitespace-pre-wrap">{build.diagnostic}</p>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "files" && (
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6">
          <div className="mx-auto max-w-4xl">
            <BuildCheckpoints
              build={build}
              canResume={buildsList.data?.available !== false && ["needs_revision", "failed", "cancelled"].includes(build.stage)}
              defaultOpen
              onAccepted={async next => {
                router.push(`/admin/puzzler/builds/${encodeURIComponent(next.id)}`);
              }}
            />
          </div>
        </div>
      )}

      {tab === "accounting" && (
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6">
          <div className="mx-auto max-w-4xl space-y-6">
            {build.costBreakdown?.length ? (
              <BuildCostBreakdownTable entries={build.costBreakdown} totalBuildCostUsd={build.estimatedCostUsd} />
            ) : (
              <p className="text-sm text-white/60">No billed model calls recorded yet.</p>
            )}
            {build.models && (
              <section className="space-y-2.5">
                <h2 className="text-xs font-medium uppercase tracking-wider text-white/60">Configured phase models & reasoning</h2>
                <div className="grid gap-2 sm:grid-cols-2">
                  {(["planning", "engine", "rendering", "validator"] as const).map(role => (
                    <div key={role} className="flex items-center justify-between border-b border-white/10 py-2 text-xs">
                      <span className="capitalize text-white/65">{role}</span>
                      <span className="font-mono text-white">
                        {shortModelName(build.models?.[role])} · <span className="text-indigo-200">{build.reasoning?.[role] ?? "medium"}</span>
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        </div>
      )}

      {tab === "traces" && (
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6">
          <div className="mx-auto max-w-4xl space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-medium text-white">Turn receipts & OTLP traces</h2>
                <p className="text-xs text-white/55">Persisted in private object storage for operator debugging.</p>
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
            {traceQuery.isPending && <p className="text-xs text-white/60">Loading traces…</p>}
            {traceQuery.isError && <p className="text-xs text-red-200">Could not load traces.</p>}
            {traceQuery.data && (
              <div className="space-y-4">
                <div className="space-y-2">
                  <h3 className="text-xs font-medium uppercase tracking-wider text-white/60">
                    Turn receipts ({traceQuery.data.receipts.length})
                  </h3>
                  {traceQuery.data.receipts.length === 0 ? (
                    <p className="text-xs text-white/55">No completed turn receipts recorded yet.</p>
                  ) : (
                    <div className="divide-y divide-white/10 border-y border-white/10">
                      {traceQuery.data.receipts.map((receipt, idx) => (
                        <div key={`${receipt.turnId ?? idx}-${receipt.capturedAt}`} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs">
                          <span className="text-white">
                            {receipt.phase} · <span className="font-mono text-white/75">{receipt.model ?? "unknown"}</span>
                          </span>
                          <span className="font-mono text-[11px] text-white/55">
                            {receipt.status ?? "unknown"} · {receipt.spendConsumedCents != null ? costFmt.format(receipt.spendConsumedCents / 100) : "—"} · {new Date(receipt.capturedAt).toLocaleString()}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                {traceQuery.data.traces.length > 0 && (
                  <pre className="max-h-96 overflow-auto rounded-lg border border-white/10 bg-black/60 p-3 font-mono text-[11px] text-white/75">
                    {JSON.stringify(traceQuery.data.traces, null, 2)}
                  </pre>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Bottom steering & model composer bar */}
      {tab === "session" && (
        <footer className="shrink-0 border-t border-white/10 bg-[#080a10] px-4 py-3 sm:px-6">
          <div className="mx-auto max-w-4xl">
            {build.stage === "review_ready" && !isPresentationEdit ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-400/25 bg-emerald-500/[0.06] px-4 py-3 text-sm">
                <div>
                  <span className="font-medium text-emerald-100">Build ready for review.</span>
                  <span className="ml-2 text-xs text-white/65">Sealed builds are immutable — open the game to playtest or start a rules revision.</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {linkedGame && (
                    <Link
                      href={`/admin/puzzler/games/${encodeURIComponent(linkedGame.slug)}`}
                      className="influence-button-primary rounded-md px-3.5 py-1.5 text-xs font-medium"
                    >
                      Open {linkedGame.title} ↗
                    </Link>
                  )}
                  {build.versionDigest && (
                    <Link
                      href={`/admin/puzzler/builds/new?base=${encodeURIComponent(build.versionDigest)}`}
                      className="influence-button-secondary rounded-md px-3.5 py-1.5 text-xs font-medium"
                    >
                      Start rules revision
                    </Link>
                  )}
                </div>
              </div>
            ) : build.stage === "cancelled" ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-white/[0.03] px-4 py-3 text-xs text-white/65">
                <span>This build session was cancelled. Inspect saved snapshots in Files &amp; snapshots to resume from a checkpoint.</span>
                <Link href="/admin/puzzler/builds/new" className="text-cyan-100 underline">Start new build</Link>
              </div>
            ) : (
              <div className="space-y-2.5">
                {isPresentationEdit && build.stage === "review_ready" && build.presentationEdit?.revisionId && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-400/30 bg-emerald-500/[0.08] px-4 py-2.5 text-xs">
                    <div>
                      <span className="font-semibold text-emerald-100">
                        Proposal {build.presentationEdit.revisionId} ready for review.
                      </span>
                      <span className="ml-2 text-white/70">
                        Compare Published vs Proposed in the Presentation tab, or send follow-up guidance below in this warm workspace.
                      </span>
                    </div>
                    {linkedGame && (
                      <Link
                        href={presentationStudioPath(linkedGame.slug, {
                          version: build.presentationEdit.versionDigest,
                          match: build.presentationEdit.gameId,
                          revision: build.presentationEdit.revisionId,
                        })}
                        className="influence-button-primary shrink-0 rounded-md px-3 py-1.5 text-xs font-medium"
                      >
                        Review &amp; publish {build.presentationEdit.revisionId} →
                      </Link>
                    )}
                  </div>
                )}
              <div className="rounded-2xl border border-white/15 bg-[#0e1018] p-3 shadow-lg">
                {queuedSteering?.steeringNote && (
                  <div className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-cyan-500/10 px-3 py-1.5 text-xs text-cyan-100">
                    <span className="min-w-0 truncate">
                      <span className="font-medium">Queued for next turn:</span> {queuedSteering.steeringNote}
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => controlMutation.mutate({ action: "clear_queued_steer" })}
                      className="shrink-0 underline hover:text-white"
                    >
                      Clear
                    </button>
                  </div>
                )}

                <textarea
                  rows={2}
                  maxLength={4000}
                  aria-label="Steer Codex session"
                  value={steeringNote}
                  disabled={busy}
                  onInput={e => setSteeringNote(e.currentTarget.value)}
                  onChange={e => setSteeringNote(e.target.value)}
                  onKeyDown={handleComposerKeyDown}
                  placeholder={
                    active
                      ? "Steer the agent… (Enter to steer now · Ctrl+Enter to queue · Shift+Enter for newline)"
                      : "Optional guidance for the next turn… (Enter to continue · Shift+Enter for newline)"
                  }
                  className="w-full resize-none bg-transparent px-1 py-1 text-sm text-white placeholder:text-white/40 focus:outline-none"
                />

                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {modelChoices.length > 0 && (
                      <div className="w-48">
                        <ModelCombobox
                          label="Model"
                          hideLabel
                          options={modelChoices}
                          value={nextModel}
                          disabled={busy}
                          onChange={setNextModel}
                        />
                      </div>
                    )}
                    <div className="w-28">
                      <HouseSelect
                        ariaLabel="Reasoning effort"
                        value={nextReasoning}
                        options={reasoningOptions}
                        disabled={busy}
                        compact
                        minMenuWidth={180}
                        onChange={v => setNextReasoning(v as PuzzlerBuildReasoningEffort)}
                      />
                    </div>
                    {canContinue && (
                      <div className="w-24">
                        <HouseSelect
                          ariaLabel="Add window"
                          value={continueMinutes}
                          options={continueMinutesOptions}
                          disabled={busy}
                          compact
                          onChange={setContinueMinutes}
                        />
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {active && build.stage === "authoring" && (
                      <button
                        type="button"
                        disabled={busy || Boolean(live?.pauseRequested)}
                        onClick={() => controlMutation.mutate({ action: "pause" })}
                        className="rounded-md border border-amber-400/35 bg-amber-500/12 px-2.5 py-1.5 text-xs font-medium text-amber-100 hover:bg-amber-500/20 disabled:opacity-50"
                      >
                        {live?.pauseRequested ? "Pausing…" : "Pause"}
                      </button>
                    )}
                    {active && build.stage !== "interrupted" && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => cancelMutation.mutate()}
                        className="rounded-md border border-red-400/25 bg-red-500/10 px-2.5 py-1.5 text-xs font-medium text-red-100 hover:bg-red-500/20 disabled:opacity-50"
                      >
                        Cancel
                      </button>
                    )}
                    {active ? (
                      <>
                        <button
                          type="button"
                          disabled={busy || !steeringNote.trim()}
                          onClick={() => submitComposer("queue")}
                          title="Ctrl+Enter"
                          className="influence-button-secondary rounded-md px-3 py-1.5 text-xs font-medium disabled:opacity-45"
                        >
                          Queue
                        </button>
                        {build.stage === "authoring" && (
                          <button
                            type="button"
                            disabled={busy || !steeringNote.trim()}
                            onClick={() => submitComposer("steer")}
                            title="Enter"
                            className="influence-button-primary rounded-md px-3.5 py-1.5 text-xs font-medium disabled:opacity-45"
                          >
                            {busy ? "Steering…" : "Steer"}
                          </button>
                        )}
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => submitComposer("continue")}
                        className="influence-button-primary rounded-md px-3.5 py-1.5 text-xs font-medium disabled:opacity-50"
                      >
                        {busy ? "Continuing…" : isPresentationEdit && build.stage === "review_ready" ? "Refine proposal" : "Continue"}
                      </button>
                    )}
                  </div>
                </div>
              </div>
              </div>
            )}
          </div>
        </footer>
      )}

      {lightboxIndex !== null && (
        <SessionImageLightbox
          images={allImages}
          index={lightboxIndex}
          onIndexChange={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </div>
  );
}
