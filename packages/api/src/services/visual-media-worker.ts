import { operationalError } from "@influence/engine/operational-errors";
import { Hydrated, loadPayloads } from "./payload-storage.js";
import { resolveCharacterVariants } from "./visual-character-variants.js";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { assertVisualAnchors, assertVisualShot } from "@influence/engine/visual-mode";
import { annotateVisualScene } from "./visual-scene-localization.js";
import { readVisualArtifact, storeVisualArtifact, type StoredVisualScene } from "./visual-scene-store.js";
import { readGameVisualImageModel } from "./visual-policy.js";
import { renderVisualCandidate } from "./visual-scene-renderer.js";
import {
  collectFundedWolfVariantKeys,
  mediaAttempts,
  parseVisualWolfFunding,
  upsertVisualWolfFunding,
  VISUAL_LOCALIZATION_VERSION,
  visualWolfFundingKey,
  wolfVariantIdentityKey,
} from "./visual-media-repair.js";
import type { VisualBoundaryGuard } from "./visual-execution-boundary.js";
import { preparePlayerVisualJobRetry, rollupVisualRepairJobCost } from "./visual-render-journal.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import { syncUserProductionTasksBestEffort } from "./shell-state-sync.js";
import {
  estimateVisualSceneQuote,
  findActiveCreditHoldForTarget,
  markActiveCreditHoldUncertainForTarget,
  releaseActiveCreditHoldForTarget,
  settleActiveCreditHoldForTarget,
  transferCreditHoldPortion,
  visualScenePanelCount,
  type CreditMeteringTx,
} from "./credit-metering.js";

const MAX_PLAYER_VISUAL_AUTO_ATTEMPTS = 3;

async function isPlayerAutoRecoverableVisualJob(
  dbOrTx: DrizzleDB | CreditMeteringTx,
  jobId: string,
): Promise<boolean> {
  const activeHold = await findActiveCreditHoldForTarget(dbOrTx, "visual_scene", jobId);
  return Boolean(
    activeHold
    && (activeHold.idempotencyKey.startsWith("fixed:")
      || activeHold.idempotencyKey.startsWith("opexempt:")),
  );
}

