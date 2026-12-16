"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { accessDenied, useAdminSession } from "@/app/admin/admin-session";
import { HouseSelect, type HouseSelectOption } from "@/components/house-select";
import {
  buildsPath,
  getPuzzlerLibrary,
  getPuzzlerPackageJobs,
  importPuzzlerPackage,
  type PuzzlerBuild,
  type PuzzlerBuildList,
  type PuzzlerPackageJob,
  type PuzzlerVersion,
} from "@/lib/puzzler-api";
import { apiFetch } from "@/lib/api";
import { AuthenticatedAdminImage } from "./build-image-lightbox";
import {
  authoringPhaseLabels,
  buildDisplayName,
  isActiveBuild,
  stageBadgeTone,
  stageLabels,
} from "./build-session-console";

const costFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });

export interface PuzzlerGameGroup {
  competitionId: string;
  slug: string;
  title: string;
  latest: PuzzlerVersion;
  versions: PuzzlerVersion[];
  totalMatches: number;
  runningMatches: number;
  interruptedMatches: number;
  completedMatches: number;
  thumbnailUrl: string | null;
}

export function versionSlug(version: Pick<PuzzlerVersion, "slug" | "competitionId" | "digest">): string {
  return version.slug?.trim() || version.competitionId || version.digest;
}

export function outcomeLabel(outcome: PuzzlerVersion["checkedOutcome"]): string {
  if (!outcome) return "Flexible outcome";
  if (outcome.kind === "ranking") return "Full ranking";
  return `${outcome.direction === "top" ? "Top" : "Bottom"} ${outcome.count}`;
}

export function groupPuzzlerGames(versions: readonly PuzzlerVersion[]): PuzzlerGameGroup[] {
  const byComp = new Map<string, PuzzlerVersion[]>();
  for (const version of versions) {
    const key = version.competitionId || version.digest;
    const list = byComp.get(key) ?? [];
    list.push(version);
    byComp.set(key, list);
  }
  const groups: PuzzlerGameGroup[] = [];
  for (const [competitionId, list] of byComp) {
    const sorted = [...list].sort((a, b) => {
      if (a.version !== b.version) return b.version - a.version;
      return (b.createdAt ?? "").localeCompare(a.createdAt ?? "");
    });
    const latest = sorted.find(v => v.status === "qualified")
      ?? sorted.find(v => v.status !== "rejected")
      ?? sorted[0]!;
    let totalMatches = 0;
    let runningMatches = 0;
    let interruptedMatches = 0;
    let completedMatches = 0;
    for (const v of sorted) {
      totalMatches += v.matchStats?.total ?? 0;
      runningMatches += v.matchStats?.running ?? 0;
      interruptedMatches += v.matchStats?.interrupted ?? 0;
      completedMatches += v.matchStats?.completed ?? 0;
    }
    const primaryRoom = latest.rooms?.find(r => r.id === "main_arena") ?? latest.rooms?.[0];
    groups.push({
      competitionId,
      slug: versionSlug(latest),
      title: latest.title,
      latest,
      versions: sorted,
      totalMatches,
      runningMatches,
      interruptedMatches,
      completedMatches,
      thumbnailUrl: primaryRoom?.url ?? null,
    });
  }
  return groups.sort((a, b) => {
    if (a.runningMatches !== b.runningMatches) return b.runningMatches - a.runningMatches;
    const aTime = a.latest.createdAt ?? "";
    const bTime = b.latest.createdAt ?? "";
    if (aTime !== bTime) return bTime.localeCompare(aTime);
    return a.title.localeCompare(b.title);
  });
}

function versionStatusLabel(version: PuzzlerVersion): { label: string; tone: "emerald" | "cyan" | "amber" | "neutral" } {
  if (version.status === "qualified") return { label: "Released", tone: "emerald" };
  if (version.status === "rejected") return { label: "Rejected", tone: "neutral" };
  if (version.checked && version.checkedOutcome) return { label: "Candidate · Rules checked", tone: "cyan" };
  return { label: "Candidate · Needs rules check", tone: "amber" };
}

const pillToneClasses = {
  emerald: "border-emerald-400/35 bg-emerald-400/10 text-emerald-100",
  cyan: "border-cyan-400/35 bg-cyan-400/10 text-cyan-100",
  amber: "border-amber-400/35 bg-amber-400/10 text-amber-100",
  red: "border-red-400/35 bg-red-400/10 text-red-100",
  neutral: "border-white/15 bg-white/[0.05] text-white/70",
} as const;

