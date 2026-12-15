import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import type { CompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import type { CompetitionMediaAsset } from "@influence/engine/competitions/manifest";
import { byteDigest } from "@influence/engine/competitions/package-integrity";
import { schema, type DrizzleDB } from "../../../db";
import { loadPayloads, storeFields, storePayload, type StoredPayload } from "../../payload-storage";
import { assertCompetitionOperator } from "../../puzzler/access";
import { PuzzlerError } from "../../puzzler/journal";
import { versionSource } from "../../puzzler/presenters";
import { resolveUserProviderSafetyId } from "../../provider-safety-id";
import { stableJson } from "../../stable-hash";
import { generateVisualImage, visualImageSettings, type VisualImageRequest } from "../../visual-image-provider";
import { visualImageJournal } from "../../visual-render-journal";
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

async function generateOneJournaledRoom(
  db: DrizzleDB,
  input: {
    ownerId: string;
    operationKey: string;
    room: PlannedRoomSpec;
    prompt: string;
    referenceBytes: Uint8Array;
    metadata?: Record<string, unknown>;
    signal?: AbortSignal;
  },
): Promise<{ room: StoredRoomAsset; costMicrousd: number | null; model: string }> {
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

  const [operation] = await loadPayloads(
    db.select().from(schema.visualRenderOperations).where(
      and(
        eq(schema.visualRenderOperations.userId, input.ownerId),
        eq(schema.visualRenderOperations.operationKey, input.operationKey),
      ),
    ),
  );
  if (!operation) throw new Error("Visual render operation could not be reserved for Puzzler room");

  const prior = await loadPayloads(
    db.select().from(schema.visualRenderAttempts).where(
      and(
        eq(schema.visualRenderAttempts.operationId, operation.id),
        eq(schema.visualRenderAttempts.generation, operation.generation),
      ),
    ),
  );
  const completed = prior.find(
    entry => entry.image !== null && entry.receipt !== null && !entry.receipt.failure && !entry.receipt.chargeUncertain,
  );

  let bytes: Buffer;
  let costMicrousd: number | null;
  let model = settings.model;

  if (completed?.image && completed.receipt) {
    bytes = Buffer.from(completed.image);
    costMicrousd = completed.costMicrousd ?? visualReceiptCostMicrousd(completed.receipt);
    model = completed.model;
  } else {
    const safetyIdentifier = await resolveUserProviderSafetyId(db, input.ownerId);
    const result = await generateVisualImage(
      request,
      visualImageJournal(db, operation),
      input.signal,
      true,
      undefined,
      safetyIdentifier,
    );
    bytes = Buffer.from(result.image);
    costMicrousd = visualReceiptCostMicrousd(result.receipt);
    model = result.receipt.model;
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
  return {
    room: { asset, label: input.room.label, purpose: input.room.purpose, bytesRef },
    costMicrousd,
    model,
  };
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
  const outcome: RoomGenerationOutcome = {
    rooms: [],
    calls: 0,
    estimatedCostUsd: 0,
    unpricedCalls: 0,
    model: visualImageSettings({ operation: "edit", background: "opaque" }).model,
    failures: [],
  };

  for (const room of planned) {
    input.signal?.throwIfAborted();
    if (input.remainingBudgetUsd !== undefined && outcome.estimatedCostUsd >= input.remainingBudgetUsd) {
      outcome.failures.push(`Skipped ${room.id}: build budget reached`);
      break;
    }
    const prompt = buildRoomPrompt(input.design, room, selection.label);
    try {
      const generated = await generateOneJournaledRoom(db, {
        ownerId: input.ownerId,
        operationKey: `puzzler-room:${input.buildId}:${room.id}`,
        room,
        prompt,
        referenceBytes: stock.bytes,
        metadata: { buildId: input.buildId, roomId: room.id, roomLabel: room.label },
        signal: input.signal,
      });
      outcome.calls++;
      outcome.model = generated.model;
      if (generated.costMicrousd === null) {
        outcome.unpricedCalls++;
      } else {
        outcome.estimatedCostUsd += generated.costMicrousd / 1_000_000;
      }
      outcome.rooms.push(generated.room);
    } catch (error) {
      outcome.failures.push(`${room.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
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
  let totalCostUsd = 0;
  let unpricedCalls = 0;
  const failures: string[] = [];

  for (const room of planned) {
    options.signal?.throwIfAborted();
    const prompt = buildRoomPrompt(pkg.design, room, selection.label);
    try {
      const result = await generateOneJournaledRoom(db, {
        ownerId,
        operationKey: `puzzler-room-regen:${versionDigest}:${room.id}:${regenerationId}`,
        room,
        prompt,
        referenceBytes: stock.bytes,
        metadata: { versionDigest, roomId: room.id, roomLabel: room.label, regenerationId },
        signal: options.signal,
      });
      if (result.costMicrousd === null) unpricedCalls++;
      else totalCostUsd += result.costMicrousd / 1_000_000;
      const { asset } = result.room;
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
      failures.push(`${room.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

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
    estimatedCostUsd: totalCostUsd,
    unpricedCalls,
    failures,
  };
}
