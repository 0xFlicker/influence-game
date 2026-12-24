"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Link from "next/link";
import {
  getAdminAnonymousOverview,
  listAdminAgents,
  type AdminAgent,
  type AdminAnonymousOverview,
} from "@/lib/api";
import { PERSONAS } from "@/lib/personas";
import { TruncatedAddress } from "@/components/truncated-address";
import { AgentAvatarPreview } from "@/components/agent-avatar-preview";
import { AgentModelLabel } from "@/components/agent-model-label";
import {
  compareSortValues,
  SortableColumnHeader,
  type SortDirection,
} from "./sortable-column-header";
import {
  AdminFilterBar,
  AdminKpiCard,
  AdminKpiStrip,
  AdminKpiStripSkeleton,
  AdminPageHeader,
  AdminStatusPill,
  AdminTableSkeleton,
  RelativeTime,
  opsButtonClass,
  opsControlClass,
  opsPanelClass,
} from "./admin-ops-primitives";

type AgentSortKey =
  | "name"
  | "archetype"
  | "owner"
  | "games"
  | "wins"
  | "winRate"
  | "activity"
  | "created";
type AgentStatusFilter = "all" | "active" | "archived" | "moderation_pending" | "public_only";
type ActivityWindowFilter = "all" | "24h" | "7d" | "30d";
type AgentKpiDrilldown = "none" | "created_7d" | "played_7d";

const WINDOW_MS: Record<Exclude<ActivityWindowFilter, "all">, number> = {
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
};

function getPersonaInfo(key: string | null) {
  if (!key) return undefined;
  return PERSONAS.find((p) => p.key === key);
}

function agentActivityTimestamp(agent: AdminAgent): string {
  return agent.lastActivityAt ?? agent.lastGameAt ?? agent.updatedAt ?? agent.createdAt;
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return -Infinity;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : -Infinity;
}

function agentSortValue(agent: AdminAgent, key: AgentSortKey): string | number | null {
  switch (key) {
    case "name":
      return agent.name;
    case "archetype":
      return getPersonaInfo(agent.personaKey)?.name ?? null;
    case "owner":
      return agent.ownerDisplayName ?? agent.ownerHandle ?? agent.ownerWallet;
    case "games":
      return agent.gamesPlayed;
    case "wins":
      return agent.gamesWon;
    case "winRate":
      return agent.gamesPlayed > 0 ? agent.gamesWon / agent.gamesPlayed : null;
    case "activity":
      return parseTimestampMs(agentActivityTimestamp(agent));
    case "created":
      return parseTimestampMs(agent.createdAt);
  }
}

function readInitialQueryParam(name: string): string {
  if (typeof window === "undefined") return "";
  try {
    return new URLSearchParams(window.location.search).get(name) ?? "";
  } catch {
    return "";
  }
}

function AgentStatusBadge({ agent }: { agent: AdminAgent }) {
  if (agent.archivedAt) {
    return <AdminStatusPill tone="muted">Archived</AdminStatusPill>;
  }
  if (agent.moderationStatus === "pending") {
    if (agent.pendingModerationReviewId) {
      return (
        <Link
          href={`/moderation?review=${encodeURIComponent(agent.pendingModerationReviewId)}`}
          className="inline-flex items-center gap-1 rounded-md border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-200 transition-colors hover:bg-amber-500/25"
        >
          Pending review →
        </Link>
      );
    }
    return <AdminStatusPill tone="amber">Pending review</AdminStatusPill>;
  }
  if (agent.moderationStatus === "rejected") {
    return <AdminStatusPill tone="rose">Rejected</AdminStatusPill>;
  }
  return <AdminStatusPill tone="emerald">Active</AdminStatusPill>;
}

// ---------------------------------------------------------------------------
// Agent detail modal
// ---------------------------------------------------------------------------

