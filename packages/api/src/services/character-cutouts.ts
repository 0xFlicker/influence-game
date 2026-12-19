import { createHash, randomBytes } from "node:crypto";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { and, asc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import sharp from "sharp";
import { schema, type DrizzleDB } from "../db/index.js";
import { objectStorageBucket, objectStorageClient, objectStorageProvider } from "../lib/object-storage-config.js";
import { decodePayloadReference, payloadHash, readPayload, storeImage, type StoredPayload } from "./payload-storage.js";
import { readVisualProfileImage } from "./visual-game-assets.js";
import { saveReadyCharacterArt } from "./character-art-save.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";

export const CUTOUT_RECIPE = "birefnet-general-58f621f0-rembg2.0.86-r1";
export const CUTOUT_MAX_BYTES = 32 * 1024 * 1024;
const jobs = schema.characterCutouts;
const demands = schema.characterCutoutDemands;

export function cutoutMode(env: Record<string, string | undefined> = process.env): "disabled" | "local" | "aws-batch" {
  if (env.INFLUENCE_DEPLOYMENT_ENVIRONMENT === "staging" || env.NODE_ENV === "staging") return "disabled";
  const mode = env.CHARACTER_CUTOUT_MODE ?? "disabled";
  if (mode === "disabled") return mode;
  if (mode !== "local" && mode !== "aws-batch") throw new Error("Invalid CHARACTER_CUTOUT_MODE");
  const url = new URL(env.CUTOUT_API_URL ?? "");
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("CUTOUT_API_URL must be an origin");
  if (mode === "aws-batch") {
    if (env.INFLUENCE_DEPLOYMENT_ENVIRONMENT !== "prod" || url.protocol !== "https:" || !env.CUTOUT_BATCH_QUEUE || !env.CUTOUT_BATCH_JOB_DEFINITION) throw new Error("AWS cutouts require production, HTTPS API origin, queue and job definition");
  } else if (env.INFLUENCE_DEPLOYMENT_ENVIRONMENT || env.NODE_ENV === "production" || url.protocol !== "http:" || !["localhost", "127.0.0.1", "host.docker.internal"].includes(url.hostname)) {
    throw new Error("Local cutouts require a localhost API");
  }
  return mode;
}


/** Store source bytes before publishing a durable job reference. */
export async function enqueueCutout(db: DrizzleDB, bytes: Buffer, privateSource = false) {
  if (bytes.length > CUTOUT_MAX_BYTES) throw new Error("Cutout source exceeds image upload limit");
  const metadata = await sharp(bytes, { limitInputPixels: 16_000_000 }).metadata();
  if (!metadata.width || !metadata.height || (metadata.pages ?? 1) !== 1) throw new Error("Invalid cutout source image");
  const rotated = metadata.orientation && metadata.orientation >= 5;
  const source = await storeImage(bytes);
  await db.insert(jobs).values({ id: crypto.randomUUID(), sourceHash: payloadHash(bytes), recipe: CUTOUT_RECIPE, source, privateSource,
    width: rotated ? metadata.height : metadata.width, height: rotated ? metadata.width : metadata.height,
  }).onConflictDoUpdate({ target: [jobs.sourceHash, jobs.recipe], set: { privateSource: sql`${jobs.privateSource} OR ${privateSource}` } });
  const [job] = await db.select().from(jobs).where(and(eq(jobs.sourceHash, source.sha256), eq(jobs.recipe, CUTOUT_RECIPE)));
  if (!job) throw new Error("Cutout enqueue lost its durable reference");
  if (job.status === "pending") {
    fireAndForgetAsyncJob("character_cutout_dispatch", job.id);
  }
  return job;
}

/** Shared, server-selected source boundary for inventory and durable preparation. */
export async function readCutoutSource(db: Pick<DrizzleDB, "select">, demand: { sourceKey: string; gameId: string | null; playerId: string }) {
  let bytes: Buffer;
  if (demand.sourceKey.startsWith("sha256:")) {
    const [source] = await db.select().from(schema.agentContentAssets).where(eq(schema.agentContentAssets.hash, demand.sourceKey.slice(7)));
    if (!source) throw new Error("Frozen content asset missing");
    bytes = await readPayload(source.bytes);
    if (payloadHash(bytes) !== demand.sourceKey.slice(7)) throw new Error("Frozen content asset hash mismatch");
  } else if (demand.gameId && demand.sourceKey.startsWith(`/api/games/${demand.gameId}/visual/artifacts/`)) {
    const id = demand.sourceKey.split("/").at(-1)!;
    const [source] = await db.select().from(schema.visualArtifacts).where(and(eq(schema.visualArtifacts.id, id), eq(schema.visualArtifacts.gameId, demand.gameId)));
    if (!source) throw new Error("Frozen visual artifact missing");
    bytes = await readPayload(source.image);
  } else {
    bytes = await readVisualProfileImage(demand.sourceKey, { name: demand.playerId, personaKey: "" });
  }
  return bytes;
}

export async function prepareCutoutDemands(db: DrizzleDB, ids?: string[]) {
  if (ids && !ids.length) return;
  const pending = await db.select().from(demands).where(and(eq(demands.recipe, CUTOUT_RECIPE), isNull(demands.cutoutId), isNull(demands.error), ids ? inArray(demands.id, ids) : undefined))
    .orderBy(sql`coalesce(${demands.preparationAttemptedAt}, ${demands.createdAt})`, asc(demands.id)).limit(ids ? ids.length : 16);
  for (const demand of pending) {
    try {
      await db.update(demands).set({ preparationAttemptedAt: sql`clock_timestamp()` }).where(eq(demands.id, demand.id));
      let hash = demand.sourceKey.startsWith("sha256:") ? demand.sourceKey.slice(7) : null;
      let privateSource = false;
      if (!hash && demand.gameId && demand.sourceKey.startsWith(`/api/games/${demand.gameId}/visual/artifacts/`)) {
        const [artifact] = await db.select({ image: schema.visualArtifacts.image }).from(schema.visualArtifacts)
          .where(and(eq(schema.visualArtifacts.gameId, demand.gameId), eq(schema.visualArtifacts.id, demand.sourceKey.split("/").at(-1)!)));
        hash = artifact?.image.sha256 ?? null;
        const [variant] = await db.select({ id: schema.visualCharacterVariants.id }).from(schema.visualCharacterVariants).where(and(
          eq(schema.visualCharacterVariants.gameId, demand.gameId), eq(schema.visualCharacterVariants.artifactId, demand.sourceKey.split("/").at(-1)!),
        )).limit(1);
        privateSource = Boolean(variant);
      }
      const [existing] = hash ? await db.select().from(jobs).where(and(eq(jobs.sourceHash, hash), eq(jobs.recipe, CUTOUT_RECIPE))) : [];
      // A finished job already owns verified bytes. Reuse it without downloading
      // its original or rerunning removal, even if source storage is unavailable.
      if (!existing && cutoutMode() === "disabled") continue;
      const job = existing ?? await enqueueCutout(db, await readCutoutSource(db, demand), privateSource);
      if (privateSource && !job.privateSource) await db.update(jobs).set({ privateSource: true }).where(eq(jobs.id, job.id));
      await db.update(demands).set({ cutoutId: job.id }).where(and(eq(demands.id, demand.id), isNull(demands.cutoutId), isNull(demands.error)));
      // A newly associated game may need its own private artifact even when
      // another demand already completed this source's cached inference.
      if (existing?.status === "ready") await db.update(jobs).set({ artSavedAt: null }).where(eq(jobs.id, job.id));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Source preparation failed";
      await db.update(demands).set({ error: message.slice(0, 1000) }).where(and(eq(demands.id, demand.id), isNull(demands.cutoutId), isNull(demands.error)));
      console.error("[character-cutouts] Source preparation failed", { demandId: demand.id, error });
    }
  }
  await savePendingCharacterArt(db);

}

/** The existing dispatcher retries finished-image saves separately from inference.
 * A failed public upload never consumes another generation attempt. */
export async function savePendingCharacterArt(db: DrizzleDB) {
  const pending = await db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.status, "ready"), isNull(jobs.artSavedAt))).orderBy(sql`coalesce(${jobs.artSaveAttemptedAt}, ${jobs.readyAt}, ${jobs.createdAt})`, asc(jobs.id)).limit(16);
  for (const job of pending) {
    try { await saveReadyCharacterArt(db, job.id); }
    catch (error) { console.error("[character-art] Finished image save pending retry", { jobId: job.id, error }); }
  }
}

