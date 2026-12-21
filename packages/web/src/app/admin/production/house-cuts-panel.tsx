"use client";

import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminGameSummary } from "@/lib/api";
import { invalidateStudioTasks } from "@/lib/production-studio-tasks";
import { usePermissions } from "@/hooks/use-permissions";
import { accessDenied, adminAccessResource, useAdminSession, useAdminValue, type Operation } from "../admin-session";
import styles from "./workspace.module.css";

interface CutStatus {
  audience: "public" | "mystery" | "omniscient";
  status: "missing" | "queued" | "running" | "ready" | "failed";
  action: "backfill" | "recover" | null;
  expectedUpdatedAt?: string;
  failure?: string | null;
  blockedReason?: string | null;
  cardCount?: number;
  budgetUsd: number;
  spentUsd: number;
}

export function hasProducerRole(roles: readonly string[]): boolean {
  return roles.includes("producer");
}

export function HouseCutsPanel({ gameId, slug, onUpdated }: { gameId: string; slug: string; onUpdated?: () => void }) {
  const { roles } = usePermissions();
  const producer = hasProducerRole(roles);
  const session = useAdminSession();
  const root = `/api/games/${encodeURIComponent(gameId)}/cuts`;
  const url = `${root}/diagnostics`;
  const family = adminAccessResource(url);
  const [blocked] = useAdminValue(`access-denied:${family}`, false);
  const diagnostics = useQuery<CutStatus[]>({
    queryKey: ["admin", session.scope, url],
    enabled: producer && !blocked,
    retry: false,
    staleTime: 10_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: "always",
    refetchInterval: (query) =>
      query.state.error
        ? false
        : query.state.data?.some((job) => job.status === "queued" || job.status === "running")
          ? 3000
          : false,
    queryFn: ({ signal }) => session.read<CutStatus[]>(url, signal),
  });
  if (!producer) return <p role="alert">Producer access is required to manage House Cuts.</p>;
  if (blocked || accessDenied(diagnostics.error)) return <p role="alert">Producer access is required to manage House Cuts.</p>;
  if (diagnostics.error) return <p role="alert">{diagnostics.error.message}</p>;
  if (!diagnostics.data) return <p role="status">Loading House Cuts…</p>;
  return <section className={styles.cutsPanel} aria-label="House Cuts">
    <p className={styles.dialogIntro}>Generate highlights for completed games or retry a failed generation. Each audience has a $1 total generation budget; retries use the remaining budget.</p>
    {diagnostics.data.map(job => <CutAudience key={job.audience} gameId={gameId} job={job} root={root} slug={slug} refresh={async () => { await diagnostics.refetch(); onUpdated?.(); }} />)}
  </section>;
}

export function AdminHouseCutsPill({
  game,
  onClick,
}: {
  game: Pick<AdminGameSummary, "slug" | "status" | "hidden" | "houseCuts">;
  onClick: () => void;
}) {
  if (game.status !== "completed" || game.hidden) return null;
  const cuts = game.houseCuts;
  const failed = Boolean(cuts && cuts.failed > 0);
  const pending = Boolean(cuts && !failed && cuts.pending > 0);
  const missing = Boolean(cuts && !failed && !pending && cuts.missing > 0);
  const label = failed ? "Cuts failed" : pending ? "Cuts running" : missing ? "Cuts missing" : "House Cuts";
  const tone = failed
    ? "border-red-500/40 bg-red-950/40 text-red-200 hover:border-red-400/70 hover:bg-red-950/60"
    : pending
      ? "border-amber-500/35 bg-amber-950/30 text-amber-200 hover:border-amber-400/60"
      : missing
        ? "border-white/20 bg-white/[0.04] text-white/75 hover:border-white/35 hover:text-white"
        : "border-emerald-500/30 bg-emerald-950/30 text-emerald-200 hover:border-emerald-400/60";
  return (
    <button
      type="button"
      onClick={(event) => { event.stopPropagation(); onClick(); }}
      aria-label={`Manage House Cuts for game ${game.slug}`}
      className={`min-h-8 rounded-md border px-2.5 py-1 text-xs transition-colors focus:outline-none focus:ring-2 focus:ring-amber-400 ${tone}`}
    >
      {label}
    </button>
  );
}

export function AdminHouseCutsDialog({
  game,
  onClose,
  onUpdated,
}: {
  game: Pick<AdminGameSummary, "id" | "slug">;
  onClose: () => void;
  onUpdated?: () => void;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="presentation"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="admin-house-cuts-title"
        className="w-full max-w-xl rounded-xl border border-white/15 bg-[#121216] p-6 text-white shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between gap-4 border-b border-white/10 pb-3">
          <div>
            <p className="text-xs uppercase tracking-wider text-white/45">House Cuts recovery</p>
            <h2 id="admin-house-cuts-title" className="text-lg font-semibold text-white">{game.slug}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close House Cuts dialog"
            className="min-h-8 rounded-md border border-white/15 px-3 py-1 text-xs text-white/70 hover:border-white/30 hover:text-white focus:outline-none focus:ring-2 focus:ring-amber-400"
          >
            Close
          </button>
        </div>
        <HouseCutsPanel gameId={game.id} slug={game.slug} onUpdated={onUpdated} />
      </div>
    </div>
  );
}

function CutAudience({ gameId, job, root, slug, refresh }: { gameId: string; job: CutStatus; root: string; slug: string; refresh: () => Promise<void> }) {
  const session = useAdminSession();
  const client = useQueryClient();
  const key = `operation:${root}:${job.audience}`;
  const [operation] = useAdminValue<Operation | undefined>(key, undefined);
  const pending = operation?.phase === "submitting";
  const unknown = operation?.phase === "unknown";
  async function submit() {
    if (pending || (!unknown && !job.action)) return;
    try {
      await session.execute(key, `${root}/${job.action}`, job.action === "recover"
        ? { audience: job.audience, expectedUpdatedAt: job.expectedUpdatedAt, idempotencyKey: crypto.randomUUID() }
        : { audience: job.audience }, unknown);
      await invalidateStudioTasks(client, session.scope, gameId);
    } catch { /* AdminSession retains the error and exact request for safe retry. */ }
    await refresh();
  }
  const label = job.audience === "public" ? "Influence" : job.audience === "mystery" ? "Mystery" : "Omniscient";
  return <section className={styles.cutsAudience} aria-label={`${label} Cuts`}>
    <h3>{label}</h3>
    <p role="status">{job.status === "missing" ? "No Cuts generated" : job.status === "ready" ? `${job.cardCount ?? 0} cards ready` : job.status === "queued" ? "Queued" : job.status === "running" ? "Generating…" : "Generation failed"}</p>
    <p className={styles.dialogIntro}>${job.spentUsd.toFixed(4)} spent · ${Math.max(0, job.budgetUsd - job.spentUsd).toFixed(4)} remaining</p>
    {job.failure && <p>{job.failure}</p>}
    {job.blockedReason && <p>{job.blockedReason}</p>}
    {(job.action || unknown || pending) && <button disabled={pending} onClick={() => void submit()}>
      {pending ? "Submitting…" : unknown ? "Retry pending request" : job.action === "recover" ? "Retry failed Cuts" : "Generate missing Cuts"}
    </button>}
    {operation?.error && (unknown || operation.phase === "rejected") && <p role="alert">{operation.error}</p>}
    {job.status === "ready" && <a href={`/games/${encodeURIComponent(slug)}/highlights?audience=${job.audience}`}>View Cuts</a>}
  </section>;
}
