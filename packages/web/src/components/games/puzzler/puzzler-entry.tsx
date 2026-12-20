"use client";
import Link from "next/link";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AUTH_GENERATION_KEY, useAuth } from "../../../hooks/use-auth";
import { ApiError } from "../../../lib/api";
import { gameHref, gameResultsHref } from "../../../lib/game-links";
import { GameEntryError } from "../game-entry-loading";
import { GameSiteEntry } from "../game-site-entry";
import { getPuzzlerSource } from "../../../lib/puzzler-api";
import { presentationEditorPath } from "../../../lib/puzzler-replay-paths";
import { PuzzlerMatchDiagnosticsPanel } from "./match-diagnostics";
import { PuzzlerPlayer, type ViewedMoment } from "./puzzler-player";

export function PuzzlerEntry({ gameId, slug, results = false }: { gameId: string; slug: string; results?: boolean }) {
  const auth = useAuth();
  const [playing, setPlaying] = useState<ViewedMoment | null>(null);
  const operator = auth.authenticated && !!auth.account?.permissions.includes("manage_competitions");
  const generation = operator && typeof window !== "undefined" ? localStorage.getItem(AUTH_GENERATION_KEY) : null;
  const query = useQuery({
    queryKey: ["puzzler-source", gameId, "combined", auth.account?.id, generation],
    queryFn: ({ signal }) => getPuzzlerSource(gameId, "combined", signal),
    enabled: operator,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchInterval: (q) => {
      const status = q.state.data?.status;
      return status === "running" || status === "ready" ? 2500 : false;
    },
  });
  if (!operator || (query.error instanceof ApiError && [401, 403, 404].includes(query.error.status))) {
    return <GameEntryError missing onRetry={() => void query.refetch()} />;
  }
  const source = query.isSuccess && query.isFetchedAfterMount ? query.data : undefined;
  const selectedIds = results && source ? source.moments.filter(moment => moment.scene.kind === "results").map(moment => moment.id) : undefined;
  const isLive = source?.status === "running" || source?.status === "ready";
  return <GameSiteEntry><main className="mx-auto w-full max-w-7xl space-y-6 px-4 py-8 sm:px-8">
    <nav className="flex flex-wrap gap-5 text-sm text-white/60"><Link href="/admin/puzzler">← Puzzler library</Link><Link href={gameHref(slug)}>Watch</Link><Link href={gameResultsHref(slug)}>Results</Link></nav>
    <header><p className="text-xs uppercase tracking-[.2em] text-cyan-100/60">The House · Puzzler</p><h1 className="mt-3 text-3xl font-semibold">{source?.moments[0]?.scene.title ?? "House competition"}</h1><p className="mt-2 text-white/55">Follow the players, their conversations, and each accepted play.</p></header>
    {query.error && <div className="space-y-4">
      <p role="alert" className="text-red-200">{query.error.message} <button className="underline" onClick={() => void query.refetch()}>Try again</button></p>
      <PuzzlerMatchDiagnosticsPanel gameId={gameId} />
    </div>}
    {!source && !query.error && <p role="status">Preparing the replay…</p>}
    {source && <>
      <div className="rounded-xl border border-white/10 bg-black shadow-xl">
        {results && !selectedIds?.length ? (
          <div className="space-y-4 p-8">
            <p>{source.status === "interrupted" ? "This match was interrupted before completing a result." : "This match has no completed result yet."}</p>
            {source.status === "interrupted" && <PuzzlerMatchDiagnosticsPanel gameId={gameId} />}
          </div>
        ) :
          <PuzzlerPlayer source={source} selectedIds={selectedIds} onMoment={setPlaying} live={isLive} />}
      </div>
      <footer className="flex flex-wrap items-center justify-between gap-3 text-sm text-white/65">
        <span>{source.status} · {source.moments.length} accepted moments</span>
        {source.status === "completed" && playing && playing.sourceDigest === source.sourceDigest &&
          <Link className="font-medium text-cyan-100 underline" href={presentationEditorPath(gameId,
            {moment: playing.momentId, revision: playing.sourceDigest, audience: "combined"})}>Edit this moment</Link>}
        <button className="underline" onClick={() => void query.refetch()}>Refresh accepted play</button>
      </footer>
      {source.status === "interrupted" && !results && <PuzzlerMatchDiagnosticsPanel gameId={gameId} />}
    </>}
  </main></GameSiteEntry>;
}
