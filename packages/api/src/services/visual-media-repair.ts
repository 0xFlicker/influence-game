import { loadPayloads, storeFields } from "./payload-storage.js";
import { decodeVisualShotReview, saveReviewedShots, type VisualShotReview } from "./visual-shot-review.js";
import { assertVisualShot, VISUAL_HOUSE_STYLE, visualRoomDefinition, type VisualImageModelId } from "@influence/engine/visual-mode";
import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { sha256StableJson } from "./stable-hash.js";
import { VISUAL_LOCALIZATION_VERSION } from "./visual-scene-localization.js";
import type { VisualTransaction } from "./visual-execution-boundary.js";
import { recordVisualOperationEvent } from "./visual-diagnostics.js";
import { visualSceneOperationScope, visualUncertainAttemptScope } from "./visual-render-journal.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import { syncUserProductionTasksBestEffort } from "./shell-state-sync.js";
import { readGameVisualImageModel } from "./visual-policy.js";
import {
  computeFixedVisualSceneMillicredits,
  estimateVisualSceneQuote,
  reserveCreditHold,
  visualRepairHoldKey,
  visualScenePanelCount,
} from "./credit-metering.js";

const jobs = schema.visualRepairJobs, versions = schema.visualMediaVersions, publications = schema.visualMediaPublications;
export type MediaControl = { requestId: string; sceneId: string; expectedVersion: number; previewKey?: string; previewHash?: string } & (
  { action: "review"; review: VisualShotReview }
  | { action: "regenerate"; regenerateForms?: boolean; imageModel?: VisualImageModelId }
  | { action: "harmonize"; sourceVersionId: string; imageModel?: VisualImageModelId }
  | { action: "verify"; sourceVersionId: string }
  | { action: "continue"; sourceJobId?: string; imageModel?: VisualImageModelId }
  | { action: "publish"; versionId: string; expectedPublication: number; audience?: "public" }
);
class Rejected extends Error { constructor(readonly code: string, message: string) { super(message); } }
const reject = (code: string, message: string): never => { throw new Rejected(code, message); };
const active = (status: string) => ["queued", "rendering", "verifying"].includes(status);

type StoredScene = typeof schema.visualScenes.$inferSelect;
type StagingPlan = Pick<StoredScene["plan"], "placements" | "allianceGroups" | "cues"> & {
  replayHuddleSessionId?: string | null;
  cast: readonly Pick<StoredScene["plan"]["cast"][number], "id" | "name">[];
  direction?: { purpose?: string; doctorSaved?: boolean } | null;
};

/** Canonical staging discovery needs cast identity and choreography, never reference bytes or prompts. */
export function readVisualSceneStaging(db: DrizzleDB, gameId: string) {
  const scenes = schema.visualScenes;
  return db.select({ id: scenes.id, roomId: scenes.roomId, boundarySequence: scenes.boundarySequence,
    afterDialogueSequence: scenes.afterDialogueSequence, status: scenes.status,
    plan: sql<StagingPlan>`jsonb_build_object(
      'cast', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', member->'id', 'name', member->'name')), '[]'::jsonb) FROM jsonb_array_elements(${scenes.plan}->'cast') member),
      'placements', ${scenes.plan}->'placements', 'allianceGroups', ${scenes.plan}->'allianceGroups',
      'cues', ${scenes.plan}->'cues', 'replayHuddleSessionId', ${scenes.plan}->'replayHuddleSessionId',
      'direction', jsonb_build_object('purpose', ${scenes.plan}->'direction'->'purpose', 'doctorSaved', ${scenes.plan}->'direction'->'doctorSaved'))`,
  }).from(scenes).where(eq(scenes.gameId, gameId)).orderBy(asc(scenes.boundarySequence), asc(scenes.id));
}

export class VisualLeaseLostError extends Error {
  constructor(message = "Production lock expired or was superseded before commit") {
    super(message);
    this.name = "VisualLeaseLostError";
  }
}

export interface VisualWolfFundingRecord {
  gameId: string;
  wolfIds: string[];
  perWolfMillicredits: number;
}

export function visualWolfFundingKey(jobId: string): string {
  return `visual-wolf-funding:v1:${jobId}`;
}

export function wolfVariantIdentityKey(v: {
  playerId: string;
  sourceArtifactId: string;
  revision: string;
  generation: string;
}): string {
  return `${v.playerId}:${v.sourceArtifactId}:${v.revision}:${v.generation}`;
}

export function collectFundedWolfVariantKeys(
  plan: {
    cast?: readonly {
      id: string;
      variant?: { sourceArtifactId: string; revision: string; generation: string } | null;
    }[];
  } | null | undefined,
  fundedWolfIds: readonly string[],
): string[] {
  const fundedSet = new Set(fundedWolfIds);
  const keys: string[] = [];
  for (const member of plan?.cast ?? []) {
    if (!member.variant || !fundedSet.has(member.id)) continue;
    keys.push(
      wolfVariantIdentityKey({
        playerId: member.id,
        sourceArtifactId: member.variant.sourceArtifactId,
        revision: member.variant.revision,
        generation: member.variant.generation,
      }),
    );
  }
  return keys;
}

export function parseVisualWolfFunding(raw: string | null | undefined): VisualWolfFundingRecord | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.gameId !== "string"
      || !Array.isArray(rec.wolfIds)
      || !rec.wolfIds.every((id) => typeof id === "string")
      || typeof rec.perWolfMillicredits !== "number"
      || !Number.isSafeInteger(rec.perWolfMillicredits)
      || rec.perWolfMillicredits < 0
    ) {
      return null;
    }
    return {
      gameId: rec.gameId,
      wolfIds: [...new Set(rec.wolfIds)],
      perWolfMillicredits: rec.perWolfMillicredits,
    };
  } catch {
    return null;
  }
}

