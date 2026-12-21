"use client";

import { useEffect, useMemo, useState, type MouseEvent } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DEFAULT_GAME_FALLBACKS, DEFAULT_MODEL_CATALOG_ID } from "@influence/engine/model-defaults";
import { isHouseModelCutoffActive, isModelRetired } from "@influence/engine/model-route-metadata";
import { accessDenied, useAdminSession } from "@/app/admin/admin-session";
import { permitsAdminEntry } from "@/app/admin/admin-sections";
import { HouseSelect, type HouseSelectOption } from "@/components/house-select";
import { useAuth } from "@/hooks/use-auth";
import { apiFetch, listAgents } from "@/lib/api";
import { gameHref, gameResultsHref } from "@/lib/game-links";
import { presentationStudioPath } from "@/lib/puzzler-replay-paths";
import {
  buildsPath,
  canPlayPuzzlerVersion,
  downloadPuzzlerPackage,
  getPuzzlerLibrary,
  getPuzzlerModels,
  getPuzzlerPackageJobs,
  getPuzzlerRecordings,
  qualifyPuzzlerPackage,
  regeneratePuzzlerVersionRooms,
  releasePuzzlerPackage,
  runPuzzler,
  versionBriefPath,
  type PuzzlerBuildList,
  type PuzzlerVersion,
  type PuzzlerVersionBrief,
} from "@/lib/puzzler-api";
import {
  SessionImageLightbox,
  SessionImageThumbnails,
  type SessionLightboxImage,
} from "./build-image-lightbox";
import {
  authoringPhaseLabels,
  buildDisplayName,
  isActiveBuild,
  stageBadgeTone,
  stageLabels,
} from "./build-session-shared";
import { PuzzlerMatchDiagnosticsPanel } from "./match-diagnostics";
import { MatchForm } from "./playtest-match-form";
import { groupPuzzlerGames, outcomeLabel } from "./puzzler-directory";
import { PuzzlerPresentationStudio } from "./puzzler-presentation-studio";

export type PuzzlerWorkspaceSection = "overview" | "matches" | "play" | "presentation" | "builds";
const sections: readonly PuzzlerWorkspaceSection[] = ["overview", "matches", "play", "presentation", "builds"];

const sectionLabels: Record<PuzzlerWorkspaceSection, string> = {
  overview: "Overview",
  matches: "Matches",
  play: "Play",
  presentation: "Presentation",
  builds: "Builds",
};

const costFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });

function sectionHref(slug: string, section: PuzzlerWorkspaceSection, versionDigest?: string): string {
  const base = `/admin/puzzler/games/${encodeURIComponent(slug)}${section === "overview" ? "" : `/${section}`}`;
  return versionDigest ? `${base}?version=${encodeURIComponent(versionDigest)}` : base;
}

