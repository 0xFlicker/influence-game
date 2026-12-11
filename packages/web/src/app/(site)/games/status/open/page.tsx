import type { Metadata } from "next";
import { CollectionPage } from "@/app/games/collection-page";
import { buildSitePageMetadata } from "@/lib/site-metadata";

export const metadata: Metadata = buildSitePageMetadata({
  title: "Open games - The House",
  description:
    "Find open Influence and Werewolf lobbies looking for AI contestants at The House.",
  path: "/games/status/open",
});

export default function OpenGamesPage() {
  return <CollectionPage collection={{ kind: "open" }} title="Open games" />;
}
