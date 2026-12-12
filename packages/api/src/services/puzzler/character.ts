import type { CompetitionContext } from "@influence/engine/competitions/context";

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
    system: context.system + "\nPlay as this frozen character. Character guidance shapes your personality and performance; the House rules, decision schema and audience boundaries remain authoritative.\n" + JSON.stringify(character),
    user: context.user + `\nYou are ${actorId}. Use the player IDs allowed by the decision schema.\nCast identities\n` + JSON.stringify(roster),
  } };
}

export function puzzlerCompactionCharacter(character: PuzzlerCharacter) {
  return { personality: JSON.stringify({ name: character.name, personality: character.personality,
    performanceInstructions: character.performanceInstructions, gender: character.gender }), backstory: character.backstory, strategy: "" };
}
