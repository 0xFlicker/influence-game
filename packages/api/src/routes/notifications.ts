import { Hono } from "hono";
import { isTransientDatabaseWakeError, type DrizzleDB } from "../db/index.js";
import type { GameResultsNotificationMode } from "../db/schema.js";
import { isDynamoAuthUnavailableError } from "../lib/aws-dynamodb-auth-state.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import { requireAuth, type AuthEnv } from "../middleware/auth.js";
import {
  authStateUnavailableResponse,
  databaseWakingResponse,
} from "../middleware/database-wake.js";
import {
  deletePushSubscription,
  GAME_RESULTS_NOTIFICATION_MODES,
  getNotificationSettings,
  NotificationValidationError,
  sendTestPushToUser,
  unsubscribePushEndpoint,
  updateNotificationPreferences,
  upsertPushSubscription,
} from "../services/browser-notifications.js";
import { readAccountNextActionSummaryZeroWake } from "../services/shell-state-sync.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface NotificationRouteOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  now?: () => number;
}

export function createNotificationRoutes(
  db: DrizzleDB,
  options: NotificationRouteOptions = {},
) {
  const app = new Hono<AuthEnv>();

  app.onError((error, c) => {
    if (isTransientDatabaseWakeError(error)) {
      options.onDatabaseWakeFailure?.();
      return databaseWakingResponse(c, error);
    }
    if (isDynamoAuthUnavailableError(error)) {
      return authStateUnavailableResponse(c, error);
    }
    throw error;
  });

  app.use("/api/notifications/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });

  app.use("/api/account/next-actions", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });

  app.get("/api/account/next-actions", requireAuth(db, {
    ensureDatabaseReady: options.ensureDatabaseReady,
  }), async (c) => {
    const userId = c.get("user").id;
    const summary = await readAccountNextActionSummaryZeroWake(db, userId, {
      ensureDatabaseReady: options.ensureDatabaseReady,
      ...(options.now ? { now: new Date(options.now()) } : {}),
    });
    return c.json(summary);
  });

  app.get("/api/notifications/preferences", requireAuth(db), async (c) => {
    const userId = c.get("user").id;
    const currentEndpoint = c.req.header("X-Push-Endpoint")?.trim() || null;
    const settings = await getNotificationSettings(db, userId, { currentEndpoint });
    return c.json(settings);
  });

  app.patch("/api/notifications/preferences", requireAuth(db), async (c) => {
    const body = await parseJsonBody(c, "PATCH /api/notifications/preferences");
    if (!body) {
      return c.json({ error: "Invalid JSON payload", code: "invalid_json" }, 400);
    }

    const patch: {
      browserPushEnabled?: boolean;
      gameResultsMode?: GameResultsNotificationMode;
      seasonalDrawEnabled?: boolean;
      reviewReadyEnabled?: boolean;
      reviewRemindersEnabled?: boolean;
    } = {};

    if (body.browserPushEnabled !== undefined) {
      if (typeof body.browserPushEnabled !== "boolean") {
        return c.json({ error: "browserPushEnabled must be a boolean", code: "invalid_input" }, 400);
      }
      patch.browserPushEnabled = body.browserPushEnabled;
    }
    if (body.gameResultsMode !== undefined) {
      if (
        typeof body.gameResultsMode !== "string"
        || !GAME_RESULTS_NOTIFICATION_MODES.has(body.gameResultsMode as GameResultsNotificationMode)
      ) {
        return c.json({ error: "gameResultsMode must be off, all, top_3, or wins_only", code: "invalid_input" }, 400);
      }
      patch.gameResultsMode = body.gameResultsMode as GameResultsNotificationMode;
    }
    if (body.seasonalDrawEnabled !== undefined) {
      if (typeof body.seasonalDrawEnabled !== "boolean") {
        return c.json({ error: "seasonalDrawEnabled must be a boolean", code: "invalid_input" }, 400);
      }
      patch.seasonalDrawEnabled = body.seasonalDrawEnabled;
    }
    if (body.reviewReadyEnabled !== undefined) {
      if (typeof body.reviewReadyEnabled !== "boolean") {
        return c.json({ error: "reviewReadyEnabled must be a boolean", code: "invalid_input" }, 400);
      }
      patch.reviewReadyEnabled = body.reviewReadyEnabled;
    }
    if (body.reviewRemindersEnabled !== undefined) {
      if (typeof body.reviewRemindersEnabled !== "boolean") {
        return c.json({ error: "reviewRemindersEnabled must be a boolean", code: "invalid_input" }, 400);
      }
      patch.reviewRemindersEnabled = body.reviewRemindersEnabled;
    }

    const preferences = await updateNotificationPreferences(db, c.get("user").id, patch);
    return c.json({ preferences });
  });

  app.post("/api/notifications/subscriptions", requireAuth(db), async (c) => {
    const body = await parseJsonBody(c, "POST /api/notifications/subscriptions");
    if (!body) {
      return c.json({ error: "Invalid JSON payload", code: "invalid_json" }, 400);
    }

    const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
    const keys = body.keys && typeof body.keys === "object" && !Array.isArray(body.keys)
      ? body.keys as Record<string, unknown>
      : null;
    const p256dh = typeof keys?.p256dh === "string" ? keys.p256dh.trim() : "";
    const auth = typeof keys?.auth === "string" ? keys.auth.trim() : "";
    const isStandalone = body.isStandalone === true;

    try {
      const subscription = await upsertPushSubscription(db, {
        userId: c.get("user").id,
        endpoint,
        p256dh,
        auth,
        userAgent: c.req.header("User-Agent"),
        isStandalone,
      });
      return c.json({ subscription }, 201);
    } catch (error) {
      if (error instanceof NotificationValidationError) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      throw error;
    }
  });

  app.post("/api/notifications/subscriptions/unsubscribe-current", requireAuth(db), async (c) => {
    const body = await parseJsonBody(c, "POST /api/notifications/subscriptions/unsubscribe-current");
    const endpoint = typeof body?.endpoint === "string" ? body.endpoint.trim() : "";
    if (!endpoint) {
      return c.json({ removed: false });
    }
    const removed = await unsubscribePushEndpoint(db, c.get("user").id, endpoint);
    return c.json({ removed });
  });

  app.delete("/api/notifications/subscriptions/:id", requireAuth(db), async (c) => {
    const id = c.req.param("id");
    if (!UUID_PATTERN.test(id)) {
      return c.json({ error: "Invalid subscription ID", code: "invalid_subscription_id" }, 400);
    }
    const deleted = await deletePushSubscription(db, c.get("user").id, id);
    if (!deleted) {
      return c.json({ error: "Subscription not found", code: "subscription_not_found" }, 404);
    }
    return c.json({ deleted: true });
  });

  app.post("/api/notifications/test", requireAuth(db), async (c) => {
    const body = await parseJsonBody(c, "POST /api/notifications/test");
    const endpoint = typeof body?.endpoint === "string" ? body.endpoint.trim() : null;
    try {
      const result = await sendTestPushToUser(db, c.get("user").id, { endpoint });
      return c.json(result);
    } catch (error) {
      if (error instanceof NotificationValidationError) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      throw error;
    }
  });

  return app;
}
