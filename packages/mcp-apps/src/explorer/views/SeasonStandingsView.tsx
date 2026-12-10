import { useState } from "react";
import type { ExplorerNav } from "../types.js";
import { asArray, asNumber, asRecord, asString, statusPillClass } from "../../shared/data-helpers.js";

export function SeasonStandingsView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const seasonsList = asArray(data.seasons)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const seasonRec = asRecord(data.season) ?? data;
  const seasonName = asString(seasonRec.name) ?? asString(seasonRec.title) ?? asString(seasonRec.slug) ?? "Championship Season";
  const agentStandings = asArray(data.agentStandings ?? asRecord(data.standings)?.agents)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const architectStandings = asArray(data.architectStandings ?? asRecord(data.standings)?.architects)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);

  const [tab, setTab] = useState<"agents" | "architects">("agents");

  // If `list_seasons` payload arrived, render season selector cards.
  if (seasonsList.length > 0 && agentStandings.length === 0 && architectStandings.length === 0) {
    return (
      <div className="stack">
        <h2 className="section-title">Championship Seasons</h2>
        <div className="grid-2">
          {seasonsList.map((s, idx) => {
            const slug = asString(s.slug) ?? asString(s.id) ?? "";
            const name = asString(s.name) ?? asString(s.title) ?? slug;
            const status = asString(s.status) ?? "active";
            return (
              <article key={slug || idx} className="card stack">
                <div className="row-between">
                  <strong>{name}</strong>
                  <span className={statusPillClass(status)}>{status}</span>
                </div>
                {nav.features.canCallTools && slug ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void nav.openSeasons(slug)}
                  >
                    View Standings
                  </button>
                ) : null}
              </article>
            );
          })}
        </div>
      </div>
    );
  }

  const rows = tab === "agents" ? agentStandings : architectStandings;

  return (
    <div className="stack">
      <div className="row-between">
        <div className="row">
          <h2 className="section-title">{seasonName}</h2>
          {asString(seasonRec.status) ? (
            <span className={statusPillClass(seasonRec.status)}>{asString(seasonRec.status)}</span>
          ) : null}
        </div>
        <div className="row">
          <button
            type="button"
            className="btn btn-chip"
            aria-pressed={tab === "agents"}
            onClick={() => setTab("agents")}
          >
            Agents ({agentStandings.length})
          </button>
          <button
            type="button"
            className="btn btn-chip"
            aria-pressed={tab === "architects"}
            onClick={() => setTab("architects")}
          >
            Architects ({architectStandings.length})
          </button>
          {nav.features.canCallTools ? (
            <button type="button" className="btn" onClick={() => void nav.openSeasons()}>
              All Seasons
            </button>
          ) : null}
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="card empty-state">
          <p className="muted">No standings entries available yet.</p>
        </div>
      ) : (
        <div className="card">
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>{tab === "agents" ? "Agent" : "Architect"}</th>
                  <th>Points</th>
                  <th>Wins</th>
                  <th>{tab === "agents" ? "Games" : "Contributors"}</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 30).map((entry, idx) => {
                  const rank = asNumber(entry.rank) ?? idx + 1;
                  const ownerRec = asRecord(entry.owner);
                  const ownerLabel =
                    asString(entry.ownerName)
                    ?? asString(ownerRec?.displayName)
                    ?? asString(ownerRec?.handle);
                  const name = tab === "architects"
                    ? (
                        ownerLabel
                        ?? asString(entry.displayName)
                        ?? asString(entry.handle)
                        ?? asString(entry.name)
                        ?? "Architect"
                      )
                    : (
                        asString(entry.agentName)
                        ?? asString(entry.displayName)
                        ?? asString(entry.handle)
                        ?? asString(entry.name)
                        ?? "Agent"
                      );
                  const profileId =
                    asString(ownerRec?.handle)
                    ?? asString(ownerRec?.publicId)
                    ?? asString(entry.handle)
                    ?? asString(entry.publicUserId)
                    ?? asString(entry.userId);
                  const pointsHundredths = asNumber(entry.totalPointsHundredths);
                  const pointsDisplay =
                    tab === "architects" && pointsHundredths !== undefined
                      ? Number((pointsHundredths / 100).toFixed(2)).toString()
                      : String(asNumber(entry.totalPoints) ?? asNumber(entry.points) ?? 0);
                  const wins = asNumber(entry.wins) ?? 0;
                  const contributions = asArray(entry.contributions);
                  const trailingMetric = tab === "architects"
                    ? (asNumber(entry.gamesPlayed) ?? contributions.length)
                    : (asNumber(entry.gamesPlayed) ?? asNumber(entry.games) ?? 0);

                  return (
                    <tr
                      key={`${name}-${idx}`}
                      className={nav.features.canCallTools && profileId ? "clickable-row" : undefined}
                      onClick={() => {
                        if (nav.features.canCallTools && profileId) {
                          void nav.openPlayerProfile(profileId);
                        }
                      }}
                    >
                      <td><strong>#{rank}</strong></td>
                      <td>
                        <strong>{name}</strong>
                        {tab === "agents" && ownerLabel ? (
                          <div className="subtle">{ownerLabel}</div>
                        ) : null}
                      </td>
                      <td>{pointsDisplay}</td>
                      <td>{wins}</td>
                      <td>{trailingMetric}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
