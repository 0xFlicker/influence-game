import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { objectStorageBucket, objectStorageClient, objectStorageProvider } from "../lib/object-storage-config.js";
import { imageContentType, isImageContentType, type ImageContentType } from "../lib/image-content-type.js";
import type { SQLWrapper } from "drizzle-orm";

/** Private, immutable body. Authorization belongs to the owning relational row. */
export interface StoredPayload<T = unknown> {
  storage: "private-payload-v1";
  key: string;
  codec: "binary" | "json-gzip" | "text-gzip";
  sha256: string;
  byteLength: number;
  storedSha256: string;
  storedByteLength: number;
  /** Type-only association; never serialized. */
  readonly __value?: T;
}

export interface PayloadDownloadOptions {
  contentType?: string;
  filename?: string;
  expiresInSeconds?: number;
}

export interface PayloadDownloadUrl {
  url: string;
  expiresInSeconds: number;
}

export interface PayloadObjectStore {
  putIfAbsent(key: string, bytes: Uint8Array, contentType: string): Promise<void | boolean>;
  get(key: string, signal?: AbortSignal): Promise<Uint8Array>;
  head?(key: string): Promise<{ byteLength: number; sha256?: string }>;
  imageDelivery?(ref: StoredPayload, expiresIn?: number, signal?: AbortSignal): Promise<ImageDelivery>;
  binaryDownloadUrl?(
    ref: StoredPayload,
    options: { contentType: string; expiresIn: number },
  ): Promise<string>;
  presignDownload?(key: string, options: PayloadDownloadOptions): Promise<PayloadDownloadUrl>;
}

type ImageDelivery = { contentType: ImageContentType; url?: string };
export const PORTRAIT_URL_TTL_SECONDS = 120;
export const AUDIO_DOWNLOAD_URL_TTL_SECONDS = 900;

export class S3PayloadObjectStore implements PayloadObjectStore {
  constructor(private readonly customClient?: ReturnType<typeof objectStorageClient>) {}

  private connection() {
    const bucket = objectStorageBucket("data");
    if (bucket === process.env.LINODE_OBJ_BUCKET || bucket === process.env.HOUSE_PUBLIC_BUCKET) throw new Error("Payload storage requires a separate private bucket");
    return { bucket, client: this.customClient ?? objectStorageClient("data") };
  }

