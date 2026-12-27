import { assertMinglePolicy } from "@influence/engine/competitions/communication";
import { canonicalDigest, validateValue } from "@influence/engine/competitions/schemas";
import { freezeCompetitionFixtures, parseFixtureObject } from "../qualification/fixtures";
import { competitionDesignAuditSchema, competitionDesignSchema, type CompetitionDesign, type CompetitionDesignAudit } from "./types";

export function decodeCompetitionDesign(value: unknown): CompetitionDesign {
  const design = validateValue<CompetitionDesign>(competitionDesignSchema, value, "competition design");
  const config = parseFixtureObject(design.configJson, "Frozen competition configuration");
  canonicalDigest(config);
  if (new Set(design.rules.map(rule => rule.id)).size !== design.rules.length) throw new Error("Each competition rule needs a unique identity");
  if (new Set(design.communication.map(phase => phase.id)).size !== design.communication.length) throw new Error("Each conversation phase needs a unique identity");
  for (const policy of design.communication) {
    if (!("windows" in policy)) assertMinglePolicy(policy);
  }
  return design;
}

export function authoredGame(design: CompetitionDesign, seatCount: number) {
  return { seatCount, criteriaId: design.criteriaId, tiePolicyId: design.tiePolicyId,
    config: parseFixtureObject(design.configJson, "Frozen competition configuration"), communication: design.communication };
}

/** The audit is independent declarative data. Its checked assertions stay within the host. */
export function validateAuthoredConformance(design: CompetitionDesign, value: unknown) {
  decodeCompetitionDesign(design);
  const audit = validateValue<CompetitionDesignAudit>(competitionDesignAuditSchema, value, "competition design audit");
  const rules = design.rules.map(rule => rule.id);
  if (design.issues.length || audit.verdict !== "supported") throw new Error("The House design has unresolved findings: " + [...design.issues, ...audit.findings].join("; "));
  if (audit.findings.length) throw new Error("A supported audit cannot include unresolved findings");
  if (!audit.examples.length) throw new Error("Independent review needs a human-readable example");
  if (canonicalDigest([...audit.ruleIds].sort()) !== canonicalDigest([...rules].sort())) throw new Error("Independent review must cover each frozen rule exactly once");
  if (new Set(audit.examples.map(example => example.id)).size !== audit.examples.length) throw new Error("Duplicate independent example identity");
  return { audit, profile: freezeCompetitionFixtures(audit.fixtures, rules, canonicalDigest(design)) };
}
