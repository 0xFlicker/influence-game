import type { PhaseContext } from "../../game-runner.types";
import { Phase, type UUID } from "../../types";
import type { AgentSeat } from "../continuity";
import { isEndgamePrompt } from "./phases";

export function buildCurrentBoardContractSection(seat: AgentSeat, ctx: PhaseContext): string {
  const isEndgame = isEndgamePrompt(ctx);
  const aliveNames = ctx.alivePlayers.map((player) => player.name + (player.id === seat.id ? " (YOU)" : ""));
  const eliminatedNames = seat.allPlayers
    .filter((player) => !ctx.alivePlayers.some((alive) => alive.id === player.id))
    .map((player) => player.name);
  const activeJuryNames = ctx.jury?.map((juror) => juror.playerName) ?? [];
  const activeJuryNameSet = new Set(activeJuryNames);
  const nonJuryEliminated = eliminatedNames.filter((name) => !activeJuryNameSet.has(name));
  const activeShieldNames = isEndgame
    ? []
    : ctx.alivePlayers.filter((player) => player.shielded).map((player) => player.name);
  const playerNameById = new Map(seat.allPlayers.map((player) => [player.id, player.name]));
  const currentEmpoweredName =
    !isEndgame && ctx.phase !== Phase.VOTE && ctx.empoweredId
      ? (playerNameById.get(ctx.empoweredId) ?? "unknown")
      : null;
  const councilCandidates = ctx.councilCandidates
    ? ctx.councilCandidates
        .map((id) => {
          const name = playerNameById.get(id) ?? "unknown";
          const isAlive = ctx.alivePlayers.some((player) => player.id === id);
          return isAlive ? name : `${name} (exited)`;
        })
        .join(" vs ")
    : null;
  const councilStatus = councilCandidates
    ? ctx.phase === Phase.COUNCIL
      ? `live Council vote between ${councilCandidates}`
      : `no live Council; most recent/resolved candidates: ${councilCandidates}`
    : "no live Council";
  const showClassicCouncilStatus =
    !ctx.formatPressure &&
    (ctx.phase === Phase.POWER ||
      ctx.phase === Phase.REVEAL ||
      ctx.phase === Phase.PRE_COUNCIL_HUDDLE ||
      ctx.phase === Phase.COUNCIL ||
      (ctx.phase === Phase.DIARY_ROOM && Boolean(councilCandidates)));
  const classicCouncilStatusLine = showClassicCouncilStatus ? `- Current Council status: ${councilStatus}\n` : "";
  const latestEliminated = ctx.latestEliminatedPlayerName ?? eliminatedNames.at(-1) ?? "none";
  const endgameStatus = ctx.endgameStage
    ? `${ctx.endgameStage}${ctx.finalists ? `; finalists ${ctx.finalists.map((id) => playerNameById.get(id) ?? id).join(" vs ")}` : ""}`
    : "not in endgame";

  const twoNames = ctx.twoNamesBoard;
  const nominatedOverrideGuidance =
    twoNames?.overrideAction === null &&
    !twoNames.replacementPending &&
    twoNames.overrideHolderId !== null &&
    twoNames.currentNomineeIds.includes(twoNames.overrideHolderId)
      ? `\n\n## Two Names Strategic Context\n${
          twoNames.overrideHolderId === seat.id
            ? "You are both nominated and, by luck, the Override holder. That means you can take yourself off the nomination block and return the decision to the Empowered player, who must nominate another player. Think about who might be the replacement nominee."
            : "The Override is also a nominee, so they will most likely use the Override on themselves."
        }`
      : "";
  const names = (ids: readonly UUID[]) => ids.map((id) => playerNameById.get(id) ?? id).join(" and ");
  const twoNamesSection = !twoNames
    ? ""
    : !twoNames.initialNomineeIds
      ? "- Two Names: no pair has been selected. You are Empowered and must select the initial nominees.\n"
      : `- Two Names initial nominees: ${names(twoNames.initialNomineeIds)}
- Two Names current nominees: ${names(twoNames.currentNomineeIds)}
- Two Names Empowered: ${names([twoNames.empoweredId])}
- Override holder: ${names(twoNames.overrideHolderId ? [twoNames.overrideHolderId] : [])}
- Override decision: ${twoNames.replacementPending ? "use selected for this pending replacement decision; not yet committed" : (twoNames.overrideAction ?? "pending")}
${twoNames.removedNomineeId ? `- Removed nominee: ${names([twoNames.removedNomineeId])}\n` : ""}${twoNames.replacementNomineeId ? `- Replacement nominee: ${names([twoNames.replacementNomineeId])}\n` : ""}- Pair status: ${twoNames.replacementPending ? "replacement pending; Empowered must name the second nominee" : twoNames.pairFinal ? "final" : "initial nominations; Override pending"}
- Ordinary exit voters${twoNames.pairFinal ? "" : " if this pair becomes final"}: ${twoNames.replacementPending ? "determined after replacement" : names(twoNames.eligibleVoterIds) || "none"}. Empowered breaks a tie instead of casting an ordinary ballot.
`;

  return `## Current Board Contract
Canonical current-board facts override private strategy, House summaries, vote history, and public transcript for live-state interpretation. They do not rewrite history.
- Remaining contestants: ${aliveNames.join(", ") || "none"}
- Exited contestants: ${eliminatedNames.length > 0 ? eliminatedNames.join(", ") : "none"}
- Current phase: ${ctx.phase}
- Current empowered player: ${isEndgame ? "none; endgame has no active empowerment" : (currentEmpoweredName ?? "none yet this round")}
- Active shields right now: ${activeShieldNames.length > 0 ? activeShieldNames.join(", ") : "none"}
${twoNamesSection}${classicCouncilStatusLine}- Latest resolved exit: ${latestEliminated}
- Current endgame status: ${endgameStatus}
- Active jurors: ${activeJuryNames.length > 0 ? activeJuryNames.join(", ") : "none"}
- Exited contestants who are not jurors: ${nonJuryEliminated.length > 0 ? nonJuryEliminated.join(", ") : "none"}
- Exited-contestant rule: exited contestants may be cited as history, evidence, motive, jury members, betrayed allies, accusations, or social context. They are not current targets, active allies, shield recipients, room targets, or normal-round voters.${nominatedOverrideGuidance}`;
}

