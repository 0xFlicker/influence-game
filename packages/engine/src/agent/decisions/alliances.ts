import type { AllianceAction, AllianceActionOpportunity } from "../../game-runner.types";
import { type AllianceActionHandle, allianceActionTool, allowedAllianceActions } from "../schemas/alliances";
import { allianceActionDecoder } from "../semantics/alliances";
import { normalizeNullableString } from "../semantics/fields";
import type { DecisionTurn } from "../turn";

export async function getAllianceAction(
  turn: DecisionTurn,
  opportunity: AllianceActionOpportunity,
): Promise<AllianceAction> {
  const { ctx } = turn;

  const otherPlayers = ctx.alivePlayers.filter((player) => player.id !== turn.id).map((player) => player.name);
  const allianceHandles: AllianceActionHandle[] =
    opportunity.kind === "proposer"
      ? (ctx.allianceContext?.activeAlliances ?? [])
          .filter((alliance) => alliance.status === "active" && alliance.memberIds.includes(turn.id))
          .map((alliance, index) => ({
            handle: `A${index + 1}`,
            allianceId: alliance.id,
            name: alliance.name,
          }))
      : [];
  const allowedActions = allowedAllianceActions(opportunity, allianceHandles);
  const opportunityPrompt =
    opportunity.kind === "response"
      ? `You are responding to the one current proposal selected by The House. The engine owns proposal identity; do not reproduce or infer ids.
Current proposal: ${opportunity.terms.name}; members=${opportunity.terms.memberNames.join(", ")}; purpose=${opportunity.terms.purpose}; timebox=${opportunity.terms.timebox ?? "none"}.
Allowed actions: ${allowedActions.join(", ")}.
${opportunity.counterAllowed ? "A counter must provide the complete replacement name, member roster, purpose, and timebox." : "The counter limit is exhausted, so counter is not legal in this opportunity."}`
      : `This is your proposer opportunity.
Allowed actions: ${allowedActions.join(", ")}.
${
  allianceHandles.length > 0
    ? `To amend one of your active alliances, choose its request-local handle and provide the complete replacement terms:\n${allianceHandles.map((entry) => `- ${entry.handle}: ${entry.name}`).join("\n")}`
    : "You have no active alliance available to amend."
}`;
  const namingRules =
    opportunity.kind === "proposer"
      ? `
Alliance name rules when proposing:
- Pick a name that is unique from visible active alliances, open proposals, and proposal history in your official alliance context.
- Base the name on a concrete shared trait, contrast, promise, risk, strategy, or relationship among the proposed members.
- Keep it short, interesting, engaging, and fun. It should feel like a watchable social-strategy faction, not a generic team label.
- Avoid vague stability words as the main identity: "Calm", "Anchor", "Core", "Axis", "Circle", "Steady", "Solid", "Trust".
- Good examples: "The Late Voters", "Mirror Knives", "The Smoke Test", "Back Row Pact", "The Alibi Pair".
- Bad examples: "Calm Anchor Trio", "Steady Core", "Trust Circle", "Calm Axis".
`
      : "";
  const openPrompt = `
## Your Task
This is the official named-alliance action window after the round format was chosen.

${opportunityPrompt}

Rules:
- Official alliance truth requires every required live member to accept or trial the same proposal version.
- You may be in multiple alliances.
- Do not propose an alliance of only yourself.
- Do not use alliance chat here; this is a structured request window.
- Do not recreate an active alliance with the exact same member roster; use its upcoming huddle if The House grants one.
- Overlapping alliances are legal. Layer them when it helps: a final-two pair can sit inside a final-three voting pod, which can sit inside a final-four shield or majority bloc.
- Do not default every proposal to you plus the same two perceived stable players. Choose 2 players for a tight promise, 3 for a voting pod, or 4 for a larger shield/majority.
${namingRules}

Available other players: ${otherPlayers.join(", ") || "none"}
${
  opportunity.kind === "proposer"
    ? "If proposing, make the roster size intentional and name a concrete purpose tied to the locked format: the ballot or pointer target, expected votes, and a contingency if the bloc falls short. Use the full format name and legal actions from Current Format Pressure; do not drift into abstract format language."
    : "If countering, make the complete replacement terms concrete and legal under Current Format Pressure."
}`;

  const promptContext =
    opportunity.kind === "response" && ctx.allianceContext
      ? {
          ...ctx,
          allianceContext: {
            ...ctx.allianceContext,
            openProposals: ctx.allianceContext.openProposals.filter(
              (proposal) => proposal.lineageId === opportunity.lineageId,
            ),
          },
        }
      : ctx;
  const result = await turn.decide(
    turn.userPrompt(promptContext) + openPrompt,
    allianceActionTool(opportunity, allianceHandles, allowedActions),
    allianceActionDecoder({
      alivePlayers: ctx.alivePlayers,
      selfName: turn.name,
      opportunity,
      allianceHandles,
      allowedActions,
    }),
  );
  const metadata = turn.metadata(result);
  const { action } = result;
  const base = {
    thinking: result.thinking,
    reasoningContext: result.reasoningContext,
    ...metadata,
  };
  const terms = {
    name: normalizeNullableString(result.name)!,
    memberNames: result.memberIds.map((id) => ctx.alivePlayers.find((player) => player.id === id)!.name),
    purpose: normalizeNullableString(result.purpose)!,
    timebox: normalizeNullableString(result.timebox),
  };
  if (opportunity.kind === "response") {
    if (action === "accept" || action === "decline" || action === "defer" || action === "trial") {
      return {
        action,
        lineageId: opportunity.lineageId,
        versionId: opportunity.versionId,
        ...base,
      };
    }

    if (action === "counter" && opportunity.counterAllowed) {
      return {
        action,
        lineageId: opportunity.lineageId,
        ...terms,
        ...base,
      };
    }

    return { action: "pass", ...base };
  }

  if (action === "propose") {
    return {
      action,
      ...terms,
      ...base,
    };
  }

  if (action === "amend") {
    const allianceId = result.allianceId!;
    return {
      action,
      allianceId,
      ...terms,
      ...base,
    };
  }

  return { action: "pass", ...base };
}
