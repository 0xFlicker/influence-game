import { Hydrated, loadPayloads, storeFields } from "./payload-storage.js";
import { reserveInference, dispatchInference, settleInference, checkInferenceDispatch, withImageExecution } from "./inference-allowances.js";
import { recordVisualOperationEvent, visualFailureEvidence } from "./visual-diagnostics.js";
import { VISUAL_LOCALIZATION_MODEL, VISUAL_LOCALIZATION_VERSION } from "./visual-scene-localization.js";
import { visualReceiptCostMicrousd } from "./visual-pricing.js";
import type { VisualBoundaryGuard } from "./visual-execution-boundary.js";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, getTableColumns, inArray, like, or, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { stableJson } from "./stable-hash.js";
import {
  resolveVisualFallbackConfig,
  resolveVisualImageModelId,
  visualImageModelProvider,
  type VisualFallbackConfig,
} from "@influence/engine/visual-mode";
import { generateVisualImage, savedVisualImageModel, visualImageSettings, visualPrimaryProvider, type VisualImageJournal, type VisualImageReceipt, type VisualImageRequest } from "./visual-image-provider.js";
import { prepareTransparentCharacterImage } from "./transparent-character-image.js";
import { gameSafetyIdentifier } from "@influence/engine/provider-safety-id";
import { resolveUserProviderSafetyId } from "./provider-safety-id.js";
import {
  findActiveCreditHoldForTarget,
  settleActiveCreditHoldForTarget,
  type CreditMeteringTx,
} from "./credit-metering.js";

const operations = schema.visualRenderOperations;
const attempts = schema.visualRenderAttempts;

/**
 * Recompute and persist `visual_repair_jobs.cost_microusd` purely from SQL attempt rows.
 * Solves the `visual_render_operations` (`game_id XOR user_id`) rollup blind spot.
 */
export async function rollupVisualRepairJobCost(
  tx: CreditMeteringTx,
  repairJobId: string,
): Promise<{ costMicrousd: number | null; pricedCount: number; attemptCount: number }> {
  const [agg] = await tx
    .select({
      totalCost: sql<string | null>`SUM(${attempts.costMicrousd})::bigint`,
      pricedCount: sql<number>`COUNT(${attempts.costMicrousd})::int`,
      attemptCount: sql<number>`COUNT(*)::int`,
    })
    .from(attempts)
    .innerJoin(operations, eq(attempts.operationId, operations.id))
    .where(eq(operations.repairJobId, repairJobId));
  const pricedCount = agg?.pricedCount ?? 0;
  const attemptCount = agg?.attemptCount ?? 0;
  const costMicrousd = pricedCount > 0 ? Number(agg?.totalCost ?? 0) : null;
  await tx
    .update(schema.visualRepairJobs)
    .set({ costMicrousd })
    .where(eq(schema.visualRepairJobs.id, repairJobId));
  return { costMicrousd, pricedCount, attemptCount };
}
type Operation = Hydrated<typeof operations.$inferSelect>;
type Attempt = Hydrated<typeof attempts.$inferSelect>;
type VisualAttemptStatus = "pending" | "finished" | "needs_reconciliation" | "reconciled";
function visualAttemptStatus(attempt:Pick<Attempt,"reconciliation"|"generation"> & {receipt:Pick<VisualImageReceipt,"chargeUncertain">|null},generation:number,running:boolean):VisualAttemptStatus {
  return attempt.reconciliation ? "reconciled" : attempt.receipt ? attempt.receipt.chargeUncertain ? "needs_reconciliation" : "finished"
    : running && attempt.generation === generation ? "pending" : "needs_reconciliation";
}

/** Historical null-scene journals retain ownership through their game-scoped job or stable prefix. */
export function visualSceneOperationScope(gameId:string,sceneId:string) {
  const jobs=schema.visualRepairJobs;
  return and(eq(operations.gameId,gameId),sql`(${operations.sceneId} = ${sceneId}
    OR (${operations.sceneId} IS NULL AND (starts_with(${operations.operationKey},${`${sceneId}:render:`})
      OR EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.gameId} = ${gameId} AND ${jobs.sceneId} = ${sceneId}
        AND (${operations.repairJobId} = ${jobs.id} OR starts_with(${operations.operationKey},'media:' || ${jobs.id} || ':'))))))`);
}

function visualAttemptRunning() {
  const jobs=schema.visualRepairJobs;
  return sql<boolean>`EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.id} = ${operations.repairJobId}
    AND ${jobs.gameId} = ${operations.gameId} AND ${jobs.status} IN ('rendering','verifying') AND ${jobs.leaseUntil}::timestamptz > now())`;
}

/** Current in-flight dispatches are pending. Unresolved charges block reuse during repair. */
export function visualUncertainAttemptScope() {
  return sql<boolean>`${attempts.reconciliation} IS NULL
    AND (${attempts.receipt} IS NULL OR ${attempts.receipt}->>'chargeUncertain' = 'true')
    AND NOT (${attempts.receipt} IS NULL AND ${visualAttemptRunning()} AND ${attempts.generation} = ${operations.generation})`;
}
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

export class VisualRenderRecoveryRequired extends Error {
  constructor(readonly operationId: string, message: string) {
    super(message);
    this.name = "VisualRenderRecoveryRequired";
  }
}

/** Immutable operation inputs make scratch-turn replay safe before scene publication. */
export async function reserveVisualRender(db: DrizzleDB, gameId: string, operationKey: string, request: VisualImageRequest, sceneId?: string, repairJobId?: string): Promise<Operation> {
  const [existing] = await loadPayloads(db.select().from(operations).where(and(eq(operations.gameId, gameId), eq(operations.operationKey, operationKey))));
  if (existing && (historicalImageRequest(existing, request) || adoptedUnpinnedImageRequest(existing, request))) return existing;
  const saved = { ...request, ...visualImageSettings(request), references: request.references.map(hash) };
  return reserveVisualOperation(db, gameId, operationKey, hash(stableJson(saved)), undefined, saved, sceneId, repairJobId);
}

/** Operations reserved without an explicit `imageModel` key (both pre-NB3 OpenAI
 * defaults and unpinned reservations) keep their frozen inputHash when resumed
 * with an explicit matching model or after the default model cutover.
 */
