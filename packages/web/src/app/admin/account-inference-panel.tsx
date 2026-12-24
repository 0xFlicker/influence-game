"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { apiFetch } from "@/lib/api";
import { AccountInferenceControls } from "./account-inference-controls";
import { SortableColumnHeader, type SortDirection } from "./sortable-column-header";
import {
  AdminFilterBar,
  AdminKpiCard,
  AdminKpiStrip,
  AdminKpiStripSkeleton,
  AdminPageHeader,
  AdminStatusPill,
  AdminTableSkeleton,
  RelativeTime,
  formatCompactUsd,
  formatMicroUsd,
  opsButtonClass,
  opsControlClass,
  opsPanelClass,
} from "./admin-ops-primitives";

type Summary = {
  id?: string;
  public_id?: string | null;
  handle?: string | null;
  label?: string;
  plan_name?: string;
  generation_paused?: boolean;
  pending_generations?: number;
  uncertain_generations?: number;
  agent_count?: number;
  operation_id?: string;
  kind?: string;
  model?: string;
  text_requests: number;
  images: number;
  attempts: number;
  failures: number;
  actual_cost_records: number;
  actual_microusd: number;
  estimated_microusd: number;
  unpriced: number;
  last_activity: string | null;
};

type AccountRow = Summary & { id: string; label: string };
type OperationRow = Summary & { operation_id: string; kind: string; model: string };
type AttemptRow = {
  id: string;
  operation_id: string;
  kind: string;
  model: string;
  state: string;
  created_at: string;
  estimated: number | null;
  actual: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  pricing_source: string | null;
};
type AnonymousUsage = {
  text_requests: number;
  visitors: number;
  failures: number;
  pending: number;
  unpriced: number;
  estimated_microusd: number;
  last_activity: string | null;
};
type AnonymousOperation = {
  id: string;
  visitor_prefix?: string;
  model: string | null;
  state: string;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  estimated_cost_microusd: number | null;
  created_at: string | null;
  source?: "postgres" | "cloud_dynamodb";
};
type WindowTotals = {
  total_accounts: number;
  active_accounts: number;
  paused_accounts: number;
  pending_accounts: number;
  pending_generations: number;
  uncertain_generations: number;
  text_requests: number;
  images: number;
  attempts: number;
  failures: number;
  actual_cost_records: number;
  actual_microusd: number;
  estimated_microusd: number;
  unpriced: number;
  last_activity: string | null;
};
type Usage = {
  accountMeta?: { id: string; public_id: string; handle: string | null; label: string } | null;
  accounts?: AccountRow[];
  windowTotals?: WindowTotals | null;
  anonymous?: AnonymousUsage;
  anonymousOperations?: AnonymousOperation[];
  anonymousSource?: "postgres" | "cloud_dynamodb" | "merged" | "cloud_unavailable";
  anonymousTruncated?: boolean;
  anonymousCloudError?: string | null;
  anonymousDetailRetentionMinutes?: number | null;
  anonymousPolicy?: {
    freeTurnsPerVisitor: number;
    windowDays: number;
    globalPerMinute: number;
    campaignPerMinute: number;
  };
  summary?: Summary;
  operations?: OperationRow[];
  attempts?: AttemptRow[];
  nextOffset: number | null;
  coverage: string;
  asOf: string;
};

type InferenceSortKey = "spend" | "text" | "images" | "attempts" | "failures" | "activity" | "pending" | "agents";

const SORT_LABELS: Record<InferenceSortKey, string> = {
  spend: "Total spend",
  activity: "Last activity",
  text: "Text requests",
  images: "Images",
  attempts: "Attempts",
  failures: "Failures",
  pending: "Pending generations",
  agents: "Agents",
};

const WINDOW_LABELS: Record<string, string> = {
  "24h": "Last 24h",
  "7d": "Last 7d",
  "30d": "Last 30d",
  all: "All time",
};

