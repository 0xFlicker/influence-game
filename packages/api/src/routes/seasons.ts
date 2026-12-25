import { previewSeasonAwards, reconcileSeasonAwards } from "../services/season-awards.js";
import { Hono, type Context } from "hono";
import { eq, or } from "drizzle-orm";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import { isPostgresUniqueViolation } from "../lib/postgres-errors.js";
import { requireAuth, requirePermission, type AuthEnv } from "../middleware/auth.js";
import { DATABASE_STATE_HEADER, databaseWakingResponse } from "../middleware/database-wake.js";
import {
  InvalidSeasonGamesQueryError,
  PUBLIC_SEASON_GAME_PAGE_SIZE,
  exportOwnedSeasonReceipts,
  getOwnedAgentSeasonAnalysis,
  getProducerSeasonDiagnostics,
  getPublicGameCompetitionReceipts,
  getPublicSeasonDashboard,
  getPublicSeasonGames,
  parsePublicSeasonGamesQuery,
  readSeasonEnrollment,
} from "../services/season-read-model.js";
import {
  SeasonStateError,
  closeSeason,
  createSeason,
  finalizeSeason,
  readSeasonModelManifest,
  updateSeasonModelManifest,
} from "../services/seasons.js";
import {
  buildAndWriteCompletedGameViewProjection,
  isValidProjectionSlug,
  readCompletedGameViewProjection,
  readPublicSeasonBundleSnapshot,
  readPublicSeasonsIndexSnapshot,
  refreshPublicSeasonBundleSnapshot,
  refreshPublicProjectionsBestEffort,
  tryReadPublicSeasonBundleByIdOrSlugFromStore,
  tryReadPublicSeasonBundleFromStore,
  tryReadSeasonReceiptTotalsFromStore,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { isViewerGame } from "../services/game-visibility.js";
import {
  MUTABLE_PUBLIC_CACHE_CONTROL,
  PROJECTION_HEADER,
  respondWithPublicProjection,
} from "../lib/public-projection-http.js";

export interface SeasonRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  now?: () => Date;
  store?: PublicProjectionStore;
}

export type CompletedSeasonReceiptsProjection =
  | {
      seasonId: string;
      seasonSlug: string;
      data: NonNullable<Awaited<ReturnType<typeof getPublicGameCompetitionReceipts>>>;
    }
  | null;

export async function buildCompletedSeasonReceiptsProjection(
  db: DrizzleDB,
  game: Pick<typeof schema.games.$inferSelect, "id" | "gameKind" | "config" | "hiddenAt" | "seasonId">,
): Promise<{ payload: CompletedSeasonReceiptsProjection; shouldCache: boolean }> {
  if (!game.seasonId) {
    return { payload: null, shouldCache: true };
  }
  const result = await getPublicGameCompetitionReceipts(db, game.seasonId, game.id, game);
  if (!result) {
    return { payload: null, shouldCache: true };
  }
  return {
    payload: {
      seasonId: result.season.id,
      seasonSlug: result.season.slug,
      data: result,
    },
    shouldCache: true,
  };
}

