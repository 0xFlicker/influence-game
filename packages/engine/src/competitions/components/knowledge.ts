import { ComponentError } from "./geometry";
export interface RuleKnowledge { playerId: string; slotIds: string[] }
export type KnowledgeAudience = { kind: "seat"; playerId: string } | { kind: "public" } | { kind: "combined" } | { kind: "operator" };
export function grantRule(knowledge: readonly RuleKnowledge[], playerId: string, slotId: string): RuleKnowledge[] {
  const actor = knowledge.find(item => item.playerId === playerId);
  if (!actor) throw new ComponentError("unknown_actor", "Unknown knowledge recipient");
  if (actor.slotIds.includes(slotId)) throw new ComponentError("known_rule", "You already know this scoring card");
  return knowledge.map(item => item.playerId === playerId ? { ...item, slotIds: [...item.slotIds, slotId] } : { ...item, slotIds: [...item.slotIds] });
}
export function sharedRule(knowledge: readonly RuleKnowledge[], slotId: string): RuleKnowledge[] {
  return knowledge.map(item => ({ ...item, slotIds: item.slotIds.includes(slotId) ? [...item.slotIds] : [...item.slotIds, slotId] }));
}
export function visibleRuleSlots(knowledge: readonly RuleKnowledge[], shared: readonly string[], audience: KnowledgeAudience): string[] {
  if (audience.kind === "public") return [...shared];
  if (audience.kind === "seat") {
    const actor = knowledge.find(item => item.playerId === audience.playerId);
    if (!actor) throw new ComponentError("unknown_actor", "Unknown observation actor");
    return [...actor.slotIds];
  }
  return [...new Set(knowledge.flatMap(item => item.slotIds))];
}