async function transferFundedWolfHoldToActiveSiblings(
  tx: CreditMeteringTx,
  failedJobId: string,
  failedHold: { id: string; userId: string; gameId: string | null; heldMillicredits: number },
): Promise<void> {
  if (!failedHold.gameId) return;
  const [fundingRow] = await tx
    .select({ value: schema.appSettings.value })
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, visualWolfFundingKey(failedJobId)))
    .for("update");
  const funding = parseVisualWolfFunding(fundingRow?.value);
  if (!funding || funding.wolfIds.length === 0 || funding.perWolfMillicredits <= 0) return;

  const [failedJobRow] = await tx
    .select({ plan: schema.visualRepairJobs.plan })
    .from(schema.visualRepairJobs)
    .where(eq(schema.visualRepairJobs.id, failedJobId))
    .limit(1);
  const failedVariantKeyByWolfId = new Map<string, string>();
  for (const member of failedJobRow?.plan?.cast ?? []) {
    if (!member.variant) continue;
    failedVariantKeyByWolfId.set(
      member.id,
      wolfVariantIdentityKey({
        playerId: member.id,
        sourceArtifactId: member.variant.sourceArtifactId,
        revision: member.variant.revision,
        generation: member.variant.generation,
      }),
    );
  }

  const activeSiblings = await tx
    .select({
      id: schema.visualRepairJobs.id,
      mode: schema.visualRepairJobs.mode,
      sourceVersionId: schema.visualRepairJobs.sourceVersionId,
      sourceImageId: schema.visualRepairJobs.sourceImageId,
      plan: schema.visualRepairJobs.plan,
    })
    .from(schema.visualRepairJobs)
    .where(
      and(
        eq(schema.visualRepairJobs.gameId, failedHold.gameId),
        eq(schema.visualRepairJobs.operatorId, failedHold.userId),
        ne(schema.visualRepairJobs.id, failedJobId),
        inArray(schema.visualRepairJobs.status, ["queued", "rendering", "verifying"]),
      ),
    )
    .orderBy(asc(schema.visualRepairJobs.createdAt), asc(schema.visualRepairJobs.id));
  if (activeSiblings.length === 0) return;

  const remainingWolfIds = new Set(funding.wolfIds);
  for (const sibling of activeSiblings) {
    if (remainingWolfIds.size === 0) break;
    if (
      (sibling.mode !== "regenerate" && sibling.mode !== "continue")
      || sibling.sourceVersionId
      || sibling.sourceImageId
    ) {
      continue;
    }
    const siblingNeededWolfIds = (sibling.plan?.cast ?? [])
      .filter((member) => {
        if (!member.variant) return false;
        const failedKey = failedVariantKeyByWolfId.get(member.id);
        if (!failedKey) return false;
        const sibKey = wolfVariantIdentityKey({
          playerId: member.id,
          sourceArtifactId: member.variant.sourceArtifactId,
          revision: member.variant.revision,
          generation: member.variant.generation,
        });
        return sibKey === failedKey;
      })
      .map((member) => member.id);
    if (siblingNeededWolfIds.length === 0) continue;

    const siblingHold = await findActiveCreditHoldForTarget(tx, "visual_scene", sibling.id);
    if (
      !siblingHold
      || siblingHold.state !== "held"
      || siblingHold.userId !== failedHold.userId
      || !siblingHold.idempotencyKey.startsWith("fixed:")
    ) {
      continue;
    }

    const [siblingFundingRow] = await tx
      .select({ value: schema.appSettings.value })
      .from(schema.appSettings)
      .where(eq(schema.appSettings.key, visualWolfFundingKey(sibling.id)))
      .for("update");
    const siblingFunding = parseVisualWolfFunding(siblingFundingRow?.value) ?? {
      gameId: failedHold.gameId,
      wolfIds: [],
      perWolfMillicredits: funding.perWolfMillicredits,
    };
    const transferWolfIds = siblingNeededWolfIds.filter(
      (id) => remainingWolfIds.has(id) && !siblingFunding.wolfIds.includes(id),
    );
    if (transferWolfIds.length === 0) continue;

    const transferMc = transferWolfIds.length * funding.perWolfMillicredits;
    const { transferredMillicredits } = await transferCreditHoldPortion(tx, {
      fromHoldId: failedHold.id,
      toHoldId: siblingHold.id,
      transferMillicredits: transferMc,
    });
    if (transferredMillicredits <= 0) continue;

    for (const id of transferWolfIds) remainingWolfIds.delete(id);
    await upsertVisualWolfFunding(tx, sibling.id, {
      gameId: failedHold.gameId,
      wolfIds: [...siblingFunding.wolfIds, ...transferWolfIds],
      perWolfMillicredits: siblingFunding.perWolfMillicredits || funding.perWolfMillicredits,
    });
  }

  if (remainingWolfIds.size !== funding.wolfIds.length) {
    await upsertVisualWolfFunding(tx, failedJobId, {
      ...funding,
      wolfIds: Array.from(remainingWolfIds),
    });
  }
}

async function finalizeVisualRepairJobMetering(
  tx: CreditMeteringTx,
  jobId: string,
  outcome: "ready" | "failed" | "needs_reconciliation",
  options?: { preDispatchAbort?: boolean },
): Promise<void> {
  const rollup = await rollupVisualRepairJobCost(tx, jobId);
  if (outcome === "needs_reconciliation") {
    await markActiveCreditHoldUncertainForTarget(tx, "visual_scene", jobId);
    return;
  }
  if (outcome === "failed") {
    const activeHold = await findActiveCreditHoldForTarget(tx, "visual_scene", jobId);
    const isFixedPlayerHold = Boolean(activeHold?.idempotencyKey.startsWith("fixed:"));
    const hasUnpricedAttempts = rollup.pricedCount < rollup.attemptCount;
    if (
      options?.preDispatchAbort
      || isFixedPlayerHold
      || rollup.attemptCount === 0
      || (rollup.pricedCount === rollup.attemptCount && (rollup.costMicrousd ?? 0) === 0)
    ) {
      // If a failed fixed-price scene was holding shared wolf-form funding for active siblings
      // in the same batch, atomically transfer that wolf-form funding before releasing the
      // failed scene's remaining base hold so exactly one funded form charge survives.
      if (isFixedPlayerHold && activeHold) {
        await transferFundedWolfHoldToActiveSiblings(tx, jobId, activeHold);
      }
      const cogsRecord =
        !options?.preDispatchAbort && isFixedPlayerHold && rollup.attemptCount > 0
          ? {
              providerCostMicrousd: rollup.costMicrousd,
              unpriced: hasUnpricedAttempts,
              pricingSource: "visual-render-journal",
            }
          : undefined;
      await releaseActiveCreditHoldForTarget(tx, "visual_scene", jobId, { cogsRecord });
      return;
    }
    await settleActiveCreditHoldForTarget(tx, {
      operationKind: "visual_scene",
      targetId: jobId,
      providerCostMicrousd: rollup.costMicrousd,
      unpriced: hasUnpricedAttempts,
      pricingSource: "visual-render-journal",
    });
    return;
  }
  const providerCostMicrousd = rollup.attemptCount === 0 ? 0 : rollup.costMicrousd;
  const hasUnpricedAttempts = rollup.attemptCount > 0 && rollup.pricedCount < rollup.attemptCount;
  await settleActiveCreditHoldForTarget(tx, {
    operationKind: "visual_scene",
    targetId: jobId,
    providerCostMicrousd,
    unpriced: hasUnpricedAttempts,
    pricingSource: "visual-render-journal",
  });
}
const jobs = schema.visualRepairJobs;
const now = () => new Date().toISOString();
const expiry = () => new Date(Date.now() + 60_000).toISOString();
type Job = Hydrated<typeof jobs.$inferSelect>;

