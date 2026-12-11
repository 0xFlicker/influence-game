import { useState } from "react";
import type { ExplorerNav } from "../types.js";
import { asArray, asNumber, asRecord, asString } from "../../shared/data-helpers.js";
import { buildRoundFactsContext } from "../../shared/model-context.js";
import {
  HOUSE_STATIC_ASSETS,
  normalizePhaseAttr,
  resolveHouseAssetUrl,
  resolvePlayerVisual,
} from "../../shared/visual-helpers.js";
import {
  ContestantAvatar,
  HouseHeroBanner,
  PlayerChip,
  type AvatarRing,
} from "../../shared/visual-components.js";

interface BallotRow {
  voter: string;
  target: string | null;
  polarity: string | null;
  forfeited?: boolean;
  weight?: number;
}

interface VoteCountRow {
  player: string;
  votes: number;
}

interface BouncePointerRow {
  actor: string;
  target: string;
  classification: "safe" | "vulnerable";
}

interface TwoNamesPleaRow {
  speaker: string;
  ordinal: number;
  status: string;
  text: string | null;
}

const FORMAT_DISPLAY_NAMES: Record<string, string> = {
  save_or_exit: "Save-or-Exit",
  save_or_eliminate: "Save-or-Exit",
  short_list: "The Short List",
  vote_bomb: "The Short List",
  safety_bounce: "Safety Bounce",
  highest_count: "Highest Count",
  majority_elimination: "Highest Count",
  even_votes: "Even Votes",
  restricted_history: "Restricted History",
  two_names: "Two Names",
};

const FORMAT_RULE_HINTS: Record<string, string> = {
  save_or_exit: "Sealed SAVE (+1) or EXIT (−1) ballot; lowest net exits.",
  save_or_eliminate: "Sealed SAVE (+1) or EXIT (−1) ballot; lowest net exits.",
  short_list: "0 votes is safe; fewest positive votes exits.",
  vote_bomb: "0 votes is safe; fewest positive votes exits.",
  safety_bounce: "Safe points make targets vulnerable and vice versa; vulnerable pool faces the vote.",
  highest_count: "Highest vote total exits.",
  majority_elimination: "Highest vote total exits.",
  even_votes: "Only even totals qualify (including 0); highest even exits.",
  restricted_history: "Cannot repeat a prior EXIT target; no legal target forfeits.",
  two_names: "Empowered names two; Override holder may swap one before the final vote.",
};

function formatDisplayName(id: string | undefined): string | undefined {
  if (!id) return undefined;
  return FORMAT_DISPLAY_NAMES[id] ?? id.replace(/_/g, " ");
}

function refName(value: unknown): string {
  if (typeof value === "string") return value;
  const rec = asRecord(value);
  return asString(rec?.name) ?? asString(rec?.id) ?? "Unknown";
}

function extractRefList(value: unknown): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(refName);
  if (typeof value === "string" || typeof value === "object") return [refName(value)];
  return [];
}

function parseVoteCounts(raw: unknown): VoteCountRow[] {
  return asArray(raw)
    .map((item): VoteCountRow | null => {
      const rec = asRecord(item);
      if (!rec) return null;
      const votes = asNumber(rec.votes);
      if (votes === undefined) return null;
      return {
        player: refName(rec.player ?? rec.target ?? rec.name),
        votes,
      };
    })
    .filter((row): row is VoteCountRow => row !== null);
}

function normalizePolarity(raw: string | undefined): string | null {
  if (!raw) return null;
  if (raw === "eliminate") return "exit";
  return raw;
}

function parseBallotList(raw: unknown): BallotRow[] {
  return asArray(raw)
    .map((item): BallotRow | null => {
      const rec = asRecord(item);
      if (!rec) return null;
      const forfeited = rec.forfeited === true;
      const weight = asNumber(rec.weight);
      return {
        voter: refName(rec.voter ?? rec.voterName ?? rec.actor),
        target: forfeited || rec.target === null ? null : refName(rec.target ?? rec.targetName ?? rec.nominee),
        polarity: normalizePolarity(asString(rec.polarity)),
        ...(forfeited ? { forfeited: true } : {}),
        ...(weight !== undefined ? { weight } : {}),
      };
    })
    .filter((row): row is BallotRow => row !== null);
}

function formatStageLabel(stage: string): string {
  return stage
    .replace(/_/g, " ")
    .replace(/\b\w/g, ch => ch.toUpperCase());
}

