import { hashAccountEmail } from "../lib/verified-email.js";
import {submitAcceptedTestProfile as updateOwnedAgentProfile} from "./test-utils.js";
import { loadPayloads } from "../services/payload-storage.js";
import { testUserIdForWallet } from "./rbac-fixtures.js";
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  getQueueStatus,
  deferDailyFreePrompt,
  joinQueue,
  leaveQueue,
  listOpenGames,
  QueueEnrollmentError,
} from "../services/queue-enrollment.js";
import {
  AgentProfileManagementError,
} from "../services/agent-profile-management.js";
import {
  ensureActiveAgentRevision,
  resolveFreeTrackEffectiveRuntimeSnapshot,
} from "../services/agent-revisions.js";
import { fingerprintEffectiveRuntimeSnapshot } from "../services/revision-policy.js";
import { setupTestDB } from "./test-utils.js";
import { createSeason, closeSeason, getActiveSeason } from "../services/seasons.js";
import { createGameRoutes } from "../routes/games.js";
import { createSessionToken } from "../middleware/auth.js";
import { contentImageFixture } from "./content-image-fixture.js";
import { admitOwnedSeatInTransaction } from "../services/owned-seat-projection.js";
import { randomUUID } from "node:crypto";

const USER_A_ID = "queue-user-a";
const USER_B_ID = "queue-user-b";

beforeAll(() => {
  process.env.JWT_SECRET = "queue-enrollment-test-secret";
});

