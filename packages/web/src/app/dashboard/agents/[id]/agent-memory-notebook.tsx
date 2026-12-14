"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { getAuthToken } from "@/lib/api";
import {
  clearAgentMemoryNotebook,
  forgetAgentMemoryOpponent,
  getAgentMemoryNotebook,
  requestAgentMemoryCompaction,
  setAgentMemoryEnabled,
  updateAgentMemoryPlaybook,
  type AgentMemoryGameKind,
  type AgentMemoryNotebookView,
  type AgentMemoryTrustStance,
} from "@/lib/agent-memory-api";

const MAX_NOTES = 8;
const MAX_NOTE_CHARS = 220;

function stanceMeta(stance: AgentMemoryTrustStance): {
  label: string;
  className: string;
} {
  switch (stance) {
    case "trusted_ally":
      return {
        label: "Trusted Ally",
        className: "border-emerald-400/35 bg-emerald-500/15 text-emerald-200",
      };
    case "rival":
      return {
        label: "Rival",
        className: "border-rose-400/35 bg-rose-500/15 text-rose-200",
      };
    case "cautious":
      return {
        label: "Cautious",
        className: "border-amber-400/35 bg-amber-500/15 text-amber-200",
      };
    case "unpredictable":
      return {
        label: "Unpredictable",
        className: "border-violet-400/35 bg-violet-500/15 text-violet-200",
      };
    case "neutral":
      return {
        label: "Neutral",
        className: "border-white/15 bg-white/5 text-white/70",
      };
  }
}