function adoptedUnpinnedImageRequest(operation: Operation, requested: VisualImageRequest): VisualImageRequest | null {
  const saved = operation.request;
  if (!saved) return null;
  const savedModel = savedVisualImageModel(saved);
  if (!savedModel) return null;
  if (requested.imageModel !== undefined && requested.imageModel !== savedModel) return null;
  const savedPinnedModel = saved.imageModel !== undefined;
  const savedPinnedSpeed = saved.imageSize !== undefined || saved.thinkingLevel !== undefined;
  if (savedPinnedModel && savedPinnedSpeed) return null;
  if (!savedPinnedModel && requested.imageModel === undefined && savedModel !== "openai:gpt-image-2.6" && !requested.imageSize && !requested.thinkingLevel) {
    return null;
  }
  const {
    imageModel: _omitModel,
    imageSize: _omitSize,
    thinkingLevel: _omitThinking,
    ...withoutOptionalOverrides
  } = requested;
  const adopted: VisualImageRequest = {
    ...withoutOptionalOverrides,
    ...(savedPinnedModel ? { imageModel: savedModel } : {}),
    ...(saved.imageSize === "1K" || saved.imageSize === "2K" ? { imageSize: saved.imageSize } : {}),
    ...(saved.thinkingLevel === "minimal" || saved.thinkingLevel === "medium" || saved.thinkingLevel === "high"
      ? { thinkingLevel: saved.thinkingLevel }
      : {}),
  };
  const candidateSaved = {
    ...adopted,
    ...visualImageSettings({ ...adopted, imageModel: savedModel }),
    references: requested.references.map(hash),
  };
  if (hash(stableJson(candidateSaved)) !== operation.inputHash) return null;
  return { ...adopted, imageModel: savedModel };
}

/** Pre-migration journals froze these four fields. Read their exact retained
 * contract without rewriting its hash or regenerating an already-paid image.
 * New journals still require their full operation/background/model fingerprint.
 */
function historicalImageRequest(operation: Operation, requested: VisualImageRequest): VisualImageRequest | null {
  const saved = operation.request;
  if (!saved || Object.keys(saved).sort().join(",") !== "height,prompt,references,width") return null;
  if (typeof saved.prompt !== "string" || !saved.prompt.trim() || saved.width !== requested.width || saved.height !== requested.height
    || !Array.isArray(saved.references) || stableJson(saved.references) !== stableJson(requested.references.map(hash))
    || hash(stableJson(saved)) !== operation.inputHash) throw new Error("Visual operation inputs changed at an existing boundary");
  return { ...requested, prompt: saved.prompt, background: "opaque" };
}

async function ownedImageReservationId(db: Pick<DrizzleDB,"select">, operation: Operation) {
  const current = `visual:${operation.id}:${operation.generation}`;
  if (operation.generation !== 1) return current;
  const rows = await db.select({ id: schema.inferenceReservations.id }).from(schema.inferenceReservations).where(and(
    eq(schema.inferenceReservations.userId, operation.userId!),
    eq(schema.inferenceReservations.visualOperationId, operation.id),
    sql`${schema.inferenceReservations.id} IN (${current}, ${`visual:${operation.id}`})`,
  ));
  if (rows.length > 1) throw new VisualRenderRecoveryRequired(operation.id, "Image request has conflicting allowance records; retain them for support.");
  return rows[0]?.id ?? current;
}

async function reserveVisualOperation(db: Pick<DrizzleDB, "select" | "insert">, gameId: string | null, operationKey: string, inputHash: string, userId?: string, request?: Record<string, unknown>, sceneId?: string, repairJobId?: string): Promise<Operation> {
  if (!operationKey.trim()) throw new Error("A visual operation needs a stable operation key");
  await db.insert(operations).values(await storeFields({ id: randomUUID(), gameId, userId, operationKey, inputHash, request, sceneId, repairJobId }, {"request":"json-gzip"})).onConflictDoNothing();
  const [operation] = await loadPayloads(db.select().from(operations).where(and(gameId ? eq(operations.gameId, gameId) : eq(operations.userId, userId!), eq(operations.operationKey, operationKey))));
  if (!operation || operation.inputHash !== inputHash) throw new Error("Visual operation inputs changed at an existing boundary");
  return operation;
}

/** No transaction is held while either image provider runs. */
export async function renderDurableVisualImage(db: DrizzleDB, input: {
  gameId: string; operationKey: string; request: VisualImageRequest; signal?: AbortSignal; allowFallback?: boolean; fallback?: Partial<VisualFallbackConfig>; sceneId?: string;
  beforeDispatch?: VisualBoundaryGuard; repairJobId?: string; reuseOperationKey?: string;
}) {
  const operation = await reserveVisualRender(db, input.gameId, input.operationKey, input.request, input.sceneId, input.repairJobId);
  const request = historicalImageRequest(operation, input.request) ?? adoptedUnpinnedImageRequest(operation, input.request) ?? input.request;
  const reused = await reusableVisualAttempt(db, input.gameId, input.reuseOperationKey, operation.inputHash);
  const prepared = async (image: Uint8Array, receipt: VisualImageReceipt) => ({ image: input.request.background === "transparent" ? await prepareTransparentCharacterImage(db, image, input.signal) : Buffer.from(image), receipt });
  if (reused?.image && reused.receipt) return prepared(reused.image, reused.receipt);
  const prior = await loadPayloads(db.select().from(attempts).where(and(eq(attempts.operationId, operation.id), eq(attempts.generation, operation.generation))));
  const completed = prior.find((entry) => entry.image !== null && entry.receipt !== null && !entry.receipt.failure && !entry.receipt.chargeUncertain);
  if (completed?.image && completed.receipt) return prepared(completed.image, completed.receipt);
  if (prior.length) throw new VisualRenderRecoveryRequired(operation.id, "Visual rendering needs recovery before another paid request");
  const result = await generateVisualImage(request, visualImageJournal(db, operation, input.beforeDispatch, input.fallback), input.signal, input.allowFallback, input.fallback, gameSafetyIdentifier(input.gameId));
  return prepared(result.image, result.receipt);
}

