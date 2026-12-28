import { randomBytes } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { competitionSeatCount } from "@influence/engine/competitions/manifest";
import { competitionBackgrounds, defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { outcomeRequirementSchema } from "@influence/engine/competitions/result";
import { canonicalDigest, digestSchema, objectSchema } from "@influence/engine/competitions/schemas";
import { schema, type DrizzleDB } from "../../../db";
import { assertCompetitionOperator } from "../../puzzler/access";
import { latestPublication } from "../../puzzler/presentation-index";
import { presenterDraft, presenterFile, versionSource } from "../../puzzler/presenters";
import { validatePresentationEditSource, type PresentationEditInput } from "../../puzzler/author-presentation";
import { verifyPresentationAttachmentToken } from "../../puzzler/presentation-attachments";
import { decodePuzzlerRequest } from "../../puzzler/operations";
import { PuzzlerError } from "../../puzzler/journal";
import { schedulePuzzlerJob } from "../../cloud-job-dispatcher";
import { mapPayloadBatch, readJson, storeJson, type StoredPayload } from "../../payload-storage";
import type { PortablePackage } from "../portable-package";
import { installedPortablePackage } from "../portable-jobs";
import { canonicalDraftDigest, type AuthorBrief, type SourceDraft } from "./author-contract";
import type { CompetitionDesign, CompetitionDesignAudit } from "./types";
import { isCodexConfigured, requireCodexApiKey, type CodexWorkspace } from "./codex-client";
import {
  authorModel, BUILD_REASONING_EFFORTS, defaultBuilderModels, defaultBuilderReasoning, eligibleBuilderModels,
  normalizeBuilderReasoning, type BuildRoleModels, type BuildRoleReasoning,
} from "./build-provider";
import {
  readBuildRuntime, resolveEffectiveBudgetUsd, toBuildLiveSummary, upsertBuildRuntime,
  type BuildLiveSummary,
} from "./build-runtime";
import type { BuildPhaseCostEntry } from "./cost-ledger";
import type { FuzzRolloutSummary } from "./fuzz-runner";
import type { StoredRoomAsset } from "./room-generator";

export const DEFAULT_WORKSPACE_MINUTES = 45;
export const MIN_WORKSPACE_MINUTES = 15;
export const MAX_WORKSPACE_MINUTES = 180;

export const builds = schema.competitionBuilds;
export type BuildRow = typeof builds.$inferSelect;
export type BuildStage = BuildRow["stage"];
export type AuthoringPhase = "engine" | "engine_critic" | "rendering" | "visual_critic";
export type CriticGateStatus =
  | "pending"
  | "approved"
  | "needs_action"
  | "routed_to_repair"
  | "skipped_budget"
  | "failed"
  | "interrupted";
const active = ["designing", "specifying_tests", "authoring", "compiling", "checking", "interrupted"] as const;
export const activeBuild = inArray(builds.stage, [...active]);
export const claimable = and(activeBuild, or(isNull(builds.ownerEpoch), lte(builds.leaseExpiresAt, sql`now()`)));
export const lease = sql`now() + interval '120 seconds'`;

export type BuildKind = "game" | "presentation_edit";

export interface BuildRequest extends AuthorBrief {
  kind?: BuildKind;
  requestId: string;
  maxBuildAttempts: number;
  maxBuildCostUsd?: number;
  maxWorkspaceMinutes?: number;
  baseVersionDigest?: string;
  referenceVersionDigest?: string;
  models?: BuildRoleModels;
  reasoning?: Partial<BuildRoleReasoning>;
  resume?: { buildId: string; attempt: number; kind?: "submission" | "wip"; feedback?: string };
  presentationEdit?: PresentationEditInput;
  presentationEditTitle?: string;
}
const modelCatalogIdSchema = { type: "string", minLength: 1, maxLength: 120 };
const reasoningEffortSchema = { enum: [...BUILD_REASONING_EFFORTS] };
const buildModelsSchema = objectSchema({
  planning: modelCatalogIdSchema,
  engine: modelCatalogIdSchema,
  rendering: modelCatalogIdSchema,
  validator: modelCatalogIdSchema,
});
const buildReasoningSchema = objectSchema({
  planning: reasoningEffortSchema,
  engine: reasoningEffortSchema,
  rendering: reasoningEffortSchema,
  validator: reasoningEffortSchema,
}, ["planning", "engine", "rendering", "validator"]);
export const buildControls = {
  requestId: { type: "string", minLength: 1, maxLength: 120 },
  maxBuildAttempts: { type: "integer", minimum: 1, maximum: 3 },
  maxBuildCostUsd: { type: "number", exclusiveMinimum: 0 },
  maxWorkspaceMinutes: { type: "integer", minimum: MIN_WORKSPACE_MINUTES, maximum: MAX_WORKSPACE_MINUTES },
};
const presentationEditAnnotationSchema = objectSchema({
  momentId: { type: "string", minLength: 1, maxLength: 200 },
  ordinal: { type: "integer", minimum: 1 },
  label: { type: "string", maxLength: 240 },
  note: { type: "string", maxLength: 4000 },
  markupToken: { type: "string", minLength: 1, maxLength: 4096 },
}, ["ordinal", "label", "markupToken"]);

const presentationEditReferenceSchema = objectSchema({
  label: { type: "string", maxLength: 240 },
  token: { type: "string", minLength: 1, maxLength: 4096 },
});

const presentationEditRequestSchema = objectSchema({
  requestId: { type: "string", minLength: 1, maxLength: 120 },
  gameId: { type: "string", minLength: 1, maxLength: 200 },
  versionDigest: digestSchema,
  baseRevision: { type: "string", minLength: 1, maxLength: 12, pattern: "^(?:original|r[1-9][0-9]{0,8})$" },
  sourceDigest: digestSchema,
  audience: { enum: ["combined", "public"] },
  generalFeedback: { type: "string", maxLength: 12000 },
  annotations: { type: "array", maxItems: 20, items: presentationEditAnnotationSchema },
  referenceImages: { type: "array", maxItems: 8, items: presentationEditReferenceSchema },
  model: modelCatalogIdSchema,
  reasoning: reasoningEffortSchema,
  maxWorkspaceMinutes: { type: "integer", minimum: MIN_WORKSPACE_MINUTES, maximum: MAX_WORKSPACE_MINUTES },
  maxBuildCostUsd: { type: "number", exclusiveMinimum: 0 },
}, ["audience", "generalFeedback", "annotations", "referenceImages", "model", "reasoning", "maxWorkspaceMinutes", "maxBuildCostUsd"]);

interface PresentationEditHttpBody {
  requestId: string;
  gameId: string;
  versionDigest: string;
  baseRevision: string;
  sourceDigest: string;
  audience?: "combined" | "public";
  generalFeedback?: string;
  annotations?: Array<{ momentId: string; ordinal?: number; label?: string; note: string; markupToken?: string }>;
  referenceImages?: Array<{ label: string; token: string }>;
  model?: string;
  reasoning?: BuildRoleReasoning["rendering"];
  maxWorkspaceMinutes?: number;
  maxBuildCostUsd?: number;
}

const requestSchema = objectSchema({
  ...buildControls,
  brief: { type: "string", minLength: 1, maxLength: 8000 }, seatCount: competitionSeatCount,
  outcome: outcomeRequirementSchema, backgroundId: { enum: competitionBackgrounds.map(room => room.id) },
  baseVersionDigest: digestSchema, referenceVersionDigest: digestSchema,
  models: buildModelsSchema,
  reasoning: buildReasoningSchema,
}, ["maxBuildCostUsd", "maxWorkspaceMinutes", "baseVersionDigest", "referenceVersionDigest", "models", "reasoning"]);

export function revisionChanges(base: PortablePackage, design: CompetitionDesign, audit: CompetitionDesignAudit) {
  const previous = new Map(base.design.rules.map(rule => [rule.id, rule.text]));
  const proposed = new Map(design.rules.map(rule => [rule.id, rule.text]));
  const rules = Array.from(new Set([...previous.keys(), ...proposed.keys()]))
    .map(id => ({ before: previous.get(id), after: proposed.get(id) }))
    .filter(change => change.before !== change.after);
  const oldCases = new Map(base.fixtures.fixtures.map(item => [item.id, canonicalDigest(item)]));
  const newCases = new Map(audit.fixtures.map(item => [item.id, canonicalDigest(item)]));
  return { rules, checks: {
    added: [...newCases.keys()].filter(id => !oldCases.has(id)),
    changed: [...newCases.keys()].filter(id => oldCases.has(id) && oldCases.get(id) !== newCases.get(id)),
    removed: [...oldCases.keys()].filter(id => !newCases.has(id)),
  } };
}

export interface BuildCheckpoint {
  checkRestarts?: number;
  changes?: ReturnType<typeof revisionChanges>;
  sessionTitle?: string;
  model: string;
  models?: BuildRoleModels;
  reasoning?: BuildRoleReasoning;
  authoringPhase?: AuthoringPhase;
  calls: { design: number; audit: number; implement: number };
  extraAttempts?: number;
  criticCalls?: { engine: number; visual: number; render: number };
  criticStatus?: { engine?: CriticGateStatus; visual?: CriticGateStatus };
  criticPendingRepair?: {
    engine?: { draftSha256: string; diagnostic: string };
    visual?: { draftSha256: string; diagnostic: string };
  };
  costBreakdown?: BuildPhaseCostEntry[];
  estimatedCostUsd: number;
  unpricedAttempts: number;
  pending?: string;
  diagnostic?: string;
  // Keep the full findings across worker handoffs and malformed replies. The
  // operator diagnostic is shortened and may describe a later transport error.
  rejectedAudit?: StoredPayload<CompetitionDesignAudit>;
  design?: StoredPayload<CompetitionDesign>;
  audit?: StoredPayload<CompetitionDesignAudit>;
  draft?: StoredPayload<SourceDraft>;
  wipDraft?: StoredPayload<SourceDraft>;
  engineDraft?: StoredPayload<SourceDraft>;
  initialDraft?: StoredPayload<SourceDraft>;
  reference?: StoredPayload<SourceDraft>;
  fuzzSummary?: StoredPayload<FuzzRolloutSummary>;
  roomAssets?: StoredPayload<StoredRoomAsset[]>;
  roomGenerationAttempted?: boolean;
  presentationRevisionId?: string;
  presentationRevisions?: Array<{ revisionId: string; createdAt: string }>;
  codex?: CodexWorkspace;
}

async function findHistoricalDraftByStorageSha(
  db: Pick<DrizzleDB, "select">,
  buildId: string,
  targetSha: string,
): Promise<StoredPayload<SourceDraft> | null> {
  const events = await db
    .select({ body: schema.competitionBuildEvents.body })
    .from(schema.competitionBuildEvents)
    .where(eq(schema.competitionBuildEvents.buildId, buildId))
    .orderBy(desc(schema.competitionBuildEvents.sequence));
  for (const event of events) {
    const record = (await readJson(event.body)) as { checkpoint?: StoredPayload<BuildCheckpoint> };
    if (!record?.checkpoint) continue;
    const checkpoint = (await readJson(record.checkpoint)) as BuildCheckpoint;
    if (checkpoint.draft?.sha256 === targetSha) {
      return checkpoint.draft;
    }
  }
  return null;
}

/**
 * Upgrades any legacy raw storage-SHA pending critic repair digest into its order-invariant
 * `canonicalDraftDigest` by reading `progress.draft` (if still current) or recovering the
 * rejected draft from durable `competition_build_events` checkpoint history.
 */
export async function normalizePendingCriticRepairDigests(
  progress: Pick<BuildCheckpoint, "draft" | "criticPendingRepair">,
  options?: {
    db?: Pick<DrizzleDB, "select">;
    buildId?: string;
    resolveLegacyDraft?: (storageSha: string) => Promise<StoredPayload<SourceDraft> | null>;
  },
): Promise<void> {
  if (!progress.criticPendingRepair) return;
  const legacyKeys = (["engine", "visual"] as const).filter(key => {
    const pending = progress.criticPendingRepair?.[key];
    return Boolean(pending?.draftSha256 && !pending.draftSha256.startsWith("sha256:"));
  });
  if (legacyKeys.length === 0) return;

  const canonicalByRawSha = new Map<string, string>();
  for (const key of legacyKeys) {
    const pending = progress.criticPendingRepair[key];
    if (!pending?.draftSha256) continue;
    const rawSha = pending.draftSha256;
    let canonical = canonicalByRawSha.get(rawSha);
    if (!canonical) {
      let draftRef: StoredPayload<SourceDraft> | null =
        progress.draft?.sha256 === rawSha ? progress.draft : null;
      if (!draftRef && options?.resolveLegacyDraft) {
        draftRef = await options.resolveLegacyDraft(rawSha);
      }
      if (!draftRef && options?.db && options?.buildId) {
        draftRef = await findHistoricalDraftByStorageSha(options.db, options.buildId, rawSha);
      }
      if (draftRef) {
        canonical = canonicalDraftDigest(await readJson(draftRef));
        canonicalByRawSha.set(rawSha, canonical);
      }
    }
    if (canonical) {
      pending.draftSha256 = canonical;
    }
  }
}

export async function loadBuild(row: BuildRow) {
  const [input, progress] = await Promise.all([readJson(row.input) as Promise<BuildRequest>, readJson(row.checkpoint) as Promise<BuildCheckpoint>]);
  if (canonicalDigest(input) !== row.requestHash) throw new Error("Build inputs differ from the admitted request");
  return { input, progress };
}

async function qualificationPlaytestCostEntry(db: Pick<DrizzleDB, "select">, versionDigest: string | null): Promise<BuildPhaseCostEntry | null> {
  if (!versionDigest) return null;
  const matches = await db
    .select({ gameId: schema.puzzlerMatches.gameId })
    .from(schema.puzzlerMatches)
    .where(eq(schema.puzzlerMatches.versionDigest, versionDigest));
  if (!matches.length) return null;
  const rollups = await db
    .select()
    .from(schema.gameCostRollups)
    .where(and(
      inArray(schema.gameCostRollups.gameId, matches.map(m => m.gameId)),
      eq(schema.gameCostRollups.rollupScope, "game"),
    ));
  if (!rollups.length) return null;
  let calls = 0;
  let promptTokens = 0;
  let cachedTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;
  let estimatedMicrousd = 0;
  let actualMicrousd = 0;
  let unpricedCalls = 0;
  for (const r of rollups) {
    calls += r.callCount;
    promptTokens += r.promptTokens;
    cachedTokens += r.cachedTokens;
    completionTokens += r.completionTokens;
    reasoningTokens += r.reasoningTokens;
    estimatedMicrousd += r.estimatedCostMicrousd;
    actualMicrousd += r.actualCostMicrousd;
    unpricedCalls += r.unpricedCallCount;
  }
  return {
    phase: "qualification_playtest",
    model: `${matches.length} playtest ${matches.length === 1 ? "match" : "matches"}`,
    calls,
    promptTokens,
    cachedTokens,
    completionTokens,
    reasoningTokens,
    estimatedCostUsd: estimatedMicrousd / 1_000_000,
    reportedSpendUsd: actualMicrousd > 0 ? actualMicrousd / 1_000_000 : null,
    unpricedCalls,
  };
}

async function summary(db: Pick<DrizzleDB, "select">, row: BuildRow) {
  const { input, progress } = await loadBuild(row);
  const [design, audit, storedRooms, playtestCost, runtime] = await Promise.all([
    progress.design && readJson(progress.design),
    !active.some(stage => stage === row.stage) && progress.audit ? readJson(progress.audit) : undefined,
    progress.roomAssets ? readJson(progress.roomAssets) : undefined,
    qualificationPlaytestCostEntry(db, row.versionDigest),
    readBuildRuntime(db, row.id),
  ]);
  const rules = new Map(design?.rules.map(rule => [rule.id, rule.text]));
  const checks = audit?.fixtures.map(fixture => ({
    id: fixture.id, rules: fixture.ruleIds.map(id => rules.get(id) ?? id), steps: fixture.steps.map(step => step.operation),
  }));
  const costBreakdown = [...(progress.costBreakdown ?? [])];
  if (playtestCost) costBreakdown.push(playtestCost);
  const rooms = storedRooms?.map(item => ({
    id: item.asset.id,
    label: item.label,
    purpose: item.purpose,
    sha256: item.asset.sha256,
    mimeType: item.asset.mimeType,
    width: item.asset.width,
    height: item.asset.height,
    provenance: item.asset.provenance,
  }));
  const live: BuildLiveSummary | undefined = toBuildLiveSummary(runtime);
  const effectiveMaxBuildCostUsd = resolveEffectiveBudgetUsd(input.maxBuildCostUsd, runtime);
  const liveSpendUsd = live ? live.liveSpendUsd : 0;
  const displayedEstimatedCostUsd = active.some(stage => stage === row.stage)
    ? Math.max(progress.estimatedCostUsd, liveSpendUsd)
    : progress.estimatedCostUsd;
  const sessionTitle = runtime?.sessionTitle ?? progress.sessionTitle;
  const kind: BuildKind = input.kind ?? "game";
  const presentationEdit = input.presentationEdit
    ? {
        gameId: input.presentationEdit.gameId,
        versionDigest: input.presentationEdit.versionDigest,
        baseRevision: input.presentationEdit.baseRevision,
        sourceDigest: input.presentationEdit.sourceDigest,
        audience: input.presentationEdit.audience,
        generalFeedback: input.presentationEdit.generalFeedback,
        annotationCount: input.presentationEdit.annotations.length,
        annotations: input.presentationEdit.annotations.map(ann => ({
          momentId: ann.momentId,
          ordinal: ann.ordinal,
          label: ann.label,
          note: ann.note,
          hasMarkupImage: Boolean(ann.markupImage),
        })),
        referenceImageCount: input.presentationEdit.referenceImages?.length ?? 0,
        revisionId: progress.presentationRevisionId,
        revisions: progress.presentationRevisions,
      }
    : undefined;
  return { id: row.id, kind, stage: row.stage, createdAt: row.createdAt.toISOString(), versionDigest: row.versionDigest ?? undefined,
    brief: input.brief, seatCount: input.seatCount, outcome: input.outcome, backgroundId: input.backgroundId,
    maxBuildAttempts: input.maxBuildAttempts + (progress.extraAttempts ?? 0), maxBuildCostUsd: effectiveMaxBuildCostUsd,
    maxWorkspaceMinutes: input.maxWorkspaceMinutes ?? DEFAULT_WORKSPACE_MINUTES,
    baseVersionDigest: input.baseVersionDigest,
    referenceVersionDigest: input.referenceVersionDigest, resume: input.resume,
    presentationEdit,
    models: progress.models ?? input.models,
    reasoning: progress.reasoning ?? normalizeBuilderReasoning(input.reasoning),
    authoringPhase: progress.authoringPhase,
    sessionTitle,
    title: design?.title ?? input.presentationEditTitle, rules: design?.rules.map(rule => rule.text), checks, attempt: progress.calls.implement,
    estimatedCostUsd: displayedEstimatedCostUsd, unpricedAttempts: progress.unpricedAttempts + Number(!!(progress.pending || progress.codex?.pending) && !active.some(stage => stage === row.stage)),
    costBreakdown: costBreakdown.length > 0 ? costBreakdown : undefined,
    rooms: rooms && rooms.length > 0 ? rooms : undefined,
    live,
    diagnostic: progress.diagnostic, changes: progress.changes };
}

export async function readBuildBrief(db: DrizzleDB, digest: string) {
  const pkg = await installedPortablePackage(db, digest);
  return { seatCount: pkg.catalog.seatCount, outcome: pkg.catalog.outcome, backgroundId: pkg.catalog.backgroundId ?? defaultCompetitionBackgroundId,
    brief: pkg.brief, rules: pkg.design.rules.map(rule => rule.text) };
}

export async function listBuilds(db: DrizzleDB, ownerId: string) {
  const [rows, eligible] = await Promise.all([
    db.select().from(builds).where(eq(builds.ownerId, ownerId)).orderBy(desc(builds.createdAt)).limit(20),
    eligibleBuilderModels(db),
  ]);
  const recent = await mapPayloadBatch(rows, async row => {
    try { return await summary(db, row); }
    catch (error) {
      if (row.stage !== "failed") throw error;
      // Preserve access to the rest of the library when one failed job lost its source.
      console.error("[puzzler] failed build unavailable", row.id, error instanceof Error ? error.name : "unknown");
      return null;
    }
  });
  const defaults = defaultBuilderModels(eligible);
  return {
    builds: recent.filter(build => build !== null),
    unreadable: recent.filter(build => !build).length,
    available: eligible.length > 0 && isCodexConfigured(),
    model: defaults?.engine ?? authorModel,
    eligibleModels: eligible,
    defaultModels: defaults ?? undefined,
    defaultReasoning: defaultBuilderReasoning(),
    defaultWorkspaceMinutes: DEFAULT_WORKSPACE_MINUTES,
  };
}

export async function readBuild(db: DrizzleDB, ownerId: string, id: string) {
  const [row] = await db.select().from(builds).where(and(eq(builds.id, id), eq(builds.ownerId, ownerId)));
  if (!row) throw new PuzzlerError("Build not found", 404);
  return summary(db, row);
}

export async function createBuild(db: DrizzleDB, ownerId: string, body: unknown) {
  const input = decodePuzzlerRequest<BuildRequest>(requestSchema, body, "game idea");
  if (!input.brief.trim()) throw new PuzzlerError("Describe the game or change you want.", 400);
  if (input.outcome.kind === "selection" && input.outcome.count > input.seatCount) throw new PuzzlerError("Selection exceeds the number of players.", 400);
  if (input.baseVersionDigest && input.referenceVersionDigest) throw new PuzzlerError("Choose an example for a new game only.", 400);
  return admitBuild(db, ownerId, input);
}

/**
 * Admits a unified `presentation_edit` Codex build session for an existing
 * game version using one or more moment annotations (with optional marked-up
 * PNG attachments in object storage) and/or general presentation guidance.
 */
export async function createPresentationEditBuild(db: DrizzleDB, ownerId: string, body: unknown) {
  await assertCompetitionOperator(db, ownerId);
  const raw = decodePuzzlerRequest<PresentationEditHttpBody>(presentationEditRequestSchema, body, "presentation edit");
  const generalFeedback = raw.generalFeedback?.trim() || "";
  const rawAnnotations = raw.annotations ?? [];
  const rawReferences = raw.referenceImages ?? [];
  if (!generalFeedback && rawAnnotations.length === 0) {
    throw new PuzzlerError("Add at least one moment annotation or general feedback note.", 400);
  }
  if (raw.maxBuildCostUsd !== undefined && !Number.isFinite(raw.maxBuildCostUsd)) {
    throw new PuzzlerError("Invalid build budget.", 400);
  }
  const annotations = rawAnnotations.map(item => {
    const note = item.note.trim();
    if (!note && !item.markupToken) {
      throw new PuzzlerError("Each moment annotation must include a note or marked-up image.", 400);
    }
    const resolved = item.markupToken ? verifyPresentationAttachmentToken(ownerId, item.markupToken) : undefined;
    return {
      momentId: item.momentId,
      ...(item.ordinal !== undefined ? { ordinal: item.ordinal } : {}),
      ...(item.label?.trim() ? { label: item.label.trim() } : {}),
      note: note || "See marked-up frame.",
      ...(resolved ? {
        markupImage: resolved.ref,
        markupMimeType: resolved.mimeType,
        markupWidth: resolved.width,
        markupHeight: resolved.height,
      } : {}),
    };
  });
  const referenceImages = rawReferences.map((item, idx) => {
    const resolved = verifyPresentationAttachmentToken(ownerId, item.token);
    return {
      label: item.label.trim() || `Reference ${idx + 1}`,
      image: resolved.ref,
      mimeType: resolved.mimeType,
      width: resolved.width,
      height: resolved.height,
    };
  });
  const presentationEdit: PresentationEditInput = {
    versionDigest: raw.versionDigest,
    gameId: raw.gameId,
    baseRevision: raw.baseRevision,
    sourceDigest: raw.sourceDigest,
    audience: raw.audience ?? "combined",
    ...(generalFeedback ? { generalFeedback } : {}),
    annotations,
    ...(referenceImages.length > 0 ? { referenceImages } : {}),
  };

  // Validate target recording/revision/moments before creating any durable build row.
  await validatePresentationEditSource(db, presentationEdit);
  const { pkg } = await versionSource(db, raw.versionDigest);
  const eligible = await eligibleBuilderModels(db);
  if (!eligible.length) throw new PuzzlerError("The authoring model is unavailable in this environment.", 503);
  const defaults = defaultBuilderModels(eligible)!;
  const selectedRenderModel = raw.model ?? defaults.rendering;
  const models = validateSelectedModels({
    planning: defaults.planning,
    engine: defaults.engine,
    rendering: selectedRenderModel,
    validator: defaults.validator,
  }, eligible);
  const reasoning = normalizeBuilderReasoning(raw.reasoning ? { rendering: raw.reasoning } : undefined);

  const briefSummary = generalFeedback
    || annotations.map(a => `${a.label ?? a.momentId}: ${a.note}`).join("\n");
  const sessionTitle = annotations.length > 0
    ? `${pkg.design.title} · Presentation (${annotations.length} ${annotations.length === 1 ? "moment" : "moments"})`
    : `${pkg.design.title} · Presentation polish`;

  const input: BuildRequest = {
    kind: "presentation_edit",
    requestId: raw.requestId,
    brief: briefSummary.slice(0, 8000),
    seatCount: pkg.catalog.seatCount,
    outcome: pkg.catalog.outcome,
    backgroundId: pkg.catalog.backgroundId ?? defaultCompetitionBackgroundId,
    maxBuildAttempts: 3,
    ...(raw.maxBuildCostUsd !== undefined ? { maxBuildCostUsd: raw.maxBuildCostUsd } : {}),
    maxWorkspaceMinutes: raw.maxWorkspaceMinutes ?? DEFAULT_WORKSPACE_MINUTES,
    baseVersionDigest: raw.versionDigest,
    models,
    reasoning,
    presentationEdit,
    presentationEditTitle: pkg.design.title,
  };
  const requestHash = canonicalDigest(input);
  const identity = and(eq(builds.ownerId, ownerId), eq(builds.requestId, input.requestId));
  let [row] = await db.select().from(builds).where(identity);
  if (!row) {
    requireCodexApiKey();
    const checkpoint = await storeJson<BuildCheckpoint>({
      sessionTitle,
      model: models.rendering,
      models,
      reasoning,
      authoringPhase: "rendering",
      calls: { design: 0, audit: 0, implement: 0 },
      criticCalls: { engine: 0, visual: 0, render: 0 },
      costBreakdown: [],
      estimatedCostUsd: 0,
      unpricedAttempts: 0,
    });
    const inputRef = await storeJson(input);
    row = await db.transaction(async tx => {
      await assertCompetitionOperator(tx, ownerId);
      const [created] = await tx.insert(builds).values({
        id: randomBytes(10).toString("hex"),
        ownerId,
        requestId: input.requestId,
        requestHash,
        stage: "authoring",
        versionDigest: raw.versionDigest,
        trialGameId: raw.gameId,
        input: inputRef,
        checkpoint,
      }).onConflictDoNothing().returning();
      if (created) {
        await upsertBuildRuntime(tx, created.id, {
          sessionTitle,
          activeModel: models.rendering,
          activeReasoning: reasoning.rendering,
          liveStep: "Preparing presentation workspace",
          lastActivityAt: new Date(),
        });
        await schedulePuzzlerJob(tx, "puzzler_build", created.id);
      }
      return created ?? (await tx.select().from(builds).where(identity))[0];
    });
  }
  if (!row || row.requestHash !== requestHash) {
    throw new PuzzlerError("That request ID was already used for a different presentation edit.");
  }
  return summary(db, row);
}

// Freeze the implementation and published presenter at admission. A later
// publication cannot silently change the example or the starting point of a fork.
async function currentSource(db: DrizzleDB, digest: string, purpose: "example" | "fork") {
  const { version, pkg } = await versionSource(db, digest);
  if (purpose === "example" && version.status !== "qualified") throw new PuzzlerError("Choose a released game as the example.", 400);
  const { revision } = await latestPublication(db, digest);
  return storeJson(presenterDraft(pkg, revision === null ? undefined : await presenterFile(db, digest, revision)));
}

function validateSelectedModels(
  selected: BuildRoleModels | undefined,
  eligible: Awaited<ReturnType<typeof eligibleBuilderModels>>,
): BuildRoleModels {
  const defaults = defaultBuilderModels(eligible);
  if (!defaults) throw new PuzzlerError("The authoring model is unavailable in this environment.", 503);
  if (!selected) return defaults;
  const allowed = new Set(eligible.map(model => model.catalogId));
  for (const [role, catalogId] of Object.entries(selected)) {
    if (!allowed.has(catalogId)) {
      throw new PuzzlerError(`Selected ${role} model (${catalogId}) is not an eligible OpenAI 6+ builder model.`, 400);
    }
  }
  return selected;
}

type Recovery = Pick<
  BuildCheckpoint,
  "initialDraft" | "design" | "audit" | "changes" | "diagnostic" | "reference" | "roomAssets" | "roomGenerationAttempted" | "sessionTitle"
>;
export async function admitBuild(db: DrizzleDB, ownerId: string, input: BuildRequest, recovery?: Recovery) {
  await assertCompetitionOperator(db, ownerId);
  if (input.maxBuildCostUsd !== undefined && !Number.isFinite(input.maxBuildCostUsd)) throw new PuzzlerError("Invalid build budget.", 400);
  const requestHash = canonicalDigest(input);
  const identity = and(eq(builds.ownerId, ownerId), eq(builds.requestId, input.requestId));
  let [row] = await db.select().from(builds).where(identity);
  if (!row) {
    requireCodexApiKey();
    const eligible = await eligibleBuilderModels(db);
    if (!eligible.length) throw new PuzzlerError("The authoring model is unavailable in this environment.", 503);
    const models = validateSelectedModels(input.models, eligible);
    const reasoning = normalizeBuilderReasoning(input.reasoning);
    const sources = recovery ?? {
      reference: input.referenceVersionDigest ? await currentSource(db, input.referenceVersionDigest, "example") : undefined,
      initialDraft: input.baseVersionDigest ? await currentSource(db, input.baseVersionDigest, "fork") : undefined,
    };
    const checkpoint = await storeJson<BuildCheckpoint>({ ...sources,
      model: models.engine,
      models,
      reasoning,
      authoringPhase: "engine",
      calls: { design: 0, audit: 0, implement: 0 },
      criticCalls: { engine: 0, visual: 0, render: 0 },
      costBreakdown: [],
      estimatedCostUsd: 0, unpricedAttempts: 0 });
    const reference = await storeJson(input);
    row = await db.transaction(async tx => {
      await assertCompetitionOperator(tx, ownerId);
      const [created] = await tx.insert(builds).values({ id: randomBytes(10).toString("hex"), ownerId, requestId: input.requestId,
        requestHash, stage: recovery ? "authoring" : "designing", input: reference, checkpoint }).onConflictDoNothing().returning();
      if (created) {
        await upsertBuildRuntime(tx, created.id, {
          ...(recovery?.sessionTitle ? { sessionTitle: recovery.sessionTitle } : {}),
          activeModel: recovery ? models.engine : models.planning,
          activeReasoning: recovery ? reasoning.engine : reasoning.planning,
          liveStep: recovery ? "Preparing resumed workspace" : "Queued for build",
          lastActivityAt: new Date(),
        });
        await schedulePuzzlerJob(tx, "puzzler_build", created.id);
      }
      return created ?? (await tx.select().from(builds).where(identity))[0];
    });
  }
  if (!row || row.requestHash !== requestHash) throw new PuzzlerError("That build request was already used for another idea.");
  return summary(db, row);
}

export async function summarizeBuildRow(db: Pick<DrizzleDB, "select">, row: BuildRow) {
  return summary(db, row);
}

export async function cancelBuild(db: DrizzleDB, ownerId: string, id: string) {
  const row = await db.transaction(async tx => {
    await assertCompetitionOperator(tx, ownerId);
    const [job] = await tx.select().from(builds).where(and(eq(builds.id, id), eq(builds.ownerId, ownerId))).for("update");
    if (!job) throw new PuzzlerError("Build not found", 404);
    if (job.stage === "interrupted" || !active.some(s => s === job.stage)) return job;
    // Fence the current owner immediately. A durable cleanup claim reconciles
    // the paid turn even when the original container has already gone away.
    const cleanup = !!(await loadBuild(job)).progress.codex;
    const [saved] = await tx.update(builds).set({
      stage: cleanup ? "interrupted" : "cancelled", updatedAt: new Date(),
      ...(cleanup && { ownerEpoch: null, leaseExpiresAt: null }),
    }).where(eq(builds.id, id)).returning();
    if (cleanup) await schedulePuzzlerJob(tx, "puzzler_build", id, true);
    return saved!;
  });
  return summary(db, row);
}

export type BuildTx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];
export function owned(row: BuildRow) {
  return and(eq(builds.id, row.id), eq(builds.ownerEpoch, row.ownerEpoch!), gt(builds.leaseExpiresAt, sql`now()`));
}

/** Keep each revision of the checkpoint reachable, including failed source and provider receipts. */
export async function checkpointBuild(tx: BuildTx, row: BuildRow, stage: BuildStage, progress: BuildCheckpoint,
  evidence?: StoredPayload, versionDigest?: string) {
  if (stage !== "checking" && stage !== "compiling") delete progress.checkRestarts;
  const checkpoint = await storeJson(progress);
  const ref = await storeJson({ checkpoint, evidence });
  const sequence = row.head + 1;
  const terminal = !active.some(s => s === stage);
  const [saved] = await tx.update(builds).set({
    checkpoint, stage, head: sequence, versionDigest, updatedAt: new Date(),
    ...(terminal && { ownerEpoch: null, leaseExpiresAt: null }),
  }).where(and(owned(row), eq(builds.head, row.head), stage === "cancelled" ? eq(builds.stage, row.stage === "interrupted" ? "interrupted" : "cancelled") : activeBuild)).returning();
  if (!saved) throw new Error("Build changed while accepting this step");
  await tx.insert(schema.competitionBuildEvents).values({ buildId: row.id, ownerEpoch: row.ownerEpoch!, sequence, stage, body: ref });
  return saved;
}
