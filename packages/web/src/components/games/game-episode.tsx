import Link from "next/link";
import type { ReactNode } from "react";
import { GameLogo } from "../game-logo";
import type { BrandedGame } from "@/lib/game-brand";
import "@/app/games/episodes.css";

export function GameEpisode({
  gameKind,
  eyebrow,
  title,
  description,
  media,
  actions,
  information,
  notice,
  share,
  backHref = "/games",
}: {
  gameKind: BrandedGame;
  eyebrow: string;
  title: string;
  description: string;
  media: ReactNode;
  actions: ReactNode;
  information: ReactNode;
  notice?: ReactNode;
  share?: ReactNode;
  backHref?: string;
}) {
  return (
    <section className="episode-landing">
      <div className="episode-watch-bar">
        <Link href={backHref} className="episode-back-link">
          ← All games
        </Link>
        <GameLogo game={gameKind} className="episode-game-logo" />
        <span className="episode-eyebrow">{eyebrow}</span>
      </div>

      <div className="episode-landing-media">{media}</div>
      {notice}

      <div className="episode-watch-header">
        <div className="episode-watch-copy">
          <h1>{title}</h1>
          <p className="episode-description">{description}</p>
        </div>
        {share && <div className="episode-watch-share">{share}</div>}
      </div>

      <div className="episode-landing-actions">{actions}</div>
      <details className="episode-info">
        <summary>Game information</summary>
        {information}
      </details>
    </section>
  );
}
