"use client";

import { subscribeSessionReady } from "@/hooks/use-session-ready";
import Link from "next/link";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { ApiError, apiFetch, getAuthToken, resolveApiUrl } from "@/lib/api";
import { MODERATION_PENDING_COUNT_QUERY_KEY } from "@/hooks/use-moderation-pending-count";

type Route = "ordinary" | "escalated";
type Filter = "all" | "available" | "mine" | "flagged" | "ai_review" | "screening_incomplete" | "legacy_unscreened";
type Disposition = "allowed" | "rejected";
type QueueItem = {
  id: string;
  name: string;
  disposition: Disposition;
  held?: boolean;
  flagged: boolean;
  ownSubmission: boolean;
  isLatestSubmission?: boolean;
  claimedBy: string | null;
  screeningStatus: string | null;
  aiRecommendation: string | null;
  reviewStatus: string;
  createdAt?: string;
};
type Queue = {
  activeClaim: { reviewId: string; route: Route } | null;
  items: QueueItem[];
  nextOffset: number | null;
  legacyUnscreenedCount?: number;
  serverTime: string;
  canEscalateReview: boolean;
  canUndo: boolean;
};
type Screening = {
  mode: "enforced" | "historical";
  status: "pending" | "running" | "completed" | "incomplete";
  policyVersion: string;
  models: string[];
  failureCode: string | null;
  failureHttpStatus?: number | null;
  failureProviderCode?: string | null;
  finishedAt: string | null;
  recommendation: "no_concern" | "review" | "inconclusive" | null;
  assessmentScope: "full" | "collusion_only";
  safetyRefused: boolean;
  attempts: {
    stage: string;
    ordinal: number;
    outcome: string | null;
    httpStatus: number | null;
    providerCode: string | null;
    refusal: string | null;
  }[];
  result: { recommendation: "no_concern" | "review" | "inconclusive"; summary: string; findings: { category: string; source: "text" | "image"; field: string; quote: string; assetHash: string; explanation: string }[] } | null;
  safetySignals: { model: string; flagged: boolean; categories: Record<string, boolean>; scores: Record<string, number> } | null;
};
type Revision = { id?: string; agentProfileId?: string; userId?: string; snapshot: Record<string, unknown> };
type OwnerSummary = {
  publicId: string;
  handle: string | null;
  displayName: string | null;
  bannedAt: string | null;
  deletedAt: string | null;
};
type Detail = {
  screening: Screening | null;
  isLatestSubmission: boolean;
  newerRevisionIsLive?: boolean;
  newerLiveRevisionHumanApproved?: boolean;
  rejectKeepsNewerLive?: boolean;
  canUndo: boolean;
  archived: boolean;
  owner?: OwnerSummary | null;
  review: { id: string; version: number; cycle?: number; status: string; route: Route; disposition: Disposition; held: boolean; createdAt?: string };
  revision: Revision;
  parent: Revision | null;
  claim: { token?: string; expiresAt: string } | null;
  serverTime: string;
  history: { id: string; kind: string; actorId: string; decisionVersion?: number; beforeDisposition?: Disposition; disposition?: Disposition; reason: string | null; createdAt: string }[];
};
type Preview = {
  fingerprint: string;
  reviewVersion: number;
  beforeDisposition: Disposition;
  afterDisposition: Disposition;
  beforeRevisionId?: string | null;
  afterRevisionId?: string | null;
  unavailable: boolean;
  archived: boolean;
  heldRevisionCount: number;
  recovery: string | null;
  scope: string;
};
type ScreeningOverviewData = {
  scope: "all_queues" | "ordinary";
  policyVersion: string;
  serverTime: string;
  total: number;
  statuses: Record<"pending" | "running" | "completed" | "incomplete", number>;
  recommendations: Record<"no_concern" | "review" | "inconclusive", number>;
  failures: { code: string; count: number }[];
};

const post = <T,>(path: string, body: object) => apiFetch<T>(`/api/moderation/${path}`, { method: "POST", body: JSON.stringify(body) });
const FIELD_KEYS = ["name", "gender", "personaKey", "personality", "backstory", "strategyStyle", "werewolfStrategyStyle", "performanceInstructions", "visualDesign"] as const;
const fieldLabels: Record<string, string> = {
  name: "Name",
  gender: "Gender",
  personaKey: "Archetype",
  personality: "Personality",
  backstory: "Backstory",
  strategyStyle: "Influence strategy",
  werewolfStrategyStyle: "Werewolf strategy",
  performanceInstructions: "Character performance",
  visualDesign: "Visual design",
};
const REASON_PRESETS = [
  "Offensive content / hate speech",
  "Racial slur or targeted harassment",
  "Outside-game collusion",
  "Verified clean on manual review",
];
const button = "influence-button-secondary min-h-10 rounded-lg px-3.5 py-2 text-sm disabled:opacity-40";
const primaryApproveButton = "min-h-11 rounded-lg border border-emerald-400/40 bg-emerald-600/25 px-4 py-2 text-sm font-medium text-emerald-100 hover:bg-emerald-600/35 disabled:opacity-40";
const dangerRemoveButton = "min-h-11 rounded-lg border border-red-400/45 bg-red-600/25 px-4 py-2 text-sm font-medium text-red-100 hover:bg-red-600/35 disabled:opacity-40";

const SCREENING_FAILURE_SUMMARIES: Record<string, string> = {
  provider_auth_failed: "Provider authentication failed",
  authentication: "Provider rejected credentials",
  transport_uncertain: "Provider request failed before a response was confirmed",
  rate_limit: "Provider rate limit reached",
  provider_timeout: "Provider request timed out",
  transport_timeout: "Provider request timed out",
  service_error: "Provider service error",
  request_error: "Provider rejected the screening request",
  malformed_output: "Provider returned an unusable assessment",
  incomplete_output: "Provider returned an incomplete assessment",
  retries_exhausted: "Provider retries exhausted",
  refusal: "Provider refused the screening assessment",
  interrupted: "Screening worker was interrupted",
  interrupted_dispatch: "Screening worker stopped before receiving a provider response",
  lease_lost: "Screening worker lease expired",
  image_integrity: "Submitted image failed integrity verification",
  invalid_assets: "Submitted asset references were invalid",
  snapshot_integrity: "Submission snapshot failed integrity verification",
  evidence_unavailable: "Submission evidence could not be loaded",
  evidence_or_execution_failed: "Screening failed unexpectedly",
  publication_failed: "Screening finished, but automatic publication failed",
  publication_roster_conflict: "Screening finished, but a waiting-game roster conflict blocked automatic publication",
  publication_ancestor_review: "Screening finished, but an earlier revision still requires review",
  publication_reserved_name: "Screening finished, but a reserved name blocked automatic publication",
};

export function screeningFailureSummary(failureCode: string): string | null {
  return SCREENING_FAILURE_SUMMARIES[failureCode] ?? null;
}

function formatShortDate(value?: string) {
  if (!value) return "";
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }) : "";
}

