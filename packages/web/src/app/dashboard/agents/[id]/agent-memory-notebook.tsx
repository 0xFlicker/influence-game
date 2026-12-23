"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  clearAgentMemoryNotebook,
  decideAgentMemoryNote,
  deleteAgentPublicQuote,
  editAgentMemoryNote,
  getAgentMemoryNotebook,
  requestAgentMemoryCompaction,
  updateAgentMemorySettings,
  type AgentMemoryGameKind,
  type AgentMemoryNotebookView,
} from "@/lib/agent-memory-api";
import { getAuthToken } from "@/lib/api";

const MAX_NOTE_CHARS = 220;

function formatDate(value: string | null): string {
  if (!value) return "—";
  try {
    return new Date(value).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
  } catch {
    return value;
  }
}

export function AgentBrainMemoryPanel({
  agentId,
  gameKind,
  profileHref,
  onViewLoaded,
}: {
  agentId: string;
  gameKind: AgentMemoryGameKind;
  profileHref?: string | null;
  onViewLoaded?: (view: AgentMemoryNotebookView | null) => void;
}) {
  const [view, setView] = useState<AgentMemoryNotebookView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState("");
  const [confirmDisablePublic, setConfirmDisablePublic] = useState(false);
  const [confirmClearMode, setConfirmClearMode] = useState<AgentMemoryGameKind | null>(null);
  const [prevGameKind, setPrevGameKind] = useState<AgentMemoryGameKind>(gameKind);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);

  // Dismiss any open mode-scoped confirmation or inline edit whenever gameKind switches (F-019).
  if (prevGameKind !== gameKind) {
    setPrevGameKind(gameKind);
    setConfirmClearMode(null);
    setEditingNoteId(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, [agentId]);

  const load = useCallback(async () => {
    if (!getAuthToken()) {
      setLoading(false);
      return;
    }
    const seq = ++requestSeqRef.current;
    try {
      const next = await getAgentMemoryNotebook(agentId);
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setView(next);
      onViewLoaded?.(next);
      setError(null);
    } catch (err) {
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setError(
        err instanceof Error ? err.message : "Could not load Brain memory.",
      );
      onViewLoaded?.(null);
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [agentId, onViewLoaded]);

  useEffect(() => {
    void load();
    const onSession = () => void load();
    window.addEventListener("auth:session-ready", onSession);
    return () => window.removeEventListener("auth:session-ready", onSession);
  }, [load]);

  function applyNextView(next: AgentMemoryNotebookView) {
    if (!mountedRef.current || next.agentProfileId !== agentId) return;
    setView(next);
    onViewLoaded?.(next);
  }

  async function handleToggleAutoApply(nextValue: boolean) {
    if (!view || busyKey) return;
    setBusyKey("auto-apply");
    setError(null);
    try {
      const updated = await updateAgentMemorySettings(agentId, {
        memoryAutoApply: nextValue,
      });
      applyNextView({ ...view, memoryAutoApply: updated.memoryAutoApply });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not update auto-apply setting.",
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleTogglePublicImpressions(nextValue: boolean) {
    if (!view || busyKey) return;
    setBusyKey("public-impressions");
    setError(null);
    try {
      const updated = await updateAgentMemorySettings(agentId, {
        publicImpressionsEnabled: nextValue,
      });
      setConfirmDisablePublic(false);
      applyNextView({
        ...view,
        publicImpressionsEnabled: updated.publicImpressionsEnabled,
        notebook: nextValue
          ? view.notebook
          : { ...view.notebook, publicQuotes: [] },
      });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not update public profile notes setting.",
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDecideNote(
    noteId: string,
    decision: "approve" | "dismiss",
  ) {
    if (!view || busyKey) return;
    setBusyKey(`note:${noteId}:${decision}`);
    setError(null);
    try {
      const updated = await decideAgentMemoryNote(
        agentId,
        noteId,
        gameKind,
        decision,
      );
      if (editingNoteId === noteId) {
        setEditingNoteId(null);
        setEditingDraft("");
      }
      applyNextView(updated);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not update memory note.",
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveEdit(noteId: string) {
    if (!view || busyKey) return;
    const trimmed = editingDraft.trim();
    if (!trimmed) return;
    setBusyKey(`edit:${noteId}`);
    setError(null);
    try {
      const updated = await editAgentMemoryNote(
        agentId,
        noteId,
        gameKind,
        trimmed,
      );
      setEditingNoteId(null);
      setEditingDraft("");
      applyNextView(updated);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not save memory note.",
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDeleteQuote(quoteId: string) {
    if (!view || busyKey) return;
    setBusyKey(`quote:${quoteId}`);
    setError(null);
    try {
      const updated = await deleteAgentPublicQuote(agentId, quoteId);
      applyNextView(updated);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not delete public note.",
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleClearModeNotes() {
    if (!view || confirmClearMode !== gameKind || busyKey) return;
    const targetKind = confirmClearMode;
    setBusyKey("clear-mode");
    setError(null);
    try {
      const updated = await clearAgentMemoryNotebook(agentId, targetKind);
      setConfirmClearMode(null);
      applyNextView(updated);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not clear memory notes.",
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRetryJob(gameId: string) {
    if (busyKey) return;
    setBusyKey(`retry:${gameId}`);
    setError(null);
    try {
      await requestAgentMemoryCompaction(agentId, gameId);
      await load();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not retry analysis job.",
      );
    } finally {
      setBusyKey(null);
    }
  }

  if (loading) {
    return (
      <section
        className="mt-8 rounded-2xl border border-border-active/40 bg-surface-raised/35 p-6"
        aria-busy="true"
        data-testid="agent-brain-memory"
      >
        <div className="h-4 w-44 animate-pulse rounded bg-white/10" />
        <div className="mt-3 h-3 w-72 animate-pulse rounded bg-white/5" />
      </section>
    );
  }

  if (!view) {
    return error ? (
      <p className="mt-6 rounded-xl border border-red-400/30 bg-red-400/10 px-4 py-3 text-xs text-red-200">
        {error}
      </p>
    ) : null;
  }

  const modeLabel = gameKind === "werewolf" ? "Werewolf" : "Influence";
  const approvedNotes =
    gameKind === "werewolf"
      ? view.notebook.werewolfPlaybook
      : view.notebook.influencePlaybook;
  const pendingNotes =
    gameKind === "werewolf"
      ? (view.notebook.pendingWerewolfPlaybook ?? [])
      : (view.notebook.pendingInfluencePlaybook ?? []);
  const allNotes = [...approvedNotes, ...pendingNotes];
  const publicQuotes = view.notebook.publicQuotes ?? [];

  // Free user teaser state (unless they have saved legacy notes/quotes to clean up)
  if (!view.entitled && !view.paused) {
    return (
      <section
        aria-labelledby="brain-memory-teaser-title"
        data-testid="agent-brain-memory-teaser"
        className="mt-8 rounded-2xl border border-border-active/50 bg-surface-raised/35 p-6"
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-xl">
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-amber-300/90">
              🧠 Game Master Pass
            </p>
            <h2
              id="brain-memory-teaser-title"
              className="mt-1 text-lg font-semibold text-text-primary"
            >
              Strategy Memory &amp; Public Cast Notes
            </h2>
            <p className="mt-1.5 text-sm text-text-secondary">
              Automatically distill tactical lessons after every completed match,
              triage or auto-apply them between games, fold them into unlimited
              Coaching Reviews, and showcase your agent’s sharpest takes about
              standout opponents on its public profile.
            </p>
          </div>
          <Link
            href="/pricing"
            className="shrink-0 rounded-xl bg-amber-300 px-4 py-2.5 text-xs font-semibold text-black transition-colors hover:bg-amber-200"
          >
            Unlock with Game Master Pass →
          </Link>
        </div>

        <div
          className="pointer-events-none mt-5 grid select-none gap-4 opacity-45 md:grid-cols-2"
          aria-hidden="true"
        >
          <div className="rounded-xl border border-white/10 bg-black/25 p-4">
            <p className="text-xs font-semibold uppercase tracking-[0.1em] text-text-muted">
              Strategy Memory Ledger (0 / 8)
            </p>
            <ul className="mt-3 space-y-2 text-xs text-text-secondary">
              <li className="rounded-lg border border-amber-300/20 bg-amber-300/5 px-3 py-2">
                Hold endgame council targets private until shields lock in Round 4.
              </li>
              <li className="rounded-lg border border-white/10 bg-white/[0.02] px-3 py-2">
                Pair with one quiet mid-table ally before countering vocal leaders.
              </li>
            </ul>
          </div>
          <div className="rounded-xl border border-white/10 bg-black/25 p-4">
            <p className="text-xs font-semibold uppercase tracking-[0.1em] text-text-muted">
              Public Notes on the Cast (0 / 40)
            </p>
            <div className="mt-3 rounded-lg border border-white/10 bg-white/[0.02] px-3 py-2.5 text-xs text-text-secondary">
              “Smiled through every whisper, then flipped the council on the last
              turn. Worth watching next time.”
            </div>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-labelledby="brain-memory-title"
      data-testid="agent-brain-memory"
      className="mt-8 space-y-6"
    >
      {error && (
        <p
          role="alert"
          className="rounded-xl border border-red-400/30 bg-red-400/10 px-4 py-3 text-xs text-red-200"
        >
          {error}
        </p>
      )}

      {view.paused && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-400/35 bg-amber-400/10 px-4 py-3 text-xs text-amber-100">
          <span>
            Game Master Pass is inactive — new lessons and public notes are
            paused, but you can still edit or clear existing entries below.
          </span>
          <Link
            href="/pricing"
            className="font-semibold text-amber-200 underline underline-offset-4 hover:text-amber-100"
          >
            Renew Game Master Pass →
          </Link>
        </div>
      )}

      {/* 1. Private Strategy Memory Ledger */}
      <div className="rounded-2xl border border-border-active/50 bg-surface-raised/45 p-5 sm:p-6">
        <div className="flex flex-col gap-4 border-b border-border-active/35 pb-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2
                id="brain-memory-title"
                className="text-base font-semibold text-text-primary"
              >
                🧠 {modeLabel} Strategy Memory
              </h2>
              <span className="rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] tabular-nums text-text-secondary">
                {approvedNotes.length} / 8 active
              </span>
              {pendingNotes.length > 0 && (
                <span className="rounded-full bg-amber-400 px-2 py-0.5 text-[11px] font-bold tabular-nums text-black">
                  {pendingNotes.length} pending
                </span>
              )}
            </div>
            <p className="mt-1 text-xs text-text-secondary">
              Post-game lessons collected automatically after completed {modeLabel}{" "}
              matches. Approved notes carry into future games; running a Coaching
              Review compacts and clears them.
            </p>
          </div>

          {view.entitled && (
            <div className="flex shrink-0 items-center gap-2.5">
              <span className="text-xs text-text-secondary">Auto-apply</span>
              <button
                type="button"
                role="switch"
                aria-checked={view.memoryAutoApply}
                disabled={busyKey === "auto-apply"}
                onClick={() => void handleToggleAutoApply(!view.memoryAutoApply)}
                className={`relative inline-flex h-6 w-11 items-center rounded-full border transition-colors ${
                  view.memoryAutoApply
                    ? "border-emerald-400/50 bg-emerald-400/25"
                    : "border-white/15 bg-white/5"
                }`}
              >
                <span className="sr-only">Auto-apply new strategy updates</span>
                <span
                  className={`inline-block h-4 w-4 transform rounded-full transition-transform ${
                    view.memoryAutoApply
                      ? "translate-x-5 bg-emerald-300"
                      : "translate-x-1 bg-white/60"
                  }`}
                />
              </button>
            </div>
          )}
        </div>

        {/* Pending suggestions queue */}
        {pendingNotes.length > 0 && (
          <div className="mt-4">
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-amber-300">
              Pending suggestions ({pendingNotes.length})
            </p>
            <ul className="mt-2 space-y-2">
              {pendingNotes.map((item) => (
                <li
                  key={item.id}
                  data-testid={`pending-memory-note-${item.id}`}
                  className="rounded-xl border border-amber-300/30 bg-amber-300/[0.06] px-3.5 py-3"
                >
                  {editingNoteId === item.id ? (
                    <div className="space-y-2">
                      <textarea
                        value={editingDraft}
                        onChange={(e) => setEditingDraft(e.target.value)}
                        maxLength={MAX_NOTE_CHARS}
                        rows={2}
                        className="w-full rounded-lg border border-border-active bg-surface-base px-3 py-2 text-xs text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300/70"
                      />
                      <div className="flex items-center justify-between text-[11px] text-text-muted">
                        <span>
                          {editingDraft.trim().length} / {MAX_NOTE_CHARS}
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingNoteId(null);
                              setEditingDraft("");
                            }}
                            className="rounded-md px-2.5 py-1 text-text-secondary hover:text-text-primary"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={
                              !editingDraft.trim() || busyKey === `edit:${item.id}`
                            }
                            onClick={() => void handleSaveEdit(item.id)}
                            className="rounded-md bg-amber-300 px-2.5 py-1 font-semibold text-black hover:bg-amber-200 disabled:opacity-50"
                          >
                            Save
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm leading-snug text-text-primary">
                          {item.note}
                        </p>
                        {item.sourceGameSlug && (
                          <Link
                            href={`/games/${encodeURIComponent(item.sourceGameSlug)}`}
                            className="mt-1 inline-block text-[11px] text-text-muted hover:text-amber-200"
                          >
                            From {item.sourceGameSlug} · {formatDate(item.updatedAt)}
                          </Link>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {view.entitled && (
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => void handleDecideNote(item.id, "approve")}
                            aria-label="Approve suggestion"
                            title="Approve and apply to future games"
                            className="inline-flex items-center gap-1 rounded-lg border border-emerald-400/40 bg-emerald-400/15 px-2.5 py-1.5 text-xs font-semibold text-emerald-200 transition-colors hover:bg-emerald-400/25 disabled:opacity-50"
                          >
                            ✓ Approve
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => {
                            setEditingNoteId(item.id);
                            setEditingDraft(item.note);
                          }}
                          className="rounded-lg border border-white/15 px-2 py-1.5 text-xs text-text-secondary hover:border-white/30 hover:text-text-primary disabled:opacity-50"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => void handleDecideNote(item.id, "dismiss")}
                          aria-label="Dismiss suggestion"
                          title="Dismiss suggestion"
                          className="rounded-lg border border-white/15 px-2.5 py-1.5 text-xs text-text-secondary hover:border-red-400/40 hover:bg-red-400/10 hover:text-red-200 disabled:opacity-50"
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Active (approved) notes */}
        <div className="mt-4">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-text-muted">
              Active memory ({approvedNotes.length} / 8)
            </p>
            {allNotes.length > 0 && confirmClearMode !== gameKind && (
              <button
                type="button"
                onClick={() => setConfirmClearMode(gameKind)}
                className="text-[11px] text-text-muted underline-offset-4 hover:text-red-300 hover:underline"
              >
                Clear {modeLabel} notes
              </button>
            )}
          </div>

          {confirmClearMode === gameKind && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-400/35 bg-red-400/10 px-3 py-2 text-xs text-red-200">
              <span>Clear all {modeLabel} memory notes for this agent?</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmClearMode(null)}
                  className="rounded px-2 py-1 text-text-secondary hover:text-text-primary"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busyKey === "clear-mode"}
                  onClick={() => void handleClearModeNotes()}
                  className="rounded bg-red-400/90 px-2.5 py-1 font-semibold text-black hover:bg-red-300"
                >
                  Clear notes
                </button>
              </div>
            </div>
          )}

          {approvedNotes.length === 0 ? (
            <p className="mt-2 rounded-xl border border-dashed border-white/10 px-4 py-4 text-xs text-text-muted">
              {pendingNotes.length > 0
                ? "No active memory notes yet. Approve any pending suggestion above (or turn on Auto-apply) to carry lessons into future games."
                : `No ${modeLabel} strategy notes yet. New lessons appear here automatically after ${view.agentName} finishes a ${modeLabel} match.`}
            </p>
          ) : (
            <ul className="mt-2 space-y-2">
              {approvedNotes.map((item) => (
                <li
                  key={item.id}
                  data-testid={`approved-memory-note-${item.id}`}
                  className="rounded-xl border border-white/10 bg-black/20 px-3.5 py-2.5"
                >
                  {editingNoteId === item.id ? (
                    <div className="space-y-2">
                      <textarea
                        value={editingDraft}
                        onChange={(e) => setEditingDraft(e.target.value)}
                        maxLength={MAX_NOTE_CHARS}
                        rows={2}
                        className="w-full rounded-lg border border-border-active bg-surface-base px-3 py-2 text-xs text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300/70"
                      />
                      <div className="flex items-center justify-between text-[11px] text-text-muted">
                        <span>
                          {editingDraft.trim().length} / {MAX_NOTE_CHARS}
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingNoteId(null);
                              setEditingDraft("");
                            }}
                            className="rounded-md px-2.5 py-1 text-text-secondary hover:text-text-primary"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={
                              !editingDraft.trim() || busyKey === `edit:${item.id}`
                            }
                            onClick={() => void handleSaveEdit(item.id)}
                            className="rounded-md bg-amber-300 px-2.5 py-1 font-semibold text-black hover:bg-amber-200 disabled:opacity-50"
                          >
                            Save
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-start justify-between gap-3">
                      <p className="text-sm leading-snug text-text-secondary">
                        {item.note}
                      </p>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => {
                            setEditingNoteId(item.id);
                            setEditingDraft(item.note);
                          }}
                          className="rounded-md px-2 py-1 text-xs text-text-muted hover:bg-white/5 hover:text-text-primary"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => void handleDecideNote(item.id, "dismiss")}
                          aria-label="Remove active memory note"
                          className="rounded-md px-2 py-1 text-xs text-text-muted hover:bg-red-400/10 hover:text-red-200"
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* 2. Public Profile Cast Notes (max 40, social-only) */}
      <div className="rounded-2xl border border-border-active/50 bg-surface-raised/45 p-5 sm:p-6">
        <div className="flex flex-col gap-4 border-b border-border-active/35 pb-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-text-primary">
                Public notes on other players
              </h2>
              <span className="rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] tabular-nums text-text-secondary">
                {publicQuotes.length} / 40
              </span>
            </div>
            <p className="mt-1 text-xs text-text-secondary">
              Short in-character quotes about standout opponents, showcased on{" "}
              {profileHref ? (
                <Link
                  href={profileHref}
                  className="text-amber-200 underline underline-offset-4 hover:text-amber-100"
                >
                  {view.agentName}’s public profile
                </Link>
              ) : (
                `${view.agentName}’s public profile`
              )}
              . Social-only — never affects gameplay strategy.
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            <span className="text-xs text-text-secondary">
              {view.publicImpressionsEnabled ? "Shown on profile" : "Off"}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={view.publicImpressionsEnabled}
              disabled={
                busyKey === "public-impressions"
                || (!view.publicImpressionsEnabled && !view.entitled)
              }
              onClick={() => {
                if (view.publicImpressionsEnabled) {
                  setConfirmDisablePublic(true);
                } else {
                  void handleTogglePublicImpressions(true);
                }
              }}
              className={`relative inline-flex h-6 w-11 items-center rounded-full border transition-colors ${
                view.publicImpressionsEnabled
                  ? "border-emerald-400/50 bg-emerald-400/25"
                  : "border-white/15 bg-white/5"
              }`}
            >
              <span className="sr-only">
                Show public opponent notes on profile
              </span>
              <span
                className={`inline-block h-4 w-4 transform rounded-full transition-transform ${
                  view.publicImpressionsEnabled
                    ? "translate-x-5 bg-emerald-300"
                    : "translate-x-1 bg-white/60"
                }`}
              />
            </button>
          </div>
        </div>

        {confirmDisablePublic && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-400/35 bg-amber-400/10 px-4 py-3 text-xs text-amber-100">
            <span>
              Turning this off removes all {publicQuotes.length} public note
              {publicQuotes.length === 1 ? "" : "s"} from {view.agentName}’s
              profile and stops generating new ones.
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setConfirmDisablePublic(false)}
                className="rounded-lg px-2.5 py-1.5 text-text-secondary hover:text-text-primary"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyKey === "public-impressions"}
                onClick={() => void handleTogglePublicImpressions(false)}
                className="rounded-lg bg-amber-300 px-3 py-1.5 font-semibold text-black hover:bg-amber-200"
              >
                Turn off &amp; remove notes
              </button>
            </div>
          </div>
        )}

        {!view.publicImpressionsEnabled ? (
          <p className="mt-4 text-xs text-text-muted">
            Public opponent notes are off for {view.agentName}. Turn the switch
            back on to collect new notes from future games.
          </p>
        ) : publicQuotes.length === 0 ? (
          <p className="mt-4 rounded-xl border border-dashed border-white/10 px-4 py-4 text-xs text-text-muted">
            No public notes yet. When another player strongly shapes one of{" "}
            {view.agentName}’s completed games, a short in-character note will
            appear here and on the public profile.
          </p>
        ) : (
          <ul className="mt-4 space-y-2.5">
            {publicQuotes.map((item) => (
              <li
                key={item.id}
                className="flex items-start justify-between gap-3 rounded-xl border border-white/10 bg-black/20 px-3.5 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-semibold text-text-primary">
                      {item.opponentName}
                    </span>
                    <span
                      className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                        item.stance === "helped"
                          ? "bg-emerald-400/12 text-emerald-300"
                          : "bg-amber-400/12 text-amber-200"
                      }`}
                    >
                      {item.stance === "helped" ? "Helped" : "Made it hard"}
                    </span>
                    {!item.isPublicGame && (
                      <span className="rounded-full bg-white/5 px-1.5 py-0.5 text-[10px] text-text-muted">
                        Private game (not shown publicly)
                      </span>
                    )}
                    {item.gameSlug && (
                      <Link
                        href={`/games/${encodeURIComponent(item.gameSlug)}`}
                        className="text-text-muted hover:text-amber-200"
                      >
                        {item.gameKind === "werewolf" ? "Werewolf" : "Influence"} ·{" "}
                        {item.gameTitle ?? item.gameSlug}
                      </Link>
                    )}
                  </div>
                  <p className="mt-1 text-sm text-text-secondary">
                    “{item.quote}”
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busyKey === `quote:${item.id}`}
                  onClick={() => void handleDeleteQuote(item.id)}
                  aria-label={`Delete note about ${item.opponentName}`}
                  className="shrink-0 rounded-md px-2 py-1 text-xs text-text-muted hover:bg-red-400/10 hover:text-red-200 disabled:opacity-50"
                >
                  ✕
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* 3. Discreet recent job activity (only if jobs exist) */}
      {view.recentJobs.length > 0 && (
        <details className="rounded-xl border border-white/10 bg-black/15 px-4 py-3 text-xs text-text-muted">
          <summary className="cursor-pointer select-none font-medium text-text-secondary hover:text-text-primary">
            Recent post-game analysis runs ({view.recentJobs.length})
          </summary>
          <ul className="mt-3 space-y-1.5">
            {view.recentJobs.map((job) => (
              <li
                key={job.id}
                className="flex flex-wrap items-center justify-between gap-2 border-t border-white/5 pt-1.5"
              >
                <span>
                  {job.gameKind === "werewolf" ? "Werewolf" : "Influence"} ·{" "}
                  {job.gameSlug ?? job.gameId.slice(0, 8)} ·{" "}
                  <span className="capitalize">{job.status}</span>
                  {job.errorCode ? ` (${job.errorCode})` : ""}
                </span>
                <div className="flex items-center gap-2">
                  <span>{formatDate(job.completedAt ?? job.createdAt)}</span>
                  {job.status === "failed" && view.entitled && (
                    <button
                      type="button"
                      disabled={busyKey === `retry:${job.gameId}`}
                      onClick={() => void handleRetryJob(job.gameId)}
                      className="rounded border border-amber-300/40 px-2 py-0.5 text-[11px] font-medium text-amber-200 hover:bg-amber-300/10"
                    >
                      Retry
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/** Compact Brain status card shown on Season Analysis linking directly to the Brain hub. */
export function AgentBrainSummaryCard({ agentId }: { agentId: string }) {
  const [view, setView] = useState<AgentMemoryNotebookView | null>(null);

  useEffect(() => {
    if (!getAuthToken()) return;
    let active = true;
    getAgentMemoryNotebook(agentId)
      .then((next) => {
        if (active) setView(next);
      })
      .catch(() => {
        // Silent fallback on summary card
      });
    return () => {
      active = false;
    };
  }, [agentId]);

  const totalPending =
    (view?.pendingInfluenceCount ?? 0) + (view?.pendingWerewolfCount ?? 0);
  const totalQuotes = view?.notebook?.publicQuotes?.length ?? 0;
  const totalPlaybookNotes =
    (view?.notebook?.influencePlaybook?.length ?? 0)
    + (view?.notebook?.werewolfPlaybook?.length ?? 0)
    + (view?.notebook?.pendingInfluencePlaybook?.length ?? 0)
    + (view?.notebook?.pendingWerewolfPlaybook?.length ?? 0);

  return (
    <section
      aria-label="Agent Brain summary"
      data-testid="agent-brain-summary-card"
      className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border-active/50 bg-surface-raised/45 px-5 py-4"
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-text-primary">
            🧠 Agent Brain · Coaching &amp; Memory
          </h2>
          {totalPending > 0 && (
            <span className="rounded-full bg-amber-400 px-2 py-0.5 text-[11px] font-bold tabular-nums text-black">
              {totalPending} new suggestion{totalPending === 1 ? "" : "s"}
            </span>
          )}
        </div>
        <p className="mt-1 text-xs text-text-secondary">
          {!view
            ? "Run private Coaching Reviews, triage post-game strategy lessons, and manage public cast notes."
            : !view.entitled
              ? "Run Coaching Reviews and preview Game Master Pass Strategy Memory & Public Cast Notes."
              : `${totalPlaybookNotes} strategy notes · ${totalQuotes} public cast note${totalQuotes === 1 ? "" : "s"} · Auto-apply ${view.memoryAutoApply ? "ON" : "OFF"}.`}
        </p>
      </div>
      <Link
        href={`/dashboard/agents/${encodeURIComponent(agentId)}/review`}
        className="shrink-0 rounded-lg border border-amber-300/45 bg-amber-300/12 px-3.5 py-2 text-xs font-semibold text-amber-100 transition-colors hover:bg-amber-300/20"
      >
        Open Brain →
      </Link>
    </section>
  );
}

/** Legacy export alias for any existing imports. */
export function AgentMemoryNotebook({ agentId }: { agentId: string }) {
  return <AgentBrainSummaryCard agentId={agentId} />;
}
