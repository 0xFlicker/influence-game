"use client";
import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { AUTH_GENERATION_KEY, useAuth } from "../../../hooks/use-auth";
import {
  getPuzzlerMatchDiagnostics,
  type PuzzlerDiagnosticError,
  type PuzzlerFailureDiagnostic,
} from "../../../lib/puzzler-api";

function formatUsd(value: number) {
  return `$${value.toFixed(4)}`;
}

function formatTimestamp(value: string | number | null) {
  if (value === null) return "—";
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function renderCauseChain(cause?: PuzzlerDiagnosticError, depth = 0): ReactNode {
  if (!cause || depth > 3) return null;
  const label = [cause.name, cause.message].filter(Boolean).join(": ") || "Unknown cause";
  return (
    <div className="mt-2 border-l border-white/15 pl-3 text-xs text-white/75">
      <p><span className="text-white/50">Cause:</span> {label}</p>
      {cause.privateDiagnostics !== undefined && (
        <pre className="mt-1 overflow-x-auto rounded bg-black/50 p-2 font-mono text-[11px] text-amber-100/90">
          {JSON.stringify(cause.privateDiagnostics, null, 2)}
        </pre>
      )}
      {renderCauseChain(cause.cause, depth + 1)}
    </div>
  );
}

function FailureCard({ failure }: { failure: PuzzlerFailureDiagnostic }) {
  const err = failure.error;
  const headline = failure.evidenceUnavailable
    ? `Saved diagnostic payload could not be read${failure.evidenceError ? `: ${failure.evidenceError}` : ""}`
    : [err?.name, err?.message].filter(Boolean).join(": ") || "Interruption recorded without error details";
  const hasDetail = err?.privateDiagnostics !== undefined || err?.providerAttempt !== undefined;
  return (
    <div className="rounded-md border border-red-400/25 bg-red-950/20 p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-white/65">
        <span>{formatTimestamp(failure.createdAt)}</span>
        <span>head {failure.sourceHead}</span>
        {failure.reason && <span>reason: {failure.reason}</span>}
        {failure.context?.stage && <span className="rounded bg-white/10 px-1.5 py-0.5 text-cyan-100">stage: {failure.context.stage}</span>}
        {failure.context?.slot && <span className="rounded bg-white/10 px-1.5 py-0.5 text-white/80">slot: {failure.context.slot}</span>}
        {failure.context?.actorId && <span className="rounded bg-white/10 px-1.5 py-0.5 text-white/80">actor: {failure.context.actorId}</span>}
        <span className="font-mono text-white/45">epoch {failure.ownerEpoch.slice(0, 8)}</span>
      </div>
      <p className="break-words font-mono text-xs text-red-100">{headline}</p>
      {err?.code && <p className="text-xs text-white/70">Code: <span className="font-mono">{err.code}</span></p>}
      {renderCauseChain(err?.cause)}
      {hasDetail && (
        <pre className="overflow-x-auto rounded bg-black/50 p-2.5 font-mono text-[11px] text-amber-100/90">
          {JSON.stringify(
            {
              ...(err?.privateDiagnostics !== undefined ? { privateDiagnostics: err.privateDiagnostics } : {}),
              ...(err?.providerAttempt !== undefined ? { providerAttempt: err.providerAttempt } : {}),
            },
            null,
            2,
          )}
        </pre>
      )}
      {err?.stack && (
        <details className="text-xs text-white/65">
          <summary className="cursor-pointer hover:text-white/90">Stack trace</summary>
          <pre className="mt-1.5 overflow-x-auto rounded bg-black/50 p-2.5 font-mono text-[11px] text-white/75">{err.stack}</pre>
        </details>
      )}
    </div>
  );
}

export function PuzzlerMatchDiagnosticsPanel({ gameId }: { gameId: string }) {
  const auth = useAuth();
  const [copied, setCopied] = useState(false);
  const generation = typeof window !== "undefined" ? localStorage.getItem(AUTH_GENERATION_KEY) : null;
  const query = useQuery({
    queryKey: ["puzzler-match-diagnostics", gameId, auth.account?.id, generation],
    queryFn: ({ signal }) => getPuzzlerMatchDiagnostics(gameId, signal),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

  async function copyJson() {
    if (!query.data || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(query.data, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* ignore clipboard denial */ }
  }

  if (query.isPending) {
    return <div role="status" className="rounded-lg border border-white/15 bg-[#0e141d] p-4 text-sm text-white/70">Loading saved diagnostics…</div>;
  }
  if (query.error) {
    return (
      <div role="alert" className="rounded-lg border border-red-400/30 bg-red-950/20 p-4 text-sm text-red-200">
        Could not load match diagnostics: {query.error.message}{" "}
        <button type="button" className="underline" onClick={() => void query.refetch()}>Try again</button>
      </div>
    );
  }
  const data = query.data;
  const totalSpend = data.cost.actualCostUsd + data.cost.estimatedCostUsd;
  const hasFailedAttempt = data.providerAttempts.some(attempt => attempt.outcomeKind && attempt.outcomeKind !== "usable");

  return (
    <section aria-label="Match diagnostics" className="w-full space-y-4 rounded-lg border border-white/15 bg-[#0e141d] p-4 text-sm text-white/90">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
        <div>
          <h4 className="font-medium text-white">Saved diagnostics</h4>
          <p className="text-xs text-white/60">
            {data.slug} · match {data.status} · game {data.gameStatus} · {data.head} accepted {data.head === 1 ? "event" : "events"}
            {data.purpose ? ` · ${data.purpose}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs">
          <button type="button" className="underline text-white/75 hover:text-white" disabled={query.isFetching} onClick={() => void query.refetch()}>
            {query.isFetching ? "Refreshing…" : "Refresh"}
          </button>
          <button type="button" className="underline text-cyan-100 hover:text-white" onClick={() => void copyJson()}>
            {copied ? "Copied JSON" : "Copy JSON"}
          </button>
        </div>
      </div>

      {data.failure && (
        <p className="rounded border border-amber-300/25 bg-amber-950/20 px-3 py-2 text-xs text-amber-100">{data.failure}</p>
      )}
      {data.providerRetry && (
        <p className="rounded border border-cyan-300/25 bg-cyan-950/25 px-3 py-2 text-xs text-cyan-100">
          {data.providerRetry.pending ? "Auto-retry scheduled" : "Retry wave ready"} · wave #{data.providerRetry.attempt} after{" "}
          <span className="font-mono">{data.providerRetry.code}</span> · ready at{" "}
          <span className="font-mono">{formatTimestamp(data.providerRetry.readyAt)}</span>
        </p>
      )}
      {data.admissionError && (
        <p role="alert" className="rounded border border-red-400/30 bg-red-950/25 px-3 py-2 text-xs text-red-200">
          Admission payload unreadable: {data.admissionError}
        </p>
      )}

      <dl className="grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
        <div><dt className="text-white/50">Started</dt><dd className="font-mono text-white/80">{formatTimestamp(data.startedAt)}</dd></div>
        <div><dt className="text-white/50">Execution deadline</dt><dd className="font-mono text-white/80">{formatTimestamp(data.executionDeadlineMs)}</dd></div>
        <div>
          <dt className="text-white/50">Recorded spend</dt>
          <dd className="font-mono text-white/80">
            {formatUsd(totalSpend)}
            {data.maxProviderCostUsd !== null ? ` / ${formatUsd(data.maxProviderCostUsd)} cap` : ""}
            {data.cost.unpricedCallCount > 0 ? ` (${data.cost.unpricedCallCount} unpriced)` : ""}
          </dd>
        </div>
        <div>
          <dt className="text-white/50">Provider calls</dt>
          <dd className="font-mono text-white/80">
            {data.cost.callCount} total · {data.cost.failedCallCount} failed
          </dd>
        </div>
      </dl>

      {data.seats.length > 0 && (
        <div className="space-y-1 text-xs text-white/70">
          <div>
            <span className="text-white/50">Seats: </span>
            {data.seats.map((seat, index) => (
              <span key={seat.id}>
                {index > 0 ? ", " : ""}
                <span className="font-mono text-white/90">{seat.id}</span> {seat.name} ({seat.model}
                {seat.fallbackModels && seat.fallbackModels.length > 0 ? ` → ${seat.fallbackModels.join(" → ")}` : ""})
              </span>
            ))}
          </div>
          {(data.reasoningEffort || data.fallbackModel) && (
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-white/60">
              {data.reasoningEffort && (
                <span>Reasoning: <span className="font-mono text-white/85">{data.reasoningEffort}</span></span>
              )}
              {data.fallbackModel && (
                <span>Fallback: <span className="font-mono text-white/85">{data.fallbackModel}</span></span>
              )}
            </div>
          )}
        </div>
      )}

      <div className="space-y-2">
        <h5 className="text-xs font-medium uppercase tracking-wider text-white/60">
          Recorded interruptions ({data.failures.length})
        </h5>
        {data.failures.length === 0 ? (
          <p className="text-xs text-white/60">No interruption records saved for this match yet.</p>
        ) : (
          <div className="space-y-2">
            {data.failures.map(failure => <FailureCard key={failure.id} failure={failure} />)}
          </div>
        )}
      </div>

      {data.runOwners.length > 0 && (
        <details open={data.failures.length === 0}>
          <summary className="cursor-pointer text-xs font-medium uppercase tracking-wider text-white/65">
            Worker leases ({data.runOwners.length})
          </summary>
          <ul className="mt-2 space-y-1.5 text-xs">
            {data.runOwners.map(owner => (
              <li key={owner.ownerEpoch} className="rounded border border-white/10 bg-black/30 px-3 py-2 font-mono text-white/80">
                <span>{owner.status}</span>
                <span> · head {owner.lastPersistedEventSequence}</span>
                {owner.processId && <span> · pid {owner.processId}</span>}
                <span> · acquired {formatTimestamp(owner.acquiredAt)}</span>
                {owner.closedAt && <span> · closed {formatTimestamp(owner.closedAt)}</span>}
                {owner.failureReason && <span className="block text-amber-100">{owner.failureReason}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}

      {data.providerAttempts.length > 0 && (
        <details open={hasFailedAttempt}>
          <summary className="cursor-pointer text-xs font-medium uppercase tracking-wider text-white/65">
            Provider attempts ({data.providerAttempts.length})
          </summary>
          <ul className="mt-2 space-y-1.5 text-xs">
            {data.providerAttempts.map(attempt => (
              <li key={attempt.id} className="rounded border border-white/10 bg-black/30 px-3 py-2 text-white/80">
                <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono">
                  <span>{attempt.actorId ?? attempt.actorName}</span>
                  <span>{attempt.action}</span>
                  {attempt.slot && <span>slot {attempt.slot}</span>}
                  <span>#{attempt.attemptOrdinal}</span>
                  <span>{attempt.catalogId ?? attempt.modelName}</span>
                  <span>{attempt.status}</span>
                  {attempt.outcomeKind && <span className={attempt.outcomeKind === "usable" ? "text-emerald-200" : "text-red-200"}>{attempt.outcomeKind}</span>}
                  {attempt.disposition && <span>({attempt.disposition})</span>}
                  {attempt.latencyMs !== null && <span>{attempt.latencyMs}ms</span>}
                </div>
                {attempt.outcomeMessage && <p className="mt-1 break-words text-amber-100/90">{attempt.outcomeMessage}</p>}
                {attempt.indeterminateReason && <p className="mt-1 text-white/60">Indeterminate: {attempt.indeterminateReason}</p>}
              </li>
            ))}
          </ul>
        </details>
      )}

      {data.turns.length > 0 && (
        <details>
          <summary className="cursor-pointer text-xs font-medium uppercase tracking-wider text-white/65">
            Prepared turns ({data.turns.length})
          </summary>
          <ul className="mt-2 flex flex-wrap gap-2 text-xs font-mono">
            {data.turns.map(turn => (
              <li key={turn.slot} className="rounded border border-white/10 bg-black/30 px-2 py-1 text-white/75">
                {turn.slot} · {turn.status}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
