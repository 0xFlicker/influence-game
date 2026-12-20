import { Suspense } from "react";
import { PuzzlerDirectory } from "@/components/games/puzzler/puzzler-directory";

export default function Page() {
  return (
    <Suspense fallback={<div className="mx-auto max-w-6xl px-6 py-8 text-sm text-white/60">Loading Puzzler library…</div>}>
      <PuzzlerDirectory />
    </Suspense>
  );
}
