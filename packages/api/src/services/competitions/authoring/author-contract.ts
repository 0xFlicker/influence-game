import type { CompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import type { CompetitionMediaAsset } from "@influence/engine/competitions/manifest";
import { nativeCompetitionSchema } from "@influence/engine/competitions/provider-schema";
import type { OutcomeRequirement } from "@influence/engine/competitions/result";
import { canonicalDigest, objectSchema, validateValue } from "@influence/engine/competitions/schemas";
import { validateCandidateSourcePackage } from "../../../competition-authoring/check-source";
import { validateCompetitionCandidateSources } from "../package-build";
import { packSourceFiles, validatePortablePath, type PortablePackage } from "../portable-package";
import { decodeCompetitionDesign, validateAuthoredConformance } from "./conformance";
import { auditPrompt, designPrompt } from "./prompts";
import { competitionDesignAuditSchema, modelCompetitionDesignSchema, type CompetitionDesign, type CompetitionDesignAudit } from "./types";

export interface AuthorBrief {
  brief: string;
  seatCount: number;
  outcome: OutcomeRequirement;
  backgroundId: CompetitionBackgroundId;
}
export type SourceDraft = Pick<PortablePackage, "entries" | "sourceFiles">;

/** Canonical content digest of a draft, invariant to entry key order and sourceFiles array order. */
export function canonicalDraftDigest(draft: SourceDraft): string {
  return canonicalDigest({
    entries: {
      rules: draft.entries.rules,
      context: draft.entries.context,
      presentation: draft.entries.presentation,
    },
    sourceFiles: [...draft.sourceFiles]
      .map(file => ({ path: file.path, content: file.content }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  });
}
export interface AuthorTask {
  phase: "design" | "audit";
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

export function designTask(brief: AuthorBrief, prior?: PortablePackage, diagnostic?: string,
  proposal?: CompetitionDesign, reviewFindings?: string[]): AuthorTask {
  return {
    phase: "design", schema: nativeCompetitionSchema(modelCompetitionDesignSchema), system: designPrompt,
    user: JSON.stringify({ ...settings(brief), previous: prior && { brief: prior.brief, design: prior.design },
      proposal, reviewFindings, diagnostic }),
  };
}

export function auditTask(brief: AuthorBrief, design: CompetitionDesign, diagnostic?: string, prior?: PortablePackage,
  reviewFindings?: string[]): AuthorTask {
  return {
    phase: "audit", schema: nativeCompetitionSchema(competitionDesignAuditSchema), system: auditPrompt,
    user: JSON.stringify({
      ...settings(brief), design, diagnostic, reviewFindings,
      previous: prior && {
        design: prior.design, examples: [prior.catalog.example, ...prior.catalog.additionalExamples ?? []],
        fixtures: prior.fixtures.fixtures,
      },
    }),
  };
}

// A reported issue is valid feedback for the designer. Only a changed proposal
// with no open issues may advance to independent review.
export function decodeDesign(value: unknown, proposal?: CompetitionDesign): CompetitionDesign {
  const design = decodeCompetitionDesign(value);
  const content = (d: CompetitionDesign) => canonicalDigest({ ...d, issues: [], rationale: "" });
  if (proposal && !design.issues.length && content(design) === content(proposal)) {
    throw new Error("The design is unchanged. Correct the reported problems in the rules or specification.");
  }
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
  audit: CompetitionDesignAudit, draft: SourceDraft,
  roomAssets?: readonly { asset: CompetitionMediaAsset; bytes: Uint8Array }[]): Promise<Uint8Array> {
  const { examples, fixtures } = decodeAudit(design, audit);
  const { entries, sourceFiles } = decodeDraft(draft);
  const [example, ...additionalExamples] = examples.map(({ description, expected }) => ({ description, expected }));
  const json = (value: object) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
  const roomEntries: Record<string, Uint8Array> = {};
  if (roomAssets && roomAssets.length > 0) {
    roomEntries["assets/rooms.json"] = json({ version: 1, assets: roomAssets.map(item => item.asset) });
    for (const item of roomAssets) {
      roomEntries[item.asset.path] = item.bytes;
    }
  }
  return packSourceFiles(root, slug, {
    "brief.md": Buffer.from(brief.brief),
    "catalog.json": json({ seatCount: brief.seatCount, outcome: brief.outcome, backgroundId: brief.backgroundId, example, additionalExamples }),
    "design.json": json(design),
    "fixtures.json": json(fixtures),
    "package.json": json({ version: 1, entries }),
    ...Object.fromEntries(sourceFiles.map(({ path, content }) => ["source/" + path, Buffer.from(content)])),
    ...roomEntries,
  });
}
