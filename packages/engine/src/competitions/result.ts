import { canonicalDigest, objectSchema, validateValue } from "./schemas";
export type OutcomeRequirement = { kind: "selection"; direction: "top" | "bottom"; count: number } | { kind: "ranking" };
export type CompetitionResult = { kind: "selection"; playerIds: string[] } | { kind: "ranking"; orderedPlayerIds: string[] };
export interface HouseCommission {
  outcome: OutcomeRequirement;
  consequence: { kind: "record_result" };
  criteriaId: string;
  tiePolicyId: string;
}
const id = { type: "string", minLength: 1 };
const ids = { type: "array", items: id, minItems: 1, uniqueItems: true };
export const outcomeRequirementSchema = { oneOf: [
  objectSchema({ kind: { const: "ranking" } }),
  objectSchema({ kind: { const: "selection" }, direction: { enum: ["top", "bottom"] }, count: { type: "integer", minimum: 1 } }),
] };
export const competitionResultSchema = { oneOf: [
  objectSchema({ kind: { const: "ranking" }, orderedPlayerIds: ids }),
  objectSchema({ kind: { const: "selection" }, playerIds: ids }),
] };
export const houseCommissionSchema = objectSchema({ outcome: outcomeRequirementSchema,
  consequence: objectSchema({ kind: { const: "record_result" } }), criteriaId: id, tiePolicyId: id });
export function validateCommission(value: unknown, roster: readonly string[]): HouseCommission {
  const commission = validateValue<HouseCommission>(houseCommissionSchema, value, "House commission");
  if (roster.length === 0 || new Set(roster).size !== roster.length || roster.some(id => !id)) throw new Error("Invalid frozen roster");
  if (commission.outcome.kind === "selection" && commission.outcome.count > roster.length) throw new Error("Selection count exceeds roster");
  return commission;
}
/** Host validates against a separately verified ordering, never count alone. */
export function resultFromRanking(roster: readonly string[], ranking: readonly string[], requirement: OutcomeRequirement): CompetitionResult {
  validateCommission({ outcome: requirement, consequence: { kind: "record_result" }, criteriaId: "verified", tiePolicyId: "verified" }, roster);
  if (ranking.length !== roster.length || new Set(ranking).size !== roster.length || ranking.some(id => !roster.includes(id))) throw new Error("Ranking must contain every frozen entrant exactly once");
  if (requirement.kind === "ranking") return { kind: "ranking", orderedPlayerIds: [...ranking] };
  const selected = new Set(requirement.direction === "top" ? ranking.slice(0, requirement.count) : ranking.slice(-requirement.count));
  return { kind: "selection", playerIds: roster.filter(id => selected.has(id)) };
}
export function assertCompetitionResult(value: unknown, roster: readonly string[], ranking: readonly string[], requirement: OutcomeRequirement): CompetitionResult {
  const result = validateValue<CompetitionResult>(competitionResultSchema, value, "competition result");
  const expected = resultFromRanking(roster, ranking, requirement);
  if (canonicalDigest(result) !== canonicalDigest(expected)) throw new Error("Result differs from frozen House requirement and verified ranking");
  return result;
}

/** Human-facing stakes, using the outcome frozen by the House for this match. */
export function competitionOutcomeText(outcome: OutcomeRequirement): string {
  if (outcome.kind === "ranking") return "The House records the full ranking.";
  const players = outcome.count === 1 ? "player" : "players";
  return "The House selects the " + outcome.direction + " " + outcome.count + " " + players + " in the final ranking.";
}
