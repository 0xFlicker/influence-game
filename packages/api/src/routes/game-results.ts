import { eq, or } from "drizzle-orm";
import { isTransientDatabaseWakeError, schema } from "../db/index.js";
import { isViewerGame } from "../services/game-visibility.js";
import { getPublicPostgameMedia } from "../services/postgame-media.js";
import { readHouseCuts } from "../services/house-cut-publication.js";
import { Hono, type Context } from "hono";
import type { DrizzleDB } from "../db/index.js";
import { readHouseGameResults } from "../services/house-game-results.js";
import { readHouseGameRetrospective } from "../services/house-game-retrospective.js";
import { HouseInspectionError } from "../services/house-game-access.js";
import { assertRetrospectiveResumeInput, resumeHouseGameRetrospective } from "../services/house-retrospective-recovery.js";
import { requireAuth, type AuthEnv } from "../middleware/auth.js";
import { getPermissionsForUser } from "../db/rbac.js";
import { DATABASE_STATE_HEADER, databaseWakingResponse } from "../middleware/database-wake.js";
import { assertCutRecoveryInput, backfillHouseCuts, readCutDiagnostics, recoverHouseCuts } from "../services/house-cut-recovery.js";
import {
  CreditAccountPausedError,
  CreditMeteringInputError,
  extractStudioSessionId,
  InsufficientCreditsError,
  STUDIO_SESSION_ID_HEADER,
} from "../services/credit-metering.js";
import {
  buildAndWriteCompletedGameViewProjection,
  isCacheableCompletedGameResults,
  isCacheableCompletedPostgameMediaStatus,
  readCompletedGameEntryMetadataProjection,
  readCompletedGameViewProjection,
  readPublicPostgameTrailersSnapshot,
  refreshPublicProjectionsBestEffort,
  writeCompletedGameViewProjection,
  type CompletedGameViewName,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import {
  MUTABLE_PUBLIC_CACHE_CONTROL,
  PROJECTION_HEADER,
  respondWithPublicProjection,
} from "../lib/public-projection-http.js";

export interface GameResultsRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  store?: PublicProjectionStore;
}

