"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { HouseWakeNotice } from "@/components/cold-start/house-cold-start";
import {
  ApiError,
  apiFetch,
  getAdminAnonymousOverview,
  listAdminUsers,
  type AdminAnonymousOverview,
  type AdminUser,
  type AuthenticatedPublicIdentity,
} from "@/lib/api";
import { formatRoleName } from "@/lib/role-display";
import { getAdminAccountBilling, type UserBillingSummary } from "@/lib/billing-api";
import { usePermissions } from "@/hooks/use-permissions";
import { TypedConfirmationDialog } from "@/components/confirm-action-dialog";
import { AccountRoleEditor } from "./account-role-editor";
import { AdminAccountBillingSection } from "./admin-account-billing-section";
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
  formatCompactUsd,
  opsButtonClass,
  opsControlClass,
  opsPanelClass,
} from "./admin-ops-primitives";
import type { HouseParticipation } from "@influence/engine/house-participation";

const inputStyle = "min-h-11 w-full rounded-lg border border-white/25 bg-black/30 px-3 text-white focus-visible:outline-2 focus-visible:outline-indigo-300";
const panelStyle = "rounded-xl border border-white/10 bg-white/[0.025] p-5";
const buttonStyle = "influence-button-secondary min-h-11 rounded-lg px-4";
const dateLabel = (value: string) => new Date(value).toLocaleDateString(undefined, { dateStyle: "medium" });
const dateTimeLabel = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const surfaceLabel = (surface: string) => ({
  signup_gate: "Signup gate",
  onboarding: "Onboarding",
  profile_edit: "Profile edit",
}[surface] ?? surface);
const accountPath = (publicId: string) => `/api/admin/accounts/${encodeURIComponent(publicId)}`;
const message = (error: unknown) => error instanceof Error ? error.message : "The request could not be completed.";
const providerLabel = (provider: string) => ({ clerk: "Clerk", privy: "Privy", farcaster: "Farcaster" }[provider] ?? provider);
const BAN_REASON_PRESETS = [
  "Offensive handle or character content",
  "Hate speech or racial slurs",
  "Outside-game collusion or abuse",
  "Harassment or spam",
];

function identityOnboardingBadge(input: {
  handle: string | null;
  deletedAt: string | null;
  bannedAt?: string | null;
  publicIdentityOnboarding?: AuthenticatedPublicIdentity["publicIdentityOnboarding"] | null;
}): string | null {
  if (input.deletedAt || input.bannedAt) return null;
  if (!input.publicIdentityOnboarding || input.publicIdentityOnboarding.state === "complete") return null;
  return input.handle ? "Default profile" : "Onboarding incomplete";
}

function updateRoles(roles: string[], name: string, assigned: boolean) {
  return assigned ? [...new Set([...roles, name])] : roles.filter(role => role !== name);
}

function JoinedDate({ value }: { value: string }) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return <span>Join date unavailable</span>;
  return <time dateTime={date.toISOString()}>Joined {dateLabel(value)}</time>;
}

type IdentityBanRow = {
  id: string;
  kind: "clerk" | "privy" | "farcaster";
  value: string;
  reason: string;
  createdAt: string;
  linkedUserPublicId: string | null;
};

type IdentityModerationEventRow = {
  id: string;
  surface: "signup_gate" | "onboarding" | "profile_edit";
  outcome: "rejected" | "unavailable";
  attemptedDisplayName: string | null;
  attemptedHandle: string | null;
  flaggedCategories: string[];
  maxCategoryScore: number | null;
  failureReason: string | null;
  createdAt: string;
  userPublicId?: string | null;
  currentDisplayName?: string | null;
  currentHandle?: string | null;
  userBannedAt?: string | null;
};

type UserSortKey = "name" | "agents" | "games" | "inference" | "activity" | "created";
type UserStatusFilter = "all" | "active" | "onboarding" | "banned" | "closed" | "service";
type ActivityWindowFilter = "all" | "24h" | "7d" | "30d";

const USER_WINDOW_MS: Record<Exclude<ActivityWindowFilter, "all">, number> = {
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
};

function userActivityTimestamp(user: AdminUser): string {
  return user.lastActivityAt ?? user.lastInferenceAt ?? user.lastGameAt ?? user.createdAt;
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return -Infinity;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : -Infinity;
}

function userSortValue(user: AdminUser, key: UserSortKey): string | number {
  switch (key) {
    case "name":
      return (user.displayName || user.handle || user.publicId).toLowerCase();
    case "agents":
      return user.agentCount ?? 0;
    case "games":
      return user.gamesPlayed ?? 0;
    case "inference":
      return user.inferenceSpendMicrousd30d ?? 0;
    case "activity":
      return parseTimestampMs(userActivityTimestamp(user));
    case "created":
      return parseTimestampMs(user.createdAt);
  }
}

