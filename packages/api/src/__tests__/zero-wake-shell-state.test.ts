import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { getPermissionsForUser } from "../db/rbac.js";
import {
  createAwsSigV4AuthStateTransport,
  createInMemoryCloudAuthStateTransport,
  DynamoAuthUnavailableError,
  isDynamoAuthUnavailableError,
  MAX_SHELL_STATE_PAYLOAD_BYTES,
  setCloudAuthStateTransportForTests,
  type CloudAuthStateTransport,
  type CloudUserAuthSnapshot,
} from "../lib/aws-dynamodb-auth-state.js";
import {
  backfillCloudAuthStateFromDb,
  hashAttributionTouch,
  hashWebUserAgent,
  syncUserAuthSnapshotToCloud,
} from "../services/auth-state-sync.js";
import { createSessionToken } from "../middleware/auth.js";
import {
  authStateUnavailableResponse,
  createDatabaseWakeController,
  DATABASE_STATE_HEADER,
  databaseWakingResponse,
  isDeferredDatabaseWakePath,
} from "../middleware/database-wake.js";
import { createAuthRoutes } from "../routes/auth.js";
import { createCampaignAttributionRoutes } from "../routes/campaign-attribution.js";
import { createModerationRoutes } from "../routes/moderation.js";
import { createNotificationRoutes } from "../routes/notifications.js";
import { createOwnerLearningRoutes } from "../routes/owner-learning.js";
import { createProductionUpgradeRoutes } from "../routes/production-upgrade.js";
import { createEpisodeRoutes } from "../routes/episodes.js";
import {
  CURRENT_PRIVACY_VERSION,
  CURRENT_TERMS_VERSION,
  recordCurrentLegalAcceptance,
} from "../services/legal-acceptance.js";
import {
  issueCloudWebSessionRefreshToken,
  WEB_SESSION_REFRESH_COOKIE,
} from "../services/web-session-refresh.js";
import { reserveCreditHold } from "../services/credit-metering.js";
import {
  ACTIVE_SEASON_SHELL_KEY,
  MODERATION_PENDING_COUNT_SHELL_KEY,
  syncUserProductionTasksToCloud,
  syncUsersShellStateForGameBestEffort,
  userNextActionsShellKey,
  userOwnerLearningShellKey,
  userProductionTasksShellKey,
} from "../services/shell-state-sync.js";
import type { RawModerationPendingCounts } from "../services/moderation-intake.js";
import {
  claimModerationReview,
  decideModerationReview,
  previewModerationDecision,
  reopenModerationReview,
  triageModerationReview,
} from "../services/moderation-intake.js";
import type {
  ActiveSeasonMetaState,
  UserNextActionsRawState,
} from "../services/browser-notifications.js";
import {
  deletePushSubscription,
  upsertPushSubscription,
} from "../services/browser-notifications.js";
import type { UserProductionTasksCachedState } from "../services/production-upgrade.js";
import {
  PRODUCTION_TASKS_RECENT_WINDOW_MS,
  projectUserProductionTasksAtTime,
} from "../services/production-upgrade.js";
import type { OwnerLearningEligibleInputsCachedState } from "../services/owner-learning-eligibility.js";
import { dismissOwnerLearningPrompt } from "../services/owner-learning-analytics.js";
import { createSeason, closeSeason } from "../services/seasons.js";
import { joinQueue } from "../services/queue-enrollment.js";
import { createOwnedAgentProfile } from "../services/agent-profile-management.js";
import {
  flushPendingCloudDispatches,
  setCloudJobTransportForTests,
  setCloudWakeupOutboxStoreForTests,
} from "../services/cloud-job-dispatcher.js";
import { executeAsyncJob, parseAsyncJobEnvelope } from "../services/async-job-runner.js";
import { validateCampaignTouch } from "../services/campaign-conversions.js";
import { storeJson } from "../services/payload-storage.js";

const TEST_ORIGIN = "http://127.0.0.1:3000";
const TEST_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/house-async-jobs";
const TEST_AWS_CREDENTIALS = async () => ({
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
});

function makeUnreachableDb(): DrizzleDB {
  const fail = () => {
    throw new Error("PostgreSQL must NOT be touched during zero-wake DynamoDB shell requests");
  };
  return new Proxy({} as DrizzleDB, {
    get(_target, prop) {
      if (prop === "then") return undefined;
      return fail;
    },
  });
}

function makeSnapshot(
  userId: string,
  nowMs: number,
  overrides: Partial<CloudUserAuthSnapshot> = {},
): CloudUserAuthSnapshot {
  return {
    userId,
    publicId: randomUUID(),
    handle: `handle_${userId.slice(0, 6)}`,
    walletAddress: null,
    displayName: "Zero Wake Shell User",
    createdAt: new Date(nowMs).toISOString(),
    deletedAt: null,
    bannedAt: null,
    isServicePrincipal: false,
    servicePrincipalEnabled: false,
    roles: ["player"],
    permissions: [],
    legalAcceptance: {
      termsVersion: CURRENT_TERMS_VERSION,
      privacyVersion: CURRENT_PRIVACY_VERSION,
      acceptedAt: new Date(nowMs).toISOString(),
    },
    loginMethods: { privy: false, emailPassword: true, farcaster: false },
    analyticsPreference: {
      analytics: true,
      advertising: true,
      version: new Date(nowMs - 60_000).toISOString(),
      analyticsExplicit: false,
      advertisingExplicit: false,
      webUserAgentHash: hashWebUserAgent("HouseTestBrowser/1.0"),
      lastAttributionTouchHash: null,
    },
    revokedBeforeMs: 0,
    updatedAtMs: nowMs,
    ...overrides,
  };
}

function buildShellApp(options: {
  db?: DrizzleDB;
  nowMs?: () => number;
} = {}) {
  const db = options.db ?? makeUnreachableDb();
  let ensureReadyCalls = 0;
  const wakeController = createDatabaseWakeController(
    {
      async execute() {
        ensureReadyCalls += 1;
        return [{ "?column?": 1 }];
      },
    } as unknown as Pick<DrizzleDB, "execute">,
    {
      enabled: true,
      now: options.nowMs,
      initialDelayMs: 1,
      maxDelayMs: 2,
      maxWaitMs: 5,
      sleep: async () => undefined,
    },
  );
  const ensureReady = () => wakeController.ensureReady();
  const routeOpts = {
    ensureDatabaseReady: ensureReady,
    onDatabaseWakeFailure: () => wakeController.invalidate(),
    now: options.nowMs,
  };

  const app = new Hono();
  app.onError((error, c) => {
    if (isTransientDatabaseWakeError(error)) {
      wakeController.invalidate();
      return databaseWakingResponse(c, error);
    }
    if (isDynamoAuthUnavailableError(error)) {
      return authStateUnavailableResponse(c, error);
    }
    throw error;
  });
  app.use("*", wakeController.middleware);
  app.route("/", createAuthRoutes(db, { ensureDatabaseReady: ensureReady, now: options.nowMs }));
  app.route("/", createCampaignAttributionRoutes(db, routeOpts));
  app.route("/", createModerationRoutes(db, routeOpts));
  app.route("/", createProductionUpgradeRoutes(db, routeOpts));
  app.route("/", createEpisodeRoutes(db, routeOpts));
  app.route("/", createNotificationRoutes(db, routeOpts));
  app.route("/", createOwnerLearningRoutes(db, {
    ...routeOpts,
    now: options.nowMs ? () => new Date(options.nowMs!()) : undefined,
  }));

  return {
    app,
    wakeController,
    getEnsureReadyCalls: () => ensureReadyCalls,
    resetEnsureReadyCalls: () => {
      ensureReadyCalls = 0;
    },
  };
}