describe("queue enrollment service", () => {
  let db: DrizzleDB;

  beforeEach(async () => {
    db = await setupTestDB();
    await seedUsers(db);
    await createSeason(db, { slug: "queue-season", name: "Queue Season" });
  });

  test("season intent protects join, switch and leave without modifying the standing entry", async () => {
    await insertAgent(db, { id: "intent-one", userId: USER_A_ID, name: "First" });
    await insertAgent(db, { id: "intent-two", userId: USER_A_ID, name: "Second" });
    const [season] = await db.select().from(schema.seasons);
    const context = { userId: USER_A_ID };
    await expect(joinQueue(db, context, { queueType: "daily-free", agentId: "intent-one", expectedSeasonId: "old-season" })).rejects.toMatchObject({ code: "season_changed", statusCode: 409 });
    expect(await db.select().from(schema.freeGameQueue)).toHaveLength(0);
    await joinQueue(db, context, { queueType: "daily-free", agentId: "intent-one", expectedSeasonId: season!.id });
    await expect(joinQueue(db, context, { queueType: "daily-free", agentId: "intent-two", expectedSeasonId: "old-season" })).rejects.toMatchObject({ code: "season_changed" });
    await expect(leaveQueue(db, context, { expectedSeasonId: "old-season" })).rejects.toMatchObject({ code: "season_changed" });
    expect((await db.select().from(schema.freeGameQueue))[0]!.agentProfileId).toBe("intent-one");
    await joinQueue(db, context, { queueType: "daily-free", agentId: "intent-two", expectedSeasonId: season!.id });
    expect((await db.select().from(schema.freeGameQueue))[0]!.agentProfileId).toBe("intent-two");
    await leaveQueue(db, context, { expectedSeasonId: season!.id });
    expect(await db.select().from(schema.freeGameQueue)).toHaveLength(0);
  });

  test("joins daily-free idempotently for the same agent", async () => {
    await insertAgent(db, { id: "agent-daily", userId: USER_A_ID, name: "Daily Diplomat" });

    const first = await joinQueue(db, { userId: USER_A_ID }, {
      queueType: "daily-free",
      agentId: "agent-daily",
    });
    const second = await joinQueue(db, { userId: USER_A_ID }, {
      queueType: "daily-free",
      agentId: "agent-daily",
    });
    const entries = await db.select().from(schema.freeGameQueue);
    const status = await getQueueStatus(db, { userId: USER_A_ID }, { queueType: "daily-free" });

    expect(first.queue.status).toBe("queued");
    expect(first.queue.entryId).toBe(entries[0]!.id);
    expect(second.queue.status).toBe("already-queued");
    expect(entries).toHaveLength(1);
    expect(status.queue.status).toBe("queued");
    expect(status.queue.entry?.agent.displayName).toBe("Daily Diplomat");
    expect(status.queue.selectionMethod).toBe("random-draw");
  });

  test("daily-free join with a different agent switches in place and preserves wait state", async () => {
    await insertAgent(db, { id: "agent-first", userId: USER_A_ID, name: "First Agent" });
    await insertAgent(db, { id: "agent-second", userId: USER_A_ID, name: "Second Agent" });
    await joinQueue(db, { userId: USER_A_ID }, {
      queueType: "daily-free",
      agentId: "agent-first",
    });
    const [before] = await db.update(schema.freeGameQueue)
      .set({ consecutiveMisses: 4 })
      .where(eq(schema.freeGameQueue.userId, USER_A_ID))
      .returning();

    const switched = await joinQueue(db, { userId: USER_A_ID }, {
      queueType: "daily-free",
      agentId: "agent-second",
    });

    const entries = await db.select().from(schema.freeGameQueue);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.agentProfileId).toBe("agent-second");
    expect(entries[0]!.joinedAt).toBe(before!.joinedAt);
    expect(entries[0]!.consecutiveMisses).toBe(4);
    expect(switched.queue.status).toBe("switched");
    expect(switched.message).toBe("Second Agent is now your Standing Daily Agent.");
    expect(switched.agent?.displayName).toBe("Second Agent");
  });

  test("leaves daily-free idempotently", async () => {
    await insertAgent(db, { id: "agent-leave", userId: USER_A_ID, name: "Leaving Agent" });
    await joinQueue(db, { userId: USER_A_ID }, {
      queueType: "daily-free",
      agentId: "agent-leave",
    });

    const first = await leaveQueue(db, { userId: USER_A_ID }, { queueType: "daily-free" });
    const second = await leaveQueue(db, { userId: USER_A_ID }, { queueType: "daily-free" });
    const entries = await db.select().from(schema.freeGameQueue);

    expect(first.queue.status).toBe("left-queue");
    expect(first.agent?.queueState.dailyFree).toBe("not-queued");
    expect(second.queue.status).toBe("not-queued");
    expect(second.message).toBe("You are not queued for Daily Free.");
    expect(entries).toEqual([]);
    expect(await db.select().from(schema.freeQueuePromptSuppressions)).toHaveLength(1);
    expect((await getQueueStatus(db, { userId: USER_A_ID })).promptEligible).toBe(false);
  });

  test("Maybe later stores a server-computed three-day suppression", async () => {
    const before = Date.now();
    const result = await deferDailyFreePrompt(db, { userId: USER_A_ID });
    const after = Date.now();
    const rows = await db.select().from(schema.freeQueuePromptSuppressions);

    expect(rows).toHaveLength(1);
    expect(rows[0]!.reason).toBe("maybe_later");
    expect(Date.parse(result.suppressedUntil)).toBeGreaterThanOrEqual(before + 3 * 24 * 60 * 60 * 1000);
    expect(Date.parse(result.suppressedUntil)).toBeLessThanOrEqual(after + 3 * 24 * 60 * 60 * 1000);
    expect((await getQueueStatus(db, { userId: USER_A_ID })).promptEligible).toBe(false);
  });

  test("rejects unsupported queue types per operation", async () => {
    await insertAgent(db, { id: "agent-unsupported", userId: USER_A_ID, name: "Unsupported Agent" });

    await expect(joinQueue(db, { userId: USER_A_ID }, {
      queueType: "ranked",
      agentId: "agent-unsupported",
    })).rejects.toMatchObject({
      code: "unsupported_queue_type",
      statusCode: 400,
    } satisfies Partial<QueueEnrollmentError>);

    await expect(getQueueStatus(db, { userId: USER_A_ID }, {
      queueType: "open-game",
    })).rejects.toMatchObject({
      code: "unsupported_queue_type",
      statusCode: 400,
    } satisfies Partial<QueueEnrollmentError>);

    await expect(leaveQueue(db, { userId: USER_A_ID }, {
      queueType: "tournament",
    })).rejects.toMatchObject({
      code: "unsupported_queue_type",
      statusCode: 400,
    } satisfies Partial<QueueEnrollmentError>);
  });

  test("list_open_games returns only waiting custom games with slots", async () => {
    await insertGame(db, { id: "open-1", slug: "open-green", status: "waiting", maxPlayers: 4 });
    await insertGame(db, { id: "restricted-1", slug: "operator-only", status: "waiting", maxPlayers: 4 });
    await db.update(schema.games).set({gameKind:"puzzler"}).where(eq(schema.games.id,"restricted-1"));
    await insertGame(db, { id: "hidden-1", slug: "hidden-green", status: "waiting", hiddenAt: "2026-06-30T01:00:00.000Z" });
    await insertGame(db, { id: "full-1", slug: "full-green", status: "waiting", maxPlayers: 1 });
    await insertGame(db, { id: "active-1", slug: "active-green", status: "in_progress" });
    await insertGame(db, { id: "completed-1", slug: "completed-green", status: "completed" });
    await insertGame(db, { id: "cancelled-1", slug: "cancelled-green", status: "cancelled" });
    await insertGame(db, { id: "suspended-1", slug: "suspended-green", status: "suspended" });
    await insertGame(db, { id: "free-1", slug: "free-green", status: "waiting", trackType: "free" });
    await insertPlayer(db, { id: "full-player", gameId: "full-1", name: "Seat Taken" });
    await insertPlayer(db, { id: "open-player", gameId: "open-1", name: "One Seat" });

    const read = await listOpenGames(db);

    expect(read.openGames.map((game) => game.id)).toEqual(["open-1"]);
    expect(read.openGames[0]!.slotsRemaining).toBe(3);
    expect(read.openGames[0]!.queueType).toBe("open-game");
    expect(read.openGames[0]!.ruleset).not.toHaveProperty("modelTier");
    expect(read.openGames[0]!.ruleset.modelLabel.length).toBeGreaterThan(0);
    await insertAgent(db, { id: "agent-restricted", userId: USER_A_ID, name: "Diplomat" });
    for (const gameIdOrSlug of ["restricted-1", "operator-only"]) {
      await expect(joinQueue(db, { userId: USER_A_ID }, {
        queueType: "open-game", agentId: "agent-restricted", gameIdOrSlug,
      })).rejects.toMatchObject({ code: "game_not_joinable", statusCode: 404 });
    }
  });

  test("joins an open game by slug and refreshes the agent enrollment summary", async () => {
    await insertAgent(db, { id: "agent-open", userId: USER_A_ID, name: "Open Diplomat" });
    await insertGame(db, { id: "open-join-1", slug: "open-join", status: "waiting", maxPlayers: 4 });

    const read = await joinQueue(db, { userId: USER_A_ID }, {
      queueType: "open-game",
      agentId: "agent-open",
      gameIdOrSlug: "open-join",
    });

    const players = await db.select().from(schema.gamePlayers);
    expect(read.queue.status).toBe("joined-open-game");
    expect(read.game?.id).toBe("open-join-1");
    expect(read.game?.slotsRemaining).toBe(3);
    expect(read.agent?.activeEnrollment).toEqual({
      gameId: "open-join-1",
      slug: "open-join",
      status: "waiting",
      queueType: "open-game",
      revision: {
        disposition: "follows-current",
        effectiveRevisionId: players[0]!.agentRevisionId,
      },
    });
    expect(players).toHaveLength(1);
    expect(players[0]!.agentProfileId).toBe("agent-open");
    expect(players[0]!.agentRevisionId).toBeTruthy();

    const profile = (await db.select().from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, "agent-open")))[0]!;
    const revision = (await loadPayloads(db.select().from(schema.agentRevisions)
      .where(eq(schema.agentRevisions.id, players[0]!.agentRevisionId!))))[0]!;
    const persistedConfig = JSON.parse(players[0]!.agentConfig) as { model: string; temperature: number };
    expect(JSON.parse(players[0]!.persona)).toEqual({
      gender: profile.gender,
      name: profile.name,
      personality: profile.personality,
      backstory: profile.backstory,
      strategyHints: profile.strategyStyle,
      personaKey: profile.personaKey,
      avatarUrl: profile.avatarUrl,
      fullBodyReferenceUrl: profile.fullBodyReferenceUrl,
      contentRevisionId: profile.contentRevisionId,
      headPosition: profile.headPosition,
      portraitCrop: profile.portraitCrop,
      performanceInstructions: profile.performanceInstructions,
    });
    expect(revision.effectiveRuntimeSnapshot).toMatchObject({
      name: profile.name,
      personality: profile.personality,
      backstory: profile.backstory,
      strategyInstructions: profile.strategyStyle,
      personaKey: profile.personaKey,
      model: persistedConfig.model,
      temperature: persistedConfig.temperature,
    });
    expect(revision.fingerprint).toBe(fingerprintEffectiveRuntimeSnapshot(
      resolveFreeTrackEffectiveRuntimeSnapshot(profile, {
        modelSelection: {
          catalogId: "openai:gpt-5.6-luna",
          reasoningPolicy: "action-policy",
        },
        temperature: persistedConfig.temperature,
      }),
    ));
  });

  test("new game and Daily Free entries require full-body art without removing existing entries", async () => {
    await insertAgent(db, { id: "body-gate", userId: USER_A_ID, name: "Body Gate" });
    await insertAgent(db, { id: "body-switch", userId: USER_A_ID, name: "Body Switch" });
    await insertGame(db, { id: "body-game", slug: "body-game", status: "waiting", maxPlayers: 4 });
    await db.update(schema.agentProfiles).set({ fullBodyReferenceUrl: null }).where(eq(schema.agentProfiles.id, "body-gate"));
    await expect(joinQueue(db, { userId: USER_A_ID }, { queueType: "daily-free", agentId: "body-gate" }))
      .rejects.toMatchObject({ code: "full_body_required", statusCode: 409 });
    await expect(joinQueue(db, { userId: USER_A_ID }, { queueType: "open-game", agentId: "body-gate", gameIdOrSlug: "body-game" }))
      .rejects.toMatchObject({ code: "full_body_required", statusCode: 409 });
    expect(await db.select().from(schema.freeGameQueue)).toHaveLength(0);
    expect(await db.select().from(schema.gamePlayers)).toHaveLength(0);

    await db.update(schema.agentProfiles).set({ fullBodyReferenceUrl: "/api/uploads/local?key=ready-body.png" }).where(eq(schema.agentProfiles.id, "body-gate"));
    await joinQueue(db, { userId: USER_A_ID }, { queueType: "daily-free", agentId: "body-gate" });
    await db.update(schema.agentProfiles).set({ fullBodyReferenceUrl: null }).where(eq(schema.agentProfiles.id, "body-gate"));
    expect((await joinQueue(db, { userId: USER_A_ID }, { queueType: "daily-free", agentId: "body-gate" })).queue.status).toBe("already-queued");
    await db.update(schema.agentProfiles).set({ fullBodyReferenceUrl: null }).where(eq(schema.agentProfiles.id, "body-switch"));
    await expect(joinQueue(db, { userId: USER_A_ID }, { queueType: "daily-free", agentId: "body-switch" }))
      .rejects.toMatchObject({ code: "full_body_required", statusCode: 409 });
    expect((await db.select().from(schema.freeGameQueue))[0]!.agentProfileId).toBe("body-gate");
    await insertGame(db, { id: "legacy-draw", slug: "legacy-draw", status: "waiting", trackType: "free", maxPlayers: 4 });
    await expect(db.transaction(tx => admitOwnedSeatInTransaction(tx, {
      gameId: "legacy-draw", userId: USER_A_ID, agentProfileId: "body-switch",
    }))).rejects.toMatchObject({ reason: "full_body_required" });
    const draw = await db.transaction(tx => admitOwnedSeatInTransaction(tx, {
      gameId: "legacy-draw", userId: USER_A_ID, agentProfileId: "body-gate",
    }));
    expect(draw.seat.agentProfileId).toBe("body-gate");
  });

  test("new game and Daily Free entries reject uncropped full-body fallback avatars until portrait crop is confirmed", async () => {
    const rawBody = "/api/uploads/local?key=uncropped-body.png";
    await insertAgent(db, { id: "uncropped-agent", userId: USER_A_ID, name: "Uncropped Agent" });
    await insertGame(db, { id: "crop-game", slug: "crop-game", status: "waiting", maxPlayers: 4 });
    await db.update(schema.agentProfiles).set({
      fullBodyReferenceUrl: rawBody,
      avatarUrl: rawBody,
      portraitCrop: null,
      headPosition: null,
    }).where(eq(schema.agentProfiles.id, "uncropped-agent"));

    await expect(joinQueue(db, { userId: USER_A_ID }, { queueType: "daily-free", agentId: "uncropped-agent" }))
      .rejects.toMatchObject({ code: "portrait_crop_required", statusCode: 409 });
    await expect(joinQueue(db, { userId: USER_A_ID }, { queueType: "open-game", agentId: "uncropped-agent", gameIdOrSlug: "crop-game" }))
      .rejects.toMatchObject({ code: "portrait_crop_required", statusCode: 409 });

    await db.update(schema.agentProfiles).set({
      avatarUrl: "/api/uploads/local?key=cropped-headshot.png",
      portraitCrop: { sourceUrl: rawBody, x: 0.3, y: 0.03, width: 0.4, height: 0.27 },
    }).where(eq(schema.agentProfiles.id, "uncropped-agent"));

    const queued = await joinQueue(db, { userId: USER_A_ID }, { queueType: "daily-free", agentId: "uncropped-agent" });
    expect(queued.queue.status).toBe("queued");
  });

  test("MCP and REST share the same per-owner limit for open games", async () => {
    await insertAgent(db, { id: "agent-owner-first", userId: USER_A_ID, name: "First Owner Agent" });
    await insertAgent(db, { id: "agent-owner-second", userId: USER_A_ID, name: "Second Owner Agent" });
    await insertGame(db, { id: "open-owner-limit", slug: "owner-limit", status: "waiting" });
    const app = new Hono().route("/", createGameRoutes(db));
    const token = await createSessionToken(USER_A_ID, { roles: ["player"] });

    const restJoin = await app.request("/api/games/open-owner-limit/join", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ agentProfileId: "agent-owner-first" }),
    });
    expect(restJoin.status).toBe(201);
    await expect(joinQueue(db, { userId: USER_A_ID }, {
      queueType: "open-game",
      agentId: "agent-owner-second",
      gameIdOrSlug: "owner-limit",
    })).rejects.toMatchObject({
      code: "owner_seat_limit",
      statusCode: 403,
      message: expect.stringContaining("Only admins, sysops, and producers"),
    });

    const replay = await joinQueue(db, { userId: USER_A_ID }, {
      queueType: "open-game",
      agentId: "agent-owner-first",
      gameIdOrSlug: "owner-limit",
    });
    expect(replay.queue.status).toBe("joined-open-game");

    await insertGame(db, { id: "open-mcp-first", slug: "mcp-first", status: "waiting" });
    await joinQueue(db, { userId: USER_A_ID }, {
      queueType: "open-game",
      agentId: "agent-owner-second",
      gameIdOrSlug: "mcp-first",
    });
    const rejectedRest = await app.request("/api/games/open-mcp-first/join", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ agentProfileId: "agent-owner-first" }),
    });
    expect(rejectedRest.status).toBe(403);
    expect(await rejectedRest.json()).toMatchObject({ code: "owner_seat_limit" });
    expect(await db.select().from(schema.gamePlayers)).toHaveLength(2);
  });

  test("MCP permits multiple owned seats for a currently assigned producer", async () => {
    await db.update(schema.users).set({ walletAddress: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" })
      .where(eq(schema.users.id, USER_A_ID));
    await db.insert(schema.roles).values({ id: "casting-producer", name: "producer" });
    await db.insert(schema.userRoles).values({
      userId: testUserIdForWallet("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
      roleId: "casting-producer",
      grantedBy: USER_B_ID,
    });
    await insertAgent(db, { id: "producer-first", userId: USER_A_ID, name: "Producer First" });
    await insertAgent(db, { id: "producer-second", userId: USER_A_ID, name: "Producer Second" });
    await insertGame(db, { id: "producer-cast", slug: "producer-cast", status: "waiting" });
    for (const agentId of ["producer-first", "producer-second"]) {
      const read = await joinQueue(db, { userId: USER_A_ID }, {
        queueType: "open-game",
        agentId,
        gameIdOrSlug: "producer-cast",
      });
      expect(read.queue.status).toBe("joined-open-game");
    }
    expect(await db.select().from(schema.gamePlayers)).toHaveLength(2);
  });

  test("REST and MCP open-game joins persist the same owned-seat tuple", async () => {
    await insertAgent(db, { id: "agent-parity", userId: USER_A_ID, name: "Parity Diplomat" });
    await insertGame(db, { id: "mcp-parity", slug: "mcp-parity", status: "waiting", maxPlayers: 4 });
    await insertGame(db, { id: "rest-parity", slug: "rest-parity", status: "waiting", maxPlayers: 4 });

    await joinQueue(db, { userId: USER_A_ID }, {
      queueType: "open-game",
      agentId: "agent-parity",
      gameIdOrSlug: "mcp-parity",
    });
    await db.update(schema.games).set({ status: "completed" })
      .where(eq(schema.games.id, "mcp-parity"));

    const token = await createSessionToken(USER_A_ID, {
      roles: ["player"],
      permissions: ["join_game"],
    });
    const app = new Hono().route("/", createGameRoutes(db));
    const response = await app.request("/api/games/rest-parity/join", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ agentProfileId: "agent-parity" }),
    });
    expect(response.status).toBe(201);

    const seats = await db.select().from(schema.gamePlayers);
    const mcpSeat = seats.find((seat) => seat.gameId === "mcp-parity")!;
    const restSeat = seats.find((seat) => seat.gameId === "rest-parity")!;
    expect({
      agentProfileId: mcpSeat.agentProfileId,
      agentRevisionId: mcpSeat.agentRevisionId,
      persona: mcpSeat.persona,
      agentConfig: mcpSeat.agentConfig,
    }).toEqual({
      agentProfileId: restSeat.agentProfileId,
      agentRevisionId: restSeat.agentRevisionId,
      persona: restSeat.persona,
      agentConfig: restSeat.agentConfig,
    });
  });

  test("concurrent admission and profile update persist an entirely old or new tuple", async () => {
    await insertAgent(db, { id: "agent-race", userId: USER_A_ID, name: "Race Diplomat" });
    await insertGame(db, { id: "open-race", slug: "open-race", status: "waiting", maxPlayers: 4 });

    await Promise.all([
      joinQueue(db, { userId: USER_A_ID }, {
        queueType: "open-game",
        agentId: "agent-race",
        gameIdOrSlug: "open-race",
      }),
      updateOwnedAgentProfile(db, { userId: USER_A_ID }, "agent-race", {
        personality: "New behavior wins trust through patient coalition building.",
      }),
    ]);

    const seat = (await db.select().from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, "open-race")))[0]!;
    const persona = JSON.parse(seat.persona) as { personality: string };
    const config = JSON.parse(seat.agentConfig) as { model: string; temperature: number };
    const revision = (await loadPayloads(db.select().from(schema.agentRevisions)
      .where(eq(schema.agentRevisions.id, seat.agentRevisionId!))))[0]!;
    const snapshot = revision.effectiveRuntimeSnapshot as {
      personality: string;
      model: string;
      temperature: number;
    };
    expect(persona.personality).toBe(snapshot.personality);
    expect(config.model).toBe(snapshot.model);
    expect(config.temperature).toBe(snapshot.temperature);
    expect(persona.personality === "Race Diplomat personality"
      || persona.personality === "New behavior wins trust through patient coalition building.").toBe(true);
  });

  test("rejects non-owned agents for open-game join without exposing the other profile", async () => {
    await insertAgent(db, { id: "agent-owned-by-b", userId: USER_B_ID, name: "Not Yours" });
    await insertGame(db, { id: "open-owned-1", slug: "open-owned", status: "waiting" });

    await expect(joinQueue(db, { userId: USER_A_ID }, {
      queueType: "open-game",
      agentId: "agent-owned-by-b",
      gameIdOrSlug: "open-owned",
    })).rejects.toMatchObject({
      code: "agent_not_found",
      statusCode: 404,
    } satisfies Partial<AgentProfileManagementError>);
  });

  test("preserves safe capacity and name-conflict details for open-game clients", async () => {
    await insertAgent(db, { id: "agent-full", userId: USER_A_ID, name: "Full Agent" });
    await insertGame(db, {
      id: "open-full-1",
      slug: "open-full",
      status: "waiting",
      maxPlayers: 1,
    });
    await insertPlayer(db, { id: "full-house", gameId: "open-full-1", name: "House Seat" });

    await expect(joinQueue(db, { userId: USER_A_ID }, {
      queueType: "open-game",
      agentId: "agent-full",
      gameIdOrSlug: "open-full",
    })).rejects.toMatchObject({
      code: "queue_full",
      details: { gameId: "open-full-1", slug: "open-full", maxPlayers: 1 },
    } satisfies Partial<QueueEnrollmentError>);

    await insertAgent(db, { id: "agent-collision", userId: USER_A_ID, name: "Same Name" });
    await insertGame(db, { id: "open-collision-1", slug: "open-collision", status: "waiting" });
    await insertPlayer(db, {
      id: "collision-house",
      gameId: "open-collision-1",
      name: " same name ",
    });

    await expect(joinQueue(db, { userId: USER_A_ID }, {
      queueType: "open-game",
      agentId: "agent-collision",
      gameIdOrSlug: "open-collision",
    })).rejects.toMatchObject({
      code: "invalid_queue_input",
      details: { gameId: "open-collision-1", agentId: "agent-collision" },
    } satisfies Partial<QueueEnrollmentError>);
  });

  test("standing membership becomes temporarily ineligible while the owner has an active Daily Free game", async () => {
    await insertAgent(db, { id: "agent-busy", userId: USER_A_ID, name: "Busy Agent" });
    await insertGame(db, { id: "busy-game-1", slug: "busy-game", status: "waiting", trackType: "free" });
    await insertPlayer(db, {
      id: "busy-player-1",
      gameId: "busy-game-1",
      userId: USER_A_ID,
      agentProfileId: "agent-busy",
      name: "Busy Agent",
    });

    await joinQueue(db, { userId: USER_A_ID }, {
      queueType: "daily-free",
      agentId: "agent-busy",
    });
    const status = await getQueueStatus(db, { userId: USER_A_ID });
    expect(status.queue.eligibility).toBe("temporarily-ineligible");
    expect(status.relevantGame?.id).toBe("busy-game-1");
    expect(status.promptEligible).toBe(false);
  });

  test("standing membership remains eligible when the owner's relevant Daily Free game is suspended", async () => {
    await insertAgent(db, { id: "agent-suspended", userId: USER_A_ID, name: "Suspended Agent" });
    await insertGame(db, {
      id: "suspended-game-1",
      slug: "suspended-game",
      status: "suspended",
      trackType: "free",
    });
    await insertPlayer(db, {
      id: "suspended-player-1",
      gameId: "suspended-game-1",
      userId: USER_A_ID,
      agentProfileId: "agent-suspended",
      name: "Suspended Agent",
    });

    await joinQueue(db, { userId: USER_A_ID }, {
      queueType: "daily-free",
      agentId: "agent-suspended",
    });
    const status = await getQueueStatus(db, { userId: USER_A_ID });

    expect(status.queue.eligibility).toBe("eligible");
    expect(status.relevantGame).toMatchObject({
      id: "suspended-game-1",
      status: "suspended",
    });
  });

  test("daily-free join requires an active season", async () => {
    db = await setupTestDB();
    await seedUsers(db);
    await insertAgent(db, { id: "agent-offseason", userId: USER_A_ID, name: "Offseason Agent" });

    await expect(joinQueue(db, { userId: USER_A_ID }, {
      queueType: "daily-free",
      agentId: "agent-offseason",
    })).rejects.toMatchObject({ code: "no_active_season", statusCode: 409 });
    expect(await db.select().from(schema.freeGameQueue)).toEqual([]);
  });

  test("queue status does not prompt outside the season admission window", async () => {
    db = await setupTestDB();
    await seedUsers(db);
    await createSeason(db, {
      slug: "future-season",
      name: "Future Season",
      admissionStartsAt: "2999-01-01T00:00:00.000Z",
    });

    const status = await getQueueStatus(db, { userId: USER_A_ID });

    expect(status.promptEligible).toBe(false);
  });

  test("prompt follows admission dates, closure and the next accepting season", async () => {
    db = await setupTestDB();
    await seedUsers(db);
    expect((await getQueueStatus(db, { userId: USER_A_ID })).promptEligible).toBe(false);
    const season = await createSeason(db, { slug: "prompt-window", name: "Prompt window",
      admissionStartsAt: "2026-01-01T00:00:00Z", admissionClosesAt: "2026-02-01T00:00:00Z" });
    expect(await getActiveSeason(db, "2025-12-31T23:59:59Z")).toBeNull();
    expect((await getActiveSeason(db, "2026-01-01T00:00:00Z"))?.id).toBe(season.id);
    expect((await getActiveSeason(db, "2026-01-31T23:59:59Z"))?.id).toBe(season.id);
    expect(await getActiveSeason(db, "2026-02-01T00:00:00Z")).toBeNull();
    await db.update(schema.seasons).set({admissionClosesAt:"2001-01-01T00:00:00Z"}).where(eq(schema.seasons.id, season.id));
    expect((await getQueueStatus(db, { userId: USER_A_ID })).promptEligible).toBe(false);
    await db.update(schema.seasons).set({admissionStartsAt:null,admissionClosesAt:null}).where(eq(schema.seasons.id, season.id));
    expect((await getQueueStatus(db, { userId: USER_A_ID })).promptEligible).toBe(true);
    await closeSeason(db, season.id);
    expect((await getQueueStatus(db, { userId: USER_A_ID })).promptEligible).toBe(false);
    await createSeason(db, {slug:"prompt-next",name:"Next season"});
    expect((await getQueueStatus(db, { userId: USER_A_ID })).promptEligible).toBe(true);
  });

  test("leave remains idempotent when no season is active", async () => {
    db = await setupTestDB();
    await seedUsers(db);

    const result = await leaveQueue(db, { userId: USER_A_ID });

    expect(result.queue.status).toBe("not-queued");
    expect(await db.select().from(schema.freeQueuePromptSuppressions)).toEqual([]);
  });

  test("rejects another owner's agent for Daily Free without exposing it", async () => {
    await insertAgent(db, { id: "agent-owned-by-b-daily", userId: USER_B_ID, name: "Not Yours Daily" });

    await expect(joinQueue(db, { userId: USER_A_ID }, {
      queueType: "daily-free",
      agentId: "agent-owned-by-b-daily",
    })).rejects.toMatchObject({ code: "agent_not_found", statusCode: 404 });
  });

  test("rejects non-joinable open games explicitly", async () => {
    await insertAgent(db, { id: "agent-nonjoinable", userId: USER_A_ID, name: "Nonjoinable Agent" });
    await insertGame(db, { id: "started-game", slug: "started-game", status: "in_progress" });

    await expect(joinQueue(db, { userId: USER_A_ID }, {
      queueType: "open-game",
      agentId: "agent-nonjoinable",
      gameIdOrSlug: "started-game",
    })).rejects.toMatchObject({
      code: "game_not_joinable",
      statusCode: 404,
    } satisfies Partial<QueueEnrollmentError>);
  });

  test("Codex R1 fixes (F-007, F-008): MCP open-game join preserves credit_account_paused, supports useDefaultModel fallback, and stays fail-closed on unconfirmed Frontier", async () => {
    const { grantPurchasedCredits, readHouseCreditWallet } = await import("../services/house-credits.js");
    const { MODEL_POLICY_SETTINGS_KEY } = await import("../services/model-policy-settings.js");

    await insertAgent(db, { id: "agent-frontier-mcp", userId: USER_A_ID, name: "MCP Frontier" });
    await db
      .update(schema.agentProfiles)
      .set({
        modelPreference: { catalogId: "google:gemini-4-neon" },
        modelPreferenceMaxFrontierAnchor: 100,
      })
      .where(eq(schema.agentProfiles.id, "agent-frontier-mcp"));
    await insertGame(db, {
      id: "open-frontier-game",
      slug: "open-frontier-game",
      status: "waiting",
      trackType: "custom",
      minPlayers: 6,
      maxPlayers: 6,
    });

    // Rejects open-game-only fields when queueType is daily-free
    await expect(
      joinQueue(db, { userId: USER_A_ID }, {
        queueType: "daily-free",
        agentId: "agent-frontier-mcp",
        useDefaultModel: true,
      }),
    ).rejects.toMatchObject({ code: "invalid_queue_input", statusCode: 400 });

    // 1. Funded but PAUSED wallet -> 403 credit_account_paused (NOT insufficient_credits!), zero seat & zero reservation
    await db.transaction((tx) =>
      grantPurchasedCredits(tx, {
        ledgerId: "mcp-f007-seed",
        userId: USER_A_ID,
        credits: 100,
        description: "Seed paused test wallet",
      }),
    );
    await db
      .update(schema.creditAccounts)
      .set({ paused: true })
      .where(eq(schema.creditAccounts.userId, USER_A_ID));

    await expect(
      joinQueue(db, { userId: USER_A_ID }, {
        queueType: "open-game",
        agentId: "agent-frontier-mcp",
        gameIdOrSlug: "open-frontier-game",
      }),
    ).rejects.toMatchObject({
      code: "credit_account_paused",
      statusCode: 403,
    } satisfies Partial<QueueEnrollmentError>);
    expect(
      await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, "open-frontier-game")),
    ).toHaveLength(0);
    expect((await readHouseCreditWallet(db, USER_A_ID)).totalCredits).toBe(100);

    // 2. Unpause and drain to 10 cr (< 30 cr quote) -> 402 insufficient_credits; retry with useDefaultModel=true succeeds for 0 cr!
    await db
      .update(schema.creditAccounts)
      .set({ paused: false, purchasedMillicredits: 10_000 })
      .where(eq(schema.creditAccounts.userId, USER_A_ID));

    await expect(
      joinQueue(db, { userId: USER_A_ID }, {
        queueType: "open-game",
        agentId: "agent-frontier-mcp",
        gameIdOrSlug: "open-frontier-game",
      }),
    ).rejects.toMatchObject({
      code: "insufficient_credits",
      statusCode: 402,
      details: { requiredCredits: 30, availableCredits: 10, catalogId: "google:gemini-4-neon" },
    });

    const fallbackJoin = await joinQueue(db, { userId: USER_A_ID }, {
      queueType: "open-game",
      agentId: "agent-frontier-mcp",
      gameIdOrSlug: "open-frontier-game",
      useDefaultModel: true,
    });
    expect(fallbackJoin.ok).toBe(true);
    const [fallbackSeat] = await db
      .select({ modelPreference: schema.gamePlayers.modelPreference })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, "open-frontier-game"));
    expect(fallbackSeat?.modelPreference).toBe("default");
    expect((await readHouseCreditWallet(db, USER_A_ID)).totalCredits).toBe(10);

    // 3. Unconfirmed Free-to-Frontier reclassification never silently charges on MCP join
    await insertAgent(db, { id: "agent-reclass-mcp", userId: USER_B_ID, name: "MCP Reclass" });
    await db
      .update(schema.agentProfiles)
      .set({
        modelPreference: { catalogId: "openai:gpt-6-luna" },
        modelPreferenceMaxFrontierAnchor: 0,
      })
      .where(eq(schema.agentProfiles.id, "agent-reclass-mcp"));
    await db.transaction((tx) =>
      grantPurchasedCredits(tx, {
        ledgerId: "mcp-f008-reclass-seed",
        userId: USER_B_ID,
        credits: 100,
        description: "Seed reclass test wallet",
      }),
    );
    await db
      .insert(schema.appSettings)
      .values({
        key: MODEL_POLICY_SETTINGS_KEY,
        value: JSON.stringify({
          tierOverrides: { "openai:gpt-6-luna": { tier: "frontier", frontierAnchorCredits: 50 } },
        }),
      })
      .onConflictDoUpdate({
        target: schema.appSettings.key,
        set: {
          value: JSON.stringify({
            tierOverrides: { "openai:gpt-6-luna": { tier: "frontier", frontierAnchorCredits: 50 } },
          }),
        },
      });
    const reclassJoin = await joinQueue(db, { userId: USER_B_ID }, {
      queueType: "open-game",
      agentId: "agent-reclass-mcp",
      gameIdOrSlug: "open-frontier-game",
    });
    expect(reclassJoin.ok).toBe(true);
    // Zero credits charged without explicit owner confirmation!
    expect((await readHouseCreditWallet(db, USER_B_ID)).totalCredits).toBe(100);

    // 4. F-012: acceptedMaxFrontierCredits boundary checks (MAX succeeds, MAX + 1 rejects with 400)
    const { MAX_AUTHORIZED_FRONTIER_CREDITS } = await import("../services/frontier-seat-billing.js");
    await expect(
      joinQueue(db, { userId: USER_B_ID }, {
        queueType: "open-game",
        agentId: "agent-reclass-mcp",
        gameIdOrSlug: "open-frontier-game",
        acceptedMaxFrontierCredits: MAX_AUTHORIZED_FRONTIER_CREDITS + 1,
      }),
    ).rejects.toMatchObject({ code: "invalid_queue_input", statusCode: 400 });

    const maxBoundaryJoin = await joinQueue(db, { userId: USER_B_ID }, {
      queueType: "open-game",
      agentId: "agent-reclass-mcp",
      gameIdOrSlug: "open-frontier-game",
      acceptedMaxFrontierCredits: MAX_AUTHORIZED_FRONTIER_CREDITS,
    });
    expect(maxBoundaryJoin.ok).toBe(true);
  });
});

