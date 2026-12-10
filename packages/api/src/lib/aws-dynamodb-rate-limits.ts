import {
  resolveAwsRuntimeCredentials,
  signAwsV4Request,
  type AwsCredentialResolver,
} from "./aws-sigv4.js";

export interface RateLimitsTableConfig {
  region: string;
  tableName: string;
}

export interface FixedWindowBucketSpec {
  key: string;
  limit: number;
  windowMs: number;
}

export type RateLimitConsumeResult =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

export interface CloudRateLimitsTransport {
  consumeFixedWindow(
    bucket: FixedWindowBucketSpec,
    nowMs: number,
  ): Promise<RateLimitConsumeResult>;
  consumeMultiFixedWindow(
    buckets: readonly FixedWindowBucketSpec[],
    nowMs: number,
  ): Promise<RateLimitConsumeResult>;
  readAnonymousVisitorUsed(visitorHash: string): Promise<boolean>;
  setAnonymousVisitorUsed(visitorHash: string, used: boolean, nowMs: number): Promise<void>;
  readAnonymousGlobalRetryAfterSeconds(windowMs: number, nowMs: number): Promise<number>;
  recordAnonymousGlobalAdmission(windowMs: number, nowMs: number): Promise<void>;
}

let customRateLimitsTransport: CloudRateLimitsTransport | null = null;

export function setCloudRateLimitsTransportForTests(
  transport: CloudRateLimitsTransport | null,
): void {
  customRateLimitsTransport = transport;
}

export function configuredRateLimitsEnv(
  env: NodeJS.ProcessEnv = process.env,
): RateLimitsTableConfig | null {
  const tableName = env.HOUSE_RATE_LIMITS_TABLE?.trim();
  if (!tableName) return null;
  const region = (env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "us-west-1").trim();
  return { region, tableName };
}

export function isCloudRateLimitsActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(customRateLimitsTransport || configuredRateLimitsEnv(env));
}

interface DynamoErrorPayload {
  __type?: string;
  message?: string;
  Message?: string;
  CancellationReasons?: Array<{ Code?: string; Message?: string }>;
}

class DynamoRequestError extends Error {
  constructor(
    readonly action: string,
    readonly status: number,
    readonly errorType: string,
    readonly cancellationReasons: Array<{ Code?: string; Message?: string }>,
    detail: string,
  ) {
    super(`DynamoDB ${action} failed (${status} ${errorType}): ${detail.slice(0, 240)}`);
    this.name = "DynamoRequestError";
  }

  get isConditionalCheckFailed(): boolean {
    return this.errorType.endsWith("ConditionalCheckFailedException");
  }

  get isTransactionConditionalFailure(): boolean {
    return (
      this.errorType.endsWith("TransactionCanceledException")
      && this.cancellationReasons.some((reason) => reason.Code === "ConditionalCheckFailed")
    );
  }
}

function fixedWindowTiming(windowMs: number, nowMs: number) {
  const safeWindowMs = Math.max(1_000, Math.floor(windowMs));
  const windowId = Math.floor(nowMs / safeWindowMs);
  const windowEndMs = (windowId + 1) * safeWindowMs;
  const retryAfterSeconds = Math.max(1, Math.ceil((windowEndMs - nowMs) / 1_000));
  // Add a 60s grace buffer past window end so DynamoDB TTL sweeps cleanly after expiry.
  const ttlEpochSeconds = Math.ceil(windowEndMs / 1_000) + 60;
  return { windowId, retryAfterSeconds, ttlEpochSeconds };
}

