import { hashAccountEmail } from "../lib/verified-email.js";
import {createAcceptedTestProfile as createOwnedAgentProfile} from "./test-utils.js";
import { loadPayloads, storeFields } from "../services/payload-storage.js";
import { testUserIdForWallet, grantTestAuthority } from "./rbac-fixtures.js";
/**
 * Game REST API endpoint tests.
 *
 * Uses Hono's test client and PostgreSQL test database.
 * Auth is tested via JWT session tokens created directly (no Privy dependency).
 */

import { describe, test, expect, beforeEach, beforeAll, afterEach, afterAll } from "bun:test";
import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { DrizzleDB } from "../db/index.js";
import { createGameRoutes } from "../routes/games.js";
import { createSessionToken } from "../middleware/auth.js";
import { randomUUID } from "crypto";
import { setupTestDB, acceptTestAgent } from "./test-utils.js";
import { abortAllGames } from "../services/game-lifecycle.js";
import { appendGameEvents, hashCanonicalEvent } from "../services/game-events.js";
import {
  captureGameCompletionSettlement,
  prepareCapturedCompletionAfterRunnerExit,
} from "../services/game-completion-settlement.js";
import { refreshGameWatchStateSummary } from "../services/game-watch-state-summary.js";
import { setServer } from "../services/ws-manager.js";
import { createSeason } from "../services/seasons.js";
import {
  acquireDeploymentAdmissionLease,
  completeDeploymentAdmissionLease,
} from "../services/deployment-admission.js";

import { contentImageFixture, headPositionFixture } from "./content-image-fixture.js";
import { admitOwnedSeatInTransaction } from "../services/owned-seat-projection.js";
import { GameState, Phase, getHousePortraitGender, HOUSE_CAST, MAX_NEW_GAME_ROUNDS, MIN_NEW_GAME_ROUNDS, type CanonicalGameEvent } from "@influence/engine";
import {
  createCanonicalEventFixture,
  createCompletedCanonicalEventFixture,
  withRetrospective,
  withJuryWinner,
  createResolvedRoundCanonicalEventFixture,
  insertCanonicalEventRows,
  insertOwner,
} from "./durable-run-test-utils.js";

// ---------------------------------------------------------------------------
// Set required env vars for auth
// ---------------------------------------------------------------------------

const TEST_ADMIN_ADDRESS = "0x1234567890abcdef1234567890abcdef12345678";
const savedMockRunner = process.env.INFLUENCE_API_TEST_MOCK_RUNNER;

beforeAll(() => {
  process.env.JWT_SECRET = "test-jwt-secret-for-unit-tests";
  process.env.ADMIN_ADDRESS = TEST_ADMIN_ADDRESS;
  process.env.INFLUENCE_API_TEST_MOCK_RUNNER = "true";
});

afterAll(async () => {
  await abortAllGames();
  if (savedMockRunner === undefined) {
    delete process.env.INFLUENCE_API_TEST_MOCK_RUNNER;
  } else {
    process.env.INFLUENCE_API_TEST_MOCK_RUNNER = savedMockRunner;
  }
});

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const ADMIN_USER_ID = "admin-user-id";
const REGULAR_USER_ID = "regular-user-id";
const PRIVATE_DECISION_SENTINEL = "PRIVATE_ACCEPTED_ACTION_DECISION_SENTINEL";

async function setupApp() {
  const db = await setupTestDB();

  // Create test users
  await db.insert(schema.users)
    .values([
      {
        id: ADMIN_USER_ID,
        walletAddress: TEST_ADMIN_ADDRESS,
        legacyEmailHash: hashAccountEmail("admin@test.com"),
        displayName: "Admin",
      },
      {
        id: REGULAR_USER_ID,
        walletAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        legacyEmailHash: hashAccountEmail("player@test.com"),
        displayName: "Player",
      },
    ]);

    await grantTestAuthority(db, ADMIN_USER_ID, ["manage_roles", "create_game", "start_game", "join_game", "stop_game", "fill_game", "view_admin", "hide_game"], "admin");
  const adminToken = await createSessionToken(ADMIN_USER_ID, {
    roles: ["sysop"],
    permissions: ["manage_roles", "create_game", "start_game", "join_game", "stop_game", "fill_game", "view_admin", "hide_game"],
  });
  await grantTestAuthority(db, REGULAR_USER_ID, ["join_game"]);
  const userToken = await createSessionToken(REGULAR_USER_ID, {
    roles: ["player"],
    permissions: ["join_game"],
  });

  const app = new Hono();
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.route("/", createGameRoutes(db));

  return { app, db, adminToken, userToken };
}

function json(body: unknown, token?: string): RequestInit {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  };
}

function authPost(token: string): RequestInit {
  return {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  };
}

