import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { DEFAULT_MODEL_CATALOG_ID, GameState, Phase, projectViewerDecisionEvent } from "@influence/engine";
import { completedWerewolfResultsFixture } from "@influence/engine/fixtures/werewolf-results";
import { replayWerewolf } from "@influence/engine/werewolf";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB, createAcceptedTestProfile as createOwnedAgentProfile } from "./test-utils.js";
import { testPayloadStore } from "./payload-test-store.js";
import { insertGame, insertOwner } from "./durable-run-test-utils.js";
import { appendGameEvents } from "../services/game-events.js";
import { storeJson } from "../services/payload-storage.js";
import { sha256StableJson } from "../services/stable-hash.js";
import { readGamePresentation } from "../services/game-presentation.js";
import { getPublicWatchIntelligence } from "../services/public-watch-intelligence.js";
import { getPublicGameAlliances } from "../services/public-alliance-read-model.js";
import { readHouseParticipation } from "../services/house-participation.js";
import { readEpisodePresentations } from "../services/episode-presentation.js";
import { readPublicWerewolfSummaries } from "../services/public-library-summaries.js";
import { createWerewolfRoutes } from "../routes/werewolf.js";
import { createProfileRoutes } from "../routes/profile.js";
import { readWerewolfView } from "../services/werewolf-games.js";
import { readWerewolfDecisions } from "../services/werewolf-decisions.js";
import { readWerewolfThinking } from "../services/werewolf-thinking.js";
import {
  exportOwnedSeasonReceipts,
  getCurrentPublicSeasonDashboard,
  getOwnedAgentSeasonAnalysis,
  getProducerSeasonDiagnostics,
  getPublicGameCompetitionReceipts,
} from "../services/season-read-model.js";

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  "postgresql://influence:influence@127.0.0.1:54320/influence_test";

const openClients: Array<ReturnType<typeof postgres>> = [];

afterAll(async () => {
  while (openClients.length > 0) {
    const client = openClients.pop()!;
    await client.end({ timeout: 2 });
  }
});

function createQueryCountingDB(): {
  db: DrizzleDB;
  queries: string[];
  reset: () => void;
  countMatching: (pattern: RegExp) => number;
} {
  const queries: string[] = [];
  const client = postgres(TEST_DATABASE_URL, { max: 4, onnotice: () => {} });
  openClients.push(client);
  const db = drizzle(client, {
    schema,
    logger: {
      logQuery(query: string) {
        queries.push(query);
      },
    },
  }) as unknown as DrizzleDB;
  return {
    db,
    queries,
    reset() {
      queries.length = 0;
    },
    countMatching(pattern: RegExp) {
      return queries.filter((query) => pattern.test(query)).length;
    },
  };
}

