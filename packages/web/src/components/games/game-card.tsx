"use client";

import Link, { useLinkStatus } from "next/link";
import type { ComponentProps, ReactNode } from "react";
import { GameLogo } from "../game-logo";
import type { BrandedGame } from "@/lib/game-brand";

interface GameCardProps extends Omit<ComponentProps<"article">, "title" | "children"> {
  title: string;
  href: string;
  status: string;
  statusLabel: string;
  gameKind: BrandedGame;
  description: string;
  meta: ReactNode;
  artwork: ReactNode;
  actions?: ReactNode;
  management?: ReactNode;
  watchProgress?: { progressRatio: number; completed: boolean } | null;
  onOpen?: ComponentProps<typeof Link>["onNavigate"];
}

function GameCardPending() {
  const { pending } = useLinkStatus();
  return pending ? <span className="episode-card-pending" role="status">Opening game…</span> : null;
}

export function GameCard({ title, href, status, statusLabel, gameKind, description, meta, artwork, actions, management, watchProgress, onOpen, ...article }: GameCardProps) {
  const progressPct = watchProgress
    ? watchProgress.completed
      ? 100
      : Math.max(2, Math.min(100, Math.round(watchProgress.progressRatio * 100)))
    : null;
  return <article {...article} className={`episode-card ${article.className ?? ""}`}>
    <Link className="episode-card-link" href={href} onNavigate={onOpen}>
      <div className="episode-card-media">
        {artwork}
        <span className={`episode-status episode-status-${status}`}>{statusLabel}</span>
        <GameLogo game={gameKind} className="episode-card-logo" />
        <GameCardPending />
        {progressPct !== null && (
          <div
            className="episode-watch-progress"
            role="progressbar"
            aria-label="Watch progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progressPct}
            data-watch-progress={progressPct}
          >
            <div className="episode-watch-progress-fill" style={{ width: `${progressPct}%` }} />
          </div>
        )}
      </div>
      <div className="episode-copy">
        <h2>{title}</h2>
        <p>{description}</p>
      </div>
    </Link>
    <div className="episode-card-footer">
      {actions && <div className="episode-desktop-actions">{actions}</div>}
      <div className="episode-meta">{meta}</div>
    </div>
    {management && <div className="episode-management">{management}</div>}
  </article>;
}
