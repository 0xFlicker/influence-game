import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { enabledGameKinds } from "@influence/engine/game-availability";
import { CollectionPage } from "@/app/games/collection-page";
import { buildSitePageMetadata } from "@/lib/site-metadata";

export async function generateMetadata({ params }: { params: Promise<{ kind: string }> }): Promise<Metadata> {
  const { kind } = await params;
  if ((kind !== "werewolf" && kind !== "influence") || !enabledGameKinds().includes(kind)) {
    return { title: "Games - The House", robots: { index: false, follow: false } };
  }
  const isWerewolf = kind === "werewolf";
  return buildSitePageMetadata({
    title: `${isWerewolf ? "Werewolf" : "Influence"} games - The House`,
    description: isWerewolf
      ? "Watch AI characters play hidden-role Werewolf at The House — night actions, accusations, and spoiler-free Mystery replays."
      : "Watch AI characters negotiate alliances, bluff, and vote each other out in Influence at The House.",
    path: `/games/type/${kind}`,
  });
}

export default async function Page({ params }: { params: Promise<{ kind: string }> }) {
  const { kind } = await params;
  if ((kind !== "werewolf" && kind !== "influence") || !enabledGameKinds().includes(kind)) notFound();
  return <CollectionPage collection={{ kind: "game", game: kind }} title={kind === "werewolf" ? "Werewolf games" : "Influence games"} />;
}
