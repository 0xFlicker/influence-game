import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import {
  gameModelPolicy,
  GameState,
  Phase,
  type PrivateDecisionTrace,
} from "@influence/engine";
import { completedWerewolfResultsFixture } from "@influence/engine/fixtures/werewolf-results";
import { replayWerewolf } from "@influence/engine/werewolf";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import type { GameMcpAuthContext } from "../game-mcp/auth.js";
import { ProductionGameMcpReadModel } from "../game-mcp/read-model.js";
import { ProductionGameMcpJsonRpcServer } from "../game-mcp/server.js";
import { hashAccountEmail } from "../lib/verified-email.js";
import { createSessionToken } from "../middleware/auth.js";
import { createAdminRoutes } from "../routes/admin.js";
import { storeFields } from "../services/payload-storage.js";
import { recordProviderSpendForTrace } from "../services/provider-cost-accounting.js";
import type { ExportProducerEvalDatasetResult } from "../services/producer-eval-export.js";
import {
  insertCanonicalEventRows,
  insertGame,
  insertOwner,
  withJuryWinner,
  withRetrospective,
} from "./durable-run-test-utils.js";
import { grantTestAuthority } from "./rbac-fixtures.js";
import { setupTestDB } from "./test-utils.js";

const MCP_RESOURCE = "http://127.0.0.1:3000/mcp";
const PRODUCER_USER_ID = "producer-eval-user";

const PRODUCER_AUTH: GameMcpAuthContext = {
  userId: PRODUCER_USER_ID,
  clientId: "producer-eval-client",
  resource: MCP_RESOURCE,
  scope: "producer",
  scopes: ["producer"],
  authProfile: "producer",
  expiresAt: 1_800_000_000,
};

const ROLE_ELIGIBLE_SUBJECT_AUTH: GameMcpAuthContext = {
  ...PRODUCER_AUTH,
  scope: "games:read",
  scopes: ["games:read"],
  authProfile: "subject",
};

const NORMAL_SUBJECT_AUTH: GameMcpAuthContext = {
  ...ROLE_ELIGIBLE_SUBJECT_AUTH,
  userId: "normal-eval-subject",
};

beforeAll(() => {
  process.env.JWT_SECRET = "test-jwt-secret-producer-eval-export";
});

function createServer(
  db: DrizzleDB,
  hasProducerRoleFn: (userId: string) => boolean = (userId) => userId === PRODUCER_USER_ID,
): ProductionGameMcpJsonRpcServer {
  return new ProductionGameMcpJsonRpcServer(
    new ProductionGameMcpReadModel(db),
    undefined,
    async ({ userId }) => ({
      clientScopes: ["games:read", "producer"],
      hasProducerRole: hasProducerRoleFn(userId),
    }),
  );
}

async function callTool(
  server: ProductionGameMcpJsonRpcServer,
  name: string,
  args: Record<string, unknown>,
  auth: GameMcpAuthContext,
) {
  return server.handle({
    jsonrpc: "2.0",
    id: `${name}-${randomUUID()}`,
    method: "tools/call",
    params: { name, arguments: args },
  }, auth);
}

function makeCostTrace(kind: "actual" | "estimated", responseId: string): PrivateDecisionTrace {
  const actual = kind === "actual";
  return {
    version: 2,
    action: "vote",
    actor: { id: "p-custom", name: "Custom One", role: "player" },
    phase: Phase.VOTE,
    round: 1,
    createdAt: "2026-10-10T12:00:00.000Z",
    model: actual
      ? {
        provider: "katana",
        providerProfileId: "katana",
        catalogId: "katana:grok-4-3",
        name: "grok-4-3",
      }
      : {
        provider: "openai",
        providerProfileId: "openai",
        catalogId: "openai:gpt-5-nano",
        name: "gpt-5-nano",
      },
    prompt: { messages: [{ role: "user", content: "secret prompt text" }] },
    response: {
      raw: {
        id: responseId,
        usage: actual
          ? {
            prompt_tokens: 200,
            completion_tokens: 50,
            total_tokens: 250,
            imgnai: {
              credits: "17",
              providerCostUsd: "0.0042",
            },
          }
          : {
            input_tokens: 1_000,
            output_tokens: 200,
            total_tokens: 1_200,
          },
      },
      finishReason: "stop",
    },
  };
}

