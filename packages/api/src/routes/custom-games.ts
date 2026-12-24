import { Hono } from "hono";
import type { DrizzleDB } from "../db/index.js";
import { requireAuth, requireRole, type AuthEnv } from "../middleware/auth.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import {
  cancelSelfServeCustomLobby,
  createSelfServeCustomGame,
  CustomGameHostingError,
  fillSelfServeCustomGame,
  operatorReleaseSuspendedGameCredits,
  quoteSelfServeCustomGame,
  readCustomGameHostStatus,
  startSelfServeCustomGame,
  type CreateSelfServeCustomGameInput,
} from "../services/custom-game-hosting.js";
import { reclaimExpiredSuspendedGameCredits } from "../services/frontier-seat-billing.js";

export function createCustomGameRoutes(db: DrizzleDB) {
  const app = new Hono<AuthEnv>();

  app.onError((error, c) => {
    if (error instanceof CustomGameHostingError) {
      return c.json(
        {
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
          ...(error.details ? { details: error.details } : {}),
        },
        error.status,
      );
    }
    console.error("[custom-games] unhandled route error:", error);
    return c.json({ error: "Custom game request failed." }, 500);
  });

  app.get("/api/custom-games/quote", requireAuth(db), async (c) => {
    const gameKind = c.req.query("gameKind");
    const rawCount = c.req.query("playerCount");
    if (gameKind !== "influence" && gameKind !== "werewolf") {
      return c.json({ error: "gameKind must be 'influence' or 'werewolf'." }, 400);
    }
    const playerCount = Number(rawCount);
    if (!Number.isInteger(playerCount)) {
      return c.json({ error: "playerCount must be an integer." }, 400);
    }
    try {
      await reclaimExpiredSuspendedGameCredits(db, { userId: c.get("user").id });
    } catch (error) {
      console.warn("[custom-games] Best-effort suspended credit reclaim failed on quote:", error);
    }
    const quote = await quoteSelfServeCustomGame(db, c.get("user").id, {
      gameKind,
      playerCount,
    });
    c.header("Cache-Control", "no-store");
    return c.json(quote);
  });

  app.post("/api/custom-games", requireAuth(db), async (c) => {
    const body = await parseJsonBody(c, "POST /api/custom-games");
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    try {
      await reclaimExpiredSuspendedGameCredits(db, { userId: c.get("user").id });
    } catch (error) {
      console.warn("[custom-games] Best-effort suspended credit reclaim failed on create:", error);
    }
    const created = await createSelfServeCustomGame(
      db,
      c.get("user").id,
      body as unknown as CreateSelfServeCustomGameInput,
    );
    return c.json(created, 201);
  });

  app.get("/api/custom-games/:id/host-status", requireAuth(db), async (c) => {
    const status = await readCustomGameHostStatus(
      db,
      c.get("user").id,
      c.req.param("id"),
    );
    c.header("Cache-Control", "no-store");
    return c.json(status);
  });

  app.post("/api/custom-games/:id/fill", requireAuth(db), async (c) => {
    const result = await fillSelfServeCustomGame(
      db,
      c.get("user").id,
      c.req.param("id"),
    );
    return c.json(result);
  });

  app.post("/api/custom-games/:id/start", requireAuth(db), async (c) => {
    try {
      await reclaimExpiredSuspendedGameCredits(db, { userId: c.get("user").id });
    } catch (error) {
      console.warn("[custom-games] Best-effort suspended credit reclaim failed on start:", error);
    }
    const result = await startSelfServeCustomGame(
      db,
      c.get("user").id,
      c.req.param("id"),
    );
    return c.json(result);
  });

  app.post("/api/custom-games/:id/cancel", requireAuth(db), async (c) => {
    const result = await cancelSelfServeCustomLobby(
      db,
      c.get("user").id,
      c.req.param("id"),
    );
    return c.json(result);
  });

  app.post(
    "/api/admin/games/:id/release-credits",
    requireAuth(db),
    requireRole("admin", "sysop"),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const reason =
        body && typeof body === "object" && typeof (body as Record<string, unknown>).reason === "string"
          ? String((body as Record<string, unknown>).reason).trim().slice(0, 120) || "operator_credit_release"
          : "operator_credit_release";
      const result = await operatorReleaseSuspendedGameCredits(
        db,
        c.req.param("id"),
        reason,
      );
      return c.json(result);
    },
  );

  app.post(
    "/api/admin/billing/reclaim-suspended-credits",
    requireAuth(db),
    requireRole("admin", "sysop"),
    async (c) => {
      const result = await reclaimExpiredSuspendedGameCredits(db);
      return c.json(result);
    },
  );

  return app;
}
