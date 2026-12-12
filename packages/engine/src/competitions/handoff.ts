import { canonicalDigest, digestSchema, idSchema, objectSchema, validateValue } from "./schemas";
import { houseCommissionSchema, type HouseCommission } from "./result";

export interface DesignInputManifest {
  version: 1;
  mode: "informed" | "blind";
  seatCount: number;
  brief: string;
  commission: HouseCommission;
  budget: { maxBuildAttempts: number; maxImageRequests: number; maxProviderCostUsd: number };
  sources: Array<{ id: string; digest: string; kind: "brief" | "game" | "players" | "history"; use: "design" }>;
  capabilities: Array<{ id: string; version: number; digest: string }>;
}
export interface HouseHandoff {
  version: 1;
  inputDigest: string;
  specificationDigest: string;
  rules: Array<{ id: string; text: string }>;
  communicationPolicyDigest: string;
  presentation: Array<{ kind: "rules" | "progression" | "assets" | "visual_mode" | "results"; requirements: string }>;
  independentExamples: Array<{ id: string; description: string; expected: string }>;
  issues: Array<{ kind: "unsupported_capability" | "contradictory_rule" | "underspecified_case"; ruleIds: string[]; description: string }>;
}
const array = (items: object, minItems = 0) => ({ type: "array", items, minItems });
const count = { type: "integer", minimum: 0 };
export const designInputSchema = objectSchema({
  version: { const: 1 }, mode: { enum: ["informed", "blind"] }, seatCount: { type: "integer", minimum: 1 },
  brief: idSchema, commission: houseCommissionSchema,
  budget: objectSchema({ maxBuildAttempts: { type: "integer", minimum: 1 }, maxImageRequests: count, maxProviderCostUsd: { type: "number", minimum: 0 } }),
  sources: array(objectSchema({ id: idSchema, digest: digestSchema, kind: { enum: ["brief", "game", "players", "history"] }, use: { const: "design" } })),
  capabilities: array(objectSchema({ id: idSchema, version: { type: "integer", minimum: 1 }, digest: digestSchema }), 1),
});
export const handoffSchema = objectSchema({
  version: { const: 1 }, inputDigest: digestSchema, specificationDigest: digestSchema,
  rules: array(objectSchema({ id: idSchema, text: idSchema }), 1), communicationPolicyDigest: digestSchema,
  presentation: array(objectSchema({ kind: { enum: ["rules", "progression", "assets", "visual_mode", "results"] }, requirements: idSchema }), 5),
  independentExamples: array(objectSchema({ id: idSchema, description: idSchema, expected: idSchema }), 1),
  issues: array(objectSchema({ kind: { enum: ["unsupported_capability", "contradictory_rule", "underspecified_case"] }, ruleIds: array(idSchema, 1), description: idSchema })),
});

export function validateDesignInput(value: unknown): DesignInputManifest {
  const input = validateValue<DesignInputManifest>(designInputSchema, value, "design input");
  if (input.mode === "blind" && input.sources.some(source => source.kind !== "brief")) throw new Error("Blind design cannot access game, player or history sources");
  for (const entries of [input.sources, input.capabilities]) if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw new Error("Duplicate input identity");
  if (input.commission.outcome.kind === "selection" && input.commission.outcome.count > input.seatCount) throw new Error("Selection exceeds seat count");
  return input;
}

/** Authoring text is a human/agent handoff, never a host gameplay instruction. */
export function validateHouseHandoff(value: unknown, inputValue: unknown, specification: string): HouseHandoff {
  const input = validateDesignInput(inputValue);
  const handoff = validateValue<HouseHandoff>(handoffSchema, value, "House handoff");
  if (handoff.inputDigest !== canonicalDigest(input) || handoff.specificationDigest !== canonicalDigest(specification)) throw new Error("House handoff input/specification mismatch");
  if (handoff.issues.length) throw new Error("House handoff has unresolved issues");
  if (handoff.presentation.length !== 5 || new Set(handoff.presentation.map(item => item.kind)).size !== 5) throw new Error("House handoff must cover all five presentation capabilities");
  for (const entries of [handoff.rules, handoff.independentExamples]) if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw new Error("Duplicate handoff identity");
  return handoff;
}
