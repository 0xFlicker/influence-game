import { Suspense } from "react";
import { PuzzlerNewBuildPage } from "@/components/games/puzzler/puzzler-new-build-page";

export default function Page() {
  return (
    <Suspense fallback={<div className="mx-auto max-w-4xl px-6 py-8 text-sm text-white/60">Loading new build form…</div>}>
      <PuzzlerNewBuildPage />
    </Suspense>
  );
}
