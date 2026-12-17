"use client";
import { useEffect, useRef } from "react";
import {
  clearCampaignIdea,
  readCampaignIdea,
  type CampaignIdeaPayload,
} from "./season-one-entry";

export interface ResolvedCampaignIdea extends CampaignIdeaPayload {
  id: string;
}

/**
 * Headless same-tab campaign idea handoff run after draft recovery completes.
 * - On an empty creator, delivers the idea immediately for auto-generation.
 * - On an existing draft, immediately replaces the prior draft and starts
 *   generating with the new idea the visitor explicitly submitted on the
 *   landing page (except when an anonymous visitor has exhausted all free
 *   turns, in which case their preview is preserved and signup is opened).
 */
export function CampaignIdeaHandoff({
  requestId,
  ready,
  hasConversation,
  anonymousExhausted = false,
  onApply,
  onStartFresh,
  onRequireAccount,
}: {
  requestId?: string;
  ready: boolean;
  hasConversation: boolean;
  anonymousExhausted?: boolean;
  onApply: (idea: ResolvedCampaignIdea) => void;
  onStartFresh?: (idea: ResolvedCampaignIdea) => Promise<boolean> | boolean | void;
  onRequireAccount?: () => void;
}) {
  const handled = useRef<string | null>(null);

  useEffect(() => {
    if (!requestId || !ready || handled.current === requestId) return;
    handled.current = requestId;
    try {
      const payload = readCampaignIdea(requestId);
      if (!payload) return;
      const resolved: ResolvedCampaignIdea = { id: requestId, ...payload };
      if (hasConversation) {
        if (anonymousExhausted) {
          clearCampaignIdea(requestId);
          onRequireAccount?.();
          return;
        }
        if (onStartFresh) {
          void Promise.resolve(onStartFresh(resolved)).catch(() => {
            onApply(resolved);
          });
          return;
        }
      }
      onApply(resolved);
      if (!resolved.autoStart) {
        clearCampaignIdea(requestId);
      }
    } catch {
      // Ignore storage access errors; visitor can still type directly in the creator.
    }
  }, [
    requestId,
    ready,
    hasConversation,
    anonymousExhausted,
    onApply,
    onStartFresh,
    onRequireAccount,
  ]);

  return null;
}
