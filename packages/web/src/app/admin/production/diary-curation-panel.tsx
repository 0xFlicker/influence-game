"use client";

import { useEffect, useMemo, useState } from "react";
import { ApiError, apiFetch } from "@/lib/api";
import type { LoadedProductionSource } from "@/lib/production-studio";
import { useAdminRead, useAdminSession } from "../admin-session";

export interface StudioDiaryExchangeRecord {
  exchangeKey: string;
  highlightId: string;
  questionTranscriptId: number;
  answerTranscriptId: number;
  publishedQuestionTranscriptId: number;
  publishedAnswerTranscriptId: number;
  originalQuestionTranscriptId: number | null;
  originalAnswerTranscriptId: number | null;
  playerId: string;
  playerName: string;
  isJuror: boolean;
  round: number;
  precedingPhase: string;
  exchangeIndex: number;
  questionText: string;
  answerText: string;
  thinking: string | null;
  timestamp: number;
  defaultAired: boolean;
  live: boolean;
}

export interface StudioDiaryCurationState {
  gameId: string;
  slug: string;
  status: string;
  revision: number;
  source: "original" | "producer" | "house_backfill";
  publishedAt: string | null;
  publishedBy: string | null;
  totalExchanges: number;
  liveCount: number;
  exchanges: StudioDiaryExchangeRecord[];
}

interface BackfillResponse {
  suggestion: {
    exchangeKeys: string[];
    notes: string[];
    sessionsEvaluated: number;
  };
  state: StudioDiaryCurationState;
}

function formatPhaseLabel(phase: string): string {
  return phase
    .toLowerCase()
    .split("_")
    .map((part) => (part ? `${part[0]!.toUpperCase()}${part.slice(1)}` : ""))
    .join(" ");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Diary Room curation request failed";
}

