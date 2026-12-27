"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { expectedUserIdForToken, getAuthGeneration } from "@/lib/api/session";
import { subscribeAuthSessionEvents } from "@/lib/auth-session-events";
import Link from "next/link";
import {
  getAgentLearningHistory,
  getAuthToken,
  isDatabaseWakingError,
  type OwnerLearningReviewHistoryItem,
} from "@/lib/api";
import { HouseWakeNotice } from "@/components/cold-start/house-cold-start";
import { reviewEntryPath, reviewPath } from "./owner-learning-model";

type SettledHistoryState =
  | { key: string; status: "ready"; reviews: OwnerLearningReviewHistoryItem[] }
  | { key: string; status: "error"; waking: boolean };

function subscribeAuthPresence(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const unsubscribeAuth = subscribeAuthSessionEvents({
    "auth:session-ready": onStoreChange,
    "auth:session-refreshed": onStoreChange,
    "auth:session-cleared": onStoreChange,
  });
  window.addEventListener("storage", onStoreChange);
  return () => {
    unsubscribeAuth();
    window.removeEventListener("storage", onStoreChange);
  };
}

function getHistorySession(): string | null {
  const token = getAuthToken();
  if (!token) return null;
  return JSON.stringify([getAuthGeneration(), expectedUserIdForToken(token)]);
}

export function OwnerLearningHistory({
  agentId,
  agentName,
}: {
  agentId: string;
  agentName?: string;
}) {
  const session = useSyncExternalStore(
    subscribeAuthPresence,
    getHistorySession,
    () => null,
  );
  const [reloadNonce, setReloadNonce] = useState(0);
  const [settled, setSettled] = useState<SettledHistoryState | null>(null);
  const requestKey = `${session}:${agentId}:${reloadNonce}`;

  useEffect(() => {
    if (!session) return;
    let active = true;
    getAgentLearningHistory(agentId, 8)
      .then((res) => {
        if (active) {
          setSettled({ key: requestKey, status: "ready", reviews: res.reviews ?? [] });
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setSettled({
            key: requestKey,
            status: "error",
            waking: isDatabaseWakingError(error),
          });
        }
      });
    return () => { active = false; };
  }, [agentId, requestKey, session]);

  if (!session) return null;

  const state = settled?.key === requestKey
    ? settled
    : { key: requestKey, status: "loading" as const };

  return (
    <section className="mt-8" aria-labelledby="coaching-reviews-title">
      <div className="mb-3 flex items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <div>
            <h2 id="coaching-reviews-title" className="influence-section-title">Coaching reviews</h2>
            <p className="influence-copy-muted mt-0.5 text-xs">
              Past strategy audits and revisions for {agentName ?? "this agent"}.
            </p>
          </div>
          {state.status === "loading" && (
            <HouseWakeNotice
              active
              variant="inline"
              subject="coaching history"
              initialLabel="Loading history…"
            />
          )}
        </div>
        <Link
          href={reviewEntryPath(agentId)}
          className="influence-button-secondary rounded-lg px-3 py-1.5 text-xs"
        >
          Open review workbench →
        </Link>
      </div>

      {state.status === "loading" ? (
        <div className="olm-history-list" aria-busy="true" data-testid="owner-learning-history-loading">
          <div className="olm-history-card h-24 animate-pulse opacity-60" />
          <div className="olm-history-card h-24 animate-pulse opacity-40" />
        </div>
      ) : state.status === "error" ? (
        <div
          className="influence-empty-state rounded-xl p-6 text-center text-sm"
          role="alert"
          data-testid="owner-learning-history-error"
          data-waking={state.waking}
        >
          <p className="text-text-primary">
            {state.waking
              ? "The House is still waking up."
              : "Could not load coaching reviews."}
          </p>
          <p className="influence-copy-muted mt-1 text-xs">
            {state.waking
              ? "After quiet hours, past coaching reviews can take a moment to come online. Try again to check saved history."
              : "Hit a temporary problem loading past coaching reviews. Your saved reviews are safe — try again in a moment."}
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              className="influence-button-primary rounded-lg px-3 py-1.5 text-xs"
              onClick={() => setReloadNonce((n) => n + 1)}
            >
              Try again
            </button>
            <Link
              href={reviewEntryPath(agentId)}
              className="influence-button-secondary rounded-lg px-3 py-1.5 text-xs"
            >
              Open review workbench →
            </Link>
          </div>
        </div>
      ) : state.reviews.length === 0 ? (
        <div className="influence-empty-state rounded-xl p-6 text-center text-sm" data-testid="owner-learning-history-empty">
          <p className="text-text-primary">No coaching reviews yet.</p>
          <p className="influence-copy-muted mt-1 text-xs">
            Once {agentName ?? "this agent"} finishes a qualifying match, you can review patterns and draft strategy updates here anytime.
          </p>
        </div>
      ) : (
        <div className="olm-history-list" data-testid="owner-learning-history-list">
          {state.reviews.map((item) => (
            <Link
              key={item.id}
              href={reviewPath(agentId, item.id)}
              className="olm-history-card"
            >
              <div className="olm-history-meta">
                <span className="olm-history-kind">
                  {item.gameKind === "werewolf" ? "Werewolf" : "Influence"}
                </span>
                <span className="olm-history-verdict" data-resolution={item.resolution ?? item.analysisStatus}>
                  {verdictLabel(item)}
                </span>
                <span className="olm-history-date">
                  {formatHistoryDate(item.completedAt ?? item.createdAt)}
                </span>
              </div>
              <p className="olm-history-diagnosis">
                {item.diagnosisPreview ?? "Review in progress or awaiting final report."}
              </p>
              <div className="olm-history-foot">
                <span>{item.selectedGameCount} game{item.selectedGameCount === 1 ? "" : "s"}</span>
                {item.reviewScope === "full_profile" && <span>Full profile</span>}
                {item.appliedFields.length > 0 && (
                  <span>Updated {item.appliedFields.length} field{item.appliedFields.length === 1 ? "" : "s"}</span>
                )}
                <span className="olm-history-open">Open report →</span>
              </div>
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}

function verdictLabel(item: OwnerLearningReviewHistoryItem): string {
  if (item.resolution === "applied") return "Applied";
  if (item.resolution === "manual_update") return "Customized";
  if (item.resolution === "no_change") return "No update needed";
  if (item.resolution === "declined") return "Kept current";
  if (item.resolution === "superseded") return "Superseded";
  if (item.resolution === "failed" || item.analysisStatus === "failed") return "Interrupted";
  if (item.analysisStatus === "ready") return "Ready to review";
  return "In progress";
}

function formatHistoryDate(iso: string): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(iso));
}
