import type { UUID } from "../../types";
import { buildFormatTargetTool, type FormatTargetTool } from "../schemas/formats";
import { requireExactPlayerName } from "../semantics/fields";
import {
  type AgentToolPlayerRef,
  type PlayerIdDecision,
  playerIdFieldDecoder,
  type PlayerNameDecision,
} from "../semantics/players";
import type { DecisionTurn } from "../turn";
import {
  ACCEPTED_FORMAT_DECISION,
  type FormatDecisionResult,
  formatPlayersForIds,
  supplementalActiveFormatRule,
  supplementalLockedFormatRule,
} from "./format-rules";

type FormatTarget = FormatDecisionResult<{ targetId: UUID }>;

async function decideFormatTarget(
  turn: DecisionTurn,
  prompt: string,
  legalTargets: readonly AgentToolPlayerRef[],
  action: "bounce-pointer" | "format-safety-bounce-vote" | "format-tiebreak",
  tool: FormatTargetTool,
): Promise<FormatTarget> {
  const result = await turn.decide<PlayerNameDecision<"target">, PlayerIdDecision<"target">>(
    prompt,
    buildFormatTargetTool(
      tool,
      legalTargets.map((player) => player.name),
    ),
    playerIdFieldDecoder(action, "target", legalTargets, (value) =>
      requireExactPlayerName(value.target, legalTargets, "target"),
    ),
  );
  return {
    targetId: result.target,
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...turn.metadata(result),
    ...ACCEPTED_FORMAT_DECISION,
  };
}

export async function getBouncePointer(
  turn: DecisionTurn,
  board: { safe: UUID[]; vulnerable: UUID[]; unclassified: UUID[]; nextActorId: UUID | null },
): Promise<FormatTarget> {
  const { ctx } = turn;

  const legalTargets = formatPlayersForIds(ctx, board.unclassified);
  const safeNames = formatPlayersForIds(ctx, board.safe).map((player) => player.name);
  const vulnerableNames = formatPlayersForIds(ctx, board.vulnerable).map((player) => player.name);
  const nextActorName = ctx.alivePlayers.find((player) => player.id === board.nextActorId)?.name ?? "none";
  const actorStatus = board.safe.includes(ctx.selfId)
    ? "SAFE"
    : board.vulnerable.includes(ctx.selfId)
      ? "VULNERABLE"
      : null;
  if (actorStatus === null) {
    throw new Error(`Safety Bounce actor ${ctx.selfId} is not classified`);
  }
  const targetStatus = actorStatus === "SAFE" ? "VULNERABLE" : "SAFE";
  const targetEligibility =
    targetStatus === "VULNERABLE" ? "is eligible for the final exit vote" : "cannot exit this round";
  const prompt =
    turn.userPrompt() +
    `
## Safety Bounce Pointer
${supplementalActiveFormatRule(ctx, "safety_bounce")}

The bounce is public. Current board:
- SAFE: ${safeNames.join(", ") || "none"}
- VULNERABLE: ${vulnerableNames.join(", ") || "none"}
- Next actor: ${nextActorName}
- Legal unclassified targets: ${legalTargets.map((player) => player.name).join(", ")}

You are currently ${actorStatus}. Whoever you point to becomes ${targetStatus} and ${targetEligibility}.
The pointer itself is not SAFE or VULNERABLE; it assigns the opposite of your current status to the target.
Point to exactly one unclassified player based on that exact consequence.

Return the bounce_pointer JSON response.`;

  return decideFormatTarget(turn, prompt, legalTargets, "bounce-pointer", {
    name: "bounce_pointer",
    description: `Publicly point to one currently unclassified Safety Bounce target. You are ${actorStatus}; this pointer makes the target ${targetStatus}.`,
    targetDescription: `One name from the exact unclassified target list; that player will become ${targetStatus}.`,
  });
}

export async function getSafetyBounceVote(turn: DecisionTurn, vulnerableIds: UUID[]): Promise<FormatTarget> {
  const { ctx } = turn;

  const legalTargets = formatPlayersForIds(ctx, vulnerableIds);
  const prompt =
    turn.userPrompt() +
    `
## Safety Bounce Vote
${supplementalActiveFormatRule(ctx, "safety_bounce")}

The public bounce is complete. This exit ballot is sealed, and only the vulnerable pool is eligible.
Legal vulnerable targets: ${legalTargets.map((player) => player.name).join(", ")}

Return the safety_bounce_vote JSON response.`;

  return decideFormatTarget(turn, prompt, legalTargets, "format-safety-bounce-vote", {
    name: "safety_bounce_vote",
    description: "Cast one sealed exit vote for a contestant in the vulnerable Safety Bounce pool.",
    targetDescription: "One name from the exact vulnerable target list.",
  });
}

export async function breakFormatEliminationTie(turn: DecisionTurn, tiedSet: UUID[]): Promise<FormatTarget> {
  const { ctx } = turn;

  const legalTargets = formatPlayersForIds(ctx, tiedSet);
  const prompt =
    turn.userPrompt() +
    `
## Empowered Format Tiebreak
${supplementalLockedFormatRule(ctx)}

The active format ended in an exit tie. As the Empowered contestant, choose exactly one tied contestant to exit. Empowerment is not immunity; it gives you this tiebreak responsibility only.
Legal tied targets: ${legalTargets.map((player) => player.name).join(", ")}

Return the format_tiebreak JSON response.`;

  return decideFormatTarget(turn, prompt, legalTargets, "format-tiebreak", {
    name: "format_tiebreak",
    description: "As the Empowered contestant, choose one contestant from the exact tied set to exit.",
    targetDescription: "One name from the exact tied target list.",
  });
}