export function AgentMemoryNotebook({ agentId }: { agentId: string }) {
  const [view, setView] = useState<AgentMemoryNotebookView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [gameKind, setGameKind] = useState<AgentMemoryGameKind>("influence");
  const [editingPlaybook, setEditingPlaybook] = useState(false);
  const [draftNotes, setDraftNotes] = useState<string[]>([]);
  const [newNoteText, setNewNoteText] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);

  const load = useCallback(async () => {
    if (!getAuthToken()) return;
    try {
      const next = await getAgentMemoryNotebook(agentId);
      if (next && typeof next === "object" && next.notebook) {
        setView(next);
        setError(null);
      } else {
        setView(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load memory notebook.");
    } finally {
      setLoading(false);
    }
  }, [agentId]);

  useEffect(() => {
    void load();
    const onSession = () => void load();
    window.addEventListener("auth:session-ready", onSession);
    return () => window.removeEventListener("auth:session-ready", onSession);
  }, [load]);

  async function handleToggle(nextEnabled: boolean) {
    if (!view || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await setAgentMemoryEnabled(agentId, nextEnabled);
      await load();
      setNotice(
        nextEnabled
          ? "Cross-Game Memory enabled. Completed games will now auto-compact into this notebook."
          : "Cross-Game Memory turned off. Existing notes stay saved below.",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update memory setting.");
    } finally {
      setBusy(false);
    }
  }

  function startEditingPlaybook() {
    if (!view) return;
    const notes =
      gameKind === "werewolf"
        ? view.notebook.werewolfPlaybook
        : view.notebook.influencePlaybook;
    setDraftNotes(notes.map((entry) => entry.note));
    setNewNoteText("");
    setEditingPlaybook(true);
    setNotice(null);
    setError(null);
  }

  function addDraftNote() {
    const clean = newNoteText.replace(/\s+/g, " ").trim();
    if (!clean || draftNotes.length >= MAX_NOTES) return;
    setDraftNotes((prev) => [...prev, clean.slice(0, MAX_NOTE_CHARS)]);
    setNewNoteText("");
  }

  async function savePlaybook() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const cleaned = draftNotes
        .map((n) => n.replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .slice(0, MAX_NOTES);
      const updated = await updateAgentMemoryPlaybook(agentId, gameKind, cleaned);
      setView(updated);
      setEditingPlaybook(false);
      setNotice("Playbook saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save playbook.");
    } finally {
      setBusy(false);
    }
  }

  async function handleForgetOpponent(opponentProfileId: string, opponentName: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await forgetAgentMemoryOpponent(agentId, opponentProfileId, gameKind);
      setView(updated);
      setNotice(`Removed ${opponentName} from ${gameKind === "werewolf" ? "Werewolf" : "Influence"} impressions.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove opponent impression.");
    } finally {
      setBusy(false);
    }
  }

  async function handleClearNotebook() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await clearAgentMemoryNotebook(agentId);
      setView(updated);
      setConfirmClear(false);
      setEditingPlaybook(false);
      setNotice("Memory notebook cleared.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to clear memory notebook.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRetryCompaction(gameId: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await requestAgentMemoryCompaction(agentId, gameId);
      await load();
      setNotice("Memory compaction queued.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to queue compaction.");
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <section className="influence-panel mt-6 rounded-xl p-6" aria-busy="true">
        <div className="h-4 w-48 rounded bg-white/10 animate-pulse" />
        <div className="mt-3 h-3 w-72 rounded bg-white/5 animate-pulse" />
      </section>
    );
  }

  if (!view) {
    return error ? (
      <section className="mt-6 rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-xs text-red-200">
        {error}
      </section>
    ) : null;
  }

  const playbookNotes =
    gameKind === "werewolf"
      ? view.notebook.werewolfPlaybook
      : view.notebook.influencePlaybook;
  const opponents = view.notebook.opponents.filter((o) => o.gameKind === gameKind);
  const recentGames = view.notebook.recentGames.filter((g) => g.gameKind === gameKind);
  const hasAnyMemory =
    view.notebook.influencePlaybook.length > 0
    || view.notebook.werewolfPlaybook.length > 0
    || view.notebook.opponents.length > 0
    || view.notebook.recentGames.length > 0;

  return (
    <section
      className="influence-panel mt-6 rounded-xl p-6"
      aria-labelledby="agent-memory-notebook-title"
      data-testid="agent-memory-notebook"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="agent-memory-notebook-title" className="influence-section-title">
              Cross-Game Memory Notebook
            </h2>
            <span className="rounded-full border border-indigo-400/35 bg-indigo-500/15 px-2.5 py-0.5 text-[11px] font-medium text-indigo-200">
              Game Master Pass
            </span>
            {view.memoryEnabled && view.entitled && (
              <span className="rounded-full border border-emerald-400/35 bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-200">
                Active
              </span>
            )}
            {view.paused && (
              <span className="rounded-full border border-amber-400/35 bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-medium text-amber-200">
                Paused (Pass inactive)
              </span>
            )}
          </div>
          <p className="influence-copy-muted mt-1.5 max-w-2xl text-xs">
            Automatically compacts post-game lessons and opponent impressions from completed games into a private notebook carried into future matches. Influence and Werewolf memories stay strictly separate, and only opponents seated at the same table are recalled.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {view.entitled ? (
            <button
              type="button"
              role="switch"
              aria-checked={view.memoryEnabled}
              disabled={busy}
              onClick={() => void handleToggle(!view.memoryEnabled)}
              className={`rounded-lg border px-3.5 py-2 text-xs font-medium transition-colors ${
                view.memoryEnabled
                  ? "border-emerald-400/40 bg-emerald-500/20 text-emerald-100 hover:bg-emerald-500/30"
                  : "border-border-active bg-white/5 text-text-primary hover:bg-white/10"
              }`}
            >
              {view.memoryEnabled ? "Memory On" : "Enable Memory"}
            </button>
          ) : (
            <>
              {view.memoryEnabled && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleToggle(false)}
                  className="rounded-lg border border-border-active bg-white/5 px-3 py-2 text-xs text-text-secondary hover:text-text-primary"
                >
                  Turn Off
                </button>
              )}
              <Link
                href="/pricing"
                className="rounded-lg bg-indigo-500 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-indigo-400"
              >
                Unlock with Game Master Pass →
              </Link>
            </>
          )}
        </div>
      </div>

      {view.paused && (
        <div className="mt-4 rounded-lg border border-amber-400/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-100">
          Your saved notebook is safe and editable below, but automatic post-game compaction and in-game memory recall are paused until your Game Master Pass is active again.
        </div>
      )}

      {error && (
        <p className="mt-4 rounded-lg border border-red-400/30 bg-red-500/10 px-4 py-2.5 text-xs text-red-200" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="mt-4 rounded-lg border border-emerald-400/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200" role="status">
          {notice}
        </p>
      )}

      {/* Mode selector + stats */}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-b border-border-active/60 pb-3">
        <div className="inline-flex rounded-lg border border-border-active/80 bg-black/25 p-0.5" role="tablist" aria-label="Memory game mode">
          {(["influence", "werewolf"] as const).map((kind) => {
            const active = gameKind === kind;
            const count =
              kind === "werewolf"
                ? view.notebook.werewolfPlaybook.length
                : view.notebook.influencePlaybook.length;
            return (
              <button
                key={kind}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  setGameKind(kind);
                  setEditingPlaybook(false);
                }}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? "bg-white/12 text-text-primary"
                    : "text-text-muted hover:text-text-primary"
                }`}
              >
                {kind === "werewolf" ? "Werewolf" : "Influence"} ({count})
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs text-text-muted">
          <span>{view.compactedGameCount} compacted game{view.compactedGameCount === 1 ? "" : "s"}</span>
          <span>·</span>
          <span>{opponents.length} opponent read{opponents.length === 1 ? "" : "s"}</span>
          {hasAnyMemory && (
            confirmClear ? (
              <span className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleClearNotebook()}
                  className="rounded border border-rose-400/40 bg-rose-500/20 px-2 py-0.5 text-[11px] font-medium text-rose-100 hover:bg-rose-500/30"
                >
                  Confirm clear
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClear(false)}
                  className="text-[11px] text-text-muted hover:text-text-primary"
                >
                  Cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                className="text-xs text-rose-300/80 underline-offset-4 hover:text-rose-200 hover:underline"
              >
                Clear notebook
              </button>
            )
          )}
        </div>
      </div>

      {/* Personal Playbook */}
      <div className="mt-5">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-text-muted">
            Personal {gameKind === "werewolf" ? "Werewolf" : "Influence"} Playbook ({playbookNotes.length}/{MAX_NOTES})
          </h3>
          {!editingPlaybook ? (
            <button
              type="button"
              onClick={startEditingPlaybook}
              className="text-xs font-medium text-indigo-300 hover:text-indigo-200"
            >
              Edit notes
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void savePlaybook()}
                className="rounded-md bg-emerald-400/90 px-2.5 py-1 text-xs font-semibold text-black hover:bg-emerald-300"
              >
                Save
              </button>
              <button
                type="button"
                onClick={() => setEditingPlaybook(false)}
                className="text-xs text-text-muted hover:text-text-primary"
              >
                Cancel
              </button>
            </div>
          )}
        </div>

        {editingPlaybook ? (
          <div className="mt-3 space-y-2">
            {draftNotes.map((note, idx) => (
              <div key={idx} className="flex items-center gap-2">
                <input
                  type="text"
                  value={note}
                  maxLength={MAX_NOTE_CHARS}
                  onChange={(e) =>
                    setDraftNotes((prev) =>
                      prev.map((item, i) => (i === idx ? e.target.value : item)),
                    )
                  }
                  className="flex-1 rounded-lg border border-border-active bg-black/30 px-3 py-1.5 text-xs text-text-primary focus:border-indigo-400 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() =>
                    setDraftNotes((prev) => prev.filter((_, i) => i !== idx))
                  }
                  className="rounded-md border border-white/10 px-2 py-1 text-xs text-text-muted hover:text-rose-200"
                  aria-label="Remove note"
                >
                  Remove
                </button>
              </div>
            ))}
            {draftNotes.length < MAX_NOTES && (
              <div className="flex items-center gap-2 pt-1">
                <input
                  type="text"
                  value={newNoteText}
                  maxLength={MAX_NOTE_CHARS}
                  placeholder="Add a strategic reminder for future games…"
                  onChange={(e) => setNewNoteText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addDraftNote();
                    }
                  }}
                  className="flex-1 rounded-lg border border-border-active/70 bg-black/20 px-3 py-1.5 text-xs text-text-primary placeholder:text-text-muted/60 focus:border-indigo-400 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={addDraftNote}
                  className="rounded-lg border border-border-active bg-white/5 px-3 py-1.5 text-xs text-text-primary hover:bg-white/10"
                >
                  + Add
                </button>
              </div>
            )}
          </div>
        ) : playbookNotes.length === 0 ? (
          <p className="influence-copy-muted mt-2 rounded-lg border border-dashed border-border-active/60 px-4 py-4 text-xs">
            No {gameKind === "werewolf" ? "Werewolf" : "Influence"} playbook notes yet.{" "}
            {view.memoryEnabled && view.entitled
              ? "Play a game and your agent will automatically distill lessons here after completion."
              : "Enable Cross-Game Memory with Game Master Pass to start building lessons automatically."}
          </p>
        ) : (
          <ul className="mt-2.5 space-y-2">
            {playbookNotes.map((entry) => (
              <li
                key={entry.id}
                className="rounded-lg border border-border-active/60 bg-black/20 px-3.5 py-2.5 text-xs text-text-primary"
              >
                {entry.note}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Opponent Impressions Dossier */}
      <div className="mt-6">
        <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-text-muted">
          Opponent Impressions ({opponents.length})
        </h3>
        {opponents.length === 0 ? (
          <p className="influence-copy-muted mt-2 text-xs">
            No tracked opponent reads for {gameKind === "werewolf" ? "Werewolf" : "Influence"} yet. Real player-owned agents met in completed games appear here.
          </p>
        ) : (
          <div className="mt-2.5 grid gap-2.5 sm:grid-cols-2">
            {opponents.map((dossier) => {
              const badge = stanceMeta(dossier.trustStance);
              return (
                <div
                  key={`${dossier.gameKind}:${dossier.opponentProfileId}`}
                  className="rounded-lg border border-border-active/70 bg-black/20 p-3.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-sm font-medium text-text-primary">
                        {dossier.opponentName}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                        <span className="text-[11px] text-text-muted">
                          {dossier.gamesTogether} game{dossier.gamesTogether === 1 ? "" : "s"} together
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void handleForgetOpponent(
                          dossier.opponentProfileId,
                          dossier.opponentName,
                        )
                      }
                      className="text-[11px] text-text-muted hover:text-rose-200"
                    >
                      Forget
                    </button>
                  </div>
                  <p className="mt-2 text-xs text-text-secondary">
                    {dossier.impression}
                  </p>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Recent Compacted Games & Jobs */}
      {(recentGames.length > 0 || view.recentJobs.length > 0) && (
        <details className="mt-6 rounded-lg border border-border-active/60 bg-black/15 p-4">
          <summary className="cursor-pointer list-none text-xs font-medium text-text-primary">
            Compaction log ({recentGames.length} {gameKind === "werewolf" ? "Werewolf" : "Influence"} takeaway{recentGames.length === 1 ? "" : "s"} · {view.recentJobs.length} recent job{view.recentJobs.length === 1 ? "" : "s"})
          </summary>

          {recentGames.length > 0 && (
            <div className="mt-3 space-y-2">
              {recentGames.map((entry) => (
                <div
                  key={`${entry.gameKind}:${entry.gameId}`}
                  className="rounded-md border border-border-active/50 bg-black/20 px-3 py-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <Link
                      href={`/games/${encodeURIComponent(entry.gameSlug ?? entry.gameId)}`}
                      className="font-medium text-text-primary hover:text-phase"
                    >
                      {entry.gameSlug ?? entry.gameId.slice(0, 8)}
                    </Link>
                    <span className="text-[11px] text-text-muted">
                      {new Date(entry.compactedAt).toLocaleDateString()}
                    </span>
                  </div>
                  <p className="mt-1 text-text-secondary">{entry.outcomeSummary}</p>
                  <p className="mt-0.5 text-text-muted">Takeaway: {entry.takeaway}</p>
                </div>
              ))}
            </div>
          )}

          {view.recentJobs.some((job) => job.status !== "completed") && (
            <div className="mt-3 space-y-1.5 border-t border-border-active/50 pt-3">
              {view.recentJobs
                .filter((job) => job.status !== "completed")
                .map((job) => (
                  <div
                    key={job.id}
                    className="flex items-center justify-between gap-2 text-xs text-text-muted"
                  >
                    <span>
                      {job.gameSlug ?? job.gameId.slice(0, 8)} ({job.gameKind}) —{" "}
                      <strong className="text-text-secondary">{job.status}</strong>
                      {job.errorCode ? ` (${job.errorCode})` : ""}
                    </span>
                    {job.status === "failed" && view.entitled && view.memoryEnabled && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleRetryCompaction(job.gameId)}
                        className="text-indigo-300 hover:text-indigo-200"
                      >
                        Retry
                      </button>
                    )}
                  </div>
                ))}
            </div>
          )}
        </details>
      )}
    </section>
  );
}
