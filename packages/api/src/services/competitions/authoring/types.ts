import { positiveCountSchema } from "@influence/engine/competitions/communication";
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

export interface CompetitionPhaseDesign {
  id: string;
  maxOccurrences: number;
  windows: { kind: "lobby" | "group" | "whisper"; profile: "single" | "short" | "medium" | "long" }[];
}
export interface CompetitionDesign {
  version: 2;
  title: string;
  criteriaId: string;
  tiePolicyId: string;
  configJson: string;
  communication: CompetitionPhaseDesign[];
  interfaceNotes: string;
  rationale: string;
  rules: { id: string; text: string }[];
  issues: string[];
}
export const competitionDesignSchema = objectSchema({ version: { const: 2 }, title: id, criteriaId: id, tiePolicyId: id, configJson: text,
  communication: { type: "array", maxItems: 16, items: objectSchema({ id, maxOccurrences: positiveCountSchema,
    windows: { type: "array", minItems: 1, maxItems: 6, items: objectSchema({ kind: { enum: ["lobby", "group", "whisper"] }, profile: { enum: ["single", "short", "medium", "long"] } }) },
  }) }, interfaceNotes: text, rationale: text,
  rules: { type: "array", minItems: 1, maxItems: 32, items: objectSchema({ id, text }) }, issues: strings,
});
export interface CompetitionDesignAudit { verdict: "supported" | "needs_revision"; ruleIds: string[]; findings: string[]; examples: { id: string; description: string; expected: string }[]; fixtures: CompetitionFixture[] }
const examples = { type: "array", maxItems: 16, items: objectSchema({ id, description: text, expected: text }) };
export const competitionDesignAuditSchema = objectSchema({ verdict: { enum: ["supported", "needs_revision"] }, ruleIds: strings, findings: strings,
  examples, fixtures: { ...qualificationFixturesSchema, minItems: 0 },
});
