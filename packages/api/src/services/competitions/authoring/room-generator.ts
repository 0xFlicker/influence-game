import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, isNull, sql } from "drizzle-orm";
import sharp from "sharp";
import { isGeminiAuthConfigured, isOpenAIAuthConfigured } from "@influence/engine/aws-oidc-auth";
import type { CompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import type { CompetitionMediaAsset } from "@influence/engine/competitions/manifest";
import { byteDigest } from "@influence/engine/competitions/package-integrity";
import {
  resolveVisualFallbackConfig,
  resolveVisualImageModelId,
  visualImageModelProvider,
} from "@influence/engine/visual-mode";
import { schema, type DrizzleDB } from "../../../db";
import { checkInferenceDispatch } from "../../inference-allowances";
import { type Hydrated, loadPayloads, storeFields, storePayload, type StoredPayload } from "../../payload-storage";
import { assertCompetitionOperator } from "../../puzzler/access";
import { PuzzlerError } from "../../puzzler/journal";
import { versionSource } from "../../puzzler/presenters";
import { resolveUserProviderSafetyId } from "../../provider-safety-id";
import { stableJson } from "../../stable-hash";
import {
  generateVisualImage,
  savedVisualImageModel,
  visualImageSettings,
  visualPrimaryProvider,
  type VisualImageJournal,
  type VisualImageRequest,
} from "../../visual-image-provider";
import {
  isNonRetryableVisualReceipt,
  isVisualFallbackPermitted,
  visualImageJournal,
  VisualRenderRecoveryRequired,
} from "../../visual-render-journal";
import { visualReceiptCostMicrousd } from "../../visual-pricing";
import { competitionRepositoryRoot } from "../portable-jobs";
import { readCompetitionBackground, resolveCompetitionBackground } from "./background";
import type { CompetitionDesign } from "./types";

export interface PlannedRoomSpec {
  id: "main_arena" | "side_lounge" | "whisper_alcove";
  label: string;
  purpose: string;
  fileName: string;
  kind: "main" | "group" | "whisper";
}

export interface StoredRoomAsset {
  asset: CompetitionMediaAsset;
  label: string;
  purpose: string;
  bytesRef: StoredPayload<Buffer>;
}

export interface RoomGenerationOutcome {
  rooms: StoredRoomAsset[];
  calls: number;
  estimatedCostUsd: number;
  unpricedCalls: number;
  model: string;
  failures: string[];
}

const ROOM_WIDTH = 1536;
const ROOM_HEIGHT = 864;
/** Total cumulative paid provider dispatches permitted per room operation across all generations and fallbacks. */
const MAX_ROOM_PROVIDER_ATTEMPTS = 2;

export class RoomBuildLeaseLostError extends Error {
  constructor(readonly buildId: string, message = "Competition build lease is no longer active for room generation") {
    super(message);
    this.name = "RoomBuildLeaseLostError";
  }
}

export interface RoomGeneratorTestHooks {
  beforeRequestStore?: () => Promise<void>;
  beforeReserveTransaction?: () => Promise<void>;
  afterLockAcquired?: () => Promise<void>;
  beforeReserveCommit?: () => Promise<void>;
  afterReserveCommit?: () => Promise<void>;
  beforePostCommitLeaseCheck?: () => Promise<void>;
}

type VisualRenderOperationRow = Hydrated<typeof schema.visualRenderOperations.$inferSelect>;
type VisualRenderAttemptRow = Hydrated<typeof schema.visualRenderAttempts.$inferSelect>;
type RawVisualRenderAttemptRow = typeof schema.visualRenderAttempts.$inferSelect;

class ReclaimedCompletedRoomError extends Error {
  constructor(
    readonly operation: VisualRenderOperationRow,
    readonly image: Buffer,
  ) {
    super("Reclaimed completed room image under reservation lock");
    this.name = "ReclaimedCompletedRoomError";
  }
}

function isCompletedRoomAttempt(
  entry: Pick<VisualRenderAttemptRow | RawVisualRenderAttemptRow, "image" | "receipt">,
): boolean {
  return entry.image !== null && entry.receipt !== null && !entry.receipt.failure && !entry.receipt.chargeUncertain;
}

function isInterruptedRoomAttempt(
  entry: Pick<VisualRenderAttemptRow | RawVisualRenderAttemptRow, "image" | "localization" | "receipt" | "reconciliation">,
): boolean {
  if (entry.image !== null || entry.localization !== null || entry.reconciliation !== null) {
    return false;
  }
  // Worker crashed/preempted after journal.begin() committed before journal.finish() ran.
  if (entry.receipt === null) {
    return true;
  }
  // Never treat definitive non-retryable HTTP 4xx (excluding 429) or moderation blocks as preemption.
  if (isNonRetryableVisualReceipt(entry.receipt)) {
    return false;
  }
  // Require explicit caller cancellation evidence recorded by visual-image-provider.ts when signal.aborted fired.
  return entry.receipt.aborted === true;
}

/**
 * Derive bounded custom rooms from the frozen CompetitionDesign:
 * 1 main arena room + up to 2 distinct side-chat/whisper rooms when communication policies call for them.
 */
export function planBuildRooms(design: Pick<CompetitionDesign, "communication">): PlannedRoomSpec[] {
  const rooms: PlannedRoomSpec[] = [{
    id: "main_arena",
    label: "Main Arena",
    purpose: "rules briefing, main gameplay board, lobby discussion, and final results",
    fileName: "main-arena.png",
    kind: "main",
  }];
  const windowKinds = new Set(
    design.communication.flatMap(phase => "windows" in phase ? phase.windows.map(window => window.kind) : ["group", "whisper"]),
  );
  if (windowKinds.has("group")) {
    rooms.push({
      id: "side_lounge",
      label: "Side Lounge",
      purpose: "small-group strategy and alliance conversations",
      fileName: "side-lounge.png",
      kind: "group",
    });
  }
  if (windowKinds.has("whisper")) {
    rooms.push({
      id: "whisper_alcove",
      label: "Whisper Alcove",
      purpose: "private one-on-one whisper conversations",
      fileName: "whisper-alcove.png",
      kind: "whisper",
    });
  }
  return rooms;
}

export function buildRoomPrompt(
  design: Pick<CompetitionDesign, "title" | "rules" | "interfaceNotes">,
  room: PlannedRoomSpec,
  referenceLabel: string,
): string {
  const rulesSummary = design.rules.slice(0, 4).map(rule => rule.text).join(" ").slice(0, 400);
  const spaceDirective = room.kind === "main"
    ? "Grand central game arena tailored to this competition, featuring a dramatic architectural centerpiece table/stage and themed decor inspired by the game rules."
    : room.kind === "group"
      ? "Intimate side strategy salon adjacent to the main arena, featuring warm conversational seating, architectural alcoves, and subtle thematic motifs from the competition."
      : "Quiet shadowed whisper alcove tucked off the main hall, atmospheric sconce lighting, stone or paneled archways, designed for private side conversations.";
  return [
    `Redecorate and adapt the architectural style, lighting palette, and atmosphere of the reference House room (${referenceLabel}) for the strategic competition "${design.title}".`,
    `Room space: ${room.label} (${room.purpose}). ${spaceDirective}`,
    `Competition theme cues: ${rulesSummary}`,
    "Requirements: empty wide room, zero people, zero characters, no silhouettes, no text, no UI overlays, no floating numbers, grounded perspective floor suitable for standing contestants, matching The House elevated architectural aesthetic, 16:9 composition.",
  ].join(" ");
}

const sha256Hex = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

function mimeFromSharpFormat(format?: string): "image/png" | "image/jpeg" | "image/webp" {
  if (format === "jpeg" || format === "jpg") return "image/jpeg";
  if (format === "webp") return "image/webp";
  return "image/png";
}

function extensionFromMime(mimeType: "image/png" | "image/jpeg" | "image/webp"): string {
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  return "png";
}

interface OperationAttemptTotals {
  calls: number;
  costMicrousd: number;
  unpricedCalls: number;
  model: string | null;
}

/**
 * Summarize every dispatched attempt recorded in the visual render journal for an operation,
 * including attempts that failed during provider execution or post-dispatch processing.
 */
async function readOperationAttemptTotals(
  db: DrizzleDB,
  ownerId: string,
  operationKey: string,
): Promise<OperationAttemptTotals> {
  const [operation] = await db
    .select({ id: schema.visualRenderOperations.id })
    .from(schema.visualRenderOperations)
    .where(
      and(
        eq(schema.visualRenderOperations.userId, ownerId),
        eq(schema.visualRenderOperations.operationKey, operationKey),
      ),
    );
  if (!operation) {
    return { calls: 0, costMicrousd: 0, unpricedCalls: 0, model: null };
  }
  const rows = await db
    .select({
      model: schema.visualRenderAttempts.model,
      costMicrousd: schema.visualRenderAttempts.costMicrousd,
      receipt: schema.visualRenderAttempts.receipt,
    })
    .from(schema.visualRenderAttempts)
    .where(eq(schema.visualRenderAttempts.operationId, operation.id))
    .orderBy(asc(schema.visualRenderAttempts.createdAt), asc(schema.visualRenderAttempts.id));

  let costMicrousd = 0;
  let unpricedCalls = 0;
  let model: string | null = null;
  for (const row of rows) {
    model = row.model;
    const attemptCost = row.costMicrousd ?? (row.receipt ? visualReceiptCostMicrousd(row.receipt) : null);
    if (attemptCost === null) {
      unpricedCalls++;
    } else {
      costMicrousd += attemptCost;
    }
  }
  return { calls: rows.length, costMicrousd, unpricedCalls, model };
}

async function generateOneJournaledRoom(
  db: DrizzleDB,
  input: {
    ownerId: string;
    operationKey: string;
    room: PlannedRoomSpec;
    prompt: string;
    referenceBytes: Uint8Array;
    metadata?: Record<string, unknown>;
    canDispatch?: () => boolean;
    allowPreemptionRecovery?: boolean;
    buildLease?: { buildId: string; ownerEpoch: string };
    signal?: AbortSignal;
    hooksForTests?: RoomGeneratorTestHooks;
  },
): Promise<StoredRoomAsset | null> {
  const imageModel = isGeminiAuthConfigured()
    ? undefined
    : isOpenAIAuthConfigured()
      ? ("openai:gpt-image-2.6" as const)
      : undefined;
  const request: VisualImageRequest = {
    operation: "edit",
    background: "opaque",
    prompt: input.prompt,
    width: ROOM_WIDTH,
    height: ROOM_HEIGHT,
    references: [input.referenceBytes],
    ...(imageModel ? { imageModel } : {}),
  };
  const settings = visualImageSettings(request);
  const savedRequest = {
    ...request,
    ...settings,
    references: request.references.map(sha256Hex),
    ...(input.metadata ?? {}),
  };
  const inputHash = sha256Hex(stableJson(savedRequest));

  // Check for an already-completed journaled room asset across all generations BEFORE enforcing
  // any soft budget gate or inserting a new operation row, so preemption recovery always reclaims paid work.
  let [operation] = await loadPayloads(
    db.select().from(schema.visualRenderOperations).where(
      and(
        eq(schema.visualRenderOperations.userId, input.ownerId),
        eq(schema.visualRenderOperations.operationKey, input.operationKey),
      ),
    ),
  );
  const initialAttempts = operation
    ? await loadPayloads(
        db
          .select()
          .from(schema.visualRenderAttempts)
          .where(eq(schema.visualRenderAttempts.operationId, operation.id))
          .orderBy(
            desc(schema.visualRenderAttempts.generation),
            desc(schema.visualRenderAttempts.createdAt),
            desc(schema.visualRenderAttempts.id),
          ),
      )
    : [];
  const completed = initialAttempts.find(isCompletedRoomAttempt);

  let bytes: Buffer;

  if (completed?.image && completed.receipt && operation) {
    bytes = Buffer.from(completed.image);
  } else {
    input.signal?.throwIfAborted();
    if (input.canDispatch && !input.canDispatch()) {
      return null;
    }

    // Prepare asynchronous inputs before opening the atomic dispatch reservation transaction.
    // Pre-dispatch cancellation here commits zero DB rows (no blank operations, no generation bump).
    const safetyIdentifier = await resolveUserProviderSafetyId(db, input.ownerId);
    let storedOperationValues: typeof schema.visualRenderOperations.$inferInsert | null = null;
    if (!operation) {
      await input.hooksForTests?.beforeRequestStore?.();
      input.signal?.throwIfAborted();
      storedOperationValues = await storeFields(
        {
          id: randomUUID(),
          gameId: null,
          userId: input.ownerId,
          operationKey: input.operationKey,
          inputHash,
          request: savedRequest,
        },
        { request: "json-gzip" },
      );
      input.signal?.throwIfAborted();
    }

    const savedModel = operation ? savedVisualImageModel(operation.request) : undefined;
    const existingPrimaryProvider = operation ? visualPrimaryProvider(operation.request) : null;
    const currentGenInitial = operation
      ? initialAttempts.filter(entry => entry.generation === operation!.generation)
      : [];
    const primaryInitial = existingPrimaryProvider
      ? currentGenInitial.find(entry => entry.provider === existingPrimaryProvider)
      : undefined;
    const primaryModelForFallback = savedModel
      ?? (existingPrimaryProvider === "openai"
        ? "openai:gpt-image-2.6"
        : resolveVisualImageModelId(operation?.request?.imageModel));
    const resolvedInitialFallback = resolveVisualFallbackConfig({ visualImageModel: primaryModelForFallback });
    const resumeFallbackOnly = Boolean(
      input.allowPreemptionRecovery
      && operation
      && initialAttempts.length === 1
      && currentGenInitial.length === 1
      && primaryInitial?.receipt
      && primaryInitial.receipt.aborted !== true
      && !currentGenInitial.some(entry => entry.reconciliation !== null)
      && resolvedInitialFallback.model !== "none"
      && isVisualFallbackPermitted(primaryInitial.receipt, resolvedInitialFallback),
    );
    const dispatchRequest: VisualImageRequest = resumeFallbackOnly && resolvedInitialFallback.model !== "none"
      ? { ...request, imageModel: resolvedInitialFallback.model }
      : savedModel
        ? { ...request, imageModel: savedModel }
        : request;
    const allowFallback = !resumeFallbackOnly;

    let reservedOperation: VisualRenderOperationRow | null = operation ?? null;
    const releaseUndispatchedReservation = async (reservation: {
      attemptId: string;
      operationId: string;
      createdOperation: boolean;
      priorGeneration: number | null;
      reservedGeneration: number;
    }) => {
      await db.transaction(async (tx) => {
        const [lockedOp] = await tx
          .select({ id: schema.visualRenderOperations.id, generation: schema.visualRenderOperations.generation })
          .from(schema.visualRenderOperations)
          .where(eq(schema.visualRenderOperations.id, reservation.operationId))
          .for("update");
        if (!lockedOp) return;
        const deleted = await tx
          .delete(schema.visualRenderAttempts)
          .where(
            and(
              eq(schema.visualRenderAttempts.id, reservation.attemptId),
              isNull(schema.visualRenderAttempts.receipt),
              isNull(schema.visualRenderAttempts.finishedAt),
            ),
          )
          .returning({ id: schema.visualRenderAttempts.id });
        if (deleted.length === 0) return;

        if (reservation.priorGeneration !== null && lockedOp.generation === reservation.reservedGeneration) {
          const remainingOnReservedGen = await tx
            .select({ id: schema.visualRenderAttempts.id })
            .from(schema.visualRenderAttempts)
            .where(
              and(
                eq(schema.visualRenderAttempts.operationId, reservation.operationId),
                eq(schema.visualRenderAttempts.generation, reservation.reservedGeneration),
              ),
            )
            .limit(1);
          if (remainingOnReservedGen.length === 0) {
            await tx
              .update(schema.visualRenderOperations)
              .set({ generation: reservation.priorGeneration })
              .where(
                and(
                  eq(schema.visualRenderOperations.id, reservation.operationId),
                  eq(schema.visualRenderOperations.generation, reservation.reservedGeneration),
                ),
              );
          }
        } else if (reservation.createdOperation) {
          const remainingAny = await tx
            .select({ id: schema.visualRenderAttempts.id })
            .from(schema.visualRenderAttempts)
            .where(eq(schema.visualRenderAttempts.operationId, reservation.operationId))
            .limit(1);
          if (remainingAny.length === 0) {
            await tx
              .delete(schema.visualRenderOperations)
              .where(eq(schema.visualRenderOperations.id, reservation.operationId));
          }
        }
      });
    };

    const roomJournal: VisualImageJournal = {
      async begin(beginInput) {
        await input.hooksForTests?.beforeReserveTransaction?.();
        input.signal?.throwIfAborted();

        const reservation = await db.transaction(async (tx) => {
          // 1. Fast pre-check of build lease & eligible stage without holding a lock across S3 reads.
          if (input.buildLease) {
            const [eligibleBuild] = await tx
              .select({ id: schema.competitionBuilds.id })
              .from(schema.competitionBuilds)
              .where(
                and(
                  eq(schema.competitionBuilds.id, input.buildLease.buildId),
                  eq(schema.competitionBuilds.ownerEpoch, input.buildLease.ownerEpoch),
                  eq(schema.competitionBuilds.stage, "authoring"),
                  gt(schema.competitionBuilds.leaseExpiresAt, sql`clock_timestamp()`),
                ),
              );
            if (!eligibleBuild) {
              throw new RoomBuildLeaseLostError(input.buildLease.buildId);
            }
          }

          await checkInferenceDispatch(tx, input.ownerId);

          // 2. Create the operation (if absent) and acquire its row lock atomically inside the
          //    same transaction as attempt reservation so pre-dispatch aborts roll back cleanly.
          let createdOperation = false;
          if (storedOperationValues) {
            const inserted = await tx
              .insert(schema.visualRenderOperations)
              .values(storedOperationValues)
              .onConflictDoNothing()
              .returning({ id: schema.visualRenderOperations.id });
            createdOperation = inserted.length > 0;
          }
          const [locked] = await loadPayloads(
            tx
              .select()
              .from(schema.visualRenderOperations)
              .where(
                and(
                  eq(schema.visualRenderOperations.userId, input.ownerId),
                  eq(schema.visualRenderOperations.operationKey, input.operationKey),
                ),
              )
              .for("update"),
          );
          if (!locked) {
            throw new Error("Visual render operation could not be reserved for Puzzler room");
          }

          await input.hooksForTests?.afterLockAcquired?.();
          input.signal?.throwIfAborted();

          // 3. Re-check ALL attempts across ALL generations under the operation lock without
          //    downloading attempt image bytes unless an accepted completed image exists.
          const lockedAttempts = await tx
            .select()
            .from(schema.visualRenderAttempts)
            .where(eq(schema.visualRenderAttempts.operationId, locked.id))
            .orderBy(
              desc(schema.visualRenderAttempts.generation),
              desc(schema.visualRenderAttempts.createdAt),
              desc(schema.visualRenderAttempts.id),
            );
          const lockedCompletedRef = lockedAttempts.find(isCompletedRoomAttempt);
          if (lockedCompletedRef) {
            const [hydratedCompleted] = await loadPayloads([lockedCompletedRef]);
            if (hydratedCompleted?.image && hydratedCompleted.receipt) {
              throw new ReclaimedCompletedRoomError(locked, Buffer.from(hydratedCompleted.image));
            }
          }

          // 4. Enforce the cumulative provider-dispatch ceiling across all generations AND fallbacks.
          if (lockedAttempts.length >= MAX_ROOM_PROVIDER_ATTEMPTS) {
            const hasInterrupted = lockedAttempts.some(isInterruptedRoomAttempt);
            throw new VisualRenderRecoveryRequired(
              locked.id,
              hasInterrupted
                ? "Visual room preemption recovery limit exhausted; retain attempt for reconciliation"
                : "Visual room provider dispatch ceiling reached; retain attempts for reconciliation",
            );
          }

          const primaryProvider = visualPrimaryProvider(locked.request);
          const isFallback = beginInput.provider !== primaryProvider;
          let activeOperation = locked;
          let priorGeneration: number | null = null;
          let currentGenAttempts = lockedAttempts.filter(entry => entry.generation === locked.generation);

          // 5. If the current generation has a prior attempt and we are starting a primary attempt,
          //    advance generation atomically ONLY for an eligible interrupted preemption attempt.
          if (!isFallback && currentGenAttempts.length > 0) {
            const hasInterruptedAttempt = currentGenAttempts.some(isInterruptedRoomAttempt);
            const hasReconciliation = currentGenAttempts.some(entry => entry.reconciliation !== null);
            if (input.allowPreemptionRecovery && hasInterruptedAttempt && !hasReconciliation) {
              const [advanced] = await loadPayloads(
                tx
                  .update(schema.visualRenderOperations)
                  .set({ generation: locked.generation + 1 })
                  .where(
                    and(
                      eq(schema.visualRenderOperations.id, locked.id),
                      eq(schema.visualRenderOperations.generation, locked.generation),
                    ),
                  )
                  .returning(),
              );
              if (!advanced) {
                throw new Error("Visual render operation generation changed during preemption recovery");
              }
              priorGeneration = locked.generation;
              activeOperation = advanced;
              currentGenAttempts = [];
            } else {
              throw new VisualRenderRecoveryRequired(
                locked.id,
                hasInterruptedAttempt
                  ? "Visual room preemption recovery limit exhausted; retain attempt for reconciliation"
                  : "Visual room rendering needs recovery before another paid request",
              );
            }
          }

          // 6. Validate provider/fallback rules using the shared journal fallback policy.
          const primary = currentGenAttempts.find(entry => entry.provider === primaryProvider);
          const primaryModel = savedVisualImageModel(activeOperation.request)
            ?? (primaryProvider === "openai"
              ? "openai:gpt-image-2.6"
              : resolveVisualImageModelId(activeOperation.request?.imageModel));
          const resolvedFallback = resolveVisualFallbackConfig({ visualImageModel: primaryModel });
          const allowedFallbackProvider = resolvedFallback.model === "none"
            ? "none"
            : visualImageModelProvider(resolvedFallback.model);
          if (
            currentGenAttempts.some(
              entry => entry.provider === beginInput.provider
                || ((entry.image !== null || entry.localization !== null) && !entry.receipt?.failure),
            )
            || (!isFallback && currentGenAttempts.length > 0)
            || (isFallback && (
              !primary?.receipt
              || primary.receipt.aborted === true
              || resolvedFallback.model === "none"
              || beginInput.provider !== allowedFallbackProvider
              || !isVisualFallbackPermitted(primary.receipt, resolvedFallback)
            ))
          ) {
            throw new VisualRenderRecoveryRequired(
              activeOperation.id,
              "Visual request already dispatched or fallback is not permitted",
            );
          }

          const attemptId = randomUUID();
          await tx.insert(schema.visualRenderAttempts).values({
            id: attemptId,
            operationId: activeOperation.id,
            generation: activeOperation.generation,
            ...beginInput,
          });

          // Final pre-commit guards: acquire FOR SHARE on the build row FIRST, then evaluate
          // wall-clock expiry via a separate clock_timestamp() query strictly AFTER the lock is held
          // so lock-wait delays on an unchanged row can never bypass expiry.
          await input.hooksForTests?.beforeReserveCommit?.();
          if (input.buildLease) {
            const [lockedBuild] = await tx
              .select({
                ownerEpoch: schema.competitionBuilds.ownerEpoch,
                stage: schema.competitionBuilds.stage,
                leaseExpiresAt: schema.competitionBuilds.leaseExpiresAt,
              })
              .from(schema.competitionBuilds)
              .where(eq(schema.competitionBuilds.id, input.buildLease.buildId))
              .for("share");
            if (
              !lockedBuild
              || lockedBuild.ownerEpoch !== input.buildLease.ownerEpoch
              || lockedBuild.stage !== "authoring"
              || !lockedBuild.leaseExpiresAt
            ) {
              throw new RoomBuildLeaseLostError(input.buildLease.buildId);
            }
            const [clockCheck] = await tx
              .select({
                stillValid: sql<boolean>`${lockedBuild.leaseExpiresAt.toISOString()}::timestamptz > clock_timestamp()`,
              })
              .from(schema.competitionBuilds)
              .where(eq(schema.competitionBuilds.id, input.buildLease.buildId));
            if (!clockCheck?.stillValid) {
              throw new RoomBuildLeaseLostError(input.buildLease.buildId);
            }
          }
          input.signal?.throwIfAborted();
          return {
            operation: activeOperation,
            attemptId,
            createdOperation,
            priorGeneration,
            reservedGeneration: activeOperation.generation,
          };
        });

        // Post-COMMIT, pre-dispatch guards: ANY cancellation, lease/stage loss, or query failure
        // before returning to fetch() MUST release the confirmed undispatched reservation.
        const reservationMeta = {
          attemptId: reservation.attemptId,
          operationId: reservation.operation.id,
          createdOperation: reservation.createdOperation,
          priorGeneration: reservation.priorGeneration,
          reservedGeneration: reservation.reservedGeneration,
        };
        try {
          await input.hooksForTests?.afterReserveCommit?.();
          input.signal?.throwIfAborted();
          if (input.buildLease) {
            await input.hooksForTests?.beforePostCommitLeaseCheck?.();
            const [postCommitLease] = await db
              .select({ id: schema.competitionBuilds.id })
              .from(schema.competitionBuilds)
              .where(
                and(
                  eq(schema.competitionBuilds.id, input.buildLease.buildId),
                  eq(schema.competitionBuilds.ownerEpoch, input.buildLease.ownerEpoch),
                  eq(schema.competitionBuilds.stage, "authoring"),
                  gt(schema.competitionBuilds.leaseExpiresAt, sql`clock_timestamp()`),
                ),
              );
            if (!postCommitLease) {
              throw new RoomBuildLeaseLostError(input.buildLease.buildId);
            }
            input.signal?.throwIfAborted();
          }
        } catch (error) {
          try {
            await releaseUndispatchedReservation(reservationMeta);
          } catch (cleanupError) {
            throw new AggregateError(
              [error, cleanupError],
              error instanceof Error ? error.message : String(error),
            );
          }
          throw error;
        }

        storedOperationValues = null;
        reservedOperation = reservation.operation;
      },
      async finish(receipt, image, localization) {
        if (!reservedOperation) {
          throw new Error("Visual render operation was not reserved before completion");
        }
        let enriched = receipt;
        if (image && !receipt.imageMeta) {
          try {
            const meta = await sharp(image).metadata();
            if (meta.width && meta.height) {
              enriched = {
                ...receipt,
                imageMeta: {
                  width: meta.width,
                  height: meta.height,
                  mimeType: mimeFromSharpFormat(meta.format),
                },
              };
            }
          } catch {
            // Retain receipt without imageMeta if metadata inspection fails on synthetic bytes.
          }
        }
        await visualImageJournal(db, reservedOperation).finish(enriched, image, localization);
      },
    };

    try {
      const result = await generateVisualImage(
        dispatchRequest,
        roomJournal,
        input.signal,
        allowFallback,
        undefined,
        safetyIdentifier,
      );
      if (!reservedOperation) {
        throw new Error("Visual render operation was not reserved for Puzzler room");
      }
      operation = reservedOperation;
      bytes = Buffer.from(result.image);
    } catch (error) {
      if (error instanceof ReclaimedCompletedRoomError) {
        operation = error.operation;
        bytes = error.image;
      } else {
        throw error;
      }
    }
  }

  const imageMeta = await sharp(bytes).metadata();
  const mimeType = mimeFromSharpFormat(imageMeta.format);
  const ext = extensionFromMime(mimeType);
  const width = imageMeta.width ?? ROOM_WIDTH;
  const height = imageMeta.height ?? ROOM_HEIGHT;
  const bytesRef = await storePayload<Buffer>(bytes, "binary");
  const asset: CompetitionMediaAsset = {
    id: input.room.id,
    role: "background",
    path: `assets/rooms/${input.room.id}.${ext}`,
    sha256: byteDigest(bytes),
    byteLength: bytes.byteLength,
    mimeType,
    width,
    height,
    audience: "all",
    provenance: {
      kind: "generated",
      jobId: operation.id,
      requestDigest: `sha256:${operation.inputHash}`,
    },
  };
  return { asset, label: input.room.label, purpose: input.room.purpose, bytesRef };
}

/**
 * Generate style-anchored custom House room backgrounds at build time,
 * tracked in visual-render-journal and respecting optional remaining build budget.
 */
export async function generateBuildRoomBackgrounds(
  db: DrizzleDB,
  input: {
    buildId: string;
    ownerId: string;
    ownerEpoch?: string;
    repositoryRoot: string;
    backgroundId: CompetitionBackgroundId;
    design: CompetitionDesign;
    remainingBudgetUsd?: number;
    signal?: AbortSignal;
    hooksForTests?: RoomGeneratorTestHooks;
  },
): Promise<RoomGenerationOutcome> {
  const selection = resolveCompetitionBackground(input.backgroundId);
  const stock = await readCompetitionBackground(input.repositoryRoot, input.backgroundId);
  const planned = planBuildRooms(input.design);
  const defaultModel = visualImageSettings({ operation: "edit", background: "opaque" }).model;
  const outcome: RoomGenerationOutcome = {
    rooms: [],
    calls: 0,
    estimatedCostUsd: 0,
    unpricedCalls: 0,
    model: defaultModel,
    failures: [],
  };

  const operationKeyFor = (roomId: PlannedRoomSpec["id"]) => `puzzler-room:${input.buildId}:${roomId}`;
  const totalsByRoom = new Map<string, OperationAttemptTotals>();
  const syncOutcomeTotals = () => {
    let calls = 0;
    let costMicrousd = 0;
    let unpricedCalls = 0;
    let latestModel = defaultModel;
    for (const totals of totalsByRoom.values()) {
      calls += totals.calls;
      costMicrousd += totals.costMicrousd;
      unpricedCalls += totals.unpricedCalls;
      if (totals.model) latestModel = totals.model;
    }
    outcome.calls = calls;
    outcome.estimatedCostUsd = costMicrousd / 1_000_000;
    outcome.unpricedCalls = unpricedCalls;
    outcome.model = latestModel;
  };
  const reconcileRoomTotals = async (roomId: PlannedRoomSpec["id"]) => {
    totalsByRoom.set(roomId, await readOperationAttemptTotals(db, input.ownerId, operationKeyFor(roomId)));
    syncOutcomeTotals();
  };

  // Reconcile any already-journaled attempts for this build (e.g. from a preempted attempt) before admitting new dispatches.
  for (const room of planned) {
    await reconcileRoomTotals(room.id);
  }

  for (const room of planned) {
    input.signal?.throwIfAborted();
    const prompt = buildRoomPrompt(input.design, room, selection.label);
    try {
      const generated = await generateOneJournaledRoom(db, {
        ownerId: input.ownerId,
        operationKey: operationKeyFor(room.id),
        room,
        prompt,
        referenceBytes: stock.bytes,
        metadata: { buildId: input.buildId, roomId: room.id, roomLabel: room.label },
        canDispatch: () => input.remainingBudgetUsd === undefined || outcome.estimatedCostUsd < input.remainingBudgetUsd,
        allowPreemptionRecovery: true,
        ...(input.ownerEpoch ? { buildLease: { buildId: input.buildId, ownerEpoch: input.ownerEpoch } } : {}),
        signal: input.signal,
        hooksForTests: input.hooksForTests,
      });
      input.signal?.throwIfAborted();
      if (generated === null) {
        outcome.failures.push(`Skipped ${room.id}: build budget reached`);
      } else {
        outcome.rooms.push(generated);
      }
    } catch (error) {
      if (input.signal?.aborted) {
        input.signal.throwIfAborted();
      }
      if (error instanceof RoomBuildLeaseLostError) {
        throw error;
      }
      outcome.failures.push(`${room.id}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (!input.signal?.aborted) {
        await reconcileRoomTotals(room.id);
      }
    }
  }
  input.signal?.throwIfAborted();
  return outcome;
}

/**
 * Operator action: regenerate custom room backgrounds for an installed competition version
 * without mutating its immutable manifest, rules, events, or qualification status.
 * Regenerated plates are persisted via visualRenderOperations/visualRenderAttempts and
 * served by readPuzzlerMedia() automatically.
 */
export async function regenerateVersionRooms(
  db: DrizzleDB,
  ownerId: string,
  versionDigest: string,
  options: { backgroundId?: CompetitionBackgroundId; signal?: AbortSignal } = {},
) {
  await assertCompetitionOperator(db, ownerId);
  const { pkg } = await versionSource(db, versionDigest);
  const backgroundId = options.backgroundId ?? pkg.catalog.backgroundId;
  const selection = resolveCompetitionBackground(backgroundId);
  const stock = await readCompetitionBackground(competitionRepositoryRoot, backgroundId);
  const planned = planBuildRooms(pkg.design);
  const regenerationId = randomBytes(6).toString("hex");
  const generatedRooms: Array<{
    id: string;
    label: string;
    purpose: string;
    sha256: string;
    byteLength: number;
    mimeType: CompetitionMediaAsset["mimeType"];
    width: number;
    height: number;
    provenance: CompetitionMediaAsset["provenance"];
  }> = [];
  let totalCostMicrousd = 0;
  let unpricedCalls = 0;
  const failures: string[] = [];

  for (const room of planned) {
    options.signal?.throwIfAborted();
    const operationKey = `puzzler-room-regen:${versionDigest}:${room.id}:${regenerationId}`;
    const prompt = buildRoomPrompt(pkg.design, room, selection.label);
    try {
      const result = await generateOneJournaledRoom(db, {
        ownerId,
        operationKey,
        room,
        prompt,
        referenceBytes: stock.bytes,
        metadata: { versionDigest, roomId: room.id, roomLabel: room.label, regenerationId },
        signal: options.signal,
      });
      options.signal?.throwIfAborted();
      if (!result) continue;
      const { asset } = result;
      generatedRooms.push({
        id: asset.id,
        label: room.label,
        purpose: room.purpose,
        sha256: asset.sha256,
        byteLength: asset.byteLength,
        mimeType: asset.mimeType,
        width: asset.width,
        height: asset.height,
        provenance: asset.provenance,
      });
    } catch (error) {
      if (options.signal?.aborted) {
        options.signal.throwIfAborted();
      }
      failures.push(`${room.id}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (!options.signal?.aborted) {
        const totals = await readOperationAttemptTotals(db, ownerId, operationKey);
        totalCostMicrousd += totals.costMicrousd;
        unpricedCalls += totals.unpricedCalls;
      }
    }
  }
  options.signal?.throwIfAborted();

  if (generatedRooms.length === 0) {
    throw new PuzzlerError(
      failures[0] ? `Room regeneration failed: ${failures[0]}` : "Room regeneration could not complete.",
      503,
    );
  }

  return {
    versionDigest,
    regenerationId,
    rooms: generatedRooms,
    estimatedCostUsd: totalCostMicrousd / 1_000_000,
    unpricedCalls,
    failures,
  };
}
