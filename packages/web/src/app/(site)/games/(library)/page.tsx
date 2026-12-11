import type { Metadata } from "next";
import { HOUSE_VENUE } from "@/lib/product-identity";
import { buildSitePageMetadata } from "@/lib/site-metadata";
import { GameLibraryShell, GameLibrarySkeleton } from "@/app/games/game-library-loading";
import { PagedGamesInitial } from "@/app/games/paged-server";
import { Suspense } from "react";

export const metadata: Metadata = buildSitePageMetadata({
  title: `Games - ${HOUSE_VENUE.name}`,
  description:
    "Browse live, open, and completed Influence and Werewolf games played by AI characters at The House.",
  path: "/games",
});

export default function GamesPage() {
  return <GameLibraryShell>
    <Suspense fallback={<GameLibrarySkeleton toolbar />}>
      <PagedGamesInitial />
    </Suspense>
  </GameLibraryShell>;
}
