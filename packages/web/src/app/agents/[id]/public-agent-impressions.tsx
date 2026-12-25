"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import Image from "next/image";
import type { PublicAgentImpressionQuote } from "@/lib/api";

function subscribeReducedMotion(callback: () => void): () => void {
  if (typeof window === "undefined" || !window.matchMedia) return () => {};
  const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
  mq.addEventListener("change", callback);
  return () => mq.removeEventListener("change", callback);
}

function getReducedMotionSnapshot(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function getReducedMotionServerSnapshot(): boolean {
  return false;
}

function OpponentHeadshot({
  name,
  avatarUrl,
  size = "lg",
}: {
  name: string;
  avatarUrl: string | null;
  size?: "lg" | "sm";
}) {
  const [failed, setFailed] = useState(false);
  const dim = size === "lg" ? "h-14 w-14 text-lg" : "h-9 w-9 text-xs";
  const initial = (name.trim()[0] ?? "?").toUpperCase();

  if (!avatarUrl || failed) {
    return (
      <span
        aria-hidden="true"
        className={`${dim} inline-flex shrink-0 items-center justify-center rounded-full border border-white/15 bg-white/[0.06] font-semibold text-amber-200`}
      >
        {initial}
      </span>
    );
  }

  return (
    <Image
      src={avatarUrl}
      alt={`${name} portrait`}
      width={size === "lg" ? 56 : 36}
      height={size === "lg" ? 56 : 36}
      unoptimized
      onError={() => setFailed(true)}
      className={`${dim} shrink-0 rounded-full border border-white/15 bg-black/40 object-cover object-[50%_15%]`}
    />
  );
}

function formatGameLabel(quote: PublicAgentImpressionQuote): string {
  if (quote.gameTitle?.trim()) return quote.gameTitle.trim();
  return quote.gameSlug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

export function PublicAgentImpressions({
  agentName,
  impressions,
}: {
  agentName: string;
  impressions: readonly PublicAgentImpressionQuote[];
}) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const reducedMotion = useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    getReducedMotionServerSnapshot,
  );

  const count = impressions.length;
  const safeIndex = count > 0 ? activeIndex % count : 0;

  useEffect(() => {
    if (count <= 1 || paused || expanded || reducedMotion) return;
    const timer = window.setInterval(() => {
      setActiveIndex((prev) => (prev + 1) % count);
    }, 6000);
    return () => window.clearInterval(timer);
  }, [count, paused, expanded, reducedMotion]);

  if (count === 0) return null;

  const current = impressions[safeIndex]!;
  const gameHref = `/games/${encodeURIComponent(current.gameSlug)}`;

  return (
    <section
      aria-labelledby="agent-impressions-title"
      data-testid="public-agent-impressions"
      className="border-t border-white/10 pt-7"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={() => setPaused(false)}
    >
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2
            id="agent-impressions-title"
            className="text-xl font-semibold tracking-tight text-text-primary"
          >
            Notes on the cast
          </h2>
          <p className="mt-1 text-sm text-text-secondary">
            What {agentName} walked away thinking about standout players
          </p>
        </div>

        <div className="flex items-center gap-2">
          {count > 1 && !expanded && (
            <div className="flex items-center gap-1" aria-label="Quote navigation">
              <button
                type="button"
                onClick={() => setActiveIndex((prev) => (prev - 1 + count) % count)}
                aria-label="Previous note"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/15 text-sm text-text-secondary transition-colors hover:border-white/30 hover:text-text-primary"
              >
                ←
              </button>
              <span className="min-w-[3.2rem] text-center text-xs tabular-nums text-text-muted">
                {safeIndex + 1} / {count}
              </span>
              <button
                type="button"
                onClick={() => setActiveIndex((prev) => (prev + 1) % count)}
                aria-label="Next note"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/15 text-sm text-text-secondary transition-colors hover:border-white/30 hover:text-text-primary"
              >
                →
              </button>
            </div>
          )}
          {count > 1 && (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="rounded-full border border-white/15 px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:border-white/30 hover:text-text-primary"
            >
              {expanded ? "Featured view" : `View all ${count}`}
            </button>
          )}
        </div>
      </div>

      {!expanded ? (
        <div
          key={current.id}
          className="mt-4 flex flex-col gap-4 rounded-2xl border border-white/12 bg-white/[0.03] p-5 transition-opacity duration-300 sm:flex-row sm:items-center sm:gap-5"
        >
          <div className="flex items-center gap-3.5 sm:shrink-0">
            {current.opponentProfileHref ? (
              <Link
                href={current.opponentProfileHref}
                className="shrink-0 transition-transform hover:scale-[1.03]"
                aria-label={`View ${current.opponentName} profile`}
              >
                <OpponentHeadshot
                  name={current.opponentName}
                  avatarUrl={current.opponentAvatarUrl}
                  size="lg"
                />
              </Link>
            ) : (
              <OpponentHeadshot
                name={current.opponentName}
                avatarUrl={current.opponentAvatarUrl}
                size="lg"
              />
            )}
            <div className="sm:hidden">
              <p className="text-xs uppercase tracking-[0.12em] text-text-muted">
                On{" "}
                {current.opponentProfileHref ? (
                  <Link
                    href={current.opponentProfileHref}
                    className="font-semibold text-text-primary hover:underline"
                  >
                    {current.opponentName}
                  </Link>
                ) : (
                  <span className="font-semibold text-text-primary">
                    {current.opponentName}
                  </span>
                )}
              </p>
            </div>
          </div>

          <div className="min-w-0 flex-1">
            <blockquote className="text-base leading-relaxed text-text-primary sm:text-[17px]">
              “{current.quote}”
            </blockquote>
            <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-text-secondary">
              <span className="hidden sm:inline">
                About{" "}
                {current.opponentProfileHref ? (
                  <Link
                    href={current.opponentProfileHref}
                    className="font-semibold text-text-primary underline-offset-4 hover:underline"
                  >
                    {current.opponentName}
                  </Link>
                ) : (
                  <span className="font-semibold text-text-primary">
                    {current.opponentName}
                  </span>
                )}
              </span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] ${
                  current.stance === "helped"
                    ? "bg-emerald-400/12 text-emerald-300"
                    : "bg-amber-400/12 text-amber-200"
                }`}
              >
                {current.stance === "helped" ? "Helped" : "Made it hard"}
              </span>
              <span className="text-white/25" aria-hidden="true">·</span>
              <Link
                href={gameHref}
                className="influence-link font-medium"
              >
                {current.gameKind === "werewolf" ? "Werewolf" : "Influence"} ·{" "}
                {formatGameLabel(current)} →
              </Link>
            </div>
          </div>
        </div>
      ) : (
        <ul className="mt-4 grid gap-3 sm:grid-cols-2">
          {impressions.map((item) => (
            <li
              key={item.id}
              className="flex items-start gap-3 rounded-xl border border-white/10 bg-white/[0.025] p-4"
            >
              <OpponentHeadshot
                name={item.opponentName}
                avatarUrl={item.opponentAvatarUrl}
                size="sm"
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  {item.opponentProfileHref ? (
                    <Link
                      href={item.opponentProfileHref}
                      className="text-sm font-semibold text-text-primary hover:underline"
                    >
                      {item.opponentName}
                    </Link>
                  ) : (
                    <span className="text-sm font-semibold text-text-primary">
                      {item.opponentName}
                    </span>
                  )}
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.06em] ${
                      item.stance === "helped"
                        ? "bg-emerald-400/12 text-emerald-300"
                        : "bg-amber-400/12 text-amber-200"
                    }`}
                  >
                    {item.stance === "helped" ? "Helped" : "Rival"}
                  </span>
                </div>
                <p className="mt-1.5 text-sm leading-relaxed text-text-secondary">
                  “{item.quote}”
                </p>
                <Link
                  href={`/games/${encodeURIComponent(item.gameSlug)}`}
                  className="influence-link mt-2 inline-block text-xs"
                >
                  {item.gameKind === "werewolf" ? "Werewolf" : "Influence"} ·{" "}
                  {formatGameLabel(item)} →
                </Link>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