/** Attempt identity and generation fence both reservation and completion. */
export function visualImageJournal(
  db: DrizzleDB,
  operation: Operation,
  beforeDispatch?: VisualBoundaryGuard,
  fallback?: Partial<VisualFallbackConfig>,
): VisualImageJournal {
  return {
    async begin(input) {
      await beforeDispatch?.();
      await db.transaction(async (tx) => {
        if(operation.userId && operation.operationKey.startsWith('full-body:')) {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${operation.userId}))`);
          await dispatchInference(tx,await ownedImageReservationId(tx, operation),operation.userId);
        }
        await beforeDispatch?.(tx);
        if (operation.operationKey.startsWith("championship-art:")) {
          const preparationId = operation.operationKey.split(":")[1]!;
          const [art] = await tx.select().from(schema.championshipArtwork).where(eq(schema.championshipArtwork.id, preparationId));
          const [event] = art ? await tx.select().from(schema.championshipEvents).where(eq(schema.championshipEvents.id, art.eventId)) : [];
          if (!art || art.ownerId !== operation.userId || !art.selected || art.status !== "processing" || event?.status !== "preparing") throw new Error("Championship artwork authority is no longer active");
        } else if (operation.userId) {
          if(!operation.operationKey.startsWith('full-body:')) await checkInferenceDispatch(tx,operation.userId);
        }
        const primaryProvider = visualPrimaryProvider(operation.request);
        const isFallback = input.provider !== primaryProvider;
        if (operation.repairJobId && isFallback) {
          const [job] = await loadPayloads(tx.select().from(schema.visualRepairJobs).where(eq(schema.visualRepairJobs.id, operation.repairJobId)).for("update"));
          if (!job || job.fallbackUsed) throw new VisualRenderRecoveryRequired(operation.id, "Repair fallback budget consumed");
          await tx.update(schema.visualRepairJobs).set({ fallbackUsed: true }).where(eq(schema.visualRepairJobs.id, job.id));
        } else if (operation.sceneId && isFallback) {
          const [scene] = await tx.select().from(schema.visualScenes).where(eq(schema.visualScenes.id, operation.sceneId)).for("update");
          if (!scene || scene.status !== "preparing" || scene.repairBudgetUsed) throw new VisualRenderRecoveryRequired(operation.id, "Scene repair budget already consumed");
          await tx.update(schema.visualScenes).set({ repairBudgetUsed: true }).where(eq(schema.visualScenes.id, scene.id));
        }
        const [current] = await loadPayloads(tx.select().from(operations).where(eq(operations.id, operation.id)).for("update"));
        if (!current || current.generation !== operation.generation) throw new Error("Stale visual render generation");
        const prior = await loadPayloads(tx.select().from(attempts).where(and(eq(attempts.operationId, operation.id), eq(attempts.generation, operation.generation))));
        // A fallback provider is allowed only after an eligible recorded primary failure.
        const primary = prior.find((entry) => entry.provider === primaryProvider);
        const primaryModel = savedVisualImageModel(operation.request)
          ?? (primaryProvider === "openai" ? "openai:gpt-image-2.6" : resolveVisualImageModelId(operation.request?.imageModel));
        const resolvedFallback = resolveVisualFallbackConfig({
          visualImageModel: primaryModel,
          visualFallbackImageModel: fallback?.model,
          visualFallbackTrigger: fallback?.trigger,
        });
        const allowedFallbackProvider = !fallback?.model
          ? null
          : resolvedFallback.model === "none"
            ? "none"
            : visualImageModelProvider(resolvedFallback.model);
        if (prior.some((entry) => entry.provider === input.provider || (entry.image !== null || entry.localization !== null) && !entry.receipt?.failure)
          || (!isFallback && prior.length > 0)
          || (isFallback && (
            !primary?.receipt
            || resolvedFallback.model === "none"
            || (allowedFallbackProvider !== null && input.provider !== allowedFallbackProvider)
            || !isFallbackPermitted(primary.receipt, resolvedFallback)
          ))) {
          throw new VisualRenderRecoveryRequired(operation.id, "Visual request already dispatched or fallback is not permitted");
        }
        await tx.insert(attempts).values(await storeFields({ id: randomUUID(), operationId: operation.id, generation: operation.generation, ...input }, {"image":"image"}));
        if (operation.gameId) await recordVisualOperationEvent(tx, operation.gameId, `${operation.id}:${operation.generation}:${input.provider}:started`, {
          operationId: operation.id, sceneId: operation.sceneId, kind: "attempt_started", outcome: "pending", message: `${input.provider} ${input.model}: ${operation.operationKey}`,
        });
      });
    },
    async finish(receipt, image, localization) {
      if (image && localization) throw new Error("A visual attempt cannot contain two output types");
      const imageHash = image ? hash(image) : null;
      await db.transaction(async (tx) => {
        const [current] = await loadPayloads(tx.select().from(operations).where(eq(operations.id, operation.id)).for("update"));
        if (!current) throw new Error("Visual render operation disappeared before completion");
        const [entry] = await loadPayloads(tx.select().from(attempts).where(and(eq(attempts.operationId, operation.id), eq(attempts.generation, operation.generation), eq(attempts.provider, receipt.provider))));
        if (!entry || entry.requestHash !== receipt.requestHash || entry.model !== receipt.model) throw new Error("Visual receipt does not match its reservation");
        if ((image || localization) && (receipt.chargeUncertain || receipt.status === null || receipt.status < 200 || receipt.status >= 300)) throw new Error("An unsuccessful receipt cannot carry accepted visual output");
        if (entry.finishedAt) {
          if (entry.imageHash === imageHash && stableJson(entry.receipt) === stableJson(receipt)
            && stableJson(entry.localization) === stableJson(localization ?? null)) return;
          throw new Error("Conflicting visual render completion");
        }
        // Upload image payload BEFORE stamping `finishedAt` so `finishedAt` reflects
        // actual post-upload commit time rather than pre-upload wall clock, while still
        // running after reservation/conflict guards so rejected calls never upload orphans.
        const storedImage = image
          ? (await storeFields({ image: Buffer.from(image) }, { image: "image" })).image
          : null;
        await tx.update(attempts).set({
          receipt,
          costMicrousd: entry.reconciliation ? entry.costMicrousd : visualReceiptCostMicrousd(receipt),
          image: storedImage,
          imageHash,
          localization: localization ?? null,
          finishedAt: new Date().toISOString(),
        }).where(eq(attempts.id, entry.id));
        if (operation.repairJobId) {
          await rollupVisualRepairJobCost(tx, operation.repairJobId);
        }
        if (operation.gameId) await recordVisualOperationEvent(tx, operation.gameId, `${entry.id}:finished`, {
          operationId: operation.id, sceneId: operation.sceneId, kind: "attempt_finished", outcome: receipt.chargeUncertain ? "uncertain" : receipt.failure ? "failed" : image || localization ? "success" : "failed",
          message: `${current.generation !== operation.generation || entry.reconciliation ? "Late completion retained for accounting; no scene publication. " : ""}${receipt.failure?.message ?? `${receipt.provider} HTTP ${receipt.status ?? "unknown"}`}`,
        }, receipt.failure);
      });
    },
  };
}

function isAvailabilityFailure(receipt: VisualImageReceipt): boolean {
  if (typeof receipt.availabilityFailure === "boolean") return receipt.availabilityFailure;
  return receipt.status === 429 || receipt.status !== null && receipt.status >= 500 && receipt.status <= 599;
}
function isModerationBlocked(receipt: VisualImageReceipt): boolean {
  return !receipt.chargeUncertain && receipt.moderationBlocked === true;
}
export function isVisualFallbackPermitted(receipt: VisualImageReceipt, fallback: VisualFallbackConfig): boolean {
  if (fallback.model === "none") return false;
  if (isAvailabilityFailure(receipt)) return true;
  return fallback.trigger === "availability_and_moderation" && isModerationBlocked(receipt);
}
const isFallbackPermitted = isVisualFallbackPermitted;
export function isNonRetryableVisualReceipt(receipt: VisualImageReceipt | null | undefined): boolean {
  if (!receipt) return false;
  if (receipt.moderationBlocked === true) return true;
  return receipt.status !== null && receipt.status >= 400 && receipt.status < 500 && receipt.status !== 429;
}
function unresolved(entry: Pick<Attempt, "receipt" | "reconciliation">): boolean {
  return !entry.reconciliation && (!entry.receipt || entry.receipt.chargeUncertain);
}

type VisualRetryDB = DrizzleDB | Parameters<Parameters<DrizzleDB['transaction']>[0]>[0];

/** Explicit operator recovery, never an automatic timeout retry. Historical attempts remain intact. */
export async function retryVisualRender(db: VisualRetryDB, operationId: string, expectedGeneration: number): Promise<Operation> {
  return db.transaction(async (tx) => {
    const [operation] = await loadPayloads(tx.select().from(operations).where(eq(operations.id, operationId)).for("update"));
    if (!operation || operation.generation !== expectedGeneration) throw new Error("Visual retry generation changed");
    const prior = await loadPayloads(tx.select().from(attempts).where(eq(attempts.operationId, operationId)));
    if (prior.some(unresolved)) throw new VisualRenderRecoveryRequired(operationId, "Reconcile uncertain paid attempts before retrying");
    const current = prior.filter((entry) => entry.generation === expectedGeneration);
    if (!current.length || current.some((entry) => (entry.image !== null || entry.localization !== null) && !entry.receipt?.failure)) throw new Error("Only a failed visual render can be retried");
    const [next] = await loadPayloads(tx.update(operations).set({ generation: expectedGeneration + 1 }).where(eq(operations.id, operationId)).returning());
    return next!;
  });
}

export interface PreparePlayerVisualJobRetryResult {
  owned: boolean;
  eligible: boolean;
  nonRetryable: boolean;
  hasUnresolvedCurrentAttempt: boolean;
  failedGenerationCount: number;
  advancedOperationIds: string[];
}

function isCompletedVisualAttempt(
  entry: Pick<Attempt, "image" | "localization" | "receipt">,
): boolean {
  return (
    (entry.image !== null || entry.localization !== null)
    && entry.receipt !== null
    && !entry.receipt.failure
    && !entry.receipt.chargeUncertain
  );
}

/**
 * Atomically inspects, reconciles, and optionally advances failed durable visual journal
 * operations for a player-funded auto-recoverable repair job.
 *
 * Serializes against late provider `finish()` writes by locking each operation row `FOR UPDATE`
 * in deterministic ID order and re-reading attempts inside the transaction before reconciling
 * only still-unresolved attempts. Completed operations are never counted against retry budget
 * and remain reusable at zero cost.
 */
export async function preparePlayerVisualJobRetry(
  db: DrizzleDB,
  input: {
    jobId: string;
    gameId: string;
    owner: string;
    conservativeCostMicrousd: number;
    maxFailedGenerations: number;
    advanceGeneration: boolean;
    /** Optional job update executed atomically in the same transaction when eligible. */
    requeueStep?: string;
  },
): Promise<PreparePlayerVisualJobRetryResult> {
  return db.transaction(async (tx) => {
    const [jobRow] = await tx
      .select({ id: schema.visualRepairJobs.id })
      .from(schema.visualRepairJobs)
      .where(
        and(
          eq(schema.visualRepairJobs.id, input.jobId),
          eq(schema.visualRepairJobs.owner, input.owner),
        ),
      )
      .for("update");
    if (!jobRow) {
      return {
        owned: false,
        eligible: false,
        nonRetryable: false,
        hasUnresolvedCurrentAttempt: false,
        failedGenerationCount: 0,
        advancedOperationIds: [],
      };
    }

    const opPrefix = `media:${input.jobId}`;
    const jobOps = await loadPayloads(
      tx
        .select()
        .from(operations)
        .where(
          and(
            eq(operations.gameId, input.gameId),
            or(
              eq(operations.repairJobId, input.jobId),
              eq(operations.operationKey, opPrefix),
              like(operations.operationKey, `${opPrefix}:%`),
            ),
          ),
        )
        .orderBy(asc(operations.id))
        .for("update"),
    );

    const opIds = jobOps.map((op) => op.id);
    const allAttempts =
      opIds.length > 0
        ? await loadPayloads(
            tx
              .select()
              .from(attempts)
              .where(inArray(attempts.operationId, opIds))
              .orderBy(asc(attempts.createdAt), asc(attempts.id)),
          )
        : [];

    const attemptsByOp = new Map<string, Attempt[]>();
    for (const entry of allAttempts) {
      const bucket = attemptsByOp.get(entry.operationId);
      if (bucket) bucket.push(entry);
      else attemptsByOp.set(entry.operationId, [entry]);
    }

    let nonRetryable = false;
    let hasUnresolvedCurrentAttempt = false;
    let failedGenerationCount = 0;
    const unresolvedToReconcile: Attempt[] = [];
    const opsNeedingAdvance: Operation[] = [];

    for (const op of jobOps) {
      const opAttempts = attemptsByOp.get(op.id) ?? [];
      if (opAttempts.length === 0) continue;

      const byGen = new Map<number, Attempt[]>();
      for (const entry of opAttempts) {
        const genList = byGen.get(entry.generation);
        if (genList) genList.push(entry);
        else byGen.set(entry.generation, [entry]);
      }

      for (const [gen, genAttempts] of byGen) {
        const completed = genAttempts.some(isCompletedVisualAttempt);
        if (!completed) {
          failedGenerationCount += 1;
        }
        if (gen === op.generation) {
          if (completed) continue;
          const unresolvedInGen = genAttempts.filter(unresolved);
          if (unresolvedInGen.length > 0) {
            hasUnresolvedCurrentAttempt = true;
            unresolvedToReconcile.push(...unresolvedInGen);
          }
          if (genAttempts.some((entry) => isNonRetryableVisualReceipt(entry.receipt))) {
            nonRetryable = true;
          }
          opsNeedingAdvance.push(op);
        }
      }
    }

    const eligible = !nonRetryable && failedGenerationCount < input.maxFailedGenerations;
    const advancedOperationIds: string[] = [];

    if (eligible && input.advanceGeneration) {
      const reconciledAt = new Date().toISOString();
      for (const entry of unresolvedToReconcile) {
        const costMicrousd = entry.costMicrousd ?? input.conservativeCostMicrousd;
        await tx
          .update(attempts)
          .set({
            costMicrousd,
            reconciliation: {
              operatorId: "system:player-upgrade-auto-retry",
              note: "Auto-reconciled interrupted player upgrade attempt before bounded retry",
              at: reconciledAt,
            },
          })
          .where(eq(attempts.id, entry.id));
        if (input.gameId) {
          await recordVisualOperationEvent(tx, input.gameId, `${entry.id}:reconciled`, {
            operationId: entry.operationId,
            sceneId: jobOps.find((op) => op.id === entry.operationId)?.sceneId ?? null,
            kind: "reconciliation",
            outcome: "success",
            message: `system:player-upgrade-auto-retry: Auto-reconciled interrupted attempt (${costMicrousd} micro-USD)`,
          });
        }
      }

      for (const op of opsNeedingAdvance) {
        await tx
          .update(operations)
          .set({ generation: op.generation + 1 })
          .where(and(eq(operations.id, op.id), eq(operations.generation, op.generation)));
        advancedOperationIds.push(op.id);
      }

      if (input.requeueStep) {
        await tx
          .update(schema.visualRepairJobs)
          .set({
            status: "queued",
            step: input.requeueStep,
            failure: null,
            owner: null,
            leaseUntil: null,
          })
          .where(
            and(
              eq(schema.visualRepairJobs.id, input.jobId),
              eq(schema.visualRepairJobs.owner, input.owner),
            ),
          );
      }
    }

    return {
      owned: true,
      eligible,
      nonRetryable,
      hasUnresolvedCurrentAttempt,
      failedGenerationCount,
      advancedOperationIds,
    };
  });
}

/** Records externally established accounting; it does not assert a missing request was free. */
export async function reconcileVisualAttempt(db: DrizzleDB, input: {
  attemptId: string; operatorId: string; note: string; costMicrousd: number;
}): Promise<void> {
  if (!input.operatorId.trim() || !input.note.trim() || !Number.isSafeInteger(input.costMicrousd) || input.costMicrousd < 0) throw new Error("Visual reconciliation requires an operator, evidence and a nonnegative cost");
  await db.transaction(async (tx) => {
    const [entry] = await loadPayloads(tx.select().from(attempts).where(eq(attempts.id, input.attemptId)));
    if (!entry) throw new Error("Visual attempt not found");
    // Lock order matches begin/finish/retry so concurrent completion cannot be overwritten.
    await loadPayloads(tx.select().from(operations).where(eq(operations.id, entry.operationId)).for("update"));
    const [current] = await loadPayloads(tx.select().from(attempts).where(eq(attempts.id, entry.id)));
    if (!current || current.reconciliation) throw new Error("Visual attempt already reconciled");
    const [operation] = await loadPayloads(tx.select().from(operations).where(eq(operations.id, entry.operationId)));
    if (!current.receipt && current.generation === operation?.generation && operation.repairJobId) {
      const [running] = await tx.select({ id: schema.visualRepairJobs.id }).from(schema.visualRepairJobs)
        .where(and(eq(schema.visualRepairJobs.id, operation.repairJobId), sql`${schema.visualRepairJobs.status} IN ('rendering','verifying') AND ${schema.visualRepairJobs.leaseUntil}::timestamptz > now()`));
      if (running) throw new Error("Provider request is still in progress. Wait for its receipt before reconciliation.");
    }
    if (operation?.gameId) await recordVisualOperationEvent(tx, operation.gameId, `${entry.id}:reconciled`, { operationId: operation.id, kind: "reconciliation", outcome: "success", message: `${input.operatorId}: ${input.note}; confirmed cost ${input.costMicrousd} micro-USD` });
    await tx.update(attempts).set({ costMicrousd: input.costMicrousd, reconciliation: {
      operatorId: input.operatorId, note: input.note, at: new Date().toISOString(),
    } }).where(eq(attempts.id, entry.id));
    if (operation?.repairJobId) {
      const rollup = await rollupVisualRepairJobCost(tx, operation.repairJobId);
      const [repairJob] = await tx
        .select({ id: schema.visualRepairJobs.id, status: schema.visualRepairJobs.status })
        .from(schema.visualRepairJobs)
        .where(eq(schema.visualRepairJobs.id, operation.repairJobId));
      if (repairJob && !["queued", "rendering", "verifying"].includes(repairJob.status)) {
        const [remainingUncertain] = await tx
          .select({ id: attempts.id })
          .from(attempts)
          .innerJoin(operations, eq(attempts.operationId, operations.id))
          .where(
            and(
              eq(operations.repairJobId, operation.repairJobId),
              sql`${attempts.reconciliation} IS NULL AND (${attempts.receipt} IS NULL OR ${attempts.receipt}->>'chargeUncertain' = 'true')`,
            ),
          )
          .limit(1);
        if (!remainingUncertain) {
          const activeHold = await findActiveCreditHoldForTarget(tx, "visual_scene", operation.repairJobId);
          if (activeHold?.state === "uncertain") {
            await settleActiveCreditHoldForTarget(tx, {
              operationKind: "visual_scene",
              targetId: operation.repairJobId,
              providerCostMicrousd: rollup.costMicrousd,
              pricingSource: "visual-attempt-reconciliation",
            });
          }
        }
      }
    }
  });
}

export async function readVisualRenderAccounting(db: DrizzleDB, gameId: string, options: {offset?:number;limit?:number;withoutScene?:boolean} = {}) {
  const { image: _image, ...receiptColumns } = getTableColumns(attempts);
  let query = db.select({ attempt: receiptColumns, operation: operations,
    running: sql<boolean>`COALESCE(${schema.visualRepairJobs.status} IN ('rendering','verifying') AND ${schema.visualRepairJobs.leaseUntil}::timestamptz > now(), false)`,
  }).from(attempts).innerJoin(operations, eq(attempts.operationId, operations.id))
    .leftJoin(schema.visualRepairJobs, eq(schema.visualRepairJobs.id, operations.repairJobId)).where(and(eq(operations.gameId, gameId),options.withoutScene ? sql`${operations.sceneId} IS NULL` : undefined)).$dynamic();
  if (options.limit !== undefined) query = query.orderBy(sql`${attempts.createdAt} DESC`,sql`${attempts.id} DESC`).limit(options.limit).offset(options.offset ?? 0);
  const rows = await query;
  const summaries = rows.map(({ attempt, operation, running }) => {
    const status = visualAttemptStatus(attempt,operation.generation,running);
    return { ...attempt, status, operationKey: operation.operationKey, sceneId: operation.sceneId, repairJobId: operation.repairJobId, request: operation.request, inputHash: operation.inputHash };
  });
  return {
    knownCostMicrousd: summaries.reduce((sum, attempt) => sum + (attempt.costMicrousd ?? 0), 0),
    unpricedAttempts: summaries.filter(attempt => attempt.costMicrousd === null).length,
    pendingAttempts: summaries.filter(attempt => attempt.status === "pending").length,
    uncertainAttempts: summaries.filter(attempt => attempt.status === "needs_reconciliation").length,
    attempts: summaries,
  };
}

/** Scene evidence pages never select provider inputs, native usage, localization or image bytes. */
export async function readVisualSceneAttempts(db:DrizzleDB,gameId:string,sceneId:string,offset:number,limit:number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("Invalid scene attempt page");
  const running=visualAttemptRunning(),scope=visualSceneOperationScope(gameId,sceneId);
  type ReceiptMetadata=Pick<VisualImageReceipt,"provider"|"model"|"requestId"|"status"|"elapsedMs"|"chargeUncertain"> & {failure?:Pick<NonNullable<VisualImageReceipt["failure"]>,"kind"|"message">};
  const page = await db.select({id:attempts.id,generation:attempts.generation,provider:attempts.provider,model:attempts.model,costMicrousd:attempts.costMicrousd,
      createdAt:attempts.createdAt,finishedAt:attempts.finishedAt,reconciliation:attempts.reconciliation,imageHash:attempts.imageHash,
      receipt:sql<ReceiptMetadata|null>`CASE WHEN ${attempts.receipt} IS NULL THEN NULL ELSE jsonb_strip_nulls(jsonb_build_object(
        'provider', ${attempts.receipt}->'provider', 'model', ${attempts.receipt}->'model', 'requestId', ${attempts.receipt}->'requestId',
        'status', ${attempts.receipt}->'status', 'elapsedMs', ${attempts.receipt}->'elapsedMs', 'chargeUncertain', ${attempts.receipt}->'chargeUncertain',
        'failure', CASE WHEN ${attempts.receipt}->'failure' IS NOT NULL THEN jsonb_build_object('kind', ${attempts.receipt}->'failure'->'kind', 'message', ${attempts.receipt}->'failure'->'message') END)) END`,
      operationKey:operations.operationKey,sceneId:operations.sceneId,repairJobId:operations.repairJobId,operationGeneration:operations.generation,running,
    }).from(attempts).innerJoin(operations,eq(attempts.operationId,operations.id))
      .where(scope).orderBy(desc(attempts.createdAt),desc(attempts.id)).limit(limit+1).offset(offset);
  return {attempts:page.slice(0,limit).map(({operationGeneration,running,...attempt})=>({...attempt,status:visualAttemptStatus(attempt,operationGeneration,running)})),
    nextOffset:page.length > limit ? offset+limit : null};
}


/** Image and identity references are hashed into the same durable request boundary. */
export async function localizeDurableVisualScene(db: DrizzleDB, input: Parameters<typeof runDurableLocalization>[1] & { gameId: string }) {
  if (input.allowMissing) return runDurableLocalization(db, input);
  await input.onStep?.("verifying:heads");
  const geometry = await runDurableLocalization(db, input);
  if (!input.references.length) return { ...geometry, verifiedParticipantIds: [] };
  await input.onStep?.("verifying:identities");
  const matched = await runDurableLocalization(db, { ...input, operationKey: `${input.operationKey}:identities`, reuseOperationKey: input.reuseOperationKey ? `${input.reuseOperationKey}:identities` : undefined, candidateAnchors: geometry.anchors });
  return { ...matched, verifiedParticipantIds: matched.anchors.map(anchor => anchor.playerId) };
}

async function runDurableLocalization(db: DrizzleDB, input: {
  gameId: string | null; userId?: string; operationKey: string; scene: Uint8Array; sceneId?: string;
  references: readonly import("./visual-scene-localization.js").VisualReferenceImage[];
  apiKey?: string; signal?: AbortSignal;
  beforeDispatch?: VisualBoundaryGuard; repairJobId?: string; reuseOperationKey?: string;
  onStep?: (step: string) => Promise<void>;
  transformation?: "werewolf";
  allowMissing?: boolean;
  candidateAnchors?: readonly import("@influence/engine/visual-mode").VisualPlayerAnchor[];
}) {
  // Keep the remaining stages' durable request hashes stable across removal of the cast precheck.
  const inputHash = hash(stableJson({ task: VISUAL_LOCALIZATION_VERSION, ...(input.transformation && { transformation: input.transformation }), allowMissing: input.allowMissing === true, compositionOnly: false, ...(input.candidateAnchors && { candidates: input.candidateAnchors }), scene: hash(input.scene),
    references: input.references.map((reference) => ({ image: hash(reference.image), players: reference.players })),
  }));
  const operation = await reserveVisualOperation(db, input.gameId, input.operationKey, inputHash, input.userId, {
    task: VISUAL_LOCALIZATION_VERSION, ...(input.transformation && { transformation: input.transformation }), model: VISUAL_LOCALIZATION_MODEL, compositionOnly: false,
    sceneHash: hash(input.scene), candidates: input.candidateAnchors ?? null,
    references: input.references.map((reference) => ({ imageHash: hash(reference.image), players: reference.players })),
  }, input.sceneId, input.repairJobId);
  const prior = await loadPayloads(db.select().from(attempts).where(and(eq(attempts.operationId, operation.id), eq(attempts.generation, operation.generation))));
  const reused = await reusableVisualAttempt(db, input.gameId, input.reuseOperationKey, inputHash);
  if (reused?.localization && reused.receipt) return reused.localization;
  const completed = prior.find((entry) => entry.localization !== null && entry.receipt !== null);
  if (completed?.localization) return completed.localization;
  if (prior.length) throw new VisualRenderRecoveryRequired(operation.id, "Scene localization needs recovery before another paid request");
  const { localizeVisualScene } = await import("./visual-scene-localization.js");
  const safetyIdentifier = input.gameId
    ? gameSafetyIdentifier(input.gameId)
    : input.userId
      ? await resolveUserProviderSafetyId(db, input.userId)
      : undefined;
  return localizeVisualScene({ ...input, safetyIdentifier, journal: visualImageJournal(db, operation, input.beforeDispatch) });
}

/** Draft references are owned by the authenticated account, before a game exists. */
export async function renderOwnedVisualReference(db: DrizzleDB, input: {
  userId: string; requestId: string; request: VisualImageRequest; fallback?: Partial<VisualFallbackConfig>; signal?: AbortSignal; beforeDispatch?: VisualBoundaryGuard; onRemoval?: () => Promise<void>; waitForBackground?: boolean;
}) {
  const savedRequest = { ...input.request, ...visualImageSettings(input.request), references: input.request.references.map(hash) };
  const inputHash = hash(stableJson(savedRequest));
  const { operation, reservationId, dispatchRequest } = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${input.userId}))`);
    const [existing] = await loadPayloads(tx.select().from(operations).where(and(eq(operations.userId, input.userId), eq(operations.operationKey, `full-body:${input.requestId}`))));
    const adoptedUnpinned = existing ? adoptedUnpinnedImageRequest(existing, input.request) : null;
    const operation = existing ?? await reserveVisualOperation(tx, null, `full-body:${input.requestId}`, inputHash, input.userId, savedRequest);
    const originalHash = hash(stableJson({ prompt: input.request.prompt, width: input.request.width, height: input.request.height, references: input.request.references.map(hash) }));
    if(operation.inputHash !== inputHash && !adoptedUnpinned && !(operation.request === null && operation.inputHash === originalHash)) throw new Error('Visual operation input changed');
    const reservationId = await ownedImageReservationId(tx, operation);
    await reserveInference(tx,{id:reservationId,userId:input.userId,category:'image',inputHash:operation.inputHash,visualOperationId:operation.id});
    return { operation, reservationId, dispatchRequest: adoptedUnpinned ?? input.request };
  });
  const prior = await loadPayloads(db.select().from(attempts).where(and(eq(attempts.operationId, operation.id), eq(attempts.generation, operation.generation))));
  const completed = prior.find((entry) => entry.image !== null && entry.receipt !== null && !entry.receipt.failure && !entry.receipt.chargeUncertain);
  if (completed?.image) {
    await db.transaction(tx=>settleInference(tx,reservationId,input.userId,'succeeded'));
    return { operationId: operation.id, image: await prepareTransparentCharacterImage(db, completed.image, input.signal, input.onRemoval, input.waitForBackground) };
  }
  if (prior.length) throw new VisualRenderRecoveryRequired(operation.id, "Reference generation needs operator reconciliation before another paid request");
  try {
    const safetyIdentifier = await resolveUserProviderSafetyId(db, input.userId);
    const result = await withImageExecution(db,input.userId,reservationId,input.signal,signal=>generateVisualImage(dispatchRequest, visualImageJournal(db, operation, input.beforeDispatch, input.fallback), signal, true, input.fallback, safetyIdentifier));
    await db.transaction(tx=>settleInference(tx,reservationId,input.userId,'succeeded'));
    return { operationId: operation.id, image: await prepareTransparentCharacterImage(db, result.image, input.signal, input.onRemoval, input.waitForBackground) };
  } catch(error) {
    const entries=await loadPayloads(db.select().from(attempts).where(and(eq(attempts.operationId,operation.id),eq(attempts.generation,operation.generation))));
    // A returned, paid image consumes its allowance even when it fails the
    // output contract. Candidate acceptance still requires a failure-free receipt.
    const succeeded=entries.some(a=>a.imageHash && a.receipt && !a.receipt.chargeUncertain &&
      (!a.receipt.failure || (a.receipt.status !== null && a.receipt.status >= 200 && a.receipt.status < 300)));
    const uncertain=entries.some(a=>!a.receipt || a.receipt.chargeUncertain);
    await db.transaction(tx=>settleInference(tx,reservationId,input.userId,succeeded?'succeeded':uncertain?'uncertain':'failed'));
    throw error;
  }
}