function AgentDetailModal({
  agent,
  onClose,
}: {
  agent: AdminAgent;
  onClose: () => void;
}) {
  const persona = getPersonaInfo(agent.personaKey);
  const winRate =
    agent.gamesPlayed > 0 ? Math.round((agent.gamesWon / agent.gamesPlayed) * 100) : 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className="absolute inset-0 bg-black/75 backdrop-blur-sm"
        onClick={onClose}
      />
      <div className="relative max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-white/15 bg-[#101116] p-6 shadow-2xl">
        {/* Header */}
        <div className="mb-5 flex items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            <AgentAvatarPreview
              avatarUrl={agent.avatarUrl}
              personaKey={agent.personaKey}
              role={persona?.name}
              name={agent.name}
              gamesPlayed={agent.gamesPlayed}
              gamesWon={agent.gamesWon}
              modelPreference={agent.modelPreference}
              size="12"
            />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-lg font-semibold text-white">{agent.name}</h2>
                <AgentStatusBadge agent={agent} />
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-sm">
                {persona && <span className="text-white/50">{persona.name}</span>}
                <AgentModelLabel preference={agent.modelPreference} className="text-sm text-text-secondary" />
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close agent details"
            className="shrink-0 rounded-lg px-2 py-1 text-xl text-white/40 transition-colors hover:bg-white/5 hover:text-white"
          >
            &times;
          </button>
        </div>

        {/* Quick cross-links */}
        <div className="mb-5 flex flex-wrap gap-2">
          {agent.publicProfileAvailable && (
            <Link href={`/agents/${encodeURIComponent(agent.id)}`} className={opsButtonClass}>
              Public profile
            </Link>
          )}
          {agent.ownerPublicId && (
            <Link href={`/admin/users/${encodeURIComponent(agent.ownerPublicId)}`} className={opsButtonClass}>
              Owner account
            </Link>
          )}
          <Link
            href={`/admin/inference?userId=${encodeURIComponent(agent.userId)}`}
            className={opsButtonClass}
          >
            Owner inference
          </Link>
          {agent.pendingModerationReviewId && (
            <Link
              href={`/moderation?review=${encodeURIComponent(agent.pendingModerationReviewId)}`}
              className="inline-flex min-h-10 items-center rounded-lg border border-amber-400/40 bg-amber-500/15 px-3.5 text-sm font-medium text-amber-200 hover:bg-amber-500/25"
            >
              Open moderation review
            </Link>
          )}
        </div>

        {/* Stats */}
        <div className="mb-5 grid grid-cols-3 gap-3">
          <div className="rounded-lg border border-white/10 bg-white/[0.03] p-3 text-center">
            <div className="text-lg font-semibold tabular-nums text-white">{agent.gamesPlayed}</div>
            <div className="text-xs text-white/45">Games</div>
          </div>
          <div className="rounded-lg border border-white/10 bg-white/[0.03] p-3 text-center">
            <div className="text-lg font-semibold tabular-nums text-white">{agent.gamesWon}</div>
            <div className="text-xs text-white/45">Wins</div>
          </div>
          <div className="rounded-lg border border-white/10 bg-white/[0.03] p-3 text-center">
            <div className="text-lg font-semibold tabular-nums text-white">
              {agent.gamesPlayed > 0 ? `${winRate}%` : "—"}
            </div>
            <div className="text-xs text-white/45">Win Rate</div>
          </div>
        </div>

        {/* Details */}
        <div className="space-y-4">
          {agent.backstory && (
            <div>
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wider text-white/40">
                Backstory
              </h3>
              <p className="text-sm text-white/75">{agent.backstory}</p>
            </div>
          )}

          <div>
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wider text-white/40">
              Personality
            </h3>
            <p className="text-sm text-white/75">{agent.personality || "—"}</p>
          </div>

          {agent.strategyStyle && (
            <div>
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wider text-white/40">
                Strategy
              </h3>
              <p className="text-sm text-white/75">{agent.strategyStyle}</p>
            </div>
          )}

          {/* Owner info */}
          <div className="border-t border-white/10 pt-4">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-white/40">
              Owner
            </h3>
            <div className="space-y-1 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                {agent.ownerPublicId ? (
                  <Link
                    href={`/admin/users/${encodeURIComponent(agent.ownerPublicId)}`}
                    className="font-medium text-indigo-300 hover:underline"
                  >
                    {agent.ownerDisplayName || (agent.ownerHandle ? `@${agent.ownerHandle}` : agent.ownerPublicId)}
                  </Link>
                ) : (
                  <span className="text-white/70">{agent.ownerDisplayName ?? "—"}</span>
                )}
                {agent.ownerHandle && (
                  <span className="text-xs text-white/45">@{agent.ownerHandle}</span>
                )}
                {agent.ownerBannedAt && <AdminStatusPill tone="rose">Owner banned</AdminStatusPill>}
              </div>
              {agent.ownerWallet && (
                <div className="font-mono text-xs text-white/40">
                  <TruncatedAddress address={agent.ownerWallet} maxWidth="16ch" />
                </div>
              )}
            </div>
          </div>

          {/* Timestamps */}
          <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-white/10 pt-3 text-xs text-white/45">
            <span>
              Created: <RelativeTime value={agent.createdAt} />
            </span>
            <span>
              Updated: <RelativeTime value={agent.updatedAt} />
            </span>
            {agent.lastGameAt && (
              <span>
                Last game: <RelativeTime value={agent.lastGameAt} />
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Agent row
// ---------------------------------------------------------------------------

export function AgentRow({
  agent,
  onDetails,
}: {
  agent: AdminAgent;
  onDetails: () => void;
}) {
  const persona = getPersonaInfo(agent.personaKey);
  const winRate =
    agent.gamesPlayed > 0 ? Math.round((agent.gamesWon / agent.gamesPlayed) * 100) : null;
  const ownerLabel =
    agent.ownerDisplayName ??
    (agent.ownerHandle ? `@${agent.ownerHandle}` : null);

  return (
    <tr className="border-t border-white/5 transition-colors hover:bg-white/[0.025]">
      <td className="px-4 py-3">
        <div className="flex items-center gap-2.5">
          <AgentAvatarPreview
            avatarUrl={agent.avatarUrl}
            personaKey={agent.personaKey}
            role={persona?.name}
            name={agent.name}
            gamesPlayed={agent.gamesPlayed}
            gamesWon={agent.gamesWon}
            modelPreference={agent.modelPreference}
            size="8"
          />
          {agent.publicProfileAvailable ? (
            <Link
              href={`/agents/${encodeURIComponent(agent.id)}`}
              prefetch={false}
              className="text-sm font-medium text-white hover:underline focus-visible:underline"
            >
              {agent.name}
            </Link>
          ) : (
            <button
              type="button"
              onClick={onDetails}
              className="text-left text-sm font-medium text-white hover:underline focus-visible:underline"
            >
              {agent.name}
            </button>
          )}
        </div>
      </td>
      <td className="px-4 py-3 text-sm text-white/60">
        <div>{persona?.name ?? "—"}</div>
        <AgentModelLabel
          preference={agent.modelPreference}
          className="mt-0.5 block text-xs text-text-secondary"
        />
      </td>
      <td className="px-4 py-3 text-sm text-white/60">
        {agent.ownerPublicId ? (
          <div className="flex flex-col">
            <Link
              href={`/admin/users/${encodeURIComponent(agent.ownerPublicId)}`}
              className="font-medium text-indigo-300 hover:text-indigo-200 hover:underline"
            >
              {ownerLabel ?? agent.ownerPublicId.slice(0, 8)}
            </Link>
            {agent.ownerHandle && agent.ownerDisplayName && (
              <span className="text-xs text-white/40">@{agent.ownerHandle}</span>
            )}
            {agent.ownerBannedAt && (
              <span className="text-[11px] text-rose-300">Banned owner</span>
            )}
          </div>
        ) : ownerLabel ? (
          <div className="flex flex-col">
            <span className="text-white/75">{ownerLabel}</span>
            {agent.ownerWallet && (
              <span className="font-mono text-xs text-white/30">
                <TruncatedAddress address={agent.ownerWallet} maxWidth="10ch" />
              </span>
            )}
          </div>
        ) : agent.ownerWallet ? (
          <span className="font-mono text-xs">
            <TruncatedAddress address={agent.ownerWallet} maxWidth="10ch" />
          </span>
        ) : (
          "—"
        )}
      </td>
      <td className="px-4 py-3">
        <AgentStatusBadge agent={agent} />
      </td>
      <td className="px-4 py-3 text-center text-sm tabular-nums text-white/70">
        {agent.gamesPlayed}
      </td>
      <td className="px-4 py-3 text-center text-sm tabular-nums text-white/70">
        {agent.gamesWon}
      </td>
      <td className="px-4 py-3 text-center text-sm tabular-nums text-white/60">
        {winRate !== null ? `${winRate}%` : "—"}
      </td>
      <td className="px-4 py-3 text-right text-xs">
        <RelativeTime value={agentActivityTimestamp(agent)} />
      </td>
      <td className="px-4 py-3 text-right text-xs tabular-nums text-white/45 whitespace-nowrap">
        {new Date(agent.createdAt).toLocaleDateString("en-US", {
          month: "short",
          day: "numeric",
        })}
      </td>
      <td className="px-4 py-3 text-right">
        <div className="inline-flex items-center justify-end gap-1.5">
          <Link
            href={`/admin/inference?userId=${encodeURIComponent(agent.userId)}`}
            className="rounded-md px-2 py-1.5 text-xs text-white/50 transition-colors hover:bg-white/5 hover:text-indigo-200"
          >
            Inference
          </Link>
          <button
            type="button"
            onClick={onDetails}
            className="min-h-9 rounded-lg px-2.5 text-xs font-medium text-white/70 transition-colors hover:bg-white/5 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400"
            aria-label={`View ${agent.name} admin details`}
          >
            Details
          </button>
        </div>
      </td>
    </tr>
  );
}

// ---------------------------------------------------------------------------
// Main panel
// ---------------------------------------------------------------------------

export function AgentsAdminPanel() {
  const [agents, setAgents] = useState<AdminAgent[]>([]);
  const [anonOverview, setAnonOverview] = useState<AdminAnonymousOverview | null>(null);
  const [anonError, setAnonError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedAgent, setSelectedAgent] = useState<AdminAgent | null>(null);
  const [search, setSearch] = useState(() => readInitialQueryParam("search"));
  const [ownerFilter, setOwnerFilter] = useState(() => readInitialQueryParam("owner"));
  const [statusFilter, setStatusFilter] = useState<AgentStatusFilter>("all");
  const [archetypeFilter, setArchetypeFilter] = useState("");
  const [activityFilter, setActivityFilter] = useState<ActivityWindowFilter>("all");
  const [kpiDrilldown, setKpiDrilldown] = useState<AgentKpiDrilldown>("none");
  const [sortKey, setSortKey] = useState<AgentSortKey>("created");
  const [sortDirection, setSortDirection] = useState<SortDirection>("desc");
  const agentsRequestRef = useRef(0);
  const anonRequestRef = useRef(0);

  function handleSort(column: AgentSortKey) {
    setSortDirection(column === sortKey && sortDirection === "asc" ? "desc" : "asc");
    setSortKey(column);
  }

  const fetchAnonOverview = useCallback(async () => {
    const req = ++anonRequestRef.current;
    try {
      const overview = await getAdminAnonymousOverview();
      if (req !== anonRequestRef.current) return;
      if (overview && typeof overview === "object" && overview.last7d && overview.last24h) {
        setAnonOverview(overview);
        setAnonError(false);
      } else {
        setAnonOverview(null);
        setAnonError(true);
      }
    } catch {
      if (req === anonRequestRef.current) {
        setAnonOverview(null);
        setAnonError(true);
      }
    }
  }, []);

  const fetchAgents = useCallback(async () => {
    const req = ++agentsRequestRef.current;
    setError(null);
    try {
      const all = await listAdminAgents();
      if (req === agentsRequestRef.current) setAgents(all);
    } catch (err) {
      if (req === agentsRequestRef.current) {
        setError(err instanceof Error ? err.message : "Failed to load agents.");
      }
    } finally {
      if (req === agentsRequestRef.current) setLoading(false);
    }
  }, []);

  const refreshAll = useCallback(() => {
    void fetchAgents();
    void fetchAnonOverview();
  }, [fetchAgents, fetchAnonOverview]);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  const metrics = useMemo(() => {
    const nowMs = Date.now();
    const dayAgo = nowMs - 86_400_000;
    const weekAgo = nowMs - 7 * 86_400_000;
    let active = 0;
    let archived = 0;
    let created24h = 0;
    let created7d = 0;
    let played7d = 0;
    let pendingModeration = 0;
    for (const a of agents) {
      if (a.archivedAt) archived += 1;
      else active += 1;
      const createdMs = Date.parse(a.createdAt);
      if (Number.isFinite(createdMs)) {
        if (createdMs >= dayAgo) created24h += 1;
        if (createdMs >= weekAgo) created7d += 1;
      }
      const gameMs = a.lastGameAt ? Date.parse(a.lastGameAt) : Number.NaN;
      if (Number.isFinite(gameMs) && gameMs >= weekAgo) played7d += 1;
      if (a.moderationStatus === "pending") pendingModeration += 1;
    }
    return { active, archived, created24h, created7d, played7d, pendingModeration };
  }, [agents]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const nowMs = Date.now();
    const cutoffMs = activityFilter === "all" ? null : nowMs - WINDOW_MS[activityFilter];

    return agents.filter((a) => {
      if (ownerFilter && a.ownerPublicId !== ownerFilter && a.userId !== ownerFilter) {
        return false;
      }
      if (statusFilter === "active" && a.archivedAt) return false;
      if (statusFilter === "archived" && !a.archivedAt) return false;
      if (statusFilter === "moderation_pending" && a.moderationStatus !== "pending") return false;
      if (statusFilter === "public_only" && !a.publicProfileAvailable) return false;
      if (archetypeFilter && a.personaKey !== archetypeFilter) return false;
      if (kpiDrilldown === "created_7d") {
        const createdMs = Date.parse(a.createdAt);
        if (!Number.isFinite(createdMs) || createdMs < nowMs - WINDOW_MS["7d"]) return false;
      } else if (kpiDrilldown === "played_7d") {
        const gameMs = a.lastGameAt ? Date.parse(a.lastGameAt) : Number.NaN;
        if (!Number.isFinite(gameMs) || gameMs < nowMs - WINDOW_MS["7d"]) return false;
      } else if (cutoffMs !== null) {
        const ts = Date.parse(agentActivityTimestamp(a));
        if (!Number.isFinite(ts) || ts < cutoffMs) return false;
      }
      if (!q) return true;
      return (
        a.name.toLowerCase().includes(q) ||
        (a.personaKey?.toLowerCase().includes(q) ?? false) ||
        (getPersonaInfo(a.personaKey)?.name.toLowerCase().includes(q) ?? false) ||
        (a.ownerWallet?.toLowerCase().includes(q) ?? false) ||
        (a.ownerDisplayName?.toLowerCase().includes(q) ?? false) ||
        (a.ownerHandle?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [agents, search, ownerFilter, statusFilter, archetypeFilter, activityFilter, kpiDrilldown]);

  const sorted = useMemo(() => {
    return [...filtered].sort((a, b) => {
      const aValue = agentSortValue(a, sortKey);
      const bValue = agentSortValue(b, sortKey);
      if (aValue === null || bValue === null) {
        return aValue === null ? (bValue === null ? 0 : 1) : -1;
      }
      return (
        compareSortValues(aValue, bValue) * (sortDirection === "asc" ? 1 : -1) ||
        a.id.localeCompare(b.id)
      );
    });
  }, [filtered, sortKey, sortDirection]);

  const hasActiveFilters = Boolean(
    search.trim() ||
      ownerFilter ||
      statusFilter !== "all" ||
      archetypeFilter ||
      activityFilter !== "all" ||
      kpiDrilldown !== "none",
  );

  function clearFilters() {
    setSearch("");
    setOwnerFilter("");
    setStatusFilter("all");
    setArchetypeFilter("");
    setActivityFilter("all");
    setKpiDrilldown("none");
  }

  return (
    <section className="space-y-6">
      <AdminPageHeader
        eyebrow="People · Agents"
        title="Agents"
        description="Inspect character profiles, recent gameplay activity, moderation readiness, and owner inference."
        actions={
          <>
            <Link href="/admin/users" className={opsButtonClass}>
              Users directory
            </Link>
            <button type="button" className={opsButtonClass} onClick={refreshAll}>
              Refresh
            </button>
          </>
        }
      />

      {loading ? (
        <AdminKpiStripSkeleton />
      ) : (
        <AdminKpiStrip>
          <AdminKpiCard
            label="Total agents"
            value={agents.length}
            sub={`${metrics.active.toLocaleString()} active · ${metrics.archived.toLocaleString()} archived`}
            tone="indigo"
          />
          <AdminKpiCard
            label="Created recently"
            value={metrics.created7d}
            sub={`+${metrics.created24h.toLocaleString()} in 24h · 7d window`}
            tone="emerald"
            active={kpiDrilldown === "created_7d"}
            onClick={() => {
              const next = kpiDrilldown === "created_7d" ? "none" : "created_7d";
              setKpiDrilldown(next);
              setActivityFilter("all");
              if (next === "created_7d") {
                setSortKey("created");
                setSortDirection("desc");
              }
            }}
          />
          <AdminKpiCard
            label="Played (7d)"
            value={metrics.played7d}
            sub="Agents with recent games"
            active={kpiDrilldown === "played_7d"}
            onClick={() => {
              const next = kpiDrilldown === "played_7d" ? "none" : "played_7d";
              setKpiDrilldown(next);
              setActivityFilter("all");
              if (next === "played_7d") {
                setSortKey("activity");
                setSortDirection("desc");
              }
            }}
          />
          <AdminKpiCard
            label="Pending moderation"
            value={metrics.pendingModeration}
            sub="Click to filter pending"
            tone={metrics.pendingModeration > 0 ? "amber" : "default"}
            active={statusFilter === "moderation_pending"}
            onClick={() =>
              setStatusFilter(
                statusFilter === "moderation_pending" ? "all" : "moderation_pending",
              )
            }
          />
          <AdminKpiCard
            label="Anon previews (7d)"
            value={
              anonError || anonOverview?.source === "cloud_unavailable"
                ? "Unavailable"
                : (anonOverview?.last7d?.text_requests ?? "—")
            }
            sub={
              anonError || anonOverview?.source === "cloud_unavailable"
                ? "Could not refresh — open Inference"
                : anonOverview?.last7d
                  ? `${anonOverview.last7d.visitors.toLocaleString()} visitors · ${anonOverview.last24h?.text_requests ?? 0} in 24h${anonOverview.truncated ? " · sampled" : ""}`
                  : "Anonymous character creation"
            }
            tone={anonError || anonOverview?.source === "cloud_unavailable" ? "rose" : "amber"}
            href="/admin/inference#anonymous"
          />
        </AdminKpiStrip>
      )}

      <AdminFilterBar
        hasActiveFilters={hasActiveFilters}
        onClearFilters={clearFilters}
        resultSummary={
          <div className="flex flex-wrap items-center gap-2">
            <span>
              Showing <strong className="text-white/80">{sorted.length.toLocaleString()}</strong> of{" "}
              {agents.length.toLocaleString()} agents
            </span>
            {ownerFilter && (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-indigo-400/35 bg-indigo-500/15 px-2 py-0.5 text-xs text-indigo-200">
                Owner: <code className="font-mono">{ownerFilter.slice(0, 12)}</code>
                <button
                  type="button"
                  onClick={() => setOwnerFilter("")}
                  aria-label="Clear owner filter"
                  className="ml-0.5 hover:text-white"
                >
                  ×
                </button>
              </span>
            )}
          </div>
        }
      >
        <input
          type="text"
          aria-label="Search agents"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search agent, archetype, or owner…"
          className={`${opsControlClass} min-w-0 flex-1 basis-56`}
        />

        <select
          aria-label="Filter agents by status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as AgentStatusFilter)}
          className={opsControlClass}
        >
          <option value="all">All statuses</option>
          <option value="active">Active only</option>
          <option value="archived">Archived</option>
          <option value="moderation_pending">Pending moderation</option>
          <option value="public_only">Public profile live</option>
        </select>

        <select
          aria-label="Filter agents by archetype"
          value={archetypeFilter}
          onChange={(e) => setArchetypeFilter(e.target.value)}
          className={opsControlClass}
        >
          <option value="">All archetypes</option>
          {PERSONAS.map((persona) => (
            <option key={persona.key} value={persona.key}>
              {persona.name}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter agents by recent activity"
          value={activityFilter}
          onChange={(e) => {
            setKpiDrilldown("none");
            setActivityFilter(e.target.value as ActivityWindowFilter);
          }}
          className={opsControlClass}
        >
          <option value="all">Any activity</option>
          <option value="24h">Active in 24h</option>
          <option value="7d">Active in 7d</option>
          <option value="30d">Active in 30d</option>
        </select>

        <button
          type="button"
          onClick={() => {
            setSortKey("activity");
            setSortDirection("desc");
          }}
          className={`${opsButtonClass} ${
            sortKey === "activity" ? "border-indigo-400/50 bg-indigo-500/15 text-indigo-200" : ""
          }`}
        >
          Recent activity
        </button>
      </AdminFilterBar>

      {error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-400/35 bg-rose-950/25 px-4 py-3 text-sm text-rose-200"
        >
          <span>{error}</span>
          <button type="button" className={opsButtonClass} onClick={() => void fetchAgents()}>
            Retry
          </button>
        </div>
      )}

      {loading ? (
        <AdminTableSkeleton rows={6} cols={8} />
      ) : sorted.length === 0 ? (
        <div className={`${opsPanelClass} p-10 text-center text-sm text-white/45`}>
          {hasActiveFilters ? "No agents match your current filters." : "No agents created yet."}
        </div>
      ) : (
        <div className={`${opsPanelClass} overflow-x-auto`}>
          <table className="w-full text-left text-sm">
            <thead className="border-b border-white/10 bg-white/[0.02]">
              <tr>
                {(
                  [
                    ["name", "Agent", "left"],
                    ["archetype", "Archetype", "left"],
                    ["owner", "Owner", "left"],
                  ] as const
                ).map(([key, label, align]) => (
                  <SortableColumnHeader
                    key={key}
                    column={key}
                    label={label}
                    sortKey={sortKey}
                    direction={sortDirection}
                    onSort={handleSort}
                    align={align}
                  />
                ))}
                <th scope="col" className="px-4 py-3 text-left text-xs font-medium text-white/40">
                  Status
                </th>
                {(
                  [
                    ["games", "Games", "center"],
                    ["wins", "Wins", "center"],
                    ["winRate", "Win %", "center"],
                    ["activity", "Last activity", "right"],
                    ["created", "Created", "right"],
                  ] as const
                ).map(([key, label, align]) => (
                  <SortableColumnHeader
                    key={key}
                    column={key}
                    label={label}
                    sortKey={sortKey}
                    direction={sortDirection}
                    onSort={handleSort}
                    align={align}
                  />
                ))}
                <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-white/40">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((agent) => (
                <AgentRow
                  key={agent.id}
                  agent={agent}
                  onDetails={() => setSelectedAgent(agent)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {selectedAgent && (
        <AgentDetailModal agent={selectedAgent} onClose={() => setSelectedAgent(null)} />
      )}
    </section>
  );
}
