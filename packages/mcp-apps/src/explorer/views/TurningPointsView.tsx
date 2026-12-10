import type { ExplorerNav } from "../types.js";
import { asArray, asNumber, asRecord, asString } from "../../shared/data-helpers.js";

function playerLabel(value: unknown): string {
  if (typeof value === "string") return value;
  const rec = asRecord(value);
  return asString(rec?.name) ?? asString(rec?.id) ?? "Unknown";
}

function resolveTurningPointSequence(pt: Record<string, unknown>): number | undefined {
  const direct = asNumber(pt.sequence) ?? asNumber(pt.eventSequence);
  if (direct !== undefined) return direct;
  const evidence = asRecord(pt.evidence);
  const eventRefs = asArray(evidence?.eventRefs);
  for (const ref of eventRefs) {
    const seq = asNumber(asRecord(ref)?.sequence);
    if (seq !== undefined) return seq;
  }
  return undefined;
}

export function TurningPointsView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const gameRec = asRecord(data.game);
  const slug = asString(gameRec?.slug) ?? asString(data.gameSlug) ?? asString(data.gameId) ?? "";
  const points = asArray(data.turningPoints)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);

  return (
    <div className="stack">
      <div className="row-between">
        <div className="row">
          <h2 className="section-title">Turning Points</h2>
          <span className="pill">{points.length}</span>
        </div>
        <div className="row">
          {nav.features.canCallTools && slug ? (
            <>
              <button type="button" className="btn" onClick={() => void nav.openGame(slug)}>
                Overview
              </button>
              <button type="button" className="btn" onClick={() => void nav.openRoundFacts(slug, 1)}>
                Round Stats
              </button>
            </>
          ) : null}
          {slug ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void nav.openReplay({ slug, gameKind: "influence" })}
            >
              Watch Replay
            </button>
          ) : null}
        </div>
      </div>

      {points.length === 0 ? (
        <div className="card empty-state">
          <p className="muted">No turning points recorded for this match.</p>
        </div>
      ) : (
        <div className="stack">
          {points.map((pt, idx) => {
            const type = asString(pt.type) ?? "moment";
            const round = asNumber(pt.round);
            const sequence = resolveTurningPointSequence(pt);
            const confidence = asString(pt.confidence);
            const summary = asString(pt.description) ?? asString(pt.summary) ?? "";
            const players = asArray(pt.players ?? pt.playersInvolved).map(playerLabel);

            return (
              <article key={idx} className="card stack">
                <div className="row-between">
                  <div className="row">
                    {round !== undefined ? <span className="pill pill-info">Round {round}</span> : null}
                    <span className="pill pill-warning">{type.replace(/_/g, " ")}</span>
                    {confidence ? <span className="pill">{confidence}</span> : null}
                  </div>
                  <div className="row">
                    {nav.features.canCallTools && slug && round !== undefined ? (
                      <button
                        type="button"
                        className="btn btn-chip"
                        onClick={() => void nav.openRoundFacts(slug, round)}
                      >
                        R{round} Votes
                      </button>
                    ) : null}
                    {nav.features.canUpdateModelContext ? (
                      <button
                        type="button"
                        className="btn btn-chip"
                        onClick={() =>
                          void nav.attachContext(
                            `Turning point${round ? ` R${round}` : ""}: ${type.replace(/_/g, " ")}`,
                            `Game: ${slug}\nRound: ${round ?? "?"}\nType: ${type}\nPlayers: ${players.join(", ")}\n${summary}`,
                          )
                        }
                      >
                        Ask about this
                      </button>
                    ) : null}
                    {slug && sequence !== undefined ? (
                      <button
                        type="button"
                        className="btn btn-chip btn-primary"
                        onClick={() =>
                          void nav.openReplay({
                            slug,
                            gameKind: "influence",
                            sequence,
                          })
                        }
                      >
                        Jump in Replay
                      </button>
                    ) : null}
                  </div>
                </div>
                {summary ? <p className="prose-block">{summary}</p> : null}
                {players.length > 0 ? (
                  <div className="row">
                    {players.map(name => (
                      <span key={name} className="pill">{name}</span>
                    ))}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