  async putIfAbsent(key: string, bytes: Uint8Array, contentType: string): Promise<boolean> {
    const { bucket, client } = this.connection();
    const checksumSha256 = createHash("sha256").update(bytes).digest("base64");
    try {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes,
        ContentType: contentType, ChecksumSHA256: checksumSha256, IfNoneMatch: "*" }), { abortSignal: AbortSignal.timeout(60_000) });
      return true;
    } catch (error) {
      const status = error && typeof error === "object" && "$metadata" in error
        ? (error.$metadata as { httpStatusCode?: number }).httpStatusCode : undefined;
      if (status !== 412) throw new Error("Private payload upload failed", { cause: error });
      // Only a collision without a receipt needs the existing encoding.
      return false;
    }
  }
  async head(key: string): Promise<{ byteLength: number; sha256?: string }> {
    const { bucket, client } = this.connection();
    const response = await client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: "ENABLED" }),
      { abortSignal: AbortSignal.timeout(10_000) },
    );
    if (typeof response.ContentLength !== "number" || !Number.isSafeInteger(response.ContentLength) || response.ContentLength < 0) {
      throw new Error("Private payload metadata missing ContentLength");
    }
    const sha256 = response.ChecksumSHA256
      ? Buffer.from(response.ChecksumSHA256, "base64").toString("hex")
      : undefined;
    return { byteLength: response.ContentLength, ...(sha256 ? { sha256 } : {}) };
  }
  async get(key: string, signal?: AbortSignal): Promise<Uint8Array> {
    const controller = new AbortController();
    if (signal?.aborted) {
      controller.abort(signal.reason ?? new DOMException("Aborted", "AbortError"));
    }
    const onExternalAbort = () => {
      controller.abort(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
    }, 60_000);
    timer.unref?.();
    const effectiveSignal = controller.signal;
    try {
      const body = await this.open(key, effectiveSignal);
      const destroyBody = () => {
        if ("destroy" in body && typeof body.destroy === "function") {
          body.destroy();
        }
      };
      if (effectiveSignal.aborted) {
        destroyBody();
        throw effectiveSignal.reason ?? new DOMException("Aborted", "AbortError");
      }
      return await new Promise<Uint8Array>((resolve, reject) => {
        const onAbort = () => {
          destroyBody();
          reject(effectiveSignal.reason ?? new DOMException("Aborted", "AbortError"));
        };
        effectiveSignal.addEventListener("abort", onAbort, { once: true });
        body.transformToByteArray().then(
          (bytes) => {
            effectiveSignal.removeEventListener("abort", onAbort);
            resolve(bytes);
          },
          (err) => {
            effectiveSignal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    } catch (error) {
      throw new Error("Private payload read failed", { cause: error });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async imageDelivery(ref: StoredPayload, expiresIn?: number, signal?: AbortSignal): Promise<ImageDelivery> {
    const { bucket, client } = this.connection();
    const object = { Bucket: bucket, Key: ref.key };
    const deadline = AbortSignal.timeout(10_000);
    const head = await client.send(new HeadObjectCommand(object), { abortSignal: signal ? AbortSignal.any([signal, deadline]) : deadline });
    if (head.ContentLength !== ref.storedByteLength || !isImageContentType(head.ContentType)) {
      throw new Error("Frozen image metadata is missing or invalid");
    }
    const url = expiresIn === undefined ? undefined : await getSignedUrl(client, new GetObjectCommand({
      ...object, ResponseCacheControl: "private, no-store",
    }), { expiresIn });
    return { contentType: head.ContentType, url };
  }

  async binaryDownloadUrl(
    ref: StoredPayload,
    options: { contentType: string; expiresIn: number },
  ): Promise<string> {
    const { bucket, client } = this.connection();
    return getSignedUrl(
      client,
      new GetObjectCommand({
        Bucket: bucket,
        Key: ref.key,
        ResponseContentType: options.contentType,
        ResponseCacheControl: "private, no-store",
      }),
      { expiresIn: options.expiresIn },
    );
  }

  async presignDownload(key: string, options: PayloadDownloadOptions): Promise<PayloadDownloadUrl> {
    const { bucket, client } = this.connection();
    const expiresInSeconds = options.expiresInSeconds ?? 120;
    const safeFilename = options.filename?.replace(/[^a-zA-Z0-9._ -]/g, "_");
    const url = await getSignedUrl(
      client,
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ...(options.contentType ? { ResponseContentType: options.contentType } : {}),
        ResponseCacheControl: "private, no-store",
        ...(safeFilename ? { ResponseContentDisposition: `attachment; filename="${safeFilename}"` } : {}),
      }),
      { expiresIn: expiresInSeconds },
    );
    return { url, expiresInSeconds };
  }

  private async open(key: string, signal?: AbortSignal) {
    const { bucket, client } = this.connection();
    const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
      abortSignal: signal ?? AbortSignal.timeout(60_000),
    });
    if (!result.Body) throw new Error("Private payload object has no body");
    return result.Body;
  }
}

let store: PayloadObjectStore = new S3PayloadObjectStore();
const decodedReferences = new WeakSet<object>();
/** Called only by the reference-column decoder, never on arbitrary document contents. */
export function decodePayloadReference(value: unknown): StoredPayload {
  assertStoredPayload(value);
  decodedReferences.add(value);
  return value;
}
/** Explicit injection for deterministic tests; never an environment fallback. */
export function setPayloadObjectStoreForTests(replacement: PayloadObjectStore): void {
  store = replacement;
}
export function payloadHash(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }

export function assertStoredPayload(value: unknown): asserts value is StoredPayload {
  if (!value || typeof value !== "object") throw new Error("Missing private payload reference");
  const ref = value as StoredPayload;
  if (ref.storage !== "private-payload-v1" || !["binary", "json-gzip", "text-gzip"].includes(ref.codec)
    || !/^[a-f0-9]{64}$/.test(ref.sha256) || !/^[a-f0-9]{64}$/.test(ref.storedSha256)
    || ref.key !== `payloads/v1/${ref.codec}/${ref.sha256}`
    || !Number.isSafeInteger(ref.byteLength) || ref.byteLength < 0
    || !Number.isSafeInteger(ref.storedByteLength) || ref.storedByteLength < 0) {
    throw new Error("Invalid private payload reference");
  }
}

/** An acknowledged upload is durable; read only an existing object whose encoding is unknown. */
export async function storePayload<T>(bytes: Uint8Array, codec: StoredPayload["codec"]): Promise<StoredPayload<T>> {
  return (await writePayload<T>(bytes, codec, "application/octet-stream")).ref;
}

async function writePayload<T>(bytes: Uint8Array, codec: StoredPayload["codec"], contentType: string) {
  const compressed = codec === "binary" ? bytes : gzipSync(bytes);
  const sha256 = payloadHash(bytes);
  const ref: StoredPayload<T> = { storage: "private-payload-v1", key: `payloads/v1/${codec}/${sha256}`,
    codec, sha256, byteLength: bytes.byteLength, storedSha256: payloadHash(compressed), storedByteLength: compressed.byteLength };
  const created = await store.putIfAbsent(ref.key, compressed, contentType);
  if (created === false) {
    const existingHead = store.head ? await store.head(ref.key) : undefined;
    if (existingHead?.sha256 && /^[a-f0-9]{64}$/.test(existingHead.sha256)) {
      ref.storedSha256 = existingHead.sha256;
      ref.storedByteLength = existingHead.byteLength;
    } else {
      // Legacy gzip objects without S3 ChecksumSHA256 can use a different encoding.
      // Never overwrite them: previously committed references include the stored-byte digest.
      const actual = await store.get(ref.key);
      const decoded = codec === "binary" ? actual : gunzipSync(actual);
      if (decoded.byteLength !== bytes.byteLength || payloadHash(decoded) !== sha256) throw new Error("Uploaded payload integrity mismatch");
      ref.storedSha256 = payloadHash(actual);
      ref.storedByteLength = actual.byteLength;
    }
  }
  decodedReferences.add(ref);
  return { ref, created: created === true };
}

export async function readPayload(
  ref: StoredPayload,
  options?: { signal?: AbortSignal },
): Promise<Buffer> {
  assertStoredPayload(ref);
  const signal = options?.signal;
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const stored = signal
    ? await new Promise<Uint8Array>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
        store.get(ref.key, signal).then(
          (bytes) => {
            signal.removeEventListener("abort", onAbort);
            resolve(bytes);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      })
    : await store.get(ref.key);
  if (stored.byteLength !== ref.storedByteLength || payloadHash(stored) !== ref.storedSha256) throw new Error("Stored payload integrity mismatch");
  const bytes = ref.codec === "binary" ? Buffer.from(stored) : gunzipSync(stored);
  if (bytes.byteLength !== ref.byteLength || payloadHash(bytes) !== ref.sha256) throw new Error("Decoded payload integrity mismatch");
  return bytes;
}

/** Look up saved MIME and sign an already-authorized immutable image without a body read. */
export function readImageDelivery(ref: StoredPayload, expiresIn?: number, signal?: AbortSignal): Promise<ImageDelivery> {
  assertStoredPayload(ref);
  if (ref.codec !== "binary" || !store.imageDelivery) throw new Error("Expected an image payload with delivery metadata");
  return store.imageDelivery(ref, expiresIn, signal);
}

/** Sign a short-lived direct download URL for an already-authorized immutable binary payload. */
export async function signBinaryPayloadDownloadUrl(
  ref: StoredPayload,
  options: { contentType: string; expiresIn?: number },
): Promise<{ url: string; expiresAt: string }> {
  assertStoredPayload(ref);
  if (ref.codec !== "binary" || !store.binaryDownloadUrl) {
    throw new Error("Expected a binary payload with download URL signing");
  }
  const expiresIn = options.expiresIn ?? AUDIO_DOWNLOAD_URL_TTL_SECONDS;
  if (!Number.isSafeInteger(expiresIn) || expiresIn < 1 || expiresIn > 3600) {
    throw new Error("Invalid binary download URL TTL");
  }
  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
  const url = await store.binaryDownloadUrl(ref, { contentType: options.contentType, expiresIn });
  return { url, expiresAt };
}

/** Sign a short-lived download URL for an already-authorized binary payload when backed by object storage. */
export async function presignBinaryPayloadDownload(
  ref: StoredPayload,
  options: PayloadDownloadOptions,
): Promise<PayloadDownloadUrl | null> {
  assertStoredPayload(ref);
  if (ref.codec !== "binary" || !store.presignDownload) return null;
  return store.presignDownload(ref.key, options);
}
/** Bound independent bucket operations while retaining source order and stopping new batches on failure. */
export async function mapPayloadBatch<T, R>(items: readonly T[], operation: (item: T) => Promise<R>): Promise<R[]> {
  const result: R[] = [];
  const batchSize = 16;
  for (let offset = 0; offset < items.length; offset += batchSize) {
    const batch = await Promise.allSettled(items.slice(offset, offset + batchSize).map(operation));
    for (const item of batch) {
      if (item.status === "rejected") throw item.reason;
      result.push(item.value);
    }
  }
  return result;
}

export async function storeJson<T>(value: T): Promise<StoredPayload<T>> {
  return storePayload(Buffer.from(JSON.stringify(value)), "json-gzip");
}
export async function readJson<T>(
  ref: StoredPayload<T>,
  options?: { signal?: AbortSignal },
): Promise<T> {
  if (ref.codec !== "json-gzip") throw new Error("Expected JSON payload");
  return JSON.parse((await readPayload(ref, options)).toString("utf8")) as T;
}
export async function storeText(value: string): Promise<StoredPayload<string>> { return storePayload(Buffer.from(value), "text-gzip"); }
export async function readText(
  ref: StoredPayload<string>,
  options?: { signal?: AbortSignal },
): Promise<string> {
  if (ref.codec !== "text-gzip") throw new Error("Expected text payload");
  return (await readPayload(ref, options)).toString("utf8");
}
export async function storeBinary(value: Uint8Array): Promise<StoredPayload<Buffer>> { return storePayload(value, "binary"); }

export async function storeImage(value: Uint8Array, expectedType?: string): Promise<StoredPayload<Buffer>> {
  return (await storeImageWithReceipt(value, expectedType)).ref;
}

/** Only a new checksummed AWS PUT confirms the MIME sent by this writer. Keep that fact out of persisted references. */
export async function storeImageWithReceipt(value: Uint8Array, expectedType?: string) {
  const type = imageContentType(value);
  if (!type || (expectedType !== undefined && type !== expectedType)) throw new Error("Unsupported or mismatched encoded image format");
  const aws = store instanceof S3PayloadObjectStore && objectStorageProvider() === "aws_s3";
  const { ref, created } = await writePayload<Buffer>(value, "binary", type);
  return { ref, uploadedToAws: aws && created };
}

export type Hydrated<T> = T extends StoredPayload<infer V> ? V
  : T extends Date | Uint8Array | SQLWrapper | ((...args: never[]) => unknown) ? T
  : T extends readonly unknown[] ? { [K in keyof T]: Hydrated<T[K]> }
  : T extends object ? { [K in keyof T]: Hydrated<T[K]> } : T;

/** Explicitly load selected row bodies, including nested join selections. */
export async function loadPayloads<T>(
  input: T | PromiseLike<T>,
  options?: { signal?: AbortSignal },
): Promise<Hydrated<T>> {
  const value = await input;
  if (value && typeof value === "object" && decodedReferences.has(value)) {
    assertStoredPayload(value);
    const body = value.codec === "json-gzip" ? await readJson(value, options)
      : value.codec === "text-gzip" ? await readText(value as StoredPayload<string>, options)
      : await readPayload(value, options);
    return body as Hydrated<T>;
  }
  if (Array.isArray(value)) return await Promise.all(value.map(item => loadPayloads(item, options))) as Hydrated<T>;
  if (value && typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const entries = await Promise.all(Object.entries(value).map(async ([key, field]) => [key, await loadPayloads(field, options)]));
    return Object.fromEntries(entries) as Hydrated<T>;
  }
  return value as Hydrated<T>;
}

type StoredValue<T> = T extends null | undefined ? T : StoredPayload<T>;
type Mutable<T> = T extends Date | Uint8Array | SQLWrapper | ((...args: never[]) => unknown) ? T : string extends keyof T ? T : T extends object ? { -readonly [K in keyof T]: Mutable<T[K]> } : T;
type FieldCodec = StoredPayload["codec"] | "image";
type StoredFields<T, F> = T extends ReadonlyArray<infer V> ? StoredFields<V, F>[]
  : { -readonly [K in keyof T]: K extends keyof F ? StoredValue<Mutable<T[K]>> : Mutable<T[K]> };

/** Only named body fields are uploaded. Relational fields remain unchanged. */
export async function storeFields<const T, F extends Record<string, FieldCodec>>(value: T, fields: F): Promise<StoredFields<T, F>> {
  if (Array.isArray(value)) return await Promise.all(value.map(row => storeFields(row, fields))) as StoredFields<T, F>;
  const row = { ...value } as Record<string, unknown>;
  for (const [key, codec] of Object.entries(fields)) {
    const body = row[key];
    if (body === null || body === undefined) continue;
    if (codec === "binary" || codec === "image") {
      if (!(body instanceof Uint8Array)) throw new Error(`Expected binary body: ${key}`);
      row[key] = await (codec === "image" ? storeImage(body) : storeBinary(body));
    } else if (codec === "text-gzip") {
      if (typeof body !== "string") throw new Error(`Expected text body: ${key}`);
      row[key] = await storeText(body);
    } else row[key] = await storeJson(body);
  }
  return row as StoredFields<T, F>;
}
