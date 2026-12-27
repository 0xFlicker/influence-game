import { getFormatRegistration } from "../../formats";
import {
  buildTwoNamesInitialNamesTool,
  buildTwoNamesOverrideTool,
  buildTwoNamesTargetTool,
} from "../../formats/agent-surface";
import type {
  AgentCallOptions,
  AgentResponse,
  TwoNamesInitialNamesDecision,
  TwoNamesOverrideDecision,
  TwoNamesTargetDecision,
} from "../../game-runner.types";
import type { UUID } from "../../types";
import { targetDecoder } from "../semantics/players";
import { initialNamesDecoder, overrideDecoder } from "../semantics/two-names";
import type { DecisionTurn } from "../turn";
import { ACCEPTED_FORMAT_DECISION, formatPlayersForIds, supplementalActiveFormatRule } from "./format-rules";

export async function getTwoNamesInitialNames(
  turn: DecisionTurn,
  legalNomineeIds: UUID[],
): Promise<TwoNamesInitialNamesDecision> {
  const { ctx } = turn;

  const registration = getFormatRegistration("two_names");
  const legalNominees = formatPlayersForIds(ctx, legalNomineeIds);
  const prompt =
    turn.userPrompt() +
    `
## Two Names — Initial Nominations
${supplementalActiveFormatRule(ctx, "two_names")}

You are Empowered. Publicly nominate exactly two distinct contestants. You may not nominate yourself.
Legal nominees: ${legalNominees.map((player) => player.name).join(", ")}

The order is public reveal order. Return the ${registration.decision.initialNames.toolName} JSON response.`;

  const result = await turn.decide(
    prompt,
    buildTwoNamesInitialNamesTool(legalNominees.map((player) => player.name)),
    initialNamesDecoder(registration.decision.initialNames.traceAction, legalNominees),
  );
  const metadata = turn.metadata(result);
  return {
    firstNomineeId: result.firstNomineeId,
    secondNomineeId: result.secondNomineeId,
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...metadata,
    ...ACCEPTED_FORMAT_DECISION,
  };
}

export async function getTwoNamesOverride(
  turn: DecisionTurn,
  initialNomineeIds: [UUID, UUID],
): Promise<TwoNamesOverrideDecision> {
  const { ctx } = turn;

  const registration = getFormatRegistration("two_names");
  const nominees = formatPlayersForIds(ctx, initialNomineeIds);
  if (nominees.length !== 2) throw new Error("Two Names Override requires two living nominees.");
  const prompt =
    turn.userPrompt() +
    `
## Two Names — Override
${supplementalActiveFormatRule(ctx, "two_names")}

You hold Override. Either decline and keep both nominees, or remove exactly one nominee.
Current nominees: ${nominees.map((player) => player.name).join(", ")}

If you use Override, Empowered will immediately name a legal replacement. Return the ${registration.decision.override.toolName} JSON response.`;

  const result = await turn.decide(
    prompt,
    buildTwoNamesOverrideTool([nominees[0]!.name, nominees[1]!.name]),
    overrideDecoder(registration.decision.override.traceAction, nominees),
  );
  const metadata = turn.metadata(result);
  return {
    action: result.action,
    removedNomineeId: result.removedNomineeId,
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...metadata,
    ...ACCEPTED_FORMAT_DECISION,
  } as TwoNamesOverrideDecision;
}

async function getTwoNamesTargetDecision(
  turn: DecisionTurn,
  legalTargetIds: readonly UUID[],
  action: "replacement" | "ballot" | "tiebreak",
): Promise<TwoNamesTargetDecision> {
  const { ctx } = turn;

  const registration = getFormatRegistration("two_names");
  const descriptor = registration.decision[action];
  const legalTargets = formatPlayersForIds(ctx, legalTargetIds);
  const heading =
    action === "replacement"
      ? "Replacement Nominee"
      : action === "ballot"
        ? "Sealed Exit Ballot"
        : "Empowered Tiebreak";
  const instruction =
    action === "replacement"
      ? "Choose exactly one legal replacement nominee."
      : action === "ballot"
        ? "Vote privately for exactly one final nominee to exit."
        : "Choose exactly one tied final nominee to exit.";
  const prompt =
    turn.userPrompt() +
    `
## Two Names — ${heading}
${supplementalActiveFormatRule(ctx, "two_names")}

${instruction}
Legal choices: ${legalTargets.map((player) => player.name).join(", ")}

Return the ${descriptor.toolName} JSON response.`;

  const result = await turn.decide(
    prompt,
    buildTwoNamesTargetTool(
      action,
      legalTargets.map((player) => player.name),
    ),
    targetDecoder(descriptor.traceAction, legalTargets, "targetId"),
  );
  const metadata = turn.metadata(result);
  return {
    targetId: result.targetId,
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...metadata,
    ...ACCEPTED_FORMAT_DECISION,
  };
}

export async function getTwoNamesReplacement(
  turn: DecisionTurn,
  legalReplacementIds: UUID[],
): Promise<TwoNamesTargetDecision> {
  return getTwoNamesTargetDecision(turn, legalReplacementIds, "replacement");
}

export async function getTwoNamesBallot(
  turn: DecisionTurn,
  finalistIds: [UUID, UUID],
): Promise<TwoNamesTargetDecision> {
  return getTwoNamesTargetDecision(turn, finalistIds, "ballot");
}

export async function breakTwoNamesTie(
  turn: DecisionTurn,
  finalistIds: [UUID, UUID],
): Promise<TwoNamesTargetDecision> {
  return getTwoNamesTargetDecision(turn, finalistIds, "tiebreak");
}

export async function getTwoNamesPlea(
  turn: DecisionTurn,
  finalistIds: [UUID, UUID],
  options?: AgentCallOptions,
): Promise<AgentResponse> {
  const { ctx } = turn;

  const registration = getFormatRegistration("two_names");
  const finalists = formatPlayersForIds(ctx, finalistIds);
  if (!finalists.some((player) => player.id === ctx.selfId)) {
    throw new Error("Only a final Two Names nominee may make a plea.");
  }
  const opponent = finalists.find((player) => player.id !== ctx.selfId);
  if (!opponent) throw new Error("Two Names plea requires two living finalists.");

  const prompt =
    turn.userPrompt() +
    `
## Two Names — Public Plea
${supplementalActiveFormatRule(ctx, "two_names")}

You are one of the final nominees. Make a direct public case for why the other players should keep you over ${opponent.name}.
Keep it to 2-3 sentences. Do not invent votes or hidden information.`;
  return turn.speak(prompt, registration.decision.plea.traceAction, options?.signal);
}
