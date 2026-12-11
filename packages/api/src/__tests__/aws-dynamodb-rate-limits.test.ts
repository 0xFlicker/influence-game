import { afterEach, describe, expect, test } from "bun:test";
import {
  consumeCloudFixedWindowRateLimit,
  consumeCloudMultiFixedWindowRateLimits,
  createAwsSigV4RateLimitsTransport,
  isCloudRateLimitsActive,
  readCloudAnonymousAllowance,
  readCloudAnonymousGlobalRetryAfterSeconds,
  recordCloudAnonymousGlobalAdmission,
  setCloudRateLimitsTransportForTests,
  syncCloudAnonymousAllowance,
} from "../lib/aws-dynamodb-rate-limits.js";
import { admitShareCreation, ShareRateLimitError } from "../services/house-share-links.js";
import { createAnonymousAgentCreationRoutes } from "../routes/anonymous-agent-creation.js";
import type { DrizzleDB } from "../db/index.js";

const MOCK_CREDS = async () => ({
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  sessionToken: "session-token",
});

afterEach(() => {
  setCloudRateLimitsTransportForTests(null);
});

describe("DynamoDB rate limits transport", () => {
  test("enforces fixed-window limits with atomic UpdateItem and TTL", async () => {
    const counts = new Map<string, number>();
    const calls: Array<{ target: string; body: Record<string, unknown> }> = [];
    const transport = createAwsSigV4RateLimitsTransport(
      { region: "us-west-1", tableName: "HouseRateLimits-test" },
      {
        resolveCredentials: MOCK_CREDS,
        fetchFn: (async (_url, init) => {
          const headers = init?.headers as Record<string, string>;
          const target = headers["x-amz-target"] ?? "";
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          calls.push({ target, body });
          if (target === "DynamoDB_20120810.UpdateItem") {
            const pk = (body.Key as { pk: { S: string } }).pk.S;
            const limit = Number((body.ExpressionAttributeValues as { ":limit": { N: string } })[":limit"].N);
            const current = counts.get(pk) ?? 0;
            if (current >= limit) {
              return new Response(
                JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
                { status: 400 },
              );
            }
            counts.set(pk, current + 1);
            return new Response(JSON.stringify({}), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 200 });
        }) as typeof fetch,
      },
    );
    setCloudRateLimitsTransportForTests(transport);
    expect(isCloudRateLimitsActive({})).toBe(true);

    const nowMs = 1_700_000_040_000 + 10_000; // 10s into a 60s window -> 50s remaining
    expect(
      await consumeCloudFixedWindowRateLimit({ key: "auth:pre:abc", limit: 2, windowMs: 60_000 }, { nowMs }),
    ).toEqual({ allowed: true });
    expect(
      await consumeCloudFixedWindowRateLimit({ key: "auth:pre:abc", limit: 2, windowMs: 60_000 }, { nowMs }),
    ).toEqual({ allowed: true });
    const blocked = await consumeCloudFixedWindowRateLimit(
      { key: "auth:pre:abc", limit: 2, windowMs: 60_000 },
      { nowMs },
    );
    expect(blocked).toEqual({ allowed: false, retryAfterSeconds: 50 });

    // Next window rolls over cleanly.
    expect(
      await consumeCloudFixedWindowRateLimit(
        { key: "auth:pre:abc", limit: 2, windowMs: 60_000 },
        { nowMs: nowMs + 60_000 },
      ),
    ).toEqual({ allowed: true });

    const firstBody = calls[0]!.body;
    expect(firstBody.TableName).toBe("HouseRateLimits-test");
    expect(firstBody.ConditionExpression).toBe("attribute_not_exists(#count) OR #count < :limit");
    const ttl = Number((firstBody.ExpressionAttributeValues as { ":ttl": { N: string } })[":ttl"].N);
    expect(ttl).toBe(Math.ceil((Math.floor(nowMs / 60_000) + 1) * 60) + 60);
  });

  test("TransactWriteItems atomically checks multi-bucket share limits without partial increments", async () => {
    const counts = new Map<string, number>();
    const transport = createAwsSigV4RateLimitsTransport(
      { region: "us-west-1", tableName: "HouseRateLimits-test" },
      {
        resolveCredentials: MOCK_CREDS,
        fetchFn: (async (_url, init) => {
          const headers = init?.headers as Record<string, string>;
          const target = headers["x-amz-target"] ?? "";
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            TransactItems?: Array<{
              Update: {
                Key: { pk: { S: string } };
                ExpressionAttributeValues: { ":limit": { N: string } };
              };
            }>;
          };
          expect(target).toBe("DynamoDB_20120810.TransactWriteItems");
          const items = body.TransactItems ?? [];
          const reasons = items.map((item) => {
            const pk = item.Update.Key.pk.S;
            const limit = Number(item.Update.ExpressionAttributeValues[":limit"].N);
            return (counts.get(pk) ?? 0) >= limit
              ? { Code: "ConditionalCheckFailed" }
              : { Code: "None" };
          });
          if (reasons.some((r) => r.Code === "ConditionalCheckFailed")) {
            return new Response(
              JSON.stringify({
                __type: "com.amazonaws.dynamodb.v20120810#TransactionCanceledException",
                CancellationReasons: reasons,
              }),
              { status: 400 },
            );
          }
          for (const item of items) {
            const pk = item.Update.Key.pk.S;
            counts.set(pk, (counts.get(pk) ?? 0) + 1);
          }
          return new Response(JSON.stringify({}), { status: 200 });
        }) as typeof fetch,
      },
    );
    setCloudRateLimitsTransportForTests(transport);

    const nowMs = 1_700_000_040_000 + 20_000; // 20s into a 60s window -> 40s remaining
    const buckets = [
      { key: "share:source:s1", limit: 10, windowMs: 60_000 },
      { key: "share:visitor:v1", limit: 1, windowMs: 60_000 },
    ];
    expect(await consumeCloudMultiFixedWindowRateLimits(buckets, { nowMs })).toEqual({ allowed: true });
    const rejected = await consumeCloudMultiFixedWindowRateLimits(buckets, { nowMs });
    expect(rejected).toEqual({ allowed: false, retryAfterSeconds: 40 });
    // Source bucket must NOT have incremented on failed visitor check.
    const windowId = Math.floor(nowMs / 60_000);
    expect(counts.get(`rl:share:source:s1:${windowId}`)).toBe(1);
    expect(counts.get(`rl:share:visitor:v1:${windowId}`)).toBe(1);

    // admitShareCreation bypasses Postgres completely when DynamoDB is configured.
    const poisonDb = new Proxy({} as DrizzleDB, {
      get() {
        throw new Error("Postgres must not be touched when DynamoDB rate limits are active");
      },
    });
    for (let i = 0; i < 120; i += 1) {
      await admitShareCreation(poisonDb, "v-dynamo", "s-dynamo");
    }
    await expect(admitShareCreation(poisonDb, "v-dynamo", "s-dynamo")).rejects.toBeInstanceOf(
      ShareRateLimitError,
    );
  });

  test("anonymous allowance and global rolling cooldown serve GET /api/agent-profiles/anonymous without touching Postgres", async () => {
    const items = new Map<string, Record<string, unknown>>();
    const transport = createAwsSigV4RateLimitsTransport(
      { region: "us-west-1", tableName: "HouseRateLimits-test" },
      {
        resolveCredentials: MOCK_CREDS,
        fetchFn: (async (_url, init) => {
          const headers = init?.headers as Record<string, string>;
          const target = headers["x-amz-target"] ?? "";
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            Key?: { pk: { S: string } };
            Item?: { pk: { S: string }; [k: string]: unknown };
          };
          if (target === "DynamoDB_20120810.PutItem" && body.Item) {
            items.set(body.Item.pk.S, body.Item);
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (target === "DynamoDB_20120810.DeleteItem" && body.Key) {
            items.delete(body.Key.pk.S);
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (target === "DynamoDB_20120810.GetItem" && body.Key) {
            const item = items.get(body.Key.pk.S);
            return new Response(JSON.stringify(item ? { Item: item } : {}), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 200 });
        }) as typeof fetch,
      },
    );
    setCloudRateLimitsTransportForTests(transport);

    expect(await readCloudAnonymousAllowance("visitor-1")).toEqual({ used: false });
    expect(await syncCloudAnonymousAllowance("visitor-1", true, { nowMs: 1_700_000_000_000 })).toBe(true);
    expect(await readCloudAnonymousAllowance("visitor-1")).toEqual({ used: true });
    expect(await syncCloudAnonymousAllowance("visitor-1", false)).toBe(true);
    expect(await readCloudAnonymousAllowance("visitor-1")).toEqual({ used: false });

    expect(await readCloudAnonymousGlobalRetryAfterSeconds(60_000, { nowMs: 1_700_000_000_000 })).toBe(0);
    await recordCloudAnonymousGlobalAdmission(60_000, { nowMs: 1_700_000_000_000 });
    expect(await readCloudAnonymousGlobalRetryAfterSeconds(60_000, { nowMs: 1_700_000_025_000 })).toBe(35);
    expect(await readCloudAnonymousGlobalRetryAfterSeconds(60_000, { nowMs: 1_700_000_061_000 })).toBe(0);

    // Zero-DB GET /api/agent-profiles/anonymous with a poison DB
    const previousSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "test-jwt-secret-for-anonymous-visitor";
    try {
      const poisonDb = new Proxy({} as DrizzleDB, {
        get() {
          throw new Error("Postgres must not be called on DynamoDB anonymous allowance read");
        },
      });
      const app = createAnonymousAgentCreationRoutes(poisonDb, undefined, {
        ensureDatabaseReady: async () => {
          throw new Error("DB wake must not run when DynamoDB rate limits are active");
        },
      });
      const res = await app.request("http://localhost/api/agent-profiles/anonymous");
      expect(res.status).toBe(200);
      expect(res.headers.get("X-House-Db-State")).toBe("bypassed");
      expect(await res.json()).toEqual({ used: false });
    } finally {
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
    }
  });
});
