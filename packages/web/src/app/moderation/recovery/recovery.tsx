"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { HouseWakeNotice } from "@/components/cold-start/house-cold-start";
import { apiFetch } from "@/lib/api";

type ResolvedItem = { id: string; name: string; version: number; disposition: string; status: string; createdAt?: string };
type ArchivedItem = { id: string; name: string; version: number; archivedAt: string };
type Inventory = { resolved: ResolvedItem[]; archived: ArchivedItem[]; nextOffset: number | null };

const REOPEN_PRESETS = [
  "Re-reviewing decision after error",
  "New evidence or appeal",
  "Offensive content confirmed",
];

function formatDate(value?: string) {
  if (!value) return "";
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }) : "";
}

function RecoveryListSkeleton({ count, label }: { count: number; label: string }) {
  return (
    <div aria-label={label} aria-busy="true" className="space-y-2">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="rounded-xl border border-border-active p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="h-5 w-64 max-w-full animate-pulse rounded bg-white/10" />
              <div className="h-3.5 w-32 animate-pulse rounded bg-white/10" />
            </div>
            <div className="h-10 w-32 animate-pulse rounded-lg bg-white/10" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function Recovery() {
  const [data, setData] = useState<Inventory | null>(null);
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState("");
  const [dispositionFilter, setDispositionFilter] = useState<"all" | "rejected" | "allowed" | "superseded">("all");
  const [activeTarget, setActiveTarget] = useState<{ kind: "reopen" | "restore"; id: string; version: number; name: string } | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const pending = useRef(false);

  const retryLoad = useCallback(() => {
    setError(null);
    setReloadTick(tick => tick + 1);
  }, []);

  useEffect(() => {
    let active = true;
    apiFetch<Inventory>(`/api/moderation/recovery?offset=${offset}`)
      .then(result => { if (active) { setError(null); setData(result); } })
      .catch(cause => { if (active) setError(cause.message); });
    return () => { active = false; };
  }, [offset, reloadTick]);

  async function submitRecover() {
    if (!activeTarget || pending.current || !reason.trim()) return;
    pending.current = true; setBusy(true); setError(null); setReceipt(null);
    const { kind, id, version } = activeTarget;
    try {
      await apiFetch(`/api/moderation/${kind === "reopen" ? "reviews" : "profiles"}/${id}/${kind}`, {
        method: "POST",
        body: JSON.stringify({ ...(kind === "reopen" ? { actionId: crypto.randomUUID() } : {}), version, reason: reason.trim() }),
      });
      setActiveTarget(null);
      setReason("");
      setReceipt(kind === "reopen"
        ? "Review reopened. Open it in the moderation inbox to claim and decide."
        : "Archive removed. Moderation restrictions and queue enrollment are unchanged.");
      setData(await apiFetch<Inventory>(`/api/moderation/recovery?offset=${offset}`));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Recovery failed");
    } finally {
      pending.current = false; setBusy(false);
    }
  }

  const button = "influence-button-secondary min-h-10 rounded-lg px-3.5 text-sm disabled:opacity-40";
  const loading = data === null && !error;
  const query = search.trim().toLowerCase();
  const visibleResolved = data?.resolved.filter(item => {
    if (query && !item.name.toLowerCase().includes(query) && !item.id.toLowerCase().includes(query)) return false;
    if (dispositionFilter === "rejected") return item.disposition === "rejected";
    if (dispositionFilter === "allowed") return item.disposition === "allowed" && item.status !== "superseded";
    if (dispositionFilter === "superseded") return item.status === "superseded";
    return true;
  });
  const visibleArchived = data?.archived.filter(item => !query || item.name.toLowerCase().includes(query) || item.id.toLowerCase().includes(query));

  return (
    <main className="mx-auto max-w-5xl space-y-6 px-4 py-8 text-text-primary">
      <header>
        <Link href="/moderation" className="influence-link text-sm">← Moderation inbox</Link>
        <h1 className="mt-2 text-3xl font-semibold">Admin recovery</h1>
        <p className="mt-1 text-sm text-white/60">Newest items appear first. Click &ldquo;Reopen review&rdquo; or &ldquo;Restore archive&rdquo; on any row to enter a reason and confirm.</p>
      </header>

      {error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-400/40 bg-red-950/25 p-4 text-sm text-red-200">
          <span>{error}</span>
          {data === null && (
            <button type="button" className={button} onClick={retryLoad}>Try again</button>
          )}
        </div>
      )}
      {receipt && <p role="status" className="rounded-lg border border-emerald-400/35 bg-emerald-950/20 p-4 text-sm text-emerald-100">{receipt}</p>}
      {loading && <HouseWakeNotice active variant="bar" subject="admin recovery" />}

      <div className="flex flex-wrap gap-3">
        <input
          aria-label="Filter recovery items by name or review ID"
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Filter by character name or review ID…"
          className="min-h-10 flex-1 rounded-lg border border-border-active bg-surface-raised px-3 text-sm text-white"
        />
        <select
          aria-label="Filter closed reviews by status"
          value={dispositionFilter}
          onChange={e => setDispositionFilter(e.target.value as "all" | "rejected" | "allowed" | "superseded")}
          className={`${button} bg-neutral-950`}
        >
          <option value="all">All closed reviews</option>
          <option value="rejected">Removed (rejected)</option>
          <option value="allowed">Live (allowed)</option>
          <option value="superseded">Superseded</option>
        </select>
      </div>

      <section className="space-y-2">
        <h2 className="text-xl font-semibold">Closed reviews</h2>
        {loading ? <RecoveryListSkeleton count={5} label="Loading closed reviews" />
          : !visibleResolved ? null
          : visibleResolved.length === 0 ? <p className="text-sm text-white/60">No closed reviews match this filter.</p>
          : visibleResolved.map(item => {
            const isOpen = activeTarget?.kind === "reopen" && activeTarget.id === item.id;
            return (
              <div key={item.id} className="rounded-xl border border-border-active p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link href={`/moderation?review=${encodeURIComponent(item.id)}`} className="influence-link font-medium">
                        {item.name} · {item.disposition} · {item.status} — View review
                      </Link>
                      <span className={`rounded px-2 py-0.5 text-xs font-medium ${
                        item.disposition === "rejected" ? "bg-red-500/20 text-red-200" : "bg-emerald-500/15 text-emerald-200"
                      }`}>
                        {item.disposition === "rejected" ? "Removed" : "Live"}
                      </span>
                    </div>
                    {item.createdAt && <p className="text-xs text-white/45">{formatDate(item.createdAt)}</p>}
                  </div>
                  <button
                    type="button"
                    className={button}
                    disabled={busy}
                    onClick={() => {
                      if (isOpen) { setActiveTarget(null); setReason(""); }
                      else { setActiveTarget({ kind: "reopen", id: item.id, version: item.version, name: item.name }); setReason(""); }
                    }}
                  >
                    {isOpen ? "Cancel" : "Reopen review"}
                  </button>
                </div>
                {isOpen && (
                  <div className="mt-3 space-y-3 border-t border-white/10 pt-3">
                    <div className="flex flex-wrap gap-2">
                      {REOPEN_PRESETS.map(preset => (
                        <button key={preset} type="button" onClick={() => setReason(preset)}
                          className="rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1 text-xs text-white/80 hover:bg-white/10">
                          {preset}
                        </button>
                      ))}
                    </div>
                    <label className="block text-sm">
                      Reason for reopening <span className="text-amber-200">(required)</span>
                      <textarea
                        value={reason}
                        maxLength={2000}
                        onChange={e => setReason(e.target.value)}
                        placeholder="Explain why you are reopening this review"
                        className="mt-1.5 block min-h-20 w-full rounded-lg border border-border-active bg-surface-raised p-2.5 text-sm text-white"
                      />
                    </label>
                    {!reason.trim() && <p className="text-xs text-amber-200">Enter a reason above to enable reopening.</p>}
                    <div className="flex gap-2">
                      <button type="button" className="influence-button-primary min-h-10 rounded-lg px-4 text-sm disabled:opacity-40" disabled={busy || !reason.trim()} onClick={() => void submitRecover()}>
                        Confirm reopen
                      </button>
                      <button type="button" className={button} disabled={busy} onClick={() => { setActiveTarget(null); setReason(""); }}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
      </section>

      <section className="space-y-2">
        <h2 className="text-xl font-semibold">Archived characters</h2>
        {loading ? <RecoveryListSkeleton count={2} label="Loading archived characters" />
          : !visibleArchived ? null
          : visibleArchived.length === 0 ? <p className="text-sm text-white/60">No archived characters.</p>
          : visibleArchived.map(item => {
            const isOpen = activeTarget?.kind === "restore" && activeTarget.id === item.id;
            return (
              <div key={item.id} className="rounded-xl border border-border-active p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <span className="font-medium">{item.name}</span>
                    <p className="text-xs text-white/50">Archived {formatDate(item.archivedAt)}</p>
                  </div>
                  <button
                    type="button"
                    className={button}
                    disabled={busy}
                    onClick={() => {
                      if (isOpen) { setActiveTarget(null); setReason(""); }
                      else { setActiveTarget({ kind: "restore", id: item.id, version: item.version, name: item.name }); setReason(""); }
                    }}
                  >
                    {isOpen ? "Cancel" : "Restore archive"}
                  </button>
                </div>
                {isOpen && (
                  <div className="mt-3 space-y-3 border-t border-white/10 pt-3">
                    <p className="text-xs text-white/65">Restoring an archive does not approve rejected content.</p>
                    <label className="block text-sm">
                      Reason for restoring archive <span className="text-amber-200">(required)</span>
                      <textarea
                        value={reason}
                        maxLength={2000}
                        onChange={e => setReason(e.target.value)}
                        placeholder="Explain why you are restoring this archived character"
                        className="mt-1.5 block min-h-20 w-full rounded-lg border border-border-active bg-surface-raised p-2.5 text-sm text-white"
                      />
                    </label>
                    {!reason.trim() && <p className="text-xs text-amber-200">Enter a reason above to enable restore.</p>}
                    <div className="flex gap-2">
                      <button type="button" className="influence-button-primary min-h-10 rounded-lg px-4 text-sm disabled:opacity-40" disabled={busy || !reason.trim()} onClick={() => void submitRecover()}>
                        Confirm restore
                      </button>
                      <button type="button" className={button} disabled={busy} onClick={() => { setActiveTarget(null); setReason(""); }}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
      </section>

      <div className="flex gap-3">
        <button className={button} disabled={busy || !offset} onClick={() => setOffset(Math.max(0, offset - 25))}>Previous</button>
        <button className={button} disabled={busy || data?.nextOffset == null} onClick={() => setOffset(data!.nextOffset!)}>Next</button>
      </div>
    </main>
  );
}
