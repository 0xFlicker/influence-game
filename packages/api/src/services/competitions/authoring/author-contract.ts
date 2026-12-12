import type { CompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { nativeCompetitionSchema } from "@influence/engine/competitions/provider-schema";
import type { OutcomeRequirement } from "@influence/engine/competitions/result";
import { objectSchema, validateValue } from "@influence/engine/competitions/schemas";
import { validateCandidateSourcePackage } from "../../../competition-authoring/check-source";
import { validateCompetitionCandidateSources } from "../package-build";
import { packSourceFiles, validatePortablePath, type PortablePackage } from "../portable-package";
import { decodeCompetitionDesign, validateAuthoredConformance } from "./conformance";
import { auditPrompt, designPrompt, implementPrompt } from "./prompts";
import { competitionDesignAuditSchema, competitionDesignSchema, type CompetitionDesign, type CompetitionDesignAudit } from "./types";

export interface AuthorBrief {
  brief: string;
  seatCount: number;
  outcome: OutcomeRequirement;
  backgroundId: CompetitionBackgroundId;
}
export type SourceDraft = Pick<PortablePackage, "entries" | "sourceFiles">;
export interface AuthorTask {
  phase: "design" | "audit" | "implement";
  system: string;
  user: string;
  schema: Record<string, unknown>;
}

const path = { type: "string", minLength: 1, maxLength: 113 }; // Portable path includes "source/".
const draftSchema = objectSchema({
  entries: objectSchema({ rules: path, context: path, presentation: path }),
  sourceFiles: { type: "array", minItems: 3, maxItems: 250, items: objectSchema({ path, content: { type: "string", minLength: 1 } }) },
});

// Only the game commission and relevant previous work cross each model boundary.
function settings({ brief, seatCount, outcome, backgroundId }: AuthorBrief) {
  return { brief, seatCount, outcome, backgroundId, consequence: { kind: "record_result" } };
}

export function designTask(brief: AuthorBrief, prior?: PortablePackage, diagnostic?: string): AuthorTask {
  return {
    phase: "design", schema: nativeCompetitionSchema(competitionDesignSchema), system: designPrompt,
    user: JSON.stringify({ ...settings(brief), previous: prior && { brief: prior.brief, design: prior.design }, diagnostic }),
  };
}

export function auditTask(brief: AuthorBrief, design: CompetitionDesign, diagnostic?: string, prior?: PortablePackage): AuthorTask {
  return {
    phase: "audit", schema: nativeCompetitionSchema(competitionDesignAuditSchema), system: auditPrompt,
    user: JSON.stringify({
      ...settings(brief), design, diagnostic,
      previous: prior && {
        design: prior.design, examples: [prior.catalog.example, ...prior.catalog.additionalExamples ?? []],
        fixtures: prior.fixtures.fixtures,
      },
    }),
  };
}

export function implementTask(brief: AuthorBrief, design: CompetitionDesign, audit: CompetitionDesignAudit,
  options: { base?: PortablePackage; draft?: SourceDraft; diagnostic?: string } = {}): AuthorTask {
  const previous = options.draft ?? options.base;
  return {
    phase: "implement", schema: nativeCompetitionSchema(draftSchema), system: implementPrompt,
    user: JSON.stringify({
      ...settings(brief), design, examples: audit.examples, diagnostic: options.diagnostic,
      previous: previous && { entries: previous.entries, sourceFiles: previous.sourceFiles },
    }),
  };
}

export function decodeDesign(value: unknown): CompetitionDesign {
  const design = decodeCompetitionDesign(value);
  if (design.issues.length) throw new Error("Unresolved design issues: " + design.issues.join("; "));
  return design;
}

export function decodeAudit(design: CompetitionDesign, value: unknown): CompetitionDesignAudit {
  return validateAuthoredConformance(design, value).audit;
}

/** A review can veto the design. Only a fully checked approval can proceed to implementation. */
export function decodeReview(value: unknown, design: CompetitionDesign): CompetitionDesignAudit {
  const review = validateValue<CompetitionDesignAudit>(competitionDesignAuditSchema, value, "competition design review");
  if (review.verdict === "supported") return decodeAudit(design, review);
  if (!review.findings.some(finding => finding.trim())) throw new Error("A design revision requires a concrete finding");
  return review;
}

export function decodeDraft(value: unknown): SourceDraft {
  const draft = validateValue<SourceDraft>(draftSchema, value, "competition source draft");
  validateCompetitionCandidateSources(draft);
  validateCandidateSourcePackage({ version: 1, entries: draft.entries });
  for (const file of draft.sourceFiles) validatePortablePath("source/" + file.path);
  return draft;
}

/** The worker owns the manifest, sealed checks and dependency lock, even on repairs. */
export async function packAuthorDraft(root: string, slug: string, brief: AuthorBrief, design: CompetitionDesign,
  audit: CompetitionDesignAudit, draft: SourceDraft): Promise<Uint8Array> {
  const { examples, fixtures } = decodeAudit(design, audit);
  const { entries, sourceFiles } = decodeDraft(draft);
  const [example, ...additionalExamples] = examples.map(({ description, expected }) => ({ description, expected }));
  const json = (value: object) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
  return packSourceFiles(root, slug, {
    "brief.md": Buffer.from(brief.brief),
    "catalog.json": json({ seatCount: brief.seatCount, outcome: brief.outcome, backgroundId: brief.backgroundId, example, additionalExamples }),
    "design.json": json(design),
    "fixtures.json": json(fixtures),
    "package.json": json({ version: 1, entries }),
    ...Object.fromEntries(sourceFiles.map(({ path, content }) => ["source/" + path, Buffer.from(content)])),
  });
}