function stateTone(state: string): "emerald" | "rose" | "amber" | "muted" {
  if (state === "succeeded") return "emerald";
  if (state === "failed") return "rose";
  if (state === "dispatched" || state === "uncertain" || state === "reserved") return "amber";
  return "muted";
}

function sourceLabel(source?: "postgres" | "cloud_dynamodb" | "merged" | "cloud_unavailable") {
  if (source === "cloud_unavailable") return "Cloud unavailable";
  if (source === "cloud_dynamodb") return "Live DynamoDB";
  if (source === "merged") return "Live DynamoDB + Postgres";
  return "Postgres";
}

export function AccountInferencePanel() {
  const query = useSearchParams();
  const router = useRouter();
  const [result, setResult] = useState<{ key: string; value: Usage } | null>(null);
  const [error, setError] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const key = query.toString();
  const data = result?.key === key ? result.value : null;

  const userId = query.get("userId") ?? "";
  const operationId = query.get("operationId") ?? "";
  const windowParam = query.get("window") ?? "30d";
  const sortParam = (query.get("sort") ?? "spend") as InferenceSortKey;
  const dirParam: SortDirection = query.get("dir") === "asc" ? "asc" : "desc";
  const statusParam = query.get("status") ?? "all";
  const activityParam = query.get("activity") ?? "all";
  const searchParam = query.get("search") ?? "";
  const offsetParam = Number(query.get("offset") ?? 0);

  useEffect(() => {
    let active = true;
    apiFetch<Usage>(`/api/admin/inference/usage?${key}`)
      .then((value) => {
        if (active) {
          setResult({ key, value });
          setError("");
        }
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : "Failed to load inference usage.");
      });
    return () => {
      active = false;
    };
  }, [key, refreshTick]);

  const navigate = useCallback(
    (changes: Record<string, string>) => {
      const next = new URLSearchParams(key);
      if (!("offset" in changes)) next.delete("offset");
      for (const [name, value] of Object.entries(changes)) {
        if (value) next.set(name, value);
        else next.delete(name);
      }
      const qs = next.toString();
      router.push(qs ? `/admin/inference?${qs}` : "/admin/inference");
    },
    [key, router],
  );

  function handleHeaderSort(column: InferenceSortKey) {
    const nextDir: SortDirection = column === sortParam && dirParam === "desc" ? "asc" : "desc";
    navigate({ sort: column, dir: nextDir });
  }

  const hasActiveFilters = Boolean(
    searchParam ||
      statusParam !== "all" ||
      activityParam !== "all" ||
      windowParam !== "30d" ||
      sortParam !== "spend" ||
      dirParam !== "desc",
  );

  const totals = data?.windowTotals;
  const totalPriced = (totals?.actual_microusd ?? 0) + (totals?.estimated_microusd ?? 0);
  const failureRate =
    totals && totals.attempts > 0 ? ((totals.failures / totals.attempts) * 100).toFixed(1) : "0.0";

  return (
    <section className="space-y-6">
      <AdminPageHeader
        eyebrow="Operations · Inference"
        title={userId ? data?.accountMeta?.label ?? "Account inference detail" : "Account inference"}
        description={
          <>
            Account-triggered text, portrait, visual, and learning spend.{" "}
            <Link className="text-indigo-300 underline decoration-indigo-400/40 underline-offset-4 hover:text-indigo-200" href="/admin/games">
              Game spending is reported separately.
            </Link>
          </>
        }
        asOf={data?.asOf}
        actions={
          <>
            {userId && (
              <button
                type="button"
                className={opsButtonClass}
                onClick={() => navigate({ userId: "", operationId: "" })}
              >
                ← All accounts
              </button>
            )}
            {userId && data?.accountMeta?.public_id && (
              <>
                <Link href={`/admin/users/${data.accountMeta.public_id}`} className={opsButtonClass}>
                  View user
                </Link>
                <Link
                  href={`/admin/agents?owner=${encodeURIComponent(data.accountMeta.public_id)}`}
                  className={opsButtonClass}
                >
                  User agents
                </Link>
              </>
            )}
            <button
              type="button"
              className={opsButtonClass}
              onClick={() => setRefreshTick((n) => n + 1)}
            >
              Refresh
            </button>
          </>
        }
      />

      {!userId && !data && !error && <AdminKpiStripSkeleton />}
      {!userId && data && (
        <AdminKpiStrip>
          <AdminKpiCard
            label={`Priced spend (${windowParam})`}
            value={
              totals && totals.unpriced > 0 && totalPriced === 0
                ? "Unknown"
                : formatCompactUsd(totalPriced)
            }
            sub={
              totals
                ? `${formatCompactUsd(totals.actual_microusd)} actual · ${formatCompactUsd(totals.estimated_microusd)} est.${totals.unpriced > 0 ? ` · ${totals.unpriced} unpriced` : ""}`
                : undefined
            }
            tone="indigo"
          />
          <AdminKpiCard
            label="Provider attempts"
            value={totals?.attempts ?? 0}
            sub={
              totals
                ? `${totals.failures.toLocaleString()} failed (${failureRate}%) · ${totals.text_requests.toLocaleString()} text · ${totals.images.toLocaleString()} img`
                : undefined
            }
            tone={totals && totals.failures > 0 ? "amber" : "default"}
          />
          <AdminKpiCard
            label="Active accounts"
            value={totals?.active_accounts ?? 0}
            sub={
              totals
                ? `of ${totals.total_accounts.toLocaleString()} matching · ${totals.paused_accounts} paused`
                : undefined
            }
            tone="emerald"
            active={activityParam === "active"}
            onClick={() => navigate({ activity: activityParam === "active" ? "all" : "active" })}
          />
          <AdminKpiCard
            label="Pending generations"
            value={totals?.pending_generations ?? 0}
            sub={
              totals
                ? `${totals.pending_accounts} accounts · ${totals.uncertain_generations} uncertain`
                : undefined
            }
            tone={totals && totals.pending_generations > 0 ? "amber" : "default"}
            active={statusParam === "pending"}
            onClick={() => navigate({ status: statusParam === "pending" ? "all" : "pending" })}
          />
          <AdminKpiCard
            label={`Anon pool (${windowParam})`}
            value={
              data.anonymousSource === "cloud_unavailable"
                ? "Unavailable"
                : (data.anonymous?.text_requests ?? 0)
            }
            sub={
              data.anonymousSource === "cloud_unavailable"
                ? "Cloud scan failed — see details below"
                : data.anonymous
                  ? `${data.anonymous.visitors.toLocaleString()} visitors · ${formatCompactUsd(data.anonymous.estimated_microusd)} est.${data.anonymous.unpriced > 0 ? ` · ${data.anonymous.unpriced} unpriced` : ""}`
                  : undefined
            }
            tone={data.anonymousSource === "cloud_unavailable" ? "rose" : "amber"}
            href="#anonymous"
          />
        </AdminKpiStrip>
      )}

      <AdminFilterBar
        hasActiveFilters={!userId && hasActiveFilters}
        onClearFilters={() =>
          navigate({
            search: "",
            window: "30d",
            sort: "spend",
            dir: "desc",
            status: "all",
            activity: "all",
          })
        }
        resultSummary={
          data?.accounts ? (
            <span>
              Showing {data.accounts.length} account{data.accounts.length === 1 ? "" : "s"}
              {offsetParam > 0 ? ` from #${offsetParam + 1}` : ""} · Generation status is current; spend follows{" "}
              <strong className="text-white/75">{WINDOW_LABELS[windowParam] ?? windowParam}</strong>.
            </span>
          ) : data?.summary ? (
            <span>
              Account total for {WINDOW_LABELS[windowParam] ?? windowParam}:{" "}
              <strong className="text-white/80">
                {data.summary.unpriced > 0 &&
                data.summary.actual_microusd + data.summary.estimated_microusd === 0
                  ? "Unknown cost"
                  : formatMicroUsd(data.summary.actual_microusd + data.summary.estimated_microusd)}
              </strong>{" "}
              · {data.summary.attempts} provider attempts · {data.summary.unpriced} unpriced
            </span>
          ) : null
        }
      >
        {!userId && (
          <form
            className="flex min-w-0 flex-1 basis-56 items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              navigate({ search: String(form.get("search") ?? "").trim() });
            }}
          >
            <input
              key={searchParam}
              name="search"
              aria-label="Search accounts"
              placeholder="Search name, @handle, or ID…"
              defaultValue={searchParam}
              className={`${opsControlClass} min-w-0 flex-1`}
            />
            <button type="submit" className={opsButtonClass}>
              Search
            </button>
          </form>
        )}

        <select
          aria-label="Usage window"
          value={windowParam}
          onChange={(e) => navigate({ window: e.target.value })}
          className={opsControlClass}
        >
          {(["24h", "7d", "30d", "all"] as const).map((v) => (
            <option key={v} value={v}>
              {WINDOW_LABELS[v]}
            </option>
          ))}
        </select>

        {!userId && (
          <>
            <select
              aria-label="Sort accounts"
              value={sortParam}
              onChange={(e) => navigate({ sort: e.target.value })}
              className={opsControlClass}
            >
              {(["spend", "activity", "text", "images", "attempts", "failures", "pending", "agents"] as const).map(
                (v) => (
                  <option key={v} value={v}>
                    {SORT_LABELS[v]}
                  </option>
                ),
              )}
            </select>

            <select
              aria-label="Account generation status"
              value={statusParam}
              onChange={(e) => navigate({ status: e.target.value })}
              className={opsControlClass}
            >
              <option value="all">All generation states</option>
              <option value="paused">Generation paused</option>
              <option value="pending">Pending generations</option>
            </select>

            <select
              aria-label="Activity filter"
              value={activityParam}
              onChange={(e) => navigate({ activity: e.target.value })}
              className={opsControlClass}
            >
              <option value="all">All accounts</option>
              <option value="active">Active in window</option>
            </select>

            <button
              type="button"
              onClick={() => navigate({ sort: "activity", dir: "desc", activity: "active" })}
              className={`${opsButtonClass} ${
                sortParam === "activity" && activityParam === "active"
                  ? "border-indigo-400/50 bg-indigo-500/15 text-indigo-200"
                  : ""
              }`}
            >
              Recent activity
            </button>
          </>
        )}
      </AdminFilterBar>

      {userId && data?.accountMeta?.id && (
        <AccountInferenceControls key={data.accountMeta.id} userId={data.accountMeta.id} />
      )}

      {error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-400/35 bg-rose-950/25 px-4 py-3 text-sm text-rose-200"
        >
          <span>{error}</span>
          <button type="button" className={opsButtonClass} onClick={() => setRefreshTick((n) => n + 1)}>
            Retry
          </button>
        </div>
      )}

      {!data && !error && <AdminTableSkeleton rows={6} cols={8} />}

      {data && (
        <>
          <div className={`${opsPanelClass} overflow-x-auto`}>
            <table className="w-full text-left text-sm">
              <thead className="border-b border-white/10 bg-white/[0.02]">
                <tr>
                  <th scope="col" className="px-4 py-3 text-xs font-medium text-white/40">
                    {userId ? "Operation" : "Account"}
                  </th>
                  {!userId ? (
                    <>
                      <SortableColumnHeader
                        column="spend"
                        label="Total USD"
                        sortKey={sortParam}
                        direction={dirParam}
                        onSort={handleHeaderSort}
                        align="right"
                        defaultDirection="desc"
                      />
                      <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-white/40">
                        Actual
                      </th>
                      <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-white/40">
                        Estimated
                      </th>
                      <SortableColumnHeader
                        column="text"
                        label="Text"
                        sortKey={sortParam}
                        direction={dirParam}
                        onSort={handleHeaderSort}
                        align="right"
                        defaultDirection="desc"
                      />
                      <SortableColumnHeader
                        column="images"
                        label="Images"
                        sortKey={sortParam}
                        direction={dirParam}
                        onSort={handleHeaderSort}
                        align="right"
                        defaultDirection="desc"
                      />
                      <SortableColumnHeader
                        column="attempts"
                        label="Attempts"
                        sortKey={sortParam}
                        direction={dirParam}
                        onSort={handleHeaderSort}
                        align="right"
                        defaultDirection="desc"
                      />
                      <SortableColumnHeader
                        column="failures"
                        label="Failures"
                        sortKey={sortParam}
                        direction={dirParam}
                        onSort={handleHeaderSort}
                        align="right"
                        defaultDirection="desc"
                      />
                      <SortableColumnHeader
                        column="agents"
                        label="Agents"
                        sortKey={sortParam}
                        direction={dirParam}
                        onSort={handleHeaderSort}
                        align="right"
                        defaultDirection="desc"
                      />
                      <SortableColumnHeader
                        column="activity"
                        label="Last activity"
                        sortKey={sortParam}
                        direction={dirParam}
                        onSort={handleHeaderSort}
                        align="right"
                        defaultDirection="desc"
                      />
                      <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-white/40">
                        Links
                      </th>
                    </>
                  ) : (
                    <>
                      <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-white/40">
                        Total USD
                      </th>
                      <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-white/40">
                        Actual
                      </th>
                      <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-white/40">
                        Estimated
                      </th>
                      <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-white/40">
                        Unpriced
                      </th>
                      <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-white/40">
                        Text
                      </th>
                      <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-white/40">
                        Images
                      </th>
                      <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-white/40">
                        Attempts
                      </th>
                      <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-white/40">
                        Failures
                      </th>
                      <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-white/40">
                        Last activity
                      </th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {(data.accounts ?? data.operations ?? (data.summary ? [data.summary] : [])).length === 0 ? (
                  <tr>
                    <td colSpan={11} className="px-4 py-10 text-center text-sm text-white/45">
                      No inference records match the current filters.
                    </td>
                  </tr>
                ) : (
                  (data.accounts ?? data.operations ?? (data.summary ? [data.summary] : [])).map((row, index) => {
                    const unknownCost =
                      row.actual_microusd === 0 && row.estimated_microusd === 0 && row.unpriced > 0;
                    const pendingCount = row.pending_generations ?? 0;
                    const uncertainCount = row.uncertain_generations ?? 0;
                    return (
                      <tr
                        key={row.id ?? row.operation_id ?? index}
                        className="transition-colors hover:bg-white/[0.025]"
                      >
                        <td className="min-w-64 px-4 py-3">
                          {row.id ? (
                            <div>
                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  className="font-medium text-indigo-300 hover:text-indigo-200 hover:underline focus-visible:underline"
                                  onClick={() => navigate({ userId: row.id!, operationId: "" })}
                                >
                                  {row.label}
                                </button>
                                {row.handle && (
                                  <span className="text-xs text-white/45">@{row.handle}</span>
                                )}
                              </div>
                              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-white/55">
                                <AdminStatusPill tone="muted">{row.plan_name ?? "Free"}</AdminStatusPill>
                                <AdminStatusPill tone={row.generation_paused ? "rose" : "emerald"}>
                                  {row.generation_paused ? "Generation paused" : "Generation enabled"}
                                </AdminStatusPill>
                                {pendingCount > 0 ? (
                                  <AdminStatusPill tone={uncertainCount > 0 ? "amber" : "indigo"}>
                                    {pendingCount} pending
                                    {uncertainCount ? ` (${uncertainCount} uncertain)` : ""}
                                  </AdminStatusPill>
                                ) : (
                                  <span className="text-white/40">0 pending</span>
                                )}
                              </div>
                            </div>
                          ) : row.operation_id ? (
                            <button
                              type="button"
                              className={`text-left font-medium hover:underline ${
                                operationId === row.operation_id ? "text-white" : "text-indigo-300"
                              }`}
                              onClick={() => navigate({ operationId: row.operation_id! })}
                            >
                              <span className="block">{row.kind}</span>
                              <span className="font-mono text-xs text-white/50">{row.model}</span>
                            </button>
                          ) : (
                            <span className="font-medium text-white/80">Total</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right font-medium tabular-nums text-white">
                          {unknownCost
                            ? "Unknown"
                            : formatMicroUsd(row.actual_microusd + row.estimated_microusd)}
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums text-white/65">
                          {row.actual_cost_records > 0 ? (
                            formatMicroUsd(row.actual_microusd)
                          ) : (
                            <span className="text-white/30" title="Not collected">
                              N/C
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums text-white/65">
                          {unknownCost ? "Unknown" : formatMicroUsd(row.estimated_microusd)}
                        </td>
                        {userId && (
                          <td className="px-4 py-3 text-right tabular-nums text-white/60">{row.unpriced}</td>
                        )}
                        <td className="px-4 py-3 text-right tabular-nums text-white/70">
                          {row.text_requests.toLocaleString()}
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums text-white/70">
                          {row.images.toLocaleString()}
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums text-white/70">
                          {row.attempts.toLocaleString()}
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums">
                          <span className={row.failures > 0 ? "font-medium text-rose-300" : "text-white/45"}>
                            {row.failures.toLocaleString()}
                          </span>
                        </td>
                        {!userId && (
                          <td className="px-4 py-3 text-right tabular-nums">
                            {row.public_id ? (
                              <Link
                                href={`/admin/agents?owner=${encodeURIComponent(row.public_id)}`}
                                className="text-white/70 hover:text-indigo-300 hover:underline"
                              >
                                {(row.agent_count ?? 0).toLocaleString()}
                              </Link>
                            ) : (
                              <span className="text-white/45">{(row.agent_count ?? 0).toLocaleString()}</span>
                            )}
                          </td>
                        )}
                        <td className="px-4 py-3 text-right text-xs">
                          <RelativeTime value={row.last_activity} fallback="No activity" />
                        </td>
                        {!userId && (
                          <td className="px-4 py-3 text-right">
                            <div className="inline-flex items-center justify-end gap-2 text-xs">
                              {row.public_id && (
                                <Link
                                  href={`/admin/users/${row.public_id}`}
                                  className="rounded px-2 py-1 text-white/65 transition-colors hover:bg-white/5 hover:text-white"
                                >
                                  User
                                </Link>
                              )}
                              {row.id && (
                                <button
                                  type="button"
                                  onClick={() => navigate({ userId: row.id!, operationId: "" })}
                                  className="rounded px-2 py-1 text-indigo-300 transition-colors hover:bg-indigo-500/15 hover:text-indigo-200"
                                >
                                  Controls
                                </button>
                              )}
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between gap-4">
            <p className="text-xs text-white/40">{data.coverage}</p>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                className={opsButtonClass}
                disabled={!offsetParam || offsetParam <= 0}
                onClick={() => navigate({ offset: String(Math.max(0, offsetParam - 25)) })}
              >
                Previous
              </button>
              <button
                type="button"
                className={opsButtonClass}
                disabled={data.nextOffset === null}
                onClick={() => navigate({ offset: String(data.nextOffset) })}
              >
                Next
              </button>
            </div>
          </div>

          {!!data.attempts?.length && (
            <section aria-label="Provider attempt evidence" className={`${opsPanelClass} p-5 space-y-4`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-semibold text-white">Provider attempt evidence</h2>
                  <p className="text-xs text-white/50">
                    Operation <code className="font-mono text-white/75">{operationId}</code>
                  </p>
                </div>
                <button
                  type="button"
                  className={opsButtonClass}
                  onClick={() => navigate({ operationId: "" })}
                >
                  Close evidence
                </button>
              </div>
              <div className="overflow-x-auto rounded-lg border border-white/10">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-white/10 bg-white/[0.02] text-white/45">
                    <tr>
                      <th className="px-3 py-2 font-medium">State</th>
                      <th className="px-3 py-2 font-medium">Kind / Model</th>
                      <th className="px-3 py-2 text-right font-medium">Tokens</th>
                      <th className="px-3 py-2 text-right font-medium">Actual</th>
                      <th className="px-3 py-2 text-right font-medium">Estimated</th>
                      <th className="px-3 py-2 font-medium">Pricing source</th>
                      <th className="px-3 py-2 text-right font-medium">Time</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {data.attempts.map((attempt) => (
                      <tr key={attempt.id}>
                        <td className="px-3 py-2">
                          <AdminStatusPill tone={stateTone(attempt.state)}>{attempt.state}</AdminStatusPill>
                        </td>
                        <td className="px-3 py-2">
                          <span className="text-white/85">{attempt.kind}</span>
                          <span className="ml-2 font-mono text-white/45">{attempt.model}</span>
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-white/65">
                          {attempt.prompt_tokens !== null || attempt.completion_tokens !== null
                            ? `${(attempt.prompt_tokens ?? 0).toLocaleString()} / ${(attempt.completion_tokens ?? 0).toLocaleString()}`
                            : "—"}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-white/75">
                          {attempt.actual !== null ? formatMicroUsd(attempt.actual) : "—"}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-white/75">
                          {attempt.estimated !== null ? formatMicroUsd(attempt.estimated) : "—"}
                        </td>
                        <td className="px-3 py-2 font-mono text-white/45">{attempt.pricing_source ?? "—"}</td>
                        <td className="px-3 py-2 text-right">
                          <RelativeTime value={attempt.created_at} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {data.anonymous && (
            <section
              id="anonymous"
              aria-label="Anonymous inference pool"
              className="rounded-xl border border-amber-300/20 bg-amber-500/[0.04] p-5 space-y-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-base font-semibold text-amber-100">Anonymous inference pool</h2>
                    <AdminStatusPill tone={data.anonymousSource === "cloud_unavailable" ? "rose" : "amber"}>
                      {sourceLabel(data.anonymousSource)}
                    </AdminStatusPill>
                    {data.anonymousTruncated && (
                      <AdminStatusPill tone="muted">Sampled cap reached</AdminStatusPill>
                    )}
                  </div>
                  <p className="mt-1 text-xs text-white/60">
                    {data.anonymousPolicy
                      ? `${data.anonymousPolicy.freeTurnsPerVisitor} free text messages / ${data.anonymousPolicy.windowDays}d per browser · ${data.anonymousPolicy.globalPerMinute}/min global · ${data.anonymousPolicy.campaignPerMinute}/min campaign · account required for images`
                      : "3 free text messages / 30d per browser · account required for images"}
                  </p>
                  {data.anonymousDetailRetentionMinutes && data.anonymousSource !== "cloud_unavailable" && (
                    <p className="mt-1 text-xs text-amber-200/70">
                      Visitor &amp; turn counts cover up to {data.anonymousPolicy?.windowDays ?? 30}d; per-request model, failure, and cost details are retained for {data.anonymousDetailRetentionMinutes} minutes in DynamoDB (older turns count as unpriced).
                    </p>
                  )}
                  {data.anonymousCloudError && (
                    <p role="alert" className="mt-2 rounded-lg border border-rose-400/35 bg-rose-950/30 px-3 py-2 text-xs text-rose-200">
                      Cloud anonymous usage could not be read ({data.anonymousCloudError}). Showing Postgres fallback records only.
                    </p>
                  )}
                </div>
                <div className="text-right text-xs text-white/50">
                  Last anonymous activity:{" "}
                  <RelativeTime value={data.anonymous.last_activity} fallback="None in window" />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
                <div className="rounded-lg border border-white/10 bg-black/25 p-3">
                  <p className="text-[11px] uppercase tracking-wider text-white/45">Requests</p>
                  <p className="mt-1 text-lg font-semibold tabular-nums text-white">
                    {data.anonymous.text_requests.toLocaleString()}
                  </p>
                </div>
                <div className="rounded-lg border border-white/10 bg-black/25 p-3">
                  <p className="text-[11px] uppercase tracking-wider text-white/45">Visitors</p>
                  <p className="mt-1 text-lg font-semibold tabular-nums text-white">
                    {data.anonymous.visitors.toLocaleString()}
                  </p>
                </div>
                <div className="rounded-lg border border-white/10 bg-black/25 p-3">
                  <p className="text-[11px] uppercase tracking-wider text-white/45">Est. USD</p>
                  <p className="mt-1 text-lg font-semibold tabular-nums text-white">
                    {formatMicroUsd(data.anonymous.estimated_microusd)}
                  </p>
                </div>
                <div className="rounded-lg border border-white/10 bg-black/25 p-3">
                  <p className="text-[11px] uppercase tracking-wider text-white/45">Failed</p>
                  <p className={`mt-1 text-lg font-semibold tabular-nums ${data.anonymous.failures > 0 ? "text-rose-300" : "text-white"}`}>
                    {data.anonymous.failures.toLocaleString()}
                  </p>
                </div>
                <div className="rounded-lg border border-white/10 bg-black/25 p-3">
                  <p className="text-[11px] uppercase tracking-wider text-white/45">Pending</p>
                  <p className={`mt-1 text-lg font-semibold tabular-nums ${data.anonymous.pending > 0 ? "text-amber-200" : "text-white"}`}>
                    {data.anonymous.pending.toLocaleString()}
                  </p>
                </div>
                <div className="rounded-lg border border-white/10 bg-black/25 p-3">
                  <p className="text-[11px] uppercase tracking-wider text-white/45">Unpriced</p>
                  <p className="mt-1 text-lg font-semibold tabular-nums text-white/75">
                    {data.anonymous.unpriced.toLocaleString()}
                  </p>
                </div>
              </div>

              {data.anonymousOperations && data.anonymousOperations.length > 0 ? (
                <div className="overflow-x-auto rounded-lg border border-white/10 bg-black/20">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-white/10 bg-white/[0.02] text-white/45">
                      <tr>
                        <th className="px-3 py-2 font-medium">Visitor</th>
                        <th className="px-3 py-2 font-medium">State</th>
                        <th className="px-3 py-2 font-medium">Model</th>
                        <th className="px-3 py-2 text-right font-medium">Tokens (in / out)</th>
                        <th className="px-3 py-2 text-right font-medium">Est. USD</th>
                        <th className="px-3 py-2 font-medium">Source</th>
                        <th className="px-3 py-2 text-right font-medium">Time</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5">
                      {data.anonymousOperations.map((op) => (
                        <tr key={op.id} className="hover:bg-white/[0.02]">
                          <td className="px-3 py-2 font-mono text-white/70">
                            {op.visitor_prefix ? `anon_${op.visitor_prefix}` : op.id.slice(0, 12)}
                          </td>
                          <td className="px-3 py-2">
                            <AdminStatusPill tone={stateTone(op.state)}>{op.state}</AdminStatusPill>
                          </td>
                          <td className="px-3 py-2 font-mono text-white/65">{op.model ?? "—"}</td>
                          <td className="px-3 py-2 text-right tabular-nums text-white/60">
                            {op.prompt_tokens !== null || op.completion_tokens !== null
                              ? `${(op.prompt_tokens ?? 0).toLocaleString()} / ${(op.completion_tokens ?? 0).toLocaleString()}`
                              : "—"}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-white/75">
                            {op.estimated_cost_microusd !== null
                              ? formatMicroUsd(op.estimated_cost_microusd)
                              : "—"}
                          </td>
                          <td className="px-3 py-2 text-white/45">
                            {op.source === "cloud_dynamodb" ? "DynamoDB" : "Postgres"}
                          </td>
                          <td className="px-3 py-2 text-right">
                            <RelativeTime value={op.created_at} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="text-xs text-white/50">
                  No recent anonymous preview requests recorded in this window.
                </p>
              )}
            </section>
          )}
        </>
      )}
    </section>
  );
}
