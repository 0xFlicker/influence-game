import { Suspense } from "react";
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
    <Suspense fallback={<div className="mx-auto max-w-6xl px-6 py-8 text-sm text-white/60">Loading Puzzler game…</div>}>
      <PuzzlerGameWorkspace key={slug} slug={decodeURIComponent(slug)}>
        {children}
      </PuzzlerGameWorkspace>
    </Suspense>
  );
}
