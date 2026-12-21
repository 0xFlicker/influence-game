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
    type DdbAttr = { S?: string; N?: string; BOOL?: boolean; L?: Array<{ N?: string }> };
    const items = new Map<string, Record<string, DdbAttr>>();
    const transport = createAwsSigV4RateLimitsTransport(
      { region: "us-west-1", tableName: "HouseRateLimits-test" },
      {
        resolveCredentials: MOCK_CREDS,
        fetchFn: (async (_url, init) => {
          const headers = init?.headers as Record<string, string>;
          const target = headers["x-amz-target"] ?? "";
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            Key?: { pk: { S: string } };
            Item?: Record<string, DdbAttr>;
            ConditionExpression?: string;
            UpdateExpression?: string;
            ExpressionAttributeValues?: Record<string, DdbAttr>;
          };
          if (target === "DynamoDB_20120810.PutItem" && body.Item?.pk?.S) {
            const pk = body.Item.pk.S;
            const existing = items.get(pk);
            const nowVal = Number(body.ExpressionAttributeValues?.[":now"]?.N ?? "0");
            const existingExp = Number(existing?.expiresAtMs?.N ?? "0");
            if (body.ConditionExpression?.includes("attribute_not_exists(pk)")) {
              const expired = existingExp > 0 && existingExp <= nowVal;
              const noExp = !existing?.expiresAtMs?.N;
              const allowExpired = body.ConditionExpression.includes("expiresAtMs <= :now");
              const allowNoExp = body.ConditionExpression.includes("attribute_not_exists(expiresAtMs)");
              if (existing && !(allowExpired && expired) && !(allowNoExp && noExp)) {
                return new Response(
                  JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
                  { status: 400 },
                );
              }
            }
            if (body.ConditionExpression?.includes("#version = :expectedVersion")) {
              const expected = body.ExpressionAttributeValues?.[":expectedVersion"]?.N;
              if (!existing || existing.version?.N !== expected) {
                return new Response(
                  JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
                  { status: 400 },
                );
              }
            }
            if (body.ConditionExpression?.includes("attribute_not_exists(#version)")) {
              if (!existing || existing.version?.N !== undefined) {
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
            if (body.UpdateExpression?.includes("campaignId = :campaignId")) {
              const updated: Record<string, DdbAttr> = {
                ...(existing ?? { pk: { S: pk } }),
                campaignId: vals[":campaignId"]!,
                linkDigest: vals[":linkDigest"]!,
                startsAtMs: vals[":startsAtMs"]!,
                endsAtMs: vals[":endsAtMs"]!,
                ttl: vals[":ttl"]!,
              };
              if (vals[":closedAtMs"] && !existing?.closedAtMs) {
                updated.closedAtMs = vals[":closedAtMs"]!;
              }
              items.set(pk, updated);
              return new Response(JSON.stringify({}), { status: 200 });
            }
            if (body.UpdateExpression?.includes("closedAtMs")) {
              const updated: Record<string, DdbAttr> = {
                ...(existing ?? { pk: { S: pk } }),
                closedAtMs: existing?.closedAtMs ?? vals[":closedAtMs"]!,
                ttl: existing?.ttl ?? vals[":fallbackTtl"]!,
              };
              items.set(pk, updated);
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
      // Late campaign mirror backfill must preserve an existing closedAtMs tombstone.
      const closedCampaignId = randomUUID();
      const closedCode = randomBytes(32).toString("base64url");
      const closedLinkDigest = createHash("sha256").update(closedCode).digest("hex");
      const { closeCloudSignupCampaignMirror } = await import("../lib/aws-dynamodb-rate-limits.js");
      await closeCloudSignupCampaignMirror(closedCampaignId, { closedAtMs: now - 1_000 });
      await putCloudSignupCampaignMirror({
        id: closedCampaignId,
        linkDigest: closedLinkDigest,
        startsAtMs: now - 60_000,
        endsAtMs: now + 3_600_000,
        closedAtMs: null,
      }, { nowMs: now });
      expect(await issueCampaignSessionZeroDb(closedCode, undefined, now)).toEqual({
        hit: true,
        session: null,
      });

      // Rolling 30-day per-turn expiration: 2 turns on day 0 + 1 turn on day 29
      // leave only 1 active turn on day 31 (2 turns available).
      const DAY_MS = 86_400_000;
      const TTL_30D = 30 * DAY_MS;
      const day0 = 1_700_000_000_000;
      expect(await transport.incrementAnonymousVisitorCount("rolling-visitor", 3, TTL_30D, day0)).toEqual({ allowed: true, count: 1 });
      expect(await transport.incrementAnonymousVisitorCount("rolling-visitor", 3, TTL_30D, day0 + 1_000)).toEqual({ allowed: true, count: 2 });
      expect(await transport.incrementAnonymousVisitorCount("rolling-visitor", 3, TTL_30D, day0 + 29 * DAY_MS)).toEqual({ allowed: true, count: 3 });
      // Still exhausted on day 29:
      expect(await transport.incrementAnonymousVisitorCount("rolling-visitor", 3, TTL_30D, day0 + 29 * DAY_MS + 1_000)).toEqual({ allowed: false, count: 3 });
      // On day 31, the two day-0 turns have expired; only the day-29 turn remains active!
      expect(await transport.readAnonymousVisitorCount("rolling-visitor", day0 + 31 * DAY_MS)).toBe(1);
      expect(await transport.incrementAnonymousVisitorCount("rolling-visitor", 3, TTL_30D, day0 + 31 * DAY_MS)).toEqual({ allowed: true, count: 2 });
    } finally {
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
    }
  });

  test("incrementAnonymousVisitorCount retries CAS after losing a concurrent PutItem initialization race", async () => {
    const calls: string[] = [];
    const now = 1_700_000_000_000;
    const ttlMs = 30 * 86_400_000;
    let getCount = 0;
    const transport = createAwsSigV4RateLimitsTransport(
      { region: "us-west-1", tableName: "HouseRateLimits-test" },
      {
        resolveCredentials: MOCK_CREDS,
        fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          const target = headers["x-amz-target"] ?? "";
          const op = target.split(".").pop() ?? target;
          calls.push(op);
          if (op === "GetItem") {
            getCount += 1;
            if (getCount === 1) {
              // Attempt 1 GetItem: item does not exist yet
              return new Response(JSON.stringify({}), { status: 200 });
            }
            // Attempt 2 GetItem: concurrent winner wrote version=1 with 1 turn
            return new Response(JSON.stringify({
              Item: {
                pk: { S: "anon:visitor:visitor-race" },
                turnExpiries: { L: [{ N: String(now + ttlMs) }] },
                version: { N: "1" },
                count: { N: "1" },
                expiresAtMs: { N: String(now + ttlMs) },
              },
            }), { status: 200 });
          }
          if (calls.length === 2) {
            // Attempt 1 PutItem: concurrent request initialized item first
            return new Response(JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }), { status: 400 });
          }
          // Attempt 2 PutItem: CAS version=1 -> 2 succeeds
          return new Response(JSON.stringify({}), { status: 200 });
        }) as typeof fetch,
      },
    );
    const result = await transport.incrementAnonymousVisitorCount("visitor-race", 3, ttlMs, now);
    expect(result).toEqual({ allowed: true, count: 2 });
    expect(calls).toEqual(["GetItem", "PutItem", "GetItem", "PutItem"]);
  });

  test("legacy boolean-only visitor items (used: true without count) preserve 1 consumed turn across read, increment, and decrement", async () => {
    const now = 1_700_000_000_000;
    const ttlMs = 30 * 86_400_000;
    let stored: Record<string, { S?: string; N?: string; BOOL?: boolean; L?: Array<{ N?: string }> }> = {
      pk: { S: "anon:visitor:legacy-bool" },
      used: { BOOL: true },
    };
    const transport = createAwsSigV4RateLimitsTransport(
      { region: "us-west-1", tableName: "HouseRateLimits-test" },
      {
        resolveCredentials: MOCK_CREDS,
        fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
          const target = ((init?.headers ?? {}) as Record<string, string>)["x-amz-target"] ?? "";
          const body = JSON.parse(String(init?.body ?? "{}")) as { Item?: typeof stored };
          if (target.endsWith(".GetItem")) {
            return new Response(JSON.stringify({ Item: stored }), { status: 200 });
          }
          if (target.endsWith(".PutItem") && body.Item) {
            stored = { ...body.Item };
            return new Response(JSON.stringify({}), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 200 });
        }) as typeof fetch,
      },
    );
    expect(await transport.readAnonymousVisitorCount("legacy-bool", now)).toBe(1);
    expect(await transport.incrementAnonymousVisitorCount("legacy-bool", 3, ttlMs, now)).toEqual({ allowed: true, count: 2 });
    expect(await transport.readAnonymousVisitorCount("legacy-bool", now)).toBe(2);
    await transport.decrementAnonymousVisitorCount("legacy-bool", now);
    expect(await transport.readAnonymousVisitorCount("legacy-bool", now)).toBe(1);
  });

  test("consumeFixedWindow and consumeMultiFixedWindow enforce weighted costs atomically", async () => {
    const now = 1_700_000_000_000;
    const counts = new Map<string, number>();
    let requestsSent = 0;

    const transport = createAwsSigV4RateLimitsTransport(
      { region: "us-west-1", tableName: "HouseRateLimits-test" },
      {
        resolveCredentials: MOCK_CREDS,
        fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
          requestsSent += 1;
          const target = ((init?.headers ?? {}) as Record<string, string>)["x-amz-target"] ?? "";
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            Key?: { pk?: { S?: string } };
            ConditionExpression?: string;
            ExpressionAttributeValues?: Record<string, { N?: string }>;
            TransactItems?: Array<{
              Update: {
                Key: { pk: { S: string } };
                ConditionExpression: string;
                ExpressionAttributeValues: Record<string, { N?: string }>;
              };
            }>;
          };

          const checkUpdate = (
            pk: string,
            cond: string,
            vals: Record<string, { N?: string }>,
          ): { ok: boolean; next: number } => {
            const cur = counts.get(pk) ?? 0;
            if (cond.includes("#count <= :maxExisting")) {
              const cost = Number(vals[":cost"]?.N ?? "1");
              const maxExisting = Number(vals[":maxExisting"]?.N ?? "0");
              return cur <= maxExisting ? { ok: true, next: cur + cost } : { ok: false, next: cur };
            }
            const lim = Number(vals[":limit"]?.N ?? "0");
            return cur < lim ? { ok: true, next: cur + 1 } : { ok: false, next: cur };
          };

          if (target.endsWith(".UpdateItem") && body.Key?.pk?.S) {
            const check = checkUpdate(body.Key.pk.S, body.ConditionExpression ?? "", body.ExpressionAttributeValues ?? {});
            if (!check.ok) {
              return new Response(
                JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
                { status: 400 },
              );
            }
            counts.set(body.Key.pk.S, check.next);
            return new Response(JSON.stringify({}), { status: 200 });
          }

          if (target.endsWith(".TransactWriteItems") && body.TransactItems) {
            const planned: Array<{ pk: string; next: number }> = [];
            for (const item of body.TransactItems) {
              const check = checkUpdate(
                item.Update.Key.pk.S,
                item.Update.ConditionExpression,
                item.Update.ExpressionAttributeValues,
              );
              if (!check.ok) {
                return new Response(
                  JSON.stringify({
                    __type: "com.amazonaws.dynamodb.v20120810#TransactionCanceledException",
                    CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
                  }),
                  { status: 400 },
                );
              }
              planned.push({ pk: item.Update.Key.pk.S, next: check.next });
            }
            for (const p of planned) counts.set(p.pk, p.next);
            return new Response(JSON.stringify({}), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 200 });
        }) as typeof fetch,
      },
    );

    // Weighted cost=40 against limit=100 succeeds twice (40, 80) and rejects a 3rd cost=40 atomically.
    const spec = (cost: number) => [
      { key: "watch:progress-read:user:u1", limit: 100, windowMs: 60_000, cost },
      { key: "watch:progress-read:peer:p1", limit: 150, windowMs: 60_000, cost },
    ];
    expect(await transport.consumeMultiFixedWindow(spec(40), now)).toEqual({ allowed: true });
    expect(await transport.consumeMultiFixedWindow(spec(40), now)).toEqual({ allowed: true });
    const rejected = await transport.consumeMultiFixedWindow(spec(40), now);
    expect(rejected.allowed).toBe(false);
    // Remaining 20 units are still available (the rejected 40 did not consume user or peer quota!).
    expect(await transport.consumeMultiFixedWindow(spec(20), now)).toEqual({ allowed: true });
    expect((await transport.consumeMultiFixedWindow(spec(1), now)).allowed).toBe(false);

    // Single request whose cost exceeds limit short-circuits before issuing any DynamoDB write.
    const beforeShortCircuit = requestsSent;
    const overflow = await transport.consumeMultiFixedWindow(spec(101), now);
    expect(overflow.allowed).toBe(false);
    expect(requestsSent).toBe(beforeShortCircuit);
  });
});