export async function claimVisualMediaJob(db: DrizzleDB, owner: string): Promise<Job | null> {
  return db.transaction(async tx => {
    // One media render globally, independent of the game's execution owner.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('visual-media-worker'))`);
    const [live] = await tx.select({ id: jobs.id }).from(jobs).where(sql`${jobs.status} IN ('rendering','verifying') AND ${jobs.leaseUntil}::timestamptz > now()`).limit(1);
    if (live) return null;
    const [job] = await tx.select({ id: jobs.id, startedAt: jobs.startedAt }).from(jobs).where(sql`(${jobs.status} = 'queued' AND (${jobs.leaseUntil} IS NULL OR ${jobs.leaseUntil}::timestamptz <= now())) OR (${jobs.status} IN ('rendering','verifying') AND ${jobs.leaseUntil}::timestamptz <= now())`).orderBy(asc(jobs.createdAt), asc(jobs.id)).limit(1).for("update", { skipLocked: true });
    if (!job) return null;
    const [claimed] = await loadPayloads(tx.update(jobs).set({ owner, leaseUntil: expiry(), status: "rendering", startedAt: job.startedAt ?? now() }).where(eq(jobs.id, job.id)).returning());
    return claimed!;
  });
}

export async function executeVisualMediaJob(db: DrizzleDB, job: Job, signal: AbortSignal, render: (...args: Parameters<typeof renderVisualCandidate>) => Promise<{ imageArtifactId: string; localization: import("@influence/engine/visual-localization").VisualLocalization; shots?: import("@influence/engine/visual-mode").VisualShotPresentation<import("@influence/engine/visual-mode").StoredVisualShot> }> = renderVisualCandidate, resolveVariants: Hydrated<typeof resolveCharacterVariants> = resolveCharacterVariants) {
  const guard: VisualBoundaryGuard = async tx => {
    signal.throwIfAborted();
    const query = (tx ?? db).select().from(jobs).where(and(eq(jobs.id, job.id), eq(jobs.owner, job.owner!), sql`${jobs.leaseUntil}::timestamptz > now() AND ${jobs.status} IN ('rendering','verifying')`));
    const [current] = tx ? await query.for("update") : await query;
    if (!current) throw new Error("Media job lease lost");
  };
  let resolvedImageModel = job.renderContext.imageModel;
  try {
    await guard();
    const imageModel = job.renderContext.imageModel ?? await readGameVisualImageModel(db, job.gameId);
    resolvedImageModel = imageModel;
    // Player-funded fixed-price/exempt upgrades atomically reconcile and advance any abandoned
    // crashed generation BEFORE resolving character variants or dispatching any further work,
    // and enforce ownership + retry eligibility up front.
    const autoRecoverableBeforeRender = await isPlayerAutoRecoverableVisualJob(db, job.id);
    const jobPanelCount = visualScenePanelCount(job.plan.cast.length);
    const jobUncachedWolfForms = job.plan.cast.filter(member => Boolean(member.variant && !member.variant.resolved)).length;
    const conservativeSceneCostMicrousd = estimateVisualSceneQuote({
      imageModel,
      sceneCount: 1,
      panelCount: jobPanelCount,
      uncachedWolfForms: jobUncachedWolfForms,
      mode: "regenerate",
    }).estimatedProviderCostMicrousd;
    if (autoRecoverableBeforeRender && job.owner) {
      const prePrep = await preparePlayerVisualJobRetry(db, {
        jobId: job.id,
        gameId: job.gameId,
        owner: job.owner,
        conservativeCostMicrousd: conservativeSceneCostMicrousd,
        maxFailedGenerations: MAX_PLAYER_VISUAL_AUTO_ATTEMPTS,
        advanceGeneration: true,
        recordAbandonedPickup: true,
      });
      if (!prePrep.owned) return;
      if (!prePrep.eligible) {
        throw new Error(
          prePrep.nonRetryable
            ? "Visual upgrade encountered a non-retryable provider error"
            : "Visual upgrade exhausted automatic retry allowance",
        );
      }
    }
    if (job.mode === "forms") {
      const { readWerewolfVisualPause } = await import("./werewolf-visual-policy.js");
      const formGuard: VisualBoundaryGuard = async tx => {
        if (tx) await tx.select().from(schema.games).where(eq(schema.games.id,job.gameId)).for("update");
        await guard(tx);
        const pause = await readWerewolfVisualPause(tx ?? db, job.gameId);
        if (pause?.id !== job.reusePrefix) throw new Error("Wolf-form repair is no longer current");
      };
      await resolveVariants(db, job.gameId, job.plan, { signal, guard: formGuard, jobId: job.id, imageModel });
      await db.transaction(async tx => {
        await formGuard(tx);
        await tx.update(jobs).set({ status: "ready", step: "wolf form ready", finishedAt: now(), leaseUntil: null, owner: null }).where(eq(jobs.id, job.id));
        await finalizeVisualRepairJobMetering(tx, job.id, "ready");
        if (job.operatorId) await syncUserProductionTasksBestEffort(tx, job.operatorId);
      });
      return;
    }
    if (!job.sceneId) throw new Error("Scene repair requires a scene");
    const sceneId = job.sceneId;
    const [original] = await db.select().from(schema.visualScenes).where(eq(schema.visualScenes.id, sceneId));
    if (!original) throw new Error("Scene missing");
    const [source] = job.sourceVersionId ? await db.select().from(schema.visualMediaVersions).where(and(eq(schema.visualMediaVersions.id, job.sourceVersionId), eq(schema.visualMediaVersions.gameId, job.gameId), eq(schema.visualMediaVersions.sceneId, job.sceneId))) : [];
    if ((job.mode === "harmonize" || job.sourceVersionId) && (!source?.shots || source.shots.mode === "portraits" || source.shots.groups.length < 2)) throw new Error("Saved harmonization panels are unavailable");
    const onStep = async (step: string) => { await db.transaction(async tx => { await guard(tx); await tx.update(jobs).set({ step, status: step.startsWith("verifying") ? "verifying" : "rendering" }).where(eq(jobs.id, job.id)); }); };
    signal.throwIfAborted();
    // Before resolving wolf forms or settling on a fixed-price sibling job, verify both:
    // (1) no active sibling still holds unsettled wolf-form funding for any wolf this job
    //     depends on — including variants already marked resolved during planning after a
    //     primary populated the cache — preventing a sibling from settling before primary
    //     either captures or transfers the wolf-form hold;
    // (2) any remaining unresolved variant matching the exact (playerId, sourceArtifactId,
    //     revision, generation) identity is funded by this job's own hold or already cached.
    if (!source && !job.sourceImageId && (job.mode === "regenerate" || job.mode === "continue")) {
      const variantWolves = job.plan.cast.filter((member) => Boolean(member.variant));
      if (variantWolves.length > 0) {
        const [activeHold, fundingRow, cachedVariants] = await Promise.all([
          findActiveCreditHoldForTarget(db, "visual_scene", job.id),
          db
            .select({ value: schema.appSettings.value })
            .from(schema.appSettings)
            .where(eq(schema.appSettings.key, visualWolfFundingKey(job.id)))
            .limit(1),
          db
            .select({
              playerId: schema.visualCharacterVariants.playerId,
              sourceArtifactId: schema.visualCharacterVariants.sourceArtifactId,
              revision: schema.visualCharacterVariants.revision,
              generation: schema.visualCharacterVariants.generation,
            })
            .from(schema.visualCharacterVariants)
            .where(eq(schema.visualCharacterVariants.gameId, job.gameId)),
        ]);
        const myFunding = parseVisualWolfFunding(fundingRow[0]?.value);
        if (activeHold?.idempotencyKey.startsWith("fixed:") && myFunding) {
          const notFundedByMe = variantWolves.filter(
            (m) => !myFunding.wolfIds.includes(m.id),
          );
          if (notFundedByMe.length > 0) {
            const activeSiblings = await db
              .select({ id: jobs.id, plan: jobs.plan })
              .from(jobs)
              .where(
                and(
                  eq(jobs.gameId, job.gameId),
                  ne(jobs.id, job.id),
                  inArray(jobs.status, ["queued", "rendering", "verifying"]),
                ),
              );
            const siblingIds = activeSiblings.map((s) => s.id);
            const siblingById = new Map(activeSiblings.map((s) => [s.id, s]));
            const [siblingFundingRows, siblingOpenHolds] = siblingIds.length > 0
              ? await Promise.all([
                  db
                    .select({ key: schema.appSettings.key, value: schema.appSettings.value })
                    .from(schema.appSettings)
                    .where(inArray(schema.appSettings.key, siblingIds.map((id) => visualWolfFundingKey(id)))),
                  db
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
              const jobIdMatch = siblingIds.find((id) => visualWolfFundingKey(id) === row.key);
              if (!jobIdMatch || !siblingOpenSet.has(jobIdMatch)) continue;
              const parsed = parseVisualWolfFunding(row.value);
              const sibJob = siblingById.get(jobIdMatch);
              if (parsed && sibJob) {
                for (const key of collectFundedWolfVariantKeys(sibJob.plan, parsed.wolfIds)) {
                  siblingFundedVariantKeys.add(key);
                }
              }
            }
            // Wait if ANY needed wolf form (matching exact player/source/revision/generation,
            // even already cached before or during planning) still has unsettled open funding
            // on an active sibling job.
            const waitingOnUnsettledSibling = notFundedByMe.some((m) =>
              siblingFundedVariantKeys.has(
                wolfVariantIdentityKey({
                  playerId: m.id,
                  sourceArtifactId: m.variant!.sourceArtifactId,
                  revision: m.variant!.revision,
                  generation: m.variant!.generation,
                }),
              ),
            );
            if (waitingOnUnsettledSibling && job.owner) {
              const requeued = await db.transaction(async (tx) => {
                const [updated] = await tx
                  .update(jobs)
                  .set({
                    status: "queued",
                    step: "waiting for character forms",
                    failure: null,
                    owner: null,
                    leaseUntil: new Date(Date.now() + 5_000).toISOString(),
                  })
                  .where(and(eq(jobs.id, job.id), eq(jobs.owner, job.owner!)))
                  .returning({ id: jobs.id });
                return Boolean(updated);
              });
              if (requeued) {
                fireAndForgetAsyncJob("visual_repair", job.id, { delaySeconds: 5 });
                return;
              }
            }

            // No active sibling holds unsettled funding for these wolves. Every unresolved wolf
            // not funded by this job MUST already exist in the cache with the exact
            // (playerId, sourceArtifactId, revision, generation) identity that
            // `resolveCharacterVariants` will resolve.
            const unresolvedNotFundedByMe = notFundedByMe.filter((m) => !m.variant!.resolved);
            if (unresolvedNotFundedByMe.length > 0) {
              const cachedSet = new Set(cachedVariants.map(wolfVariantIdentityKey));
              const missingUncached = unresolvedNotFundedByMe.filter(
                (m) =>
                  !cachedSet.has(
                    wolfVariantIdentityKey({
                      playerId: m.id,
                      sourceArtifactId: m.variant!.sourceArtifactId,
                      revision: m.variant!.revision,
                      generation: m.variant!.generation,
                    }),
                  ),
              );
              if (missingUncached.length > 0) {
                // Re-check our own funding and exact cache once against a concurrent transfer/finish race.
                const [freshFundingRow, freshCached] = await Promise.all([
                  db
                    .select({ value: schema.appSettings.value })
                    .from(schema.appSettings)
                    .where(eq(schema.appSettings.key, visualWolfFundingKey(job.id)))
                    .limit(1),
                  db
                    .select({
                      playerId: schema.visualCharacterVariants.playerId,
                      sourceArtifactId: schema.visualCharacterVariants.sourceArtifactId,
                      revision: schema.visualCharacterVariants.revision,
                      generation: schema.visualCharacterVariants.generation,
                    })
                    .from(schema.visualCharacterVariants)
                    .where(eq(schema.visualCharacterVariants.gameId, job.gameId)),
                ]);
                const freshFunding = parseVisualWolfFunding(freshFundingRow[0]?.value);
                const freshCachedSet = new Set(freshCached.map(wolfVariantIdentityKey));
                const stillUnfunded = missingUncached.some(
                  (m) =>
                    !freshCachedSet.has(
                      wolfVariantIdentityKey({
                        playerId: m.id,
                        sourceArtifactId: m.variant!.sourceArtifactId,
                        revision: m.variant!.revision,
                        generation: m.variant!.generation,
                      }),
                    )
                    && !(freshFunding?.wolfIds.includes(m.id) ?? false),
                );
                if (stillUnfunded) {
                  throw new Error("Wolf-form funding is unavailable");
                }
              }
            }
          }
        }
      }
    }
    const plan = source ? job.plan : await resolveVariants(db, job.gameId, job.plan, { signal, guard, sceneId, jobId: job.id, onStep, imageModel });
    signal.throwIfAborted();
    const scene: StoredVisualScene = { ...original, plan, status: "preparing", candidateArtifactId: job.sourceImageId, repairMode: job.sourceImageId ? "verify" : "regenerate" };
    const result = await render(db, scene, signal, guard, { jobId: job.id, renderContext: job.renderContext, operationPrefix: `media:${job.id}`, reusePrefix: job.reusePrefix ?? undefined,
      sourcePanels: source?.shots?.groups,
      onStep,
      onImage: async candidateArtifactId => { await db.transaction(async tx => { await guard(tx); await tx.update(jobs).set({ candidateArtifactId }).where(eq(jobs.id, job.id)); }); },
    });
    let receipts = await mediaAttempts(db, `media:${job.id}`, job.gameId);
    if (
      autoRecoverableBeforeRender
      && job.owner
      && receipts.some(({ attempt: a }) => !a.reconciliation && (!a.receipt || a.receipt.chargeUncertain))
    ) {
      // If a primary 5xx was charge-uncertain and fallback succeeded in the same generation,
      // auto-reconcile that uncertain primary attempt without advancing or repeating the image!
      await preparePlayerVisualJobRetry(db, {
        jobId: job.id,
        gameId: job.gameId,
        owner: job.owner,
        conservativeCostMicrousd: conservativeSceneCostMicrousd,
        maxFailedGenerations: MAX_PLAYER_VISUAL_AUTO_ATTEMPTS,
        advanceGeneration: false,
        reconcileCompletedUnresolved: true,
      });
      receipts = await mediaAttempts(db, `media:${job.id}`, job.gameId);
    }
    if (receipts.some(({ attempt: a }) => !a.reconciliation && (!a.receipt || a.receipt.chargeUncertain))) throw new Error("Reconcile the uncertain provider attempt before continuing this repair");
    const ids = plan.cast.map(m => m.id);
    const verified = result.localization.verifiedParticipantIds;
    if (!result.shots && (result.localization.count !== ids.length || !verified || verified.length !== ids.length || new Set(verified).size !== ids.length || ids.some(id => !verified.includes(id)))) throw new Error("Candidate identities were not verified");
    if (result.shots) for (const shot of [...result.shots.groups, ...(result.shots.overview ? [result.shots.overview] : [])]) assertVisualShot(shot, ids);
    if (result.localization.anchors.length) assertVisualAnchors(result.localization.anchors, ids);
    const annotatedArtifactId = await storeVisualArtifact(db, job.gameId, await annotateVisualScene(await readVisualArtifact(db, job.gameId, result.imageArtifactId), result.localization.anchors));
    const autoPublishedAudience = await db.transaction(async tx => {
      if (job.autoPublishVerified) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('visual-media'), hashtext(${job.gameId}))`);
      }
      await guard(tx);
      const completedAt = now();
      await tx.insert(schema.visualMediaVersions).values({ id: job.id, jobId: job.id, gameId: job.gameId, sceneId, version: job.version,
        plan, imageArtifactId: result.imageArtifactId, annotatedArtifactId, localization: result.localization, shots: result.shots, verificationVersion: VISUAL_LOCALIZATION_VERSION, createdAt: completedAt });
      let publishedAudience: "public" | null = null;
      if (job.autoPublishVerified) {
        // Publish all verified scenes with audience = "public" (live viewer + Studio playback),
        // matching live Werewolf visual runtime (`werewolf-visual-runtime.ts`). Werewolf
        // Mystery vs. Omniscient spoiler gating is enforced at read/bind time in
        // `bindWerewolfScene`; legacy `audience = "private"` publication is retired.
        publishedAudience = "public";
        const [lastPub] = await tx
          .select({ revision: schema.visualMediaPublications.revision })
          .from(schema.visualMediaPublications)
          .where(eq(schema.visualMediaPublications.sceneId, sceneId))
          .orderBy(desc(schema.visualMediaPublications.revision))
          .limit(1);
        await tx.insert(schema.visualMediaPublications).values({
          id: randomUUID(),
          gameId: job.gameId,
          audience: publishedAudience,
          sceneId,
          versionId: job.id,
          revision: (lastPub?.revision ?? 0) + 1,
          operatorId: job.operatorId,
          createdAt: completedAt,
        });
      }
      await tx.update(jobs).set({
        status: "ready",
        step: publishedAudience === "public"
          ? "ready and auto-published"
          : "ready for review",
        finishedAt: completedAt,
        leaseUntil: null,
        owner: null,
      }).where(eq(jobs.id, job.id));
      await finalizeVisualRepairJobMetering(tx, job.id, "ready");
      if (job.operatorId) await syncUserProductionTasksBestEffort(tx, job.operatorId);
      return publishedAudience;
    });
    if (autoPublishedAudience === "public") {
      await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId: job.gameId });
    }
  } catch (error) {
    const attempts = await mediaAttempts(db, `media:${job.id}`, job.gameId);
    const preDispatchAbort = signal.aborted && attempts.length === 0;
    const uncertain = attempts.some(({ attempt: a }) => !a.reconciliation && (!a.receipt || a.receipt.chargeUncertain));
    console.error("[worker-error]", operationalError("visual-media-worker", "media_job_failed", "Visual media preparation failed.", error, { job_id: job.id }));
    const autoRecoverable = await isPlayerAutoRecoverableVisualJob(db, job.id);
    const errorMessage = error instanceof Error ? error.message : "";
    const isPermanentStructuralError =
      errorMessage === "Scene missing"
      || errorMessage === "Scene repair requires a scene"
      || errorMessage === "Wolf-form repair is no longer current"
      || errorMessage === "Wolf-form funding is unavailable"
      || errorMessage === "Saved harmonization panels are unavailable"
      || errorMessage === "Media job lease lost"
      || errorMessage === "Visual upgrade exhausted automatic retry allowance"
      || errorMessage === "Visual upgrade encountered a non-retryable provider error";
    const startedAtMs = job.startedAt ? Date.parse(job.startedAt) : Date.now();
    const withinRetryWindow = !Number.isFinite(startedAtMs) || Date.now() - startedAtMs < 15 * 60_000;
    if (autoRecoverable && !isPermanentStructuralError && withinRetryWindow && job.owner) {
      const conservativeCostMicrousd = estimateVisualSceneQuote({
        imageModel: resolvedImageModel,
        sceneCount: 1,
        panelCount: visualScenePanelCount(job.plan.cast.length),
        uncachedWolfForms: job.plan.cast.filter(member => Boolean(member.variant && !member.variant.resolved)).length,
        mode: "regenerate",
      }).estimatedProviderCostMicrousd;
      // Inspect journal under strict job -> operation locks first: a clean SIGTERM abort with
      // no unresolved in-flight attempt requeues after a short 5s backoff without consuming
      // retry allowance or repeating already-completed operations.
      const inspection = await preparePlayerVisualJobRetry(db, {
        jobId: job.id,
        gameId: job.gameId,
        owner: job.owner,
        conservativeCostMicrousd,
        maxFailedGenerations: MAX_PLAYER_VISUAL_AUTO_ATTEMPTS,
        advanceGeneration: false,
      });
      if (!inspection.owned) {
        return;
      }
      if (signal.aborted && !inspection.hasUnresolvedCurrentAttempt) {
        const requeued = await db.transaction(async tx => {
          const [updated] = await tx.update(jobs).set({
            status: "queued",
            step: job.step,
            failure: null,
            owner: null,
            leaseUntil: new Date(Date.now() + 5_000).toISOString(),
          })
            .where(and(eq(jobs.id, job.id), eq(jobs.owner, job.owner!)))
            .returning({ id: jobs.id });
          if (updated && job.operatorId) {
            await syncUserProductionTasksBestEffort(tx, job.operatorId);
          }
          return Boolean(updated);
        });
        if (requeued) {
          fireAndForgetAsyncJob("visual_repair", job.id, { delaySeconds: 5 });
          return;
        }
      }
      // Durable retry accounting in visual_operation_events (independent of job.step) enforces
      // strictly MAX_PLAYER_VISUAL_AUTO_ATTEMPTS (1 initial + 2 retries = 3 total) across any mix
      // of crashed dispatches, priced failures, and zero-dispatch failures, with a 15s cooldown fence.
      if (!inspection.nonRetryable) {
        const prepared = await preparePlayerVisualJobRetry(db, {
          jobId: job.id,
          gameId: job.gameId,
          owner: job.owner,
          conservativeCostMicrousd,
          maxFailedGenerations: MAX_PLAYER_VISUAL_AUTO_ATTEMPTS,
          advanceGeneration: true,
          recordFailedPickup: true,
          requeueDelaySeconds: 15,
        });
        if (prepared.owned && prepared.eligible) {
          if (job.operatorId) {
            await syncUserProductionTasksBestEffort(db, job.operatorId);
          }
          fireAndForgetAsyncJob("visual_repair", job.id, { delaySeconds: 15 });
          return;
        }
      }
    }
    // Losing ownership never allows an old worker to overwrite its successor.
    // Acquire the per-game `visual-media` advisory lock so terminal wolf-form funding transfer
    // and release are strictly serialized against concurrent late-sibling admission in
    // `controlVisualMedia`.
    const nextStatus = uncertain && !autoRecoverable ? "needs_reconciliation" : "failed";
    await db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('visual-media'), hashtext(${job.gameId}))`);
      const [updated] = await tx.update(jobs).set({
        status: nextStatus,
        failure: error instanceof Error ? error.message : preDispatchAbort ? "Visual repair aborted before dispatch" : "Repair failed",
        finishedAt: now(),
        owner: null,
        leaseUntil: null,
      })
        .where(and(eq(jobs.id, job.id), eq(jobs.owner, job.owner!)))
        .returning({ id: jobs.id });
      if (updated) {
        await finalizeVisualRepairJobMetering(tx, job.id, nextStatus, { preDispatchAbort });
        if (job.operatorId) await syncUserProductionTasksBestEffort(tx, job.operatorId);
      }
    });
  }
}

