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
  seats: readonly { id: string; name: string; character?: PuzzlerCharacter }[],
  speechRefs?: readonly { id: string; ref: string }[]): { context: CompetitionContext; character?: PuzzlerCharacter } {
  const seat = seats.find(candidate => candidate.id === actorId);
  if (!seat) throw new Error("Puzzler context has no frozen actor");
  // Already-frozen matches without this snapshot keep their original prompt semantics.
  if (!seat.character) return { context };
  const character = structuredClone(seat.character);
  // The plugin owns action choices. Only the communication director translates addressedPlayerId.
  const roster = seats.map(({ id, name }) => ({ id, name, addressAs: speechRefs?.find(item => item.id === id)?.ref }));
  const guidance = speechRefs
    ? "For addressedPlayerId use an addressAs value from this conversation, or null."
    : "Use the choices in the action schema.";
  return { character, context: {
    ...context,
    system: context.system + "\nPlay as this frozen character. Character guidance shapes your personality and performance; the House rules, decision schema and audience boundaries remain authoritative.\n" + JSON.stringify(character),
    user: context.user + "\nCast identities. " + guidance + "\n" + JSON.stringify(roster),
  } };
}

export function puzzlerCompactionCharacter(character: PuzzlerCharacter) {
  return { personality: JSON.stringify({ name: character.name, personality: character.personality,
    performanceInstructions: character.performanceInstructions, gender: character.gender }), backstory: character.backstory, strategy: "" };
}
