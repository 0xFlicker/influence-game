"use client";

import type { ReactNode } from "react";

/**
 * Sampled cross-dissolve wrapper shared by live/replay viewers, Studio, and Remotion export.
 * Renders the outgoing stage settled underneath at full opacity while the incoming stage
 * dissolves cleanly in on top (0 -> 1) on the shared director clock.
 */
export function StageCrossDissolve({
  progress,
  outgoing,
  incoming,
}: {
  progress: number;
  outgoing: ReactNode;
  incoming: ReactNode;
}) {
  if (progress >= 1 || !outgoing) {
    return <>{incoming}</>;
  }
  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden" data-stage-dissolve>
      <div
        data-stage-dissolve-outgoing
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 flex min-h-0 flex-col overflow-hidden"
        style={{ opacity: 1 }}
      >
        {outgoing}
      </div>
      <div
        data-stage-dissolve-incoming
        className="relative z-10 flex min-h-0 flex-1 flex-col overflow-hidden"
        style={{ opacity: progress }}
      >
        {incoming}
      </div>
    </div>
  );
}
