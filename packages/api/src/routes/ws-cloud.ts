import { timingSafeEqual } from "node:crypto";
import { eq, or } from "drizzle-orm";
import { Hono } from "hono";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  bindCloudWsConnection,
  closeCloudWsSocket,
  postToCloudWsConnection,
} from "../lib/aws-dynamodb-ws.js";
import {
  getDueGamePublicationHead,
  readDueGamePublicationSuffix,
} from "../services/game-publications.js";
import { isViewerGame } from "../services/game-visibility.js";
import { getGameWatchState } from "../services/game-watch-state.js";
import {
  parseAfterPublicationSequence,
  type WsOutboundEvent,
} from "../services/ws-manager.js";

export function hasValidWsInternalToken(
  headers: Headers,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const expected = env.HOUSE_WS_INTERNAL_TOKEN?.trim() ?? "";
  if (!expected) return false;
  const provided = headers.get("x-house-ws-internal-token") ?? "";
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  return (
    providedBuf.length === expectedBuf.length
    && timingSafeEqual(providedBuf, expectedBuf)
  );
}

/**
 * Internal AWS API Gateway WebSocket `subscribe` catch-up endpoint.
 * Invoked after the WebSocket handshake completes (`ws.onopen` -> `{ action: "subscribe" }`)
 * so `PostToConnection` can immediately stream the contiguous durable publication suffix
 * and point-in-time `watch_state` snapshot.
 */
export function createCloudWsRoutes(db: DrizzleDB) {
  const app = new Hono();

  app.post("/api/internal/ws/catchup", async (c) => {
    if (!hasValidWsInternalToken(c.req.raw.headers)) {
      return c.json({ error: "Unauthorized internal WebSocket request" }, 401);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Invalid request payload" }, 400);
    }

    const record = body as Record<string, unknown>;
    const connectionId = typeof record.connectionId === "string" ? record.connectionId.trim() : "";
    const slugOrId = typeof record.game === "string" ? record.game.trim() : "";
    if (!connectionId || connectionId.length > 256 || !slugOrId || slugOrId.length > 256) {
      return c.json({ error: "connectionId and game are required" }, 400);
    }

    if (slugOrId === "__health__") {
      await postToCloudWsConnection("__health__", connectionId, "ok");
      await closeCloudWsSocket(connectionId);
      return c.json({ ok: true, probe: true });
    }

    let afterPublicationSequence: number;
    try {
      const rawSeq =
        record.afterPublicationSequence === undefined || record.afterPublicationSequence === null
          ? null
          : String(record.afterPublicationSequence);
      afterPublicationSequence = parseAfterPublicationSequence(rawSeq);
    } catch {
      return c.json(
        { error: "afterPublicationSequence must be a non-negative safe integer" },
        400,
      );
    }

    const [gameRow] = await db
      .select({
        id: schema.games.id,
        config: schema.games.config,
        hiddenAt: schema.games.hiddenAt,
        status: schema.games.status,
        gameKind: schema.games.gameKind,
      })
      .from(schema.games)
      .where(or(eq(schema.games.id, slugOrId), eq(schema.games.slug, slugOrId)))
      .limit(1);

    if (!gameRow || !isViewerGame(gameRow)) {
      await closeCloudWsSocket(connectionId);
      return c.json({ error: "Game not found" }, 404);
    }
    if (gameRow.gameKind === "werewolf") {
      await closeCloudWsSocket(connectionId);
      return c.json({ error: "Werewolf uses its audience-scoped HTTP viewer" }, 409);
    }

    const gameId = gameRow.id;
    await bindCloudWsConnection(gameId, connectionId);

    const [state, publications, dueHead] = await Promise.all([
      getGameWatchState(db, gameId),
      readDueGamePublicationSuffix(db, gameId, { afterPublicationSequence }),
      getDueGamePublicationHead(db, gameId),
    ]);

    if (afterPublicationSequence > dueHead) {
      return c.json({ error: "Publication cursor is ahead of the durable feed" }, 409);
    }

    for (const publication of publications) {
      const delivery = await postToCloudWsConnection(
        gameId,
        connectionId,
        JSON.stringify(publication),
      );
      if (delivery === "gone") {
        return c.json({ ok: true, gameId, disconnected: true, sentPublications: 0 });
      }
    }

    if (state) {
      const watchFrame: WsOutboundEvent = {
        type: "watch_state",
        state,
        throughPublicationSequence: dueHead,
      };
      await postToCloudWsConnection(gameId, connectionId, JSON.stringify(watchFrame));
    }

    return c.json({
      ok: true,
      gameId,
      sentPublications: publications.length,
      throughPublicationSequence: dueHead,
    });
  });

  return app;
}
