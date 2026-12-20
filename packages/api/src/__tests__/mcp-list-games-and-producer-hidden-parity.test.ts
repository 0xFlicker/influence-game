import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { GameState, MODEL_CATALOG } from "@influence/engine";
import { completedWerewolfResultsFixture } from "@influence/engine/fixtures/werewolf-results";
import { schema, type DrizzleDB } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { MCP_OAUTH_CLIENT_ID } from "../services/mcp-oauth.js";
import { listHouseGames, type HouseCatalogGame } from "../services/house-game-access.js";
import { exportProducerEvalDataset } from "../services/producer-eval-export.js";
import { houseContent } from "../game-mcp/house-contracts.js";
import { createProductionGameMcpServer } from "../game-mcp/server.js";
import type { GameMcpAuthContext } from "../game-mcp/auth.js";
import {
  createCompletedCanonicalEventFixture,
  insertCanonicalEventRows,
  insertOwner,
} from "./durable-run-test-utils.js";
import { createAcceptedTestProfile, setupTestDB } from "./test-utils.js";

const DEFAULT_MODEL_CONFIG = {
  providerManifest: [{ catalogId: MODEL_CATALOG[0]!.id }],
};

async function grantProducerRole(db: DrizzleDB, userId: string): Promise<string> {
  await seedRBAC(db);
  const [role] = await db
    .select({ id: schema.roles.id })
    .from(schema.roles)
    .where(eq(schema.roles.name, "producer"))
    .limit(1);
  if (!role) throw new Error("Missing seeded producer role");
  await db
    .insert(schema.userRoles)
    .values({ userId, roleId: role.id, grantedBy: "test" })
    .onConflictDoNothing();
  return role.id;
}

function makeAuth(
  userId: string,
  scopes: GameMcpAuthContext["scopes"],
): GameMcpAuthContext {
  return {
    userId,
    clientId: MCP_OAUTH_CLIENT_ID,
    resource: "http://127.0.0.1:3000/mcp",
    scope: scopes.join(" "),
    scopes,
    authProfile: scopes.includes("producer") ? "producer" : "subject",
    expiresAt: 1_900_000_000,
  };
}