test("readGamePresentation and getPublicWatchIntelligence avoid duplicate event, player, audio, and game queries", async () => {
  const setupDb = await setupTestDB();
  const gameId = await insertGame(setupDb, { status: "completed" });
  await setupDb.update(schema.games).set({ gameKernel: "format" }).where(eq(schema.games.id, gameId));
  await setupDb.insert(schema.gamePlayers).values([
    { id: "a", gameId, persona: JSON.stringify({ name: "Alice" }), agentConfig: "{}" },
    { id: "b", gameId, persona: JSON.stringify({ name: "Bob" }), agentConfig: "{}" },
  ]);
  const ownerEpoch = await insertOwner(setupDb, gameId);
  const turnId = randomUUID();
  const hash = `sha256:${"1".repeat(64)}`;
  const object = JSON.stringify(await storeJson({}));
  await setupDb.execute(sql`INSERT INTO game_turns (id,game_id,turn_sequence,status,planned_owner_epoch,committed_owner_epoch,base_event_sequence,base_dialogue_sequence,base_publication_sequence,intent_object,intent_hash,effect_hash,commit_result_object,committed_at)
    VALUES (${turnId},${gameId},1,'committed',${ownerEpoch},${ownerEpoch},0,0,0,${object}::jsonb,${hash},${hash},${object}::jsonb,now()::text)`);

  const state = new GameState([{ id: "a", name: "Alice" }, { id: "b", name: "Bob" }], { gameId });
  state.startRound();
  state.recordFormatMenu("a", ["save_or_eliminate", "vote_bomb"]);
  state.recordFormatSelected("a", "save_or_eliminate");
  state.recordPhaseEntered(Phase.FORMAT_MINGLE);
  const events = [...state.getCanonicalEvents()];
  await appendGameEvents(setupDb, { gameId, ownerEpoch, events });
  let publicationSequence = 0;
  for (const event of events) {
    if (!projectViewerDecisionEvent(event)) continue;
    publicationSequence += 1;
    await setupDb.insert(schema.gamePublications).values({
      gameId,
      turnId,
      turnSequence: 1,
      turnPublicationOrdinal: publicationSequence,
      publicationSequence,
      kind: "canonical_event",
      payload: { version: 1, kind: "canonical_event", eventSequence: event.sequence },
      availableAt: "2026-01-01T00:00:00Z",
    });
  }

  const counted = createQueryCountingDB();
  counted.reset();
  const presentation = await readGamePresentation(counted.db, gameId);
  expect(presentation).not.toBeNull();
  expect(presentation?.gameId).toBe(gameId);
  expect(counted.countMatching(/from "game_events"/i)).toBe(1);
  expect(counted.countMatching(/from "game_players"/i)).toBe(1);
  expect(counted.countMatching(/from "game_audio_tracks"/i)).toBe(1);
  expect(counted.countMatching(/from "games"/i)).toBe(1);

  counted.reset();
  const intel = await getPublicWatchIntelligence(counted.db, {
    gameIdOrSlug: gameId,
    actorPlayerId: "a",
  });
  expect(intel.ok).toBe(true);
  expect(counted.countMatching(/from "game_events"/i)).toBe(1);
  expect(counted.countMatching(/from "game_audio_tracks"/i)).toBe(1);
  expect(counted.countMatching(/from "games"/i)).toBe(1);

  counted.reset();
  const alliances = await getPublicGameAlliances(counted.db, gameId);
  expect(alliances.ok).toBe(true);
  expect(counted.countMatching(/from "game_events"/i)).toBe(1);
  expect(counted.countMatching(/from "game_players"/i)).toBe(1);
  expect(counted.countMatching(/from "games"/i)).toBe(1);
});