export async function upsertVisualWolfFunding(
  dbOrTx: Pick<DrizzleDB, "insert">,
  jobId: string,
  record: VisualWolfFundingRecord,
): Promise<void> {
  const key = visualWolfFundingKey(jobId);
  const value = JSON.stringify(record);
  await dbOrTx
    .insert(schema.appSettings)
    .values({ key, value, updatedAt: new Date().toISOString() })
    .onConflictDoUpdate({
      target: schema.appSettings.key,
      set: { value, updatedAt: new Date().toISOString() },
    });
}

export interface ControlVisualMediaOptions {
  oneAtATime?: boolean;
  studioSessionId?: string;
  isProducer?: boolean;
  autoPublishVerified?: boolean;
  bypassCreditEnforcement?: boolean;
  forceCreditEnforcement?: boolean;
  fixedPrice?: boolean;
  /** Optional batch-allocated uncached wolf-form count so sibling wolf scenes in one batch do not double-charge. */
  uncachedWolfFormsOverride?: number;
  /** Optional batch-allocated wolf player IDs funded by this job's reservation (for funding tracking & transfer). */
  fundedWolfPlayerIdsOverride?: readonly string[];
  /**
   * Wolf player IDs already authorized within the caller's batch price (from an earlier
   * scene in the same batch). If that earlier scene failed and released its hold before this
   * admission acquired the per-game `visual-media` lock, these wolf IDs can be reallocated
   * onto this job within the already-authorized batch budget; any other uncovered wolf ID
   * fails closed as `stale_preview` before creating a job or credit hold.
   */
  authorizedReallocatableWolfIds?: readonly string[];
  leaseFence?: { key: string; token: string };
}