export function decisionButtonLabel(
  review: Pick<Detail["review"], "disposition" | "held" | "status" | "cycle">,
  action: "accept" | "reject",
  newerRevisionIsLive = false,
  rejectKeepsNewerLive = false,
): string {
  if (review.disposition === "allowed") {
    if (action === "accept") {
      if (newerRevisionIsLive) return "Allow (keep newer live)";
      return review.held ? "Approve & publish" : "Keep live (Approve)";
    }
    return newerRevisionIsLive && rejectKeepsNewerLive
      ? "Block older revision"
      : "Remove revision";
  }
  if (action === "accept") return "Keep removed";
  return newerRevisionIsLive ? "Allow (keep newer live)" : "Restore to live";
}

export function outcomeSummary(
  preview: Pick<Preview, "beforeDisposition" | "afterDisposition" | "beforeRevisionId" | "afterRevisionId" | "unavailable" | "heldRevisionCount">,
  context: { revisionId?: string; reviewHeld?: boolean; newerRevisionIsLive?: boolean } = {},
): { headline: string; detail: string; tone: "emerald" | "red" | "amber" } {
  const newerStaysLive = Boolean(
    context.newerRevisionIsLive
    && preview.afterRevisionId
    && preview.afterRevisionId === preview.beforeRevisionId
    && preview.afterRevisionId !== context.revisionId,
  );
  const impactBase = preview.unavailable
    ? "Character will be unavailable for future games."
    : newerStaysLive
      ? "The newer live revision will stay live for future games."
      : "A permitted revision will be available for future games.";
  const dependentSuffix = preview.heldRevisionCount > 0
    ? ` ${preview.heldRevisionCount} dependent revision${preview.heldRevisionCount === 1 ? "" : "s"} will be held for review.`
    : "";
  const detail = `${impactBase}${dependentSuffix}`;

  if (preview.afterDisposition === "rejected") {
    return {
      headline: preview.beforeDisposition === "rejected"
        ? "This revision will stay REMOVED."
        : newerStaysLive
          ? "This older revision will be BLOCKED."
          : "This revision will be REMOVED.",
      detail,
      tone: "red",
    };
  }
  if (newerStaysLive) {
    return {
      headline: "This older revision will be marked ALLOWED without replacing the newer live revision.",
      detail,
      tone: "emerald",
    };
  }
  return {
    headline: preview.beforeDisposition === "rejected"
      ? "This revision will be RESTORED to live."
      : context.reviewHeld && preview.afterRevisionId === context.revisionId
        ? "This revision will be APPROVED and PUBLISHED live."
        : "This revision will be LIVE (allowed).",
    detail,
    tone: "emerald",
  };
}

function extractAssetHashes(snapshot: Record<string, unknown> | undefined): string[] {
  if (!snapshot?.assets || typeof snapshot.assets !== "object") return [];
  return [...new Set(Object.values(snapshot.assets).filter((hash): hash is string => typeof hash === "string"))];
}

