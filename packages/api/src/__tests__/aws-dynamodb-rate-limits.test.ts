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

  test("anonymous 3-turn allowance, campaign sessions, and zero-DB anonymous preview work without touching Postgres", async () => {
    const items = new Map<string, Record<string, { S?: string; N?: string; BOOL?: boolean }>>();
    const transport = createAwsSigV4RateLimitsTransport(
      { region: "us-west-1", tableName: "HouseRateLimits-test" },
      {
        resolveCredentials: MOCK_CREDS,
        fetchFn: (async (_url, init) => {
          const headers = init?.headers as Record<string, string>;
          const target = headers["x-amz-target"] ?? "";
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            Key?: { pk: { S: string } };
            Item?: Record<string, { S?: string; N?: string; BOOL?: boolean }>;
            ConditionExpression?: string;
            UpdateExpression?: string;
            ExpressionAttributeValues?: Record<string, { S?: string; N?: string; BOOL?: boolean }>;
          };
          if (target === "DynamoDB_20120810.PutItem" && body.Item?.pk?.S) {
            const pk = body.Item.pk.S;
            const existing = items.get(pk);
            const nowVal = Number(body.ExpressionAttributeValues?.[":now"]?.N ?? "0");
            const existingExp = Number(existing?.expiresAtMs?.N ?? "0");
            if (body.ConditionExpression?.includes("attribute_not_exists(pk)")) {
              const expired = existingExp > 0 && existingExp <= nowVal;
              const noExp = !existing?.expiresAtMs?.N;
              const allowNoExp = body.ConditionExpression.includes("attribute_not_exists(expiresAtMs)");
              if (existing && !expired && !(allowNoExp && noExp)) {
                return new Response(
                  JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
                  { status: 400 },
                );
              }
            }
            items.set(pk, { ...body.Item });
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (target === "DynamoDB_20120810.UpdateItem" && body.Key?.pk?.S) {
            const pk = body.Key.pk.S;
            const existing = items.get(pk);
            const vals = body.ExpressionAttributeValues ?? {};
            if (body.ConditionExpression?.includes("attribute_exists(pk)") && !existing) {
              return new Response(
                JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
                { status: 400 },
              );
            }
            if (body.UpdateExpression?.includes("ADD #count :one")) {
              const cur = Number(existing?.count?.N ?? "0");
              const lim = Number(vals[":limit"]?.N ?? "0");
              if (cur >= lim) {
                return new Response(
                  JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
                  { status: 400 },
                );
              }
              const next = cur + 1;
              items.set(pk, { ...(existing ?? {}), pk: { S: pk }, count: { N: String(next) } });
              return new Response(JSON.stringify({ Attributes: items.get(pk) }), { status: 200 });
            }
            if (body.UpdateExpression?.includes("if_not_exists(#count, :zero) + :one")) {
              const nowVal = Number(vals[":now"]?.N ?? "0");
              const expVal = Number(existing?.expiresAtMs?.N ?? "0");
              const cur = Number(existing?.count?.N ?? "0");
              const lim = Number(vals[":limit"]?.N ?? "0");
              if (!existing || !existing.expiresAtMs?.N || expVal <= nowVal || cur >= lim) {
                return new Response(
                  JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
                  { status: 400 },
                );
              }
              const next = cur + 1;
              const updated = {
                ...existing,
                count: { N: String(next) },
                expiresAtMs: vals[":exp"] ?? existing.expiresAtMs,
                used: { BOOL: true },
              };
              items.set(pk, updated);
              return new Response(JSON.stringify({ Attributes: updated }), { status: 200 });
            }
            if (body.UpdateExpression?.includes("#count = #count - :one")) {
              const cur = Number(existing?.count?.N ?? "0");
              if (!existing || cur <= 0) {
                return new Response(
                  JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
                  { status: 400 },
                );
              }
              items.set(pk, { ...existing, count: { N: String(cur - 1) } });
              return new Response(JSON.stringify({}), { status: 200 });
            }
            if (body.UpdateExpression?.includes("#state = :state")) {
              const updated = {
                ...(existing ?? { pk: { S: pk } }),
                state: vals[":state"]!,
                ...(vals[":resultJson"] ? { resultJson: vals[":resultJson"] } : {}),
                ...(vals[":exp"] ? { expiresAtMs: vals[":exp"] } : {}),
              };
              items.set(pk, updated);
              return new Response(JSON.stringify({}), { status: 200 });
            }
            if (body.UpdateExpression?.includes("closedAtMs")) {
              if (!existing) {
                return new Response(
                  JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
                  { status: 400 },
                );
              }
              items.set(pk, { ...existing, closedAtMs: existing.closedAtMs ?? vals[":closedAtMs"]! });
              return new Response(JSON.stringify({}), { status: 200 });
            }
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (target === "DynamoDB_20120810.DeleteItem" && body.Key?.pk?.S) {
            const pk = body.Key.pk.S;
            const existing = items.get(pk);
            const nowVal = Number(body.ExpressionAttributeValues?.[":now"]?.N ?? "0");
            const existingExp = Number(existing?.expiresAtMs?.N ?? "0");
            if (body.ConditionExpression?.includes("attribute_exists(pk)")) {
              if (!existing || existingExp <= nowVal) {
                return new Response(
                  JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
                  { status: 400 },
                );
              }
            }
            items.delete(pk);
            return new Response(JSON.stringify({}), { status: 200 });
          }
          if (target === "DynamoDB_20120810.GetItem" && body.Key?.pk?.S) {
            const item = items.get(body.Key.pk.S);
            return new Response(JSON.stringify(item ? { Item: item } : {}), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 200 });
        }) as typeof fetch,
      },
    );
    setCloudRateLimitsTransportForTests(transport);

    expect(await readCloudAnonymousAllowance("visitor-1")).toEqual({ used: false, count: 0, limit: 3, remaining: 3 });
    expect(await syncCloudAnonymousAllowance("visitor-1", true, { nowMs: 1_700_000_000_000 })).toBe(true);
    expect(await readCloudAnonymousAllowance("visitor-1")).toEqual({ used: false, count: 1, limit: 3, remaining: 2 });
    expect(await syncCloudAnonymousAllowance("visitor-1", false)).toBe(true);
    expect(await readCloudAnonymousAllowance("visitor-1")).toEqual({ used: false, count: 0, limit: 3, remaining: 3 });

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
      expect(await res.json()).toEqual({ used: false, count: 0, limit: 3, remaining: 3, humanSessionValid: false });

      // Full zero-DB campaign mirror + 3-turn anonymous preview + Act II visual pre-pass on poison DB
      const now = Date.now();
      const { createHash, randomBytes, randomUUID } = await import("node:crypto");
      const {
        issueCampaignSessionZeroDb,
        hasActiveCampaignSessionZeroDb,
      } = await import("../services/signup-admission.js");
      const { putCloudSignupCampaignMirror, consumeCloudCampaignSession } = await import("../lib/aws-dynamodb-rate-limits.js");
      const rawCampaignCode = randomBytes(32).toString("base64url");
      await putCloudSignupCampaignMirror({
        id: randomUUID(),
        linkDigest: createHash("sha256").update(rawCampaignCode).digest("hex"),
        startsAtMs: now - 60_000,
        endsAtMs: now + 3_600_000,
        closedAtMs: null,
      }, { nowMs: now });
      const issued = await issueCampaignSessionZeroDb(rawCampaignCode, undefined, now);
      expect(issued.hit).toBe(true);
      expect(issued.hit && issued.session && !issued.session.existing).toBe(true);
      const campaignToken = issued.hit && issued.session && !issued.session.existing ? issued.session.token : "";
      expect(await hasActiveCampaignSessionZeroDb(campaignToken, now)).toBe(true);
      expect(await consumeCloudCampaignSession(createHash("sha256").update(campaignToken).digest("hex"), { nowMs: now })).toBe(true);
      expect(await consumeCloudCampaignSession(createHash("sha256").update(campaignToken).digest("hex"), { nowMs: now })).toBe(false);

      let wakeCalls = 0;
      const zeroDbApp = createAnonymousAgentCreationRoutes(
        poisonDb,
        async () => ({
          reply: "Drafted.",
          profile: {
            name: "Mira Vale",
            gender: "female",
            personaKey: "diplomat",
            backstory: "Former envoy.",
            personality: "Calm and observant.",
            strategyStyle: "Builds slow coalitions.",
            werewolfStrategyStyle: "Tracks voting patterns.",
            performanceInstructions: "Measured cadence.",
            visualDesign: "",
            introQuips: ["Trust takes time.", "Watch closely.", "I remember."],
          },
        }),
        {
          verifyAnonymousHuman: async (t) => createHash("sha256").update(t).digest("hex"),
          generateVisualDesign: async () => ({ visualDesign: "Obsidian coat with brass trim." }),
          getDatabaseWakeStatus: () => ({ db: "cold" }),
          ensureDatabaseReady: async () => {
            wakeCalls++;
            return "woken";
          },
        },
      );
      const warm = await zeroDbApp.request("http://localhost/api/agent-profiles/anonymous/warm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ turnstileToken: "cf-tok-1" }),
      });
      expect(warm.status).toBe(200);
      expect(wakeCalls).toBe(0);
      const cookies = (warm.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]!).join("; ");
      for (let i = 1; i <= 3; i++) {
        const turnRes = await zeroDbApp.request("http://localhost/api/agent-profiles/anonymous", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": randomUUID(),
            Cookie: cookies,
          },
          body: JSON.stringify({ message: `Turn ${i}`, creationTraitIds: [] }),
        });
        expect(turnRes.status).toBe(200);
        expect(turnRes.headers.get("X-House-Db-State")).toBe("bypassed");
      }
      expect(wakeCalls).toBe(0);
      // Turn 4 blocked zero-DB
      const turn4 = await zeroDbApp.request("http://localhost/api/agent-profiles/anonymous", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": randomUUID(),
          Cookie: cookies,
        },
        body: JSON.stringify({ message: "Turn 4", creationTraitIds: [] }),
      });
      expect(turn4.status).toBe(403);
      expect(wakeCalls).toBe(0);
      // Act II visual-design pre-pass wakes Aurora asynchronously and returns visualDesign zero-DB!
      const prepass = await zeroDbApp.request("http://localhost/api/agent-profiles/anonymous/visual-design", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookies },
        body: JSON.stringify({
          name: "Mira Vale",
          gender: "female",
          personaKey: "diplomat",
          personality: "Calm and observant.",
          backstory: "Former envoy.",
          creationTraitIds: [],
        }),
      });
      expect(prepass.status).toBe(200);
      expect(prepass.headers.get("X-House-Db-State")).toBe("bypassed");
      expect(await prepass.json()).toEqual({ visualDesign: "Obsidian coat with brass trim.", db: "waking" });
      expect(wakeCalls).toBe(1);
    } finally {
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
    }
  });

  test("incrementAnonymousVisitorCount retries UpdateItem after losing a concurrent PutItem initialization race", async () => {
    const calls: string[] = [];
    const transport = createAwsSigV4RateLimitsTransport(
      { region: "us-west-1", tableName: "HouseRateLimits-test" },
      {
        resolveCredentials: MOCK_CREDS,
        fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          const target = headers["x-amz-target"] ?? "";
          const op = target.split(".").pop() ?? target;
          calls.push(op);
          if (calls.length === 1) {
            // Attempt 1 UpdateItem: item does not exist yet
            return new Response(JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }), { status: 400 });
          }
          if (calls.length === 2) {
            // Attempt 1 PutItem: another concurrent request initialized count=1 first
            return new Response(JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }), { status: 400 });
          }
          // Attempt 2 UpdateItem: succeeds incrementing 1 -> 2
          return new Response(JSON.stringify({ Attributes: { count: { N: "2" } } }), { status: 200 });
        }) as typeof fetch,
      },
    );
    const result = await transport.incrementAnonymousVisitorCount("visitor-race", 3, 30 * 86_400_000, Date.now());
    expect(result).toEqual({ allowed: true, count: 2 });
    expect(calls).toEqual(["UpdateItem", "PutItem", "UpdateItem"]);
  });
});