export function startVisualMediaWorker(
  db: DrizzleDB,
  canClaim: () => boolean,
  execute: (db: DrizzleDB, job: Job, signal: AbortSignal) => Promise<void> = executeVisualMediaJob,
) {
  let stopped = false, running: Promise<void> | null = null, controller: AbortController | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  const tick = () => {
    if (stopped || running || !canClaim()) return;
    let claimed = false, aborted = false;
    running = (async () => {
      const job = await claimVisualMediaJob(db, randomUUID());
      if (!job) return;
      claimed = true;
      // Shutdown or drain can arrive while the database claim is in flight.
      if (stopped || !canClaim()) {
        await db.update(jobs).set({ leaseUntil: now() }).where(and(eq(jobs.id, job.id), eq(jobs.owner, job.owner!)));
        return;
      }
      controller = new AbortController();
      const current = controller;
      const heartbeat = setInterval(() => { void db.update(jobs).set({ leaseUntil: expiry() }).where(and(eq(jobs.id, job.id), eq(jobs.owner, job.owner!), sql`${jobs.leaseUntil}::timestamptz > now()`)).returning().then(rows => { if (!rows.length) current.abort(new Error("Media lease expired")); }).catch(error => { console.error("[worker-error]", operationalError("visual-media-worker", "media_heartbeat_failed", "The media worker could not renew its lease.", error, { job_id: job.id })); current.abort(error); }); }, 15_000);
      const timeout = setTimeout(() => current.abort(new Error("Media repair timed out")), 15 * 60_000);
      // A non-cooperating provider cannot hold this lease forever. Late evidence stays in its journal.
      const abort = new Promise<void>(resolve => current.signal.addEventListener("abort", () => resolve(), { once: true }));
      const work = execute(db, job, current.signal);
      try { await Promise.race([work, abort]); }
      finally { clearInterval(heartbeat); clearTimeout(timeout); controller = null; }
      if (current.signal.aborted) {
        aborted = true;
        await db.update(jobs).set({ leaseUntil: now() }).where(and(eq(jobs.id, job.id), eq(jobs.owner, job.owner!)));
      }
    })().catch(error => console.error("[worker-error]", operationalError("visual-media-worker", "media_iteration_failed", "The media worker iteration failed.", error))).finally(() => {
      running = null;
      if (claimed && !aborted && !stopped && canClaim()) {
        drainTimer = setTimeout(() => { drainTimer = null; tick(); }, 0);
        drainTimer.unref();
      }
    });
  };
  const timer = setInterval(tick, 2000); timer.unref(); tick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
      controller?.abort(new Error("Media worker shutdown"));
      await running;
    },
  };
}
