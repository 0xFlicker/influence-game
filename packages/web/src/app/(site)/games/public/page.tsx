import type { Metadata } from "next";
import { CollectionPage } from "@/app/games/collection-page";
import { buildSitePageMetadata } from "@/lib/site-metadata";

export const metadata: Metadata = buildSitePageMetadata({
  title: "Public games - The House",
  description:
    "Watch public Influence and Werewolf matches, replays, and highlights at The House.",
  path: "/games/public",
});
export default function Page() { return <CollectionPage collection={{ kind: "public" }} title="Public games" />; }
