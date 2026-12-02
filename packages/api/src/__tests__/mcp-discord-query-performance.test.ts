import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { eq } from "drizzle-orm";
import { completedWerewolfResultsFixture } from "@influence/engine/fixtures/werewolf-results";
import { schema, type DrizzleDB } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { discordRead } from "../game-mcp/discord-reads.js";
import { ProductionGameMcpReadModel } from "../game-mcp/read-model.js";
import {
  createGameMcpEligibilityResolver,
  gameMcpToolNeedsModerationRole,
  gameMcpToolNeedsProducerRole,
  gameMcpToolNeedsRetrospectiveRecoveryAccess,
} from "../game-mcp/tool-authorization.js";
import type { DiscordGrant } from "../game-mcp/discord-turn.js";
import {
  readDiscordRoleWork,
  resolveDiscordLinkedAccount,
} from "../services/discord-verification.js";
import { UnsupportedHouseGameError } from "../services/house-game-kind-guard.js";
import { readMatchNarrativePage } from "../services/match-narrative-read-model.js";
import { MCP_OAUTH_CLIENT_ID } from "../services/mcp-oauth.js";
import { PrivateTraceReadModel } from "../services/private-trace-read-model.js";
import { PRIVATE_TRACE_EVIDENCE_TYPE, PROVIDER_ATTEMPT_EVIDENCE_TYPE } from "../services/private-trace-writer.js";
import {
  createCanonicalEventFixture,
  insertCanonicalEventRows,
  insertOwner,
  withJuryWinner,
} from "./durable-run-test-utils.js";
import { setupTestDB } from "./test-utils.js";

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  "postgresql://influence:influence@127.0.0.1:54320/influence_test";

const GUILD_ID = "1521918107554152468";
const ROOM_ID = "1521921716224393437";
const DM_ID = "1521921716224393438";
const ALICE_DISCORD = "1521921716224393439";
const BOB_DISCORD = "1521921716224393440";
const MSG_ID = "1521921716224393441";
const SECRET = "mcp-discord-perf-secret".repeat(3);

let db: DrizzleDB;
let counterClient: ReturnType<typeof postgres> | null = null;
let counterDb: DrizzleDB;
let queries: string[] = [];
let tracking = false;

function trackQueries<T>(fn: () => Promise<T>): Promise<{ result: T; queries: string[] }> {
  queries = [];
  tracking = true;
  return fn().then(
    (result) => {
      tracking = false;
      return { result, queries: [...queries] };
    },
    (error) => {
      tracking = false;
      throw error;
    },
  );
}

function makeGrant(overrides: Partial<DiscordGrant> = {}): DiscordGrant {
  return {
    discordId: ALICE_DISCORD,
    guildId: GUILD_ID,
    channelId: ROOM_ID,
    messageId: MSG_ID,
    kind: "room",
    connectionId: "00000000-0000-4000-8000-000000000001",
    userId: "alice",
    publicId: "pub-alice",
    lane: "room",
    expires: Date.now() + 60_000,
    ...overrides,
  };
}

