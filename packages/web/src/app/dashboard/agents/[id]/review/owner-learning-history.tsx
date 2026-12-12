"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  getAgentLearningHistory,
  getAuthToken,
  type OwnerLearningReviewHistoryItem,
} from "@/lib/api";
import { reviewEntryPath, reviewPath } from "./owner-learning-model";

export function OwnerLearningHistory({
  agentId,
  agentName,
}: {
  agentId: string;
  agentName?: string;
}) {
  const [reviews, setReviews] = useState<OwnerLearningReviewHistoryItem[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!getAuthToken()) return;
    let active = true;
    getAgentLearningHistory(agentId, 8)
      .then((res) => {
        if (active) setReviews(res.reviews ?? []);
      })
      .catch(() => {
        if (active) setReviews([]);
      })
      .finally(() => {
        if (active) setLoaded(true);
      });
    return () => { active = false; };
  }, [agentId]);

  if (!loaded) return null;

  return (
    <section className="mt-8" aria-labelledby="coaching-reviews-title">
      <div className="mb-3 flex items-center justify-between gap-4">
        <div>
          <h2 id="coaching-reviews-title" className="influence-section-title">Coaching reviews</h2>
          <p className="influence-copy-muted mt-0.5 text-xs">
            Past strategy audits and revisions for {agentName ?? "this agent"}.
          </p>
        </div>
        <Link
          href={reviewEntryPath(agentId)}
          className="influence-button-secondary rounded-lg px-3 py-1.5 text-xs"
        >
          Open review workbench →
        </Link>
      </div>

      {reviews.length === 0 ? (
        <div className="influence-empty-state rounded-xl p-6 text-center text-sm">
          <p className="text-text-primary">No coaching reviews yet.</p>
          <p className="influence-copy-muted mt-1 text-xs">
            Once {agentName ?? "this agent"} finishes a qualifying match, you can review patterns and draft strategy updates here anytime.
          </p>
        </div>
      ) : (
        <div className="olm-history-list">
          {reviews.map((item) => (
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
