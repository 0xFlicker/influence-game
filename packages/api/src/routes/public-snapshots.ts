/**
 * Public, credential-free read-projection routes backed by object storage (S3).
 *
 * These routes bypass proactive database wake (`DATABASE_WAKE_DEFERRED_PREFIXES`)
 * so cache hits never touch PostgreSQL and never wake a 0-ACU Aurora cluster.
 * On a cache miss, the route explicitly wakes PostgreSQL, computes the canonical
 * public projection, backfills storage, and serves the response with HTTP cache
 * headers and ETag support.
 */

import { Hono, type Context } from "hono";
import { isTransientDatabaseWakeError, type DrizzleDB } from "../db/index.js";
import {
  DATABASE_STATE_HEADER,
  databaseWakingResponse,
} from "../middleware/database-wake.js";
import {
  matchesIfNoneMatch,
  readPublicAgentProfileSnapshot,
  readPublicChampionshipProjection,
  readPublicGameEntrySnapshot,
  readPublicGamesOverviewSnapshot,
  readPublicLeaderboardProjection,
  readPublicPlayerProfileSnapshot,
  readPublicPostgameTrailersSnapshot,
  readPublicRecentlyFinishedSnapshot,
  readPublicSeasonBundleSnapshot,
  readPublicSeasonsIndexSnapshot,
  type ProjectionReadResult,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";

export const PROJECTION_HEADER = "X-House-Projection";

const MUTABLE_PUBLIC_CACHE_CONTROL =
  "public, max-age=15, s-maxage=60, stale-while-revalidate=3600";
const SETTLED_PUBLIC_CACHE_CONTROL =
  "public, max-age=60, s-maxage=3600, stale-while-revalidate=86400";

export interface PublicSnapshotRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  now?: () => Date;
  store?: PublicProjectionStore;
}

function respondWithProjection<T>(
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

export function createPublicSnapshotRoutes(
  db: DrizzleDB,
  options: PublicSnapshotRoutesOptions = {},
) {
  const app = new Hono();

  const readOptions = {
    ...(options.ensureDatabaseReady ? { ensureDatabaseReady: options.ensureDatabaseReady } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.store ? { store: options.store } : {}),
  };

  const handleWakeError = (c: Context, error: unknown): Response => {
    if (isTransientDatabaseWakeError(error)) {
      options.onDatabaseWakeFailure?.();
      return databaseWakingResponse(c, error);
    }
    throw error;
  };

  app.get("/api/public/snapshots/seasons", async (c) => {
    try {
      const result = await readPublicSeasonsIndexSnapshot(db, readOptions);
      return respondWithProjection(c, result, MUTABLE_PUBLIC_CACHE_CONTROL);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/public/snapshots/postgame-trailers", async (c) => {
    try {
      const result = await readPublicPostgameTrailersSnapshot(db, readOptions);
      return respondWithProjection(c, result, MUTABLE_PUBLIC_CACHE_CONTROL);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/public/snapshots/seasons/bundle", async (c) => {
    try {
      const requestedSlug = c.req.query("season") ?? null;
      const result = await readPublicSeasonBundleSnapshot(db, requestedSlug, readOptions);
      return respondWithProjection(c, result, MUTABLE_PUBLIC_CACHE_CONTROL);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/public/snapshots/games/overview", async (c) => {
    try {
      const result = await readPublicGamesOverviewSnapshot(db, readOptions);
      return respondWithProjection(c, result, MUTABLE_PUBLIC_CACHE_CONTROL);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/public/snapshots/games/recently-finished", async (c) => {
    try {
      const result = await readPublicRecentlyFinishedSnapshot(db, readOptions);
      return respondWithProjection(c, result, MUTABLE_PUBLIC_CACHE_CONTROL);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/public/snapshots/games/:idOrSlug/entry", async (c) => {
    try {
      const result = await readPublicGameEntrySnapshot(db, c.req.param("idOrSlug"), readOptions);
      if (!result) {
        c.header("Cache-Control", "private, no-store");
        return c.json({ error: "Game not found" }, 404);
      }
      return respondWithProjection(c, result, SETTLED_PUBLIC_CACHE_CONTROL);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/public/snapshots/agents/:id", async (c) => {
    const kind = c.req.query("game") ?? "all";
    if (kind !== "all" && kind !== "influence" && kind !== "werewolf") {
      return c.json({ error: "Invalid game type" }, 400);
    }
    try {
      const result = await readPublicAgentProfileSnapshot(db, c.req.param("id"), kind, readOptions);
      if (result.data.status !== "found") {
        c.header("Cache-Control", "private, no-store");
        c.header(PROJECTION_HEADER, result.source);
        c.header(DATABASE_STATE_HEADER, result.dbState);
        c.header("Content-Type", "application/json; charset=utf-8");
        return c.body(result.body, 404);
      }
      return respondWithProjection(c, result, "private, no-store");
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/public/snapshots/players/:identifier", async (c) => {
    const kind = c.req.query("game") ?? "all";
    if (kind !== "all" && kind !== "influence" && kind !== "werewolf") {
      return c.json({ error: "Invalid game type" }, 400);
    }
    try {
      const result = await readPublicPlayerProfileSnapshot(
        db,
        c.req.param("identifier"),
        kind,
        readOptions,
      );
      if (result.data.status !== "found") {
        c.header("Cache-Control", "private, no-store");
        c.header(PROJECTION_HEADER, result.source);
        c.header(DATABASE_STATE_HEADER, result.dbState);
        c.header("Content-Type", "application/json; charset=utf-8");
        return c.body(result.body, 404);
      }
      return respondWithProjection(c, result, "private, no-store");
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/public/snapshots/championships/:slug", async (c) => {
    try {
      const result = await readPublicChampionshipProjection(db, c.req.param("slug"), readOptions);
      if (!result) {
        c.header("Cache-Control", "private, no-store");
        return c.json({ error: "Event not found" }, 404);
      }
      return respondWithProjection(c, result, MUTABLE_PUBLIC_CACHE_CONTROL);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/public/snapshots/leaderboard", async (c) => {
    try {
      const result = await readPublicLeaderboardProjection(db, readOptions);
      return respondWithProjection(c, result, MUTABLE_PUBLIC_CACHE_CONTROL);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  return app;
}