export async function expireCutoutLeases(db: DrizzleDB, now = new Date(), ids?: string[]) {
  if (ids && !ids.length) return;
  await db.update(jobs).set({ status: sql`CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END`,
    tokenHash: null, leaseUntil: null, error: "Worker did not finish before its lease expired" })
    .where(and(inArray(jobs.status, ["submitted", "running"]), lt(jobs.leaseUntil, now), ids ? inArray(jobs.id, ids) : undefined));
}

/** Atomic fencing happens before SubmitJob, including its ambiguous network outcomes. */
export async function reserveCutout(db: DrizzleDB, id: string, now = new Date()) {
  const token = randomBytes(32).toString("hex");
  const [job] = await db.update(jobs).set({ status: "submitted", tokenHash: payloadHash(Buffer.from(token)),
    attempts: sql`${jobs.attempts} + 1`, leaseUntil: new Date(now.getTime() + 60 * 60_000), batchJobId: null, error: null })
    .where(and(eq(jobs.id, id), eq(jobs.status, "pending"), lt(jobs.attempts, 3))).returning();
  return job ? { job, token } : null;
}

export function cutoutTokenHash(token: string) { return createHash("sha256").update(token).digest("hex"); }
export async function claimCutout(db: DrizzleDB, id: string, token: string, recipe: string) {
  const [job] = await db.update(jobs).set({ status: "running", leaseUntil: new Date(Date.now() + 20 * 60_000) })
    .where(and(eq(jobs.id, id), eq(jobs.recipe, recipe), eq(jobs.status, "submitted"),
      eq(jobs.tokenHash, cutoutTokenHash(token)), sql`${jobs.leaseUntil} > now()`)).returning();
  return job;
}
export async function authorizedCutout(db: DrizzleDB, id: string, token: string) {
  const [job] = await db.select().from(jobs).where(and(eq(jobs.id, id), eq(jobs.status, "running"),
    eq(jobs.tokenHash, cutoutTokenHash(token)), sql`${jobs.leaseUntil} > now()`));
  return job;
}

