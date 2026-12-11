import { useState } from "react";
import type { ExplorerNav } from "../types.js";
import {
  asArray,
  asRecord,
  asString,
  formatGameKind,
  formatShortDate,
  statusPillClass,
} from "../../shared/data-helpers.js";
import {
  HOUSE_STATIC_ASSETS,
  resolveGameCardVisual,
  resolveHouseAssetUrl,
} from "../../shared/visual-helpers.js";
import { CastAvatarStrip, HouseHeroBanner } from "../../shared/visual-components.js";

export function GamesCatalogView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const games = asArray(data.games)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const collection = asString(data.collection) ?? "public";
  const [kindFilter, setKindFilter] = useState<"all" | "influence" | "werewolf">("all");

  const visibleGames = games.filter(game => {
    if (kindFilter === "all") return true;
    return game.gameKind === kindFilter;
  });

  const headerBackdrop = resolveHouseAssetUrl(
    kindFilter === "werewolf"
      ? HOUSE_STATIC_ASSETS.werewolfBackdrop
      : HOUSE_STATIC_ASSETS.houseHallBackdrop,
    nav.webOrigin,
  );

  return (
    <div className="stack">
      <HouseHeroBanner
        compact
        backdropUrl={headerBackdrop}
        gameKind={kindFilter === "werewolf" ? "werewolf" : "influence"}
      >
        <div className="row-between">
          <div className="row">
            <h2 className="section-title">House Games</h2>
            <span className="pill">{collection}</span>
            <span className="subtle">{visibleGames.length} shown</span>
          </div>
          <div className="row">
            {nav.features.canCallTools ? (
              <>
                <button
                  type="button"
                  className="btn btn-chip"
                  aria-pressed={collection === "public"}
                  onClick={() => void nav.openCatalog("public")}
                >
                  Public
                </button>
                <button
                  type="button"
                  className="btn btn-chip"
                  aria-pressed={collection === "mine"}
                  onClick={() => void nav.openCatalog("mine")}
                >
                  My Games
                </button>
              </>
            ) : null}
            {(["all", "influence", "werewolf"] as const).map(kind => (
              <button
                key={kind}
                type="button"
                className="btn btn-chip"
                aria-pressed={kindFilter === kind}
                onClick={() => setKindFilter(kind)}
              >
                {kind === "all" ? "All" : formatGameKind(kind)}
              </button>
            ))}
          </div>
        </div>
      </HouseHeroBanner>

      {visibleGames.length === 0 ? (
        <div className="card empty-state">
          <p className="muted">No House games matched this filter.</p>
        </div>
      ) : (
        <div className="grid-2">
          {visibleGames.map(game => {
            const gameId = asString(game.id);
            const slug = asString(game.slug) ?? gameId ?? "game";
            const title = asString(game.title) ?? slug;
            const status = asString(game.status) ?? "unknown";
            const gameKind = asString(game.gameKind) ?? "influence";
            const createdAt = formatShortDate(game.createdAt);
            const href = asString(game.href);
            const lobbyUrl = href
              ? `${nav.webOrigin}${href.startsWith("/") ? href : `/${href}`}`
              : `${nav.webOrigin}/games/${encodeURIComponent(slug)}`;
            const replayUrl =
              gameKind === "werewolf"
                ? `${nav.webOrigin}/games/${encodeURIComponent(slug)}/replay?audience=mystery`
                : `${nav.webOrigin}/games/${encodeURIComponent(slug)}/replay`;
            const visual = resolveGameCardVisual(
              nav.visuals,
              slug,
              gameKind,
              nav.webOrigin,
            );
            const cardVisual =
              visual.cast.length > 0 || nav.visuals?.games?.[slug]
                ? visual
                : gameId
                  ? resolveGameCardVisual(nav.visuals, gameId, gameKind, nav.webOrigin)
                  : visual;

            return (
              <article
                key={gameId ?? slug}
                className="episode-card"
                data-game-kind={gameKind === "werewolf" ? "werewolf" : "influence"}
              >
                <div className="episode-card-media">
                  <img
                    src={cardVisual.backdropUrl}
                    alt=""
                    aria-hidden="true"
                    className="episode-card-bg"
                  />
                  <div className="episode-card-vignette" aria-hidden="true" />
                  <div className="episode-card-top">
                    <span
                      className={`brand-mark ${
                        gameKind === "werewolf" ? "brand-mark-werewolf" : "brand-mark-influence"
                      }`}
                    >
                      {formatGameKind(gameKind)}
                    </span>
                    <span className={statusPillClass(status)}>{status.replace(/_/g, " ")}</span>
                  </div>
                  {cardVisual.cast.length > 0 ? (
                    <div className="episode-card-cast">
                      <CastAvatarStrip
                        cast={cardVisual.cast}
                        webOrigin={nav.webOrigin}
                        maxVisible={5}
                        size="sm"
                      />
                    </div>
                  ) : null}
                </div>

                <div className="episode-card-body">
                  <div>
                    <h3
                      className="episode-card-title"
                      title={slug !== title ? `${title} (${slug})` : title}
                    >
                      {title}
                    </h3>
                    {createdAt ? <span className="subtle">{createdAt}</span> : null}
                  </div>
                  <div className="row" style={{ marginTop: "auto" }}>
                    {nav.features.canCallTools ? (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void nav.openGame(slug, gameKind)}
                      >
                        Inspect
                      </button>
                    ) : null}
                    {nav.features.canCallTools && gameKind === "influence" && status !== "waiting" ? (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void nav.openRoundFacts(slug, 1)}
                      >
                        Rounds
                      </button>
                    ) : null}
                    {status === "waiting" ? (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => void nav.openExternal(lobbyUrl)}
                      >
                        Open Lobby ↗
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() =>
                          void nav.openReplay({
                            slug,
                            title,
                            gameKind,
                            ...(gameKind === "werewolf" ? { audience: "mystery" } : {}),
                            canonicalUrl: replayUrl,
                          })
                        }
                      >
                        {status === "in_progress" ? "Watch Live" : "Watch Replay"}
                      </button>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
