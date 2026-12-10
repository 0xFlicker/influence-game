import type { ExplorerNav } from "../types.js";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  formatGameKind,
  formatShortDate,
  resolveSafeImageUrl,
  statusPillClass,
} from "../../shared/data-helpers.js";

export function PlayerProfileView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const profile = asRecord(data.profile) ?? data;
  const displayName = asString(profile.displayName) ?? asString(profile.handle) ?? asString(profile.name) ?? "Player";
  const handle = asString(profile.handle);
  const avatarUrl = resolveSafeImageUrl(profile.avatarUrl, nav.webOrigin);
  const summaryRec = asRecord(profile.summary ?? data.summary);
  const agents = asArray(profile.agents ?? data.agents)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const participation = asArray(profile.participation ?? data.participation ?? data.recentGames)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);

  return (
    <div className="stack">
      <div className="card stack">
        <div className="row">
          {avatarUrl ? (
            <img src={avatarUrl} alt={displayName} className="avatar avatar-lg" />
          ) : null}
          <div>
            <h2 className="section-title">{displayName}</h2>
            {handle ? <span className="subtle">@{handle}</span> : null}
          </div>
        </div>

        <div className="grid-stats">
          <div className="stat-tile">
            <div className="stat-label">Agents</div>
            <div className="stat-value">{agents.length}</div>
          </div>
          <div className="stat-tile">
            <div className="stat-label">Matches</div>
            <div className="stat-value">
              {asNumber(summaryRec?.gamesPlayed) ?? participation.length}
            </div>
          </div>
          {asNumber(summaryRec?.wins) !== undefined ? (
            <div className="stat-tile">
              <div className="stat-label">Wins</div>
              <div className="stat-value">{asNumber(summaryRec?.wins)}</div>
            </div>
          ) : null}
        </div>
      </div>

      {agents.length > 0 ? (
        <div className="card stack">
          <h3 className="subsection-title">Agent Roster ({agents.length})</h3>
          <div className="grid-2">
            {agents.map((agent, idx) => {
              const name = asString(agent.name) ?? "Agent";
              const img = resolveSafeImageUrl(agent.avatarUrl, nav.webOrigin);
              const roleLabel = asString(asRecord(agent.role)?.label);
              const comp = asRecord(agent.competition);
              const ww = asRecord(agent.werewolfRecord);
              return (
                <div key={`${name}-${idx}`} className="card-subtle stack">
                  <div className="row">
                    {img ? <img src={img} alt={name} className="avatar" /> : null}
                    <div>
                      <strong>{name}</strong>
                      {roleLabel ? <div className="subtle">{roleLabel}</div> : null}
                    </div>
                  </div>
                  <div className="row">
                    {comp ? (
                      <span className="pill">
                        Influence: {asNumber(comp.wins) ?? 0}W / {asNumber(comp.gamesPlayed) ?? 0}G
                      </span>
                    ) : null}
                    {ww ? (
                      <span className="pill">
                        Werewolf: {asNumber(ww.wins) ?? 0}W-{asNumber(ww.losses) ?? 0}L
                      </span>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {participation.length > 0 ? (
        <div className="card stack">
          <h3 className="subsection-title">Match History ({participation.length})</h3>
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Match</th>
                  <th>Game</th>
                  <th>Agent</th>
                  <th>Result</th>
                  <th>Date</th>
                </tr>
              </thead>
              <tbody>
                {participation.slice(0, 15).map((entry, idx) => {
                  const slug = asString(entry.gameSlug) ?? asString(entry.gameId) ?? "";
                  const title = asString(entry.gameTitle) ?? slug;
                  const kind = asString(entry.gameKind) ?? "influence";
                  const agentName = asString(entry.agentName) ?? "—";
                  const resultRec = asRecord(entry.result);
                  const outcome = asString(resultRec?.outcome) ?? "—";
                  const placement = asNumber(resultRec?.placement);
                  return (
                    <tr
                      key={`${slug}-${idx}`}
                      className={nav.features.canCallTools && slug ? "clickable-row" : undefined}
                      onClick={() => {
                        if (nav.features.canCallTools && slug) {
                          void nav.openGame(slug, kind);
                        }
                      }}
                    >
                      <td><strong>{title}</strong></td>
                      <td><span className="pill">{formatGameKind(kind)}</span></td>
                      <td>{agentName}</td>
                      <td>
                        <span className={outcome === "win" ? "pill pill-success" : "pill"}>
                          {outcome}{placement ? ` (#${placement})` : ""}
                        </span>
                      </td>
                      <td className="subtle">{formatShortDate(entry.completedAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function AlliancesView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const alliances = asArray(data.alliances)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const proposals = asArray(data.proposals)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const slug = asString(asRecord(data.game)?.slug) ?? asString(data.gameSlug) ?? "";

  return (
    <div className="stack">
      <div className="row-between">
        <h2 className="section-title">Alliances &amp; Huddles</h2>
        {slug && nav.features.canCallTools ? (
          <button type="button" className="btn" onClick={() => void nav.openGame(slug)}>
            Back to Match
          </button>
        ) : null}
      </div>

      {alliances.length === 0 && proposals.length === 0 ? (
        <div className="card empty-state">
          <p className="muted">No alliances or proposals recorded.</p>
        </div>
      ) : null}

      {alliances.map((alliance, idx) => {
        const name = asString(alliance.name) ?? `Alliance ${idx + 1}`;
        const status = asString(alliance.status) ?? "active";
        const members = asArray(alliance.members).map(m =>
          typeof m === "string" ? m : asString(asRecord(m)?.name) ?? "Member",
        );
        const huddles = asArray(alliance.huddles ?? alliance.messages).slice(0, 6);

        return (
          <article key={name + idx} className="card stack">
            <div className="row-between">
              <strong>{name}</strong>
              <span className={statusPillClass(status)}>{status}</span>
            </div>
            {members.length > 0 ? (
              <div className="row">
                {members.map(m => <span key={m} className="pill">{m}</span>)}
              </div>
            ) : null}
            {huddles.length > 0 ? (
              <div className="stack">
                {huddles.map((msg, i) => {
                  const rec = asRecord(msg);
                  const speaker = asString(rec?.speakerName) ?? asString(rec?.senderName) ?? "Member";
                  const text = asString(rec?.text) ?? asString(rec?.content) ?? asString(rec?.summary) ?? "";
                  return (
                    <div key={i} className="card-subtle">
                      <strong>{speaker}</strong>
                      {text ? <p className="prose-block muted" style={{ marginTop: "2px" }}>{text}</p> : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
          </article>
        );
      })}
    </div>
  );
}

export function TimelineView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const player = asString(data.player) ?? asString(data.playerName) ?? "Player";
  const slug = asString(asRecord(data.game)?.slug) ?? asString(data.gameSlug) ?? "";
  const events = asArray(data.events)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);

  return (
    <div className="stack">
      <div className="row-between">
        <div className="row">
          <h2 className="section-title">{player} — Event Timeline</h2>
          <span className="pill">{events.length} events</span>
        </div>
        {slug && nav.features.canCallTools ? (
          <button type="button" className="btn" onClick={() => void nav.openGame(slug)}>
            Match Overview
          </button>
        ) : null}
      </div>

      {events.length === 0 ? (
        <div className="card empty-state">
          <p className="muted">No timeline events found for {player}.</p>
        </div>
      ) : (
        <div className="card">
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Seq</th>
                  <th>Round / Phase</th>
                  <th>Type</th>
                  <th>Summary</th>
                </tr>
              </thead>
              <tbody>
                {events.slice(0, 40).map((evt, idx) => {
                  const seq = asNumber(evt.sequence);
                  const round = asNumber(evt.round);
                  const phase = asString(evt.phase);
                  const type = asString(evt.type) ?? asString(evt.eventType) ?? "event";
                  const summary = asString(evt.summary) ?? asString(evt.text) ?? "";
                  return (
                    <tr
                      key={seq ?? idx}
                      className={slug && seq !== undefined ? "clickable-row" : undefined}
                      onClick={() => {
                        if (slug && seq !== undefined) {
                          void nav.openReplay({ slug, sequence: seq, gameKind: "influence" });
                        }
                      }}
                    >
                      <td className="subtle">{seq ?? "—"}</td>
                      <td>{[round !== undefined ? `R${round}` : null, phase].filter(Boolean).join(" · ") || "—"}</td>
                      <td><span className="pill">{type}</span></td>
                      <td className="muted">{summary}</td>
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
