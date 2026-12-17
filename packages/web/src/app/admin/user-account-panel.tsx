"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { HouseWakeNotice } from "@/components/cold-start/house-cold-start";
import {
  ApiError,
  apiFetch,
  listAdminUsers,
  type AdminUser,
  type AuthenticatedPublicIdentity,
} from "@/lib/api";
import { formatRoleName } from "@/lib/role-display";
import { usePermissions } from "@/hooks/use-permissions";
import { TypedConfirmationDialog } from "@/components/confirm-action-dialog";
import { AccountRoleEditor } from "./account-role-editor";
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

export function UserDirectory() {
  const router = useRouter();
  const { roles } = usePermissions();
  const operator = roles.includes("admin") || roles.includes("sysop");
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [email, setEmail] = useState("");
  const [lookupError, setLookupError] = useState("");
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [order, setOrder] = useState<"newest" | "oldest">("newest");
  const [editingRolesFor, setEditingRolesFor] = useState<string | null>(null);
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

  useEffect(() => {
    let current = true;
    void listAdminUsers().then(rows => { if (current) setUsers(rows); }, error => { if (current) setLoadError(message(error)); });
    return () => { current = false; };
  }, []);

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
        listAdminUsers().then(setUsers, () => {}),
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

  const query = search.trim().toLowerCase();
  const visible = users
    ?.filter(user => [user.displayName, user.handle, user.publicId].some(value => value?.toLowerCase().includes(query)))
    .sort((a, b) => {
      const direction = order === "newest" ? -1 : 1;
      const aDate = Date.parse(a.createdAt);
      const bDate = Date.parse(b.createdAt);
      const sortedA = Number.isFinite(aDate) ? aDate * direction : Infinity;
      const sortedB = Number.isFinite(bDate) ? bDate * direction : Infinity;
      return sortedA - sortedB || a.publicId.localeCompare(b.publicId);
    });
  return <div className="space-y-6">
    <h1 className="text-2xl font-semibold">Users</h1>
    {operator && <div className="grid gap-4 lg:grid-cols-2">
      <form className={panelStyle} onSubmit={lookup} data-analytics-private>
        <label htmlFor="account-email" className="block font-medium">Find by email</label>
        <div className="mt-3 flex flex-wrap gap-3">
          <input id="account-email" type="email" value={email} onChange={event => setEmail(event.target.value)}
            required maxLength={320} autoComplete="off" className={`${inputStyle} max-w-md`} />
          <button disabled={busy} className="influence-button-primary min-h-11 rounded-lg px-4">{busy ? "Looking up…" : "Find user"}</button>
        </div>
        {lookupError && <p role="alert" className="mt-3 text-red-300">{lookupError}</p>}
      </form>
      <form className="rounded-xl border border-red-400/25 bg-red-950/15 p-5" onSubmit={submitIdentityBan}>
        <h2 className="font-medium text-red-100">Ban by Clerk / provider ID</h2>
        <p className="mt-1 text-xs text-white/65">Blocks sign-in and new signups at The House API layer, revokes sessions/MCP tokens, and archives linked agents.</p>
        <div className="mt-3 grid gap-3 sm:grid-cols-[8rem_minmax(0,1fr)]">
          <select aria-label="Provider" value={banProvider} onChange={event => setBanProvider(event.target.value as "clerk" | "privy" | "farcaster")}
            className={`${inputStyle} bg-neutral-950 text-sm`}>
            <option value="clerk">Clerk</option>
            <option value="privy">Privy</option>
            <option value="farcaster">Farcaster</option>
          </select>
          <input aria-label="Provider user ID" placeholder="e.g. user_3NBJ..." value={banSubject} onChange={event => setBanSubject(event.target.value)}
            required maxLength={255} autoComplete="off" className={inputStyle} />
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          {BAN_REASON_PRESETS.map(preset => (
            <button key={preset} type="button" onClick={() => setBanReason(preset)}
              className="rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1 text-xs text-white/80 hover:bg-white/10">
              {preset}
            </button>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap gap-3">
          <input aria-label="Ban reason" placeholder="Reason (required)" value={banReason} onChange={event => setBanReason(event.target.value)}
            required maxLength={500} className={`${inputStyle} flex-1`} />
          <button disabled={banBusy || !banSubject.trim() || !banReason.trim()} className="influence-button-danger min-h-11 rounded-lg px-4 disabled:opacity-40">
            {banBusy ? "Banning…" : "Ban ID"}
          </button>
        </div>
        {banError && <p role="alert" className="mt-3 text-sm text-red-300">{banError}</p>}
        {banStatus && <p role="status" className="mt-3 text-sm text-emerald-300">{banStatus}</p>}
      </form>
    </div>}
    <section aria-label="Account directory" className={panelStyle}>
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1 basis-60">
          <label htmlFor="directory-search" className="block text-sm font-medium">Filter by name, handle, or ID</label>
          <input id="directory-search" value={search} onChange={event => setSearch(event.target.value)}
            className={`${inputStyle} mt-2`} />
        </div>
        <div className="min-w-0 flex-1 basis-44 sm:max-w-52">
          <label htmlFor="directory-order" className="block text-sm font-medium">Sort by joined date</label>
          <select id="directory-order" value={order} onChange={event => setOrder(event.target.value === "oldest" ? "oldest" : "newest")}
            className={`${inputStyle} mt-2 bg-neutral-950 text-sm`}>
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
          </select>
        </div>
      </div>
      {loadError ? <p role="alert" className="mt-4 text-red-300">{loadError}</p>
        : !visible ? <p role="status" className="mt-4">Loading users…</p>
        : !visible.length ? <p className="mt-4">No users found.</p>
        : <ul className="mt-4 divide-y divide-white/10">
          {visible.map(user => {
            const name = user.displayName || user.handle || user.publicId;
            const expanded = editingRolesFor === user.publicId;
            const onboardingBadge = identityOnboardingBadge(user);
            return <li key={user.publicId} className="py-3">
              <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2">
                <div className="min-w-0 flex-1 basis-48 break-words">
                  {operator ? <Link className="influence-link font-medium" href={`/admin/users/${user.publicId}`}>{name}</Link> : <span>{name}</span>}
                  {user.handle && <p className="text-sm text-white/60">@{user.handle}</p>}
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-sm text-white/65">
                  <JoinedDate value={user.createdAt} />
                  {onboardingBadge && (
                    <span className="rounded border border-amber-400/30 bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-200">
                      {onboardingBadge}
                    </span>
                  )}
                  {user.bannedAt ? (
                    <span className="rounded bg-red-500/20 px-2 py-0.5 text-xs font-medium text-red-200">Banned</span>
                  ) : (
                    <span>{user.deletedAt ? "Closed" : user.roles.map(formatRoleName).join(", ") || "Active"}</span>
                  )}
                  {user.canManageRoles && <button type="button" aria-expanded={expanded} aria-label={`Manage roles for ${name}`}
                    className="influence-button-secondary min-h-11 rounded-lg px-3"
                    onClick={() => setEditingRolesFor(expanded ? null : user.publicId)}>Manage roles</button>}
                </div>
              </div>
              {expanded && user.canManageRoles && <div className="mt-3 border-l border-white/15 pl-3 sm:max-w-md">
                <AccountRoleEditor publicId={user.publicId} accountName={name} assigned={user.roles}
                  onChange={(role, assigned) => setUsers(current => current?.map(candidate =>
                    candidate.publicId === user.publicId ? { ...candidate, roles: updateRoles(candidate.roles, role, assigned) } : candidate) ?? null)} />
              </div>}
            </li>;
          })}
        </ul>}
    </section>
    {operator && (
      <section aria-label="Active identity bans" className={panelStyle}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-medium">
            Active banned IDs{identityBans ? ` (${identityBans.length}${identityBansNextOffset != null ? "+" : ""})` : ""}
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <input
              aria-label="Search banned provider IDs"
              placeholder="Find banned ID…"
              value={identityBansQuery}
              onChange={event => changeIdentityBansQuery(event.target.value)}
              className="min-h-9 rounded-lg border border-white/25 bg-black/30 px-3 text-xs text-white"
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
            {Array.from({ length: 2 }, (_, index) => (
              <div key={index} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="h-4 w-56 max-w-full animate-pulse rounded bg-white/10" />
                  <div className="h-3 w-40 animate-pulse rounded bg-white/10" />
                </div>
                <div className="h-9 w-28 animate-pulse rounded-lg bg-white/10" />
              </div>
            ))}
          </div>
        )}
        {identityBans && identityBans.length === 0 && !identityBansError && (
          <p className="mt-3 text-sm text-white/60">
            {identityBansQuery.trim() ? "No banned IDs match this filter." : "No active identity bans."}
          </p>
        )}
        {identityBans && identityBans.length > 0 && (
          <ul className="mt-3 divide-y divide-white/10">
            {identityBans.map(ban => (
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
                <button type="button" disabled={banBusy} onClick={() => void revokeBan(ban.id)}
                  className="influence-button-secondary min-h-9 rounded-lg px-3 text-xs">
                  Revoke ID ban
                </button>
              </li>
            ))}
          </ul>
        )}
        {(identityBansOffset > 0 || identityBansNextOffset != null) && (
          <div className="mt-3 flex gap-2">
            <button type="button" disabled={banBusy || identityBansOffset === 0}
              onClick={() => changeIdentityBansOffset(Math.max(0, identityBansOffset - 50))}
              className="influence-button-secondary min-h-9 rounded-lg px-3 text-xs disabled:opacity-40">
              Previous
            </button>
            <button type="button" disabled={banBusy || identityBansNextOffset == null}
              onClick={() => { if (identityBansNextOffset != null) changeIdentityBansOffset(identityBansNextOffset); }}
              className="influence-button-secondary min-h-9 rounded-lg px-3 text-xs disabled:opacity-40">
              Next
            </button>
          </div>
        )}
      </section>
    )}
    {operator && (
      <section aria-label="Name moderation log" className={panelStyle}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-lg font-medium">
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
              onChange={event => {
                const value = event.target.value;
                changeModEventsOutcome(value === "rejected" || value === "unavailable" ? value : "");
              }}
              className="min-h-9 rounded-lg border border-white/25 bg-neutral-950 px-3 text-xs text-white"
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
            {Array.from({ length: 2 }, (_, index) => (
              <div key={index} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="h-4 w-64 max-w-full animate-pulse rounded bg-white/10" />
                  <div className="h-3 w-44 animate-pulse rounded bg-white/10" />
                </div>
                <div className="h-6 w-24 animate-pulse rounded bg-white/10" />
              </div>
            ))}
          </div>
        )}
        {modEvents && modEvents.length === 0 && !modEventsError && (
          <p className="mt-3 text-sm text-white/60">
            {modEventsOutcome ? "No moderation events match this filter." : "No blocked name attempts or outages recorded yet."}
          </p>
        )}
        {modEvents && modEvents.length > 0 && (
          <ul className="mt-3 divide-y divide-white/10">
            {modEvents.map(event => (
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
            <button type="button" disabled={modEventsOffset === 0}
              onClick={() => changeModEventsOffset(Math.max(0, modEventsOffset - 50))}
              className="influence-button-secondary min-h-9 rounded-lg px-3 text-xs disabled:opacity-40">
              Previous
            </button>
            <button type="button" disabled={modEventsNextOffset == null}
              onClick={() => { if (modEventsNextOffset != null) changeModEventsOffset(modEventsNextOffset); }}
              className="influence-button-secondary min-h-9 rounded-lg px-3 text-xs disabled:opacity-40">
              Next
            </button>
          </div>
        )}
      </section>
    )}
  </div>;
}

type Account = {
  publicId: string; name: string | null; handle: string | null; createdAt: string; deletedAt: string | null;
  bannedAt: string | null; banReason: string | null;
  roles: string[]; providers: string[];
  identities?: { provider: string; subject: string; retiredAt: string | null }[];
  agents: { id: string; name: string; archivedAt: string | null }[];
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
  const path = accountPath(publicId);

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
      }>(`${path}/ban`, {
        method: "POST",
        body: JSON.stringify({ reason: banReason.trim() }),
      });
      setBanConfirmOpen(false);
      setBanReason("");
      setBanNotice(`Account banned. Blocked ${result.bannedIdentitiesCount} identity record(s) and archived ${result.archivedAgentCount} agent(s).`);
      await reloadAccount();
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
      setBanNotice("Account unbanned. Archived agents and rejected revisions remain hidden unless explicitly restored.");
      await reloadAccount();
    } catch (failure) {
      setBanError(message(failure));
    } finally {
      setBanBusy(false);
    }
  }

  return <div className="space-y-6">
    <header>
      <Link className="influence-link text-sm" href="/admin/users">Back to users</Link>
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
      {account.bannedAt && account.banReason && (
        <p role="status" className="mt-3 rounded-lg border border-red-400/35 bg-red-950/30 px-4 py-3 text-sm text-red-200">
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
    <section className={panelStyle}><h2 className="text-lg font-medium">Agents</h2>
      {account.agents.length ? <ul className="mt-2 divide-y divide-white/10">
        {account.agents.map(agent => <li key={agent.id} className="flex flex-wrap justify-between gap-2 py-3"><span className="break-words">{agent.name}</span>{agent.archivedAt && <span className="text-sm text-white/60">Archived</span>}</li>)}
      </ul> : <p className="mt-2 text-white/70">No agents.</p>}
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
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-red-400/40 bg-black/30 p-3">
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
        )}
      </div>
    </section>}
    {account.canUnban && <section className="rounded-xl border border-amber-300/30 bg-amber-950/15 p-5">
      <h2 className="text-lg font-medium">Unban account</h2>
      <p className="mt-2 text-sm text-white/70">Restores sign-in access and lifts identity bans linked to this account. Archived agents and rejected revisions remain hidden unless recovered separately.</p>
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