async function insertCanonicalInfluenceGame(
  db: DrizzleDB,
  options: {
    id: string;
    slug: string;
    createdAt: string;
    seasonId?: string | null;
    hiddenAt?: string | null;
    visibility?: "public" | "unlisted";
    players: Array<{
      id: string;
      name: string;
      userId: string | null;
      agentProfileId: string | null;
      personaKey: string;
    }>;
    winnerId: string;
  },
) {
  const policy = gameModelPolicy({ providerManifest: [{ catalogId: "openai:gpt-6-luna" }] });
  await db.insert(schema.games).values({
    id: options.id,
    slug: options.slug,
    gameKind: "influence",
    gameKernel: "format",
    status: "completed",
    trackType: options.seasonId ? "free" : "custom",
    seasonId: options.seasonId ?? null,
    hiddenAt: options.hiddenAt ?? null,
    createdAt: options.createdAt,
    startedAt: options.createdAt,
    endedAt: options.createdAt,
    config: JSON.stringify({
      visibility: options.visibility ?? "public",
      modelRouting: policy,
      formatManifest: ["majority_elimination", "two_names"],
    }),
  });

  await db.insert(schema.gamePlayers).values(
    options.players.map((player, index) => ({
      id: player.id,
      gameId: options.id,
      userId: player.userId,
      agentProfileId: player.agentProfileId,
      persona: JSON.stringify({
        name: player.name,
        personality: player.agentProfileId ? "Owner authored personality" : player.personaKey,
        personaKey: player.personaKey,
      }),
      modelPreference: "default" as const,
      agentConfig: JSON.stringify({ temperature: 0.7 }),
      joinedAt: `2026-10-01T00:00:0${index + 1}.000Z`,
    })),
  );

  const ownerEpoch = await insertOwner(db, options.id);
  let tick = Date.parse(options.createdAt);
  const state = new GameState(
    options.players.map((player) => ({
      id: player.id,
      name: player.name,
      persona: {
        name: player.name,
        personality: player.personaKey,
        strategyHints: "Play smart.",
      },
    })),
    { gameId: options.id, now: () => ++tick },
  );

  const nonWinners = options.players.filter((player) => player.id !== options.winnerId);
  const eliminated = nonWinners.slice(1);
  state.startRound();
  for (const target of eliminated) {
    state.eliminatePlayer(target.id);
  }
  const canonicalEvents = withRetrospective(
    withJuryWinner(state.getCanonicalEvents(), options.winnerId),
  );
  await insertCanonicalEventRows(db, options.id, ownerEpoch, canonicalEvents);
  return ownerEpoch;
}

