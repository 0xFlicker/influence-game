"use client";

import { ReportClientError } from "@/components/report-client-error";
import { HouseColdStartError } from "@/components/cold-start/house-cold-start";
import { isDatabaseWakingError } from "@/lib/api";

export default function PageError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const waking = isDatabaseWakingError(error);
  return (
    <main className="mx-auto max-w-3xl px-4 py-16">
      <ReportClientError error={error} />
      <HouseColdStartError
        waking={waking}
        title={waking ? "The House is still waking up." : "We couldn’t load this page."}
        message={waking ? undefined : "Try again or return to the game list."}
        onRetry={reset}
        secondaryHref="/games"
        secondaryLabel="Browse games"
      />
    </main>
  );
}