/** Best-effort shared asset generation, with a durable two-dispatch ceiling. */
export async function renderVisualAssetBestEffort(db: DrizzleDB, input: Parameters<Hydrated<typeof renderDurableVisualImage>>[1]) {
  const operation = await reserveVisualRender(db, input.gameId, input.operationKey, input.request, input.sceneId);
  const prior = await loadPayloads(db.select().from(attempts).where(eq(attempts.operationId, operation.id)));
  const completed = prior.find((entry) => entry.image !== null && entry.receipt !== null && !entry.receipt.failure && !entry.receipt.chargeUncertain);
  if (completed?.image && completed.receipt) return { image: input.request.background === "transparent" ? await prepareTransparentCharacterImage(db, completed.image, input.signal) : completed.image, receipt: completed.receipt };
  const budgetAttempts = prior.filter((entry) => entry.generation >= operation.budgetStartGeneration);
  if (
    prior.some(unresolved)
    || budgetAttempts.length >= 2
    || budgetAttempts.some((entry) => isNonRetryableVisualReceipt(entry.receipt))
  ) return null;
  try {
    if (budgetAttempts.some((entry) => entry.generation === operation.generation)) await retryVisualRender(db, operation.id, operation.generation);
    return await renderDurableVisualImage(db, { ...input, allowFallback: budgetAttempts.length === 0 });
  } catch (error) {
    await recordVisualOperationEvent(db, input.gameId, `${operation.id}:${operation.generation}:asset-failure`, { operationId: operation.id, kind: "failure", outcome: "failed", message: "Asset generation failed" }, visualFailureEvidence(error, "internal"));
    const after = await loadPayloads(db.select().from(attempts).where(eq(attempts.operationId, operation.id)));
    const afterBudget = after.filter((entry) => entry.generation >= operation.budgetStartGeneration);
    if (
      afterBudget.length === 1
      && !after.some(unresolved)
      && !afterBudget.some((entry) => isNonRetryableVisualReceipt(entry.receipt))
    ) {
      await retryVisualRender(db, operation.id, operation.generation);
      try { return await renderDurableVisualImage(db, { ...input, allowFallback: false }); }
      catch (repairError) { await recordVisualOperationEvent(db, input.gameId, `${operation.id}:${operation.generation}:asset-repair-failure`, { operationId: operation.id, kind: "failure", outcome: "failed", message: "Asset repair failed; use portrait or room description" }, visualFailureEvidence(repairError, "internal")); }
    }
    return null;
  }
}