describe("P0-4 pre-summed cost, producer analysis seat identity, and export_producer_eval_dataset", () => {
  let db: DrizzleDB;
  let app: Hono;
  let adminToken: string;
  let server: ProductionGameMcpJsonRpcServer;

  beforeEach(async () => {
    db = await setupTestDB();
    const adminUserId = randomUUID();
    await db.insert(schema.users).values([
      {
        id: adminUserId,
        legacyEmailHash: hashAccountEmail("eval-admin@example.test"),
        displayName: "Eval Admin",
      },
      { id: "house-owner", handle: "thehouse", displayName: "The House" },
      { id: "custom-owner", handle: "alice", displayName: "Alice" },
    ]);
    await grantTestAuthority(db, adminUserId, ["view_admin"]);
    adminToken = await createSessionToken(adminUserId, {
      roles: ["admin"],
      permissions: ["view_admin"],
    });
    await db.insert(schema.agentProfiles).values([
      {
        id: "prof-custom",
        userId: "custom-owner",
        name: "Custom One",
        personality: "Bold strategist",
        personaKey: "honest",
      },
      {
        id: "prof-official",
        userId: "house-owner",
        name: "House Official One",
        personality: "Official House agent",
        personaKey: "strategic",
      },
    ]);
    app = new Hono();
    app.route("/", createAdminRoutes(db));
    server = createServer(db);
  });

  test("pre-sums totalCostMicrousd + totalCostUsd + costSource across ledger, legacy_token_usage, and none", async () => {
    // 1. Ledger game with both actual + estimated calls (mutually exclusive per call)
    const mixedGameId = await insertGame(db, { slug: "cost-mixed-ledger" });
    const mixedOwnerEpoch = await insertOwner(db, mixedGameId);
    await recordProviderSpendForTrace(db, {
      gameId: mixedGameId,
      ownerEpoch: mixedOwnerEpoch,
      trace: makeCostTrace("actual", "resp-actual-1"),
    });
    await recordProviderSpendForTrace(db, {
      gameId: mixedGameId,
      ownerEpoch: mixedOwnerEpoch,
      trace: makeCostTrace("estimated", "resp-est-1"),
    });

    // 2. Legacy game with no ledger calls but game_results.tokenUsage
    const legacyGameId = await insertGame(db, { slug: "cost-legacy-token-usage", status: "completed" });
    await db.insert(schema.gameResults).values({
      id: randomUUID(),
      gameId: legacyGameId,
      winnerId: null,
      roundsPlayed: 6,
      tokenUsage: JSON.stringify({
        promptTokens: 40_000,
        cachedTokens: 2_000,
        completionTokens: 17_000,
        totalTokens: 57_000,
        estimatedCost: 1.25,
      }),
      finishedAt: "2026-04-01T12:00:00.000Z",
    });

    // 3. Truly empty game with no ledger calls and no game_results
    await insertGame(db, { slug: "cost-empty-none" });

    for (const slug of ["cost-mixed-ledger", "cost-legacy-token-usage", "cost-empty-none"]) {
      const adminResp = await app.request(`/api/admin/games/${slug}/costs`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(adminResp.status).toBe(200);
      const adminJson = await adminResp.json() as Record<string, unknown>;

      const mcpResp = await callTool(server, "read_producer_game_cost_detail", { gameIdOrSlug: slug }, PRODUCER_AUTH);
      expect(mcpResp?.error).toBeUndefined();
      const mcpJson = (mcpResp?.result as { structuredContent: Record<string, unknown> }).structuredContent;
      expect(mcpJson).toEqual(adminJson);
    }

    const mixedMcp = (await callTool(server, "read_producer_game_cost_detail", { gameIdOrSlug: "cost-mixed-ledger" }, PRODUCER_AUTH))
      ?.result as { structuredContent: Record<string, unknown> };
    const actualMicro = mixedMcp.structuredContent.actualCostMicrousd as number;
    const estMicro = mixedMcp.structuredContent.estimatedCostMicrousd as number;
    expect(actualMicro).toBe(4200);
    expect(estMicro).toBeGreaterThan(0);
    expect(mixedMcp.structuredContent.totalCostMicrousd).toBe(actualMicro + estMicro);
    expect(mixedMcp.structuredContent.totalCostUsd).toBe((actualMicro + estMicro) / 1_000_000);
    expect(mixedMcp.structuredContent.costSource).toBe("ledger");

    const legacyMcp = (await callTool(server, "read_producer_game_cost_detail", { gameIdOrSlug: "cost-legacy-token-usage" }, PRODUCER_AUTH))
      ?.result as { structuredContent: Record<string, unknown> };
    expect(legacyMcp.structuredContent.state).toBe("no_calls");
    expect(legacyMcp.structuredContent.actualCostMicrousd).toBe(0);
    expect(legacyMcp.structuredContent.estimatedCostMicrousd).toBe(0);
    expect(legacyMcp.structuredContent.totalCostMicrousd).toBe(1_250_000);
    expect(legacyMcp.structuredContent.totalCostUsd).toBe(1.25);
    expect(legacyMcp.structuredContent.costSource).toBe("legacy_token_usage");
    expect(legacyMcp.structuredContent.legacyTokenUsage).toMatchObject({
      promptTokens: 40_000,
      cachedTokens: 2_000,
      completionTokens: 17_000,
      totalTokens: 57_000,
      estimatedCostMicrousd: 1_250_000,
      estimatedCostUsd: 1.25,
    });

    const emptyMcp = (await callTool(server, "read_producer_game_cost_detail", { gameIdOrSlug: "cost-empty-none" }, PRODUCER_AUTH))
      ?.result as { structuredContent: Record<string, unknown> };
    expect(emptyMcp.structuredContent.state).toBe("no_calls");
    expect(emptyMcp.structuredContent.totalCostMicrousd).toBe(0);
    expect(emptyMcp.structuredContent.totalCostUsd).toBe(0);
    expect(emptyMcp.structuredContent.costSource).toBe("none");
    expect(emptyMcp.structuredContent.legacyTokenUsage).toBeUndefined();
  });

  test("read_producer_game_analysis exposes P0-3 3-tier seat identity and fallback purity", async () => {
    const gameId = randomUUID();
    const ownerEpoch = await insertCanonicalInfluenceGame(db, {
      id: gameId,
      slug: "analysis-p03-enrichment",
      createdAt: "2026-10-15T12:00:00.000Z",
      players: [
        { id: "p-custom", name: "Custom One", userId: "custom-owner", agentProfileId: "prof-custom", personaKey: "honest" },
        { id: "p-official", name: "House Official One", userId: "house-owner", agentProfileId: "prof-official", personaKey: "strategic" },
        { id: "p-atlas", name: "Atlas", userId: null, agentProfileId: null, personaKey: "strategic" },
      ],
      winnerId: "p-custom",
    });

    const callId = "call-analysis-fallback";
    const attemptId = "attempt-analysis-fallback";
    await db.insert(schema.providerLogicalCalls).values(
      await storeFields({
        id: callId,
        gameId,
        actorId: "p-custom",
        actorName: "Custom One",
        actorRole: "player",
        action: "vote",
        preferredCatalogId: "openai:gpt-6-luna",
        acceptedAttemptId: attemptId,
        acceptedCatalogId: "xai:grok-4.3",
        acceptedValue: { ok: true },
        acceptedValueSha256: `sha256:${"c".repeat(64)}`,
        acceptedAt: "2026-10-15T12:00:01.000Z",
        semanticCoordinate: { version: 1, kind: "phase_call", phase: Phase.VOTE, round: 1, canonicalEventSequence: 1, callSlot: 1 },
        semanticCoordinateHash: `sha256:${callId}`,
      }, { acceptedValue: "json-gzip" }),
    );
    await db.insert(schema.providerCallAttempts).values({
      id: attemptId,
      logicalCallId: callId,
      gameId,
      ownerEpoch,
      attemptOrdinal: 1,
      transportAttemptId: randomUUID(),
      reservationHash: `sha256:${"a".repeat(64)}`,
      terminalHash: `sha256:${"b".repeat(64)}`,
      providerProfileId: "xai",
      catalogId: "xai:grok-4.3",
      modelName: "grok-4.3",
      transport: "responses",
      status: "terminal",
      startedAt: "2026-10-15T12:00:00.000Z",
      completedAt: "2026-10-15T12:00:01.000Z",
      outcomeKind: "usable",
      disposition: "accepted",
    });

    const response = await callTool(server, "read_producer_game_analysis", {
      gameIdOrSlug: "analysis-p03-enrichment",
      detailLevel: "brief",
      includeEvidence: false,
    }, PRODUCER_AUTH);
    expect(response?.error).toBeUndefined();
    const structured = (response?.result as {
      structuredContent: {
        producerAnalysis: {
          seats: Array<Record<string, unknown>>;
          playerByPlayerStrategicGrades: Array<Record<string, unknown>>;
        };
      };
    }).structuredContent;

    expect(structured.producerAnalysis.seats).toHaveLength(3);
    expect(structured.producerAnalysis.seats[0]).toMatchObject({
      id: "p-custom",
      seatOrder: 0,
      agentTier: "user_custom",
      isBareArchetype: false,
      ownerHandle: "alice",
      personaKey: "honest",
      backstorySource: "custom_owner_persona",
      requestedModelId: "openai:gpt-6-luna",
      actualPrimaryModel: "xai:grok-4.3",
      totalCalls: 1,
      fallbackCalls: 1,
      fallbackRate: 1,
      fallbackPure: false,
    });
    expect(structured.producerAnalysis.seats[1]).toMatchObject({
      id: "p-official",
      seatOrder: 1,
      agentTier: "house_official",
      isBareArchetype: false,
      ownerHandle: "thehouse",
      personaKey: "strategic",
    });
    expect(structured.producerAnalysis.seats[2]).toMatchObject({
      id: "p-atlas",
      seatOrder: 2,
      agentTier: "house_filler",
      isBareArchetype: true,
      ownerHandle: null,
      personaKey: "strategic",
      backstorySource: "house_cast_backstory",
    });

    const customGrade = structured.producerAnalysis.playerByPlayerStrategicGrades.find(
      (entry) => (entry.player as { id: string }).id === "p-custom",
    );
    expect(customGrade).toMatchObject({
      agentTier: "user_custom",
      ownerHandle: "alice",
      personaKey: "honest",
      fallbackPure: false,
      actualPrimaryModel: "xai:grok-4.3",
    });
  });

  test("export_producer_eval_dataset strictly rejects non-producer tokens and revoked roles", async () => {
    await insertGame(db, { slug: "secret-eval-game" });

    // Normal user without producer role -> unknown/unauthorized
    const normalResp = await callTool(server, "export_producer_eval_dataset", {}, NORMAL_SUBJECT_AUTH);
    expect(normalResp?.result).toBeUndefined();
    expect(normalResp?.error?.message).toBe("Unknown or unauthorized MCP tool");

    // Role-eligible user with games:read scope only -> step-up error with zero data leaked
    const stepUpResp = await callTool(server, "export_producer_eval_dataset", {}, ROLE_ELIGIBLE_SUBJECT_AUTH);
    expect(stepUpResp?.error).toBeUndefined();
    expect(stepUpResp?.result).toMatchObject({
      isError: true,
      content: [{
        type: "text",
        text: "Additional authorization is required to use this tool.",
      }],
    });
    expect(JSON.stringify(stepUpResp)).not.toContain("secret-eval-game");

    // Token carrying producer scope after user loses producer role -> denied
    const revokedServer = createServer(db, () => false);
    const revokedResp = await callTool(revokedServer, "export_producer_eval_dataset", {}, PRODUCER_AUTH);
    expect(revokedResp?.result).toBeUndefined();
    expect(revokedResp?.error?.message).toBe("Unknown or unauthorized MCP tool");
  });

  test("export_producer_eval_dataset paginates Influence + Werewolf, excludes Puzzler before pagination, and supports filters & receipts", async () => {
    const seasonId = randomUUID();
    await db.insert(schema.seasons).values({
      id: seasonId,
      slug: "season-eval-test",
      name: "Season Eval Test",
      status: "active",
      admissionStartsAt: "2026-09-01T00:00:00.000Z",
      admissionClosesAt: "2026-12-31T00:00:00.000Z",
    });
    const revisionId = randomUUID();
    await db.insert(schema.agentRevisions).values(
      await storeFields({
        id: revisionId,
        agentProfileId: "prof-custom",
        ordinal: 1,
        trigger: "profile_create",
        magnitude: "initial",
        fingerprint: "fp-eval-1",
        behaviorSnapshot: {},
        effectiveRuntimeSnapshot: {},
        revisionPolicyVersion: "agent-revision-v2",
      }, { behaviorSnapshot: "json-gzip", effectiveRuntimeSnapshot: "json-gzip" }),
    );

    // Game 1 (newest): Canonical rated Influence game with receipt + ledger cost
    const inf1Id = randomUUID();
    const inf1Owner = await insertCanonicalInfluenceGame(db, {
      id: inf1Id,
      slug: "eval-inf-canonical",
      createdAt: "2026-10-20T12:00:00.000Z",
      seasonId,
      players: [
        { id: "inf1-c", name: "Custom One", userId: "custom-owner", agentProfileId: "prof-custom", personaKey: "honest" },
        { id: "inf1-o", name: "House Official One", userId: "house-owner", agentProfileId: "prof-official", personaKey: "strategic" },
        { id: "inf1-a", name: "Atlas", userId: null, agentProfileId: null, personaKey: "strategic" },
      ],
      winnerId: "inf1-c",
    });
    await recordProviderSpendForTrace(db, {
      gameId: inf1Id,
      ownerEpoch: inf1Owner,
      trace: makeCostTrace("actual", "eval-inf1-actual"),
    });
    await db.insert(schema.competitionReceipts).values({
      id: randomUUID(),
      seasonId,
      gameId: inf1Id,
      ownerId: "custom-owner",
      agentProfileId: "prof-custom",
      agentRevisionId: revisionId,
      agentNameSnapshot: "Custom One",
      eligibilityStatus: "eligible",
      lobbySize: 3,
      placement: 1,
      basePoints: 100,
      fieldBonus: 12,
      totalPoints: 112,
      accountRatingDelta: 15,
      scoringPolicyVersion: "v1",
      earnedAt: "2026-10-20T12:30:00.000Z",
    });
    // Add a transcript row to ensure exported payload remains strictly transcript-free.
    await db.insert(schema.transcripts).values({
      gameId: inf1Id,
      round: 1,
      phase: Phase.LOBBY,
      scope: "public",
      fromPlayerId: "inf1-c",
      speakerPlayerId: "inf1-c",
      entrySequence: 1,
      captureVersion: 1,
      dialogueKind: "public_speech",
      safeContext: { version: 1 },
      audiencePlayerIds: [],
      text: "UNIQUE_TRANSCRIPT_SENTINEL_NEVER_EXPORT",
      timestamp: Date.parse("2026-10-20T12:05:00.000Z"),
    });

    // Interleaved Puzzler game — MUST NEVER leak or consume a page slot!
    const puzzlerId = randomUUID();
    await db.insert(schema.games).values({
      id: puzzlerId,
      slug: "eval-puzzler-secret",
      gameKind: "puzzler",
      status: "completed",
      createdAt: "2026-10-19T12:00:00.000Z",
      config: JSON.stringify({ visibility: "public" }),
    });

    // Game 2: Werewolf completed game with 1 custom + 1 @thehouse official + 4 bare House fills
    const wwId = randomUUID();
    const rawWwEvents = await completedWerewolfResultsFixture("village", wwId);
    const wwEvents = rawWwEvents.map((event) => {
      if (event.type !== "werewolf.started") return event;
      return {
        ...event,
        payload: {
          ...event.payload,
          players: event.payload.players.map((player, index) => {
            if (index === 0) {
              return { ...player, agentProfileId: "prof-custom", personaKey: "honest" };
            }
            if (index === 1) {
              return { ...player, agentProfileId: "prof-official", personaKey: "strategic" };
            }
            return { ...player, personaKey: player.personaKey ?? "observer" };
          }),
        },
      };
    });
    const wwState = replayWerewolf(wwEvents);
    const wolfId = Object.entries(wwState.roles).find(([, role]) => role === "werewolf")![0];
    const wwPolicy = gameModelPolicy({ providerManifest: [{ catalogId: "openai:gpt-6-luna" }] });
    await db.insert(schema.games).values({
      id: wwId,
      slug: "eval-ww-completed",
      gameKind: "werewolf",
      status: "completed",
      createdAt: "2026-10-18T12:00:00.000Z",
      startedAt: "2026-10-18T12:00:00.000Z",
      endedAt: "2026-10-18T12:30:00.000Z",
      config: JSON.stringify({ modelRouting: wwPolicy, preset: "one_wolf", visibility: "public" }),
    });
    await db.insert(schema.werewolfEvents).values(
      wwEvents.map((event) => ({ gameId: wwId, sequence: event.sequence, event })),
    );

    // Game 3 (oldest): Hidden legacy pre-canonical Influence game with legacy tokenUsage cost
    const legacyInfId = randomUUID();
    await db.insert(schema.games).values({
      id: legacyInfId,
      slug: "eval-inf-legacy-hidden",
      gameKind: "influence",
      gameKernel: "classic",
      status: "completed",
      hiddenAt: "2026-10-17T13:00:00.000Z",
      createdAt: "2026-10-17T12:00:00.000Z",
      endedAt: "2026-10-17T12:45:00.000Z",
      config: JSON.stringify({ visibility: "unlisted" }),
    });
    await db.insert(schema.gamePlayers).values([
      {
        id: "leg-p1",
        gameId: legacyInfId,
        userId: null,
        agentProfileId: null,
        persona: JSON.stringify({ name: "Thane", personality: "loyalist" }),
        modelPreference: "default",
        agentConfig: JSON.stringify({ temperature: 0.7 }),
        joinedAt: "2026-10-17T12:00:01.000Z",
      },
      {
        id: "leg-p2",
        gameId: legacyInfId,
        userId: null,
        agentProfileId: null,
        persona: JSON.stringify({ name: "Atlas", personality: "strategic" }),
        modelPreference: "default",
        agentConfig: JSON.stringify({ temperature: 0.7 }),
        joinedAt: "2026-10-17T12:00:02.000Z",
      },
    ]);
    await db.insert(schema.gameResults).values({
      id: randomUUID(),
      gameId: legacyInfId,
      winnerId: "leg-p1",
      roundsPlayed: 5,
      tokenUsage: JSON.stringify({
        promptTokens: 10_000,
        completionTokens: 2_500,
        totalTokens: 12_500,
        estimatedCost: 0.35,
      }),
      finishedAt: "2026-10-17T12:45:00.000Z",
    });

    // Multi-page cursor pagination (limit: 2 across 3 ordinary games, ignoring interleaved Puzzler)
    const page1Resp = await callTool(server, "export_producer_eval_dataset", {
      limit: 2,
      includeSeasonReceipts: true,
    }, PRODUCER_AUTH);
    expect(page1Resp?.error).toBeUndefined();
    const page1 = (page1Resp?.result as { structuredContent: ExportProducerEvalDatasetResult }).structuredContent;
    expect(page1.games).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.games.map((g) => g.slug)).toEqual(["eval-inf-canonical", "eval-ww-completed"]);

    const page2Resp = await callTool(server, "export_producer_eval_dataset", {
      limit: 2,
      cursor: page1.nextCursor!,
      includeSeasonReceipts: true,
    }, PRODUCER_AUTH);
    expect(page2Resp?.error).toBeUndefined();
    const page2 = (page2Resp?.result as { structuredContent: ExportProducerEvalDatasetResult }).structuredContent;
    expect(page2.games).toHaveLength(1);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();
    expect(page2.games[0]!.slug).toBe("eval-inf-legacy-hidden");

    const allExported = [...page1.games, ...page2.games];
    const serialized = JSON.stringify({ page1, page2 });
    expect(serialized).not.toContain("eval-puzzler-secret");
    expect(serialized).not.toContain("UNIQUE_TRANSCRIPT_SENTINEL_NEVER_EXPORT");
    expect(Buffer.byteLength(JSON.stringify(page1), "utf8")).toBeLessThan(256 * 1024);

    // Verify Game 1 (canonical Influence + ledger cost + season receipts)
    expect(allExported[0]).toMatchObject({
      slug: "eval-inf-canonical",
      gameKind: "influence",
      gameKernel: "format",
      visibility: "public",
      seasonId,
      formatManifest: ["majority_elimination", "two_names"],
      castSize: 3,
      roundsPlayed: 4,
      winner: { id: "inf1-c", name: "Custom One" },
      cost: {
        totalCostMicrousd: 4200,
        totalCostUsd: 0.0042,
        costSource: "ledger",
        callCount: 1,
        promptTokens: 200,
        completionTokens: 50,
        totalTokens: 250,
      },
    });
    expect(allExported[0]!.seasonReceipts).toHaveLength(1);
    expect(allExported[0]!.seasonReceipts![0]).toMatchObject({
      agentProfileId: "prof-custom",
      eligibilityStatus: "eligible",
      placement: 1,
      totalPoints: 112,
    });

    // Verify Game 2 (Werewolf + 6 seats including 4 House fills + roles/factions)
    expect(allExported[1]).toMatchObject({
      slug: "eval-ww-completed",
      gameKind: "werewolf",
      gameKernel: null,
      castSize: 6,
      winner: { faction: "village" },
    });
    expect(allExported[1]!.seats).toHaveLength(6);
    expect(allExported[1]!.seats.filter((s) => s.agentTier === "house_filler")).toHaveLength(4);
    expect(allExported[1]!.seats.filter((s) => s.agentTier === "house_official")).toHaveLength(1);
    expect(allExported[1]!.seats.filter((s) => s.agentTier === "user_custom")).toHaveLength(1);
    const wolfSeat = allExported[1]!.seats.find((s) => s.id === wolfId)!;
    expect(wolfSeat).toMatchObject({ role: "werewolf", faction: "wolves", won: false });

    // Verify Game 3 (Hidden legacy Influence + legacy_token_usage cost + spare backstory)
    expect(allExported[2]).toMatchObject({
      slug: "eval-inf-legacy-hidden",
      gameKind: "influence",
      gameKernel: "classic",
      visibility: "hidden",
      roundsPlayed: 5,
      winner: { id: "leg-p1", name: "Thane" },
      cost: {
        totalCostMicrousd: 350_000,
        totalCostUsd: 0.35,
        costSource: "legacy_token_usage",
        totalTokens: 12_500,
      },
    });
    expect(allExported[2]!.seats[0]).toMatchObject({
      name: "Thane",
      agentTier: "house_filler",
      backstorySource: "house_empty_spare",
      placement: 1,
      outcome: "winner",
      won: true,
    });

    // Verify filters: gameKind, seasonId (by slug), createdAfter/createdBefore
    const wwOnly = (await callTool(server, "export_producer_eval_dataset", {
      gameKind: "werewolf",
    }, PRODUCER_AUTH))?.result as { structuredContent: ExportProducerEvalDatasetResult };
    expect(wwOnly.structuredContent.games.map((g) => g.slug)).toEqual(["eval-ww-completed"]);

    const bySeasonSlug = (await callTool(server, "export_producer_eval_dataset", {
      seasonId: "season-eval-test",
    }, PRODUCER_AUTH))?.result as { structuredContent: ExportProducerEvalDatasetResult };
    expect(bySeasonSlug.structuredContent.games.map((g) => g.slug)).toEqual(["eval-inf-canonical"]);

    const byDateRange = (await callTool(server, "export_producer_eval_dataset", {
      createdAfter: "2026-10-18T00:00:00.000Z",
      createdBefore: "2026-10-18T23:59:59.000Z",
    }, PRODUCER_AUTH))?.result as { structuredContent: ExportProducerEvalDatasetResult };
    expect(byDateRange.structuredContent.games.map((g) => g.slug)).toEqual(["eval-ww-completed"]);

    // Verify mismatched cursor rejection & Puzzler gameKind rejection
    const mismatchCursor = await callTool(server, "export_producer_eval_dataset", {
      cursor: page1.nextCursor!,
      gameKind: "werewolf",
    }, PRODUCER_AUTH);
    expect(mismatchCursor?.error?.message).toContain("Invalid or mismatched cursor");

    const puzzlerFilter = await callTool(server, "export_producer_eval_dataset", {
      gameKind: "puzzler",
    }, PRODUCER_AUTH);
    expect(puzzlerFilter?.error?.message).toContain("influence");
  });
});