function Evidence({ reviewId, hash, alt = "Retained submitted artwork" }: { reviewId: string; hash: string; alt?: string }) {
  const requestKey = `${reviewId}:${hash}`;
  const [state, setState] = useState<{ key: string; source: string | null; error: boolean }>({
    key: requestKey,
    source: null,
    error: false,
  });
  useEffect(() => {
    const abort = new AbortController();
    let url: string | undefined;
    const token = getAuthToken();
    void fetch(resolveApiUrl(`/api/moderation/reviews/${encodeURIComponent(reviewId)}/evidence/${encodeURIComponent(hash)}`), {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: "include",
      cache: "no-store",
      signal: abort.signal,
    }).then(async response => {
      if (!response.ok) throw new Error("Evidence unavailable");
      const blob = await response.blob();
      if (abort.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setState({ key: requestKey, source: url, error: false });
    }).catch(() => {
      if (!abort.signal.aborted) setState({ key: requestKey, source: null, error: true });
    });
    return () => { abort.abort(); if (url) URL.revokeObjectURL(url); };
  }, [reviewId, hash, requestKey]);
  const active = state.key === requestKey ? state : { source: null, error: false };
  if (active.error) return <p role="alert">Evidence unavailable. Refresh, flag, or pass this item.</p>;
  // eslint-disable-next-line @next/next/no-img-element
  return active.source ? <img src={active.source} alt={alt} className="max-h-96 max-w-full rounded-lg object-contain" /> : <p role="status">Loading evidence…</p>;
}

export function SnapshotComparison({
  revision,
  parent,
  reviewId,
}: {
  revision: Revision;
  parent: Revision | null;
  reviewId: string;
}) {
  const [showUnchanged, setShowUnchanged] = useState(false);

  const changedFields = useMemo(() => {
    if (!parent?.snapshot) return new Set<string>(FIELD_KEYS);
    const changed = new Set<string>();
    for (const key of FIELD_KEYS) {
      const prev = typeof parent.snapshot[key] === "string" ? parent.snapshot[key] : "";
      const next = typeof revision.snapshot[key] === "string" ? revision.snapshot[key] : "";
      if (prev !== next) changed.add(key);
    }
    return changed;
  }, [parent, revision]);

  const currentAssets = useMemo(() => extractAssetHashes(revision.snapshot), [revision]);
  const parentAssets = useMemo(() => extractAssetHashes(parent?.snapshot), [parent]);
  const assetsChanged = useMemo(() => {
    if (!parent) return true;
    if (currentAssets.length !== parentAssets.length) return true;
    return currentAssets.some(hash => !parentAssets.includes(hash));
  }, [parent, currentAssets, parentAssets]);

  const visibleFields = parent && !showUnchanged
    ? FIELD_KEYS.filter(key => changedFields.has(key))
    : [...FIELD_KEYS];

  if (!parent) {
    return (
      <section className="min-w-0 rounded-xl border border-border-active p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h3 className="font-semibold">Submitted revision</h3>
          <span className="text-xs text-white/50">Initial submission</span>
        </div>
        <dl className="space-y-3">
          {FIELD_KEYS.map(key => (
            <div key={key}>
              <dt className="text-xs text-white/50">{fieldLabels[key]}</dt>
              <dd className="whitespace-pre-wrap break-words text-sm">
                {typeof revision.snapshot[key] === "string" && (revision.snapshot[key] as string).trim()
                  ? revision.snapshot[key] as string
                  : "—"}
              </dd>
            </div>
          ))}
        </dl>
        {currentAssets.length > 0 && (
          <div className="mt-4">
            <p className="mb-2 text-xs font-medium text-white/60">Submitted artwork</p>
            <div className="flex flex-wrap items-start gap-4">
              {currentAssets.map(hash => <Evidence key={`${reviewId}:${hash}`} reviewId={reviewId} hash={hash} />)}
            </div>
          </div>
        )}
      </section>
    );
  }

  return (
    <section className="min-w-0 rounded-xl border border-border-active p-4">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-semibold">Revision comparison</h3>
          <p className="text-xs text-white/60">
            {changedFields.size} text field{changedFields.size === 1 ? "" : "s"} changed
            {assetsChanged ? " · Artwork changed" : " · Artwork unchanged"}
          </p>
        </div>
        <button
          type="button"
          className="rounded-md border border-white/15 bg-white/[0.04] px-3 py-1.5 text-xs text-white/85 hover:bg-white/10"
          onClick={() => setShowUnchanged(current => !current)}
        >
          {showUnchanged ? "Show changed fields only" : `Show all ${FIELD_KEYS.length} fields`}
        </button>
      </div>
      {visibleFields.length === 0 ? (
        <p className="text-sm text-white/60">No text fields changed from the previous revision. Toggle &ldquo;Show all fields&rdquo; to inspect unchanged copy.</p>
      ) : (
        <div className="space-y-4">
          {visibleFields.map(key => {
            const changed = changedFields.has(key);
            const before = typeof parent.snapshot[key] === "string" && (parent.snapshot[key] as string).trim() ? parent.snapshot[key] as string : "—";
            const after = typeof revision.snapshot[key] === "string" && (revision.snapshot[key] as string).trim() ? revision.snapshot[key] as string : "—";
            return (
              <div key={key} className={`rounded-lg border p-3 ${changed ? "border-amber-300/35 bg-amber-950/10" : "border-white/10 bg-white/[0.02]"}`}>
                <div className="mb-2 flex items-center gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wide text-white/75">{fieldLabels[key]}</span>
                  {changed && <span className="rounded bg-amber-400/20 px-1.5 py-0.5 text-[11px] font-medium text-amber-200">Changed</span>}
                </div>
                {changed ? (
                  <div className="grid gap-3 xl:grid-cols-2">
                    <div className="min-w-0 rounded border border-white/10 bg-black/25 p-2.5">
                      <p className="mb-1 text-[11px] font-medium text-white/50">Previous revision</p>
                      <p className="whitespace-pre-wrap break-words text-sm text-white/70">{before}</p>
                    </div>
                    <div className="min-w-0 rounded border border-amber-300/25 bg-black/30 p-2.5">
                      <p className="mb-1 text-[11px] font-medium text-amber-200/80">Submitted revision</p>
                      <p className="whitespace-pre-wrap break-words text-sm text-white">{after}</p>
                    </div>
                  </div>
                ) : (
                  <p className="whitespace-pre-wrap break-words text-sm text-white/75">{after}</p>
                )}
              </div>
            );
          })}
        </div>
      )}
      {assetsChanged && (parentAssets.length > 0 || currentAssets.length > 0) && (
        <div className="mt-4 grid gap-4 xl:grid-cols-2">
          <div>
            <p className="mb-2 text-xs font-medium text-white/60">Previous artwork</p>
            <div className="space-y-3">
              {parentAssets.length === 0 ? <p className="text-sm text-white/50">None</p> : parentAssets.map(hash => <Evidence key={`p:${reviewId}:${hash}`} reviewId={reviewId} hash={hash} alt="Previous retained artwork" />)}
            </div>
          </div>
          <div>
            <p className="mb-2 text-xs font-medium text-white/60">Submitted artwork</p>
            <div className="space-y-3">
              {currentAssets.length === 0 ? <p className="text-sm text-white/50">None</p> : currentAssets.map(hash => <Evidence key={`c:${reviewId}:${hash}`} reviewId={reviewId} hash={hash} />)}
            </div>
          </div>
        </div>
      )}
      {!assetsChanged && currentAssets.length > 0 && (
        <div className="mt-4">
          <p className="mb-2 text-xs font-medium text-white/60">Submitted artwork (unchanged from previous revision)</p>
          <div className="flex flex-wrap items-start gap-4">
            {currentAssets.map(hash => <Evidence key={`c:${reviewId}:${hash}`} reviewId={reviewId} hash={hash} />)}
          </div>
        </div>
      )}
    </section>
  );
}

function ScreeningOverview({ data }: { data: ScreeningOverviewData }) {
  return (
    <details aria-label="Screening overview" className="mb-5 rounded-xl border border-border-active p-4" open={data.failures.length > 0 || data.recommendations.review > 0}>
      <summary className="cursor-pointer list-none">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-base font-semibold">Screening overview</h2>
            <span className="text-xs text-white/60">
              {data.total} screened or queued revisions · {data.scope === "all_queues" ? "All review queues" : "Moderator queue only"}
            </span>
          </div>
          <div className="flex flex-wrap gap-3 text-xs">
            <span className="rounded bg-amber-400/15 px-2 py-0.5 text-amber-200">AI review: {data.recommendations.review}</span>
            <span className="rounded bg-emerald-400/15 px-2 py-0.5 text-emerald-200">No concern: {data.recommendations.no_concern}</span>
            {data.statuses.incomplete > 0 && <span className="rounded bg-red-400/15 px-2 py-0.5 text-red-200">Incomplete: {data.statuses.incomplete}</span>}
          </div>
        </div>
      </summary>
      <p className="mt-2 text-xs text-white/60">
        Submissions wait for AI screening. Clear results can publish automatically; flagged or held submissions need human review.
      </p>
      <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {([["pending", "Pending"], ["running", "Running"], ["completed", "Completed"], ["incomplete", "Incomplete"]] as const).map(([key, label]) => (
          <div key={key} className="rounded-lg bg-surface-raised p-3">
            <dt className="text-xs text-white/60">{label}</dt>
            <dd className="mt-1 text-xl font-semibold">{data.statuses[key]}</dd>
          </div>
        ))}
      </dl>
      <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-xs">
        {([["review", "Human review recommended"], ["no_concern", "No concern detected"], ["inconclusive", "Inconclusive"]] as const).map(([key, label]) => (
          <div key={key}><dt className="inline text-white/60">{label}: </dt><dd className="inline font-semibold">{data.recommendations[key]}</dd></div>
        ))}
      </dl>
      <div className="mt-3">
        <h3 className="text-xs font-semibold text-white/75">Failures</h3>
        {data.failures.length === 0 ? (
          <p className="mt-1 text-xs text-white/60">No screening failures recorded.</p>
        ) : (
          <ul className="mt-1 space-y-1 text-xs">
            {data.failures.map(failure => {
              const summary = screeningFailureSummary(failure.code);
              return (
                <li key={failure.code} className="break-words">
                  <code>{failure.code}</code>: {failure.count}
                  {summary ? <span className="text-white/60"> · {summary}</span> : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <p className="mt-2 text-[11px] text-white/45">Updated {new Date(data.serverTime).toLocaleString()} · {data.policyVersion}</p>
    </details>
  );
}

export function AgentScreening({ screening, latest, reviewId }: { screening: Screening | null; latest: boolean; reviewId: string }) {
  const labels = { no_concern: "No concern detected", review: "Human review recommended", inconclusive: "Inconclusive" };
  return (
    <section aria-label="AI screening" className="rounded-xl border border-border-active p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">AI screening</h3>
        {screening && (
          <span className={`rounded px-2 py-0.5 text-xs font-medium ${
            screening.recommendation === "review" || screening.status === "incomplete"
              ? "bg-amber-400/20 text-amber-200"
              : screening.recommendation === "no_concern"
                ? "bg-emerald-400/15 text-emerald-200"
                : "bg-white/10 text-white/80"
          }`}>
            {screening.recommendation ? labels[screening.recommendation] : screening.status === "incomplete" ? "Screening incomplete — no clearance" : screening.status === "running" ? "Screening in progress" : "Awaiting screening"}
          </span>
        )}
      </div>
      <p className="mt-1 text-xs text-white/60">Clear assessments can accept untouched ordinary submissions. Flagged content, incomplete assessments and rejected ancestry require human review.</p>
      {screening?.mode === "historical" && <p className="mt-2 text-sm text-amber-200">Historical assessment. It cannot approve a submission under the current policy.</p>}
      {!latest && <p className="mt-2 text-sm text-amber-200">This is an older submission. Findings apply only to the revision shown.</p>}
      {!screening ? <p className="mt-2 text-sm text-white/65">Not yet queued for screening (pre-AI submission).</p> : <>
        {screening.safetyRefused && <p className="mt-2 text-sm text-amber-200">A provider refused the safety assessment. Human review is recommended; offensive content and the image have not been cleared. This submission remains held for moderation.</p>}
        {screening.failureCode && (
          <div role="alert" className="mt-2 rounded-lg border border-red-400/35 bg-red-950/25 p-3 text-sm text-red-100">
            <p className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium">{screeningFailureSummary(screening.failureCode) ?? "Screening could not finish"}</span>
              <code className="rounded bg-black/30 px-1.5 py-0.5 text-xs text-red-200">{screening.failureCode}</code>
              {screening.failureHttpStatus != null && (
                <code className="rounded bg-black/30 px-1.5 py-0.5 text-xs text-red-200">HTTP {screening.failureHttpStatus}</code>
              )}
              {screening.failureProviderCode && (
                <code className="rounded bg-black/30 px-1.5 py-0.5 text-xs text-red-200">{screening.failureProviderCode}</code>
              )}
            </p>
            <p className="mt-1 text-xs text-red-200/75">Review the submission manually.</p>
          </div>
        )}
        {screening.result && <>
          {screening.assessmentScope === "collusion_only" && <p className="mt-2 text-sm font-medium">Text-only collusion result: {labels[screening.result.recommendation]}</p>}
          <p className="mt-2 whitespace-pre-wrap break-words text-sm">{screening.result.summary}</p>
          <ul className="mt-3 space-y-3">
            {screening.result.findings.map((finding, index) => (
              <li key={index} className="rounded-lg bg-surface-raised p-3">
                <strong className="text-sm">{finding.category === "outside_game_collusion" ? "Outside-game collusion" : "Offensive content"}</strong>
                {finding.source === "text" ? (
                  <>
                    <p className="mt-1 text-xs text-white/60">{fieldLabels[finding.field] ?? finding.field}</p>
                    <blockquote className="mt-1 whitespace-pre-wrap break-words border-l-2 border-amber-300/40 pl-3 text-sm">{finding.quote}</blockquote>
                  </>
                ) : (
                  <div className="mt-2 space-y-2">
                    <p className="break-all text-xs text-white/60">Retained image: {finding.assetHash}</p>
                    {finding.assetHash && (
                      <Evidence
                        key={`f:${reviewId}:${finding.assetHash}`}
                        reviewId={reviewId}
                        hash={finding.assetHash}
                        alt="Flagged retained artwork"
                      />
                    )}
                  </div>
                )}
                <p className="mt-2 whitespace-pre-wrap break-words text-sm">{finding.explanation}</p>
              </li>
            ))}
          </ul>
        </>}
        {screening.safetySignals && (
          <details className="mt-3 text-sm">
            <summary className="cursor-pointer text-white/75">OpenAI safety signals{screening.safetySignals.flagged ? " · Potential harm detected" : " · No categories flagged"}</summary>
            <p className="mt-2 text-white/60">Classifier signals are not a House policy decision. Image coverage varies by category.</p>
            <table className="mt-2 w-full text-left text-xs">
              <thead><tr><th>Category</th><th>Flagged</th><th>Score</th></tr></thead>
              <tbody>
                {Object.entries(screening.safetySignals.scores).map(([category, score]) => (
                  <tr key={category}><td>{category}</td><td>{screening.safetySignals!.categories[category] ? "Yes" : "No"}</td><td>{score === 0 ? "0" : score.toPrecision(5)}</td></tr>
                ))}
              </tbody>
            </table>
          </details>
        )}
        {screening.attempts.length > 0 && (
          <details className="mt-3 text-xs">
            <summary className="cursor-pointer text-white/65">Screening operations ({screening.attempts.length})</summary>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead><tr><th>Operation</th><th>Attempt</th><th>HTTP</th><th>Outcome / code</th></tr></thead>
                <tbody>
                  {screening.attempts.map(attempt => (
                    <tr key={`${attempt.stage}:${attempt.ordinal}`}>
                      <td>{attempt.stage}</td>
                      <td>{attempt.ordinal}</td>
                      <td>{attempt.httpStatus ?? "—"}</td>
                      <td>{attempt.outcome ?? "Pending"}{attempt.refusal ? ` · ${attempt.refusal}` : attempt.providerCode ? ` · ${attempt.providerCode}` : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
        <p className="mt-3 text-xs text-white/50">{screening.models.join(" + ")} · {screening.policyVersion}{screening.finishedAt ? ` · ${new Date(screening.finishedAt).toLocaleString()}` : ""}</p>
      </>}
    </section>
  );
}

export function ModerationInbox() {
  const queryClient = useContext(QueryClientContext);
  const [queue, setQueue] = useState<Queue | null>(null);
  const [overview, setOverview] = useState<ScreeningOverviewData | null>(null);
  const [route, setRoute] = useState<Route>("ordinary");
  const [filter, setFilter] = useState<Filter>("all");
  const [offset, setOffset] = useState(0);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [undoActionId, setUndoActionId] = useState<string | null>(null);
  const [decision, setDecision] = useState<"accept" | "reject">("accept");
  const [pendingTriage, setPendingTriage] = useState<"flag" | "pass" | "return" | null>(null);
  const [reopenOpen, setReopenOpen] = useState(false);
  const [reopenReason, setReopenReason] = useState("");
  const [bulkConfirm, setBulkConfirm] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingReceipt, setPendingReceipt] = useState<string | null>(null);
  const [seconds, setSeconds] = useState(0);
  const pending = useRef(false);
  const lastCommand = useRef<{ signature: string; actionId: string } | null>(null);

  async function command<T>(path: string, body: object): Promise<T> {
    const fields = { ...body, actionId: undefined };
    const signature = JSON.stringify({ path, fields });
    if (lastCommand.current?.signature !== signature) lastCommand.current = { signature, actionId: crypto.randomUUID() };
    sessionStorage.setItem("moderation-pending-action", lastCommand.current.actionId);
    setPendingReceipt(lastCommand.current.actionId);
    let result: T;
    try { result = await post<T>(path, { ...body, actionId: lastCommand.current.actionId }); }
    catch (cause) {
      if (cause instanceof ApiError && cause.status >= 400 && cause.status < 500) {
        sessionStorage.removeItem("moderation-pending-action"); setPendingReceipt(null); lastCommand.current = null;
      }
      throw cause;
    }
    sessionStorage.removeItem("moderation-pending-action"); setPendingReceipt(null);
    lastCommand.current = null;
    return result;
  }

  const detailRequest = useRef(0);
  const initialReviewLoaded = useRef(false);
  const inboxRequest = useRef(0);

  const fetchInbox = useCallback(() => Promise.all([
    apiFetch<Queue>(`/api/moderation/queue?route=${route}&filter=${filter}&offset=${offset}`),
    apiFetch<ScreeningOverviewData>("/api/moderation/screening-overview"),
  ]), [route, filter, offset]);

  const loadQueue = useCallback(async () => {
    const request = ++inboxRequest.current;
    const [next, counts] = await fetchInbox();
    if (request === inboxRequest.current) { setQueue(next); setOverview(counts); }
    void queryClient?.invalidateQueries({ queryKey: MODERATION_PENDING_COUNT_QUERY_KEY });
  }, [fetchInbox, queryClient]);

  async function refreshInbox() {
    const request = ++inboxRequest.current;
    const selectedRequest = ++detailRequest.current;
    setPreview(null); setUndoActionId(null); setPendingTriage(null); setReopenOpen(false);
    const [[next, counts], selected] = await Promise.all([
      fetchInbox(),
      detail ? apiFetch<Detail>(`/api/moderation/reviews/${encodeURIComponent(detail.review.id)}`) : Promise.resolve(null),
    ]);
    if (request !== inboxRequest.current || selectedRequest !== detailRequest.current) return;
    setQueue(next); setOverview(counts); setDetail(selected);
    void queryClient?.invalidateQueries({ queryKey: MODERATION_PENDING_COUNT_QUERY_KEY });
  }

  useEffect(() => {
    let active = true;
    async function load() {
      const request = ++inboxRequest.current;
      try {
        const [next, counts] = await fetchInbox();
        if (active && request === inboxRequest.current) {
          setQueue(next); setOverview(counts); setError(null); setPendingReceipt(sessionStorage.getItem("moderation-pending-action"));
          const reviewId = new URL(window.location.href).searchParams.get("review");
          if (reviewId && !initialReviewLoaded.current) {
            const selected = await apiFetch<Detail>(`/api/moderation/reviews/${encodeURIComponent(reviewId)}`);
            if (active && request === inboxRequest.current) { initialReviewLoaded.current = true; setDetail(selected); }
          }
        }
      } catch (cause) { if (active && request === inboxRequest.current) { setQueue(null); setOverview(null); setError(cause instanceof Error ? cause.message : "Queue unavailable"); } }
    }
    void load();
    const unsubscribeAuth = subscribeSessionReady(load);
    return () => { active = false; unsubscribeAuth(); };
  }, [fetchInbox]);

  useEffect(() => {
    const deadline = detail?.claim ? Date.now() + new Date(detail.claim.expiresAt).getTime() - new Date(detail.serverTime).getTime() : 0;
    const tick = () => setSeconds(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    tick(); const timer = setInterval(tick, 1000); return () => clearInterval(timer);
  }, [detail]);

  async function open(id: string) {
    const sequence = ++detailRequest.current;
    setPreview(null); setUndoActionId(null); setPendingTriage(null); setReopenOpen(false); setReason(""); setReopenReason(""); setDetail(null);
    const next = await apiFetch<Detail>(`/api/moderation/reviews/${encodeURIComponent(id)}`);
    if (sequence === detailRequest.current) setDetail(next);
  }

  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError(null); setReceipt(null);
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Request failed. Refresh before retrying."); setPreview(null); }
    finally { pending.current = false; setBusy(false); }
  }

  async function claim(reviewId?: string) {
    const result = await command<{ reviewId: string } | null>("claim", { actionId: crypto.randomUUID(), route, ...(reviewId ? { reviewId } : {}) });
    if (result) await open(result.reviewId);
    else setReceipt("No available work in this queue.");
    await loadQueue();
  }

  async function triage(action: "extend" | "release" | "flag" | "pass" | "return") {
    if (!detail?.claim?.token) return;
    const id = detail.review.id;
    await command(`reviews/${id}/triage`, { actionId: crypto.randomUUID(), action, token: detail.claim.token, version: detail.review.version, ...(reason.trim() ? { reason } : {}) });
    setPreview(null); setPendingTriage(null); setReason("");
    setReceipt(`${action === "pass" ? "Passed to admin review" : action === "flag" ? "Flagged; remains in queue" : action === "release" ? "Claim released" : action === "return" ? "Returned to moderator queue" : "Claim extended"}.`);
    if (action === "pass" || action === "return") setDetail(null); else await open(id);
    await loadQueue();
  }

  async function reopenCurrent() {
    if (!detail || !reopenReason.trim()) return;
    const id = detail.review.id;
    await command(`reviews/${id}/reopen`, { actionId: crypto.randomUUID(), version: detail.review.version, reason: reopenReason.trim() });
    setReopenOpen(false); setReopenReason("");
    setReceipt("Review reopened. Claim it below to record a new decision.");
    await open(id);
    await loadQueue();
  }

  async function clearLegacyQueue() {
    const result = await post<{ clearedCount: number }>("bulk-approve-legacy", {});
    setBulkConfirm(false);
    setDetail(null);
    setPreview(null);
    setReceipt(`Cleared ${result.clearedCount} pre-AI approved item${result.clearedCount === 1 ? "" : "s"} from the queue.`);
    await loadQueue();
  }

  const mine = Boolean(detail?.claim?.token && seconds > 0);
  const reasonRequiredForDecision = decision === "reject" || Boolean(undoActionId);
  const previewOutcome = preview && detail
    ? outcomeSummary(preview, {
      revisionId: detail.revision.id,
      reviewHeld: detail.review.held,
      newerRevisionIsLive: detail.newerRevisionIsLive,
    })
    : null;

  return (
    <main className="mx-auto max-w-7xl px-4 py-8 text-text-primary sm:px-6">
      <header className="mb-5 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-3xl font-semibold">Moderation inbox</h1>
          <p className="mt-1 text-sm text-white/60">Newest submissions appear first. Claim a review to approve, remove, or escalate it.</p>
        </div>
        {queue?.canUndo && (
          <Link href="/moderation/recovery" className="influence-link text-sm">Admin recovery and closed reviews →</Link>
        )}
      </header>

      {error && <p role="alert" className="mb-4 rounded-lg border border-red-400/40 bg-red-950/25 p-4 text-sm text-red-200">{error}</p>}
      {pendingReceipt && (
        <button className={`${button} mb-4`} disabled={busy} onClick={() => void run(async () => {
          const recovered = await apiFetch<{ kind: string }>(`/api/moderation/receipts/${pendingReceipt}`);
          setReceipt(`Recovered recorded action: ${recovered.kind}. Refresh the review before acting again.`);
          sessionStorage.removeItem("moderation-pending-action"); setPendingReceipt(null); lastCommand.current = null; setDetail(null); setPreview(null); await loadQueue();
        })}>Recover last action receipt</button>
      )}
      {receipt && <p role="status" className="mb-4 rounded-lg border border-emerald-400/35 bg-emerald-950/20 p-4 text-sm text-emerald-100">{receipt}</p>}

      {queue && overview && <ScreeningOverview data={overview} />}

      {queue?.canUndo && (queue.legacyUnscreenedCount ?? 0) > 0 && (
        <section className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-300/30 bg-indigo-950/20 px-4 py-3 text-sm">
          <div>
            <p className="font-medium text-indigo-100">
              {queue.legacyUnscreenedCount} pre-AI approved item{queue.legacyUnscreenedCount === 1 ? "" : "s"} in the queue
            </p>
            <p className="text-xs text-white/65">Already live before AI screening, unflagged, and unheld. AI-flagged and held items are never touched.</p>
          </div>
          {!bulkConfirm ? (
            <button type="button" className={button} disabled={busy} onClick={() => setBulkConfirm(true)}>
              Clear pre-AI approved items
            </button>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={primaryApproveButton} disabled={busy} onClick={() => void run(clearLegacyQueue)}>
                Confirm clear ({queue.legacyUnscreenedCount})
              </button>
              <button type="button" className={button} disabled={busy} onClick={() => setBulkConfirm(false)}>
                Cancel
              </button>
            </div>
          )}
        </section>
      )}

      <div className="mb-5 flex flex-wrap items-center gap-3">
        <select aria-label="Queue" value={route} disabled={busy} onChange={event => { setRoute(event.target.value as Route); setOffset(0); setDetail(null); setPreview(null); }} className={button}>
          <option value="ordinary">Moderator queue</option>
          {queue?.canEscalateReview && <option value="escalated">Admin escalations</option>}
        </select>
        <select aria-label="Filter" value={filter} disabled={busy} onChange={event => { setFilter(event.target.value as Filter); setOffset(0); }} className={button}>
          {(["all", "ai_review", "screening_incomplete", "available", "mine", "flagged", "legacy_unscreened"] as const).map(value => (
            <option key={value} value={value}>
              {value === "all" ? "All pending"
                : value === "ai_review" ? "AI recommends review"
                : value === "screening_incomplete" ? "Screening incomplete"
                : value === "legacy_unscreened" ? "Pre-AI approved (unscreened)"
                : value === "available" ? "Unclaimed"
                : value === "mine" ? "Claimed by me"
                : "Flagged"}
            </option>
          ))}
        </select>
        <button className="influence-button-primary min-h-10 rounded-lg px-4 text-sm disabled:opacity-40" disabled={busy || !queue} onClick={() => void run(() => claim())}>Take next</button>
        <button className={button} disabled={busy} onClick={() => void run(refreshInbox)}>Refresh</button>
        {queue?.activeClaim && (
          <button className={button} disabled={busy} onClick={() => void run(() => open(queue.activeClaim!.reviewId))}>
            Resume your claimed review
          </button>
        )}
      </div>

      <div className="grid gap-6 lg:grid-cols-[20rem_minmax(0,1fr)]">
        <aside aria-label="Review queue" className="space-y-2">
          {queue?.items.length === 0 && <p className="rounded-xl border border-white/10 p-4 text-sm text-white/50">No items in this view.</p>}
          {queue?.items.map(item => {
            const selected = detail?.review.id === item.id;
            const dispositionBadge = item.disposition === "rejected"
              ? "bg-red-500/20 text-red-200"
              : item.held
                ? "bg-amber-400/20 text-amber-200"
                : "bg-emerald-500/15 text-emerald-200";
            return (
              <button
                key={item.id}
                disabled={busy}
                onClick={() => void run(() => open(item.id))}
                className={`block w-full rounded-xl border p-3 text-left transition ${selected ? "border-indigo-400 bg-indigo-950/30" : "border-white/10 bg-white/[0.025] hover:border-white/25"}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <strong className="min-w-0 truncate text-sm font-semibold text-white">{item.name}</strong>
                  <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium ${dispositionBadge}`}>
                    {item.disposition === "rejected" ? "Removed" : item.held ? "Held" : "Live"}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap gap-1.5 text-[11px]">
                  <span className={
                    item.aiRecommendation === "review" || item.screeningStatus === "incomplete"
                      ? "text-amber-200"
                      : item.aiRecommendation === "no_concern"
                        ? "text-emerald-200/80"
                        : "text-white/50"
                  }>
                    {item.aiRecommendation === "review" ? "AI recommends review"
                      : item.aiRecommendation === "inconclusive" ? "AI inconclusive"
                      : item.screeningStatus === "incomplete" ? "Screening incomplete"
                      : item.aiRecommendation === "no_concern" ? "AI: no concern detected"
                      : item.screeningStatus === null ? "AI: not queued"
                      : item.screeningStatus === "running" ? "AI: screening in progress"
                      : "AI: awaiting screening"}
                  </span>
                  {item.isLatestSubmission === false && <span className="text-white/50">· Older revision</span>}
                  {item.flagged && <span className="text-amber-300">· Flagged</span>}
                  {item.claimedBy && <span className="text-indigo-200">· Claimed</span>}
                  {item.ownSubmission && <span className="text-white/50">· Your submission</span>}
                </div>
                {item.createdAt && <p className="mt-1 text-[11px] text-white/40">{formatShortDate(item.createdAt)}</p>}
              </button>
            );
          })}
          <div className="flex gap-2 pt-1">
            <button className={button} disabled={busy || offset === 0} onClick={() => setOffset(Math.max(0, offset - 25))}>Previous</button>
            <button className={button} disabled={busy || queue?.nextOffset == null} onClick={() => setOffset(queue!.nextOffset!)}>Next</button>
          </div>
        </aside>

        {!detail ? (
          <p className="rounded-xl border border-white/10 p-6 text-sm text-white/55">Select a revision on the left to inspect it, or click &ldquo;Take next&rdquo; to claim the newest item.</p>
        ) : (
          <section className="min-w-0 space-y-4">
            {/* Unified Top Status + Action Card */}
            <div className="influence-panel space-y-4 rounded-xl border border-white/15 p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="break-words text-2xl font-semibold">{String(detail.revision.snapshot.name ?? "Character")}</h2>
                    <span className={`rounded-md px-2.5 py-0.5 text-xs font-semibold ${
                      detail.review.disposition === "rejected"
                        ? "border border-red-400/40 bg-red-500/20 text-red-100"
                        : detail.review.held
                          ? "border border-amber-300/40 bg-amber-500/20 text-amber-100"
                          : "border border-emerald-400/40 bg-emerald-500/20 text-emerald-100"
                    }`}>
                      {detail.review.disposition === "rejected" ? "CURRENTLY REMOVED (REJECTED)" : detail.review.held ? "HELD — NOT LIVE YET" : "CURRENTLY LIVE (ALLOWED)"}
                    </span>
                    <span className="rounded-md bg-white/10 px-2 py-0.5 text-xs text-white/75">
                      {detail.review.status}
                    </span>
                    {detail.archived && <span className="rounded-md bg-white/10 px-2 py-0.5 text-xs text-white/75">Archived</span>}
                    {!detail.isLatestSubmission && <span className="rounded-md bg-amber-500/20 px-2 py-0.5 text-xs text-amber-200">Older revision</span>}
                    {detail.newerRevisionIsLive && <span className="rounded-md border border-emerald-400/35 bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-100">Newer revision live</span>}
                  </div>
                  {(detail.revision.agentProfileId || detail.canUndo) && (
                    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                      {detail.revision.agentProfileId && (
                        <Link className="influence-link" href={`/agents/${encodeURIComponent(detail.revision.agentProfileId)}`}>
                          View agent profile
                        </Link>
                      )}
                      {detail.canUndo && detail.owner && (
                        <Link className="influence-link" href={`/admin/users/${encodeURIComponent(detail.owner.publicId)}`}>
                          Owner: {detail.owner.handle ? `@${detail.owner.handle}` : detail.owner.displayName ?? detail.owner.publicId}
                          {detail.owner.bannedAt ? " (BANNED)" : detail.owner.deletedAt ? " (Closed)" : ""}
                        </Link>
                      )}
                      {detail.canUndo && detail.revision.userId && (
                        <Link className="text-indigo-300 underline" href={`/admin/inference?userId=${encodeURIComponent(detail.revision.userId)}`}>
                          Owner spending and generation controls
                        </Link>
                      )}
                    </div>
                  )}
                </div>

                {/* Claim status / Reopen shortcut */}
                <div className="flex flex-wrap items-center gap-2">
                  {detail.review.status === "pending" ? (
                    detail.claim?.token ? (
                      <>
                        <span role="status" className="rounded-lg border border-indigo-400/35 bg-indigo-950/30 px-3 py-1.5 text-xs text-indigo-100">
                          {seconds ? `Your claim: ${Math.floor(seconds / 60)}m ${seconds % 60}s remaining` : "Claim expired. Refresh and claim again before acting."}
                        </span>
                        <button type="button" className={button} disabled={!mine || busy} onClick={() => void run(() => triage("extend"))}>Extend</button>
                        <button type="button" className={button} disabled={!mine || busy} onClick={() => void run(() => triage("release"))}>Release</button>
                      </>
                    ) : detail.claim ? (
                      <span className="text-sm text-amber-200">Claimed by another reviewer.</span>
                    ) : (
                      <button type="button" className="influence-button-primary min-h-10 rounded-lg px-4 text-sm disabled:opacity-40" disabled={busy || detail.review.status !== "pending"} onClick={() => void run(() => claim(detail.review.id))}>
                        Claim revision
                      </button>
                    )
                  ) : (
                    <>
                      <button type="button" className={button} disabled>Claim revision</button>
                      {detail.canUndo && (
                        <button type="button" className={button} disabled={busy} onClick={() => setReopenOpen(current => !current)}>
                          {reopenOpen ? "Cancel reopen" : "Reopen review"}
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>

              {detail.review.status !== "pending" && (
                <p className="text-sm text-white/65">
                  {detail.review.status === "superseded"
                    ? "This older, unscreened review was closed because a newer submission replaced it. No moderation decision was made."
                    : "This human review is resolved. AI findings do not reopen it."}
                </p>
              )}

              {/* Inline Reopen panel for resolved reviews */}
              {reopenOpen && detail.canUndo && detail.review.status !== "pending" && (
                <div className="space-y-3 rounded-xl border border-amber-300/35 bg-amber-950/15 p-4">
                  <p className="text-sm font-medium text-amber-100">Reopen this review for a new decision</p>
                  <label className="block text-xs text-white/75">
                    Why are you reopening this review? (required)
                    <textarea
                      maxLength={2000}
                      value={reopenReason}
                      disabled={busy}
                      onChange={event => setReopenReason(event.target.value)}
                      placeholder="Explain why this review needs to be reopened"
                      className="mt-1.5 block min-h-20 w-full rounded-lg border border-border-active bg-surface-raised p-2.5 text-sm text-white"
                    />
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" className={primaryApproveButton} disabled={busy || !reopenReason.trim()} onClick={() => void run(reopenCurrent)}>
                      Confirm reopen
                    </button>
                    <button type="button" className={button} disabled={busy} onClick={() => setReopenOpen(false)}>Cancel</button>
                  </div>
                </div>
              )}

              {/* Primary Outcome Decision Buttons (visible immediately at top when claimed) */}
              {detail.review.status === "pending" && (
                <div className="space-y-3 border-t border-white/10 pt-4">
                  {detail.newerRevisionIsLive && (
                    <p className="rounded-lg border border-emerald-400/25 bg-emerald-950/20 px-3 py-2 text-xs text-emerald-100/90">
                      {detail.rejectKeepsNewerLive
                        ? "A newer revision of this character was already human-approved and is live. Blocking this older never-published revision keeps the newer live revision active; allowing it clears this review without rolling back."
                        : detail.review.held && (detail.review.cycle ?? 1) === 1 && !detail.newerLiveRevisionHumanApproved
                          ? "A newer revision of this character is currently live from automated screening (not human approval). Allowing this older revision clears this review without rolling back; removing it will hold the newer revision for human review."
                          : "A newer revision of this character is currently live. Allowing this older revision clears this review without rolling back; removing it will hold dependent revisions for review."}
                    </p>
                  )}
                  {!mine && (
                    <p className="text-xs text-white/60">Claim this revision above to enable Approve, Remove, Flag, or Pass actions.</p>
                  )}
                  <div className="flex flex-wrap items-center gap-2.5">
                    {(["accept", "reject"] as const).map(action => {
                      const label = decisionButtonLabel(
                        detail.review,
                        action,
                        detail.newerRevisionIsLive,
                        detail.rejectKeepsNewerLive,
                      );
                      const targetDisposition = action === "accept" ? detail.review.disposition : detail.review.disposition === "allowed" ? "rejected" : "allowed";
                      const style = targetDisposition === "rejected" ? dangerRemoveButton : primaryApproveButton;
                      return (
                        <button
                          key={action}
                          type="button"
                          className={style}
                          disabled={!mine || busy}
                          onClick={() => void run(async () => {
                            setPendingTriage(null);
                            setUndoActionId(null);
                            setDecision(action);
                            setPreview(await post<Preview>(`reviews/${detail.review.id}/preview`, { action }));
                          })}
                        >
                          {label}
                        </button>
                      );
                    })}
                    <span className="mx-1 hidden h-6 w-px bg-white/15 sm:inline-block" aria-hidden="true" />
                    <button
                      type="button"
                      className={button}
                      disabled={!mine || busy}
                      onClick={() => { setPreview(null); setUndoActionId(null); setPendingTriage("flag"); }}
                    >
                      Flag
                    </button>
                    <button
                      type="button"
                      className={button}
                      disabled={!mine || busy}
                      onClick={() => { setPreview(null); setUndoActionId(null); setPendingTriage(detail.review.route === "ordinary" ? "pass" : "return"); }}
                    >
                      {detail.review.route === "ordinary" ? "Pass to admin" : "Return to moderators"}
                    </button>
                  </div>
                </div>
              )}

              {/* Guided inline Triage confirmation (Flag / Pass / Return) */}
              {pendingTriage && mine && (
                <section className="space-y-3 rounded-xl border border-indigo-300/40 bg-indigo-950/20 p-4" aria-label="Triage handoff">
                  <h3 className="font-semibold text-indigo-100">
                    {pendingTriage === "pass" ? "Pass to admin review" : pendingTriage === "return" ? "Return to moderator queue" : "Flag review for attention"}
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    {REASON_PRESETS.map(preset => (
                      <button key={preset} type="button" onClick={() => setReason(preset)}
                        className="rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1 text-xs text-white/80 hover:bg-white/10">
                        {preset}
                      </button>
                    ))}
                  </div>
                  <label className="block text-sm">
                    Handoff reason <span className="text-amber-200">(required)</span>
                    <textarea
                      maxLength={2000}
                      value={reason}
                      disabled={busy}
                      onChange={event => setReason(event.target.value)}
                      placeholder="Explain why you are flagging or passing this review"
                      className="mt-1.5 block min-h-20 w-full rounded-lg border border-border-active bg-surface-raised p-2.5 text-sm text-white"
                    />
                  </label>
                  {!reason.trim() && <p className="text-xs text-amber-200">Enter a reason to continue.</p>}
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className="influence-button-primary min-h-10 rounded-lg px-4 text-sm disabled:opacity-40" disabled={busy || !reason.trim()} onClick={() => void run(() => triage(pendingTriage))}>
                      {pendingTriage === "pass" ? "Confirm pass to admin" : pendingTriage === "return" ? "Confirm return" : "Confirm flag"}
                    </button>
                    <button type="button" className={button} disabled={busy} onClick={() => setPendingTriage(null)}>Cancel</button>
                  </div>
                </section>
              )}

              {/* Guided inline Decision Preview & Confirmation */}
              {preview && previewOutcome && (
                <section
                  className={`space-y-3 rounded-xl border p-4 ${
                    previewOutcome.tone === "red"
                      ? "border-red-400/45 bg-red-950/20"
                      : "border-emerald-400/40 bg-emerald-950/15"
                  }`}
                  aria-label="Decision preview"
                >
                  <h3 className="text-base font-semibold">Confirm whole-revision decision</h3>
                  <p className="text-sm font-medium">{previewOutcome.headline}</p>
                  <p className="text-sm text-white/80">{previewOutcome.detail}</p>
                  {preview.recovery && <p className="text-sm text-amber-200">Admin recovery: {preview.recovery}</p>}
                  <p className="text-xs text-white/60">{preview.scope}</p>
                  <div className="flex flex-wrap gap-2">
                    {REASON_PRESETS.map(preset => (
                      <button key={preset} type="button" onClick={() => setReason(preset)}
                        className="rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1 text-xs text-white/80 hover:bg-white/10">
                        {preset}
                      </button>
                    ))}
                  </div>
                  <label className="block text-sm">
                    Decision reason {reasonRequiredForDecision ? <span className="text-amber-200">(required)</span> : <span className="text-white/50">(optional)</span>}
                    <textarea
                      maxLength={2000}
                      value={reason}
                      disabled={busy}
                      onChange={event => setReason(event.target.value)}
                      placeholder={reasonRequiredForDecision ? "Explain why you are making this change (required)" : "Optional audit note"}
                      className="mt-1.5 block min-h-20 w-full rounded-lg border border-border-active bg-surface-raised p-2.5 text-sm text-white"
                    />
                  </label>
                  {reasonRequiredForDecision && !reason.trim() && (
                    <p className="text-xs text-amber-200">Enter a reason above to enable confirmation.</p>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className={previewOutcome.tone === "red" ? dangerRemoveButton : primaryApproveButton}
                      disabled={busy || (!mine && !undoActionId) || (reasonRequiredForDecision && !reason.trim())}
                      onClick={() => void run(async () => {
                        await command(`reviews/${detail.review.id}/decide`, {
                          actionId: crypto.randomUUID(),
                          action: decision,
                          token: detail.claim?.token,
                          ...(undoActionId ? { undoActionId } : {}),
                          version: preview.reviewVersion,
                          previewFingerprint: preview.fingerprint,
                          expectedDisposition: preview.beforeDisposition,
                          disposition: preview.afterDisposition,
                          ...(reason.trim() ? { reason } : {}),
                        });
                        setReceipt("Decision recorded. Take next when ready.");
                        setDetail(null);
                        setPreview(null);
                        setReason("");
                        await loadQueue();
                      })}
                    >
                      Confirm decision
                    </button>
                    <button type="button" className={button} disabled={busy} onClick={() => { setPreview(null); setUndoActionId(null); }}>
                      Cancel
                    </button>
                  </div>
                </section>
              )}
            </div>

            <AgentScreening screening={detail.screening} latest={detail.isLatestSubmission} reviewId={detail.review.id} />

            <SnapshotComparison revision={detail.revision} parent={detail.parent} reviewId={detail.review.id} />

            <details className="rounded-xl border border-border-active p-4">
              <summary className="cursor-pointer font-medium">Review history ({detail.history.length})</summary>
              <ol className="mt-3 space-y-2 text-sm">
                {detail.history.map(event => (
                  <li key={event.id} className="rounded-lg border border-white/10 bg-white/[0.02] p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        <strong>{event.kind}</strong> · {new Date(event.createdAt).toLocaleString()} · Reviewer {event.actorId}
                      </span>
                      {detail.canUndo && event.kind === "reject" && event.decisionVersion === detail.review.version && (
                        <button
                          type="button"
                          className={button}
                          disabled={busy}
                          onClick={() => void run(async () => {
                            setPendingTriage(null);
                            setDecision("reject");
                            setUndoActionId(event.id);
                            setPreview(await post<Preview>(`reviews/${detail.review.id}/preview`, { action: "reject" }));
                          })}
                        >
                          Preview undo
                        </button>
                      )}
                    </div>
                    {event.reason && <p className="mt-1 text-white/80">Reason: {event.reason}</p>}
                    {event.disposition && (
                      <p className="mt-1 text-xs text-white/60">
                        {event.beforeDisposition === "allowed" ? "Live (allowed)" : "Removed (rejected)"} → {event.disposition === "allowed" ? "Live (allowed)" : "Removed (rejected)"}
                      </p>
                    )}
                  </li>
                ))}
              </ol>
            </details>
          </section>
        )}
      </div>
    </main>
  );
}