export function createAwsSigV4RateLimitsTransport(
  config: RateLimitsTableConfig,
  options: {
    fetchFn?: typeof fetch;
    resolveCredentials?: AwsCredentialResolver;
  } = {},
): CloudRateLimitsTransport {
  const fetchFn = options.fetchFn ?? fetch;
  const resolveCredentials = options.resolveCredentials ?? resolveAwsRuntimeCredentials;
  const ddbEndpoint = `https://dynamodb.${config.region}.amazonaws.com/`;

  async function ddbRequest<T>(
    targetAction: string,
    bodyObj: Record<string, unknown>,
  ): Promise<T> {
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
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let parsed: DynamoErrorPayload = {};
      try {
        parsed = JSON.parse(text) as DynamoErrorPayload;
      } catch {
        // Non-JSON error body
      }
      throw new DynamoRequestError(
        targetAction,
        response.status,
        parsed.__type ?? "UnknownDynamoError",
        Array.isArray(parsed.CancellationReasons) ? parsed.CancellationReasons : [],
        parsed.message ?? parsed.Message ?? text,
      );
    }
    return (await response.json()) as T;
  }

  const consumeSingle = async (
    bucket: FixedWindowBucketSpec,
    nowMs: number,
  ): Promise<RateLimitConsumeResult> => {
    const { windowId, retryAfterSeconds, ttlEpochSeconds } = fixedWindowTiming(
      bucket.windowMs,
      nowMs,
    );
    const pk = `rl:${bucket.key}:${windowId}`;
    try {
      await ddbRequest("UpdateItem", {
        TableName: config.tableName,
        Key: { pk: { S: pk } },
        UpdateExpression: "ADD #count :one SET #ttl = if_not_exists(#ttl, :ttl)",
        ConditionExpression: "attribute_not_exists(#count) OR #count < :limit",
        ExpressionAttributeNames: { "#count": "count", "#ttl": "ttl" },
        ExpressionAttributeValues: {
          ":one": { N: "1" },
          ":limit": { N: String(bucket.limit) },
          ":ttl": { N: String(ttlEpochSeconds) },
        },
      });
      return { allowed: true };
    } catch (error) {
      if (error instanceof DynamoRequestError && error.isConditionalCheckFailed) {
        return { allowed: false, retryAfterSeconds };
      }
      throw error;
    }
  };

  return {
    consumeFixedWindow: consumeSingle,

    async consumeMultiFixedWindow(buckets, nowMs) {
      if (buckets.length === 0) return { allowed: true };
      if (buckets.length === 1) return consumeSingle(buckets[0]!, nowMs);

      let maxRetryAfterSeconds = 1;
      const transactItems = buckets.map((bucket) => {
        const { windowId, retryAfterSeconds, ttlEpochSeconds } = fixedWindowTiming(
          bucket.windowMs,
          nowMs,
        );
        if (retryAfterSeconds > maxRetryAfterSeconds) {
          maxRetryAfterSeconds = retryAfterSeconds;
        }
        return {
          Update: {
            TableName: config.tableName,
            Key: { pk: { S: `rl:${bucket.key}:${windowId}` } },
            UpdateExpression: "ADD #count :one SET #ttl = if_not_exists(#ttl, :ttl)",
            ConditionExpression: "attribute_not_exists(#count) OR #count < :limit",
            ExpressionAttributeNames: { "#count": "count", "#ttl": "ttl" },
            ExpressionAttributeValues: {
              ":one": { N: "1" },
              ":limit": { N: String(bucket.limit) },
              ":ttl": { N: String(ttlEpochSeconds) },
            },
          },
        };
      });

      try {
        await ddbRequest("TransactWriteItems", { TransactItems: transactItems });
        return { allowed: true };
      } catch (error) {
        if (error instanceof DynamoRequestError && error.isTransactionConditionalFailure) {
          return { allowed: false, retryAfterSeconds: maxRetryAfterSeconds };
        }
        throw error;
      }
    },

    async readAnonymousVisitorUsed(visitorHash) {
      const response = await ddbRequest<{
        Item?: { used?: { BOOL?: boolean } };
      }>("GetItem", {
        TableName: config.tableName,
        Key: { pk: { S: `anon:visitor:${visitorHash}` } },
        ConsistentRead: true,
        ProjectionExpression: "used",
      });
      return response.Item?.used?.BOOL === true;
    },

    async setAnonymousVisitorUsed(visitorHash, used, nowMs) {
      const pk = `anon:visitor:${visitorHash}`;
      if (!used) {
        await ddbRequest("DeleteItem", {
          TableName: config.tableName,
          Key: { pk: { S: pk } },
        });
        return;
      }
      await ddbRequest("PutItem", {
        TableName: config.tableName,
        Item: {
          pk: { S: pk },
          used: { BOOL: true },
          updatedAt: { S: new Date(nowMs).toISOString() },
        },
      });
    },

    async readAnonymousGlobalRetryAfterSeconds(windowMs, nowMs) {
      const response = await ddbRequest<{
        Item?: { lastAdmittedMs?: { N?: string } };
      }>("GetItem", {
        TableName: config.tableName,
        Key: { pk: { S: "anon:global:pool" } },
        ConsistentRead: true,
        ProjectionExpression: "lastAdmittedMs",
      });
      const lastMs = Number(response.Item?.lastAdmittedMs?.N ?? "0");
      if (!Number.isFinite(lastMs) || lastMs <= 0) return 0;
      const remainingMs = lastMs + windowMs - nowMs;
      return remainingMs > 0 ? Math.max(1, Math.ceil(remainingMs / 1_000)) : 0;
    },

    async recordAnonymousGlobalAdmission(windowMs, nowMs) {
      const ttlEpochSeconds = Math.ceil((nowMs + Math.max(windowMs, 60_000)) / 1_000) + 300;
      await ddbRequest("PutItem", {
        TableName: config.tableName,
        Item: {
          pk: { S: "anon:global:pool" },
          lastAdmittedMs: { N: String(Math.floor(nowMs)) },
          ttl: { N: String(ttlEpochSeconds) },
        },
      });
    },
  };
}

