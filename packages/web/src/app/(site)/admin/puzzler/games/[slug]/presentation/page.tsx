import { PuzzlerGameWorkspace } from "@/components/games/puzzler/puzzler-game-workspace";

export default async function PuzzlerGamePresentationPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <PuzzlerGameWorkspace slug={slug} />;
}