/** A receipt survives retries and all authorized rejections, without touching game execution. */
export async function controlVisualMedia(db: DrizzleDB, gameId: string, operatorId: string, input: MediaControl, options: ControlVisualMediaOptions = {}): Promise<typeof schema.visualMediaRequests.$inferSelect.receipt> {
  // Preparation copies immutable references only; paid work stays in the queued worker.
  let regeneratedPlan: import("@influence/engine/visual-scene-plan").VisualScenePlan | undefined;
  if (input.action === "regenerate") {
    const [game] = await db.select({ kind: schema.games.gameKind }).from(schema.games).where(eq(schema.games.id, gameId));
    const [prior] = await loadPayloads(db.select().from(schema.visualMediaRequests).where(and(eq(schema.visualMediaRequests.gameId, gameId), eq(schema.visualMediaRequests.operatorId, operatorId), eq(schema.visualMediaRequests.requestId, input.requestId))));
    if (!prior && game?.kind === "werewolf") {
      const [scene] = await db.select().from(schema.visualScenes).where(and(eq(schema.visualScenes.gameId, gameId), eq(schema.visualScenes.id, input.sceneId)));
      if (scene) {
        const { planWerewolfProduction } = await import("./werewolf-production-plan.js");
        regeneratedPlan = await planWerewolfProduction(db, gameId, scene.roomId, scene.boundarySequence, input.regenerateForms ? input.requestId : undefined);
        const { readWerewolfVisualPause } = await import("./werewolf-visual-policy.js");
        if (await readWerewolfVisualPause(db,gameId)) regeneratedPlan = {...regeneratedPlan,cast:regeneratedPlan.cast.map(member => member.variant && !member.variant.resolved ? {...member,variant:{...member.variant,generation:input.requestId}} : member)};

      }
    }
  }
  return db.transaction(async tx => {
    const [execution] = await tx.select().from(schema.games).where(eq(schema.games.id,gameId)).for("update");
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('visual-media'), hashtext(${gameId}))`);
    const hash = sha256StableJson(input);
    const [prior] = await loadPayloads(tx.select().from(schema.visualMediaRequests).where(and(eq(schema.visualMediaRequests.gameId, gameId), eq(schema.visualMediaRequests.operatorId, operatorId), eq(schema.visualMediaRequests.requestId, input.requestId))));
    if (prior) {
      if (prior.inputHash === hash) return prior.receipt;
      const receipt = { accepted: false, code: "request_conflict", message: "Request ID was already used with different inputs" };
      await recordVisualOperationEvent(tx, gameId, `media-request-conflict:${prior.id}:${hash}`, {
        kind: "failure", outcome: "failed", message: receipt.message,
      }, { kind: "internal", name: receipt.code, message: JSON.stringify({ operatorId, input, receipt }) });
      return receipt;
    }
    let receipt: typeof schema.visualMediaRequests.$inferInsert.receipt;
    try {
      const [scene] = await tx.select().from(schema.visualScenes).where(and(eq(schema.visualScenes.id, input.sceneId), eq(schema.visualScenes.gameId, gameId))).for("update");
      if (!scene) return reject("scene_missing", "Scene not found");
      if (execution?.gameKind === "werewolf" && execution.status !== "completed") {
        const { readWerewolfVisualPause } = await import("./werewolf-visual-policy.js");
        const pause = await readWerewolfVisualPause(tx,gameId);
        const d = pause?.work.kind === "scene" ? pause.work.descriptor : null;
        if (!d || scene.roomId !== d.roomId || scene.boundarySequence > d.boundarySequence || scene.plan.direction?.purpose !== `werewolf-${d.purpose}` || scene.plan.cast.length !== d.participantIds.length || scene.plan.cast.some(p => !d.participantIds.includes(p.id)))
          return reject("visual_boundary_changed","Only the paused visual boundary can be repaired");
      }
      if (input.action === "regenerate" && input.regenerateForms && !regeneratedPlan?.cast.some(member => member.variant))
        return reject("wolf_forms_not_supported", "This scene has no wolf forms to regenerate");
      await captureOriginalMediaVersion(tx, scene);
      const history = await loadPayloads(tx.select().from(jobs).where(eq(jobs.sceneId, scene.id)).orderBy(desc(jobs.version)));
      if ((history[0]?.version ?? 0) !== input.expectedVersion) return reject("stale_version", "Scene versions changed; refresh before trying again");
      if (input.action === "publish") {
        const [version] = await tx.select().from(versions).where(and(eq(versions.id, input.versionId), eq(versions.sceneId, scene.id)));
        if (!version) return reject("unverified", "Choose a verified version");
        const [last] = await tx.select().from(publications).where(eq(publications.sceneId, scene.id)).orderBy(desc(publications.revision)).limit(1);
        if ((last?.revision ?? 0) !== input.expectedPublication) return reject("publication_conflict", "Published version changed; refresh first");
        if (input.audience !== undefined && input.audience !== "public") {
          return reject("audience_not_supported", "Private visual publication has been retired; publish with audience \"public\"");
        }
        const id = randomUUID();
        await tx.insert(publications).values({ id, gameId, audience: "public", sceneId: scene.id, versionId: version.id, revision: input.expectedPublication + 1, operatorId, createdAt: new Date().toISOString() });
        receipt = { accepted: true, code: "published", message: "Published for new viewer sessions", publicationId: id };
      } else if (input.action === "review") {
        if (history.some(j => active(j.status))) return reject("already_pending", "Wait for the active repair before saving a review");
        let shots;
        try { shots = await saveReviewedShots(tx, scene, decodeVisualShotReview(input.review)); }
        catch (error) { return reject("invalid_review", error instanceof Error ? error.message : "Image review failed"); }
        const image = shots.overview ?? shots.groups[0];
        const [previous] = await tx.select({ image: versions.imageArtifactId }).from(versions).where(eq(versions.sceneId, scene.id)).limit(1);
        const imageArtifactId = image?.imageArtifactId ?? scene.imageArtifactId ?? scene.candidateArtifactId ?? previous?.image ?? scene.plan.backgroundArtifactId;
        if (!imageArtifactId) return reject("image_missing", "Scene background is unavailable");
        // Keep the reference provenance of reviewed candidate pixels, not the original generic plan.
        const candidates = await tx.select().from(versions).where(eq(versions.sceneId, scene.id)).orderBy(desc(versions.version));
        const reviewed = [...shots.groups, ...(shots.overview ? [shots.overview] : [])];
        const plans = reviewed.map(shot => candidates.find(candidate => [candidate.imageArtifactId,
          ...(candidate.shots?.groups.map(group => group.imageArtifactId) ?? []), candidate.shots?.overview?.imageArtifactId].includes(shot.imageArtifactId))?.plan ?? scene.plan);
        const plan = plans[0] ?? scene.plan;
        if (plans.some(source => sha256StableJson({ cast: source.cast, direction: source.direction }) !== sha256StableJson({ cast: plan.cast, direction: plan.direction })))
          return reject("mixed_references", "Choose pictures using the same character forms and location before saving this review");
        const id = randomUUID(), version = input.expectedVersion + 1, createdAt = new Date().toISOString();
        const reviewRoom = visualRoomDefinition(scene.roomId, plan.roomVersion);
        await tx.insert(jobs).values(await storeFields({ id, gameId, sceneId: scene.id, version, operatorId, mode: "review", plan,
          renderContext: plan.direction ?? { style: VISUAL_HOUSE_STYLE, roomName: reviewRoom.name, roomDirection: reviewRoom.direction },
          status: "ready", step: "producer reviewed", createdAt, finishedAt: createdAt }, {"renderContext":"json-gzip"}));
        const visible = [...new Set([...shots.groups, ...(shots.overview ? [shots.overview] : [])].flatMap(s => s.visibleParticipantIds))];
        await tx.insert(versions).values({ id, gameId, sceneId: scene.id, jobId: id, version, plan, imageArtifactId,
          annotatedArtifactId: image?.annotatedArtifactId ?? imageArtifactId, shots,
          localization: { count: visible.length, verifiedParticipantIds: visible, anchors: shots.mode === "scene" ? image!.anchors : [] },
          verificationVersion: "producer-review-v1", createdAt });
        receipt = { accepted: true, code: "reviewed", message: "Review saved. Publish this version when ready.", jobId: id, versionId: id, version };
        await syncUserProductionTasksBestEffort(tx, operatorId);
      } else {
        if (options.oneAtATime) {
          const [pending] = await tx.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.gameId, gameId), sql`${jobs.status} IN ('queued','rendering','verifying')`)).limit(1);
          if (pending) return reject("game_pending", "An image is already queued or rendering for this game. Wait for it to finish before rendering another.");
        }
        if (history.some(j => active(j.status))) return reject("already_pending", "A repair is already active for this scene");
        if (input.action === "regenerate") {
          if (scene.status === "preparing" && execution?.status === "in_progress")
            return reject("already_pending", "The original scene is still rendering. Wait before regenerating.");
        } else {
          const [uncertain] = await tx.select({ id: schema.visualRenderAttempts.id }).from(schema.visualRenderAttempts)
            .innerJoin(schema.visualRenderOperations, eq(schema.visualRenderAttempts.operationId, schema.visualRenderOperations.id))
            .where(and(visualSceneOperationScope(gameId, scene.id), visualUncertainAttemptScope())).limit(1);
          if (uncertain) return reject("needs_reconciliation", "Reconcile uncertain requests before continuing the old repair");
        }
        let plan = regeneratedPlan ?? scene.plan, sourceImageId: string | null = null, sourceVersionId: string | null = null, reusePrefix: string | null = null;
        const baseRoom = visualRoomDefinition(scene.roomId, plan.roomVersion);
        let renderContext: { style: string; roomName: string; roomDirection: string; imageModel?: VisualImageModelId } = { style: VISUAL_HOUSE_STYLE, roomName: baseRoom.name, roomDirection: baseRoom.direction };
        if (input.action === "harmonize") {
          const [source] = await tx.select().from(versions).where(and(eq(versions.id, input.sourceVersionId), eq(versions.sceneId, scene.id), eq(versions.gameId, gameId)));
          if (!source) return reject("source_missing", "Image version not found for this scene");
          if (!source.shots || source.shots.mode === "portraits" || source.shots.groups.length < 2) return reject("source_not_panels", "Choose a version with at least two saved group panels");
          try { for (const shot of source.shots.groups) assertVisualShot(shot, source.plan.cast.map(m => m.id)); }
          catch (error) { return reject("invalid_source_panels", error instanceof Error ? error.message : "Invalid source panels"); }
          const artifactIds = [...new Set(source.shots.groups.flatMap(shot => [shot.imageArtifactId, shot.annotatedArtifactId]))];
          const artifacts = await tx.select({ id: schema.visualArtifacts.id }).from(schema.visualArtifacts).where(and(eq(schema.visualArtifacts.gameId, gameId), inArray(schema.visualArtifacts.id, artifactIds)));
          if (artifacts.length !== artifactIds.length) return reject("source_artifact_missing", "A saved panel image is unavailable for this game");
          plan = source.plan; sourceVersionId = source.id;
        }
        if (input.action === "verify") {
          const [source] = await tx.select().from(versions).where(and(eq(versions.id, input.sourceVersionId), eq(versions.sceneId, scene.id)));
          if (source?.shots && source.shots.mode !== "scene") return reject("source_is_shot_collection", "Use Correct images to review a collection of group shots");
          const failedCandidate = history.find(j => j.id === input.sourceVersionId && j.candidateArtifactId);
          if (!source && !failedCandidate) return reject("source_missing", "Image version not found");
          if (!source && failedCandidate && isPartialCandidate(failedCandidate)) return reject("source_is_partial_view", "This candidate contains only part of the cast. Continue failed repair or use Correct images to review its saved views.");
          sourceImageId = source?.imageArtifactId ?? failedCandidate!.candidateArtifactId; plan = source?.plan ?? failedCandidate!.plan;
        }
        if (input.action === "continue") {
          const source = input.sourceJobId ? history.find(j => j.id === input.sourceJobId) : undefined;
          if (input.sourceJobId && (!source || !["failed", "needs_reconciliation"].includes(source.status))) return reject("source_not_failed", "Choose a failed repair");
          if (!source && scene.status !== "failed") return reject("source_not_failed", "Original scene has not failed");
          reusePrefix = source ? `media:${source.id}` : `${scene.id}:render:${scene.renderRevision}`;
          renderContext = source?.renderContext ?? renderContext;
          plan = source?.plan ?? scene.plan; sourceImageId = source?.sourceImageId ?? null;
          sourceVersionId = source?.sourceVersionId ?? null;
        }
        if (plan.direction) renderContext = { ...plan.direction, ...(renderContext.imageModel ? { imageModel: renderContext.imageModel } : {}) };
        if ("imageModel" in input && input.imageModel) renderContext = { ...renderContext, imageModel: input.imageModel };
        if (!renderContext.imageModel) {
          renderContext = { ...renderContext, imageModel: await readGameVisualImageModel(tx, gameId) };
        }
        if (options.leaseFence) {
          const [leaseRow] = await tx
            .select({ key: schema.appSettings.key })
            .from(schema.appSettings)
            .where(
              and(
                eq(schema.appSettings.key, options.leaseFence.key),
                sql`((${schema.appSettings.value})::jsonb->>'token') = ${options.leaseFence.token}`,
                sql`((${schema.appSettings.value})::jsonb->>'expiresAt')::timestamptz >= now()`,
              ),
            )
            .for("update");
          if (!leaseRow) {
            throw new VisualLeaseLostError();
          }
        }
        // Derive effective pricing mode from retained source fields so continuing a failed
        // saved-image verification or saved-panel harmonization prices the actual worker operation.
        const effectivePricingMode: "regenerate" | "harmonize" | "verify" =
          input.action === "harmonize" || (input.action === "continue" && sourceVersionId !== null)
            ? "harmonize"
            : input.action === "verify" || (input.action === "continue" && sourceImageId !== null)
              ? "verify"
              : "regenerate";
        const panelCount = visualScenePanelCount(plan.cast.length);
        const allWolfIds = plan.cast
          .filter(member => Boolean(member.variant))
          .map(member => member.id);
        const unresolvedWolfMembers = plan.cast.filter(
          member => Boolean(member.variant && !member.variant.resolved),
        );
        const unresolvedWolfIds = unresolvedWolfMembers.map(member => member.id);
        const unresolvedById = new Map(unresolvedWolfMembers.map(member => [member.id, member]));
        let fundedWolfPlayerIds =
          effectivePricingMode === "verify" || effectivePricingMode === "harmonize"
            ? []
            : options.fundedWolfPlayerIdsOverride !== undefined
              ? [...new Set(options.fundedWolfPlayerIdsOverride)]
              : options.uncachedWolfFormsOverride !== undefined
                ? unresolvedWolfIds.slice(0, options.uncachedWolfFormsOverride)
                : unresolvedWolfIds;

        // Under the per-game `visual-media` advisory lock, reconcile wolf-form funding in BOTH
        // directions against exact cached variants `(playerId, sourceArtifactId, revision, generation)`
        // and active siblings holding open wolf-form credit holds:
        // (1) Strip any proposed wolf ID that is already resolved in the plan, already cached, or
        //     already funded by an active sibling so stale overrides never overcharge viewers.
        // (2) When an explicit override omitted an unresolved wolf whose coverage disappeared
        //     before acquiring the lock, reallocate within the batch's authorized wolf set or
        //     reject as `stale_preview` before creating any job or credit hold.
        if (effectivePricingMode === "regenerate" && allWolfIds.length > 0) {
          const [cachedVariants, activeSiblings] = await Promise.all([
            tx
              .select({
                playerId: schema.visualCharacterVariants.playerId,
                sourceArtifactId: schema.visualCharacterVariants.sourceArtifactId,
                revision: schema.visualCharacterVariants.revision,
                generation: schema.visualCharacterVariants.generation,
              })
              .from(schema.visualCharacterVariants)
              .where(eq(schema.visualCharacterVariants.gameId, gameId)),
            tx
              .select({ id: jobs.id, plan: jobs.plan })
              .from(jobs)
              .where(
                and(
                  eq(jobs.gameId, gameId),
                  inArray(jobs.status, ["queued", "rendering", "verifying"]),
                ),
              ),
          ]);
          const cachedSet = new Set(cachedVariants.map(wolfVariantIdentityKey));
          const siblingIds = activeSiblings.map((s) => s.id);
          const siblingById = new Map(activeSiblings.map((s) => [s.id, s]));
          const [siblingFundingRows, siblingOpenHolds] = siblingIds.length > 0
            ? await Promise.all([
                tx
                  .select({ key: schema.appSettings.key, value: schema.appSettings.value })
                  .from(schema.appSettings)
                  .where(
                    inArray(
                      schema.appSettings.key,
                      siblingIds.map((sibId) => visualWolfFundingKey(sibId)),
                    ),
                  ),
                tx
                  .select({ targetId: schema.creditHolds.targetId })
                  .from(schema.creditHolds)
                  .where(
                    and(
                      eq(schema.creditHolds.operationKind, "visual_scene"),
                      inArray(schema.creditHolds.targetId, siblingIds),
                      inArray(schema.creditHolds.state, ["held", "uncertain"]),
                    ),
                  ),
              ])
            : [[], []];
          const siblingOpenSet = new Set(siblingOpenHolds.map((h) => h.targetId));
          const siblingFundedVariantKeys = new Set<string>();
          for (const row of siblingFundingRows) {
            const sibMatch = siblingIds.find((sibId) => visualWolfFundingKey(sibId) === row.key);
            if (!sibMatch || !siblingOpenSet.has(sibMatch)) continue;
            const parsed = parseVisualWolfFunding(row.value);
            const sibJob = siblingById.get(sibMatch);
            if (parsed && sibJob) {
              for (const key of collectFundedWolfVariantKeys(sibJob.plan, parsed.wolfIds)) {
                siblingFundedVariantKeys.add(key);
              }
            }
          }

          // (1) Never charge for wolves that are already resolved, cached, or actively funded.
          if (fundedWolfPlayerIds.length > 0) {
            fundedWolfPlayerIds = fundedWolfPlayerIds.filter((wolfId) => {
              const member = unresolvedById.get(wolfId);
              if (!member?.variant) return false;
              const key = wolfVariantIdentityKey({
                playerId: member.id,
                sourceArtifactId: member.variant.sourceArtifactId,
                revision: member.variant.revision,
                generation: member.variant.generation,
              });
              return !cachedSet.has(key) && !siblingFundedVariantKeys.has(key);
            });
          }

          // (2) Verify any unresolved wolf omitted by an override still has valid coverage.
          if (
            unresolvedWolfMembers.length > 0
            && (options.fundedWolfPlayerIdsOverride !== undefined
              || options.uncachedWolfFormsOverride !== undefined)
          ) {
            const uncoveredCandidates = unresolvedWolfMembers.filter(
              (m) => !fundedWolfPlayerIds.includes(m.id),
            );
            if (uncoveredCandidates.length > 0) {
              const missingCoverage = uncoveredCandidates.filter((m) => {
                const key = wolfVariantIdentityKey({
                  playerId: m.id,
                  sourceArtifactId: m.variant!.sourceArtifactId,
                  revision: m.variant!.revision,
                  generation: m.variant!.generation,
                });
                return !siblingFundedVariantKeys.has(key) && !cachedSet.has(key);
              });
              if (missingCoverage.length > 0) {
                const reallocatableSet = new Set(options.authorizedReallocatableWolfIds ?? []);
                if (missingCoverage.every((m) => reallocatableSet.has(m.id))) {
                  fundedWolfPlayerIds = [
                    ...new Set([...fundedWolfPlayerIds, ...missingCoverage.map((m) => m.id)]),
                  ];
                } else {
                  return reject(
                    "stale_preview",
                    "Character form funding changed before this scene was queued; refresh and try again.",
                  );
                }
              }
            }
          }
        }
        const uncachedWolfForms =
          effectivePricingMode === "verify" || effectivePricingMode === "harmonize"
            ? 0
            : fundedWolfPlayerIds.length;

        const id = randomUUID(), version = input.expectedVersion + 1;
        await tx.insert(jobs).values(await storeFields({ id, gameId, sceneId: scene.id, version, operatorId, mode: input.action, plan, renderContext, sourceImageId, sourceVersionId, reusePrefix, autoPublishVerified: options.autoPublishVerified ?? false, status: "queued", createdAt: new Date().toISOString() }, {"renderContext":"json-gzip"}));
        await syncUserProductionTasksBestEffort(tx, operatorId);
        const quote = estimateVisualSceneQuote({
          imageModel: renderContext.imageModel,
          sceneCount: 1,
          panelCount,
          uncachedWolfForms,
          mode: effectivePricingMode,
        });
        const holdMillicredits = options.fixedPrice
          ? computeFixedVisualSceneMillicredits({
              imageModel: renderContext.imageModel,
              panelCount,
              uncachedWolfForms,
              mode: effectivePricingMode,
            })
          : quote.maxHoldMillicredits;
        await reserveCreditHold(tx, {
          idempotencyKey: visualRepairHoldKey(id),
          userId: operatorId,
          studioSessionId: options.studioSessionId ?? null,
          gameId,
          operationKind: "visual_scene",
          targetId: id,
          holdMillicredits,
          isProducer: options.isProducer ?? true,
          preserveExistingBillingMode: true,
          bypassCreditEnforcement: options.bypassCreditEnforcement,
          forceCreditEnforcement: options.forceCreditEnforcement,
          fixedPrice: options.fixedPrice,
        });
        if (allWolfIds.length > 0 && effectivePricingMode === "regenerate") {
          const perWolfMillicredits = options.fixedPrice
            ? computeFixedVisualSceneMillicredits({
                imageModel: renderContext.imageModel,
                panelCount: 1,
                uncachedWolfForms: 1,
                mode: "forms",
              })
            : estimateVisualSceneQuote({
                imageModel: renderContext.imageModel,
                sceneCount: 0,
                uncachedWolfForms: 1,
                mode: "forms",
              }).maxHoldMillicredits;
          await upsertVisualWolfFunding(tx, id, {
            gameId,
            wolfIds: fundedWolfPlayerIds,
            perWolfMillicredits,
          });
        }
        receipt = { accepted: true, code: "queued", message: sourceVersionId ? `Version ${version} queued to harmonize saved panels. Review and publish when ready.` : `Version ${version} queued for rendering`, jobId: id, versionId: id, version };
      }
    } catch (error) {
      if (!(error instanceof Rejected)) throw error;
      receipt = { accepted: false, code: error.code, message: error.message };
    }
    await tx.insert(schema.visualMediaRequests).values(await storeFields({ id: randomUUID(), gameId, operatorId, requestId: input.requestId, inputHash: hash, sceneId: input.sceneId, action: input.action, input, receipt, createdAt: new Date().toISOString() }, {"input":"json-gzip"}));
    return receipt;
  }).then(async (receipt) => {
    if (
      receipt.accepted
      && receipt.code === "queued"
      && "jobId" in receipt
      && typeof receipt.jobId === "string"
    ) {
      fireAndForgetAsyncJob("visual_repair", receipt.jobId);
    }
    if (
      receipt.accepted
      && receipt.code === "published"
      && input.action === "publish"
      && (input.audience ?? "public") === "public"
    ) {
      await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId });
    }
    return receipt;
  });
}

/** Preserve the current accepted gameplay version without changing its source record. */
export async function captureOriginalMediaVersion(tx: VisualTransaction, scene: typeof schema.visualScenes.$inferSelect) {
  if (scene.status !== "ready" || !scene.imageArtifactId || !scene.annotatedArtifactId) return;
  await tx.insert(versions).values(originalVersion(scene)).onConflictDoNothing();
}
function originalVersion(scene: typeof schema.visualScenes.$inferSelect) {
  const visible = scene.shots ? [...new Set([...scene.shots.groups, ...(scene.shots.overview ? [scene.shots.overview] : [])].flatMap(shot => shot.visibleParticipantIds))] : scene.plan.cast.map(m => m.id);
  return { id: `original:${scene.id}`, gameId: scene.gameId, sceneId: scene.id, jobId: null, version: 0, plan: scene.plan,
    imageArtifactId: scene.imageArtifactId!, annotatedArtifactId: scene.annotatedArtifactId!,
    shots: scene.shots,
    localization: { count: visible.length, anchors: scene.anchors ?? [], verifiedParticipantIds: visible },
    verificationVersion: "gameplay-record", createdAt: scene.createdAt };
}

function isPartialCandidate(job: Pick<typeof jobs.$inferSelect, "plan" | "sourceImageId" | "sourceVersionId" | "step">) {
  return job.plan.cast.length > 4 && !job.sourceImageId && !job.sourceVersionId && job.step !== "verifying harmonization";
}

export async function readVisualMedia(db: DrizzleDB, gameId: string) {
  const [jobRows, versionRows, publicationRows, requests, originals] = await loadPayloads(Promise.all([
    db.select().from(jobs).where(eq(jobs.gameId, gameId)).orderBy(desc(jobs.version)),
    db.select().from(versions).where(eq(versions.gameId, gameId)).orderBy(desc(versions.version)),
    db.select().from(publications).where(eq(publications.gameId, gameId)).orderBy(desc(publications.revision)),
    db.select().from(schema.visualMediaRequests).where(eq(schema.visualMediaRequests.gameId, gameId)).orderBy(desc(schema.visualMediaRequests.createdAt)),
    db.select().from(schema.visualScenes).where(and(eq(schema.visualScenes.gameId, gameId), eq(schema.visualScenes.status, "ready"))),
  ]));
  return { jobs: jobRows.map(job => ({ ...job, candidateIsPartial: isPartialCandidate(job) })), versions: [...versionRows, ...originals.filter(s => s.imageArtifactId && s.annotatedArtifactId && !versionRows.some(v => v.sceneId === s.id && v.version === 0)).map(originalVersion)], publications: publicationRows, requests };
}

type VersionPlanMetadata = {roomId:StoredScene["roomId"];cast:{id:string;name:string;referenceArtifactId:string;variant?:{resolved?:boolean}}[]};
function metadataPlan(plan: typeof versions.plan | typeof schema.visualScenes.plan) {
  return sql<VersionPlanMetadata>`jsonb_build_object('roomId', ${plan}->'roomId', 'cast', (SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'id', member->'id', 'name', member->'name', 'referenceArtifactId', member->'referenceArtifactId',
    'variant', CASE WHEN member ? 'variant' THEN jsonb_strip_nulls(jsonb_build_object('resolved', member->'variant'->'resolved')) END))), '[]'::jsonb)
    FROM jsonb_array_elements(${plan}->'cast') member))`;
}
const versionMetadataColumns = {id:versions.id,sceneId:versions.sceneId,jobId:versions.jobId,version:versions.version,
  imageArtifactId:versions.imageArtifactId,annotatedArtifactId:versions.annotatedArtifactId,shots:versions.shots,
  verificationVersion:versions.verificationVersion,localization:versions.localization,createdAt:versions.createdAt,plan:metadataPlan(versions.plan)};
const jobMetadataColumns = {id:jobs.id,sceneId:jobs.sceneId,reusePrefix:jobs.reusePrefix,version:jobs.version,status:jobs.status,step:jobs.step,failure:jobs.failure,
  candidateIsPartial:sql<boolean>`jsonb_array_length(${jobs.plan}->'cast') > 4 AND ${jobs.sourceImageId} IS NULL AND ${jobs.sourceVersionId} IS NULL AND ${jobs.step} <> 'verifying harmonization'`,
  candidateArtifactId:jobs.candidateArtifactId,sourceImageId:jobs.sourceImageId,sourceVersionId:jobs.sourceVersionId,createdAt:jobs.createdAt,startedAt:jobs.startedAt,finishedAt:jobs.finishedAt};
const publicationMetadataColumns = {id:publications.id,sceneId:publications.sceneId,versionId:publications.versionId,revision:publications.revision,
  createdAt:publications.createdAt,operatorId:publications.operatorId,audience:publications.audience};

/** At most one small summary per requested scene; history and render plans stay in their owners. */
export async function readVisualSceneSummaries(db:DrizzleDB,gameId:string,sceneIds:readonly string[]) {
  if (!sceneIds.length) return new Map<string,{latestVersion:number|null;publishedVersion:number|null;activeJob:{id:string;status:string;step:string;version:number}|null;attention:boolean;published:boolean}>();
  if (sceneIds.length > 50) throw new Error("Scene summaries require at most 50 scene IDs");
  const scenes=schema.visualScenes,ids=[...sceneIds];
  const [latest,lastJobs,pending,published] = await Promise.all([
    db.select({sceneId:scenes.id,version:sql<number|null>`COALESCE((SELECT max(${versions.version}) FROM ${versions} WHERE ${versions.gameId} = ${gameId} AND ${versions.sceneId} = ${scenes}.${sql.identifier("id")}), CASE WHEN ${scenes.status} = 'ready' AND ${scenes.imageArtifactId} IS NOT NULL AND ${scenes.annotatedArtifactId} IS NOT NULL THEN 0 END)`})
      .from(scenes).where(and(eq(scenes.gameId,gameId),inArray(scenes.id,ids))).limit(ids.length),
    db.selectDistinctOn([jobs.sceneId],{sceneId:jobs.sceneId,status:jobs.status}).from(jobs).where(and(eq(jobs.gameId,gameId),inArray(jobs.sceneId,ids))).orderBy(asc(jobs.sceneId),desc(jobs.version),desc(jobs.id)).limit(ids.length),
    db.selectDistinctOn([jobs.sceneId],{sceneId:jobs.sceneId,id:jobs.id,status:jobs.status,step:jobs.step,version:jobs.version}).from(jobs)
      .where(and(eq(jobs.gameId,gameId),inArray(jobs.sceneId,ids),inArray(jobs.status,["queued","rendering","verifying"]))).orderBy(asc(jobs.sceneId),desc(jobs.version),desc(jobs.id)).limit(ids.length),
    db.selectDistinctOn([publications.sceneId],{sceneId:publications.sceneId,version:versions.version}).from(publications).innerJoin(versions,and(eq(versions.id,publications.versionId),eq(versions.gameId,gameId),eq(versions.sceneId,publications.sceneId)))
      .where(and(eq(publications.gameId,gameId),inArray(publications.sceneId,ids),eq(publications.audience,"public"))).orderBy(asc(publications.sceneId),desc(publications.revision),desc(publications.id)).limit(ids.length),
  ]);
  return new Map(latest.map(row => {
    const job=pending.find(job=>job.sceneId===row.sceneId),publication=published.find(publication=>publication.sceneId===row.sceneId);
    return [row.sceneId,{latestVersion:row.version,publishedVersion:publication?.version ?? null,
      activeJob:job ? {id:job.id,status:job.status,step:job.step,version:job.version} : null,
      attention:["failed","needs_reconciliation"].includes(lastJobs.find(job=>job.sceneId===row.sceneId)?.status ?? ""),published:Boolean(publication)}];
  }));
}

/** Only one scene's SQL pages and exact pinned versions cross this read boundary. */
export async function readVisualSceneMedia(db:DrizzleDB,gameId:string,sceneId:string,options:{offset:number;limit:number;versionId?:string}) {
  const {offset,limit,versionId}=options,scenes=schema.visualScenes,requests=schema.visualMediaRequests;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("Invalid scene media page");
  const scope=and(eq(versions.gameId,gameId),eq(versions.sceneId,sceneId));
  const originalPromise=db.select({id:scenes.id,sceneId:scenes.id,plan:metadataPlan(scenes.plan),imageArtifactId:scenes.imageArtifactId,
    annotatedArtifactId:scenes.annotatedArtifactId,shots:scenes.shots,anchors:scenes.anchors,createdAt:scenes.createdAt}).from(scenes)
    .where(and(eq(scenes.gameId,gameId),eq(scenes.id,sceneId),eq(scenes.status,"ready"),sql`${scenes.imageArtifactId} IS NOT NULL AND ${scenes.annotatedArtifactId} IS NOT NULL`,
      sql`NOT EXISTS (SELECT 1 FROM ${versions} WHERE ${versions.gameId} = ${gameId} AND ${versions.sceneId} = ${sceneId} AND ${versions.version} = 0)`)).limit(1);
  const [versionCount,versionPage,jobPage,publicationPage,requestPage,currentPublications,chosen,originalRows] = await Promise.all([
    db.select({count:count()}).from(versions).where(scope),
    db.select(versionMetadataColumns).from(versions).where(scope).orderBy(desc(versions.version),desc(versions.id)).limit(limit+1).offset(offset),
    db.select(jobMetadataColumns).from(jobs).where(and(eq(jobs.gameId,gameId),eq(jobs.sceneId,sceneId))).orderBy(desc(jobs.version),desc(jobs.id)).limit(limit+1).offset(offset),
    db.select(publicationMetadataColumns).from(publications).where(and(eq(publications.gameId,gameId),eq(publications.sceneId,sceneId))).orderBy(desc(publications.revision),desc(publications.id)).limit(limit+1).offset(offset),
    db.select({id:requests.id,createdAt:requests.createdAt,receipt:requests.receipt,input:{sceneId:requests.sceneId,action:requests.action}})
      .from(requests).where(and(eq(requests.gameId,gameId),eq(requests.sceneId,sceneId))).orderBy(desc(requests.createdAt),desc(requests.id)).limit(limit+1).offset(offset),
    db.selectDistinctOn([publications.audience],publicationMetadataColumns).from(publications).where(and(eq(publications.gameId,gameId),eq(publications.sceneId,sceneId)))
      .orderBy(asc(publications.audience),desc(publications.revision),desc(publications.id)).limit(2),
    db.select(versionMetadataColumns).from(versions).where(and(scope,versionId ? eq(versions.id,versionId) : undefined)).orderBy(desc(versions.version),desc(versions.id)).limit(1),
    originalPromise,
  ]);
  const storedCount=versionCount[0]!.count,row=originalRows[0];
  const visible=row?.shots ? [...new Set([...row.shots.groups,...(row.shots.overview ? [row.shots.overview] : [])].flatMap(shot=>shot.visibleParticipantIds))] : row?.plan.cast.map(member=>member.id) ?? [];
  const original=row?.imageArtifactId && row.annotatedArtifactId ? {id:`original:${sceneId}`,sceneId,jobId:null,version:0,plan:row.plan,
    imageArtifactId:row.imageArtifactId,annotatedArtifactId:row.annotatedArtifactId,shots:row.shots,
    localization:{count:visible.length,anchors:row.anchors ?? [],verifiedParticipantIds:visible},verificationVersion:"gameplay-record",createdAt:row.createdAt} : null;
  const selectedVersion=chosen[0] ?? (original && (!versionId || versionId===original.id) ? original : null);
  const total=storedCount+(original ? 1 : 0),pageVersions=versionPage.slice(0,limit);
  if (original && offset <= storedCount && storedCount < offset+limit) pageVersions.push(original);
  const importantIds=currentPublications.map(publication=>publication.versionId).filter(id=>!pageVersions.some(version=>version.id===id) && id!==selectedVersion?.id);
  const important=importantIds.length ? await db.select(versionMetadataColumns).from(versions).where(and(scope,inArray(versions.id,importantIds))).limit(2) : [];
  for (const version of [selectedVersion,...important]) if (version && !pageVersions.some(row=>row.id===version.id)) pageVersions.push(version);
  pageVersions.sort((a,b)=>b.version-a.version);
  const pagePublications=publicationPage.slice(0,limit);
  for (const publication of currentPublications) if (!pagePublications.some(row=>row.id===publication.id)) pagePublications.push(publication);
  pagePublications.sort((a,b)=>b.revision-a.revision || b.id.localeCompare(a.id));
  const next=(hasMore:boolean)=>hasMore ? offset+limit : null;
  return {selectedVersion,media:{versions:pageVersions,jobs:jobPage.slice(0,limit),publications:pagePublications,
    requests:requestPage.slice(0,limit)},
    pages:{nextVersionOffset:next(offset+limit<total),nextJobOffset:next(jobPage.length>limit),nextPublicationOffset:next(publicationPage.length>limit),nextRequestOffset:next(requestPage.length>limit)}};
}

export async function mediaAttempts(tx: DrizzleDB | VisualTransaction, prefix: string, gameId: string) {
  return tx.select({ attempt: schema.visualRenderAttempts, operation: schema.visualRenderOperations }).from(schema.visualRenderAttempts)
    .innerJoin(schema.visualRenderOperations, eq(schema.visualRenderAttempts.operationId, schema.visualRenderOperations.id))
    .where(and(eq(schema.visualRenderOperations.gameId, gameId), sql`(${schema.visualRenderOperations.operationKey} LIKE ${`${prefix}:%`} OR ${schema.visualRenderOperations.repairJobId} = ${prefix.startsWith("media:") ? prefix.slice(6) : ""})`));
}
export { VISUAL_LOCALIZATION_VERSION };