export function RoundFactsView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const [attachedKey, setAttachedKey] = useState<string | null>(null);
  const gameRec = asRecord(data.game);
  const gameId = asString(gameRec?.id);
  const slug = asString(gameRec?.slug) ?? gameId ?? "";
  const gameTitle = asString(gameRec?.title);
  const gameKernel = asString(gameRec?.gameKernel) ?? "format";
  const canonical = asRecord(data.canonicalGameFacts);
  const roundFacts = asRecord(canonical?.roundFacts);
  const round = asNumber(roundFacts?.round) ?? 1;
  const phase = asString(roundFacts?.phase);
  const playersRec = asRecord(roundFacts?.players);
  const alive = asArray(playersRec?.alive);
  const eliminated = asArray(playersRec?.eliminated);
  const shielded = asArray(playersRec?.shielded);

  const formatRec = asRecord(roundFacts?.format);
  const standardVote = asRecord(roundFacts?.standardVote);
  const powerRec = asRecord(roundFacts?.power);
  const councilRec = asRecord(roundFacts?.council);
  const endgameRec = asRecord(roundFacts?.endgame);

  const selectedFormatId =
    asString(formatRec?.selectedFormatId)
    ?? asString(formatRec?.formatId)
    ?? asString(formatRec?.selectedFormat);
  const formatName =
    asString(formatRec?.formatName)
    ?? formatDisplayName(selectedFormatId);
  const formatRuleHint = selectedFormatId ? FORMAT_RULE_HINTS[selectedFormatId] : undefined;
  const offeredFormatIds = asArray(formatRec?.offeredFormatIds)
    .map(v => asString(v))
    .filter((v): v is string => Boolean(v));
  const resolutionKind = asString(formatRec?.resolutionKind);

  const ballotPresentation = asRecord(formatRec?.ballotPresentation);
  const ballotStatus = asString(ballotPresentation?.status);
  const rollCall = parseBallotList(ballotPresentation?.rollCall);
  const acceptedBallots = parseBallotList(formatRec?.acceptedBallots);
  const standardBallots = parseBallotList(standardVote?.votes ?? standardVote?.ballots);
  const councilBallots = parseBallotList(councilRec?.ledger);

  const empowerLedger = asArray(standardVote?.ledger)
    .map((item): { voter: string; target: string; revoteTarget: string | null } | null => {
      const rec = asRecord(item);
      if (!rec || !rec.empowerTarget) return null;
      return {
        voter: refName(rec.voter),
        target: refName(rec.empowerTarget),
        revoteTarget: rec.revoteEmpowerTarget ? refName(rec.revoteEmpowerTarget) : null,
      };
    })
    .filter((row): row is { voter: string; target: string; revoteTarget: string | null } => row !== null);
  const empowerTally = parseVoteCounts(standardVote?.empowerTally).filter(row => row.votes > 0);
  const empowerMethod = asString(standardVote?.method);

  const ballots =
    rollCall.length > 0
      ? rollCall
      : acceptedBallots.length > 0
        ? acceptedBallots
        : councilBallots.length > 0
          ? councilBallots
          : standardBallots;

  // Format-specific payloads (support both MCP surface keys and canonical keys)
  const safetyBounceRec = asRecord(formatRec?.safetyBounce);
  const twoNamesRec = asRecord(formatRec?.twoNames);
  const saveOrExitRec = asRecord(formatRec?.saveOrExit ?? formatRec?.saveOrEliminate);
  const shortListRec = asRecord(formatRec?.shortList ?? formatRec?.voteBomb);
  const highestCountRec = asRecord(formatRec?.highestCount ?? formatRec?.majorityElimination);
  const evenVotesRec = asRecord(formatRec?.evenVotes);
  const restrictedHistoryRec = asRecord(formatRec?.restrictedHistory);

  // Safety Bounce parsed fields
  const sbStarter = safetyBounceRec?.starter ? refName(safetyBounceRec.starter) : undefined;
  const sbPointers: BouncePointerRow[] = asArray(safetyBounceRec?.pointers)
    .map((item): BouncePointerRow | null => {
      const rec = asRecord(item);
      if (!rec) return null;
      const classification = asString(rec.classification);
      if (classification !== "safe" && classification !== "vulnerable") return null;
      return {
        actor: refName(rec.actor),
        target: refName(rec.target),
        classification,
      };
    })
    .filter((row): row is BouncePointerRow => row !== null);
  const sbSafe = extractRefList(safetyBounceRec?.safe);
  const sbVulnerable = extractRefList(safetyBounceRec?.vulnerable);
  const sbVoteTotals = parseVoteCounts(safetyBounceRec?.voteTotals);

  // Two Names parsed fields
  const tnInitialNominees = extractRefList(twoNamesRec?.initialNominees);
  const tnOverrideHolder = twoNamesRec?.overrideHolder ? refName(twoNamesRec.overrideHolder) : undefined;
  const tnOverrideAction = asString(twoNamesRec?.overrideAction);
  const tnRemovedNominee = twoNamesRec?.removedNominee ? refName(twoNamesRec.removedNominee) : undefined;
  const tnReplacementNominee = twoNamesRec?.replacementNominee ? refName(twoNamesRec.replacementNominee) : undefined;
  const tnFinalists = extractRefList(twoNamesRec?.finalists);
  const tnEligibleVoters = extractRefList(twoNamesRec?.eligibleVoters);
  const tnMingleWindows = asArray(twoNamesRec?.completedMingleWindows)
    .map(w => asString(w))
    .filter((w): w is string => Boolean(w));
  const tnPleas: TwoNamesPleaRow[] = asArray(twoNamesRec?.pleas)
    .map((item, idx): TwoNamesPleaRow | null => {
      const rec = asRecord(item);
      if (!rec) return null;
      return {
        speaker: refName(rec.speaker),
        ordinal: asNumber(rec.ordinal) ?? idx,
        status: asString(rec.status) ?? "accepted",
        text: asString(rec.text) ?? null,
      };
    })
    .filter((row): row is TwoNamesPleaRow => row !== null);
  const tnTotals = parseVoteCounts(twoNamesRec?.totals);

  // Save-or-Exit parsed fields
  const soeNets = parseVoteCounts(saveOrExitRec?.nets);
  const soeSavesMap = new Map(parseVoteCounts(saveOrExitRec?.savesReceived).map(r => [r.player, r.votes]));
  const soeExitsMap = new Map(parseVoteCounts(saveOrExitRec?.eliminateReceived).map(r => [r.player, r.votes]));
  const soeRows = [...soeNets]
    .sort((a, b) => a.votes - b.votes)
    .map(row => ({
      player: row.player,
      net: row.votes,
      saves: soeSavesMap.get(row.player) ?? 0,
      exits: soeExitsMap.get(row.player) ?? 0,
    }));

  // The Short List parsed fields
  const slTotals = parseVoteCounts(shortListRec?.totals);
  const slZeroSafe = extractRefList(shortListRec?.zeroSafe);
  const slPositiveTotals = slTotals.filter(r => r.votes > 0).sort((a, b) => a.votes - b.votes);

  // Highest Count parsed fields
  const hcTotals = parseVoteCounts(highestCountRec?.totals).sort((a, b) => b.votes - a.votes);

  // Even Votes parsed fields
  const evTotals = parseVoteCounts(evenVotesRec?.totals).sort((a, b) => b.votes - a.votes);
  const evEligible = extractRefList(evenVotesRec?.eligible);
  const evEligibleSet = new Set(evEligible);

  // Restricted History parsed fields
  const rhTotals = parseVoteCounts(restrictedHistoryRec?.totals).sort((a, b) => b.votes - a.votes);
  const rhForfeited = extractRefList(restrictedHistoryRec?.forfeited);

  // Format ties / tiebreaker
  const formatTied = extractRefList(formatRec?.tied);
  const formatTiebreaker = formatRec?.tiebreaker ? refName(formatRec.tiebreaker) : undefined;

  // Endgame parsed fields
  const endgameStage = asString(endgameRec?.stage);
  const endgameLastEmpowered = endgameRec?.lastEmpoweredFromRegularRounds
    ? refName(endgameRec.lastEmpoweredFromRegularRounds)
    : undefined;
  const endgameElimVotes = parseBallotList(endgameRec?.eliminationVotes);
  const endgameEliminated = endgameRec?.eliminated ? refName(endgameRec.eliminated) : undefined;
  const endgameElimMethod = asString(endgameRec?.eliminationMethod);
  const endgameJuryVotes = parseBallotList(endgameRec?.juryVotes);
  const endgameJuryWinner = endgameRec?.juryWinner ? refName(endgameRec.juryWinner) : undefined;
  const endgameJuryMethod = asString(endgameRec?.juryMethod);
  const endgameProgression = asRecord(endgameRec?.progression);

  // Classic Power / Council fields
  const powerActionRec = asRecord(powerRec?.action);
  const powerActionType = asString(powerActionRec?.action);
  const powerActionTarget = powerActionRec?.target ? refName(powerActionRec.target) : undefined;
  const powerShieldGranted = powerRec?.shieldGranted ? refName(powerRec.shieldGranted) : undefined;
  const powerAutoEliminated = powerRec?.autoEliminated ? refName(powerRec.autoEliminated) : undefined;
  const powerExposureScores = parseVoteCounts(powerRec?.exposureScores).filter(r => r.votes > 0);

  // Build vote tally breakdown by target (+ polarity if present) from non-forfeited ballots
  const tallyMap = new Map<string, { target: string; save: number; exit: number; total: number; voters: string[] }>();
  for (const row of ballots) {
    if (row.forfeited || !row.target) continue;
    const existing = tallyMap.get(row.target) ?? {
      target: row.target,
      save: 0,
      exit: 0,
      total: 0,
      voters: [],
    };
    const w = row.weight ?? 1;
    existing.total += w;
    if (row.polarity === "save") existing.save += w;
    else if (row.polarity === "exit") existing.exit += w;
    existing.voters.push(row.voter);
    tallyMap.set(row.target, existing);
  }
  const tallies = [...tallyMap.values()].sort((a, b) => b.total - a.total);
  const maxTally = Math.max(1, ...tallies.map(t => t.total));

  const roundEliminated = [
    ...extractRefList(formatRec?.eliminated),
    ...extractRefList(standardVote?.eliminated),
    ...extractRefList(councilRec?.eliminated),
    ...extractRefList(endgameRec?.eliminated),
    ...(powerAutoEliminated ? [powerAutoEliminated] : []),
  ].filter((name, idx, arr) => arr.indexOf(name) === idx);

  const empoweredName =
    (formatRec?.empowered ? refName(formatRec.empowered) : undefined)
    ?? (standardVote?.empowered ? refName(standardVote.empowered) : undefined)
    ?? (powerRec?.holder ? refName(powerRec.holder) : asString(powerRec?.winnerName));

  const shieldedNames = [
    ...shielded.map(refName),
    ...(powerShieldGranted ? [powerShieldGranted] : []),
  ].filter((name, idx, arr) => arr.indexOf(name) === idx);

  const nominees = extractRefList(councilRec?.candidates ?? councilRec?.nominees ?? powerRec?.finalCouncilCandidates ?? powerRec?.nominees);

  const hasRichRoundResult = Boolean(
    safetyBounceRec
    || twoNamesRec
    || saveOrExitRec
    || shortListRec
    || highestCountRec
    || evenVotesRec
    || restrictedHistoryRec
    || endgameRec
    || powerRec
    || councilRec,
  );

  const phaseAttr = normalizePhaseAttr(phase ?? endgameStage);
  const roundBackdrop =
    resolveHouseAssetUrl(nav.visuals?.backdropUrl, nav.webOrigin)
    ?? resolveHouseAssetUrl(
      endgameRec ? HOUSE_STATIC_ASSETS.juryBackdrop : HOUSE_STATIC_ASSETS.councilBackdrop,
      nav.webOrigin,
    );

  const resolvePlayer = (name: string) =>
    resolvePlayerVisual(nav.visuals, { name }, nav.webOrigin);

  const jumpRound = (nextRound: number) => {
    if (!slug || nextRound < 1 || !nav.features.canCallTools) return;
    void nav.openRoundFacts(slug, nextRound);
  };

  const renderPlayerButton = (name: string, ring: AvatarRing = "default", badge?: string) => {
    const visual = resolvePlayer(name);
    return (
      <PlayerChip
        name={name}
        avatarUrl={visual.avatarUrl}
        personaKey={visual.personaKey}
        webOrigin={nav.webOrigin}
        ring={ring}
        badge={badge}
        onClick={
          nav.features.canCallTools && slug
            ? () => void nav.openTimeline(slug, name)
            : undefined
        }
      />
    );
  };

  const renderInlinePlayer = (name: string, ring: AvatarRing = "default") => {
    const visual = resolvePlayer(name);
    return (
      <span className="row" style={{ gap: "6px", flexWrap: "nowrap" }}>
        <ContestantAvatar
          name={name}
          avatarUrl={visual.avatarUrl}
          personaKey={visual.personaKey}
          webOrigin={nav.webOrigin}
          size="xs"
          ring={ring}
          decorative
        />
        <strong>{name}</strong>
      </span>
    );
  };

  const empoweredVisual = empoweredName ? resolvePlayer(empoweredName) : undefined;
  const firstEliminatedVisual = roundEliminated[0] ? resolvePlayer(roundEliminated[0]) : undefined;
  const firstShieldedVisual = shieldedNames[0] ? resolvePlayer(shieldedNames[0]) : undefined;

  return (
    <div className="stack" data-phase={phaseAttr}>
      <HouseHeroBanner compact backdropUrl={roundBackdrop} gameKind="influence" phase={phaseAttr}>
        <div className="row-between">
          <div className="row">
            <h2 className="section-title">Round {round} Stat Sheet</h2>
            {gameTitle ? <span className="subtle">{gameTitle}</span> : null}
            <span className="pill">{gameKernel}</span>
            {formatName ? <span className="pill pill-info">{formatName}</span> : null}
            {endgameStage ? <span className="pill pill-warning">{formatStageLabel(endgameStage)}</span> : null}
            {phase ? <span className="pill">{phase}</span> : null}
          </div>
          <div className="row">
            {nav.features.canCallTools && slug ? (
              <>
                <button type="button" className="btn" disabled={round <= 1} onClick={() => jumpRound(round - 1)}>
                  ← R{Math.max(1, round - 1)}
                </button>
                <button type="button" className="btn" onClick={() => jumpRound(round + 1)}>
                  R{round + 1} →
                </button>
                <button type="button" className="btn" onClick={() => void nav.openGame(slug)}>
                  Overview
                </button>
                <button type="button" className="btn" onClick={() => void nav.openJuryBreakdown(slug)}>
                  Jury
                </button>
              </>
            ) : null}
            {nav.features.canUpdateModelContext && slug ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  const built = buildRoundFactsContext({
                    webOrigin: nav.webOrigin,
                    gameId,
                    slug,
                    gameTitle,
                    round,
                    gameKernel,
                    formatName,
                    phase,
                    empowered: empoweredName,
                    eliminated: roundEliminated.length > 0 ? roundEliminated.join(", ") : undefined,
                  });
                  const currentKey = `${slug}:${round}`;
                  void nav.attachContext(built.label, built.text, built.structuredContent)
                    .then(ok => {
                      if (ok) setAttachedKey(currentKey);
                    });
                }}
              >
                {attachedKey === `${slug}:${round}` ? "Attached ✓" : "Ask about this"}
              </button>
            ) : null}
            {slug ? (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void nav.openReplay({ slug, title: gameTitle, gameKind: "influence" })}
              >
                Watch Replay
              </button>
            ) : null}
          </div>
        </div>

        {offeredFormatIds.length > 0 || formatRuleHint ? (
          <div className="stack" style={{ gap: "4px" }}>
            {offeredFormatIds.length > 0 ? (
              <div className="row">
                <span className="subtle">Offered Formats:</span>
                {offeredFormatIds.map(id => {
                  const chosen = id === selectedFormatId;
                  return (
                    <span key={id} className={chosen ? "pill pill-info" : "pill"}>
                      {formatDisplayName(id)}{chosen ? " ✓" : ""}
                    </span>
                  );
                })}
                {resolutionKind ? (
                  <span className="pill">
                    {resolutionKind === "auto" ? "Auto-resolved" : "Clear resolution"}
                  </span>
                ) : null}
              </div>
            ) : null}
            {formatRuleHint ? <div className="subtle">{formatRuleHint}</div> : null}
          </div>
        ) : null}
      </HouseHeroBanner>

      <div className="spotlight-grid">
        <div className="stat-tile">
          <div className="stat-label">Alive</div>
          <div className="stat-value">{alive.length}</div>
        </div>
        {empoweredName && empoweredVisual ? (
          <div className="spotlight-tile spotlight-tile-empowered">
            <ContestantAvatar
              name={empoweredName}
              avatarUrl={empoweredVisual.avatarUrl}
              personaKey={empoweredVisual.personaKey}
              webOrigin={nav.webOrigin}
              size="md"
              ring="empowered"
            />
            <div style={{ minWidth: 0 }}>
              <div className="stat-label">{gameKernel === "classic" ? "Power Holder" : "Empowered"}</div>
              <div className="stat-value" style={{ fontSize: "14px" }}>{empoweredName}</div>
            </div>
          </div>
        ) : null}
        {roundEliminated.length > 0 && firstEliminatedVisual ? (
          <div className="spotlight-tile spotlight-tile-eliminated">
            <ContestantAvatar
              name={roundEliminated[0]!}
              avatarUrl={firstEliminatedVisual.avatarUrl}
              personaKey={firstEliminatedVisual.personaKey}
              webOrigin={nav.webOrigin}
              size="md"
              ring="eliminated"
            />
            <div style={{ minWidth: 0 }}>
              <div className="stat-label">Eliminated</div>
              <div className="stat-value" style={{ fontSize: "14px" }}>
                {roundEliminated.join(", ")}
              </div>
            </div>
          </div>
        ) : null}
        <div className="stat-tile">
          <div className="stat-label">Ballots Cast</div>
          <div className="stat-value">{ballots.length}</div>
        </div>
        {shieldedNames.length > 0 && firstShieldedVisual ? (
          <div className="spotlight-tile spotlight-tile-shielded">
            <ContestantAvatar
              name={shieldedNames[0]!}
              avatarUrl={firstShieldedVisual.avatarUrl}
              personaKey={firstShieldedVisual.personaKey}
              webOrigin={nav.webOrigin}
              size="md"
              ring="shielded"
            />
            <div style={{ minWidth: 0 }}>
              <div className="stat-label">Shielded</div>
              <div className="stat-value" style={{ fontSize: "14px" }}>
                {shieldedNames.join(", ")}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {formatTied.length > 0 || formatTiebreaker ? (
        <div className="banner banner-info row">
          <strong>Tiebreaker:</strong>
          {formatTied.length > 0 ? <span>Tied ({formatTied.join(", ")})</span> : null}
          {formatTiebreaker ? <span>· Broken by <strong>{formatTiebreaker}</strong></span> : null}
        </div>
      ) : null}

      {/* Safety Bounce */}
      {safetyBounceRec ? (
        <div className="card stack">
          <div className="row-between">
            <h3 className="subsection-title">Safety Bounce Chain</h3>
            <div className="row">
              {sbStarter ? <span className="pill pill-success">Starter (Safe): {sbStarter}</span> : null}
              {sbVulnerable.length === 1 && resolutionKind === "auto" ? (
                <span className="pill pill-danger">Sole Vulnerable · Auto-Exit</span>
              ) : null}
            </div>
          </div>

          {sbPointers.length > 0 ? (
            <div className="chain-list">
              {sbPointers.map((step, idx) => (
                <div key={`${step.actor}-${step.target}-${idx}`} className="chain-step">
                  <div className="row">
                    <span className="chain-index">{idx + 1}</span>
                    {renderPlayerButton(step.actor)}
                    <span className="subtle">→</span>
                    {renderPlayerButton(
                      step.target,
                      step.classification === "safe" ? "shielded" : "eliminated",
                    )}
                  </div>
                  <span className={step.classification === "safe" ? "pill pill-success" : "pill pill-danger"}>
                    {step.classification}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          <div className="grid-2">
            <div className="card-subtle stack">
              <div className="stat-label">Safe Pool ({sbSafe.length})</div>
              <div className="row">
                {sbSafe.length > 0
                  ? sbSafe.map((name, i) => <span key={`${name}-${i}`}>{renderPlayerButton(name, "shielded")}</span>)
                  : <span className="subtle">None</span>}
              </div>
            </div>
            <div className="card-subtle stack">
              <div className="stat-label">Vulnerable Pool ({sbVulnerable.length})</div>
              <div className="row">
                {sbVulnerable.length > 0
                  ? sbVulnerable.map((name, i) => <span key={`${name}-${i}`}>{renderPlayerButton(name, "eliminated")}</span>)
                  : <span className="subtle">None</span>}
              </div>
            </div>
          </div>

          {sbVoteTotals.length > 0 && tallies.length === 0 ? (
            <div className="stack" style={{ gap: "6px" }}>
              <div className="stat-label">Vulnerable Vote Totals</div>
              {sbVoteTotals.map(row => (
                <div key={row.player} className="row-between">
                  {renderInlinePlayer(row.player)}
                  <span className="subtle">{row.votes} vote{row.votes === 1 ? "" : "s"}</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Two Names */}
      {twoNamesRec ? (
        <div className="card stack">
          <div className="row-between">
            <h3 className="subsection-title">Two Names Breakdown</h3>
            <div className="row">
              {tnOverrideAction === "used" ? (
                <span className="pill pill-warning">Override Used</span>
              ) : tnOverrideAction === "declined" ? (
                <span className="pill">Override Declined</span>
              ) : null}
              {tnMingleWindows.map(win => (
                <span key={win} className="pill">
                  Mingle: {formatStageLabel(win)}
                </span>
              ))}
            </div>
          </div>

          <div className="grid-2">
            <div className="card-subtle stack">
              <div className="stat-label">Initial Pair</div>
              <div className="row">
                {tnInitialNominees.length > 0
                  ? tnInitialNominees.map((name, i) => (
                      <span key={`${name}-${i}`}>
                        {renderPlayerButton(name, name === tnRemovedNominee ? "shielded" : "empowered")}
                      </span>
                    ))
                  : <span className="subtle">Pending</span>}
              </div>
            </div>

            <div className="card-subtle stack">
              <div className="stat-label">Override Holder</div>
              <div className="row">
                {tnOverrideHolder ? renderPlayerButton(tnOverrideHolder, "empowered") : <span className="subtle">Pending</span>}
                {tnOverrideAction === "used" && tnRemovedNominee ? (
                  <span className="subtle">
                    Saved <strong>{tnRemovedNominee}</strong>
                    {tnReplacementNominee ? <> · Replaced by <strong>{tnReplacementNominee}</strong></> : null}
                  </span>
                ) : tnOverrideAction === "declined" ? (
                  <span className="subtle">Kept initial nominees</span>
                ) : null}
              </div>
            </div>
          </div>

          <div className="grid-2">
            <div className="card-subtle stack">
              <div className="stat-label">Final Two on the Block</div>
              <div className="row">
                {tnFinalists.length > 0
                  ? tnFinalists.map((name, i) => <span key={`${name}-${i}`}>{renderPlayerButton(name, "eliminated")}</span>)
                  : <span className="subtle">Pending</span>}
              </div>
            </div>

            {tnEligibleVoters.length > 0 ? (
              <div className="card-subtle stack">
                <div className="stat-label">Eligible Voters ({tnEligibleVoters.length})</div>
                <div className="row">
                  {tnEligibleVoters.map((name, i) => <span key={`${name}-${i}`}>{renderPlayerButton(name)}</span>)}
                </div>
              </div>
            ) : null}
          </div>

          {tnPleas.length > 0 ? (
            <div className="stack">
              <div className="stat-label">Finalist Pleas</div>
              {tnPleas.map((plea, idx) => (
                <div key={`${plea.speaker}-${plea.ordinal}-${idx}`} className="card-subtle stack" style={{ gap: "4px" }}>
                  <div className="row-between">
                    <div className="row">
                      {renderInlinePlayer(plea.speaker)}
                      <span className="pill">Plea {plea.ordinal + 1}</span>
                    </div>
                    {plea.status !== "accepted" ? <span className="pill">{plea.status}</span> : null}
                  </div>
                  {plea.text ? (
                    <p className="plea-quote">{plea.text}</p>
                  ) : (
                    <span className="subtle">No plea delivered.</span>
                  )}
                </div>
              ))}
            </div>
          ) : null}

          {tnTotals.length > 0 && tallies.length === 0 ? (
            <div className="stack" style={{ gap: "6px" }}>
              <div className="stat-label">Finalist Vote Totals</div>
              {tnTotals.map(row => (
                <div key={row.player} className="row-between">
                  {renderInlinePlayer(row.player)}
                  <span className="subtle">{row.votes} vote{row.votes === 1 ? "" : "s"}</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Save-or-Exit */}
      {soeRows.length > 0 ? (
        <div className="card stack">
          <div className="row-between">
            <h3 className="subsection-title">Save-or-Exit Net Scores</h3>
            <span className="subtle">Lowest net exits</span>
          </div>
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Player</th>
                  <th>Net</th>
                  <th>Saves (+1)</th>
                  <th>Exits (−1)</th>
                </tr>
              </thead>
              <tbody>
                {soeRows.map(row => (
                  <tr
                    key={row.player}
                    className={nav.features.canCallTools && slug ? "clickable-row" : undefined}
                    onClick={() => {
                      if (nav.features.canCallTools && slug) void nav.openTimeline(slug, row.player);
                    }}
                  >
                    <td>{renderInlinePlayer(row.player, row.net < 0 ? "eliminated" : row.net > 0 ? "shielded" : "default")}</td>
                    <td>
                      <span className={row.net > 0 ? "pill pill-success" : row.net < 0 ? "pill pill-danger" : "pill"}>
                        {row.net > 0 ? `+${row.net}` : `${row.net}`}
                      </span>
                    </td>
                    <td>{row.saves}</td>
                    <td>{row.exits}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {/* The Short List */}
      {shortListRec ? (
        <div className="card stack">
          <div className="row-between">
            <h3 className="subsection-title">The Short List Qualification</h3>
            <span className="subtle">0 votes is safe · Fewest positive exits</span>
          </div>
          {slZeroSafe.length > 0 ? (
            <div className="row">
              <span className="subtle">Zero-Vote Safe ({slZeroSafe.length}):</span>
              {slZeroSafe.map((name, i) => <span key={`${name}-${i}`}>{renderPlayerButton(name, "shielded")}</span>)}
            </div>
          ) : null}
          {slPositiveTotals.length > 0 ? (
            <div className="stack" style={{ gap: "6px" }}>
              <div className="stat-label">On the Short List (Sorted Fewest → Most)</div>
              {slPositiveTotals.map((row, idx) => (
                <div key={row.player} className="row-between">
                  <div className="row">
                    {renderInlinePlayer(row.player, idx === 0 ? "eliminated" : "default")}
                    {idx === 0 ? <span className="pill pill-danger">Lowest positive</span> : null}
                  </div>
                  <span className="subtle">{row.votes} vote{row.votes === 1 ? "" : "s"}</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Even Votes */}
      {evenVotesRec ? (
        <div className="card stack">
          <div className="row-between">
            <h3 className="subsection-title">Even Votes Qualification</h3>
            <span className="subtle">Highest even total exits</span>
          </div>
          {evEligible.length > 0 ? (
            <div className="row">
              <span className="subtle">Eligible (Even Totals):</span>
              {evEligible.map((name, i) => <span key={`${name}-${i}`}>{renderPlayerButton(name, "empowered")}</span>)}
            </div>
          ) : (
            <div className="banner banner-info">
              All vote totals were odd — the Empowered contestant chooses from the full field.
            </div>
          )}
          {evTotals.length > 0 ? (
            <div className="data-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Player</th>
                    <th>Votes</th>
                    <th>Parity</th>
                  </tr>
                </thead>
                <tbody>
                  {evTotals.map(row => {
                    const eligible = evEligibleSet.has(row.player) || row.votes % 2 === 0;
                    return (
                      <tr key={row.player}>
                        <td>{renderInlinePlayer(row.player)}</td>
                        <td>{row.votes}</td>
                        <td>
                          <span className={eligible ? "pill pill-warning" : "pill pill-success"}>
                            {eligible ? "even · eligible" : "odd · safe"}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Restricted History */}
      {restrictedHistoryRec ? (
        <div className="card stack">
          <div className="row-between">
            <h3 className="subsection-title">Restricted History</h3>
            <span className="subtle">No repeat EXIT targets</span>
          </div>
          {rhForfeited.length > 0 ? (
            <div className="row">
              <span className="subtle">Forfeited Ballots ({rhForfeited.length}):</span>
              {rhForfeited.map((name, i) => <span key={`${name}-${i}`}>{renderPlayerButton(name, "empowered")}</span>)}
            </div>
          ) : (
            <span className="subtle">All voters had a legal target this round.</span>
          )}
          {rhTotals.length > 0 && tallies.length === 0 ? (
            <div className="stack" style={{ gap: "6px" }}>
              {rhTotals.map(row => (
                <div key={row.player} className="row-between">
                  {renderInlinePlayer(row.player)}
                  <span className="subtle">{row.votes} vote{row.votes === 1 ? "" : "s"}</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Highest Count summary when ballots aren't individually present */}
      {highestCountRec && hcTotals.length > 0 && tallies.length === 0 ? (
        <div className="card stack">
          <div className="row-between">
            <h3 className="subsection-title">Highest Count Totals</h3>
            <span className="subtle">Highest total exits</span>
          </div>
          {hcTotals.map(row => (
            <div key={row.player} className="row-between">
              {renderInlinePlayer(row.player)}
              <span className="subtle">{row.votes} vote{row.votes === 1 ? "" : "s"}</span>
            </div>
          ))}
        </div>
      ) : null}

      {/* Endgame (Reckoning / Tribunal / Judgment) */}
      {endgameRec ? (
        <div className="card stack">
          <div className="row-between">
            <h3 className="subsection-title">
              Endgame{endgameStage ? ` · ${formatStageLabel(endgameStage)}` : ""}
            </h3>
            <div className="row">
              {asString(endgameProgression?.kind) === "winner" && endgameProgression?.winner ? (
                <span className="pill pill-success">Winner: {refName(endgameProgression.winner)}</span>
              ) : asString(endgameProgression?.kind) === "stage" && asString(endgameProgression?.stage) ? (
                <span className="pill pill-info">
                  Next: {formatStageLabel(asString(endgameProgression?.stage) ?? "")}
                </span>
              ) : null}
            </div>
          </div>

          <div className="grid-stats">
            {endgameLastEmpowered ? (
              <div className="stat-tile">
                <div className="stat-label">Last Empowered</div>
                <div className="stat-value" style={{ fontSize: "14px" }}>{endgameLastEmpowered}</div>
              </div>
            ) : null}
            {endgameEliminated ? (
              <div className="stat-tile">
                <div className="stat-label">Eliminated</div>
                <div className="stat-value" style={{ fontSize: "14px" }}>
                  {endgameEliminated}{endgameElimMethod ? ` (${endgameElimMethod})` : ""}
                </div>
              </div>
            ) : null}
            {endgameJuryWinner ? (
              <div className="stat-tile">
                <div className="stat-label">Jury Winner</div>
                <div className="stat-value" style={{ fontSize: "14px" }}>
                  {endgameJuryWinner}{endgameJuryMethod ? ` (${endgameJuryMethod})` : ""}
                </div>
              </div>
            ) : null}
          </div>

          {endgameElimVotes.length > 0 ? (
            <div className="stack" style={{ gap: "6px" }}>
              <div className="stat-label">Endgame Elimination Votes</div>
              <div className="row">
                {endgameElimVotes.map((v, i) => (
                  <span key={`${v.voter}-${v.target}-${i}`} className="pill">
                    {v.voter} → {v.target ?? "—"}
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          {endgameJuryVotes.length > 0 ? (
            <div className="stack" style={{ gap: "6px" }}>
              <div className="stat-label">Jury Votes</div>
              <div className="row">
                {endgameJuryVotes.map((v, i) => (
                  <span key={`${v.voter}-${v.target}-${i}`} className="pill pill-success">
                    {v.voter} → {v.target ?? "—"}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Classic Power Action */}
      {powerRec && (powerActionType || powerExposureScores.length > 0) ? (
        <div className="card stack">
          <h3 className="subsection-title">Power Resolution</h3>
          {powerActionType ? (
            <div className="row">
              <span className="pill pill-info">{formatStageLabel(powerActionType)}</span>
              {powerActionTarget ? <span>Target: <strong>{powerActionTarget}</strong></span> : null}
            </div>
          ) : null}
          {powerExposureScores.length > 0 ? (
            <div className="row">
              <span className="subtle">Exposure Scores:</span>
              {powerExposureScores.map(row => (
                <span key={row.player} className="pill">
                  {row.player}: {row.votes}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {tallies.length > 0 ? (
        <div className="card stack">
          <div className="row-between">
            <h3 className="subsection-title">Vote Tally Breakdown</h3>
            {ballotStatus ? <span className="pill">{ballotStatus}</span> : null}
          </div>
          <div className="stack">
            {tallies.map(entry => (
              <div key={entry.target} className="stack" style={{ gap: "4px" }}>
                <div className="row-between">
                  <div className="row">
                    {renderInlinePlayer(
                      entry.target,
                      roundEliminated.includes(entry.target) ? "eliminated" : "default",
                    )}
                    {entry.save > 0 ? <span className="pill pill-success">+{entry.save} save</span> : null}
                    {entry.exit > 0 ? <span className="pill pill-danger">{entry.exit} exit</span> : null}
                  </div>
                  <span className="subtle">
                    {entry.total} vote{entry.total === 1 ? "" : "s"} ({entry.voters.join(", ")})
                  </span>
                </div>
                <div className="tally-bar-track">
                  <div
                    className="tally-bar-fill"
                    style={{ width: `${Math.round((entry.total / maxTally) * 100)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {ballots.length > 0 ? (
        <div className="card stack">
          <h3 className="subsection-title">Ballot Roll Call</h3>
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Voter</th>
                  <th>Target</th>
                  <th>Polarity</th>
                </tr>
              </thead>
              <tbody>
                {ballots.map((b, idx) => (
                  <tr
                    key={`${b.voter}-${b.target ?? "forfeit"}-${idx}`}
                    className={nav.features.canCallTools && slug ? "clickable-row" : undefined}
                    onClick={() => {
                      if (nav.features.canCallTools && slug) {
                        void nav.openTimeline(slug, b.voter);
                      }
                    }}
                  >
                    <td>{renderInlinePlayer(b.voter)}</td>
                    <td>
                      {b.forfeited
                        ? <span className="subtle">—</span>
                        : b.target
                          ? renderInlinePlayer(b.target)
                          : "—"}
                    </td>
                    <td>
                      {b.forfeited ? (
                        <span className="pill pill-warning">forfeited</span>
                      ) : b.polarity ? (
                        <span className={b.polarity === "save" ? "pill pill-success" : "pill pill-danger"}>
                          {b.polarity}
                        </span>
                      ) : (
                        <span className="subtle">vote</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : !hasRichRoundResult ? (
        <div className="card empty-state">
          <p className="muted">No ballots recorded for Round {round}.</p>
        </div>
      ) : null}

      {empowerLedger.length > 0 ? (
        <div className="card stack">
          <div className="row-between">
            <h3 className="subsection-title">Empower Vote Ledger ({empowerLedger.length})</h3>
            {empowerMethod ? <span className="pill">{empowerMethod}</span> : null}
          </div>
          {empowerTally.length > 0 ? (
            <div className="row">
              {empowerTally.map(row => (
                <span
                  key={row.player}
                  className={row.player === empoweredName ? "pill pill-info" : "pill"}
                >
                  {row.player}: {row.votes}
                </span>
              ))}
            </div>
          ) : null}
          <div className="row">
            {empowerLedger.map((entry, idx) => (
              <span key={`${entry.voter}-${idx}`} className="pill">
                {entry.voter} → {entry.revoteTarget ?? entry.target}
                {entry.revoteTarget && entry.revoteTarget !== entry.target ? " (revote)" : ""}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {(nominees.length > 0 || alive.length > 0 || eliminated.length > 0) ? (
        <div className="card stack">
          <h3 className="subsection-title">Board Context</h3>
          {nominees.length > 0 ? (
            <div className="row">
              <span className="subtle">Nominees:</span>
              {nominees.map((n, i) => <span key={`${n}-${i}`}>{renderPlayerButton(n, "empowered")}</span>)}
            </div>
          ) : null}
          {alive.length > 0 ? (
            <div className="row">
              <span className="subtle">Alive ({alive.length}):</span>
              {alive.map((p, i) => (
                <span key={i}>{renderPlayerButton(refName(p))}</span>
              ))}
            </div>
          ) : null}
          {eliminated.length > 0 ? (
            <div className="row">
              <span className="subtle">Previously Out ({eliminated.length}):</span>
              {eliminated.map((p, i) => (
                <span key={i}>{renderPlayerButton(refName(p), "eliminated")}</span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
