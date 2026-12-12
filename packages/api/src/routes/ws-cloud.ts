import { createHmac, timingSafeEqual } from "node:crypto";
import { eq, or } from "drizzle-orm";
import { Hono } from "hono";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  bindCloudWsConnection,
  closeCloudWsSocket,
  postToCloudWsConnection,
} from "../lib/aws-dynamodb-ws.js";
import {
  resolveAwsRuntimeCredentials,
  signAwsV4Request,
  type AwsCredentialResolver,
} from "../lib/aws-sigv4.js";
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

const WS_TICKET_TTL_SECONDS = 60;

export type WsSubscriptionPruner = (
  connectionId: string,
  keepGameId: string,
) => Promise<void>;

let customSubscriptionPruner: WsSubscriptionPruner | null = null;

export function setCloudWsSubscriptionPrunerForTests(
  pruner: WsSubscriptionPruner | null,
): void {
  customSubscriptionPruner = pruner;
}

export function mintWsTicket(
  secret: string,
  nowMs = Date.now(),
): { ticket: string; expiresAt: number } {
  const expiresEpochSec = Math.floor(nowMs / 1000) + WS_TICKET_TTL_SECONDS;
  const sig = createHmac("sha256", secret)
    .update(`ws-ticket:v1:${expiresEpochSec}`)
    .digest("base64url");
  return {
    ticket: `v1.${expiresEpochSec}.${sig}`,
    expiresAt: expiresEpochSec * 1000,
  };
}

export function hasValidWsInternalToken(
  headers: Headers,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const expected = env.HOUSE_WS_INTERNAL_TOKEN?.trim() ?? "";
  if (!expected) return false;
  const provided = headers.get("x-house-ws-internal-token") ?? "";
  if (Buffer.byteLength(provided, "utf8") !== Buffer.byteLength(expected, "utf8")) {
    return false;
  }
  return timingSafeEqual(
    Buffer.from(provided, "utf8"),
    Buffer.from(expected, "utf8"),
  );
}

export async function prunePreviousCloudWsBindings(
  connectionId: string,
  keepGameId: string,
  options: {
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof fetch;
    resolveCredentials?: AwsCredentialResolver;
  } = {},
): Promise<void> {
  if (customSubscriptionPruner) {
    await customSubscriptionPruner(connectionId, keepGameId);
    return;
  }
  const env = options.env ?? process.env;
  const tableName = (
    env.HOUSE_WS_CONNECTIONS_TABLE
    ?? env.WS_CONNECTIONS_TABLE_NAME
    ?? ""
  ).trim();
  if (!tableName) return;

  const gsiName = (env.WS_CONNECTIONS_GSI_NAME ?? "ConnectionIdIndex").trim();
  const region = (env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "us-west-1").trim();
  const fetchFn = options.fetchFn ?? fetch;
  const resolveCredentials = options.resolveCredentials ?? resolveAwsRuntimeCredentials;
  const ddbUrl = `https://dynamodb.${region}.amazonaws.com/`;

  const ddbRequest = async <T>(
    targetAction: string,
    payloadObj: Record<string, unknown>,
  ): Promise<T> => {
    const body = JSON.stringify(payloadObj);
    const credentials = await resolveCredentials(region);
    const signed = signAwsV4Request({
      method: "POST",
      url: ddbUrl,
      region,
      service: "dynamodb",
      headers: {
        "content-type": "application/x-amz-json-1.0",
        "x-amz-target": `DynamoDB_20120810.${targetAction}`,
      },
      body,
      credentials,
    });
    const response = await fetchFn(signed.url, {
      method: "POST",
      headers: signed.headers,
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `DynamoDB ${targetAction} failed (${response.status}): ${detail.slice(0, 240)}`,
      );
    }
    return (await response.json()) as T;
  };

  const previousGameIds: string[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await ddbRequest<{
      Items?: Array<{ gameId?: { S?: string } }>;
      LastEvaluatedKey?: Record<string, unknown>;
    }>("Query", {
      TableName: tableName,
      IndexName: gsiName,
      KeyConditionExpression: "connectionId = :c",
      ExpressionAttributeValues: {
        ":c": { S: connectionId },
      },
      ProjectionExpression: "gameId",
      ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
    });
    for (const item of page.Items ?? []) {
      const gid = item.gameId?.S;
      if (typeof gid === "string" && gid && gid !== keepGameId) {
        previousGameIds.push(gid);
      }
    }
    exclusiveStartKey = page.LastEvaluatedKey;
  } while (exclusiveStartKey);

  if (previousGameIds.length === 0) return;

  await Promise.all(
    previousGameIds.map((prevGameId) =>
      ddbRequest("DeleteItem", {
        TableName: tableName,
        Key: {
          gameId: { S: prevGameId },
          connectionId: { S: connectionId },
        },
      }),
    ),
  );
}

export interface CloudWsRouteDeps {
  getDueGamePublicationHead?: typeof getDueGamePublicationHead;
  readDueGamePublicationSuffix?: typeof readDueGamePublicationSuffix;
  getGameWatchState?: typeof getGameWatchState;
}

/**
 * Cloud API Gateway WebSocket ticket issuer (`GET /api/ws-ticket`, 0 DB queries)
 * and internal `subscribe` catch-up endpoint (`POST /api/internal/ws/catchup`).
 */
export function createCloudWsRoutes(
  db: DrizzleDB,
  deps: CloudWsRouteDeps = {},
) {
  const readDueHead = deps.getDueGamePublicationHead ?? getDueGamePublicationHead;
  const readDueSuffix = deps.readDueGamePublicationSuffix ?? readDueGamePublicationSuffix;
  const readWatchState = deps.getGameWatchState ?? getGameWatchState;
  const app = new Hono();

  app.get("/api/ws-ticket", (c) => {
    c.header("Cache-Control", "no-store");
    const secret = process.env.HOUSE_WS_INTERNAL_TOKEN?.trim() ?? "";
    if (!secret) {
      return c.json({ ticket: null });
    }
    return c.json(mintWsTicket(secret));
  });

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
    if (gameRow.gameKind !== "influence") {
      await closeCloudWsSocket(connectionId);
      return c.json({ error: "This game uses its audience-scoped HTTP viewer" }, 409);
    }

    const gameId = gameRow.id;

    const initialDueHead = await readDueHead(db, gameId);
    if (afterPublicationSequence > initialDueHead) {
      await closeCloudWsSocket(connectionId);
      return c.json({ error: "Publication cursor is ahead of the durable feed" }, 409);
    }

    // Bind before reading the catch-up suffix so concurrent live publications and
    // catch-up overlap rather than leaving a gap; GamePublicationBuffer deduplicates.
    await prunePreviousCloudWsBindings(connectionId, gameId);
    await bindCloudWsConnection(gameId, connectionId);

    const [state, publications, dueHead] = await Promise.all([
      readWatchState(db, gameId),
      readDueSuffix(db, gameId, { afterPublicationSequence }),
      readDueHead(db, gameId),
    ]);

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