/** A single-character head observation; existing accepted/uncertain attempts retain their retry authority across model changes. */
export async function localizeOwnedVisualReference(db: DrizzleDB, input: { userId: string; requestId: string; scene: Uint8Array; apiKey?: string }) {
  return runDurableLocalization(db, { ...input, gameId: null, operationKey: `portrait-head:${VISUAL_LOCALIZATION_VERSION}:${input.requestId}`,
    references: [{ image: input.scene, players: [{ id: "character", name: "Character" }] }],
  });
}

/** Reuse only exact-input successful evidence; do not duplicate its cost or receipt. */
async function reusableVisualAttempt(db: DrizzleDB, gameId: string | null, key: string | undefined, inputHash: string): Promise<Attempt | null> {
  if (!gameId || !key) return null;
  const visited = new Set<string>();
  while (key && !visited.has(key)) {
    visited.add(key);
    const [operation] = await loadPayloads(db.select().from(operations).where(and(eq(operations.gameId, gameId), eq(operations.operationKey, key))));
    if (operation && operation.inputHash !== inputHash) return null;
    const rows = operation ? await loadPayloads(db.select().from(attempts).where(and(eq(attempts.operationId, operation.id), eq(attempts.generation, operation.generation)))) : [];
    if (rows.length) return rows.find(a => a.receipt && !a.receipt.failure && !a.receipt.chargeUncertain && !a.reconciliation && (a.image || a.localization)) ?? null;
    // Continued jobs may themselves have reused a saved step. Follow their immutable source chain.
    const [job]: Hydrated<typeof schema.visualRepairJobs.$inferSelect>[] = await loadPayloads(db.select().from(schema.visualRepairJobs).where(and(eq(schema.visualRepairJobs.gameId, gameId), sql`${key} LIKE 'media:' || ${schema.visualRepairJobs.id} || ':%'`)));
    key = job?.reusePrefix ? job.reusePrefix + key.slice(`media:${job.id}`.length) : undefined;
  }
  return null;
}

