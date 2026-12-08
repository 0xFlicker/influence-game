import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { DEFAULT_MODEL_CATALOG_ID } from "@influence/engine";
import { planVisualScene } from "@influence/engine/visual-scene-plan";
import { schema, type DrizzleDB } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { createSessionToken } from "../middleware/auth.js";
import { DATABASE_STATE_HEADER } from "../middleware/database-wake.js";
import { createAgentProfileRoutes } from "../routes/agent-profiles.js";
import { createAudioRoutes } from "../routes/audio.js";
import { createChampionshipRoutes } from "../routes/championships.js";
import { createFreeQueueRoutes } from "../routes/free-queue.js";
import { createGameEntryRoutes } from "../routes/game-entries.js";
import { createGameResultsRoutes } from "../routes/game-results.js";
import { createGameRoutes } from "../routes/games.js";
import { createHouseShareRoutes } from "../routes/house-share-links.js";
import { createProfileRoutes } from "../routes/profile.js";
import { createPublicGamesPageRoutes } from "../routes/public-games-page.js";
import { createPublicPlayerRoutes } from "../routes/public-players.js";
import { createPublicSnapshotRoutes, PROJECTION_HEADER } from "../routes/public-snapshots.js";
import { createSeasonRoutes } from "../routes/seasons.js";
import { createVisualRoutes } from "../routes/visual.js";
import { createVisualReplayProductionRoutes } from "../routes/visual-replay-production.js";
import { createWatchIntelligenceRoutes } from "../routes/watch-intelligence.js";
import { runBackfillPublicProjections } from "../scripts/backfill-public-projections.js";
import { executeAsyncJob, parseAsyncJobEnvelope } from "../services/async-job-runner.js";
import { isCompletedGameAudioSettled } from "../services/audio-frontier.js";
import {
  flushPendingCloudDispatches,
  setCloudJobTransportForTests,
} from "../services/cloud-job-dispatcher.js";
import { storeFields, storeImage, storeJson } from "../services/payload-storage.js";
import { requestPostgameMedia } from "../services/postgame-media-coordinator.js";
import { hashPostgameMediaToken } from "../services/postgame-media-worker-auth.js";
import { failPostgameMediaAttempt } from "../services/postgame-media-worker.js";
import {
  canonicalPublicGamesCollectionKey,
  defaultCanonicalCollectionSpecs,
  withGameProjectionLock,
} from "../services/public-game-projections.js";
import {
  createMemoryPublicProjectionStore,
  mergeCompletedGameViewMapProjection,
  PROJECTION_KEYS,
  refreshPublicProjectionsBestEffort,
  refreshPublicProjectionsForTransition,
  setPublicProjectionStoreForTests,
  writeCompletedGameViewProjection,
  type MemoryPublicProjectionStore,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { controlVisualMedia } from "../services/visual-media-repair.js";
import { prepareVisualScene, storeVisualArtifact } from "../services/visual-scene-store.js";
import { setupTestDB } from "./test-utils.js";

const GAME_UUID = "11111111-1111-4111-8111-111111111111";
const WAITING_UUID = "22222222-2222-4222-8222-222222222222";
const UNLISTED_UUID = "33333333-3333-4333-8333-333333333333";

const PUBLIC_CONFIG = JSON.stringify({
  visibility: "public",
  providerManifest: [{ catalogId: DEFAULT_MODEL_CATALOG_ID }],
});

const UNLISTED_CONFIG = JSON.stringify({
  visibility: "unlisted",
  providerManifest: [{ catalogId: DEFAULT_MODEL_CATALOG_ID }],
});

let db: DrizzleDB;
let store: MemoryPublicProjectionStore;

beforeEach(async () => {
  db = await setupTestDB();
  store = createMemoryPublicProjectionStore();
  setPublicProjectionStoreForTests(store);
});

afterEach(() => {
  setPublicProjectionStoreForTests(null);
});

function throwingDbProxy(): DrizzleDB {
  return new Proxy({} as DrizzleDB, {
    get(_target, prop) {
      throw new Error(`Database must not be touched on projection hit (accessed ${String(prop)})`);
    },
  });
}

async function makeTestWebp(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({
    create: { width: 2, height: 2, channels: 4, background: { r, g, b, alpha: 1 } },
  })
    .webp()
    .toBuffer();
}

async function seedPublicHouseData() {
  const now = "2026-12-06T12:00:00.000Z";
  await db.insert(schema.users).values({
    id: "admin-1",
    publicId: "44444444-4444-4444-8444-444444444444",
    displayName: "House Curator",
    createdAt: now,
  });
  await db.insert(schema.seasons).values({
    id: "season-1",
    slug: "season-one",
    name: "Season 1",
    status: "active",
    ratedPool: "free",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });

  await db.insert(schema.games).values([
    {
      id: GAME_UUID,
      slug: "gilded-alibi",
      config: PUBLIC_CONFIG,
      status: "completed",
      trackType: "free",
      seasonId: "season-1",
      createdAt: "2026-12-05T10:00:00.000Z",
      startedAt: "2026-12-05T10:05:00.000Z",
      endedAt: "2026-12-05T11:00:00.000Z",
    },
    {
      id: WAITING_UUID,
      slug: "open-parlor",
      config: PUBLIC_CONFIG,
      status: "waiting",
      trackType: "custom",
      createdAt: now,
    },
    {
      id: UNLISTED_UUID,
      slug: "private-vault",
      config: UNLISTED_CONFIG,
      status: "completed",
      trackType: "custom",
      createdAt: "2026-12-04T10:00:00.000Z",
      endedAt: "2026-12-04T11:00:00.000Z",
    },
  ]);

  await db.insert(schema.gamePlayers).values({
    id: "player-1",
    gameId: GAME_UUID,
    persona: JSON.stringify({ name: "Mira Vance", personality: "strategic", personaKey: "strategic" }),
    agentConfig: JSON.stringify({ temperature: 0.9 }),
    joinedAt: "2026-12-05T10:01:00.000Z",
  });

  await db.insert(schema.gameEpisodePresentations).values({
    gameId: GAME_UUID,
    status: "ready",
    title: "The Gilded Alibi",
    description: "Every whisper carries a price.",
    coverUrl: "https://cdn.example.com/gilded-alibi.webp",
    updatedAt: now,
  });

  await db.insert(schema.championshipEvents).values({
    id: "champ-1",
    sourceSeasonId: "season-1",
    slug: "winter-crown",
    name: "Winter Crown",
    status: "final",
    published: true,
    policies: {} as never,
    createdById: "admin-1",
    createdAt: now,
  });

  await db.insert(schema.houseShareLinks).values({
    code: "G2kM9pQ3rT",
    path: "/games/gilded-alibi",
    createdAt: new Date(now),
  });
}

describe("zero-DB S3 public projections across discovery, media, shares, and completed game views", () => {
  test("serves seasons, collections, recently-finished, championships, leaderboard, awards, and anonymous free-queue with 0 DB queries on S3 hit", async () => {
    await seedPublicHouseData();

    let wakeCalls = 0;
    const wakeOpts = {
      store,
      ensureDatabaseReady: async () => {
        wakeCalls += 1;
        return "woken" as const;
      },
    };

    const seasonsApp = createSeasonRoutes(db, wakeOpts);
    const pagesApp = createPublicGamesPageRoutes(db, wakeOpts);
    const gamesApp = createGameRoutes(db, wakeOpts);
    const champsApp = createChampionshipRoutes(db, wakeOpts);
    const snapshotsApp = createPublicSnapshotRoutes(db, wakeOpts);
    const profileApp = createProfileRoutes(db, wakeOpts);
    const queueApp = createFreeQueueRoutes(db, wakeOpts);

    // 1. Prime caches via cold misses.
    expect((await seasonsApp.request("http://localhost/api/seasons")).status).toBe(200);
    expect((await seasonsApp.request("http://localhost/api/seasons/season-one")).status).toBe(200);
    expect((await seasonsApp.request("http://localhost/api/seasons/season-one/games")).status).toBe(200);
    expect((await pagesApp.request("http://localhost/api/public-games/page?kind=influence&collection=public&status=all&category=all")).status).toBe(200);
    expect((await snapshotsApp.request("http://localhost/api/public/snapshots/games/overview")).status).toBe(200);
    expect((await gamesApp.request("http://localhost/api/games/recently-finished")).status).toBe(200);
    expect((await champsApp.request("http://localhost/api/championships/winter-crown")).status).toBe(200);
    expect((await snapshotsApp.request("http://localhost/api/public/snapshots/championships/winter-crown")).status).toBe(200);
    expect((await profileApp.request("http://localhost/api/leaderboard")).status).toBe(200);
    expect((await queueApp.request("http://localhost/api/free-queue/leaderboard")).status).toBe(200);
    expect((await queueApp.request("http://localhost/api/free-queue")).status).toBe(200);
    expect((await champsApp.request("http://localhost/api/award-definitions")).status).toBe(200);
    expect(wakeCalls).toBeGreaterThan(0);

    // 2. Replace DB with throwing proxy -> EVERY cached route must return 200 with 0 DB queries and 0 wakes.
    const wakesBeforeHits = wakeCalls;
    const zeroDb = throwingDbProxy();
    const zSeasons = createSeasonRoutes(zeroDb, wakeOpts);
    const zPages = createPublicGamesPageRoutes(zeroDb, wakeOpts);
    const zGames = createGameRoutes(zeroDb, wakeOpts);
    const zChamps = createChampionshipRoutes(zeroDb, wakeOpts);
    const zSnapshots = createPublicSnapshotRoutes(zeroDb, wakeOpts);
    const zProfile = createProfileRoutes(zeroDb, wakeOpts);
    const zQueue = createFreeQueueRoutes(zeroDb, wakeOpts);

    for (const [app, path] of [
      [zSeasons, "/api/seasons"],
      [zSeasons, "/api/seasons/season-one"],
      [zSeasons, "/api/seasons/season-one/games"],
      [zPages, "/api/public-games/page?kind=influence&collection=public&status=all&category=all"],
      [zPages, "/api/public-games/page?status=waiting&category=all&limit=8&kind=all&collection=all"],
      [zGames, "/api/games/recently-finished"],
      [zChamps, "/api/championships/winter-crown"],
      [zSnapshots, "/api/public/snapshots/championships/winter-crown"],
      [zSnapshots, "/api/public/snapshots/leaderboard"],
      [zProfile, "/api/leaderboard"],
      [zQueue, "/api/free-queue/leaderboard"],
      [zQueue, "/api/free-queue"],
      [zChamps, "/api/award-definitions"],
    ] as const) {
      const res = await app.request(`http://localhost${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(res.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    }
    expect(wakeCalls).toBe(wakesBeforeHits);
  });

  test("serves completed public game entries, full cards, UUID lookups, views, and share links with 0 DB queries, and purges everything immediately on game_hidden", async () => {
    await seedPublicHouseData();
    const wakeOpts = { store };

    const entriesApp = createGameEntryRoutes(db, wakeOpts);
    const gamesApp = createGameRoutes(db, wakeOpts);
    const audioApp = createAudioRoutes(db, wakeOpts);
    const sharesApp = createHouseShareRoutes(db, wakeOpts);

    // 1. Prime completed public game projections (including UUID index, full card, detail, episode, cuts, media, alliances, visual, audio, and share link).
    const cardMiss = await entriesApp.request("http://localhost/api/game-entries/gilded-alibi/card");
    expect(cardMiss.status).toBe(200);
    const cardBody = (await cardMiss.json()) as { id: string; slug: string; cast: Array<{ id: string; name: string }> };
    expect(cardBody.cast).toEqual([{ id: "player-1", name: "Mira Vance" }]);

    expect((await gamesApp.request("http://localhost/api/games/gilded-alibi")).status).toBe(200);
    expect((await gamesApp.request("http://localhost/api/games/gilded-alibi/episode")).status).toBe(200);
    expect((await gamesApp.request("http://localhost/api/games/gilded-alibi/cuts")).status).toBe(200);
    expect((await gamesApp.request("http://localhost/api/games/gilded-alibi/postgame/media")).status).toBe(200);
    expect((await gamesApp.request("http://localhost/api/games/gilded-alibi/alliances")).status).toBe(200);
    expect((await gamesApp.request("http://localhost/api/games/gilded-alibi/visual")).status).toBe(200);
    expect((await audioApp.request("http://localhost/api/games/gilded-alibi/audio?audience=public&thinking=off")).status).toBe(200);
    expect((await sharesApp.request("http://localhost/api/share-links/G2kM9pQ3rT")).status).toBe(200);

    // Waiting and unlisted games MUST NOT be persisted into completed-game S3 keys.
    expect((await entriesApp.request("http://localhost/api/game-entries/open-parlor/card")).status).toBe(200);
    expect((await entriesApp.request("http://localhost/api/game-entries/private-vault/card")).status).toBe(200);
    expect(await store.get(PROJECTION_KEYS.completedGameEntry("open-parlor"))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameEntry("private-vault"))).toBeNull();

    // 2. Verify zero-DB hits (by both slug AND UUID!).
    const zeroDb = throwingDbProxy();
    const zEntries = createGameEntryRoutes(zeroDb, wakeOpts);
    const zGames = createGameRoutes(zeroDb, wakeOpts);
    const zAudio = createAudioRoutes(zeroDb, wakeOpts);
    const zShares = createHouseShareRoutes(zeroDb, wakeOpts);

    for (const [app, path] of [
      [zEntries, "/api/game-entries/gilded-alibi"],
      [zEntries, `/api/game-entries/${GAME_UUID}`],
      [zEntries, "/api/game-entries/gilded-alibi/card?view=metadata"],
      [zEntries, "/api/game-entries/gilded-alibi/card"],
      [zEntries, `/api/game-entries/${GAME_UUID}/card`],
      [zGames, "/api/games/gilded-alibi"],
      [zGames, `/api/games/${GAME_UUID}`],
      [zGames, "/api/games/gilded-alibi/episode"],
      [zGames, "/api/games/gilded-alibi/cuts"],
      [zGames, "/api/games/gilded-alibi/postgame/media"],
      [zGames, "/api/games/gilded-alibi/alliances"],
      [zGames, "/api/games/gilded-alibi/visual"],
      [zAudio, "/api/games/gilded-alibi/audio?audience=public&thinking=off"],
      [zShares, "/api/share-links/G2kM9pQ3rT"],
    ] as const) {
      const res = await app.request(`http://localhost${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(res.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    }

    // 3. Hide the game and run game_hidden transition -> ALL views, entry, UUID index, and share link fail closed!
    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-06T13:00:00.000Z" })
      .where(eq(schema.games.id, GAME_UUID));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_hidden", gameId: GAME_UUID, gameSlug: "gilded-alibi", seasonId: "season-1" },
      { store },
    );

    expect(await store.get(PROJECTION_KEYS.completedGameEntry("gilded-alibi"))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameIdIndex(GAME_UUID))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "detail"))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "episode"))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "audio-public-off"))).toBeNull();

    // Share link must fail closed to 404 (never serve hidden target from cached share link!).
    const revokedShare = await sharesApp.request("http://localhost/api/share-links/G2kM9pQ3rT");
    expect(revokedShare.status).toBe(404);
    expect((await gamesApp.request("http://localhost/api/games/gilded-alibi")).status).toBe(404);
    expect((await entriesApp.request("http://localhost/api/game-entries/gilded-alibi/card")).status).toBe(404);
  });

  test("caches public agent image pointers in S3 with 0 DB hits while keeping private draft images strictly gated", async () => {
    const publicBytes = await makeTestWebp(200, 40, 40);
    const privateBytes = await makeTestWebp(40, 40, 200);
    const publicRef = await storeImage(publicBytes);
    const privateRef = await storeImage(privateBytes);

    await db.insert(schema.agentContentAssets).values([
      { hash: publicRef.sha256, bytes: publicRef, isPublic: true },
      { hash: privateRef.sha256, bytes: privateRef, isPublic: false },
    ]);

    const app = createAgentProfileRoutes(db, { store });
    const missRes = await app.request(`http://localhost/api/agent-profiles/images/${publicRef.sha256}`);
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(Buffer.from(await missRes.arrayBuffer()).equals(publicBytes)).toBe(true);

    // Public image now serves with 0 DB queries!
    const zeroDbApp = createAgentProfileRoutes(throwingDbProxy(), { store });
    const hitRes = await zeroDbApp.request(`http://localhost/api/agent-profiles/images/${publicRef.sha256}`);
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(Buffer.from(await hitRes.arrayBuffer()).equals(publicBytes)).toBe(true);

    // Private draft image is NEVER cached in public pointer store and rejects anonymous callers with 401.
    const privateRes = await app.request(`http://localhost/api/agent-profiles/images/${privateRef.sha256}`);
    expect(privateRes.status).toBe(401);
    expect(await store.get(PROJECTION_KEYS.publicAgentImageByHash(privateRef.sha256))).toBeNull();
  });

  test("backfill script warms core, games, media, and share projections so immediate reads execute 0 DB queries", async () => {
    await seedPublicHouseData();
    const publicBytes = await makeTestWebp(40, 200, 80);
    const publicRef = await storeImage(publicBytes);
    await db.insert(schema.agentContentAssets).values({
      hash: publicRef.sha256,
      bytes: publicRef,
      isPublic: true,
    });

    const summary = await runBackfillPublicProjections(db, { store });
    expect(summary.core.updatedKeys).toBeGreaterThan(0);
    expect(summary.games.entriesWritten).toBe(1);
    expect(summary.media.agentImages).toBe(1);
    expect(summary.shares.warmed).toBe(1);

    const zeroDb = throwingDbProxy();
    const wakeOpts = { store };
    expect((await createSeasonRoutes(zeroDb, wakeOpts).request("http://localhost/api/seasons")).status).toBe(200);
    expect((await createChampionshipRoutes(zeroDb, wakeOpts).request("http://localhost/api/championships/winter-crown")).status).toBe(200);
    expect((await createGameEntryRoutes(zeroDb, wakeOpts).request(`http://localhost/api/game-entries/${GAME_UUID}/card`)).status).toBe(200);
    expect((await createHouseShareRoutes(zeroDb, wakeOpts).request("http://localhost/api/share-links/G2kM9pQ3rT")).status).toBe(200);
    expect((await createAgentProfileRoutes(zeroDb, wakeOpts).request(`http://localhost/api/agent-profiles/images/${publicRef.sha256}`)).status).toBe(200);
  });

  test("bypasses games.ts eager middleware for watch-intelligence when mounted in index.ts order and refreshes leaderboard on player_profile_updated", async () => {
    await seedPublicHouseData();
    const wakeOpts = { store };

    // 1. Mount createGameRoutes BEFORE createWatchIntelligenceRoutes (same order as index.ts).
    const mountedLive = new Hono();
    mountedLive.route("/", createGameRoutes(db, wakeOpts));
    mountedLive.route("/", createWatchIntelligenceRoutes(db, wakeOpts));

    const missIntel = await mountedLive.request("http://localhost/api/games/gilded-alibi/watch-intelligence");
    expect(missIntel.status).toBe(200);
    expect(missIntel.headers.get(PROJECTION_HEADER)).toBe("miss");

    const mountedZeroDb = new Hono();
    const zeroDb = throwingDbProxy();
    mountedZeroDb.route("/", createGameRoutes(zeroDb, wakeOpts));
    mountedZeroDb.route("/", createWatchIntelligenceRoutes(zeroDb, wakeOpts));

    const hitIntel = await mountedZeroDb.request("http://localhost/api/games/gilded-alibi/watch-intelligence");
    expect(hitIntel.status).toBe(200);
    expect(hitIntel.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitIntel.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // 2. Seed a ranked player, warm leaderboard, rename handle/displayName, and emit player_profile_updated.
    await db
      .update(schema.users)
      .set({ displayName: "Old Handle", handle: "old-handle", gamesPlayed: 3, gamesWon: 2, rating: 1350 })
      .where(eq(schema.users.id, "admin-1"));

    const profileApp = createProfileRoutes(db, wakeOpts);
    const initialLb = (await (await profileApp.request("http://localhost/api/leaderboard")).json()) as Array<{
      displayName: string;
      player: { handle: string | null };
    }>;
    expect(initialLb[0]).toMatchObject({ displayName: "Old Handle", player: { handle: "old-handle" } });

    await db
      .update(schema.users)
      .set({ displayName: "New Handle", handle: "new-handle" })
      .where(eq(schema.users.id, "admin-1"));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "player_profile_updated", userId: "admin-1", previousHandle: "old-handle" },
      { store },
    );

    const zeroProfileApp = createProfileRoutes(zeroDb, wakeOpts);
    const updatedRes = await zeroProfileApp.request("http://localhost/api/leaderboard");
    expect(updatedRes.status).toBe(200);
    expect(updatedRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    const updatedLb = (await updatedRes.json()) as Array<{
      displayName: string;
      player: { handle: string | null };
    }>;
    expect(updatedLb[0]).toMatchObject({ displayName: "New Handle", player: { handle: "new-handle" } });
  });

  test("keeps canonicalPublicGamesCollectionKey strictly 1-to-1 with defaultCanonicalCollectionSpecs and refuses to persist unrefreshed or nonexistent-season collections", async () => {
    await seedPublicHouseData();

    const seasons = [
      {
        id: "season-1",
        slug: "season-one",
        name: "Season 1",
        status: "active" as const,
        ratedPool: "free" as const,
        admissionStartsAt: null,
        admissionClosesAt: null,
        finalizedAt: null,
      },
    ];
    const specs = defaultCanonicalCollectionSpecs(seasons);
    const refreshedKeys = new Set(specs.map((spec) => spec.key));

    // Every refreshed spec must round-trip to its exact canonical key.
    for (const spec of specs) {
      expect(canonicalPublicGamesCollectionKey(spec.params)).toBe(spec.key);
    }

    // Exhaustively check parameter combinations: NO key admitted by
    // canonicalPublicGamesCollectionKey may fall outside defaultCanonicalCollectionSpecs.
    for (const kind of ["all", "influence", "werewolf"]) {
      for (const collection of ["all", "public", "season"]) {
        for (const status of ["all", "waiting", "in_progress", "completed", "nonwaiting"]) {
          for (const category of ["all", "free", "custom"]) {
            for (const season of [null, "season-1"]) {
              for (const limit of ["20", "8"]) {
                const params = new URLSearchParams({
                  kind,
                  collection,
                  status,
                  category,
                  limit,
                });
                if (season) params.set("season", season);
                const key = canonicalPublicGamesCollectionKey(params);
                if (key !== null) {
                  expect(refreshedKeys.has(key)).toBe(true);
                }
              }
            }
          }
        }
      }
    }

    // Unsupported/unrefreshed queries and nonexistent seasons must not pollute games/collections/*.
    const pagesApp = createPublicGamesPageRoutes(db, { store });
    for (const path of [
      "/api/public-games/page?kind=all&collection=public&status=all&category=all",
      "/api/public-games/page?kind=influence&collection=all&status=all&category=free",
      "/api/public-games/page?kind=all&collection=season&season=season-1&status=all&category=all",
      "/api/public-games/page?kind=influence&collection=season&season=bogus-nonexistent&status=all&category=all",
    ]) {
      const res = await pagesApp.request(`http://localhost${path}`);
      expect(res.status).toBe(200);
    }
    expect(store.keys().filter((k) => k.startsWith("games/collections/"))).toEqual([]);

    // Transition refresh populates open-influence, open-werewolf, and season-influence-season-1
    // so zero-DB reads hit S3 directly.
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_changed", gameId: WAITING_UUID, gameSlug: "open-parlor" },
      { store },
    );
    const zPages = createPublicGamesPageRoutes(throwingDbProxy(), { store });
    for (const path of [
      "/api/public-games/page?kind=influence&collection=all&status=waiting&category=all",
      "/api/public-games/page?kind=werewolf&collection=all&status=waiting&category=all",
      "/api/public-games/page?kind=influence&collection=season&season=season-1&status=all&category=all",
    ]) {
      const res = await zPages.request(`http://localhost${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(res.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    }
  });

  test("propagates failed S3 view deletions during game_hidden and enqueues a durable public_projection_refresh SQS retry", async () => {
    await seedPublicHouseData();
    const prevQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-test";
    const enqueuedBodies: string[] = [];
    setCloudJobTransportForTests({
      async send(input) {
        enqueuedBodies.push(input.body);
        return { messageId: "msg-purge-retry-1" };
      },
    });

    try {
      const gamesApp = createGameRoutes(db, { store });
      expect((await gamesApp.request("http://localhost/api/games/gilded-alibi")).status).toBe(200);
      expect((await gamesApp.request("http://localhost/api/games/gilded-alibi/episode")).status).toBe(200);

      const detailKey = PROJECTION_KEYS.completedGameView("gilded-alibi", "detail");
      const episodeKey = PROJECTION_KEYS.completedGameView("gilded-alibi", "episode");
      expect(await store.get(detailKey)).not.toBeNull();
      expect(await store.get(episodeKey)).not.toBeNull();

      await db
        .update(schema.games)
        .set({ hiddenAt: "2026-12-06T14:00:00.000Z" })
        .where(eq(schema.games.id, GAME_UUID));

      const failingDeleteStore: PublicProjectionStore = {
        backend: "memory",
        get: (key) => store.get(key),
        put: (key, body) => store.put(key, body),
        async delete(key) {
          if (key === detailKey) {
            throw new Error("Simulated S3 DeleteObject transient outage");
          }
          await store.delete(key);
        },
      };

      // Direct transition call MUST reject instead of swallowing the DeleteObject failure.
      await expect(
        refreshPublicProjectionsForTransition(
          db,
          { kind: "game_hidden", gameId: GAME_UUID, gameSlug: "gilded-alibi", seasonId: "season-1" },
          { store: failingDeleteStore },
        ),
      ).rejects.toThrow("Simulated S3 DeleteObject transient outage");
      expect(await store.get(detailKey)).not.toBeNull();
      expect(await store.get(episodeKey)).toBeNull();

      // Best-effort wrapper catches the failure and schedules a durable SQS retry.
      await refreshPublicProjectionsBestEffort(
        db,
        { kind: "game_hidden", gameId: GAME_UUID, gameSlug: "gilded-alibi", seasonId: "season-1" },
        { store: failingDeleteStore },
      );
      await flushPendingCloudDispatches();

      expect(enqueuedBodies).toHaveLength(1);
      const envelope = parseAsyncJobEnvelope(enqueuedBodies[0]!);
      expect(envelope).toMatchObject({
        kind: "public_projection_refresh",
        targetId: GAME_UUID,
        payload: {
          transitionKind: "game_hidden",
          gameId: GAME_UUID,
          gameSlug: "gilded-alibi",
          seasonId: "season-1",
        },
      });

      // Once S3 recovers, executing the queued retry purges the surviving hidden view.
      const retryResult = await executeAsyncJob(db, envelope!);
      expect(retryResult.kind).toBe("public_projection_refresh");
      expect(await store.get(detailKey)).toBeNull();
      expect(await store.get(PROJECTION_KEYS.completedGameIdIndex(GAME_UUID))).toBeNull();
    } finally {
      setCloudJobTransportForTests(null);
      if (prevQueueUrl === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
    }
  });

  test("invalidates cached visual snapshots when replacement artwork is published via Studio or controlVisualMedia (MCP)", async () => {
    const prevJwtSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = prevJwtSecret ?? "test-jwt-secret-for-visual-publication";
    try {
      await seedPublicHouseData();
      await seedRBAC(db);
      const [producerRole] = await db
        .select()
        .from(schema.roles)
        .where(eq(schema.roles.name, "producer"));
      await db.insert(schema.userRoles).values({
        userId: "admin-1",
        roleId: producerRole!.id,
        grantedBy: "test",
      });
      const producerToken = await createSessionToken("admin-1", {
        roles: ["producer"],
        permissions: ["view_admin", "start_game"],
      });

      const makePng = async (r: number, g: number, b: number) =>
        sharp({
          create: { width: 4, height: 4, channels: 4, background: { r, g, b, alpha: 1 } },
        })
          .png()
          .toBuffer();

      const origArtifact = await storeVisualArtifact(db, GAME_UUID, await makePng(220, 40, 40));
      const replacementArtifact = await storeVisualArtifact(db, GAME_UUID, await makePng(40, 220, 40));

      const plan = planVisualScene({
        roomId: "lobby",
        backgroundArtifactId: origArtifact,
        cast: [
          {
            id: "player-1",
            name: "Mira Vance",
            referenceArtifactId: origArtifact,
            performanceInstructions: "",
          },
        ],
      });
      const scene = await prepareVisualScene(db, {
        gameId: GAME_UUID,
        boundarySequence: 0,
        plan,
      });
      await db
        .update(schema.visualScenes)
        .set({
          status: "ready",
          imageArtifactId: origArtifact,
          annotatedArtifactId: origArtifact,
          candidateArtifactId: replacementArtifact,
          anchors: [
            {
              playerId: "player-1",
              label: 1,
              confidence: "clear",
              head: { x: 0.2, y: 0.2, width: 0.1, height: 0.1 },
            },
          ],
        })
        .where(eq(schema.visualScenes.id, scene.id));

      const reviewReceipt = await controlVisualMedia(db, GAME_UUID, "admin-1", {
        action: "review",
        sceneId: scene.id,
        requestId: "review-replacement-1",
        expectedVersion: 0,
        review: {
          expectedRevision: 0,
          planHash: scene.planHash,
          mode: "scene",
          shots: [
            {
              sourceId: `artifact:${replacementArtifact}`,
              role: "overview",
              participantIds: ["player-1"],
              visibleParticipantIds: ["player-1"],
              anchors: [
                {
                  playerId: "player-1",
                  label: 1,
                  confidence: "clear",
                  head: { x: 0.2, y: 0.2, width: 0.1, height: 0.1 },
                },
              ],
              pointers: [],
            },
          ],
        },
      });
      expect(reviewReceipt.accepted).toBe(true);
      const replacementVersionId = reviewReceipt.versionId!;

      // 1. Prime cached viewer visual snapshot (sees original artwork).
      const visualApp = createVisualRoutes(db, { store });
      const initialRes = await visualApp.request("http://localhost/api/games/gilded-alibi/visual");
      expect(initialRes.status).toBe(200);
      expect(initialRes.headers.get(PROJECTION_HEADER)).toBe("miss");
      const initialBody = (await initialRes.json()) as {
        scenes: Array<{ id: string; imageUrl: string; publicationRevision: number }>;
      };
      expect(initialBody.scenes[0]?.imageUrl).toContain(origArtifact);

      const zeroVisualApp = createVisualRoutes(throwingDbProxy(), { store });
      const cachedHit = await zeroVisualApp.request("http://localhost/api/games/gilded-alibi/visual");
      expect(cachedHit.status).toBe(200);
      expect(cachedHit.headers.get(PROJECTION_HEADER)).toBe("hit");

      // 2. Publish replacement artwork through Studio's /api/admin/production/games/:id/visual/media route.
      const studioApp = createVisualReplayProductionRoutes(db);
      const studioPublish = await studioApp.request(
        `http://localhost/api/admin/production/games/${GAME_UUID}/visual/media`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${producerToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            action: "publish",
            sceneId: scene.id,
            requestId: "studio-publish-1",
            expectedVersion: 1,
            versionId: replacementVersionId,
            expectedPublication: 0,
          }),
        },
      );
      expect(studioPublish.status).toBe(200);

      // Cached visual view MUST be invalidated immediately, and next viewer load sees replacement artwork.
      expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "visual"))).toBeNull();
      const afterStudioRes = await visualApp.request("http://localhost/api/games/gilded-alibi/visual");
      expect(afterStudioRes.status).toBe(200);
      expect(afterStudioRes.headers.get(PROJECTION_HEADER)).toBe("miss");
      const afterStudioBody = (await afterStudioRes.json()) as {
        scenes: Array<{ id: string; imageUrl: string; publicationRevision: number }>;
      };
      expect(afterStudioBody.scenes[0]?.imageUrl).toContain(replacementArtifact);
      expect(afterStudioBody.scenes[0]?.publicationRevision).toBe(1);

      // 3. Publish back to the original version via controlVisualMedia directly (same path as MCP publish_production_image).
      const mcpPublish = await controlVisualMedia(
        db,
        GAME_UUID,
        "admin-1",
        {
          action: "publish",
          sceneId: scene.id,
          requestId: "mcp-publish-2",
          expectedVersion: 1,
          versionId: `original:${scene.id}`,
          expectedPublication: 1,
        },
        { oneAtATime: true },
      );
      expect(mcpPublish.accepted).toBe(true);
      expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "visual"))).toBeNull();

      const afterMcpRes = await visualApp.request("http://localhost/api/games/gilded-alibi/visual");
      expect(afterMcpRes.status).toBe(200);
      const afterMcpBody = (await afterMcpRes.json()) as {
        scenes: Array<{ id: string; imageUrl: string; publicationRevision: number }>;
      };
      expect(afterMcpBody.scenes[0]?.imageUrl).toContain(origArtifact);
      expect(afterMcpBody.scenes[0]?.publicationRevision).toBe(2);
    } finally {
      if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwtSecret;
    }
  });

  test("serializes completed-view backfills with game_hidden revocation so stale or overlapping reads can never resurrect hidden games", async () => {
    await seedPublicHouseData();

    // 1. Capture a stale visible game row BEFORE hiding.
    const [staleGameRow] = await db
      .select({
        id: schema.games.id,
        slug: schema.games.slug,
        gameKind: schema.games.gameKind,
        status: schema.games.status,
        hiddenAt: schema.games.hiddenAt,
        config: schema.games.config,
      })
      .from(schema.games)
      .where(eq(schema.games.id, GAME_UUID));
    expect(staleGameRow?.hiddenAt).toBeNull();

    // 2. Simulate an in-flight backfill paused mid-S3-put while an overlapping hide commits and purges.
    const detailKey = PROJECTION_KEYS.completedGameView("gilded-alibi", "detail");
    let markPutStarted!: () => void;
    const putStarted = new Promise<void>((resolve) => {
      markPutStarted = resolve;
    });
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const events: string[] = [];

    const gatedStore: PublicProjectionStore = {
      backend: "memory",
      get: (key) => store.get(key),
      async put(key, body) {
        if (key === detailKey) {
          events.push("backfill:put-start");
          markPutStarted();
          await putGate;
          events.push("backfill:put-write");
        }
        return store.put(key, body);
      },
      async delete(key) {
        if (key === detailKey) {
          events.push("hide:delete-detail");
        }
        return store.delete(key);
      },
    };

    const inFlightBackfill = writeCompletedGameViewProjection(
      db,
      staleGameRow!,
      "detail",
      { id: GAME_UUID, stale: true },
      { store: gatedStore },
    );
    await putStarted;

    // While the backfill holds the per-game advisory lock mid-put, admin hides the game and runs game_hidden.
    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-06T15:00:00.000Z" })
      .where(eq(schema.games.id, GAME_UUID));
    const overlappingHide = refreshPublicProjectionsForTransition(
      db,
      { kind: "game_hidden", gameId: GAME_UUID, gameSlug: "gilded-alibi", seasonId: "season-1" },
      { store: gatedStore },
    );

    // Give the hide transaction a moment to block on the per-game advisory lock before releasing the backfill put.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events).toEqual(["backfill:put-start"]);

    releasePut();
    await Promise.all([inFlightBackfill, overlappingHide]);

    // Backfill completed BEFORE game_hidden purged, so the hidden game stays completely purged!
    expect(events).toEqual(["backfill:put-start", "backfill:put-write", "hide:delete-detail"]);
    expect(await store.get(detailKey)).toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameIdIndex(GAME_UUID))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameEntry("gilded-alibi"))).toBeNull();

    // 3. A second late backfill arriving AFTER game_hidden with the stale pre-hide row MUST refuse to write!
    const lateWritten = await writeCompletedGameViewProjection(
      db,
      staleGameRow!,
      "detail",
      { id: GAME_UUID, resurrected: true },
      { store },
    );
    expect(lateWritten).toBe(false);
    expect(await store.get(detailKey)).toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameIdIndex(GAME_UUID))).toBeNull();
  });

  test("serializes collection cache-miss backfills with game_hidden so hidden games cannot overwrite refreshed collections", async () => {
    await seedPublicHouseData();
    const collectionKey = PROJECTION_KEYS.gamesCollection("type-influence");

    let markPutStarted!: () => void;
    const putStarted = new Promise<void>((resolve) => {
      markPutStarted = resolve;
    });
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    let firstPutIntercepted = false;
    const order: string[] = [];

    const gatedStore: PublicProjectionStore = {
      backend: "memory",
      get: (key) => store.get(key),
      async put(key, body) {
        if (key === collectionKey && !firstPutIntercepted) {
          firstPutIntercepted = true;
          order.push("backfill:put-start");
          markPutStarted();
          await putGate;
          order.push("backfill:put-write");
        } else if (key === collectionKey) {
          order.push("hide:put-write");
        }
        return store.put(key, body);
      },
      delete: (key) => store.delete(key),
    };

    const pagesApp = createPublicGamesPageRoutes(db, { store: gatedStore });
    const inFlightRead = pagesApp.request(
      "http://localhost/api/public-games/page?kind=influence&collection=all&status=all&category=all",
    );
    await putStarted;

    // While the collection miss holds its snapshot lock mid-put, hide the game and trigger game_hidden.
    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-06T16:00:00.000Z" })
      .where(eq(schema.games.id, GAME_UUID));
    const overlappingHide = refreshPublicProjectionsForTransition(
      db,
      { kind: "game_hidden", gameId: GAME_UUID, gameSlug: "gilded-alibi", seasonId: "season-1" },
      { store: gatedStore },
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual(["backfill:put-start"]);

    releasePut();
    const [missRes] = await Promise.all([inFlightRead, overlappingHide]);
    expect(missRes.status).toBe(200);
    expect(order).toEqual(["backfill:put-start", "backfill:put-write", "hide:put-write"]);

    // Subsequent zero-DB collection hit must reflect the post-hide refresh (hidden game excluded).
    const zPages = createPublicGamesPageRoutes(throwingDbProxy(), { store });
    const hitRes = await zPages.request(
      "http://localhost/api/public-games/page?kind=influence&collection=all&status=all&category=all",
    );
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    const hitBody = (await hitRes.json()) as { items: Array<{ game: { id: string } }> };
    expect(hitBody.items.some((item) => item.game.id === GAME_UUID)).toBe(false);
  });

  test("invalidates cached postgame media on backfill request and failure, and never caches mutable waiting_inputs state", async () => {
    await seedPublicHouseData();
    const gamesApp = createGameRoutes(db, { store });
    const mediaKey = PROJECTION_KEYS.completedGameView("gilded-alibi", "media");

    // 1. Prime cached not_requested state.
    const initialRes = await gamesApp.request("http://localhost/api/games/gilded-alibi/postgame/media");
    expect(initialRes.status).toBe(200);
    expect((await initialRes.json()) as { status: string }).toMatchObject({ status: "not_requested" });
    expect(await store.get(mediaKey)).not.toBeNull();

    // 2. Request backfill -> transitions to waiting_inputs and invalidates cached not_requested snapshot.
    const reqResult = await requestPostgameMedia(db, {
      gameId: GAME_UUID,
      actorUserId: "admin-1",
      action: "backfill",
      reason: "test-backfill",
      source: "test",
    });
    expect(reqResult.outcome).toBe("waiting_inputs");
    expect(await store.get(mediaKey)).toBeNull();

    // Reading waiting_inputs must NOT re-pin the mutable state in S3.
    const waitingRes = await gamesApp.request("http://localhost/api/games/gilded-alibi/postgame/media");
    expect(waitingRes.status).toBe(200);
    expect((await waitingRes.json()) as { status: string }).toMatchObject({ status: "waiting_inputs" });
    expect(await store.get(mediaKey)).toBeNull();

    // 3. Simulate a leased rendering attempt failing -> invalidates any stale snapshot and serves failed.
    const leaseToken = "lease-token-for-failure-test";
    const now = new Date("2026-12-06T17:00:00.000Z");
    await db
      .update(schema.gamePostgameMedia)
      .set(await storeFields({
        status: "rendering",
        attemptNumber: 1,
        artifactVersion: "art-v1",
        renderInputSnapshot: { stub: true } as never,
        renderInputSnapshotHash: "sha256:test",
        renderInputSnapshotVersion: 1,
        rendererVersion: "remotion-v2",
        timingContractVersion: "v1",
        musicAssetId: "golden-verdict-max",
        leaseTokenHash: hashPostgameMediaToken(leaseToken),
        leaseExpiresAt: new Date(now.getTime() + 60_000).toISOString(),
        updatedAt: now.toISOString(),
      }, { renderInputSnapshot: "json-gzip" }))
      .where(eq(schema.gamePostgameMedia.gameId, GAME_UUID));
    // Put a synthetic stale media doc to verify failPostgameMediaAttempt actively purges it.
    await store.put(mediaKey, JSON.stringify({ schemaVersion: 1, status: "not_requested" }));

    const failed = await failPostgameMediaAttempt(
      db,
      {
        gameId: GAME_UUID,
        attemptNumber: 1,
        leaseToken,
        category: "render_error",
        message: "Simulated Remotion crash",
      },
      now,
    );
    expect(failed).toBe(true);
    expect(await store.get(mediaKey)).toBeNull();

    const failedRes = await gamesApp.request("http://localhost/api/games/gilded-alibi/postgame/media");
    expect(failedRes.status).toBe(200);
    expect((await failedRes.json()) as { status: string }).toMatchObject({ status: "failed" });
    expect(await store.get(mediaKey)).not.toBeNull();
  });

  test("purges identity-bearing completed-game views on player_visibility_changed so deleted-account owner identities are never served from S3", async () => {
    await seedPublicHouseData();
    const agentId = "55555555-5555-4555-8555-555555555555";
    await db
      .update(schema.users)
      .set({ displayName: "Deleted Architect", handle: "deleted-architect" })
      .where(eq(schema.users.id, "admin-1"));
    await db.insert(schema.agentProfiles).values({
      id: agentId,
      userId: "admin-1",
      name: "Mira Vance",
      personality: "Calculated strategist",
      personaKey: "strategic",
    });
    await db
      .update(schema.gamePlayers)
      .set({ agentProfileId: agentId })
      .where(eq(schema.gamePlayers.id, "player-1"));

    const gamesApp = createGameRoutes(db, { store });
    const detailKey = PROJECTION_KEYS.completedGameView("gilded-alibi", "detail");
    const framesKey = PROJECTION_KEYS.completedGameView("gilded-alibi", "replay-frames-full");

    const beforeRes = await gamesApp.request("http://localhost/api/games/gilded-alibi");
    expect(beforeRes.status).toBe(200);
    const beforeBody = (await beforeRes.json()) as {
      players: Array<{ currentAgent?: { owner?: { displayName?: string; handle?: string } | null } | null }>;
    };
    expect(beforeBody.players[0]?.currentAgent?.owner).toMatchObject({
      displayName: "Deleted Architect",
      handle: "deleted-architect",
    });
    expect(await store.get(detailKey)).not.toBeNull();
    // Seed a cached replay-frames snapshot as well to verify it is purged alongside detail.
    await store.put(framesKey, JSON.stringify({ schemaVersion: 1, payload: { frames: [] } }));

    // Delete the owner account and emit player_visibility_changed.
    await db
      .update(schema.users)
      .set({ deletedAt: "2026-12-06T18:00:00.000Z", displayName: null, handle: null })
      .where(eq(schema.users.id, "admin-1"));
    await refreshPublicProjectionsForTransition(
      db,
      {
        kind: "player_visibility_changed",
        userId: "admin-1",
        userPublicId: "44444444-4444-4444-8444-444444444444",
        previousHandle: "deleted-architect",
        agentIds: [agentId],
      },
      { store },
    );

    expect(await store.get(detailKey)).toBeNull();
    expect(await store.get(framesKey)).toBeNull();

    // Fresh load must rebuild without the deleted owner's identity.
    const afterRes = await gamesApp.request("http://localhost/api/games/gilded-alibi");
    expect(afterRes.status).toBe(200);
    const afterText = await afterRes.text();
    expect(afterText).not.toContain("Deleted Architect");
    expect(afterText).not.toContain("deleted-architect");
  });

  test("fences overlapping visual cache-miss reads against concurrent replacement artwork publication", async () => {
    await seedPublicHouseData();
    const makePng = async (r: number, g: number, b: number) =>
      sharp({
        create: { width: 4, height: 4, channels: 4, background: { r, g, b, alpha: 1 } },
      })
        .png()
        .toBuffer();

    const origArtifact = await storeVisualArtifact(db, GAME_UUID, await makePng(200, 30, 30));
    const replacementArtifact = await storeVisualArtifact(db, GAME_UUID, await makePng(30, 200, 30));

    const plan = planVisualScene({
      roomId: "lobby",
      backgroundArtifactId: origArtifact,
      cast: [
        {
          id: "player-1",
          name: "Mira Vance",
          referenceArtifactId: origArtifact,
          performanceInstructions: "",
        },
      ],
    });
    const scene = await prepareVisualScene(db, {
      gameId: GAME_UUID,
      boundarySequence: 0,
      plan,
    });
    await db
      .update(schema.visualScenes)
      .set({
        status: "ready",
        imageArtifactId: origArtifact,
        annotatedArtifactId: origArtifact,
        candidateArtifactId: replacementArtifact,
        anchors: [
          {
            playerId: "player-1",
            label: 1,
            confidence: "clear",
            head: { x: 0.2, y: 0.2, width: 0.1, height: 0.1 },
          },
        ],
      })
      .where(eq(schema.visualScenes.id, scene.id));

    const review = await controlVisualMedia(db, GAME_UUID, "admin-1", {
      action: "review",
      sceneId: scene.id,
      requestId: "review-concurrent-1",
      expectedVersion: 0,
      review: {
        expectedRevision: 0,
        planHash: scene.planHash,
        mode: "scene",
        shots: [
          {
            sourceId: `artifact:${replacementArtifact}`,
            role: "overview",
            participantIds: ["player-1"],
            visibleParticipantIds: ["player-1"],
            anchors: [
              {
                playerId: "player-1",
                label: 1,
                confidence: "clear",
                head: { x: 0.2, y: 0.2, width: 0.1, height: 0.1 },
              },
            ],
            pointers: [],
          },
        ],
      },
    });
    expect(review.accepted).toBe(true);

    const visualKey = PROJECTION_KEYS.completedGameView("gilded-alibi", "visual");
    let markPutStarted!: () => void;
    const putStarted = new Promise<void>((resolve) => {
      markPutStarted = resolve;
    });
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const order: string[] = [];

    const gatedStore: PublicProjectionStore = {
      backend: "memory",
      get: (key) => store.get(key),
      async put(key, body) {
        if (key === visualKey) {
          order.push("visual-miss:put-start");
          markPutStarted();
          await putGate;
          order.push("visual-miss:put-write");
        }
        return store.put(key, body);
      },
      async delete(key) {
        if (key === visualKey) {
          order.push("publish:delete-visual");
        }
        return store.delete(key);
      },
    };
    setPublicProjectionStoreForTests(gatedStore);

    const visualApp = createVisualRoutes(db, { store: gatedStore });
    const inFlightVisualRead = visualApp.request("http://localhost/api/games/gilded-alibi/visual");
    await putStarted;

    // Publish replacement artwork while the visual cache-miss read holds the per-game lock mid-put.
    const concurrentPublish = controlVisualMedia(
      db,
      GAME_UUID,
      "admin-1",
      {
        action: "publish",
        sceneId: scene.id,
        requestId: "publish-concurrent-1",
        expectedVersion: 1,
        versionId: review.versionId!,
        expectedPublication: 0,
      },
      { oneAtATime: true },
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual(["visual-miss:put-start"]);

    releasePut();
    const [firstRes, pubReceipt] = await Promise.all([inFlightVisualRead, concurrentPublish]);
    expect(firstRes.status).toBe(200);
    expect(pubReceipt.accepted).toBe(true);
    expect(order).toEqual(["visual-miss:put-start", "visual-miss:put-write", "publish:delete-visual"]);

    // The old visual payload was purged by publish, so the next viewer session loads the replacement artwork.
    expect(await store.get(visualKey)).toBeNull();
    setPublicProjectionStoreForTests(store);
    const freshVisualApp = createVisualRoutes(db, { store });
    const nextRes = await freshVisualApp.request("http://localhost/api/games/gilded-alibi/visual");
    expect(nextRes.status).toBe(200);
    const nextBody = (await nextRes.json()) as {
      scenes: Array<{ imageUrl: string; publicationRevision: number }>;
    };
    expect(nextBody.scenes[0]?.imageUrl).toContain(replacementArtifact);
    expect(nextBody.scenes[0]?.publicationRevision).toBe(1);
  });

  test("caches audio and transcript projections for completed games with settled live-mode audio, while withholding unsettled tracks", async () => {
    await seedPublicHouseData();
    await db
      .update(schema.games)
      .set({
        config: JSON.stringify({
          visibility: "public",
          audioMode: true,
          providerManifest: [{ catalogId: DEFAULT_MODEL_CATALOG_ID }],
        }),
      })
      .where(eq(schema.games.id, GAME_UUID));

    const voices = await storeJson({ house: { voiceId: "eve", label: "House" } });
    const manifest = await storeJson({
      version: 1,
      gameId: GAME_UUID,
      throughEventSequence: 5,
      lines: [],
    });

    // 1. Live track still behind throughEventSequence -> NOT settled, must not cache.
    const [track] = await db
      .insert(schema.gameAudioTracks)
      .values({
        gameId: GAME_UUID,
        mode: "live",
        status: "ready",
        active: true,
        voices: voices as never,
        manifest: manifest as never,
        budgetUsd: 1,
        throughEventSequence: 5,
        readyEventSequence: 3,
      })
      .returning({ id: schema.gameAudioTracks.id });

    const audioApp = createAudioRoutes(db, { store });
    const gamesApp = createGameRoutes(db, { store });

    expect(await isCompletedGameAudioSettled(db, { id: GAME_UUID, gameKind: "influence", config: { audioMode: true } })).toBe(false);
    expect((await audioApp.request("http://localhost/api/games/gilded-alibi/audio?audience=public&thinking=off")).status).toBe(200);
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "audio-public-off"))).toBeNull();
    expect((await gamesApp.request("http://localhost/api/games/gilded-alibi/transcript")).status).toBe(200);
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "transcript"))).toBeNull();

    // 2. Once the live track's readyEventSequence catches up, it IS settled and populates projections.
    await db
      .update(schema.gameAudioTracks)
      .set({ readyEventSequence: 5 })
      .where(eq(schema.gameAudioTracks.id, track!.id));

    expect(await isCompletedGameAudioSettled(db, { id: GAME_UUID, gameKind: "influence", config: { audioMode: true } })).toBe(true);
    expect((await audioApp.request("http://localhost/api/games/gilded-alibi/audio?audience=public&thinking=off")).status).toBe(200);
    expect((await gamesApp.request("http://localhost/api/games/gilded-alibi/transcript")).status).toBe(200);

    // Subsequent requests hit S3 with 0 DB queries!
    const zeroDb = throwingDbProxy();
    const hitAudio = await createAudioRoutes(zeroDb, { store }).request(
      "http://localhost/api/games/gilded-alibi/audio?audience=public&thinking=off",
    );
    expect(hitAudio.status).toBe(200);
    expect(hitAudio.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitAudio.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const hitTranscript = await createGameRoutes(zeroDb, { store }).request(
      "http://localhost/api/games/gilded-alibi/transcript",
    );
    expect(hitTranscript.status).toBe(200);
    expect(hitTranscript.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitTranscript.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
  });

  test("serializes backfill-public-projections game entry writes with overlapping game_hidden revocation", async () => {
    await seedPublicHouseData();
    const entryKey = PROJECTION_KEYS.completedGameEntry("gilded-alibi");

    let markPutStarted!: () => void;
    const putStarted = new Promise<void>((resolve) => {
      markPutStarted = resolve;
    });
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const order: string[] = [];

    const gatedStore: PublicProjectionStore = {
      backend: "memory",
      get: (key) => store.get(key),
      async put(key, body) {
        if (key === entryKey) {
          order.push("backfill:put-start");
          markPutStarted();
          await putGate;
          order.push("backfill:put-write");
        }
        return store.put(key, body);
      },
      async delete(key) {
        if (key === entryKey) {
          order.push("hide:delete-entry");
        }
        return store.delete(key);
      },
    };

    const inFlightBackfill = runBackfillPublicProjections(db, {
      sections: new Set(["games"]),
      store: gatedStore,
    });
    await putStarted;

    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-06T19:00:00.000Z" })
      .where(eq(schema.games.id, GAME_UUID));
    const overlappingHide = refreshPublicProjectionsForTransition(
      db,
      { kind: "game_hidden", gameId: GAME_UUID, gameSlug: "gilded-alibi", seasonId: "season-1" },
      { store: gatedStore },
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual(["backfill:put-start"]);

    releasePut();
    await Promise.all([inFlightBackfill, overlappingHide]);

    expect(order).toEqual(["backfill:put-start", "backfill:put-write", "hide:delete-entry"]);
    expect(await store.get(entryKey)).toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameIdIndex(GAME_UUID))).toBeNull();
  });

  test("serializes concurrent map merges for werewolf-characters and visual-artifacts without lost updates", async () => {
    await seedPublicHouseData();
    const game = {
      id: GAME_UUID,
      slug: "gilded-alibi",
      gameKind: "influence" as const,
      status: "completed" as const,
      hiddenAt: null,
      config: PUBLIC_CONFIG,
    };
    const img1 = await storeImage(await makeTestWebp(10, 20, 30));
    const img2 = await storeImage(await makeTestWebp(40, 50, 60));

    await Promise.all([
      mergeCompletedGameViewMapProjection(db, game, "visual-artifacts", (existing) => ({
        ...existing,
        "art-1": img1,
      }), { store }),
      mergeCompletedGameViewMapProjection(db, game, "visual-artifacts", (existing) => ({
        ...existing,
        "art-2": img2,
      }), { store }),
    ]);

    const raw = await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "visual-artifacts"));
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!.body) as { payload: Record<string, unknown> };
    expect(Object.keys(parsed.payload).sort()).toEqual(["art-1", "art-2"]);
  });

  test("caches negative card-portrait cutouts (404) with zero DB hits on repeat and purges on agent_profile_updated", async () => {
    await seedPublicHouseData();
    const agentId = "55555555-5555-4555-8555-555555555555";
    await db.insert(schema.agentProfiles).values({
      id: agentId,
      userId: "admin-1",
      name: "Mira Vance",
      personality: "strategic",
      personaKey: "strategic",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    await db
      .update(schema.gamePlayers)
      .set({ agentProfileId: agentId, userId: "admin-1" })
      .where(eq(schema.gamePlayers.id, "player-1"));

    const entryApp = createGameEntryRoutes(db, { store });
    const first = await entryApp.request("http://localhost/api/game-entries/gilded-alibi/card/portrait/player-1?kind=cutout");
    expect(first.status).toBe(404);
    expect(first.headers.get(PROJECTION_HEADER)).toBe("miss");

    // Repeat request hits negative S3 cache with zero DB queries.
    const zeroEntryApp = createGameEntryRoutes(throwingDbProxy(), { store });
    const cached404 = await zeroEntryApp.request("http://localhost/api/game-entries/gilded-alibi/card/portrait/player-1?kind=cutout");
    expect(cached404.status).toBe(404);
    expect(cached404.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(cached404.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // When cutout/profile artwork updates, card-portraits is purged automatically.
    await refreshPublicProjectionsForTransition(db, { kind: "agent_profile_updated", agentId }, { store });
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"))).toBeNull();
  });

  test("revalidates missing card-portrait cutouts under the projection lock and never overwrites positive entries", async () => {
    await seedPublicHouseData();
    const opaquePng = await sharp({
      create: { width: 100, height: 150, channels: 4, background: { r: 220, g: 180, b: 140, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const transparentPng = await sharp({
      create: { width: 100, height: 150, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .composite([
        {
          input: await sharp({
            create: { width: 40, height: 80, channels: 4, background: { r: 80, g: 140, b: 220, alpha: 1 } },
          })
            .png()
            .toBuffer(),
          top: 20,
          left: 30,
        },
      ])
      .png()
      .toBuffer();

    const opaquePayload = await storeImage(opaquePng);
    const transparentPayload = await storeImage(transparentPng);
    await db.insert(schema.visualArtifacts).values([
      { id: "cutout-src-1", gameId: GAME_UUID, contentHash: opaquePayload.sha256, image: opaquePayload, width: 100, height: 150 },
      { id: "cutout-ready-1", gameId: GAME_UUID, contentHash: transparentPayload.sha256, image: transparentPayload, width: 100, height: 150 },
    ]);
    await db.insert(schema.visualGameAssets).values({
      gameId: GAME_UUID,
      profiles: [],
      cast: [
        {
          id: "player-1",
          name: "Mira Vance",
          referenceArtifactId: "cutout-src-1",
          performanceInstructions: "",
          headRectangle: { x: 0.3, y: 0.1, width: 0.3, height: 0.2 },
        },
      ],
    });

    const entryApp = createGameEntryRoutes(db, { store });
    const cardPortraitsKey = PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits");

    // 1. Hold the per-game projection lock while a card cutout request observes
    //    the opaque source (missing cutout) and then waits on the lock. Commit
    //    the ready cutout inside the lock (matching saveReadyCharacterArt + purge)
    //    before releasing so the waiting negative write MUST revalidate and bail out.
    let racingRequest!: Response | Promise<Response>;
    await withGameProjectionLock(db, GAME_UUID, async (tx) => {
      racingRequest = entryApp.request(
        "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-1?kind=cutout",
      );
      const deadline = Date.now() + 5_000;
      let blocked = false;
      while (Date.now() < deadline) {
        const waiting = await tx.execute(
          sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted LIMIT 1`,
        );
        if (waiting.length > 0) {
          blocked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true);

      await tx.insert(schema.visualCharacterCutouts).values({
        sourceArtifactId: "cutout-src-1",
        artifactId: "cutout-ready-1",
      });
      await store.delete(cardPortraitsKey);
    });

    const racedRes = await racingRequest;
    expect(racedRes.status).toBe(404);
    // The stale miss must NOT have persisted a cached 404 after the cutout became ready.
    expect(await store.get(cardPortraitsKey)).toBeNull();

    // Follow-up request immediately serves the newly committed cutout and caches it positively.
    const positiveRes = await entryApp.request(
      "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-1?kind=cutout",
    );
    expect(positiveRes.status).toBe(200);
    expect(positiveRes.headers.get("Content-Type")).toBe("image/png");

    const zeroEntryApp = createGameEntryRoutes(throwingDbProxy(), { store });
    const cachedPositive = await zeroEntryApp.request(
      "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-1?kind=cutout",
    );
    expect(cachedPositive.status).toBe(200);
    expect(cachedPositive.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(cachedPositive.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // 2. A concurrent miss must never overwrite an existing positive entry in card-portraits.
    await db
      .delete(schema.visualCharacterCutouts)
      .where(eq(schema.visualCharacterCutouts.sourceArtifactId, "cutout-src-1"));
    const seededPositiveBody = (await store.get(cardPortraitsKey))!.body;
    let getCalls = 0;
    const missThenHitStore: PublicProjectionStore = {
      backend: "memory",
      async get(key) {
        if (key === cardPortraitsKey) {
          getCalls += 1;
          if (getCalls === 1) return null; // Simulate initial miss before sibling populated cache.
        }
        return store.get(key);
      },
      async put(key, body) {
        return store.put(key, body);
      },
      async delete(key) {
        return store.delete(key);
      },
    };
    const racingMissApp = createGameEntryRoutes(db, { store: missThenHitStore });
    const missRes = await racingMissApp.request(
      "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-1?kind=cutout",
    );
    expect(missRes.status).toBe(404);
    expect(getCalls).toBe(2);
    expect((await store.get(cardPortraitsKey))!.body).toBe(seededPositiveBody);
  });

  test("short-circuits Werewolf 409 on /api/games/:id and incompatible /cuts audiences from S3 without waking DB", async () => {
    await seedPublicHouseData();
    const wwUuid = "66666666-6666-4666-8666-666666666666";
    await db.insert(schema.games).values({
      id: wwUuid,
      slug: "crimson-hollow",
      gameKind: "werewolf",
      config: PUBLIC_CONFIG,
      status: "completed",
      trackType: "custom",
      createdAt: "2026-12-05T12:00:00.000Z",
      endedAt: "2026-12-05T13:00:00.000Z",
    });

    // Warm completed entries and default Influence cuts (which also populates cuts-public alias).
    const entryApp = createGameEntryRoutes(db, { store });
    expect((await entryApp.request("http://localhost/api/game-entries/gilded-alibi/card?view=metadata")).status).toBe(200);
    expect((await entryApp.request("http://localhost/api/game-entries/crimson-hollow/card?view=metadata")).status).toBe(200);

    const resultsApp = createGameResultsRoutes(db, { store });
    const firstCuts = await resultsApp.request("http://localhost/api/games/gilded-alibi/cuts");
    expect(firstCuts.status).toBe(200);
    expect(firstCuts.headers.get(PROJECTION_HEADER)).toBe("miss");

    // Zero-DB assertions:
    const zeroDb = throwingDbProxy();
    const zeroGamesApp = createGameRoutes(zeroDb, { store });
    const zeroResultsApp = createGameResultsRoutes(zeroDb, { store });

    // 1. Completed Werewolf slug on /api/games/:id & /postgame/highlights returns 409 from S3 with zero DB.
    const wwDetail = await zeroGamesApp.request("http://localhost/api/games/crimson-hollow");
    expect(wwDetail.status).toBe(409);
    expect(wwDetail.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(wwDetail.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const wwHighlights = await zeroGamesApp.request("http://localhost/api/games/crimson-hollow/postgame/highlights");
    expect(wwHighlights.status).toBe(409);
    expect(wwHighlights.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(wwHighlights.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // 2. Influence /cuts?audience=public hits canonical alias without waking DB.
    const aliasCuts = await zeroResultsApp.request("http://localhost/api/games/gilded-alibi/cuts?audience=public");
    expect(aliasCuts.status).toBe(200);
    expect(aliasCuts.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(aliasCuts.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // 3. Incompatible audience for Influence or Werewolf short-circuits to 404 without waking DB.
    const badInfluenceCuts = await zeroResultsApp.request("http://localhost/api/games/gilded-alibi/cuts?audience=omniscient");
    expect(badInfluenceCuts.status).toBe(404);
    expect(badInfluenceCuts.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(badInfluenceCuts.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const badWerewolfCuts = await zeroResultsApp.request("http://localhost/api/games/crimson-hollow/cuts?audience=public");
    expect(badWerewolfCuts.status).toBe(404);
    expect(badWerewolfCuts.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(badWerewolfCuts.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
  });

  test("serves first-page /api/players/:identifier/history from S3 with zero DB queries and purges on account deletion", async () => {
    await seedPublicHouseData();
    const publicId = "44444444-4444-4444-8444-444444444444";
    await db
      .update(schema.users)
      .set({ handle: "curator" })
      .where(eq(schema.users.id, "admin-1"));
    await db
      .update(schema.gamePlayers)
      .set({ userId: "admin-1" })
      .where(eq(schema.gamePlayers.id, "player-1"));

    const playersApp = createPublicPlayerRoutes(db, { store });
    const missRes = await playersApp.request("http://localhost/api/players/curator/history?game=all");
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    const missBody = (await missRes.json()) as { identity: { handle: string }; items: unknown[]; nextCursor: string | null };
    expect(missBody.identity.handle).toBe("curator");
    expect(Array.isArray(missBody.items)).toBe(true);

    // Repeat first-page calls by handle or UUID and across game filters serve directly from S3 with zero DB.
    const zeroPlayersApp = createPublicPlayerRoutes(throwingDbProxy(), { store });
    for (const url of [
      "http://localhost/api/players/curator/history?game=all",
      "http://localhost/api/players/curator/history?game=influence",
      `http://localhost/api/players/${publicId}/history?game=werewolf`,
    ]) {
      const hitRes = await zeroPlayersApp.request(url);
      expect(hitRes.status).toBe(200);
      expect(hitRes.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(hitRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    }

    // Account deletion purges player history projection immediately.
    await db
      .update(schema.users)
      .set({ deletedAt: "2026-12-06T20:00:00.000Z" })
      .where(eq(schema.users.id, "admin-1"));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "player_visibility_changed", userId: "admin-1", userPublicId: publicId, previousHandle: "curator" },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.playerHistoryByPublicId(publicId))).toBeNull();
  });
});