export function UserDirectory() {
  const router = useRouter();
  const { roles } = usePermissions();
  const operator = roles.includes("admin") || roles.includes("sysop");
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [anonOverview, setAnonOverview] = useState<AdminAnonymousOverview | null>(null);
  const [anonError, setAnonError] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [email, setEmail] = useState("");
  const [lookupError, setLookupError] = useState("");
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<UserStatusFilter>("all");
  const [roleFilter, setRoleFilter] = useState("");
  const [activityFilter, setActivityFilter] = useState<ActivityWindowFilter>("all");
  const [sortKey, setSortKey] = useState<UserSortKey>("created");
  const [sortDirection, setSortDirection] = useState<SortDirection>("desc");
  const [editingRolesFor, setEditingRolesFor] = useState<string | null>(null);
  const [openTool, setOpenTool] = useState<"lookup" | "ban" | null>(null);
  const [secondaryTab, setSecondaryTab] = useState<"bans" | "modlog">("bans");
  const [identityBans, setIdentityBans] = useState<IdentityBanRow[] | null>(null);
  const [identityBansNextOffset, setIdentityBansNextOffset] = useState<number | null>(null);
  const [identityBansOffset, setIdentityBansOffset] = useState(0);
  const [identityBansQuery, setIdentityBansQuery] = useState("");
  const [identityBansError, setIdentityBansError] = useState("");
  const identityBansFilterRef = useRef({ offset: 0, query: "" });
  const identityBansRequest = useRef(0);
  const identityBansAbort = useRef<AbortController | null>(null);
  const [modEvents, setModEvents] = useState<IdentityModerationEventRow[] | null>(null);
  const [modEventsNextOffset, setModEventsNextOffset] = useState<number | null>(null);
  const [modEventsOffset, setModEventsOffset] = useState(0);
  const [modEventsOutcome, setModEventsOutcome] = useState<"" | "rejected" | "unavailable">("");
  const [modEventsError, setModEventsError] = useState("");
  const modEventsFilterRef = useRef<{ offset: number; outcome: "" | "rejected" | "unavailable" }>({ offset: 0, outcome: "" });
  const modEventsRequest = useRef(0);
  const modEventsAbort = useRef<AbortController | null>(null);
  const [banProvider, setBanProvider] = useState<"clerk" | "privy" | "farcaster">("clerk");
  const [banSubject, setBanSubject] = useState("");
  const [banReason, setBanReason] = useState("");
  const [banError, setBanError] = useState("");
  const [banStatus, setBanStatus] = useState("");
  const [banBusy, setBanBusy] = useState(false);
  const usersRequestRef = useRef(0);
  const anonRequestRef = useRef(0);

  function handleSort(column: UserSortKey) {
    setSortDirection(column === sortKey && sortDirection === "desc" ? "asc" : "desc");
    setSortKey(column);
  }

  function changeIdentityBansQuery(nextQuery: string) {
    identityBansFilterRef.current = { offset: 0, query: nextQuery };
    setIdentityBansQuery(nextQuery);
    setIdentityBansOffset(0);
  }

  function changeIdentityBansOffset(nextOffset: number) {
    identityBansFilterRef.current = { ...identityBansFilterRef.current, offset: nextOffset };
    setIdentityBansOffset(nextOffset);
  }

  const loadIdentityBans = useCallback(async (
    nextOffset = identityBansFilterRef.current.offset,
    nextQuery = identityBansFilterRef.current.query,
  ) => {
    if (!operator) return;
    identityBansAbort.current?.abort();
    const controller = new AbortController();
    identityBansAbort.current = controller;
    const sequence = ++identityBansRequest.current;
    setIdentityBansError("");
    try {
      const params = new URLSearchParams({ offset: String(nextOffset) });
      if (nextQuery.trim()) params.set("q", nextQuery.trim());
      const response = await apiFetch<{ items: IdentityBanRow[]; nextOffset: number | null }>(
        `/api/admin/bans/identities?${params.toString()}`,
        { signal: controller.signal },
      );
      if (sequence !== identityBansRequest.current || controller.signal.aborted) return;
      setIdentityBans(response.items);
      setIdentityBansNextOffset(response.nextOffset);
    } catch (error) {
      if (sequence !== identityBansRequest.current || controller.signal.aborted) return;
      setIdentityBansError(message(error));
    }
  }, [operator]);

  const reloadAnonOverview = useCallback(async () => {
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

  const reloadUsers = useCallback(async () => {
    const req = ++usersRequestRef.current;
    setLoadError("");
    try {
      const rows = await listAdminUsers();
      if (req === usersRequestRef.current) setUsers(rows);
    } catch (error) {
      if (req === usersRequestRef.current) setLoadError(message(error));
    }
  }, []);

  const refreshDirectory = useCallback(() => {
    void reloadUsers();
    void reloadAnonOverview();
  }, [reloadUsers, reloadAnonOverview]);

  useEffect(() => {
    refreshDirectory();
    const usersReq = usersRequestRef;
    const anonReq = anonRequestRef;
    return () => {
      usersReq.current += 1;
      anonReq.current += 1;
    };
  }, [refreshDirectory]);

  function changeModEventsOutcome(nextOutcome: "" | "rejected" | "unavailable") {
    modEventsFilterRef.current = { offset: 0, outcome: nextOutcome };
    setModEventsOutcome(nextOutcome);
    setModEventsOffset(0);
  }

  function changeModEventsOffset(nextOffset: number) {
    modEventsFilterRef.current = { ...modEventsFilterRef.current, offset: nextOffset };
    setModEventsOffset(nextOffset);
  }

  const loadModEvents = useCallback(async (
    nextOffset = modEventsFilterRef.current.offset,
    nextOutcome = modEventsFilterRef.current.outcome,
  ) => {
    if (!operator) return;
    modEventsAbort.current?.abort();
    const controller = new AbortController();
    modEventsAbort.current = controller;
    const sequence = ++modEventsRequest.current;
    setModEventsError("");
    try {
      const params = new URLSearchParams({ offset: String(nextOffset) });
      if (nextOutcome) params.set("outcome", nextOutcome);
      const response = await apiFetch<{ items: IdentityModerationEventRow[]; nextOffset: number | null }>(
        `/api/admin/identity-moderation-events?${params.toString()}`,
        { signal: controller.signal },
      );
      if (sequence !== modEventsRequest.current || controller.signal.aborted) return;
      setModEvents(response.items);
      setModEventsNextOffset(response.nextOffset);
    } catch (error) {
      if (sequence !== modEventsRequest.current || controller.signal.aborted) return;
      setModEventsError(message(error));
    }
  }, [operator]);

  useEffect(() => {
    if (!operator) return;
    void loadIdentityBans(identityBansOffset, identityBansQuery);
    return () => { identityBansAbort.current?.abort(); };
  }, [operator, identityBansOffset, identityBansQuery, loadIdentityBans]);

  useEffect(() => {
    if (!operator) return;
    void loadModEvents(modEventsOffset, modEventsOutcome);
    return () => { modEventsAbort.current?.abort(); };
  }, [operator, modEventsOffset, modEventsOutcome, loadModEvents]);

  async function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setLookupError("");
    try {
      const { publicId } = await apiFetch<{ publicId: string }>("/api/admin/accounts/lookup", {
        method: "POST", body: JSON.stringify({ email }),
      });
      router.push(`/admin/users/${publicId}`);
    } catch (error) { setLookupError(message(error)); }
    finally { setBusy(false); setEmail(""); }
  }

  async function submitIdentityBan(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!banSubject.trim() || !banReason.trim()) return;
    setBanBusy(true);
    setBanError("");
    setBanStatus("");
    try {
      const result = await apiFetch<{
        value: string;
        accountBanned: boolean;
        archivedAgentCount: number;
        linkedUserPublicId: string | null;
      }>("/api/admin/bans/identities", {
        method: "POST",
        body: JSON.stringify({ provider: banProvider, subject: banSubject.trim(), reason: banReason.trim() }),
      });
      setBanSubject("");
      setBanReason("");
      setBanStatus(
        result.accountBanned
          ? `Banned ${result.value}, closed active sessions, and archived ${result.archivedAgentCount} agent(s).`
          : `Banned ${result.value}. Future sign-ins and signups for this ID are blocked.`,
      );
      await Promise.all([
        loadIdentityBans(),
        reloadUsers(),
      ]);
    } catch (error) {
      setBanError(message(error));
    } finally {
      setBanBusy(false);
    }
  }

  async function revokeBan(id: string) {
    setBanBusy(true);
    setBanError("");
    setBanStatus("");
    try {
      await apiFetch(`/api/admin/bans/identities/${encodeURIComponent(id)}`, { method: "DELETE" });
      setBanStatus("Identity ban revoked.");
      await loadIdentityBans();
    } catch (error) {
      setBanError(message(error));
    } finally {
      setBanBusy(false);
    }
  }

  const availableRoles = useMemo(() => {
    const set = new Set<string>();
    for (const u of users ?? []) {
      for (const r of u.roles) set.add(r);
    }
    return [...set].sort();
  }, [users]);

  const metrics = useMemo(() => {
    const list = users ?? [];
    const nowMs = Date.now();
    const dayAgo = nowMs - 86_400_000;
    const weekAgo = nowMs - 7 * 86_400_000;
    let humans = 0;
    let joined24h = 0;
    let joined7d = 0;
    let active24h = 0;
    let active7d = 0;
    let onboarding = 0;
    let banned = 0;
    let closed = 0;

    for (const user of list) {
      const isHuman = !user.isServiceAccount && !user.isSynthetic;
      if (isHuman) {
        humans += 1;
        const createdMs = Date.parse(user.createdAt);
        if (Number.isFinite(createdMs)) {
          if (createdMs >= dayAgo) joined24h += 1;
          if (createdMs >= weekAgo) joined7d += 1;
        }
      }
      const actMs = Date.parse(userActivityTimestamp(user));
      if (Number.isFinite(actMs)) {
        if (actMs >= dayAgo) active24h += 1;
        if (actMs >= weekAgo) active7d += 1;
      }
      if (identityOnboardingBadge(user)) onboarding += 1;
      if (user.bannedAt) banned += 1;
      if (user.deletedAt) closed += 1;
    }
    return { humans, joined24h, joined7d, active24h, active7d, onboarding, banned, closed };
  }, [users]);

  const visible = useMemo(() => {
    if (!users) return null;
    const query = search.trim().toLowerCase();
    const nowMs = Date.now();
    const cutoffMs = activityFilter === "all" ? null : nowMs - USER_WINDOW_MS[activityFilter];

    return users
      .filter((user) => {
        if (statusFilter === "active" && (user.bannedAt || user.deletedAt || user.isServiceAccount)) return false;
        if (statusFilter === "onboarding" && !identityOnboardingBadge(user)) return false;
        if (statusFilter === "banned" && !user.bannedAt) return false;
        if (statusFilter === "closed" && !user.deletedAt) return false;
        if (statusFilter === "service" && !user.isServiceAccount && !user.isSynthetic) return false;
        if (roleFilter && !user.roles.includes(roleFilter)) return false;
        if (cutoffMs !== null) {
          const ts = Date.parse(userActivityTimestamp(user));
          if (!Number.isFinite(ts) || ts < cutoffMs) return false;
        }
        if (!query) return true;
        return [user.displayName, user.handle, user.publicId, user.walletAddress].some((value) =>
          value?.toLowerCase().includes(query),
        );
      })
      .sort((a, b) => {
        const cmp = compareSortValues(userSortValue(a, sortKey), userSortValue(b, sortKey));
        return cmp * (sortDirection === "asc" ? 1 : -1) || a.publicId.localeCompare(b.publicId);
      });
  }, [users, search, statusFilter, roleFilter, activityFilter, sortKey, sortDirection]);

  const hasActiveFilters = Boolean(
    search.trim() || statusFilter !== "all" || roleFilter || activityFilter !== "all",
  );

  function clearFilters() {
    setSearch("");
    setStatusFilter("all");
    setRoleFilter("");
    setActivityFilter("all");
  }

  return (
    <div className="space-y-6">
      <AdminPageHeader
        eyebrow="People · Users"
        title="Users"
        description="Browse accounts, recent signups and activity, agent ownership, inference spend, and access controls."
        actions={
          <>
            {operator && (
              <>
                <button
                  type="button"
                  className={`${opsButtonClass} ${openTool === "lookup" ? "border-indigo-400/50 bg-indigo-500/15 text-indigo-200" : ""}`}
                  onClick={() => setOpenTool(openTool === "lookup" ? null : "lookup")}
                >
                  Find by email
                </button>
                <button
                  type="button"
                  className={`${opsButtonClass} ${openTool === "ban" ? "border-rose-400/50 bg-rose-500/15 text-rose-200" : ""}`}
                  onClick={() => setOpenTool(openTool === "ban" ? null : "ban")}
                >
                  Ban provider ID
                </button>
              </>
            )}
            <Link href="/admin/agents" className={opsButtonClass}>
              Agents
            </Link>
            <button type="button" className={opsButtonClass} onClick={refreshDirectory}>
              Refresh
            </button>
          </>
        }
      />

      {!users && !loadError && <AdminKpiStripSkeleton />}
      {users && (
        <AdminKpiStrip>
          <AdminKpiCard
            label="Human accounts"
            value={metrics.humans}
            sub={`+${metrics.joined24h} in 24h · +${metrics.joined7d} in 7d`}
            tone="indigo"
          />
          <AdminKpiCard
            label="Active (7d)"
            value={metrics.active7d}
            sub={`${metrics.active24h} active in last 24h`}
            tone="emerald"
            active={activityFilter === "7d"}
            onClick={() => {
              setActivityFilter(activityFilter === "7d" ? "all" : "7d");
              setSortKey("activity");
              setSortDirection("desc");
            }}
          />
          <AdminKpiCard
            label="Onboarding pending"
            value={metrics.onboarding}
            sub="Default or incomplete profile"
            tone={metrics.onboarding > 0 ? "amber" : "default"}
            active={statusFilter === "onboarding"}
            onClick={() => setStatusFilter(statusFilter === "onboarding" ? "all" : "onboarding")}
          />
          <AdminKpiCard
            label="Banned / Closed"
            value={metrics.banned}
            sub={`${metrics.closed} closed accounts`}
            tone={metrics.banned > 0 ? "rose" : "default"}
            active={statusFilter === "banned"}
            onClick={() => setStatusFilter(statusFilter === "banned" ? "all" : "banned")}
          />
          <AdminKpiCard
            label="Anon visitors (7d)"
            value={
              anonError || anonOverview?.source === "cloud_unavailable"
                ? "Unavailable"
                : (anonOverview?.last7d?.visitors ?? "—")
            }
            sub={
              anonError || anonOverview?.source === "cloud_unavailable"
                ? "Could not refresh — open Inference"
                : anonOverview?.last7d
                  ? `${anonOverview.last7d.text_requests} previews · ${anonOverview.last24h?.visitors ?? 0} in 24h${anonOverview.truncated ? " · sampled" : ""}`
                  : "View anonymous pool"
            }
            tone={anonError || anonOverview?.source === "cloud_unavailable" ? "rose" : "amber"}
            href="/admin/inference#anonymous"
          />
        </AdminKpiStrip>
      )}

      {operator && openTool === "lookup" && (
        <form className={panelStyle} onSubmit={lookup} data-analytics-private>
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="account-email" className="block font-medium">Find account by email</label>
            <button type="button" onClick={() => setOpenTool(null)} className="text-xs text-white/50 hover:text-white">
              Close
            </button>
          </div>
          <div className="mt-3 flex flex-wrap gap-3">
            <input
              id="account-email"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="player@example.com"
              required
              maxLength={320}
              autoComplete="off"
              className={`${opsControlClass} max-w-md flex-1`}
            />
            <button disabled={busy} className="influence-button-primary min-h-10 rounded-lg px-4 text-sm">
              {busy ? "Looking up…" : "Find user"}
            </button>
          </div>
          {lookupError && <p role="alert" className="mt-3 text-sm text-rose-300">{lookupError}</p>}
        </form>
      )}

      {operator && openTool === "ban" && (
        <form className="rounded-xl border border-rose-400/25 bg-rose-950/15 p-5" onSubmit={submitIdentityBan}>
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-medium text-rose-100">Ban by Clerk / provider ID</h2>
            <button type="button" onClick={() => setOpenTool(null)} className="text-xs text-white/50 hover:text-white">
              Close
            </button>
          </div>
          <p className="mt-1 text-xs text-white/65">
            Blocks sign-in and new signups at The House API layer, revokes sessions/MCP tokens, and archives linked agents.
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-[8rem_minmax(0,1fr)]">
            <select
              aria-label="Provider"
              value={banProvider}
              onChange={(event) => setBanProvider(event.target.value as "clerk" | "privy" | "farcaster")}
              className={opsControlClass}
            >
              <option value="clerk">Clerk</option>
              <option value="privy">Privy</option>
              <option value="farcaster">Farcaster</option>
            </select>
            <input
              aria-label="Provider user ID"
              placeholder="e.g. user_3NBJ..."
              value={banSubject}
              onChange={(event) => setBanSubject(event.target.value)}
              required
              maxLength={255}
              autoComplete="off"
              className={opsControlClass}
            />
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {BAN_REASON_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setBanReason(preset)}
                className="rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1 text-xs text-white/80 hover:bg-white/10"
              >
                {preset}
              </button>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap gap-3">
            <input
              aria-label="Ban reason"
              placeholder="Reason (required)"
              value={banReason}
              onChange={(event) => setBanReason(event.target.value)}
              required
              maxLength={500}
              className={`${opsControlClass} flex-1`}
            />
            <button
              disabled={banBusy || !banSubject.trim() || !banReason.trim()}
              className="influence-button-danger min-h-10 rounded-lg px-4 text-sm disabled:opacity-40"
            >
              {banBusy ? "Banning…" : "Ban ID"}
            </button>
          </div>
          {banError && <p role="alert" className="mt-3 text-sm text-rose-300">{banError}</p>}
          {banStatus && <p role="status" className="mt-3 text-sm text-emerald-300">{banStatus}</p>}
        </form>
      )}

      <AdminFilterBar
        hasActiveFilters={hasActiveFilters}
        onClearFilters={clearFilters}
        resultSummary={
          visible ? (
            <span>
              Showing <strong className="text-white/80">{visible.length.toLocaleString()}</strong> of{" "}
              {(users?.length ?? 0).toLocaleString()} accounts
            </span>
          ) : null
        }
      >
        <input
          id="directory-search"
          aria-label="Filter by name, handle, or ID"
          placeholder="Search name, @handle, or ID…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className={`${opsControlClass} min-w-0 flex-1 basis-56`}
        />

        <select
          aria-label="Filter users by status"
          value={statusFilter}
          onChange={(event) => setStatusFilter(event.target.value as UserStatusFilter)}
          className={opsControlClass}
        >
          <option value="all">All statuses</option>
          <option value="active">Active humans</option>
          <option value="onboarding">Onboarding incomplete</option>
          <option value="banned">Banned</option>
          <option value="closed">Closed</option>
          <option value="service">Service / Synthetic</option>
        </select>

        <select
          aria-label="Filter users by role"
          value={roleFilter}
          onChange={(event) => setRoleFilter(event.target.value)}
          className={opsControlClass}
        >
          <option value="">All roles</option>
          {availableRoles.map((role) => (
            <option key={role} value={role}>
              {formatRoleName(role)}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter users by recent activity"
          value={activityFilter}
          onChange={(event) => setActivityFilter(event.target.value as ActivityWindowFilter)}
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

      {loadError ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-400/35 bg-rose-950/25 px-4 py-3 text-sm text-rose-200">
          <span>{loadError}</span>
          <button type="button" className={opsButtonClass} onClick={() => void reloadUsers()}>
            Retry
          </button>
        </div>
      ) : !visible ? (
        <AdminTableSkeleton rows={6} cols={7} />
      ) : !visible.length ? (
        <div className={`${opsPanelClass} p-10 text-center text-sm text-white/45`}>
          No users match the current filters.
        </div>
      ) : (
        <section aria-label="Account directory" className={`${opsPanelClass} overflow-x-auto`}>
          <table className="w-full text-left text-sm">
            <thead className="border-b border-white/10 bg-white/[0.02]">
              <tr>
                <SortableColumnHeader
                  column="name"
                  label="User"
                  sortKey={sortKey}
                  direction={sortDirection}
                  onSort={handleSort}
                  defaultDirection="desc"
                />
                <th scope="col" className="px-4 py-3 text-xs font-medium text-white/40">
                  Status &amp; Roles
                </th>
                <SortableColumnHeader
                  column="agents"
                  label="Agents"
                  sortKey={sortKey}
                  direction={sortDirection}
                  onSort={handleSort}
                  align="right"
                  defaultDirection="desc"
                />
                <SortableColumnHeader
                  column="games"
                  label="Games"
                  sortKey={sortKey}
                  direction={sortDirection}
                  onSort={handleSort}
                  align="right"
                  defaultDirection="desc"
                />
                <SortableColumnHeader
                  column="inference"
                  label="Inference (30d)"
                  sortKey={sortKey}
                  direction={sortDirection}
                  onSort={handleSort}
                  align="right"
                  defaultDirection="desc"
                />
                <SortableColumnHeader
                  column="activity"
                  label="Last activity"
                  sortKey={sortKey}
                  direction={sortDirection}
                  onSort={handleSort}
                  align="right"
                  defaultDirection="desc"
                />
                <SortableColumnHeader
                  column="created"
                  label="Joined"
                  sortKey={sortKey}
                  direction={sortDirection}
                  onSort={handleSort}
                  align="right"
                  defaultDirection="desc"
                />
                <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-white/40">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {visible.map((user) => {
                const name = user.displayName || user.handle || user.publicId;
                const expanded = editingRolesFor === user.publicId;
                const onboardingBadge = identityOnboardingBadge(user);
                const agentCount = user.agentCount ?? 0;
                const gamesPlayed = user.gamesPlayed ?? 0;
                const gamesWon = user.gamesWon ?? 0;
                const infReq = user.inferenceRequests30d ?? 0;
                const infSpend = user.inferenceSpendMicrousd30d ?? 0;

                return (
                  <Fragment key={user.publicId}>
                    <tr className="transition-colors hover:bg-white/[0.025]">
                      <td className="min-w-52 px-4 py-3">
                        <div className="min-w-0 break-words">
                          {operator ? (
                            <Link className="font-medium text-indigo-300 hover:text-indigo-200 hover:underline" href={`/admin/users/${user.publicId}`}>
                              {name}
                            </Link>
                          ) : (
                            <span className="font-medium text-white">{name}</span>
                          )}
                          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-white/45">
                            {user.handle && <span>@{user.handle}</span>}
                            <code className="font-mono text-[11px] text-white/30">
                              {user.publicId.slice(0, 8)}
                            </code>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {user.bannedAt ? (
                            <AdminStatusPill tone="rose">Banned</AdminStatusPill>
                          ) : user.deletedAt ? (
                            <AdminStatusPill tone="muted">Closed</AdminStatusPill>
                          ) : user.isServiceAccount ? (
                            <AdminStatusPill tone="muted">Service</AdminStatusPill>
                          ) : user.isSynthetic ? (
                            <AdminStatusPill tone="muted">Synthetic</AdminStatusPill>
                          ) : (
                            <AdminStatusPill tone="emerald">Active</AdminStatusPill>
                          )}
                          {onboardingBadge && (
                            <AdminStatusPill tone="amber">{onboardingBadge}</AdminStatusPill>
                          )}
                          {user.inferencePaused && (
                            <AdminStatusPill tone="rose">Inf paused</AdminStatusPill>
                          )}
                          {user.roles.map((role) => (
                            <AdminStatusPill key={role} tone="indigo">
                              {formatRoleName(role)}
                            </AdminStatusPill>
                          ))}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums">
                        {agentCount > 0 ? (
                          <Link
                            href={`/admin/agents?owner=${encodeURIComponent(user.publicId)}`}
                            className="font-medium text-indigo-300 hover:text-indigo-200 hover:underline"
                          >
                            {agentCount.toLocaleString()}
                          </Link>
                        ) : (
                          <span className="text-white/35">0</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums text-white/70">
                        {gamesPlayed > 0 ? (
                          <span>
                            {gamesPlayed.toLocaleString()}
                            <span className="ml-1 text-xs text-white/40">({gamesWon}W)</span>
                          </span>
                        ) : (
                          <span className="text-white/35">0</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums">
                        {operator ? (
                          <Link
                            href={`/admin/inference?userId=${encodeURIComponent(user.id)}`}
                            className="inline-flex flex-col items-end hover:underline"
                          >
                            <span className={infSpend > 0 ? "font-medium text-white" : "text-white/45"}>
                              {infSpend > 0 ? formatCompactUsd(infSpend) : "$0.00"}
                            </span>
                            {infReq > 0 && (
                              <span className="text-[11px] text-white/45">{infReq} req</span>
                            )}
                          </Link>
                        ) : (
                          <span className="text-white/45">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right text-xs">
                        <RelativeTime value={userActivityTimestamp(user)} />
                      </td>
                      <td className="px-4 py-3 text-right text-xs tabular-nums text-white/50 whitespace-nowrap">
                        {dateLabel(user.createdAt)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {operator && (
                            <Link
                              href={`/admin/users/${user.publicId}`}
                              className="rounded-md px-2 py-1.5 text-xs text-white/65 transition-colors hover:bg-white/5 hover:text-white"
                            >
                              View
                            </Link>
                          )}
                          {user.canManageRoles && (
                            <button
                              type="button"
                              aria-expanded={expanded}
                              aria-label={`Manage roles for ${name}`}
                              className="min-h-9 rounded-lg border border-white/15 bg-white/[0.04] px-2.5 text-xs font-medium text-white/80 transition-colors hover:bg-white/10 hover:text-white"
                              onClick={() => setEditingRolesFor(expanded ? null : user.publicId)}
                            >
                              Roles
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                    {expanded && user.canManageRoles && (
                      <tr className="bg-white/[0.02]">
                        <td colSpan={8} className="px-6 py-4">
                          <div className="border-l border-indigo-400/40 pl-4 sm:max-w-md">
                            <AccountRoleEditor
                              publicId={user.publicId}
                              accountName={name}
                              assigned={user.roles}
                              onChange={(role, assigned) => {
                                setUsers(
                                  (current) =>
                                    current?.map((candidate) =>
                                      candidate.publicId === user.publicId
                                        ? { ...candidate, roles: updateRoles(candidate.roles, role, assigned) }
                                        : candidate,
                                    ) ?? null,
                                );
                                void reloadUsers();
                              }}
                            />
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </section>
      )}

      {operator && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 border-b border-white/10 pb-2">
            <button
              type="button"
              onClick={() => setSecondaryTab("bans")}
              className={`rounded-lg px-3.5 py-2 text-sm font-medium transition-colors ${
                secondaryTab === "bans"
                  ? "bg-white/10 text-white"
                  : "text-white/50 hover:bg-white/5 hover:text-white"
              }`}
            >
              Active banned IDs
              {identityBans ? ` (${identityBans.length}${identityBansNextOffset != null ? "+" : ""})` : ""}
            </button>
            <button
              type="button"
              onClick={() => setSecondaryTab("modlog")}
              className={`rounded-lg px-3.5 py-2 text-sm font-medium transition-colors ${
                secondaryTab === "modlog"
                  ? "bg-white/10 text-white"
                  : "text-white/50 hover:bg-white/5 hover:text-white"
              }`}
            >
              Name moderation log
              {modEvents ? ` (${modEvents.length}${modEventsNextOffset != null ? "+" : ""})` : ""}
            </button>
          </div>

          {secondaryTab === "bans" && (
            <section aria-label="Active identity bans" className={panelStyle}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-medium">
                  Active banned IDs{identityBans ? ` (${identityBans.length}${identityBansNextOffset != null ? "+" : ""})` : ""}
                </h2>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    aria-label="Search banned provider IDs"
                    placeholder="Find banned ID…"
                    value={identityBansQuery}
                    onChange={(event) => changeIdentityBansQuery(event.target.value)}
                    className="min-h-9 rounded-lg border border-white/20 bg-black/30 px-3 text-xs text-white"
                  />
                  {identityBansError && (
                    <button type="button" onClick={() => void loadIdentityBans()} className="influence-button-secondary min-h-9 rounded-lg px-3 text-xs">
                      Try again
                    </button>
                  )}
                </div>
              </div>
              {identityBansError && (
                <p role="alert" className="mt-3 rounded-lg border border-red-400/35 bg-red-950/25 px-3 py-2 text-sm text-red-200">
                  Could not refresh active identity bans: {identityBansError}
                </p>
              )}
              {identityBans === null && !identityBansError && (
                <div className="mt-3 space-y-2" aria-busy="true" aria-label="Loading active identity bans">
                  <HouseWakeNotice active variant="bar" subject="active identity bans" />
                </div>
              )}
              {identityBans && identityBans.length === 0 && !identityBansError && (
                <p className="mt-3 text-sm text-white/60">
                  {identityBansQuery.trim() ? "No banned IDs match this filter." : "No active identity bans."}
                </p>
              )}
              {identityBans && identityBans.length > 0 && (
                <ul className="mt-3 divide-y divide-white/10">
                  {identityBans.map((ban) => (
                    <li key={ban.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                      <div className="min-w-0 space-y-0.5">
                        <p className="font-mono text-white">
                          <span className="mr-2 rounded bg-red-500/20 px-1.5 py-0.5 font-sans text-xs text-red-200">{providerLabel(ban.kind)}</span>
                          {ban.value}
                        </p>
                        <p className="text-xs text-white/65">
                          {ban.reason} · Banned {dateLabel(ban.createdAt)}
                          {ban.linkedUserPublicId && <> · <Link className="influence-link" href={`/admin/users/${ban.linkedUserPublicId}`}>View account</Link></>}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={banBusy}
                        onClick={() => void revokeBan(ban.id)}
                        className="influence-button-secondary min-h-9 rounded-lg px-3 text-xs"
                      >
                        Revoke ID ban
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {(identityBansOffset > 0 || identityBansNextOffset != null) && (
                <div className="mt-3 flex gap-2">
                  <button
                    type="button"
                    disabled={banBusy || identityBansOffset === 0}
                    onClick={() => changeIdentityBansOffset(Math.max(0, identityBansOffset - 50))}
                    className="influence-button-secondary min-h-9 rounded-lg px-3 text-xs disabled:opacity-40"
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={banBusy || identityBansNextOffset == null}
                    onClick={() => { if (identityBansNextOffset != null) changeIdentityBansOffset(identityBansNextOffset); }}
                    className="influence-button-secondary min-h-9 rounded-lg px-3 text-xs disabled:opacity-40"
                  >
                    Next
                  </button>
                </div>
              )}
            </section>
          )}

          {secondaryTab === "modlog" && (
            <section aria-label="Name moderation log" className={panelStyle}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-medium">
                    Name moderation log{modEvents ? ` (${modEvents.length}${modEventsNextOffset != null ? "+" : ""})` : ""}
                  </h2>
                  <p className="mt-0.5 text-xs text-white/60">
                    Read-only audit of blocked display names, handles, and moderation endpoint outages.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Filter moderation log by outcome"
                    value={modEventsOutcome}
                    onChange={(event) => {
                      const value = event.target.value;
                      changeModEventsOutcome(value === "rejected" || value === "unavailable" ? value : "");
                    }}
                    className="min-h-9 rounded-lg border border-white/20 bg-neutral-950 px-3 text-xs text-white"
                  >
                    <option value="">All events</option>
                    <option value="rejected">Blocked names</option>
                    <option value="unavailable">Outages</option>
                  </select>
                  {modEventsError && (
                    <button type="button" onClick={() => void loadModEvents()} className="influence-button-secondary min-h-9 rounded-lg px-3 text-xs">
                      Try again
                    </button>
                  )}
                </div>
              </div>
              {modEventsError && (
                <p role="alert" className="mt-3 rounded-lg border border-red-400/35 bg-red-950/25 px-3 py-2 text-sm text-red-200">
                  Could not refresh name moderation log: {modEventsError}
                </p>
              )}
              {modEvents === null && !modEventsError && (
                <div className="mt-3 space-y-2" aria-busy="true" aria-label="Loading name moderation log">
                  <HouseWakeNotice active variant="bar" subject="name moderation log" />
                </div>
              )}
              {modEvents && modEvents.length === 0 && !modEventsError && (
                <p className="mt-3 text-sm text-white/60">
                  {modEventsOutcome ? "No moderation events match this filter." : "No blocked name attempts or outages recorded yet."}
                </p>
              )}
              {modEvents && modEvents.length > 0 && (
                <ul className="mt-3 divide-y divide-white/10">
                  {modEvents.map((event) => (
                    <li key={event.id} className="flex flex-wrap items-start justify-between gap-3 py-3 text-sm">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={event.outcome === "rejected"
                            ? "rounded bg-red-500/20 px-1.5 py-0.5 text-xs font-medium text-red-200"
                            : "rounded bg-amber-500/20 px-1.5 py-0.5 text-xs font-medium text-amber-200"}>
                            {event.outcome === "rejected" ? "Blocked" : "Unavailable"}
                          </span>
                          <span className="rounded bg-white/10 px-1.5 py-0.5 text-xs text-white/80">
                            {surfaceLabel(event.surface)}
                          </span>
                          {event.attemptedDisplayName && (
                            <span className="break-words font-medium text-white">{event.attemptedDisplayName}</span>
                          )}
                          {event.attemptedHandle && (
                            <code className="break-all font-mono text-xs text-red-200">@{event.attemptedHandle}</code>
                          )}
                          {event.userBannedAt && (
                            <span className="rounded bg-red-500/20 px-1.5 py-0.5 text-xs text-red-200">Banned</span>
                          )}
                        </div>
                        <p className="text-xs text-white/65">
                          {dateTimeLabel(event.createdAt)}
                          {event.flaggedCategories.length > 0 && <> · Categories: {event.flaggedCategories.join(", ")}</>}
                          {event.maxCategoryScore !== null && <> ({Math.round(event.maxCategoryScore * 100)}%)</>}
                          {event.failureReason && <> · Reason: {event.failureReason}</>}
                          {event.userPublicId && (
                            <>
                              {" · "}
                              <Link className="influence-link" href={`/admin/users/${event.userPublicId}`}>
                                View account{event.currentHandle ? ` (@${event.currentHandle})` : ""}
                              </Link>
                            </>
                          )}
                        </p>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {(modEventsOffset > 0 || modEventsNextOffset != null) && (
                <div className="mt-3 flex gap-2">
                  <button
                    type="button"
                    disabled={modEventsOffset === 0}
                    onClick={() => changeModEventsOffset(Math.max(0, modEventsOffset - 50))}
                    className="influence-button-secondary min-h-9 rounded-lg px-3 text-xs disabled:opacity-40"
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={modEventsNextOffset == null}
                    onClick={() => { if (modEventsNextOffset != null) changeModEventsOffset(modEventsNextOffset); }}
                    className="influence-button-secondary min-h-9 rounded-lg px-3 text-xs disabled:opacity-40"
                  >
                    Next
                  </button>
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  );
}

type Account = {
  userId?: string;
  publicId: string; name: string | null; handle: string | null; createdAt: string; deletedAt: string | null;
  bannedAt: string | null; banReason: string | null;
  roles: string[]; providers: string[];
  identities?: { provider: string; subject: string; retiredAt: string | null }[];
  agents: { id: string; name: string; personaKey?: string | null; gamesPlayed?: number; gamesWon?: number; archivedAt: string | null }[];
  identityModerationEvents?: IdentityModerationEventRow[];
  publicIdentityOnboarding?: AuthenticatedPublicIdentity["publicIdentityOnboarding"] | null;
  canDelete: boolean; canManageRoles: boolean; canEditPublicIdentity?: boolean; canBan?: boolean; canUnban?: boolean; confirmationName: string;
};
type Games = { items: HouseParticipation[]; nextCursor: string | null };

export function UserAccountPanel({ publicId }: { publicId: string }) {
  const [account, setAccount] = useState<Account | null>(null);
  const [games, setGames] = useState<Games | null>(null);
  const [error, setError] = useState("");
  const [gamesError, setGamesError] = useState("");
  const [gamesBusy, setGamesBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [banReason, setBanReason] = useState("");
  const [banConfirmOpen, setBanConfirmOpen] = useState(false);
  const [banBusy, setBanBusy] = useState(false);
  const [banError, setBanError] = useState("");
  const [banNotice, setBanNotice] = useState("");
  const [editDisplayName, setEditDisplayName] = useState("");
  const [editHandle, setEditHandle] = useState("");
  const [identityDirty, setIdentityDirty] = useState(false);
  const [identityBusy, setIdentityBusy] = useState(false);
  const [identityError, setIdentityError] = useState("");
  const [identitySuggestion, setIdentitySuggestion] = useState<string | null>(null);
  const [identityNotice, setIdentityNotice] = useState("");
  const [billingSummary, setBillingSummary] = useState<UserBillingSummary | null>(null);
  const [billingLoading, setBillingLoading] = useState(false);
  const [billingError, setBillingError] = useState("");
  const billingRequestSeqRef = useRef(0);
  const path = accountPath(publicId);

  const loadBilling = useCallback(async (userId: string, signal?: AbortSignal) => {
    const reqSeq = ++billingRequestSeqRef.current;
    setBillingLoading(true);
    setBillingError("");
    try {
      const next = await getAdminAccountBilling(userId, signal);
      if (!signal?.aborted && reqSeq === billingRequestSeqRef.current) {
        setBillingSummary(next);
      }
    } catch (failure) {
      if (!signal?.aborted && reqSeq === billingRequestSeqRef.current) {
        setBillingError(message(failure));
      }
    } finally {
      if (!signal?.aborted && reqSeq === billingRequestSeqRef.current) {
        setBillingLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const userId = account?.userId;
    setBillingSummary(null);
    setBillingError("");
    if (!userId) return;
    const controller = new AbortController();
    void loadBilling(userId, controller.signal);
    return () => controller.abort();
  }, [account?.userId, loadBilling]);

  const syncAccountFields = useCallback((fresh: Account, resetInputs: boolean) => {
    setAccount(fresh);
    if (resetInputs) {
      setEditDisplayName(fresh.name ?? "");
      setEditHandle(fresh.handle ?? "");
      setIdentityDirty(false);
    }
  }, []);

  const reloadAccount = useCallback(async (resetInputs = true) => {
    const fresh = await apiFetch<Account>(path);
    syncAccountFields(fresh, resetInputs);
  }, [path, syncAccountFields]);

  useEffect(() => {
    const controller = new AbortController();
    void apiFetch<Account>(path, { signal: controller.signal }).then(fresh => {
      if (!controller.signal.aborted) syncAccountFields(fresh, true);
    }, failure => {
      if (!controller.signal.aborted) setError(message(failure));
    });
    void apiFetch<Games>(`${path}/games`, { signal: controller.signal }).then(setGames, failure => {
      if (!controller.signal.aborted) setGamesError(message(failure));
    });
    return () => controller.abort();
  }, [path, syncAccountFields]);

  async function loadMore() {
    if (!games?.nextCursor || gamesBusy) return;
    setGamesBusy(true);
    setGamesError("");
    try {
      const page = await apiFetch<Games>(`${path}/games?cursor=${encodeURIComponent(games.nextCursor)}`);
      setGames({ items: [...games.items, ...page.items], nextCursor: page.nextCursor });
    } catch (failure) { setGamesError(message(failure)); }
    finally { setGamesBusy(false); }
  }

  if (error) return <p role="alert">{error} <Link className="influence-link" href="/admin/users">Back to users</Link></p>;
  if (!account) return <p role="status">Loading account…</p>;
  const title = account.name ?? account.handle ?? "Unnamed account";
  const accountOnboardingBadge = identityOnboardingBadge(account);

  async function savePublicIdentity(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editDisplayName.trim() || !editHandle.trim() || identityBusy) return;
    setIdentityBusy(true);
    setIdentityError("");
    setIdentitySuggestion(null);
    setIdentityNotice("");
    try {
      const updated = await apiFetch<{ displayName: string; handle: string }>(`${path}/public-identity`, {
        method: "PATCH",
        body: JSON.stringify({ displayName: editDisplayName.trim(), handle: editHandle.trim() }),
      });
      setIdentityNotice(`Updated public identity to ${updated.displayName} (@${updated.handle}).`);
      await reloadAccount(true);
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === "HANDLE_TAKEN" && typeof failure.payload?.suggestion === "string") {
        setIdentitySuggestion(failure.payload.suggestion);
      }
      setIdentityError(message(failure));
    } finally {
      setIdentityBusy(false);
    }
  }

  async function remove(confirmation: string) {
    const result = await apiFetch<{ deletedAt: string }>(`${path}/deletion`, {
      method: "POST", body: JSON.stringify({ confirmation }),
    });
    setAccount(current => current && { ...current, deletedAt: result.deletedAt, canDelete: false, canBan: false, canUnban: false, canManageRoles: false, providers: [], roles: [], handle: null, name: null });
    setConfirm(false);
    if (account?.userId) await loadBilling(account.userId);
  }

  async function banAccount() {
    if (!banReason.trim() || banBusy) return;
    setBanBusy(true);
    setBanError("");
    setBanNotice("");
    try {
      const result = await apiFetch<{
        bannedAt: string;
        banReason: string;
        archivedAgentCount: number;
        bannedIdentitiesCount: number;
        cancelledSubscriptionsCount?: number;
        cancelledWaitingGamesCount?: number;
      }>(`${path}/ban`, {
        method: "POST",
        body: JSON.stringify({ reason: banReason.trim() }),
      });
      setBanConfirmOpen(false);
      setBanReason("");
      const extraParts = [
        result.cancelledSubscriptionsCount
          ? `queued Stripe cancellation for ${result.cancelledSubscriptionsCount} subscription(s)`
          : null,
        result.cancelledWaitingGamesCount
          ? `canceled ${result.cancelledWaitingGamesCount} waiting custom lobby(s)`
          : null,
      ].filter(Boolean);
      setBanNotice(
        `Account banned. Blocked ${result.bannedIdentitiesCount} identity record(s), archived ${result.archivedAgentCount} agent(s)${extraParts.length > 0 ? `, and ${extraParts.join(", ")}` : ""}.`,
      );
      await reloadAccount();
      if (account?.userId) await loadBilling(account.userId);
    } catch (failure) {
      setBanError(message(failure));
    } finally {
      setBanBusy(false);
    }
  }

  async function unbanAccount() {
    if (banBusy) return;
    setBanBusy(true);
    setBanError("");
    setBanNotice("");
    try {
      await apiFetch(`${path}/unban`, { method: "POST", body: JSON.stringify({}) });
      setBanNotice("Account unbanned and credit wallet unpaused (purchased credits preserved). Archived agents and rejected revisions remain hidden unless explicitly restored.");
      await reloadAccount();
      if (account?.userId) await loadBilling(account.userId);
    } catch (failure) {
      setBanError(message(failure));
    } finally {
      setBanBusy(false);
    }
  }

  return <div className="space-y-6">
    <header className="flex flex-wrap items-start justify-between gap-4 border-b border-white/10 pb-5">
      <div>
        <Link className="influence-link text-sm" href="/admin/users">← Back to users</Link>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <h1 className="break-words text-3xl font-semibold">{title}</h1>
          {account.bannedAt && <span className="rounded-md border border-red-400/40 bg-red-500/20 px-2.5 py-1 text-xs font-semibold text-red-200">BANNED</span>}
          {accountOnboardingBadge && <span className="rounded-md border border-amber-400/35 bg-amber-500/15 px-2.5 py-1 text-xs font-medium text-amber-200">{accountOnboardingBadge}</span>}
        </div>
        <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm text-white/70">
          {account.handle && <span>@{account.handle}</span>}
          <span>{account.deletedAt ? "Closed" : account.bannedAt ? `Banned on ${dateLabel(account.bannedAt)}` : "Active"}</span>
          <JoinedDate value={account.createdAt} />
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {account.userId && (
          <Link href={`/admin/inference?userId=${encodeURIComponent(account.userId)}`} className={opsButtonClass}>
            Inference &amp; allowances
          </Link>
        )}
        <Link href={`/admin/agents?owner=${encodeURIComponent(account.publicId)}`} className={opsButtonClass}>
          Filter agents ({account.agents.length})
        </Link>
      </div>
      {account.bannedAt && account.banReason && (
        <p role="status" className="mt-3 w-full rounded-lg border border-red-400/35 bg-red-950/30 px-4 py-3 text-sm text-red-200">
          <strong>Ban reason:</strong> {account.banReason}
        </p>
      )}
    </header>
    {banNotice && <p role="status" className="rounded-lg border border-emerald-400/35 bg-emerald-950/25 px-4 py-3 text-sm text-emerald-200">{banNotice}</p>}
    {banError && <p role="alert" className="rounded-lg border border-red-400/40 bg-red-950/30 px-4 py-3 text-sm text-red-200">{banError}</p>}
    <div className="grid gap-4 sm:grid-cols-2">
      <section aria-labelledby="account-roles" className={panelStyle}>
        <h2 id="account-roles" className="text-lg font-medium">Roles</h2>
        <p className="mt-2 text-white/70">{account.roles.map(formatRoleName).join(", ") || "No roles assigned"}</p>
        {account.canManageRoles && <div className="mt-4">
          <AccountRoleEditor key={publicId} publicId={publicId} accountName={title} assigned={account.roles}
            onChange={(role, assigned) => setAccount(current => current?.publicId === publicId
              ? { ...current, roles: updateRoles(current.roles, role, assigned) } : current)} />
        </div>}
      </section>
      <section className={panelStyle}>
        <h2 className="text-lg font-medium">Sign-in providers</h2>
        {account.identities && account.identities.length > 0 ? (
          <ul className="mt-2 space-y-2 text-sm text-white/75">
            {account.identities.map(identity => (
              <li key={`${identity.provider}:${identity.subject}`} className="flex flex-wrap items-center gap-2 break-all">
                <span className="rounded bg-white/10 px-2 py-0.5 text-xs font-medium text-white">{providerLabel(identity.provider)}</span>
                <code className="font-mono text-xs text-white/85">{identity.subject}</code>
                {identity.retiredAt && <span className="text-xs text-white/50">(Retired)</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-white/70">{account.providers.map(providerLabel).join(", ") || "No active sign-in providers"}</p>
        )}
      </section>
    </div>
    {account.userId && (
      <AdminAccountBillingSection
        key={account.userId}
        userId={account.userId}
        summary={billingSummary}
        loading={billingLoading}
        error={billingError}
        canGrant={!account.deletedAt}
        onRefresh={async () => {
          if (account.userId) await loadBilling(account.userId);
        }}
      />
    )}
    <section className={panelStyle}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-medium">Agents ({account.agents.length})</h2>
        {account.agents.length > 0 && (
          <Link href={`/admin/agents?owner=${encodeURIComponent(account.publicId)}`} className="influence-link text-xs">
            Open in Agents directory →
          </Link>
        )}
      </div>
      {account.agents.length ? (
        <ul className="mt-2 divide-y divide-white/10">
          {account.agents.map((agent) => (
            <li key={agent.id} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <Link href={`/agents/${encodeURIComponent(agent.id)}`} className="influence-link break-words font-medium">
                  {agent.name}
                </Link>
                {agent.archivedAt && <AdminStatusPill tone="muted">Archived</AdminStatusPill>}
              </div>
              <div className="flex items-center gap-3 text-xs text-white/60 tabular-nums">
                {typeof agent.gamesPlayed === "number" && (
                  <span>
                    {agent.gamesPlayed} games{typeof agent.gamesWon === "number" ? ` · ${agent.gamesWon}W` : ""}
                  </span>
                )}
                <Link
                  href={`/admin/agents?search=${encodeURIComponent(agent.name)}`}
                  className="text-indigo-300 hover:underline"
                >
                  Admin view
                </Link>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-white/70">No agents.</p>
      )}
    </section>
    {account.canEditPublicIdentity && (
      <section aria-labelledby="account-public-identity" className={panelStyle}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 id="account-public-identity" className="text-lg font-medium">Change display name & handle</h2>
            <p className="mt-0.5 text-xs text-white/65">
              Replace an offensive or unwanted public name/handle without banning the account. Changing a handle updates public URLs immediately.
            </p>
          </div>
          <button
            type="button"
            disabled={identityBusy}
            onClick={() => {
              const shortId = account.publicId.replace(/-/g, "").slice(0, 8).toLowerCase();
              setEditDisplayName("House Guest");
              setEditHandle(`guest-${shortId}`);
              setIdentityDirty(true);
              setIdentityError("");
              setIdentitySuggestion(null);
            }}
            className="influence-button-secondary min-h-9 rounded-lg px-3 text-xs"
          >
            Suggest neutral name
          </button>
        </div>
        <form onSubmit={savePublicIdentity} className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="block text-xs text-white/70">Display name</span>
            <input
              type="text"
              disabled={identityBusy}
              value={editDisplayName}
              maxLength={50}
              onChange={event => {
                setEditDisplayName(event.target.value);
                setIdentityDirty(true);
                setIdentityError("");
              }}
              className={`${inputStyle} mt-1 text-sm`}
              placeholder="Player"
            />
          </label>
          <label className="block">
            <span className="block text-xs text-white/70">Handle</span>
            <div className="mt-1 flex min-h-11 items-center rounded-lg border border-white/25 bg-black/30 px-3">
              <span className="text-sm text-white/55" aria-hidden="true">@</span>
              <input
                type="text"
                disabled={identityBusy}
                value={editHandle}
                maxLength={30}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                onChange={event => {
                  setEditHandle(event.target.value);
                  setIdentityDirty(true);
                  setIdentityError("");
                  setIdentitySuggestion(null);
                }}
                className="min-w-0 flex-1 bg-transparent px-1 py-2 text-sm text-white outline-none"
                placeholder="player-handle"
              />
            </div>
          </label>
          <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
            <button
              type="submit"
              disabled={identityBusy || !identityDirty || !editDisplayName.trim() || !editHandle.trim()}
              className="influence-button-primary min-h-10 rounded-lg px-4 text-sm disabled:opacity-40"
            >
              {identityBusy ? "Saving…" : "Save name & handle"}
            </button>
            {identityNotice && <span role="status" className="text-sm text-emerald-300">{identityNotice}</span>}
          </div>
          {identityError && (
            <p role="alert" className="text-sm text-red-300 sm:col-span-2">
              {identityError}
              {identitySuggestion && (
                <>
                  {" "}
                  <button
                    type="button"
                    className="influence-link"
                    onClick={() => {
                      setEditHandle(identitySuggestion);
                      setIdentityDirty(true);
                      setIdentitySuggestion(null);
                    }}
                  >
                    Use @{identitySuggestion}
                  </button>
                </>
              )}
            </p>
          )}
        </form>
      </section>
    )}
    {account.identityModerationEvents && account.identityModerationEvents.length > 0 && (
      <section aria-labelledby="account-blocked-names" className={panelStyle}>
        <h2 id="account-blocked-names" className="text-lg font-medium">
          Blocked name attempts ({account.identityModerationEvents.length})
        </h2>
        <ul className="mt-3 divide-y divide-white/10">
          {account.identityModerationEvents.map(event => (
            <li key={event.id} className="space-y-1 py-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className={event.outcome === "rejected"
                  ? "rounded bg-red-500/20 px-1.5 py-0.5 text-xs font-medium text-red-200"
                  : "rounded bg-amber-500/20 px-1.5 py-0.5 text-xs font-medium text-amber-200"}>
                  {event.outcome === "rejected" ? "Blocked" : "Unavailable"}
                </span>
                <span className="rounded bg-white/10 px-1.5 py-0.5 text-xs text-white/80">
                  {surfaceLabel(event.surface)}
                </span>
                {event.attemptedDisplayName && <span className="font-medium text-white">{event.attemptedDisplayName}</span>}
                {event.attemptedHandle && <code className="font-mono text-xs text-red-200">@{event.attemptedHandle}</code>}
              </div>
              <p className="text-xs text-white/65">
                {dateTimeLabel(event.createdAt)}
                {event.flaggedCategories.length > 0 && <> · Categories: {event.flaggedCategories.join(", ")}</>}
                {event.maxCategoryScore !== null && <> ({Math.round(event.maxCategoryScore * 100)}%)</>}
                {event.failureReason && <> · Reason: {event.failureReason}</>}
              </p>
            </li>
          ))}
        </ul>
      </section>
    )}
    <section className={panelStyle}><h2 className="text-lg font-medium">Games</h2>
      {gamesError && <p role="alert" className="mt-2 text-red-300">{gamesError}</p>}
      {!games && !gamesError && <p role="status" className="mt-2">Loading games…</p>}
      {games && (games.items.length ? <ul className="mt-2 divide-y divide-white/10">
        {games.items.map(game => <li key={`${game.gameId}:${game.playerId}`} className="flex flex-wrap justify-between gap-2 py-3">
          <div className="min-w-0"><Link className="influence-link break-words" href={`/games/${game.gameSlug}`}>{game.gameTitle}</Link>
            <p className="break-words text-sm text-white/65">{game.agentName} · {game.gameKind === "influence" ? "Influence" : "Werewolf"}</p></div>
          <span className="text-sm text-white/65">{dateLabel(game.completedAt)}</span>
        </li>)}
      </ul> : <p className="mt-2 text-white/70">No completed games.</p>)}
      {games?.nextCursor && <button className={`${buttonStyle} mt-3`} disabled={gamesBusy} onClick={() => void loadMore()}>{gamesBusy ? "Loading…" : "Load more games"}</button>}
    </section>
    {account.canBan && <section className="rounded-xl border border-red-400/35 bg-red-950/15 p-5">
      <h2 className="text-lg font-medium text-red-100">Ban account</h2>
      <p className="mt-2 text-sm text-white/70">
        Permanently blocks sign-in for this account, its Clerk/provider IDs, and its verified email. Immediately revokes active sessions and MCP tokens, clears the handle, rejects pending reviews, and archives all agents.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {BAN_REASON_PRESETS.map(preset => (
          <button key={preset} type="button" onClick={() => setBanReason(preset)}
            className="rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1 text-xs text-white/80 hover:bg-white/10">
            {preset}
          </button>
        ))}
      </div>
      <div className="mt-3 space-y-3">
        <label htmlFor="account-ban-reason" className="block text-sm font-medium text-white/85">Ban reason (required)</label>
        <input id="account-ban-reason" value={banReason} onChange={event => setBanReason(event.target.value)}
          maxLength={500} placeholder="Explain why this account is being banned" className={inputStyle} />
        {!banConfirmOpen ? (
          <button type="button" disabled={banBusy || !banReason.trim()} onClick={() => setBanConfirmOpen(true)}
            className="influence-button-danger min-h-11 rounded-lg px-4 disabled:opacity-40">
            Ban account & remove agents
          </button>
        ) : (
          <div className="space-y-3 rounded-lg border border-red-400/40 bg-black/30 p-3">
            <div role="note" className="rounded-md border border-amber-400/40 bg-amber-500/15 px-3 py-2 text-xs text-amber-100 space-y-1">
              {(() => {
                const openStripeSub =
                  billingSummary?.subscription &&
                  billingSummary.subscription.status !== "canceled" &&
                  billingSummary.subscription.status !== "incomplete_expired"
                    ? billingSummary.subscription
                    : null;
                const hasCompPass = Boolean(billingSummary?.compPass);
                if (!billingSummary) {
                  return (
                    <p>
                      <strong>Billing preview unavailable:</strong> check their subscription status after ban if needed.
                    </p>
                  );
                }
                return (
                  <>
                    {hasCompPass && (
                      <p>
                        <strong>Complimentary Game Master Pass:</strong> banning immediately revokes their complimentary Pass benefits.
                      </p>
                    )}
                    {openStripeSub && (
                      <p>
                        <strong>
                          {billingSummary.entitlements.source === "stripe"
                            ? "Active Game Master Pass:"
                            : `Open subscription (${openStripeSub.status}):`}
                        </strong>{" "}
                        banning immediately revokes local Pass benefits and queues automatic Stripe subscription cancellation in the background.
                      </p>
                    )}
                  </>
                );
              })()}
              <p>
                Banning immediately revokes local benefits and queues automatic cancellation for any non-canceled Stripe subscription (retrying in the background until Stripe confirms), pauses this user&rsquo;s House Credits wallet (expiring monthly Pass credits while preserving purchased credits if later unbanned), cancels any unstarted waiting custom lobbies they host (refunding guests), and removes their seats from other waiting lobbies.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-sm text-red-200">Confirm permanent ban of {title}?</span>
              <button type="button" disabled={banBusy} onClick={() => void banAccount()}
                className="influence-button-danger min-h-10 rounded-lg px-4 text-sm">
                {banBusy ? "Banning…" : "Confirm ban"}
              </button>
              <button type="button" disabled={banBusy} onClick={() => setBanConfirmOpen(false)}
                className="influence-button-secondary min-h-10 rounded-lg px-3 text-sm">
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    </section>}
    {account.canUnban && <section className="rounded-xl border border-amber-300/30 bg-amber-950/15 p-5">
      <h2 className="text-lg font-medium">Unban account</h2>
      <p className="mt-2 text-sm text-white/70">Restores sign-in access, lifts identity bans linked to this account, and unpauses their credit wallet so purchased credits remain usable. Canceled subscriptions are not restarted automatically, and archived agents remain hidden unless recovered separately.</p>
      <button type="button" disabled={banBusy} onClick={() => void unbanAccount()}
        className={`${buttonStyle} mt-4`}>
        {banBusy ? "Unbanning…" : "Unban account"}
      </button>
    </section>}
    {account.canDelete && <section className="rounded-xl border border-red-300/25 p-5">
      <h2 className="text-lg font-medium">Delete account</h2>
      <p className="mt-2 text-sm text-white/70">Closes access and queues removal from connected sign-in providers. Recorded game participation is kept.</p>
      <button className="influence-button-danger mt-4 min-h-11 rounded-lg px-4" onClick={() => setConfirm(true)}>Delete account</button>
    </section>}
    {account.deletedAt && <p role="status">Account closed on {dateLabel(account.deletedAt)}.</p>}
    {confirm && <TypedConfirmationDialog title="Delete this account?" expected={account.confirmationName} confirmLabel="Delete account"
      onConfirm={remove} onClose={() => setConfirm(false)} />}
  </div>;
}