export function createGameResultsRoutes(db: DrizzleDB, options: GameResultsRoutesOptions = {}) {
  const app = new Hono<AuthEnv>();
  const storeOptions = options.store ? { store: options.store } : {};
  const readOptions = {
    ...(options.ensureDatabaseReady ? { ensureDatabaseReady: options.ensureDatabaseReady } : {}),
    ...(options.store ? { store: options.store } : {}),
  };
  const handleWakeError = (c: Context, error: unknown): Response => {
    if (isTransientDatabaseWakeError(error)) {
      options.onDatabaseWakeFailure?.();
      return databaseWakingResponse(c, error);
    }
    throw error;
  };
  app.get("/api/postgame/trailers", async c => {
    try {
      const result = await readPublicPostgameTrailersSnapshot(db, readOptions);
      return respondWithPublicProjection(c, result, MUTABLE_PUBLIC_CACHE_CONTROL);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });
  const loadGameRow = async (idOrSlug: string) =>
    (await db
      .select({ id: schema.games.id, slug: schema.games.slug, gameKind: schema.games.gameKind, status: schema.games.status, hiddenAt: schema.games.hiddenAt, config: schema.games.config })
      .from(schema.games)
      .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)))
      .limit(1))[0];
  app.post("/api/games/:id/cuts/backfill", requireAuth(db), async c => {
    c.header("Cache-Control", "private, no-store");
    try {
      const { roles } = await getPermissionsForUser(db, c.get("user").id);
      if (!roles.includes("producer")) return c.json({ error: "Producer role required" }, 403);
      let input: unknown;
      try { input = await c.req.json(); } catch { throw new HouseInspectionError("invalid_input", "A JSON backfill body is required"); }
      const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
      const result = await backfillHouseCuts(db, c.req.param("id"), input, c.get("user").id, { studioSessionId });
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId: c.req.param("id"),
        views: ["cuts-default", "cuts-public", "cuts-mystery", "cuts-omniscient"],
      });
      return c.json(result);
    } catch (error) {
      if (error instanceof InsufficientCreditsError) return c.json({ error: error.message, availableMillicredits: error.availableMillicredits, requiredMillicredits: error.requiredMillicredits }, 402);
      if (error instanceof CreditAccountPausedError) return c.json({ error: error.message }, 403);
      if (error instanceof CreditMeteringInputError) return c.json({ error: error.message }, 400);
      if (error instanceof HouseInspectionError) return c.json({ error: error.message }, error.code === "not_accessible" ? 403 : error.code === "invalid_input" ? 400 : 409);
      throw error;
    }
  });
  app.get("/api/games/:id/cuts/diagnostics", requireAuth(db), async c => {
    c.header("Cache-Control", "private, no-store");
    try {
      const { roles } = await getPermissionsForUser(db, c.get("user").id);
      if (!roles.includes("producer")) return c.json({ error: "Producer role required" }, 403);
      return c.json(await readCutDiagnostics(db, c.req.param("id"), c.get("user").id));
    }
    catch (error) {
      if (error instanceof HouseInspectionError) return c.json({ error: error.message }, error.code === "not_accessible" ? 403 : 409);
      throw error;
    }
  });
  app.post("/api/games/:id/cuts/recover", requireAuth(db), async c => {
    c.header("Cache-Control", "private, no-store");
    try {
      const { roles } = await getPermissionsForUser(db, c.get("user").id);
      if (!roles.includes("producer")) return c.json({ error: "Producer role required" }, 403);
      let input: unknown;
      try { input = await c.req.json(); } catch { throw new HouseInspectionError("invalid_input", "A JSON recovery body is required"); }
      assertCutRecoveryInput(input);
      const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
      const result = await recoverHouseCuts(db, c.req.param("id"), input, c.get("user").id, { studioSessionId });
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId: c.req.param("id"),
        views: ["cuts-default", "cuts-public", "cuts-mystery", "cuts-omniscient"],
      });
      return c.json(result);
    } catch (error) {
      if (error instanceof InsufficientCreditsError) return c.json({ error: error.message, availableMillicredits: error.availableMillicredits, requiredMillicredits: error.requiredMillicredits }, 402);
      if (error instanceof CreditAccountPausedError) return c.json({ error: error.message }, 403);
      if (error instanceof CreditMeteringInputError) return c.json({ error: error.message }, 400);
      if (error instanceof HouseInspectionError) return c.json({ error: error.message }, error.code === "not_accessible" ? 403 : error.code === "invalid_input" ? 400 : 409);
      throw error;
    }
  });
  app.get("/api/games/:id/retrospective", async c => {
    c.header("Cache-Control", "private, no-store");
    try {
      const query = c.req.query();
      if (Object.keys(query).some(key => !["gameKind", "cursor", "limit"].includes(key)) || query.gameKind !== undefined && !["influence", "werewolf"].includes(query.gameKind)) throw new HouseInspectionError("invalid_input", "Invalid retrospective query");
      const idOrSlug = c.req.param("id");
      const isDefaultQuery = query.cursor === undefined && query.limit === undefined;
      if (isDefaultQuery) {
        const cached = await readCompletedGameViewProjection<Awaited<ReturnType<typeof readHouseGameRetrospective>>>(
          idOrSlug,
          "retrospective",
          storeOptions,
        );
        if (cached && (!query.gameKind || cached.gameKind === query.gameKind)) {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json(cached.payload);
        }
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const result = await readHouseGameRetrospective(db, { gameIdOrSlug: idOrSlug, gameKind: query.gameKind as "influence" | "werewolf" | undefined,
        cursor: query.cursor, limit: query.limit === undefined ? undefined : Number(query.limit) });
      if (
        isDefaultQuery
        && result.pollCursor === null
        && (result.progress.status === "completed" || result.progress.status === "unavailable")
      ) {
        const gameRow = await loadGameRow(idOrSlug);
        if (gameRow) {
          await writeCompletedGameViewProjection(db, gameRow, "retrospective", result, storeOptions);
        }
      }
      return c.json(result);
    } catch (error) {
      if (error instanceof HouseInspectionError) return c.json({ schemaVersion: 1, status: error.code, message: error.message }, error.code === "not_accessible" ? 404 : error.code === "invalid_input" ? 400 : 409);
      return handleWakeError(c, error);
    }
  });
  app.post("/api/games/:id/retrospective/resume", requireAuth(db), async c => {
    c.header("Cache-Control", "private, no-store");
    try {
      let body: unknown;
      try { body = await c.req.json(); } catch { throw new HouseInspectionError("invalid_input", "A JSON recovery body is required"); }
      assertRetrospectiveResumeInput(body);
      if (body.gameIdOrSlug !== c.req.param("id")) throw new HouseInspectionError("invalid_input", "Recovery game identity must match the route");
      const result = await resumeHouseGameRetrospective(db, body, c.get("user").id);
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId: c.req.param("id"),
        views: ["results", "retrospective"],
      });
      return c.json(result);
    } catch (error) {
      if (error instanceof HouseInspectionError) return c.json({ schemaVersion: 1, status: error.code, message: error.message }, error.code === "not_accessible" ? 403 : error.code === "invalid_input" ? 400 : 409);
      throw error;
    }
  });
  app.get("/api/games/:id/results", async c => {
    c.header("Cache-Control","private, no-store");
    const idOrSlug = c.req.param("id");
    try {
      const cached = await readCompletedGameViewProjection<Awaited<ReturnType<typeof readHouseGameResults>>>(
        idOrSlug,
        "results",
        storeOptions,
      );
      if (cached) {
        c.header(PROJECTION_HEADER, "hit");
        c.header(DATABASE_STATE_HEADER, "bypassed");
        return c.json(
          cached.payload,
          cached.payload.ok ? 200 : cached.payload.status === "not_found" ? 404 : 409,
        );
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const result = await readHouseGameResults(db, idOrSlug);
      if (
        isCacheableCompletedGameResults(
          result as { ok: boolean; status?: string; retrospective?: { status?: string } },
        )
      ) {
        const gameRow = await loadGameRow(idOrSlug);
        if (gameRow) {
          await writeCompletedGameViewProjection(db, gameRow, "results", result, storeOptions);
        }
      }
      return c.json(result,result.ok ? 200 : result.status === "not_found" ? 404 : 409);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });
  app.get("/api/games/:id/cuts", async c => {
    c.header("Cache-Control", "private, no-store");
    const idOrSlug = c.req.param("id");
    const audience = c.req.query("audience");
    const viewName: CompletedGameViewName | null =
      audience === undefined
        ? "cuts-default"
        : audience === "public"
          ? "cuts-public"
          : audience === "mystery"
            ? "cuts-mystery"
            : audience === "omniscient"
              ? "cuts-omniscient"
              : null;
    try {
      if (viewName) {
        const cached = await readCompletedGameViewProjection<NonNullable<Awaited<ReturnType<typeof readHouseCuts>>>>(
          idOrSlug,
          viewName,
          storeOptions,
        );
        if (cached) {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json(cached.payload);
        }
      }
      const cachedEntry = await readCompletedGameEntryMetadataProjection(idOrSlug, storeOptions);
      if (cachedEntry) {
        const invalidAudienceForKind =
          cachedEntry.gameKind === "influence"
            ? audience !== undefined && audience !== "public"
            : audience !== undefined && audience !== "mystery" && audience !== "omniscient";
        if (invalidAudienceForKind) {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json({ error: "Game or audience not found" }, 404);
        }
        const aliasView: CompletedGameViewName | null =
          cachedEntry.gameKind === "influence"
            ? viewName === "cuts-public"
              ? "cuts-default"
              : viewName === "cuts-default"
                ? "cuts-public"
                : null
            : viewName === "cuts-mystery"
              ? "cuts-default"
              : viewName === "cuts-default"
                ? "cuts-mystery"
                : null;
        if (aliasView) {
          const cachedAlias = await readCompletedGameViewProjection<NonNullable<Awaited<ReturnType<typeof readHouseCuts>>>>(
            cachedEntry.slug,
            aliasView,
            storeOptions,
          );
          if (cachedAlias) {
            c.header(PROJECTION_HEADER, "hit");
            c.header(DATABASE_STATE_HEADER, "bypassed");
            return c.json(cachedAlias.payload);
          }
        }
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const gameRow = viewName ? await loadGameRow(idOrSlug) : null;
      const result = viewName && gameRow?.status === "completed"
        ? await buildAndWriteCompletedGameViewProjection(
            db,
            gameRow,
            viewName,
            async (readDb) => {
              const built = await readHouseCuts(readDb, idOrSlug, audience);
              const additionalViews: CompletedGameViewName[] =
                built && built.game.kind === "influence" && (viewName === "cuts-default" || viewName === "cuts-public")
                  ? [viewName === "cuts-default" ? "cuts-public" : "cuts-default"]
                  : built && built.game.kind === "werewolf" && (viewName === "cuts-default" || viewName === "cuts-mystery")
                    ? [viewName === "cuts-default" ? "cuts-mystery" : "cuts-default"]
                    : [];
              return {
                payload: built,
                shouldCache: Boolean(built && built.status !== "pending"),
                additionalViews,
              };
            },
            storeOptions,
          )
        : await readHouseCuts(db, idOrSlug, audience);
      return result ? c.json(result) : c.json({ error: "Game or audience not found" }, 404);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });
  // GET /api/games/:id/postgame/media — spoiler-safe postgame trailer state
  app.get("/api/games/:id/postgame/media", async (c) => {
    const idOrSlug = c.req.param("id");
    c.header("Cache-Control", "private, no-store");
    try {
      const cached = await readCompletedGameViewProjection<Awaited<ReturnType<typeof getPublicPostgameMedia>>>(
        idOrSlug,
        "media",
        storeOptions,
      );
      if (cached && (cached.payload.status !== "ready" || typeof cached.payload.publishedAt === "string")) {
        c.header(PROJECTION_HEADER, "hit");
        c.header(DATABASE_STATE_HEADER, "bypassed");
        return c.json(cached.payload);
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const game = (await db.select()
        .from(schema.games)
        .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)))
        .limit(1))[0];
      if (!game || !isViewerGame(game)) return c.json({ error: "Game not found" }, 404);
      // Cache settled media states (including idle waiting_inputs, which
      // postgame-media transitions invalidate via targeted game_changed refreshes).
      const media = await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "media",
        async (readDb) => {
          const built = await getPublicPostgameMedia(readDb, game.id);
          const shouldCache = isCacheableCompletedPostgameMediaStatus(built.status);
          return { payload: built, shouldCache };
        },
        storeOptions,
      );
      return c.json(media);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  return app;
}