describe("MCP and Discord read query performance and parity", () => {
  beforeEach(async () => {
    db = await setupTestDB();
    await seedRBAC(db);
    if (!counterClient) {
      counterClient = postgres(TEST_DATABASE_URL, { max: 2, onnotice: () => {} });
      counterDb = drizzle(counterClient, {
        schema,
        logger: {
          logQuery(query) {
            if (tracking) queries.push(query);
          },
        },
      }) as DrizzleDB;
    }
    await db.insert(schema.users).values([
      { id: "alice", displayName: "Alice" },
      { id: "bob", displayName: "Bob" },
      { id: "deleted-user", displayName: "Deleted" },
      { id: "svc-user", displayName: "Service" },
      { id: "zero-wallet", displayName: "Zero", walletAddress: "0x0000000000000000000000000000000000000000" },
    ]);
    await db.insert(schema.servicePrincipals).values({
      userId: "svc-user",
    });
    const [producerRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "producer"));
    const [modRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "moderator"));
    await db.insert(schema.userRoles).values([
      { userId: "alice", roleId: producerRole!.id },
      { userId: "alice", roleId: modRole!.id },
    ]);
    await db.insert(schema.discordConnections).values([
      { id: "00000000-0000-4000-8000-000000000001", userId: "alice", discordId: ALICE_DISCORD, guildId: GUILD_ID, username: "alice" },
      { id: "00000000-0000-4000-8000-000000000002", userId: "bob", discordId: BOB_DISCORD, guildId: GUILD_ID, username: "bob" },
      { id: "00000000-0000-4000-8000-000000000003", userId: "deleted-user", discordId: "1521921716224393442", guildId: GUILD_ID, username: "del" },
      { id: "00000000-0000-4000-8000-000000000004", userId: "svc-user", discordId: "1521921716224393443", guildId: GUILD_ID, username: "svc" },
      { id: "00000000-0000-4000-8000-000000000005", userId: "zero-wallet", discordId: "1521921716224393444", guildId: GUILD_ID, username: "zero" },
    ]);
    await db.update(schema.users).set({ deletedAt: "2026-01-01T00:00:00.000Z" }).where(eq(schema.users.id, "deleted-user"));
    await db.insert(schema.agentProfiles).values([
      { id: "agent-a", userId: "alice", name: "Alice Agent", personality: "sharp" },
      { id: "agent-b", userId: "bob", name: "Bob Agent", personality: "calm" },
    ]);
  });

  afterAll(async () => {
    if (counterClient) {
      await counterClient.end({ timeout: 2 });
      counterClient = null;
    }
  });

  test("discord list_games filters visibility and malformed configs in SQL with LIMIT/OFFSET", async () => {
    const baseTime = Date.parse("2026-06-01T00:00:00.000Z");
    const rows = Array.from({ length: 24 }, (_, index) => ({
      id: `pub-${String(index).padStart(2, "0")}`,
      slug: `pub-${String(index).padStart(2, "0")}`,
      gameKind: "influence" as const,
      status: "completed" as const,
      createdAt: new Date(baseTime + index * 1000).toISOString(),
      config: index % 2 === 0 ? "{}" : JSON.stringify({ visibility: "public" }),
    }));
    await db.insert(schema.games).values([
      ...rows,
      { id: "unlisted-1", slug: "unlisted-1", gameKind: "influence", status: "completed", createdAt: new Date(baseTime + 30_000).toISOString(), config: JSON.stringify({ visibility: "unlisted" }) },
      { id: "hidden-1", slug: "hidden-1", gameKind: "influence", status: "completed", createdAt: new Date(baseTime + 31_000).toISOString(), hiddenAt: "2026-06-02T00:00:00.000Z", config: "{}" },
      { id: "bad-json", slug: "bad-json", gameKind: "influence", status: "completed", createdAt: new Date(baseTime + 32_000).toISOString(), config: "{not valid json" },
      { id: "bad-array", slug: "bad-array", gameKind: "influence", status: "completed", createdAt: new Date(baseTime + 33_000).toISOString(), config: "[]" },
      { id: "bad-vis-null", slug: "bad-vis-null", gameKind: "influence", status: "completed", createdAt: new Date(baseTime + 34_000).toISOString(), config: JSON.stringify({ visibility: null }) },
      { id: "bad-vis-priv", slug: "bad-vis-priv", gameKind: "influence", status: "completed", createdAt: new Date(baseTime + 35_000).toISOString(), config: JSON.stringify({ visibility: "private" }) },
    ]);

    const roomGrant = makeGrant({ lane: "room" });
    const page1 = await trackQueries(() =>
      discordRead(counterDb, roomGrant, SECRET, "list_games", {}) as Promise<{ games: Array<{ id: string }>; nextAfter: number | null }>,
    );
    expect(page1.queries).toHaveLength(1);
    expect(page1.queries[0]!.toLowerCase()).toContain("limit");
    expect(page1.result.games).toHaveLength(20);
    expect(page1.result.games[0]!.id).toBe("pub-23");
    expect(page1.result.games.at(-1)!.id).toBe("pub-04");
    expect(page1.result.nextAfter).toBe(20);

    const page2 = await trackQueries(() =>
      discordRead(counterDb, roomGrant, SECRET, "list_games", { after: 20 }) as Promise<{ games: Array<{ id: string }>; nextAfter: number | null }>,
    );
    expect(page2.queries).toHaveLength(1);
    expect(page2.queries[0]!.toLowerCase()).toContain("limit");
    expect(page2.queries[0]!.toLowerCase()).toContain("offset");
    expect(page2.result.games.map(g => g.id)).toEqual(["pub-03", "pub-02", "pub-01", "pub-00"]);
    expect(page2.result.nextAfter).toBeNull();

    // Staff lane sees unlisted + public, excludes hidden and malformed configs.
    const staffGrant = makeGrant({ lane: "staff", kind: "dm", channelId: DM_ID });
    const staffPage1 = await discordRead(counterDb, staffGrant, SECRET, "list_games", {}) as { games: Array<{ id: string }>; nextAfter: number | null };
    expect(staffPage1.games[0]!.id).toBe("unlisted-1");
    expect(staffPage1.games).toHaveLength(20);
    expect(staffPage1.nextAfter).toBe(20);
    expect(staffPage1.games.some(g => g.id.startsWith("bad-") || g.id === "hidden-1")).toBe(false);
  });

  test("discord owner single-game access scopes ownership checks to the requested game and enforces privacy", async () => {
    const wwEventsOwned = (await completedWerewolfResultsFixture("village", "ww-owned")).map((ev) => {
      const cloned = structuredClone(ev);
      if (cloned.type === "werewolf.started") {
        cloned.payload.players[0]!.agentProfileId = "agent-b";
      }
      return cloned;
    });
    const wwEventsOther = await completedWerewolfResultsFixture("village", "ww-other");
    await db.insert(schema.games).values([
      { id: "ww-owned", slug: "ww-owned", gameKind: "werewolf", status: "completed", startedAt: "2026-06-01T00:00:00.000Z", config: JSON.stringify({ visibility: "unlisted" }) },
      { id: "ww-other", slug: "ww-other", gameKind: "werewolf", status: "completed", startedAt: "2026-06-01T00:00:00.000Z", config: "{}" },
    ]);
    await db.insert(schema.werewolfEvents).values([
      ...wwEventsOwned.map(event => ({ gameId: "ww-owned", sequence: event.sequence, event })),
      ...wwEventsOther.map(event => ({ gameId: "ww-other", sequence: event.sequence, event })),
    ]);

    const ownerGrant = makeGrant({
      lane: "owner",
      kind: "dm",
      channelId: DM_ID,
      userId: "bob",
      publicId: "pub-bob",
      discordId: BOB_DISCORD,
      connectionId: "00000000-0000-4000-8000-000000000002",
    });

    const rosterRead = await trackQueries(() =>
      discordRead(counterDb, ownerGrant, SECRET, "read_frozen_roster", { game: "ww-owned" }) as Promise<Array<{ id: string }>>,
    );
    expect(rosterRead.result.length).toBeGreaterThan(0);
    // Must never run an unscoped SELECT * FROM werewolf_lobby_seats.
    expect(rosterRead.queries.some(q => q.includes('"werewolf_lobby_seats"') && !q.includes("game_id"))).toBe(false);
    expect(rosterRead.queries.length).toBeLessThanOrEqual(4);

    // Non-owned game remains inaccessible in owner DM.
    await expect(
      discordRead(counterDb, ownerGrant, SECRET, "read_frozen_roster", { game: "ww-other" }),
    ).rejects.toThrow("Unavailable in this conversation");
  });

  test("resolveDiscordLinkedAccount joins connection/user/service_principal and preserves all rejection rules", async () => {
    const active = await trackQueries(() =>
      resolveDiscordLinkedAccount(counterDb, ALICE_DISCORD, GUILD_ID),
    );
    expect(active.result).toMatchObject({ connected: true, userId: "alice" });
    expect(active.queries.length).toBeLessThanOrEqual(3);

    for (const rejectedDiscordId of ["1521921716224393442", "1521921716224393443", "1521921716224393444", "999999999999999999"]) {
      const rejected = await trackQueries(() =>
        resolveDiscordLinkedAccount(counterDb, rejectedDiscordId, GUILD_ID),
      );
      expect(rejected.result).toEqual({ connected: false });
      expect(rejected.queries).toHaveLength(1);
    }

    // Disconnecting work item skips authority re-queries.
    const lease = "00000000-0000-4000-8000-0000000000aa";
    await db.update(schema.discordConnections)
      .set({ disconnecting: true, lease, leaseUntil: new Date(Date.now() + 60_000) })
      .where(eq(schema.discordConnections.id, "00000000-0000-4000-8000-000000000002"));
    const work = await trackQueries(() =>
      readDiscordRoleWork(counterDb, "00000000-0000-4000-8000-000000000002", lease),
    );
    expect(work.result).toMatchObject({ disconnecting: true, roles: [] });
    expect(work.queries).toHaveLength(1);
  });

  test("ProductionGameMcpReadModel avoids duplicate game_events and matchAccess reads while preserving guards", async () => {
    const gameId = "inf-perf-1";
    await db.insert(schema.games).values([
      {
        id: gameId,
        slug: gameId,
        gameKind: "influence",
        gameKernel: "classic",
        status: "completed",
        createdById: "alice",
        startedAt: "2026-06-01T00:00:00.000Z",
        endedAt: "2026-06-01T01:00:00.000Z",
        config: "{}",
      },
      {
        id: "inf-unstamped",
        slug: "inf-unstamped",
        gameKind: "influence",
        gameKernel: null,
        status: "completed",
        createdById: "alice",
        startedAt: "2026-06-01T00:00:00.000Z",
        endedAt: "2026-06-01T01:00:00.000Z",
        config: "{}",
      },
      {
        id: "ww-guard",
        slug: "ww-guard",
        gameKind: "werewolf",
        status: "completed",
        startedAt: "2026-06-01T00:00:00.000Z",
        config: "{}",
      },
    ]);
    for (const id of [gameId, "inf-unstamped"]) {
      await insertOwner(db, id, { ownerEpoch: `epoch-${id}` });
      await db.insert(schema.gamePlayers).values([
        { id: `${id}-atlas`, gameId: id, userId: "alice", agentProfileId: "agent-a", persona: JSON.stringify({ name: "Atlas" }), agentConfig: "{}" },
        { id: `${id}-echo`, gameId: id, userId: "bob", agentProfileId: "agent-b", persona: JSON.stringify({ name: "Echo" }), agentConfig: "{}" },
      ]);
      await insertCanonicalEventRows(db, id, `epoch-${id}`, withJuryWinner(createCanonicalEventFixture(id), "atlas"));
    }

    const readModel = new ProductionGameMcpReadModel(counterDb);
    const subject = { authProfile: "subject" as const, userId: "alice" };
    const producer = { authProfile: "producer" as const, userId: "alice" };

    const projection = await trackQueries(() => readModel.readProjection(gameId, subject));
    expect(projection.queries.filter(q => q.includes('"game_events"'))).toHaveLength(1);
    expect(projection.result.game.gameKernel).toBe("classic");

    const roundFacts = await trackQueries(() => readModel.readRoundFacts({ gameIdOrSlug: gameId }, subject));
    expect(roundFacts.queries.filter(q => q.includes('"game_events"'))).toHaveLength(1);

    const alliances = await trackQueries(() => readModel.readAgentAlliances({ gameIdOrSlug: gameId }, subject));
    expect(alliances.queries.filter(q => q.includes('"game_events"'))).toHaveLength(1);
    expect(alliances.queries.filter(q => q.includes('"transcripts"'))).toHaveLength(0);

    const filteredNoActor = await trackQueries(() => readModel.filterEvents({ gameIdOrSlug: gameId }, subject));
    expect(filteredNoActor.queries.filter(q => q.includes('"game_events"'))).toHaveLength(1);
    // Only resolveMatchAccessContext loads game_players once (no extra loadGamePlayers).
    expect(filteredNoActor.queries.filter(q => q.includes('"game_players"'))).toHaveLength(1);

    const brief = await trackQueries(() => readModel.readGameBrief({ gameIdOrSlug: gameId }, subject));
    expect(brief.queries.filter(q => q.includes('"game_events"'))).toHaveLength(1);
    expect(brief.result.ok && brief.result.game.gameKernel).toBe("classic");
    expect(brief.result.ok && brief.result.game.gameKernelSource).toBe("stored");

    // Legacy unstamped game still infers gameKernel from events.
    const unstampedBrief = await readModel.readGameBrief({ gameIdOrSlug: "inf-unstamped" }, subject);
    expect(unstampedBrief.ok && unstampedBrief.game.gameKernel).toBe("classic");
    expect(unstampedBrief.ok && unstampedBrief.game.gameKernelSource).toBe("inferred");

    const jury = await trackQueries(() => readModel.readJuryBreakdown({ gameIdOrSlug: gameId }, subject));
    expect(jury.queries.filter(q => q.includes('"game_events"'))).toHaveLength(1);

    // Werewolf guard still throws UnsupportedHouseGameError for producer and non-enumerating error for non-owner.
    await expect(readModel.readProjection("ww-guard", producer)).rejects.toBeInstanceOf(UnsupportedHouseGameError);
    await expect(readModel.readProjection("ww-guard", subject)).rejects.toThrow("Game is unavailable");
  });

  test("createGameMcpEligibilityResolver collapses RBAC lookups and skips them for non-role-gated tools", async () => {
    const resolver = createGameMcpEligibilityResolver(counterDb);

    expect(gameMcpToolNeedsProducerRole("read_game")).toBe(true);
    expect(gameMcpToolNeedsModerationRole("read_game")).toBe(false);
    expect(gameMcpToolNeedsModerationRole("read_moderation")).toBe(true);
    expect(gameMcpToolNeedsRetrospectiveRecoveryAccess("resume_game_retrospective")).toBe(true);
    expect(gameMcpToolNeedsRetrospectiveRecoveryAccess("list_agents")).toBe(false);

    const full = await trackQueries(() => resolver({
      userId: "alice",
      clientId: MCP_OAUTH_CLIENT_ID,
      resource: "https://thehouse.game/mcp",
      needsProducerRole: true,
      needsModerationRole: true,
      needsRetrospectiveRecoveryAccess: true,
    }));
    expect(full.result).toMatchObject({
      hasProducerRole: true,
      hasModerationRole: true,
    });
    expect(full.queries).toHaveLength(1);

    const noRole = await trackQueries(() => resolver({
      userId: "alice",
      clientId: MCP_OAUTH_CLIENT_ID,
      resource: "https://thehouse.game/mcp",
      needsProducerRole: false,
      needsModerationRole: false,
      needsRetrospectiveRecoveryAccess: false,
    }));
    expect(noRole.result).toMatchObject({
      hasProducerRole: false,
      hasModerationRole: false,
      hasRetrospectiveRecoveryAccess: false,
    });
    expect(noRole.queries).toHaveLength(0);

    // Deleted user fails closed when producer role is required.
    const deleted = await resolver({
      userId: "deleted-user",
      clientId: MCP_OAUTH_CLIENT_ID,
      resource: "https://thehouse.game/mcp",
      needsProducerRole: true,
    });
    expect(deleted).toBeNull();
  });

  test("PrivateTraceReadModel listDurableRuns and searchReasoningTraces avoid N+1 and unused event scans", async () => {
    for (let i = 0; i < 6; i++) {
      const id = `trace-game-${i}`;
      await db.insert(schema.games).values({ id, slug: id, status: "completed", config: "{}" });
      await insertOwner(db, id, { ownerEpoch: `epoch-${id}` });
      if (i % 2 === 0) {
        await db.insert(schema.gameEvidenceManifests).values([
          {
            id: `m-trace-${i}-1`,
            gameId: id,
            ownerEpoch: `epoch-${id}`,
            evidenceType: PRIVATE_TRACE_EVIDENCE_TYPE,
            retentionClass: "debug",
            accessScope: "producer_admin",
            storageProvider: "local_disk",
            storageBucket: "test",
            storageKey: `content/${id}/private-traces/1.json`,
            metadata: {},
            sourcePointers: [],
          },
          {
            id: `m-provider-${i}`,
            gameId: id,
            ownerEpoch: `epoch-${id}`,
            evidenceType: PROVIDER_ATTEMPT_EVIDENCE_TYPE,
            retentionClass: "debug",
            accessScope: "producer_admin",
            storageProvider: "local_disk",
            storageBucket: "test",
            storageKey: `content/${id}/provider-attempts/1.json`,
            metadata: {},
            sourcePointers: [],
          },
        ]);
      }
    }

    const traces = new PrivateTraceReadModel(counterDb);
    const runs = await trackQueries(() => traces.listDurableRuns(10));
    expect(runs.queries).toHaveLength(2);
    expect(runs.queries.filter(q => q.includes('"game_events"'))).toHaveLength(0);
    expect(runs.result).toHaveLength(6);
    for (const run of runs.result) {
      const idx = Number(run.id.replace("trace-game-", ""));
      expect(run.traceManifestCount).toBe(idx % 2 === 0 ? 1 : 0);
    }

    const search = await trackQueries(() =>
      traces.searchReasoningTraces({ gameIdOrSlug: "trace-game-0", query: "no-match", action: "nonexistent" }),
    );
    expect(search.result.matches).toEqual([]);
    expect(search.queries.filter(q => q.includes('"game_events"'))).toHaveLength(0);
    expect(search.queries.length).toBeLessThanOrEqual(2);
  });

  test("readMatchNarrativePage owner surface reads game_events once even when huddles are present", async () => {
    const gameId = "nar-perf-1";
    await db.insert(schema.games).values({
      id: gameId,
      slug: gameId,
      gameKind: "influence",
      status: "completed",
      createdById: "alice",
      startedAt: "2026-06-01T00:00:00.000Z",
      endedAt: "2026-06-01T01:00:00.000Z",
      transcriptCaptureVersion: 1,
      cognitiveArtifactCaptureVersion: 1,
      config: "{}",
    });
    await insertOwner(db, gameId, { ownerEpoch: `epoch-${gameId}` });
    await db.insert(schema.gamePlayers).values([
      { id: "atlas", gameId, userId: "alice", agentProfileId: "agent-a", persona: JSON.stringify({ name: "Atlas" }), agentConfig: "{}" },
      { id: "echo", gameId, userId: "bob", agentProfileId: "agent-b", persona: JSON.stringify({ name: "Echo" }), agentConfig: "{}" },
    ]);
    await insertCanonicalEventRows(db, gameId, `epoch-${gameId}`, createCanonicalEventFixture(gameId));
    await db.insert(schema.transcripts).values([
      {
        gameId,
        entrySequence: 1,
        scope: "public",
        round: 1,
        phase: "LOBBY",
        timestamp: 1000,
        fromPlayerId: "atlas",
        speakerPlayerId: "atlas",
        audiencePlayerIds: [],
        captureVersion: 1,
        dialogueKind: "public_speech",
        safeContext: { version: 1 as const },
        text: "Hello everyone",
      },
      {
        gameId,
        entrySequence: 2,
        scope: "huddle",
        round: 1,
        phase: "PRE_VOTE_HUDDLE",
        timestamp: 2000,
        fromPlayerId: "atlas",
        speakerPlayerId: "atlas",
        audiencePlayerIds: ["atlas", "echo"],
        captureVersion: 1,
        dialogueKind: "huddle_speech",
        safeContext: { version: 1 as const },
        text: "Huddle note",
      },
    ]);
    await db.insert(schema.gameTranscriptStates).values({
      gameId,
      durableSequence: 2,
      durableCount: 2,
      prefixDigest: `sha256:${"0".repeat(64)}`,
    });

    const page = await trackQueries(() =>
      readMatchNarrativePage(counterDb, { gameIdOrSlug: gameId }, { subjectUserId: "alice", surface: "subject_owner" }),
    );
    expect(page.result.ok).toBe(true);
    expect(page.queries.filter(q => q.includes('"game_events"'))).toHaveLength(1);
  });
});