// Tests that deliberately assemble several seats for one owner must grant an
// actual current role, independently of the signed session's role claims.
async function grantTestOwnerRole(db: DrizzleDB, roleName: string): Promise<string> {
  const [existing] = await db.select().from(schema.roles).where(eq(schema.roles.name, roleName));
  const roleId = existing?.id ?? randomUUID();
  if (!existing) await db.insert(schema.roles).values({ id: roleId, name: roleName });
  await db.insert(schema.userRoles).values({
    userId: testUserIdForWallet("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    roleId,
    grantedBy: ADMIN_USER_ID,
  });
  return roleId;
}

async function createAdditionalTestAgent(db: DrizzleDB, name: string): Promise<string> {
  const fullBodyReferenceUrl = await contentImageFixture(`pfp/additional-${name.replaceAll(" ", "-")}.png`);
  const created = await createOwnedAgentProfile(db, { userId: REGULAR_USER_ID }, {
    name,
    personality: "A distinct saved competitor.",
    personaKey: "strategic",
    fullBodyReferenceUrl,
    headPosition: await headPositionFixture(fullBodyReferenceUrl),
  });
  await acceptTestAgent(db,created.profile.id);
  return created.profile.id;
}

async function createTestGame(
  app: Hono,
  adminToken: string,
  overrides: Record<string, unknown> = {},
) {
  const res = await app.request(
    "/api/games",
    json(
      {
        playerCount: 6,
        modelSelection: {
          catalogId: "openai:gpt-5.6-luna",
          reasoningPolicy: "action-policy",
        },
        personaPool: ["honest", "strategic", "deceptive"],
        fillStrategy: "balanced",
        maxRounds: 10,
        visibility: "public",
        slotType: "all_ai",
        ...overrides,
      },
      adminToken,
    ),
  );
  return res.json() as Promise<{ id: string; slug: string }>;
}

function terminalCaptureInput(
  gameId: string,
  ownerEpoch: string,
  events: readonly CanonicalGameEvent[],
) {
  const finalEvent = events.at(-1)!;
  return {
    gameId,
    ownerEpoch,
    finalEventSequence: finalEvent.sequence,
    finalEventHash: hashCanonicalEvent(finalEvent),
    terminalResult: {
      gameId,
      winnerId: "atlas",
      winnerName: "Atlas",
      rounds: 1,
      transcript: [],
      eliminationOrder: [],
      rankedPlayerIds: ["atlas"],
    },
    tokenUsage: {
      total: {
        promptTokens: 0,
        cachedTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        callCount: 0,
        emptyResponses: 0,
      },
      perAction: {},
    },
    resolvedModel: "test-model",
    calculatedCost: null,
    completionConfig: {},
    finishedAt: "2026-07-15T12:00:00.000Z",
  } satisfies Parameters<typeof captureGameCompletionSettlement>[1];
}

async function joinTestPlayer(
  db: DrizzleDB,
  app: Hono,
  gameId: string,
  name: string,
  token: string,
  personality = "Test personality",
) {
  const savedName = savedAgentName(name);
  let profile = (await db.select({ id: schema.agentProfiles.id })
    .from(schema.agentProfiles)
    .where(and(
      eq(schema.agentProfiles.userId, REGULAR_USER_ID),
      eq(schema.agentProfiles.name, savedName),
    )))[0];
  if (!profile) {
    const image = await contentImageFixture(`pfp/generated/${randomUUID()}.png`);
    const created = await createOwnedAgentProfile(db, { userId: REGULAR_USER_ID }, {
      name: savedName,
      personality,
      strategyStyle: `${savedName} strategy`,
      personaKey: "honest",
      fullBodyReferenceUrl: image,
      avatarUrl: image,
      headPosition: await headPositionFixture(image),
      portraitCrop: { sourceUrl: image, x: 0, y: 0, width: 1, height: 1 },
    });
  await acceptTestAgent(db,created.profile.id);
    profile = { id: created.profile.id };
  }
  const res = await app.request(
    `/api/games/${gameId}/join`,
    json({ agentProfileId: profile.id }, token),
  );
  expect([200, 201]).toContain(res.status);
  const body = await res.json() as { playerId: string };
  return { ...body, agentProfileId: profile.id, agentName: savedName };
}

function savedAgentName(name: string): string {
  const houseNames = new Set([
    "atlas", "vera", "finn", "mira", "rex", "lyra", "kael", "echo", "sage", "jace",
    "nyx", "orion", "zara", "riven", "luna", "thane", "iris", "cyrus", "wren", "dax",
  ]);
  return houseNames.has(name.trim().toLowerCase()) ? `${name} Player` : name;
}

async function markGameCompleted(db: DrizzleDB, gameId: string): Promise<void> {
  await db.update(schema.games)
    .set({ status: "completed", endedAt: new Date().toISOString() })
    .where(eq(schema.games.id, gameId));
}

async function insertFixturePlayers(db: DrizzleDB, gameId: string): Promise<void> {
  const players = [
    { id: "atlas", name: "Atlas" },
    { id: "echo", name: "Echo" },
    { id: "mira", name: "Mira" },
    { id: "nyx", name: "Nyx" },
  ];
  await db.insert(schema.gamePlayers).values(players.map((player) => ({
    id: player.id,
    gameId,
    persona: JSON.stringify({
      name: player.name,
      personality: `${player.name} persona`,
      personaKey: "strategic",
    }),
    agentConfig: JSON.stringify({ model: "test-model", temperature: 0 }),
  })));
}

async function markGameInProgress(db: DrizzleDB, gameId: string): Promise<void> {
  await db.update(schema.games)
    .set({ status: "in_progress", startedAt: new Date().toISOString() })
    .where(eq(schema.games.id, gameId));
}

async function insertResult(
  db: DrizzleDB,
  gameId: string,
  params: { winnerId: string | null; roundsPlayed: number },
): Promise<void> {
  await db.insert(schema.gameResults).values({
    id: randomUUID(),
    gameId,
    winnerId: params.winnerId,
    roundsPlayed: params.roundsPlayed,
    tokenUsage: JSON.stringify({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }),
  });
}

function advanceToRoundTwo(events: readonly CanonicalGameEvent[]): readonly CanonicalGameEvent[] {
  const last = events.at(-1);
  if (!last) throw new Error("Expected fixture events");
  return [
    ...events,
    {
      sequence: last.sequence + 1,
      gameId: last.gameId,
      round: 2,
      phase: Phase.LOBBY,
      type: "round.started",
      timestamp: "2026-06-20T00:00:00.000Z",
      source: "engine",
      visibility: "system",
      payloadVersion: 1,
      sourcePointers: [],
      payload: { round: 2 },
    },
  ];
}

function withPrivateDecisionSentinel(
  events: readonly CanonicalGameEvent[],
): readonly CanonicalGameEvent[] {
  let attached = false;
  return events.map((event) => {
    if (attached || event.type !== "vote.cast") return event;
    attached = true;
    return {
      ...event,
      sourcePointers: [{
        kind: "agent_turn",
        actorId: PRIVATE_DECISION_SENTINEL,
        action: "vote",
        phase: event.phase ?? Phase.VOTE,
        round: event.round,
        decisionId: PRIVATE_DECISION_SENTINEL,
      }],
    };
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Game REST API", () => {
  let app: Hono;
  let db: DrizzleDB;
  let adminToken: string;
  let userToken: string;

  beforeEach(async () => {
    await abortAllGames();
    ({ app, db, adminToken, userToken } = await setupApp());
  });

  afterEach(async () => {
    await abortAllGames();
  });

  // =========================================================================
  // Auth enforcement
  // =========================================================================

  describe("auth enforcement", () => {
    test("POST /api/games requires auth", async () => {
      const res = await app.request(
        "/api/games",
        json({ playerCount: 6 }),
      );
      expect(res.status).toBe(401);
    });

    test("POST /api/games requires admin", async () => {
      const res = await app.request(
        "/api/games",
        json({ playerCount: 6 }, userToken),
      );
      expect(res.status).toBe(403);
    });

    test("POST /api/games/:id/join requires auth", async () => {
      const { id } = await createTestGame(app, adminToken);
      const res = await app.request(
        `/api/games/${id}/join`,
        json({ agentName: "Atlas", personality: "Test" }),
      );
      expect(res.status).toBe(401);
    });

    test("POST /api/games/:id/start requires admin", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken);
      for (let i = 0; i < 6; i++) {
        await joinTestPlayer(db, app, id, `Player${i}`, userToken);
      }
      const res = await app.request(`/api/games/${id}/start`, authPost(userToken));
      expect(res.status).toBe(403);
    });

    test("GET /api/games is public (no auth needed)", async () => {
      const res = await app.request("/api/games");
      expect(res.status).toBe(200);
    });

    test("GET /api/games/:id is public", async () => {
      const { id } = await createTestGame(app, adminToken);
      const res = await app.request(`/api/games/${id}`);
      expect(res.status).toBe(200);
    });

    test("GET /api/games/:id/transcript is public after terminal status", async () => {
      const { id } = await createTestGame(app, adminToken);
      await markGameCompleted(db, id);
      const res = await app.request(`/api/games/${id}/transcript`);
      expect(res.status).toBe(200);
    });
  });

  // =========================================================================
  // POST /api/games
  // =========================================================================

  describe("POST /api/games", () => {
    test("stores one routing policy with separate contestant and House chains", async () => {
      const providerManifest = [
        { catalogId: "openai:gpt-5.6-luna", reasoningPolicy: "action-policy" },
        { catalogId: "xai:grok-4.5", reasoningPolicy: "medium", maxCallsPerGame: 12 },
        { catalogId: "katana:glm-5-2", reasoningPolicy: "action-policy", maxCallsPerGame: 24 },
      ];
      const res = await app.request(
        "/api/games",
        json({ playerCount: 6, providerManifest }, adminToken),
      );

      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: string };
      const game = (await db.select().from(schema.games).where(eq(schema.games.id, body.id)))[0]!;
      const config = JSON.parse(game.config);
      expect(config.modelRouting.defaultManifest).toEqual(providerManifest);
      expect(config.modelRouting.houseManifest).toEqual(providerManifest);
      expect(config.providerManifest).toBeUndefined();
      expect(config.modelRouting.defaultManifest[0]).toEqual(providerManifest[0]);
      expect(config.slotType).toBe("all_ai");
    });

    test.each(["best_effort", "require_visuals"])("visual input is optional through creation, enrollment and startup (%s)", async visualFailurePolicy => {
      const providerManifest = [{ catalogId: "katana:deepseek-v4-flash", reasoningPolicy: "medium" },
        { catalogId: "katana:deepseek-v4-pro", reasoningPolicy: "action-policy", maxCallsPerGame: 7 }];
      const created = await app.request("/api/games", json({ playerCount: 6, visualMode: true,
        visualFailurePolicy, providerManifest }, adminToken));
      expect(created.status).toBe(201);
      const { id } = await created.json() as { id: string };
      for (let i = 0; i < 6; i++) {
        const fullBodyReferenceUrl = await contentImageFixture(`pfp/text-competitor-${i}.png`);
        const profile = await createOwnedAgentProfile(db, { userId: ADMIN_USER_ID }, {
          name: `Text Competitor ${i}`, personality: "A distinct saved competitor.", personaKey: "strategic",
          modelPreference: { catalogId: "katana:deepseek-v4-flash" },
          fullBodyReferenceUrl, headPosition: await headPositionFixture(fullBodyReferenceUrl),
        });
  await acceptTestAgent(db,profile.profile.id);
        const joined = await app.request(`/api/games/${id}/join`, json({ agentProfileId: profile.profile.id }, adminToken));
        expect([200, 201]).toContain(joined.status);
      }
      // The deterministic runner avoids scene-generation or provider I/O.
      const started = await app.request(`/api/games/${id}/start`, authPost(adminToken));
      expect(started.status).toBe(200);
      const game = (await db.select().from(schema.games).where(eq(schema.games.id, id)))[0]!;
      expect(game.status).toBe("in_progress");
      const config = JSON.parse(game.config);
      expect(config.visualMode).toBe(true);
      expect(config.visualFailurePolicy).toBe(visualFailurePolicy);
      expect(config.modelRouting.defaultManifest).toEqual(providerManifest);
      expect(Object.values(config.modelRouting.contestants)).toHaveLength(6);
      for (const route of Object.values(config.modelRouting.contestants)) expect(route).toEqual(providerManifest);
    });

    test("validates, persists, and exposes visualImageModel and fallback settings on game creation", async () => {
      const invalid = await app.request("/api/games", json({ playerCount: 6, visualMode: true, visualImageModel: "xai:grok-imagine-image" }, adminToken));
      expect(invalid.status).toBe(400);

      const sameProvider = await app.request("/api/games", json({
        playerCount: 6,
        visualMode: true,
        visualImageModel: "google:gemini-nano-banana-2.1",
        visualFallbackImageModel: "google:gemini-3-pro-image",
      }, adminToken));
      expect(sameProvider.status).toBe(400);

      const badTrigger = await app.request("/api/games", json({
        playerCount: 6,
        visualMode: true,
        visualImageModel: "google:gemini-nano-banana-2.1",
        visualFallbackTrigger: "always",
      }, adminToken));
      expect(badTrigger.status).toBe(400);

      const created = await app.request("/api/games", json({
        playerCount: 6,
        visualMode: true,
        visualImageModel: "google:gemini-nano-banana-2.1",
        visualFallbackImageModel: "openai:gpt-image-2.6",
        visualFallbackTrigger: "availability_only",
      }, adminToken));
      expect(created.status).toBe(201);
      const { id } = await created.json() as { id: string };
      const [row] = await db.select().from(schema.games).where(eq(schema.games.id, id));
      expect(JSON.parse(row!.config)).toMatchObject({
        visualImageModel: "google:gemini-nano-banana-2.1",
        visualFallbackImageModel: "openai:gpt-image-2.6",
        visualFallbackTrigger: "availability_only",
      });

      const detail = await app.request(`/api/games/${id}`);
      expect(detail.status).toBe(200);
      expect(await detail.json()).toMatchObject({
        visualMode: true,
        visualImageModel: "google:gemini-nano-banana-2.1",
        visualFallbackImageModel: "openai:gpt-image-2.6",
        visualFallbackTrigger: "availability_only",
      });

      const noFallback = await app.request("/api/games", json({
        playerCount: 6,
        visualMode: true,
        visualImageModel: "openai:gpt-image-2.6",
        visualFallbackImageModel: "none",
      }, adminToken));
      expect(noFallback.status).toBe(201);
      const { id: noneId } = await noFallback.json() as { id: string };
      expect(await (await app.request(`/api/games/${noneId}`)).json()).toMatchObject({
        visualImageModel: "openai:gpt-image-2.6",
        visualFallbackImageModel: "none",
        visualFallbackTrigger: "availability_and_moderation",
      });
    });

    test("rejects malformed provider manifests with an actionable error", async () => {
      const cases: Array<[string, unknown]> = [
        ["empty", []],
        ["duplicate", [
          { catalogId: "openai:gpt-5.6-luna" },
          { catalogId: "openai:gpt-5.6-luna", maxCallsPerGame: 1 },
        ]],
        ["missing fallback cap", [
          { catalogId: "openai:gpt-5.6-luna" },
          { catalogId: "xai:grok-4.5" },
        ]],
        ["incompatible reasoning", [
          { catalogId: "katana:mimo-v2-6-flash", reasoningPolicy: "high" },
        ]],
        ["unsafe cap", [
          { catalogId: "openai:gpt-5.6-luna" },
          { catalogId: "xai:grok-4.5", maxCallsPerGame: Number.MAX_SAFE_INTEGER + 1 },
        ]],
      ];

      for (const [label, providerManifest] of cases) {
        const res = await app.request(
          "/api/games",
          json({ playerCount: 6, providerManifest }, adminToken),
        );
        expect(res.status, label).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error, label).toStartWith("Invalid provider manifest:");
      }
    });

    test("rejects unsupported game visibility before writing a game", async () => {
      for (const visibility of ["private", null, false, {}, ["public"]]) {
        const response = await app.request("/api/games", { method: "POST", headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ visibility }) });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "Game visibility must be public or unlisted" });
      }
    });

    test("creates a game and returns id + slug", async () => {
      const res = await app.request(
        "/api/games",
        json(
          {
            playerCount: 6,
            modelSelection: {
              catalogId: "openai:gpt-5.6-luna",
              reasoningPolicy: "action-policy",
            },
            maxRounds: 10,
            visibility: "public",
          },
          adminToken,
        ),
      );

      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: string; slug: string; gameNumber?: number };
      expect(body.id).toBeTruthy();
      expect(body.slug).toMatch(/^[a-z]+-[a-z]+-[a-z]+$/);
      expect(body.gameNumber).toBeUndefined();

      const game = (await db
        .select()
        .from(schema.games)
        .where(eq(schema.games.id, body.id)))[0]!;
      expect(game.cognitiveArtifactCaptureVersion).toBe(1);
      expect(game.transcriptCaptureVersion).toBe(1);
      expect(game.formalSpeechCaptureVersion).toBe(1);
      expect(game.minPlayers).toBe(6);
      expect(game.maxPlayers).toBe(6);
      const transcriptState = (await db
        .select()
        .from(schema.gameTranscriptStates)
        .where(eq(schema.gameTranscriptStates.gameId, body.id)))[0]!;
      expect(transcriptState.captureVersion).toBe(1);
      expect(transcriptState.durableSequence).toBe(0);
      expect(transcriptState.durableCount).toBe(0);
      expect(transcriptState.terminalState).toBe("unset");
      expect(transcriptState.prefixDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      const config = JSON.parse(game.config);
      expect(config).not.toHaveProperty("modelTier");
      expect(config).not.toHaveProperty("timers");
      expect(config).not.toHaveProperty("viewerMode");
      expect(config.maxRounds).toBe(10);
      expect(config.modelRouting.defaultManifest[0]).toEqual({
        catalogId: "openai:gpt-5.6-luna",
        reasoningPolicy: "action-policy",
      });
      expect(config.serviceTier).toBe("flex");
      expect(config.minPlayers).toBe(6);
      expect(config.maxPlayers).toBe(6);
    });

    test("rejects player counts outside the six-to-twelve integer boundary", async () => {
      for (const playerCount of [5, 6.5, 13]) {
        const res = await app.request(
          "/api/games",
          json({
            playerCount,
            modelSelection: { catalogId: "openai:gpt-5.6-luna" },
          }, adminToken),
        );

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: "playerCount must be an integer between 6 and 12",
        });
      }
    });

    test("rejects invalid custom round limits before creating a game", async () => {
      for (const maxRounds of [
        null, false, "7", "auto ", 0, 17, 30, 5.5, -1, {}, [], Number.MAX_SAFE_INTEGER,
      ]) {
        const res = await app.request(
          "/api/games",
          json({ playerCount: 6, maxRounds }, adminToken),
        );
        expect(res.status, JSON.stringify(maxRounds)).toBe(400);
        expect(await res.json()).toEqual({
          error: `maxRounds must be "auto" or an integer between ${MIN_NEW_GAME_ROUNDS} and ${MAX_NEW_GAME_ROUNDS}`,
        });
      }

      const nonFinite = await app.request("/api/games", {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: '{"playerCount":6,"maxRounds":1e999}',
      });
      expect(nonFinite.status).toBe(400);
      expect(await db.select({ id: schema.games.id }).from(schema.games)).toHaveLength(0);
    });

    test("accepts the custom round-limit boundaries", async () => {
      for (const maxRounds of [MIN_NEW_GAME_ROUNDS, MAX_NEW_GAME_ROUNDS]) {
        const res = await app.request(
          "/api/games",
          json({ playerCount: 6, maxRounds }, adminToken),
        );
        expect(res.status).toBe(201);
        const { id } = (await res.json()) as { id: string };
        const [game] = await db.select({ config: schema.games.config }).from(schema.games).where(eq(schema.games.id, id));
        expect(JSON.parse(game!.config).maxRounds).toBe(maxRounds);
      }
    });

    test("defaults omitted playerCount to twelve seats with a six-player minimum", async () => {
      const res = await app.request(
        "/api/games",
        json({
          modelSelection: { catalogId: "openai:gpt-5.6-luna" },
        }, adminToken),
      );

      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: string };
      const game = (await db.select().from(schema.games).where(eq(schema.games.id, body.id)))[0]!;
      const config = JSON.parse(game.config);
      expect(game.minPlayers).toBe(6);
      expect(game.maxPlayers).toBe(12);
      expect(config.minPlayers).toBe(6);
      expect(config.maxPlayers).toBe(12);
    });

    test("rejects tier-only and flat model aliases", async () => {
      const tierOnly = await app.request(
        "/api/games",
        json({ playerCount: 6, modelTier: "budget" }, adminToken),
      );
      expect(tierOnly.status).toBe(400);
      expect(await tierOnly.json()).toEqual({ error: "Invalid model selection" });

      const flatAlias = await app.request(
        "/api/games",
        json({ playerCount: 6, modelCatalogId: "openai:gpt-5.6-luna" }, adminToken),
      );
      expect(flatAlias.status).toBe(400);
      expect(await flatAlias.json()).toEqual({ error: "Invalid model selection" });
    });

    test("accepts native xAI model selection", async () => {
      const res = await app.request(
        "/api/games",
        json(
          {
            playerCount: 6,
            modelSelection: {
              catalogId: "xai:grok-4.3",
              reasoningPolicy: "high",
            },
            maxRounds: 10,
            visibility: "public",
          },
          adminToken,
        ),
      );

      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: string };
      const game = (await db
        .select()
        .from(schema.games)
        .where(eq(schema.games.id, body.id)))[0]!;
      const config = JSON.parse(game.config);
      expect(config.modelRouting.defaultManifest[0]).toEqual({
        catalogId: "xai:grok-4.3",
        reasoningPolicy: "high",
      });
      expect(config.serviceTier).toBe("flex");
    });

    test("accepts GPT-5.6 Luna for an operator-created public game", async () => {
      const res = await app.request(
        "/api/games",
        json(
          {
            playerCount: 6,
            modelSelection: { catalogId: "openai:gpt-5.6-luna" },
            visibility: "public",
          },
          adminToken,
        ),
      );

      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: string };
      const game = (await db.select().from(schema.games).where(eq(schema.games.id, body.id)))[0]!;
      expect(JSON.parse(game.config).modelRouting.defaultManifest[0]).toEqual({
        catalogId: "openai:gpt-5.6-luna",
        reasoningPolicy: "medium",
      });
    });

    test("persists explicit auto opt-out only for hosted OpenAI", async () => {
      const res = await app.request(
        "/api/games",
        json({
          playerCount: 6,
          modelSelection: { catalogId: "openai:gpt-5.6-luna" },
          serviceTier: "auto",
        }, adminToken),
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: string };
      const game = (await db.select().from(schema.games).where(eq(schema.games.id, body.id)))[0]!;
      expect(JSON.parse(game.config).serviceTier).toBe("auto");
    });

    test("retains the OpenAI tier when OpenAI is a fallback entry", async () => {
      const res = await app.request(
        "/api/games",
        json({
          playerCount: 6,
          providerManifest: [
            { catalogId: "xai:grok-4.5", reasoningPolicy: "medium" },
            {
              catalogId: "openai:gpt-5.6-luna",
              reasoningPolicy: "action-policy",
              maxCallsPerGame: 12,
            },
          ],
          serviceTier: "auto",
        }, adminToken),
      );
      expect(res.status).toBe(201);
      const body = await res.json() as { id: string };
      const game = (await db.select().from(schema.games)
        .where(eq(schema.games.id, body.id)))[0]!;
      expect(JSON.parse(game.config).serviceTier).toBe("auto");
    });

    test("rejects invalid reasoning policy", async () => {
      const res = await app.request(
        "/api/games",
        json(
          {
            playerCount: 6,
            modelSelection: {
              catalogId: "xai:grok-4.3",
              reasoningPolicy: "none",
            },
          },
          adminToken,
        ),
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Invalid model selection" });
    });

    test("persists a valid standard-tier opt-out and rejects invalid service tiers", async () => {
      const accepted = await app.request(
        "/api/games",
        json({
          playerCount: 6,
          modelSelection: { catalogId: "openai:gpt-5.6-luna" },
          serviceTier: "auto",
        }, adminToken),
      );
      expect(accepted.status).toBe(201);
      const acceptedBody = (await accepted.json()) as { id: string };
      const game = (await db
        .select()
        .from(schema.games)
        .where(eq(schema.games.id, acceptedBody.id)))[0]!;
      expect(JSON.parse(game.config).serviceTier).toBe("auto");

      const rejected = await app.request(
        "/api/games",
        json({
          playerCount: 6,
          modelSelection: { catalogId: "openai:gpt-5.6-luna" },
          serviceTier: "priority",
        }, adminToken),
      );
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toEqual({ error: "Invalid service tier" });
    });

    test("permits experimental q-naifu-a3b for admins without a paid qualification gate", async () => {
      const res = await app.request(
        "/api/games",
        json(
          {
            playerCount: 6,
            modelSelection: { catalogId: "katana:q-naifu-a3b" },
          },
          adminToken,
        ),
      );

      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ id: expect.any(String), slug: expect.any(String) });
    });

    test("accepts dynamic LM Studio model catalog selections", async () => {
      const res = await app.request(
        "/api/games",
        json(
          {
            playerCount: 6,
            modelSelection: {
              catalogId: "lm-studio:google/gemma-4-26b-a4b-qat",
            },
          },
          adminToken,
        ),
      );

      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: string };
      const game = (await db
        .select()
        .from(schema.games)
        .where(eq(schema.games.id, body.id)))[0]!;
      const config = JSON.parse(game.config);
      expect(config.modelRouting.defaultManifest[0]).toEqual({
        catalogId: "lm-studio:google/gemma-4-26b-a4b-qat",
        reasoningPolicy: "action-policy",
      });
    });

    test("creates game with auto maxRounds", async () => {
      const res = await app.request(
        "/api/games",
        json({
          playerCount: 8,
          modelSelection: { catalogId: "openai:gpt-5.6-luna" },
          maxRounds: "auto",
        }, adminToken),
      );

      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: string };
      expect(body.id).toBeTruthy();

      // Verify the config was stored
      const game = (await db
        .select()
        .from(schema.games))[0]!;
      const config = JSON.parse(game.config);
      expect(config.maxRounds).toBeGreaterThanOrEqual(10);
      expect(config.empowerRevoteVersion).toBe(2);
    expect(config.decisionContractVersion).toBe(3);
      expect(config.gameSchemaVersion).toBe(3);
      expect(config.formatManifest).toEqual([
        "save_or_eliminate",
        "vote_bomb",
        "safety_bounce",
        "majority_elimination",
        "even_votes",
        "restricted_history",
        "two_names",
      ]);
    });

    test("freezes and exposes an explicit format manifest", async () => {
      const res = await app.request(
        "/api/games",
        json({
          playerCount: 6,
          modelSelection: { catalogId: "openai:gpt-5.6-luna" },
          formatManifest: ["vote_bomb", "majority_elimination"],
        }, adminToken),
      );

      expect(res.status).toBe(201);
      const created = (await res.json()) as { id: string };
      const detailRes = await app.request(`/api/games/${created.id}`);
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as { formatManifest: string[]; empowerRevoteVersion: number };
      expect(detail.formatManifest).toEqual(["vote_bomb", "majority_elimination"]);
      expect(detail.empowerRevoteVersion).toBe(2);

      const listRes = await app.request("/api/games");
      const listed = (await listRes.json()) as Array<{ id: string; formatManifest: string[]; empowerRevoteVersion: number }>;
      expect(listed.find((item) => item.id === created.id)?.formatManifest)
        .toEqual(["vote_bomb", "majority_elimination"]);

      const game = (await db.select().from(schema.games).where(eq(schema.games.id, created.id)))[0]!;
      expect(JSON.parse(game.config).formatManifest).toEqual(["vote_bomb", "majority_elimination"]);
    });

    test("exposes the original trio for legacy stored configs without a manifest", async () => {
      const res = await app.request(
        "/api/games",
        json({
          playerCount: 6,
          modelSelection: { catalogId: "openai:gpt-5.6-luna" },
        }, adminToken),
      );
      expect(res.status).toBe(201);
      const created = (await res.json()) as { id: string };
      const game = (await db.select().from(schema.games).where(eq(schema.games.id, created.id)))[0]!;
      const legacyConfig = JSON.parse(game.config);
      delete legacyConfig.formatManifest;
      delete legacyConfig.empowerRevoteVersion;
      await db.update(schema.games)
        .set({ config: JSON.stringify(legacyConfig) })
        .where(eq(schema.games.id, created.id));

      const detailRes = await app.request(`/api/games/${created.id}`);
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as { formatManifest: string[]; empowerRevoteVersion: number };
      expect(detail.empowerRevoteVersion).toBe(1);
      expect(detail.formatManifest).toEqual([
        "save_or_eliminate",
        "vote_bomb",
        "safety_bounce",
      ]);

      const listRes = await app.request("/api/games");
      const listed = (await listRes.json()) as Array<{ id: string; formatManifest: string[]; empowerRevoteVersion: number }>;
      expect(listed.find((item) => item.id === created.id)?.empowerRevoteVersion).toBe(1);
      expect(listed.find((item) => item.id === created.id)?.formatManifest).toEqual([
        "save_or_eliminate",
        "vote_bomb",
        "safety_bounce",
      ]);
    });

    test.each([
      { manifest: [], label: "empty" },
      { manifest: ["vote_bomb", "vote_bomb"], label: "duplicate" },
      { manifest: ["unknown_format"], label: "unregistered" },
    ])("rejects $label format manifests", async ({ manifest }) => {
      const res = await app.request(
        "/api/games",
        json({
          playerCount: 6,
          modelSelection: { catalogId: "openai:gpt-5.6-luna" },
          formatManifest: manifest,
        }, adminToken),
      );
      expect(res.status).toBe(400);
      expect((await res.json()) as { error: string }).toHaveProperty("error");
    });

    test("returns 400 for invalid JSON", async () => {
      const res = await app.request("/api/games", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: "not json",
      });

      expect(res.status).toBe(400);
    });

    test("game defaults to waiting status", async () => {
      const { id } = await createTestGame(app, adminToken);
      const game = (await db
        .select()
        .from(schema.games))
        .find((g) => g.id === id)!;
      expect(game.status).toBe("waiting");
    });

    test("game slugs are unique", async () => {
      const g1 = await createTestGame(app, adminToken);
      const g2 = await createTestGame(app, adminToken);
      expect(g1.slug).toBeTruthy();
      expect(g2.slug).toBeTruthy();
      expect(g1.slug).not.toBe(g2.slug);
    });

    test("game records createdById from admin user", async () => {
      const { id } = await createTestGame(app, adminToken);
      const game = (await db
        .select()
        .from(schema.games))
        .find((g) => g.id === id)!;
      expect(game.createdById).toBe(ADMIN_USER_ID);
    });
  });

  // =========================================================================
  // GET /api/games
  // =========================================================================

  describe("GET /api/games", () => {
    test("returns empty array when no games exist", async () => {
      const res = await app.request("/api/games");
      expect(res.status).toBe(200);
      const body = (await res.json()) as unknown[];
      expect(body).toEqual([]);
    });

    test("lists all games", async () => {
      await createTestGame(app, adminToken);
      await createTestGame(app, adminToken);

      const res = await app.request("/api/games");
      const body = (await res.json()) as unknown[];
      expect(body).toHaveLength(2);
    });

    test("omits a game with a corrupt stored format manifest", async () => {
      const valid = await createTestGame(app, adminToken);
      const corrupt = await createTestGame(app, adminToken);
      const corruptGame = (await db
        .select()
        .from(schema.games)
        .where(eq(schema.games.id, corrupt.id)))[0]!;
      const corruptConfig = JSON.parse(corruptGame.config);
      corruptConfig.formatManifest = ["unknown_format"];
      await db.update(schema.games)
        .set({ config: JSON.stringify(corruptConfig) })
        .where(eq(schema.games.id, corrupt.id));

      const res = await app.request("/api/games");
      expect(res.status).toBe(200);
      const body = (await res.json()) as Array<{ id: string }>;
      expect(body.map((game) => game.id)).toEqual([valid.id]);
    });

    test("returns sanitized model labels instead of raw model selections", async () => {
      await createTestGame(app, adminToken, {
        modelSelection: {
          catalogId: "xai:grok-4.3",
          reasoningPolicy: "medium",
        },
      });

      const res = await app.request("/api/games");
      const body = (await res.json()) as Array<Record<string, unknown>>;
      expect(body[0]!.modelLabel).toBe("xAI Grok 4.3 · Medium");
      expect(body[0]).not.toHaveProperty("modelSelection");
    });

    test("returns the persisted season identity without a synthetic game number", async () => {
      const seasonId = randomUUID();
      await db.insert(schema.seasons).values({
        id: seasonId,
        slug: "season-zero",
        name: "Season 0",
      });
      const { id, slug } = await createTestGame(app, adminToken);
      await db.update(schema.games).set({ seasonId }).where(eq(schema.games.id, id));

      const res = await app.request("/api/games");
      const body = (await res.json()) as Array<Record<string, unknown>>;

      expect(body[0]).toMatchObject({
        id,
        slug,
        seasonId,
        season: { id: seasonId, slug: "season-zero", name: "Season 0" },
      });
      expect(body[0]).not.toHaveProperty("gameNumber");
    });

    test("filters by status", async () => {
      const { id: g1 } = await createTestGame(app, adminToken);
      await createTestGame(app, adminToken);

      // Manually set one to completed
      const { eq } = await import("drizzle-orm");
      await db.update(schema.games)
        .set({ status: "completed", endedAt: new Date().toISOString() })
        .where(eq(schema.games.id, g1));

      const res = await app.request("/api/games?status=waiting");
      const body = (await res.json()) as Array<{ status: string }>;
      expect(body).toHaveLength(1);
      expect(body[0]!.status).toBe("waiting");
    });

    test("filters by multiple statuses", async () => {
      const { id: g1 } = await createTestGame(app, adminToken);
      const { id: g2 } = await createTestGame(app, adminToken);
      await createTestGame(app, adminToken);

      const { eq } = await import("drizzle-orm");
      await db.update(schema.games)
        .set({ status: "completed" })
        .where(eq(schema.games.id, g1));
      await db.update(schema.games)
        .set({ status: "in_progress" })
        .where(eq(schema.games.id, g2));

      const res = await app.request("/api/games?status=completed,in_progress");
      const body = (await res.json()) as unknown[];
      expect(body).toHaveLength(2);
    });

    test("game summaries keep configured seat count while reporting joined players separately", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken);
      await joinTestPlayer(db, app, id, "Atlas", userToken);
      await joinTestPlayer(db, app, id, "Vera", userToken);

      const res = await app.request("/api/games");
      const body = (await res.json()) as Array<{ playerCount: number; alivePlayers: number }>;
      expect(body[0]!.playerCount).toBe(6);
      expect(body[0]!.alivePlayers).toBe(2);
    });

    test("summaries use durable projection for live round, phase, and alive/out counts", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);
      await markGameInProgress(db, id);
      const ownerEpoch = await insertOwner(db, id);
      const events = advanceToRoundTwo(withPrivateDecisionSentinel(
        createResolvedRoundCanonicalEventFixture(id),
      ));
      await appendGameEvents(db, { gameId: id, ownerEpoch, events });
      await refreshGameWatchStateSummary(db, id, "test");

      const res = await app.request("/api/games?status=in_progress");
      expect(res.status).toBe(200);
      const body = (await res.json()) as Array<{
        id: string;
        currentRound: number;
        currentPhase: string;
        alivePlayers: number;
        eliminatedPlayers: number;
        watchStateSummaryStatus: string;
        watchState: { source: string; eventCursor: { sequence: number } };
      }>;

      expect(body).toHaveLength(1);
      expect(body[0]).toMatchObject({
        id,
        currentRound: 2,
        currentPhase: "LOBBY",
        alivePlayers: 3,
        eliminatedPlayers: 1,
        watchStateSummaryStatus: "current",
        watchState: {
          source: "durable_projection",
          eventCursor: { sequence: events.length },
        },
      });
    });

    test("summaries do not replay event logs while detail still validates them", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);
      await markGameInProgress(db, id);
      const ownerEpoch = await insertOwner(db, id);
      const events = advanceToRoundTwo(createResolvedRoundCanonicalEventFixture(id));
      await appendGameEvents(db, { gameId: id, ownerEpoch, events });
      await refreshGameWatchStateSummary(db, id, "test");
      await db.update(schema.gameEvents)
        .set({ eventHash: "sha256:not-the-real-event-hash" })
        .where(and(
          eq(schema.gameEvents.gameId, id),
          eq(schema.gameEvents.sequence, 2),
        ));

      const listRes = await app.request("/api/games?status=in_progress");
      const list = (await listRes.json()) as Array<{
        currentRound: number;
        currentPhase: string;
        watchStateSummaryStatus: string;
        watchState: { source: string; eventCursor: { sequence: number } };
      }>;
      const detailRes = await app.request(`/api/games/${id}`);
      const detail = (await detailRes.json()) as {
        watchState: {
          source: string;
          eventCursor: { sequence: number };
          projection: { eventLogStatus: string; firstInvalidSequence: number };
        };
      };

      expect(list[0]).toMatchObject({
        currentRound: 2,
        currentPhase: "LOBBY",
        watchStateSummaryStatus: "current",
        watchState: {
          source: "durable_projection",
          eventCursor: { sequence: events.length },
        },
      });
      expect(detail.watchState).toMatchObject({
        source: "degraded",
        eventCursor: { sequence: 1 },
        projection: {
          eventLogStatus: "invalid",
          firstInvalidSequence: 2,
        },
      });
    });

    test("missing summaries use a safe list fallback instead of replaying events", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);
      await markGameInProgress(db, id);
      const ownerEpoch = await insertOwner(db, id);
      const events = advanceToRoundTwo(createResolvedRoundCanonicalEventFixture(id));
      await appendGameEvents(db, { gameId: id, ownerEpoch, events });
      await db.delete(schema.gameWatchStateSummaries)
        .where(eq(schema.gameWatchStateSummaries.gameId, id));

      const res = await app.request("/api/games?status=in_progress");
      const body = (await res.json()) as Array<{
        currentRound: number;
        currentPhase: string;
        watchStateSummaryStatus: string;
        watchState: { source: string; projection: { availability: string } };
      }>;

      expect(body[0]).toMatchObject({
        currentRound: 0,
        currentPhase: "INIT",
        watchStateSummaryStatus: "missing",
        watchState: {
          source: "pre_kernel_empty",
          projection: { availability: "unavailable" },
        },
      });
    });

    test("keeps pending and repair-required settlements publicly suspended and non-final", async () => {
      const pending = await createTestGame(app, adminToken);
      const repair = await createTestGame(app, adminToken);
      const legacy = await createTestGame(app, adminToken);

      for (const fixture of [pending, repair, legacy]) {
        await db.update(schema.games).set({
          status: "suspended",
          config: JSON.stringify({
            errorInfo: "private runner failure detail",
            modelSelection: {
              catalogId: "openai:gpt-5.6-luna",
              reasoningPolicy: "action-policy",
            },
          }),
        }).where(eq(schema.games.id, fixture.id));
      }
      for (const [fixture, state] of [
        [pending, "pending"],
        [repair, "repair_required"],
      ] as const) {
        const events = createCanonicalEventFixture(fixture.id);
        const finalEvent = events.at(-1)!;
        const ownerEpoch = await insertOwner(db, fixture.id, {
          status: "expired",
          lastPersistedEventSequence: finalEvent.sequence,
        });
        await insertCanonicalEventRows(db, fixture.id, ownerEpoch, events);
        await db.insert(schema.gameCompletionSettlements).values({
          id: randomUUID(),
          gameId: fixture.id,
          ownerEpoch,
          finalEventSequence: finalEvent.sequence,
          finalEventHash: hashCanonicalEvent(finalEvent),
          payload: {},
          payloadHash: `sha256:${"b".repeat(64)}`,
          state,
          ...(state === "repair_required" && {
            lastSafeFailureCode: "completion_boundary_conflict",
          }),
        });
      }

      const listResponse = await app.request("/api/games?status=suspended");
      const listed = (await listResponse.json()) as Array<Record<string, unknown>>;
      const byId = new Map(listed.map((game) => [game.id, game]));
      expect(byId.get(pending.id)).toMatchObject({
        status: "suspended",
        errorInfo: "Finalizing results.",
      });
      expect(byId.get(repair.id)).toMatchObject({
        status: "suspended",
        errorInfo: "Results under review.",
      });
      expect(byId.get(legacy.id)).toMatchObject({
        status: "suspended",
        errorInfo: "Execution is paused. Committed play remains available.",
      });
      expect(byId.get(pending.id)).not.toHaveProperty("winner");
      expect(byId.get(repair.id)).not.toHaveProperty("winner");
      expect(byId.get(legacy.id)).not.toHaveProperty("winner");

      for (const [fixture, errorInfo] of [
        [pending, "Finalizing results."],
        [repair, "Results under review."],
        [legacy, "Execution is paused. Committed play remains available."],
      ] as const) {
        const response = await app.request(`/api/games/${fixture.id}`);
        const detail = (await response.json()) as Record<string, unknown>;
        expect(detail).toMatchObject({ status: "suspended", errorInfo });
        expect(detail).not.toHaveProperty("winner");
        expect(JSON.stringify(detail)).not.toContain("private runner failure detail");
        expect(JSON.stringify(detail)).not.toContain("payloadHash");
      }
    });
  });

  // =========================================================================
  // GET /api/games/:id
  // =========================================================================

  describe("GET /api/games/:id", () => {
    test("returns game details with players", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken, {
        playerCount: 6,
        modelSelection: {
          catalogId: "xai:grok-4.3",
          reasoningPolicy: "low",
        },
      });
      await joinTestPlayer(db, app, id, "Atlas", userToken, "Strategic calculator");
      await joinTestPlayer(db, app, id, "Vera", userToken, "Master manipulator");

      const res = await app.request(`/api/games/${id}`);
      expect(res.status).toBe(200);

      const body = (await res.json()) as {
        id: string;
        status: string;
        gameKernel: string;
        gameKernelSource: string;
        gameKernelDiagnostics: unknown[];
        playerCount: number;
        players: Array<{ name: string; persona: string }>;
        modelLabel: string;
      };
      expect(body.id).toBe(id);
      expect(body.status).toBe("waiting");
      expect(body.gameKernel).toBe("format");
      expect(body.gameKernelSource).toBe("stored");
      expect(body.gameKernelDiagnostics).toEqual([]);
      expect(body.players).toHaveLength(2);
      expect(body.playerCount).toBe(6);
      expect(body.players[0]!.name).toBe("Atlas Player");
      expect(body.modelLabel).toBe("xAI Grok 4.3 · Low");
      expect(body).not.toHaveProperty("modelSelection");
    });

    test("returns 404 for non-existent game", async () => {
      const res = await app.request(`/api/games/${randomUUID()}`);
      expect(res.status).toBe(404);
    });

    test("returns public durable watch state for in-progress games without auth", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);
      await markGameInProgress(db, id);
      const ownerEpoch = await insertOwner(db, id);
      const events = advanceToRoundTwo(createResolvedRoundCanonicalEventFixture(id));
      await appendGameEvents(db, { gameId: id, ownerEpoch, events });

      const res = await app.request(`/api/games/${id}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        currentRound: number;
        currentPhase: string;
        players: Array<{ id: string; status: string; currentAgent: unknown }>;
        watchState: {
          schemaVersion: number;
          source: string;
          currentRound: number;
          currentPhase: string;
          counts: { alivePlayers: number; eliminatedPlayers: number };
        };
      };

      expect(body.currentRound).toBe(2);
      expect(body.currentPhase).toBe("LOBBY");
      expect(body.players.filter((player) => player.status === "eliminated")).toHaveLength(1);
      expect(body.watchState).toMatchObject({
        schemaVersion: 6,
        source: "durable_projection",
        currentRound: 2,
        currentPhase: "LOBBY",
        counts: { alivePlayers: 3, eliminatedPlayers: 1 },
      });
      expect(body.players.every((player) => player.currentAgent === null)).toBe(true);
      const serialized = JSON.stringify(body);
      for (const forbidden of [
        "\"agentProfileId\"",
        "\"agentRevisionId\"",
        "\"ownerId\"",
        "\"userId\"",
        "\"walletAddress\"",
        "\"personality\"",
        "\"strategyStyle\"",
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
      expect(serialized).not.toContain(PRIVATE_DECISION_SENTINEL);
      expect(serialized).not.toContain("sourcePointers");
    });

    test("returns schema v3 replay frames with the same public current-agent projection", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);
      const ownerEpoch = await insertOwner(db, id);
      await appendGameEvents(db, {
        gameId: id,
        ownerEpoch,
        events: createResolvedRoundCanonicalEventFixture(id),
      });
      await markGameCompleted(db, id);

      const res = await app.request(`/api/games/${id}/replay-watch-frames`);
      expect(res.status).toBe(200);
      const frames = (await res.json()) as Array<{
        schemaVersion: number;
        players: Array<{ currentAgent: unknown }>;
      }>;

      expect(frames.length).toBeGreaterThan(0);
      expect(frames.every((frame) => frame.schemaVersion === 3)).toBe(true);
      expect(frames.every((frame) => (
        frame.players.every((player) => player.currentAgent === null)
      ))).toBe(true);
    });

    test("serves trusted in-progress replay catch-up frames after a canonical sequence", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);
      await markGameInProgress(db, id);
      const ownerEpoch = await insertOwner(db, id);
      const events = createResolvedRoundCanonicalEventFixture(id);
      await appendGameEvents(db, { gameId: id, ownerEpoch, events });

      const allResponse = await app.request(`/api/games/${id}/replay-watch-frames`);
      expect(allResponse.status).toBe(200);
      const allFrames = (await allResponse.json()) as Array<{ sequence: number; schemaVersion: number }>;
      const cursor = allFrames[2]!.sequence;

      const catchUpResponse = await app.request(
        `/api/games/${id}/replay-watch-frames?afterSequence=${cursor}`,
      );
      expect(catchUpResponse.status).toBe(200);
      const catchUpFrames = (await catchUpResponse.json()) as Array<{ sequence: number; schemaVersion: number }>;
      expect(catchUpFrames).toEqual(allFrames.filter((frame) => frame.sequence > cursor));
      expect(catchUpFrames.every((frame) => frame.schemaVersion === 3)).toBe(true);

      const invalidCursor = await app.request(`/api/games/${id}/replay-watch-frames?afterSequence=-1`);
      expect(invalidCursor.status).toBe(400);

      const presentationResponse = await app.request(
        `/api/games/${id}/replay-watch-frames?presentationOnly=true`,
      );
      expect(presentationResponse.status).toBe(200);
      const presentationFrames = await presentationResponse.json() as Array<{
        sequence: number;
        viewerDecisionEvent?: unknown;
      }>;
      expect(
        presentationFrames.every(
          (frame, index, frames) =>
            Boolean(frame.viewerDecisionEvent) || index === frames.length - 1,
        ),
      ).toBe(true);
      expect(presentationFrames.at(-1)?.sequence).toBe(allFrames.at(-1)?.sequence);

      const invalidPresentationOnly = await app.request(
        `/api/games/${id}/replay-watch-frames?presentationOnly=maybe`,
      );
      expect(invalidPresentationOnly.status).toBe(400);
    });

    test("labels terminal rows without canonical history as unavailable results", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);
      await insertResult(db, id, { winnerId: "mira", roundsPlayed: 4 });
      await markGameCompleted(db, id);

      const res = await app.request(`/api/games/${id}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        currentRound: number;
        currentPhase: string;
        winner?: string;
        players: Array<{ id: string; status: string }>;
        watchState: {
          source: string;
          projection: { availability: string; eventLogStatus: string };
          final: { winner?: { name: string; source: string } };
        };
      };

      expect(body).toMatchObject({
        currentRound: 4,
        currentPhase: "END",
        watchState: {
          source: "best_available_terminal_result",
          projection: { availability: "unavailable", eventLogStatus: "empty" },
          retrospective: { status: "unavailable", outcome: null },
        },
      });
      expect(body.winner).toBeUndefined();
      expect(body.watchState.final.winner).toBeUndefined();
      expect(body.players.find((player) => player.id === "mira")?.status).toBe("alive");
      expect(body.players.filter((player) => player.id !== "mira").map((player) => player.status)).toEqual([
        "unknown",
        "unknown",
        "unknown",
      ]);
    });

    test("returns degraded watch state for invalid durable logs without trusting invalid suffix", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);
      await markGameInProgress(db, id);
      const ownerEpoch = await insertOwner(db, id, { lastPersistedEventSequence: 3 });
      const events = createCanonicalEventFixture(id).slice(0, 3);
      await insertCanonicalEventRows(db, id, ownerEpoch, events, {
        eventHash: (event) => event.sequence === 2
          ? "sha256:not-the-real-event-hash"
          : hashCanonicalEvent(event),
      });

      const res = await app.request(`/api/games/${id}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        currentRound: number;
        currentPhase: string;
        watchState: {
          source: string;
          eventCursor: { sequence: number };
          projection: {
            availability: string;
            eventLogStatus: string;
            validPrefixLength: number;
            firstInvalidSequence: number;
          };
        };
      };

      expect(body.currentRound).toBe(0);
      expect(body.currentPhase).toBe("INIT");
      expect(body.watchState).toMatchObject({
        source: "degraded",
        eventCursor: { sequence: 1 },
        projection: {
          availability: "degraded",
          eventLogStatus: "invalid",
          validPrefixLength: 1,
          firstInvalidSequence: 2,
        },
      });
    });
  });

  // =========================================================================
  // GET /api/games/:id/results
  // =========================================================================

  describe("GET /api/games/:id/results", () => {
    test("returns public completed results from durable canonical events", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);
      const ownerEpoch = await insertOwner(db, id);
      const events = withRetrospective(withJuryWinner(withPrivateDecisionSentinel(
        createResolvedRoundCanonicalEventFixture(id),
      ), "mira"));
      await appendGameEvents(db, { gameId: id, ownerEpoch, events });
      await insertResult(db, id, { winnerId: "mira", roundsPlayed: 1 });
      await markGameCompleted(db, id);

      const res = await app.request(`/api/games/${id}/results`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ok: true;
        schemaVersion: number;
        game: {
          gameKernel: string;
          gameKernelSource: string;
          gameKernelDiagnostics: unknown[];
        };
        results: {
          source: string;
          summary: { winner: { id: string; name: string } | null; roundsPlayed: number };
          rounds: Array<{
            canonicalFacts: {
              roundFacts: {
                standardVote: { ledger: unknown[] };
                council?: { ledger: unknown[]; eliminated: { id: string } | null };
              };
            };
            formatRecap?: unknown;
          }>;
          eliminationOrder: Array<{ player: { id: string }; source: string }>;
        };
      };

      expect(body.ok).toBe(true);
      expect(body.schemaVersion).toBe(3);
      expect(body.game).toMatchObject({
        gameKernel: "format",
        gameKernelSource: "stored",
        gameKernelDiagnostics: [
          {
            code: "stored_kernel_event_contradiction",
            storedKernel: "format",
            evidenceKernel: "classic",
          },
        ],
      });
      expect(body.results.source).toBe("durable_canonical_events");
      expect(body.results.summary.winner).toEqual({ id: "mira", name: "Mira" });
      expect(body.results.summary.roundsPlayed).toBe(4);
      expect(body.results.rounds[0]?.canonicalFacts.roundFacts.standardVote.ledger).toHaveLength(4);
      expect(body.results.rounds[0]?.canonicalFacts.roundFacts.council).toBeUndefined();
      expect(body.results.rounds[0]?.formatRecap).toBeUndefined();
      expect(body.results.eliminationOrder[0]?.source).toBe("council");
      expect(JSON.stringify(body)).not.toContain(PRIVATE_DECISION_SENTINEL);
      expect(JSON.stringify(body)).not.toContain("sourcePointers");
    });

    test("requires canonical outcome evidence rather than a terminal row", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);
      await insertResult(db, id, { winnerId: "mira", roundsPlayed: 4 });
      await markGameCompleted(db, id);

      const res = await app.request(`/api/games/${id}/results`);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ status: "unavailable" });
    });

    test("returns compact postgame REST surfaces without raw event payloads", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);
      const ownerEpoch = await insertOwner(db, id);
      const events = createResolvedRoundCanonicalEventFixture(id);
      await appendGameEvents(db, { gameId: id, ownerEpoch, events });
      await insertResult(db, id, { winnerId: "mira", roundsPlayed: 1 });
      await markGameCompleted(db, id);

      const briefRes = await app.request(`/api/games/${id}/postgame/brief`);
      expect(briefRes.status).toBe(200);
      const brief = (await briefRes.json()) as {
        ok: true;
        postgame: {
          schemaVersion: number;
          executiveSummary: unknown[];
          summary: {
            winner: { id: string; name: string } | null;
            highlightedEliminations: unknown[];
          };
          derivedVoteCohorts: unknown[];
          gameMomentum: unknown[];
          roundSummaries: unknown[];
        };
      };
      expect(brief.ok).toBe(true);
      expect(brief.postgame.schemaVersion).toBe(2);
      expect(brief.postgame.executiveSummary.length).toBeLessThanOrEqual(5);
      expect(brief.postgame.summary.winner).toEqual({ id: "mira", name: "Mira" });
      expect(Array.isArray(brief.postgame.summary.highlightedEliminations)).toBe(true);
      expect(Array.isArray(brief.postgame.derivedVoteCohorts)).toBe(true);
      expect(Array.isArray(brief.postgame.gameMomentum)).toBe(true);
      expect(brief.postgame.roundSummaries).toHaveLength(1);
      expect(JSON.stringify(brief)).not.toContain("sourcePointers");
      expect(JSON.stringify(brief)).not.toContain("payloadVersion");

      const invalidDetailRes = await app.request(`/api/games/${id}/postgame/brief?detailLevel=verbose`);
      expect(invalidDetailRes.status).toBe(400);
      const unsupportedDetailRes = await app.request(`/api/games/${id}/postgame/jury?detailLevel=brief`);
      expect(unsupportedDetailRes.status).toBe(400);

      const playerRes = await app.request(`/api/games/${id}/postgame/players/mira/summary`);
      expect(playerRes.status).toBe(200);
      const player = (await playerRes.json()) as { ok: true; player: { won: boolean } };
      expect(player.ok).toBe(true);
      expect(player.player.won).toBe(true);

      const juryRes = await app.request(`/api/games/${id}/postgame/jury`);
      expect(juryRes.status).toBe(200);
      const jury = (await juryRes.json()) as { ok: true; jury: { status: string } };
      expect(jury.jury.status).toBe("unavailable");

      const turningPointsRes = await app.request(`/api/games/${id}/postgame/turning-points`);
      expect(turningPointsRes.status).toBe(200);
      const turningPoints = (await turningPointsRes.json()) as { ok: true; turningPoints: unknown[] };
      expect(turningPoints.ok).toBe(true);
      expect(Array.isArray(turningPoints.turningPoints)).toBe(true);

      const highlightsRes = await app.request(`/api/games/${id}/postgame/highlights`);
      expect(highlightsRes.status).toBe(200);
      const highlights = (await highlightsRes.json()) as {
        ok: true;
        highlights: {
          state: string;
          eligibility: { status: string; reason: string | null };
        };
      };
      expect(highlights.ok).toBe(true);
      expect(highlights.highlights.state).toBe("unsupported_ineligible");
      expect(highlights.highlights.eligibility).toMatchObject({
        status: "unsupported",
        reason: "missing_alliance_receipts",
      });
      expect("diagnostics" in highlights.highlights).toBe(false);
      expect(JSON.stringify(highlights)).not.toContain("rejectedCandidates");
      expect(JSON.stringify(highlights)).not.toContain("sourcePointers");
      expect(JSON.stringify(highlights)).not.toContain("payloadVersion");
    });

    test("rejects non-completed games as non-entry results", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);

      const res = await app.request(`/api/games/${id}/results`);
      expect(res.status).toBe(409);
      const body = (await res.json()) as { status: string; error: string };
      expect(body.status).toBe("not_completed");
      expect(body.error).toContain("canonical outcome");
    });

    test("does not expose cognitive artifact snippets in completed results", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);
      await insertResult(db, id, { winnerId: "mira", roundsPlayed: 4 });
      await markGameCompleted(db, id);
      const owner = await insertOwner(db, id);
      await insertCanonicalEventRows(db, id, owner, createCompletedCanonicalEventFixture(id));
      await db.insert(schema.gameCognitiveArtifacts).values(await storeFields({
        id: randomUUID(),
        gameId: id,
        artifactType: "strategy",
        actorRole: "player",
        actorPlayerId: "mira",
        action: "jury-vote",
        phase: "JURY_VOTE",
        round: 4,
        visibilityStatus: "active",
        payloadByteLength: 200,
        payload: {
          strategyPacketSummary: "Mira framed the final vote around precise social timing.",
          reasoningContext: "private reasoning context",
          storageKey: "private/storage/key",
          rawProviderResponse: "provider payload",
        },
        redactionStatus: "active",
      }, {"payload":"json-gzip"}));

      const res = await app.request(`/api/games/${id}/results`);
      expect(res.status).toBe(200);
      const body = await res.json();
      const json = JSON.stringify(body);

      expect(body).not.toHaveProperty("agentContexts");
      expect(json).not.toContain("Mira framed the final vote around precise social timing.");
      expect(json).not.toContain("reasoningContext");
      expect(json).not.toContain("storageKey");
      expect(json).not.toContain("rawProviderResponse");
    });
  });

  // =========================================================================
  // GET /api/player/games
  // =========================================================================

  describe("GET /api/player/games", () => {
    test("returns only completed game history for the authenticated player", async () => {
      const { id: waitingGameId } = await createTestGame(app, adminToken, { playerCount: 6 });
      await joinTestPlayer(db, app, waitingGameId, "Zara Quinn", userToken);

      const { id: inProgressGameId } = await createTestGame(app, adminToken, { playerCount: 6 });
      await joinTestPlayer(db, app, inProgressGameId, "Kai Rivers", userToken);
      await markGameInProgress(db, inProgressGameId);

      const { id: completedGameId } = await createTestGame(app, adminToken, { playerCount: 6 });
      const { playerId } = await joinTestPlayer(db, app, completedGameId, "Atlas Vale", userToken);
      const state = new GameState([{ id: playerId, name: "Atlas Vale" }, { id: "echo", name: "Echo" },
        { id: "mira", name: "Mira" }, { id: "nyx", name: "Nyx" }], { gameId: completedGameId });
      const owner = await insertOwner(db, completedGameId);
      await insertCanonicalEventRows(db, completedGameId, owner, withRetrospective(withJuryWinner(state.getCanonicalEvents(), playerId)));
      await insertResult(db, completedGameId, { winnerId: playerId, roundsPlayed: 3 });
      await markGameCompleted(db, completedGameId);

      const res = await app.request("/api/player/games", {
        headers: { Authorization: `Bearer ${userToken}` },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as Array<{
        gameId: string;
        agentName: string;
        rounds: number;
        winner: boolean;
      }>;
      expect(body).toHaveLength(1);
      expect(body[0]).toMatchObject({
        gameId: completedGameId,
        agentName: "Atlas Vale",
        gameKind: "influence",
        result: { rounds: 4, outcome: "win" },
      });
    });
  });

  // =========================================================================
  // POST /api/games/:id/join
  // =========================================================================

  describe("POST /api/games/:id/join", () => {
    for (const role of [null, "player", "gamer", "moderator"]) {
      test(`limits ${role ?? "unassigned"} accounts to one agent per game`, async () => {
        if (role) await grantTestOwnerRole(db, role);
        const { id } = await createTestGame(app, adminToken);
        const first = await joinTestPlayer(db, app, id, "First Competitor", userToken);
        const secondAgentId = await createAdditionalTestAgent(db, "Second Competitor");
        const revisionsBefore = await loadPayloads(db.select().from(schema.agentRevisions));

        const rejected = await app.request(`/api/games/${id}/join`, json({
          agentProfileId: secondAgentId,
          roles: ["producer"],
          permissions: ["fill_game"],
        }, userToken));
        expect(rejected.status).toBe(403);
        expect(await rejected.json()).toMatchObject({
          code: "owner_seat_limit",
          error: expect.stringContaining("Only admins, sysops, and producers"),
        });
        expect(await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, id)))
          .toMatchObject([{ id: first.playerId, agentProfileId: first.agentProfileId }]);
        expect(await loadPayloads(db.select().from(schema.agentRevisions))).toEqual(revisionsBefore);

        const replay = await app.request(`/api/games/${id}/join`, json({
          agentProfileId: first.agentProfileId,
        }, userToken));
        expect(replay.status).toBe(200);
        expect(await replay.json()).toEqual({ playerId: first.playerId });
      });
    }

    for (const role of ["admin", "sysop", "producer"]) {
      test(`allows a current ${role} to add multiple owned agents`, async () => {
        await grantTestOwnerRole(db, role);
        const { id } = await createTestGame(app, adminToken);
        const first = await joinTestPlayer(db, app, id, "First Privileged Competitor", userToken);
        const second = await joinTestPlayer(db, app, id, "Second Privileged Competitor", userToken);
        expect(first.playerId).not.toBe(second.playerId);
        expect(await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, id)))
          .toHaveLength(2);

        // Privileged custom-game casting cannot bypass the rated owner rule.
        const rated = await createTestGame(app, adminToken);
        const season = await createSeason(db, { slug: `rated-${role}`, name: "Rated Season" });
        await db.update(schema.games).set({ seasonId: season.id }).where(eq(schema.games.id, rated.id));
        await app.request(`/api/games/${rated.id}/join`, json({ agentProfileId: first.agentProfileId }, userToken));
        const ratedRejection = await app.request(`/api/games/${rated.id}/join`, json({
          agentProfileId: second.agentProfileId,
        }, userToken));
        expect(ratedRejection.status).toBe(409);
        expect(await ratedRejection.json()).toEqual({
          error: "Rated games allow only one owned agent per player account.",
        });
        expect(await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, rated.id)))
          .toHaveLength(1);
      });
    }

    test("revoked producer roles cannot add seats using a stale privileged session", async () => {
      const roleId = await grantTestOwnerRole(db, "producer");
      const staleToken = await createSessionToken(REGULAR_USER_ID, { roles: ["producer"] });
      const { id } = await createTestGame(app, adminToken);
      const first = await joinTestPlayer(db, app, id, "Original Producer Competitor", staleToken);
      await db.delete(schema.userRoles).where(eq(schema.userRoles.roleId, roleId));
      const secondAgentId = await createAdditionalTestAgent(db, "Revoked Producer Competitor");

      const rejected = await app.request(`/api/games/${id}/join`, json({ agentProfileId: secondAgentId }, staleToken));
      expect(rejected.status).toBe(403);
      expect(await rejected.json()).toMatchObject({ code: "owner_seat_limit" });
      const replay = await app.request(`/api/games/${id}/join`, json({ agentProfileId: first.agentProfileId }, staleToken));
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ playerId: first.playerId });
      expect(await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, id))).toHaveLength(1);
    });

    test("serializes different-agent joins so an ordinary account receives only one seat", async () => {
      const { id } = await createTestGame(app, adminToken);
      const agents = [
        await createAdditionalTestAgent(db, "Concurrent First Competitor"),
        await createAdditionalTestAgent(db, "Concurrent Second Competitor"),
      ];
      const responses = await Promise.all(agents.map(agentProfileId =>
        app.request(`/api/games/${id}/join`, json({ agentProfileId }, userToken))));
      expect(responses.map(response => response.status).sort()).toEqual([201, 403]);
      expect(await responses.find(response => response.status === 403)!.json())
        .toMatchObject({ code: "owner_seat_limit" });
      expect(await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, id))).toHaveLength(1);
    });

    test("allows an ordinary account to add one agent in each separate game", async () => {
      const firstGame = await createTestGame(app, adminToken);
      const secondGame = await createTestGame(app, adminToken);
      await joinTestPlayer(db, app, firstGame.id, "First Game Competitor", userToken);
      await joinTestPlayer(db, app, secondGame.id, "Second Game Competitor", userToken);
      expect(await db.select().from(schema.gamePlayers)).toHaveLength(2);
    });

    test("adds a player to a waiting game", async () => {
      const { id } = await createTestGame(app, adminToken);
      const joined = await joinTestPlayer(
        db,
        app,
        id,
        "Atlas Player",
        userToken,
        "Strategic calculator",
      );
      expect(joined.playerId).toBeTruthy();

      // Verify in DB
      const players = await db
        .select()
        .from(schema.gamePlayers);
      expect(players).toHaveLength(1);
      expect(players[0]!.agentProfileId).toBe(joined.agentProfileId);
      expect(JSON.parse(players[0]!.persona).name).toBe("Atlas Player");
    });

    test("rejects join for non-existent game", async () => {
      const res = await app.request(
        `/api/games/${randomUUID()}/join`,
        json({ agentProfileId: randomUUID() }, userToken),
      );
      expect(res.status).toBe(404);
    });

    test("rejects join when game is not waiting", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken);

      for (let i = 0; i < 6; i++) {
        await joinTestPlayer(db, app, id, `Player${i}`, userToken);
      }
      await app.request(`/api/games/${id}/start`, authPost(adminToken));

      const res = await app.request(
        `/api/games/${id}/join`,
        json({ agentProfileId: randomUUID() }, userToken),
      );
      expect(res.status).toBe(400);
    });

    test("rejects join when game is full", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });

      for (let i = 0; i < 6; i++) {
        await joinTestPlayer(db, app, id, `Player${i}`, userToken);
      }

      const waitingAgent = await createOwnedAgentProfile(db, { userId: REGULAR_USER_ID }, {
        name: "Full Waitlist Agent",
        personality: "Waits for a seat.",
        strategyStyle: "Join only when capacity is available.",
        personaKey: "honest",
      });
  await acceptTestAgent(db,waitingAgent.profile.id);

      const res = await app.request(
        `/api/games/${id}/join`,
        json({ agentProfileId: waitingAgent.profile.id }, userToken),
      );
      expect(res.status).toBe(400);
    });

    test("requires an owned saved agent profile", async () => {
      const { id } = await createTestGame(app, adminToken);
      const res = await app.request(
        `/api/games/${id}/join`,
        json({ agentName: "Legacy Inline Agent", personality: "No longer accepted" }, userToken),
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "agentProfileId is required" });
    });

    test("rejects an unknown agent profile", async () => {
      const { id } = await createTestGame(app, adminToken);
      const res = await app.request(
        `/api/games/${id}/join`,
        json({ agentProfileId: randomUUID() }, userToken),
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Agent profile not found" });
    });

    test("rejects an agent profile owned by another player", async () => {
      const { id } = await createTestGame(app, adminToken);
      const foreignProfile = await createOwnedAgentProfile(db, { userId: ADMIN_USER_ID }, {
        name: "Admin Agent",
        personality: "Owned by the admin",
      });
  await acceptTestAgent(db,foreignProfile.profile.id);

      const res = await app.request(
        `/api/games/${id}/join`,
        json({ agentProfileId: foreignProfile.profile.id }, userToken),
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Agent profile does not belong to you" });
    });

    test("records userId on game_player", async () => {
      const { id } = await createTestGame(app, adminToken);
      await joinTestPlayer(db, app, id, "Atlas", userToken);

      const players = await db.select().from(schema.gamePlayers);
      expect(players[0]!.userId).toBe(REGULAR_USER_ID);
    });

    test("records joined player model from game model selection", async () => {
      const { id } = await createTestGame(app, adminToken, {
        modelSelection: {
          catalogId: "xai:grok-4.3",
          reasoningPolicy: "medium",
        },
      });

      await joinTestPlayer(db, app, id, "Atlas", userToken);

      const players = await db.select().from(schema.gamePlayers);
      const agentConfig = JSON.parse(players[0]!.agentConfig);
      expect(agentConfig.model).toBeUndefined();
    });
  });

  // =========================================================================
  // DELETE /api/games/:id/seats/:playerId
  // =========================================================================

  describe("DELETE /api/games/:id/seats/:playerId", () => {
    test("lets an admin free owned and House seats in a waiting game", async () => {
      const { id } = await createTestGame(app, adminToken);
      const { agentProfileId, playerId } = await joinTestPlayer(db, app, id, "Waiting Competitor", userToken);
      const filled = await app.request(`/api/games/${id}/fill`, authPost(adminToken));
      expect(filled.status).toBe(200);
      const { players: housePlayers } = await filled.json() as { players: { id: string }[] };
      const path = `/api/games/${id}/seats/${playerId}`;
      const removeAsAdmin = { ...authPost(adminToken), method: "DELETE" };
      const { id: otherId } = await createTestGame(app, adminToken);
      expect((await app.request(`/api/games/${otherId}/seats/${playerId}`, removeAsAdmin)).status).toBe(404);
      expect((await app.request(path, { method: "DELETE" })).status).toBe(401);
      // Ordinary players cannot remove House seats or another player's seat
      expect((await app.request(`/api/games/${id}/seats/${housePlayers[0]!.id}`, { ...authPost(userToken), method: "DELETE" })).status).toBe(403);

      const removed = await app.request(path, removeAsAdmin);
      expect(removed.status).toBe(200);
      expect(await removed.json()).toEqual({ removed: true });
      expect((await app.request(`/api/games/${id}/seats/${housePlayers[0]!.id}`, removeAsAdmin)).status).toBe(200);
      const detail = await app.request(`/api/games/${id}`);
      const lobby = await detail.json() as { status: string; playerCount: number; players: { id: string }[] };
      expect(lobby).toMatchObject({ status: "waiting", playerCount: 6 });
      expect(lobby.players.map(player => player.id).sort()).toEqual(housePlayers.slice(1).map(player => player.id).sort());
      expect((await app.request(path, removeAsAdmin)).status).toBe(404);
      const rejoin = await app.request(`/api/games/${id}/join`, json({ agentProfileId }, userToken));
      expect(rejoin.status).toBe(201);
      const { playerId: rejoinedSeatId } = await rejoin.json() as { playerId: string };
      // Seat owner can leave their own waiting seat
      const selfLeave = await app.request(`/api/games/${id}/seats/${rejoinedSeatId}`, {
        ...authPost(userToken),
        method: "DELETE",
      });
      expect(selfLeave.status).toBe(200);
      expect(await selfLeave.json()).toEqual({ removed: true });
    });

    test("protects the cast once the game has started", async () => {
      const { id } = await createTestGame(app, adminToken);
      const { playerId } = await joinTestPlayer(db, app, id, "Frozen Competitor", userToken);
      await db.update(schema.games).set({ status: "in_progress", startedAt: new Date().toISOString() })
        .where(eq(schema.games.id, id));
      const response = await app.request(`/api/games/${id}/seats/${playerId}`, {
        ...authPost(adminToken), method: "DELETE",
      });
      expect(response.status).toBe(409);
      expect(await db.select({ id: schema.gamePlayers.id }).from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, id)))
        .toEqual([{ id: playerId }]);
    });
  });

  // =========================================================================
  // POST /api/games/:id/fill
  // =========================================================================

  describe("POST /api/games/:id/fill", () => {
    test("returns fill state for refresh without broadcasting operational player frames", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await joinTestPlayer(db, app, id, "Atlas", userToken);

      const published: Array<{ topic: string; data: string }> = [];
      setServer({
        publish(topic: string, data: string) {
          published.push({ topic, data });
        },
      });

      try {
        const res = await app.request(`/api/games/${id}/fill`, authPost(adminToken));
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          filled: number;
          totalPlayers: number;
          players: Array<{ id: string; name: string; archetype: string }>;
        };
        expect(body.filled).toBe(5);
        expect(body.totalPlayers).toBe(6);
        expect(body.players).toHaveLength(5);
        expect(published).toEqual([]);

        const detailRes = await app.request(`/api/games/${id}`);
        const detail = (await detailRes.json()) as { players: unknown[] };
        expect(detail.players).toHaveLength(6);

        const filledPlayers = await db
          .select()
          .from(schema.gamePlayers)
          .where(eq(schema.gamePlayers.gameId, id));
        expect(filledPlayers.map((player) => player.modelPreference))
          .toEqual(Array(6).fill("default"));
        const housePlayers = filledPlayers.filter((player) => player.userId === null);
        expect(housePlayers).toHaveLength(5);
        for (const player of housePlayers) {
          const persona = JSON.parse(player.persona) as { name: string; gender?: string; personaKey: string };
          expect(persona.gender).toBe(getHousePortraitGender(persona.name, persona.personaKey));
          expect(HOUSE_CAST.some(member => member.name === persona.name && member.personality === persona.personaKey)).toBe(true);
        }
        expect(housePlayers.every((player) => {
          const persona = JSON.parse(player.persona) as {
            personalityBlurb?: string;
            strategyHints?: string;
          };
          return Boolean(persona.personalityBlurb && persona.strategyHints);
        })).toBe(true);
      } finally {
        setServer({ publish() {} });
      }
    });

    test("records filled player models from game model selection", async () => {
      const { id } = await createTestGame(app, adminToken, {
        playerCount: 6,
        modelSelection: {
          catalogId: "xai:grok-4.3",
          reasoningPolicy: "low",
        },
      });

      await joinTestPlayer(db, app, id, "Atlas", userToken);

      const res = await app.request(`/api/games/${id}/fill`, authPost(adminToken));
      expect(res.status).toBe(200);

      const players = await db
        .select()
        .from(schema.gamePlayers)
        .where(eq(schema.gamePlayers.gameId, id));
      expect(players.map((player) => player.modelPreference))
        .toEqual(Array(6).fill("default"));
    });
  });

  // =========================================================================
  // POST /api/games/:id/start
  // =========================================================================

  describe("POST /api/games/:id/start", () => {
    test("starts a game with six players", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken);

      for (let i = 0; i < 6; i++) {
        await joinTestPlayer(db, app, id, `Player${i}`, userToken);
      }

      const res = await app.request(`/api/games/${id}/start`, authPost(adminToken));
      expect(res.status).toBe(200);

      const body = (await res.json()) as { status: string; players: number };
      expect(body.status).toBe("in_progress");
      expect(body.players).toBe(6);

      // Verify in DB
      const game = (await db
        .select()
        .from(schema.games))[0]!;
      expect(game.status).toBe("in_progress");
      expect(game.startedAt).toBeTruthy();
    });

    test("denies a manual start at the deployment barrier without replaying it", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken);
      for (let i = 0; i < 6; i++) {
        await joinTestPlayer(db, app, id, `DrainingPlayer${i}`, userToken);
      }
      const acquired = await acquireDeploymentAdmissionLease(db, {
        candidateSha: "2".repeat(40),
        sourceRepository: "0xFlicker/linode-iac",
        workflowRunId: 321,
        workflowRunAttempt: 1,
        actor: "release-operator",
      });
      if (!acquired.ok) throw new Error(acquired.error);
      const admissionAwareApp = new Hono().route("/", createGameRoutes(db));

      const blocked = await admissionAwareApp.request(
        `/api/games/${id}/start`,
        authPost(adminToken),
      );

      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({
        code: "deployment_admission_closed",
        retryable: true,
      });
      expect((await db.select().from(schema.games).where(eq(schema.games.id, id)))[0])
        .toMatchObject({ status: "waiting", startedAt: null });
      expect(await db.select().from(schema.gameRunOwners)
        .where(eq(schema.gameRunOwners.gameId, id))).toHaveLength(0);

      const released = await completeDeploymentAdmissionLease(db, {
        leaseId: acquired.lease.id,
        fencingToken: acquired.lease.fencingToken,
        outcome: "aborted",
        reason: "route admission test complete",
      });
      expect(released.ok).toBeTrue();

      const retried = await admissionAwareApp.request(
        `/api/games/${id}/start`,
        authPost(adminToken),
      );
      expect(retried.status).toBe(200);
    });

    test("returns typed roster-freeze failures to start clients", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken);
      for (let i = 0; i < 6; i++) {
        await joinTestPlayer(db, app, id, `RatedPlayer${i}`, userToken);
      }
      const season = await createSeason(db, {
        slug: `start-contract-${randomUUID()}`,
        name: "Start Contract Season",
        createdById: ADMIN_USER_ID,
      });
      await db.update(schema.seasons).set({ status: "final" })
        .where(eq(schema.seasons.id, season.id));
      await db.update(schema.games).set({ seasonId: season.id })
        .where(eq(schema.games.id, id));

      const res = await app.request(`/api/games/${id}/start`, authPost(adminToken));

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: "invalid_state",
        reason: "season_not_startable",
        retryable: false,
      });
    });

    test("rejects provider startup before claiming the run", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken);

      for (let i = 0; i < 6; i++) {
        await joinTestPlayer(db, app, id, `Player${i}`, userToken);
      }

      const savedEnv = {
        mockRunner: process.env.INFLUENCE_API_TEST_MOCK_RUNNER,
        openaiKey: process.env.OPENAI_API_KEY,
      };
      process.env.INFLUENCE_API_TEST_MOCK_RUNNER = "false";
      delete process.env.OPENAI_API_KEY;
      try {
        const res = await app.request(`/api/games/${id}/start`, authPost(adminToken));
        expect(res.status).toBe(500);
        const body = (await res.json()) as { error: string };
        expect(body.error).toBe("LLM provider not configured");

        const game = (await db
          .select()
          .from(schema.games)
          .where(eq(schema.games.id, id)))[0]!;
        expect(game.status).toBe("waiting");
        expect(game.startedAt).toBeNull();

        const owners = await db
          .select()
          .from(schema.gameRunOwners)
          .where(eq(schema.gameRunOwners.gameId, id));
        expect(owners).toHaveLength(0);
      } finally {
        if (savedEnv.mockRunner === undefined) {
          delete process.env.INFLUENCE_API_TEST_MOCK_RUNNER;
        } else {
          process.env.INFLUENCE_API_TEST_MOCK_RUNNER = savedEnv.mockRunner;
        }
        if (savedEnv.openaiKey === undefined) {
          delete process.env.OPENAI_API_KEY;
        } else {
          process.env.OPENAI_API_KEY = savedEnv.openaiKey;
        }
      }
    });

    test("queues a start command without acquiring a durable owner", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken);
      for (let i = 0; i < 6; i++) {
        await joinTestPlayer(db, app, id, `StartupPlayer${i}`, userToken);
      }
      const requestApp = new Hono().route("/", createGameRoutes(db));

      const requested = await requestApp.request(`/api/games/${id}/start`, authPost(adminToken));

      expect(requested.status).toBe(200);
      expect((await db.select().from(schema.games).where(eq(schema.games.id, id)))[0])
        .toMatchObject({ status: "in_progress", startedAt: expect.any(String) });
      expect(await db.select().from(schema.gameEvents)
        .where(eq(schema.gameEvents.gameId, id))).toHaveLength(0);
      expect(await db.select().from(schema.gameRunOwners)
        .where(eq(schema.gameRunOwners.gameId, id))).toHaveLength(0);
    });

    test("rejects start with five players", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken);
      for (let i = 0; i < 5; i++) {
        await joinTestPlayer(db, app, id, `Player${i}`, userToken);
      }

      const res = await app.request(`/api/games/${id}/start`, authPost(adminToken));
      expect(res.status).toBe(400);

      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("Not enough players. Need at least 6, have 5");
    });

    test("rejects start for non-waiting game", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken);
      for (let i = 0; i < 6; i++) {
        await joinTestPlayer(db, app, id, `Player${i}`, userToken);
      }

      await app.request(`/api/games/${id}/start`, authPost(adminToken));

      const res = await app.request(`/api/games/${id}/start`, authPost(adminToken));
      expect(res.status).toBe(400);
    });

    test("returns 404 for non-existent game", async () => {
      const res = await app.request(`/api/games/${randomUUID()}/start`, authPost(adminToken));
      expect(res.status).toBe(404);
    });
  });

  // =========================================================================
  // POST /api/games/:id/stop
  // =========================================================================

  describe("POST /api/games/:id/stop", () => {
    test("stops a running game", async () => {
      const { id } = await createTestGame(app, adminToken);
      await db.update(schema.games).set({ status: "in_progress" })
        .where(eq(schema.games.id, id));
      await insertOwner(db, id);

      const res = await app.request(`/api/games/${id}/stop`, authPost(adminToken));
      expect(res.status).toBe(200);

      const body = (await res.json()) as { status: string };
      expect(body.status).toBe("cancelled");

      // Verify in DB
      const game = (await db.select().from(schema.games))[0]!;
      expect(game.status).toBe("cancelled");
      expect(game.endedAt).toBeTruthy();
    });

    test("stops a waiting game", async () => {
      const { id } = await createTestGame(app, adminToken);
      const res = await app.request(`/api/games/${id}/stop`, authPost(adminToken));
      expect(res.status).toBe(200);
    });

    test("voids an unrecoverable suspended game and revokes its owner", async () => {
      const { id } = await createTestGame(app, adminToken);
      const ownerEpoch = await insertOwner(db, id);
      await db.update(schema.games)
        .set({ status: "suspended" })
        .where(eq(schema.games.id, id));

      const res = await app.request(`/api/games/${id}/stop`, authPost(adminToken));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "cancelled" });

      const game = (await db.select().from(schema.games).where(eq(schema.games.id, id)))[0]!;
      expect(game.status).toBe("cancelled");
      expect(game.endedAt).toBeTruthy();
      const owner = (await db.select().from(schema.gameRunOwners)
        .where(and(
          eq(schema.gameRunOwners.gameId, id),
          eq(schema.gameRunOwners.ownerEpoch, ownerEpoch),
        )))[0]!;
      expect(owner.status).toBe("revoked");
      expect(owner.revokedAt).toBeTruthy();
      expect(owner.kernelHealth).toBe("suspended");
      expect(owner.failureReason).toBe("admin_void");
    });

    test("rejects stop once a completion result has been sealed", async () => {
      const { id } = await createTestGame(app, adminToken);
      await db.update(schema.games).set({ status: "in_progress" })
        .where(eq(schema.games.id, id));
      const events = createCompletedCanonicalEventFixture(id);
      const ownerEpoch = await insertOwner(db, id, {
        lastPersistedEventSequence: events.length,
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      await insertCanonicalEventRows(db, id, ownerEpoch, events);
      await captureGameCompletionSettlement(db, terminalCaptureInput(id, ownerEpoch, events));
      await prepareCapturedCompletionAfterRunnerExit(db, id, "runner_exit");

      const res = await app.request(`/api/games/${id}/stop`, authPost(adminToken));
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: "A sealed completion cannot be stopped or voided.",
        code: "completion_settlement_sealed",
      });
      expect((await db.select().from(schema.games).where(eq(schema.games.id, id)))[0]?.status)
        .toBe("suspended");
    });

    test("serializes stop against the one-way completion capture boundary", async () => {
      const { id } = await createTestGame(app, adminToken);
      await db.update(schema.games).set({ status: "in_progress" })
        .where(eq(schema.games.id, id));
      const events = createCompletedCanonicalEventFixture(id);
      const ownerEpoch = await insertOwner(db, id, {
        lastPersistedEventSequence: events.length,
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      await insertCanonicalEventRows(db, id, ownerEpoch, events);

      const [captureAttempt, stopAttempt] = await Promise.allSettled([
        captureGameCompletionSettlement(db, terminalCaptureInput(id, ownerEpoch, events)),
        app.request(`/api/games/${id}/stop`, authPost(adminToken)),
      ]);
      expect(stopAttempt.status).toBe("fulfilled");
      if (stopAttempt.status !== "fulfilled") throw stopAttempt.reason;

      const game = (await db.select().from(schema.games).where(eq(schema.games.id, id)))[0]!;
      const settlements = await db.select().from(schema.gameCompletionSettlements)
        .where(eq(schema.gameCompletionSettlements.gameId, id));
      if (stopAttempt.value.status === 200) {
        expect(captureAttempt.status).toBe("rejected");
        if (captureAttempt.status !== "rejected") throw new Error("Capture unexpectedly won");
        expect(captureAttempt.reason).toMatchObject({ code: "game_not_in_progress" });
        expect(game.status).toBe("suspended");
        expect(settlements).toHaveLength(0);
      } else {
        expect(stopAttempt.value.status).toBe(409);
        expect(captureAttempt.status).toBe("fulfilled");
        expect(game.status).toBe("in_progress");
        expect(settlements).toHaveLength(1);
      }
    });

    test("rejects stop for completed game", async () => {
      const { id } = await createTestGame(app, adminToken);
      const { eq } = await import("drizzle-orm");
      await db.update(schema.games)
        .set({ status: "completed" })
        .where(eq(schema.games.id, id));

      const res = await app.request(`/api/games/${id}/stop`, authPost(adminToken));
      expect(res.status).toBe(400);
    });
  });

  // =========================================================================
  // GET /api/games/:id/transcript
  // =========================================================================

  describe("GET /api/games/:id/transcript", () => {
    test("rejects transcript export for non-terminal games", async () => {
      const { id } = await createTestGame(app, adminToken);

      const res = await app.request(`/api/games/${id}/transcript`);
      expect(res.status).toBe(403);

      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("only available");
    });

    test("returns transcript entries with player names", async () => {
      const { id } = await createTestGame(app, adminToken);
      const { playerId } = await joinTestPlayer(db, app, id, "Atlas", userToken);

      // Insert transcript entries directly
      await db.insert(schema.transcripts)
        .values([
          {
            gameId: id,
            round: 1,
            phase: "INTRODUCTION",
            fromPlayerId: playerId,
            scope: "public",
            text: "I am Atlas.",
            thinking: "I want viewers to understand my opening posture.",
            timestamp: Date.now(),
          },
          {
            gameId: id,
            round: 1,
            phase: "LOBBY",
            scope: "system",
            text: "Round 1 has begun.",
            dialogueKind: "house_summary",
            firstDurableEventSequence: 17,
            timestamp: Date.now() + 1000,
          },
        ]);
      await markGameCompleted(db, id);

      const res = await app.request(`/api/games/${id}/transcript`);
      expect(res.status).toBe(200);

      const body = (await res.json()) as Array<{
        fromPlayerName: string | null;
        scope: string;
        text: string;
        thinking: string | null;
      }>;
      expect(body).toHaveLength(2);
      expect(body[0]!.fromPlayerName).toBe("Atlas Player");
      expect(body[0]!.scope).toBe("public");
      expect(body[0]!.thinking).toBe("I want viewers to understand my opening posture.");
      expect(body[1]!.fromPlayerName).toBeNull();
      expect(body[1]!.scope).toBe("system");
      expect(body[1]!.thinking).toBeNull();
      expect(body[1]).toMatchObject({ dialogueKind: "house_summary", firstDurableEventSequence: 17 });
      const firstPage = await app.request(`/api/games/${id}/transcript?limit=1&offset=0`);
      const secondPage = await app.request(`/api/games/${id}/transcript?limit=1&offset=1`);
      expect(await firstPage.json()).toEqual([body[0]]);
      expect(await secondPage.json()).toEqual([body[1]]);
      for (const query of ["limit=0", "limit=257", "offset=1", "limit=2&offset=-1"]) {
        expect((await app.request(`/api/games/${id}/transcript?${query}`)).status).toBe(400);
      }

    });

    test("omits hidden alliance huddle entries from public transcript export", async () => {
      const { id } = await createTestGame(app, adminToken);
      const { playerId } = await joinTestPlayer(db, app, id, "Atlas", userToken);

      await db.insert(schema.transcripts)
        .values([
          {
            gameId: id,
            round: 1,
            phase: "LOBBY",
            fromPlayerId: playerId,
            scope: "public",
            text: "I am public.",
            timestamp: Date.now(),
          },
          {
            gameId: id,
            round: 1,
            phase: "PRE_VOTE_HUDDLE",
            fromPlayerId: playerId,
            scope: "huddle",
            toPlayerIds: JSON.stringify(["ally-player-id"]),
            text: "HUDDLE_SECRET_SENTINEL",
            thinking: "HUDDLE_THINKING_SENTINEL",
            timestamp: Date.now() + 1000,
          },
        ]);
      await markGameCompleted(db, id);

      const res = await app.request(`/api/games/${id}/transcript`);
      expect(res.status).toBe(200);

      const body = (await res.json()) as Array<{ scope: string; text: string; thinking: string | null }>;
      expect(body).toHaveLength(1);
      expect(body[0]!.scope).toBe("public");
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain("HUDDLE_SECRET_SENTINEL");
      expect(serialized).not.toContain("HUDDLE_THINKING_SENTINEL");
    });

    test("transcript entries are ordered by timestamp", async () => {
      const { id } = await createTestGame(app, adminToken);
      const { playerId } = await joinTestPlayer(db, app, id, "Atlas", userToken);

      const now = Date.now();
      await db.insert(schema.transcripts)
        .values([
          {
            gameId: id,
            round: 1,
            phase: "LOBBY",
            fromPlayerId: playerId,
            scope: "public",
            text: "Second message",
            timestamp: now + 1000,
          },
          {
            gameId: id,
            round: 1,
            phase: "INTRODUCTION",
            fromPlayerId: playerId,
            scope: "public",
            text: "First message",
            timestamp: now,
          },
        ]);
      await markGameCompleted(db, id);

      const res = await app.request(`/api/games/${id}/transcript`);
      const body = (await res.json()) as Array<{ text: string }>;
      expect(body[0]!.text).toBe("First message");
      expect(body[1]!.text).toBe("Second message");
    });

    test("returns 404 for non-existent game", async () => {
      const res = await app.request(`/api/games/${randomUUID()}/transcript`);
      expect(res.status).toBe(404);
    });

    test("whisper entries include parsed toPlayerIds", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken);
      const { playerId: p1 } = await joinTestPlayer(db, app, id, "Atlas", userToken);
      const { playerId: p2 } = await joinTestPlayer(db, app, id, "Vera", userToken);

      await db.insert(schema.transcripts)
        .values({
          gameId: id,
          round: 1,
          phase: "WHISPER",
          fromPlayerId: p1,
          scope: "whisper",
          toPlayerIds: JSON.stringify([p2]),
          text: "Secret message",
          timestamp: Date.now(),
        });
      await markGameCompleted(db, id);

      const res = await app.request(`/api/games/${id}/transcript`);
      const body = (await res.json()) as Array<{ toPlayerIds: string[] | null }>;
      expect(body[0]!.toPlayerIds).toEqual([p2]);
    });

    test("system whisper entries include parsed roomMetadata", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken);
      const { playerId: p1 } = await joinTestPlayer(db, app, id, "Atlas", userToken);
      const { playerId: p2 } = await joinTestPlayer(db, app, id, "Vera", userToken);
      const roomMetadata = {
        rooms: [{ roomId: 1, round: 1, beat: 1, playerIds: [p1, p2] }],
        excluded: [],
      };

      await db.insert(schema.transcripts)
        .values({
          gameId: id,
          round: 1,
          phase: "WHISPER",
          scope: "system",
          roomMetadata: JSON.stringify(roomMetadata),
          text: "Beat 1: Room 1: Atlas, Vera",
          timestamp: Date.now(),
        });
      await markGameCompleted(db, id);

      const res = await app.request(`/api/games/${id}/transcript`);
      const body = (await res.json()) as Array<{ roomMetadata?: typeof roomMetadata }>;
      expect(body[0]!.roomMetadata).toEqual(roomMetadata);
    });
  });

  // =========================================================================
  // GET /api/games/:id/alliances
  // =========================================================================

  describe("GET /api/games/:id/alliances", () => {
    test("returns public game-level alliance facts and huddle speech without thinking", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);
      await markGameInProgress(db, id);

      const state = new GameState([
        { id: "atlas", name: "Atlas" },
        { id: "echo", name: "Echo" },
        { id: "mira", name: "Mira" },
        { id: "nyx", name: "Nyx" },
      ], { gameId: id, now: () => 1_700_000_000_000 });
      state.startRound();
      const lateVoters = state.recordAllianceProposal({
        lineageId: "lineage-late-voters",
        allianceId: "alliance-late-voters",
        versionId: "version-late-voters",
        proposerId: "atlas",
        name: "The Late Voters",
        memberIds: ["atlas", "echo"],
        purpose: "Hold votes until the first signal is clear.",
        timebox: "Round 1",
      }, { phase: Phase.MINGLE_I });
      state.recordAllianceResponse({
        lineageId: "lineage-late-voters",
        versionId: lateVoters.versionId,
        playerId: "echo",
        response: "accepted",
      }, { phase: Phase.MINGLE_I });
      const smokeTest = state.recordAllianceProposal({
        lineageId: "lineage-smoke-test",
        allianceId: "alliance-smoke-test",
        versionId: "version-smoke-test",
        proposerId: "mira",
        name: "The Smoke Test",
        memberIds: ["mira", "atlas", "echo"],
        purpose: "Compare reads without promising a vote.",
        timebox: "One vote",
      }, { phase: Phase.MINGLE_I });
      state.recordAllianceResponse({
        lineageId: "lineage-smoke-test",
        versionId: smokeTest.versionId,
        playerId: "atlas",
        response: "trial",
      }, { phase: Phase.MINGLE_I });
      state.expireAllianceProposal("lineage-smoke-test", { phase: Phase.MINGLE_I });
      state.recordAllianceHuddleCompleted({
        id: "session-late-voters",
        scheduleId: "schedule-late-voters",
        allianceId: "alliance-late-voters",
        window: "pre_vote",
        round: 1,
        pass: 1,
        speakerIds: ["atlas", "echo"],
        completedAt: "2026-07-03T00:00:00.000Z",
      });
      state.recordAllianceHuddleOutcome({
        id: "outcome-late-voters",
        sessionId: "session-late-voters",
        allianceId: "alliance-late-voters",
        window: "pre_vote",
        round: 1,
        facts: [{
          kind: "commitment",
          factId: "fact-late-voters",
          sessionId: "session-late-voters",
          actorPlayerId: "atlas",
          actionKind: "empower_vote",
          targetPlayerId: "echo",
          confidence: "high",
        }],
        participantPlayerIds: [],
        createdAt: "2026-07-03T00:00:05.000Z",
      });
      const ownerEpoch = await insertOwner(db, id);
      await appendGameEvents(db, { gameId: id, ownerEpoch, events: state.getCanonicalEvents() });

      await db.insert(schema.transcripts).values([
        {
          gameId: id,
          round: 1,
          phase: Phase.PRE_VOTE_HUDDLE,
          fromPlayerId: "atlas",
          scope: "huddle",
          toPlayerIds: JSON.stringify(["echo"]),
          text: "Echo, wait for Mira to commit before we move.",
          thinking: "HUDDLE_THINKING_SENTINEL",
          timestamp: 100,
        },
      ]);

      const res = await app.request(`/api/games/${id}/alliances`);
      expect(res.status).toBe(200);

      const body = (await res.json()) as {
        ok: true;
        players: Array<{ id: string; name: string }>;
        allianceFacts: {
          summary: { proposalCount: number; activeAllianceCount: number; huddleCount: number; latestHuddleRound: number | null };
          proposals: Array<{ name: string; status: string; responses: Array<{ player: { name: string }; response: string }> }>;
          alliances: Array<{ name: string; memberNames: string[]; huddleOutcomeCount: number; latestOutcome?: { plan: string } }>;
          huddles: Array<{ allianceName: string; messages: Array<{ text: string; thinking?: string }>; outcome?: { plan: string } }>;
        };
        availability: { status: string; transcriptStatus: string };
      };
      expect(body.players.map((player) => player.name).sort()).toEqual(["Atlas", "Echo", "Mira", "Nyx"]);
      expect(body.availability.status).toBe("available");
      expect(body.availability.transcriptStatus).toBe("available");
      expect(body.allianceFacts.summary).toMatchObject({
        proposalCount: 2,
        activeAllianceCount: 1,
        huddleCount: 1,
        latestHuddleRound: 1,
      });
      expect(body.allianceFacts.proposals.map((proposal) => proposal.name).sort()).toEqual([
        "The Late Voters",
        "The Smoke Test",
      ]);
      expect(body.allianceFacts.proposals.find((proposal) => proposal.name === "The Smoke Test")).toMatchObject({
        status: "expired",
      });
      expect(body.allianceFacts.proposals.find((proposal) => proposal.name === "The Late Voters")?.responses.map((entry) => ({
        playerName: entry.player.name,
        response: entry.response,
      }))).toEqual([
        { playerName: "Atlas", response: "accepted" },
        { playerName: "Echo", response: "accepted" },
      ]);
      expect(body.allianceFacts.alliances[0]).toMatchObject({
        name: "The Late Voters",
        memberNames: ["Atlas", "Echo"],
        huddleOutcomeCount: 1,
        latestOutcome: {
          facts: [expect.objectContaining({
            kind: "commitment",
            actorPlayerId: "atlas",
            targetPlayerId: "echo",
          })],
        },
      });
      expect(body.allianceFacts.huddles[0]).toMatchObject({
        allianceName: "The Late Voters",
        messages: [{
          text: "Echo, wait for Mira to commit before we move.",
        }],
        outcome: {
          facts: [expect.objectContaining({ factId: "fact-late-voters" })],
        },
      });
      expect(JSON.stringify(body)).not.toContain("HUDDLE_THINKING_SENTINEL");
      expect(JSON.stringify(body)).not.toContain("sourcePointers");
      expect(JSON.stringify(body)).not.toContain("rationale");
      expect(JSON.stringify(body)).not.toContain("provider");
    });

    test("filters unqualified huddles and publishes accepted huddle speech with thinking", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });
      await insertFixturePlayers(db, id);
      await markGameInProgress(db, id);

      const state = new GameState([
        { id: "atlas", name: "Atlas" },
        { id: "echo", name: "Echo" },
        { id: "mira", name: "Mira" },
        { id: "nyx", name: "Nyx" },
      ], { gameId: id, now: () => 1_700_000_000_000 });
      state.startRound();
      const proposal = state.recordAllianceProposal({
        lineageId: "lineage-alibi-pair",
        allianceId: "alliance-alibi-pair",
        versionId: "version-alibi-pair",
        proposerId: "atlas",
        name: "The Alibi Pair",
        memberIds: ["atlas", "echo"],
        purpose: "Give each other plausible cover after Vote.",
        timebox: "Round 1",
      }, { phase: Phase.MINGLE_I });
      state.recordAllianceResponse({
        lineageId: "lineage-alibi-pair",
        versionId: proposal.versionId,
        playerId: "echo",
        response: "accepted",
      }, { phase: Phase.MINGLE_I });
      state.recordAllianceHuddleCompleted({
        id: "session-alibi-pair",
        scheduleId: "schedule-alibi-pair",
        allianceId: "alliance-alibi-pair",
        window: "pre_vote",
        round: 1,
        pass: 1,
        speakerIds: ["atlas", "echo"],
        completedAt: "2026-07-03T00:00:00.000Z",
      });
      const ownerEpoch = await insertOwner(db, id);
      await appendGameEvents(db, { gameId: id, ownerEpoch, events: state.getCanonicalEvents() });
      await db.insert(schema.transcripts).values([
        {
          gameId: id,
          round: 1,
          phase: Phase.PRE_VOTE_HUDDLE,
          fromPlayerId: "atlas",
          scope: "huddle",
          toPlayerIds: JSON.stringify(["echo"]),
          text: "ALLIANCE_HUDDLE_PUBLIC_READ_SENTINEL",
          thinking: "ALLIANCE_HUDDLE_THINKING_SENTINEL",
          timestamp: 100,
        },
        {
          gameId: id,
          round: 1,
          phase: Phase.LOBBY,
          fromPlayerId: "atlas",
          scope: "public",
          text: "PUBLIC_TRANSCRIPT_SENTINEL",
          timestamp: 50,
        },
      ]);
      await markGameCompleted(db, id);

      const alliancesRes = await app.request(`/api/games/${id}/alliances`);
      expect(alliancesRes.status).toBe(200);
      const alliancesBody = await alliancesRes.json();
      expect(JSON.stringify(alliancesBody)).toContain("ALLIANCE_HUDDLE_PUBLIC_READ_SENTINEL");
      expect(JSON.stringify(alliancesBody)).not.toContain("ALLIANCE_HUDDLE_THINKING_SENTINEL");

      const transcriptRes = await app.request(`/api/games/${id}/transcript`);
      expect(transcriptRes.status).toBe(200);
      const transcriptBody = await transcriptRes.json();
      expect(JSON.stringify(transcriptBody)).toContain("PUBLIC_TRANSCRIPT_SENTINEL");
      expect(JSON.stringify(transcriptBody)).not.toContain("ALLIANCE_HUDDLE_PUBLIC_READ_SENTINEL");
      expect(JSON.stringify(transcriptBody)).not.toContain("ALLIANCE_HUDDLE_THINKING_SENTINEL");
      await db.insert(schema.transcripts).values({ gameId: id, round: 1, phase: Phase.FORMAT_MINGLE,
        fromPlayerId: "atlas", speakerPlayerId: "atlas", scope: "huddle", toPlayerIds: JSON.stringify(["echo"]),
        audiencePlayerIds: ["atlas", "echo"], captureVersion: 1, entrySequence: 3, dialogueKind: "huddle_speech",
        safeContext: {version: 1, sessionId: "modern-session", sessionAudiencePlayerIds: ["atlas", "echo"]},
        text: "MODERN_HUDDLE_SPEECH", thinking: "SAVED_HUDDLE_THOUGHT", timestamp: 150 });
      const page = await (await app.request(`/api/games/${id}/transcript?limit=1&offset=1`)).json();
      expect(page).toHaveLength(1);
      if (!Array.isArray(page)) throw new Error("Expected transcript page");
      expect(page[0]).toMatchObject({text: "MODERN_HUDDLE_SPEECH", thinking: "SAVED_HUDDLE_THOUGHT"});
      expect(JSON.stringify(page)).not.toContain("modern-session");
    });

    test("returns empty alliance facts for games without alliance events", async () => {
      const { id } = await createTestGame(app, adminToken);

      const res = await app.request(`/api/games/${id}/alliances`);
      expect(res.status).toBe(200);

      const body = (await res.json()) as {
        allianceFacts: {
          summary: {
            proposalCount: number;
            activeAllianceCount: number;
            closedAllianceCount: number;
            archivedAllianceCount: number;
            huddleCount: number;
            latestHuddleRound: number | null;
          };
          proposals: unknown[];
          alliances: unknown[];
          huddles: unknown[];
        };
        availability: { status: string; transcriptStatus: string };
      };
      expect(body.availability.status).toBe("available");
      expect(body.availability.transcriptStatus).toBe("not_available");
      expect(body.allianceFacts.summary).toEqual({
        proposalCount: 0,
        activeAllianceCount: 0,
        closedAllianceCount: 0,
        archivedAllianceCount: 0,
        huddleCount: 0,
        latestHuddleRound: null,
      });
      expect(body.allianceFacts.proposals).toEqual([]);
      expect(body.allianceFacts.alliances).toEqual([]);
      expect(body.allianceFacts.huddles).toEqual([]);
    });
  });

  // =========================================================================
  // Full lifecycle integration test
  // =========================================================================

  describe("full game lifecycle", () => {
    test("create → join × 6 → start → stop", async () => {
      await grantTestOwnerRole(db, "producer");
      // Create
      const { id, slug } = await createTestGame(app, adminToken);
      expect(slug).toBeTruthy();

      // Join 6 players
      const playerIds: string[] = [];
      for (const name of ["Atlas", "Vera", "Finn", "Mira", "Echo", "Nyx"]) {
        const { playerId } = await joinTestPlayer(db, app, id, name, userToken, `${name} personality`);
        playerIds.push(playerId);
      }

      // Verify game detail shows 6 players
      const detailRes = await app.request(`/api/games/${id}`);
      const detail = (await detailRes.json()) as { players: unknown[] };
      expect(detail.players).toHaveLength(6);

      // Start
      const startRes = await app.request(`/api/games/${id}/start`, authPost(adminToken));
      expect(startRes.status).toBe(200);

      // List should show in_progress
      const listRes = await app.request("/api/games?status=in_progress");
      const list = (await listRes.json()) as Array<{ id: string; status: string }>;
      expect(list).toHaveLength(1);
      expect(list[0]!.status).toBe("in_progress");

      // Stop
      const stopRes = await app.request(`/api/games/${id}/stop`, authPost(adminToken));
      expect(stopRes.status).toBe(200);

      // Final check
      const finalRes = await app.request(`/api/games/${id}`);
      const finalDetail = (await finalRes.json()) as { status: string };
      expect(finalDetail.status).toBe("cancelled");
    });
  });

  // =========================================================================
  // PATCH /api/games/:id/hide + /unhide
  // =========================================================================

  describe("PATCH /api/games/:id/hide", () => {
    test("hides a game (admin only)", async () => {
      const { id } = await createTestGame(app, adminToken);

      const res = await app.request(`/api/games/${id}/hide`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(res.status).toBe(200);

      const body = (await res.json()) as { id: string; hiddenAt: string };
      expect(body.id).toBe(id);
      expect(body.hiddenAt).toBeTruthy();
    });

    test("returns 400 when game is already hidden", async () => {
      const { id } = await createTestGame(app, adminToken);

      await app.request(`/api/games/${id}/hide`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
      });

      const res = await app.request(`/api/games/${id}/hide`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(res.status).toBe(400);
    });

    test("returns 404 for non-existent game", async () => {
      const res = await app.request(`/api/games/${randomUUID()}/hide`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(res.status).toBe(404);
    });

    test("requires hide_game permission", async () => {
      const { id } = await createTestGame(app, adminToken);

      const res = await app.request(`/api/games/${id}/hide`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${userToken}` },
      });
      expect(res.status).toBe(403);
    });
  });

  describe("PATCH /api/games/:id/unhide", () => {
    test("unhides a hidden game", async () => {
      const { id } = await createTestGame(app, adminToken);

      await app.request(`/api/games/${id}/hide`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
      });

      const res = await app.request(`/api/games/${id}/unhide`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(res.status).toBe(200);

      const body = (await res.json()) as { id: string; hiddenAt: null };
      expect(body.id).toBe(id);
      expect(body.hiddenAt).toBeNull();
    });

    test("returns 400 when game is not hidden", async () => {
      const { id } = await createTestGame(app, adminToken);

      const res = await app.request(`/api/games/${id}/unhide`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(res.status).toBe(400);
    });
  });

  // =========================================================================
  // Hidden game filtering
  // =========================================================================

  describe("hidden game filtering", () => {
    test("GET /api/games excludes hidden games", async () => {
      const { id: g1 } = await createTestGame(app, adminToken);
      await createTestGame(app, adminToken);

      // Hide g1
      await app.request(`/api/games/${g1}/hide`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
      });

      const res = await app.request("/api/games");
      const body = (await res.json()) as Array<{ id: string }>;
      expect(body).toHaveLength(1);
      expect(body[0]!.id).not.toBe(g1);
    });

    test("GET /api/games with status filter excludes hidden games", async () => {
      const { id: g1 } = await createTestGame(app, adminToken);
      await createTestGame(app, adminToken);

      // Hide g1
      await app.request(`/api/games/${g1}/hide`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
      });

      const res = await app.request("/api/games?status=waiting");
      const body = (await res.json()) as Array<{ id: string }>;
      expect(body).toHaveLength(1);
      expect(body[0]!.id).not.toBe(g1);
    });

    test("GET /api/games/:id denies hidden game by direct ID", async () => {
      const { id } = await createTestGame(app, adminToken);

      await app.request(`/api/games/${id}/hide`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
      });

      const res = await app.request(`/api/games/${id}`);
      expect(res.status).toBe(404);

      expect(await res.json()).toEqual({error:"Game not found"});
    });

    test("unhidden game reappears in GET /api/games", async () => {
      const { id } = await createTestGame(app, adminToken);

      // Hide then unhide
      await app.request(`/api/games/${id}/hide`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      await app.request(`/api/games/${id}/unhide`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
      });

      const res = await app.request("/api/games");
      const body = (await res.json()) as Array<{ id: string }>;
      expect(body).toHaveLength(1);
      expect(body[0]!.id).toBe(id);
    });
  });

  // =========================================================================
  // Player name uniqueness
  // =========================================================================

  describe("player name uniqueness", () => {
    test("POST /api/games/:id/join replays the existing seat for the same owned Agent", async () => {
      const { id } = await createTestGame(app, adminToken);
      const { agentProfileId, playerId } = await joinTestPlayer(db, app, id, "Atlas Player", userToken);

      const res = await app.request(
        `/api/games/${id}/join`,
        json({ agentProfileId }, userToken),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ playerId });
      expect(await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, id))).toHaveLength(1);
    });

    test("POST /api/games/:id/join replays the same seat after the game starts", async () => {
      const { id } = await createTestGame(app, adminToken);
      const { agentProfileId, playerId } = await joinTestPlayer(db, app, id, "Retry Rowan", userToken);
      await db.update(schema.games).set({
        status: "in_progress",
        startedAt: new Date().toISOString(),
      }).where(eq(schema.games.id, id));

      const res = await app.request(
        `/api/games/${id}/join`,
        json({ agentProfileId }, userToken),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ playerId });
      const lockedReplay = await db.transaction((tx) => admitOwnedSeatInTransaction(tx, {
        gameId: id,
        userId: REGULAR_USER_ID,
        agentProfileId,
      }));
      expect(lockedReplay).toMatchObject({ replayed: true, seat: { id: playerId } });
      expect(await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, id))).toHaveLength(1);
    });

    test("POST /api/games/:id/join linearizes concurrent identical joins to one seat", async () => {
      const { id } = await createTestGame(app, adminToken);
      const fullBodyReferenceUrl = await contentImageFixture("pfp/concurrent-rowan.png");
      const created = await createOwnedAgentProfile(db, { userId: REGULAR_USER_ID }, {
        name: "Concurrent Rowan",
        personality: "Retries one request without multiplying it.",
        strategyStyle: "Choose one seat.",
        personaKey: "strategic",
        gender: "non-binary",
        fullBodyReferenceUrl, headPosition: await headPositionFixture(fullBodyReferenceUrl),
      });
  await acceptTestAgent(db,created.profile.id);

      const responses = await Promise.all([
        app.request(`/api/games/${id}/join`, json({ agentProfileId: created.profile.id }, userToken)),
        app.request(`/api/games/${id}/join`, json({ agentProfileId: created.profile.id }, userToken)),
      ]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 201]);
      const bodies = await Promise.all(responses.map((response) => response.json() as Promise<{ playerId: string }>));
      expect(bodies[0]!.playerId).toBe(bodies[1]!.playerId);
      expect(await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, id))).toHaveLength(1);
    });

    test("POST /api/games/:id/start reassigns duplicate House names inside roster freeze", async () => {
      const { id } = await createTestGame(app, adminToken, { playerCount: 6 });

      // Manually insert players with duplicate names via direct DB insert
      for (let i = 0; i < 6; i++) {
        const name = i < 2 ? "Atlas" : `Player${i}`;
        const playerId = randomUUID();
        await db.insert(schema.gamePlayers).values({
          id: playerId,
          gameId: id,
          userId: null,
          persona: JSON.stringify({ name, personality: "strategic", personaKey: "strategic" }),
          agentConfig: JSON.stringify({ model: "gpt-5-nano", temperature: 0.9 }),
        });
      }

      const startRes = await app.request(`/api/games/${id}/start`, authPost(adminToken));
      expect(startRes.status).toBe(200);

      // Verify all names are now unique
      const players = await db
        .select()
        .from(schema.gamePlayers)
        .where(eq(schema.gamePlayers.gameId, id));
      const names = players.map((p) => JSON.parse(p.persona).name.toLowerCase());
      const uniqueNames = new Set(names);
      expect(uniqueNames.size).toBe(names.length);
      // Pre-existing waiting House seats acquire portrait metadata before freezing.
      for (const player of players) {
        const persona = JSON.parse(player.persona);
        expect(HOUSE_CAST.find(member => member.name === persona.name)).toMatchObject({ personality: persona.personaKey, gender: persona.gender });
      }

      // Stop the game to clean up
      await app.request(`/api/games/${id}/stop`, authPost(adminToken));
    });

    test("POST /api/games/:id/start does not modify names when no collisions", async () => {
      await grantTestOwnerRole(db, "producer");
      const { id } = await createTestGame(app, adminToken);

      const requestedNames = ["Atlas", "Vera", "Finn", "Mira", "Echo", "Nyx"];
      for (const name of requestedNames) {
        await joinTestPlayer(db, app, id, name, userToken);
      }

      const startRes = await app.request(`/api/games/${id}/start`, authPost(adminToken));
      expect(startRes.status).toBe(200);

      // Verify names unchanged
      const players = await db
        .select()
        .from(schema.gamePlayers)
        .where(eq(schema.gamePlayers.gameId, id));
      const names = players.map((p) => JSON.parse(p.persona).name);
      expect(names.sort()).toEqual(requestedNames.map(savedAgentName).sort());

      await app.request(`/api/games/${id}/stop`, authPost(adminToken));
    });
  });
});