export function createSeasonRoutes(db: DrizzleDB, options: SeasonRoutesOptions = {}) {
  const app = new Hono<AuthEnv>();
  const storeOptions = options.store ? { store: options.store } : {};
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

  app.get("/api/seasons", async (c) => {
    try {
      const result = await readPublicSeasonsIndexSnapshot(db, readOptions);
      return respondWithPublicProjection(c, result, MUTABLE_PUBLIC_CACHE_CONTROL);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/seasons/bundle", async (c) => {
    try {
      const requestedSlug = c.req.query("season") ?? null;
      const result = await readPublicSeasonBundleSnapshot(db, requestedSlug, readOptions);
      return respondWithPublicProjection(c, result, MUTABLE_PUBLIC_CACHE_CONTROL);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/seasons/:seasonIdOrSlug", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const param = c.req.param("seasonIdOrSlug").trim();
    try {
      const cachedBundle = await tryReadPublicSeasonBundleByIdOrSlugFromStore(param, {
        ...storeOptions,
        ...(options.now ? { now: options.now } : {}),
      });
      if (cachedBundle?.dashboard) {
        c.header(PROJECTION_HEADER, "hit");
        c.header(DATABASE_STATE_HEADER, "bypassed");
        return c.json(cachedBundle.dashboard);
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const dashboard = await getPublicSeasonDashboard(db, param);
      if (!dashboard) return c.json({ error: "Season not found" }, 404);
      const enrollment = await readSeasonEnrollment(db, dashboard.season, false, options.now?.());
      // Rebuild the canonical slug bundle and seasons/index.json from current
      // PostgreSQL state under the "season-bundle" lock so a missing index can
      // never make a stale by-slug bundle reachable on the next request.
      if (isValidProjectionSlug(dashboard.season.slug)) {
        await refreshPublicSeasonBundleSnapshot(db, dashboard.season.slug, {
          ...storeOptions,
          ...(options.now ? { now: options.now } : {}),
        });
      }
      return c.json({ ...dashboard, enrollment });
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/seasons/:seasonIdOrSlug/games/:gameIdOrSlug/receipts", async (c) => {
    const seasonIdOrSlug = c.req.param("seasonIdOrSlug").trim();
    const gameIdOrSlug = c.req.param("gameIdOrSlug").trim();
    try {
      const cached = await readCompletedGameViewProjection<CompletedSeasonReceiptsProjection>(
        gameIdOrSlug,
        "season-receipts",
        storeOptions,
      );
      if (cached) {
        if (cached.payload === null) {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json({ error: "Season or game not found" }, 404);
        }
        const matchesSeason =
          cached.payload.seasonId === seasonIdOrSlug || cached.payload.seasonSlug === seasonIdOrSlug;
        if (!matchesSeason) {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json({ error: "Season or game not found" }, 404);
        }
        // Finalized seasons have immutable seasonTotalPoints; active/closing seasons
        // overlay live full-scope eligible receipt totals (including any hidden or
        // unlisted rated games) from S3 without waking PostgreSQL.
        if (cached.payload.data.season.finalizedAt) {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json({ schemaVersion: 2, ...cached.payload.data });
        }
        if (isValidProjectionSlug(cached.payload.seasonSlug)) {
          const [bundle, receiptTotals] = await Promise.all([
            tryReadPublicSeasonBundleFromStore(cached.payload.seasonSlug, storeOptions),
            tryReadSeasonReceiptTotalsFromStore(cached.payload.seasonSlug, storeOptions),
          ]);
          if (
            bundle?.dashboard?.season.id === cached.payload.seasonId
            && receiptTotals?.seasonId === cached.payload.seasonId
          ) {
            const refreshedReceipts = cached.payload.data.receipts.map((receipt) => ({
              ...receipt,
              seasonTotalPoints: receiptTotals.totalsByAgent[receipt.agentId] ?? 0,
            }));
            c.header(PROJECTION_HEADER, "hit");
            c.header(DATABASE_STATE_HEADER, "bypassed");
            return c.json({
              schemaVersion: 2,
              season: bundle.dashboard.season,
              receipts: refreshedReceipts,
            });
          }
        }
      }

      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const [game] = await db
        .select({
          id: schema.games.id,
          slug: schema.games.slug,
          gameKind: schema.games.gameKind,
          status: schema.games.status,
          hiddenAt: schema.games.hiddenAt,
          config: schema.games.config,
          seasonId: schema.games.seasonId,
        })
        .from(schema.games)
        .where(or(eq(schema.games.id, gameIdOrSlug), eq(schema.games.slug, gameIdOrSlug)))
        .limit(1);
      if (game && isViewerGame(game) && game.status === "completed") {
        const built = await buildAndWriteCompletedGameViewProjection(
          db,
          game,
          "season-receipts",
          (readDb) => buildCompletedSeasonReceiptsProjection(readDb as DrizzleDB, game),
          storeOptions,
        );
        if (built && !built.data.season.finalizedAt && isValidProjectionSlug(built.seasonSlug)) {
          // Restore the canonical season bundle, receipt totals, and seasons/index.json
          // in one locked pass so subsequent HTTP and MCP active-season receipt reads
          // satisfy the freshness gate and hit S3 with zero DB queries.
          await refreshPublicSeasonBundleSnapshot(db, built.seasonSlug, {
            ...storeOptions,
            ...(options.now ? { now: options.now } : {}),
          });
        }
        if (built && (built.seasonId === seasonIdOrSlug || built.seasonSlug === seasonIdOrSlug)) {
          return c.json({ schemaVersion: 2, ...built.data });
        }
        return c.json({ error: "Season or game not found" }, 404);
      }

      const result = await getPublicGameCompetitionReceipts(
        db,
        seasonIdOrSlug,
        gameIdOrSlug,
      );
      return result ? c.json({ schemaVersion: 2, ...result }) : c.json({ error: "Season or game not found" }, 404);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/seasons/:seasonIdOrSlug/games", async c => {
    c.header("Cache-Control", "private, no-store");
    const param = c.req.param("seasonIdOrSlug").trim();
    let query: ReturnType<typeof parsePublicSeasonGamesQuery>;
    try {
      // Validate query shape before touching S3 or waking PostgreSQL.
      query = parsePublicSeasonGamesQuery(new URL(c.req.url).searchParams);
    } catch (error) {
      if (error instanceof InvalidSeasonGamesQueryError) {
        return c.json({ error: error.message }, 400);
      }
      throw error;
    }
    try {
      if (!query.cursor && query.limit === PUBLIC_SEASON_GAME_PAGE_SIZE) {
        const cachedBundle = await tryReadPublicSeasonBundleByIdOrSlugFromStore(param, {
          ...storeOptions,
          ...(options.now ? { now: options.now } : {}),
        });
        if (cachedBundle?.dashboard) {
          const nextCursor = cachedBundle.gamesNextCursor !== undefined
            ? cachedBundle.gamesNextCursor
            : cachedBundle.games.length < PUBLIC_SEASON_GAME_PAGE_SIZE
              ? null
              : undefined;
          if (nextCursor !== undefined) {
            c.header(PROJECTION_HEADER, "hit");
            c.header(DATABASE_STATE_HEADER, "bypassed");
            return c.json({
              seasonId: cachedBundle.dashboard.season.id,
              games: cachedBundle.games,
              nextCursor,
            });
          }
        }
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const result = await getPublicSeasonGames(db, param, query);
      if (!result) return c.json({ error: "Season not found" }, 404);
      if (!query.cursor && query.limit === PUBLIC_SEASON_GAME_PAGE_SIZE) {
        // Rebuild the canonical slug bundle before publishing seasons/index.json
        // under the "season-bundle" lock so a first-page games miss can never
        // reattach a fresh index to a stale by-slug dashboard.
        await refreshPublicSeasonBundleSnapshot(db, result.seasonId, {
          ...storeOptions,
          ...(options.now ? { now: options.now } : {}),
        });
      }
      return c.json(result);
    } catch (error) {
      if (error instanceof InvalidSeasonGamesQueryError) {
        return c.json({ error: error.message }, 400);
      }
      return handleWakeError(c, error);
    }
  });

  app.get("/api/seasons/:seasonIdOrSlug/agents/:agentId", requireAuth(db), async (c) => {
    const user = c.get("user")!;
    const result = await getOwnedAgentSeasonAnalysis(db, {
      seasonIdOrSlug: c.req.param("seasonIdOrSlug"),
      agentId: c.req.param("agentId"),
      ownerId: user.id,
    });
    return result ? c.json(result) : c.json({ error: "Owned agent or season not found" }, 404);
  });

  app.get("/api/seasons/:seasonIdOrSlug/export", requireAuth(db), async (c) => {
    const format = c.req.query("format") ?? "json";
    if (format !== "json" && format !== "csv") {
      return c.json({ error: "format must be json or csv" }, 400);
    }
    const requestedLimit = Number(c.req.query("limit"));
    const result = await exportOwnedSeasonReceipts(db, {
      seasonIdOrSlug: c.req.param("seasonIdOrSlug"),
      ownerId: c.get("user")!.id,
      ...(c.req.query("agentId") ? { agentId: c.req.query("agentId") } : {}),
      format,
      ...(Number.isFinite(requestedLimit) && requestedLimit > 0 ? { limit: requestedLimit } : {}),
    });
    if (!result) return c.json({ error: "Season not found" }, 404);
    c.header("Content-Type", result.contentType);
    c.header("Content-Disposition", `attachment; filename="${result.filename}"`);
    c.header("X-Export-Row-Count", String(result.rowCount));
    c.header("X-Export-Truncated", String(result.truncated));
    return c.body(result.body);
  });

  app.get(
    "/api/admin/seasons/:seasonIdOrSlug/diagnostics",
    requireAuth(db),
    requirePermission("view_admin"),
    async (c) => {
      const diagnostics = await getProducerSeasonDiagnostics(db, c.req.param("seasonIdOrSlug"));
      if (!diagnostics) return c.json({ error: "Season not found" }, 404);
      const enrollment = await readSeasonEnrollment(db, { id: diagnostics.seasonId, status: diagnostics.season.status }, true, options.now?.());
      return c.json({ ...diagnostics, enrollment });
    },
  );

  app.post(
    "/api/admin/seasons",
    requireAuth(db),
    requirePermission("manage_seasons"),
    async (c) => {
      const body = await parseJsonBody(c, "POST /api/admin/seasons");
      if (!body) return c.json({ error: "Invalid JSON body" }, 400);
      try {
        const season = await createSeason(db, {
          slug: String(body.slug ?? ""),
          name: String(body.name ?? ""),
          createdById: c.get("user")!.id,
          admissionStartsAt: nullableText(body.admissionStartsAt),
          admissionClosesAt: nullableText(body.admissionClosesAt),
        });
        await refreshPublicProjectionsBestEffort(db, {
          kind: "season_changed",
          seasonId: season.id,
          seasonSlug: season.slug,
        });
        return c.json({ schemaVersion: 1, season }, 201);
      } catch (error) {
        return seasonError(c, error);
      }
    },
  );

  app.get(
    "/api/admin/seasons/:seasonId/model-manifest",
    requireAuth(db),
    requirePermission("manage_seasons"),
    async (c) => {
      try {
        return c.json({
          schemaVersion: 1,
          modelManifest: await readSeasonModelManifest(db, c.req.param("seasonId")),
        });
      } catch (error) {
        return seasonError(c, error);
      }
    },
  );

  app.put(
    "/api/admin/seasons/:seasonId/model-manifest",
    requireAuth(db),
    requirePermission("manage_seasons"),
    async (c) => {
      const body = await parseJsonBody(c, "PUT /api/admin/seasons/:seasonId/model-manifest");
      if (!body || typeof body !== "object" || Array.isArray(body)
        || Object.keys(body).length !== 1 || !Object.hasOwn(body, "modelManifest")) {
        return c.json({ error: "Provide modelManifest as a provider route or null." }, 400);
      }
      const modelManifest = (body as Record<string, unknown>).modelManifest;
      try {
        return c.json({
          schemaVersion: 1,
          modelManifest: await updateSeasonModelManifest(db, c.req.param("seasonId"), modelManifest),
        });
      } catch (error) {
        return seasonError(c, error);
      }
    },
  );

  app.post(
    "/api/admin/seasons/:seasonId/close",
    requireAuth(db),
    requirePermission("manage_seasons"),
    async (c) => {
      try {
        const seasonId = c.req.param("seasonId");
        const season = await closeSeason(db, seasonId);
        await refreshPublicProjectionsBestEffort(db, {
          kind: "season_changed",
          seasonId,
          seasonSlug: season.slug,
        });
        return c.json({ schemaVersion: 1, season });
      } catch (error) {
        return seasonError(c, error);
      }
    },
  );

  app.post(
    "/api/admin/seasons/:seasonId/finalize",
    requireAuth(db),
    requirePermission("manage_seasons"),
    async (c) => {
      try {
        const seasonId = c.req.param("seasonId");
        const honors = await finalizeSeason(db, seasonId);
        const awards = await reconcileSeasonAwards(db, seasonId, c.get("user")!.id);
        await refreshPublicProjectionsBestEffort(db, {
          kind: "season_changed",
          seasonId,
        });
        return c.json({ schemaVersion: 1, honors, awards });
      } catch (error) {
        return seasonError(c, error);
      }
    },
  );

  app.get("/api/admin/seasons/:seasonId/awards", requireAuth(db), requirePermission("manage_seasons"), async c => {
    try { return c.json({ grants: await previewSeasonAwards(db, c.req.param("seasonId")) }); }
    catch (error) { return seasonError(c, error); }
  });
  app.post("/api/admin/seasons/:seasonId/awards/reconcile", requireAuth(db), requirePermission("manage_seasons"), async c => {
    try {
      const seasonId = c.req.param("seasonId");
      const result = await reconcileSeasonAwards(db, seasonId, c.get("user")!.id);
      await refreshPublicProjectionsBestEffort(db, { kind: "season_changed", seasonId });
      return c.json(result);
    }
    catch (error) { return seasonError(c, error); }
  });
  return app;
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function seasonError(c: Context, error: unknown): Response {
  if (error instanceof SeasonStateError) {
    const status = error.code === "season_not_found" ? 404 : error.code === "invalid_state" ? 409 : 400;
    return c.json({ error: error.message, code: error.code }, status);
  }
  if (isPostgresUniqueViolation(error, "seasons_slug_unique")) {
    return c.json({
      error: "A season already uses that slug.",
      code: "season_slug_conflict",
    }, 409);
  }
  throw error;
}
