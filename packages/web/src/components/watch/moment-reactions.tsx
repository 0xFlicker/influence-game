"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { WatchMomentSentiment } from "@influence/engine/watch-tracking";

interface FloatingParticle {
  id: number;
  sentiment: WatchMomentSentiment;
  driftX: number;
}

const PARTICLE_LIFETIME_MS = 780;
const MAX_ACTIVE_PARTICLES = 12;

function ThumbIcon({ direction, size = 16 }: { direction: WatchMomentSentiment; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={direction === "down" ? "rotate-180" : undefined}
    >
      <path d="M7 10v11" />
      <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" />
    </svg>
  );
}

/**
 * Stateless moment-level reaction controls (no filled/toggled button state so
 * users understand each press reacts to the active moment and can be pressed again).
 * Each press spawns a floating-up, wiggling, fading mini-thumb particle above the button.
 */
export function MomentReactions({
  onReact,
  disabled = false,
  theme = "dark",
}: {
  onReact: (sentiment: WatchMomentSentiment) => void;
  disabled?: boolean;
  theme?: "dark" | "light";
}) {
  const [particles, setParticles] = useState<FloatingParticle[]>([]);
  const [announcement, setAnnouncement] = useState("");
  const nextIdRef = useRef(0);
  const lastAnnouncementRef = useRef<{ sentiment: WatchMomentSentiment; count: number } | null>(null);
  const timersRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const trigger = useCallback(
    (sentiment: WatchMomentSentiment) => {
      if (disabled) return;
      onReact(sentiment);
      const id = ++nextIdRef.current;
      // Gentle deterministic horizontal variety so rapid bursts look lively without overlapping identically.
      const driftOffsets = [-5, 4, -2, 6, -4, 2];
      const driftX = driftOffsets[id % driftOffsets.length] ?? 0;
      setParticles((prev) => [...prev.slice(-(MAX_ACTIVE_PARTICLES - 1)), { id, sentiment, driftX }]);
      const previous = lastAnnouncementRef.current;
      const count = previous && previous.sentiment === sentiment ? previous.count + 1 : 1;
      lastAnnouncementRef.current = { sentiment, count };
      const baseAnnouncement = sentiment === "up" ? "Liked this moment" : "Disliked this moment";
      setAnnouncement(count > 1 ? `${baseAnnouncement} (${count})` : baseAnnouncement);
      const timer = window.setTimeout(() => {
        timersRef.current.delete(timer);
        setParticles((prev) => prev.filter((item) => item.id !== id));
      }, PARTICLE_LIFETIME_MS);
      timersRef.current.add(timer);
    },
    [disabled, onReact],
  );

  const isLight = theme === "light";
  const buttonClass = isLight
    ? "relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-zinc-600 transition-transform active:scale-90 hover:bg-black/10 hover:text-zinc-950 focus-visible:outline-2 focus-visible:outline-zinc-900 disabled:opacity-30 disabled:cursor-not-allowed"
    : "relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-white/65 transition-transform active:scale-90 hover:bg-white/10 hover:text-white focus-visible:outline-2 focus-visible:outline-white disabled:opacity-25 disabled:cursor-not-allowed";

  return (
    <div
      data-moment-reactions
      className="relative flex shrink-0 items-center gap-0.5 overflow-visible"
      onClick={(event) => event.stopPropagation()}
    >
      {(["up", "down"] as const).map((sentiment) => {
        const label = sentiment === "up" ? "Like this moment" : "Dislike this moment";
        const ownParticles = particles.filter((item) => item.sentiment === sentiment);
        return (
          <div key={sentiment} className="relative overflow-visible">
            <button
              type="button"
              disabled={disabled}
              aria-label={label}
              title={label}
              data-moment-reaction={sentiment}
              onClick={() => trigger(sentiment)}
              className={buttonClass}
            >
              <ThumbIcon direction={sentiment} />
            </button>
            {ownParticles.map((particle) => (
              <span
                key={particle.id}
                aria-hidden="true"
                data-moment-reaction-particle={sentiment}
                style={{ ["--reaction-drift-x" as string]: `${particle.driftX}px` }}
                className={`house-moment-float pointer-events-none absolute bottom-full left-1/2 z-50 -ml-2 mb-0.5 ${
                  sentiment === "up"
                    ? isLight
                      ? "text-emerald-600"
                      : "text-emerald-300"
                    : isLight
                      ? "text-rose-600"
                      : "text-rose-300"
                }`}
              >
                <ThumbIcon direction={sentiment} size={15} />
              </span>
            ))}
          </div>
        );
      })}
      <span className="sr-only" role="status" aria-live="polite">
        {announcement}
      </span>
    </div>
  );
}
