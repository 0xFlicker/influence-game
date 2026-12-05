import {
  resolveAwsRuntimeCredentials,
  signAwsV4Request,
  type AwsCredentialResolver,
} from "./aws-sigv4.js";

export interface WsPushConfig {
  region: string;
  tableName: string;
  managementEndpoint: string;
}

export interface CloudWsTransport {
  bindConnection(gameId: string, connectionId: string, ttlEpochSeconds: number): Promise<void>;
  deleteConnection(gameId: string, connectionId: string): Promise<void>;
  listConnections(gameId: string): Promise<string[]>;
  postToConnection(connectionId: string, payload: string): Promise<"delivered" | "gone">;
  closeSocket?(connectionId: string): Promise<void>;
}

let customWsTransport: CloudWsTransport | null = null;

export function setCloudWsTransportForTests(transport: CloudWsTransport | null): void {
  customWsTransport = transport;
}

export function configuredWsPushEnv(env: NodeJS.ProcessEnv = process.env): WsPushConfig | null {
  const tableName = env.HOUSE_WS_CONNECTIONS_TABLE?.trim();
  const managementEndpoint = env.HOUSE_WS_MANAGEMENT_ENDPOINT?.trim();
  if (!tableName || !managementEndpoint) return null;
  const region = (env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "us-west-1").trim();
  return {
    region,
    tableName,
    managementEndpoint: managementEndpoint.replace(/\/+$/, ""),
  };
}

export function isCloudWsPushActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(customWsTransport || configuredWsPushEnv(env));
}

