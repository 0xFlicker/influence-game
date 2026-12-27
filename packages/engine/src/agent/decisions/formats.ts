import { ruleSheetForFormat } from "../../format-pressure";
import { formatSurfaceId, type FormatSurfaceId } from "../../format-vocabulary";
import {
  displayNameForFormat,
  isLaunchFormatId,
  type LaunchFormatId,
  type SealedElimFormatId,
} from "../../formats";
import { runSealedElimTargetDecision } from "../../formats/agent-surface";
import type { UUID } from "../../types";
import { buildPickRoundFormatTool, buildSaveOrEliminateBallotTool } from "../schemas/formats";
import { formatPickDecoder, saveOrExitDecoder } from "../semantics/formats";
import { targetDecoder } from "../semantics/players";
import type { DecisionTurn } from "../turn";
import {
  ACCEPTED_FORMAT_DECISION,
  activeFormatRule,
  type FormatDecisionResult,
  formatPlayersForIds,
  supplementalActiveFormatRule,
} from "./format-rules";

export async function pickRoundFormat(
  turn: DecisionTurn,
  offeredFormats: [LaunchFormatId, LaunchFormatId],
): Promise<FormatDecisionResult<{ formatId: string }>> {
  const offeredSurfaceFormats: [FormatSurfaceId, FormatSurfaceId] = [
    formatSurfaceId(offeredFormats[0]),
    formatSurfaceId(offeredFormats[1]),
  ];
  const offeredRules = offeredFormats
    .map((formatId) => {
      const label = displayNameForFormat(formatId);
      const rule = isLaunchFormatId(formatId)
        ? ruleSheetForFormat(formatId)
        : "House supplied this format id without a registered launch rule sheet.";
      return `- ${label} (format id: ${formatSurfaceId(formatId)}): ${rule}`;
    })
    .join("\n");
  const prompt =
    turn.userPrompt() +
    `
## Pick This Round's Format
You are empowered. Choose exactly one of the two House-offered formats below on your own. There is no group discussion or approval before you decide.
In speech and thinking, use the full product names shown below. The JSON response requires the matching format id.

${offeredRules}

No format is locked yet. Treat every format-specific plan as contingent until this choice is accepted.
Picking the format does not grant immunity. You remain eligible to cast sealed ballots, point during Safety Bounce, receive ballots, and exit under the format you choose.
Choose the format that best serves your current relationships, threat map, and ability to shape the round.

Return the pick_round_format JSON response with exactly one offered format id.`;

  const result = await turn.decide(
    prompt,
    buildPickRoundFormatTool(offeredSurfaceFormats),
    formatPickDecoder(offeredFormats),
  );
  const metadata = turn.metadata(result);
  return {
    formatId: result.formatId,
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...metadata,
    ...ACCEPTED_FORMAT_DECISION,
  };
}

export async function getSaveOrEliminateBallot(
  turn: DecisionTurn,
  aliveIds: UUID[],
): Promise<FormatDecisionResult<{ polarity: "save" | "eliminate"; targetId: UUID }>> {
  const { ctx } = turn;

  const legalTargets = formatPlayersForIds(ctx, aliveIds, { excludeSelf: true });
  const prompt =
    turn.userPrompt() +
    `
## Save-or-Exit Ballot
${supplementalActiveFormatRule(ctx, "save_or_eliminate")}

You have one ballot this round, sealed until the House reveal. Choose one action (SAVE for +1 net or EXIT for −1 net) and one remaining non-self contestant.
A SAVE uses your one ballot even when the target SAVEs you back.
Legal targets: ${legalTargets.map((player) => player.name).join(", ")}
If SAVE/EXIT chains or lowest-net tie outcomes are uncertain, call \`simulate_tally\` with \`format: "save_or_exit"\` and hypothetical ballots before locking your choice.

Return the save_or_exit_ballot JSON response.`;

  const result = await turn.decide(
    prompt,
    buildSaveOrEliminateBallotTool(legalTargets.map((player) => player.name)),
    saveOrExitDecoder(legalTargets),
  );
  const metadata = turn.metadata(result);
  return {
    polarity: result.polarity,
    targetId: result.target,
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...metadata,
    ...ACCEPTED_FORMAT_DECISION,
  };
}

async function getSealedElimBallot(
  turn: DecisionTurn,
  aliveIds: UUID[],
  formatId: SealedElimFormatId,
): Promise<FormatDecisionResult<{ targetId: UUID }>> {
  const { ctx } = turn;

  return runSealedElimTargetDecision({
    formatId,
    selfId: ctx.selfId,
    aliveIds,
    alivePlayers: ctx.alivePlayers,
    basePrompt: turn.userPrompt(),
    ruleSheet: activeFormatRule(ctx, formatId),
    callTool: ({ prompt, tool, traceAction }) => {
      const legalTargets = formatPlayersForIds(ctx, aliveIds, { excludeSelf: true });
      return turn.decide(prompt, tool, targetDecoder(traceAction, legalTargets, "targetId"));
    },
  });
}

export async function getVoteBombBallot(
  turn: DecisionTurn,
  aliveIds: UUID[],
): Promise<FormatDecisionResult<{ targetId: UUID }>> {
  return getSealedElimBallot(turn, aliveIds, "vote_bomb");
}

export async function getMajorityEliminationBallot(
  turn: DecisionTurn,
  aliveIds: UUID[],
): Promise<FormatDecisionResult<{ targetId: UUID }>> {
  return getSealedElimBallot(turn, aliveIds, "majority_elimination");
}

export async function getEvenVotesBallot(
  turn: DecisionTurn,
  aliveIds: UUID[],
): Promise<FormatDecisionResult<{ targetId: UUID }>> {
  return getSealedElimBallot(turn, aliveIds, "even_votes");
}

export async function getRestrictedHistoryBallot(
  turn: DecisionTurn,
  legalTargetIds: UUID[],
): Promise<FormatDecisionResult<{ targetId: UUID }>> {
  return getSealedElimBallot(turn, legalTargetIds, "restricted_history");
}