describe("zero-wake logged-in shell state (unit & HTTP routes, 0 DB)", () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of [
      "JWT_SECRET",
      "PUBLIC_URL",
      "WEB_BASE_URL",
      "HOUSE_AUTH_STATE_TABLE",
      "HOUSE_ASYNC_JOBS_QUEUE_URL",
    ]) {
      savedEnv[key] = process.env[key];
    }
    delete process.env.HOUSE_AUTH_STATE_TABLE;
    process.env.JWT_SECRET = "test-zero-wake-shell-secret-minimum-32-chars!!";
    process.env.PUBLIC_URL = TEST_ORIGIN;
    process.env.WEB_BASE_URL = TEST_ORIGIN;
  });

  afterEach(() => {
    setCloudAuthStateTransportForTests(null);
    setCloudJobTransportForTests(null);
    setCloudWakeupOutboxStoreForTests(null);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("defers all 5 logged-in shell routes when cloud auth state is active and bypasses unauthenticated probes without waking DB", async () => {
    const transport = createInMemoryCloudAuthStateTransport();
    setCloudAuthStateTransportForTests(transport);

    expect(isDeferredDatabaseWakePath("/api/attribution/retain", null, "POST", true)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/moderation/pending-count", null, "GET", true)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/billing/production-tasks", null, "GET", true)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/account/next-actions", null, "GET", true)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/agent-learning/eligible-inputs", null, "GET", true)).toBe(true);

    // Unauthenticated probes to all 5 routes must NEVER wake Aurora even if cloud auth state is off.
    setCloudAuthStateTransportForTests(null);
    const { app, getEnsureReadyCalls } = buildShellApp();
    for (const [method, path] of [
      ["POST", "/api/attribution/retain"],
      ["GET", "/api/moderation/pending-count"],
      ["GET", "/api/billing/production-tasks"],
      ["GET", "/api/account/next-actions"],
      ["GET", "/api/agent-learning/eligible-inputs"],
    ] as const) {
      const res = await app.request(`${TEST_ORIGIN}${path}`, {
        method,
        ...(method === "POST"
          ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ analytics: true, advertising: true }) }
          : {}),
      });
      expect(res.status).toBe(401);
    }
    expect(getEnsureReadyCalls()).toBe(0);
  });

  test("all 5 shell routes + /api/auth/me serve DynamoDB hits with 0 Postgres queries and 0 DB wakes", async () => {
    const nowMs = Date.parse("2026-12-25T12:00:00.000Z");
    const transport = createInMemoryCloudAuthStateTransport({ nowMs: () => nowMs });
    setCloudAuthStateTransportForTests(transport);
    await transport.markSeeded(nowMs);

    const userId = "user-shell-zero-db";
    const prefVersion = new Date(nowMs - 60_000).toISOString();
    const persistedTouch = validateCampaignTouch({
      campaign: "winter_launch",
      clickId: "gclid_abc",
      clickIdParam: "gclid",
      touchedAt: new Date(nowMs - 30_000).toISOString(),
    })!;
    const userSnapshot = makeSnapshot(userId, nowMs, {
      roles: ["moderator"],
      permissions: ["review_agent_content"],
      analyticsPreference: {
        analytics: true,
        advertising: true,
        version: prefVersion,
        analyticsExplicit: false,
        advertisingExplicit: false,
        webUserAgentHash: hashWebUserAgent("HouseTestBrowser/1.0"),
        lastAttributionTouchHash: hashAttributionTouch(persistedTouch),
      },
    });
    await transport.putUserSnapshot(userSnapshot);

    const rawModeration: RawModerationPendingCounts = {
      ordinaryPendingCount: 4,
      escalatedPendingCount: 7,
      ordinaryFlaggedPendingCount: 2,
      escalatedFlaggedPendingCount: 3,
    };
    await transport.commitShellStateIfGeneration(
      MODERATION_PENDING_COUNT_SHELL_KEY,
      null,
      rawModeration,
      nowMs,
    );

    const prodTasksPayload: UserProductionTasksCachedState = {
      entries: [
        {
          task: {
            gameId: "game-1",
            gameSlug: "game-one",
            gameKind: "influence",
            gameTitle: "Game One",
            status: "active",
            reconciling: false,
            visuals: { total: 4, ready: 2, active: 2, failed: 0 },
            audio: null,
            updatedAt: new Date(nowMs - 10_000).toISOString(),
          },
          simpleDropAtMs: null,
          revalidateAtMs: null,
        },
      ],
      activeCount: 1,
      hasOverflow: false,
    };
    await transport.commitShellStateIfGeneration(
      userProductionTasksShellKey(userId),
      null,
      prodTasksPayload,
      nowMs,
    );

    const activeSeasonMeta: ActiveSeasonMetaState = {
      season: {
        id: "season-1",
        slug: "season-1",
        name: "Season 1",
        admissionStartsAt: new Date(nowMs - 3600_000).toISOString(),
        admissionClosesAt: new Date(nowMs + 3600_000).toISOString(),
      },
      closedSeasonCount: 1,
    };
    await transport.commitShellStateIfGeneration(
      ACTIVE_SEASON_SHELL_KEY,
      null,
      activeSeasonMeta,
      nowMs,
    );

    const nextActionsRaw: UserNextActionsRawState = {
      agentCount: 2,
      hasEligibleSeasonAgent: true,
      enrolledInFreeQueue: true,
      observedClosedSeasonCount: 1,
      seasonPromptSuppression: null,
      hasCompletedGames: true,
      hasActivePushSubscription: false,
    };
    await transport.commitShellStateIfGeneration(
      userNextActionsShellKey(userId),
      null,
      nextActionsRaw,
      nowMs,
    );

    const learningPayload: OwnerLearningEligibleInputsCachedState = {
      data: {
        eligibilityPolicyVersion: "owner-learning-eligibility-v4",
        credit: {
          mode: "metered",
          balance: 1,
          nextAvailableAt: null,
          latestEligibleCompletion: null,
          refillCompletion: null,
          qualifyingCompletionCount: 1,
        },
        canSelectModelTier: false,
        modelTiers: [],
        reviewPricing: {
          hasGameMasterPass: false,
          privileged: false,
          houseCreditBalance: 0,
          rollingCooldownHours: 24,
          tiers: {
            balanced: { includedWithEarned: true, extraReviewCredits: 5 },
            high_craft: { includedWithEarned: false, creditCost: 15 },
            flagship: { includedWithEarned: false, creditCost: 30 },
          },
        },
        profiles: [],
        recommendedAgentProfileId: null,
        prompt: { threshold: 1, prominent: false, suppressedByDismissal: false },
        openReview: null,
      },
      cooldownExpiresAtMs: null,
      compPassExpiresAtMs: null,
    };
    await transport.commitShellStateIfGeneration(
      userOwnerLearningShellKey(userId),
      null,
      learningPayload,
      nowMs,
    );

    const jwt = await createSessionToken(userId, {
      roles: ["moderator"],
      permissions: ["review_agent_content"],
    });
    const { app, getEnsureReadyCalls } = buildShellApp({ nowMs: () => nowMs });
    const authHeaders = {
      Authorization: `Bearer ${jwt}`,
      "User-Agent": "HouseTestBrowser/1.0",
    };

    // 1. GET /api/auth/me exposes analyticsPreference with 0 DB queries
    const meRes = await app.request(`${TEST_ORIGIN}/api/auth/me`, { headers: authHeaders });
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const meBody = (await meRes.json()) as {
      analyticsPreference?: { analytics: boolean; advertising: boolean; version: string };
    };
    expect(meBody.analyticsPreference).toMatchObject({
      analytics: true,
      advertising: true,
      version: prefVersion,
    });

    // 2. POST /api/attribution/retain with matching pref, UA, and already-persisted touch -> 0 DB
    const attrRes = await app.request(`${TEST_ORIGIN}/api/attribution/retain`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        analytics: true,
        advertising: true,
        explicitChoice: false,
        expectedVersion: prefVersion,
        firstTouch: { campaign: "winter_launch", clickId: "gclid_abc", clickIdParam: "gclid", touchedAt: new Date(nowMs - 30_000).toISOString() },
        lastTouch: { campaign: "winter_launch", clickId: "gclid_abc", clickIdParam: "gclid", touchedAt: new Date(nowMs - 30_000).toISOString() },
      }),
    });
    expect(attrRes.status).toBe(200);
    expect(attrRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await attrRes.json()).toEqual({
      analytics: true,
      advertising: true,
      version: prefVersion,
      webUserAgentSynced: true,
    });

    // 3. GET /api/moderation/pending-count -> ordinary moderator sees ONLY ordinary + ordinary-flagged counts!
    const modRes = await app.request(`${TEST_ORIGIN}/api/moderation/pending-count`, { headers: authHeaders });
    expect(modRes.status).toBe(200);
    expect(modRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await modRes.json()).toMatchObject({
      pendingCount: 4,
      ordinaryPendingCount: 4,
      escalatedPendingCount: 0,
      flaggedPendingCount: 2,
    });

    // 4. GET /api/billing/production-tasks -> 0 DB
    const prodRes = await app.request(`${TEST_ORIGIN}/api/billing/production-tasks`, { headers: authHeaders });
    expect(prodRes.status).toBe(200);
    expect(prodRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const prodBody = (await prodRes.json()) as { activeCount: number; tasks: Array<{ gameId: string }> };
    expect(prodBody.activeCount).toBe(1);
    expect(prodBody.tasks[0]?.gameId).toBe("game-1");

    // 5. GET /api/account/next-actions -> 0 DB
    const nextRes = await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers: authHeaders });
    expect(nextRes.status).toBe(200);
    expect(nextRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await nextRes.json()).toMatchObject({
      agentCount: 2,
      hasEligibleSeasonAgent: true,
      enrolledInActiveSeason: true,
      activeSeasonOpen: true,
      activeSeasonSlug: "season-1",
      hasCompletedGames: true,
      hasActivePushSubscription: false,
    });

    // 6. GET /api/agent-learning/eligible-inputs -> 0 DB
    const learnRes = await app.request(`${TEST_ORIGIN}/api/agent-learning/eligible-inputs`, { headers: authHeaders });
    expect(learnRes.status).toBe(200);
    expect(learnRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await learnRes.json()).toMatchObject({
      eligibilityPolicyVersion: "owner-learning-eligibility-v4",
      credit: { mode: "metered", balance: 1 },
      mcp: { connectionState: "not_connected" },
    });

    expect(getEnsureReadyCalls()).toBe(0);
  });

  test("enforces RBAC, escalated vs ordinary moderation isolation, revoked/banned fail-closed, and 503 on DynamoDB outage with 0 DB queries", async () => {
    const nowMs = Date.parse("2026-12-25T12:00:00.000Z");
    const transport = createInMemoryCloudAuthStateTransport({ nowMs: () => nowMs });
    setCloudAuthStateTransportForTests(transport);
    await transport.markSeeded(nowMs);

    const playerId = "user-plain-player";
    const adminId = "user-escalated-mod";
    const bannedId = "user-banned";
    await transport.putUserSnapshot(makeSnapshot(playerId, nowMs, { roles: ["player"], permissions: [] }));
    await transport.putUserSnapshot(makeSnapshot(adminId, nowMs, {
      roles: ["admin"],
      permissions: ["review_agent_content", "review_moderation_escalations"],
    }));
    await transport.putUserSnapshot(makeSnapshot(bannedId, nowMs, {
      bannedAt: new Date(nowMs - 1_000).toISOString(),
      revokedBeforeMs: nowMs,
    }));

    await transport.commitShellStateIfGeneration(
      MODERATION_PENDING_COUNT_SHELL_KEY,
      null,
      {
        ordinaryPendingCount: 3,
        escalatedPendingCount: 5,
        ordinaryFlaggedPendingCount: 1,
        escalatedFlaggedPendingCount: 4,
      } satisfies RawModerationPendingCounts,
      nowMs,
    );

    const { app, getEnsureReadyCalls } = buildShellApp({ nowMs: () => nowMs });

    // Unprivileged user receives 403 on moderation/pending-count with 0 DB queries
    const playerJwt = await createSessionToken(playerId, { roles: ["player"], permissions: [] });
    const forbiddenRes = await app.request(`${TEST_ORIGIN}/api/moderation/pending-count`, {
      headers: { Authorization: `Bearer ${playerJwt}` },
    });
    expect(forbiddenRes.status).toBe(403);

    // Escalated moderator receives combined ordinary + escalated + flagged counts
    const adminJwt = await createSessionToken(adminId, {
      roles: ["admin"],
      permissions: ["review_agent_content", "review_moderation_escalations"],
    });
    const adminRes = await app.request(`${TEST_ORIGIN}/api/moderation/pending-count`, {
      headers: { Authorization: `Bearer ${adminJwt}` },
    });
    expect(adminRes.status).toBe(200);
    expect(await adminRes.json()).toMatchObject({
      pendingCount: 8,
      ordinaryPendingCount: 3,
      escalatedPendingCount: 5,
      flaggedPendingCount: 5,
    });

    // Banned/revoked user fails closed with 401 across ALL 5 endpoints with 0 DB queries
    const bannedJwt = await createSessionToken(bannedId, { roles: ["admin"], permissions: ["review_moderation"] });
    for (const [method, path] of [
      ["POST", "/api/attribution/retain"],
      ["GET", "/api/moderation/pending-count"],
      ["GET", "/api/billing/production-tasks"],
      ["GET", "/api/account/next-actions"],
      ["GET", "/api/agent-learning/eligible-inputs"],
    ] as const) {
      const res = await app.request(`${TEST_ORIGIN}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${bannedJwt}`,
          ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        },
        ...(method === "POST" ? { body: JSON.stringify({ analytics: true, advertising: true }) } : {}),
      });
      expect(res.status).toBe(401);
    }

    // DynamoDB outage returns 503 AUTH_STATE_UNAVAILABLE without waking Aurora
    const outageTransport: CloudAuthStateTransport = {
      ...transport,
      async getUserSnapshot() {
        throw new DynamoAuthUnavailableError("simulated DynamoDB outage");
      },
    };
    setCloudAuthStateTransportForTests(outageTransport);
    const outageRes = await app.request(`${TEST_ORIGIN}/api/account/next-actions`, {
      headers: { Authorization: `Bearer ${playerJwt}` },
    });
    expect(outageRes.status).toBe(503);
    expect(await outageRes.json()).toMatchObject({ code: "AUTH_STATE_UNAVAILABLE" });
    expect(getEnsureReadyCalls()).toBe(0);
  });

  test("evaluates time-based windows dynamically at read time (7d production tasks, season window/close/suppression, 24h learning cooldown) with 0 DB queries", async () => {
    let nowMs = Date.parse("2026-12-25T12:00:00.000Z");
    const transport = createInMemoryCloudAuthStateTransport({ nowMs: () => nowMs });
    setCloudAuthStateTransportForTests(transport);
    await transport.markSeeded(nowMs);

    const userId = "user-time-windows";
    await transport.putUserSnapshot(makeSnapshot(userId, nowMs));
    const jwt = await createSessionToken(userId, { roles: ["player"], permissions: [] });
    const { app, getEnsureReadyCalls } = buildShellApp({ nowMs: () => nowMs });
    const headers = { Authorization: `Bearer ${jwt}` };

    // 1. Production tasks: active task stays, recent task expires past 7-day window dynamically
    const recentCreatedAtMs = nowMs - PRODUCTION_TASKS_RECENT_WINDOW_MS + 60_000;
    await transport.commitShellStateIfGeneration(
      userProductionTasksShellKey(userId),
      null,
      {
        entries: [
          {
            task: {
              gameId: "active-g",
              gameSlug: "active-g",
              gameKind: "influence",
              gameTitle: "Active",
              status: "active",
              reconciling: false,
              visuals: { total: 2, ready: 1, active: 1, failed: 0 },
              audio: null,
              updatedAt: new Date(nowMs).toISOString(),
            },
            simpleDropAtMs: null,
            revalidateAtMs: null,
          },
          {
            task: {
              gameId: "recent-g",
              gameSlug: "recent-g",
              gameKind: "influence",
              gameTitle: "Recent",
              status: "ready",
              reconciling: false,
              visuals: { total: 2, ready: 2, active: 0, failed: 0 },
              audio: null,
              updatedAt: new Date(recentCreatedAtMs).toISOString(),
            },
            simpleDropAtMs: recentCreatedAtMs + PRODUCTION_TASKS_RECENT_WINDOW_MS,
            revalidateAtMs: null,
          },
        ],
        activeCount: 1,
        hasOverflow: false,
      } satisfies UserProductionTasksCachedState,
      nowMs,
    );

    const prodBefore = await (await app.request(`${TEST_ORIGIN}/api/billing/production-tasks`, { headers })).json() as {
      tasks: Array<{ gameId: string }>;
      activeCount: number;
    };
    expect(prodBefore.tasks.map((t) => t.gameId)).toEqual(["active-g", "recent-g"]);

    // 2. Next actions: season admissionStartsAt / admissionClosesAt, suppression expiry, and O(1) closedSeasonCount
    await transport.commitShellStateIfGeneration(
      ACTIVE_SEASON_SHELL_KEY,
      null,
      {
        season: {
          id: "season-future",
          slug: "season-future",
          name: "Future Season",
          admissionStartsAt: new Date(nowMs + 30_000).toISOString(),
          admissionClosesAt: new Date(nowMs + 120_000).toISOString(),
        },
        closedSeasonCount: 0,
      } satisfies ActiveSeasonMetaState,
      nowMs,
    );
    await transport.commitShellStateIfGeneration(
      userNextActionsShellKey(userId),
      null,
      {
        agentCount: 1,
        hasEligibleSeasonAgent: true,
        enrolledInFreeQueue: true,
        observedClosedSeasonCount: 0,
        seasonPromptSuppression: {
          seasonId: "season-future",
          suppressedUntil: new Date(nowMs + 60_000).toISOString(),
        },
        hasCompletedGames: false,
        hasActivePushSubscription: false,
      } satisfies UserNextActionsRawState,
      nowMs,
    );

    // 3. Owner learning: rolling cooldown flips balance 0 -> 1 dynamically at read time
    const cooldownEndIso = new Date(nowMs + 90_000).toISOString();
    await transport.commitShellStateIfGeneration(
      userOwnerLearningShellKey(userId),
      null,
      {
        data: {
          eligibilityPolicyVersion: "owner-learning-eligibility-v4",
          credit: {
            mode: "metered",
            balance: 0,
            nextAvailableAt: cooldownEndIso,
            latestEligibleCompletion: null,
            refillCompletion: null,
            qualifyingCompletionCount: 1,
          },
          canSelectModelTier: false,
          modelTiers: [],
          reviewPricing: {
            hasGameMasterPass: false,
            privileged: false,
            houseCreditBalance: 0,
            rollingCooldownHours: 24,
            tiers: {
              balanced: { includedWithEarned: true, extraReviewCredits: 5 },
              high_craft: { includedWithEarned: false, creditCost: 15 },
              flagship: { includedWithEarned: false, creditCost: 30 },
            },
          },
          profiles: [],
          recommendedAgentProfileId: null,
          prompt: { threshold: 1, prominent: false, suppressedByDismissal: false },
          openReview: null,
        },
        cooldownExpiresAtMs: nowMs + 90_000,
        compPassExpiresAtMs: null,
      } satisfies OwnerLearningEligibleInputsCachedState,
      nowMs,
    );

    // At T+0s: season not open yet, cooldown active
    expect(await (await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers })).json()).toMatchObject({
      activeSeasonOpen: false,
      enrolledInActiveSeason: true,
      seasonPromptSuppressed: false,
    });
    expect(await (await app.request(`${TEST_ORIGIN}/api/agent-learning/eligible-inputs`, { headers })).json()).toMatchObject({
      credit: { mode: "metered", balance: 0, nextAvailableAt: cooldownEndIso },
    });

    // Advance to T+45s: season opens AND suppression is active
    nowMs += 45_000;
    expect(await (await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers })).json()).toMatchObject({
      activeSeasonOpen: true,
      seasonPromptSuppressed: true,
    });

    // Advance to T+100s: recent production task dropped (strictly past 7-day boundary), suppression expired, learning cooldown flipped to balance=1!
    // First verify inclusive exact-boundary behavior (F-007): at exact expiry (T+60s), task is STILL included!
    nowMs += 15_000;
    const prodExactBoundary = await (await app.request(`${TEST_ORIGIN}/api/billing/production-tasks`, { headers })).json() as {
      tasks: Array<{ gameId: string }>;
    };
    expect(prodExactBoundary.tasks.map((t) => t.gameId)).toEqual(["active-g", "recent-g"]);

    // Verify F-007 for mixed/overflow revalidation boundary: inclusive at exact expiry, revalidates at expiry + 1ms
    const expiryMs = recentCreatedAtMs + PRODUCTION_TASKS_RECENT_WINDOW_MS;
    const mixedState: UserProductionTasksCachedState = {
      entries: [
        {
          task: {
            gameId: "mixed-g",
            gameSlug: "mixed-g",
            gameKind: "influence",
            gameTitle: "Mixed",
            status: "ready",
            reconciling: false,
            visuals: { total: 2, ready: 2, active: 0, failed: 0 },
            audio: { status: "ready", readyClips: 2, totalClips: 2 },
            updatedAt: new Date(recentCreatedAtMs).toISOString(),
          },
          simpleDropAtMs: null,
          revalidateAtMs: expiryMs,
        },
      ],
      activeCount: 0,
      hasOverflow: false,
    };
    expect(projectUserProductionTasksAtTime(mixedState, expiryMs - 1).hit).toBe(true);
    expect(projectUserProductionTasksAtTime(mixedState, expiryMs).hit).toBe(true);
    expect(projectUserProductionTasksAtTime(mixedState, expiryMs + 1).hit).toBe(false);

    nowMs += 40_000;
    const prodAfter = await (await app.request(`${TEST_ORIGIN}/api/billing/production-tasks`, { headers })).json() as {
      tasks: Array<{ gameId: string }>;
    };
    expect(prodAfter.tasks.map((t) => t.gameId)).toEqual(["active-g"]);
    expect(await (await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers })).json()).toMatchObject({
      activeSeasonOpen: true,
      seasonPromptSuppressed: false,
    });
    expect(await (await app.request(`${TEST_ORIGIN}/api/agent-learning/eligible-inputs`, { headers })).json()).toMatchObject({
      credit: { mode: "metered", balance: 1, nextAvailableAt: null },
    });

    // Advance to T+150s + bump closedSeasonCount -> season closes AND enrolledInActiveSeason drops in O(1)!
    nowMs += 50_000;
    const gen = await transport.markShellStateDirty(ACTIVE_SEASON_SHELL_KEY, nowMs);
    await transport.commitShellStateIfGeneration(
      ACTIVE_SEASON_SHELL_KEY,
      gen,
      { season: null, closedSeasonCount: 1 } satisfies ActiveSeasonMetaState,
      nowMs,
    );
    expect(await (await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers })).json()).toMatchObject({
      activeSeasonOpen: false,
      enrolledInActiveSeason: false,
    });

    expect(getEnsureReadyCalls()).toBe(0);
  });

  test("enforces epoch-stamped CAS against stale concurrent writers, oversized-item guard, and AWS SigV4 shell-state transport", async () => {
    const nowMs = Date.parse("2026-12-25T12:00:00.000Z");
    const transport = createInMemoryCloudAuthStateTransport({ nowMs: () => nowMs });

    // Stale writer race: gen1 starts, gen2 overtakes, gen1 commit MUST be rejected
    const gen1 = await transport.markShellStateDirty(MODERATION_PENDING_COUNT_SHELL_KEY, nowMs);
    const gen2 = await transport.markShellStateDirty(MODERATION_PENDING_COUNT_SHELL_KEY, nowMs + 10);
    expect(gen2).toBeGreaterThan(gen1);

    const committed2 = await transport.commitShellStateIfGeneration(
      MODERATION_PENDING_COUNT_SHELL_KEY,
      gen2,
      { ordinaryPendingCount: 9, escalatedPendingCount: 0, ordinaryFlaggedPendingCount: 0, escalatedFlaggedPendingCount: 0 },
      nowMs + 20,
    );
    expect(committed2).toBe(true);

    const committed1 = await transport.commitShellStateIfGeneration(
      MODERATION_PENDING_COUNT_SHELL_KEY,
      gen1,
      { ordinaryPendingCount: 1, escalatedPendingCount: 0, ordinaryFlaggedPendingCount: 0, escalatedFlaggedPendingCount: 0 },
      nowMs + 30,
    );
    expect(committed1).toBe(false);
    const latest = await transport.getShellState<RawModerationPendingCounts>(MODERATION_PENDING_COUNT_SHELL_KEY);
    expect(latest?.dirty).toBe(false);
    expect(latest?.payload?.ordinaryPendingCount).toBe(9);

    // Oversized payload marks `oversized: true` cleanly instead of failing DynamoDB 400KB limit
    const gen3 = await transport.markShellStateDirty("shell:prod-tasks:big", nowMs);
    const oversizedCommit = await transport.commitShellStateIfGeneration(
      "shell:prod-tasks:big",
      gen3,
      { blob: "x".repeat(MAX_SHELL_STATE_PAYLOAD_BYTES + 100) },
      nowMs,
    );
    expect(oversizedCommit).toBe(true);
    const bigRec = await transport.getShellState("shell:prod-tasks:big");
    expect(bigRec?.oversized).toBe(true);
    expect(bigRec?.payload).toBeNull();

    // Verify AWS SigV4 transport serializes DynamoDB shell-state operations cleanly
    const ops: string[] = [];
    const mockFetch: typeof fetch = Object.assign(
      async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const target = String((init?.headers as Record<string, string>)["x-amz-target"] ?? "");
        ops.push(target);
        if (target.endsWith(".UpdateItem")) {
          return Response.json({ Attributes: { generation: { N: "2" } } });
        }
        if (target.endsWith(".PutItem")) {
          return Response.json({});
        }
        if (target.endsWith(".GetItem")) {
          return Response.json({
            Item: {
              pk: { S: MODERATION_PENDING_COUNT_SHELL_KEY },
              generation: { N: "2" },
              dirty: { BOOL: false },
              oversized: { BOOL: false },
              payload: { S: JSON.stringify({ ordinaryPendingCount: 5 }) },
              updatedAtMs: { N: String(nowMs) },
            },
          });
        }
        if (target.endsWith(".BatchGetItem")) {
          return Response.json({
            Responses: {
              "HouseAuthState-test": [
                {
                  pk: { S: ACTIVE_SEASON_SHELL_KEY },
                  generation: { N: "1" },
                  dirty: { BOOL: false },
                  oversized: { BOOL: false },
                  payload: { S: JSON.stringify({ season: null, closedSeasonCount: 0 }) },
                  updatedAtMs: { N: String(nowMs) },
                },
              ],
            },
          });
        }
        return Response.json({});
      },
      { preconnect: globalThis.fetch.preconnect },
    );
    const awsTransport = createAwsSigV4AuthStateTransport(
      { region: "us-west-1", tableName: "HouseAuthState-test" },
      {
        resolveCredentials: TEST_AWS_CREDENTIALS,
        fetchFn: mockFetch,
      },
    );
    expect(await awsTransport.markShellStateDirty(MODERATION_PENDING_COUNT_SHELL_KEY, nowMs)).toBe(2);
    expect(await awsTransport.commitShellStateIfGeneration(MODERATION_PENDING_COUNT_SHELL_KEY, 2, { ordinaryPendingCount: 5 }, nowMs)).toBe(true);
    const got = await awsTransport.getShellState<{ ordinaryPendingCount: number }>(MODERATION_PENDING_COUNT_SHELL_KEY);
    expect(got?.payload?.ordinaryPendingCount).toBe(5);
    const batch = await awsTransport.batchGetShellStates([
      ACTIVE_SEASON_SHELL_KEY,
      MODERATION_PENDING_COUNT_SHELL_KEY,
    ]);
    expect(batch.get(ACTIVE_SEASON_SHELL_KEY)?.generation).toBe(1);
    expect(ops).toEqual([
      "DynamoDB_20120810.UpdateItem",
      "DynamoDB_20120810.UpdateItem",
      "DynamoDB_20120810.GetItem",
      "DynamoDB_20120810.BatchGetItem",
    ]);
  });
});

