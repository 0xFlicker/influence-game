import type { CompetitionContext } from "@influence/engine/competitions/context";
import { competitionOutcomeText, type HouseCommission } from "@influence/engine/competitions/result";
import { audioDeliveryGuidance } from "@influence/engine/audio-delivery";

/** Direction for authored thinking, matching engine THINKING_CONTENT_GUIDANCE verbatim for deduplication. */
const PUZZLER_THINKING_FIELD_GUIDANCE =
  "A brief fictional character explanation in first person, usually 2–4 short sentences. Describe the character's motive and next game move, not the model's private reasoning, a transcript recap or a checklist of whether to speak. Do not quote instructions or discuss output fields, internal IDs, delivery tags, length corrections or byte/token limits.";

export const PUZZLER_THINKING_CONTENT_GUIDANCE = [
  PUZZLER_THINKING_FIELD_GUIDANCE,
  "Set up the spoken message: what you want to accomplish, what you suspect or feel, and why this is the moment to say it. For a silent decision, focus on the choice or why you are listening. Do not merely repeat the speech or recap the room.",
  "Use game rules when they help explain your move, expressed as game consequences. Refer to people and choices by their names, not internal IDs.",
  "Keep JSON, structured outputs, schemas, field names, prompt guidelines, instruction compliance, tools, providers, technical/implementation rules, and byte/token/character-budget arithmetic out of thinking. Follow the response requirements without narrating them.",
  'Describe pacing naturally: "The round is almost over, and I can say enough to bring it to a close."',
  "Delivery tags may shape how the thought sounds; do not discuss selecting or applying those tags in the thought itself.",
].join("\n");

export const PUZZLER_CAST_GENDER_GUIDANCE =
  "Use the stored gender for each player in Cast identities. A null or absent gender is unspecified: use the character's name or neutral language, never guess from names. Gender does not specify personal pronouns; honor any explicitly stated pronouns.";

export function puzzlerCommissionGuidance(commission: HouseCommission): string {
  const headline = competitionOutcomeText(commission.outcome);
  if (commission.outcome.kind === "ranking") {
    return `Match stakes: ${headline} Every placement from 1st to last matters — optimize to finish as high in the final ranking as possible.`;
  }
  const { direction, count } = commission.outcome;
  if (direction === "top") {
    if (count === 1) {
      return `Match stakes: ${headline} Only 1st place wins this match — optimize to finish 1st rather than settling for a safe middle placement.`;
    }
    return `Match stakes: ${headline} Finishing anywhere inside the top ${count} succeeds; finishing outside the top ${count} fails. Prioritize securing a top-${count} finish over risking it just to climb higher within the top ${count}.`;
  }
  if (count === 1) {
    return `Match stakes: ${headline} Finishing last (bottom 1) loses and is singled out by the House, while every higher placement is safe. Prioritize staying out of last place over risking resources to chase 1st place, even if the base game rules say to maximize rank.`;
  }
  return `Match stakes: ${headline} Finishing in the bottom ${count} loses and is singled out by the House, while finishing above the bottom ${count} is safe. Prioritize staying out of the bottom ${count} over risking resources to chase 1st place, even if the base game rules say to maximize rank.`;
}

export function withPuzzlerPromptGuidance(system: string): string {
  const delivery = audioDeliveryGuidance();
  const additions = [
    !system.includes(PUZZLER_THINKING_CONTENT_GUIDANCE) ? PUZZLER_THINKING_CONTENT_GUIDANCE : "",
    !system.includes(PUZZLER_CAST_GENDER_GUIDANCE) ? PUZZLER_CAST_GENDER_GUIDANCE : "",
    !system.includes(delivery) ? delivery : "",
  ].filter(Boolean);
  return additions.length ? [system, ...additions].join("\n\n") : system;
}

export interface PuzzlerCharacter {
  name: string;
  personality: string;
  backstory: string;
  performanceInstructions: string | null;
  gender: string | null;
}

/** Host-owned common identity and match stakes, never another game's strategy instructions. */
export function puzzlerCharacterContext(
  context: CompetitionContext,
  actorId: string,
  seats: readonly { id: string; name: string; character?: PuzzlerCharacter }[],
  commission?: HouseCommission,
): { context: CompetitionContext; character?: PuzzlerCharacter } {
  const seat = seats.find(candidate => candidate.id === actorId);
  if (!seat) throw new Error("Puzzler context has no frozen actor");
  // Already-frozen matches without this snapshot keep their original prompt semantics.
  if (!seat.character) return { context };
  const character = structuredClone(seat.character);
  const roster = seats.map(({ id, name, character: seatCharacter }) => ({
    id,
    name,
    gender: seatCharacter?.gender ?? null,
  }));
  const stakesBlock = commission ? `\n${puzzlerCommissionGuidance(commission)}` : "";
  return { character, context: {
    ...context,
    system: withPuzzlerPromptGuidance(
      context.system + stakesBlock + "\nPlay as this frozen character. Character guidance shapes your personality and performance; the House rules, decision schema and audience boundaries remain authoritative.\n" + JSON.stringify(character),
    ),
    user: context.user + `\nYou are ${actorId}. Use the player IDs allowed by the decision schema.\nCast identities\n` + JSON.stringify(roster),
  } };
}

export function puzzlerCompactionCharacter(character: PuzzlerCharacter) {
  return { personality: JSON.stringify({ name: character.name, personality: character.personality,
    performanceInstructions: character.performanceInstructions, gender: character.gender }), backstory: character.backstory, strategy: "" };
}
