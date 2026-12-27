import { createHash } from "node:crypto";

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

export interface StoredPublicProjection {
  body: string;
  etag: string;
}

export interface StoredPublicBinary {
  bytes: Uint8Array;
  contentType: string;
  etag?: string;
}

export interface PublicProjectionStore {
  readonly backend: "s3" | "local" | "memory" | "disabled";
  get(key: string): Promise<StoredPublicProjection | null>;
  put(key: string, body: string): Promise<{ etag: string }>;
  delete(key: string): Promise<void>;
  getBinary?(key: string): Promise<StoredPublicBinary | null>;
  putBinary?(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  deleteBinary?(key: string): Promise<void>;
  deletePrefix?(prefix: string): Promise<number>;
}

/** Keep locks held until every sibling write has finished, even if one fails. */
export async function waitForProjectionWrites(writes: readonly Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(writes);
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}

export function computeProjectionEtag(body: string): string {
  const hash = createHash("sha256").update(body, "utf8").digest("hex").slice(0, 32);
  return `"${hash}"`;
}

export function inferBinaryContentType(key: string): string {
  if (key.endsWith(".webp")) return "image/webp";
  if (key.endsWith(".png")) return "image/png";
  if (key.endsWith(".jpg") || key.endsWith(".jpeg")) return "image/jpeg";
  return "application/octet-stream";
}

export function matchesIfNoneMatch(headerValue: string | undefined, etag: string): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (trimmed === "*") return true;
  const normalizedTarget = stripWeakPrefix(etag);
  return trimmed
    .split(",")
    .map((part) => stripWeakPrefix(part.trim()))
    .some((candidate) => candidate === normalizedTarget);
}

function stripWeakPrefix(value: string): string {
  return value.startsWith("W/") ? value.slice(2).trim() : value;
}

export function isValidProjectionSlug(slug: string): boolean {
  return VALID_SLUG_RE.test(slug) && !slug.includes("..");
}

export function validateProjectionKey(key: string): void {
  if (
    !key
    || key.startsWith("/")
    || key.includes("\0")
    || key.includes("\\")
    || key.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error(`Invalid public projection key: ${key}`);
  }
}

export function validateProjectionPrefix(prefix: string): void {
  if (!prefix.endsWith("/")) {
    throw new Error(`Invalid public projection prefix: ${prefix}`);
  }
  validateProjectionKey(prefix.slice(0, -1));
}