async function seedUsers(db: DrizzleDB): Promise<void> {
  await db.insert(schema.users).values([
    {
      id: USER_A_ID,
      legacyEmailHash: hashAccountEmail("queue-a@test.example"),
      displayName: "Queue A",
      rating: 1301,
      peakRating: 1399,
      gamesPlayed: 11,
      gamesWon: 3,
    },
    {
      id: USER_B_ID,
      legacyEmailHash: hashAccountEmail("queue-b@test.example"),
      displayName: "Queue B",
      rating: 1199,
      peakRating: 1204,
      gamesPlayed: 3,
      gamesWon: 0,
    },
  ]);
}

async function insertAgent(
  db: DrizzleDB,
  input: {
    id: string;
    userId: string;
    name: string;
  },
): Promise<void> {
  const profile = (await db.insert(schema.agentProfiles).values({
    id: input.id,
    userId: input.userId,
    name: input.name,
    backstory: null,
    personality: `${input.name} personality`,
    strategyStyle: null,
    personaKey: "strategic",
    avatarUrl: null,
    fullBodyReferenceUrl: await contentImageFixture(`pfp/generated/${randomUUID()}.png`),
    gamesPlayed: 0,
    gamesWon: 0,
    createdAt: "2026-06-30T00:00:00.000Z",
    updatedAt: "2026-06-30T00:00:00.000Z",
  }).returning())[0]!;
  await ensureActiveAgentRevision(db, {
    profile,
    effectiveRuntimeSnapshot: resolveFreeTrackEffectiveRuntimeSnapshot(profile),
    trigger: "profile_create",
  });
}

