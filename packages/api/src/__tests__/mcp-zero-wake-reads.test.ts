import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import {
  createEdgeSmokeDuskEvents,
  DEFAULT_MODEL_CATALOG_ID,
  EDGE_SMOKE_DUSK_EXPECTED,
  EDGE_SMOKE_DUSK_GAME_ID,
  EDGE_SMOKE_DUSK_PLAYERS,
  fixtureRetrospectiveCapacity,
  fixtureWerewolfRetrospective,
} from "@influence/engine";
import { runWerewolf, type WerewolfAgent } from "@influence/engine/werewolf";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import {
  createInMemoryCloudAuthStateTransport,
  isDynamoAuthUnavailableError,
  setCloudAuthStateTransportForTests,
  type CloudUserAuthSnapshot,
} from "../lib/aws-dynamodb-auth-state.js";
import {
  authStateUnavailableResponse,
  createDatabaseWakeController,
  DATABASE_STATE_HEADER,
  databaseWakingResponse,
} from "../middleware/database-wake.js";
import { createMcpRoutes } from "../routes/mcp.js";
import {
  CURRENT_PRIVACY_VERSION,
  CURRENT_TERMS_VERSION,
} from "../services/legal-acceptance.js";
import {
  hashOpaqueSecret,
  MCP_OAUTH_AUDIENCE,
  MCP_OAUTH_CLIENT_ID,
  MCP_OAUTH_DYNAMIC_CLIENT_ID_PREFIX,
  MCP_OAUTH_PURPOSE,
} from "../services/mcp-oauth.js";
import { storeFields } from "../services/payload-storage.js";
import { warmCompletedGameProjections } from "../services/completed-game-projection-warmer.js";
import {
  resolveInfluenceFormatManifestsInBatches,
} from "../services/house-game-access.js";
import {
  ACTIVE_INFLUENCE_SUMMARY_MAX_AGE_MS,
  buildPublicGamesCatalogSnapshot,
} from "../services/public-game-projections.js";
import {
  createMemoryPublicProjectionStore,
  PROJECTION_KEYS,
  refreshPublicProjectionsForTransition,
  setPublicProjectionStoreForTests,
  type MemoryPublicProjectionStore,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import {
  claimWerewolfGame,
  createWerewolfGame,
  createWerewolfStore,
} from "../services/werewolf-games.js";
import { insertCanonicalEventRows, insertOwner } from "./durable-run-test-utils.js";
import { setupTestDB } from "./test-utils.js";

const TEST_ORIGIN = "http://127.0.0.1:3000";
const TEST_RESOURCE = `${TEST_ORIGIN}/mcp`;
const PUBLIC_CONFIG = JSON.stringify({
  visibility: "public",
  providerManifest: [{ catalogId: DEFAULT_MODEL_CATALOG_ID }],
});

const scriptedWerewolfAgent: WerewolfAgent = {
  prepareRetrospectiveCapacity: fixtureRetrospectiveCapacity,
  getRetrospectiveStatement: fixtureWerewolfRetrospective,
  async decide({ request }) {
    if ("solo" in request && request.solo) {
      return { kind: "solo_target", targetId: request.legalTargetIds[0]!, text: "My choice tonight.", cue: null };
    }
    if (request.action === "pack_propose") {
      return { kind: "spoken_target", targetId: request.legalTargetIds[0]!, text: "Let us strike.", cue: null, thinking: "Pick a target." };
    }
    if (request.action === "public_vote") {
      return { kind: "spoken_target", targetId: request.legalTargetIds[0] ?? null, text: "I cast my vote.", cue: null, thinking: "Vote cleanly." };
    }
    if (request.action === "speaking_priority") {
      return { kind: "speaking_priority", priority: 50 };
    }
    if (request.action === "conversation") {
      return { kind: "conversation", text: null, cue: null, recipientId: null, replyToContributionId: null };
    }
    if (request.action === "open_thread") {
      return { kind: "opening", text: null, cue: null, recipientIds: [] };
    }
    return request.legalTargetIds.length
      ? { kind: "target", targetId: request.legalTargetIds[0]!, thinking: "Fixture choice." }
      : { kind: "speech", text: "Hello everyone.", cue: null };
  },
};

function makeUnreachableDb(): {
  db: DrizzleDB;
  getAttempts: () => number;
  resetAttempts: () => void;
} {
  let attempts = 0;
  const db = new Proxy({} as DrizzleDB, {
    get(_target, prop) {
      if (prop === "then") return undefined;
      return () => {
        attempts += 1;
        throw new Error(`PostgreSQL must NOT be touched during zero-wake S3 MCP read (prop=${String(prop)})`);
      };
    },
  });
  return {
    db,
    getAttempts: () => attempts,
    resetAttempts: () => { attempts = 0; },
  };
}

function makeUserSnapshot(
  userId: string,
  publicId: string,
  nowMs: number,
  overrides: Partial<CloudUserAuthSnapshot> = {},
): CloudUserAuthSnapshot {
  return {
    userId,
    publicId,
    handle: null,
    walletAddress: null,
    displayName: "MCP User",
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
    revokedBeforeMs: 0,
    updatedAtMs: nowMs,
    ...overrides,
  };
}

describe("zero-wake S3-backed public MCP reads", () => {
  const savedEnv: Record<string, string | undefined> = {};
  let db: DrizzleDB;
  let store: MemoryPublicProjectionStore;
  let nowMs: number;
  let transport: ReturnType<typeof createInMemoryCloudAuthStateTransport>;

  beforeEach(async () => {
    for (const key of [
      "JWT_SECRET",
      "PUBLIC_URL",
      "WEB_BASE_URL",
      "MCP_OAUTH_RESOURCE_URI",
      "INFLUENCE_MCP_INTROSPECTION_SECRET",
      "HOUSE_AUTH_STATE_TABLE",
    ]) {
      savedEnv[key] = process.env[key];
    }
    delete process.env.HOUSE_AUTH_STATE_TABLE;
    process.env.JWT_SECRET = "test-zero-wake-mcp-secret-minimum-32-chars!!";
    process.env.PUBLIC_URL = TEST_ORIGIN;
    process.env.WEB_BASE_URL = TEST_ORIGIN;
    process.env.MCP_OAUTH_RESOURCE_URI = TEST_RESOURCE;
    process.env.INFLUENCE_MCP_INTROSPECTION_SECRET = "introspect-secret-test-value";

    db = await setupTestDB();
    await seedRBAC(db);
    nowMs = Date.now();
    store = createMemoryPublicProjectionStore();
    setPublicProjectionStoreForTests(store);
    transport = createInMemoryCloudAuthStateTransport({ nowMs: () => nowMs });
    setCloudAuthStateTransportForTests(transport);
    await transport.markSeeded(nowMs);
  });

  afterEach(() => {
    setPublicProjectionStoreForTests(null);
    setCloudAuthStateTransportForTests(null);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function seedCloudMcpToken(params: {
    userId: string;
    publicId: string;
    scope: string;
    roles: string[];
    clientId?: string;
    clientScopes?: string[];
  }): Promise<string> {
    const clientId = params.clientId ?? MCP_OAUTH_CLIENT_ID;
    const rawToken = `mcp-token-${params.userId}-${randomUUID()}`;
    const ttl = Math.floor(nowMs / 1000) + 3600;

    await transport.putUserSnapshot(
      makeUserSnapshot(params.userId, params.publicId, nowMs, {
        roles: params.roles,
      }),
    );
    await transport.putMcpAccessToken(
      {
        id: `at-${randomUUID()}`,
        tokenHash: hashOpaqueSecret(rawToken),
        userId: params.userId,
        walletAddress: null,
        clientId,
        resourceUri: TEST_RESOURCE,
        scope: params.scope,
        audience: MCP_OAUTH_AUDIENCE,
        purpose: MCP_OAUTH_PURPOSE,
        refreshTokenId: null,
        refreshTokenFamilyId: null,
        expiresAt: new Date(nowMs + 3600_000).toISOString(),
        revokedAt: null,
        createdAtMs: nowMs,
      },
      ttl,
    );
    return rawToken;
  }

  function buildMcpApp(options: {
    targetDb: DrizzleDB;
    projectionStore?: PublicProjectionStore;
    onEnsureReady?: () => Promise<"warm" | "woken">;
  }) {
    let ensureReadyCalls = 0;
    const wake = createDatabaseWakeController(options.targetDb, {
      enabled: true,
      now: () => nowMs,
      waitForReady: async () => {
        ensureReadyCalls += 1;
        if (options.onEnsureReady) {
          await options.onEnsureReady();
        }
      },
      onWakeEvent: () => undefined,
    });

    const app = new Hono();
    app.onError((err, c) => {
      if (isDynamoAuthUnavailableError(err)) return authStateUnavailableResponse(c, err);
      if (isTransientDatabaseWakeError(err)) {
        wake.invalidate();
        return databaseWakingResponse(c, err);
      }
      throw err;
    });
    app.use("*", wake.middleware);
    app.route("/", createMcpRoutes(options.targetDb, {
      auditLogger: () => undefined,
      ownerLearningConnectionRecorder: async () => undefined,
      ensureDatabaseReady: wake.ensureReady,
      publicProjectionStore: options.projectionStore,
      now: () => new Date(nowMs),
    }));

    const callRpc = async (token: string, body: Record<string, unknown>) => {
      const res = await app.request(TEST_RESOURCE, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
      });
      return {
        status: res.status,
        dbState: res.headers.get(DATABASE_STATE_HEADER),
        retryAfter: res.headers.get("retry-after"),
        json: (await res.json()) as {
          result?: {
            structuredContent?: Record<string, unknown>;
            contents?: Array<{ uri: string; text: string }>;
            content?: Array<{ type: string; text: string }>;
            isError?: boolean;
            _meta?: Record<string, unknown>;
          };
          error?: { code: number; message: string; data?: Record<string, unknown> };
        },
      };
    };

    return {
      callRpc,
      getEnsureReadyCalls: () => ensureReadyCalls,
      resetEnsureReadyCalls: () => {
        ensureReadyCalls = 0;
        wake.invalidate();
      },
    };
  }

  async function seedFullHouseFixture() {
    const createdAt = "2026-12-01T00:00:00.000Z";
    const ownerId = "user-owner";
    const ownerPublicId = "11111111-1111-4111-8111-111111111111";
    const spectatorId = "user-spectator";
    const spectatorPublicId = "22222222-2222-4222-8222-222222222222";
    const producerId = "user-producer";
    const producerPublicId = "33333333-3333-4333-8333-333333333333";

    await db.insert(schema.users).values([
      {
        id: ownerId,
        publicId: ownerPublicId,
        handle: "architectnova",
        displayName: "Architect Nova",
        rating: 1240,
        peakRating: 1280,
        gamesPlayed: 4,
        gamesWon: 2,
        createdAt,
      },
      {
        id: spectatorId,
        publicId: spectatorPublicId,
        handle: "spectatorkai",
        displayName: "Spectator Kai",
        createdAt,
      },
      {
        id: producerId,
        publicId: producerPublicId,
        handle: "houseproducer",
        displayName: "House Producer",
        createdAt,
      },
    ]);

    const activeSeasonId = "44444444-4444-4444-8444-444444444444";
    const finalSeasonId = "55555555-5555-4555-8555-555555555555";
    await db.insert(schema.seasons).values([
      {
        id: activeSeasonId,
        slug: "season-alpha",
        name: "Season Alpha",
        status: "active",
        ratedPool: "free",
        createdAt: "2026-12-02T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
      },
      {
        id: finalSeasonId,
        slug: "season-zero",
        name: "Season Zero",
        status: "final",
        ratedPool: "free",
        finalizedAt: "2026-11-30T00:00:00.000Z",
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-30T00:00:00.000Z",
      },
    ]);

    const edgePlayers = Object.values(EDGE_SMOKE_DUSK_PLAYERS);
    const lilith = EDGE_SMOKE_DUSK_PLAYERS.lilith;

    const agentId = "66666666-6666-4666-8666-666666666666";
    const revisionId = "77777777-7777-4777-8777-777777777777";
    await db.insert(schema.agentProfiles).values({
      id: agentId,
      userId: ownerId,
      name: lilith.name,
      personality: "strategic",
      strategyStyle: "Private strategy text",
      personaKey: "strategic",
      createdAt,
      updatedAt: createdAt,
    });
    await db.insert(schema.agentRevisions).values(
      await storeFields(
        {
          id: revisionId,
          agentProfileId: agentId,
          ordinal: 1,
          trigger: "profile_create" as const,
          magnitude: "initial" as const,
          fingerprint: "0".repeat(64),
          behaviorSnapshot: { name: lilith.name, personality: "strategic", personaKey: "strategic" },
          effectiveRuntimeSnapshot: { modelPreference: "default" },
          revisionPolicyVersion: "v1",
          createdAt,
        },
        { behaviorSnapshot: "json-gzip", effectiveRuntimeSnapshot: "json-gzip" },
      ),
    );

    // 1. Public completed Influence game (in activeSeason) with canonical events, episode title, cuts, and competition receipts
    const influenceId = EDGE_SMOKE_DUSK_GAME_ID;
    const influenceSlug = EDGE_SMOKE_DUSK_EXPECTED.slug;
    await db.insert(schema.games).values({
      id: influenceId,
      slug: influenceSlug,
      gameKind: "influence",
      gameKernel: "classic",
      config: PUBLIC_CONFIG,
      status: "completed",
      trackType: "free",
      seasonId: activeSeasonId,
      createdById: ownerId,
      maxPlayers: edgePlayers.length,
      createdAt: "2026-12-05T10:00:00.000Z",
      startedAt: "2026-12-05T10:01:00.000Z",
      endedAt: "2026-12-05T10:30:00.000Z",
    });

    await db.insert(schema.gamePlayers).values(
      edgePlayers.map((player, index) => ({
        id: player.id,
        gameId: influenceId,
        userId: player.id === lilith.id ? ownerId : null,
        agentProfileId: player.id === lilith.id ? agentId : null,
        persona: JSON.stringify({
          name: player.name,
          personality: `${player.name} fixture persona`,
          personaKey: "strategic",
        }),
        agentConfig: JSON.stringify({ model: "test-model", temperature: 0 }),
        joinedAt: `2026-12-05T10:00:0${index}.000Z`,
      })),
    );

    const events = createEdgeSmokeDuskEvents(influenceId);
    const ownerEpoch = await insertOwner(db, influenceId);
    await insertCanonicalEventRows(db, influenceId, ownerEpoch, events);
    await db.insert(schema.gameResults).values({
      id: randomUUID(),
      gameId: influenceId,
      winnerId: EDGE_SMOKE_DUSK_EXPECTED.winnerId,
      roundsPlayed: EDGE_SMOKE_DUSK_EXPECTED.roundsPlayed,
      tokenUsage: JSON.stringify({ promptTokens: 0, completionTokens: 0, totalTokens: 0, estimatedCost: 0 }),
      finishedAt: "2026-12-05T10:30:00.000Z",
    });
    const customCatalogCoverUrl = "https://cdn.thehouse.game/test/dusk-parlor-catalog-only.jpg";
    await db.insert(schema.gameEpisodePresentations).values({
      gameId: influenceId,
      status: "ready",
      title: "Dusk Over the Parlor",
      description: "A nine-player classic showdown.",
      coverUrl: customCatalogCoverUrl,
      updatedAt: "2026-12-05T10:35:00.000Z",
    });
    await db.insert(schema.houseCutJobs).values(
      await storeFields(
        {
          gameId: influenceId,
          audience: "public" as const,
          status: "ready" as const,
          publication: {
            version: "v1",
            audience: "public" as const,
            cuts: [
              {
                id: "cut-final-turn",
                title: "The Final Turn",
                context: "A decisive closing vote.",
                angle: "betrayal",
                payoff: "Lilith takes the crown.",
                quotes: [{ name: lilith.name, text: "The room is decided." }],
                participants: [{ id: lilith.id, name: lilith.name }],
                sourceRefs: [],
                replayHref: `/games/${influenceSlug}/replay/${events.at(-1)!.sequence}`,
              },
            ],
          },
        },
        { publication: "json-gzip" },
      ),
    );
    await db.insert(schema.competitionReceipts).values({
      id: "receipt-active-1",
      seasonId: activeSeasonId,
      gameId: influenceId,
      ownerId,
      agentProfileId: agentId,
      agentRevisionId: revisionId,
      ownerDisplayNameSnapshot: "Architect Nova",
      agentNameSnapshot: lilith.name,
      eligibilityStatus: "eligible",
      lobbySize: edgePlayers.length,
      placement: 1,
      basePoints: 10,
      fieldBonus: 2,
      totalPoints: 12,
      accountRatingDelta: 18,
      scoringPolicyVersion: "v1",
      earnedAt: "2026-12-05T10:30:00.000Z",
    });

    // 2. Finalized season game with immutable receipt
    const finalizedGameId = "88888888-8888-4888-8888-888888888888";
    const finalizedGameSlug = "season-zero-finale";
    await db.insert(schema.games).values({
      id: finalizedGameId,
      slug: finalizedGameSlug,
      gameKind: "influence",
      gameKernel: "classic",
      config: PUBLIC_CONFIG,
      status: "completed",
      trackType: "free",
      seasonId: finalSeasonId,
      createdById: ownerId,
      maxPlayers: 4,
      createdAt: "2026-11-28T10:00:00.000Z",
      startedAt: "2026-11-28T10:01:00.000Z",
      endedAt: "2026-11-28T10:30:00.000Z",
    });
    await db.insert(schema.competitionReceipts).values({
      id: "receipt-final-1",
      seasonId: finalSeasonId,
      gameId: finalizedGameId,
      ownerId,
      agentProfileId: agentId,
      agentRevisionId: revisionId,
      ownerDisplayNameSnapshot: "Architect Nova",
      agentNameSnapshot: lilith.name,
      eligibilityStatus: "eligible",
      lobbySize: 4,
      placement: 2,
      basePoints: 6,
      fieldBonus: 0,
      totalPoints: 6,
      accountRatingDelta: 5,
      scoringPolicyVersion: "v1",
      earnedAt: "2026-11-28T10:30:00.000Z",
    });

    // 3. Completed public Werewolf game (NO episode title row -> verifies title omission parity!)
    const wolf = await createWerewolfGame(db, ownerId, {
      preset: "one_wolf",
      agentProfileIds: [],
      maxDays: 1,
      visibility: "public",
    });
    const claim = await claimWerewolfGame(db, wolf.id);
    if (!claim.ok) throw new Error(claim.error);
    await runWerewolf(createWerewolfStore(db, wolf.id, claim.claim.ownerEpoch), scriptedWerewolfAgent);

    // 4. Waiting public game (no episode title)
    const waitingId = "99999999-9999-4999-8999-999999999999";
    const waitingSlug = "open-waiting-room";
    await db.insert(schema.games).values({
      id: waitingId,
      slug: waitingSlug,
      gameKind: "influence",
      config: PUBLIC_CONFIG,
      status: "waiting",
      trackType: "custom",
      createdById: ownerId,
      maxPlayers: 6,
      createdAt: "2026-12-09T10:00:00.000Z",
    });

    // 5. Unlisted completed Werewolf game owned by `ownerId` (must NEVER enter S3; visible in `mine`, `producer`, and direct `read_game_results`)
    const unlistedWolf = await createWerewolfGame(db, ownerId, {
      preset: "one_wolf",
      agentProfileIds: [],
      maxDays: 1,
      visibility: "unlisted",
    });
    const unlistedClaim = await claimWerewolfGame(db, unlistedWolf.id);
    if (!unlistedClaim.ok) throw new Error(unlistedClaim.error);
    await runWerewolf(createWerewolfStore(db, unlistedWolf.id, unlistedClaim.claim.ownerEpoch), scriptedWerewolfAgent);

    // Warm all public projections from real DB state using the production warmers
    const now = new Date(nowMs);
    await refreshPublicProjectionsForTransition(db, { kind: "all" }, { store, now });
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "player_profile_updated", userId: ownerId, userPublicId: ownerPublicId },
      { store, now },
    );

    const completedRows = await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.status, "completed"));
    for (const row of completedRows) {
      await warmCompletedGameProjections(db, row, { store });
    }

    return {
      ownerId,
      ownerPublicId,
      spectatorId,
      spectatorPublicId,
      producerId,
      producerPublicId,
      activeSeasonId,
      finalSeasonId,
      influenceId,
      influenceSlug,
      customCatalogCoverUrl,
      finalizedGameId,
      finalizedGameSlug,
      wolfId: wolf.id,
      wolfSlug: wolf.slug,
      waitingId,
      waitingSlug,
      unlistedWolfId: unlistedWolf.id,
      unlistedWolfSlug: unlistedWolf.slug,
    };
  }

  test("serves all eligible public MCP reads from S3 with 0 DB queries, bypassed wake state, and exact parity with Postgres", async () => {
    const fx = await seedFullHouseFixture();
    const spectatorToken = await seedCloudMcpToken({
      userId: fx.spectatorId,
      publicId: fx.spectatorPublicId,
      scope: "games:read",
      roles: ["player"],
    });
    const producerToken = await seedCloudMcpToken({
      userId: fx.producerId,
      publicId: fx.producerPublicId,
      scope: "games:read producer",
      roles: ["producer"],
    });

    const zeroDb = makeUnreachableDb();
    const zeroApp = buildMcpApp({
      targetDb: zeroDb.db,
      projectionStore: store,
    });
    const disabledStore: PublicProjectionStore = {
      backend: "disabled",
      get: async () => null,
      put: async () => ({ etag: '""' }),
      delete: async () => undefined,
    };
    const liveDbApp = buildMcpApp({
      targetDb: db,
      projectionStore: disabledStore,
    });

    const assertZeroDbMatchesPostgres = async (
      token: string,
      request: Record<string, unknown>,
      label: string,
      options: { expectRpcError?: boolean; expectToolError?: boolean } = {},
    ) => {
      zeroApp.resetEnsureReadyCalls();
      zeroDb.resetAttempts();
      const [zeroRes, liveRes] = await Promise.all([
        zeroApp.callRpc(token, request),
        liveDbApp.callRpc(token, request),
      ]);
      expect(zeroRes.status, `${label} status`).toBe(200);
      expect(zeroRes.dbState, `${label} dbState`).toBe("bypassed");
      expect(zeroApp.getEnsureReadyCalls(), `${label} ensureReadyCalls`).toBe(0);
      expect(zeroDb.getAttempts(), `${label} dbAttempts (including swallowed enrichment)`).toBe(0);
      expect(liveRes.status, `${label} live status`).toBe(200);
      if (options.expectRpcError) {
        expect(liveRes.json.error, `${label} expected live RPC error`).toBeDefined();
        expect(zeroRes.json.error, `${label} error parity`).toEqual(liveRes.json.error);
      } else {
        expect(liveRes.json.error, `${label} unexpected live error`).toBeUndefined();
        expect(zeroRes.json.error, `${label} unexpected zero error`).toBeUndefined();
        if (options.expectToolError) {
          expect(liveRes.json.result?.isError, `${label} expected live isError`).toBe(true);
          expect(zeroRes.json.result?.isError, `${label} expected zero isError`).toBe(true);
        } else {
          expect(liveRes.json.result?.isError, `${label} unexpected live isError`).not.toBe(true);
          expect(zeroRes.json.result?.isError, `${label} unexpected zero isError`).not.toBe(true);
        }
        expect(zeroRes.json.result?.structuredContent, `${label} structuredContent parity`).toEqual(
          liveRes.json.result?.structuredContent,
        );
        if (liveRes.json.result?.content) {
          expect(zeroRes.json.result?.content, `${label} content parity`).toEqual(
            liveRes.json.result?.content,
          );
        }
        if (liveRes.json.result?.contents) {
          expect(zeroRes.json.result?.contents, `${label} resource contents parity`).toEqual(
            liveRes.json.result?.contents,
          );
        }
      }
      return zeroRes;
    };

    // Delete games/overview/default.json so _meta.houseVisuals for list_games MUST
    // hydrate from games/catalog.json alone (with a distinctive non-default cover URL).
    await store.delete(PROJECTION_KEYS.gamesOverviewDefault);

    // 1. list_games (public default, explicit public, gameKind filters, custom limit)
    const listDefault = await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "list_games", arguments: {} } },
      "list_games default",
    );
    const listedGames = (listDefault.json.result?.structuredContent?.games ?? []) as Array<Record<string, unknown>>;
    expect(listedGames.some((g) => g.slug === fx.unlistedWolfSlug)).toBe(false);
    expect(
      listedGames.find((g) => g.slug === fx.influenceSlug)?.title,
      `listedGames=${JSON.stringify(listedGames)}`,
    ).toBe("Dusk Over the Parlor");
    expect(listedGames.find((g) => g.slug === fx.waitingSlug)?.title).toBeUndefined();
    // _meta.houseVisuals hydrated from S3 games/catalog.json alone with 0 SQL attempts
    expect(listDefault.json.result?._meta?.houseVisuals).toMatchObject({
      schemaVersion: 1,
      games: {
        [fx.influenceSlug]: {
          slug: fx.influenceSlug,
          backdropUrl: fx.customCatalogCoverUrl,
        },
      },
    });

    const influencePage1 = await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "list_games", arguments: { collection: "public", gameKind: "influence", limit: 2 } } },
      "list_games influence limit=2 page 1",
    );
    const nextCursor = influencePage1.json.result?.structuredContent?.nextCursor as string | null;
    expect(typeof nextCursor).toBe("string");
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      {
        method: "tools/call",
        params: {
          name: "list_games",
          arguments: { collection: "public", gameKind: "influence", limit: 2, cursor: nextCursor },
        },
      },
      "list_games influence limit=2 page 2",
    );
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      {
        method: "tools/call",
        params: {
          name: "list_games",
          arguments: {
            collection: "public",
            status: "completed",
            seasonId: "season-alpha",
            trackType: "free",
            visibility: "public",
            createdAfter: "2026-12-01T00:00:00.000Z",
            createdBefore: "2026-12-10T00:00:00.000Z",
          },
        },
      },
      "list_games filtered by status/season/track/visibility/createdAt",
    );
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      {
        method: "tools/call",
        params: {
          name: "list_games",
          arguments: { collection: "public", visibility: "hidden" },
        },
      },
      "list_games public visibility=hidden denied",
      { expectToolError: true },
    );
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "list_games", arguments: { collection: "public", gameKind: "werewolf", limit: 5 } } },
      "list_games werewolf",
    );

    // 2. resources/read influence-game://deployed/games
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "resources/read", params: { uri: "influence-game://deployed/games" } },
      "resources/read deployed/games",
    );

    // 3. list_seasons
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "list_seasons", arguments: {} } },
      "list_seasons",
    );

    // 4. read_season_standings by slug AND by season UUID (enrollment must be stripped!)
    const standingsBySlug = await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "read_season_standings", arguments: { seasonIdOrSlug: "season-alpha" } } },
      "read_season_standings by slug",
    );
    expect(standingsBySlug.json.result?.structuredContent).not.toHaveProperty("enrollment");

    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "read_season_standings", arguments: { seasonIdOrSlug: fx.activeSeasonId } } },
      "read_season_standings by id",
    );

    // 5. read_season_game_receipts (active season live overlay, finalized season, and mismatched season error)
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      {
        method: "tools/call",
        params: {
          name: "read_season_game_receipts",
          arguments: { seasonIdOrSlug: "season-alpha", gameIdOrSlug: fx.influenceSlug },
        },
      },
      "read_season_game_receipts active season",
    );
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      {
        method: "tools/call",
        params: {
          name: "read_season_game_receipts",
          arguments: { seasonIdOrSlug: "season-zero", gameIdOrSlug: fx.finalizedGameSlug },
        },
      },
      "read_season_game_receipts finalized season",
    );
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      {
        method: "tools/call",
        params: {
          name: "read_season_game_receipts",
          arguments: { seasonIdOrSlug: "season-zero", gameIdOrSlug: fx.influenceSlug },
        },
      },
      "read_season_game_receipts wrong season error",
      { expectRpcError: true },
    );

    // 6. read_player_profile (by handle, by public UUID, and syntactically invalid identifier)
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "read_player_profile", arguments: { identifier: "architectnova" } } },
      "read_player_profile by handle",
    );
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "read_player_profile", arguments: { identifier: fx.ownerPublicId } } },
      "read_player_profile by uuid",
    );
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "read_player_profile", arguments: { identifier: "not a valid handle!!!" } } },
      "read_player_profile invalid syntax",
    );

    // 7. read_game_results (Influence + Werewolf, by slug and by UUID)
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "read_game_results", arguments: { gameIdOrSlug: fx.influenceSlug } } },
      "read_game_results influence slug",
    );
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "read_game_results", arguments: { gameIdOrSlug: fx.influenceId } } },
      "read_game_results influence uuid",
    );
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "read_game_results", arguments: { gameIdOrSlug: fx.wolfSlug } } },
      "read_game_results werewolf slug",
    );

    // 8. read_game_cuts (default, explicit audience, and invalid audience for game kind)
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "read_game_cuts", arguments: { gameIdOrSlug: fx.influenceSlug } } },
      "read_game_cuts default",
    );
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "read_game_cuts", arguments: { gameIdOrSlug: fx.influenceSlug, audience: "public" } } },
      "read_game_cuts public",
    );
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "read_game_cuts", arguments: { gameIdOrSlug: fx.influenceSlug, audience: "mystery" } } },
      "read_game_cuts invalid audience",
      { expectToolError: true },
    );

    // 9. read_game_retrospective (default query, explicit limit=10, and mismatched gameKind)
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "read_game_retrospective", arguments: { gameIdOrSlug: fx.wolfSlug } } },
      "read_game_retrospective werewolf default",
    );
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "read_game_retrospective", arguments: { gameIdOrSlug: fx.wolfSlug, limit: 10 } } },
      "read_game_retrospective werewolf limit=10",
    );
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "read_game_retrospective", arguments: { gameIdOrSlug: fx.wolfSlug, gameKind: "influence" } } },
      "read_game_retrospective mismatched kind",
      { expectToolError: true },
    );

    // 10. watch_game_replay (featured + completed public game with cuts)
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "watch_game_replay", arguments: {} } },
      "watch_game_replay featured",
    );
    await assertZeroDbMatchesPostgres(
      spectatorToken,
      { method: "tools/call", params: { name: "watch_game_replay", arguments: { gameIdOrSlug: fx.influenceSlug } } },
      "watch_game_replay completed influence with cuts",
    );

    // 11. Producer-only postgame analysis reads
    await assertZeroDbMatchesPostgres(
      producerToken,
      { method: "tools/call", params: { name: "read_game_brief", arguments: { gameIdOrSlug: fx.influenceSlug, detailLevel: "standard", includeEvidence: true } } },
      "producer read_game_brief",
    );
    await assertZeroDbMatchesPostgres(
      producerToken,
      { method: "tools/call", params: { name: "read_jury_breakdown", arguments: { gameIdOrSlug: fx.influenceSlug, includeEvidence: true } } },
      "producer read_jury_breakdown",
    );
    await assertZeroDbMatchesPostgres(
      producerToken,
      {
        method: "tools/call",
        params: {
          name: "read_player_game_summary",
          arguments: { gameIdOrSlug: fx.influenceSlug, player: EDGE_SMOKE_DUSK_PLAYERS.lilith.name },
        },
      },
      "producer read_player_game_summary",
    );
    await assertZeroDbMatchesPostgres(
      producerToken,
      { method: "tools/call", params: { name: "read_game_turning_points", arguments: { gameIdOrSlug: fx.influenceSlug, includeEvidence: true } } },
      "producer read_game_turning_points",
    );
  });

  test("falls back cleanly to Postgres on private/owned filters, subject match boundaries, non-default options, staleness, hidden games, and cache misses", async () => {
    const fx = await seedFullHouseFixture();
    const ownerToken = await seedCloudMcpToken({
      userId: fx.ownerId,
      publicId: fx.ownerPublicId,
      scope: "games:read",
      roles: ["player"],
    });
    const spectatorToken = await seedCloudMcpToken({
      userId: fx.spectatorId,
      publicId: fx.spectatorPublicId,
      scope: "games:read",
      roles: ["player"],
    });
    const producerToken = await seedCloudMcpToken({
      userId: fx.producerId,
      publicId: fx.producerPublicId,
      scope: "games:read producer",
      roles: ["producer"],
    });

    const wakingErr = Object.assign(new Error("write CONNECT_TIMEOUT"), { code: "CONNECT_TIMEOUT" });
    const wakingApp = buildMcpApp({
      targetDb: makeUnreachableDb().db,
      projectionStore: store,
      onEnsureReady: async () => { throw wakingErr; },
    });
    const fallbackDbApp = buildMcpApp({
      targetDb: db,
      projectionStore: store,
    });

    // 1. collection: "mine" MUST wake DB and include owner's unlisted game (never bypassed!)
    const mineWaking = await wakingApp.callRpc(ownerToken, {
      method: "tools/call",
      params: { name: "list_games", arguments: { collection: "mine" } },
    });
    expect(mineWaking.status, `mineWaking=${JSON.stringify(mineWaking)}`).toBe(503);
    expect(mineWaking.dbState).toBe("waking");
    expect(mineWaking.retryAfter).toBe("3");

    fallbackDbApp.resetEnsureReadyCalls();
    const mineLive = await fallbackDbApp.callRpc(ownerToken, {
      method: "tools/call",
      params: { name: "list_games", arguments: { collection: "mine" } },
    });
    expect(mineLive.status).toBe(200);
    expect(mineLive.dbState).toBe("woken");
    expect(fallbackDbApp.getEnsureReadyCalls()).toBeGreaterThanOrEqual(1);
    const mineSlugs = ((mineLive.json.result?.structuredContent?.games ?? []) as Array<{ slug: string }>).map(g => g.slug);
    expect(mineSlugs).toContain(fx.unlistedWolfSlug);
    expect(mineSlugs).toContain(fx.influenceSlug);

    // 2. collection: "producer" MUST wake DB and include unlisted games for producer
    const prodWaking = await wakingApp.callRpc(producerToken, {
      method: "tools/call",
      params: { name: "list_games", arguments: { collection: "producer" } },
    });
    expect(prodWaking.status).toBe(503);

    fallbackDbApp.resetEnsureReadyCalls();
    const prodLive = await fallbackDbApp.callRpc(producerToken, {
      method: "tools/call",
      params: { name: "list_games", arguments: { collection: "producer" } },
    });
    expect(prodLive.status).toBe(200);
    expect(prodLive.dbState).toBe("woken");
    expect(fallbackDbApp.getEnsureReadyCalls()).toBeGreaterThanOrEqual(1);
    const prodSlugs = ((prodLive.json.result?.structuredContent?.games ?? []) as Array<{ slug: string }>).map(g => g.slug);
    expect(prodSlugs).toContain(fx.unlistedWolfSlug);

    // 3. Subject (`games:read`) callers MUST NEVER bypass Postgres for subject-scoped postgame tools even when S3 views exist!
    for (const [toolName, args] of [
      ["read_game_brief", { gameIdOrSlug: fx.influenceSlug }],
      ["read_jury_breakdown", { gameIdOrSlug: fx.influenceSlug }],
      ["read_player_game_summary", { gameIdOrSlug: fx.influenceSlug, player: EDGE_SMOKE_DUSK_PLAYERS.lilith.name }],
      ["read_game_turning_points", { gameIdOrSlug: fx.influenceSlug }],
    ] as const) {
      const wakeCheck = await wakingApp.callRpc(spectatorToken, {
        method: "tools/call",
        params: { name: toolName, arguments: args },
      });
      expect(wakeCheck.status, `subject ${toolName} must wake DB`).toBe(503);

      // Non-participating spectator is STILL denied by resolveMatchAccessContext (no leak!)
      const denied = await fallbackDbApp.callRpc(spectatorToken, {
        method: "tools/call",
        params: { name: toolName, arguments: args },
      });
      expect(denied.json.error?.message).toBe("Game is not accessible for MCP scope: games:read");

      // Creator/participating owner succeeds via Postgres
      const allowed = await fallbackDbApp.callRpc(ownerToken, {
        method: "tools/call",
        params: { name: toolName, arguments: args },
      });
      expect(allowed.json.error).toBeUndefined();
      expect(allowed.json.result?.structuredContent?.ok).toBe(true);
    }

    // Revoked producer role fails closed at 401 before touching S3
    const revokedProducerToken = await seedCloudMcpToken({
      userId: fx.spectatorId,
      publicId: fx.spectatorPublicId,
      scope: "games:read producer",
      roles: ["player"],
    });
    const revokedBriefRes = await wakingApp.callRpc(revokedProducerToken, {
      method: "tools/call",
      params: { name: "read_game_brief", arguments: { gameIdOrSlug: fx.influenceSlug } },
    });
    expect(revokedBriefRes.status, "revoked producer role must fail closed at 401").toBe(401);

    // Dynamic client without `producer` in its client scope envelope fails closed
    // at invocation authorization before touching S3 or leaking data
    const narrowedClientId = `${MCP_OAUTH_DYNAMIC_CLIENT_ID_PREFIX}games-only`;
    await transport.putMcpClient({
      clientId: narrowedClientId,
      clientName: "Games-Only Dynamic Client",
      redirectUris: ["http://127.0.0.1:8787/callback"],
      grantTypes: ["authorization_code"],
      responseTypes: ["code"],
      scope: "games:read",
      tokenEndpointAuthMethod: "none",
      clientUri: null,
      logoUri: null,
      tosUri: null,
      policyUri: null,
      createdAt: new Date(nowMs).toISOString(),
    });
    const narrowedProducerToken = await seedCloudMcpToken({
      userId: fx.producerId,
      publicId: fx.producerPublicId,
      scope: "games:read producer",
      roles: ["producer"],
      clientId: narrowedClientId,
    });
    const narrowedBriefRes = await wakingApp.callRpc(narrowedProducerToken, {
      method: "tools/call",
      params: { name: "read_game_brief", arguments: { gameIdOrSlug: fx.influenceSlug } },
    });
    expect(narrowedBriefRes.status).toBe(200);
    expect(narrowedBriefRes.json.error?.message).toBe("Unknown or unauthorized MCP tool");
    expect(narrowedBriefRes.json.result).toBeUndefined();

    // Even if a token with `games:read producer` passes bearer auth right before
    // producer role revocation, `effectiveAccess.authProfile` downgrades to "subject"
    // so the producer S3 fast path is refused and Postgres enforces `games:read`.
    const raceToken = await seedCloudMcpToken({
      userId: fx.producerId,
      publicId: fx.producerPublicId,
      scope: "games:read producer",
      roles: ["producer"],
    });
    const downgradedApp = new Hono();
    downgradedApp.onError((err, c) => {
      if (isTransientDatabaseWakeError(err)) return databaseWakingResponse(c, err);
      throw err;
    });
    downgradedApp.route("/", createMcpRoutes(makeUnreachableDb().db, {
      auditLogger: () => undefined,
      ownerLearningConnectionRecorder: async () => undefined,
      ensureDatabaseReady: async () => { throw wakingErr; },
      publicProjectionStore: store,
      now: () => new Date(nowMs),
      tokenValidator: async () => ({
        ok: true,
        context: {
          userId: fx.producerId,
          clientId: MCP_OAUTH_CLIENT_ID,
          resource: TEST_RESOURCE,
          scope: "games:read producer",
          scopes: ["games:read", "producer"],
          authProfile: "producer",
          expiresAt: Math.floor(nowMs / 1000) + 3600,
        },
      }),
    }));
    // Revoke producer role in DynamoDB snapshot before eligibility resolves
    await transport.putUserSnapshot(
      makeUserSnapshot(fx.producerId, fx.producerPublicId, nowMs + 1, {
        roles: ["player"],
      }),
    );
    const raceRes = await downgradedApp.request(TEST_RESOURCE, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${raceToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "read_game_brief", arguments: { gameIdOrSlug: fx.influenceSlug } },
      }),
    });
    expect(raceRes.status, "downgraded producer must never use producer S3 fast path").toBe(503);
    // Restore producer role for remaining assertions in this test
    await transport.putUserSnapshot(
      makeUserSnapshot(fx.producerId, fx.producerPublicId, nowMs + 2, {
        roles: ["producer"],
      }),
    );

    // 4. read_game ALWAYS wakes DB (never approximated from partial S3 views)
    const readGameWaking = await wakingApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "read_game", arguments: { gameIdOrSlug: fx.influenceSlug } },
    });
    expect(readGameWaking.status).toBe(503);

    // 5. Non-default read_game_retrospective limit wakes DB and falls back
    const nonDefaultRetroWaking = await wakingApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "read_game_retrospective", arguments: { gameIdOrSlug: fx.wolfSlug, limit: 5 } },
    });
    expect(nonDefaultRetroWaking.status).toBe(503);

    // 6. Unlisted completed game misses S3, wakes DB, and stays accessible via direct slug
    const unlistedResultsWaking = await wakingApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "read_game_results", arguments: { gameIdOrSlug: fx.unlistedWolfSlug } },
    });
    expect(unlistedResultsWaking.status).toBe(503);

    const unlistedResultsLive = await fallbackDbApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "read_game_results", arguments: { gameIdOrSlug: fx.unlistedWolfSlug } },
    });
    expect(unlistedResultsLive.status).toBe(200);
    expect(unlistedResultsLive.json.result?.isError).toBeUndefined();

    // 7. watch_game_replay for unlisted or waiting game wakes DB and preserves exact behavior
    const unlistedReplayWaking = await wakingApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "watch_game_replay", arguments: { gameIdOrSlug: fx.unlistedWolfSlug } },
    });
    expect(unlistedReplayWaking.status).toBe(503);

    const unlistedReplayLive = await fallbackDbApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "watch_game_replay", arguments: { gameIdOrSlug: fx.unlistedWolfSlug } },
    });
    expect(unlistedReplayLive.status).toBe(200);
    expect(unlistedReplayLive.json.result?.structuredContent).toMatchObject({
      mode: "game",
      game: { slug: fx.unlistedWolfSlug, visibility: "unlisted" },
    });

    // 8. Stale catalog with active in_progress Influence game triggers DB fallback
    const liveCatalogEntry = await store.get(PROJECTION_KEYS.gamesCatalog);
    expect(liveCatalogEntry).not.toBeNull();
    const parsedCatalog = JSON.parse(liveCatalogEntry!.body) as {
      schemaVersion: 1;
      generatedAt: string;
      entries: Array<Record<string, unknown>>;
    };
    const staleCatalog = {
      ...parsedCatalog,
      generatedAt: new Date(nowMs - ACTIVE_INFLUENCE_SUMMARY_MAX_AGE_MS - 5_000).toISOString(),
      entries: parsedCatalog.entries.map((entry, idx) =>
        idx === 0 ? { ...entry, kind: "influence", status: "in_progress" } : entry,
      ),
    };
    await store.put(PROJECTION_KEYS.gamesCatalog, JSON.stringify(staleCatalog));

    const staleListWaking = await wakingApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "list_games", arguments: { collection: "public" } },
    });
    expect(staleListWaking.status).toBe(503);

    // 8b. Legacy pre-deploy games/catalog.json without `houseCatalog` metadata falls back cleanly to Postgres
    const legacyCatalog = {
      ...parsedCatalog,
      entries: parsedCatalog.entries.map((entry) => {
        const copy = { ...entry };
        delete copy.houseCatalog;
        return copy;
      }),
    };
    await store.put(PROJECTION_KEYS.gamesCatalog, JSON.stringify(legacyCatalog));
    const legacyListWaking = await wakingApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "list_games", arguments: { collection: "public" } },
    });
    expect(legacyListWaking.status).toBe(503);
    const legacyListLive = await fallbackDbApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "list_games", arguments: { collection: "public" } },
    });
    expect(legacyListLive.status).toBe(200);
    expect((legacyListLive.json.result?.structuredContent?.games as unknown[]).length).toBeGreaterThan(0);

    // 9. Cache miss on seasons / profile wakes DB and returns exact Postgres response
    await store.delete(PROJECTION_KEYS.seasonsIndex);
    const missSeasonsWaking = await wakingApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "list_seasons", arguments: {} },
    });
    expect(missSeasonsWaking.status).toBe(503);

    const missSeasonsLive = await fallbackDbApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "list_seasons", arguments: {} },
    });
    expect(missSeasonsLive.status).toBe(200);
    expect((missSeasonsLive.json.result?.structuredContent?.seasons as unknown[]).length).toBe(2);

    // 10. Hidden game purges S3 projections, wakes DB, and returns not_accessible
    await db
      .update(schema.games)
      .set({ hiddenAt: new Date(nowMs).toISOString() })
      .where(eq(schema.games.id, fx.influenceId));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_hidden", gameId: fx.influenceId, gameSlug: fx.influenceSlug, seasonId: fx.activeSeasonId },
      { store, now: new Date(nowMs) },
    );

    const hiddenResultsWaking = await wakingApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "read_game_results", arguments: { gameIdOrSlug: fx.influenceSlug } },
    });
    expect(hiddenResultsWaking.status).toBe(503);

    const hiddenResultsLive = await fallbackDbApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "read_game_results", arguments: { gameIdOrSlug: fx.influenceSlug } },
    });
    expect(hiddenResultsLive.status).toBe(200);
    expect(hiddenResultsLive.json.result?.isError).toBe(true);
    expect(hiddenResultsLive.json.result?.structuredContent).toMatchObject({
      status: "not_accessible",
    });

    // Active producer can STILL inspect hidden game results & receipts via Postgres fallback (`includeHidden: true`)
    const producerHiddenResults = await fallbackDbApp.callRpc(producerToken, {
      method: "tools/call",
      params: { name: "read_game_results", arguments: { gameIdOrSlug: fx.influenceSlug } },
    });
    expect(producerHiddenResults.status).toBe(200);
    expect(producerHiddenResults.json.result?.isError).toBeUndefined();
    expect(producerHiddenResults.json.result?.structuredContent).toMatchObject({
      gameKind: "influence",
    });

    const producerHiddenReceipts = await fallbackDbApp.callRpc(producerToken, {
      method: "tools/call",
      params: {
        name: "read_season_game_receipts",
        arguments: { seasonIdOrSlug: "season-alpha", gameIdOrSlug: fx.influenceSlug },
      },
    });
    expect(producerHiddenReceipts.status).toBe(200);
    expect(producerHiddenReceipts.json.error).toBeUndefined();
    expect((producerHiddenReceipts.json.result?.structuredContent?.receipts as unknown[]).length).toBe(1);
  });

  test("preserves exact parity for incomplete catalogs, bounded manifest batches, padded identifiers, and whitespace replay titles", async () => {
    const fx = await seedFullHouseFixture();
    const spectatorToken = await seedCloudMcpToken({
      userId: fx.spectatorId,
      publicId: fx.spectatorPublicId,
      scope: "games:read",
      roles: ["player"],
    });
    const wakingErr = Object.assign(new Error("write CONNECT_TIMEOUT"), { code: "CONNECT_TIMEOUT" });
    const zeroDb = makeUnreachableDb();
    const zeroApp = buildMcpApp({ targetDb: zeroDb.db, projectionStore: store });
    const wakingApp = buildMcpApp({
      targetDb: makeUnreachableDb().db,
      projectionStore: store,
      onEnsureReady: async () => { throw wakingErr; },
    });
    const liveDbApp = buildMcpApp({ targetDb: db, projectionStore: store });

    // F-003: Padded season/game identifiers and uppercase game UUIDs MUST decline S3
    // so warm cache hits match cold PostgreSQL exact-equality behavior.
    for (const [toolName, args] of [
      ["read_season_standings", { seasonIdOrSlug: " season-alpha " }],
      ["read_season_standings", { seasonIdOrSlug: ` ${fx.activeSeasonId} ` }],
      ["read_season_game_receipts", { seasonIdOrSlug: " season-alpha ", gameIdOrSlug: fx.influenceSlug }],
      ["read_season_game_receipts", { seasonIdOrSlug: "season-alpha", gameIdOrSlug: ` ${fx.influenceSlug} ` }],
      ["read_game_results", { gameIdOrSlug: ` ${fx.influenceSlug} ` }],
      ["read_game_results", { gameIdOrSlug: fx.wolfId.toUpperCase() }],
      ["read_game_cuts", { gameIdOrSlug: ` ${fx.influenceSlug} ` }],
      ["read_game_retrospective", { gameIdOrSlug: ` ${fx.wolfSlug} ` }],
      ["watch_game_replay", { gameIdOrSlug: ` ${fx.influenceSlug} ` }],
    ] as const) {
      const paddedWake = await wakingApp.callRpc(spectatorToken, {
        method: "tools/call",
        params: { name: toolName, arguments: args },
      });
      expect(paddedWake.status, `padded/non-exact ${toolName} must decline S3 fast path`).toBe(503);
    }

    // F-008: Whitespace-padded and blank episode titles in watch_game_replay normalize identically to DB.
    const completedEntryKey = PROJECTION_KEYS.completedGameEntry(fx.influenceSlug);
    const originalEntryRaw = await store.get(completedEntryKey);
    expect(originalEntryRaw).not.toBeNull();
    const originalEntry = JSON.parse(originalEntryRaw!.body) as Record<string, unknown>;

    await db
      .update(schema.gameEpisodePresentations)
      .set({ title: "   Dusk Over the Parlor   " })
      .where(eq(schema.gameEpisodePresentations.gameId, fx.influenceId));
    await store.put(
      completedEntryKey,
      JSON.stringify({ ...originalEntry, title: "   Dusk Over the Parlor   " }),
    );
    zeroDb.resetAttempts();
    const paddedTitleZero = await zeroApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "watch_game_replay", arguments: { gameIdOrSlug: fx.influenceSlug } },
    });
    const paddedTitleLive = await buildMcpApp({
      targetDb: db,
      projectionStore: { backend: "disabled", get: async () => null, put: async () => ({ etag: '""' }), delete: async () => undefined },
    }).callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "watch_game_replay", arguments: { gameIdOrSlug: fx.influenceSlug } },
    });
    expect(zeroDb.getAttempts()).toBe(0);
    expect(paddedTitleZero.json.result?.structuredContent).toEqual(paddedTitleLive.json.result?.structuredContent);
    expect(paddedTitleZero.json.result?.content).toEqual(paddedTitleLive.json.result?.content);

    await db
      .update(schema.gameEpisodePresentations)
      .set({ title: "   " })
      .where(eq(schema.gameEpisodePresentations.gameId, fx.influenceId));
    await store.put(
      completedEntryKey,
      JSON.stringify({ ...originalEntry, title: "   " }),
    );
    await refreshPublicProjectionsForTransition(db, { kind: "all" }, { store, now: new Date(nowMs) });
    await store.put(
      completedEntryKey,
      JSON.stringify({ ...originalEntry, title: "   " }),
    );
    zeroDb.resetAttempts();
    const blankTitleZero = await zeroApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "watch_game_replay", arguments: { gameIdOrSlug: fx.influenceSlug } },
    });
    const blankTitleLive = await buildMcpApp({
      targetDb: db,
      projectionStore: { backend: "disabled", get: async () => null, put: async () => ({ etag: '""' }), delete: async () => undefined },
    }).callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "watch_game_replay", arguments: { gameIdOrSlug: fx.influenceSlug } },
    });
    expect(zeroDb.getAttempts()).toBe(0);
    expect(blankTitleZero.json.result?.structuredContent).toEqual(blankTitleLive.json.result?.structuredContent);
    expect(blankTitleZero.json.result?.content).toEqual(blankTitleLive.json.result?.content);
    expect((blankTitleZero.json.result?.structuredContent as { game: { title: string } }).game.title).toBe(fx.influenceSlug);

    // F-001: A public game with an invalid stored format manifest skipped by
    // readPublicInfluenceSummaries marks houseCatalogComplete=false and triggers DB fallback.
    const invalidManifestGameId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const invalidManifestSlug = "broken-manifest-public-game";
    await db.insert(schema.games).values({
      id: invalidManifestGameId,
      slug: invalidManifestSlug,
      gameKind: "influence",
      gameKernel: "format",
      config: JSON.stringify({
        visibility: "public",
        formatManifest: ["not_a_real_format"],
      }),
      status: "waiting",
      trackType: "custom",
      createdById: fx.ownerId,
      maxPlayers: 6,
      createdAt: "2026-12-09T12:00:00.000Z",
    });
    const incompleteCatalog = await buildPublicGamesCatalogSnapshot(db, new Date(nowMs));
    expect(incompleteCatalog.houseCatalogComplete).toBe(false);
    expect(incompleteCatalog.entries.some((e) => e.id === invalidManifestGameId)).toBe(false);
    await store.put(PROJECTION_KEYS.gamesCatalog, JSON.stringify(incompleteCatalog));

    const incompleteWake = await wakingApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "list_games", arguments: { collection: "public" } },
    });
    expect(incompleteWake.status, "incomplete catalog must fall back to Postgres").toBe(503);

    const incompleteLive = await liveDbApp.callRpc(spectatorToken, {
      method: "tools/call",
      params: { name: "list_games", arguments: { collection: "public" } },
    });
    expect(incompleteLive.status).toBe(200);
    const liveSlugs = ((incompleteLive.json.result?.structuredContent?.games ?? []) as Array<{ slug: string }>).map(
      (g) => g.slug,
    );
    expect(liveSlugs).toContain(invalidManifestSlug);

    // F-002: Bounded format-manifest resolution processes non-classic Influence games in chunks.
    const syntheticGames = [
      ...Array.from({ length: 7 }, (_, i) => ({
        id: `format-game-${i}`,
        gameKind: "influence" as const,
        gameKernel: "format" as const,
        config: PUBLIC_CONFIG,
      })),
      {
        id: "classic-game-ignored",
        gameKind: "influence" as const,
        gameKernel: "classic" as const,
        config: PUBLIC_CONFIG,
      },
      {
        id: "werewolf-game-ignored",
        gameKind: "werewolf" as const,
        gameKernel: null,
        config: PUBLIC_CONFIG,
      },
    ];
    const seenBatchSizes: number[] = [];
    const manifests = await resolveInfluenceFormatManifestsInBatches(
      makeUnreachableDb().db,
      syntheticGames,
      3,
      async (_db, slice) => {
        seenBatchSizes.push(slice.length);
        return new Map(slice.map((g) => [g.id, ["two_names"]]));
      },
    );
    expect(seenBatchSizes).toEqual([3, 3, 1]);
    expect(manifests.size).toBe(7);
    expect(manifests.has("classic-game-ignored")).toBe(false);
    expect(manifests.get("format-game-6")).toEqual(["two_names"]);
  });
});
