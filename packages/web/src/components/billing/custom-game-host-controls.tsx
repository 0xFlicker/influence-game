"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import {
  cancelCustomGame,
  fillCustomGame,
  getCustomGameHostStatus,
  startCustomGame,
  type CustomGameHostStatus,
} from "@/lib/billing-api";

export function CustomGameHostControls({
  gameId,
  slug,
  onUpdated,
}: {
  gameId: string;
  slug: string;
  onUpdated: () => Promise<void> | void;
}) {
  const router = useRouter();
  const { authenticated, account } = useAuth();
  const [status, setStatus] = useState<CustomGameHostStatus | null>(null);
  const [pending, setPending] = useState<"fill" | "start" | "cancel" | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const accountId = account?.id;

  const loadStatus = useCallback(
    async (signal?: AbortSignal) => {
      if (!authenticated || !accountId) return;
      try {
        const next = await getCustomGameHostStatus(gameId, signal);
        if (!signal?.aborted) setStatus(next);
      } catch {
        if (!signal?.aborted) setStatus(null);
      }
    },
    [authenticated, accountId, gameId],
  );

  useEffect(() => {
    if (!authenticated || !accountId) return;
    const controller = new AbortController();
    void loadStatus(controller.signal);
    return () => controller.abort();
  }, [authenticated, accountId, loadStatus]);

  const activeStatus = authenticated && accountId ? status : null;
  if (!activeStatus?.isHost || activeStatus.status !== "waiting") {
    return null;
  }

  async function runAction(action: "fill" | "start" | "cancel") {
    if (pending) return;
    setPending(action);
    setError(null);
    try {
      if (action === "fill") {
        await fillCustomGame(gameId);
      } else if (action === "start") {
        await startCustomGame(gameId);
      } else {
        await cancelCustomGame(gameId);
        router.push("/games");
        return;
      }
      await loadStatus();
      await onUpdated();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : `Could not ${action} custom game.`,
      );
    } finally {
      setPending(null);
    }
  }

  async function copyInviteLink() {
    const path =
      activeStatus?.gameKind === "werewolf"
        ? `/werewolf/${encodeURIComponent(slug)}`
        : `/games/${encodeURIComponent(slug)}`;
    const url =
      typeof window !== "undefined" ? `${window.location.origin}${path}` : path;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  const startLabel =
    pending === "start"
      ? "Starting…"
      : activeStatus.operatorExempt || activeStatus.quotedCredits === 0
        ? "Start Game"
        : `Start Game (${activeStatus.quotedCredits.toLocaleString()} cr)`;

  return (
    <div
      className="mt-5 rounded-xl border border-white/10 bg-white/[0.03] p-4 space-y-3"
      aria-label="Custom game host controls"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
          Custom Game Host
        </span>
        <span className="font-mono text-xs text-text-secondary">
          {activeStatus.operatorExempt
            ? "Operator host · 0 cr"
            : `${activeStatus.quotedCredits.toLocaleString()} cr reserved on start · Balance: ${activeStatus.availableCredits.toLocaleString()} cr`}
        </span>
      </div>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="influence-button-quiet rounded-lg px-3.5 py-2 text-xs font-medium"
          onClick={() => void copyInviteLink()}
        >
          {copied ? "Invite Link Copied" : "Copy Invite Link"}
        </button>

        {activeStatus.canFill && (
          <button
            type="button"
            disabled={pending !== null}
            className="influence-button-quiet rounded-lg px-3.5 py-2 text-xs font-medium disabled:opacity-50"
            onClick={() => void runAction("fill")}
          >
            {pending === "fill" ? "Filling…" : "Fill Open Seats with House Cast"}
          </button>
        )}

        <button
          type="button"
          disabled={pending !== null || !activeStatus.canStart}
          className="influence-button-primary rounded-lg px-4 py-2 text-xs font-semibold disabled:opacity-50"
          onClick={() => void runAction("start")}
        >
          {startLabel}
        </button>

        <button
          type="button"
          disabled={pending !== null}
          className="influence-button-danger rounded-lg px-3.5 py-2 text-xs font-medium disabled:opacity-50"
          onClick={() => void runAction("cancel")}
        >
          {pending === "cancel" ? "Cancelling…" : "Cancel Lobby"}
        </button>
      </div>

      {!activeStatus.canAfford && (
        <p className="text-xs text-amber-300">
          Insufficient House Credits to start ({activeStatus.quotedCredits.toLocaleString()} cr required).{" "}
          <Link href="/pricing#packs" className="underline hover:opacity-80">
            Add credits
          </Link>
        </p>
      )}

      {error && (
        <p role="alert" className="text-xs text-red-300">
          {error}
        </p>
      )}
    </div>
  );
}
