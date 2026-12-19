import { beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { gameModelPolicy, GameState } from "@influence/engine";
import { startWerewolf, werewolfConfig, type WerewolfPlayer } from "@influence/engine/werewolf";
import { schema, type DrizzleDB } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { setupTestDB } from "../__tests__/test-utils.js";
import { insertCanonicalEventRows, insertOwner } from "../__tests__/durable-run-test-utils.js";
import {
  classifyAgentTier,
  computeSeatFallbackStats,
  loadGameEvalSeatsMap,
  OFFICIAL_HOUSE_OWNER_HANDLE,
  resolveBackstorySource,
  resolveSeatPersonaKey,
} from "./eval-seat-identity.js";
import { readGameModelRouting } from "./game-model-routing.js";
import { storeFields } from "./payload-storage.js";
import { createWerewolfHousePlayers } from "./werewolf-games.js";

describe("eval-seat-identity pure helpers", () => {
  test("classifies 3-tier agent identity canonically", () => {
    expect(classifyAgentTier(null, null)).toEqual({
      agentTier: "house_filler",
      isBareArchetype: true,
    });
    expect(classifyAgentTier("profile-official", OFFICIAL_HOUSE_OWNER_HANDLE)).toEqual({
      agentTier: "house_official",
      isBareArchetype: false,
    });
    expect(classifyAgentTier("profile-official", " TheHouse ")).toEqual({
      agentTier: "house_official",
      isBareArchetype: false,
    });
    expect(classifyAgentTier("profile-user", "alice")).toEqual({
      agentTier: "user_custom",
      isBareArchetype: false,
    });
    expect(classifyAgentTier("profile-deleted-owner", null)).toEqual({
      agentTier: "user_custom",
      isBareArchetype: false,
    });
  });

  test("resolves backstorySource across Influence, Werewolf, canonical cast, and legacy spares", () => {
    expect(resolveBackstorySource({
      gameKind: "influence",
      agentProfileId: "profile-1",
      seatName: "Maya",
    })).toBe("custom_owner_persona");

    expect(resolveBackstorySource({
      gameKind: "werewolf",
      agentProfileId: "profile-1",
      seatName: "Maya",
    })).toBe("custom_owner_persona");

    expect(resolveBackstorySource({
      gameKind: "werewolf",
      agentProfileId: null,
      seatName: "Atlas",
    })).toBe("werewolf_house_blurb");

    for (const castName of ["Atlas", "Vera", "Finn", "Rune", "Vex"]) {
      expect(resolveBackstorySource({
        gameKind: "influence",
        agentProfileId: null,
        seatName: castName,
      })).toBe("house_cast_backstory");
    }

    for (const spareName of ["Orion", "Thane", "Zara", "Dax", "Luna"]) {
      expect(resolveBackstorySource({
        gameKind: "influence",
        agentProfileId: null,
        seatName: spareName,
      })).toBe("house_empty_spare");
    }

    expect(resolveBackstorySource({
      gameKind: "influence",
      agentProfileId: null,
      seatName: "   ",
    })).toBe("unknown");
  });

  test("resolves personaKey from explicit field, profile, or legacy archetype personality", () => {
    expect(resolveSeatPersonaKey({ personaKey: "Broker" })).toBe("broker");
    expect(resolveSeatPersonaKey({ profilePersonaKey: "Provocateur" })).toBe("provocateur");
    expect(resolveSeatPersonaKey({ personaPersonality: "diplomat" })).toBe("diplomat");
    expect(resolveSeatPersonaKey({ personaPersonality: "A custom prose personality blurb" })).toBeNull();
  });

  test("computes fallback purity, fallbackRate, and actualPrimaryModel accurately", () => {
    expect(computeSeatFallbackStats({
      requestedModelId: "openai:gpt-6-luna",
      reportEntry: null,
    })).toEqual({
      requestedModelId: "openai:gpt-6-luna",
      actualPrimaryModel: null,
      totalCalls: 0,
      fallbackCalls: 0,
      fallbackRate: null,
      fallbackPure: null,
    });

    // 1 / 40 = 0.025 < 0.05 => fallbackPure: true
    expect(computeSeatFallbackStats({
      requestedModelId: "openai:gpt-6-luna",
      reportEntry: {
        accepted: 40,
        preferred: 39,
        actualRoutes: { "openai:gpt-6-luna": 39, "xai:grok-4.3": 1 },
      },
    })).toEqual({
      requestedModelId: "openai:gpt-6-luna",
      actualPrimaryModel: "openai:gpt-6-luna",
      totalCalls: 40,
      fallbackCalls: 1,
      fallbackRate: 0.025,
      fallbackPure: true,
    });

    // Exact 5% boundary (1 / 20 = 0.05) => fallbackPure: false
    expect(computeSeatFallbackStats({
      requestedModelId: "anthropic:claude-sonnet-5-5",
      reportEntry: {
        accepted: 20,
        preferred: 19,
        actualRoutes: { "anthropic:claude-sonnet-5-5": 19, "xai:grok-4.3": 1 },
      },
    })).toEqual({
      requestedModelId: "anthropic:claude-sonnet-5-5",
      actualPrimaryModel: "anthropic:claude-sonnet-5-5",
      totalCalls: 20,
      fallbackCalls: 1,
      fallbackRate: 0.05,
      fallbackPure: false,
    });

    // Silent 100% fallback (Claude Haiku -> xai:grok-4.3)
    expect(computeSeatFallbackStats({
      requestedModelId: "anthropic:claude-haiku-5-5",
      reportEntry: {
        accepted: 26,
        preferred: 0,
        actualRoutes: { "xai:grok-4.3": 26 },
      },
    })).toEqual({
      requestedModelId: "anthropic:claude-haiku-5-5",
      actualPrimaryModel: "xai:grok-4.3",
      totalCalls: 26,
      fallbackCalls: 26,
      fallbackRate: 1,
      fallbackPure: false,
    });
  });
});

describe("readGameModelRouting P0-3 seat identity and Werewolf House-fill integration", () => {
  let db: DrizzleDB;

  beforeEach(async () => {
    db = await setupTestDB();
    await seedRBAC(db);
    await db.insert(schema.users).values([
      { id: "admin-user", handle: "adminop" },
      { id: "house-official-user", handle: "thehouse", displayName: "The House" },
      { id: "player-owner-user", handle: "miloowner", displayName: "Milo Owner" },
    ]);
    const [sysopRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "sysop"));
    await db.insert(schema.userRoles).values({ userId: "admin-user", roleId: sysopRole!.id });
    await db.insert(schema.agentProfiles).values([
      {
        id: "profile-milo",
        userId: "player-owner-user",
        name: "Milo Ledger",
        personality: "Methodical analyst",
        personaKey: "observer",
      },
      {
        id: "profile-house-official",
        userId: "house-official-user",
        name: "House Envoy",
        personality: "Official House showcase strategist",
        personaKey: "strategic",
      },
    ]);
  });

  async function recordAttemptCall(input: {
    gameId: string;
    ownerEpoch: string;
    actorId: string;
    actorName: string;
    preferredCatalogId: string;
    actualCatalogId: string;
    index: number;
  }) {
    const callId = `call-${input.gameId}-${input.actorId}-${input.index}`;
    const attemptId = `attempt-${input.gameId}-${input.actorId}-${input.index}`;
    await db.insert(schema.providerLogicalCalls).values(
      await storeFields({
        id: callId,
        gameId: input.gameId,
        actorId: input.actorId,
        actorName: input.actorName,
        actorRole: "player",
        action: "vote",
        preferredCatalogId: input.preferredCatalogId,
        acceptedAttemptId: attemptId,
        acceptedCatalogId: input.actualCatalogId,
        acceptedValue: { ok: true },
        acceptedValueSha256: `sha256:${"c".repeat(64)}`,
        acceptedAt: "2026-10-01T00:00:01.000Z",
        semanticCoordinate: { version: 1, kind: "phase_call", phase: "VOTE", round: input.index, canonicalEventSequence: input.index, callSlot: 1 },
        semanticCoordinateHash: `sha256:${callId}`,
      }, { acceptedValue: "json-gzip" }),
    );
    await db.insert(schema.providerCallAttempts).values({
      id: attemptId,
      logicalCallId: callId,
      gameId: input.gameId,
      ownerEpoch: input.ownerEpoch,
      attemptOrdinal: 1,
      transportAttemptId: randomUUID(),
      reservationHash: `sha256:${"a".repeat(64)}`,
      terminalHash: `sha256:${"b".repeat(64)}`,
      providerProfileId: input.actualCatalogId.split(":")[0]!,
      catalogId: input.actualCatalogId,
      modelName: input.actualCatalogId.split(":")[1]!,
      transport: "responses",
      status: "terminal",
      startedAt: "2026-10-01T00:00:00.000Z",
      completedAt: "2026-10-01T00:00:01.000Z",
      outcomeKind: "usable",
      disposition: "accepted",
    });
  }

  test("includes Werewolf House-character fills from werewolf_lobby_seats in waiting lobbies", async () => {
    const gameId = randomUUID();
    const policy = gameModelPolicy({ providerManifest: [{ catalogId: "openai:gpt-6-luna" }] });
    await db.insert(schema.games).values({
      id: gameId,
      slug: "ww-waiting-house-fills",
      gameKind: "werewolf",
      status: "waiting",
      minPlayers: 8,
      maxPlayers: 8,
      config: JSON.stringify({ modelRouting: policy, preset: "two_wolves", visibility: "public" }),
    });

    const houseFills = createWerewolfHousePlayers(
      [{ name: "Milo Ledger", personaKey: "observer" }, { name: "House Envoy", personaKey: "strategic" }],
      6,
    );
    await db.insert(schema.werewolfLobbySeats).values([
      {
        id: "seat-custom",
        gameId,
        agentProfileId: "profile-milo",
        modelPreference: "default",
        houseCharacter: null,
        joinedAt: "2026-10-01T00:00:01.000Z",
      },
      {
        id: "seat-official",
        gameId,
        agentProfileId: "profile-house-official",
        modelPreference: "default",
        houseCharacter: null,
        joinedAt: "2026-10-01T00:00:02.000Z",
      },
      ...houseFills.map((player, index) => ({
        id: player.id,
        gameId,
        agentProfileId: null,
        modelPreference: "default" as const,
        houseCharacter: {
          name: player.name,
          gender: player.gender,
          personality: player.personality,
          backstory: player.backstory,
          strategy: player.strategy,
          avatarUrl: player.avatarUrl,
          fullBodyReferenceUrl: player.fullBodyReferenceUrl,
          personaKey: player.personaKey,
        },
        joinedAt: `2026-10-01T00:00:0${index + 3}.000Z`,
      })),
    ]);

    const routing = await readGameModelRouting(db, "admin-user", gameId);
    expect(routing.seats).toHaveLength(8);
    expect(routing.seats.map((seat) => seat.seatOrder)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(routing.seats[0]).toMatchObject({
      id: "seat-custom",
      name: "Milo Ledger",
      agentTier: "user_custom",
      isBareArchetype: false,
      agentProfileId: "profile-milo",
      ownerHandle: "miloowner",
      personaKey: "observer",
      backstorySource: "custom_owner_persona",
      requestedModelId: "openai:gpt-6-luna",
      actualPrimaryModel: null,
      totalCalls: 0,
      fallbackCalls: 0,
      fallbackRate: null,
      fallbackPure: null,
    });
    expect(routing.seats[1]).toMatchObject({
      id: "seat-official",
      name: "House Envoy",
      agentTier: "house_official",
      isBareArchetype: false,
      agentProfileId: "profile-house-official",
      ownerHandle: "thehouse",
      personaKey: "strategic",
      backstorySource: "custom_owner_persona",
    });
    for (const fillerSeat of routing.seats.slice(2)) {
      expect(fillerSeat).toMatchObject({
        agentTier: "house_filler",
        isBareArchetype: true,
        agentProfileId: null,
        ownerHandle: null,
        backstorySource: "werewolf_house_blurb",
        requestedModelId: "openai:gpt-6-luna",
      });
      expect(fillerSeat.personaKey).toBeTruthy();
    }
  });

  test("quick-amber-horn regression: recovers all 7 Werewolf House fills from werewolf.started even when omitted from werewolf_lobby_seats", async () => {
    const gameId = randomUUID();
    const miloSeatId = "seat-milo-quick-amber-horn";
    const houseFillPlayers: WerewolfPlayer[] = [
      { id: "ww-echo", name: "Echo", personality: "Quiet watcher", backstory: "", strategy: "Observe", avatarUrl: null, personaKey: "observer" },
      { id: "ww-nyx", name: "Nyx", personality: "Contrarian", backstory: "", strategy: "Challenge", avatarUrl: null, personaKey: "contrarian" },
      { id: "ww-finn", name: "Finn", personality: "Honest", backstory: "", strategy: "Truth", avatarUrl: null, personaKey: "honest" },
      { id: "ww-luna", name: "Luna", personality: "Legacy spare", backstory: "", strategy: "Balance", avatarUrl: null, personaKey: "social" },
      { id: "ww-vera", name: "Vera", personality: "Deceptive", backstory: "", strategy: "Misdirect", avatarUrl: null, personaKey: "deceptive" },
      { id: "ww-rex", name: "Rex", personality: "Aggressive", backstory: "", strategy: "Press", avatarUrl: null, personaKey: "aggressive" },
      { id: "ww-iris", name: "Iris", personality: "Legacy spare", backstory: "", strategy: "Watch", avatarUrl: null, personaKey: "diplomat" },
    ];
    const allPlayers: WerewolfPlayer[] = [
      {
        id: miloSeatId,
        agentProfileId: "profile-milo",
        name: "Milo Ledger",
        personality: "Methodical analyst",
        backstory: "Custom backstory",
        strategy: "Custom strategy",
        avatarUrl: null,
        personaKey: "observer",
      },
      ...houseFillPlayers,
    ];
    const startedEvent = startWerewolf(gameId, allPlayers, werewolfConfig("two_wolves", 10), "seed-quick-amber-horn");

    const basePolicy = gameModelPolicy({ providerManifest: [{ catalogId: "openai:gpt-6-luna" }] });
    await db.insert(schema.games).values({
      id: gameId,
      slug: "quick-amber-horn-regression",
      gameKind: "werewolf",
      status: "completed",
      minPlayers: 8,
      maxPlayers: 8,
      config: JSON.stringify({ modelRouting: basePolicy, preset: "two_wolves", visibility: "public" }),
    });
    // Reproduce exact production bug: ONLY Milo Ledger exists in werewolf_lobby_seats.
    await db.insert(schema.werewolfLobbySeats).values({
      id: miloSeatId,
      gameId,
      agentProfileId: "profile-milo",
      modelPreference: "default",
      houseCharacter: null,
    });
    await db.insert(schema.werewolfEvents).values({
      gameId,
      sequence: 1,
      event: startedEvent,
    });

    const wwOwnerEpoch = await insertOwner(db, gameId);
    // Record clean calls for Echo and a 100% silent fallback for Nyx.
    await recordAttemptCall({
      gameId,
      ownerEpoch: wwOwnerEpoch,
      actorId: "ww-echo",
      actorName: "Echo",
      preferredCatalogId: "openai:gpt-6-luna",
      actualCatalogId: "openai:gpt-6-luna",
      index: 1,
    });
    await recordAttemptCall({
      gameId,
      ownerEpoch: wwOwnerEpoch,
      actorId: "ww-nyx",
      actorName: "Nyx",
      preferredCatalogId: "openai:gpt-6-luna",
      actualCatalogId: "xai:grok-4.3",
      index: 1,
    });

    const routing = await readGameModelRouting(db, "admin-user", "quick-amber-horn-regression");
    expect(routing.seats).toHaveLength(8);
    expect(routing.seats.map((seat) => seat.name)).toEqual([
      "Milo Ledger",
      "Echo",
      "Nyx",
      "Finn",
      "Luna",
      "Vera",
      "Rex",
      "Iris",
    ]);
    expect(routing.seats.map((seat) => seat.seatOrder)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(routing.seats[0]).toMatchObject({
      agentTier: "user_custom",
      isBareArchetype: false,
      ownerHandle: "miloowner",
      backstorySource: "custom_owner_persona",
    });
    expect(routing.seats[1]).toMatchObject({
      id: "ww-echo",
      agentTier: "house_filler",
      isBareArchetype: true,
      personaKey: "observer",
      backstorySource: "werewolf_house_blurb",
      requestedModelId: "openai:gpt-6-luna",
      actualPrimaryModel: "openai:gpt-6-luna",
      totalCalls: 1,
      fallbackCalls: 0,
      fallbackRate: 0,
      fallbackPure: true,
    });
    expect(routing.seats[2]).toMatchObject({
      id: "ww-nyx",
      agentTier: "house_filler",
      isBareArchetype: true,
      personaKey: "contrarian",
      requestedModelId: "openai:gpt-6-luna",
      actualPrimaryModel: "xai:grok-4.3",
      totalCalls: 1,
      fallbackCalls: 1,
      fallbackRate: 1,
      fallbackPure: false,
    });
  });

  test("emits 3-tier Influence seat identity, backstorySource, and silent fallback purity", async () => {
    const gameId = randomUUID();
    const policy = gameModelPolicy({
      providerManifest: [{ catalogId: "openai:gpt-6-luna" }],
    });
    policy.overrides["seat-haiku"] = { catalogId: "anthropic:claude-haiku-5-5" };
    await db.insert(schema.games).values({
      id: gameId,
      slug: "influence-3tier-routing",
      gameKind: "influence",
      gameKernel: "format",
      status: "completed",
      config: JSON.stringify({ modelRouting: policy, visibility: "public" }),
    });
    await db.insert(schema.gamePlayers).values([
      {
        id: "seat-haiku",
        gameId,
        userId: "player-owner-user",
        agentProfileId: "profile-milo",
        persona: JSON.stringify({ name: "Milo Ledger", personality: "Custom prose", personaKey: "observer" }),
        modelPreference: "default",
        agentConfig: JSON.stringify({ temperature: 0.7 }),
        joinedAt: "2026-10-02T00:00:01.000Z",
      },
      {
        id: "seat-official",
        gameId,
        userId: "house-official-user",
        agentProfileId: "profile-house-official",
        persona: JSON.stringify({ name: "House Envoy", personality: "Official prose", personaKey: "strategic" }),
        modelPreference: "default",
        agentConfig: JSON.stringify({ temperature: 0.7 }),
        joinedAt: "2026-10-02T00:00:02.000Z",
      },
      {
        id: "seat-atlas",
        gameId,
        userId: null,
        agentProfileId: null,
        persona: JSON.stringify({ name: "Atlas", personality: "strategic", personaKey: "strategic" }),
        modelPreference: "default",
        agentConfig: JSON.stringify({ temperature: 0.7 }),
        joinedAt: "2026-10-02T00:00:03.000Z",
      },
      {
        id: "seat-thane",
        gameId,
        userId: null,
        agentProfileId: null,
        persona: JSON.stringify({ name: "Thane", personality: "loyalist" }),
        modelPreference: "default",
        agentConfig: JSON.stringify({ temperature: 0.7 }),
        joinedAt: "2026-10-02T00:00:04.000Z",
      },
    ]);

    const infOwnerEpoch = await insertOwner(db, gameId);
    for (let i = 1; i <= 5; i++) {
      await recordAttemptCall({
        gameId,
        ownerEpoch: infOwnerEpoch,
        actorId: "seat-haiku",
        actorName: "Milo Ledger",
        preferredCatalogId: "anthropic:claude-haiku-5-5",
        actualCatalogId: "xai:grok-4.3",
        index: i,
      });
    }
    for (let i = 1; i <= 4; i++) {
      await recordAttemptCall({
        gameId,
        ownerEpoch: infOwnerEpoch,
        actorId: "seat-atlas",
        actorName: "Atlas",
        preferredCatalogId: "openai:gpt-6-luna",
        actualCatalogId: "openai:gpt-6-luna",
        index: i,
      });
    }

    const routing = await readGameModelRouting(db, "admin-user", gameId);
    expect(routing.seats).toHaveLength(4);
    expect(routing.seats[0]).toMatchObject({
      id: "seat-haiku",
      seatOrder: 0,
      agentTier: "user_custom",
      isBareArchetype: false,
      ownerHandle: "miloowner",
      personaKey: "observer",
      backstorySource: "custom_owner_persona",
      requestedModelId: "anthropic:claude-haiku-5-5",
      actualPrimaryModel: "xai:grok-4.3",
      totalCalls: 5,
      fallbackCalls: 5,
      fallbackRate: 1,
      fallbackPure: false,
    });
    expect(routing.seats[1]).toMatchObject({
      id: "seat-official",
      seatOrder: 1,
      agentTier: "house_official",
      isBareArchetype: false,
      ownerHandle: "thehouse",
      personaKey: "strategic",
      backstorySource: "custom_owner_persona",
      totalCalls: 0,
      fallbackRate: null,
      fallbackPure: null,
    });
    expect(routing.seats[2]).toMatchObject({
      id: "seat-atlas",
      seatOrder: 2,
      agentTier: "house_filler",
      isBareArchetype: true,
      ownerHandle: null,
      personaKey: "strategic",
      backstorySource: "house_cast_backstory",
      requestedModelId: "openai:gpt-6-luna",
      actualPrimaryModel: "openai:gpt-6-luna",
      totalCalls: 4,
      fallbackCalls: 0,
      fallbackRate: 0,
      fallbackPure: true,
    });
    expect(routing.seats[3]).toMatchObject({
      id: "seat-thane",
      seatOrder: 3,
      agentTier: "house_filler",
      isBareArchetype: true,
      ownerHandle: null,
      personaKey: "loyalist",
      backstorySource: "house_empty_spare",
      totalCalls: 0,
      fallbackPure: null,
    });
  });

  test("preserves frozen seat names after profile rename for started games and reflects renames for waiting lobbies", async () => {
    const ownerId = randomUUID();
    const profileId = randomUUID();
    const completedInfId = randomUUID();
    const waitingInfId = randomUUID();
    const completedWwId = randomUUID();

    await db.insert(schema.users).values({ id: ownerId, handle: "renamer", displayName: "Renamer" });
    await db.insert(schema.agentProfiles).values({
      id: profileId,
      userId: ownerId,
      name: "Original Champion",
      personality: "Sharp and composed",
      strategyStyle: "Play smart.",
      personaKey: "strategic",
    });

    await db.insert(schema.games).values([
      {
        id: completedInfId,
        slug: "rename-inf-completed",
        gameKind: "influence",
        gameKernel: "format",
        status: "completed",
        config: JSON.stringify({ modelRouting: gameModelPolicy({}) }),
      },
      {
        id: waitingInfId,
        slug: "rename-inf-waiting",
        gameKind: "influence",
        gameKernel: "format",
        status: "waiting",
        config: JSON.stringify({ modelRouting: gameModelPolicy({}) }),
      },
      {
        id: completedWwId,
        slug: "rename-ww-completed",
        gameKind: "werewolf",
        status: "completed",
        config: JSON.stringify({ modelRouting: gameModelPolicy({}) }),
      },
    ]);

    await db.insert(schema.gamePlayers).values([
      {
        id: "inf-comp-seat",
        gameId: completedInfId,
        userId: ownerId,
        agentProfileId: profileId,
        persona: JSON.stringify({ name: "Original Champion", personality: "Sharp", personaKey: "strategic" }),
        modelPreference: "default",
        agentConfig: "{}",
        joinedAt: "2026-10-01T00:00:01Z",
      },
      {
        id: "inf-wait-seat",
        gameId: waitingInfId,
        userId: ownerId,
        agentProfileId: profileId,
        persona: JSON.stringify({ name: "Original Champion", personality: "Sharp", personaKey: "strategic" }),
        modelPreference: "default",
        agentConfig: "{}",
        joinedAt: "2026-10-01T00:00:01Z",
      },
    ]);

    const infEpoch = await insertOwner(db, completedInfId);
    const infState = new GameState([{ id: "inf-comp-seat", name: "Original Champion" }], {
      gameId: completedInfId,
      now: () => 1_760_000_000_000,
    });
    await insertCanonicalEventRows(db, completedInfId, infEpoch, infState.getCanonicalEvents());

    const wwPlayers: WerewolfPlayer[] = [
      { id: "ww-comp-seat", name: "Original Champion", agentProfileId: profileId, personality: "Sharp", backstory: "", strategy: "Lead", avatarUrl: null, personaKey: "strategic" },
      ...createWerewolfHousePlayers([{ name: "Original Champion", personaKey: "strategic" }], 7).map((house, index) => ({
        id: `ww-house-${index}`,
        name: house.name,
        personality: house.personality,
        backstory: house.backstory,
        strategy: house.strategy,
        avatarUrl: null,
        personaKey: house.personaKey,
      })),
    ];
    await db.insert(schema.werewolfLobbySeats).values({
      id: "ww-comp-seat",
      gameId: completedWwId,
      agentProfileId: profileId,
      modelPreference: "default",
      joinedAt: "2026-10-01T00:00:01Z",
    });
    const wwStart = startWerewolf(
      completedWwId,
      wwPlayers,
      werewolfConfig("two_wolves", 10),
      "rename-ww-seed",
    );
    await db.insert(schema.werewolfEvents).values({
      gameId: completedWwId,
      sequence: wwStart.sequence,
      event: wwStart,
    });

    // Rename the profile after completion.
    await db
      .update(schema.agentProfiles)
      .set({ name: "Renamed Later" })
      .where(eq(schema.agentProfiles.id, profileId));

    const loaded = await loadGameEvalSeatsMap(db, [
      { id: completedInfId, gameKind: "influence", status: "completed", config: JSON.stringify({ modelRouting: gameModelPolicy({}) }) },
      { id: waitingInfId, gameKind: "influence", status: "waiting", config: JSON.stringify({ modelRouting: gameModelPolicy({}) }) },
      { id: completedWwId, gameKind: "werewolf", status: "completed", config: JSON.stringify({ modelRouting: gameModelPolicy({}) }) },
    ]);

    expect(loaded.get(completedInfId)?.seats[0]?.name).toBe("Original Champion");
    expect(loaded.get(completedWwId)?.seats[0]?.name).toBe("Original Champion");
    expect(loaded.get(waitingInfId)?.seats[0]?.name).toBe("Renamed Later");
  });

  test("orders started Influence seats by canonical game.roster_initialized order even when joinedAt timestamps tie", async () => {
    const startedGameId = randomUUID();
    const waitingGameId = randomUUID();
    const tiedJoinedAt = "2026-10-02T00:00:00.000Z";

    await db.insert(schema.games).values([
      {
        id: startedGameId,
        slug: "roster-order-started",
        gameKind: "influence",
        gameKernel: "format",
        status: "in_progress",
        config: JSON.stringify({ modelRouting: gameModelPolicy({}) }),
      },
      {
        id: waitingGameId,
        slug: "roster-order-waiting",
        gameKind: "influence",
        gameKernel: "format",
        status: "waiting",
        config: JSON.stringify({ modelRouting: gameModelPolicy({}) }),
      },
    ]);

    // Insert DB rows with identical joinedAt where lexicographic ID order is a < b < c.
    for (const gameId of [startedGameId, waitingGameId]) {
      await db.insert(schema.gamePlayers).values([
        {
          id: `${gameId}-seat-a`,
          gameId,
          persona: JSON.stringify({ name: "Atlas", personality: "strategic", personaKey: "strategic" }),
          modelPreference: "default",
          agentConfig: "{}",
          joinedAt: tiedJoinedAt,
        },
        {
          id: `${gameId}-seat-b`,
          gameId,
          persona: JSON.stringify({ name: "Vera", personality: "deceptive", personaKey: "deceptive" }),
          modelPreference: "default",
          agentConfig: "{}",
          joinedAt: tiedJoinedAt,
        },
        {
          id: `${gameId}-seat-c`,
          gameId,
          persona: JSON.stringify({ name: "Finn", personality: "honest", personaKey: "honest" }),
          modelPreference: "default",
          agentConfig: "{}",
          joinedAt: tiedJoinedAt,
        },
      ]);
    }
    // Insert a stale extra game_players row on the started game that is NOT in the canonical roster.
    await db.insert(schema.gamePlayers).values({
      id: `${startedGameId}-seat-stale`,
      gameId: startedGameId,
      persona: JSON.stringify({ name: "Stale Ghost", personality: "honest", personaKey: "honest" }),
      modelPreference: "default",
      agentConfig: "{}",
      joinedAt: tiedJoinedAt,
    });

    // Canonical roster order deliberately reverses DB ID order: c, a, b (and excludes seat-stale).
    const ownerEpoch = await insertOwner(db, startedGameId);
    const state = new GameState(
      [
        { id: `${startedGameId}-seat-c`, name: "Finn" },
        { id: `${startedGameId}-seat-a`, name: "Atlas" },
        { id: `${startedGameId}-seat-b`, name: "Vera" },
      ],
      { gameId: startedGameId, now: () => 1_760_000_000_000 },
    );
    await insertCanonicalEventRows(db, startedGameId, ownerEpoch, state.getCanonicalEvents());

    const loaded = await loadGameEvalSeatsMap(db, [
      { id: startedGameId, gameKind: "influence", status: "in_progress", config: JSON.stringify({ modelRouting: gameModelPolicy({}) }) },
      { id: waitingGameId, gameKind: "influence", status: "waiting", config: JSON.stringify({ modelRouting: gameModelPolicy({}) }) },
    ]);

    expect(loaded.get(startedGameId)?.seats.map((seat) => ({ id: seat.id, seatOrder: seat.seatOrder }))).toEqual([
      { id: `${startedGameId}-seat-c`, seatOrder: 0 },
      { id: `${startedGameId}-seat-a`, seatOrder: 1 },
      { id: `${startedGameId}-seat-b`, seatOrder: 2 },
    ]);
    expect(loaded.get(startedGameId)?.seats.some((seat) => seat.id.endsWith("-seat-stale"))).toBe(false);
    expect(loaded.get(waitingGameId)?.seats.map((seat) => ({ id: seat.id, seatOrder: seat.seatOrder }))).toEqual([
      { id: `${waitingGameId}-seat-a`, seatOrder: 0 },
      { id: `${waitingGameId}-seat-b`, seatOrder: 1 },
      { id: `${waitingGameId}-seat-c`, seatOrder: 2 },
    ]);
  });
});