export async function acceptCutout(db: DrizzleDB, id: string, token: string, bytes: Buffer) {
  const job = await authorizedCutout(db, id, token);
  if (!job) return false;
  if (bytes.length > CUTOUT_MAX_BYTES) throw new Error("Cutout exceeds image upload limit");
  const decoder = sharp(bytes, { limitInputPixels: 16_000_000 });
  const meta = await decoder.metadata();
  if (meta.format !== "png" || !meta.hasAlpha || meta.channels !== 4 || meta.width !== job.width || meta.height !== job.height || (meta.pages ?? 1) !== 1) throw new Error("Cutout must be RGBA PNG with source dimensions");
  const alpha = await decoder.extractChannel("alpha").raw().toBuffer();
  if (!alpha.some(value => value === 0) || !alpha.some(value => value >= 250)) throw new Error("Cutout must contain foreground and transparent background");
  const image = await storeImage(bytes);
  // Persist finished bytes before public publication. A storage outage after this
  // commit retries only saving these bytes, never the background-removal worker.
  const [finished] = await db.update(jobs).set({ image, status: "ready", readyAt: sql`clock_timestamp()`, artSavedAt: null,
    tokenHash: null, leaseUntil: null, error: null }).where(and(eq(jobs.id, id), eq(jobs.status, "running"),
    eq(jobs.tokenHash, cutoutTokenHash(token)), sql`${jobs.leaseUntil} > now()`)).returning({ id: jobs.id });
  if (!finished) return false;
  try { await saveReadyCharacterArt(db, id); }
  catch (error) {
    console.error("[character-art] Finished image retained; saving will retry", { jobId: id, error });
    fireAndForgetAsyncJob("character_cutout_dispatch", id, { delaySeconds: 15 });
  }
  return true;
}

export function usesDirectS3CutoutTransfer(): boolean {
  return cutoutMode() === "aws-batch" && objectStorageProvider() === "aws_s3";
}

export async function presignCutoutSourceUrl(source: StoredPayload): Promise<string> {
  const client = objectStorageClient("data");
  const bucket = objectStorageBucket("data");
  return getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: bucket, Key: source.key }),
    { expiresIn: 300 },
  );
}

export interface DirectCutoutDeclaration {
  sha256: string;
  byteLength: number;
  width: number;
  height: number;
  hasForeground: boolean;
  hasTransparentBackground: boolean;
}