describe("P0-1: paginated & filterable MCP list_games", () => {
  test("multi-page keyset cursor pagination is stable, deduplicated, excludes puzzler before pagination, and rejects malformed/mismatched cursors", async () => {
    const db = await setupTestDB();
    const creatorId = randomUUID();
    await db.insert(schema.users).values({ id: creatorId });

    // Insert 6 ordinary public games (including an identical createdAt tie) + 1 puzzler game
    const rows: Array<typeof schema.games.$inferInsert> = [
      {
        id: "g-01",
        slug: "slug-01",
        gameKind: "influence",
        status: "completed",
        createdAt: "2026-06-01T10:00:00.000Z",
        config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, visibility: "public" }),
        createdById: creatorId,
      },
      {
        id: "g-02a",
        slug: "slug-02a",
        gameKind: "werewolf",
        status: "completed",
        createdAt: "2026-06-02T10:00:00.000Z",
        config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, visibility: "public" }),
        createdById: creatorId,
      },
      {
        id: "g-02b",
        slug: "slug-02b",
        gameKind: "influence",
        status: "in_progress",
        createdAt: "2026-06-02T10:00:00.000Z",
        config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, visibility: "public" }),
        createdById: creatorId,
      },
      {
        id: "g-puzzler",
        slug: "slug-puzzler",
        gameKind: "puzzler",
        status: "completed",
        createdAt: "2026-06-03T10:00:00.000Z",
        config: JSON.stringify({ visibility: "public" }),
        createdById: creatorId,
      },
      {
        id: "g-04",
        slug: "slug-04",
        gameKind: "influence",
        status: "waiting",
        createdAt: "2026-06-04T10:00:00.000Z",
        config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, visibility: "public" }),
        createdById: creatorId,
      },
      {
        id: "g-05",
        slug: "slug-05",
        gameKind: "werewolf",
        status: "completed",
        createdAt: "2026-06-05T10:00:00.000Z",
        config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, visibility: "public" }),
        createdById: creatorId,
      },
      {
        id: "g-06",
        slug: "slug-06",
        gameKind: "influence",
        status: "completed",
        createdAt: "2026-06-06T10:00:00.000Z",
        config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, visibility: "public" }),
        createdById: creatorId,
      },
    ];
    await db.insert(schema.games).values(rows);

    const collected: HouseCatalogGame[] = [];
    let cursor: string | undefined;
    const limits = [2, 3, 2];
    let pageIndex = 0;

    while (true) {
      const page = await listHouseGames(
        db,
        { collection: "public", limit: limits[pageIndex] ?? 2, cursor },
        { userId: creatorId, producer: false },
      );
      houseContent("list_games", page);
      collected.push(...page.games);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
      pageIndex += 1;
      expect(pageIndex).toBeLessThan(10);
    }

    expect(collected.map((g) => g.id)).toEqual([
      "g-06",
      "g-05",
      "g-04",
      "g-02b",
      "g-02a",
      "g-01",
    ]);
    expect(new Set(collected.map((g) => g.id)).size).toBe(6);
    expect(collected.some((g) => g.id === "g-puzzler")).toBe(false);

    // Get a real first-page cursor to test tampering & binding mismatch
    const page1 = await listHouseGames(
      db,
      { collection: "public", limit: 2 },
      { userId: creatorId, producer: false },
    );
    expect(page1.nextCursor).not.toBeNull();

    // Malformed cursors must be rejected with invalid_cursor
    for (const badCursor of [
      "",
      "not-valid-base64!!!",
      Buffer.from("not-json").toString("base64url"),
      Buffer.from(JSON.stringify({ v: 2, createdAt: "2026-06-05", id: "g-05" })).toString("base64url"),
      Buffer.from(JSON.stringify({ v: 1, createdAt: "", id: "g-05" })).toString("base64url"),
    ]) {
      await expect(
        listHouseGames(
          db,
          { collection: "public", limit: 2, cursor: badCursor },
          { userId: creatorId, producer: false },
        ),
      ).rejects.toMatchObject({ code: "invalid_cursor" });
    }

    // Reusing cursor with a different filter must be rejected with invalid_cursor
    await expect(
      listHouseGames(
        db,
        { collection: "public", limit: 2, status: "completed", cursor: page1.nextCursor! },
        { userId: creatorId, producer: false },
      ),
    ).rejects.toMatchObject({ code: "invalid_cursor" });

    await expect(
      listHouseGames(
        db,
        { collection: "producer", limit: 2, cursor: page1.nextCursor! },
        { userId: creatorId, producer: true },
      ),
    ).rejects.toMatchObject({ code: "invalid_cursor" });
  });

  test("filters by status, seasonId (id & slug), trackType, formatId, visibility, createdAfter/createdBefore and enriches items with producer-only winner", async () => {
    const db = await setupTestDB();
    const ownerId = randomUUID();
    const otherUserId = randomUUID();
    await db.insert(schema.users).values([{ id: ownerId }, { id: otherUserId }]);

    const seasonId = randomUUID();
    await db.insert(schema.seasons).values({
      id: seasonId,
      slug: "season-alpha",
      name: "Season Alpha",
      status: "active",
      createdById: ownerId,
    });

    const wolfEvents = await completedWerewolfResultsFixture("wolves", "g-wolf-hidden");
    const wolfCompleted = wolfEvents.find((event) => event.type === "werewolf.completed");
    if (!wolfCompleted || wolfCompleted.type !== "werewolf.completed") {
      throw new Error("Missing werewolf.completed fixture event");
    }

    await db.insert(schema.games).values([
      {
        id: "g-season-public",
        slug: "season-public",
        gameKind: "influence",
        gameKernel: "format",
        status: "completed",
        trackType: "free",
        seasonId,
        maxPlayers: 8,
        createdAt: "2026-07-05T12:00:00.000Z",
        createdById: ownerId,
        config: JSON.stringify({
          ...DEFAULT_MODEL_CONFIG,
          visibility: "public",
          formatManifest: ["vote_bomb", "safety_bounce"],
        }),
      },
      {
        id: "g-classic-unlisted",
        slug: "classic-unlisted",
        gameKind: "influence",
        gameKernel: "classic",
        status: "waiting",
        trackType: "custom",
        seasonId: null,
        maxPlayers: 6,
        createdAt: "2026-07-10 15:30:00+00",
        createdById: ownerId,
        config: JSON.stringify({
          ...DEFAULT_MODEL_CONFIG,
          visibility: "unlisted",
        }),
      },
      {
        id: "g-other-unlisted",
        slug: "other-unlisted",
        gameKind: "influence",
        gameKernel: "format",
        status: "completed",
        trackType: "custom",
        seasonId: null,
        maxPlayers: 6,
        createdAt: "2026-07-11T12:00:00.000Z",
        createdById: otherUserId,
        config: JSON.stringify({
          ...DEFAULT_MODEL_CONFIG,
          visibility: "unlisted",
          formatManifest: ["two_names"],
        }),
      },
      {
        id: "g-wolf-hidden",
        slug: "wolf-hidden",
        gameKind: "werewolf",
        status: "completed",
        trackType: "custom",
        seasonId: null,
        maxPlayers: 7,
        createdAt: "2026-07-15T09:00:00.000Z",
        hiddenAt: "2026-07-16T00:00:00.000Z",
        createdById: ownerId,
        config: JSON.stringify({
          ...DEFAULT_MODEL_CONFIG,
          visibility: "public",
        }),
      },
    ]);

    // Add Influence winner for g-season-public and Werewolf outcome for g-wolf-hidden
    const winnerPlayerId = randomUUID();
    await db.insert(schema.gamePlayers).values({
      id: winnerPlayerId,
      gameId: "g-season-public",
      persona: JSON.stringify({ name: "Atlas" }),
      agentConfig: "{}",
    });
    await db.insert(schema.gameResults).values({
      id: randomUUID(),
      gameId: "g-season-public",
      winnerId: winnerPlayerId,
      roundsPlayed: 6,
      tokenUsage: "{}",
    });
    await db.insert(schema.werewolfEvents).values(
      wolfEvents.map((event) => ({ gameId: "g-wolf-hidden", sequence: event.sequence, event })),
    );

    // 1. Producer list includes enriched metadata + winner
    const producerAll = await listHouseGames(
      db,
      { collection: "producer", limit: 20 },
      { userId: ownerId, producer: true },
    );
    houseContent("list_games", producerAll);
    expect(producerAll.nextCursor).toBeNull();
    const byId = new Map(producerAll.games.map((g) => [g.id, g]));
    expect(byId.get("g-season-public")).toMatchObject({
      visibility: "public",
      trackType: "free",
      seasonId,
      formatManifest: ["vote_bomb", "safety_bounce"],
      playerCount: 8,
      winner: "Atlas",
    });
    expect(byId.get("g-season-public")?.modelLabel).toBeTruthy();
    expect(byId.get("g-classic-unlisted")).toMatchObject({
      visibility: "unlisted",
      trackType: "custom",
      seasonId: null,
      formatManifest: null,
      playerCount: 6,
      winner: null,
    });
    expect(byId.get("g-wolf-hidden")).toMatchObject({
      visibility: "hidden",
      trackType: "custom",
      seasonId: null,
      formatManifest: null,
      playerCount: 7,
      winner: wolfCompleted.payload.faction,
    });

    // 2. Spoiler-free invariant: public and mine MUST NOT include `winner`
    const publicList = await listHouseGames(
      db,
      { collection: "public", limit: 20 },
      { userId: ownerId, producer: false },
    );
    houseContent("list_games", publicList);
    expect(publicList.games.map((g) => g.id)).toEqual(["g-season-public"]);
    expect("winner" in publicList.games[0]!).toBe(false);

    const mineList = await listHouseGames(
      db,
      { collection: "mine", limit: 20 },
      { userId: ownerId, producer: false },
    );
    houseContent("list_games", mineList);
    // Excludes hidden game g-wolf-hidden and otherUserId's unlisted game
    expect(mineList.games.map((g) => g.id)).toEqual(["g-classic-unlisted", "g-season-public"]);
    for (const game of mineList.games) {
      expect("winner" in game).toBe(false);
    }

    // 3. Filter checks: seasonId by UUID and slug, unknown seasonId -> empty
    const bySeasonId = await listHouseGames(
      db,
      { collection: "producer", seasonId },
      { userId: ownerId, producer: true },
    );
    const bySeasonSlug = await listHouseGames(
      db,
      { collection: "producer", seasonId: "season-alpha" },
      { userId: ownerId, producer: true },
    );
    expect(bySeasonId.games.map((g) => g.id)).toEqual(["g-season-public"]);
    expect(bySeasonSlug.games.map((g) => g.id)).toEqual(["g-season-public"]);
    const unknownSeason = await listHouseGames(
      db,
      { collection: "public", seasonId: "no-such-season" },
      { userId: ownerId, producer: false },
    );
    expect(unknownSeason.games).toEqual([]);
    expect(unknownSeason.nextCursor).toBeNull();

    // 4. Filter by status and trackType
    const waitingCustom = await listHouseGames(
      db,
      { collection: "producer", status: "waiting", trackType: "custom" },
      { userId: ownerId, producer: true },
    );
    expect(waitingCustom.games.map((g) => g.id)).toEqual(["g-classic-unlisted"]);

    const freeGames = await listHouseGames(
      db,
      { collection: "producer", trackType: "free" },
      { userId: ownerId, producer: true },
    );
    expect(freeGames.games.map((g) => g.id)).toEqual(["g-season-public"]);

    // 5. Filter by formatId (canonical + surface alias); excludes classic and Werewolf
    const byCanonicalFormat = await listHouseGames(
      db,
      { collection: "producer", formatId: "vote_bomb" },
      { userId: ownerId, producer: true },
    );
    const bySurfaceFormat = await listHouseGames(
      db,
      { collection: "producer", formatId: "short_list" },
      { userId: ownerId, producer: true },
    );
    expect(byCanonicalFormat.games.map((g) => g.id)).toEqual(["g-season-public"]);
    expect(bySurfaceFormat.games.map((g) => g.id)).toEqual(["g-season-public"]);

    // 6. Filter by visibility in producer collection
    const hiddenOnly = await listHouseGames(
      db,
      { collection: "producer", visibility: "hidden" },
      { userId: ownerId, producer: true },
    );
    expect(hiddenOnly.games.map((g) => g.id)).toEqual(["g-wolf-hidden"]);

    const unlistedOnly = await listHouseGames(
      db,
      { collection: "producer", visibility: "unlisted" },
      { userId: ownerId, producer: true },
    );
    expect(unlistedOnly.games.map((g) => g.id)).toEqual(["g-other-unlisted", "g-classic-unlisted"]);

    // 7. Filter by createdAfter / createdBefore (handles space-separated timestamptz too)
    const midWindow = await listHouseGames(
      db,
      {
        collection: "producer",
        createdAfter: "2026-07-09T00:00:00Z",
        createdBefore: "2026-07-12T00:00:00Z",
      },
      { userId: ownerId, producer: true },
    );
    expect(midWindow.games.map((g) => g.id)).toEqual(["g-other-unlisted", "g-classic-unlisted"]);

    // Invalid ISO dates rejected cleanly
    for (const badDate of ["not-a-date", "2026-02-30T00:00:00Z", "2026-13-01"]) {
      await expect(
        listHouseGames(
          db,
          { collection: "public", createdAfter: badDate },
          { userId: ownerId, producer: false },
        ),
      ).rejects.toMatchObject({ code: "invalid_input" });
    }

    // 8. Security: non-producer cannot enumerate hidden or other users' unlisted games
    await expect(
      listHouseGames(
        db,
        { collection: "public", visibility: "hidden" },
        { userId: ownerId, producer: false },
      ),
    ).rejects.toMatchObject({ code: "not_accessible" });
    await expect(
      listHouseGames(
        db,
        { collection: "public", visibility: "unlisted" },
        { userId: ownerId, producer: false },
      ),
    ).rejects.toMatchObject({ code: "not_accessible" });
    await expect(
      listHouseGames(
        db,
        { collection: "mine", visibility: "hidden" },
        { userId: ownerId, producer: false },
      ),
    ).rejects.toMatchObject({ code: "not_accessible" });

    // Owner filtering mine with visibility:"unlisted" sees ONLY their own unlisted game, never otherUserId's
    const mineUnlisted = await listHouseGames(
      db,
      { collection: "mine", visibility: "unlisted" },
      { userId: ownerId, producer: false },
    );
    expect(mineUnlisted.games.map((g) => g.id)).toEqual(["g-classic-unlisted"]);

    // 9. Verify full JSON-RPC MCP transport for list_games pagination, filters, and error status
    await grantProducerRole(db, ownerId);
    const server = createProductionGameMcpServer(db);
    const rpcProdAuth = makeAuth(ownerId, ["games:read", "producer"]);
    const rpcPlayerAuth = makeAuth(otherUserId, ["games:read"]);

    const rpcPage1 = await server.handle(
      {
        jsonrpc: "2.0",
        id: "rpc-list-1",
        method: "tools/call",
        params: { name: "list_games", arguments: { collection: "producer", limit: 2 } },
      },
      rpcProdAuth,
    );
    expect(rpcPage1?.error).toBeUndefined();
    const page1Content = (rpcPage1?.result as {
      structuredContent: { games: HouseCatalogGame[]; nextCursor: string | null };
    }).structuredContent;
    expect(page1Content.games).toHaveLength(2);
    expect(page1Content.nextCursor).not.toBeNull();

    const rpcPage2 = await server.handle(
      {
        jsonrpc: "2.0",
        id: "rpc-list-2",
        method: "tools/call",
        params: {
          name: "list_games",
          arguments: { collection: "producer", limit: 2, cursor: page1Content.nextCursor! },
        },
      },
      rpcProdAuth,
    );
    expect(rpcPage2?.error).toBeUndefined();
    const page2Content = (rpcPage2?.result as {
      structuredContent: { games: HouseCatalogGame[]; nextCursor: string | null };
    }).structuredContent;
    expect(page2Content.games).toHaveLength(2);
    expect(page2Content.nextCursor).toBeNull();
    expect(
      [...page1Content.games, ...page2Content.games].map((g) => g.id),
    ).toEqual(["g-wolf-hidden", "g-other-unlisted", "g-classic-unlisted", "g-season-public"]);

    const rpcBadCursor = await server.handle(
      {
        jsonrpc: "2.0",
        id: "rpc-bad-cursor",
        method: "tools/call",
        params: { name: "list_games", arguments: { collection: "public", cursor: "bad!!!" } },
      },
      rpcPlayerAuth,
    );
    expect(rpcBadCursor?.error).toBeUndefined();
    expect(rpcBadCursor?.result).toMatchObject({
      isError: true,
      structuredContent: { status: "invalid_cursor" },
    });

    const rpcHiddenDenied = await server.handle(
      {
        jsonrpc: "2.0",
        id: "rpc-hidden-denied",
        method: "tools/call",
        params: { name: "list_games", arguments: { collection: "public", visibility: "hidden" } },
      },
      rpcPlayerAuth,
    );
    expect(rpcHiddenDenied?.error).toBeUndefined();
    expect(rpcHiddenDenied?.result).toMatchObject({
      isError: true,
      structuredContent: { status: "not_accessible" },
    });
  });
});

