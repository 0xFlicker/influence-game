import { createHash } from "node:crypto";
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
  /** Optional positive integer cost charged against `limit` (defaults to 1). */
  cost?: number;
}

export type RateLimitConsumeResult =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

export interface CloudSignupCampaignMirror {
  id: string;
  linkDigest: string;
  startsAtMs: number;
  endsAtMs: number;
  closedAtMs?: number | null;
}

export type CloudAnonymousRequestClaimResult =
  | { status: "claimed" }
  | { status: "replay"; resultJson: string }
  | { status: "in_flight" }
  | { status: "failed" }
  | { status: "conflict" };

export interface CloudAnonymousRequestMetadata {
  model?: string;
  promptTokens?: number | null;
  completionTokens?: number | null;
  estimatedCostMicrousd?: number | null;
  createdAt?: string;
  failedBeforeDispatch?: boolean;
}

export interface CloudAnonymousUsageOperation {
  id: string;
  visitorHashPrefix: string;
  model: string | null;
  state: string;
  promptTokens: number | null;
  completionTokens: number | null;
  estimatedCostMicrousd: number | null;
  createdAt: string | null;
}

export interface CloudAnonymousUsageSummary {
  visitors: number;
  textRequests: number;
  failures: number;
  pending: number;
  unpriced: number;
  estimatedMicrousd: number;
  lastActivity: string | null;
  operations: CloudAnonymousUsageOperation[];
  truncated: boolean;
}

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
  readAnonymousVisitorCount(visitorHash: string, nowMs: number): Promise<number>;
  incrementAnonymousVisitorCount(
    visitorHash: string,
    limit: number,
    ttlMs: number,
    nowMs: number,
  ): Promise<{ allowed: boolean; count: number }>;
  decrementAnonymousVisitorCount(visitorHash: string, nowMs: number): Promise<void>;
  claimAnonymousRequest(
    visitorHash: string,
    requestKey: string,
    inputHash: string,
    ttlMs: number,
    nowMs: number,
  ): Promise<CloudAnonymousRequestClaimResult>;
  completeAnonymousRequest(
    visitorHash: string,
    requestKey: string,
    state: "dispatched" | "succeeded" | "failed" | "uncertain",
    resultJson: string | undefined,
    ttlMs: number,
    nowMs: number,
    metadata?: CloudAnonymousRequestMetadata,
  ): Promise<void>;
  scanAnonymousUsage?(options: {
    nowMs: number;
    sinceMs: number | null;
    allowanceWindowMs: number;
    replayTtlMs?: number;
    maxItems?: number;
  }): Promise<CloudAnonymousUsageSummary>;
  claimSingleUseKey(key: string, ttlMs: number, nowMs: number): Promise<boolean>;
  putSignupCampaignMirror(campaign: CloudSignupCampaignMirror, nowMs: number): Promise<void>;
  putSignupCampaignSharePointer(shareCode: string, campaignId: string, endsAtMs: number): Promise<void>;
  closeSignupCampaignMirror(campaignId: string, closedAtMs: number): Promise<void>;
  readSignupCampaignByDigest(linkDigest: string): Promise<CloudSignupCampaignMirror | null>;
  readSignupCampaignByShareCode(shareCode: string): Promise<CloudSignupCampaignMirror | null>;
  putCampaignSession(sessionDigest: string, campaignId: string, expiresAtMs: number): Promise<void>;
  hasActiveCampaignSession(sessionDigest: string, nowMs: number): Promise<boolean>;
  consumeCampaignSession(sessionDigest: string, nowMs: number): Promise<boolean>;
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

  const buildBucketUpdate = (bucket: FixedWindowBucketSpec, nowMs: number) => {
    const { windowId, retryAfterSeconds, ttlEpochSeconds } = fixedWindowTiming(
      bucket.windowMs,
      nowMs,
    );
    const cost = Math.max(1, Math.floor(bucket.cost ?? 1));
    const safeLimit = Math.max(0, Math.floor(bucket.limit));
    const pk = `rl:${bucket.key}:${windowId}`;
    if (cost > safeLimit) {
      return { overflow: true as const, retryAfterSeconds };
    }
    const update = cost === 1
      ? {
          TableName: config.tableName,
          Key: { pk: { S: pk } },
          UpdateExpression: "ADD #count :one SET #ttl = if_not_exists(#ttl, :ttl)",
          ConditionExpression: "attribute_not_exists(#count) OR #count < :limit",
          ExpressionAttributeNames: { "#count": "count", "#ttl": "ttl" },
          ExpressionAttributeValues: {
            ":one": { N: "1" },
            ":limit": { N: String(safeLimit) },
            ":ttl": { N: String(ttlEpochSeconds) },
          },
        }
      : {
          TableName: config.tableName,
          Key: { pk: { S: pk } },
          UpdateExpression: "ADD #count :cost SET #ttl = if_not_exists(#ttl, :ttl)",
          ConditionExpression: "attribute_not_exists(#count) OR #count <= :maxExisting",
          ExpressionAttributeNames: { "#count": "count", "#ttl": "ttl" },
          ExpressionAttributeValues: {
            ":cost": { N: String(cost) },
            ":maxExisting": { N: String(safeLimit - cost) },
            ":ttl": { N: String(ttlEpochSeconds) },
          },
        };
    return { overflow: false as const, retryAfterSeconds, update };
  };

  const consumeSingle = async (
    bucket: FixedWindowBucketSpec,
    nowMs: number,
  ): Promise<RateLimitConsumeResult> => {
    const built = buildBucketUpdate(bucket, nowMs);
    if (built.overflow) {
      return { allowed: false, retryAfterSeconds: built.retryAfterSeconds };
    }
    try {
      await ddbRequest("UpdateItem", built.update);
      return { allowed: true };
    } catch (error) {
      if (error instanceof DynamoRequestError && error.isConditionalCheckFailed) {
        return { allowed: false, retryAfterSeconds: built.retryAfterSeconds };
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
      const transactItems: Array<{ Update: Record<string, unknown> }> = [];
      for (const bucket of buckets) {
        const built = buildBucketUpdate(bucket, nowMs);
        if (built.retryAfterSeconds > maxRetryAfterSeconds) {
          maxRetryAfterSeconds = built.retryAfterSeconds;
        }
        if (built.overflow) {
          return { allowed: false, retryAfterSeconds: maxRetryAfterSeconds };
        }
        transactItems.push({ Update: built.update });
      }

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
      const count = await this.readAnonymousVisitorCount(visitorHash, Date.now());
      return count > 0;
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
          count: { N: "1" },
          updatedAt: { S: new Date(nowMs).toISOString() },
        },
      });
    },

    async readAnonymousVisitorCount(visitorHash, nowMs) {
      const response = await ddbRequest<{
        Item?: {
          turnExpiries?: { L?: Array<{ N?: string }> };
          count?: { N?: string };
          used?: { BOOL?: boolean };
          expiresAtMs?: { N?: string };
        };
      }>("GetItem", {
        TableName: config.tableName,
        Key: { pk: { S: `anon:visitor:${visitorHash}` } },
        ConsistentRead: true,
        ProjectionExpression: "turnExpiries, #count, used, expiresAtMs",
        ExpressionAttributeNames: { "#count": "count" },
      });
      const item = response.Item;
      if (!item) return 0;
      if (Array.isArray(item.turnExpiries?.L)) {
        let active = 0;
        for (const entry of item.turnExpiries.L) {
          const expMs = Number(entry?.N ?? "0");
          if (Number.isFinite(expMs) && expMs > nowMs) active += 1;
        }
        return active;
      }
      const expMs = Number(item.expiresAtMs?.N ?? "0");
      if (Number.isFinite(expMs) && expMs > 0 && expMs <= nowMs) {
        return 0;
      }
      if (typeof item.count?.N === "string" && item.count.N.trim() !== "") {
        const parsed = Number(item.count.N);
        if (Number.isFinite(parsed) && parsed >= 0) {
          return Math.floor(parsed);
        }
      }
      return item.used?.BOOL === true ? 1 : 0;
    },

    async incrementAnonymousVisitorCount(visitorHash, limit, ttlMs, nowMs) {
      const pk = `anon:visitor:${visitorHash}`;
      const safeLimit = Math.max(1, Math.floor(limit));
      const newTurnExpiryMs = Math.floor(nowMs) + Math.max(1_000, Math.floor(ttlMs));
      const nowIso = new Date(nowMs).toISOString();
      const maxAttempts = 4;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const read = await ddbRequest<{
          Item?: {
            turnExpiries?: { L?: Array<{ N?: string }> };
            version?: { N?: string };
            count?: { N?: string };
            used?: { BOOL?: boolean };
            expiresAtMs?: { N?: string };
          };
        }>("GetItem", {
          TableName: config.tableName,
          Key: { pk: { S: pk } },
          ConsistentRead: true,
          ProjectionExpression: "turnExpiries, #version, #count, used, expiresAtMs",
          ExpressionAttributeNames: { "#version": "version", "#count": "count" },
        });
        const item = read.Item;
        const activeExpiries: number[] = [];
        if (item) {
          if (Array.isArray(item.turnExpiries?.L)) {
            for (const entry of item.turnExpiries.L) {
              const expMs = Number(entry?.N ?? "0");
              if (Number.isFinite(expMs) && expMs > nowMs) {
                activeExpiries.push(Math.floor(expMs));
              }
            }
          } else {
            const legacyExpMs = Number(item.expiresAtMs?.N ?? "0");
            const legacyActive = !(Number.isFinite(legacyExpMs) && legacyExpMs > 0 && legacyExpMs <= nowMs);
            if (legacyActive) {
              const rawCount = typeof item.count?.N === "string" && item.count.N.trim() !== ""
                ? Number(item.count.N)
                : Number.NaN;
              const legacyCount = Number.isFinite(rawCount) && rawCount >= 0
                ? Math.floor(rawCount)
                : item.used?.BOOL === true
                  ? 1
                  : 0;
              const fallbackExp = Number.isFinite(legacyExpMs) && legacyExpMs > nowMs ? Math.floor(legacyExpMs) : newTurnExpiryMs;
              for (let i = 0; i < legacyCount; i += 1) activeExpiries.push(fallbackExp);
            }
          }
        }
        if (activeExpiries.length >= safeLimit) {
          return { allowed: false, count: activeExpiries.length };
        }
        const nextExpiries = [...activeExpiries, newTurnExpiryMs];
        const maxExpiryMs = Math.max(...nextExpiries);
        const ttlEpochSeconds = Math.ceil(maxExpiryMs / 1_000) + 300;
        const currentVersion = item?.version?.N ? Number(item.version.N) : null;
        const nextVersion = currentVersion !== null && Number.isFinite(currentVersion) ? Math.floor(currentVersion) + 1 : 1;
        const putInput: Record<string, unknown> = {
          TableName: config.tableName,
          Item: {
            pk: { S: pk },
            turnExpiries: { L: nextExpiries.map((exp) => ({ N: String(exp) })) },
            version: { N: String(nextVersion) },
            count: { N: String(nextExpiries.length) },
            used: { BOOL: true },
            expiresAtMs: { N: String(maxExpiryMs) },
            ttl: { N: String(ttlEpochSeconds) },
            updatedAt: { S: nowIso },
          },
        };
        if (!item) {
          putInput.ConditionExpression = "attribute_not_exists(pk)";
        } else if (currentVersion !== null && Number.isFinite(currentVersion)) {
          putInput.ConditionExpression = "#version = :expectedVersion";
          putInput.ExpressionAttributeNames = { "#version": "version" };
          putInput.ExpressionAttributeValues = { ":expectedVersion": { N: String(Math.floor(currentVersion)) } };
        } else {
          putInput.ConditionExpression = "attribute_exists(pk) AND attribute_not_exists(#version)";
          putInput.ExpressionAttributeNames = { "#version": "version" };
        }
        try {
          await ddbRequest("PutItem", putInput);
          return { allowed: true, count: nextExpiries.length };
        } catch (error) {
          if (error instanceof DynamoRequestError && error.isConditionalCheckFailed) {
            continue;
          }
          throw error;
        }
      }
      return { allowed: false, count: safeLimit };
    },

    async decrementAnonymousVisitorCount(visitorHash, nowMs) {
      const pk = `anon:visitor:${visitorHash}`;
      const maxAttempts = 3;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const read = await ddbRequest<{
          Item?: {
            turnExpiries?: { L?: Array<{ N?: string }> };
            version?: { N?: string };
            count?: { N?: string };
            used?: { BOOL?: boolean };
            expiresAtMs?: { N?: string };
          };
        }>("GetItem", {
          TableName: config.tableName,
          Key: { pk: { S: pk } },
          ConsistentRead: true,
          ProjectionExpression: "turnExpiries, #version, #count, used, expiresAtMs",
          ExpressionAttributeNames: { "#version": "version", "#count": "count" },
        });
        const item = read.Item;
        if (!item) return;
        const activeExpiries: number[] = [];
        if (Array.isArray(item.turnExpiries?.L)) {
          for (const entry of item.turnExpiries.L) {
            const expMs = Number(entry?.N ?? "0");
            if (Number.isFinite(expMs) && expMs > nowMs) {
              activeExpiries.push(Math.floor(expMs));
            }
          }
        } else {
          const legacyExpMs = Number(item.expiresAtMs?.N ?? "0");
          if (!(Number.isFinite(legacyExpMs) && legacyExpMs > 0 && legacyExpMs <= nowMs)) {
            const rawCount = typeof item.count?.N === "string" && item.count.N.trim() !== ""
              ? Number(item.count.N)
              : Number.NaN;
            const legacyCount = Number.isFinite(rawCount) && rawCount >= 0 ? Math.floor(rawCount) : item.used?.BOOL ? 1 : 0;
            const fallbackExp = Number.isFinite(legacyExpMs) && legacyExpMs > nowMs ? Math.floor(legacyExpMs) : Math.floor(nowMs) + 86_400_000;
            for (let i = 0; i < legacyCount; i += 1) activeExpiries.push(fallbackExp);
          }
        }
        if (activeExpiries.length === 0) return;
        const nextExpiries = activeExpiries.slice(0, -1);
        const maxExpiryMs = nextExpiries.length > 0 ? Math.max(...nextExpiries) : Math.floor(nowMs);
        const ttlEpochSeconds = Math.ceil(maxExpiryMs / 1_000) + 300;
        const currentVersion = item.version?.N ? Number(item.version.N) : null;
        const nextVersion = currentVersion !== null && Number.isFinite(currentVersion) ? Math.floor(currentVersion) + 1 : 1;
        const putInput: Record<string, unknown> = {
          TableName: config.tableName,
          Item: {
            pk: { S: pk },
            turnExpiries: { L: nextExpiries.map((exp) => ({ N: String(exp) })) },
            version: { N: String(nextVersion) },
            count: { N: String(nextExpiries.length) },
            used: { BOOL: nextExpiries.length > 0 },
            expiresAtMs: { N: String(maxExpiryMs) },
            ttl: { N: String(ttlEpochSeconds) },
            updatedAt: { S: new Date(nowMs).toISOString() },
          },
        };
        if (currentVersion !== null && Number.isFinite(currentVersion)) {
          putInput.ConditionExpression = "#version = :expectedVersion";
          putInput.ExpressionAttributeNames = { "#version": "version" };
          putInput.ExpressionAttributeValues = { ":expectedVersion": { N: String(Math.floor(currentVersion)) } };
        } else {
          putInput.ConditionExpression = "attribute_exists(pk) AND attribute_not_exists(#version)";
          putInput.ExpressionAttributeNames = { "#version": "version" };
        }
        try {
          await ddbRequest("PutItem", putInput);
          return;
        } catch (error) {
          if (error instanceof DynamoRequestError && error.isConditionalCheckFailed) {
            continue;
          }
          throw error;
        }
      }
    },

    async claimAnonymousRequest(visitorHash, requestKey, inputHash, ttlMs, nowMs) {
      const pk = `anon:req:${visitorHash}:${requestKey}`;
      const expiresAtMs = Math.floor(nowMs) + Math.max(60_000, Math.floor(ttlMs));
      const ttlEpochSeconds = Math.ceil(expiresAtMs / 1_000) + 60;
      try {
        await ddbRequest("PutItem", {
          TableName: config.tableName,
          Item: {
            pk: { S: pk },
            inputHash: { S: inputHash },
            state: { S: "admitting" },
            createdAt: { S: new Date(nowMs).toISOString() },
            expiresAtMs: { N: String(expiresAtMs) },
            ttl: { N: String(ttlEpochSeconds) },
          },
          ConditionExpression: "attribute_not_exists(pk) OR expiresAtMs <= :now",
          ExpressionAttributeValues: {
            ":now": { N: String(Math.floor(nowMs)) },
          },
        });
        return { status: "claimed" };
      } catch (error) {
        if (!(error instanceof DynamoRequestError && error.isConditionalCheckFailed)) {
          throw error;
        }
      }
      const existing = await ddbRequest<{
        Item?: {
          inputHash?: { S?: string };
          state?: { S?: string };
          resultJson?: { S?: string };
        };
      }>("GetItem", {
        TableName: config.tableName,
        Key: { pk: { S: pk } },
        ConsistentRead: true,
      });
      const item = existing.Item;
      if (!item || item.inputHash?.S !== inputHash) {
        return { status: "conflict" };
      }
      if (item.state?.S === "succeeded" && typeof item.resultJson?.S === "string") {
        return { status: "replay", resultJson: item.resultJson.S };
      }
      if (item.state?.S === "failed") {
        return { status: "failed" };
      }
      return { status: "in_flight" };
    },

    async completeAnonymousRequest(visitorHash, requestKey, state, resultJson, ttlMs, nowMs, metadata) {
      const pk = `anon:req:${visitorHash}:${requestKey}`;
      const expiresAtMs = Math.floor(nowMs) + Math.max(60_000, Math.floor(ttlMs));
      const ttlEpochSeconds = Math.ceil(expiresAtMs / 1_000) + 60;
      const values: Record<string, { S?: string; N?: string; BOOL?: boolean }> = {
        ":state": { S: state },
        ":exp": { N: String(expiresAtMs) },
        ":ttl": { N: String(ttlEpochSeconds) },
        ":updatedAt": { S: new Date(nowMs).toISOString() },
      };
      let expr = "SET #state = :state, expiresAtMs = :exp, #ttl = :ttl, updatedAt = :updatedAt";
      if (typeof resultJson === "string") {
        expr += ", resultJson = :resultJson";
        values[":resultJson"] = { S: resultJson };
      }
      if (metadata?.model) {
        expr += ", model = :model";
        values[":model"] = { S: metadata.model };
      }
      if (typeof metadata?.promptTokens === "number" && Number.isFinite(metadata.promptTokens)) {
        expr += ", promptTokens = :promptTokens";
        values[":promptTokens"] = { N: String(Math.floor(metadata.promptTokens)) };
      }
      if (typeof metadata?.completionTokens === "number" && Number.isFinite(metadata.completionTokens)) {
        expr += ", completionTokens = :completionTokens";
        values[":completionTokens"] = { N: String(Math.floor(metadata.completionTokens)) };
      }
      if (typeof metadata?.estimatedCostMicrousd === "number" && Number.isFinite(metadata.estimatedCostMicrousd)) {
        expr += ", estimatedCostMicrousd = :estimatedCostMicrousd";
        values[":estimatedCostMicrousd"] = { N: String(Math.floor(metadata.estimatedCostMicrousd)) };
      }
      if (metadata?.createdAt) {
        expr += ", createdAt = :createdAt";
        values[":createdAt"] = { S: metadata.createdAt };
      }
      if (typeof metadata?.failedBeforeDispatch === "boolean") {
        expr += ", failedBeforeDispatch = :failedBeforeDispatch";
        values[":failedBeforeDispatch"] = { BOOL: metadata.failedBeforeDispatch };
      }
      await ddbRequest("UpdateItem", {
        TableName: config.tableName,
        Key: { pk: { S: pk } },
        UpdateExpression: expr,
        ExpressionAttributeNames: { "#state": "state", "#ttl": "ttl" },
        ExpressionAttributeValues: values,
      });
    },

    async scanAnonymousUsage({ nowMs, sinceMs, allowanceWindowMs, replayTtlMs = 15 * 60 * 1_000, maxItems = 1_000 }) {
      const maxPages = 5;
      let exclusiveStartKey: Record<string, unknown> | undefined;
      let pages = 0;
      let collected = 0;
      let truncated = false;
      type VisitorLedger = {
        allowanceTurns: number;
        nonFailedReqs: number;
        pricedNonFailedReqs: number;
        failedReqs: number;
        pricedFailedReqs: number;
      };
      const byVisitor = new Map<string, VisitorLedger>();
      const getVisitor = (hash: string): VisitorLedger => {
        let entry = byVisitor.get(hash);
        if (!entry) {
          entry = { allowanceTurns: 0, nonFailedReqs: 0, pricedNonFailedReqs: 0, failedReqs: 0, pricedFailedReqs: 0 };
          byVisitor.set(hash, entry);
        }
        return entry;
      };
      let lastActivityMs: number | null = null;
      const operations: CloudAnonymousUsageOperation[] = [];
      let reqFailures = 0;
      let reqPending = 0;
      let reqEstimatedMicrousd = 0;

      while (pages < maxPages && collected < maxItems) {
        pages += 1;
        const response = await ddbRequest<{
          Items?: Array<Record<string, { S?: string; N?: string; BOOL?: boolean; L?: Array<{ N?: string }> }>>;
          LastEvaluatedKey?: Record<string, unknown>;
        }>("Scan", {
          TableName: config.tableName,
          FilterExpression: "begins_with(pk, :visitorPrefix) OR begins_with(pk, :reqPrefix)",
          ProjectionExpression: "pk, turnExpiries, #count, used, expiresAtMs, updatedAt, createdAt, #state, model, promptTokens, completionTokens, estimatedCostMicrousd, failedBeforeDispatch",
          ExpressionAttributeNames: { "#count": "count", "#state": "state" },
          ExpressionAttributeValues: {
            ":visitorPrefix": { S: "anon:visitor:" },
            ":reqPrefix": { S: "anon:req:" },
          },
          Limit: Math.min(250, Math.max(1, maxItems - collected)),
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        });

        const items = response.Items ?? [];
        for (const item of items) {
          collected += 1;
          const pk = item.pk?.S ?? "";
          if (pk.startsWith("anon:visitor:")) {
            const visitorHash = pk.slice("anon:visitor:".length);
            const turnTimestamps: number[] = [];
            if (Array.isArray(item.turnExpiries?.L)) {
              for (const entry of item.turnExpiries.L) {
                const expMs = Number(entry?.N ?? "0");
                if (Number.isFinite(expMs) && expMs > nowMs) {
                  turnTimestamps.push(expMs - allowanceWindowMs);
                }
              }
            } else {
              const expMs = Number(item.expiresAtMs?.N ?? "0");
              const updatedMs = item.updatedAt?.S ? Date.parse(item.updatedAt.S) : Number.NaN;
              const fallbackTs = Number.isFinite(updatedMs)
                ? updatedMs
                : (Number.isFinite(expMs) && expMs > nowMs ? expMs - allowanceWindowMs : Number.NaN);
              if (!(Number.isFinite(expMs) && expMs > 0 && expMs <= nowMs) && Number.isFinite(fallbackTs)) {
                const legacyCount = Math.max(0, Math.floor(Number(item.count?.N ?? (item.used?.BOOL ? "1" : "0"))));
                for (let i = 0; i < legacyCount; i += 1) turnTimestamps.push(fallbackTs);
              }
            }
            const matchingTurns = sinceMs === null
              ? turnTimestamps
              : turnTimestamps.filter((ts) => ts >= sinceMs);
            if (matchingTurns.length > 0) {
              getVisitor(visitorHash).allowanceTurns += matchingTurns.length;
              const maxTurn = Math.max(...matchingTurns);
              if (lastActivityMs === null || maxTurn > lastActivityMs) lastActivityMs = maxTurn;
            }
          } else if (pk.startsWith("anon:req:")) {
            // Exclude pre-dispatch admission claims and admission denials from provider inference metrics.
            const state = item.state?.S ?? "admitting";
            if (state === "admitting" || item.failedBeforeDispatch?.BOOL === true) continue;
            const expMs = Number(item.expiresAtMs?.N ?? "0");
            if (Number.isFinite(expMs) && expMs > 0 && expMs <= nowMs) continue;
            const rawRest = pk.slice("anon:req:".length);
            const sepIndex = rawRest.indexOf(":");
            const visitorHash = sepIndex > 0 ? rawRest.slice(0, sepIndex) : rawRest;
            const visitorHashPrefix = visitorHash.slice(0, 8);
            const inferredCreatedMs = Number.isFinite(expMs) && expMs > 0 ? expMs - replayTtlMs : Number.NaN;
            const createdIso = item.createdAt?.S
              ?? item.updatedAt?.S
              ?? (Number.isFinite(inferredCreatedMs) ? new Date(inferredCreatedMs).toISOString() : null);
            const createdMs = createdIso ? Date.parse(createdIso) : Number.NaN;
            if (sinceMs !== null && Number.isFinite(createdMs) && createdMs < sinceMs) continue;
            if (Number.isFinite(createdMs) && (lastActivityMs === null || createdMs > lastActivityMs)) {
              lastActivityMs = createdMs;
            }
            const promptTokens = item.promptTokens?.N ? Number(item.promptTokens.N) : null;
            const completionTokens = item.completionTokens?.N ? Number(item.completionTokens.N) : null;
            const estimatedCostMicrousd = item.estimatedCostMicrousd?.N ? Number(item.estimatedCostMicrousd.N) : null;
            const hasPrice = estimatedCostMicrousd !== null && Number.isFinite(estimatedCostMicrousd);
            const ledger = getVisitor(visitorHash);
            if (state === "failed") {
              reqFailures += 1;
              ledger.failedReqs += 1;
              if (hasPrice) ledger.pricedFailedReqs += 1;
            } else {
              if (state === "dispatched" || state === "uncertain") reqPending += 1;
              ledger.nonFailedReqs += 1;
              if (hasPrice) ledger.pricedNonFailedReqs += 1;
            }
            if (hasPrice) reqEstimatedMicrousd += estimatedCostMicrousd;
            const opaqueId = `cloud:${createHash("sha256").update(pk).digest("hex").slice(0, 16)}`;
            operations.push({
              id: opaqueId,
              visitorHashPrefix,
              model: item.model?.S ?? null,
              state,
              promptTokens: promptTokens !== null && Number.isFinite(promptTokens) ? promptTokens : null,
              completionTokens: completionTokens !== null && Number.isFinite(completionTokens) ? completionTokens : null,
              estimatedCostMicrousd: hasPrice ? estimatedCostMicrousd : null,
              createdAt: createdIso,
            });
          }
        }

        exclusiveStartKey = response.LastEvaluatedKey;
        if (!exclusiveStartKey) break;
      }
      if (exclusiveStartKey) truncated = true;

      operations.sort((a, b) => {
        const aMs = a.createdAt ? Date.parse(a.createdAt) : -Infinity;
        const bMs = b.createdAt ? Date.parse(b.createdAt) : -Infinity;
        return bMs - aMs || a.id.localeCompare(b.id);
      });

      let totalRequests = 0;
      let totalUnpriced = 0;
      for (const ledger of byVisitor.values()) {
        const nonFailed = Math.max(ledger.allowanceTurns, ledger.nonFailedReqs);
        const visitorTotal = nonFailed + ledger.failedReqs;
        const visitorPriced = Math.min(nonFailed, ledger.pricedNonFailedReqs) + ledger.pricedFailedReqs;
        totalRequests += visitorTotal;
        totalUnpriced += Math.max(0, visitorTotal - visitorPriced);
      }

      return {
        visitors: byVisitor.size,
        textRequests: totalRequests,
        failures: reqFailures,
        pending: reqPending,
        unpriced: totalUnpriced,
        estimatedMicrousd: reqEstimatedMicrousd,
        lastActivity: lastActivityMs !== null ? new Date(lastActivityMs).toISOString() : null,
        operations: operations.slice(0, 25),
        truncated,
      };
    },

    async claimSingleUseKey(key, ttlMs, nowMs) {
      const pk = `once:${key}`;
      const expiresAtMs = Math.floor(nowMs) + Math.max(1_000, Math.floor(ttlMs));
      const ttlEpochSeconds = Math.ceil(expiresAtMs / 1_000) + 60;
      try {
        await ddbRequest("PutItem", {
          TableName: config.tableName,
          Item: {
            pk: { S: pk },
            expiresAtMs: { N: String(expiresAtMs) },
            ttl: { N: String(ttlEpochSeconds) },
          },
          ConditionExpression: "attribute_not_exists(pk) OR expiresAtMs <= :now",
          ExpressionAttributeValues: {
            ":now": { N: String(Math.floor(nowMs)) },
          },
        });
        return true;
      } catch (error) {
        if (error instanceof DynamoRequestError && error.isConditionalCheckFailed) {
          return false;
        }
        throw error;
      }
    },

    async putSignupCampaignMirror(campaign, nowMs) {
      const ttlEpochSeconds = Math.ceil(Math.max(campaign.endsAtMs, nowMs) / 1_000) + 86_400;
      const hasClosedAt = typeof campaign.closedAtMs === "number" && Number.isFinite(campaign.closedAtMs);
      // Use UpdateItem (never unconditional PutItem) so a concurrent backfill can
      // never overwrite or erase an authoritative closedAtMs tombstone.
      const updateExpr = hasClosedAt
        ? "SET campaignId = :campaignId, linkDigest = :linkDigest, startsAtMs = :startsAtMs, endsAtMs = :endsAtMs, #ttl = :ttl, closedAtMs = if_not_exists(closedAtMs, :closedAtMs)"
        : "SET campaignId = :campaignId, linkDigest = :linkDigest, startsAtMs = :startsAtMs, endsAtMs = :endsAtMs, #ttl = :ttl";
      const exprValues: Record<string, { S?: string; N?: string }> = {
        ":campaignId": { S: campaign.id },
        ":linkDigest": { S: campaign.linkDigest },
        ":startsAtMs": { N: String(Math.floor(campaign.startsAtMs)) },
        ":endsAtMs": { N: String(Math.floor(campaign.endsAtMs)) },
        ":ttl": { N: String(ttlEpochSeconds) },
      };
      if (hasClosedAt) {
        exprValues[":closedAtMs"] = { N: String(Math.floor(campaign.closedAtMs!)) };
      }
      await Promise.all([
        ddbRequest("UpdateItem", {
          TableName: config.tableName,
          Key: { pk: { S: `camp:id:${campaign.id}` } },
          UpdateExpression: updateExpr,
          ExpressionAttributeNames: { "#ttl": "ttl" },
          ExpressionAttributeValues: exprValues,
        }),
        ddbRequest("PutItem", {
          TableName: config.tableName,
          Item: {
            pk: { S: `camp:digest:${campaign.linkDigest}` },
            campaignId: { S: campaign.id },
            ttl: { N: String(ttlEpochSeconds) },
          },
        }),
      ]);
    },

    async putSignupCampaignSharePointer(shareCode, campaignId, endsAtMs) {
      const ttlEpochSeconds = Math.ceil(endsAtMs / 1_000) + 86_400;
      await ddbRequest("PutItem", {
        TableName: config.tableName,
        Item: {
          pk: { S: `camp:share:${shareCode}` },
          campaignId: { S: campaignId },
          ttl: { N: String(ttlEpochSeconds) },
        },
      });
    },

    async closeSignupCampaignMirror(campaignId, closedAtMs) {
      // Write closedAtMs unconditionally (even if the mirror item was not yet backfilled)
      // so any later backfill UpdateItem preserves the administrative closure.
      const fallbackTtlSeconds = Math.ceil(Math.floor(closedAtMs) / 1_000) + 90 * 86_400;
      await ddbRequest("UpdateItem", {
        TableName: config.tableName,
        Key: { pk: { S: `camp:id:${campaignId}` } },
        UpdateExpression: "SET closedAtMs = if_not_exists(closedAtMs, :closedAtMs), #ttl = if_not_exists(#ttl, :fallbackTtl)",
        ExpressionAttributeNames: { "#ttl": "ttl" },
        ExpressionAttributeValues: {
          ":closedAtMs": { N: String(Math.floor(closedAtMs)) },
          ":fallbackTtl": { N: String(fallbackTtlSeconds) },
        },
      });
    },

    async readSignupCampaignByDigest(linkDigest) {
      const ptr = await ddbRequest<{ Item?: { campaignId?: { S?: string } } }>("GetItem", {
        TableName: config.tableName,
        Key: { pk: { S: `camp:digest:${linkDigest}` } },
        ConsistentRead: true,
      });
      const campaignId = ptr.Item?.campaignId?.S;
      if (!campaignId) return null;
      const res = await ddbRequest<{
        Item?: {
          campaignId?: { S?: string };
          linkDigest?: { S?: string };
          startsAtMs?: { N?: string };
          endsAtMs?: { N?: string };
          closedAtMs?: { N?: string };
        };
      }>("GetItem", {
        TableName: config.tableName,
        Key: { pk: { S: `camp:id:${campaignId}` } },
        ConsistentRead: true,
      });
      const item = res.Item;
      if (!item?.campaignId?.S || !item.linkDigest?.S || !item.startsAtMs?.N || !item.endsAtMs?.N) return null;
      return {
        id: item.campaignId.S,
        linkDigest: item.linkDigest.S,
        startsAtMs: Number(item.startsAtMs.N),
        endsAtMs: Number(item.endsAtMs.N),
        closedAtMs: item.closedAtMs?.N ? Number(item.closedAtMs.N) : null,
      };
    },

    async readSignupCampaignByShareCode(shareCode) {
      const ptr = await ddbRequest<{ Item?: { campaignId?: { S?: string } } }>("GetItem", {
        TableName: config.tableName,
        Key: { pk: { S: `camp:share:${shareCode}` } },
        ConsistentRead: true,
      });
      const campaignId = ptr.Item?.campaignId?.S;
      if (!campaignId) return null;
      const res = await ddbRequest<{
        Item?: {
          campaignId?: { S?: string };
          linkDigest?: { S?: string };
          startsAtMs?: { N?: string };
          endsAtMs?: { N?: string };
          closedAtMs?: { N?: string };
        };
      }>("GetItem", {
        TableName: config.tableName,
        Key: { pk: { S: `camp:id:${campaignId}` } },
        ConsistentRead: true,
      });
      const item = res.Item;
      if (!item?.campaignId?.S || !item.linkDigest?.S || !item.startsAtMs?.N || !item.endsAtMs?.N) return null;
      return {
        id: item.campaignId.S,
        linkDigest: item.linkDigest.S,
        startsAtMs: Number(item.startsAtMs.N),
        endsAtMs: Number(item.endsAtMs.N),
        closedAtMs: item.closedAtMs?.N ? Number(item.closedAtMs.N) : null,
      };
    },

    async putCampaignSession(sessionDigest, campaignId, expiresAtMs) {
      const ttlEpochSeconds = Math.ceil(expiresAtMs / 1_000) + 60;
      await ddbRequest("PutItem", {
        TableName: config.tableName,
        Item: {
          pk: { S: `camp:sess:${sessionDigest}` },
          campaignId: { S: campaignId },
          expiresAtMs: { N: String(Math.floor(expiresAtMs)) },
          ttl: { N: String(ttlEpochSeconds) },
        },
      });
    },

    async hasActiveCampaignSession(sessionDigest, nowMs) {
      const res = await ddbRequest<{ Item?: { expiresAtMs?: { N?: string } } }>("GetItem", {
        TableName: config.tableName,
        Key: { pk: { S: `camp:sess:${sessionDigest}` } },
        ConsistentRead: true,
        ProjectionExpression: "expiresAtMs",
      });
      const exp = Number(res.Item?.expiresAtMs?.N ?? "0");
      return Number.isFinite(exp) && exp > nowMs;
    },

    async consumeCampaignSession(sessionDigest, nowMs) {
      try {
        await ddbRequest("DeleteItem", {
          TableName: config.tableName,
          Key: { pk: { S: `camp:sess:${sessionDigest}` } },
          ConditionExpression: "attribute_exists(pk) AND expiresAtMs > :now",
          ExpressionAttributeValues: {
            ":now": { N: String(Math.floor(nowMs)) },
          },
        });
        return true;
      } catch (error) {
        if (error instanceof DynamoRequestError && error.isConditionalCheckFailed) {
          return false;
        }
        throw error;
      }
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
  options: { limit?: number; nowMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<{ used: boolean; count: number; limit: number; remaining: number } | null> {
  const transport = resolveTransport(options.env);
  if (!transport) return null;
  const limit = Math.max(1, Math.floor(options.limit ?? 3));
  const count = await transport.readAnonymousVisitorCount(visitorHash, options.nowMs ?? Date.now());
  const remaining = Math.max(0, limit - count);
  return { used: remaining === 0, count, limit, remaining };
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

export async function incrementCloudAnonymousVisitorCount(
  visitorHash: string,
  limit: number,
  ttlMs: number,
  options: { nowMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<{ allowed: boolean; count: number } | null> {
  const transport = resolveTransport(options.env);
  if (!transport) return null;
  return transport.incrementAnonymousVisitorCount(visitorHash, limit, ttlMs, options.nowMs ?? Date.now());
}

export async function decrementCloudAnonymousVisitorCount(
  visitorHash: string,
  options: { nowMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const transport = resolveTransport(options.env);
  if (!transport) return false;
  await transport.decrementAnonymousVisitorCount(visitorHash, options.nowMs ?? Date.now());
  return true;
}

export async function claimCloudAnonymousRequest(
  visitorHash: string,
  requestKey: string,
  inputHash: string,
  ttlMs: number,
  options: { nowMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<CloudAnonymousRequestClaimResult | null> {
  const transport = resolveTransport(options.env);
  if (!transport) return null;
  return transport.claimAnonymousRequest(visitorHash, requestKey, inputHash, ttlMs, options.nowMs ?? Date.now());
}

export async function completeCloudAnonymousRequest(
  visitorHash: string,
  requestKey: string,
  state: "dispatched" | "succeeded" | "failed" | "uncertain",
  resultJson: string | undefined,
  ttlMs: number,
  options: { nowMs?: number; env?: NodeJS.ProcessEnv; metadata?: CloudAnonymousRequestMetadata } = {},
): Promise<boolean> {
  const transport = resolveTransport(options.env);
  if (!transport) return false;
  await transport.completeAnonymousRequest(
    visitorHash,
    requestKey,
    state,
    resultJson,
    ttlMs,
    options.nowMs ?? Date.now(),
    options.metadata,
  );
  return true;
}

export async function readCloudAnonymousUsageSummary(
  options: { nowMs?: number; sinceMs: number | null; allowanceWindowMs: number; replayTtlMs?: number; maxItems?: number; env?: NodeJS.ProcessEnv },
): Promise<CloudAnonymousUsageSummary | null> {
  const transport = resolveTransport(options.env);
  if (!transport?.scanAnonymousUsage) return null;
  return transport.scanAnonymousUsage({
    nowMs: options.nowMs ?? Date.now(),
    sinceMs: options.sinceMs,
    allowanceWindowMs: options.allowanceWindowMs,
    replayTtlMs: options.replayTtlMs,
    maxItems: options.maxItems,
  });
}

export async function claimCloudSingleUseKey(
  key: string,
  ttlMs: number,
  options: { nowMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean | null> {
  const transport = resolveTransport(options.env);
  if (!transport) return null;
  return transport.claimSingleUseKey(key, ttlMs, options.nowMs ?? Date.now());
}

export async function putCloudSignupCampaignMirror(
  campaign: CloudSignupCampaignMirror,
  options: { nowMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const transport = resolveTransport(options.env);
  if (!transport) return false;
  await transport.putSignupCampaignMirror(campaign, options.nowMs ?? Date.now());
  return true;
}

export async function putCloudSignupCampaignSharePointer(
  shareCode: string,
  campaignId: string,
  endsAtMs: number,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const transport = resolveTransport(options.env);
  if (!transport) return false;
  await transport.putSignupCampaignSharePointer(shareCode, campaignId, endsAtMs);
  return true;
}

export async function closeCloudSignupCampaignMirror(
  campaignId: string,
  options: { closedAtMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const transport = resolveTransport(options.env);
  if (!transport) return false;
  await transport.closeSignupCampaignMirror(campaignId, options.closedAtMs ?? Date.now());
  return true;
}

export async function readCloudSignupCampaignByDigest(
  linkDigest: string,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<CloudSignupCampaignMirror | null | undefined> {
  const transport = resolveTransport(options.env);
  if (!transport) return undefined;
  return transport.readSignupCampaignByDigest(linkDigest);
}

export async function readCloudSignupCampaignByShareCode(
  shareCode: string,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<CloudSignupCampaignMirror | null | undefined> {
  const transport = resolveTransport(options.env);
  if (!transport) return undefined;
  return transport.readSignupCampaignByShareCode(shareCode);
}

export async function putCloudCampaignSession(
  sessionDigest: string,
  campaignId: string,
  expiresAtMs: number,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const transport = resolveTransport(options.env);
  if (!transport) return false;
  await transport.putCampaignSession(sessionDigest, campaignId, expiresAtMs);
  return true;
}

export async function hasCloudActiveCampaignSession(
  sessionDigest: string,
  options: { nowMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean | null> {
  const transport = resolveTransport(options.env);
  if (!transport) return null;
  return transport.hasActiveCampaignSession(sessionDigest, options.nowMs ?? Date.now());
}

export async function consumeCloudCampaignSession(
  sessionDigest: string,
  options: { nowMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean | null> {
  const transport = resolveTransport(options.env);
  if (!transport) return null;
  return transport.consumeCampaignSession(sessionDigest, options.nowMs ?? Date.now());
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
