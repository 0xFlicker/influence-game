import { createHmac, timingSafeEqual } from "node:crypto";
import sharp from "sharp";
import type { DrizzleDB } from "../../db";
import { storeImage, type StoredPayload } from "../payload-storage";
import { assertCompetitionOperator } from "./access";
import { PuzzlerError } from "./journal";
import { renderMomentSnapshotPng } from "./author-presentation";
import { readFrozenSource } from "./scene-source";

export const MAX_PRESENTATION_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

interface AttachmentPayload {
  ownerId: string;
  mimeType: string;
  width: number;
  height: number;
  ref: StoredPayload<Buffer>;
}

function attachmentSigningSecret(): string {
  return process.env.PUZZLER_ATTACHMENT_SECRET
    || process.env.CLERK_SECRET_KEY
    || process.env.DATABASE_URL
    || "house-local-puzzler-attachment-secret";
}

function signAttachment(payloadJson: string): string {
  return createHmac("sha256", attachmentSigningSecret()).update(payloadJson).digest("base64url");
}

export interface UploadedPresentationAttachment {
  token: string;
  mimeType: string;
  width: number;
  height: number;
  byteLength: number;
}

/**
 * Validates an uploaded operator markup or reference image, persists its bytes in
 * private object storage (`storeImage`), and returns an owner-scoped signed token
 * that can be referenced when starting a presentation-edit Codex session.
 */
export async function uploadPresentationAttachment(
  db: DrizzleDB,
  ownerId: string,
  bytes: Uint8Array,
  declaredMimeType?: string,
): Promise<UploadedPresentationAttachment> {
  await assertCompetitionOperator(db, ownerId);
  if (bytes.byteLength === 0) throw new PuzzlerError("Attachment image is empty.", 400);
  if (bytes.byteLength > MAX_PRESENTATION_ATTACHMENT_BYTES) {
    throw new PuzzlerError("Attachment image exceeds the 8 MB limit.", 400);
  }
  let meta: sharp.Metadata;
  try {
    meta = await sharp(bytes).metadata();
  } catch {
    throw new PuzzlerError("Upload a valid PNG, JPEG, or WebP image.", 400);
  }
  const detectedMime = meta.format === "png"
    ? "image/png"
    : meta.format === "jpeg"
      ? "image/jpeg"
      : meta.format === "webp"
        ? "image/webp"
        : null;
  if (!detectedMime || !ALLOWED_MIMES.has(detectedMime)) {
    throw new PuzzlerError("Only PNG, JPEG, and WebP images are supported.", 400);
  }
  if (declaredMimeType && declaredMimeType !== detectedMime && !ALLOWED_MIMES.has(declaredMimeType)) {
    throw new PuzzlerError("Unsupported attachment media type.", 400);
  }
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width < 16 || height < 16 || width > 4096 || height > 4096) {
    throw new PuzzlerError("Attachment image dimensions must be between 16x16 and 4096x4096.", 400);
  }
  const ref = await storeImage(Buffer.from(bytes), detectedMime);
  const payload: AttachmentPayload = { ownerId, mimeType: detectedMime, width, height, ref };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signAttachment(encoded);
  return {
    token: `${encoded}.${sig}`,
    mimeType: detectedMime,
    width,
    height,
    byteLength: bytes.byteLength,
  };
}

export function verifyPresentationAttachmentToken(ownerId: string, token: string): {
  ref: StoredPayload<Buffer>;
  mimeType: string;
  width: number;
  height: number;
} {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) {
    throw new PuzzlerError("Invalid presentation attachment token.", 400);
  }
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = signAttachment(encoded);
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new PuzzlerError("Invalid presentation attachment signature.", 400);
  }
  let parsed: AttachmentPayload;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as AttachmentPayload;
  } catch {
    throw new PuzzlerError("Corrupted presentation attachment token.", 400);
  }
  if (parsed.ownerId !== ownerId || !parsed.ref?.key || !ALLOWED_MIMES.has(parsed.mimeType)) {
    throw new PuzzlerError("Attachment does not belong to this operator.", 403);
  }
  return {
    ref: parsed.ref,
    mimeType: parsed.mimeType,
    width: parsed.width,
    height: parsed.height,
  };
}

const snapshotCache = new Map<string, { png: Buffer; at: number }>();
const MAX_SNAPSHOT_CACHE = 48;

export async function readMomentSnapshotPng(
  db: DrizzleDB,
  ownerId: string,
  params: {
    gameId: string;
    revision: string;
    momentId: string;
    audience: "combined" | "public";
    width?: number;
    height?: number;
  },
): Promise<Buffer | null> {
  await assertCompetitionOperator(db, ownerId);
  const width = Math.min(1920, Math.max(320, Math.round(params.width ?? 1280)));
  const height = Math.min(1080, Math.max(240, Math.round(params.height ?? 720)));
  const source = await readFrozenSource(db, params.gameId, { kind: params.audience }, params.revision);
  const cacheKey = `${source.sourceDigest}:${params.momentId}:${width}x${height}`;
  const cached = snapshotCache.get(cacheKey);
  if (cached) return cached.png;
  const png = await renderMomentSnapshotPng(db, source, params.momentId, width, height);
  if (!png) return null;
  if (snapshotCache.size >= MAX_SNAPSHOT_CACHE) {
    const oldest = snapshotCache.keys().next().value;
    if (oldest) snapshotCache.delete(oldest);
  }
  snapshotCache.set(cacheKey, { png, at: Date.now() });
  return png;
}
