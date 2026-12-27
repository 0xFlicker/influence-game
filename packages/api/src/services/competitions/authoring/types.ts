import { communicationPhasePolicySchema, minglePolicySchema, type CommunicationPolicy } from "@influence/engine/competitions/communication";
import { objectSchema } from "@influence/engine/competitions/schemas";
import type { OutcomeRequirement } from "@influence/engine/competitions/result";
import { qualificationFixturesSchema, type CompetitionFixture } from "../qualification/fixtures";
import type { CompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";

const text = { type: "string", minLength: 1 };
const id = { type: "string", minLength: 1, maxLength: 200 };
const strings = { type: "array", items: text };
export interface PortableDesignRequest {
  brief: string;
  outcome: OutcomeRequirement;
  consequence: { kind: "record_result" };
  backgroundId?: CompetitionBackgroundId;
  budget: { maxBuildAttempts: number; maxProviderCostUsd: number };
}

export interface CompetitionDesign {
  version: 2;
  title: string;
  criteriaId: string;
  tiePolicyId: string;
  configJson: string;
  communication: CommunicationPolicy[];
  interfaceNotes: string;
  rationale: string;
  rules: { id: string; text: string }[];
  issues: string[];
}
const fixed = communicationPhasePolicySchema.properties;
const fixedDesign = objectSchema({ ...fixed, id, windows: { ...fixed.windows, maxItems: 6 } });
const mingle = { ...minglePolicySchema.properties, id };
const designSchema = (mingleDesign: object) => objectSchema({
  version: { const: 2 }, title: id, criteriaId: id, tiePolicyId: id, configJson: text,
  communication: { type: "array", maxItems: 16, items: { oneOf: [fixedDesign, mingleDesign] } }, interfaceNotes: text, rationale: text,
  rules: { type: "array", minItems: 1, maxItems: 32, items: objectSchema({ id, text }) }, issues: strings,
});
export const competitionDesignSchema = designSchema({ ...minglePolicySchema, properties: mingle });
// Native strict output requires every field. The designer supplies [] when no checks apply.
export const modelCompetitionDesignSchema = designSchema(objectSchema(mingle));
export interface CompetitionDesignAudit { verdict: "supported" | "needs_revision"; ruleIds: string[]; findings: string[]; examples: { id: string; description: string; expected: string }[]; fixtures: CompetitionFixture[] }
const examples = { type: "array", maxItems: 16, items: objectSchema({ id, description: text, expected: text }) };
export const competitionDesignAuditSchema = objectSchema({ verdict: { enum: ["supported", "needs_revision"] }, ruleIds: strings, findings: strings,
  examples, fixtures: { ...qualificationFixturesSchema, minItems: 0 },
});
