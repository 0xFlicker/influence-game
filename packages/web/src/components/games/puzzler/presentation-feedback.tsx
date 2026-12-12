"use client";

import Link from "next/link";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useAdminSession, useAdminValue, type Operation } from "@/app/admin/admin-session";
import { cancelPresentationJob, feedbackPath, type PresentationEditions, type PresentationJob, type PresentationJobList, type PuzzlerSource } from "@/lib/puzzler-api";
import { presentationEditorPath } from "@/lib/puzzler-replay-paths";
import { OptionalBudget, optionalBudgetUsd } from "./optional-budget";

const cost = new Intl.NumberFormat("en-US", {style: "currency", currency: "USD", maximumFractionDigits: 4});
const button = "influence-button-secondary rounded-md px-4 py-2 text-sm";
export const feedbackSubmitKey = (gameId: string) => `operation:${feedbackPath}/${gameId}`;
export const isBuilding = (job: PresentationJob) => job.status === "running" || job.status === "queued";

export function FeedbackForm({ source, momentId, baseRevision, ready }: {
  source: PuzzlerSource; momentId: string; baseRevision: string; ready: boolean;
}) {
  const session = useAdminSession(), client = useQueryClient();
  const key = feedbackSubmitKey(source.gameId);
  const [operation] = useAdminValue<Operation | null>(key, null);
  const unknown = operation?.phase === "unknown";
  const draftKey = `draft:${feedbackPath}/${source.gameId}/${source.sourceDigest}/${baseRevision}/${momentId}`;
  const [draft, setDraft] = useAdminValue(draftKey, {feedback: "", budget: ""});
  const submit = useMutation({
    mutationFn: async () => {
      // Unknown outcomes replay the exact original request and paid-work ID,
      // even if the operator has since navigated to a different moment.
      const input = unknown ? operation.body : {
        requestId: crypto.randomUUID(), gameId: source.gameId, versionDigest: source.versionDigest, momentId,
        feedback: draft.feedback.trim(), baseRevision, sourceDigest: source.sourceDigest,
        audience: "combined", maxBuildCostUsd: optionalBudgetUsd(draft.budget, "build"),
      };
      const result = await session.execute<PresentationJob>(key, feedbackPath, input);
      if (!result || !session.active) return;
      const queryKey = ["admin", session.scope, "puzzler-feedback", result.versionDigest];
      await client.cancelQueries({queryKey});
      if (!session.active) return;
      client.setQueryData<PresentationJobList>(queryKey, old => ({
        ...old,
        jobs: [result, ...(old?.jobs ?? []).filter(job => job.id !== result.id)],
      }));
      if (result.sourceDigest === source.sourceDigest && result.momentId === momentId && result.baseRevision === baseRevision) {
        setDraft({feedback: "", budget: draft.budget});
      }
    },
  });
  const submitting = submit.isPending || operation?.phase === "submitting";
  return <form className="space-y-3" onSubmit={e => {
    e.preventDefault();
    if (!submitting && (unknown || ready && draft.feedback.trim())) submit.mutate();
  }}>
    {unknown ?
      <div role="alert" className="space-y-2 text-amber-100">
        <p>The request may have reached Codex. Retry this exact request to check its status.</p>
        {operation.error && <p className="break-words text-red-200">{operation.error}</p>}
        <p className="break-words">{String(operation.body.feedback)}</p>
      </div> :
      <fieldset disabled={submitting} className="min-w-0 space-y-3">
        <label className="block font-medium">Feedback on this moment
          <textarea rows={4} maxLength={12000}
            className="mt-2 block w-full rounded-md border border-white/20 bg-surface-raised px-3 py-2 text-sm font-normal text-white focus:outline-cyan-300"
            placeholder="Show who took the lead and how the score changed."
            value={draft.feedback} onInput={e => setDraft({...draft, feedback: e.currentTarget.value})} />
        </label>
        <OptionalBudget label="Revision budget · USD" value={draft.budget} onChange={budget => setDraft({...draft, budget})} />
        <p className="text-xs leading-relaxed text-white/65">
          Codex uses paid authoring to prepare a preview. No players take another turn.
          {draft.budget.trim() && " The last call can take spending over the limit."} Sandbox fees are separate.
        </p>
      </fieldset>}
    {submit.error && !unknown && <p role="alert" className="break-words text-red-200">{submit.error.message}</p>}
    <button className="influence-button-primary rounded-md px-4 py-2.5 text-sm font-medium" disabled={submitting || !unknown && (!draft.feedback.trim() || !ready)}>
      {submitting ? "Submitting…" : unknown ? "Retry same request" : "Propose presentation change"}
    </button>
    {submit.isSuccess && <p role="status" className="text-cyan-100">Follow this request in Feedback and proposals below.</p>}
  </form>;
}

const statuses = { queued: "Queued", running: "Codex is editing", ready: "Ready", failed: "Failed", cancelled: "Cancelled" };
export function FeedbackHistory({jobs, unreadable, editions, refresh}: PresentationJobList & {
  editions: PresentationEditions; refresh: () => void;
}) {
  const session = useAdminSession();
  const cancel = useMutation({ mutationFn: cancelPresentationJob, onSettled: () => { if (session.active) refresh(); } });
  return <section className="space-y-2 border-t border-white/15 pt-4">
    <div className="flex flex-wrap items-center gap-4">
      <h2 className="text-xl font-medium">Feedback and proposals</h2>
      <button className="py-2 text-sm text-white/75 underline" onClick={refresh}>Refresh activity</button>
    </div>
    {!!unreadable && <p role="alert" className="text-sm text-amber-100">
      {unreadable === 1 ? "One failed request could not load its saved feedback." : `${unreadable} failed requests could not load their saved feedback.`}
    </p>}
    {!jobs.length && !unreadable && <p className="text-sm text-white/65">No feedback submitted for this version.</p>}
    {cancel.error && <p role="alert" className="text-sm text-red-200">{cancel.error.message}</p>}
    {jobs.map(job => {
      const revision = editions.revisions.find(r => r.id === job.revisionId);
      return <article key={job.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 py-4 text-sm">
        <div className="min-w-0 max-w-prose space-y-2 break-words">
          <p className="whitespace-pre-wrap">{job.feedback}</p>
          <p className="text-white/65">
            {new Date(job.createdAt).toLocaleString()} · {job.submissions}/3 submissions · {cost.format(job.estimatedCostUsd)} estimated token cost
            {job.maxBuildCostUsd !== undefined && ` · ${cost.format(job.maxBuildCostUsd)} soft limit`}
            {job.unpricedAttempts > 0 && <span className="text-amber-100"> · {job.unpricedAttempts} unpriced</span>}
          </p>
          {job.failure && <p className="whitespace-pre-wrap text-amber-100">{job.failure}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <span className="text-cyan-100" role="status">{job.cancelling ? "Stopping Codex" :
            revision?.id === editions.active ? "Published" : revision?.everPublished ? "Previous" :
            job.revisionId && !revision ? "Not in this review" : statuses[job.status]}</span>
          {isBuilding(job) && !job.cancelling && <button className={button} disabled={cancel.isPending} onClick={() => cancel.mutate(job.id)}>Cancel edit</button>}
          {revision && <Link className="font-medium underline" href={presentationEditorPath(job.gameId, {
            revision: revision.id, moment: job.momentId, audience: job.audience,
          })}>{revision.everPublished ? "View edition" : "Review proposal"}</Link>}
        </div>
      </article>;
    })}
  </section>;
}