/** Championship preparation is event-authorized; it never consumes an owner's edit allowance. */
export async function renderChampionshipVisualReference(db: DrizzleDB, input: {
  preparationId: string; kind: "body" | "avatar"; request: VisualImageRequest; beforeDispatch: VisualBoundaryGuard;
}) {
  await input.beforeDispatch();
  const [art] = await db.select().from(schema.championshipArtwork).where(eq(schema.championshipArtwork.id, input.preparationId));
  if (!art) throw new Error("Championship preparation missing");
  const operationKey = `championship-art:${art.id}:${input.kind}`;
  const [existing] = await loadPayloads(db.select().from(operations).where(and(eq(operations.userId, art.ownerId), eq(operations.operationKey, operationKey))));
  let request = input.request;
  const needsTransparency = input.request.background === "transparent";
  if (existing) {
    const saved = existing.request;
    const historical = historicalImageRequest(existing, input.request);
    // Retry the accepted request, even after a prompt/template deployment. References must still match the frozen assets.
    if (!saved || typeof saved.prompt !== "string" || typeof saved.width !== "number" || typeof saved.height !== "number"
      || (!historical && (!["create", "edit"].includes(String(saved.operation)) || !["opaque", "transparent"].includes(String(saved.background))))
      || hash(stableJson(saved)) !== existing.inputHash || stableJson(saved.references) !== stableJson(request.references.map(hash))) {
      throw new Error("Championship image request evidence does not match its frozen references");
    }
    const savedModel = savedVisualImageModel(saved);
    request = historical ?? {
      prompt: saved.prompt,
      width: saved.width,
      height: saved.height,
      operation: saved.operation as VisualImageRequest["operation"],
      background: saved.background as VisualImageRequest["background"],
      ...(savedModel ? { imageModel: savedModel } : {}),
      references: request.references,
    };
  }
  const savedRequest = { ...request, ...visualImageSettings(request), references: request.references.map(hash) };
  const inputHash = hash(stableJson(savedRequest));
  let operation = existing ?? await reserveVisualOperation(db, null, operationKey, inputHash, art.ownerId, savedRequest);
  const prior = await loadPayloads(db.select().from(attempts).where(eq(attempts.operationId, operation.id)));
  const completed = prior.find(entry => entry.image !== null && entry.receipt !== null && !entry.receipt.failure && !entry.receipt.chargeUncertain);
  if (completed?.image) return needsTransparency ? prepareTransparentCharacterImage(db, completed.image) : completed.image;
  if (prior.some(unresolved)) throw new VisualRenderRecoveryRequired(operation.id, "Artwork provider outcome is uncertain; retain the attempt for operator reconciliation");
  if (prior.some(entry => entry.generation === operation.generation)) operation = await retryVisualRender(db, operation.id, operation.generation);
  const safetyIdentifier = await resolveUserProviderSafetyId(db, art.ownerId);
  const result = await generateVisualImage(request, visualImageJournal(db, operation, input.beforeDispatch), undefined, true, undefined, safetyIdentifier);
  return needsTransparency ? prepareTransparentCharacterImage(db, result.image) : Buffer.from(result.image);
}

