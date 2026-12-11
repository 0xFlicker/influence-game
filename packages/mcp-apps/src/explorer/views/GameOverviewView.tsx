import { useState } from "react";
import type { ExplorerNav } from "../types.js";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  formatGameKind,
  statusPillClass,
} from "../../shared/data-helpers.js";
import { buildGameOverviewContext } from "../../shared/model-context.js";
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

function playerName(value: unknown): string {
  if (typeof value === "string") return value;
  const rec = asRecord(value);
  return (
    asString(rec?.name)
    ?? asString(rec?.displayName)
    ?? asString(rec?.playerName)
    ?? asString(asRecord(rec?.player)?.name)
    ?? asString(rec?.id)
    ?? "Unknown"
  );
}

function playerId(value: unknown): string | undefined {
  const rec = asRecord(value);
  return asString(rec?.id) ?? asString(rec?.playerId) ?? asString(asRecord(rec?.player)?.id);
}

export function GameOverviewView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const [attachedSlug, setAttachedSlug] = useState<string | null>(null);
  const resultEnvelope = asRecord(data.result);
  const nestedResults = asRecord(resultEnvelope?.results ?? data.results);
  const snapshotRec = asRecord(data.snapshot);
  const gameRec = asRecord(resultEnvelope?.game) ?? asRecord(data.game) ?? data;
  const episodeRec = asRecord(gameRec.episode);
  const postgameRec = asRecord(data.postgame);
  const summaryRec = asRecord(postgameRec?.summary ?? nestedResults?.summary);
  const outcomeRec = asRecord(
    nestedResults?.outcome ?? resultEnvelope?.outcome ?? snapshotRec?.outcome ?? data.outcome,
  );
  const recapRec = asRecord(nestedResults?.recap);

  const gameId = asString(gameRec.id) ?? asString(data.gameId);
  const slug = asString(gameRec.slug) ?? asString(gameRec.gameSlug) ?? gameId ?? "";
  const title = asString(gameRec.title) ?? asString(episodeRec?.title) ?? (slug || "House Match");
  const gameKind =
    asString(gameRec.gameKind)
    ?? asString(resultEnvelope?.gameKind)
    ?? asString(data.gameKind)
    ?? "influence";
  const status = asString(gameRec.status) ?? asString(data.status) ?? "completed";
  const kernel = asString(gameRec.gameKernel) ?? asString(data.gameKernel);

  const winnerRaw = summaryRec?.winner ?? data.winner ?? outcomeRec?.winner;
  const winnerName =
    asString(asRecord(summaryRec?.winner)?.name)
    ?? asString(asRecord(data.winner)?.name)
    ?? asString(data.winner)
    ?? asString(asRecord(outcomeRec?.winner)?.name)
    ?? asString(outcomeRec?.winnerName)
    ?? asString(outcomeRec?.winningFaction)
    ?? asString(outcomeRec?.winner);

  const finalVoteRec = asRecord(summaryRec?.finalVote);
  const voteCounts = asArray(finalVoteRec?.voteCounts)
    .map(asRecord)
    .filter((v): v is Record<string, unknown> => v !== null);
  const scoreLine = voteCounts.length >= 2
    ? voteCounts.map(v => `${playerName(v.player)} (${asNumber(v.votes) ?? 0})`).join(" – ")
    : undefined;

  const execRaw = postgameRec?.executiveSummary ?? data.executiveSummary;
  const recapSummary = asString(recapRec?.summary) ?? asString(recapRec?.headline) ?? asString(outcomeRec?.reason);
  const executiveBullets: string[] = Array.isArray(execRaw)
    ? execRaw
        .map(item => (typeof item === "string" ? item : asString(asRecord(item)?.text)))
        .filter((line): line is string => Boolean(line))
    : asString(execRaw)
      ? [asString(execRaw)!]
      : asString(outcomeRec?.summary)
        ? [asString(outcomeRec?.summary)!]
        : recapSummary
          ? [recapSummary]
          : [];

  const finalists = asArray(summaryRec?.finalists ?? data.finalists);
  const bootOrder = asArray(summaryRec?.bootOrder ?? data.bootOrder);
  const players = asArray(
    nestedResults?.players
      ?? resultEnvelope?.players
      ?? snapshotRec?.players
      ?? data.casting
      ?? gameRec.players
      ?? data.players,
  );
  const roundSummaries = asArray(postgameRec?.roundSummaries ?? nestedResults?.rounds ?? data.roundSummaries);
  const namedAlliances = asArray(asRecord(postgameRec?.allianceSummary)?.topNamedAlliances)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const entries = asArray(data.entries ?? data.dialogue ?? data.facts);
  const playerCount = asNumber(gameRec.playerCount) ?? asNumber(summaryRec?.playerCount) ?? (players.length || bootOrder.length);
  const roundCount =
    asNumber(gameRec.roundCount)
    ?? asNumber(summaryRec?.roundCount)
    ?? asNumber(nestedResults?.day)
    ?? asNumber(snapshotRec?.day)
    ?? asNumber(snapshotRec?.round)
    ?? roundSummaries.length;
  const lobbyUrl = `${nav.webOrigin}/games/${encodeURIComponent(slug || "match")}`;
  const canonicalUrl =
    gameKind === "werewolf"
      ? `${lobbyUrl}/replay?audience=mystery`
      : `${lobbyUrl}/replay`;

  const resolvePlayer = (name: string, id?: string) =>
    resolvePlayerVisual(nav.visuals, { id, name }, nav.webOrigin);

  const heroBackdrop =
    resolveHouseAssetUrl(nav.visuals?.backdropUrl, nav.webOrigin)
    ?? resolveHouseAssetUrl(
      gameKind === "werewolf"
        ? HOUSE_STATIC_ASSETS.werewolfBackdrop
        : winnerName
          ? HOUSE_STATIC_ASSETS.winnerBackdrop
          : HOUSE_STATIC_ASSETS.influenceBackdrop,
      nav.webOrigin,
    );

  // Show an intentional `/seasons`-inspired waist-up standee for Influence winners when visual art exists.
  const winnerVisual =
    gameKind === "influence" && winnerName
      ? resolvePlayer(winnerName, playerId(winnerRaw))
      : undefined;
  const showWinnerStandee = Boolean(
    winnerVisual && (winnerVisual.fullBodyUrl || winnerVisual.avatarUrl),
  );

  // Build cast preview strip for Werewolf or in-progress matches without a winner standee.
  const heroCastVisuals = !showWinnerStandee
    ? players
        .slice(0, 6)
        .map(p => resolvePlayer(playerName(p), playerId(p)))
    : [];

  return (
    <div className="stack">
      <HouseHeroBanner
        backdropUrl={heroBackdrop}
        gameKind={gameKind}
        phase={winnerName ? "END" : undefined}
        standee={
          showWinnerStandee && winnerVisual ? (
            <CharacterStandee
              name={winnerVisual.name}
              fullBodyUrl={winnerVisual.fullBodyUrl}
              avatarUrl={winnerVisual.avatarUrl}
              personaKey={winnerVisual.personaKey}
              webOrigin={nav.webOrigin}
              variant="hero"
              ring="winner"
            />
          ) : undefined
        }
      >
        <div className="row-between">
          <div className="row">
            <span
              className={`brand-mark ${
                gameKind === "werewolf" ? "brand-mark-werewolf" : "brand-mark-influence"
              }`}
            >
              {formatGameKind(gameKind)}
            </span>
            <span className={statusPillClass(status)}>{status.replace(/_/g, " ")}</span>
            {kernel ? <span className="pill">{kernel}</span> : null}
          </div>
          {slug ? (
            <div className="row">
              {nav.features.canCallTools && gameKind === "influence" && status !== "waiting" ? (
                <>
                  <button type="button" className="btn" onClick={() => void nav.openRoundFacts(slug, 1)}>
                    Round Stats
                  </button>
                  <button type="button" className="btn" onClick={() => void nav.openJuryBreakdown(slug)}>
                    Jury Votes
                  </button>
                  <button type="button" className="btn" onClick={() => void nav.openTurningPoints(slug)}>
                    Turning Points
                  </button>
                </>
              ) : null}
              {nav.features.canUpdateModelContext ? (
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    const built = buildGameOverviewContext({
                      webOrigin: nav.webOrigin,
                      gameId,
                      slug,
                      gameTitle: title !== slug ? title : undefined,
                      gameKind,
                      status,
                      kernel,
                      winnerName,
                      scoreLine,
                      playerCount: playerCount > 0 ? playerCount : undefined,
                      roundCount: roundCount > 0 ? roundCount : undefined,
                      executiveBullets,
                    });
                    void nav.attachContext(built.label, built.text, built.structuredContent)
                      .then(ok => {
                        if (ok) setAttachedSlug(slug);
                      });
                  }}
                >
                  {attachedSlug === slug ? "Attached ✓" : "Ask about this"}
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
                      canonicalUrl,
                    })
                  }
                >
                  {status === "in_progress" ? "Watch Live" : "Watch Replay"}
                </button>
              )}
            </div>
          ) : null}
        </div>

        <div>
          <h2 className="display-title">{title}</h2>
          {slug && slug !== title ? (
            <span className="subtle" style={{ overflowWrap: "anywhere" }}>{slug}</span>
          ) : null}
        </div>

        {heroCastVisuals.length > 0 ? (
          <CastAvatarStrip
            cast={heroCastVisuals}
            webOrigin={nav.webOrigin}
            maxVisible={6}
            size="sm"
          />
        ) : null}

        <div className="grid-stats">
          {winnerName ? (
            <div className="stat-tile">
              <div className="stat-label">Winner</div>
              <div className="row" style={{ marginTop: "3px", gap: "6px" }}>
                {winnerVisual ? (
                  <ContestantAvatar
                    name={winnerVisual.name}
                    avatarUrl={winnerVisual.avatarUrl}
                    personaKey={winnerVisual.personaKey}
                    webOrigin={nav.webOrigin}
                    size="xs"
                    ring="winner"
                    decorative
                  />
                ) : null}
                <span className="stat-value" style={{ fontSize: "15px", marginTop: 0 }}>
                  {winnerName}
                </span>
              </div>
            </div>
          ) : null}
          {scoreLine ? (
            <div className="stat-tile">
              <div className="stat-label">Final Jury Vote</div>
              <div className="stat-value" style={{ fontSize: "14px" }}>{scoreLine}</div>
            </div>
          ) : finalists.length > 0 ? (
            <div className="stat-tile">
              <div className="stat-label">Finalists</div>
              <div className="stat-value" style={{ fontSize: "14px" }}>
                {finalists.map(playerName).join(" vs ")}
              </div>
            </div>
          ) : null}
          {playerCount > 0 ? (
            <div className="stat-tile">
              <div className="stat-label">Cast</div>
              <div className="stat-value">{playerCount}</div>
            </div>
          ) : null}
          {roundCount > 0 ? (
            <div className="stat-tile">
              <div className="stat-label">{gameKind === "werewolf" ? "Days" : "Rounds"}</div>
              <div className="stat-value">{roundCount}</div>
            </div>
          ) : null}
        </div>
      </HouseHeroBanner>

      {executiveBullets.length > 0 ? (
        <div className="card stack" style={{ gap: "4px" }}>
          <h3 className="subsection-title">Executive Summary</h3>
          {executiveBullets.map((line, i) => (
            <p key={i} className="prose-block muted">• {line}</p>
          ))}
        </div>
      ) : null}

      {roundSummaries.length > 0 ? (
        <div className="card stack">
          <div className="row-between">
            <h3 className="subsection-title">Round Summary</h3>
            <span className="subtle">Click any round for full vote breakdown</span>
          </div>
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Round</th>
                  <th>Empowered</th>
                  <th>Eliminated</th>
                  <th>Headline / Alliances</th>
                </tr>
              </thead>
              <tbody>
                {roundSummaries.map((item, idx) => {
                  const rec = asRecord(item);
                  const roundNum = asNumber(rec?.round) ?? idx + 1;
                  const empowered = rec?.empowered ? playerName(rec.empowered) : "—";
                  const eliminated = rec?.eliminated
                    ? playerName(rec.eliminated)
                    : asString(rec?.eliminatedName) ?? "—";
                  const empoweredVisual = empowered !== "—" ? resolvePlayer(empowered, playerId(rec?.empowered)) : undefined;
                  const eliminatedVisual = eliminated !== "—" ? resolvePlayer(eliminated, playerId(rec?.eliminated)) : undefined;
                  const headline =
                    asString(asRecord(rec?.headline)?.text)
                    ?? asString(rec?.summary)
                    ?? asString(rec?.phase)
                    ?? "";
                  const alliances = asArray(asRecord(rec?.allianceActivity)?.topAllianceNames)
                    .filter((n): n is string => typeof n === "string");
                  return (
                    <tr
                      key={roundNum}
                      className={nav.features.canCallTools && slug ? "clickable-row" : undefined}
                      onClick={() => {
                        if (nav.features.canCallTools && slug) {
                          void nav.openRoundFacts(slug, roundNum);
                        }
                      }}
                    >
                      <td><strong>R{roundNum}</strong></td>
                      <td>
                        {empoweredVisual ? (
                          <span className="row" style={{ gap: "6px", flexWrap: "nowrap" }}>
                            <ContestantAvatar
                              name={empoweredVisual.name}
                              avatarUrl={empoweredVisual.avatarUrl}
                              personaKey={empoweredVisual.personaKey}
                              webOrigin={nav.webOrigin}
                              size="xs"
                              ring="empowered"
                              decorative
                            />
                            <span>{empowered}</span>
                          </span>
                        ) : "—"}
                      </td>
                      <td>
                        {eliminatedVisual ? (
                          <span className="row" style={{ gap: "6px", flexWrap: "nowrap" }}>
                            <ContestantAvatar
                              name={eliminatedVisual.name}
                              avatarUrl={eliminatedVisual.avatarUrl}
                              personaKey={eliminatedVisual.personaKey}
                              webOrigin={nav.webOrigin}
                              size="xs"
                              ring="eliminated"
                              decorative
                            />
                            <span>{eliminated}</span>
                          </span>
                        ) : "—"}
                      </td>
                      <td className="muted">
                        <div>{headline}</div>
                        {alliances.length > 0 ? (
                          <div className="row" style={{ marginTop: "4px" }}>
                            {alliances.slice(0, 3).map(a => (
                              <span key={a} className="pill">{a}</span>
                            ))}
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {bootOrder.length > 0 ? (
        <div className="card stack">
          <h3 className="subsection-title">Boot Order</h3>
          <div className="row">
            {bootOrder.map((entry, idx) => {
              const rec = asRecord(entry);
              const name = playerName(entry);
              const visual = resolvePlayer(name, playerId(entry));
              const round = asNumber(rec?.round) ?? asNumber(rec?.eliminatedRound);
              const method = asString(rec?.method);
              const jury = rec?.juryMember === true;
              const badge = [round ? `R${round}` : null, jury ? "Jury" : null]
                .filter(Boolean)
                .join(" · ");
              return (
                <div key={`${name}-${idx}`} title={method}>
                  <PlayerChip
                    name={name}
                    avatarUrl={visual.avatarUrl}
                    personaKey={visual.personaKey}
                    webOrigin={nav.webOrigin}
                    ring="eliminated"
                    badge={badge || undefined}
                    onClick={
                      nav.features.canCallTools && slug
                        ? () => void nav.openTimeline(slug, name)
                        : undefined
                    }
                  />
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {namedAlliances.length > 0 ? (
        <div className="card stack">
          <h3 className="subsection-title">Named Alliances ({namedAlliances.length})</h3>
          <div className="grid-2">
            {namedAlliances.slice(0, 6).map((alliance, idx) => {
              const name = asString(alliance.name) ?? `Alliance ${idx + 1}`;
              const memberNames = asArray(alliance.memberNames).filter((m): m is string => typeof m === "string");
              const purpose = asString(alliance.purpose);
              return (
                <div key={name + idx} className="card-subtle stack">
                  <div className="row-between">
                    <strong>{name}</strong>
                    {asString(alliance.status) ? <span className="pill">{asString(alliance.status)}</span> : null}
                  </div>
                  {memberNames.length > 0 ? (
                    <div className="row">
                      {memberNames.map(m => {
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
                  {purpose ? <p className="prose-block subtle">{purpose}</p> : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {players.length > 0 && bootOrder.length === 0 ? (
        <div className="card stack">
          <h3 className="subsection-title">Cast</h3>
          <div className="row">
            {players.map((p, idx) => {
              const rec = asRecord(p);
              const name = playerName(p);
              const visual = resolvePlayer(name, playerId(p));
              const role = asString(rec?.role) ?? asString(rec?.archetype);
              const alive = rec?.alive === true || rec?.survived === true || rec?.status === "alive";
              const hasAliveFlag = rec?.alive !== undefined || rec?.survived !== undefined || rec?.status !== undefined;
              const badge = [
                role ?? null,
                hasAliveFlag ? (alive ? "Alive" : "Out") : null,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <PlayerChip
                  key={`${name}-${idx}`}
                  name={name}
                  avatarUrl={visual.avatarUrl}
                  personaKey={visual.personaKey}
                  webOrigin={nav.webOrigin}
                  ring={hasAliveFlag && !alive ? "eliminated" : "default"}
                  badge={badge || undefined}
                  onClick={
                    nav.features.canCallTools && slug && gameKind === "influence"
                      ? () => void nav.openTimeline(slug, name)
                      : undefined
                  }
                />
              );
            })}
          </div>
        </div>
      ) : null}

      {entries.length > 0 ? (
        <div className="card stack">
          <h3 className="subsection-title">Recent Feed ({entries.length})</h3>
          <div className="stack">
            {entries.slice(0, 8).map((entry, idx) => {
              const rec = asRecord(entry);
              const speaker = asString(rec?.speakerName) ?? asString(rec?.actorName) ?? asString(rec?.type) ?? "House";
              const speakerVisual = speaker !== "House" ? resolvePlayer(speaker) : undefined;
              const text = asString(rec?.text) ?? asString(rec?.summary) ?? asString(rec?.message) ?? "";
              return (
                <div key={idx} className="card-subtle">
                  <div className="row" style={{ gap: "6px" }}>
                    {speakerVisual ? (
                      <ContestantAvatar
                        name={speakerVisual.name}
                        avatarUrl={speakerVisual.avatarUrl}
                        personaKey={speakerVisual.personaKey}
                        webOrigin={nav.webOrigin}
                        size="xs"
                        decorative
                      />
                    ) : null}
                    <strong>{speaker}</strong>
                  </div>
                  {text ? <p className="prose-block muted" style={{ marginTop: "3px" }}>{text}</p> : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
