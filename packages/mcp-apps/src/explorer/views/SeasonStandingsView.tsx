import { useState } from "react";
import type { ExplorerNav } from "../types.js";
import { asArray, asNumber, asRecord, asString, statusPillClass } from "../../shared/data-helpers.js";
import {
  HOUSE_STATIC_ASSETS,
  resolveHouseAssetUrl,
  resolvePlayerVisual,
} from "../../shared/visual-helpers.js";
import {
  CharacterStandee,
  ContestantAvatar,
  HouseHeroBanner,
} from "../../shared/visual-components.js";

function extractStandingsRow(
  entry: Record<string, unknown>,
  idx: number,
  tab: "agents" | "architects",
) {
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
  const visualId =
    tab === "agents"
      ? asString(entry.agentProfileId) ?? asString(entry.agentId) ?? asString(entry.id)
      : asString(ownerRec?.id) ?? asString(entry.userId) ?? asString(entry.publicUserId);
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

  return {
    rank,
    name,
    ownerLabel,
    visualId,
    profileId,
    pointsDisplay,
    wins,
    trailingMetric,
    avatarUrl: entry.avatarUrl ?? ownerRec?.avatarUrl,
    fullBodyUrl: entry.fullBodyUrl ?? entry.fullBodyImageUrl ?? entry.fullBodyReferenceUrl,
  };
}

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
  const heroBackdrop = resolveHouseAssetUrl(HOUSE_STATIC_ASSETS.houseHallBackdrop, nav.webOrigin);

  // If `list_seasons` payload arrived, render season selector cards.
  if (seasonsList.length > 0 && agentStandings.length === 0 && architectStandings.length === 0) {
    return (
      <div className="stack">
        <HouseHeroBanner compact backdropUrl={heroBackdrop} gameKind="influence">
          <div className="row-between">
            <h2 className="section-title">Championship Seasons</h2>
            <span className="pill">{seasonsList.length} seasons</span>
          </div>
        </HouseHeroBanner>
        <div className="grid-2">
          {seasonsList.map((s, idx) => {
            const slug = asString(s.slug) ?? asString(s.id) ?? "";
            const name = asString(s.name) ?? asString(s.title) ?? slug;
            const status = asString(s.status) ?? "active";
            return (
              <article key={slug || idx} className="card stack">
                <div className="row-between">
                  <strong style={{ fontFamily: "var(--house-font-display)", fontSize: "15px" }}>{name}</strong>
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

  const rows = (tab === "agents" ? agentStandings : architectStandings)
    .slice(0, 30)
    .map((entry, idx) => extractStandingsRow(entry, idx, tab));

  // Show top-3 studio standee podium on Agents tab when we have 3+ ranked agents and any art available.
  const top3 = tab === "agents" && rows.length >= 3 ? rows.slice(0, 3) : [];
  const podiumOrder = top3.length === 3 ? [top3[1]!, top3[0]!, top3[2]!] : [];

  return (
    <div className="stack">
      <HouseHeroBanner compact backdropUrl={heroBackdrop} gameKind="influence" phase="END">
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
      </HouseHeroBanner>

      {podiumOrder.length === 3 ? (
        <div className="podium-grid">
          {podiumOrder.map(item => {
            const visual = resolvePlayerVisual(
              nav.visuals,
              {
                id: item.visualId,
                name: item.name,
                avatarUrl: item.avatarUrl,
                fullBodyUrl: item.fullBodyUrl,
              },
              nav.webOrigin,
            );
            return (
              <article
                key={`${item.name}-${item.rank}`}
                className={`podium-card podium-card-rank-${item.rank}`}
                style={{ cursor: nav.features.canCallTools && item.profileId ? "pointer" : undefined }}
                onClick={() => {
                  if (nav.features.canCallTools && item.profileId) {
                    void nav.openPlayerProfile(item.profileId);
                  }
                }}
              >
                <div className="row-between">
                  <span className={item.rank === 1 ? "pill pill-warning" : "pill"}>#{item.rank}</span>
                  <span className="subtle">{item.pointsDisplay} pts</span>
                </div>
                <CharacterStandee
                  name={item.name}
                  fullBodyUrl={visual.fullBodyUrl}
                  avatarUrl={visual.avatarUrl}
                  personaKey={visual.personaKey}
                  webOrigin={nav.webOrigin}
                  variant="full"
                  ring={item.rank === 1 ? "winner" : "default"}
                />
                <div>
                  <strong style={{ display: "block", fontSize: "13.5px" }}>{item.name}</strong>
                  {item.ownerLabel ? <span className="subtle">{item.ownerLabel}</span> : null}
                </div>
                <div className="subtle">
                  {item.wins}W · {item.trailingMetric}G
                </div>
              </article>
            );
          })}
        </div>
      ) : null}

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
                {rows.map((item, idx) => {
                  const visual = resolvePlayerVisual(
                    nav.visuals,
                    {
                      id: item.visualId,
                      name: item.name,
                      avatarUrl: item.avatarUrl,
                      fullBodyUrl: item.fullBodyUrl,
                    },
                    nav.webOrigin,
                  );

                  return (
                    <tr
                      key={`${item.name}-${idx}`}
                      className={nav.features.canCallTools && item.profileId ? "clickable-row" : undefined}
                      onClick={() => {
                        if (nav.features.canCallTools && item.profileId) {
                          void nav.openPlayerProfile(item.profileId);
                        }
                      }}
                    >
                      <td><strong>#{item.rank}</strong></td>
                      <td>
                        <div className="row" style={{ gap: "8px", flexWrap: "nowrap" }}>
                          <ContestantAvatar
                            name={item.name}
                            avatarUrl={visual.avatarUrl}
                            personaKey={visual.personaKey}
                            webOrigin={nav.webOrigin}
                            size="sm"
                            ring={item.rank === 1 ? "winner" : "default"}
                            decorative
                          />
                          <div style={{ minWidth: 0 }}>
                            <strong>{item.name}</strong>
                            {tab === "agents" && item.ownerLabel ? (
                              <div className="subtle">{item.ownerLabel}</div>
                            ) : null}
                          </div>
                        </div>
                      </td>
                      <td>{item.pointsDisplay}</td>
                      <td>{item.wins}</td>
                      <td>{item.trailingMetric}</td>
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
