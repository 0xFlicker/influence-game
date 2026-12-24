import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { createSessionToken } from "../middleware/auth.js";
import { createAdminRoutes } from "../routes/admin.js";
import { createAccountInferenceRoutes } from "../routes/account-inference.js";
import { createModerationRoutes } from "../routes/moderation.js";
import {
  createAwsSigV4RateLimitsTransport,
  setCloudRateLimitsTransportForTests,
  type CloudRateLimitsTransport,
} from "../lib/aws-dynamodb-rate-limits.js";
import { runAnonymousText } from "../services/anonymous-text-usage.js";
import { setupTestDB } from "./test-utils.js";
import { storeFields } from "../services/payload-storage.js";

const ADMIN_WALLET = "0xadminops00000000000000000000000000000001";
const MOD_WALLET = "0xmodops0000000000000000000000000000000002";
const GAMER_WALLET = "0xgamerops00000000000000000000000000000003";

let db: DrizzleDB;
let app: Hono;
let adminToken: string;
let modToken: string;
let gamerToken: string;
let adminUserId: string;
let gamerUserId: string;

async function assignRole(database: DrizzleDB, userId: string, roleName: string) {
  const [role] = await database
    .select({ id: schema.roles.id })
    .from(schema.roles)
    .where(sql`${schema.roles.name} = ${roleName}`);
  if (!role) throw new Error(`Missing role ${roleName}`);
  await database
    .insert(schema.userRoles)
    .values({ userId, roleId: role.id })
    .onConflictDoNothing();
}

beforeAll(() => {
  process.env.JWT_SECRET = "test-jwt-secret-admin-ops-overhaul";
});

beforeEach(async () => {
  db = await setupTestDB();
  await seedRBAC(db);

  adminUserId = randomUUID();
  const modUserId = randomUUID();
  gamerUserId = randomUUID();

  await db.insert(schema.users).values([
    { id: adminUserId, walletAddress: ADMIN_WALLET, displayName: "Ops Admin", handle: "ops-admin" },
    { id: modUserId, walletAddress: MOD_WALLET, displayName: "Queue Mod", handle: "queue-mod" },
    { id: gamerUserId, walletAddress: GAMER_WALLET, displayName: "Active Gamer", handle: "active-gamer", gamesPlayed: 5, gamesWon: 2 },
  ]);

  await assignRole(db, adminUserId, "admin");
  await assignRole(db, modUserId, "moderator");
  await assignRole(db, gamerUserId, "gamer");

  adminToken = await createSessionToken(adminUserId);
  modToken = await createSessionToken(modUserId);
  gamerToken = await createSessionToken(gamerUserId);

  app = new Hono();
  app.route("/", createAdminRoutes(db));
  app.route("/", createAccountInferenceRoutes(db));
  app.route("/", createModerationRoutes(db));
});

afterEach(() => {
  setCloudRateLimitsTransportForTests(null);
});

