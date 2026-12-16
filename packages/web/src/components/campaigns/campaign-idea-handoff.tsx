"use client";
import { useEffect, useRef, useState } from "react";
import {
  clearCampaignIdea,
  readCampaignIdea,
  type CampaignIdeaPayload,
} from "./season-one-entry";

export interface ResolvedCampaignIdea extends CampaignIdeaPayload {
  id: string;
}

/**
 * Reads a same-tab campaign idea handoff after draft recovery.
 * - On an empty creator, delivers the idea immediately (supporting auto-start
 *   while leaving removal to the caller once dispatch begins, or removing
 *   immediately when not auto-starting).
 * - On an existing conversation/draft, preserves the draft and lets the user
 *   choose to start fresh with the new idea or drop it into the composer.
 */
export function CampaignIdeaHandoff({
  requestId,
  ready,
  hasConversation,
  onApply,
  onStartFresh,
}: {
  requestId?: string;
  ready: boolean;
  hasConversation: boolean;
  onApply: (idea: ResolvedCampaignIdea) => void;
  onStartFresh?: (idea: ResolvedCampaignIdea) => Promise<boolean> | boolean | void;
}) {
  const handled = useRef<string | null>(null);
  const [idea, setIdea] = useState<ResolvedCampaignIdea | null>(null);
  const [startingFresh, setStartingFresh] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!requestId || !ready || handled.current === requestId) return;
    handled.current = requestId;
    try {
      const payload = readCampaignIdea(requestId);
      if (!payload) return;
      const resolved: ResolvedCampaignIdea = { id: requestId, ...payload };
      if (hasConversation) {
        setIdea(resolved);
      } else {
        onApply(resolved);
        if (!resolved.autoStart) {
          clearCampaignIdea(requestId);
        }
      }
    } catch {
      setError(
        "Your starting idea could not be read from browser storage. Return to the character page to copy it, or write it here.",
      );
    }
  }, [requestId, ready, hasConversation, onApply]);

  function applyToComposer() {
    if (!idea) return;
    onApply({ ...idea, autoStart: false });
    try {
      clearCampaignIdea(idea.id);
      setIdea(null);
    } catch {
      setError(
        "Your idea is in the composer, but its temporary browser copy could not be cleared.",
      );
    }
  }

  async function startFresh() {
    if (!idea || !onStartFresh || startingFresh) return;
    setStartingFresh(true);
    setError("");
    try {
      const ok = await onStartFresh(idea);
      if (ok !== false) {
        setIdea(null);
      }
    } catch {
      setError("Could not start fresh right now. Your idea is still here.");
    } finally {
      setStartingFresh(false);
    }
  }

  function dismiss() {
    if (!idea) return;
    try {
      clearCampaignIdea(idea.id);
    } catch {
      // Ignore cleanup failure when dismissing.
    }
    setIdea(null);
  }

  if (!idea && !error) return null;
  return (
    <aside className="mx-auto w-full max-w-3xl px-4 pt-4">
      {idea && (
        <div className="rounded-xl border border-amber-200/30 bg-[#181326]/90 p-4 text-sm text-white/90">
          <p className="font-medium text-amber-100">
            Your starting idea is ready. Your existing draft has been kept.
          </p>
          <blockquote className="my-3 border-l-2 border-violet-300/50 pl-3 text-white/80">
            {idea.text}
          </blockquote>
          <div className="flex flex-wrap items-center gap-3">
            {onStartFresh && (
              <button
                type="button"
                disabled={startingFresh}
                className="influence-button-primary min-h-10 rounded-lg px-4 py-2 text-sm"
                onClick={() => void startFresh()}
              >
                {startingFresh ? "Starting fresh…" : "Start fresh with this idea"}
              </button>
            )}
            <button
              type="button"
              disabled={startingFresh}
              className="influence-button-secondary min-h-10 rounded-lg px-4 py-2 text-sm"
              onClick={applyToComposer}
            >
              Use this idea in the composer
            </button>
            <button
              type="button"
              disabled={startingFresh}
              className="influence-link min-h-10 px-2 py-2 text-xs text-white/70"
              onClick={dismiss}
            >
              Keep current draft
            </button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-amber-200">
          {error}
        </p>
      )}
    </aside>
  );
}
