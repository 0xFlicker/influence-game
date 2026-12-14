"use client";

import type { ReactNode } from "react";

/**
 * Sampled cross-dissolve wrapper shared by live/replay viewers, Studio, and Remotion export.
 * Keeps a stable wrapper around `incoming` so React never unmounts/remounts the active stage
 * when the dissolve finishes, while rendering `outgoing` settled underneath during 0 <= progress < 1.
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
  const dissolving = progress < 1 && Boolean(outgoing);
  return (
    <div
      className="relative isolate flex min-h-0 flex-1 flex-col overflow-hidden"
      data-stage-dissolve={dissolving ? "" : undefined}
    >
      {dissolving && (
        <div
          data-stage-dissolve-outgoing
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0 isolate flex min-h-0 flex-col overflow-hidden"
          style={{ opacity: 1 }}
        >
          {outgoing}
        </div>
      )}
      <div
        data-stage-dissolve-incoming={dissolving ? "" : undefined}
        className="relative z-10 isolate flex min-h-0 flex-1 flex-col overflow-hidden"
        style={dissolving ? { opacity: progress } : undefined}
      >
        {incoming}
      </div>
    </div>
  );
}