describe("zero-wake logged-in shell state (PostgreSQL write-through & reconciliation integration)", () => {
  let db: DrizzleDB;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const key of [
      "JWT_SECRET",
      "PUBLIC_URL",
      "WEB_BASE_URL",
      "HOUSE_AUTH_STATE_TABLE",
      "HOUSE_ASYNC_JOBS_QUEUE_URL",
    ]) {
      savedEnv[key] = process.env[key];
    }
    delete process.env.HOUSE_AUTH_STATE_TABLE;
    process.env.JWT_SECRET = "test-zero-wake-shell-pg-secret-minimum-32-chars!!";
    process.env.PUBLIC_URL = TEST_ORIGIN;
    process.env.WEB_BASE_URL = TEST_ORIGIN;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = TEST_QUEUE_URL;

    db = await setupTestDB();
    await seedRBAC(db);
  });

  afterEach(async () => {
    await flushPendingCloudDispatches();
    setCloudAuthStateTransportForTests(null);
    setCloudJobTransportForTests(null);
    setCloudWakeupOutboxStoreForTests(null);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function seedUser(options: { roles?: string[]; handle?: string } = {}) {
    const id = randomUUID();
    const publicId = randomUUID();
    await db.insert(schema.users).values({
      id,
      publicId,
      handle: options.handle ?? `user${id.slice(0, 8)}`,
      displayName: `User ${id.slice(0, 6)}`,
      walletAddress: null,
    });
    for (const roleName of options.roles ?? []) {
      const [role] = await db
        .select({ id: schema.roles.id })
        .from(schema.roles)
        .where(eq(schema.roles.name, roleName))
        .limit(1);
      if (role) {
        await db.insert(schema.userRoles).values({
          userId: id,
          roleId: role.id,
        });
      }
    }
    const rbac = await getPermissionsForUser(db, id);
    await recordCurrentLegalAcceptance(db, id, "existing_account", "a".repeat(40));
    await syncUserAuthSnapshotToCloud(db, id);
    const token = await createSessionToken(id, {
      roles: rbac.roles,
      permissions: rbac.permissions,
    });
    return { id, publicId, token };
  }

  test("analytics preference write-through: initial wake -> 0-DB repeat -> GPC downgrade -> touch dedupe -> explicit withdrawal", async () => {
    const transport = createInMemoryCloudAuthStateTransport();
    setCloudAuthStateTransportForTests(transport);
    await transport.markSeeded(Date.now());
    setCloudJobTransportForTests({ async send() { return { messageId: "msg-noop" }; } });

    const user = await seedUser();
    const { app, wakeController, getEnsureReadyCalls, resetEnsureReadyCalls } = buildShellApp({ db });
    const headers = {
      Authorization: `Bearer ${user.token}`,
      "Content-Type": "application/json",
      "User-Agent": "HouseBrowser/2.0",
    };

    // 1. Initial retain (no expectedVersion) wakes DB once and creates preference (webUserAgent still null until versioned call)
    const first = await app.request(`${TEST_ORIGIN}/api/attribution/retain`, {
      method: "POST",
      headers,
      body: JSON.stringify({ analytics: true, advertising: true, explicitChoice: false }),
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { analytics: boolean; advertising: boolean; version: string };
    expect(firstBody.analytics).toBe(true);
    expect(firstBody.advertising).toBe(true);
    expect(getEnsureReadyCalls()).toBe(1);

    // 2. Subsequent /api/auth/me takes 0 DB wakes even with cold DB!
    wakeController.invalidate();
    resetEnsureReadyCalls();
    const meRes = await app.request(`${TEST_ORIGIN}/api/auth/me`, { headers: { Authorization: `Bearer ${user.token}` } });
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect((await meRes.json() as { analyticsPreference?: { version: string } }).analyticsPreference?.version).toBe(firstBody.version);
    expect(getEnsureReadyCalls()).toBe(0);

    // 3. First versioned retain persists User-Agent + new campaign touch (1 wake), then repeat calls take 0 DB wakes!
    const touch = {
      campaign: "paid_launch",
      clickId: "gclid_999",
      clickIdParam: "gclid",
      touchedAt: new Date().toISOString(),
    };
    const withTouch = await app.request(`${TEST_ORIGIN}/api/attribution/retain`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        analytics: true,
        advertising: true,
        explicitChoice: false,
        expectedVersion: firstBody.version,
        firstTouch: touch,
        lastTouch: touch,
      }),
    });
    expect(withTouch.status).toBe(200);
    expect(getEnsureReadyCalls()).toBe(1);

    // 4. Replaying with matching UA + no touch OR the EXACT same touch on page reload takes 0 DB wakes!
    wakeController.invalidate();
    resetEnsureReadyCalls();
    const repeatNoTouch = await app.request(`${TEST_ORIGIN}/api/attribution/retain`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        analytics: true,
        advertising: true,
        explicitChoice: false,
        expectedVersion: firstBody.version,
      }),
    });
    expect(repeatNoTouch.status).toBe(200);
    expect(repeatNoTouch.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const sameTouchReload = await app.request(`${TEST_ORIGIN}/api/attribution/retain`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        analytics: true,
        advertising: true,
        explicitChoice: false,
        expectedVersion: firstBody.version,
        firstTouch: touch,
        lastTouch: touch,
      }),
    });
    expect(sameTouchReload.status).toBe(200);
    expect(sameTouchReload.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(getEnsureReadyCalls()).toBe(0);

    // 5. Sec-GPC: 1 downgrades advertising true -> false (wakes DB once), then repeat Sec-GPC takes 0 DB wakes
    const gpc = await app.request(`${TEST_ORIGIN}/api/attribution/retain`, {
      method: "POST",
      headers: { ...headers, "Sec-GPC": "1" },
      body: JSON.stringify({
        analytics: true,
        advertising: true,
        explicitChoice: false,
        expectedVersion: firstBody.version,
      }),
    });
    expect(gpc.status).toBe(200);
    const gpcBody = (await gpc.json()) as { analytics: boolean; advertising: boolean; version: string };
    expect(gpcBody.advertising).toBe(false);
    expect(getEnsureReadyCalls()).toBe(1);

    wakeController.invalidate();
    resetEnsureReadyCalls();
    const gpcRepeat = await app.request(`${TEST_ORIGIN}/api/attribution/retain`, {
      method: "POST",
      headers: { ...headers, "Sec-GPC": "1" },
      body: JSON.stringify({
        analytics: true,
        advertising: true,
        explicitChoice: false,
        expectedVersion: gpcBody.version,
      }),
    });
    expect(gpcRepeat.status).toBe(200);
    expect(gpcRepeat.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(getEnsureReadyCalls()).toBe(0);

    // 6. Explicit withdrawal wakes DB, clears attribution, and syncs lastAttributionTouchHash = null
    const withdraw = await app.request(`${TEST_ORIGIN}/api/attribution/retain`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        analytics: false,
        advertising: false,
        explicitChoice: true,
        expectedVersion: gpcBody.version,
      }),
    });
    expect(withdraw.status).toBe(200);
    expect(getEnsureReadyCalls()).toBe(1);
    const snap = await transport.getUserSnapshot(user.id);
    expect(snap?.analyticsPreference?.analytics).toBe(false);
    expect(snap?.analyticsPreference?.advertising).toBe(false);
    expect(snap?.analyticsPreference?.lastAttributionTouchHash).toBeNull();

    // 7. F-003: Direct-visit explicit advertising opt-in after withdrawal returns webUserAgentSynced: false
    //    on version-changing call #1, then version-matched follow-up persists webUserAgent & returns true!
    const withdrawnBody = (await withdraw.json()) as { version: string };
    wakeController.invalidate();
    resetEnsureReadyCalls();
    const reOptIn = await app.request(`${TEST_ORIGIN}/api/attribution/retain`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        analytics: true,
        advertising: true,
        analyticsExplicit: true,
        advertisingExplicit: true,
        explicitChoice: true,
        expectedVersion: withdrawnBody.version,
      }),
    });
    expect(reOptIn.status).toBe(200);
    const reOptInBody = (await reOptIn.json()) as {
      analytics: boolean;
      advertising: boolean;
      version: string;
      webUserAgentSynced?: boolean;
    };
    expect(reOptInBody.advertising).toBe(true);
    expect(reOptInBody.webUserAgentSynced).toBe(false);

    const uaFollowUp = await app.request(`${TEST_ORIGIN}/api/attribution/retain`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        analytics: true,
        advertising: true,
        analyticsExplicit: true,
        advertisingExplicit: true,
        explicitChoice: false,
        expectedVersion: reOptInBody.version,
      }),
    });
    expect(uaFollowUp.status).toBe(200);
    const uaFollowUpBody = (await uaFollowUp.json()) as { webUserAgentSynced?: boolean; version: string };
    expect(uaFollowUpBody.webUserAgentSynced).toBe(true);
    const [savedPrefRow] = await db
      .select({ webUserAgent: schema.userAnalyticsPreferences.webUserAgent })
      .from(schema.userAnalyticsPreferences)
      .where(eq(schema.userAnalyticsPreferences.userId, user.id));
    expect(savedPrefRow?.webUserAgent).toBe("HouseBrowser/2.0");

    // Repeat request with matching UA now takes 0 DB wakes!
    wakeController.invalidate();
    resetEnsureReadyCalls();
    const afterUaSync = await app.request(`${TEST_ORIGIN}/api/attribution/retain`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        analytics: true,
        advertising: true,
        explicitChoice: false,
        expectedVersion: uaFollowUpBody.version,
      }),
    });
    expect(afterUaSync.status).toBe(200);
    expect(afterUaSync.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(getEnsureReadyCalls()).toBe(0);

    // 8. F-002: Header-only Sec-GPC: 1 on GET /api/auth/me persists advertising downgrade while preserving analytics!
    wakeController.invalidate();
    resetEnsureReadyCalls();
    const meGpc = await app.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: {
        Authorization: `Bearer ${user.token}`,
        "User-Agent": "HouseBrowser/2.0",
        "Sec-GPC": "1",
      },
    });
    expect(meGpc.status).toBe(200);
    const meGpcBody = (await meGpc.json()) as {
      analyticsPreference?: { analytics: boolean; advertising: boolean; webUserAgentSynced?: boolean };
    };
    expect(meGpcBody.analyticsPreference).toMatchObject({
      analytics: true,
      advertising: false,
      webUserAgentSynced: true,
    });
    expect(getEnsureReadyCalls()).toBe(1);
    const [afterMeGpcRow] = await db
      .select({
        analytics: schema.userAnalyticsPreferences.analytics,
        advertising: schema.userAnalyticsPreferences.advertising,
        webUserAgent: schema.userAnalyticsPreferences.webUserAgent,
      })
      .from(schema.userAnalyticsPreferences)
      .where(eq(schema.userAnalyticsPreferences.userId, user.id));
    expect(afterMeGpcRow).toEqual({ analytics: true, advertising: false, webUserAgent: null });

    // Subsequent Sec-GPC: 1 /api/auth/me takes 0 DB wakes!
    wakeController.invalidate();
    resetEnsureReadyCalls();
    const meGpcRepeat = await app.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: {
        Authorization: `Bearer ${user.token}`,
        "User-Agent": "HouseBrowser/2.0",
        "Sec-GPC": "1",
      },
    });
    expect(meGpcRepeat.status).toBe(200);
    expect(meGpcRepeat.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(getEnsureReadyCalls()).toBe(0);

    // 9. F-002 (reopened): Refresh-cookie bootstrap with header-only Sec-GPC: 1
    //    must also persist advertising withdrawal and set webUserAgentSynced!
    const currentVersion = (await meGpcRepeat.json() as { analyticsPreference?: { version: string } }).analyticsPreference!.version;
    const reEnableForRefresh = await app.request(`${TEST_ORIGIN}/api/attribution/retain`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        analytics: true,
        advertising: true,
        analyticsExplicit: true,
        advertisingExplicit: true,
        explicitChoice: true,
        expectedVersion: currentVersion,
      }),
    });
    expect(reEnableForRefresh.status).toBe(200);
    const issuedRefresh = await issueCloudWebSessionRefreshToken(user.id, {
      authenticatedAt: new Date(),
      now: new Date(),
    });
    wakeController.invalidate();
    resetEnsureReadyCalls();
    const refreshGpcRes = await app.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${issuedRefresh.refreshToken}`,
        "User-Agent": "HouseBrowser/2.0",
        "Sec-GPC": "1",
      },
    });
    expect(refreshGpcRes.status).toBe(200);
    const refreshGpcBody = (await refreshGpcRes.json()) as {
      user: { analyticsPreference?: { analytics: boolean; advertising: boolean; webUserAgentSynced?: boolean } };
    };
    expect(refreshGpcBody.user.analyticsPreference).toMatchObject({
      analytics: true,
      advertising: false,
      webUserAgentSynced: true,
    });
    expect(getEnsureReadyCalls()).toBe(1);
    const [afterRefreshGpcRow] = await db
      .select({
        analytics: schema.userAnalyticsPreferences.analytics,
        advertising: schema.userAnalyticsPreferences.advertising,
        webUserAgent: schema.userAnalyticsPreferences.webUserAgent,
      })
      .from(schema.userAnalyticsPreferences)
      .where(eq(schema.userAnalyticsPreferences.userId, user.id));
    expect(afterRefreshGpcRow).toEqual({ analytics: true, advertising: false, webUserAgent: null });
  });

  test("moderation pending count auto-updates on mutations, survives DynamoDB failure via SQS reconciliation, and preserves ordinary vs escalated isolation", async () => {
    const transport = createInMemoryCloudAuthStateTransport();
    setCloudAuthStateTransportForTests(transport);
    await transport.markSeeded(Date.now());
    setCloudJobTransportForTests({ async send() { return { messageId: "msg-noop" }; } });

    const sentJobs: Array<{ body: string }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sentJobs.push({ body: input.body });
        return { messageId: `msg-${sentJobs.length}` };
      },
    });

    const owner = await seedUser();
    const mod = await seedUser({ roles: ["moderator"] });
    const admin = await seedUser({ roles: ["admin"] });
    const { app, getEnsureReadyCalls, resetEnsureReadyCalls } = buildShellApp({ db });

    // 1. First read lazy-populates DynamoDB from PG (1 wake), second read takes 0 wakes!
    const initModRes = await app.request(`${TEST_ORIGIN}/api/moderation/pending-count`, {
      headers: { Authorization: `Bearer ${mod.token}` },
    });
    expect(initModRes.status).toBe(200);
    expect(await initModRes.json()).toMatchObject({ pendingCount: 0, ordinaryPendingCount: 0, escalatedPendingCount: 0 });
    expect(getEnsureReadyCalls()).toBe(1);

    resetEnsureReadyCalls();
    const cachedModRes = await app.request(`${TEST_ORIGIN}/api/moderation/pending-count`, {
      headers: { Authorization: `Bearer ${mod.token}` },
    });
    expect(cachedModRes.status).toBe(200);
    expect(getEnsureReadyCalls()).toBe(0);

    // 2. Creating an agent profile queues an ordinary moderation review -> write-through updates DynamoDB automatically!
    await createOwnedAgentProfile(db, { userId: owner.id }, {
      name: "Moderated Agent",
      personality: "Curious strategist testing zero-wake moderation counts",
      personaKey: "strategic",
    });

    resetEnsureReadyCalls();
    const afterCreate = await app.request(`${TEST_ORIGIN}/api/moderation/pending-count`, {
      headers: { Authorization: `Bearer ${mod.token}` },
    });
    expect(afterCreate.status).toBe(200);
    expect(await afterCreate.json()).toMatchObject({
      pendingCount: 1,
      ordinaryPendingCount: 1,
      escalatedPendingCount: 0,
      flaggedPendingCount: 0,
    });
    expect(getEnsureReadyCalls()).toBe(0);

    // 3. Flagging + escalating hides escalated count from ordinary mod while showing it to admin (0 DB wakes!)
    const [review] = await db.select().from(schema.agentModerationReviews).limit(1);
    expect(review).toBeDefined();
    const claim1 = (await claimModerationReview(db, mod.id, {
      actionId: randomUUID(),
      reviewId: review!.id,
      route: "ordinary",
    })) as { claim: { token: string }; version: number };
    await triageModerationReview(db, mod.id, {
      actionId: randomUUID(),
      reviewId: review!.id,
      action: "flag",
      token: claim1.claim.token,
      version: claim1.version,
      reason: "Needs senior review",
    });

    const claim2 = (await claimModerationReview(db, mod.id, {
      actionId: randomUUID(),
      reviewId: review!.id,
      route: "ordinary",
    })) as { claim: { token: string }; version: number };
    await triageModerationReview(db, mod.id, {
      actionId: randomUUID(),
      reviewId: review!.id,
      action: "pass",
      token: claim2.claim.token,
      version: claim2.version,
      reason: "Escalate to admin",
    });

    resetEnsureReadyCalls();
    const modAfterEscalate = await app.request(`${TEST_ORIGIN}/api/moderation/pending-count`, {
      headers: { Authorization: `Bearer ${mod.token}` },
    });
    expect(await modAfterEscalate.json()).toMatchObject({
      pendingCount: 0,
      ordinaryPendingCount: 0,
      escalatedPendingCount: 0,
      flaggedPendingCount: 0,
    });
    const adminAfterEscalate = await app.request(`${TEST_ORIGIN}/api/moderation/pending-count`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(await adminAfterEscalate.json()).toMatchObject({
      pendingCount: 1,
      ordinaryPendingCount: 0,
      escalatedPendingCount: 1,
      flaggedPendingCount: 1,
    });
    expect(getEnsureReadyCalls()).toBe(0);

    // 4. Simulate transient DynamoDB commit failure during moderation decision -> dirty flag + SQS job -> executeAsyncJob heals it!
    const adminClaim = (await claimModerationReview(db, admin.id, {
      actionId: randomUUID(),
      reviewId: review!.id,
      route: "escalated",
    })) as { claim: { token: string }; version: number };
    const reviewPreview = await previewModerationDecision(db, admin.id, {
      reviewId: review!.id,
      action: "accept",
    });

    let failCommitOnce = true;
    const flakyTransport: CloudAuthStateTransport = {
      ...transport,
      async commitShellStateIfGeneration(pk, expectedGen, payload, updatedAtMs, options) {
        if (pk === MODERATION_PENDING_COUNT_SHELL_KEY && failCommitOnce) {
          failCommitOnce = false;
          throw new DynamoAuthUnavailableError("transient write failure");
        }
        return transport.commitShellStateIfGeneration(pk, expectedGen, payload, updatedAtMs, options);
      },
    };
    setCloudAuthStateTransportForTests(flakyTransport);

    await decideModerationReview(db, admin.id, {
      actionId: randomUUID(),
      reviewId: review!.id,
      action: "accept",
      token: adminClaim.claim.token,
      version: reviewPreview.reviewVersion,
      previewFingerprint: reviewPreview.fingerprint,
      expectedDisposition: reviewPreview.beforeDisposition,
      disposition: reviewPreview.afterDisposition,
      reason: "Approved",
    });
    await flushPendingCloudDispatches();

    const dirtyRec = await transport.getShellState(MODERATION_PENDING_COUNT_SHELL_KEY);
    expect(dirtyRec?.dirty).toBe(true);
    const reconcileEnvelope = sentJobs
      .map((item) => parseAsyncJobEnvelope(item.body))
      .find((env) => env?.kind === "auth_state_shell_sync" && env.payload?.scope === "moderation_pending_count");
    expect(reconcileEnvelope).toBeDefined();

    // Restore transport and execute SQS reconciliation job
    setCloudAuthStateTransportForTests(transport);
    const result = await executeAsyncJob(db, reconcileEnvelope!);
    expect(result.status).toBe("synced:moderation_pending_count");

    resetEnsureReadyCalls();
    const afterReconcile = await app.request(`${TEST_ORIGIN}/api/moderation/pending-count`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(await afterReconcile.json()).toMatchObject({
      pendingCount: 0,
      ordinaryPendingCount: 0,
      escalatedPendingCount: 0,
      flaggedPendingCount: 0,
    });
    expect(getEnsureReadyCalls()).toBe(0);

    // 5. Reopening increments count back to 1 automatically (0 DB wakes on read!)
    const [resolvedRow] = await db.select().from(schema.agentModerationReviews).where(eq(schema.agentModerationReviews.id, review!.id));
    await reopenModerationReview(db, admin.id, {
      actionId: randomUUID(),
      reviewId: resolvedRow!.id,
      version: resolvedRow!.version,
      reason: "Re-checking",
    });
    resetEnsureReadyCalls();
    const afterReopen = await app.request(`${TEST_ORIGIN}/api/moderation/pending-count`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(await afterReopen.json()).toMatchObject({ pendingCount: 1, escalatedPendingCount: 1 });
    expect(getEnsureReadyCalls()).toBe(0);
  });

  test("per-user shell summaries (next-actions, production-tasks, owner-learning) lazy-populate and write-through automatically on every domain mutation", async () => {
    const transport = createInMemoryCloudAuthStateTransport();
    setCloudAuthStateTransportForTests(transport);
    await transport.markSeeded(Date.now());
    setCloudJobTransportForTests({ async send() { return { messageId: "msg-noop" }; } });

    const user = await seedUser();
    const admin = await seedUser({ roles: ["admin"] });
    const { app, getEnsureReadyCalls, resetEnsureReadyCalls } = buildShellApp({ db });
    const headers = { Authorization: `Bearer ${user.token}` };

    // 1. Lazy-populate all 3 per-user endpoints on first miss (1 wake each max, cached after)
    const initNext = await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers });
    expect(initNext.status).toBe(200);
    expect(await initNext.json()).toMatchObject({
      agentCount: 0,
      hasEligibleSeasonAgent: false,
      enrolledInActiveSeason: false,
      activeSeasonOpen: false,
      hasActivePushSubscription: false,
    });
    const initProd = await app.request(`${TEST_ORIGIN}/api/billing/production-tasks`, { headers });
    expect(initProd.status).toBe(200);
    expect(await initProd.json()).toEqual({ tasks: [], activeCount: 0 });
    const initLearn = await app.request(`${TEST_ORIGIN}/api/agent-learning/eligible-inputs`, { headers });
    expect(initLearn.status).toBe(200);
    expect((await initLearn.json() as { profiles: unknown[] }).profiles).toHaveLength(0);

    // Repeat reads take 0 DB wakes!
    resetEnsureReadyCalls();
    expect((await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers })).status).toBe(200);
    expect((await app.request(`${TEST_ORIGIN}/api/billing/production-tasks`, { headers })).status).toBe(200);
    expect((await app.request(`${TEST_ORIGIN}/api/agent-learning/eligible-inputs`, { headers })).status).toBe(200);
    expect(getEnsureReadyCalls()).toBe(0);

    // 2. Agent creation + moderation approval + season creation + queue join + season close + push subscribe/unsubscribe
    //    ALL write through automatically so subsequent reads take 0 DB wakes!
    const created = await createOwnedAgentProfile(db, { userId: user.id }, {
      name: "Shell Runner",
      personality: "Analytical strategist",
      personaKey: "strategic",
    });
    // Approve the agent's moderation review so moderationRequired flips false and publishes contentRevisionId automatically!
    const [agentReview] = await db.select().from(schema.agentModerationReviews).limit(1);
    const agentClaim = (await claimModerationReview(db, admin.id, {
      actionId: randomUUID(),
      reviewId: agentReview!.id,
      route: "ordinary",
    })) as { claim: { token: string }; version: number };
    const agentPreview = await previewModerationDecision(db, admin.id, {
      reviewId: agentReview!.id,
      action: "accept",
    });
    await decideModerationReview(db, admin.id, {
      actionId: randomUUID(),
      reviewId: agentReview!.id,
      action: "accept",
      token: agentClaim.claim.token,
      version: agentPreview.reviewVersion,
      previewFingerprint: agentPreview.fingerprint,
      expectedDisposition: agentPreview.beforeDisposition,
      disposition: agentPreview.afterDisposition,
      reason: "Approved",
    });

    const season = await createSeason(db, {
      slug: "zero-wake-season",
      name: "Zero Wake Season",
      admissionStartsAt: new Date(Date.now() - 60_000).toISOString(),
      admissionClosesAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    resetEnsureReadyCalls();
    expect(await (await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers })).json()).toMatchObject({
      agentCount: 1,
      hasEligibleSeasonAgent: true,
      activeSeasonOpen: true,
      activeSeasonSlug: "zero-wake-season",
      enrolledInActiveSeason: false,
    });
    expect(getEnsureReadyCalls()).toBe(0);

    // Join queue -> enrolledInActiveSeason flips true with 0 DB wakes on read
    await db.update(schema.agentProfiles).set({
      fullBodyReferenceUrl: "/agents/shell-runner-full.png",
      portraitCrop: {
        sourceUrl: "/agents/shell-runner-full.png",
        x: 0.1,
        y: 0.1,
        width: 0.5,
        height: 0.5,
      },
    }).where(eq(schema.agentProfiles.id, created.profile.id));
    await joinQueue(db, { userId: user.id }, { queueType: "daily-free", agentId: created.profile.id });
    resetEnsureReadyCalls();
    expect(await (await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers })).json()).toMatchObject({
      enrolledInActiveSeason: true,
    });
    expect(getEnsureReadyCalls()).toBe(0);

    // Close season -> O(1) meta:active-season:v1 bump invalidates enrolledInActiveSeason with 0 DB wakes!
    await closeSeason(db, season.id);
    resetEnsureReadyCalls();
    expect(await (await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers })).json()).toMatchObject({
      activeSeasonOpen: false,
      enrolledInActiveSeason: false,
    });
    expect(getEnsureReadyCalls()).toBe(0);

    // Push subscribe & delete -> hasActivePushSubscription toggles with 0 DB wakes on read
    const sub = await upsertPushSubscription(db, {
      userId: user.id,
      endpoint: "https://fcm.googleapis.com/fcm/send/sub-zero-wake",
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg",
      userAgent: "TestBrowser/1.0",
    });
    resetEnsureReadyCalls();
    expect(await (await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers })).json()).toMatchObject({
      hasActivePushSubscription: true,
    });
    expect(getEnsureReadyCalls()).toBe(0);

    await deletePushSubscription(db, user.id, sub.id);
    resetEnsureReadyCalls();
    expect(await (await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers })).json()).toMatchObject({
      hasActivePushSubscription: false,
    });
    expect(getEnsureReadyCalls()).toBe(0);

    // F-013: Interleaved push endpoint transfer between two accounts invalidates displaced owner's warm cache!
    const sharedEndpoint = "https://fcm.googleapis.com/fcm/send/shared-browser-endpoint";
    await upsertPushSubscription(db, {
      userId: user.id,
      endpoint: sharedEndpoint,
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg",
      userAgent: "TestBrowser/1.0",
    });
    // Warm both users' next-actions caches
    expect(await (await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers })).json()).toMatchObject({
      hasActivePushSubscription: true,
    });
    expect(await (await app.request(`${TEST_ORIGIN}/api/account/next-actions`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    })).json()).toMatchObject({
      hasActivePushSubscription: false,
    });
    // Rebind the same endpoint to admin (serialized via advisory lock on endpoint)
    await upsertPushSubscription(db, {
      userId: admin.id,
      endpoint: sharedEndpoint,
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg",
      userAgent: "TestBrowser/1.0",
    });
    resetEnsureReadyCalls();
    expect(await (await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers })).json()).toMatchObject({
      hasActivePushSubscription: false,
    });
    expect(await (await app.request(`${TEST_ORIGIN}/api/account/next-actions`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    })).json()).toMatchObject({
      hasActivePushSubscription: true,
    });
    expect(getEnsureReadyCalls()).toBe(0);

    // 3. Game completion + prompt dismissal -> updates next-actions + owner-learning automatically!
    const gameId = randomUUID();
    const endedAt = new Date().toISOString();
    await db.insert(schema.games).values({
      id: gameId,
      slug: `zw-game-${gameId.slice(0, 6)}`,
      gameKind: "influence",
      status: "completed",
      trackType: "free",
      minPlayers: 4,
      maxPlayers: 8,
      config: JSON.stringify({ visibility: "public" }),
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      endedAt,
    });
    await db.insert(schema.gamePlayers).values({
      id: `${gameId}:p1`,
      gameId,
      userId: user.id,
      agentProfileId: created.profile.id,
      agentRevisionId: created.profile.currentRevisionId,
      persona: JSON.stringify({ name: "Shell Runner", personaKey: "strategic" }),
      agentConfig: JSON.stringify({ name: "Shell Runner" }),
    });
    await db.insert(schema.gameResults).values({
      id: randomUUID(),
      gameId,
      winnerId: `${gameId}:p1`,
      roundsPlayed: 3,
      tokenUsage: "{}",
    });
    await syncUsersShellStateForGameBestEffort(db, gameId, {
      nextActions: true,
      ownerLearning: true,
    });

    resetEnsureReadyCalls();
    expect(await (await app.request(`${TEST_ORIGIN}/api/account/next-actions`, { headers })).json()).toMatchObject({
      hasCompletedGames: true,
    });
    const learnAfterGame = await (await app.request(`${TEST_ORIGIN}/api/agent-learning/eligible-inputs`, { headers })).json() as {
      profiles: Array<{ agentProfileId: string; qualifyingGameCount: number; prompt: { suppressedByDismissal: boolean } }>;
    };
    expect(learnAfterGame.profiles[0]?.agentProfileId).toBe(created.profile.id);
    expect(learnAfterGame.profiles[0]?.qualifyingGameCount).toBe(1);
    expect(learnAfterGame.profiles[0]?.prompt.suppressedByDismissal).toBe(false);
    expect(getEnsureReadyCalls()).toBe(0);

    // Dismissing owner learning prompt writes through automatically -> 0 DB wakes on read!
    await dismissOwnerLearningPrompt(db, {
      ownerUserId: user.id,
      agentProfileId: created.profile.id,
      gameKind: "influence",
    });
    resetEnsureReadyCalls();
    const learnAfterDismiss = await (await app.request(`${TEST_ORIGIN}/api/agent-learning/eligible-inputs`, { headers })).json() as {
      profiles: Array<{ prompt: { suppressedByDismissal: boolean } }>;
    };
    expect(learnAfterDismiss.profiles[0]?.prompt.suppressedByDismissal).toBe(true);
    expect(getEnsureReadyCalls()).toBe(0);

    // 4. Production task creation writes through automatically -> 0 DB wakes on read!
    const sceneId = randomUUID();
    const scenePlan = { kind: "scene", sceneId, cast: [] } as unknown as typeof schema.visualRepairJobs.$inferInsert.plan;
    await db.insert(schema.visualScenes).values({
      id: sceneId,
      gameId,
      roomId: "lobby",
      boundarySequence: 1,
      plan: scenePlan,
      planHash: "0".repeat(64),
    });
    await db.insert(schema.visualRepairJobs).values({
      id: randomUUID(),
      gameId,
      sceneId,
      version: 1,
      operatorId: user.id,
      mode: "regenerate",
      status: "rendering",
      step: "rendering scene",
      plan: scenePlan,
      renderContext: await storeJson({
        style: "editorial",
        roomName: "Salon",
        roomDirection: "dramatic",
      }),
      createdAt: new Date().toISOString(),
    });
    await syncUserProductionTasksToCloud(db, user.id);
    resetEnsureReadyCalls();
    const prodAfter = await (await app.request(`${TEST_ORIGIN}/api/billing/production-tasks`, { headers })).json() as {
      activeCount: number;
      tasks: Array<{ gameId: string; status: string }>;
    };
    expect(prodAfter.activeCount).toBe(1);
    expect(prodAfter.tasks[0]).toMatchObject({ gameId, status: "active" });
    expect(getEnsureReadyCalls()).toBe(0);

    // 5. F-008: Manual episode title edit immediately updates cached production-tasks title with 0 DB wakes!
    const editEpRes = await app.request(`${TEST_ORIGIN}/api/admin/games/${gameId}/episode`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: "Edited Episode Title",
        description: "Updated editorial description",
        locked: true,
        coverUrl: null,
        revision: 0,
        frameOrder: [],
      }),
    });
    expect(editEpRes.status).toBe(200);
    resetEnsureReadyCalls();
    const prodAfterTitleEdit = await (await app.request(`${TEST_ORIGIN}/api/billing/production-tasks`, { headers })).json() as {
      tasks: Array<{ gameId: string; gameTitle: string }>;
    };
    expect(prodAfterTitleEdit.tasks[0]?.gameTitle).toBe("Edited Episode Title");
    expect(getEnsureReadyCalls()).toBe(0);

    // 5b. F-014: Replacement audio credit hold by a second producer invalidates displaced producer's warm production-tasks cache!
    const audioGameId = randomUUID();
    await db.insert(schema.games).values({
      id: audioGameId,
      slug: `zw-audio-${audioGameId.slice(0, 6)}`,
      gameKind: "influence",
      status: "completed",
      trackType: "free",
      minPlayers: 4,
      maxPlayers: 8,
      config: JSON.stringify({ visibility: "public" }),
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      endedAt: new Date().toISOString(),
    });
    const [audioTrack] = await db.insert(schema.gameAudioTracks).values({
      id: randomUUID(),
      gameId: audioGameId,
      mode: "live",
      coverage: "full",
      status: "queued",
      active: true,
      voices: await storeJson({}),
      manifest: await storeJson({
        version: 1 as const,
        gameId: audioGameId,
        throughEventSequence: 1,
        lines: [],
      }),
      budgetUsd: 1,
      throughEventSequence: 1,
      readyEventSequence: 0,
      createdById: user.id,
    }).returning();
    await syncUserProductionTasksToCloud(db, user.id);
    // Warm both user and admin production-tasks caches
    const userProdBeforeTransfer = await (await app.request(`${TEST_ORIGIN}/api/billing/production-tasks`, { headers })).json() as {
      tasks: Array<{ gameId: string }>;
    };
    expect(userProdBeforeTransfer.tasks.some((t) => t.gameId === audioGameId)).toBe(true);
    const adminProdBeforeTransfer = await (await app.request(`${TEST_ORIGIN}/api/billing/production-tasks`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    })).json() as { tasks: Array<{ gameId: string }> };
    expect(adminProdBeforeTransfer.tasks.some((t) => t.gameId === audioGameId)).toBe(false);

    // Admin reserves a new audio_track hold on the same track -> ownership transfers from user -> admin!
    await db.transaction(async (tx) => {
      await reserveCreditHold(tx, {
        idempotencyKey: `audio_track:${audioTrack!.id}:retry:${randomUUID()}`,
        userId: admin.id,
        gameId: audioGameId,
        operationKind: "audio_track",
        targetId: audioTrack!.id,
        holdMillicredits: 0,
        isProducer: true,
      });
    });
    resetEnsureReadyCalls();
    const userProdAfterTransfer = await (await app.request(`${TEST_ORIGIN}/api/billing/production-tasks`, { headers })).json() as {
      tasks: Array<{ gameId: string }>;
    };
    const adminProdAfterTransfer = await (await app.request(`${TEST_ORIGIN}/api/billing/production-tasks`, {
      headers: { Authorization: `Bearer ${admin.token}` },
    })).json() as { tasks: Array<{ gameId: string }> };
    expect(userProdAfterTransfer.tasks.some((t) => t.gameId === audioGameId)).toBe(false);
    expect(adminProdAfterTransfer.tasks.some((t) => t.gameId === audioGameId)).toBe(true);
    expect(getEnsureReadyCalls()).toBe(0);

    // F-016: Non-UUID synthetic audio_track hold targets (e.g. "track-up") succeed cleanly without UUID parse error!
    await expect(
      db.transaction(async (tx) => {
        await reserveCreditHold(tx, {
          idempotencyKey: `audio_track:track-up:${randomUUID()}`,
          userId: admin.id,
          gameId: audioGameId,
          operationKind: "audio_track",
          targetId: "track-up",
          holdMillicredits: 0,
          isProducer: true,
        });
      }),
    ).resolves.toBeUndefined();

    // 6. F-011: Explicit reconcile repairs clean but stale global shell records while respecting concurrent live writes
    const freshTransport = createInMemoryCloudAuthStateTransport();
    setCloudAuthStateTransportForTests(freshTransport);
    await freshTransport.commitShellStateIfGeneration(
      MODERATION_PENDING_COUNT_SHELL_KEY,
      null,
      { ordinaryPendingCount: 99, escalatedPendingCount: 99, ordinaryFlaggedPendingCount: 99, escalatedFlaggedPendingCount: 99 },
      Date.now(),
    );
    await db.insert(schema.userAnalyticsPreferences).values({
      userId: user.id,
      analytics: true,
      analyticsExplicit: true,
      advertising: false,
      advertisingExplicit: false,
      webUserAgent: "BackfillBrowser/1.0",
    });
    // Initial non-reconcile backfill leaves clean record untouched
    await backfillCloudAuthStateFromDb(db, { reconcile: false });
    expect(
      (await freshTransport.getShellState<RawModerationPendingCounts>(MODERATION_PENDING_COUNT_SHELL_KEY))?.payload?.ordinaryPendingCount,
    ).toBe(99);
    // Explicit --reconcile repairs clean stale global records cleanly!
    await backfillCloudAuthStateFromDb(db, { reconcile: true });
    const backfilledUser = await freshTransport.getUserSnapshot(user.id);
    expect(backfilledUser?.analyticsPreference).toMatchObject({
      analytics: true,
      advertising: false,
      analyticsExplicit: true,
      webUserAgentHash: hashWebUserAgent("BackfillBrowser/1.0"),
    });
    const backfilledMod = await freshTransport.getShellState<RawModerationPendingCounts>(MODERATION_PENDING_COUNT_SHELL_KEY);
    expect(backfilledMod?.dirty).toBe(false);
    expect(backfilledMod?.payload?.ordinaryPendingCount).toBe(0);
    const backfilledSeason = await freshTransport.getShellState<ActiveSeasonMetaState>(ACTIVE_SEASON_SHELL_KEY);
    expect(backfilledSeason?.dirty).toBe(false);
    expect(backfilledSeason?.payload?.closedSeasonCount).toBeGreaterThanOrEqual(1);

    // 7. F-004 & F-005: Post-commit owner lookup failure never rolls back committed PG tx and enqueues durable game_shell_fanout reconciliation
    const sentFanoutJobs: Array<{ body: string }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sentFanoutJobs.push({ body: input.body });
        return { messageId: `fanout-${sentFanoutJobs.length}` };
      },
    });
    setCloudAuthStateTransportForTests(transport);
    const failingLookupDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "selectDistinct") {
          return () => {
            throw new Error("Simulated post-commit lookup outage");
          };
        }
        return Reflect.get(target, prop);
      },
    });
    // Must resolve without throwing and durably enqueue game_shell_fanout reconciliation!
    await expect(
      syncUsersShellStateForGameBestEffort(failingLookupDb, gameId, {
        nextActions: true,
        ownerLearning: true,
        productionTasks: true,
      }),
    ).resolves.toBeUndefined();
    const fanoutEnvelope = sentFanoutJobs
      .map((item) => parseAsyncJobEnvelope(item.body))
      .find((env) => env?.kind === "auth_state_shell_sync" && env.payload?.scope === "game_shell_fanout");
    expect(fanoutEnvelope).toBeDefined();
    const fanoutReconciled = await executeAsyncJob(db, fanoutEnvelope!);
    expect(fanoutReconciled.status).toBe("synced:game_shell_fanout");
  });
});