test("GET /api/werewolf/:id?cursor=N and readWerewolfDecisions read events once and match exact parity", async () => {
  const setupDb = await setupTestDB();
  const gameId = "wolf-perf-1";
  const events = await completedWerewolfResultsFixture("village", gameId);
  await setupDb.insert(schema.games).values({
    id: gameId,
    slug: gameId,
    gameKind: "werewolf",
    status: "completed",
    config: JSON.stringify({ visibility: "public", audioMode: false }),
    startedAt: "2026-10-05T11:00:00.000Z",
    endedAt: "2026-10-05T12:00:00.000Z",
  });
  await setupDb.insert(schema.werewolfEvents).values(
    events.map((event) => ({ gameId, sequence: event.sequence, event })),
  );

  const expectedCursorView = await readWerewolfView(setupDb, gameId, "mystery", 2);
  const expectedLatestView = await readWerewolfView(setupDb, gameId, "mystery");

  const counted = createQueryCountingDB();
  const app = new Hono().route("/", createWerewolfRoutes(counted.db));
  counted.reset();
  const res = await app.request(`/api/werewolf/${gameId}?audience=mystery&cursor=2`);
  expect(res.status).toBe(200);
  const body = await res.json() as {
    latestCursor: number;
    view: typeof expectedCursorView;
    voteProgress: null;
  };
  expect(body.view).toEqual(expectedCursorView);
  expect(body.latestCursor).toBe(expectedLatestView.cursor);
  expect(body.voteProgress).toBeNull();
  expect(counted.countMatching(/from "werewolf_events"/i)).toBe(1);
  expect(counted.countMatching(/from "game_audio_tracks"/i)).toBe(1);
  expect(counted.countMatching(/from "games"/i)).toBe(1);

  const opening = events[0]!;
  if (opening.type !== "werewolf.started") throw new Error("Expected opening event");
  const actorId = opening.payload.players[0]!.id;

  // Seed accepted provider_logical_calls for all action_accepted events in the fixture so
  // we can verify selective payload hydration (skipping out-of-cursor, target, and other-actor blobs).
  const actionEvents = events.filter((event) => event.type === "werewolf.action_accepted");
  for (const event of actionEvents) {
    if (event.type !== "werewolf.action_accepted") continue;
    const { decision } = event.payload;
    const value: Record<string, unknown> = { ...decision, thinking: `Thought-${event.sequence}` };
    await setupDb.insert(schema.providerLogicalCalls).values({
      id: `call-${event.sequence}`,
      gameId,
      actorId: event.payload.actorId,
      actorName: event.payload.actorId,
      actorRole: "player",
      action: `werewolf.${event.payload.action}`,
      round: 1,
      semanticCoordinate: { version: 1, kind: "werewolf_action", eventSequence: event.sequence },
      semanticCoordinateHash: `hash-${event.sequence}`,
      acceptedAttemptId: `attempt-${event.sequence}`,
      acceptedCatalogId: "openai/gpt-4o-mini",
      acceptedValue: await storeJson(value),
      acceptedValueSha256: sha256StableJson(value),
      acceptedAt: "2026-10-05T11:30:00.000Z",
    });
  }

  let payloadGets = 0;
  const originalGet = testPayloadStore.get.bind(testPayloadStore);
  testPayloadStore.get = async (key: string) => {
    payloadGets += 1;
    return originalGet(key);
  };
  try {
    counted.reset();
    payloadGets = 0;
    const earlyThinking = await readWerewolfThinking(counted.db, gameId, "omniscient", 2);
    expect(earlyThinking.cursor).toBe(2);
    expect(payloadGets).toBeLessThan(actionEvents.length);

    counted.reset();
    payloadGets = 0;
    const decisions = await readWerewolfDecisions(counted.db, gameId, "omniscient", expectedLatestView.cursor, actorId);
    expect(decisions.entries.length).toBeGreaterThan(0);
    expect(decisions.entries.every((entry) => entry.actorId === actorId)).toBe(true);
    expect(counted.countMatching(/from "werewolf_events"/i)).toBe(1);
    expect(counted.countMatching(/from "games"/i)).toBe(1);
    // Only actorId's non-target actions should be hydrated from object storage, not all players' calls.
    expect(payloadGets).toBeLessThan(actionEvents.length);
  } finally {
    testPayloadStore.get = originalGet;
  }
});