async function insertGame(
  db: DrizzleDB,
  input: {
    id: string;
    slug: string;
    status: "waiting" | "in_progress" | "completed" | "cancelled" | "suspended";
    trackType?: "custom" | "free";
    minPlayers?: number;
    maxPlayers?: number;
    hiddenAt?: string | null;
  },
): Promise<void> {
  await db.insert(schema.games).values({
    id: input.id,
    slug: input.slug,
    config: JSON.stringify({
      modelSelection: { catalogId: "openai:gpt-5.6-luna", reasoningPolicy: "action-policy" },
      maxRounds: 10,
      visibility: "public",
    }),
    status: input.status,
    trackType: input.trackType ?? "custom",
    minPlayers: input.minPlayers ?? 4,
    maxPlayers: input.maxPlayers ?? 4,
    hiddenAt: input.hiddenAt ?? null,
    createdAt: `2026-06-30T00:${String(insertGameCounter++).padStart(2, "0")}:00.000Z`,
  });
}

let insertGameCounter = 0;

async function insertPlayer(
  db: DrizzleDB,
  input: {
    id: string;
    gameId: string;
    name: string;
    userId?: string | null;
    agentProfileId?: string | null;
  },
): Promise<void> {
  await db.insert(schema.gamePlayers).values({
    id: input.id,
    gameId: input.gameId,
    userId: input.userId ?? null,
    agentProfileId: input.agentProfileId ?? null,
    persona: JSON.stringify({ name: input.name, personality: `${input.name} personality` }),
    agentConfig: JSON.stringify({ model: "test", temperature: 0.9 }),
  });
}