export async function createDirectCutoutUploadTarget(
  db: DrizzleDB,
  id: string,
  token: string,
  declaration: DirectCutoutDeclaration,
) {
  const job = await authorizedCutout(db, id, token);
  if (!job) return null;
  if (!/^[a-f0-9]{64}$/.test(declaration.sha256)) {
    throw new Error("Invalid cutout SHA-256 digest");
  }
  if (!Number.isSafeInteger(declaration.byteLength) || declaration.byteLength <= 0 || declaration.byteLength > CUTOUT_MAX_BYTES) {
    throw new Error("Cutout exceeds image upload limit");
  }
  if (declaration.width !== job.width || declaration.height !== job.height) {
    throw new Error("Cutout must be RGBA PNG with source dimensions");
  }
  if (!declaration.hasForeground || !declaration.hasTransparentBackground) {
    throw new Error("Cutout must contain foreground and transparent background");
  }

  const key = `payloads/v1/binary/${declaration.sha256}`;
  const checksumBase64 = Buffer.from(declaration.sha256, "hex").toString("base64");
  const uploadUrl = await getSignedUrl(
    objectStorageClient("data"),
    new PutObjectCommand({
      Bucket: objectStorageBucket("data"),
      Key: key,
      ContentType: "image/png",
      ContentLength: declaration.byteLength,
      ChecksumSHA256: checksumBase64,
      IfNoneMatch: "*",
    }),
    { expiresIn: 300, unhoistableHeaders: new Set(["x-amz-checksum-sha256"]) },
  );
  return {
    key,
    uploadUrl,
    uploadHeaders: {
      "Content-Type": "image/png",
      "Content-Length": String(declaration.byteLength),
      "x-amz-checksum-sha256": checksumBase64,
      "If-None-Match": "*",
    },
  };
}

export interface DirectCutoutFinalizeOptions {
  s3Client?: {
    send(command: HeadObjectCommand): Promise<{
      ContentLength?: number;
      ContentType?: string;
      ChecksumSHA256?: string;
    }>;
  };
  bucket?: string;
}

export async function finalizeDirectCutoutUpload(
  db: DrizzleDB,
  id: string,
  token: string,
  declaration: DirectCutoutDeclaration,
  options: DirectCutoutFinalizeOptions = {},
): Promise<boolean> {
  const job = await authorizedCutout(db, id, token);
  if (!job) return false;
  if (!/^[a-f0-9]{64}$/.test(declaration.sha256)) {
    throw new Error("Invalid cutout SHA-256 digest");
  }
  if (!Number.isSafeInteger(declaration.byteLength) || declaration.byteLength <= 0 || declaration.byteLength > CUTOUT_MAX_BYTES) {
    throw new Error("Cutout exceeds image upload limit");
  }
  if (declaration.width !== job.width || declaration.height !== job.height) {
    throw new Error("Cutout must be RGBA PNG with source dimensions");
  }
  if (!declaration.hasForeground || !declaration.hasTransparentBackground) {
    throw new Error("Cutout must contain foreground and transparent background");
  }

  const key = `payloads/v1/binary/${declaration.sha256}`;
  const s3Client = options.s3Client ?? objectStorageClient("data");
  const bucket = options.bucket ?? objectStorageBucket("data");
  const head = await s3Client.send(
    new HeadObjectCommand({
      Bucket: bucket,
      Key: key,
      ChecksumMode: "ENABLED",
    }),
  );
  if (
    typeof head.ContentLength !== "number"
    || !Number.isSafeInteger(head.ContentLength)
    || head.ContentLength <= 0
    || head.ContentLength > CUTOUT_MAX_BYTES
  ) {
    throw new Error("Cutout exceeds image upload limit");
  }
  if (head.ContentLength !== declaration.byteLength) {
    throw new Error("Cutout S3 object length mismatch");
  }
  const contentType = head.ContentType?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "image/png" && contentType !== "application/octet-stream") {
    throw new Error("Cutout S3 object must be image/png or application/octet-stream");
  }
  if (head.ChecksumSHA256) {
    const actualSha256 = Buffer.from(head.ChecksumSHA256, "base64").toString("hex");
    if (actualSha256 !== declaration.sha256) {
      throw new Error("Cutout S3 object checksum mismatch");
    }
  }

  const image = decodePayloadReference({
    storage: "private-payload-v1",
    key,
    codec: "binary",
    sha256: declaration.sha256,
    byteLength: declaration.byteLength,
    storedSha256: declaration.sha256,
    storedByteLength: declaration.byteLength,
  }) as StoredPayload<Buffer>;

  const [finished] = await db
    .update(jobs)
    .set({
      image,
      status: "ready",
      readyAt: sql`clock_timestamp()`,
      artSavedAt: null,
      tokenHash: null,
      leaseUntil: null,
      error: null,
    })
    .where(
      and(
        eq(jobs.id, id),
        eq(jobs.status, "running"),
        eq(jobs.tokenHash, cutoutTokenHash(token)),
        sql`${jobs.leaseUntil} > now()`,
      ),
    )
    .returning({ id: jobs.id });
  if (!finished) return false;
  try {
    await saveReadyCharacterArt(db, id);
  } catch (error) {
    console.error("[character-art] Finished image retained; saving will retry", { jobId: id, error });
    fireAndForgetAsyncJob("character_cutout_dispatch", id, { delaySeconds: 15 });
  }
  return true;
}
