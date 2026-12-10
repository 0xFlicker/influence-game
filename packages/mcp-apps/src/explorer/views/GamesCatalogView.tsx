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

  return (
    <div className="stack">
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

      {visibleGames.length === 0 ? (
        <div className="card empty-state">
          <p className="muted">No House games matched this filter.</p>
        </div>
      ) : (
        <div className="grid-2">
          {visibleGames.map(game => {
            const slug = asString(game.slug) ?? asString(game.id) ?? "game";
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

            return (
              <article key={asString(game.id) ?? slug} className="card stack">
                <div className="row-between">
                  <span className="pill">{formatGameKind(gameKind)}</span>
                  <span className={statusPillClass(status)}>{status.replace(/_/g, " ")}</span>
                </div>
                <div>
                  <strong
                    style={{ fontSize: "14px", display: "block" }}
                    title={slug !== title ? `${title} (${slug})` : title}
                  >
                    {title}
                  </strong>
                  {createdAt ? <span className="subtle">{createdAt}</span> : null}
                </div>
                <div className="row">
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
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
