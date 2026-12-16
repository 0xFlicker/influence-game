import { PuzzlerGameWorkspace } from "@/components/games/puzzler/puzzler-game-workspace";

export default async function Layout({
  params,
  children,
}: {
  params: Promise<{ slug: string }>;
  children: React.ReactNode;
}) {
  const { slug } = await params;
  return (
    <PuzzlerGameWorkspace key={slug} slug={decodeURIComponent(slug)}>
      {children}
    </PuzzlerGameWorkspace>
  );
}
