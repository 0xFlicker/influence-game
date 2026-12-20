import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import sharp from "sharp";
import type { CompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import type { CompetitionMediaAsset } from "@influence/engine/competitions/manifest";
import { byteDigest } from "@influence/engine/competitions/package-integrity";
import { schema, type DrizzleDB } from "../../../db";
import { type Hydrated, loadPayloads, storeFields, storePayload, type StoredPayload } from "../../payload-storage";
import { assertCompetitionOperator } from "../../puzzler/access";
import { PuzzlerError } from "../../puzzler/journal";
import { versionSource } from "../../puzzler/presenters";
import { resolveUserProviderSafetyId } from "../../provider-safety-id";
import { stableJson } from "../../stable-hash";
import { generateVisualImage, savedVisualImageModel, visualImageSettings, type VisualImageRequest } from "../../visual-image-provider";
import { visualImageJournal, VisualRenderRecoveryRequired } from "../../visual-render-journal";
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
const MAX_ROOM_PREEMPTION_GENERATIONS = 2;

type VisualRenderAttemptRow = Hydrated<typeof schema.visualRenderAttempts.$inferSelect>;

function isCompletedRoomAttempt(entry: Pick<VisualRenderAttemptRow, "image" | "receipt">): boolean {
  return entry.image !== null && entry.receipt !== null && !entry.receipt.failure && !entry.receipt.chargeUncertain;
}

function isInterruptedRoomAttempt(
  entry: Pick<VisualRenderAttemptRow, "image" | "localization" | "receipt" | "reconciliation">,
): boolean {
  if (entry.image !== null || entry.localization !== null || entry.reconciliation !== null) {
    return false;
  }
  // Worker crashed/preempted after journal.begin() committed before journal.finish() ran.
  if (entry.receipt === null) {
    return true;
  }
  // Graceful shutdown / in-flight abort recorded when the caller's AbortSignal fired.
  if (entry.receipt.aborted === true) {
    return true;
  }
  return Boolean(
    entry.receipt.chargeUncertain
      && !entry.receipt.moderationBlocked
      && entry.receipt.failure?.name === "AbortError",
  );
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
    design.communication.flatMap(phase => phase.windows.map(window => window.kind)),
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
    signal?: AbortSignal;
  },
): Promise<StoredRoomAsset | null> {
  const imageModel = process.env.GEMINI_API_KEY?.trim()
    ? undefined
    : process.env.OPENAI_API_KEY?.trim()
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
  let allAttempts = operation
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
  const completed = allAttempts.find(isCompletedRoomAttempt);

  let bytes: Buffer;

  if (completed?.image && completed.receipt && operation) {
    bytes = Buffer.from(completed.image);
  } else {
    input.signal?.throwIfAborted();
    if (input.canDispatch && !input.canDispatch()) {
      return null;
    }
    if (!operation) {
      await db.insert(schema.visualRenderOperations).values(
        await storeFields(
          {
            id: randomUUID(),
            gameId: null,
            userId: input.ownerId,
            operationKey: input.operationKey,
            inputHash,
            request: savedRequest,
          },
          { request: "json-gzip" },
        ),
      ).onConflictDoNothing();
      [operation] = await loadPayloads(
        db.select().from(schema.visualRenderOperations).where(
          and(
            eq(schema.visualRenderOperations.userId, input.ownerId),
            eq(schema.visualRenderOperations.operationKey, input.operationKey),
          ),
        ),
      );
      if (!operation) throw new Error("Visual render operation could not be reserved for Puzzler room");
      allAttempts = await loadPayloads(
        db
          .select()
          .from(schema.visualRenderAttempts)
          .where(eq(schema.visualRenderAttempts.operationId, operation.id))
          .orderBy(
            desc(schema.visualRenderAttempts.generation),
            desc(schema.visualRenderAttempts.createdAt),
            desc(schema.visualRenderAttempts.id),
          ),
      );
    }

    let recoveredBytes: Buffer | null = null;
    if (allAttempts.length > 0) {
      const targetOperationId = operation.id;
      const recovery = await db.transaction(async (tx) => {
        const [locked] = await loadPayloads(
          tx
            .select()
            .from(schema.visualRenderOperations)
            .where(eq(schema.visualRenderOperations.id, targetOperationId))
            .for("update"),
        );
        if (!locked) {
          throw new Error("Visual render operation disappeared before preemption recovery");
        }
        // Re-check attempts under the operation row lock so a late completion is reclaimed
        // instead of advancing generation or issuing a duplicate paid dispatch.
        const lockedAttempts = await loadPayloads(
          tx
            .select()
            .from(schema.visualRenderAttempts)
            .where(eq(schema.visualRenderAttempts.operationId, locked.id))
            .orderBy(
              desc(schema.visualRenderAttempts.generation),
              desc(schema.visualRenderAttempts.createdAt),
              desc(schema.visualRenderAttempts.id),
            ),
        );
        const lockedCompleted = lockedAttempts.find(isCompletedRoomAttempt);
        if (lockedCompleted?.image && lockedCompleted.receipt) {
          return { operation: locked, recoveredBytes: Buffer.from(lockedCompleted.image) };
        }
        const lockedCurrent = lockedAttempts.filter(entry => entry.generation === locked.generation);
        if (lockedCurrent.length === 0) {
          return { operation: locked, recoveredBytes: null };
        }
        input.signal?.throwIfAborted();
        const hasInterruptedAttempt = lockedCurrent.some(isInterruptedRoomAttempt);
        const hasReconciliation = lockedCurrent.some(entry => entry.reconciliation !== null);
        if (
          input.allowPreemptionRecovery
          && hasInterruptedAttempt
          && !hasReconciliation
          && locked.generation < MAX_ROOM_PREEMPTION_GENERATIONS
        ) {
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
          return { operation: advanced, recoveredBytes: null };
        }
        throw new VisualRenderRecoveryRequired(
          locked.id,
          hasInterruptedAttempt
            ? "Visual room preemption recovery limit exhausted; retain attempt for reconciliation"
            : "Visual room rendering needs recovery before another paid request",
        );
      });
      operation = recovery.operation;
      recoveredBytes = recovery.recoveredBytes;
    }

    if (recoveredBytes) {
      bytes = recoveredBytes;
    } else {
      input.signal?.throwIfAborted();
      const savedModel = savedVisualImageModel(operation.request);
      const dispatchRequest: VisualImageRequest = savedModel
        ? { ...request, imageModel: savedModel }
        : request;
      const beforeDispatch = input.signal
        ? async () => {
            input.signal?.throwIfAborted();
          }
        : undefined;
      const safetyIdentifier = await resolveUserProviderSafetyId(db, input.ownerId);
      const result = await generateVisualImage(
        dispatchRequest,
        visualImageJournal(db, operation, beforeDispatch),
        input.signal,
        true,
        undefined,
        safetyIdentifier,
      );
      bytes = Buffer.from(result.image);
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
    repositoryRoot: string;
    backgroundId: CompetitionBackgroundId;
    design: CompetitionDesign;
    remainingBudgetUsd?: number;
    signal?: AbortSignal;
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
        signal: input.signal,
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
