import { useState } from "react";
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
import {
  buildAlliancesContext,
  buildPlayerProfileContext,
  buildTimelineContext,
} from "../../shared/model-context.js";
import {
  HOUSE_STATIC_ASSETS,
  resolveHouseAssetUrl,
  resolvePlayerVisual,
} from "../../shared/visual-helpers.js";
import {
  CastAvatarStrip,
  CharacterStandee,
  ContestantAvatar,
  HouseHeroBanner,
  PlayerChip,
} from "../../shared/visual-components.js";

export function PlayerProfileView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const [attachedId, setAttachedId] = useState<string | null>(null);
  const profile = asRecord(data.profile) ?? data;
  const identity = asRecord(profile.identity);
  const publicId = asString(identity?.publicId) ?? asString(profile.publicId);
  const displayName =
    asString(identity?.displayName)
    ?? asString(profile.displayName)
    ?? asString(identity?.handle)
    ?? asString(profile.handle)
    ?? asString(profile.name)
    ?? "Player";
  const handle = asString(identity?.handle) ?? asString(profile.handle);
  const avatarUrl = resolveSafeImageUrl(identity?.avatarUrl ?? profile.avatarUrl, nav.webOrigin);
  const summaryRec = asRecord(profile.career ?? profile.summary ?? data.summary);
  const agents = asArray(profile.agents ?? data.agents)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const participation = asArray(
    profile.recentResults ?? profile.participation ?? data.recentResults ?? data.participation ?? data.recentGames,
  )
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);

  const heroBackdrop = resolveHouseAssetUrl(HOUSE_STATIC_ASSETS.houseHallBackdrop, nav.webOrigin);

  return (
    <div className="stack">
      <HouseHeroBanner backdropUrl={heroBackdrop} gameKind="influence">
        <div className="row-between">
          <div className="row" style={{ gap: "12px" }}>
            <ContestantAvatar
              name={displayName}
              avatarUrl={avatarUrl}
              webOrigin={nav.webOrigin}
              size="lg"
              ring="winner"
            />
            <div>
              <h2 className="display-title">{displayName}</h2>
              {handle ? <span className="subtle">@{handle}</span> : null}
            </div>
          </div>
          {nav.features.canUpdateModelContext ? (
            <button
              type="button"
              className="btn"
              onClick={() => {
                const profileKey = handle ?? publicId ?? displayName;
                const built = buildPlayerProfileContext({
                  webOrigin: nav.webOrigin,
                  displayName,
                  handle,
                  publicId,
                  agentNames: agents.map(a => asString(a.name) ?? "Agent"),
                  matchesCount: asNumber(summaryRec?.gamesPlayed) ?? participation.length,
                  wins: asNumber(summaryRec?.wins),
                });
                void nav.attachContext(built.label, built.text, built.structuredContent)
                  .then(ok => {
                    if (ok) setAttachedId(profileKey);
                  });
              }}
            >
              {attachedId === (handle ?? publicId ?? displayName) ? "Attached ✓" : "Ask about this"}
            </button>
          ) : null}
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
      </HouseHeroBanner>

      {agents.length > 0 ? (
        <div className="card stack">
          <h3 className="subsection-title">Agent Roster ({agents.length})</h3>
          <div className="grid-2">
            {agents.map((agent, idx) => {
              const name = asString(agent.name) ?? "Agent";
              const img = resolveSafeImageUrl(agent.avatarUrl, nav.webOrigin);
              const fullBody = resolveSafeImageUrl(
                agent.fullBodyImageUrl ?? agent.fullBodyReferenceUrl ?? agent.fullBodyUrl,
                nav.webOrigin,
              );
              const roleLabel = asString(asRecord(agent.role)?.label);
              const comp = asRecord(agent.competition);
              const ww = asRecord(agent.werewolfRecord);
              return (
                <article key={`${name}-${idx}`} className="character-card">
                  <CharacterStandee
                    name={name}
                    fullBodyUrl={fullBody}
                    avatarUrl={img}
                    webOrigin={nav.webOrigin}
                    variant="full"
                  />
                  <div className="stack" style={{ gap: "6px", minWidth: 0 }}>
                    <div>
                      <strong style={{ fontSize: "14px" }}>{name}</strong>
                      {roleLabel ? <div className="subtle">{roleLabel}</div> : null}
                    </div>
                    <div className="row" style={{ marginTop: "auto" }}>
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
                </article>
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
                      <td>
                        <span
                          className={`brand-mark ${
                            kind === "werewolf" ? "brand-mark-werewolf" : "brand-mark-influence"
                          }`}
                        >
                          {formatGameKind(kind)}
                        </span>
                      </td>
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
  const factsRec = asRecord(data.allianceFacts) ?? data;
  const playerRec = asRecord(data.player);
  const playerName = asString(playerRec?.name) ?? asString(data.player);
  const availabilityRec = asRecord(data.availability);
  const availabilityStatus = asString(availabilityRec?.status);
  const diagnostics = asArray(availabilityRec?.diagnostics)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const selectablePlayers = asArray(data.selectablePlayers)
    .map(item => (typeof item === "string" ? item : asString(asRecord(item)?.name)))
    .filter((name): name is string => Boolean(name));

  const alliances = asArray(factsRec.alliances)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const proposals = asArray(factsRec.proposals)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const huddles = asArray(factsRec.huddles)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const [attachedKey, setAttachedKey] = useState<string | null>(null);
  const gameRec = asRecord(data.game);
  const gameId = asString(gameRec?.id) ?? asString(data.gameId);
  const slug = asString(gameRec?.slug) ?? asString(data.gameSlug) ?? "";
  const gameTitle = asString(gameRec?.title);

  const resolvePlayer = (name: string) =>
    resolvePlayerVisual(nav.visuals, { name }, nav.webOrigin);
  const focusPlayerVisual = playerName ? resolvePlayer(playerName) : undefined;
  const heroBackdrop =
    resolveHouseAssetUrl(nav.visuals?.backdropUrl, nav.webOrigin)
    ?? resolveHouseAssetUrl(HOUSE_STATIC_ASSETS.influenceBackdrop, nav.webOrigin);

  return (
    <div className="stack">
      <HouseHeroBanner compact backdropUrl={heroBackdrop} gameKind="influence" phase="MINGLE">
        <div className="row-between">
          <div className="row" style={{ gap: "10px" }}>
            {focusPlayerVisual ? (
              <ContestantAvatar
                name={focusPlayerVisual.name}
                avatarUrl={focusPlayerVisual.avatarUrl}
                personaKey={focusPlayerVisual.personaKey}
                webOrigin={nav.webOrigin}
                size="md"
              />
            ) : null}
            <div>
              <h2 className="section-title">
                {playerName ? `${playerName} — Alliances & Huddles` : "Alliances & Huddles"}
              </h2>
              <div className="row" style={{ marginTop: "2px" }}>
                {gameTitle ? <span className="subtle">{gameTitle}</span> : null}
                {availabilityStatus && availabilityStatus !== "available" ? (
                  <span className="pill pill-warning">{availabilityStatus.replace(/_/g, " ")}</span>
                ) : null}
              </div>
            </div>
          </div>
          <div className="row">
            {nav.features.canUpdateModelContext && slug ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  const key = `${slug}:${playerName ?? ""}`;
                  const built = buildAlliancesContext({
                    gameId,
                    slug,
                    gameTitle,
                    playerName,
                    allianceNames: alliances.map((a, i) => asString(a.name) ?? `Alliance ${i + 1}`),
                    proposalCount: proposals.length,
                    huddleCount: huddles.length,
                  });
                  void nav.attachContext(built.label, built.text, built.structuredContent)
                    .then(ok => {
                      if (ok) setAttachedKey(key);
                    });
                }}
              >
                {attachedKey === `${slug}:${playerName ?? ""}` ? "Attached ✓" : "Ask about this"}
              </button>
            ) : null}
            {slug && nav.features.canCallTools ? (
              <button type="button" className="btn" onClick={() => void nav.openGame(slug)}>
                Back to Match
              </button>
            ) : null}
          </div>
        </div>
      </HouseHeroBanner>

      {diagnostics.length > 0 ? (
        <div className="card stack">
          {diagnostics.map((diag, idx) => (
            <div key={idx} className="banner banner-info">
              {asString(diag.message) ?? asString(diag.code) ?? "Alliance status notice"}
            </div>
          ))}
          {selectablePlayers.length > 0 ? (
            <div className="row">
              <span className="subtle">Inspect player:</span>
              {selectablePlayers.map(name => {
                const pv = resolvePlayer(name);
                return (
                  <PlayerChip
                    key={name}
                    name={name}
                    avatarUrl={pv.avatarUrl}
                    personaKey={pv.personaKey}
                    webOrigin={nav.webOrigin}
                    onClick={
                      nav.features.canCallTools && slug
                        ? () => void nav.openAlliances(slug, name)
                        : undefined
                    }
                  />
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {alliances.length === 0 && proposals.length === 0 && huddles.length === 0 && diagnostics.length === 0 ? (
        <div className="card empty-state">
          <p className="muted">No alliances or proposals recorded.</p>
        </div>
      ) : null}

      {alliances.map((alliance, idx) => {
        const name = asString(alliance.name) ?? `Alliance ${idx + 1}`;
        const status = asString(alliance.status) ?? "active";
        const members = asArray(alliance.memberNames ?? alliance.members).map(m =>
          typeof m === "string" ? m : asString(asRecord(m)?.name) ?? "Member",
        );
        const memberVisuals = members.map(resolvePlayer);
        const purpose = asString(alliance.purpose);
        const timebox = asString(alliance.timebox);
        const createdRound = asNumber(alliance.createdRound);
        const allianceHuddles = asArray(alliance.huddles ?? alliance.messages).slice(0, 6);

        return (
          <article key={name + idx} className="card stack">
            <div className="row-between">
              <div className="row">
                {memberVisuals.length > 0 ? (
                  <CastAvatarStrip cast={memberVisuals} webOrigin={nav.webOrigin} maxVisible={5} size="xs" />
                ) : null}
                <strong>{name}</strong>
                {createdRound !== undefined ? <span className="pill">R{createdRound}</span> : null}
                {timebox ? <span className="pill">{timebox}</span> : null}
              </div>
              <span className={statusPillClass(status)}>{status}</span>
            </div>
            {members.length > 0 ? (
              <div className="row">
                {members.map(m => {
                  const mv = resolvePlayer(m);
                  return (
                    <PlayerChip
                      key={m}
                      name={m}
                      avatarUrl={mv.avatarUrl}
                      personaKey={mv.personaKey}
                      webOrigin={nav.webOrigin}
                      onClick={
                        nav.features.canCallTools && slug
                          ? () => void nav.openAlliances(slug, m)
                          : undefined
                      }
                    />
                  );
                })}
              </div>
            ) : null}
            {purpose ? <p className="prose-block muted">{purpose}</p> : null}
            {allianceHuddles.length > 0 ? (
              <div className="stack">
                {allianceHuddles.map((msg, i) => {
                  const rec = asRecord(msg);
                  const speaker = asString(rec?.speakerName) ?? asString(rec?.senderName) ?? "Member";
                  const sv = resolvePlayer(speaker);
                  const text = asString(rec?.text) ?? asString(rec?.content) ?? asString(rec?.summary) ?? "";
                  return (
                    <div key={i} className="card-subtle">
                      <div className="row" style={{ gap: "6px" }}>
                        <ContestantAvatar
                          name={speaker}
                          avatarUrl={sv.avatarUrl}
                          personaKey={sv.personaKey}
                          webOrigin={nav.webOrigin}
                          size="xs"
                          decorative
                        />
                        <strong>{speaker}</strong>
                      </div>
                      {text ? <p className="prose-block muted" style={{ marginTop: "2px" }}>{text}</p> : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
          </article>
        );
      })}

      {proposals.length > 0 ? (
        <div className="card stack">
          <h3 className="subsection-title">Alliance Proposals ({proposals.length})</h3>
          <div className="stack">
            {proposals.map((prop, idx) => {
              const terms = asRecord(prop.currentTerms);
              const name = asString(prop.name) ?? asString(terms?.name) ?? `Proposal ${idx + 1}`;
              const status = asString(prop.status) ?? "pending";
              const proposedRound = asNumber(prop.proposedRound);
              const members = asArray(prop.memberNames ?? terms?.memberNames).map(m =>
                typeof m === "string" ? m : asString(asRecord(m)?.name) ?? "Member",
              );
              const finalResult = asString(prop.finalResult);
              return (
                <div key={`${name}-${idx}`} className="card-subtle stack">
                  <div className="row-between">
                    <div className="row">
                      <strong>{name}</strong>
                      {proposedRound !== undefined ? <span className="pill">R{proposedRound}</span> : null}
                    </div>
                    <span className={statusPillClass(status)}>{finalResult ?? status}</span>
                  </div>
                  {members.length > 0 ? (
                    <div className="row">
                      {members.map(m => {
                        const mv = resolvePlayer(m);
                        return (
                          <PlayerChip
                            key={m}
                            name={m}
                            avatarUrl={mv.avatarUrl}
                            personaKey={mv.personaKey}
                            webOrigin={nav.webOrigin}
                          />
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {huddles.length > 0 ? (
        <div className="card stack">
          <h3 className="subsection-title">Huddle Transcripts ({huddles.length})</h3>
          <div className="stack">
            {huddles.slice(0, 6).map((huddle, idx) => {
              const round = asNumber(huddle.round);
              const messages = asArray(huddle.messages)
                .map(asRecord)
                .filter((m): m is Record<string, unknown> => m !== null);
              return (
                <div key={idx} className="card-subtle stack">
                  <div className="row-between">
                    <strong>{asString(huddle.allianceName) ?? `Huddle ${idx + 1}`}</strong>
                    {round !== undefined ? <span className="pill">R{round}</span> : null}
                  </div>
                  {messages.slice(0, 4).map((msg, mi) => {
                    const speaker = asString(msg.speakerName) ?? asString(msg.senderName) ?? "Member";
                    const sv = resolvePlayer(speaker);
                    return (
                      <div key={mi} className="row" style={{ alignItems: "flex-start", gap: "6px" }}>
                        <ContestantAvatar
                          name={speaker}
                          avatarUrl={sv.avatarUrl}
                          personaKey={sv.personaKey}
                          webOrigin={nav.webOrigin}
                          size="xs"
                          decorative
                        />
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <strong>{speaker}:</strong>{" "}
                          <span className="muted">{asString(msg.text) ?? asString(msg.content) ?? ""}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function formatTimelineEventSummary(
  type: string,
  round: number | undefined,
  phase: string | undefined,
  payload: Record<string, unknown> | null,
): string {
  const direct =
    asString(payload?.summary)
    ?? asString(payload?.message)
    ?? asString(payload?.text);
  if (direct) return direct;

  if (type === "game.phase_entered") {
    const nextPhase = asString(payload?.phase) ?? phase;
    const label = nextPhase ? nextPhase.replace(/_/g, " ") : "next phase";
    return `Entered ${label}${round !== undefined ? ` (Round ${round})` : ""}`;
  }
  const actor =
    asString(payload?.actorName)
    ?? asString(payload?.voterName)
    ?? asString(asRecord(payload?.voter)?.name)
    ?? asString(payload?.playerName)
    ?? asString(asRecord(payload?.player)?.name);
  const target =
    asString(payload?.targetName)
    ?? asString(asRecord(payload?.target)?.name)
    ?? asString(payload?.eliminatedName)
    ?? asString(asRecord(payload?.eliminated)?.name);
  if (type === "player.eliminated" && (target || actor)) {
    return `${target ?? actor} eliminated`;
  }
  if (type === "format.selected") {
    const format = asString(payload?.formatName) ?? asString(payload?.formatId) ?? asString(payload?.selectedFormat);
    if (format) return `${actor ? `${actor} chose ` : "Selected "}${format.replace(/_/g, " ")}`;
  }
  if (type === "format.ballot_cast" || type === "council.vote_cast" || type === "endgame.elimination_vote_cast" || type === "jury.vote_cast") {
    const polarity = asString(payload?.polarity);
    if (actor && target) return `${actor} voted${polarity ? ` (${polarity})` : ""} for ${target}`;
    if (target) return `Vote for ${target}`;
  }
  const allianceName = asString(payload?.allianceName) ?? asString(payload?.name);
  if (type.startsWith("alliance.") && allianceName) {
    return `${type.slice("alliance.".length).replace(/_/g, " ")}: ${allianceName}`;
  }
  if (actor && target) return `${actor} → ${target}`;
  if (actor) return actor;
  if (target) return target;
  return type.replace(/[._]/g, " ");
}

export function TimelineView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const [attachedKey, setAttachedKey] = useState<string | null>(null);
  const canonicalRec = asRecord(data.canonicalGameFacts);
  const rawPlayer = canonicalRec?.player ?? data.player ?? data.playerName;
  const player =
    asString(rawPlayer)
    ?? asString(asRecord(rawPlayer)?.name)
    ?? "Player";
  const gameRec = asRecord(data.game);
  const gameId = asString(gameRec?.id) ?? asString(data.gameId);
  const slug = asString(gameRec?.slug) ?? asString(data.gameSlug) ?? "";
  const gameTitle = asString(gameRec?.title);
  const events = asArray(canonicalRec?.events ?? data.events)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const visibleEvents = events.slice(0, 40);
  const sequences = visibleEvents
    .map(evt => asNumber(evt.sequence))
    .filter((seq): seq is number => seq !== undefined);
  const firstSequence = sequences[0];
  const lastSequence = sequences[sequences.length - 1];

  const playerVisual = resolvePlayerVisual(
    nav.visuals,
    { id: asString(asRecord(rawPlayer)?.id), name: player },
    nav.webOrigin,
  );
  const heroBackdrop =
    resolveHouseAssetUrl(nav.visuals?.backdropUrl, nav.webOrigin)
    ?? resolveHouseAssetUrl(HOUSE_STATIC_ASSETS.influenceBackdrop, nav.webOrigin);

  return (
    <div className="stack">
      <HouseHeroBanner compact backdropUrl={heroBackdrop} gameKind="influence">
        <div className="row-between">
          <div className="row" style={{ gap: "10px" }}>
            <ContestantAvatar
              name={player}
              avatarUrl={playerVisual.avatarUrl}
              personaKey={playerVisual.personaKey}
              webOrigin={nav.webOrigin}
              size="lg"
            />
            <div>
              <h2 className="section-title">{player} — Event Timeline</h2>
              <div className="row" style={{ marginTop: "3px" }}>
                <span className="pill">{events.length} events</span>
                {gameTitle ? <span className="subtle">{gameTitle}</span> : null}
              </div>
            </div>
          </div>
          <div className="row">
            {nav.features.canUpdateModelContext && slug ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  const key = `${slug}:${player}`;
                  const built = buildTimelineContext({
                    webOrigin: nav.webOrigin,
                    gameId,
                    slug,
                    gameTitle,
                    player,
                    eventCount: events.length,
                    firstSequence,
                    lastSequence,
                  });
                  void nav.attachContext(built.label, built.text, built.structuredContent)
                    .then(ok => {
                      if (ok) setAttachedKey(key);
                    });
                }}
              >
                {attachedKey === `${slug}:${player}` ? "Attached ✓" : "Ask about this"}
              </button>
            ) : null}
            {slug && nav.features.canCallTools ? (
              <button type="button" className="btn" onClick={() => void nav.openGame(slug)}>
                Match Overview
              </button>
            ) : null}
          </div>
        </div>
      </HouseHeroBanner>

      {events.length === 0 ? (
        <div className="card empty-state">
          <p className="muted">No timeline events found for {player}.</p>
        </div>
      ) : (
        <div className="card stack">
          {slug ? <span className="subtle">Click any row to open the replay at that event sequence</span> : null}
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
                  const innerEvent = asRecord(evt.event);
                  const innerPayload = asRecord(innerEvent?.payload);
                  const type =
                    asString(evt.eventType)
                    ?? asString(evt.type)
                    ?? asString(innerEvent?.type)
                    ?? "event";
                  const summary =
                    asString(evt.summary)
                    ?? asString(evt.text)
                    ?? asString(innerEvent?.summary)
                    ?? asString(innerEvent?.text)
                    ?? formatTimelineEventSummary(type, round, phase, innerPayload);
                  return (
                    <tr
                      key={seq ?? idx}
                      className={slug && seq !== undefined ? "clickable-row" : undefined}
                      onClick={() => {
                        if (slug && seq !== undefined) {
                          void nav.openReplay({ slug, title: gameTitle, sequence: seq, gameKind: "influence" });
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
