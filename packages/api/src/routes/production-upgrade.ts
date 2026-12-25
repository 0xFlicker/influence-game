import { Hono } from "hono";
import { isTransientDatabaseWakeError, type DrizzleDB } from "../db/index.js";
import { isDynamoAuthUnavailableError } from "../lib/aws-dynamodb-auth-state.js";
import { requireAuth, type AuthEnv } from "../middleware/auth.js";
import {
  authStateUnavailableResponse,
  databaseWakingResponse,
} from "../middleware/database-wake.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import {
  enqueueGameProductionUpgrade,
  ProductionUpgradeError,
  quoteGameProductionUpgrade,
} from "../services/production-upgrade.js";
import { refreshPublicProjectionsBestEffort } from "../services/public-read-projections.js";
import { readUserProductionTasksZeroWake } from "../services/shell-state-sync.js";

type ProductionUpgradeRouteEnv = AuthEnv & {
  Bindings: { allowAudioPreparation?: () => void };
};

export interface ProductionUpgradeRouteOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  now?: () => number;
}

export function createProductionUpgradeRoutes(
  db: DrizzleDB,
  options: ProductionUpgradeRouteOptions = {},
) {
  const app = new Hono<ProductionUpgradeRouteEnv>();

  app.onError((error, c) => {
    if (error instanceof ProductionUpgradeError) {
      return c.json(
        {
          error: error.message,
          code: error.code,
          ...(error.details ? { ...error.details } : {}),
        },
        error.status,
      );
    }
    if (isTransientDatabaseWakeError(error)) {
      options.onDatabaseWakeFailure?.();
      return databaseWakingResponse(c, error);
    }
    if (isDynamoAuthUnavailableError(error)) {
      return authStateUnavailableResponse(c, error);
    }
    console.error("[production-upgrade] unhandled route error:", error);
    return c.json({ error: "Production upgrade request failed." }, 500);
  });

  app.get("/api/games/:id/production-upgrade/quote", requireAuth(db), async (c) => {
    const quote = await quoteGameProductionUpgrade(
      db,
      c.req.param("id"),
      c.get("user").id,
    );
    c.header("Cache-Control", "private, no-store");
    return c.json(quote);
  });

  app.post("/api/games/:id/production-upgrade", requireAuth(db), async (c) => {
    const body = await parseJsonBody(c, "POST /api/games/:id/production-upgrade");
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Invalid JSON body.", code: "invalid_request" }, 400);
    }
    const record = body as Record<string, unknown>;
    const allowedKeys = new Set([
      "includeVisuals",
      "includeAudio",
      "planHash",
      "requestId",
    ]);
    if (Object.keys(record).some((key) => !allowedKeys.has(key))) {
      return c.json(
        { error: "Unexpected fields in production upgrade request.", code: "invalid_request" },
        400,
      );
    }
    if (
      typeof record.includeVisuals !== "boolean" ||
      typeof record.includeAudio !== "boolean" ||
      typeof record.planHash !== "string" ||
      typeof record.requestId !== "string"
    ) {
      return c.json(
        {
          error: "includeVisuals, includeAudio, planHash, and requestId are required.",
          code: "invalid_request",
        },
        400,
      );
    }
    if (record.includeAudio) {
      c.env?.allowAudioPreparation?.();
    }
    const result = await enqueueGameProductionUpgrade(
      db,
      c.req.param("id"),
      c.get("user").id,
      {
        includeVisuals: record.includeVisuals,
        includeAudio: record.includeAudio,
        planHash: record.planHash,
        requestId: record.requestId,
      },
    );
    await refreshPublicProjectionsBestEffort(db, {
      kind: "game_changed",
      gameId: result.gameId,
      gameSlug: result.gameSlug,
    });
    c.header("Cache-Control", "private, no-store");
    return c.json(result, 202);
  });

  app.get("/api/billing/production-tasks", requireAuth(db, {
    ensureDatabaseReady: options.ensureDatabaseReady,
  }), async (c) => {
    const tasks = await readUserProductionTasksZeroWake(db, c.get("user").id, {
      ensureDatabaseReady: options.ensureDatabaseReady,
      ...(options.now ? { nowMs: options.now() } : {}),
    });
    c.header("Cache-Control", "private, no-store");
    return c.json(tasks);
  });

  return app;
}