/** Owner-authorized retry of a confirmed failure. Uncertain provider outcomes remain fenced. */
export async function retryOwnedVisualReference(db:VisualRetryDB,userId:string,requestId:string) {
  const [operation]=await loadPayloads(db.select().from(operations).where(and(eq(operations.userId,userId),eq(operations.operationKey,`full-body:${requestId}`))));
  if(!operation)return;
  const prior=await loadPayloads(db.select().from(attempts).where(and(eq(attempts.operationId,operation.id),eq(attempts.generation,operation.generation))));
  if(prior.some(entry=>entry.image && entry.receipt && !entry.receipt.failure && !entry.receipt.chargeUncertain))return;
  if(prior.length)await retryVisualRender(db,operation.id,operation.generation);
  else {
    const reservationId = await ownedImageReservationId(db, operation);
    const [reservation]=await db.select().from(schema.inferenceReservations).where(and(eq(schema.inferenceReservations.userId,userId),eq(schema.inferenceReservations.id,reservationId)));
    if(reservation?.state==='failed') await db.update(operations).set({generation:operation.generation+1}).where(and(eq(operations.id,operation.id),eq(operations.generation,operation.generation)));
    else if(reservation && (reservation.executionReleasedAt || reservation.state==='uncertain')) throw new VisualRenderRecoveryRequired(operation.id,'The previous request has an unknown outcome.');
  }

}
