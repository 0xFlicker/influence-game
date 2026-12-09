import Link from "next/link";
import { GameSiteEntry } from "./game-site-entry";
import {
  HouseColdStartError,
  HouseWakeNotice,
  type ColdStartThresholds,
} from "@/components/cold-start/house-cold-start";
import "@/app/games/episodes.css";

export function GameEntrySkeleton({
  results = false,
  showBackLink = false,
  backHref = "/games",
  thresholds,
}: {
  results?: boolean;
  showBackLink?: boolean;
  backHref?: string;
  thresholds?: ColdStartThresholds;
}) {
  if (results) {
    return (
      <section className="space-y-6" role="status" aria-label="Loading results">
        <HouseWakeNotice
          active
          variant="bar"
          subject="the results"
          initialLabel="Opening game results…"
          thresholds={thresholds}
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
    <section
      className="episode-landing"
      role="status"
      aria-label="Loading game"
      data-testid="game-entry-loading"
    >
      <div className="episode-watch-bar" data-testid="game-entry-loading-bar">
        {showBackLink ? (
          <Link href={backHref} className="episode-back-link">
            ← All games
          </Link>
        ) : (
          <span className="episode-back-link" aria-hidden="true">
            <span className="episode-skeleton-bar episode-entry-skeleton-pulse episode-entry-skeleton-back" />
          </span>
        )}
        <span
          className="episode-game-logo episode-skeleton-bar episode-entry-skeleton-pulse"
          aria-hidden="true"
        />
        <span className="episode-eyebrow episode-eyebrow-skeleton" aria-hidden="true">
          <span className="episode-skeleton-bar episode-entry-skeleton-pulse" />
        </span>
      </div>

      <div className="episode-landing-media" data-testid="game-entry-loading-media">
        <div
          className="episode-entry-skeleton-stage"
          data-testid="game-entry-loading-stage"
          aria-hidden="true"
        />
        <div className="episode-entry-skeleton-status" data-testid="game-entry-loading-status">
          <HouseWakeNotice
            active
            variant="bar"
            subject="this game"
            initialLabel="Opening game room…"
            thresholds={thresholds}
          />
        </div>
      </div>

      <div
        className="episode-watch-header"
        data-testid="game-entry-loading-header"
        aria-hidden="true"
      >
        <div className="episode-watch-copy">
          <div className="episode-skeleton-bar episode-entry-skeleton-pulse episode-entry-skeleton-title" />
          <div className="episode-skeleton-bar episode-entry-skeleton-pulse episode-entry-skeleton-description" />
          <div className="episode-skeleton-bar episode-entry-skeleton-pulse episode-entry-skeleton-description-short" />
        </div>
        <div className="episode-watch-share">
          <div className="episode-skeleton-bar episode-entry-skeleton-pulse episode-entry-skeleton-share" />
        </div>
      </div>

      <div
        className="episode-landing-actions"
        data-testid="game-entry-loading-actions"
        aria-hidden="true"
      >
        <div className="episode-skeleton-bar episode-entry-skeleton-pulse episode-entry-skeleton-action episode-entry-skeleton-action-primary" />
        <div className="episode-skeleton-bar episode-entry-skeleton-pulse episode-entry-skeleton-action" />
        <div className="episode-skeleton-bar episode-entry-skeleton-pulse episode-entry-skeleton-action" />
      </div>

      <div className="episode-info" aria-hidden="true">
        <div className="episode-skeleton-bar episode-entry-skeleton-pulse episode-entry-skeleton-info" />
      </div>
    </section>
  );
}

export function GameEntryLoading({
  results = false,
  thresholds,
}: {
  results?: boolean;
  thresholds?: ColdStartThresholds;
}) {
  if (results) {
    return (
      <GameSiteEntry>
        <Link href="/games" className="mb-5 inline-block text-sm text-white/70">← All games</Link>
        <GameEntrySkeleton results thresholds={thresholds} />
      </GameSiteEntry>
    );
  }
  return (
    <GameSiteEntry>
      <GameEntrySkeleton showBackLink thresholds={thresholds} />
    </GameSiteEntry>
  );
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
