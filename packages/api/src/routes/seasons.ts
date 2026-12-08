import { previewSeasonAwards, reconcileSeasonAwards } from "../services/season-awards.js";
import { Hono, type Context } from "hono";
import { isTransientDatabaseWakeError, type DrizzleDB } from "../db/index.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import { isPostgresUniqueViolation } from "../lib/postgres-errors.js";
import { requireAuth, requirePermission, type AuthEnv } from "../middleware/auth.js";
import { DATABASE_STATE_HEADER, databaseWakingResponse } from "../middleware/database-wake.js";
import {
  exportOwnedSeasonReceipts,
  getOwnedAgentSeasonAnalysis,
  getProducerSeasonDiagnostics,
  getPublicGameCompetitionReceipts,
  getPublicSeasonDashboard,
  getPublicSeasonGames,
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
  isValidProjectionSlug,
  readPublicSeasonBundleSnapshot,
  readPublicSeasonsIndexSnapshot,
  refreshPublicProjectionsBestEffort,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { PROJECTION_HEADER } from "./public-snapshots.js";

export interface SeasonRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  store?: PublicProjectionStore;
}

export function createSeasonRoutes(db: DrizzleDB, options: SeasonRoutesOptions = {}) {
  const app = new Hono<AuthEnv>();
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

  app.get("/api/seasons", async (c) => {
    try {
      const result = await readPublicSeasonsIndexSnapshot(db, readOptions);
      c.header(PROJECTION_HEADER, result.source);
      c.header(DATABASE_STATE_HEADER, result.dbState);
      return c.json({
        schemaVersion: 1,
        seasons: result.data.seasons,
      });
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/seasons/:seasonIdOrSlug", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const param = c.req.param("seasonIdOrSlug").trim();
    try {
      if (isValidProjectionSlug(param)) {
        const bundle = await readPublicSeasonBundleSnapshot(db, param, readOptions);
        if (bundle.data.dashboard && bundle.data.dashboard.season.slug === param) {
          c.header(PROJECTION_HEADER, bundle.source);
          c.header(DATABASE_STATE_HEADER, bundle.dbState);
          return c.json(bundle.data.dashboard);
        }
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const dashboard = await getPublicSeasonDashboard(db, param);
      if (!dashboard) return c.json({ error: "Season not found" }, 404);
      const enrollment = await readSeasonEnrollment(db, dashboard.season, false);
      return c.json({ ...dashboard, enrollment });
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/seasons/:seasonIdOrSlug/games/:gameIdOrSlug/receipts", async (c) => {
    const result = await getPublicGameCompetitionReceipts(
      db,
      c.req.param("seasonIdOrSlug"),
      c.req.param("gameIdOrSlug"),
    );
    return result ? c.json({ schemaVersion: 2, ...result }) : c.json({ error: "Season or game not found" }, 404);
  });

  app.get("/api/seasons/:seasonIdOrSlug/games", async c => {
    c.header("Cache-Control", "private, no-store");
    const param = c.req.param("seasonIdOrSlug").trim();
    try {
      if (isValidProjectionSlug(param)) {
        const bundle = await readPublicSeasonBundleSnapshot(db, param, readOptions);
        if (bundle.data.dashboard && bundle.data.dashboard.season.slug === param) {
          c.header(PROJECTION_HEADER, bundle.source);
          c.header(DATABASE_STATE_HEADER, bundle.dbState);
          return c.json({ seasonId: bundle.data.dashboard.season.id, games: bundle.data.games });
        }
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const result = await getPublicSeasonGames(db, param);
      return result ? c.json(result) : c.json({ error: "Season not found" }, 404);
    } catch (error) {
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
      const enrollment = await readSeasonEnrollment(db, { id: diagnostics.seasonId, status: diagnostics.season.status }, true);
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