function resolveTransport(
  env: NodeJS.ProcessEnv = process.env,
): CloudRateLimitsTransport | null {
  if (customRateLimitsTransport) return customRateLimitsTransport;
  const config = configuredRateLimitsEnv(env);
  if (!config) return null;
  return createAwsSigV4RateLimitsTransport(config);
}

export async function consumeCloudFixedWindowRateLimit(
  bucket: FixedWindowBucketSpec,
  options: { nowMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<RateLimitConsumeResult | null> {
  const transport = resolveTransport(options.env);
  if (!transport) return null;
  return transport.consumeFixedWindow(bucket, options.nowMs ?? Date.now());
}

export async function consumeCloudMultiFixedWindowRateLimits(
  buckets: readonly FixedWindowBucketSpec[],
  options: { nowMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<RateLimitConsumeResult | null> {
  const transport = resolveTransport(options.env);
  if (!transport) return null;
  return transport.consumeMultiFixedWindow(buckets, options.nowMs ?? Date.now());
}

export async function readCloudAnonymousAllowance(
  visitorHash: string,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<{ used: boolean } | null> {
  const transport = resolveTransport(options.env);
  if (!transport) return null;
  return { used: await transport.readAnonymousVisitorUsed(visitorHash) };
}

export async function syncCloudAnonymousAllowance(
  visitorHash: string,
  used: boolean,
  options: { nowMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const transport = resolveTransport(options.env);
  if (!transport) return false;
  await transport.setAnonymousVisitorUsed(visitorHash, used, options.nowMs ?? Date.now());
  return true;
}

export async function readCloudAnonymousGlobalRetryAfterSeconds(
  windowMs = 60_000,
  options: { nowMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<number | null> {
  const transport = resolveTransport(options.env);
  if (!transport) return null;
  return transport.readAnonymousGlobalRetryAfterSeconds(windowMs, options.nowMs ?? Date.now());
}

export async function recordCloudAnonymousGlobalAdmission(
  windowMs = 60_000,
  options: { nowMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const transport = resolveTransport(options.env);
  if (!transport) return false;
  await transport.recordAnonymousGlobalAdmission(windowMs, options.nowMs ?? Date.now());
  return true;
}