export function buildRecentDecisionsSection(ctx: PhaseContext): string {
  const decisions = ctx.recentDecisions ?? [];
  const lines = decisions
    .map((decision) => `  - R${decision.round}/${decision.phase} ${decision.label}: ${decision.detail}`)
    .join("\n");
  if (!lines) return "";
  return `## Your Recent Decisions
These are typed already-recorded decisions, not instructions to repeat them. Use the round, phase, and labels to know when each decision happened.
${lines}`;
}

export function buildPostVotePressureSection(ctx: PhaseContext): string {
  const pressure = ctx.postVotePressure;
  const pressureIsVisible =
    !ctx.formatPressure &&
    (ctx.phase === Phase.MINGLE ||
      ctx.phase === Phase.POST_VOTE_MINGLE ||
      ctx.phase === Phase.POWER ||
      ctx.phase === Phase.REVEAL ||
      ctx.phase === Phase.PRE_COUNCIL_HUDDLE ||
      ctx.phase === Phase.COUNCIL);
  if (!pressure || !pressureIsVisible) return "";

  const selfPressure = pressure.players.find((player) => player.id === ctx.selfId);
  const statusLabels: Record<string, string> = {
    empowered: "you are empowered",
    locked_at_risk: "you are locked into Council danger by expose votes",
    empowered_selected: "you are in Council danger by the empowered player's selection",
    selectable_exposed: "you received expose votes and may be selected if unresolved pressure opens",
    current_at_risk: "you are currently at risk for council",
    replacement_risk: "you may become at risk from the remaining exposure bench if a shield is granted",
    fallback_risk: "you may become at risk only through all-player fallback, not from expose-vote ranking",
    safe: "you are not currently in the council pressure lane",
  };
  const currentAtRisk =
    pressure.currentAtRisk.map((player) => `${player.name} (${player.exposeScore})`).join(", ") || "none";
  const replacementRisk =
    pressure.replacementRisk.map((player) => `${player.name} (${player.exposeScore})`).join(", ") || "none";
  const selectableExposed =
    pressure.players
      .filter((player) => player.status === "selectable_exposed")
      .map((player) => `${player.name} (${player.exposeScore})`)
      .join(", ") || "none";
  const fallbackRisk =
    pressure.players
      .filter((player) => player.status === "fallback_risk")
      .map((player) => `${player.name} (${player.exposeScore})`)
      .join(", ") || "none";
  const shieldScenarios =
    pressure.shieldScenarios.length > 0
      ? pressure.shieldScenarios
          .map((scenario) => {
            const result =
              scenario.resultingAtRisk.map((player) => `${player.name} (${player.exposeScore})`).join(", ") ||
              "no clear replacement";
            return `  - If ${scenario.shieldedPlayer.name} receives a shield: ${result}`;
          })
          .join("\n")
      : "  - No shield scenario is currently projected.";

  return `
## Post-Vote Pressure
- Empowered player: ${pressure.empowered.name}
- Your status: ${selfPressure ? statusLabels[selfPressure.status] : "unknown"}
- Current at-risk players: ${currentAtRisk}
- Selectable exposed players not currently in the pair: ${selectableExposed}
- Replacement risk from the remaining exposure bench if a shield changes the lane: ${replacementRisk}
- Fallback risk if the exposure bench is too small or exhausted: ${fallbackRisk}
Shield scenarios:
${shieldScenarios}
Use these as live facts for strategy and conversation. You may plead, bargain, redirect pressure, flatter, threaten, or stay quiet if that fits your personality and position.`;
}
