import { Suspense } from "react";
import { PuzzlerBuildSessionPage } from "@/components/games/puzzler/build-session-harness";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <Suspense fallback={<div className="mx-auto max-w-5xl px-6 py-8 text-sm text-white/60">Loading build session…</div>}>
      <PuzzlerBuildSessionPage key={id} buildId={decodeURIComponent(id)} />
    </Suspense>
  );
}