describe("P0-5: producer scope parity on hidden games", () => {
  test("active producer reads hidden game results and season receipts; non-producer and revoked producer are strictly blocked; puzzler remains blocked", async () => {
    const db = await setupTestDB();
    const producerUserId = randomUUID();
    const playerUserId = randomUUID();
    await db.insert(schema.users).values([
      { id: producerUserId, displayName: "Producer Op" },
      { id: playerUserId, displayName: "Regular Player" },
    ]);
    const producerRoleId = await grantProducerRole(db, producerUserId);

    const seasonId = randomUUID();
    await db.insert(schema.seasons).values({
      id: seasonId,
      slug: "season-hidden-parity",
      name: "Season Hidden Parity",
      status: "active",
      createdById: producerUserId,
    });

    const createdProfile = await createAcceptedTestProfile(
      db,
      { userId: playerUserId },
      { name: "Atlas Hidden", personality: "Calm strategist" },
    );
    const agentRevisionId = createdProfile.profile.currentRevisionId;
    if (!agentRevisionId) throw new Error("Missing agent revision");

    // Hidden completed Influence game in season with canonical events + receipt
    const hiddenInfluenceId = randomUUID();
    const hiddenInfluenceSlug = "hazy-sage-echo";
    await db.insert(schema.games).values({
      id: hiddenInfluenceId,
      slug: hiddenInfluenceSlug,
      gameKind: "influence",
      gameKernel: "format",
      status: "completed",
      trackType: "free",
      seasonId,
      maxPlayers: 4,
      createdAt: "2026-08-01T10:00:00.000Z",
      startedAt: "2026-08-01T10:05:00.000Z",
      endedAt: "2026-08-01T11:00:00.000Z",
      hiddenAt: "2026-08-02T00:00:00.000Z",
      config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, visibility: "public" }),
      createdById: producerUserId,
    });
    const influenceOwner = await insertOwner(db, hiddenInfluenceId);
    const influenceEvents = createCompletedCanonicalEventFixture(hiddenInfluenceId);
    await insertCanonicalEventRows(db, hiddenInfluenceId, influenceOwner, influenceEvents);

    await db.insert(schema.competitionReceipts).values({
      id: randomUUID(),
      seasonId,
      gameId: hiddenInfluenceId,
      ownerId: playerUserId,
      agentProfileId: createdProfile.profile.id,
      agentRevisionId,
      ownerDisplayNameSnapshot: "Regular Player",
      agentNameSnapshot: "Atlas Hidden",
      eligibilityStatus: "eligible",
      lobbySize: 4,
      placement: 1,
      basePoints: 100,
      fieldBonus: 12,
      totalPoints: 112,
      scoringPolicyVersion: "v1",
      earnedAt: "2026-08-01T11:00:00.000Z",
    });

    // Hidden completed Werewolf game
    const hiddenWolfId = randomUUID();
    const hiddenWolfSlug = "hidden-wolf-parity";
    await db.insert(schema.games).values({
      id: hiddenWolfId,
      slug: hiddenWolfSlug,
      gameKind: "werewolf",
      status: "completed",
      trackType: "custom",
      maxPlayers: 7,
      createdAt: "2026-08-01T12:00:00.000Z",
      startedAt: "2026-08-01T12:05:00.000Z",
      endedAt: "2026-08-01T12:30:00.000Z",
      hiddenAt: "2026-08-02T00:00:00.000Z",
      config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, visibility: "public" }),
      createdById: producerUserId,
    });
    const wolfEvents = await completedWerewolfResultsFixture("village", hiddenWolfId);
    await db.insert(schema.werewolfEvents).values(
      wolfEvents.map((event) => ({ gameId: hiddenWolfId, sequence: event.sequence, event })),
    );

    // Hidden Puzzler game (must remain inaccessible even to producer!)
    const hiddenPuzzlerId = randomUUID();
    await db.insert(schema.games).values({
      id: hiddenPuzzlerId,
      slug: "hidden-puzzler-blocked",
      gameKind: "puzzler",
      status: "completed",
      config: "{}",
      hiddenAt: "2026-08-02T00:00:00.000Z",
      createdById: producerUserId,
    });

    const server = createProductionGameMcpServer(db);
    const producerAuth = makeAuth(producerUserId, ["games:read", "producer"]);
    const nonProducerAuth = makeAuth(playerUserId, ["games:read"]);

    // 1. Active producer succeeds on read_game_results for hidden Influence & Werewolf games
    const prodInfluenceRes = await server.handle(
      {
        jsonrpc: "2.0",
        id: "prod-inf-results",
        method: "tools/call",
        params: { name: "read_game_results", arguments: { gameIdOrSlug: hiddenInfluenceSlug } },
      },
      producerAuth,
    );
    expect(prodInfluenceRes?.error).toBeUndefined();
    const prodInfResult = prodInfluenceRes?.result as {
      isError?: boolean;
      structuredContent: { gameKind: string; result: { game: { id: string; slug: string } } };
    };
    expect(prodInfResult.isError).toBeUndefined();
    expect(prodInfResult.structuredContent.gameKind).toBe("influence");
    expect(prodInfResult.structuredContent.result.game.id).toBe(hiddenInfluenceId);

    const prodWolfRes = await server.handle(
      {
        jsonrpc: "2.0",
        id: "prod-wolf-results",
        method: "tools/call",
        params: { name: "read_game_results", arguments: { gameIdOrSlug: hiddenWolfSlug } },
      },
      producerAuth,
    );
    expect(prodWolfRes?.error).toBeUndefined();
    const prodWolfResult = prodWolfRes?.result as {
      isError?: boolean;
      structuredContent: { gameKind: string; result: { game: { id: string } } };
    };
    expect(prodWolfResult.isError).toBeUndefined();
    expect(prodWolfResult.structuredContent.gameKind).toBe("werewolf");
    expect(prodWolfResult.structuredContent.result.game.id).toBe(hiddenWolfId);

    // 2. Active producer succeeds on read_season_game_receipts for hidden Influence game
    const prodReceiptsRes = await server.handle(
      {
        jsonrpc: "2.0",
        id: "prod-receipts",
        method: "tools/call",
        params: {
          name: "read_season_game_receipts",
          arguments: { seasonIdOrSlug: "season-hidden-parity", gameIdOrSlug: hiddenInfluenceSlug },
        },
      },
      producerAuth,
    );
    expect(prodReceiptsRes?.error).toBeUndefined();
    const prodReceiptsPayload = JSON.parse(
      ((prodReceiptsRes?.result as { content: Array<{ text: string }> }).content[0]!).text,
    ) as { schemaVersion: number; receipts: Array<{ gameId: string; totalPoints: number }> };
    expect(prodReceiptsPayload.schemaVersion).toBe(2);
    expect(prodReceiptsPayload.receipts).toHaveLength(1);
    expect(prodReceiptsPayload.receipts[0]).toMatchObject({
      gameId: hiddenInfluenceId,
      totalPoints: 112,
    });

    // 3. Active producer is STILL strictly blocked from hidden Puzzler game
    const prodPuzzlerRes = await server.handle(
      {
        jsonrpc: "2.0",
        id: "prod-puzzler",
        method: "tools/call",
        params: { name: "read_game_results", arguments: { gameIdOrSlug: "hidden-puzzler-blocked" } },
      },
      producerAuth,
    );
    expect(prodPuzzlerRes?.error).toBeUndefined();
    expect(prodPuzzlerRes?.result).toMatchObject({
      isError: true,
      structuredContent: { status: "not_accessible" },
    });

    // 4. Non-producer (games:read) is strictly blocked on hidden Influence & Werewolf results + receipts
    for (const slug of [hiddenInfluenceSlug, hiddenWolfSlug]) {
      const deniedResults = await server.handle(
        {
          jsonrpc: "2.0",
          id: `nonprod-results-${slug}`,
          method: "tools/call",
          params: { name: "read_game_results", arguments: { gameIdOrSlug: slug } },
        },
        nonProducerAuth,
      );
      expect(deniedResults?.error).toBeUndefined();
      expect(deniedResults?.result).toMatchObject({
        isError: true,
        structuredContent: { status: "not_accessible" },
      });
    }

    const deniedReceipts = await server.handle(
      {
        jsonrpc: "2.0",
        id: "nonprod-receipts",
        method: "tools/call",
        params: {
          name: "read_season_game_receipts",
          arguments: { seasonIdOrSlug: "season-hidden-parity", gameIdOrSlug: hiddenInfluenceSlug },
        },
      },
      nonProducerAuth,
    );
    expect(deniedReceipts?.error).toBeDefined();
    expect(deniedReceipts?.error?.message).toContain("Season or game not found");

    // 5. Revoking DB producer role immediately strips hidden-game parity even with a games:read+producer token
    await db
      .delete(schema.userRoles)
      .where(
        and(
          eq(schema.userRoles.userId, producerUserId),
          eq(schema.userRoles.roleId, producerRoleId),
        ),
      );

    const revokedResults = await server.handle(
      {
        jsonrpc: "2.0",
        id: "revoked-results",
        method: "tools/call",
        params: { name: "read_game_results", arguments: { gameIdOrSlug: hiddenInfluenceSlug } },
      },
      producerAuth,
    );
    expect(revokedResults?.error).toBeUndefined();
    expect(revokedResults?.result).toMatchObject({
      isError: true,
      structuredContent: { status: "not_accessible" },
    });

    const revokedReceipts = await server.handle(
      {
        jsonrpc: "2.0",
        id: "revoked-receipts",
        method: "tools/call",
        params: {
          name: "read_season_game_receipts",
          arguments: { seasonIdOrSlug: "season-hidden-parity", gameIdOrSlug: hiddenInfluenceSlug },
        },
      },
      producerAuth,
    );
    expect(revokedReceipts?.error).toBeDefined();
    expect(revokedReceipts?.error?.message).toContain("Season or game not found");

    const revokedList = await server.handle(
      {
        jsonrpc: "2.0",
        id: "revoked-list",
        method: "tools/call",
        params: { name: "list_games", arguments: { collection: "producer" } },
      },
      producerAuth,
    );
    expect(revokedList?.error).toBeUndefined();
    expect(revokedList?.result).toMatchObject({
      isError: true,
      structuredContent: { status: "not_accessible" },
    });
  });

  test("sorts mixed timestamp formats chronologically, preserves microsecond filter precision, honors canonical format manifests, and aligns hidden visibility filtering", async () => {
    const db = await setupTestDB();
    const ownerId = randomUUID();
    const producerId = randomUUID();
    await db.insert(schema.users).values([
      { id: ownerId, handle: "edgeowner" },
      { id: producerId, handle: "edgeproducer" },
    ]);

    const canonicalManifestGameId = "g-canonical-manifest";
    await db.insert(schema.games).values([
      {
        id: "g-ts-space-later",
        slug: "ts-space-later",
        gameKind: "influence",
        gameKernel: "classic",
        status: "completed",
        config: JSON.stringify(DEFAULT_MODEL_CONFIG),
        createdAt: "2026-07-10 15:30:00+00",
      },
      {
        id: "g-ts-offset-tie",
        slug: "ts-offset-tie",
        gameKind: "influence",
        gameKernel: "classic",
        status: "completed",
        config: JSON.stringify(DEFAULT_MODEL_CONFIG),
        createdAt: "2026-07-10T17:30:00+02:00",
      },
      {
        id: "g-ts-iso-earlier",
        slug: "ts-iso-earlier",
        gameKind: "influence",
        gameKernel: "classic",
        status: "completed",
        config: JSON.stringify(DEFAULT_MODEL_CONFIG),
        createdAt: "2026-07-10T09:00:00.123456Z",
      },
      {
        id: "g-ts-date-only",
        slug: "ts-date-only",
        gameKind: "influence",
        gameKernel: "classic",
        status: "completed",
        config: JSON.stringify(DEFAULT_MODEL_CONFIG),
        createdAt: "2026-07-10",
      },
      {
        id: canonicalManifestGameId,
        slug: "canonical-manifest-game",
        gameKind: "influence",
        gameKernel: "format",
        status: "completed",
        // Config deliberately differs from canonical game.roster_initialized manifest.
        config: JSON.stringify({
          ...DEFAULT_MODEL_CONFIG,
          formatManifest: ["two_names"],
        }),
        createdAt: "2026-07-09T12:00:00Z",
      },
      {
        id: "g-malformed-config",
        slug: "malformed-config-hidden",
        gameKind: "influence",
        gameKernel: "classic",
        status: "completed",
        config: '{"visibility":"private"}',
        hiddenAt: null,
        createdAt: "2026-07-08T12:00:00Z",
        createdById: ownerId,
      },
      {
        id: "g-ts-malformed",
        slug: "ts-malformed-historical",
        gameKind: "influence",
        gameKernel: "classic",
        status: "completed",
        config: JSON.stringify(DEFAULT_MODEL_CONFIG),
        createdAt: "not-a-timestamp",
      },
    ]);

    // Seed canonical game.roster_initialized with ["vote_bomb"] for canonicalManifestGameId.
    const ownerEpoch = await insertOwner(db, canonicalManifestGameId);
    const state = new GameState(
      [
        { id: "p-a", name: "Atlas" },
        { id: "p-b", name: "Vera" },
      ],
      {
        gameId: canonicalManifestGameId,
        formatManifest: ["vote_bomb"],
        now: () => 1_752_062_400_000,
      },
    );
    await insertCanonicalEventRows(db, canonicalManifestGameId, ownerEpoch, state.getCanonicalEvents());

    // F-008: Multi-page chronological traversal across mixed timestamp formats & malformed timestamps.
    const traversed: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await listHouseGames(
        db,
        { collection: "producer", limit: 2, cursor },
        { userId: producerId, producer: true },
      );
      traversed.push(...page.games.map((g) => g.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(traversed).toEqual([
      "g-ts-space-later", // 2026-07-10T15:30:00Z (id > g-ts-offset-tie in C collation)
      "g-ts-offset-tie",  // 2026-07-10T15:30:00Z
      "g-ts-iso-earlier", // 2026-07-10T09:00:00.123456Z
      "g-ts-date-only",   // 2026-07-10T00:00:00Z
      canonicalManifestGameId, // 2026-07-09T12:00:00Z
      "g-malformed-config", // 2026-07-08T12:00:00Z
      "g-ts-malformed",   // undated -> -infinity
    ]);

    // F-009: Microsecond precision inclusive createdBefore / createdAfter & timezone offset.
    const exactMicro = await listHouseGames(
      db,
      {
        collection: "public",
        createdAfter: "2026-07-10T11:00:00.123456+02:00",
        createdBefore: "2026-07-10T09:00:00.123456Z",
      },
      { userId: ownerId, producer: false },
    );
    expect(exactMicro.games.map((g) => g.id)).toEqual(["g-ts-iso-earlier"]);

    const oneMicroEarlier = await listHouseGames(
      db,
      {
        collection: "public",
        createdAfter: "2026-07-10T09:00:00.123450Z",
        createdBefore: "2026-07-10T09:00:00.123455Z",
      },
      { userId: ownerId, producer: false },
    );
    expect(oneMicroEarlier.games).toEqual([]);

    await expect(
      listHouseGames(
        db,
        {
          collection: "public",
          createdAfter: "2026-07-10T09:00:00.123457Z",
          createdBefore: "2026-07-10T09:00:00.123456Z",
        },
        { userId: ownerId, producer: false },
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // F-007: Canonical formatManifest authority overrides config in both projection and formatId filter.
    const byCanonicalBomb = await listHouseGames(
      db,
      { collection: "public", formatId: "vote_bomb" },
      { userId: ownerId, producer: false },
    );
    expect(byCanonicalBomb.games.map((g) => ({ id: g.id, formatManifest: g.formatManifest }))).toEqual([
      { id: canonicalManifestGameId, formatManifest: ["vote_bomb"] },
    ]);
    const byStaleConfigFormat = await listHouseGames(
      db,
      { collection: "public", formatId: "two_names" },
      { userId: ownerId, producer: false },
    );
    expect(byStaleConfigFormat.games).toEqual([]);

    // F-011: Malformed config with hiddenAt=null is labeled "hidden" AND returned by visibility="hidden",
    // while excluded from unlisted, public, and mine collections.
    const producerHidden = await listHouseGames(
      db,
      { collection: "producer", visibility: "hidden" },
      { userId: producerId, producer: true },
    );
    expect(producerHidden.games.map((g) => ({ id: g.id, visibility: g.visibility }))).toEqual([
      { id: "g-malformed-config", visibility: "hidden" },
    ]);
    const producerUnlisted = await listHouseGames(
      db,
      { collection: "producer", visibility: "unlisted" },
      { userId: producerId, producer: true },
    );
    expect(producerUnlisted.games).toEqual([]);
    const ownerMine = await listHouseGames(
      db,
      { collection: "mine" },
      { userId: ownerId, producer: false },
    );
    expect(ownerMine.games.some((g) => g.id === "g-malformed-config")).toBe(false);
    const publicList = await listHouseGames(
      db,
      { collection: "public" },
      { userId: ownerId, producer: false },
    );
    expect(publicList.games.some((g) => g.id === "g-malformed-config")).toBe(false);

    // F-011 empty-string hiddenAt: non-null empty string must classify and filter as hidden everywhere.
    await db.insert(schema.games).values({
      id: "g-empty-hidden-at",
      slug: "empty-hidden-at-game",
      gameKind: "influence",
      gameKernel: "classic",
      status: "completed",
      config: JSON.stringify(DEFAULT_MODEL_CONFIG),
      hiddenAt: "",
      createdAt: "2026-07-08T11:00:00Z",
      createdById: ownerId,
    });
    const producerUnfiltered = await listHouseGames(
      db,
      { collection: "producer", limit: 20 },
      { userId: producerId, producer: true },
    );
    expect(producerUnfiltered.games.find((g) => g.id === "g-empty-hidden-at")?.visibility).toBe("hidden");
    const producerHiddenWithEmpty = await listHouseGames(
      db,
      { collection: "producer", visibility: "hidden" },
      { userId: producerId, producer: true },
    );
    expect(producerHiddenWithEmpty.games.map((g) => g.id)).toEqual([
      "g-malformed-config",
      "g-empty-hidden-at",
    ]);
    const publicWithoutEmptyHidden = await listHouseGames(
      db,
      { collection: "public" },
      { userId: ownerId, producer: false },
    );
    expect(publicWithoutEmptyHidden.games.some((g) => g.id === "g-empty-hidden-at")).toBe(false);
    const mineWithoutEmptyHidden = await listHouseGames(
      db,
      { collection: "mine" },
      { userId: ownerId, producer: false },
    );
    expect(mineWithoutEmptyHidden.games.some((g) => g.id === "g-empty-hidden-at")).toBe(false);
    const exportedEmptyHidden = await exportProducerEvalDataset(db, { limit: 20 });
    expect(exportedEmptyHidden.games.find((g) => g.id === "g-empty-hidden-at")?.visibility).toBe("hidden");
  });

  test("sparse format-filtered pagination traverses multiple 100-row batches cleanly without losing cursor continuity (F-014)", async () => {
    const db = await setupTestDB();
    const userId = randomUUID();
    await db.insert(schema.users).values({ id: userId, handle: "sparseviewer" });

    // Seed 110 non-matching format games (newest) followed by 2 matching vote_bomb games (oldest)
    // so formatId="vote_bomb" with limit=1 must scan past the first 100-row batch.
    const bulkGames = Array.from({ length: 110 }, (_, index) => {
      const minute = String(Math.floor(index / 60)).padStart(2, "0");
      const second = String(index % 60).padStart(2, "0");
      return {
        id: `g-sparse-miss-${String(index).padStart(3, "0")}`,
        slug: `sparse-miss-${String(index).padStart(3, "0")}`,
        gameKind: "influence" as const,
        gameKernel: "format" as const,
        status: "waiting" as const,
        config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, formatManifest: ["two_names"] }),
        createdAt: `2026-08-10T10:${minute}:${second}Z`,
      };
    });
    await db.insert(schema.games).values([
      ...bulkGames,
      {
        id: "g-sparse-hit-1",
        slug: "sparse-hit-1",
        gameKind: "influence",
        gameKernel: "format",
        status: "waiting",
        config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, formatManifest: ["vote_bomb"] }),
        createdAt: "2026-08-09T12:00:00Z",
      },
      {
        id: "g-sparse-hit-2",
        slug: "sparse-hit-2",
        gameKind: "influence",
        gameKernel: "format",
        status: "waiting",
        config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, formatManifest: ["vote_bomb"] }),
        createdAt: "2026-08-09T11:00:00Z",
      },
    ]);

    const page1 = await listHouseGames(
      db,
      { collection: "public", formatId: "vote_bomb", limit: 1 },
      { userId, producer: false },
    );
    expect(page1.games.map((g) => ({ id: g.id, formatManifest: g.formatManifest }))).toEqual([
      { id: "g-sparse-hit-1", formatManifest: ["vote_bomb"] },
    ]);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await listHouseGames(
      db,
      { collection: "public", formatId: "vote_bomb", limit: 1, cursor: page1.nextCursor! },
      { userId, producer: false },
    );
    expect(page2.games.map((g) => ({ id: g.id, formatManifest: g.formatManifest }))).toEqual([
      { id: "g-sparse-hit-2", formatManifest: ["vote_bomb"] },
    ]);
    expect(page2.nextCursor).toBeNull();
  });

  test("producer list_games resolves completed winners from validated canonical authority and never falls back to stale game_results on invalid history", async () => {
    const db = await setupTestDB();
    const producerId = randomUUID();
    await db.insert(schema.users).values({ id: producerId, handle: "canonicalwinnerprod" });

    // 1. Completed Influence game with valid canonical events (canonical winner = "Atlas")
    //    AND a stale legacy game_results row pointing to a DIFFERENT winner ("Stale Legacy")
    //    AND a stale game_watch_state_summaries row pointing to another winner ("Stale Summary").
    const canonicalGameId = "g-canonical-winner";
    const corruptGameId = "g-corrupt-canonical";
    const legacyGameId = "g-legacy-no-events";
    const corruptWolfId = "g-corrupt-werewolf";

    await db.insert(schema.games).values([
      {
        id: canonicalGameId,
        slug: "canonical-winner-game",
        gameKind: "influence",
        gameKernel: "format",
        status: "completed",
        createdAt: "2026-09-04T10:00:00.000Z",
        startedAt: "2026-09-04T10:01:00.000Z",
        endedAt: "2026-09-04T10:30:00.000Z",
        config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, visibility: "public" }),
        createdById: producerId,
      },
      {
        id: corruptGameId,
        slug: "corrupt-canonical-game",
        gameKind: "influence",
        gameKernel: "format",
        status: "completed",
        createdAt: "2026-09-03T10:00:00.000Z",
        startedAt: "2026-09-03T10:01:00.000Z",
        endedAt: "2026-09-03T10:30:00.000Z",
        config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, visibility: "public" }),
        createdById: producerId,
      },
      {
        id: legacyGameId,
        slug: "legacy-no-events-game",
        gameKind: "influence",
        gameKernel: "classic",
        status: "completed",
        createdAt: "2026-09-02T10:00:00.000Z",
        startedAt: "2026-09-02T10:01:00.000Z",
        endedAt: "2026-09-02T10:30:00.000Z",
        config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, visibility: "public" }),
        createdById: producerId,
      },
      {
        id: corruptWolfId,
        slug: "corrupt-werewolf-game",
        gameKind: "werewolf",
        status: "completed",
        createdAt: "2026-09-01T10:00:00.000Z",
        startedAt: "2026-09-01T10:01:00.000Z",
        endedAt: "2026-09-01T10:30:00.000Z",
        config: JSON.stringify({ ...DEFAULT_MODEL_CONFIG, visibility: "public" }),
        createdById: producerId,
      },
    ]);

    // Seed valid canonical events for canonicalGameId (winner: "Atlas")
    const canonicalOwner = await insertOwner(db, canonicalGameId);
    const canonicalEvents = createCompletedCanonicalEventFixture(canonicalGameId);
    await insertCanonicalEventRows(db, canonicalGameId, canonicalOwner, canonicalEvents);

    // Seed stale game_results + stale watch summary on canonicalGameId
    const stalePlayerId = randomUUID();
    await db.insert(schema.gamePlayers).values({
      id: stalePlayerId,
      gameId: canonicalGameId,
      persona: JSON.stringify({ name: "Stale Legacy" }),
      agentConfig: "{}",
    });
    await db.insert(schema.gameResults).values({
      id: randomUUID(),
      gameId: canonicalGameId,
      winnerId: stalePlayerId,
      roundsPlayed: 4,
      tokenUsage: "{}",
    });
    await db.insert(schema.gameWatchStateSummaries).values({
      gameId: canonicalGameId,
      slug: "canonical-winner-game",
      status: "completed",
      source: "durable_projection",
      currentRound: 4,
      currentPhase: "END",
      totalPlayers: 4,
      alivePlayers: 1,
      eliminatedPlayers: 3,
      winnerName: "Stale Summary",
      updatedAt: "2026-09-04T10:31:00.000Z",
    });

    // Seed corrupt canonical event log (tampered eventHash) + legacy game_results on corruptGameId
    const corruptOwner = await insertOwner(db, corruptGameId);
    const corruptEvents = createCompletedCanonicalEventFixture(corruptGameId);
    await insertCanonicalEventRows(db, corruptGameId, corruptOwner, corruptEvents);
    await db
      .update(schema.gameEvents)
      .set({ eventHash: "0".repeat(64) })
      .where(and(eq(schema.gameEvents.gameId, corruptGameId), eq(schema.gameEvents.sequence, 1)));

    const corruptLegacyWinnerId = randomUUID();
    await db.insert(schema.gamePlayers).values({
      id: corruptLegacyWinnerId,
      gameId: corruptGameId,
      persona: JSON.stringify({ name: "Corrupt Fallback" }),
      agentConfig: "{}",
    });
    await db.insert(schema.gameResults).values({
      id: randomUUID(),
      gameId: corruptGameId,
      winnerId: corruptLegacyWinnerId,
      roundsPlayed: 4,
      tokenUsage: "{}",
    });

    // Seed legacy completed Influence game with ZERO canonical events + valid game_results
    const legacyWinnerId = randomUUID();
    await db.insert(schema.gamePlayers).values({
      id: legacyWinnerId,
      gameId: legacyGameId,
      persona: JSON.stringify({ name: "Legacy Champion" }),
      agentConfig: "{}",
    });
    await db.insert(schema.gameResults).values({
      id: randomUUID(),
      gameId: legacyGameId,
      winnerId: legacyWinnerId,
      roundsPlayed: 5,
      tokenUsage: "{}",
    });

    // Seed corrupt Werewolf game: only a bare werewolf.completed event without valid history
    const wolfFixture = await completedWerewolfResultsFixture("wolves", corruptWolfId);
    const bareWolfCompleted = wolfFixture.find((event) => event.type === "werewolf.completed");
    if (!bareWolfCompleted) throw new Error("Missing werewolf.completed fixture");
    await db.insert(schema.werewolfEvents).values({
      gameId: corruptWolfId,
      sequence: bareWolfCompleted.sequence,
      event: bareWolfCompleted,
    });

    const listed = await listHouseGames(
      db,
      { collection: "producer", limit: 20 },
      { userId: producerId, producer: true },
    );
    houseContent("list_games", listed);
    const byId = new Map(listed.games.map((g) => [g.id, g]));

    expect(byId.get(canonicalGameId)?.winner).toBe("Atlas");
    expect(byId.get(corruptGameId)?.winner).toBeNull();
    expect(byId.get(legacyGameId)?.winner).toBe("Legacy Champion");
    expect(byId.get(corruptWolfId)?.winner).toBeNull();

    // Verify exact parity with exportProducerEvalDataset
    const exported = await exportProducerEvalDataset(db, { limit: 20 });
    const exportedById = new Map(exported.games.map((g) => [g.id, g]));
    expect(exportedById.get(canonicalGameId)?.winner?.name).toBe("Atlas");
    expect(exportedById.get(corruptGameId)?.winner).toBeNull();
    expect(exportedById.get(legacyGameId)?.winner?.name).toBe("Legacy Champion");
    expect(exportedById.get(corruptWolfId)?.winner).toBeNull();
  });
});
