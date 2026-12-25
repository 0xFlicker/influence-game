import { loadPayloads } from "../services/payload-storage.js";
import { readWerewolfVisualPause, werewolfVisualPause } from "../services/werewolf-visual-policy.js";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { and, count, desc, eq, ilike, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { replayWerewolf, projectWerewolfView, WerewolfRulesVersionError } from "@influence/engine/werewolf";
import { schema, type DrizzleDB } from "../db/index.js";
import { refreshPublicProjectionsBestEffort } from "../services/public-read-projections.js";
import { getPermissionsForUser } from "../db/rbac.js";
import { requireAuth, requirePermission, type AuthEnv } from "../middleware/auth.js";
import { readWerewolfEvents } from "../services/werewolf-games.js";
import { getAdminGameCostDetail } from "../services/admin-game-cost-detail.js";
import { getGameCostSummaryMap } from "../services/provider-cost-accounting.js";
import { flushDirtyWatchStatsForAdminBestEffort, getGameWatchStatsMap } from "../services/watch-tracking.js";
import { isProviderSuspendedGame } from "../services/game-resume.js";
import { readVisualRenderAccounting } from "../services/visual-render-journal.js";

export function createWerewolfAdminRoutes(db: DrizzleDB) {
  const app = new Hono<AuthEnv>();
  const root = "/api/admin/werewolf";
  const access = createMiddleware<AuthEnv>(async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const current = await getPermissionsForUser(db, c.get("user").id);
    c.set("userRoles", current.roles); c.set("userPermissions", current.permissions);
    if (!current.permissions.includes("view_admin") && !current.roles.some(role => role === "producer" || role === "sysop")) return c.json({ error: "Admin or production access required" }, 403);
    await next();
  });
  app.use(root, requireAuth(db), access);
  app.use(`${root}/*`, requireAuth(db), access);
  app.onError((error, c) => {
    if (error instanceof WerewolfRulesVersionError) return c.json({ error: error.message }, 409);
    console.error("[werewolf-admin]", error);
    return c.json({ error: "Werewolf administration could not complete this request. Refresh to check saved state." }, 500);
  });
  app.get(root, async c => {
    const sortParam = c.req.query("sort") === "most_watched" ? "most_watched" : "newest";
    const statusParam = c.req.query("status")?.trim() ?? "";
    const visibilityParam = c.req.query("visibility")?.trim() ?? "";
    const queryParam = c.req.query("q")?.trim() ?? "";

    // Flush pending cloud view counts before SQL ordering when sorting by views so
    // older high-view games rank accurately prior to pagination.
    if (sortParam === "most_watched") {
      await flushDirtyWatchStatsForAdminBestEffort(db);
    }

    const conditions: SQL[] = [eq(schema.games.gameKind, "werewolf")];
    if (statusParam && statusParam !== "all" && ["waiting", "in_progress", "suspended", "completed", "cancelled"].includes(statusParam)) {
      conditions.push(eq(schema.games.status, statusParam as typeof schema.games.$inferSelect.status));
    }
    if (visibilityParam === "hidden") {
      conditions.push(isNotNull(schema.games.hiddenAt));
    } else if (visibilityParam === "visible") {
      conditions.push(isNull(schema.games.hiddenAt));
    }
    if (queryParam.length > 0) {
      const escaped = queryParam.replace(/[\\%_]/g, "\\$&");
      const pattern = `%${escaped}%`;
      conditions.push(or(ilike(schema.games.slug, pattern), ilike(schema.games.id, pattern))!);
    }

    const games = sortParam === "most_watched"
      ? (
          await db
            .select({ game: schema.games })
            .from(schema.games)
            .leftJoin(schema.gameWatchStats, eq(schema.gameWatchStats.gameId, schema.games.id))
            .where(and(...conditions))
            .orderBy(
              desc(sql<number>`coalesce(${schema.gameWatchStats.viewCount}, 0)`),
              desc(schema.games.createdAt),
              desc(schema.games.id),
            )
            .limit(100)
        ).map((row) => row.game)
      : await db
          .select()
          .from(schema.games)
          .where(and(...conditions))
          .orderBy(desc(schema.games.createdAt), desc(schema.games.id))
          .limit(100);
    const ids = games.map(g => g.id);
    const permissions = c.get("userPermissions") ?? [];
    const canReadTrailer = permissions.includes("view_admin") || permissions.includes("manage_roles");
    const waitingIds = games.filter(g => g.status === "waiting").map(g => g.id);
    const [[costs, jobs, watchStats], seats, houseCutRows, trailerRows, productionCostRows] = await Promise.all([
      loadPayloads(Promise.all([
        getGameCostSummaryMap(db, ids),
        ids.length ? db.select().from(schema.visualRepairJobs).where(inArray(schema.visualRepairJobs.gameId, ids)) : [],
        getGameWatchStatsMap(db, ids, { flushDirty: sortParam !== "most_watched" }),
      ])),
      waitingIds.length
        ? db.select({ gameId: schema.werewolfLobbySeats.gameId, total: count() }).from(schema.werewolfLobbySeats).where(inArray(schema.werewolfLobbySeats.gameId, waitingIds)).groupBy(schema.werewolfLobbySeats.gameId)
        : Promise.resolve([]),
      ids.length
        ? db.select({
            gameId: schema.houseCutJobs.gameId,
            audience: schema.houseCutJobs.audience,
            status: schema.houseCutJobs.status,
          }).from(schema.houseCutJobs).where(inArray(schema.houseCutJobs.gameId, ids))
        : Promise.resolve([]),
      ids.length && canReadTrailer
        ? db.select({
            gameId: schema.gamePostgameMedia.gameId,
            status: schema.gamePostgameMedia.status,
            renderVersion: schema.gamePostgameMedia.renderVersion,
            currentReadyRenderVersion: schema.gamePostgameMedia.currentReadyRenderVersion,
            failureCategory: schema.gamePostgameMedia.failureCategory,
          }).from(schema.gamePostgameMedia).where(and(
            inArray(schema.gamePostgameMedia.gameId, ids),
            eq(schema.gamePostgameMedia.mediaType, "house_highlights_trailer"),
          ))
        : Promise.resolve([]),
      ids.length
        ? db.select({
            gameId: schema.visualRenderOperations.gameId,
            knownCostMicrousd: sql<number>`COALESCE(SUM(COALESCE(${schema.visualRenderAttempts.costMicrousd}, 0)), 0)::bigint`,
            attemptCount: sql<number>`COUNT(*)::int`,
            unpricedAttempts: sql<number>`COUNT(*) FILTER (WHERE ${schema.visualRenderAttempts.costMicrousd} IS NULL)::int`,
          })
            .from(schema.visualRenderAttempts)
            .innerJoin(schema.visualRenderOperations, eq(schema.visualRenderAttempts.operationId, schema.visualRenderOperations.id))
            .where(inArray(schema.visualRenderOperations.gameId, ids))
            .groupBy(schema.visualRenderOperations.gameId)
        : Promise.resolve([]),
    ]);
    const joined = new Map(seats.map(row => [row.gameId, row.total]));
    const houseCutsByGameId = new Map<string, Map<string, string>>();
    for (const row of houseCutRows) {
      let byAudience = houseCutsByGameId.get(row.gameId);
      if (!byAudience) {
        byAudience = new Map();
        houseCutsByGameId.set(row.gameId, byAudience);
      }
      byAudience.set(row.audience, row.status);
    }
    const trailerByGameId = new Map(trailerRows.map(row => [row.gameId, row]));
    const productionCostByGameId = new Map(productionCostRows.map(row => [row.gameId, {
      knownCostMicrousd: Number(row.knownCostMicrousd ?? 0),
      attemptCount: Number(row.attemptCount ?? 0),
      unpricedAttempts: Number(row.unpricedAttempts ?? 0),
    }]));
    const rows = await Promise.all(games.map(async game => {
      let progress: { day: number; phase: string } | null = null;
      let error: string | null = null;
      try { if (!game.startedAt) progress = { day: 0, phase: game.status }; else { const state = replayWerewolf(await readWerewolfEvents(db, game.id)); progress = { day: state.day, phase: state.phase }; } }
      catch (cause) { error = cause instanceof Error ? cause.message : "Game state unavailable"; }
      const watch = watchStats.get(game.id);
      const houseCuts = game.status === "completed" && !game.hiddenAt ? (() => {
        const statuses = houseCutsByGameId.get(game.id);
        const mystery = statuses?.get("mystery") ?? "missing";
        const omniscient = statuses?.get("omniscient") ?? "missing";
        let ready = 0, failed = 0, pending = 0, missing = 0;
        for (const status of [mystery, omniscient]) {
          if (status === "ready") ready += 1;
          else if (status === "failed") failed += 1;
          else if (status === "queued" || status === "running") pending += 1;
          else missing += 1;
        }
        return { ready, failed, pending, missing, total: 2, audiences: { mystery, omniscient } };
      })() : null;
      const trailerRow = trailerByGameId.get(game.id);
      const trailer = canReadTrailer && game.status === "completed" ? {
        status: trailerRow?.status ?? "not_requested",
        hasReady: Boolean(trailerRow?.currentReadyRenderVersion),
        renderVersion: trailerRow?.renderVersion ?? null,
        currentReadyRenderVersion: trailerRow?.currentReadyRenderVersion ?? null,
        failureCategory: trailerRow?.failureCategory ?? null,
      } : null;
      const productionCost = productionCostByGameId.get(game.id) ?? { knownCostMicrousd: 0, attemptCount: 0, unpricedAttempts: 0 };
      let visualRecoveryEligible = game.status === "completed";
      if (!visualRecoveryEligible && game.status === "suspended" && game.startedAt && !error) {
        try {
          visualRecoveryEligible = Boolean(await readWerewolfVisualPause(db, game.id));
        } catch (cause) {
          if (cause instanceof SyntaxError || cause instanceof TypeError || (cause instanceof Error && [
            "Paused visual boundary changed",
            "Paused scene is not at the canonical frontier",
            "Paused wolf form is not at the canonical frontier",
          ].includes(cause.message))) {
            visualRecoveryEligible = false;
          } else {
            throw cause;
          }
        }
      }
      return { id: game.id, slug: game.slug, status: game.status, createdAt: game.createdAt, playerCount: game.maxPlayers, joinedPlayers: game.status === "waiting" ? joined.get(game.id) ?? 0 : game.maxPlayers, hidden: Boolean(game.hiddenAt), progress, error,
        viewCount: watch?.viewCount ?? 0,
        cost: costs.get(game.id) ?? null, productionCost, houseCuts, trailer, visualRecoveryEligible,
        production: { active: jobs.filter(j => j.gameId === game.id && ["queued", "rendering", "verifying"].includes(j.status)).length,
          failed: jobs.filter(j => j.gameId === game.id && j.status === "failed").length } };
    }));
    return c.json(rows);
  });
  app.get(`${root}/:id`, async c => {
    const id = c.req.param("id");
    const [game] = await db.select().from(schema.games).where(and(eq(schema.games.gameKind, "werewolf"), or(eq(schema.games.id, id), eq(schema.games.slug, id))));
    if (!game) return c.json({ error: "Werewolf game not found" }, 404);
    if (!game.startedAt) return c.json({ error: "This game has not started. Open its Werewolf casting lobby.", href: `/games/${encodeURIComponent(game.slug)}` }, 409);
    const state = replayWerewolf(await readWerewolfEvents(db, game.id));
    const parsedConfig = JSON.parse(game.config) as Record<string, unknown>;
    const latestOwner = game.status === "suspended"
      ? (await db.select({ failureReason: schema.gameRunOwners.failureReason })
          .from(schema.gameRunOwners)
          .where(eq(schema.gameRunOwners.gameId, game.id))
          .orderBy(desc(schema.gameRunOwners.createdAt))
          .limit(1))[0]
      : undefined;
    const roles = c.get("userRoles") ?? [], permissions = c.get("userPermissions") ?? [];
    return c.json({ id: game.id, slug: game.slug, status: game.status, visualPaused: Boolean(werewolfVisualPause(parsedConfig)),
      providerSuspended: isProviderSuspendedGame({
        status: game.status,
        config: parsedConfig,
        latestOwnerFailureReason: latestOwner?.failureReason,
        hasSettlementOrResult: Boolean(state.outcome),
      }),
      hidden: Boolean(game.hiddenAt), createdAt: game.createdAt, endedAt: game.endedAt,
      snapshot: (() => { const view = projectWerewolfView(state, "omniscient"); return { rulesVersion: view.rulesVersion, day: view.day, phase: view.phase, cursor: view.cursor, players: view.players, outcome: view.outcome }; })(),
      capabilities: { stop: game.status === "in_progress" && permissions.includes("stop_game"), visibility: permissions.includes("hide_game"), production: roles.includes("producer") } });
  });
  app.get(`${root}/:id/activity`, async c => {
    const [game] = await db.select({ id: schema.games.id }).from(schema.games).where(and(eq(schema.games.gameKind, "werewolf"), eq(schema.games.id, c.req.param("id"))));
    if (!game) return c.json({ error: "Werewolf game not found" }, 404);
    return c.json(projectWerewolfView(replayWerewolf(await readWerewolfEvents(db, game.id)), "omniscient"));
  });
  app.get(`${root}/:id/costs`, async c => {
    const [game] = await db.select().from(schema.games).where(and(eq(schema.games.id, c.req.param("id")), eq(schema.games.gameKind, "werewolf")));
    if (!game) return c.json({ error: "Werewolf game not found" }, 404);
    const [gameplay, production] = await Promise.all([getAdminGameCostDetail(db, game.id), readVisualRenderAccounting(db, game.id)]);
    if (!gameplay.ok) return c.json({ error: gameplay.error }, gameplay.statusCode);
    return c.json({ gameplay: gameplay.detail, production: { knownCostMicrousd: production.knownCostMicrousd,
      unpricedAttempts: production.unpricedAttempts, uncertainAttempts: production.uncertainAttempts,
      attempts: production.attempts.map(a => ({ id: a.id, provider: a.provider, model: a.model, status: a.status, costMicrousd: a.costMicrousd })) } });
  });
  app.patch(`${root}/:id/visibility`, requirePermission("hide_game"), async c => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || !("hidden" in body) || typeof body.hidden !== "boolean") return c.json({ error: "A boolean hidden value is required" }, 400);
    const rows = await db.update(schema.games).set({ hiddenAt: body.hidden ? new Date().toISOString() : null })
      .where(and(eq(schema.games.id, c.req.param("id")), eq(schema.games.gameKind, "werewolf"))).returning({ id: schema.games.id, slug: schema.games.slug });
    if (rows.length) {
      await refreshPublicProjectionsBestEffort(db, {
        kind: body.hidden ? "game_hidden" : "game_changed",
        gameId: rows[0]!.id,
        gameSlug: rows[0]!.slug,
      });
      const { syncUsersShellStateForGameBestEffort } = await import("../services/shell-state-sync.js");
      await syncUsersShellStateForGameBestEffort(db, rows[0]!.id, {
        nextActions: true,
        ownerLearning: true,
        productionTasks: true,
      });
      return c.json({ hidden: body.hidden });
    }
    return c.json({ error: "Werewolf game not found" }, 404);
  });
  return app;
}
