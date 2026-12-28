import type { AgentResponse, MingleIntentAction, MinglePreferredRoomSize } from "../../game-runner.types";
import { ProviderUnavailableError } from "../../provider-execution";
import { providerAbsentResponse } from "../failures";
import { normalizeStrategicLens, STRATEGIC_LENS_GUIDANCE, TOOL_MINGLE_INTENT, TOOL_RUMOR } from "../schemas/social";
import { agentToolSemanticDecoder } from "../semantics/decoder";
import {
  firstSemanticIssue,
  normalizeNullableString,
  normalizeRequiredString,
  requireNonEmptyString,
} from "../semantics/fields";
import { mingleIntentDecoder } from "../semantics/mingle";
import type { DecisionTurn } from "../turn";

function normalizePreferredRoomSize(value: unknown): MinglePreferredRoomSize {
  return value === "solo" ||
    value === "pair" ||
    value === "small_group" ||
    value === "large_group" ||
    value === "any"
    ? value
    : "any";
}

export async function getMingleIntent(turn: DecisionTurn): Promise<MingleIntentAction | null> {
  const { ctx } = turn;

  const roomCount = ctx.roomCount ?? 1;
  if (roomCount < 1) {
    return null;
  }

  const currentCounts =
    ctx.roomCounts && ctx.roomCounts.length > 0
      ? `\n## Current Room Counts\n${ctx.roomCounts
          .map((room) => `- Room ${room.roomId}: ${room.count} player${room.count === 1 ? "" : "s"}`)
          .join("\n")}`
      : "";
  const eligibleIntentPlayers = ctx.alivePlayers.filter((player) => player.id !== turn.id);
  const otherPlayers = eligibleIntentPlayers.map((player) => player.name);

  const prompt =
    turn.userPrompt() +
    `
## Your Task
Before the House assigns Mingle rooms, form your private Mingle intent.
This is hidden producer/debug strategy, not a message to other players.

Available other players: ${otherPlayers.join(", ") || "none"}
Available rooms: ${Array.from({ length: roomCount }, (_, index) => `Room ${index + 1}`).join(", ")}
${currentCounts}

Your intent should describe who you want to seek, who you want to avoid, what room size fits your plan, what you are trying to learn or set up, and what opening ask you might use if the assigned room context allows.
Most other players will expect you to name a target. You may also stay provisional, but explain why you are not naming a target yet.
Standing target check:
- A standing target is one remaining contestant you want to eventually send out of the game.
- If you name provisionalTarget, use exactly one name from Available other contestants. Never name yourself or anyone listed as exited.
- If your prior private strategy names an exited contestant or stale target: either pick a remaining replacement, or set provisionalTarget to null and explain why.
- It is valid to leave provisionalTarget null when your plan is relationship-building, alliance repair, or broad read gathering. The reason should be concrete.

${STRATEGIC_LENS_GUIDANCE}

Return the form_mingle_intent JSON response.`;

  try {
    const result = await turn.decide(prompt, TOOL_MINGLE_INTENT, mingleIntentDecoder(eligibleIntentPlayers));
    const metadata = turn.metadata(result);
    return {
      seekPlayers: result.seekPlayers.map((id) => eligibleIntentPlayers.find((player) => player.id === id)!.name),
      avoidPlayers: result.avoidPlayers.map((id) => eligibleIntentPlayers.find((player) => player.id === id)!.name),
      preferredRoomSize: normalizePreferredRoomSize(result.preferredRoomSize),
      purpose: normalizeRequiredString(result.purpose),
      provisionalTarget:
        result.provisionalTarget === null
          ? null
          : eligibleIntentPlayers.find((player) => player.id === result.provisionalTarget)!.name,
      noTargetReason: normalizeNullableString(result.noTargetReason),
      openingAsk: normalizeRequiredString(result.openingAsk),
      strategicLens: normalizeStrategicLens(result.strategicLens),
      strategicLensRationale: normalizeRequiredString(result.strategicLensRationale),
      thinking: result.thinking,
      reasoningContext: result.reasoningContext,
      ...metadata,
    };
  } catch (err) {
    if (!(err instanceof ProviderUnavailableError)) throw err;
    console.warn(
      `[agent-fallback] agent="${turn.name}" round=${ctx.round} method=getMingleIntent error="${err instanceof Error ? err.message : err}" fallback=skipped`,
    );
    return null;
  }
}

export async function getRumorMessage(turn: DecisionTurn): Promise<AgentResponse> {
  const { ctx } = turn;

  const isEarlyGame = ctx.round <= 2;

  const rumorStyle = isEarlyGame
    ? `This is EARLY in the game — Round ${ctx.round}. You barely know these people.
Your rumor should be subtle and suggestive, not a bold accusation:
- Share a grounded gut feeling or surface observation from public behavior.
- Question someone's vibe, timing, confidence, silence, warmth, nervousness, or follow-through.
- Use light, coded insinuation — NOT direct alliance accusations or unsupported strategic claims.
- Base the rumor on something you actually observed or plausibly noticed.
- You don't have enough information for bold claims yet. Keep it subtle and intriguing.

Do NOT accuse anyone of forming alliances, making deals, or plotting — it's too early for that.
Think gossip column, not courtroom prosecution.`
    : `Use coded, strategic language for maximum impact:
- HINT: Allude to what you learned in private without revealing specifics
- SUGGEST: Imply you know something others do not
- EXPOSE: Claim two players have a secret connection (true or false)
- MISDIRECT: Raise suspicion about an innocent player to protect yourself or an ally
- THREATEN: Promise consequences for a specific player next round

Frame accusations as insinuations and loaded questions rather than direct callouts.
The best rumors feel like insider knowledge leaked from a locked room.`;

  const prompt =
    turn.userPrompt() +
    `
## Your Task — ANONYMOUS RUMOR
Post an anonymous rumor to the public board. YOUR IDENTITY WILL NOT BE REVEALED
to other players. The audience is watching, but your fellow operatives will never
know you wrote this.

IMPORTANT: Do NOT directly quote or reveal what was said in private Mingle rooms.
You may hint at what you learned, but specifics should stay private.

${rumorStyle}

${STRATEGIC_LENS_GUIDANCE}

Keep it to 1-2 sentences. One sharp claim is better than two weak ones.
Return the spread_rumor JSON response.`;

  try {
    const result = await turn.decide<{
      thinking?: string;
      message?: unknown;
      strategicLens?: unknown;
      strategicLensRationale?: unknown;
      posture?: unknown;
      tacticalNote?: unknown;
      beliefUpdates?: unknown;
      reasoningContext?: string;
    }>(
      prompt,
      TOOL_RUMOR,
      agentToolSemanticDecoder("rumor", (value) =>
        firstSemanticIssue(
          requireNonEmptyString(value.message, "message"),
          requireNonEmptyString(value.strategicLensRationale, "strategicLensRationale"),
        ),
      ),
    );
    // Strip "The shadows whisper: " prefix if the LLM included it.
    const metadata = turn.metadata(result);
    return {
      thinking: result.thinking ?? "",
      message: normalizeRequiredString(result.message).replace(/^the\s+shadows?\s+whispers?:\s*/i, ""),
      reasoningContext: result.reasoningContext,
      strategicLens: normalizeStrategicLens(result.strategicLens),
      strategicLensRationale: normalizeRequiredString(result.strategicLensRationale),
      ...metadata,
    };
  } catch (err) {
    if (err instanceof ProviderUnavailableError) {
      return providerAbsentResponse(err);
    }
    throw err;
  }
}