export function PuzzlerGameWorkspace({
  slug,
  children,
}: {
  slug: string;
  children?: React.ReactNode;
}) {
  const session = useAdminSession();
  const client = useQueryClient();
  const pathname = usePathname();
  const params = useSearchParams();
  const { account } = useAuth();
  const canProduce = Boolean(account && permitsAdminEntry({ access: "producer" }, account));

  const decodedSlug = useMemo(() => {
    try { return decodeURIComponent(slug); } catch { return slug; }
  }, [slug]);

  const basePath = `/admin/puzzler/games/${slug}`;
  const suffix = pathname.startsWith(basePath) ? pathname.slice(basePath.length).replace(/^\//, "") : "";
  const validSection = suffix === "" || sections.includes(suffix as PuzzlerWorkspaceSection);
  const activeSection: PuzzlerWorkspaceSection = (suffix || "overview") as PuzzlerWorkspaceSection;
  const requestedDigest = params.get("version") ?? "";

  const [trackedJobId, setTrackedJobId] = useState<string | undefined>();
  const [openDiagnostics, setOpenDiagnostics] = useState<Record<string, boolean>>({});
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const library = useQuery({
    queryKey: ["admin", session.scope, "puzzler-library"],
    queryFn: ({ signal }) => getPuzzlerLibrary(signal),
    staleTime: 30_000,
    placeholderData: prev => prev,
    retry: false,
  });

  const games = useMemo(() => groupPuzzlerGames(library.data?.versions ?? []), [library.data?.versions]);
  const game = useMemo(
    () => games.find(g => g.slug === decodedSlug || g.competitionId === decodedSlug || g.versions.some(v => v.digest === decodedSlug)),
    [games, decodedSlug],
  );
  const selectedVersion: PuzzlerVersion | undefined = useMemo(() => {
    if (!game) return undefined;
    return game.versions.find(v => v.digest === requestedDigest) ?? game.latest;
  }, [game, requestedDigest]);

  const playable = canPlayPuzzlerVersion(selectedVersion);
  const versionDigest = selectedVersion?.digest;

  const briefQuery = useQuery({
    queryKey: ["admin", session.scope, "puzzler-version-brief", versionDigest],
    enabled: Boolean(versionDigest) && activeSection === "overview",
    queryFn: ({ signal }) => apiFetch<PuzzlerVersionBrief>(versionBriefPath(versionDigest!), { signal }),
    staleTime: 60_000,
    placeholderData: prev => prev,
    retry: false,
  });

  const recordingsQuery = useQuery({
    queryKey: ["admin", session.scope, "puzzler-packages", versionDigest, "recordings"],
    enabled: Boolean(versionDigest),
    queryFn: ({ signal }) => getPuzzlerRecordings(versionDigest!, signal),
    staleTime: 15_000,
    placeholderData: prev => prev,
    refetchInterval: query => query.state.data?.matches.some(m => m.status === "running") ? 5000 : false,
  });

  const jobsQuery = useQuery({
    queryKey: ["admin", session.scope, "puzzler-packages", "jobs", trackedJobId],
    enabled: Boolean(trackedJobId) || activeSection === "overview",
    queryFn: ({ signal }) => getPuzzlerPackageJobs(signal, trackedJobId),
    staleTime: 10_000,
    refetchInterval: query => query.state.data?.jobs.some(j => ["queued", "running"].includes(j.stage)) ? 2000 : false,
  });

  const buildsQuery = useQuery({
    queryKey: ["admin", session.scope, "puzzler-builds"],
    queryFn: ({ signal }) => apiFetch<PuzzlerBuildList>(buildsPath, { signal, cache: "no-store" }),
    staleTime: 15_000,
    placeholderData: prev => prev,
    retry: false,
    refetchInterval: query => query.state.data?.builds.some(isActiveBuild) ? 4000 : false,
  });

  const agentsQuery = useQuery({
    queryKey: ["admin", session.scope, "puzzler-cast-options"],
    enabled: activeSection === "play" && playable,
    queryFn: ({ signal }) => listAgents(signal),
    staleTime: 30_000,
    placeholderData: prev => prev,
    retry: false,
  });

  const modelsQuery = useQuery({
    queryKey: ["admin", session.scope, "puzzler-models"],
    enabled: activeSection === "play" && playable,
    queryFn: ({ signal }) => getPuzzlerModels(signal),
    staleTime: 30_000,
    placeholderData: prev => prev,
    retry: false,
  });

  const activeCheckJob = useMemo(
    () => (jobsQuery.data?.jobs ?? []).find(j => j.kind === "qualify" && j.versionDigest === versionDigest && ["queued", "running"].includes(j.stage)),
    [jobsQuery.data?.jobs, versionDigest],
  );

  useEffect(() => {
    const tracked = (jobsQuery.data?.jobs ?? []).find(j => j.id === trackedJobId);
    if (tracked?.stage === "ready") {
      void client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-library"] });
      void client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-packages", versionDigest, "recordings"] });
    }
  }, [jobsQuery.data?.jobs, trackedJobId, client, session.scope, versionDigest]);

  const actionMutation = useMutation({
    mutationFn: async (work: () => Promise<string | void>) => {
      setActionError(null);
      setActionMessage(null);
      return await work();
    },
    onSuccess: msg => {
      if (msg) setActionMessage(msg);
    },
    onError: error => {
      setActionError(error instanceof Error ? error.message : "Operation failed.");
    },
  });

  const gameBuilds = useMemo(() => {
    if (!game) return [];
    const digests = new Set(game.versions.map(v => v.digest));
    return (buildsQuery.data?.builds ?? []).filter(b =>
      (b.versionDigest && digests.has(b.versionDigest))
      || (b.baseVersionDigest && digests.has(b.baseVersionDigest)),
    );
  }, [buildsQuery.data?.builds, game]);

  if (!validSection) return <>{children}</>;

  const failed = [library, agentsQuery, modelsQuery].filter(q => q.isError);
  if (failed.some(q => accessDenied(q.error))) {
    return (
      <div className="mx-auto max-w-6xl py-6 text-white">
        <p role="alert" className="rounded-lg border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-100">
          Puzzler access changed. Refresh to check your permissions.
        </p>
      </div>
    );
  }

  const versionOptions: HouseSelectOption[] = (game?.versions ?? []).map(v => ({
    value: v.digest,
    label: `v${v.version} · ${v.status === "qualified" ? "Released" : v.status === "rejected" ? "Rejected" : "Candidate"}`,
    detail: `build ${v.digest.slice(7, 15)}`,
  }));

  const roomImages: SessionLightboxImage[] = (selectedVersion?.rooms ?? []).map(room => ({
    id: room.id,
    label: room.id === "spatial_background" ? "Main Arena" : room.id.replaceAll("_", " "),
    caption: room.provenance?.kind === "generated"
      ? "Generated custom House room"
      : room.provenance?.kind === "library"
        ? `Library room (${room.provenance.libraryId})`
        : "Room background",
    viewport: "desktop",
    width: room.width,
    height: room.height,
    url: room.url,
  }));

  const castAgents = agentsQuery.data?.filter(agent =>
    agent.contentRevisionId || (!agent.latestContentRevisionId && !agent.moderationRequired),
  ) ?? [];
  const availableModels = modelsQuery.data?.models.filter(model =>
    model.configured && model.available !== false && model.metadata?.rateCard
    && !isModelRetired(model.metadata.documented)
    && !isHouseModelCutoffActive(modelsQuery.data.cutoffs?.[model.catalogId])
    && model.providerProfileId !== "lm-studio"
    && model.providerProfileId !== "custom-openai-compatible",
  ) ?? [];
  const defaultManifest = modelsQuery.data?.defaultManifest ?? [{ catalogId: DEFAULT_MODEL_CATALOG_ID }, ...DEFAULT_GAME_FALLBACKS];
  const houseDefault = defaultManifest.find(entry => availableModels.some(m => m.catalogId === entry.catalogId))?.catalogId;

  const matches = recordingsQuery.data?.matches ?? [];
  const matchCount = recordingsQuery.data ? matches.length : (selectedVersion?.matchStats?.total ?? 0);
  const releasableMatch = matches.find(m => m.status === "completed" && m.canRelease);

  function navigateSection(event: MouseEvent<HTMLAnchorElement>, section: PuzzlerWorkspaceSection) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!game) return;
    // Leaf section pages return null and carry no server data; using native history avoids an
    // RSC round-trip that would trip the outer AdminShell Suspense fallback and flicker the header.
    window.history.pushState(null, "", sectionHref(game.slug, section, requestedDigest || undefined));
  }

  function prefetchSection(section: PuzzlerWorkspaceSection) {
    if (!versionDigest) return;
    if (section === "overview") {
      void client.prefetchQuery({
        queryKey: ["admin", session.scope, "puzzler-version-brief", versionDigest],
        queryFn: ({ signal }) => apiFetch<PuzzlerVersionBrief>(versionBriefPath(versionDigest), { signal }),
        staleTime: 60_000,
      });
    } else if (section === "play" && playable) {
      void client.prefetchQuery({
        queryKey: ["admin", session.scope, "puzzler-cast-options"],
        queryFn: ({ signal }) => listAgents(signal),
        staleTime: 30_000,
      });
      void client.prefetchQuery({
        queryKey: ["admin", session.scope, "puzzler-models"],
        queryFn: ({ signal }) => getPuzzlerModels(signal),
        staleTime: 30_000,
      });
    }
  }

  function selectVersion(nextDigest: string) {
    if (!game) return;
    window.history.replaceState(
      null,
      "",
      sectionHref(game.slug, activeSection, nextDigest === game.latest.digest ? undefined : nextDigest),
    );
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6 py-4 text-white">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-white/60">
        <Link href="/admin/puzzler" className="hover:text-white">← Puzzler games</Link>
        <button
          type="button"
          className="text-white/70 underline hover:text-white"
          onClick={() => {
            void library.refetch();
            void recordingsQuery.refetch();
            void buildsQuery.refetch();
          }}
        >
          Refresh
        </button>
      </div>

      {library.isPending && <p role="status" className="py-10 text-sm text-white/60">Loading game workspace…</p>}
      {library.isSuccess && (!game || !selectedVersion) && (
        <div className="rounded-lg border border-white/10 bg-white/[0.02] p-8 text-center text-sm text-white/65">
          Game not found in the Puzzler library.{" "}
          <Link href="/admin/puzzler" className="text-cyan-100 underline">Return to Puzzler games</Link>
        </div>
      )}

      {game && selectedVersion && (
        <>
          <header className="flex flex-wrap items-end justify-between gap-4 border-b border-white/10 pb-5">
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className={`inline-flex items-center rounded-full border px-2 py-0.5 font-medium ${
                  selectedVersion.status === "qualified"
                    ? "border-emerald-400/35 bg-emerald-400/10 text-emerald-100"
                    : selectedVersion.checked
                      ? "border-cyan-400/35 bg-cyan-400/10 text-cyan-100"
                      : "border-amber-400/35 bg-amber-400/10 text-amber-100"
                }`}>
                  {selectedVersion.status === "qualified"
                    ? "Released"
                    : selectedVersion.checked
                      ? "Candidate · Rules checked"
                      : "Candidate · Unchecked"}
                </span>
                <span className="font-mono text-white/55">v{selectedVersion.version} · build {selectedVersion.digest.slice(7, 15)}</span>
              </div>
              <h1 className="truncate text-3xl font-semibold tracking-tight text-white">{selectedVersion.title}</h1>
              <p className="text-sm text-white/65">
                {selectedVersion.playerCount} players · {outcomeLabel(selectedVersion.checkedOutcome)} · {matchCount} recorded {matchCount === 1 ? "match" : "matches"}
              </p>
            </div>

            {game.versions.length > 1 && (
              <div className="w-56 shrink-0">
                <HouseSelect
                  label="Version"
                  compact
                  value={selectedVersion.digest}
                  options={versionOptions}
                  onChange={selectVersion}
                />
              </div>
            )}
          </header>

          {/* 4 URL-backed tabs */}
          <nav aria-label="Game workspace sections" className="flex flex-wrap items-center gap-1 border-b border-white/10 pb-2">
            {sections.map(sec => {
              const count = sec === "matches"
                ? matchCount
                : sec === "builds"
                  ? gameBuilds.length
                  : undefined;
              const current = activeSection === sec;
              return (
                <Link
                  key={sec}
                  href={sectionHref(game.slug, sec, requestedDigest || undefined)}
                  aria-current={current ? "page" : undefined}
                  onMouseEnter={() => prefetchSection(sec)}
                  onFocus={() => prefetchSection(sec)}
                  onClick={event => navigateSection(event, sec)}
                  className={`rounded-md px-3.5 py-2 text-sm font-medium transition ${
                    current
                      ? "bg-white/12 text-white"
                      : "text-white/60 hover:bg-white/[0.05] hover:text-white"
                  }`}
                >
                  {sectionLabels[sec]}
                  {count !== undefined && (
                    <span className="ml-1.5 font-mono text-xs text-white/55 tabular-nums">{count}</span>
                  )}
                </Link>
              );
            })}
          </nav>

          {actionError && (
            <p role="alert" className="rounded-lg border border-red-400/30 bg-red-500/10 px-4 py-3 text-sm text-red-100">
              {actionError}
            </p>
          )}
          {actionMessage && (
            <p role="status" className="rounded-lg border border-emerald-400/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-100">
              {actionMessage}
            </p>
          )}

          <div className="min-h-[55vh] space-y-6">
          {/* Tab 1: Overview */}
          {activeSection === "overview" && (
            <div className="space-y-8">
              <div className="flex flex-wrap items-center gap-2.5">
                {playable && (
                  <Link
                    href={sectionHref(game.slug, "play", requestedDigest || undefined)}
                    onClick={event => navigateSection(event, "play")}
                    className="influence-button-primary rounded-md px-4 py-2 text-sm font-medium"
                  >
                    {selectedVersion.status === "candidate" ? "Set up playtest" : "Play match"}
                  </Link>
                )}
                {selectedVersion.status === "candidate" && !selectedVersion.checked && (
                  <button
                    type="button"
                    disabled={actionMutation.isPending || Boolean(activeCheckJob)}
                    onClick={() => actionMutation.mutate(async () => {
                      const job = await qualifyPuzzlerPackage(selectedVersion.digest);
                      setTrackedJobId(job.id);
                      return "Rules check queued.";
                    })}
                    className="influence-button-primary rounded-md px-4 py-2 text-sm font-medium"
                  >
                    {activeCheckJob ? "Checking rules…" : "Check rules"}
                  </button>
                )}
                {selectedVersion.status === "candidate" && releasableMatch && (
                  <button
                    type="button"
                    disabled={actionMutation.isPending}
                    onClick={() => actionMutation.mutate(async () => {
                      await releasePuzzlerPackage(selectedVersion.digest, releasableMatch.gameId);
                      await client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-library"] });
                      await client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-packages", selectedVersion.digest, "recordings"] });
                      return `${selectedVersion.title} v${selectedVersion.version} released.`;
                    })}
                    className="influence-button-primary rounded-md px-4 py-2 text-sm font-medium"
                  >
                    Release game version
                  </button>
                )}
                <Link
                  href={`/admin/puzzler/builds/new?base=${encodeURIComponent(selectedVersion.digest)}`}
                  className="influence-button-secondary rounded-md px-4 py-2 text-sm font-medium"
                >
                  Revise rules
                </Link>
                <button
                  type="button"
                  disabled={actionMutation.isPending}
                  onClick={() => actionMutation.mutate(async () => {
                    const downloaded = await downloadPuzzlerPackage(selectedVersion.digest);
                    if (!session.active) return;
                    const link = document.createElement("a");
                    if (downloaded.kind === "url") {
                      link.href = downloaded.downloadUrl;
                      link.rel = "noopener noreferrer";
                      link.referrerPolicy = "no-referrer";
                      link.download = downloaded.filename || `${selectedVersion.title} v${selectedVersion.version}.puzzler.zip`;
                      link.click();
                      return;
                    }
                    const url = URL.createObjectURL(downloaded.blob);
                    link.href = url;
                    link.download = `${selectedVersion.title} v${selectedVersion.version}.puzzler.zip`;
                    link.click();
                    setTimeout(() => URL.revokeObjectURL(url), 1000);
                  })}
                  className="influence-button-secondary rounded-md px-4 py-2 text-sm font-medium"
                >
                  Export plugin ZIP
                </button>
                <button
                  type="button"
                  disabled={actionMutation.isPending}
                  onClick={() => actionMutation.mutate(async () => {
                    const result = await regeneratePuzzlerVersionRooms(selectedVersion.digest);
                    await client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-library"] });
                    return `Regenerated ${result.rooms.length} room ${result.rooms.length === 1 ? "background" : "backgrounds"} (${costFmt.format(result.estimatedCostUsd)}).`;
                  })}
                  className="influence-button-secondary rounded-md px-4 py-2 text-sm font-medium"
                >
                  Regenerate rooms
                </button>
              </div>

              {selectedVersion.status === "candidate" && (
                <p role="status" className="text-sm text-white/70">
                  {selectedVersion.checked && selectedVersion.checkedOutcome
                    ? releasableMatch
                      ? "Rules passed and a qualifying playtest completed. You can release this version now."
                      : "Rules passed. Run one successful playtest in the Play tab to unlock Release."
                    : "Check the rules before starting a playtest. Checks spend no model credits and create no match."}
                </p>
              )}

              {roomImages.length > 0 && (
                <section aria-label="Room backgrounds" className="space-y-2">
                  <h2 className="text-xs font-medium uppercase tracking-wider text-white/60">Room backgrounds</h2>
                  <SessionImageThumbnails images={roomImages} onSelect={setLightboxIndex} />
                </section>
              )}

              <section aria-label="Brief and rules" className="space-y-4 border-t border-white/10 pt-6">
                <h2 className="text-lg font-medium text-white">Rules & brief</h2>
                {briefQuery.isPending && <p role="status" className="text-sm text-white/60">Loading rules…</p>}
                {briefQuery.error && <p role="alert" className="text-sm text-red-200">{briefQuery.error.message}</p>}
                {briefQuery.data && (
                  <div className="space-y-5">
                    {briefQuery.data.rules.length > 0 && (
                      <ol className="list-decimal space-y-2 pl-5 text-sm leading-relaxed text-white/85">
                        {briefQuery.data.rules.map((rule, idx) => (
                          <li key={idx}>{rule}</li>
                        ))}
                      </ol>
                    )}
                    <details className="text-sm text-white/70">
                      <summary className="cursor-pointer text-cyan-100 hover:text-white">Original authoring brief</summary>
                      <p className="mt-2 whitespace-pre-wrap leading-relaxed text-white/80">{briefQuery.data.brief}</p>
                    </details>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* Tab 2: Matches */}
          {activeSection === "matches" && (
            <section aria-label="Recorded matches" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="text-lg font-medium text-white">Recorded matches</h2>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    className="text-xs text-white/70 underline hover:text-white"
                    disabled={recordingsQuery.isFetching}
                    onClick={() => void recordingsQuery.refetch()}
                  >
                    Refresh matches
                  </button>
                  {playable && (
                    <Link
                      href={sectionHref(game.slug, "play", requestedDigest || undefined)}
                      onClick={event => navigateSection(event, "play")}
                      className="influence-button-primary rounded-md px-3.5 py-1.5 text-xs font-medium"
                    >
                      + New match
                    </Link>
                  )}
                </div>
              </div>

              {recordingsQuery.isPending && <p role="status" className="text-sm text-white/60">Loading recorded matches…</p>}
              {recordingsQuery.isSuccess && matches.length === 0 && (
                <p className="py-8 text-sm text-white/60">No recorded matches for this version yet.</p>
              )}

              <div className="divide-y divide-white/10 border-y border-white/10">
                {matches.map(match => {
                  const diagOpen = Boolean(openDiagnostics[match.gameId]);
                  const hasDiag = match.status === "interrupted" || Boolean(match.failure) || (match.failureCount ?? 0) > 0;
                  return (
                    <div key={match.gameId} className="space-y-3 py-4">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-sm text-white">{match.name || match.gameId}</span>
                            <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                              match.status === "completed"
                                ? "border-emerald-400/35 bg-emerald-400/10 text-emerald-100"
                                : match.status === "running"
                                  ? "border-cyan-400/35 bg-cyan-400/10 text-cyan-100"
                                  : match.status === "interrupted"
                                    ? "border-amber-400/35 bg-amber-400/10 text-amber-100"
                                    : "border-white/15 bg-white/[0.05] text-white/70"
                            }`}>
                              {match.status}
                            </span>
                            {typeof match.head === "number" && (
                              <span className="text-xs text-white/50">{match.head} events</span>
                            )}
                          </div>
                          <p className="text-xs text-white/50">{new Date(match.createdAt).toLocaleString()}</p>
                        </div>

                        <div className="flex flex-wrap items-center gap-3 text-xs">
                          <Link className="underline hover:text-cyan-100" href={gameHref(match.gameId)}>Watch ↗</Link>
                          {match.status === "completed" && (
                            <Link className="underline hover:text-cyan-100" href={gameResultsHref(match.gameId)}>Results ↗</Link>
                          )}
                          {match.status === "completed" && (
                            <Link
                              className="font-medium text-cyan-100 underline hover:text-white"
                              href={presentationStudioPath(game.slug, { version: selectedVersion.digest, match: match.gameId })}
                            >
                              Edit presentation
                            </Link>
                          )}
                          {canProduce && (
                            <Link className="underline hover:text-cyan-100" href={`/admin/production/games/${encodeURIComponent(match.gameId)}`}>
                              Production ↗
                            </Link>
                          )}
                          {match.status !== "completed" && (
                            <button
                              type="button"
                              disabled={actionMutation.isPending}
                              onClick={() => actionMutation.mutate(async () => {
                                await runPuzzler(match.gameId);
                                await recordingsQuery.refetch();
                                return "Match resumed.";
                              })}
                              className="underline text-amber-100 hover:text-white"
                            >
                              {match.status === "interrupted" ? "Resume" : "Start"}
                            </button>
                          )}
                          {match.canRelease && (
                            <button
                              type="button"
                              disabled={actionMutation.isPending}
                              onClick={() => actionMutation.mutate(async () => {
                                await releasePuzzlerPackage(selectedVersion.digest, match.gameId);
                                await client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-library"] });
                                await recordingsQuery.refetch();
                                return "Game version released.";
                              })}
                              className="influence-button-primary rounded-md px-3 py-1 text-xs font-medium"
                            >
                              Release game version
                            </button>
                          )}
                          <button
                            type="button"
                            aria-expanded={diagOpen}
                            onClick={() => setOpenDiagnostics(prev => ({ ...prev, [match.gameId]: !diagOpen }))}
                            className={`underline ${hasDiag ? "text-amber-100" : "text-white/65"} hover:text-white`}
                          >
                            {diagOpen ? "Hide diagnostics" : hasDiag ? `Diagnostics${match.failureCount ? ` (${match.failureCount})` : ""}` : "Diagnostics"}
                          </button>
                        </div>
                      </div>
                      {match.failure && <p className="text-xs text-amber-100">{match.failure}</p>}
                      {diagOpen && <PuzzlerMatchDiagnosticsPanel gameId={match.gameId} />}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Tab 3: Play */}
          {activeSection === "play" && (
            playable ? (
              <MatchForm
                key={selectedVersion.digest + selectedVersion.status}
                version={selectedVersion}
                agents={castAgents}
                models={availableModels}
                houseDefault={houseDefault}
                loadingChoices={agentsQuery.isPending || modelsQuery.isPending}
                canProduce={canProduce}
              />
            ) : (
              <div className="rounded-lg border border-white/10 bg-white/[0.02] p-6 text-sm text-white/70">
                Check the rules for this candidate version on the{" "}
                <Link href={sectionHref(game.slug, "overview", requestedDigest || undefined)} className="text-cyan-100 underline">
                  Overview tab
                </Link>{" "}
                before starting a playtest.
              </div>
            )
          )}

          {/* Tab 4: Presentation */}
          {activeSection === "presentation" && (
            <PuzzlerPresentationStudio
              key={selectedVersion.digest}
              slug={game.slug}
              version={selectedVersion}
              matches={recordingsQuery.isPlaceholderData ? [] : matches}
              loadingMatches={recordingsQuery.isPending || recordingsQuery.isPlaceholderData}
              builds={gameBuilds}
            />
          )}

          {/* Tab 5: Builds */}
          {activeSection === "builds" && (
            <section aria-label="Linked build sessions" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="text-lg font-medium text-white">Codex build sessions</h2>
                <Link
                  href={`/admin/puzzler/builds/new?base=${encodeURIComponent(selectedVersion.digest)}`}
                  className="influence-button-secondary rounded-md px-3.5 py-1.5 text-xs font-medium"
                >
                  + Revise rules
                </Link>
              </div>
              {buildsQuery.isPending && <p role="status" className="text-sm text-white/60">Loading builds…</p>}
              {buildsQuery.isSuccess && gameBuilds.length === 0 && (
                <p className="py-8 text-sm text-white/60">No Codex build sessions linked to this game (it may have been imported as a plugin ZIP).</p>
              )}
              <div className="divide-y divide-white/10 border-y border-white/10">
                {gameBuilds.map(build => {
                  const tone = stageBadgeTone(build.stage);
                  return (
                    <article
                      key={build.id}
                      className="group relative flex flex-wrap items-center justify-between gap-4 py-4 transition hover:bg-white/[0.03] focus-within:bg-white/[0.03] sm:px-3"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className={`rounded-full border px-2 py-0.5 font-medium ${
                            tone === "emerald"
                              ? "border-emerald-400/35 bg-emerald-400/10 text-emerald-100"
                              : tone === "cyan"
                                ? "border-cyan-400/35 bg-cyan-400/10 text-cyan-100"
                                : tone === "amber"
                                  ? "border-amber-400/35 bg-amber-400/10 text-amber-100"
                                  : tone === "red"
                                    ? "border-red-400/35 bg-red-400/10 text-red-100"
                                    : "border-white/15 bg-white/[0.05] text-white/70"
                          }`}>
                            {build.authoringPhase && ["authoring", "compiling", "checking"].includes(build.stage)
                              ? `${stageLabels[build.stage]} · ${authoringPhaseLabels[build.authoringPhase]}`
                              : stageLabels[build.stage]}
                          </span>
                          <span className="font-mono text-white/45">#{build.id.slice(0, 8)}</span>
                          <span className="text-white/50">{new Date(build.createdAt).toLocaleString()}</span>
                        </div>
                        <h3 className="truncate text-base font-medium text-white">
                          <Link
                            href={`/admin/puzzler/builds/${encodeURIComponent(build.id)}`}
                            className="after:absolute after:inset-0 group-hover:text-cyan-100 focus:outline-none"
                          >
                            {buildDisplayName(build)}
                          </Link>
                        </h3>
                        <p className="truncate text-xs text-white/60">{build.live?.liveStep ?? build.brief}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-4 tabular-nums">
                        <span className="font-mono text-xs text-white/80">{costFmt.format(build.estimatedCostUsd)}</span>
                        <span
                          aria-hidden="true"
                          className="text-lg text-white/30 transition group-hover:translate-x-0.5 group-hover:text-white/75"
                        >
                          ›
                        </span>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          )}
          </div>
        </>
      )}

      {lightboxIndex !== null && (
        <SessionImageLightbox
          images={roomImages}
          index={lightboxIndex}
          onIndexChange={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </div>
  );
}
