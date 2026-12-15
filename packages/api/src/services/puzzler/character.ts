import type { CompetitionContext } from "@influence/engine/competitions/context";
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

export function withPuzzlerPromptGuidance(system: string): string {
  const delivery = audioDeliveryGuidance();
  const additions = [
    !system.includes(PUZZLER_THINKING_CONTENT_GUIDANCE) ? PUZZLER_THINKING_CONTENT_GUIDANCE : "",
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

/** Host-owned common identity, never another game's strategy instructions. */
export function puzzlerCharacterContext(context: CompetitionContext, actorId: string,
  seats: readonly { id: string; name: string; character?: PuzzlerCharacter }[]): { context: CompetitionContext; character?: PuzzlerCharacter } {
  const seat = seats.find(candidate => candidate.id === actorId);
  if (!seat) throw new Error("Puzzler context has no frozen actor");
  // Already-frozen matches without this snapshot keep their original prompt semantics.
  if (!seat.character) return { context };
  const character = structuredClone(seat.character);
  const roster = seats.map(({ id, name }) => ({ id, name }));
  return { character, context: {
    ...context,
    system: withPuzzlerPromptGuidance(
      context.system + "\nPlay as this frozen character. Character guidance shapes your personality and performance; the House rules, decision schema and audience boundaries remain authoritative.\n" + JSON.stringify(character),
    ),
    user: context.user + `\nYou are ${actorId}. Use the player IDs allowed by the decision schema.\nCast identities\n` + JSON.stringify(roster),
  } };
}

export function puzzlerCompactionCharacter(character: PuzzlerCharacter) {
  return { personality: JSON.stringify({ name: character.name, personality: character.personality,
    performanceInstructions: character.performanceInstructions, gender: character.gender }), backstory: character.backstory, strategy: "" };
}