test("readHouseParticipation batches event reads across multiple Influence and Werewolf games", async () => {
  const setupDb = await setupTestDB();
  await setupDb.insert(schema.users).values([
    { id: "owner-batch", handle: "owner-batch", displayName: "Owner Batch" },
    { id: "other-batch", handle: "other-batch", displayName: "Other Batch" },
  ]);
  await setupDb.insert(schema.agentProfiles).values([
    { id: "mine-batch", userId: "owner-batch", name: "Mine", personality: "Calm" },
    { id: "other-agent-batch", userId: "other-batch", name: "Other", personality: "Bold" },
  ]);

  for (let i = 1; i <= 3; i++) {
    const wolfId = `batch-wolf-${i}`;
    const events = await completedWerewolfResultsFixture("village", wolfId);
    const opening = events[0]!;
    if (opening.type !== "werewolf.started") throw new Error("Expected opening event");
    const end = replayWerewolf(events);
    const winnerId = end.outcome!.winnerIds[0]!;
    for (const player of opening.payload.players) {
      player.agentProfileId = player.id === winnerId ? "mine-batch" : "other-agent-batch";
    }
    await setupDb.insert(schema.games).values({
      id: wolfId,
      slug: wolfId,
      gameKind: "werewolf",
      status: "completed",
      config: JSON.stringify({
        visibility: "public",
        providerManifest: [{ catalogId: DEFAULT_MODEL_CATALOG_ID }],
      }),
      endedAt: `2026-10-0${i}T12:00:00.000Z`,
    });
    await setupDb.insert(schema.werewolfEvents).values(
      events.map((event) => ({ gameId: wolfId, sequence: event.sequence, event })),
    );

    const infId = `batch-inf-${i}`;
    await setupDb.insert(schema.games).values({
      id: infId,
      slug: infId,
      gameKind: "influence",
      status: "completed",
      config: JSON.stringify({ visibility: "public" }),
      endedAt: `2026-10-1${i}T12:00:00.000Z`,
    });
    await setupDb.insert(schema.gamePlayers).values({
      id: `${infId}-seat`,
      gameId: infId,
      userId: "owner-batch",
      agentProfileId: "mine-batch",
      persona: JSON.stringify({ name: "Mine" }),
      agentConfig: "{}",
    });
  }

  const counted = createQueryCountingDB();
  counted.reset();
  const history = await readHouseParticipation(counted.db, "owner-batch");
  expect(history).toHaveLength(6);
  expect(history.filter((entry) => entry.gameKind === "werewolf").every((entry) => entry.result?.outcome === "win")).toBe(true);
  // One batched game_events query for all 3 Influence games, and no per-game SELECT * FROM games loop.
  expect(counted.countMatching(/from "game_events"/i)).toBe(1);
  // One opening scan for candidates, one episode cast sequence=1 scan, and one batched full werewolf_events scan.
  expect(counted.countMatching(/from "werewolf_events"/i)).toBeLessThanOrEqual(3);
  expect(counted.countMatching(/select .* from "games" where \("games"\."id" =/i)).toBe(0);

  // Werewolf-only episode presentations and public summaries skip Influence visual tables and season episode scans.
  const wolfRows = (await setupDb.select({
    id: schema.games.id,
    slug: schema.games.slug,
    status: schema.games.status,
    gameKind: schema.games.gameKind,
    seasonId: schema.games.seasonId,
    config: schema.games.config,
    createdAt: schema.games.createdAt,
    endedAt: schema.games.endedAt,
    playerCount: schema.games.maxPlayers,
  }).from(schema.games).where(eq(schema.games.gameKind, "werewolf")));
  counted.reset();
  const episodes = await readEpisodePresentations(counted.db, wolfRows);
  expect(episodes.size).toBe(3);
  expect(counted.countMatching(/from "visual_scenes"/i)).toBe(0);
  expect(counted.countMatching(/from "visual_media_publications"/i)).toBe(0);
  expect(counted.countMatching(/from "games"/i)).toBe(0);

  counted.reset();
  const summaries = await readPublicWerewolfSummaries(counted.db, wolfRows, { includeEpisodeNumbers: true });
  expect(summaries).toHaveLength(3);
  expect(counted.countMatching(/from "werewolf_lobby_seats"/i)).toBe(0);
});

test("season read model pushes receipt filters into SQL and leaderboard queries users once", async () => {
  const setupDb = await setupTestDB();
  await setupDb.insert(schema.users).values([
    { id: "s-owner-a", publicId: randomUUID(), handle: "season-a", displayName: "Season A", rating: 1500, gamesPlayed: 4, gamesWon: 2, peakRating: 1550 },
    { id: "s-owner-b", publicId: randomUUID(), handle: "season-b", displayName: "Season B", rating: 1300, gamesPlayed: 2, gamesWon: 1, peakRating: 1320 },
  ]);
  const agentA = await createOwnedAgentProfile(setupDb, { userId: "s-owner-a" }, { name: "Agent A", personality: "Sharp", personaKey: "strategic", gender: "female", creationRequestId: randomUUID() });
  const agentB = await createOwnedAgentProfile(setupDb, { userId: "s-owner-b" }, { name: "Agent B", personality: "Bold", personaKey: "loyalist", gender: "male", creationRequestId: randomUUID() });

  const seasonId = "perf-season-1";
  await setupDb.insert(schema.seasons).values({
    id: seasonId,
    slug: "perf-season-1",
    name: "Perf Season",
    status: "active",
    createdById: "s-owner-a",
  });
  await setupDb.insert(schema.games).values([
    { id: "s-game-1", slug: "s-game-1", seasonId, status: "completed", config: JSON.stringify({ visibility: "public" }), endedAt: "2026-10-01T12:00:00.000Z" },
    { id: "s-game-2", slug: "s-game-2", seasonId, status: "completed", config: JSON.stringify({ visibility: "public" }), endedAt: "2026-10-02T12:00:00.000Z" },
  ]);
  await setupDb.insert(schema.competitionReceipts).values([
    {
      id: "r-1",
      seasonId,
      gameId: "s-game-1",
      ownerId: "s-owner-a",
      agentProfileId: agentA.profile.id,
      agentRevisionId: agentA.profile.currentRevisionId!,
      ownerDisplayNameSnapshot: "Season A",
      agentNameSnapshot: "Agent A",
      eligibilityStatus: "eligible",
      lobbySize: 4,
      placement: 1,
      basePoints: 100,
      fieldBonus: 20,
      totalPoints: 120,
      scoringPolicyVersion: "season-scoring-v1",
      earnedAt: "2026-10-01T12:00:00.000Z",
    },
    {
      id: "r-2",
      seasonId,
      gameId: "s-game-2",
      ownerId: "s-owner-a",
      agentProfileId: agentA.profile.id,
      agentRevisionId: agentA.profile.currentRevisionId!,
      ownerDisplayNameSnapshot: "Season A",
      agentNameSnapshot: "Agent A",
      eligibilityStatus: "eligible",
      lobbySize: 4,
      placement: 2,
      basePoints: 40,
      fieldBonus: 10,
      totalPoints: 50,
      scoringPolicyVersion: "season-scoring-v1",
      earnedAt: "2026-10-02T12:00:00.000Z",
    },
    {
      id: "r-3",
      seasonId,
      gameId: "s-game-2",
      ownerId: "s-owner-b",
      agentProfileId: agentB.profile.id,
      agentRevisionId: agentB.profile.currentRevisionId!,
      ownerDisplayNameSnapshot: "Season B",
      agentNameSnapshot: "Agent B",
      eligibilityStatus: "eligible",
      lobbySize: 4,
      placement: 1,
      basePoints: 100,
      fieldBonus: 10,
      totalPoints: 110,
      scoringPolicyVersion: "season-scoring-v1",
      earnedAt: "2026-10-02T12:00:00.000Z",
    },
  ]);

  const counted = createQueryCountingDB();

  counted.reset();
  const dashboard = await getCurrentPublicSeasonDashboard(counted.db);
  expect(dashboard?.season.id).toBe(seasonId);
  expect(counted.countMatching(/from "seasons"/i)).toBe(1);

  counted.reset();
  const gameReceipts = await getPublicGameCompetitionReceipts(counted.db, seasonId, "s-game-1");
  expect(gameReceipts?.receipts).toHaveLength(1);
  expect(gameReceipts?.receipts[0]?.seasonTotalPoints).toBe(170);
  expect(counted.queries.some((query) => /from "competition_receipts".*"game_id" =/i.test(query))).toBe(true);

  counted.reset();
  const analysis = await getOwnedAgentSeasonAnalysis(counted.db, {
    seasonIdOrSlug: seasonId,
    agentId: agentA.profile.id,
    ownerId: "s-owner-a",
  });
  expect(analysis?.summary.totalPoints).toBe(170);
  expect(counted.queries.some((query) => /from "competition_receipts".*"agent_profile_id" =/i.test(query))).toBe(true);

  counted.reset();
  const exported = await exportOwnedSeasonReceipts(counted.db, {
    seasonIdOrSlug: seasonId,
    ownerId: "s-owner-a",
    format: "json",
    limit: 1,
  });
  expect(exported?.rowCount).toBe(1);
  expect(exported?.truncated).toBe(true);
  expect(counted.queries.some((query) => /from "competition_receipts".*"owner_id" =.*limit/i.test(query))).toBe(true);

  counted.reset();
  const diagnostics = await getProducerSeasonDiagnostics(counted.db, seasonId);
  expect(diagnostics?.seasonId).toBe(seasonId);
  expect(counted.countMatching(/from "competition_receipts"/i)).toBe(1);

  counted.reset();
  const profileApp = createProfileRoutes(counted.db);
  const leaderboardRes = await profileApp.request("/api/leaderboard");
  expect(leaderboardRes.status).toBe(200);
  const leaderboard = await leaderboardRes.json() as Array<{ rank: number; displayName: string; player: { handle: string | null } | null }>;
  expect(leaderboard.map((row) => [row.rank, row.displayName, row.player?.handle])).toEqual([
    [1, "Season A", "season-a"],
    [2, "Season B", "season-b"],
  ]);
  expect(counted.countMatching(/from "users"/i)).toBe(1);
});
