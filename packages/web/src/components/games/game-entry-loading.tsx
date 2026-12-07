import Link from "next/link";
import { GameSiteEntry } from "./game-site-entry";
import { HouseColdStartError, HouseWakeNotice } from "@/components/cold-start/house-cold-start";

export function GameEntrySkeleton({ results = false }: { results?: boolean }) {
  if (results) {
    return (
      <section className="space-y-6" role="status" aria-label="Loading results">
        <HouseWakeNotice
          active
          variant="bar"
          subject="the results"
          initialLabel="Opening game results…"
        />
        <div className="influence-panel rounded-xl" aria-hidden="true">
          <div className="grid min-h-48 gap-4 p-6 sm:p-8">
            <div className="motion-safe:animate-pulse space-y-3.5 self-center">
              <div className="h-3.5 w-28 rounded bg-white/10" />
              <div className="h-9 w-2/3 max-w-md rounded bg-white/10" />
              <div className="h-4 w-4/5 max-w-lg rounded bg-white/10" />
              <div className="flex gap-3 pt-1">
                <div className="h-11 w-36 rounded-lg bg-white/10" />
                <div className="h-11 w-32 rounded-lg bg-white/10" />
              </div>
            </div>
          </div>
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4" aria-hidden="true">
          {[0, 1, 2, 3].map(index => (
            <div key={index} className="influence-panel h-36 rounded-xl motion-safe:animate-pulse sm:h-40" />
          ))}
        </div>
      </section>
    );
  }

  return (
    <section className="mx-auto max-w-[1040px] space-y-5" role="status" aria-label="Loading game">
      <HouseWakeNotice
        active
        variant="bar"
        subject="this game"
        initialLabel="Opening game room…"
      />
      <div className="motion-safe:animate-pulse space-y-3.5" aria-hidden="true">
        <div className="h-[42px] w-[155px] rounded bg-white/10" />
        <div className="h-3.5 w-44 rounded bg-white/10" />
        <div className="h-11 w-3/4 max-w-lg rounded bg-white/10" />
        <div className="h-4 w-5/6 max-w-2xl rounded bg-white/10" />
      </div>
      <div
        className="aspect-video w-full rounded-[14px] border border-white/10 bg-[#141419] motion-safe:animate-pulse"
        aria-hidden="true"
      />
      <div className="flex flex-wrap gap-3 pt-1 motion-safe:animate-pulse" aria-hidden="true">
        <div className="h-12 w-36 rounded-lg bg-white/10" />
        <div className="h-12 w-32 rounded-lg bg-white/10" />
        <div className="h-12 w-36 rounded-lg bg-white/10" />
      </div>
    </section>
  );
}

export function GameEntryLoading({ results = false }: { results?: boolean }) {
  return <GameSiteEntry>
    <Link href="/games" className="mb-5 inline-block text-sm text-white/70">← All games</Link>
    <GameEntrySkeleton results={results} />
  </GameSiteEntry>;
}

export function GameEntryError({
  onRetry,
  missing = false,
  waking = false,
}: {
  onRetry: () => void;
  missing?: boolean;
  waking?: boolean;
}) {
  return <GameSiteEntry>
    <Link href="/games" className="mb-5 inline-block text-sm text-white/70">← All games</Link>
    <HouseColdStartError
      missing={missing}
      waking={waking}
      title={missing ? "Game not found" : waking ? "The House is still waking up." : "Could not open this game"}
      onRetry={onRetry}
      secondaryHref="/games"
      secondaryLabel="Browse all games"
    />
  </GameSiteEntry>;
}