export function DiaryCurationPanel({
  gameId,
  gameStatus,
  loadedSource,
  selectedCutMomentIds,
  onSeekMoment,
  onPublished,
}: {
  gameId: string;
  gameStatus: string;
  loadedSource?: LoadedProductionSource | null;
  selectedCutMomentIds?: readonly string[];
  onSeekMoment?: (momentId: string) => void;
  onPublished?: (nextState: StudioDiaryCurationState) => void | Promise<void>;
}) {
  const session = useAdminSession();
  const root = `/api/admin/production/games/${encodeURIComponent(gameId)}/diary-highlights`;
  const read = useAdminRead<StudioDiaryCurationState>(root);

  const [overrideState, setOverrideState] = useState<StudioDiaryCurationState | null>(null);
  const savedState = overrideState ?? read.data ?? null;

  const [draftRevision, setDraftRevision] = useState<number | null>(null);
  const [draftKeys, setDraftKeys] = useState<ReadonlySet<string>>(new Set());
  const [housePickKeys, setHousePickKeys] = useState<ReadonlySet<string>>(new Set());
  const [houseNotes, setHouseNotes] = useState<string[]>([]);
  const [filter, setFilter] = useState<"all" | "live" | "unaired">("all");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState<"idle" | "suggest" | "backfill" | "publish">("idle");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<StudioDiaryCurationState | null>(null);

  const savedLiveKeys = useMemo(
    () => new Set((savedState?.exchanges ?? []).filter((ex) => ex.live).map((ex) => ex.exchangeKey)),
    [savedState],
  );

  // Sync draft when initial state loads or revision advances after an explicit publish/reload
  useEffect(() => {
    if (!savedState) return;
    if (draftRevision === null || draftRevision !== savedState.revision) {
      setDraftRevision(savedState.revision);
      setDraftKeys(new Set(savedState.exchanges.filter((ex) => ex.live).map((ex) => ex.exchangeKey)));
    }
  }, [savedState, draftRevision]);

  // Map each exchangeKey to a live Studio momentId (if currently present in the loaded source)
  const momentIdByExchangeKey = useMemo(() => {
    const map = new Map<string, string>();
    if (!loadedSource || !savedState) return map;
    const exchangeByHighlightId = new Map(savedState.exchanges.map((ex) => [ex.highlightId, ex.exchangeKey]));
    const exchangeByTranscriptId = new Map<string, string>();
    for (const ex of savedState.exchanges) {
      exchangeByTranscriptId.set(String(ex.publishedQuestionTranscriptId), ex.exchangeKey);
      exchangeByTranscriptId.set(String(ex.publishedAnswerTranscriptId), ex.exchangeKey);
      if (ex.originalQuestionTranscriptId !== null) {
        exchangeByTranscriptId.set(String(ex.originalQuestionTranscriptId), ex.exchangeKey);
      }
      if (ex.originalAnswerTranscriptId !== null) {
        exchangeByTranscriptId.set(String(ex.originalAnswerTranscriptId), ex.exchangeKey);
      }
    }
    for (const moment of loadedSource.presentation) {
      const seg = moment.segments[0];
      if (seg?.picture.kind === "influence" && seg.picture.beat?.kind === "diary-highlight") {
        const key = exchangeByHighlightId.get(seg.picture.beat.highlightId);
        if (key && !map.has(key)) map.set(key, moment.id);
        continue;
      }
      const msgId = seg?.speech?.messageId;
      if (msgId && exchangeByTranscriptId.has(msgId)) {
        const key = exchangeByTranscriptId.get(msgId)!;
        if (!map.has(key)) map.set(key, moment.id);
      }
    }
    return map;
  }, [loadedSource, savedState]);

  // Identify which exchangeKeys are included in Studio's current Selected cut
  const selectedCutDiaryKeys = useMemo(() => {
    const keys = new Set<string>();
    if (!loadedSource || !selectedCutMomentIds?.length || !savedState) return keys;
    const selectedSet = new Set(selectedCutMomentIds);
    const exchangeByHighlightId = new Map(savedState.exchanges.map((ex) => [ex.highlightId, ex.exchangeKey]));
    for (const moment of loadedSource.presentation) {
      if (!selectedSet.has(moment.id)) continue;
      const seg = moment.segments[0];
      if (seg?.picture.kind === "influence" && seg.picture.beat?.kind === "diary-highlight") {
        const key = exchangeByHighlightId.get(seg.picture.beat.highlightId);
        if (key) keys.add(key);
      }
    }
    return keys;
  }, [loadedSource, selectedCutMomentIds, savedState]);

  const diff = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const key of draftKeys) if (!savedLiveKeys.has(key)) added++;
    for (const key of savedLiveKeys) if (!draftKeys.has(key)) removed++;
    return { added, removed, dirty: added > 0 || removed > 0 };
  }, [draftKeys, savedLiveKeys]);

  const filteredExchanges = useMemo(() => {
    const query = search.trim().toLowerCase();
    return (savedState?.exchanges ?? []).filter((ex) => {
      const isLive = draftKeys.has(ex.exchangeKey);
      if (filter === "live" && !isLive) return false;
      if (filter === "unaired" && isLive) return false;
      if (!query) return true;
      return `${ex.playerName} round ${ex.round} ${ex.precedingPhase} ${ex.questionText} ${ex.answerText} ${ex.thinking ?? ""}`
        .toLowerCase()
        .includes(query);
    });
  }, [savedState, draftKeys, filter, search]);

  const groupedSessions = useMemo(() => {
    const groups = new Map<string, { round: number; precedingPhase: string; exchanges: StudioDiaryExchangeRecord[] }>();
    for (const ex of filteredExchanges) {
      const key = `${ex.round}:${ex.precedingPhase}`;
      const existing = groups.get(key) ?? { round: ex.round, precedingPhase: ex.precedingPhase, exchanges: [] };
      existing.exchanges.push(ex);
      groups.set(key, existing);
    }
    return [...groups.values()];
  }, [filteredExchanges]);

  function toggleExchange(key: string, checked: boolean) {
    setDraftKeys((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
    setStatusMessage(null);
    setError(null);
  }

  function applySelectedCut() {
    setDraftKeys(new Set(selectedCutDiaryKeys));
    setStatusMessage(
      selectedCutDiaryKeys.size > 0
        ? `Matched ${selectedCutDiaryKeys.size} Diary Room ${selectedCutDiaryKeys.size === 1 ? "entry" : "entries"} from Selected cut. Publish to make it the new canonical revision.`
        : "Selected cut contains no Diary Room highlights — unchecked all entries in draft. Publish to apply.",
    );
    setError(null);
  }

  function resetDraft() {
    setDraftKeys(new Set(savedLiveKeys));
    setHousePickKeys(new Set());
    setHouseNotes([]);
    setConflict(null);
    setError(null);
    setStatusMessage("Draft reset to current published revision.");
  }

  async function runHouseBackfill(publishNow: boolean) {
    if (!savedState || busy !== "idle") return;
    setBusy(publishNow ? "backfill" : "suggest");
    setError(null);
    setStatusMessage(null);
    setConflict(null);
    try {
      const response = await apiFetch<BackfillResponse>(`${root}/backfill`, {
        method: "POST",
        body: JSON.stringify({
          expectedRevision: savedState.revision,
          publish: publishNow,
        }),
      });
      setHousePickKeys(new Set(response.suggestion.exchangeKeys));
      setHouseNotes(response.suggestion.notes);
      if (publishNow) {
        setOverrideState(response.state);
        setDraftRevision(response.state.revision);
        setDraftKeys(new Set(response.state.exchanges.filter((e) => e.live).map((e) => e.exchangeKey)));
        setStatusMessage(
          `House backfill published revision ${response.state.revision} (${response.state.liveCount} live across ${response.suggestion.sessionsEvaluated} sessions).`,
        );
        await onPublished?.(response.state);
      } else {
        setDraftKeys(new Set(response.suggestion.exchangeKeys));
        setStatusMessage(
          `The House selected ${response.suggestion.exchangeKeys.length} highlight${response.suggestion.exchangeKeys.length === 1 ? "" : "s"} across ${response.suggestion.sessionsEvaluated} session${response.suggestion.sessionsEvaluated === 1 ? "" : "s"}. Review checkboxes below and publish when ready.`,
        );
      }
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409 && failure.payload?.current) {
        setConflict(failure.payload.current as StudioDiaryCurationState);
      }
      setError(errorMessage(failure));
    } finally {
      setBusy("idle");
    }
  }

  async function publishDraft() {
    if (!savedState || busy !== "idle") return;
    setBusy("publish");
    setError(null);
    setStatusMessage(null);
    setConflict(null);
    try {
      const next = await apiFetch<StudioDiaryCurationState>(root, {
        method: "POST",
        body: JSON.stringify({
          expectedRevision: savedState.revision,
          exchangeKeys: [...draftKeys],
        }),
      });
      setOverrideState(next);
      setDraftRevision(next.revision);
      setDraftKeys(new Set(next.exchanges.filter((e) => e.live).map((e) => e.exchangeKey)));
      setStatusMessage(`Published canonical revision ${next.revision} (${next.liveCount} live Diary Room highlights).`);
      await onPublished?.(next);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409 && failure.payload?.current) {
        setConflict(failure.payload.current as StudioDiaryCurationState);
      }
      setError(errorMessage(failure));
    } finally {
      setBusy("idle");
    }
  }

  function adoptConflictState() {
    if (!conflict) return;
    setOverrideState(conflict);
    setDraftRevision(conflict.revision);
    setDraftKeys(new Set(conflict.exchanges.filter((e) => e.live).map((e) => e.exchangeKey)));
    setConflict(null);
    setError(null);
    setStatusMessage(`Reloaded revision ${conflict.revision}.`);
  }

  if (read.error && !savedState) {
    return (
      <div className="space-y-3">
        <p role="alert" className="text-sm text-red-300">{read.error}</p>
        <button
          type="button"
          onClick={() => void read.refresh()}
          className="rounded border border-white/20 px-3 py-1.5 text-xs text-white/85 hover:border-white/40"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!savedState) {
    return <p role="status" className="text-sm text-white/70">Loading Diary Room entries…</p>;
  }

  const canPublish = gameStatus === "completed" && session.active && busy === "idle";
  const revisionLabel = savedState.revision === 0
    ? "Original broadcast (Rev 0)"
    : `Canonical Rev ${savedState.revision} · ${savedState.source === "house_backfill" ? "House backfill" : "Producer edit"}`;

  return (
    <section className="flex flex-col gap-4" aria-label="Diary Room curation" data-diary-curation-panel>
      <div className="rounded-lg border border-white/15 bg-white/[0.03] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-amber-200/90">{revisionLabel}</p>
            <p className="mt-0.5 text-xs text-white/65">
              {draftKeys.size} of {savedState.totalExchanges} Diary Room exchanges marked Live
              {diff.dirty && (
                <span className="ml-2 text-amber-300">
                  ({diff.added > 0 ? `+${diff.added} added` : ""}{diff.added > 0 && diff.removed > 0 ? ", " : ""}{diff.removed > 0 ? `-${diff.removed} removed` : ""})
                </span>
              )}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!canPublish || savedState.totalExchanges === 0}
              onClick={() => void runHouseBackfill(false)}
              className="rounded border border-amber-300/40 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-100 hover:bg-amber-500/20 disabled:opacity-40"
            >
              {busy === "suggest" ? "Asking The House…" : "Ask The House to pick"}
            </button>
            <button
              type="button"
              disabled={!canPublish || savedState.totalExchanges === 0}
              onClick={() => void runHouseBackfill(true)}
              className="rounded border border-emerald-400/40 bg-emerald-500/15 px-2.5 py-1.5 text-xs font-medium text-emerald-100 hover:bg-emerald-500/25 disabled:opacity-40"
            >
              {busy === "backfill" ? "Backfilling…" : "Backfill & publish"}
            </button>
            {loadedSource && (
              <button
                type="button"
                disabled={busy !== "idle"}
                onClick={applySelectedCut}
                title="Sync Live checkboxes to the Diary Room moments currently in Studio's Selected cut"
                className="rounded border border-white/20 bg-white/[0.05] px-2.5 py-1.5 text-xs text-white/85 hover:border-white/40 disabled:opacity-40"
              >
                Match Selected cut ({selectedCutDiaryKeys.size})
              </button>
            )}
          </div>
        </div>
        {gameStatus !== "completed" && (
          <p className="mt-2 text-xs text-amber-200/80">
            Publishing canonical Diary Room revisions is enabled once the game completes.
          </p>
        )}
      </div>

      {houseNotes.length > 0 && (
        <div className="rounded-lg border border-amber-300/25 bg-amber-950/20 p-3 text-xs text-amber-100/90">
          <p className="font-semibold text-amber-200">The House&apos;s notes</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {houseNotes.map((note, idx) => <li key={idx}>{note}</li>)}
          </ul>
        </div>
      )}

      {conflict && (
        <div role="alert" className="rounded-lg border border-red-400/40 bg-red-950/30 p-3 text-xs text-red-100">
          <p className="font-semibold">Another Diary Room revision was published (Rev {conflict.revision}).</p>
          <button
            type="button"
            onClick={adoptConflictState}
            className="mt-2 rounded border border-red-300/40 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-500/20"
          >
            Reload Rev {conflict.revision}
          </button>
        </div>
      )}

      {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
      {statusMessage && <p role="status" className="text-xs text-emerald-200">{statusMessage}</p>}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5" role="group" aria-label="Diary Room filter">
          {(["all", "live", "unaired"] as const).map((mode) => {
            const count = mode === "all"
              ? savedState.totalExchanges
              : mode === "live"
                ? draftKeys.size
                : savedState.totalExchanges - draftKeys.size;
            return (
              <button
                key={mode}
                type="button"
                aria-pressed={filter === mode}
                onClick={() => setFilter(mode)}
                className={`rounded border px-2.5 py-1 text-xs capitalize ${
                  filter === mode
                    ? "border-amber-300/60 bg-amber-400/20 text-amber-100"
                    : "border-white/15 bg-white/[0.03] text-white/70 hover:text-white"
                }`}
              >
                {mode} ({count})
              </button>
            );
          })}
        </div>
        <input
          type="search"
          aria-label="Filter Diary Room entries"
          placeholder="Filter by player or quote…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="min-w-[200px] flex-1 rounded border border-white/15 bg-black/40 px-2.5 py-1 text-xs text-white placeholder:text-white/40 focus:border-amber-300/60 focus:outline-none"
        />
      </div>

      {groupedSessions.length === 0 ? (
        <div className="rounded-lg border border-white/10 bg-white/[0.02] p-6 text-center text-xs text-white/60">
          {savedState.totalExchanges === 0
            ? "No Diary Room exchanges were recorded in this game."
            : "No Diary Room entries match this filter."}
        </div>
      ) : (
        <div className="flex max-h-[52vh] flex-col gap-4 overflow-y-auto pr-1">
          {groupedSessions.map((group) => (
            <div key={`${group.round}:${group.precedingPhase}`} className="space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-white/55">
                Round {group.round} · After {formatPhaseLabel(group.precedingPhase)}
              </h3>
              {group.exchanges.map((ex) => {
                const checked = draftKeys.has(ex.exchangeKey);
                const wasLive = savedLiveKeys.has(ex.exchangeKey);
                const isHousePick = housePickKeys.has(ex.exchangeKey);
                const seekId = momentIdByExchangeKey.get(ex.exchangeKey);
                return (
                  <article
                    key={ex.exchangeKey}
                    data-diary-exchange-key={ex.exchangeKey}
                    className={`rounded-lg border p-3 text-xs transition-colors ${
                      checked
                        ? "border-amber-300/45 bg-amber-500/[0.07]"
                        : "border-white/10 bg-white/[0.02]"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="flex cursor-pointer items-center gap-2 font-semibold text-white">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={busy !== "idle"}
                          aria-label={`Live: ${ex.playerName} Round ${ex.round} exchange ${ex.exchangeIndex}`}
                          onChange={(event) => toggleExchange(ex.exchangeKey, event.target.checked)}
                          className="h-4 w-4 accent-amber-400"
                        />
                        <span>Live</span>
                        <span className="text-white/95">· {ex.playerName}</span>
                        {ex.isJuror && (
                          <span className="rounded bg-purple-500/25 px-1.5 py-0.5 text-[10px] font-medium text-purple-200">
                            Juror
                          </span>
                        )}
                        {ex.defaultAired && (
                          <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-normal text-white/70">
                            Original
                          </span>
                        )}
                        {isHousePick && (
                          <span className="rounded bg-amber-400/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
                            House pick
                          </span>
                        )}
                        {checked !== wasLive && (
                          <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${checked ? "bg-emerald-500/25 text-emerald-200" : "bg-red-500/25 text-red-200"}`}>
                            {checked ? "Adding" : "Removing"}
                          </span>
                        )}
                      </label>
                      {seekId && onSeekMoment && (
                        <button
                          type="button"
                          onClick={() => onSeekMoment(seekId)}
                          className="rounded border border-white/15 px-2 py-0.5 text-[11px] text-white/75 hover:border-white/35 hover:text-white"
                        >
                          Seek in Studio
                        </button>
                      )}
                    </div>
                    <div className="mt-2 space-y-1.5 pl-6">
                      <p className="text-amber-100/90">
                        <span className="font-semibold text-amber-300">The House:</span> {ex.questionText}
                      </p>
                      <p className="text-white/90">
                        <span className="font-semibold text-white">{ex.playerName}:</span> {ex.answerText}
                      </p>
                      {ex.thinking && (
                        <details className="text-white/60">
                          <summary className="cursor-pointer select-none hover:text-white/85">Private thinking</summary>
                          <p className="mt-1 whitespace-pre-wrap rounded bg-black/30 p-2 text-[11px] leading-relaxed text-white/75">
                            {ex.thinking}
                          </p>
                        </details>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3">
        <span className="text-xs text-white/65">
          Publishing updates the live replay viewer and reloads Studio&apos;s canonical source. Immutable transcript history is untouched.
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!diff.dirty || busy !== "idle"}
            onClick={resetDraft}
            className="rounded border border-white/20 px-3 py-1.5 text-xs text-white/80 hover:border-white/40 disabled:opacity-40"
          >
            Reset draft
          </button>
          <button
            type="button"
            disabled={!canPublish || (!diff.dirty && savedState.revision > 0)}
            onClick={() => void publishDraft()}
            className="rounded bg-amber-400 px-3.5 py-1.5 text-xs font-semibold text-black hover:bg-amber-300 disabled:opacity-40"
          >
            {busy === "publish"
              ? "Publishing…"
              : `Publish canonical Rev ${savedState.revision + 1}`}
          </button>
        </div>
      </div>
    </section>
  );
}
