"use client";
import { useState } from "react";
import { apiFetch } from "@/lib/api";

/** Idempotent in-place resume: retrying after a transient 503 launches the exact same game. */
export function ResumeGameButton({ gameId, disabled = false, onResumed }: {
  gameId: string; disabled?: boolean; onResumed: (gameId: string) => void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return <span className="inline-flex max-w-full flex-col gap-1">
    <button
      type="button"
      disabled={disabled || busy}
      className="min-h-8 rounded-md border border-emerald-600/50 px-2.5 py-1 text-xs text-emerald-200 transition-colors hover:border-emerald-400/70 hover:bg-emerald-950/40 focus:outline-none focus:ring-2 focus:ring-emerald-400 disabled:opacity-50"
      title="Resume this suspended game in place from its committed turn without losing progress or visual renders."
      onClick={async event => {
        event.stopPropagation();
        setBusy(true);
        setError(null);
        try {
          const result = await apiFetch<{ gameId: string }>(`/api/admin/games/${encodeURIComponent(gameId)}/resume`, { method: "POST" });
          await onResumed(result.gameId);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : "Resume failed. Try again to relaunch this game.");
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? "Resuming…" : "Resume game"}
    </button>
    {error ? <span role="alert" className="max-w-sm whitespace-normal text-xs text-red-300">{error}</span> : null}
  </span>;
}