function createAwsSigV4WsTransport(
  config: WsPushConfig,
  options: {
    fetchFn?: typeof fetch;
    resolveCredentials?: AwsCredentialResolver;
  } = {},
): CloudWsTransport {
  const fetchFn = options.fetchFn ?? fetch;
  const resolveCredentials = options.resolveCredentials ?? resolveAwsRuntimeCredentials;
  const ddbEndpoint = `https://dynamodb.${config.region}.amazonaws.com/`;

  async function ddbRequest<T>(targetAction: string, bodyObj: Record<string, unknown>): Promise<T> {
    const body = JSON.stringify(bodyObj);
    const credentials = await resolveCredentials(config.region);
    const signed = signAwsV4Request({
      method: "POST",
      url: ddbEndpoint,
      region: config.region,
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
      throw new Error(`DynamoDB ${targetAction} failed (${response.status}): ${detail.slice(0, 300)}`);
    }
    return (await response.json()) as T;
  }

  return {
    async bindConnection(gameId, connectionId, ttlEpochSeconds) {
      await ddbRequest("PutItem", {
        TableName: config.tableName,
        Item: {
          gameId: { S: gameId },
          connectionId: { S: connectionId },
          connectedAt: { S: new Date().toISOString() },
          ttl: { N: String(ttlEpochSeconds) },
        },
      });
    },

    async deleteConnection(gameId, connectionId) {
      await ddbRequest("DeleteItem", {
        TableName: config.tableName,
        Key: {
          gameId: { S: gameId },
          connectionId: { S: connectionId },
        },
      });
    },

    async listConnections(gameId) {
      const connectionIds: string[] = [];
      let exclusiveStartKey: Record<string, unknown> | undefined;
      do {
        const page = await ddbRequest<{
          Items?: Array<{ connectionId?: { S?: string } }>;
          LastEvaluatedKey?: Record<string, unknown>;
        }>("Query", {
          TableName: config.tableName,
          KeyConditionExpression: "gameId = :g",
          ExpressionAttributeValues: {
            ":g": { S: gameId },
          },
          ProjectionExpression: "connectionId",
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        });
        for (const item of page.Items ?? []) {
          if (typeof item.connectionId?.S === "string" && item.connectionId.S) {
            connectionIds.push(item.connectionId.S);
          }
        }
        exclusiveStartKey = page.LastEvaluatedKey;
      } while (exclusiveStartKey);
      return connectionIds;
    },

    async postToConnection(connectionId, payload) {
      const targetUrl = `${config.managementEndpoint}/@connections/${encodeURIComponent(connectionId)}`;
      const credentials = await resolveCredentials(config.region);
      const signed = signAwsV4Request({
        method: "POST",
        url: targetUrl,
        region: config.region,
        service: "execute-api",
        headers: {
          "content-type": "application/json",
        },
        body: payload,
        credentials,
      });
      const response = await fetchFn(signed.url, {
        method: "POST",
        headers: signed.headers,
        body: payload,
        signal: AbortSignal.timeout(8_000),
      });
      if (response.status === 410) {
        return "gone";
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(
          `API Gateway PostToConnection failed (${response.status}): ${detail.slice(0, 240)}`,
        );
      }
      return "delivered";
    },

    async closeSocket(connectionId) {
      const targetUrl = `${config.managementEndpoint}/@connections/${encodeURIComponent(connectionId)}`;
      const credentials = await resolveCredentials(config.region);
      const signed = signAwsV4Request({
        method: "DELETE",
        url: targetUrl,
        region: config.region,
        service: "execute-api",
        credentials,
      });
      const response = await fetchFn(signed.url, {
        method: "DELETE",
        headers: signed.headers,
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok && response.status !== 410 && response.status !== 404) {
        const detail = await response.text().catch(() => "");
        throw new Error(`API Gateway DeleteConnection failed (${response.status}): ${detail.slice(0, 200)}`);
      }
    },
  };
}

function resolveTransport(env: NodeJS.ProcessEnv = process.env): CloudWsTransport | null {
  if (customWsTransport) return customWsTransport;
  const config = configuredWsPushEnv(env);
  if (!config) return null;
  return createAwsSigV4WsTransport(config);
}

export async function bindCloudWsConnection(
  gameId: string,
  connectionId: string,
  options: { ttlSeconds?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const transport = resolveTransport(options.env);
  if (!transport) return false;
  const ttlSeconds = options.ttlSeconds ?? 2 * 3600;
  const ttlEpochSeconds = Math.floor(Date.now() / 1000) + ttlSeconds;
  await transport.bindConnection(gameId, connectionId, ttlEpochSeconds);
  return true;
}

export async function postToCloudWsConnection(
  gameId: string,
  connectionId: string,
  payload: string,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<"delivered" | "gone" | "unconfigured"> {
  const transport = resolveTransport(options.env);
  if (!transport) return "unconfigured";
  const status = await transport.postToConnection(connectionId, payload);
  if (status === "gone") {
    await transport.deleteConnection(gameId, connectionId).catch(() => {});
  }
  return status;
}

export async function closeCloudWsSocket(
  connectionId: string,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const transport = resolveTransport(options.env);
  if (!transport?.closeSocket) return;
  await transport.closeSocket(connectionId).catch(() => {});
}

export async function hasCloudWsConnections(
  gameId: string,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const transport = resolveTransport(options.env);
  if (!transport) return false;
  const connectionIds = await transport.listConnections(gameId);
  return connectionIds.length > 0;
}

/**
 * Fans out a JSON frame to all spectators subscribed to `gameId` in `HouseWsConnections`,
 * pruning stale `410 Gone` connections automatically. Transient `PostToConnection` errors
 * are retried boundedly; if delivery still fails, the socket is force-closed (`DELETE @connections/{id}`)
 * so the browser reconnects and runs contiguous catch-up rather than stalling `GamePublicationBuffer`.
 * Connections that can neither receive the frame nor be force-closed are counted in `failed`.
 */
export async function pushToGameWsConnections(
  gameId: string,
  payload: string,
  options: {
    concurrency?: number;
    maxAttempts?: number;
    retryDelayMs?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<{ delivered: number; pruned: number; disconnected: number; failed: number }> {
  const transport = resolveTransport(options.env);
  if (!transport) return { delivered: 0, pruned: 0, disconnected: 0, failed: 0 };

  const connectionIds = await transport.listConnections(gameId);
  if (connectionIds.length === 0) {
    return { delivered: 0, pruned: 0, disconnected: 0, failed: 0 };
  }

  const concurrency = Math.max(1, Math.min(32, options.concurrency ?? 16));
  const maxAttempts = Math.max(1, Math.min(5, options.maxAttempts ?? 3));
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 100);
  let delivered = 0;
  let pruned = 0;
  let disconnected = 0;
  let failed = 0;
  let index = 0;

  const deliverToOne = async (connectionId: string) => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const result = await transport.postToConnection(connectionId, payload);
        if (result === "gone") {
          pruned += 1;
          await transport.deleteConnection(gameId, connectionId).catch(() => {});
        } else {
          delivered += 1;
        }
        return;
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts && retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
        }
      }
    }

    console.warn("[aws-ws] PostToConnection delivery failed after retries; forcing reconnect", {
      gameId,
      connectionId,
      attempts: maxAttempts,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    });

    if (transport.closeSocket) {
      try {
        await transport.closeSocket(connectionId);
        await transport.deleteConnection(gameId, connectionId).catch(() => {});
        disconnected += 1;
        return;
      } catch (closeError) {
        console.warn("[aws-ws] Failed to force-close undelivered WebSocket connection", {
          gameId,
          connectionId,
          error: closeError instanceof Error ? closeError.message : String(closeError),
        });
      }
    }

    failed += 1;
  };

  const worker = async () => {
    while (index < connectionIds.length) {
      const connectionId = connectionIds[index++]!;
      await deliverToOne(connectionId);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, connectionIds.length) }, () => worker()),
  );
  return { delivered, pruned, disconnected, failed };
}