const statusFilterOptions: readonly HouseSelectOption[] = [
  { value: "all", label: "All statuses" },
  { value: "released", label: "Released" },
  { value: "candidate", label: "Candidate" },
];

const sessionFilterOptions: readonly HouseSelectOption[] = [
  { value: "all", label: "All sessions" },
  { value: "active", label: "Active" },
  { value: "review_ready", label: "Ready for review" },
  { value: "needs_action", label: "Needs action / Failed" },
];

function shortModelName(model?: string): string {
  if (!model) return "—";
  return model.includes(":") ? model.split(":")[1]! : model;
}

export function PuzzlerDirectory() {
  const session = useAdminSession();
  const client = useQueryClient();
  const router = useRouter();
  const params = useSearchParams();
  const activeTab = params.get("tab") === "sessions" ? "sessions" : "games";
  const queryText = params.get("q") ?? "";
  const statusFilter = params.get("status") ?? "all";

  const library = useQuery({
    queryKey: ["admin", session.scope, "puzzler-library"],
    queryFn: ({ signal }) => getPuzzlerLibrary(signal),
    retry: false,
  });

  const buildsQuery = useQuery({
    queryKey: ["admin", session.scope, "puzzler-builds"],
    queryFn: ({ signal }) => apiFetch<PuzzlerBuildList>(buildsPath, { signal, cache: "no-store" }),
    retry: false,
    refetchInterval: query => query.state.data?.builds.some(isActiveBuild) ? 4000 : false,
  });

  const uploadRef = useRef<HTMLInputElement>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const [trackedImportId, setTrackedImportId] = useState<string | undefined>();
  const [importError, setImportError] = useState<string | null>(null);
  useEffect(() => () => uploadAbortRef.current?.abort(), []);

  const importJobs = useQuery({
    queryKey: ["admin", session.scope, "puzzler-packages", "jobs", trackedImportId],
    enabled: Boolean(trackedImportId),
    queryFn: ({ signal }) => getPuzzlerPackageJobs(signal, trackedImportId),
    refetchInterval: query => query.state.data?.jobs.some(j => ["queued", "running"].includes(j.stage)) ? 2000 : false,
  });

  const activeImportJob: PuzzlerPackageJob | undefined = trackedImportId
    ? importJobs.data?.jobs.find(j => j.id === trackedImportId)
    : undefined;

  useEffect(() => {
    if (activeImportJob?.stage === "ready") {
      void client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-library"] });
    }
  }, [activeImportJob?.stage, client, session.scope]);

  const uploadMutation = useMutation({
    mutationFn: async (file: File) => {
      const controller = new AbortController();
      uploadAbortRef.current = controller;
      setImportError(null);
      try {
        const job = await importPuzzlerPackage(file, controller.signal);
        if (!controller.signal.aborted) {
          setTrackedImportId(job.id);
        }
      } finally {
        uploadAbortRef.current = null;
      }
    },
    onError: error => {
      setImportError(error instanceof Error ? error.message : "Plugin import failed.");
    },
  });

  function updateQuery(patch: Record<string, string | null>) {
    const next = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (!v || v === "all" || (k === "tab" && v === "games")) next.delete(k);
      else next.set(k, v);
    }
    const qs = next.toString();
    router.replace(qs ? `/admin/puzzler?${qs}` : "/admin/puzzler", { scroll: false });
  }

  const versions = useMemo(() => library.data?.versions ?? [], [library.data?.versions]);
  const games = useMemo(() => groupPuzzlerGames(versions), [versions]);
  const builds = useMemo(() => buildsQuery.data?.builds ?? [], [buildsQuery.data?.builds]);
  const activeBuildsCount = builds.filter(isActiveBuild).length;

  const activeBuildsByVersion = useMemo(() => {
    const map = new Map<string, PuzzlerBuild[]>();
    for (const build of builds) {
      if (!isActiveBuild(build)) continue;
      const key = build.baseVersionDigest ?? build.versionDigest;
      if (!key) continue;
      const list = map.get(key) ?? [];
      list.push(build);
      map.set(key, list);
    }
    return map;
  }, [builds]);

  const filteredGames = useMemo(() => {
    const q = queryText.trim().toLowerCase();
    return games.filter(game => {
      if (q && !game.title.toLowerCase().includes(q) && !game.slug.toLowerCase().includes(q)) {
        return false;
      }
      if (statusFilter === "released" && game.latest.status !== "qualified") return false;
      if (statusFilter === "candidate" && game.latest.status !== "candidate") return false;
      return true;
    });
  }, [games, queryText, statusFilter]);

  const filteredBuilds = useMemo(() => {
    const q = queryText.trim().toLowerCase();
    return builds.filter(build => {
      const name = buildDisplayName(build).toLowerCase();
      if (q && !name.includes(q) && !build.brief.toLowerCase().includes(q) && !build.id.toLowerCase().includes(q)) {
        return false;
      }
      if (statusFilter === "active" && !isActiveBuild(build)) return false;
      if (statusFilter === "review_ready" && build.stage !== "review_ready") return false;
      if (statusFilter === "needs_action" && !["needs_revision", "failed"].includes(build.stage)) return false;
      return true;
    });
  }, [builds, queryText, statusFilter]);

  const failed = [library, buildsQuery].filter(q => q.isError);
  if (failed.some(q => accessDenied(q.error))) {
    return (
      <div className="mx-auto max-w-6xl py-6 text-white">
        <p role="alert" className="rounded-lg border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-100">
          Puzzler access changed. Refresh to check your permissions.
        </p>
      </div>
    );
  }

  const installedGame = activeImportJob?.stage === "ready" && activeImportJob.versionDigest
    ? games.find(g => g.versions.some(v => v.digest === activeImportJob.versionDigest))
    : undefined;

  return (
    <div className="mx-auto max-w-6xl space-y-6 py-4 text-white">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-white/60">
        <Link href="/admin/games" className="hover:text-white">← Administration</Link>
        <button
          type="button"
          className="text-white/70 underline hover:text-white"
          onClick={() => {
            void library.refetch();
            void buildsQuery.refetch();
          }}
        >
          Refresh
        </button>
      </div>

      <header className="flex flex-wrap items-end justify-between gap-4 border-b border-white/10 pb-5">
        <div>
          <p className="text-xs uppercase tracking-[.2em] text-cyan-100/60">Game operations & authoring</p>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight text-white">Puzzler</h1>
          <p className="mt-1 text-sm text-white/65">Build, playtest, refine, and release House competitions.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <input
            ref={uploadRef}
            tabIndex={-1}
            type="file"
            accept=".zip,application/zip"
            aria-label="Plugin ZIP file"
            className="sr-only"
            disabled={uploadMutation.isPending}
            onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) uploadMutation.mutate(file);
            }}
          />
          <button
            type="button"
            disabled={uploadMutation.isPending}
            onClick={() => uploadRef.current?.click()}
            className="influence-button-secondary rounded-md px-4 py-2 text-sm font-medium"
          >
            {uploadMutation.isPending ? "Uploading ZIP…" : "Import plugin ZIP"}
          </button>
          {buildsQuery.data?.available !== false && (
            <Link
              href="/admin/puzzler/builds/new"
              className="influence-button-primary rounded-md px-4 py-2 text-sm font-medium"
            >
              + Create game
            </Link>
          )}
        </div>
      </header>

      {importError && (
        <p role="alert" className="rounded-lg border border-red-400/30 bg-red-500/10 px-4 py-3 text-sm text-red-100">
          {importError}
        </p>
      )}
      {activeImportJob && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-cyan-400/30 bg-cyan-500/[0.07] px-4 py-3 text-sm text-cyan-100">
          <span>
            {activeImportJob.stage === "ready"
              ? "Plugin ZIP imported."
              : activeImportJob.stage === "failed"
                ? `Plugin import failed: ${activeImportJob.error ?? "Unknown error"}`
                : "Importing plugin ZIP…"}
          </span>
          {installedGame && (
            <Link
              href={`/admin/puzzler/games/${encodeURIComponent(installedGame.slug)}`}
              className="font-medium text-white underline"
            >
              Open {installedGame.title} ↗
            </Link>
          )}
        </div>
      )}

      {failed.length > 0 && (
        <p role="alert" className="rounded-lg border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-100">
          {failed[0]?.error?.message}{" "}
          <button type="button" className="underline" onClick={() => failed.forEach(q => void q.refetch())}>
            Try again
          </button>
        </p>
      )}

      {/* Top-level Games / Sessions switcher + search/filter */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.02] p-1" role="tablist" aria-label="Puzzler directory sections">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "games"}
            onClick={() => updateQuery({ tab: "games", status: null })}
            className={`rounded-md px-3.5 py-1.5 text-sm font-medium transition ${
              activeTab === "games"
                ? "bg-white/12 text-white"
                : "text-white/60 hover:text-white"
            }`}
          >
            Games <span className="ml-1 font-mono text-xs text-white/60 tabular-nums">{games.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "sessions"}
            onClick={() => updateQuery({ tab: "sessions", status: null })}
            className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-sm font-medium transition ${
              activeTab === "sessions"
                ? "bg-white/12 text-white"
                : "text-white/60 hover:text-white"
            }`}
          >
            Sessions <span className="font-mono text-xs text-white/60 tabular-nums">{builds.length}</span>
            {activeBuildsCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full border border-cyan-400/40 bg-cyan-400/15 px-1.5 py-0.5 text-[10px] font-medium text-cyan-100">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-cyan-300" />
                {activeBuildsCount} live
              </span>
            )}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <input
            type="search"
            aria-label={activeTab === "games" ? "Search games" : "Search sessions"}
            placeholder={activeTab === "games" ? "Search games…" : "Search sessions…"}
            value={queryText}
            onChange={e => updateQuery({ q: e.target.value })}
            className="w-56 rounded-md border border-white/15 bg-white/[0.04] px-3 py-1.5 text-sm text-white placeholder:text-white/40 focus:border-cyan-300/60 focus:outline-none"
          />
          <div className="w-48">
            <HouseSelect
              ariaLabel="Filter status"
              compact
              value={statusFilter}
              options={activeTab === "games" ? statusFilterOptions : sessionFilterOptions}
              onChange={value => updateQuery({ status: value })}
            />
          </div>
        </div>
      </div>

      {/* Games directory */}
      {activeTab === "games" && (
        <section aria-label="Puzzler games" className="divide-y divide-white/10 border-y border-white/10">
          {library.isPending && (
            <p role="status" className="py-10 text-center text-sm text-white/60">Loading Puzzler games…</p>
          )}
          {library.isSuccess && filteredGames.length === 0 && (
            <div className="py-12 text-center text-sm text-white/60">
              {games.length === 0
                ? "No Puzzler games yet. Create a new game or import a plugin ZIP to get started."
                : "No games match your current search or filter."}
            </div>
          )}
          {filteredGames.map(game => {
            const status = versionStatusLabel(game.latest);
            const activeForGame = game.versions.flatMap(v => activeBuildsByVersion.get(v.digest) ?? []);
            return (
              <article
                key={game.competitionId}
                className="flex flex-wrap items-center gap-4 py-4 transition hover:bg-white/[0.02] sm:flex-nowrap sm:px-2"
              >
                {/* Room thumbnail */}
                <Link
                  href={`/admin/puzzler/games/${encodeURIComponent(game.slug)}`}
                  className="relative h-16 w-28 shrink-0 overflow-hidden rounded-lg border border-white/12 bg-[#0d111a]"
                >
                  {game.thumbnailUrl ? (
                    <AuthenticatedAdminImage
                      url={game.thumbnailUrl}
                      alt={`${game.title} room`}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-[11px] uppercase tracking-wider text-white/35">
                      Room
                    </div>
                  )}
                </Link>

                {/* Primary identity */}
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${pillToneClasses[status.tone]}`}>
                      {status.label}
                    </span>
                    <span className="font-mono text-xs text-white/50">v{game.latest.version}</span>
                    {game.versions.length > 1 && (
                      <span className="text-xs text-white/45">({game.versions.length} versions)</span>
                    )}
                    {activeForGame.length > 0 && (
                      <Link
                        href={`/admin/puzzler/builds/${encodeURIComponent(activeForGame[0]!.id)}`}
                        className="inline-flex items-center gap-1 rounded-full border border-cyan-400/35 bg-cyan-400/10 px-2 py-0.5 text-[11px] text-cyan-100 hover:bg-cyan-400/20"
                      >
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-cyan-300" />
                        Building
                      </Link>
                    )}
                  </div>
                  <h2 className="truncate text-lg font-medium text-white">
                    <Link
                      href={`/admin/puzzler/games/${encodeURIComponent(game.slug)}`}
                      className="hover:text-cyan-100"
                    >
                      {game.title}
                    </Link>
                  </h2>
                  <p className="text-xs text-white/60">
                    {game.latest.playerCount} players · {outcomeLabel(game.latest.checkedOutcome)}
                    {game.totalMatches > 0 ? ` · ${game.totalMatches} ${game.totalMatches === 1 ? "match" : "matches"}` : " · No matches yet"}
                    {game.runningMatches > 0 ? ` (${game.runningMatches} running)` : ""}
                    {game.interruptedMatches > 0 ? ` (${game.interruptedMatches} interrupted)` : ""}
                  </p>
                </div>

                {/* Action */}
                <div className="flex shrink-0 items-center gap-2">
                  <Link
                    href={`/admin/puzzler/games/${encodeURIComponent(game.slug)}`}
                    className="influence-button-secondary rounded-md px-3.5 py-2 text-xs font-medium"
                  >
                    Open <span aria-hidden="true">↗</span>
                  </Link>
                </div>
              </article>
            );
          })}
        </section>
      )}

      {/* Sessions directory */}
      {activeTab === "sessions" && (
        <section aria-label="Codex build sessions" className="divide-y divide-white/10 border-y border-white/10">
          {buildsQuery.isPending && (
            <p role="status" className="py-10 text-center text-sm text-white/60">Loading Codex build sessions…</p>
          )}
          {buildsQuery.isSuccess && filteredBuilds.length === 0 && (
            <div className="py-12 text-center text-sm text-white/60">
              {builds.length === 0
                ? "No Codex build sessions yet. Start a new build to watch it stream live."
                : "No build sessions match your filter."}
            </div>
          )}
          {filteredBuilds.map(build => {
            const active = isActiveBuild(build);
            const tone = stageBadgeTone(build.stage);
            const linkedGame = build.versionDigest
              ? games.find(g => g.versions.some(v => v.digest === build.versionDigest))
              : undefined;
            return (
              <article
                key={build.id}
                className="flex flex-wrap items-center justify-between gap-4 py-4 transition hover:bg-white/[0.02] sm:flex-nowrap sm:px-2"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${pillToneClasses[tone]}`}>
                      <span className={`h-1.5 w-1.5 rounded-full ${active ? "animate-pulse bg-cyan-300" : tone === "emerald" ? "bg-emerald-400" : tone === "amber" ? "bg-amber-300" : tone === "red" ? "bg-red-400" : "bg-white/40"}`} />
                      {build.authoringPhase && ["authoring", "compiling", "checking"].includes(build.stage)
                        ? `${stageLabels[build.stage]} · ${authoringPhaseLabels[build.authoringPhase]}`
                        : stageLabels[build.stage]}
                    </span>
                    <span className="font-mono text-[11px] text-white/45">#{build.id.slice(0, 8)}</span>
                    <span className="text-xs text-white/50">{new Date(build.createdAt).toLocaleString()}</span>
                  </div>
                  <h2 className="truncate text-base font-medium text-white">
                    <Link
                      href={`/admin/puzzler/builds/${encodeURIComponent(build.id)}`}
                      className="hover:text-cyan-100"
                    >
                      {buildDisplayName(build)}
                    </Link>
                  </h2>
                  <p className="truncate text-xs text-white/55">
                    {build.live?.liveStep ?? build.brief}
                  </p>
                </div>

                <div className="flex shrink-0 items-center gap-5 tabular-nums">
                  <div className="text-right">
                    <div className="font-mono text-xs font-medium text-white">{costFmt.format(build.estimatedCostUsd)}</div>
                    <div className="font-mono text-[11px] text-white/50">
                      {shortModelName(build.live?.activeModel ?? build.models?.engine)}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {linkedGame && (
                      <Link
                        href={`/admin/puzzler/games/${encodeURIComponent(linkedGame.slug)}`}
                        className="text-xs text-cyan-100/80 underline hover:text-white"
                      >
                        Game
                      </Link>
                    )}
                    <Link
                      href={`/admin/puzzler/builds/${encodeURIComponent(build.id)}`}
                      className="influence-button-secondary rounded-md px-3.5 py-2 text-xs font-medium"
                    >
                      {active ? "Watch live" : "Open"} <span aria-hidden="true">↗</span>
                    </Link>
                  </div>
                </div>
              </article>
            );
          })}
        </section>
      )}
    </div>
  );
}
