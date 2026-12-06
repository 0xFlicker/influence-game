"use client";

import { useQuery } from "@tanstack/react-query";
import { GameEntrySkeleton } from "@/components/games/game-entry-loading";
import { HouseColdStartError } from "@/components/cold-start/house-cold-start";
import { getGame, isDatabaseWakingError, type GameDetail } from "@/lib/api";
import { CompletedResultsReview } from "./completed-results-review";

export function InfluenceResultsEntry({ slug, initialGame }: { slug: string; initialGame?: GameDetail }) {
  const query = useQuery({
    queryKey: ["influence-results-game", slug],
    queryFn: ({ signal }) => getGame(slug, signal),
    initialData: initialGame,
    enabled: !initialGame,
    retry: false,
  });

  if (query.data) return <CompletedResultsReview gameId={query.data.slug} game={query.data} />;
  if (query.error) {
    const waking = isDatabaseWakingError(query.error);
    return <HouseColdStartError
      waking={waking}
      title={waking ? "The House is still waking up." : "Could not load game results."}
      message={waking ? undefined : query.error.message}
      onRetry={() => void query.refetch()}
      secondaryHref="/games"
      secondaryLabel="Browse games"
    />;
  }
  return <GameEntrySkeleton results />;
}
