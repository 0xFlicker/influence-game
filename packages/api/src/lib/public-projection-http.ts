import { createHash } from "node:crypto";
import type { Context } from "hono";
import { DATABASE_STATE_HEADER } from "../middleware/database-wake.js";
import { matchesIfNoneMatch, type ProjectionReadResult } from "../services/public-read-projections.js";

export const PROJECTION_HEADER = "X-House-Projection";

export const MUTABLE_PUBLIC_CACHE_CONTROL =
  "public, max-age=15, s-maxage=60, stale-while-revalidate=3600";

export const SETTLED_PUBLIC_CACHE_CONTROL =
  "public, max-age=60, s-maxage=3600, stale-while-revalidate=86400";

export const REPLAY_PUBLIC_CACHE_CONTROL =
  "public, max-age=60, s-maxage=3600";

export function respondWithPublicProjection<T>(
  c: Context,
  result: ProjectionReadResult<T>,
  cacheControl: string,
): Response {
  const effectiveCacheControl = result.cacheablePublic ? cacheControl : "private, no-store";
  c.header("Cache-Control", effectiveCacheControl);
  c.header(PROJECTION_HEADER, result.source);
  c.header(DATABASE_STATE_HEADER, result.dbState);

  if (result.cacheablePublic) {
    c.header("ETag", result.etag);
    if (matchesIfNoneMatch(c.req.header("If-None-Match"), result.etag)) {
      return c.body(null, 304);
    }
  }

  c.header("Content-Type", "application/json; charset=utf-8");
  return c.body(result.body, 200);
}

export function respondWithPublicJson(
  c: Context,
  payload: unknown,
  meta: {
    source: "hit" | "miss";
    dbState: "bypassed" | "warm" | "woken";
    cacheablePublic: boolean;
    cacheControl: string;
  },
): Response {
  const body = JSON.stringify(payload);
  const etag = `W/"${createHash("sha256").update(body).digest("base64url").slice(0, 24)}"`;
  return respondWithPublicProjection(
    c,
    {
      data: payload,
      body,
      etag,
      source: meta.source,
      dbState: meta.dbState,
      cacheablePublic: meta.cacheablePublic,
    },
    meta.cacheControl,
  );
}
