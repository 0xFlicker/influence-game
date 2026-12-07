import type { ReactNode } from "react";
import { Nav } from "@/components/nav";
import { HouseWakeNotice } from "@/components/cold-start/house-cold-start";
import "./episodes.css";

export function GameLibraryShell({ children }: { children: ReactNode }) {
  return <div className="game-library-page min-h-screen flex flex-col">
    <Nav />
    <main className="game-library-content">
      <h1 className="mb-2 text-3xl font-semibold tracking-tight">Every room has a story.</h1>
      <p className="influence-copy mb-8">Find a House game to enter. Find an episode to get lost in.</p>
      {children}
    </main>
  </div>;
}

export function GameLibrarySkeleton({
  shelf,
  grid = false,
  toolbar = false,
  showWakeBar,
}: {
  shelf?: string;
  grid?: boolean;
  toolbar?: boolean;
  showWakeBar?: boolean;
}) {
  const renderWakeBar = showWakeBar ?? (toolbar || grid || !shelf);
  return <section className="episode-shelf" role="status" aria-label={shelf ? `Loading ${shelf} games` : "Loading games"}>
    {renderWakeBar && (
      <div className="mb-6">
        <HouseWakeNotice
          active
          variant="bar"
          subject="the game library"
          initialLabel="Loading the game library…"
        />
      </div>
    )}
    {toolbar && <div className="episode-library-toolbar" aria-hidden="true">
      <span className="episode-skeleton-bar h-[46px] w-full sm:flex-1" />
      {[0, 1, 2].map(index => <span key={index} className="episode-skeleton-bar h-[46px] w-28 flex-1 sm:flex-none" />)}
    </div>}
    {shelf && <div className="episode-shelf-heading">
      <h2>{shelf}</h2>
      {!renderWakeBar && (
        <HouseWakeNotice
          active
          variant="inline"
          subject={`${shelf.toLowerCase()} games`}
          initialLabel="Loading…"
        />
      )}
    </div>}
    <div className={grid ? "episode-grid" : "episode-rail episode-skeleton-rail"} aria-hidden="true">
      {[0, 1, 2, 3].map(index => <div key={index} className="episode-skeleton">
        <div className="episode-skeleton-artwork" />
        <div className="space-y-2.5 px-4 pt-3.5 pb-4">
          <div className="episode-skeleton-bar h-6 w-2/3" />
          <div className="episode-skeleton-bar h-3.5 w-full" />
          <div className="episode-skeleton-bar h-3.5 w-4/5" />
          <div className="pt-2 flex gap-2">
            <div className="episode-skeleton-bar h-11 w-28" />
            <div className="episode-skeleton-bar h-11 w-20" />
          </div>
        </div>
      </div>)}
    </div>
  </section>;
}