describe("admin operations UX overhaul APIs", () => {
  test("GET /api/moderation/pending-count scopes ordinary vs escalated queues and enforces RBAC", async () => {
    const agentId = randomUUID();
    await db.insert(schema.agentProfiles).values({
      id: agentId,
      userId: gamerUserId,
      name: "ModTestAgent",
      personality: "Observant",
      moderationRequired: true,
    });
    const rev1 = randomUUID();
    const rev2 = randomUUID();
    const rev3 = randomUUID();
    await db.insert(schema.agentContentRevisions).values([
      await storeFields(
        { id: rev1, agentProfileId: agentId, userId: gamerUserId, fingerprint: "fp1", snapshot: { name: "ModTestAgent" } },
        { snapshot: "json-gzip" },
      ),
      await storeFields(
        { id: rev2, agentProfileId: agentId, userId: gamerUserId, fingerprint: "fp2", snapshot: { name: "ModTestAgent" } },
        { snapshot: "json-gzip" },
      ),
      await storeFields(
        { id: rev3, agentProfileId: agentId, userId: gamerUserId, fingerprint: "fp3", snapshot: { name: "ModTestAgent" } },
        { snapshot: "json-gzip" },
      ),
    ]);
    await db.insert(schema.agentModerationReviews).values([
      { id: randomUUID(), contentRevisionId: rev1, status: "pending", route: "ordinary", flagged: true },
      { id: randomUUID(), contentRevisionId: rev2, status: "pending", route: "escalated", flagged: false },
      { id: randomUUID(), contentRevisionId: rev3, status: "resolved", route: "ordinary", flagged: false },
    ]);

    const denied = await app.request("/api/moderation/pending-count", {
      headers: { Authorization: `Bearer ${gamerToken}` },
    });
    expect(denied.status).toBe(403);

    const modRes = await app.request("/api/moderation/pending-count", {
      headers: { Authorization: `Bearer ${modToken}` },
    });
    expect(modRes.status).toBe(200);
    const modBody = (await modRes.json()) as Record<string, unknown>;
    expect(modBody.pendingCount).toBe(1);
    expect(modBody.ordinaryPendingCount).toBe(1);
    expect(modBody.escalatedPendingCount).toBe(0);
    expect(modBody.flaggedPendingCount).toBe(1);

    const adminRes = await app.request("/api/moderation/pending-count", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminRes.status).toBe(200);
    const adminBody = (await adminRes.json()) as Record<string, unknown>;
    expect(adminBody.pendingCount).toBe(2);
    expect(adminBody.ordinaryPendingCount).toBe(1);
    expect(adminBody.escalatedPendingCount).toBe(1);
    expect(adminBody.flaggedPendingCount).toBe(1);
  });

  test("GET /api/admin/inference/usage merges cloud DynamoDB anonymous usage and returns windowTotals", async () => {
    await db.insert(schema.accountTextOperations).values({
      id: randomUUID(),
      userId: gamerUserId,
      requestKey: "req-1",
      inputHash: "hash-1",
      kind: "creation_assistant",
      model: "gpt-test",
      state: "succeeded",
      promptTokens: 120,
      completionTokens: 80,
      estimatedCostMicrousd: 4500,
    });

    const mockTransport: Partial<CloudRateLimitsTransport> = {
      async scanAnonymousUsage() {
        return {
          visitors: 3,
          textRequests: 7,
          failures: 1,
          pending: 0,
          unpriced: 0,
          estimatedMicrousd: 1200,
          lastActivity: "2026-12-23T12:00:00.000Z",
          operations: [
            {
              id: "cloud:abc12345:req-cloud",
              visitorHashPrefix: "abc12345",
              model: "gpt-anon",
              state: "succeeded",
              promptTokens: 50,
              completionTokens: 40,
              estimatedCostMicrousd: 1200,
              createdAt: "2026-12-23T12:00:00.000Z",
            },
          ],
          truncated: false,
        };
      },
    };
    setCloudRateLimitsTransportForTests(mockTransport as CloudRateLimitsTransport);

    const res = await app.request("/api/admin/inference/usage?window=30d&activity=active&dir=desc", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      accounts: Array<{ id: string; public_id: string; agent_count: number; estimated_microusd: number }>;
      windowTotals: { active_accounts: number; estimated_microusd: number };
      anonymous: { visitors: number; text_requests: number; failures: number };
      anonymousSource: string;
      anonymousOperations: Array<{ visitor_prefix: string; source: string }>;
    };

    expect(body.accounts).toHaveLength(1);
    expect(body.accounts[0]!.id).toBe(gamerUserId);
    expect(body.accounts[0]!.public_id).toBeTruthy();
    expect(body.windowTotals.active_accounts).toBe(1);
    expect(body.windowTotals.estimated_microusd).toBe(4500);
    expect(body.anonymousSource).toBe("cloud_dynamodb");
    expect(body.anonymous.visitors).toBe(3);
    expect(body.anonymous.text_requests).toBe(7);
    expect(body.anonymousOperations[0]!.visitor_prefix).toBe("abc12345");
    expect(body.anonymousOperations[0]!.source).toBe("cloud_dynamodb");

    const overviewRes = await app.request("/api/admin/anonymous-overview", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as { last7d: { visitors: number; text_requests: number }; source: string };
    expect(overview.last7d.visitors).toBe(3);
    expect(overview.last7d.text_requests).toBe(7);
    expect(overview.source).toBe("cloud_dynamodb");
  });

  test("GET /api/admin/users and /api/admin/agents return enriched activity and cross-link fields", async () => {
    const agentId = randomUUID();
    await db.insert(schema.agentProfiles).values({
      id: agentId,
      userId: gamerUserId,
      name: "EnrichedAgent",
      personality: "Curious",
      gamesPlayed: 3,
      gamesWon: 1,
    });

    const [usersRes, agentsRes] = await Promise.all([
      app.request("/api/admin/users", { headers: { Authorization: `Bearer ${adminToken}` } }),
      app.request("/api/admin/agents", { headers: { Authorization: `Bearer ${adminToken}` } }),
    ]);
    expect(usersRes.status).toBe(200);
    expect(agentsRes.status).toBe(200);

    const users = (await usersRes.json()) as Array<{
      id: string;
      agentCount: number;
      gamesPlayed: number;
      lastActivityAt: string | null;
    }>;
    const gamer = users.find((u) => u.id === gamerUserId)!;
    expect(gamer.agentCount).toBe(1);
    expect(gamer.gamesPlayed).toBe(5);
    expect(gamer.lastActivityAt).toBeTruthy();

    const agents = (await agentsRes.json()) as Array<{
      id: string;
      ownerPublicId: string;
      ownerHandle: string | null;
      moderationStatus: string;
      lastActivityAt: string;
    }>;
    const agent = agents.find((a) => a.id === agentId)!;
    expect(agent.ownerPublicId).toBeTruthy();
    expect(agent.ownerHandle).toBe("active-gamer");
    expect(agent.moderationStatus).toBe("approved");
    expect(agent.lastActivityAt).toBeTruthy();
  });

  test("surfaces cloud_unavailable on DynamoDB scan failure, sanitizes email labels, and reflects env rate limits", async () => {
    const emailUserId = randomUUID();
    await db.insert(schema.users).values({
      id: emailUserId,
      displayName: "leaked.email@example.com",
      handle: "safe-handle",
    });

    const failingTransport: Partial<CloudRateLimitsTransport> = {
      async scanAnonymousUsage() {
        throw new Error("DynamoDB AccessDeniedException");
      },
    };
    setCloudRateLimitsTransportForTests(failingTransport as CloudRateLimitsTransport);

    const prevGlobal = process.env.ANONYMOUS_PREVIEW_GLOBAL_LIMIT_PER_MIN;
    const prevCampaign = process.env.ANONYMOUS_PREVIEW_CAMPAIGN_LIMIT_PER_MIN;
    process.env.ANONYMOUS_PREVIEW_GLOBAL_LIMIT_PER_MIN = "42";
    process.env.ANONYMOUS_PREVIEW_CAMPAIGN_LIMIT_PER_MIN = "84";
    try {
      const [usageRes, detailRes, overviewRes] = await Promise.all([
        app.request("/api/admin/inference/usage?window=30d", {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        app.request(`/api/admin/inference/usage?userId=${encodeURIComponent(emailUserId)}`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        app.request("/api/admin/anonymous-overview", {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
      ]);
      expect(usageRes.status).toBe(200);
      expect(detailRes.status).toBe(200);
      expect(overviewRes.status).toBe(200);

      const usage = (await usageRes.json()) as {
        accounts: Array<{ id: string; label: string }>;
        anonymousSource: string;
        anonymousCloudError: string | null;
        anonymousPolicy: { globalPerMinute: number; campaignPerMinute: number };
      };
      expect(usage.anonymousSource).toBe("cloud_unavailable");
      expect(usage.anonymousCloudError).toContain("AccessDeniedException");
      expect(usage.anonymousPolicy.globalPerMinute).toBe(42);
      expect(usage.anonymousPolicy.campaignPerMinute).toBe(84);
      const emailAccount = usage.accounts.find((a) => a.id === emailUserId);
      expect(emailAccount?.label).toBe("@safe-handle");

      const detail = (await detailRes.json()) as { accountMeta: { label: string } };
      expect(detail.accountMeta.label).toBe("@safe-handle");

      const overview = (await overviewRes.json()) as { source: string; cloudError: string | null };
      expect(overview.source).toBe("cloud_unavailable");
      expect(overview.cloudError).toContain("AccessDeniedException");
    } finally {
      if (prevGlobal === undefined) delete process.env.ANONYMOUS_PREVIEW_GLOBAL_LIMIT_PER_MIN;
      else process.env.ANONYMOUS_PREVIEW_GLOBAL_LIMIT_PER_MIN = prevGlobal;
      if (prevCampaign === undefined) delete process.env.ANONYMOUS_PREVIEW_CAMPAIGN_LIMIT_PER_MIN;
      else process.env.ANONYMOUS_PREVIEW_CAMPAIGN_LIMIT_PER_MIN = prevCampaign;
    }
  });

  test("DynamoDB scanAnonymousUsage uses opaque IDs, counts refunded failures & unpriced expired turns, and stabilizes pending timestamps", async () => {
    const nowMs = Date.parse("2026-12-23T12:00:00.000Z");
    const allowanceWindowMs = 30 * 86_400_000;
    const replayTtlMs = 15 * 60_000;
    const fullVisitorA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const fullVisitorB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const fullVisitorC = "cccccccccccccccccccccccccccccccc";
    const fullVisitorD = "dddddddddddddddddddddddddddddddd";
    const secretReqKey = "secret-request-key-999";

    const mockItems = [
      // Visitor A had 1 successful turn 2 hours ago (replay expired, still in 30d allowance) -> unpriced
      {
        pk: { S: `anon:visitor:${fullVisitorA}` },
        turnExpiries: { L: [{ N: String(nowMs - 2 * 3_600_000 + allowanceWindowMs) }] },
      },
      // Visitor B had 1 genuine provider failure 2 minutes ago (allowance refunded, not in anon:visitor) -> unpriced failure
      {
        pk: { S: `anon:req:${fullVisitorB}:${secretReqKey}` },
        state: { S: "failed" },
        model: { S: "gpt-anon" },
        expiresAtMs: { N: String(nowMs - 120_000 + replayTtlMs) },
      },
      // Visitor C had 1 priced success in a partial scan without its allowance row -> must NOT mask Visitor A's unpriced turn
      {
        pk: { S: `anon:req:${fullVisitorC}:priced-req` },
        state: { S: "succeeded" },
        model: { S: "gpt-anon" },
        estimatedCostMicrousd: { N: "1500" },
        createdAt: { S: new Date(nowMs - 60_000).toISOString() },
        expiresAtMs: { N: String(nowMs - 60_000 + replayTtlMs) },
      },
      // Visitor D was denied pre-dispatch (rate limit / allowance) -> must NOT inflate inference requests/failures/visitors
      {
        pk: { S: `anon:req:${fullVisitorD}:denied-req` },
        state: { S: "failed" },
        failedBeforeDispatch: { BOOL: true },
        createdAt: { S: new Date(nowMs - 30_000).toISOString() },
        expiresAtMs: { N: String(nowMs - 30_000 + replayTtlMs) },
      },
      // Visitor E is still in pre-dispatch admitting state (or denial update failed) -> must NOT inflate pending requests
      {
        pk: { S: `anon:req:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee:admitting-req` },
        state: { S: "admitting" },
        createdAt: { S: new Date(nowMs - 10_000).toISOString() },
        expiresAtMs: { N: String(nowMs - 10_000 + replayTtlMs) },
      },
    ];

    const transport = createAwsSigV4RateLimitsTransport(
      { region: "us-west-1", tableName: "test-rate-limits" },
      {
        resolveCredentials: async () => ({
          accessKeyId: "AKIA_TEST",
          secretAccessKey: "SECRET_TEST",
        }),
        fetchFn: (async () =>
          new Response(JSON.stringify({ Items: mockItems }), {
            status: 200,
            headers: { "Content-Type": "application/x-amz-json-1.0" },
          })) as unknown as typeof fetch,
      },
    );

    const first = await transport.scanAnonymousUsage!({
      nowMs,
      sinceMs: nowMs - 86_400_000,
      allowanceWindowMs,
      replayTtlMs,
    });
    const second = await transport.scanAnonymousUsage!({
      nowMs: nowMs + 60_000,
      sinceMs: nowMs - 86_400_000,
      allowanceWindowMs,
      replayTtlMs,
    });

    // Visitors A, B, C counted; D excluded as failedBeforeDispatch
    expect(first.visitors).toBe(3);
    expect(first.textRequests).toBe(3);
    expect(first.failures).toBe(1);
    // A (expired allowance) + B (unpriced failure) = 2 unpriced; C is priced (1500)
    expect(first.unpriced).toBe(2);
    expect(first.estimatedMicrousd).toBe(1500);
    expect(first.operations).toHaveLength(2);
    const bOp = first.operations.find((op) => op.visitorHashPrefix === "bbbbbbbb")!;
    const bOpSecond = second.operations.find((op) => op.visitorHashPrefix === "bbbbbbbb")!;
    expect(bOp.id).not.toContain(fullVisitorB);
    expect(bOp.id).not.toContain(secretReqKey);
    expect(bOp.createdAt).toBe(bOpSecond.createdAt);
  });

  test("runAnonymousText fails closed and releases allowance when cloud dispatch-state write fails", async () => {
    let decremented = false;
    let providerInvoked = false;
    const mockTransport: Partial<CloudRateLimitsTransport> = {
      async claimAnonymousRequest() {
        return { status: "claimed" };
      },
      async consumeFixedWindow() {
        return { allowed: true };
      },
      async incrementAnonymousVisitorCount() {
        return { allowed: true, count: 1 };
      },
      async decrementAnonymousVisitorCount() {
        decremented = true;
      },
      async completeAnonymousRequest(_visitorHash, _requestKey, state) {
        if (state === "dispatched") throw new Error("DynamoDB write throttled");
      },
    };
    setCloudRateLimitsTransportForTests(mockTransport as CloudRateLimitsTransport);

    await expect(
      runAnonymousText(
        db,
        {
          visitorHash: "visitor-dispatch-fail",
          requestKey: "req-dispatch-fail",
          model: "gpt-anon",
          payload: { message: "hello" },
        },
        async () => {
          providerInvoked = true;
          return { ok: true };
        },
      ),
    ).rejects.toThrow("The free House preview is temporarily unavailable");

    expect(providerInvoked).toBe(false);
    expect(decremented).toBe(true);
  });
});
