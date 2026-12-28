import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Hono } from "hono";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql, TransactionRollbackError } from "drizzle-orm";
import OpenAI from "openai";
import sharp from "sharp";
import {
  createProviderAdapter,
  DEFAULT_MODEL_CATALOG_ID,
  fixtureRetrospectiveCapacity,
  fixtureWerewolfRetrospective,
  modelCatalogEntryById,
  type LlmProviderRuntime,
} from "@influence/engine";
import { planVisualScene } from "@influence/engine/visual-scene-plan";
import { runWerewolf, type WerewolfAgent } from "@influence/engine/werewolf";
import { generateWerewolfHouseNarration } from "@influence/engine/werewolf/house-narration";
import { projectWerewolfProductionWatch } from "@influence/engine/werewolf/watch";
import type { WerewolfWatchWindow } from "@influence/engine/werewolf/watch-contract";
import { schema, type DrizzleDB } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { createSessionToken } from "../middleware/auth.js";
import { DATABASE_STATE_HEADER } from "../middleware/database-wake.js";
import { createPendingWorkFlushMiddleware } from "../middleware/pending-work-flush.js";
import { createAgentProfileRoutes } from "../routes/agent-profiles.js";
import { createAudioRoutes } from "../routes/audio.js";
import { createAuthRoutes } from "../routes/auth.js";
import { createBillingRoutes } from "../routes/billing.js";
import { createChampionshipRoutes } from "../routes/championships.js";
import { createEpisodeRoutes } from "../routes/episodes.js";
import { createFreeQueueRoutes } from "../routes/free-queue.js";
import { createGameAssetRoutes } from "../routes/game-assets.js";
import { createGameEntryRoutes } from "../routes/game-entries.js";
import { createGameResultsRoutes } from "../routes/game-results.js";
import { createGameRoutes } from "../routes/games.js";
import { createHouseShareRoutes } from "../routes/house-share-links.js";
import { createProfileRoutes } from "../routes/profile.js";
import { createPublicGamesPageRoutes, readPublicGamesPage } from "../routes/public-games-page.js";
import { createPublicPlayerRoutes } from "../routes/public-players.js";
import {
  MUTABLE_PUBLIC_CACHE_CONTROL,
  PROJECTION_HEADER,
  REPLAY_PUBLIC_CACHE_CONTROL,
} from "../lib/public-projection-http.js";
import { createSeasonRoutes } from "../routes/seasons.js";
import { createVisualRoutes } from "../routes/visual.js";
import { createVisualReplayProductionRoutes } from "../routes/visual-replay-production.js";
import { createWatchIntelligenceRoutes } from "../routes/watch-intelligence.js";
import { createWerewolfRoutes } from "../routes/werewolf.js";
import { runBackfillPublicProjections } from "../scripts/backfill-public-projections.js";
import { warmCompletedGameProjections, warmIdlePublicNonCompletedGameProjections, warmTargetedCompletedGameViews } from "../services/completed-game-projection-warmer.js";
import { readGameCardCutoutSourceSignatures } from "../services/game-card-cutout.js";
import {
  flushPendingCardPortraitWarms,
  resetCardPortraitWarmDispatchCooldownForTests,
  scheduleOpeningCastCardPortraitWarm,
  warmOpeningCastCardPortraits,
} from "../services/game-card-portraits.js";
import { withPublicArtworkCapacity } from "../services/public-artwork-admission.js";
import { executeAsyncJob, parseAsyncJobEnvelope } from "../services/async-job-runner.js";
import { isCompletedGameAudioSettled } from "../services/audio-frontier.js";
import {
  flushPendingCloudDispatches,
  setCloudJobTransportForTests,
} from "../services/cloud-job-dispatcher.js";
import {
  GameAssetError,
  type GameAssetStorage,
  type NormalizedGameImage,
} from "../services/game-asset-storage.js";
import { CURRENT_PRIVACY_VERSION, CURRENT_TERMS_VERSION } from "../services/legal-acceptance.js";
import {
  setPayloadObjectStoreForTests,
  storeFields,
  storeImage,
  storeJson,
  type PayloadObjectStore,
  type StoredPayload,
} from "../services/payload-storage.js";
import { testPayloadStore } from "./payload-test-store.js";
import { requestPostgameMedia } from "../services/postgame-media-coordinator.js";
import { hashPostgameMediaToken } from "../services/postgame-media-worker-auth.js";
import { failPostgameMediaAttempt } from "../services/postgame-media-worker.js";
import {
  ACTIVE_INFLUENCE_SUMMARY_MAX_AGE_MS,
  buildPublicGamesCatalogSnapshot,
  canonicalPublicGamesCollectionKey,
  defaultCanonicalCollectionSpecs,
  resolveCompletedGameSlugFromStore,
  withGameProjectionLock,
  writeCompletedGameIdIndexToStore,
} from "../services/public-game-projections.js";
import {
  createMemoryPublicProjectionStore,
  EPISODE_DEPENDENT_COMPLETED_GAME_VIEWS,
  mergeCompletedGameViewMapProjection,
  mergePublicNonCompletedCardPortraitsProjection,
  PROJECTION_KEYS,
  readCompletedGameEntryMetadataProjection,
  readCompletedGameViewProjection,
  readPublicGameEntrySnapshot,
  readPublicGamesCatalogProjection,
  readPublicGamesOverviewSnapshot,
  readPublicGamesPageProjection,
  readPublicNonCompletedCardPortraitsProjection,
  readPublicRecentlyFinishedSnapshot,
  readPublicSeasonBundleSnapshot,
  readPublicSeasonsIndexSnapshot,
  readPublicShareLinkProjection,
  refreshPublicProjectionsBestEffort,
  refreshPublicProjectionsForTransition,
  refreshPublicSeasonBundleSnapshot,
  setPublicProjectionStoreForTests,
  tryReadPublicSeasonBundleByIdOrSlugFromStore,
  tryReadPublicSeasonBundleFromStore,
  tryReadSeasonReceiptTotalsFromStore,
  writeCompletedGameViewProjection,
  type MemoryPublicProjectionStore,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { tryZeroWakeReadSeasonGameReceipts } from "../game-mcp/zero-wake-reads.js";
import { CognitiveArtifactReadModel } from "../services/cognitive-artifact-read-model.js";
import { getGameCostDetail } from "../services/provider-cost-accounting";
import { readGamePresentation } from "../services/game-presentation.js";
import { retryFailedGame } from "../services/game-retry.js";
import { getGameWatchReplayFrames } from "../services/game-watch-state.js";
import { syncBillingCatalogFromStripe, type StripeBillingClient } from "../services/stripe-billing.js";
import { appendGameEvents } from "../services/game-events.js";
import { GameState, Phase, projectViewerDecisionEvent } from "@influence/engine";
import { GAME_WATCH_STATE_SUMMARY_SCHEMA_VERSION, refreshGameWatchStateSummary } from "../services/game-watch-state-summary.js";
import { listHouseGames } from "../services/house-game-access.js";
import { controlVisualMedia } from "../services/visual-media-repair.js";
import { prepareVisualScene, storeVisualArtifact } from "../services/visual-scene-store.js";
import { getPublicGameAlliances } from "../services/public-alliance-read-model.js";
import { createApiProviderExecutionHooks } from "../services/provider-call-journal.js";
import { getPublicWatchIntelligence } from "../services/public-watch-intelligence.js";
import { getPublicGameCompetitionReceipts } from "../services/season-read-model.js";
import {
  claimWerewolfGame,
  createWerewolfGame,
  createWerewolfStore,
  readWerewolfEvents,
} from "../services/werewolf-games.js";
import { readWerewolfDecisions } from "../services/werewolf-decisions.js";
import {
  readWerewolfPresentation,
  readWerewolfWatch,
  readWerewolfWatchPosition,
} from "../services/werewolf-presentation.js";
import { readWerewolfThinking } from "../services/werewolf-thinking.js";
import { setupTestDB } from "./test-utils.js";
import { insertOwner } from "./durable-run-test-utils.js";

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
const savedInheritedAsyncJobsQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;

beforeEach(async () => {
  delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  setCloudJobTransportForTests(null);
  db = await setupTestDB();
  store = createMemoryPublicProjectionStore();
  setPublicProjectionStoreForTests(store);
});

afterEach(async () => {
  await flushPendingCardPortraitWarms();
  resetCardPortraitWarmDispatchCooldownForTests();
  setCloudJobTransportForTests(null);
  setPublicProjectionStoreForTests(null);
});

afterAll(() => {
  if (savedInheritedAsyncJobsQueueUrl === undefined) {
    delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  } else {
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = savedInheritedAsyncJobsQueueUrl;
  }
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

function createInMemoryGameAssetStorage(): GameAssetStorage {
  const objects = new Map<string, Uint8Array>();
  return {
    async put(key: string, image: NormalizedGameImage) {
      objects.set(key, image.bytes);
    },
    async get(key: string) {
      const bytes = objects.get(key);
      if (!bytes) throw new GameAssetError("asset_storage_unavailable", 503, "Missing test object");
      return bytes;
    },
    async getIfPresent(key: string) {
      return objects.get(key) ?? null;
    },
    async delete(key: string) {
      objects.delete(key);
    },
  };
}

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

async function createCompletedPublicWerewolfGame() {
  const created = await createWerewolfGame(db, "admin-1", {
    preset: "one_wolf",
    agentProfileIds: [],
    maxDays: 1,
    visibility: "public",
  });
  const claim = await claimWerewolfGame(db, created.id);
  if (!claim.ok) throw new Error(claim.error);
  const wwStore = createWerewolfStore(db, created.id, claim.claim.ownerEpoch);
  await runWerewolf(wwStore, scriptedWerewolfAgent);
  return created;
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
  test("mixed SQL rows never occupy a public page, cursor, completed entry, share or catalog", async () => {
    await seedPublicHouseData();
    // Simulate an older reader sharing a DB with a newer writer. Roll back the
    // widened check constraint and fixture rows together on this connection.
    await expect(db.transaction(async (tx) => {
      const mixed = tx as unknown as DrizzleDB;
      await tx.execute(sql`ALTER TABLE games DROP CONSTRAINT games_game_kind_check`);
      const cognition = new CognitiveArtifactReadModel(mixed);
      const producer = { userId: "admin-1", authProfile: "producer", surfaceCapability: "producer" } as const;
      for (const kind of ["puzzler", "future"]) {
        const id = crypto.randomUUID();
        const slug = `restricted-${kind}`;
        const config = JSON.stringify({ visibility: "public", puzzlerSdk: 3 });
        await tx.execute(sql`INSERT INTO games (id, slug, game_kind, config, status, ended_at)
          VALUES (${id}, ${slug}, ${kind}, ${config}, 'completed', '2030-01-01T00:00:00Z')`);
        const code = kind === "puzzler" ? "C2kM9pQ3rT" : "F2kM9pQ3rT";
        await tx.insert(schema.houseShareLinks).values({ code, path: `/games/${slug}`, createdAt: new Date() });
        for (const key of [id, slug]) {
          expect(await readPublicGameEntrySnapshot(mixed, key, { store })).toBeNull();
          expect(await getGameCostDetail(mixed, key)).toMatchObject({ ok: false, statusCode: 404 });
          expect(await getGameWatchReplayFrames(mixed, key)).toBeNull();
          expect(await cognition.listArtifacts({ gameIdOrSlug: key }, producer)).toMatchObject({ ok: false, status: "not_found" });
          expect(await cognition.readArtifact({ gameIdOrSlug: key, artifactId: "example" }, producer)).toMatchObject({ ok: false, status: "not_found", error: "Game not found" });
        }
        expect(await refreshGameWatchStateSummary(mixed, id)).toMatchObject({ ok: false, error: "game_not_found" });
        await expect(retryFailedGame(mixed, id, producer.userId)).rejects.toMatchObject({ status: 404 });
        expect((await readPublicShareLinkProjection(mixed, code, { store })).link).toBeNull();
        const game = { id, slug, config, gameKind: kind, status: "completed", hiddenAt: null };
        await writeCompletedGameIdIndexToStore(store, game);
        expect(await writeCompletedGameViewProjection(mixed, game, "media", {}, { store })).toBe(false);
        expect(store.keys()).toEqual([]);
      }
      const producerList = await listHouseGames(mixed, { collection: "producer", limit: 100 }, { userId: producer.userId, producer: true });
      expect(producerList.games.map(game => game.id).sort()).toEqual([GAME_UUID, WAITING_UUID, UNLISTED_UUID].sort());
      const page = await readPublicGamesPage(mixed, new URLSearchParams({ limit: "1", status: "completed" }));
      expect(page.items.map(item => item.game.id)).toEqual([GAME_UUID]);
      expect(page.nextCursor).toBeNull();
      const catalog = await buildPublicGamesCatalogSnapshot(mixed);
      expect(catalog.entries.map(entry => entry.id)).toEqual([WAITING_UUID, GAME_UUID]);
      // Limit the games backfill to stale-key invalidation in this fixture.
      await tx.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(inArray(schema.games.id, [GAME_UUID, WAITING_UUID]));
      const restricted = await tx.select().from(schema.games).where(sql`game_kind IN ('puzzler', 'future')`);
      for (const game of restricted) {
        const noReads = throwingDbProxy();
        expect(await readGameCardCutoutSourceSignatures(noReads, game, ["p1"])).toEqual(new Map());
        await warmCompletedGameProjections(noReads, game, { store });
        expect(await warmTargetedCompletedGameViews(noReads, game, ["card-portraits"], { store })).toEqual([]);
        await warmIdlePublicNonCompletedGameProjections(noReads, { ...game, status: "waiting" }, { store });
      }
      expect(store.keys()).toEqual([]);
      for (const game of restricted) {
        await store.put(PROJECTION_KEYS.completedGameEntry(game.slug), "{}");
        await store.put(PROJECTION_KEYS.completedGameIdIndex(game.id), "{}");
        await store.put(PROJECTION_KEYS.completedGameView(game.slug, "media"), "{}");
        await store.put(PROJECTION_KEYS.publicNonCompletedGameEntry(game.slug), "{}");
        await store.put(PROJECTION_KEYS.publicNonCompletedGameIdIndex(game.id), "{}");
      }
      const options = { store, sections: new Set(["games"] as const) };
      const dryRun = await runBackfillPublicProjections(mixed, { ...options, dryRun: true });
      expect(dryRun.games.restricted).toBe(2);
      expect(store.keys()).toHaveLength(10);
      const backfill = await runBackfillPublicProjections(mixed, options);
      expect(backfill.games.examined).toBe(0);
      expect(backfill.games.idlePublicExamined).toBe(0);
      expect(store.keys()).toEqual([]);
      tx.rollback();
    })).rejects.toBeInstanceOf(TransactionRollbackError);
  });

  test("rejects stale unsupported entries, ID pointers, media and shares before returning cached data", async () => {
    for (const kind of ["puzzler", "future"]) {
      const id = crypto.randomUUID();
      const slug = `restricted-${kind}`;
      const code = "S2kM9pQ3rT";
      const meta = { schemaVersion: 1, generatedAt: new Date().toISOString() };
      const entry = { ...meta, id, slug, gameKind: kind, status: "completed", visibility: "public" };
      await store.put(PROJECTION_KEYS.completedGameEntry(slug), JSON.stringify(entry));
      await store.put(PROJECTION_KEYS.completedGameIdIndex(id), JSON.stringify({ ...entry, gameId: id }));
      await store.put(PROJECTION_KEYS.completedGameView(slug, "media"), JSON.stringify({ ...entry, gameId: id, payload: {} }));
      await store.put(PROJECTION_KEYS.shareLinkByCode(code), JSON.stringify({
        ...meta, code, path: `/games/${slug}`, hasOwner: false, targetKind: "game", targetIdentifier: slug,
      }));
      expect(await resolveCompletedGameSlugFromStore(store, id)).toBeNull();
      for (const key of [id, slug]) {
        expect(await readCompletedGameEntryMetadataProjection(key, { store })).toBeNull();
        expect(await readCompletedGameViewProjection(key, "media", { store })).toBeNull();
        expect(await readPublicGameEntrySnapshot(db, key, { store })).toBeNull();
      }
      expect((await readPublicShareLinkProjection(db, code, { store })).link).toBeNull();
    }
  });

  test("rebuilds mixed discovery snapshots, then serves ordinary games without SQL", async () => {
    await seedPublicHouseData();
    await db.insert(schema.games).values({
      id: "wolf", slug: "wolf", gameKind: "werewolf", config: PUBLIC_CONFIG,
      status: "completed", endedAt: "2026-12-05T12:00:00Z",
    });
    const meta = { schemaVersion: 1, generatedAt: new Date().toISOString() };
    const game = { id: "restricted", gameKind: "puzzler", status: "completed" };
    const page = { items: [{ kind: game.gameKind, game }], nextCursor: "stale" };
    await store.put(PROJECTION_KEYS.gamesCatalog, JSON.stringify({
      ...meta, entries: [{ id: game.id, kind: game.gameKind, summary: game }],
    }));
    await store.put(PROJECTION_KEYS.gamesCollection("all-default"), JSON.stringify({
      ...meta, collectionKey: "all-default", page,
    }));
    await store.put(PROJECTION_KEYS.gamesRecentlyFinished, JSON.stringify({ ...meta, games: [game] }));
    await store.put(PROJECTION_KEYS.gamesOverviewDefault, JSON.stringify({
      ...meta, seasons: [], pages: { "kind=all": page, "kind=future": { items: [], nextCursor: null } },
    }));
    for (const [reader, source] of [[db, "miss"], [throwingDbProxy(), "hit"]] as const) {
      const collection = await readPublicGamesPageProjection(reader, new URLSearchParams(), { store });
      const catalog = await readPublicGamesCatalogProjection(reader, { store });
      const overview = await readPublicGamesOverviewSnapshot(reader, { store });
      const recent = await readPublicRecentlyFinishedSnapshot(reader, { store });
      for (const result of [collection, catalog, overview, recent]) {
        expect(result.source).toBe(source);
        expect(result.body).not.toContain("restricted");
      }
      expect(collection.data.items.map(item => item.game.id)).toEqual([WAITING_UUID, "wolf", GAME_UUID]);
      expect(collection.data.nextCursor).toBeNull();
      expect(catalog.data.entries.map(entry => entry.id)).toEqual([WAITING_UUID, "wolf", GAME_UUID]);
      expect(recent.data.games.map(game => game.id)).toEqual([GAME_UUID, "wolf"]);
      expect(Object.keys(overview.data.pages).some(key => key.includes("future"))).toBe(false);
    }
  });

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
    const profileApp = createProfileRoutes(db, wakeOpts);
    const queueApp = createFreeQueueRoutes(db, wakeOpts);

    // 1. Prime caches via cold misses.
    expect((await seasonsApp.request("http://localhost/api/seasons")).status).toBe(200);
    expect((await seasonsApp.request("http://localhost/api/seasons/bundle")).status).toBe(200);
    expect((await seasonsApp.request("http://localhost/api/seasons/season-one")).status).toBe(200);
    expect((await seasonsApp.request("http://localhost/api/seasons/season-one/games")).status).toBe(200);
    expect((await pagesApp.request("http://localhost/api/public-games/page?kind=influence&collection=public&status=all&category=all")).status).toBe(200);
    expect((await pagesApp.request("http://localhost/api/public-games/overview")).status).toBe(200);
    expect((await gamesApp.request("http://localhost/api/games/recently-finished")).status).toBe(200);
    expect((await champsApp.request("http://localhost/api/championships/winter-crown")).status).toBe(200);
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
    const zProfile = createProfileRoutes(zeroDb, wakeOpts);
    const zQueue = createFreeQueueRoutes(zeroDb, wakeOpts);

    for (const [app, path] of [
      [zSeasons, "/api/seasons"],
      [zSeasons, "/api/seasons/bundle"],
      [zSeasons, "/api/seasons/season-one"],
      [zSeasons, "/api/seasons/season-one/games"],
      [zPages, "/api/public-games/overview"],
      [zPages, "/api/public-games/page?kind=influence&collection=public&status=all&category=all"],
      [zPages, "/api/public-games/page?status=waiting&category=all&limit=8&kind=all&collection=all"],
      [zGames, "/api/games/recently-finished"],
      [zChamps, "/api/championships/winter-crown"],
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
    const prevJwtSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = prevJwtSecret ?? "backfill-test-jwt-secret";
    try {
      const publicBytes = await makeTestWebp(40, 200, 80);
      const publicRef = await storeImage(publicBytes);
      await db.insert(schema.agentContentAssets).values({
        hash: publicRef.sha256,
        bytes: publicRef,
        isPublic: true,
      });
      await db.insert(schema.gameAssets).values({
        id: "asset-backfill-1",
        gameId: GAME_UUID,
        label: "banner",
        visibility: "public",
        altText: "Backfill banner",
        objectKey: "game-assets/backfill-1.png",
        sha256: "a".repeat(64),
        width: 16,
        height: 16,
        byteLength: 128,
        revision: 1,
        createdById: "admin-1",
        updatedById: "admin-1",
        createdAt: "2026-12-06T12:00:00.000Z",
        updatedAt: "2026-12-06T12:00:00.000Z",
      });

      await db
        .update(schema.games)
        .set({ gameKernel: "format" })
        .where(eq(schema.games.id, GAME_UUID));
      const wolf = await createCompletedPublicWerewolfGame();

      // Give one opening Werewolf player an owned agentProfileId with no frozen revision
      // to exercise negative (portrait: null, body: null) character slot pre-warming,
      // while keeping the remaining bundled house bots intact to verify positive 200 hits.
      const wolfStartRows = await db
        .select()
        .from(schema.werewolfEvents)
        .where(and(eq(schema.werewolfEvents.gameId, wolf.id), eq(schema.werewolfEvents.sequence, 1)));
      const wolfStartEvent = wolfStartRows[0]!.event;
      if (wolfStartEvent.type !== "werewolf.started") throw new Error("Expected werewolf.started");
      const nullArtPlayer = wolfStartEvent.payload.players[0]!;
      const bundledArtPlayer = wolfStartEvent.payload.players[1]!;
      const legacyFileUrlPlayer = wolfStartEvent.payload.players[2]!;
      const stalePathPlayer = wolfStartEvent.payload.players[3]!;
      const malformedPublicPlayer = wolfStartEvent.payload.players[4]!;
      const strippedStartEvent = {
        ...wolfStartEvent,
        payload: {
          ...wolfStartEvent.payload,
          players: wolfStartEvent.payload.players.map((p, idx) =>
            idx === 0
              ? {
                  ...p,
                  agentProfileId: "00000000-0000-4000-8000-000000000099",
                  contentRevisionId: undefined,
                  personaKey: undefined,
                  avatarUrl: null,
                  fullBodyReferenceUrl: undefined,
                }
              : p,
          ),
        },
      };
      await db
        .update(schema.werewolfEvents)
        .set({ event: strippedStartEvent })
        .where(and(eq(schema.werewolfEvents.gameId, wolf.id), eq(schema.werewolfEvents.sequence, 1)));
      // Seed pre-existing werewolf-characters entries covering:
      // - source-kind change: stale bundled path + inconsistent binary stored payload on a player whose canonical resolution is now null,
      // - an already-valid canonical entry (must be preserved),
      // - legacy serialized file:// URLs (must be repaired by warmer),
      // - stale plain filesystem paths from a foreign worktree (must be repaired by warmer),
      // - malformed public image reference (must be repaired by warmer).
      const preWarmedRaw = await store.get(PROJECTION_KEYS.completedGameView(wolf.slug, "werewolf-characters"));
      expect(preWarmedRaw).not.toBeNull();
      const preWarmedMap = (JSON.parse(preWarmedRaw!.body) as { payload: Record<string, Record<string, unknown>> }).payload;
      const validBundledEntry = preWarmedMap[bundledArtPlayer.id];
      expect(validBundledEntry).toBeDefined();
      const [wolfRow] = await db.select().from(schema.games).where(eq(schema.games.id, wolf.id)).limit(1);
      await mergeCompletedGameViewMapProjection(db, wolfRow!, "werewolf-characters", () => ({
        // Exercise source-kind change: an allowlisted current bundled path (portrait) and inconsistent binary payload (body)
        // on a player whose canonical resolution is now null must both be replaced with null.
        [nullArtPlayer.id]: {
          portrait: validBundledEntry!.portrait,
          body: {
            storage: "private-payload-v1",
            key: `payloads/v1/binary/${"c".repeat(64)}`,
            codec: "binary",
            sha256: "c".repeat(64),
            byteLength: 100,
            storedSha256: "c".repeat(64),
            storedByteLength: 99,
          },
        },
        [bundledArtPlayer.id]: validBundledEntry!,
        [legacyFileUrlPlayer.id]: {
          portrait: { kind: "bundled", file: "file:///legacy-host/packages/web/public/avatars/personas/honest.png", contentType: "image/png" },
          body: { kind: "bundled", file: "file:///legacy-host/packages/web/public/avatars/personas/full-body-v1/honest.webp", contentType: "image/webp" },
        },
        [stalePathPlayer.id]: {
          portrait: { kind: "bundled", file: "/stale-worktree/packages/web/public/avatars/personas/strategic.png", contentType: "image/png" },
          body: { kind: "bundled", file: "/stale-worktree/packages/web/public/avatars/personas/full-body-v1/strategic.webp", contentType: "image/webp" },
        },
        [malformedPublicPlayer.id]: {
          portrait: { kind: "public", key: "pfp/x.png", url: "https://evil.example/api/uploads/local?key=pfp/x.png" },
          body: { kind: "public", key: "pfp/y.webp", url: "https://evil.example/api/upload/local?key=pfp/y.webp" },
        },
      }), { store });

      const summary = await runBackfillPublicProjections(db, { store });
      expect(summary.core.updatedKeys).toBeGreaterThan(0);
      expect(summary.games.entriesWritten).toBe(2);
      expect(summary.games.detailsWritten).toBe(1);
      expect(summary.games.alliancesWritten).toBe(1);
      expect(summary.games.watchIntelligenceWritten).toBe(1);
      expect(summary.games.transcriptsWritten).toBe(1);
      expect(summary.games.presentationsWritten).toBe(1);
      expect(summary.games.highlightsWritten).toBe(1);
      expect(summary.games.postgameAnalysisWritten).toBe(1);
      expect(summary.games.seasonReceiptsWritten).toBe(2);
      expect(summary.games.replayFramesWritten).toBe(2);
      expect(summary.games.visualsWritten).toBe(1);
      expect(summary.games.retrospectivesWritten).toBe(1);
      expect(summary.games.audioViewsWritten).toBe(5);
      expect(summary.games.resultsWritten).toBe(2);
      expect(summary.games.mediaWritten).toBe(2);
      expect(summary.games.assetsWritten).toBe(2);
      expect(summary.games.episodesWritten).toBe(1);
      expect(summary.games.idlePublicExamined).toBe(1);
      expect(summary.games.idlePublicEntriesWritten).toBe(1);
      expect(summary.games.cutsWritten).toBeGreaterThanOrEqual(1);
      expect(summary.games.werewolfLobbiesWritten).toBe(1);
      expect(summary.games.werewolfViewsWritten).toBe(2);
      expect(summary.games.werewolfPresentationsWritten).toBe(2);
      expect(summary.games.werewolfWatchWritten).toBe(2);
      expect(summary.games.werewolfMediaWritten).toBe(1);
      expect(summary.games.werewolfWatchPositionsWritten).toBe(1);
      expect(summary.games.werewolfThinkingWritten).toBe(1);
      expect(summary.games.werewolfDecisionsWritten).toBe(2);
      expect(summary.games.cardPortraitMaps).toBeGreaterThanOrEqual(1);
      expect(summary.media.agentImages).toBe(1);
      expect(summary.shares.warmed).toBe(1);

      const wolfEvents = await readWerewolfEvents(db, wolf.id);
      const wolfMysteryWatch = projectWerewolfProductionWatch(wolfEvents, "mystery");
      const sampleCue = wolfMysteryWatch.playback[0]!;
      const sampleActorId = wolfMysteryWatch.players[0]!.id;

      const zeroDb = throwingDbProxy();
      const wakeOpts = { store };
      const assetStorage = createInMemoryGameAssetStorage();
      for (const [app, path, expectedStatus] of [
        [createSeasonRoutes(zeroDb, wakeOpts), "/api/seasons", 200],
        [createSeasonRoutes(zeroDb, wakeOpts), "/api/seasons/bundle", 200],
        [createSeasonRoutes(zeroDb, wakeOpts), "/api/seasons/season-one/games/gilded-alibi/receipts", 200],
        [createPublicGamesPageRoutes(zeroDb, wakeOpts), "/api/public-games/overview", 200],
        [createGameResultsRoutes(zeroDb, wakeOpts), "/api/postgame/trailers", 200],
        [createGameRoutes(zeroDb, wakeOpts), "/api/games", 200],
        [createGameRoutes(zeroDb, wakeOpts), "/api/public-games/preview", 200],
        [createWerewolfRoutes(zeroDb, wakeOpts), "/api/werewolf", 200],
        [createWerewolfRoutes(zeroDb, wakeOpts), "/api/werewolf-search", 200],
        [createAuthRoutes(zeroDb, wakeOpts), "/api/auth/invite-required", 200],
        [createAuthRoutes(zeroDb, wakeOpts), "/api/auth/signup-availability", 200],
        [createChampionshipRoutes(zeroDb, wakeOpts), "/api/championships/winter-crown", 200],
        [createGameEntryRoutes(zeroDb, wakeOpts), `/api/game-entries/${GAME_UUID}/card`, 200],
        [createGameEntryRoutes(zeroDb, wakeOpts), "/api/game-entries/open-parlor/card", 200],
        [createGameEntryRoutes(zeroDb, wakeOpts), "/api/game-entries/gilded-alibi/card/portrait/player-1?kind=cutout", 404],
        [createGameResultsRoutes(zeroDb, wakeOpts), "/api/games/gilded-alibi/results", 409],
        [createGameRoutes(zeroDb, wakeOpts), "/api/games/gilded-alibi", 200],
        [createGameRoutes(zeroDb, wakeOpts), "/api/games/gilded-alibi/alliances", 200],
        [createGameRoutes(zeroDb, wakeOpts), "/api/games/gilded-alibi/alliances?throughEventSequence=0&throughTranscriptSequence=0", 200],
        [createGameRoutes(zeroDb, wakeOpts), "/api/games/gilded-alibi/transcript", 200],
        [createGameRoutes(zeroDb, wakeOpts), "/api/games/gilded-alibi/presentation?afterSequence=0", 200],
        [createGameRoutes(zeroDb, wakeOpts), "/api/games/gilded-alibi/postgame/brief", 409],
        [createGameRoutes(zeroDb, wakeOpts), "/api/games/gilded-alibi/postgame/highlights", 409],
        [createGameRoutes(zeroDb, wakeOpts), "/api/games/gilded-alibi/replay-watch-frames", 200],
        [createGameRoutes(zeroDb, wakeOpts), "/api/games/gilded-alibi/replay-watch-frames?presentationOnly=true", 200],
        [createGameRoutes(zeroDb, wakeOpts), "/api/games/gilded-alibi/visual", 200],
        [createGameRoutes(zeroDb, wakeOpts), "/api/games/gilded-alibi/postgame/media", 200],
        [createWatchIntelligenceRoutes(zeroDb, wakeOpts), "/api/games/gilded-alibi/watch-intelligence?actorPlayerId=player-1&round=1&phase=LOBBY&throughEventSequence=0&throughTranscriptSequence=0&limit=4", 200],
        [createAudioRoutes(zeroDb, wakeOpts), "/api/games/gilded-alibi/audio?audience=public&thinking=off", 200],
        [createAudioRoutes(zeroDb, wakeOpts), `/api/games/${wolf.slug}/audio?audience=mystery&thinking=off`, 200],
        [createGameResultsRoutes(zeroDb, wakeOpts), `/api/games/${wolf.slug}/results`, 200],
        [createGameResultsRoutes(zeroDb, wakeOpts), `/api/games/${wolf.slug}/retrospective`, 200],
        [createGameAssetRoutes(zeroDb, assetStorage, wakeOpts), "/api/games/gilded-alibi/assets", 200],
        [createGameAssetRoutes(zeroDb, assetStorage, wakeOpts), "/api/games/gilded-alibi/assets/asset-backfill-1", 200],
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}`, 200],
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/lobby`, 200],
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/presentation?audience=mystery`, 200],
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/presentation?audience=omniscient`, 200],
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/watch?audience=mystery&fromCursor=1&limit=4`, 200],
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/watch?audience=omniscient&fromCursor=1&limit=4`, 200],
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/watch-position?from=mystery&to=omniscient&cursor=${sampleCue.cursor}&cue=${encodeURIComponent(sampleCue.keys[0]!)}`, 200],
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/thinking?audience=omniscient&cursor=${sampleCue.cursor}`, 200],
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/decisions?audience=mystery&cursor=${sampleCue.cursor}&actorId=${encodeURIComponent(sampleActorId)}`, 200],
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/decisions?audience=omniscient&cursor=${sampleCue.cursor}&actorId=${encodeURIComponent(sampleActorId)}`, 200],
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/characters/${encodeURIComponent(nullArtPlayer.id)}`, 404],
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/characters/${encodeURIComponent(nullArtPlayer.id)}?image=body`, 404],
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/characters/${encodeURIComponent(bundledArtPlayer.id)}`, 200],
        ...(bundledArtPlayer.fullBodyReferenceUrl
          ? [[createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/characters/${encodeURIComponent(bundledArtPlayer.id)}?image=body`, 200] as const]
          : []),
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/characters/${encodeURIComponent(legacyFileUrlPlayer.id)}`, 200],
        ...(legacyFileUrlPlayer.fullBodyReferenceUrl
          ? [[createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/characters/${encodeURIComponent(legacyFileUrlPlayer.id)}?image=body`, 200] as const]
          : []),
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/characters/${encodeURIComponent(stalePathPlayer.id)}`, 200],
        ...(stalePathPlayer.fullBodyReferenceUrl
          ? [[createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/characters/${encodeURIComponent(stalePathPlayer.id)}?image=body`, 200] as const]
          : []),
        [createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/characters/${encodeURIComponent(malformedPublicPlayer.id)}`, 200],
        ...(malformedPublicPlayer.fullBodyReferenceUrl
          ? [[createWerewolfRoutes(zeroDb, wakeOpts), `/api/werewolf/${wolf.slug}/characters/${encodeURIComponent(malformedPublicPlayer.id)}?image=body`, 200] as const]
          : []),
        [createHouseShareRoutes(zeroDb, wakeOpts), "/api/share-links/G2kM9pQ3rT", 200],
        [createAgentProfileRoutes(zeroDb, wakeOpts), `/api/agent-profiles/images/${publicRef.sha256}`, 200],
      ] as const) {
        const res = await app.request(`http://localhost${path}`);
        expect([path, res.status]).toEqual([path, expectedStatus]);
        expect([path, res.headers.get(PROJECTION_HEADER)]).toEqual([path, "hit"]);
        expect([path, res.headers.get(DATABASE_STATE_HEADER)]).toEqual([path, "bypassed"]);
      }

      // Verify warmer replaced legacy file:// and stale plain paths with current canonical paths and supports zero-DB HEAD.
      const repairedRaw = await store.get(PROJECTION_KEYS.completedGameView(wolf.slug, "werewolf-characters"));
      expect(repairedRaw).not.toBeNull();
      const repairedMap = (JSON.parse(repairedRaw!.body) as { payload: Record<string, { portrait?: { file?: string } | null; body?: { file?: string } | null }> }).payload;
      expect(repairedMap[nullArtPlayer.id]).toEqual({ portrait: null, body: null });
      expect(repairedMap[bundledArtPlayer.id]).toEqual(validBundledEntry as { portrait?: { file?: string } | null; body?: { file?: string } | null });
      expect(repairedMap[legacyFileUrlPlayer.id]?.portrait?.file?.startsWith("file://")).toBe(false);
      expect(repairedMap[legacyFileUrlPlayer.id]?.portrait?.file).not.toContain("/legacy-host/");
      expect(repairedMap[stalePathPlayer.id]?.portrait?.file).not.toContain("/stale-worktree/");
      expect(repairedMap[malformedPublicPlayer.id]?.portrait?.file).toBeDefined();
      for (const repairedId of [legacyFileUrlPlayer.id, stalePathPlayer.id, malformedPublicPlayer.id]) {
        const headRes = await createWerewolfRoutes(zeroDb, wakeOpts).request(
          `http://localhost/api/werewolf/${wolf.slug}/characters/${encodeURIComponent(repairedId)}`,
          { method: "HEAD" },
        );
        expect(headRes.status).toBe(200);
        expect(headRes.headers.get(PROJECTION_HEADER)).toBe("hit");
        expect(headRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      }
      const negHead = await createWerewolfRoutes(zeroDb, wakeOpts).request(
        `http://localhost/api/werewolf/${wolf.slug}/characters/${encodeURIComponent(nullArtPlayer.id)}`,
        { method: "HEAD" },
      );
      expect(negHead.status).toBe(404);
      expect(negHead.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(negHead.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    } finally {
      if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwtSecret;
    }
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

  test("refreshes cached postgame media in place on backfill request and failure without caching rendering states", async () => {
    await seedPublicHouseData();
    const gamesApp = createGameRoutes(db, { store });
    const zeroGamesApp = createGameRoutes(throwingDbProxy(), { store });
    const mediaKey = PROJECTION_KEYS.completedGameView("gilded-alibi", "media");

    // 1. Prime cached not_requested state.
    const initialRes = await gamesApp.request("http://localhost/api/games/gilded-alibi/postgame/media");
    expect(initialRes.status).toBe(200);
    expect((await initialRes.json()) as { status: string }).toMatchObject({ status: "not_requested" });
    expect(await store.get(mediaKey)).not.toBeNull();

    // 2. Request backfill -> transitions to waiting_inputs and refreshes the cached snapshot in place.
    const reqResult = await requestPostgameMedia(db, {
      gameId: GAME_UUID,
      actorUserId: "admin-1",
      action: "backfill",
      reason: "test-backfill",
      source: "test",
    });
    expect(reqResult.outcome).toBe("waiting_inputs");
    const waitingRes = await zeroGamesApp.request("http://localhost/api/games/gilded-alibi/postgame/media");
    expect(waitingRes.status).toBe(200);
    expect(waitingRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect((await waitingRes.json()) as { status: string }).toMatchObject({ status: "waiting_inputs" });

    // 3. Simulate a leased rendering attempt -> rendering must NOT be cached when read directly,
    //    and failing the attempt immediately replaces any stale snapshot with failed.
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
    await store.delete(mediaKey);
    const renderingRes = await gamesApp.request("http://localhost/api/games/gilded-alibi/postgame/media");
    expect(renderingRes.status).toBe(200);
    expect((await renderingRes.json()) as { status: string }).toMatchObject({ status: "rendering" });
    expect(await store.get(mediaKey)).toBeNull();

    // Put a synthetic stale media doc to verify failPostgameMediaAttempt actively replaces it with failed.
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

    const failedRes = await zeroGamesApp.request("http://localhost/api/games/gilded-alibi/postgame/media");
    expect(failedRes.status).toBe(200);
    expect(failedRes.headers.get(PROJECTION_HEADER)).toBe("hit");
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

  for (const status of ["completed", "waiting"] as const) {
    test(`a failed ${status} portrait merge read preserves sibling slots and serves live artwork`, async () => {
      await seedPublicHouseData();
      const gameId = status === "completed" ? GAME_UUID : WAITING_UUID;
      const [game] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
      const agentId = crypto.randomUUID();
      await db.insert(schema.agentProfiles).values({
        id: agentId, userId: "admin-1", name: "Portrait Envoy", personality: "honest",
        personaKey: "honest", avatarUrl: "/avatars/personas/honest.png",
      });
      await db.insert(schema.gamePlayers).values({
        id: "portrait-player", gameId, agentProfileId: agentId, userId: "admin-1",
        persona: JSON.stringify({ name: "Portrait Envoy", personality: "honest", personaKey: "honest" }),
        agentConfig: "{}",
      });
      const key = status === "completed"
        ? PROJECTION_KEYS.completedGameView(game!.slug, "card-portraits")
        : PROJECTION_KEYS.publicNonCompletedGameCardPortraits(game!.slug);
      const merge = (target: PublicProjectionStore, slot: string, strictWrite: boolean) => {
        const add = (existing: Record<string, null>) => ({ ...existing, [slot]: null });
        const options = { store: target, strictWrite };
        return status === "completed"
          ? mergeCompletedGameViewMapProjection(db, game!, "card-portraits", add, options)
          : mergePublicNonCompletedCardPortraitsProjection(db, game!, add, options);
      };
      expect(await merge(store, "cutout:sibling", false)).toBe(true);
      const before = await store.get(key);
      let reads = 0;
      const writes: string[] = [];
      const failing: PublicProjectionStore = {
        ...store,
        async get(target) {
          // Let the route miss normally, then lose the read under the game lock.
          if (target === key && ++reads > 1) throw new Error("Portrait map unavailable");
          return store.get(target);
        },
        async put(target, body) {
          writes.push(target);
          return store.put(target, body);
        },
      };
      const app = createGameEntryRoutes(db, { store: failing });
      const response = await app.request(`/api/game-entries/${game!.slug}/card/portrait/portrait-player`);
      expect(response.status).toBe(200);
      expect(response.headers.get(PROJECTION_HEADER)).toBe("miss");
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(writes).toEqual([]);
      expect(await merge(failing, "cutout:new", false)).toBe(false);
      await expect(merge(failing, "cutout:new", true)).rejects.toThrow("Portrait map unavailable");
      expect(writes).toEqual([]);
      expect(await store.get(key)).toEqual(before);
      expect(await merge(store, "cutout:new", true)).toBe(true);
      expect(JSON.parse((await store.get(key))!.body).payload).toEqual({ "cutout:sibling": null, "cutout:new": null });
    });
  }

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
          sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) LIMIT 1`,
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
    await flushPendingCardPortraitWarms();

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

  test("serves completed public Werewolf /watch windows from S3 with pagination & cutoff parity, falls back on historical cutoffs, and purges on game_hidden", async () => {
    await seedPublicHouseData();
    const wolf = await createCompletedPublicWerewolfGame();
    // Auto-warm on game_completed populates watch projections immediately; clear to also verify lazy miss -> hit.
    expect(await store.get(PROJECTION_KEYS.completedGameView(wolf.slug, "werewolf-watch-mystery"))).not.toBeNull();
    store.clear();
    const wakeOpts = { store };
    const liveApp = createWerewolfRoutes(db, wakeOpts);

    // 1. Prime mystery and omniscient completed watch projections via cache miss.
    const mysteryMiss = await liveApp.request(`http://localhost/api/werewolf/${wolf.slug}/watch?audience=mystery&fromCursor=1&limit=2`);
    expect(mysteryMiss.status).toBe(200);
    expect(mysteryMiss.headers.get(PROJECTION_HEADER)).toBe("miss");
    const mysteryMissBody = (await mysteryMiss.json()) as WerewolfWatchWindow;
    expect(mysteryMissBody.moments.length).toBeGreaterThan(0);

    const omniMiss = await liveApp.request(`http://localhost/api/werewolf/${wolf.slug}/watch?audience=omniscient&fromCursor=1&limit=2`);
    expect(omniMiss.status).toBe(200);
    expect(omniMiss.headers.get(PROJECTION_HEADER)).toBe("miss");

    // 2. Serve paginated follow-up windows (by slug and UUID) from throwingDbProxy with exact parity to live readWerewolfWatch.
    const zeroApp = createWerewolfRoutes(throwingDbProxy(), wakeOpts);
    const cutoff = "2026-12-10T12:00:00.000Z";
    for (const [locator, audience, fromCursor, limit] of [
      [wolf.slug, "mystery", 1, 2],
      [wolf.slug, "mystery", 3, 2],
      [wolf.id, "omniscient", 1, 3],
      [wolf.slug, "omniscient", 4, 3],
    ] as const) {
      const hitRes = await zeroApp.request(
        `http://localhost/api/werewolf/${locator}/watch?audience=${audience}&fromCursor=${fromCursor}&limit=${limit}&publishedBefore=${encodeURIComponent(cutoff)}`,
      );
      expect(hitRes.status).toBe(200);
      expect(hitRes.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(hitRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      const hitBody = (await hitRes.json()) as WerewolfWatchWindow;
      const liveBody = await readWerewolfWatch(db, wolf.id, audience, fromCursor, limit, cutoff);
      expect(hitBody).toEqual(liveBody);
    }

    // 3. When a visual publication exists at T_pub, an older publishedBefore (< T_pub) bypasses S3 and falls back to DB.
    const pubArtifact = await storeVisualArtifact(
      db,
      wolf.id,
      await sharp({ create: { width: 4, height: 4, channels: 4, background: { r: 100, g: 50, b: 50, alpha: 1 } } }).png().toBuffer(),
    );
    const scenePlan = planVisualScene({
      roomId: "lobby",
      backgroundArtifactId: pubArtifact,
      cast: [{ id: "p-hist", name: "Hist", referenceArtifactId: pubArtifact, performanceInstructions: "" }],
    });
    const scene = await prepareVisualScene(db, { gameId: wolf.id, boundarySequence: 1, plan: scenePlan });
    const [version] = await db
      .insert(schema.visualMediaVersions)
      .values({
        id: "ww-hist-version-1",
        gameId: wolf.id,
        sceneId: scene.id,
        version: 1,
        imageArtifactId: pubArtifact,
        annotatedArtifactId: pubArtifact,
        plan: scenePlan,
        localization: { count: 0, anchors: [] },
        verificationVersion: "v1",
        createdAt: "2026-12-08T12:00:00.000Z",
      })
      .returning();
    await db.insert(schema.visualMediaPublications).values({
      id: "ww-hist-pub-1",
      gameId: wolf.id,
      sceneId: scene.id,
      audience: "public",
      revision: 1,
      versionId: version!.id,
      operatorId: "admin-1",
      createdAt: "2026-12-08T12:00:00.000Z",
    });
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_changed", gameId: wolf.id, gameSlug: wolf.slug },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.completedGameView(wolf.slug, "werewolf-watch-mystery"))).toBeNull();

    // Repopulate with latestPublicationAt = 2026-12-08T12:00:00.000Z.
    expect((await liveApp.request(`http://localhost/api/werewolf/${wolf.slug}/watch?audience=mystery&fromCursor=1&limit=2`)).status).toBe(200);
    // Cutoff >= 2026-12-08T12:00:00.000Z hits S3 with zero DB queries.
    const afterPubHit = await zeroApp.request(
      `http://localhost/api/werewolf/${wolf.slug}/watch?audience=mystery&fromCursor=1&limit=2&publishedBefore=${encodeURIComponent("2026-12-09T00:00:00.000Z")}`,
    );
    expect(afterPubHit.status).toBe(200);
    expect(afterPubHit.headers.get(PROJECTION_HEADER)).toBe("hit");

    // Historical cutoff < 2026-12-08T12:00:00.000Z misses S3 and falls back to live DB read.
    const historicalMiss = await liveApp.request(
      `http://localhost/api/werewolf/${wolf.slug}/watch?audience=mystery&fromCursor=1&limit=2&publishedBefore=${encodeURIComponent("2026-12-07T00:00:00.000Z")}`,
    );
    expect(historicalMiss.status).toBe(200);
    expect(historicalMiss.headers.get(PROJECTION_HEADER)).toBe("miss");

    // 4. Hiding the game purges both Werewolf watch projections immediately.
    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-09T12:00:00.000Z" })
      .where(eq(schema.games.id, wolf.id));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_hidden", gameId: wolf.id, gameSlug: wolf.slug },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.completedGameView(wolf.slug, "werewolf-watch-mystery"))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameView(wolf.slug, "werewolf-watch-omniscient"))).toBeNull();
  });

  test("serves anonymous completed public /api/games/:idOrSlug/assets from S3 with filter/cursor parity and invalidates on mutation", async () => {
    const prevJwtSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = prevJwtSecret ?? "assets-projection-test-secret";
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
      await db.insert(schema.legalAcceptances).values({
        id: "77777777-7777-4777-8777-777777777777",
        userId: "admin-1",
        termsVersion: CURRENT_TERMS_VERSION,
        privacyVersion: CURRENT_PRIVACY_VERSION,
        deploymentSha: "0123456789abcdef0123456789abcdef01234567",
        source: "existing_account",
        acceptedAt: "2026-12-06T12:00:00.000Z",
      });
      const producerToken = await createSessionToken("admin-1", {
        roles: ["producer"],
        permissions: ["view_admin"],
      });

      await db.insert(schema.gameAssets).values([
        {
          id: "00000000-0000-4000-8000-000000000001",
          gameId: GAME_UUID,
          label: "banner",
          visibility: "public",
          altText: "Hero banner",
          objectKey: "game-assets/gilded-1.png",
          sha256: "1".repeat(64),
          width: 16,
          height: 16,
          byteLength: 100,
          revision: 1,
          createdById: "admin-1",
          updatedById: "admin-1",
          createdAt: "2026-12-06T12:00:00.000Z",
          updatedAt: "2026-12-06T12:00:00.000Z",
        },
        {
          id: "00000000-0000-4000-8000-000000000002",
          gameId: GAME_UUID,
          label: "promo-shot",
          visibility: "public",
          altText: "Promo shot",
          objectKey: "game-assets/gilded-2.png",
          sha256: "2".repeat(64),
          width: 16,
          height: 16,
          byteLength: 100,
          revision: 1,
          createdById: "admin-1",
          updatedById: "admin-1",
          createdAt: "2026-12-06T12:01:00.000Z",
          updatedAt: "2026-12-06T12:01:00.000Z",
        },
        {
          id: "00000000-0000-4000-8000-000000000003",
          gameId: GAME_UUID,
          label: "finale-card",
          visibility: "spoiler",
          altText: "Winner reveal",
          objectKey: "game-assets/gilded-3.png",
          sha256: "3".repeat(64),
          width: 16,
          height: 16,
          byteLength: 100,
          revision: 1,
          createdById: "admin-1",
          updatedById: "admin-1",
          createdAt: "2026-12-06T12:02:00.000Z",
          updatedAt: "2026-12-06T12:02:00.000Z",
        },
      ]);

      const assetStorage = createInMemoryGameAssetStorage();
      const liveApp = createGameAssetRoutes(db, assetStorage, { store });

      // 1. Prime cache via anonymous miss.
      const page1Miss = await liveApp.request("http://localhost/api/games/gilded-alibi/assets?limit=2");
      expect(page1Miss.status).toBe(200);
      expect(page1Miss.headers.get(PROJECTION_HEADER)).toBe("miss");
      const page1Body = (await page1Miss.json()) as {
        assets: Array<{ id: string; label: string; visibility: string; altText: string }>;
        nextCursor: string | null;
      };
      expect(page1Body.assets.map((a) => a.id)).toEqual([
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000002",
      ]);
      expect(page1Body.nextCursor).toBeTruthy();

      // 2. Serve paginated, filtered, and UUID requests directly from S3 with 0 DB queries.
      const zeroApp = createGameAssetRoutes(throwingDbProxy(), assetStorage, { store });

      const page2Hit = await zeroApp.request(
        `http://localhost/api/games/gilded-alibi/assets?limit=2&cursor=${encodeURIComponent(page1Body.nextCursor!)}`,
      );
      expect(page2Hit.status).toBe(200);
      expect(page2Hit.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(page2Hit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      const page2Body = (await page2Hit.json()) as {
        assets: Array<{ id: string }>;
        nextCursor: string | null;
      };
      expect(page2Body.assets.map((a) => a.id)).toEqual(["00000000-0000-4000-8000-000000000003"]);
      expect(page2Body.nextCursor).toBeNull();

      const labelHit = await zeroApp.request(`http://localhost/api/games/${GAME_UUID}/assets?label=promo-shot`);
      expect(labelHit.status).toBe(200);
      expect(labelHit.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(((await labelHit.json()) as { assets: Array<{ label: string }> }).assets.map((a) => a.label)).toEqual(["promo-shot"]);

      const spoilerHit = await zeroApp.request("http://localhost/api/games/gilded-alibi/assets?visibility=spoiler");
      expect(spoilerHit.status).toBe(200);
      expect(spoilerHit.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(((await spoilerHit.json()) as { assets: Array<{ id: string }> }).assets.map((a) => a.id)).toEqual([
        "00000000-0000-4000-8000-000000000003",
      ]);

      // Tampered cursor rejects 400 without touching DB.
      const badCursor = await zeroApp.request("http://localhost/api/games/gilded-alibi/assets?limit=2&cursor=invalid.sig");
      expect(badCursor.status).toBe(400);

      // 3. Asset metadata mutation refreshes the cached assets view in place immediately (0-DB hit on next read).
      const patchRes = await liveApp.request(
        "http://localhost/api/games/gilded-alibi/assets/00000000-0000-4000-8000-000000000001",
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${producerToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            requestId: "patch-asset-1",
            expectedRevision: 1,
            altText: "Updated hero banner",
          }),
        },
      );
      expect(patchRes.status).toBe(200);
      expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "assets"))).not.toBeNull();

      const refreshed = await zeroApp.request("http://localhost/api/games/gilded-alibi/assets?label=banner");
      expect(refreshed.status).toBe(200);
      expect(refreshed.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(refreshed.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      expect(((await refreshed.json()) as { assets: Array<{ altText: string }> }).assets[0]?.altText).toBe("Updated hero banner");
    } finally {
      if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwtSecret;
    }
  });

  test("serves completed public Werewolf media, watch-position, thinking, and decisions from S3 with exact parity and purges on game_hidden", async () => {
    await seedPublicHouseData();
    const wolf = await createCompletedPublicWerewolfGame();
    const events = await readWerewolfEvents(db, wolf.id);
    const mysteryWatch = projectWerewolfProductionWatch(events, "mystery");
    const omniWatch = projectWerewolfProductionWatch(events, "omniscient");

    // Seed a real published village scene matching an actual village moment in this game.
    const villageMoment = mysteryWatch.moments.find((m) => m.staging.roomId !== null && m.staging.purpose === "village");
    expect(villageMoment).toBeDefined();
    const scenePng = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 24, g: 120, b: 190, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const villageArtifact = await storeVisualArtifact(db, wolf.id, scenePng);
    const villagePlan = planVisualScene({
      roomId: villageMoment!.staging.roomId!,
      backgroundArtifactId: villageArtifact,
      cast: villageMoment!.staging.participantIds.map((pid) => ({
        id: pid,
        name: mysteryWatch.players.find((p) => p.id === pid)?.name ?? pid,
        referenceArtifactId: villageArtifact,
        performanceInstructions: "",
      })),
    });
    const villageScene = await prepareVisualScene(db, {
      gameId: wolf.id,
      boundarySequence: villageMoment!.staging.boundary,
      plan: villagePlan,
    });
    const [villageVersion] = await db
      .insert(schema.visualMediaVersions)
      .values({
        id: "ww-media-version-1",
        gameId: wolf.id,
        sceneId: villageScene.id,
        version: 1,
        imageArtifactId: villageArtifact,
        annotatedArtifactId: villageArtifact,
        plan: villagePlan,
        localization: { count: 0, anchors: [] },
        verificationVersion: "v1",
        createdAt: "2026-12-08T12:00:00.000Z",
      })
      .returning();
    await db.insert(schema.visualMediaPublications).values({
      id: "ww-media-pub-1",
      gameId: wolf.id,
      sceneId: villageScene.id,
      audience: "public",
      revision: 1,
      versionId: villageVersion!.id,
      operatorId: "admin-1",
      createdAt: "2026-12-08T12:00:00.000Z",
    });
    // Clear auto-warmed projections from game_completed so raw SQL fixtures above are primed via miss -> hit.
    store.clear();

    const wakeOpts = { store };
    const liveApp = createWerewolfRoutes(db, wakeOpts);
    const zeroApp = createWerewolfRoutes(throwingDbProxy(), wakeOpts);

    // 1. /media/:asset — prime via miss, then serve PNG bytes with 0 DB queries on hit & enforce cursor boundary.
    const mediaPath = `/api/werewolf/${wolf.slug}/media/${villageArtifact}?audience=mystery&cursor=${villageMoment!.cursor}&publishedBefore=${encodeURIComponent("2026-12-09T00:00:00.000Z")}`;
    const mediaMiss = await liveApp.request(`http://localhost${mediaPath}`);
    expect(mediaMiss.status).toBe(200);
    expect(mediaMiss.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(Buffer.from(await mediaMiss.arrayBuffer()).equals(scenePng)).toBe(true);

    const mediaHit = await zeroApp.request(`http://localhost${mediaPath}`);
    expect(mediaHit.status).toBe(200);
    expect(mediaHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(mediaHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(Buffer.from(await mediaHit.arrayBuffer()).equals(scenePng)).toBe(true);

    // Unpermitted cursor (introduction cursor=1) rejects 404 from S3 with 0 DB queries.
    const introDenied = await zeroApp.request(
      `http://localhost/api/werewolf/${wolf.slug}/media/${villageArtifact}?audience=mystery&cursor=1&publishedBefore=${encodeURIComponent("2026-12-09T00:00:00.000Z")}`,
    );
    expect(introDenied.status).toBe(404);
    expect(introDenied.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(introDenied.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // Historical cutoff (< latestPublicationAt) bypasses S3 and falls back to live DB.
    const historicalMedia = await liveApp.request(
      `http://localhost/api/werewolf/${wolf.slug}/media/${villageArtifact}?audience=mystery&cursor=${villageMoment!.cursor}&publishedBefore=${encodeURIComponent("2026-12-07T00:00:00.000Z")}`,
    );
    expect(historicalMedia.status).toBe(404);
    expect(historicalMedia.headers.get(PROJECTION_HEADER)).toBe("miss");

    // 2. /watch-position — prime via miss, then resolve switches & boundary with 0 DB queries and exact parity.
    const mysteryCue = mysteryWatch.playback[Math.min(2, mysteryWatch.playback.length - 1)]!;
    const omniCue = omniWatch.playback[Math.min(3, omniWatch.playback.length - 1)]!;
    const posMiss = await liveApp.request(
      `http://localhost/api/werewolf/${wolf.slug}/watch-position?from=mystery&to=omniscient&cursor=${mysteryCue.cursor}&cue=${encodeURIComponent(mysteryCue.keys[0]!)}`,
    );
    expect(posMiss.status).toBe(200);
    expect(posMiss.headers.get(PROJECTION_HEADER)).toBe("miss");

    for (const [from, to, cursor, cue] of [
      ["mystery", "omniscient", mysteryCue.cursor, mysteryCue.keys[0]!],
      ["omniscient", "mystery", omniCue.cursor, omniCue.keys[0]!],
      ["mystery", "omniscient", mysteryWatch.latestCursor, `${wolf.id}:mystery:${mysteryWatch.latestCursor}:boundary`],
    ] as const) {
      const hitRes = await zeroApp.request(
        `http://localhost/api/werewolf/${wolf.slug}/watch-position?from=${from}&to=${to}&cursor=${cursor}&cue=${encodeURIComponent(cue)}`,
      );
      expect(hitRes.status).toBe(200);
      expect(hitRes.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(hitRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      expect(await hitRes.json()).toEqual(await readWerewolfWatchPosition(db, wolf.id, from, to, cursor, cue));
    }
    const invalidCueHit = await zeroApp.request(
      `http://localhost/api/werewolf/${wolf.slug}/watch-position?from=mystery&to=omniscient&cursor=${mysteryCue.cursor}&cue=${encodeURIComponent("bogus:cue")}`,
    );
    expect(invalidCueHit.status).toBe(400);

    // 3. /thinking — non-omniscient rejects 403 with 0 DB; omniscient serves exact prefix slices from S3.
    const mysteryThinking = await zeroApp.request(
      `http://localhost/api/werewolf/${wolf.slug}/thinking?audience=mystery&cursor=1`,
    );
    expect(mysteryThinking.status).toBe(403);
    expect(mysteryThinking.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const thinkingMiss = await liveApp.request(
      `http://localhost/api/werewolf/${wolf.slug}/thinking?audience=omniscient&cursor=${omniWatch.latestCursor}`,
    );
    expect(thinkingMiss.status).toBe(200);
    expect(thinkingMiss.headers.get(PROJECTION_HEADER)).toBe("miss");

    for (const testCursor of [1, Math.max(1, Math.floor(omniWatch.latestCursor / 2)), omniWatch.latestCursor, omniWatch.latestCursor + 10]) {
      const hitRes = await zeroApp.request(
        `http://localhost/api/werewolf/${wolf.slug}/thinking?audience=omniscient&cursor=${testCursor}`,
      );
      expect(hitRes.status).toBe(200);
      expect(hitRes.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(hitRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      expect(await hitRes.json()).toEqual(await readWerewolfThinking(db, wolf.id, "omniscient", testCursor));
    }

    // 4. /decisions — mystery and omniscient serve exact prefix slices from S3 without leaking thinking into mystery.
    const actorId = omniWatch.players[0]!.id;
    for (const audience of ["mystery", "omniscient"] as const) {
      const maxCursor = audience === "omniscient" ? omniWatch.latestCursor : mysteryWatch.latestCursor;
      const missRes = await liveApp.request(
        `http://localhost/api/werewolf/${wolf.slug}/decisions?audience=${audience}&cursor=${maxCursor}&actorId=${encodeURIComponent(actorId)}`,
      );
      expect(missRes.status).toBe(200);
      expect(missRes.headers.get(PROJECTION_HEADER)).toBe("miss");

      for (const testCursor of [1, Math.max(1, Math.floor(maxCursor / 2)), maxCursor]) {
        const hitRes = await zeroApp.request(
          `http://localhost/api/werewolf/${wolf.slug}/decisions?audience=${audience}&cursor=${testCursor}&actorId=${encodeURIComponent(actorId)}`,
        );
        expect(hitRes.status).toBe(200);
        expect(hitRes.headers.get(PROJECTION_HEADER)).toBe("hit");
        expect(hitRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
        const body = (await hitRes.json()) as Awaited<ReturnType<typeof readWerewolfDecisions>>;
        expect(body).toEqual(await readWerewolfDecisions(db, wolf.id, audience, testCursor, actorId));
        if (audience === "mystery") {
          expect(body.entries.every((entry) => entry.thinking === undefined)).toBe(true);
        }
      }
    }
    const unknownActor = await zeroApp.request(
      `http://localhost/api/werewolf/${wolf.slug}/decisions?audience=mystery&cursor=1&actorId=nonexistent-player`,
    );
    expect(unknownActor.status).toBe(404);

    // 5. Hiding the game purges all 5 new Werewolf playback views immediately.
    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-09T18:00:00.000Z" })
      .where(eq(schema.games.id, wolf.id));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_hidden", gameId: wolf.id, gameSlug: wolf.slug },
      { store },
    );
    for (const view of [
      "werewolf-media",
      "werewolf-watch-positions",
      "werewolf-thinking-omniscient",
      "werewolf-decisions-mystery",
      "werewolf-decisions-omniscient",
    ] as const) {
      expect(await store.get(PROJECTION_KEYS.completedGameView(wolf.slug, view))).toBeNull();
    }
  });

  test("serves cutoff-filtered Influence /alliances and /watch-intelligence directly from S3 with exact parity to live DB queries", async () => {
    await seedPublicHouseData();
    await db.insert(schema.gameRunOwners).values({
      id: "owner-playback-1",
      ownerEpoch: "epoch-playback-1",
      gameId: GAME_UUID,
      status: "closed",
      acquiredAt: "2026-12-05T10:05:00.000Z",
      heartbeatAt: "2026-12-05T11:00:00.000Z",
      closedAt: "2026-12-05T11:00:00.000Z",
    });
    await db.insert(schema.gameEvents).values([
      {
        gameId: GAME_UUID,
        sequence: 1,
        eventType: "phase.changed",
        eventHash: "h".repeat(64),
        ownerEpoch: "epoch-playback-1",
        visibility: "public",
        envelope: {
          schemaVersion: 1,
          payloadVersion: 1,
          sequence: 1,
          gameId: GAME_UUID,
          round: 1,
          phase: "LOBBY",
          timestamp: 1733393100000,
          type: "phase.changed",
          visibility: "public",
          payload: { fromPhase: "INIT", toPhase: "LOBBY", round: 1 },
        },
        createdAt: "2026-12-05T10:05:00.000Z",
      },
      {
        gameId: GAME_UUID,
        sequence: 2,
        eventType: "phase.changed",
        eventHash: "i".repeat(64),
        ownerEpoch: "epoch-playback-1",
        visibility: "public",
        envelope: {
          schemaVersion: 1,
          payloadVersion: 1,
          sequence: 2,
          gameId: GAME_UUID,
          round: 1,
          phase: "MINGLE",
          timestamp: 1733393200000,
          type: "phase.changed",
          visibility: "public",
          payload: { fromPhase: "LOBBY", toPhase: "MINGLE", round: 1 },
        },
        createdAt: "2026-12-05T10:06:00.000Z",
      },
    ]);

    const thinkingPayload = await storeJson({ thinking: "Observe who allies first in the lobby." });
    const strategyPayload = await storeJson({
      stage: "belief_update",
      cognitionCandidate: { tacticalNote: "Keep votes flexible until Mingle." },
    });
    await db.insert(schema.gameCognitiveArtifacts).values([
      {
        id: "cog-think-1",
        gameId: GAME_UUID,
        eventSequence: 1,
        artifactType: "thinking",
        actorRole: "player",
        actorPlayerId: "player-1",
        action: "lobby-speak",
        phase: "LOBBY",
        round: 1,
        visibilityStatus: "active",
        redactionStatus: "active",
        payloadByteLength: thinkingPayload.byteLength,
        payload: thinkingPayload,
        createdAt: "2026-12-05T10:05:10.000Z",
      },
      {
        id: "cog-strat-2",
        gameId: GAME_UUID,
        eventSequence: 2,
        artifactType: "strategy",
        actorRole: "player",
        actorPlayerId: "player-1",
        action: "mingle-reflect",
        phase: "MINGLE",
        round: 1,
        visibilityStatus: "active",
        redactionStatus: "active",
        payloadByteLength: strategyPayload.byteLength,
        payload: strategyPayload,
        createdAt: "2026-12-05T10:06:10.000Z",
      },
    ]);
    await db.insert(schema.transcripts).values([
      {
        gameId: GAME_UUID,
        round: 1,
        phase: "LOBBY",
        fromPlayerId: "player-1",
        speakerPlayerId: "player-1",
        scope: "public",
        text: "Good evening everyone.",
        thinking: "Sound calm and approachable.",
        timestamp: 1733393115000,
        entrySequence: 1,
        firstDurableEventSequence: 1,
        createdAt: "2026-12-05T10:05:15.000Z",
      },
      {
        gameId: GAME_UUID,
        round: 1,
        phase: "MINGLE",
        fromPlayerId: "player-1",
        speakerPlayerId: "player-1",
        scope: "public",
        text: "Let's compare reads.",
        thinking: "Probe who is nervous.",
        timestamp: 1733393215000,
        entrySequence: 2,
        firstDurableEventSequence: 2,
        createdAt: "2026-12-05T10:06:15.000Z",
      },
    ]);

    const wakeOpts = { store };
    const liveGamesApp = createGameRoutes(db, wakeOpts);
    const liveIntelApp = createWatchIntelligenceRoutes(db, wakeOpts);
    const zeroGamesApp = createGameRoutes(throwingDbProxy(), wakeOpts);
    const zeroIntelApp = createWatchIntelligenceRoutes(throwingDbProxy(), wakeOpts);

    // 1. Cutoff-filtered /alliances populates alliances-playback and serves subsequent cutoffs with 0 DB queries.
    const allianceMiss = await liveGamesApp.request(
      "http://localhost/api/games/gilded-alibi/alliances?throughEventSequence=1&throughTranscriptSequence=1",
    );
    expect(allianceMiss.status).toBe(200);
    expect(allianceMiss.headers.get(PROJECTION_HEADER)).toBe("miss");

    for (const [query, cutoff] of [
      ["", undefined],
      ["?throughEventSequence=1&throughTranscriptSequence=1", { throughEventSequence: 1, throughTranscriptSequence: 1 }],
      ["?throughEventSequence=2&throughTranscriptSequence=2", { throughEventSequence: 2, throughTranscriptSequence: 2 }],
    ] as const) {
      const hitRes = await zeroGamesApp.request(`http://localhost/api/games/gilded-alibi/alliances${query}`);
      expect(hitRes.status).toBe(200);
      expect(hitRes.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(hitRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      expect(await hitRes.json()).toEqual(await getPublicGameAlliances(db, "gilded-alibi", cutoff));
    }

    // 2. Filtered /watch-intelligence populates watch-intelligence-playback and serves every cue query with 0 DB queries.
    const intelMiss = await liveIntelApp.request(
      "http://localhost/api/games/gilded-alibi/watch-intelligence?actorPlayerId=player-1&round=1&phase=LOBBY&throughEventSequence=1&throughTranscriptSequence=1&limit=4",
    );
    expect(intelMiss.status).toBe(200);
    expect(intelMiss.headers.get(PROJECTION_HEADER)).toBe("miss");

    for (const [query, params] of [
      ["", {}],
      [
        "?actorPlayerId=player-1&round=1&phase=LOBBY&throughEventSequence=1&throughTranscriptSequence=1&limit=4",
        { actorPlayerId: "player-1", round: 1, phase: "LOBBY", throughEventSequence: 1, throughTranscriptSequence: 1, limit: 4 },
      ],
      [
        "?actorPlayerId=player-1&round=1&phase=MINGLE&throughEventSequence=2&throughTranscriptSequence=2&limit=4",
        { actorPlayerId: "player-1", round: 1, phase: "MINGLE", throughEventSequence: 2, throughTranscriptSequence: 2, limit: 4 },
      ],
      [
        "?actorPlayerId=unknown-player&round=1&phase=LOBBY&throughEventSequence=1&limit=4",
        { actorPlayerId: "unknown-player", round: 1, phase: "LOBBY", throughEventSequence: 1, limit: 4 },
      ],
    ] as const) {
      const hitRes = await zeroIntelApp.request(`http://localhost/api/games/gilded-alibi/watch-intelligence${query}`);
      expect(hitRes.status).toBe(200);
      expect(hitRes.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(hitRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      const hitBody = await hitRes.json();
      const liveBody = await getPublicWatchIntelligence(db, { gameIdOrSlug: "gilded-alibi", ...params });
      expect(hitBody).toEqual(liveBody);
    }

    // 3. Hiding the game purges both playback views immediately.
    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-09T19:00:00.000Z" })
      .where(eq(schema.games.id, GAME_UUID));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_hidden", gameId: GAME_UUID, gameSlug: "gilded-alibi", seasonId: "season-1" },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "alliances-playback"))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "watch-intelligence-playback"))).toBeNull();
  });

  test("serves unified public games catalog, cursor pagination, and ETag/304 across canonical public routes with 0 DB queries", async () => {
    await seedPublicHouseData();
    const wolf = await createCompletedPublicWerewolfGame();
    await refreshPublicProjectionsForTransition(db, { kind: "all" }, { store });

    expect(await store.get(PROJECTION_KEYS.gamesCatalog)).not.toBeNull();

    const zeroDb = throwingDbProxy();
    const wakeOpts = { store };
    const gamesApp = createGameRoutes(zeroDb, wakeOpts);
    const pageApp = createPublicGamesPageRoutes(zeroDb, wakeOpts);
    const werewolfApp = createWerewolfRoutes(zeroDb, wakeOpts);
    const seasonsApp = createSeasonRoutes(zeroDb, wakeOpts);
    const resultsApp = createGameResultsRoutes(zeroDb, wakeOpts);
    const profileApp = createProfileRoutes(zeroDb, wakeOpts);
    const champApp = createChampionshipRoutes(zeroDb, wakeOpts);

    // 1. Unified edge-cacheable canonical endpoints return Cache-Control, ETag, and 304 on If-None-Match.
    for (const [app, path] of [
      [seasonsApp, "/api/seasons"],
      [seasonsApp, "/api/seasons/bundle"],
      [pageApp, "/api/public-games/overview"],
      [gamesApp, "/api/games/recently-finished"],
      [resultsApp, "/api/postgame/trailers"],
      [profileApp, "/api/leaderboard"],
      [champApp, "/api/championships/winter-crown"],
    ] as const) {
      const first = await app.request(`http://localhost${path}`);
      expect(first.status).toBe(200);
      expect(first.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(first.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      expect(first.headers.get("Cache-Control")).toBe(MUTABLE_PUBLIC_CACHE_CONTROL);
      const etag = first.headers.get("ETag");
      expect(etag).toBeTruthy();

      const notModified = await app.request(`http://localhost${path}`, {
        headers: { "If-None-Match": etag! },
      });
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get("ETag")).toBe(etag);
    }

    // 2. Unified games catalog powers /api/games, /api/public-games/preview, /api/werewolf, /api/werewolf-search,
    //    and non-canonical cursor-paginated /api/public-games/page with 0 DB queries and without writing extra collection keys.
    const collectionKeysBefore = store.keys().filter((key) => key.startsWith("games/collections/")).sort();

    const influenceListRes = await gamesApp.request("http://localhost/api/games");
    expect(influenceListRes.status).toBe(200);
    expect(influenceListRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(influenceListRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const influenceList = (await influenceListRes.json()) as Array<{ slug: string }>;
    expect(influenceList.map((g) => g.slug)).toContain("gilded-alibi");
    expect(influenceList.map((g) => g.slug)).toContain("open-parlor");
    expect(influenceList.map((g) => g.slug)).not.toContain("private-vault");
    expect(influenceList.map((g) => g.slug)).not.toContain(wolf.slug);

    const previewRes = await gamesApp.request("http://localhost/api/public-games/preview?limit=1");
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    const previewBody = (await previewRes.json()) as Array<{ slug: string }>;
    expect(previewBody).toHaveLength(1);

    const werewolfListRes = await werewolfApp.request("http://localhost/api/werewolf");
    expect(werewolfListRes.status).toBe(200);
    expect(werewolfListRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    const werewolfList = (await werewolfListRes.json()) as Array<{ slug: string }>;
    expect(werewolfList.map((g) => g.slug)).toEqual([wolf.slug]);

    const werewolfSearchRes = await werewolfApp.request(`http://localhost/api/werewolf-search?q=${encodeURIComponent(wolf.slug)}`);
    expect(werewolfSearchRes.status).toBe(200);
    expect(werewolfSearchRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    const werewolfSearch = (await werewolfSearchRes.json()) as Array<{ slug: string }>;
    expect(werewolfSearch.map((g) => g.slug)).toEqual([wolf.slug]);

    const page1Res = await pageApp.request("http://localhost/api/public-games/page?kind=all&status=all&limit=1");
    expect(page1Res.status).toBe(200);
    expect(page1Res.headers.get(PROJECTION_HEADER)).toBe("hit");
    const page1 = (await page1Res.json()) as { items: Array<{ game: { slug: string } }>; nextCursor: string | null };
    expect(page1.items).toHaveLength(1);
    expect(page1.nextCursor).toBeTruthy();

    const page2Res = await pageApp.request(
      `http://localhost/api/public-games/page?kind=all&status=all&limit=1&cursor=${encodeURIComponent(page1.nextCursor!)}`,
    );
    expect(page2Res.status).toBe(200);
    expect(page2Res.headers.get(PROJECTION_HEADER)).toBe("hit");
    const page2 = (await page2Res.json()) as { items: Array<{ game: { slug: string } }>; nextCursor: string | null };
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]!.game.slug).toBeTruthy();
    expect(page2.items[0]!.game.slug).not.toBe(page1.items[0]!.game.slug);

    const collectionKeysAfter = store.keys().filter((key) => key.startsWith("games/collections/")).sort();
    expect(collectionKeysAfter).toEqual(collectionKeysBefore);
  });

  test("serves legacy null presentation 404, anonymous game asset delivery, Werewolf presentation, active season receipts overlay, and auth settings with 0 DB queries", async () => {
    await seedPublicHouseData();
    await seedRBAC(db);
    const [adminRole] = await db
      .select()
      .from(schema.roles)
      .where(eq(schema.roles.name, "admin"));
    await db.insert(schema.userRoles).values({
      userId: "admin-1",
      roleId: adminRole!.id,
      grantedBy: "admin-1",
      grantedAt: "2026-12-06T12:00:00.000Z",
    });

    // Create a completed public Werewolf game with real journaled House narration on cursor 1
    // (an earlier cursor before latestCursor) so cached /presentation must preserve cursor-specific houseSpeech.
    const wolf = await createWerewolfGame(db, "admin-1", {
      preset: "one_wolf",
      agentProfileIds: [],
      providerManifest: [{ catalogId: "katana:glm-5-2" }],
      maxDays: 1,
      visibility: "public",
    });
    const claim = await claimWerewolfGame(db, wolf.id);
    if (!claim.ok) throw new Error(claim.error);
    const wolfStore = createWerewolfStore(db, wolf.id, claim.claim.ownerEpoch);
    const initialWolfEvents = await wolfStore.read();
    const openingNarration = "Welcome, villagers. Watch the shadows carefully.";
    const narrationClient = new OpenAI({
      apiKey: "fixture",
      baseURL: "http://fixture.invalid/v1",
      maxRetries: 0,
      fetch: async () =>
        Response.json({
          id: "house-copy",
          object: "chat.completion",
          created: 0,
          model: "glm-5-2",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: JSON.stringify({ scene: openingNarration }) },
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
        }),
    });
    const narrationModel = modelCatalogEntryById("katana:glm-5-2")!;
    const narrationRuntime: LlmProviderRuntime = {
      adapter: createProviderAdapter("katana", narrationClient),
      catalogId: narrationModel.id,
      providerProfileId: "katana",
      modelId: narrationModel.modelId,
      modelCapabilities: narrationModel.capabilities,
      reasoningPolicy: "medium",
      position: 0,
      role: "primary",
    };
    const hooks = createApiProviderExecutionHooks(db, { gameId: wolf.id, ownerEpoch: claim.claim.ownerEpoch });
    const [mysteryNarration, omniNarration] = await Promise.all([
      generateWerewolfHouseNarration({
        events: [initialWolfEvents[0]!],
        audience: "mystery",
        runtimes: [narrationRuntime],
        ownerEpoch: claim.claim.ownerEpoch,
        hooks,
      }),
      generateWerewolfHouseNarration({
        events: [initialWolfEvents[0]!],
        audience: "omniscient",
        runtimes: [narrationRuntime],
        ownerEpoch: claim.claim.ownerEpoch,
        hooks,
      }),
    ]);
    await db
      .update(schema.werewolfEvents)
      .set({
        event: {
          ...initialWolfEvents[0]!,
          houseNarrationCallIds: {
            mystery: mysteryNarration!.callIds,
            omniscient: omniNarration!.callIds,
          },
        },
      })
      .where(and(eq(schema.werewolfEvents.gameId, wolf.id), eq(schema.werewolfEvents.sequence, 1)));
    await runWerewolf(wolfStore, scriptedWerewolfAgent);

    // Seed an anonymous public asset with real bytes in storage (including presignDownload for download-url).
    const baseAssetStorage = createInMemoryGameAssetStorage();
    const assetStorage: GameAssetStorage = {
      ...baseAssetStorage,
      async presignDownload(key: string) {
        return { downloadUrl: `https://assets.example.test/${key}?sig=1`, expiresInSeconds: 300 };
      },
    };
    const assetBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    await assetStorage.put("game-assets/gilded-detail.png", {
      bytes: assetBytes,
      sha256: "b".repeat(64),
      width: 16,
      height: 16,
    });
    await db.insert(schema.gameAssets).values({
      id: "00000000-0000-4000-8000-000000000099",
      gameId: GAME_UUID,
      label: "hero-card",
      visibility: "public",
      altText: "Hero card",
      objectKey: "game-assets/gilded-detail.png",
      sha256: "b".repeat(64),
      width: 16,
      height: 16,
      byteLength: assetBytes.byteLength,
      revision: 1,
      createdById: "admin-1",
      updatedById: "admin-1",
      createdAt: "2026-12-06T12:00:00.000Z",
      updatedAt: "2026-12-06T12:00:00.000Z",
    });

    // Seed an agent + revision + active-season receipt on gilded-alibi so we can verify zero-DB live standings overlay.
    const agentId = "55555555-5555-4555-8555-555555555555";
    const revId = "66666666-6666-4666-8666-666666666666";
    await db.insert(schema.agentProfiles).values({
      id: agentId,
      userId: "admin-1",
      name: "Mira Vance",
      personality: "strategic",
      personaKey: "strategic",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    await db.insert(schema.agentRevisions).values({
      id: revId,
      agentProfileId: agentId,
      ordinal: 1,
      trigger: "profile_create",
      magnitude: "initial",
      fingerprint: "fp-receipt-1",
      behaviorSnapshot: await storeJson({}),
      effectiveRuntimeSnapshot: await storeJson({}),
      revisionPolicyVersion: "v1",
    });
    await db.insert(schema.competitionReceipts).values({
      id: "77777777-7777-4777-8777-777777777777",
      seasonId: "season-1",
      gameId: GAME_UUID,
      ownerId: "admin-1",
      agentProfileId: agentId,
      agentRevisionId: revId,
      ownerDisplayNameSnapshot: "House Curator",
      agentNameSnapshot: "Mira Vance",
      eligibilityStatus: "eligible",
      lobbySize: 6,
      placement: 1,
      basePoints: 10,
      fieldBonus: 2,
      totalPoints: 12,
      scoringPolicyVersion: "season-scoring-v1",
      earnedAt: "2026-12-05T11:00:00.000Z",
    });

    // Leave gilded-alibi as classic (no format presentation) to test cached settled null presentation 404.
    await runBackfillPublicProjections(db, { store });

    const zeroDb = throwingDbProxy();
    const wakeOpts = { store };

    // 1. Legacy null presentation serves settled 404 from S3 with 0 DB queries.
    const pres404 = await createGameRoutes(zeroDb, wakeOpts).request(
      "http://localhost/api/games/gilded-alibi/presentation?afterSequence=0",
    );
    expect(pres404.status).toBe(404);
    expect(pres404.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(pres404.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // 2. Anonymous individual game asset metadata, bytes, and download-url hit S3 with 0 DB queries.
    const zeroAssetsApp = createGameAssetRoutes(zeroDb, assetStorage, wakeOpts);
    const assetMeta = await zeroAssetsApp.request(
      "http://localhost/api/games/gilded-alibi/assets/00000000-0000-4000-8000-000000000099",
    );
    expect(assetMeta.status).toBe(200);
    expect(assetMeta.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(assetMeta.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const assetContent = await zeroAssetsApp.request(
      "http://localhost/api/games/gilded-alibi/assets/00000000-0000-4000-8000-000000000099/content",
    );
    expect(assetContent.status).toBe(200);
    expect(assetContent.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(assetContent.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(new Uint8Array(await assetContent.arrayBuffer())).toEqual(assetBytes);

    const assetDl = await zeroAssetsApp.request(
      "http://localhost/api/games/gilded-alibi/assets/00000000-0000-4000-8000-000000000099/download-url",
    );
    expect(assetDl.status).toBe(200);
    expect(assetDl.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(assetDl.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // 3. Completed Werewolf /presentation hits S3 across audiences & cursors with exact live parity,
    //    preserving cursor-specific houseSpeech narration on earlier cursors without leaking it onto final frames.
    const zeroWolfApp = createWerewolfRoutes(zeroDb, wakeOpts);
    for (const audience of ["mystery", "omniscient"] as const) {
      const cutoff = "2026-12-10T00:00:00.000Z";
      for (const cursor of [1, undefined] as const) {
        const qs = `audience=${audience}&publishedBefore=${encodeURIComponent(cutoff)}${cursor ? `&cursor=${cursor}` : ""}`;
        const hitRes = await zeroWolfApp.request(`http://localhost/api/werewolf/${wolf.slug}/presentation?${qs}`);
        expect(hitRes.status).toBe(200);
        expect(hitRes.headers.get(PROJECTION_HEADER)).toBe("hit");
        expect(hitRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
        const hitBody = (await hitRes.json()) as Awaited<ReturnType<typeof readWerewolfPresentation>>["presentation"];
        const live = await readWerewolfPresentation(db, wolf.id, audience, cursor, cutoff);
        expect(hitBody).toEqual(live.presentation);
        if (cursor === 1) {
          expect(hitBody.view.entries.at(-1)?.houseSpeech).toBe(openingNarration);
        } else {
          expect(hitBody.view.entries.length).toBeGreaterThan(1);
          expect(hitBody.view.entries[0]?.houseSpeech).toBeUndefined();
        }
      }
    }

    // 4. Season receipts hit S3 zero-DB and overlay updated active-season totals after a second rated game completes.
    const zeroSeasonsApp = createSeasonRoutes(zeroDb, wakeOpts);
    const receipts1Res = await zeroSeasonsApp.request(
      "http://localhost/api/seasons/season-one/games/gilded-alibi/receipts",
    );
    expect(receipts1Res.status).toBe(200);
    expect(receipts1Res.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(receipts1Res.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const receipts1 = (await receipts1Res.json()) as { receipts: Array<{ seasonTotalPoints: number }> };
    expect(receipts1.receipts[0]?.seasonTotalPoints).toBe(12);

    const game2Id = "88888888-8888-4888-8888-888888888888";
    await db.insert(schema.games).values({
      id: game2Id,
      slug: "silver-alibi",
      config: PUBLIC_CONFIG,
      status: "completed",
      trackType: "free",
      seasonId: "season-1",
      createdAt: "2026-12-06T10:00:00.000Z",
      startedAt: "2026-12-06T10:05:00.000Z",
      endedAt: "2026-12-06T11:00:00.000Z",
    });
    await db.insert(schema.competitionReceipts).values({
      id: "99999999-9999-4999-8999-999999999999",
      seasonId: "season-1",
      gameId: game2Id,
      ownerId: "admin-1",
      agentProfileId: agentId,
      agentRevisionId: revId,
      ownerDisplayNameSnapshot: "House Curator",
      agentNameSnapshot: "Mira Vance",
      eligibilityStatus: "eligible",
      lobbySize: 6,
      placement: 1,
      basePoints: 10,
      fieldBonus: 5,
      totalPoints: 15,
      scoringPolicyVersion: "season-scoring-v1",
      earnedAt: "2026-12-06T11:00:00.000Z",
    });
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_completed", gameId: game2Id, gameSlug: "silver-alibi", seasonId: "season-1" },
      { store },
    );

    const receipts2Res = await zeroSeasonsApp.request(
      "http://localhost/api/seasons/season-one/games/gilded-alibi/receipts",
    );
    expect(receipts2Res.status).toBe(200);
    expect(receipts2Res.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(receipts2Res.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const receipts2 = (await receipts2Res.json()) as { receipts: Array<{ seasonTotalPoints: number }> };
    expect(receipts2.receipts[0]?.seasonTotalPoints).toBe(27);

    // Hiding the second rated game drops it from discovery standings (12 pts), but cached public
    // receipts for gilded-alibi MUST preserve the full eligible receipt total (27 pts) zero-DB.
    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-06T12:00:00.000Z" })
      .where(eq(schema.games.id, game2Id));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_hidden", gameId: game2Id, gameSlug: "silver-alibi", seasonId: "season-1" },
      { store },
    );

    const discoverySeasonRes = await zeroSeasonsApp.request("http://localhost/api/seasons/season-one");
    expect(discoverySeasonRes.status).toBe(200);
    expect(discoverySeasonRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    const discoverySeason = (await discoverySeasonRes.json()) as {
      agentStandings: Array<{ agentId: string; totalPoints: number }>;
    };
    expect(discoverySeason.agentStandings[0]?.totalPoints).toBe(12);

    const receiptsAfterHideRes = await zeroSeasonsApp.request(
      "http://localhost/api/seasons/season-one/games/gilded-alibi/receipts",
    );
    expect(receiptsAfterHideRes.status).toBe(200);
    expect(receiptsAfterHideRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(receiptsAfterHideRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const receiptsAfterHide = (await receiptsAfterHideRes.json()) as {
      season: unknown;
      receipts: Array<{ seasonTotalPoints: number }>;
    };
    const liveReceiptsAfterHide = await getPublicGameCompetitionReceipts(db, "season-one", "gilded-alibi");
    expect(receiptsAfterHide.receipts[0]?.seasonTotalPoints).toBe(27);
    expect(receiptsAfterHide.receipts).toEqual(liveReceiptsAfterHide!.receipts);

    // 5. Global auth settings hit S3 zero-DB without campaign cookie, wake DB with campaign cookie,
    //    and refresh cleanly on auth_settings_changed.
    const zeroAuthApp = createAuthRoutes(zeroDb, wakeOpts);
    const liveAuthApp = createAuthRoutes(db, wakeOpts);

    const inviteRes1 = await zeroAuthApp.request("http://localhost/api/auth/invite-required");
    expect(inviteRes1.status).toBe(200);
    expect(inviteRes1.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(inviteRes1.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const initialRequired = ((await inviteRes1.json()) as { required: boolean }).required;

    await db
      .insert(schema.appSettings)
      .values({ key: "invite_required", value: String(!initialRequired), updatedAt: "2026-12-10T00:00:00.000Z" })
      .onConflictDoUpdate({
        target: schema.appSettings.key,
        set: { value: String(!initialRequired), updatedAt: "2026-12-10T00:00:00.000Z" },
      });
    await refreshPublicProjectionsForTransition(db, { kind: "auth_settings_changed" }, { store });

    const inviteRes2 = await zeroAuthApp.request("http://localhost/api/auth/invite-required");
    expect(inviteRes2.status).toBe(200);
    expect(inviteRes2.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await inviteRes2.json()).toEqual({ required: !initialRequired });

    const availHit = await zeroAuthApp.request("http://localhost/api/auth/signup-availability");
    expect(availHit.status).toBe(200);
    expect(availHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(availHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // Invalid/malformed campaign cookies stay zero-DB and serve the cached signup bucket projection.
    const availWithCookie = await liveAuthApp.request("http://localhost/api/auth/signup-availability", {
      headers: { Cookie: "house_signup_campaign=promo-token" },
    });
    expect(availWithCookie.status).toBe(200);
    expect(availWithCookie.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(availWithCookie.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
  });

  test("refreshes games catalog and overview on live Influence watch-summary updates and expires active-game snapshots after TTL while keeping idle catalogs indefinitely cached", async () => {
    await seedPublicHouseData();
    const liveGameId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const t0 = new Date();

    // 1. Idle catalog (no in_progress Influence games) stays indefinitely valid even hours later with 0 DB queries.
    await refreshPublicProjectionsForTransition(db, { kind: "all" }, { store, now: t0 });
    const idleLater = new Date(t0.getTime() + 6 * 60 * 60 * 1000);
    const idleCatalog = await readPublicGamesCatalogProjection(throwingDbProxy(), {
      store,
      now: () => idleLater,
    });
    expect(idleCatalog.source).toBe("hit");
    expect(idleCatalog.dbState).toBe("bypassed");
    const idleOverview = await readPublicGamesOverviewSnapshot(throwingDbProxy(), {
      store,
      now: () => idleLater,
    });
    expect(idleOverview.source).toBe("hit");
    expect(idleOverview.dbState).toBe("bypassed");

    // 2. Seed an active public Influence game at round 1, LOBBY, 2 alive players.
    await db.insert(schema.games).values({
      id: liveGameId,
      slug: "live-watch-parlor",
      config: PUBLIC_CONFIG,
      status: "in_progress",
      gameKernel: "format",
      trackType: "custom",
      createdAt: "2026-12-10T11:55:00.000Z",
      startedAt: "2026-12-10T11:56:00.000Z",
    });
    await db.insert(schema.gamePlayers).values([
      {
        id: "live-p1",
        gameId: liveGameId,
        persona: JSON.stringify({ name: "Sera", personality: "honest" }),
        agentConfig: "{}",
        joinedAt: "2026-12-10T11:55:10.000Z",
      },
      {
        id: "live-p2",
        gameId: liveGameId,
        persona: JSON.stringify({ name: "Vex", personality: "strategic" }),
        agentConfig: "{}",
        joinedAt: "2026-12-10T11:55:20.000Z",
      },
    ]);
    const upsertLiveSummary = async (
      round: number,
      phase: string,
      alivePlayers: number,
      eliminatedPlayers: number,
      seq: number,
    ) => {
      const row = {
        gameId: liveGameId,
        slug: "live-watch-parlor",
        schemaVersion: GAME_WATCH_STATE_SUMMARY_SCHEMA_VERSION,
        status: "in_progress" as const,
        source: "durable_projection" as const,
        currentRound: round,
        currentPhase: phase,
        maxRounds: 10,
        totalPlayers: alivePlayers + eliminatedPlayers,
        alivePlayers,
        eliminatedPlayers,
        unknownPlayers: 0,
        eventCursorSequence: seq,
        eventCursorSource: "trusted_prefix" as const,
        eventCursorEventType: "phase.changed",
        projectionAvailability: "available" as const,
        projectionEventLogStatus: "complete" as const,
        projectionStatus: "complete" as const,
        projectionEventCount: seq,
        projectionTrustedEventCount: seq,
        projectionValidPrefixLength: seq,
        projectionLastTrustedSequence: seq,
        projectionDiagnostics: [],
        finalStatus: "not_final" as const,
        lastRefreshReason: "durable_turn_committed",
      };
      await db
        .insert(schema.gameWatchStateSummaries)
        .values(row)
        .onConflictDoUpdate({
          target: schema.gameWatchStateSummaries.gameId,
          set: row,
        });
    };

    await upsertLiveSummary(1, "LOBBY", 2, 0, 1);
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_live_summary_changed", gameId: liveGameId },
      { store, now: t0 },
    );

    const zeroDb = throwingDbProxy();
    const zeroGamesApp = createGameRoutes(zeroDb, { store });
    const firstListRes = await zeroGamesApp.request("http://localhost/api/games");
    expect(firstListRes.status).toBe(200);
    expect(firstListRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    const firstList = (await firstListRes.json()) as Array<{
      id: string;
      currentRound: number;
      currentPhase: string;
      alivePlayers: number;
    }>;
    expect(firstList.find((g) => g.id === liveGameId)).toMatchObject({
      currentRound: 1,
      currentPhase: "LOBBY",
      alivePlayers: 2,
    });

    // 3. Advance the live game to round 2 VOTE with 1 elimination and fire game_live_summary_changed
    //    (same transition fired on durable_turn_committed in game-lifecycle.ts).
    const t1 = new Date(t0.getTime() + 1_000);
    await upsertLiveSummary(2, "VOTE", 1, 1, 3);
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_live_summary_changed", gameId: liveGameId },
      { store, now: t1 },
    );

    const updatedPreviewRes = await zeroGamesApp.request("http://localhost/api/public-games/preview?limit=10");
    expect(updatedPreviewRes.status).toBe(200);
    expect(updatedPreviewRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(updatedPreviewRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const updatedPreview = (await updatedPreviewRes.json()) as Array<{
      id: string;
      currentRound: number;
      currentPhase: string;
      alivePlayers: number;
    }>;
    expect(updatedPreview.find((g) => g.id === liveGameId)).toMatchObject({
      currentRound: 2,
      currentPhase: "VOTE",
      alivePlayers: 1,
    });

    // 4. Even if a live turn commit misses the push refresh, advancing past ACTIVE_INFLUENCE_SUMMARY_MAX_AGE_MS
    //    forces a fresh DB rebuild across catalog, overview, and page projections.
    const t2 = new Date(t1.getTime() + ACTIVE_INFLUENCE_SUMMARY_MAX_AGE_MS + 1_000);
    await upsertLiveSummary(3, "COUNCIL", 1, 1, 4);

    const refreshedCatalog = await readPublicGamesCatalogProjection(db, {
      store,
      now: () => t2,
    });
    expect(refreshedCatalog.source).toBe("miss");
    const refreshedEntry = refreshedCatalog.data.entries.find((e) => e.id === liveGameId);
    expect(refreshedEntry?.summary).toMatchObject({
      currentRound: 3,
      currentPhase: "COUNCIL",
      alivePlayers: 1,
    });

    const refreshedOverview = await readPublicGamesOverviewSnapshot(db, {
      store,
      now: () => t2,
    });
    expect(refreshedOverview.source).toBe("miss");

    const refreshedPage = await readPublicGamesPageProjection(
      db,
      new URLSearchParams("kind=all&status=in_progress&limit=20"),
      { store, now: () => t2 },
    );
    expect(refreshedPage.source).toBe("hit"); // overview was just refreshed at t2, so shelf hit is fresh!
    expect(refreshedPage.data.items.find((i) => i.game.id === liveGameId)?.game).toMatchObject({
      currentRound: 3,
      currentPhase: "COUNCIL",
    });
  });

  test("caches waiting_inputs media/episode and settled unavailable (409) results for completed games, and preserves immutable views on targeted postgame refreshes", async () => {
    await seedPublicHouseData();

    // Seed a completed public game with postgame media in `waiting_inputs` and no canonical results
    // (matching legacy completed games whose results route returns 409 { ok: false, status: "unavailable" }).
    await db.insert(schema.gamePostgameMedia).values({
      gameId: GAME_UUID,
      mediaType: "house_highlights_trailer",
      status: "waiting_inputs",
      renderVersion: 1,
      attemptNumber: 1,
    });

    const gamesApp = createGameRoutes(db, { store });
    const resultsApp = createGameResultsRoutes(db, { store });
    const episodeApp = createEpisodeRoutes(db, { store });

    // Warm immutable detail + settled waiting_inputs media/episode + settled unavailable results.
    expect((await gamesApp.request("http://localhost/api/games/gilded-alibi")).status).toBe(200);
    const firstMedia = await resultsApp.request("http://localhost/api/games/gilded-alibi/postgame/media");
    expect(firstMedia.status).toBe(200);
    expect(await firstMedia.json()).toMatchObject({ status: "waiting_inputs" });

    const firstEpisode = await episodeApp.request("http://localhost/api/games/gilded-alibi/episode");
    expect(firstEpisode.status).toBe(200);
    expect(await firstEpisode.json()).toMatchObject({ media: { status: "waiting_inputs" } });

    const firstResults = await resultsApp.request("http://localhost/api/games/gilded-alibi/results");
    expect(firstResults.status).toBe(409);
    expect(await firstResults.json()).toMatchObject({ ok: false, status: "unavailable" });

    // Repeat requests against throwingDbProxy() must hit S3 with zero PostgreSQL queries and exact status codes.
    const zeroDb = throwingDbProxy();
    const zeroResultsApp = createGameResultsRoutes(zeroDb, { store });
    const zeroEpisodeApp = createEpisodeRoutes(zeroDb, { store });

    const hitMedia = await zeroResultsApp.request("http://localhost/api/games/gilded-alibi/postgame/media");
    expect(hitMedia.status).toBe(200);
    expect(hitMedia.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitMedia.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await hitMedia.json()).toMatchObject({ status: "waiting_inputs" });

    const hitEpisode = await zeroEpisodeApp.request("http://localhost/api/games/gilded-alibi/episode");
    expect(hitEpisode.status).toBe(200);
    expect(hitEpisode.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitEpisode.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await hitEpisode.json()).toMatchObject({ media: { status: "waiting_inputs" } });

    const hitResults = await zeroResultsApp.request("http://localhost/api/games/gilded-alibi/results");
    expect(hitResults.status).toBe(409);
    expect(hitResults.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitResults.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await hitResults.json()).toMatchObject({ ok: false, status: "unavailable" });

    // Transition media from waiting_inputs -> queued via targeted game_changed:
    // media + episode must be purged (queued is uncacheable), while immutable detail + results stay hot!
    await db
      .update(schema.gamePostgameMedia)
      .set({ status: "queued" })
      .where(eq(schema.gamePostgameMedia.gameId, GAME_UUID));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_changed", gameId: GAME_UUID, views: ["media", "episode"] },
      { store },
    );

    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "media"))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "episode"))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "detail"))).not.toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "results"))).not.toBeNull();

    // Transition media -> ready and run targeted refresh through executeAsyncJob (verifying SQS views deserialization):
    // media + episode are automatically re-warmed in S3 while detail stays untouched.
    const root = `postgame-media/house-highlights-trailers/${GAME_UUID}/rv_test_1`;
    const url = `https://media.example.test/${root}`;
    const digest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const readyArtifacts = {
      preview: { title: "House Highlights", description: "The game, cut by The House." },
      video: { publicUrl: `${url}/trailer.mp4`, objectKey: `${root}/trailer.mp4`, contentType: "video/mp4", byteLength: 1024, sha256: digest, width: 1920, height: 1080 },
      poster: { publicUrl: `${url}/poster.png`, objectKey: `${root}/poster.png`, contentType: "image/png", byteLength: 512, sha256: digest, altText: "Trailer poster" },
      captions: { publicUrl: `${url}/captions.vtt`, objectKey: `${root}/captions.vtt`, contentType: "text/vtt", byteLength: 128, sha256: digest, language: "en", label: "English" },
      manifest: { publicUrl: `${url}/metadata.json`, objectKey: `${root}/metadata.json`, contentType: "application/json", byteLength: 256, sha256: digest },
      storage: { provider: "s3", bucket: "public-media" },
    };
    await db
      .update(schema.gamePostgameMedia)
      .set({
        status: "ready",
        currentReadyRenderVersion: 1,
        currentReadyDurationMs: 12_000,
        currentReadyArtifactMetadata: readyArtifacts,
        currentReadyPublishedAt: "2026-12-12T12:00:00.000Z",
      })
      .where(eq(schema.gamePostgameMedia.gameId, GAME_UUID));

    await executeAsyncJob(db, {
      schema: "house.async-job.v1",
      kind: "public_projection_refresh",
      targetId: GAME_UUID,
      payload: {
        transitionKind: "game_changed",
        gameId: GAME_UUID,
        views: ["media", "episode"],
      },
    });

    const readyMedia = await zeroResultsApp.request("http://localhost/api/games/gilded-alibi/postgame/media");
    expect(readyMedia.status).toBe(200);
    expect(readyMedia.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await readyMedia.json()).toMatchObject({ status: "ready", publishedAt: "2026-12-12T12:00:00.000Z" });

    const readyEpisode = await zeroEpisodeApp.request("http://localhost/api/games/gilded-alibi/episode");
    expect(readyEpisode.status).toBe(200);
    expect(readyEpisode.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await readyEpisode.json()).toMatchObject({ media: { status: "ready" } });

    const detailStillHot = await createGameRoutes(zeroDb, { store }).request("http://localhost/api/games/gilded-alibi");
    expect(detailStillHot.status).toBe(200);
    expect(detailStillHot.headers.get(PROJECTION_HEADER)).toBe("hit");
  });

  test("automatically warms completed public game S3 views during game_completed transition", async () => {
    await seedPublicHouseData();
    expect(store.keys()).toEqual([]);

    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_completed", gameId: GAME_UUID, gameSlug: "gilded-alibi", seasonId: "season-1" },
      { store },
    );

    // Without any prior HTTP reads or backfill, completed entry + views must already be hot in S3.
    const zeroDb = throwingDbProxy();
    const zeroGamesApp = createGameRoutes(zeroDb, { store });
    const zeroResultsApp = createGameResultsRoutes(zeroDb, { store });
    const zeroEpisodeApp = createEpisodeRoutes(zeroDb, { store });
    const zeroEntryApp = createGameEntryRoutes(zeroDb, { store });

    for (const [app, path, expectedStatus] of [
      [zeroEntryApp, "/api/game-entries/gilded-alibi", 200],
      [zeroEntryApp, `/api/game-entries/${GAME_UUID}/card`, 200],
      [zeroGamesApp, "/api/games/gilded-alibi", 200],
      [zeroGamesApp, "/api/games/gilded-alibi/transcript", 200],
      [zeroResultsApp, "/api/games/gilded-alibi/results", 409],
      [zeroResultsApp, "/api/games/gilded-alibi/postgame/media", 200],
      [zeroEpisodeApp, "/api/games/gilded-alibi/episode", 200],
    ] as const) {
      const res = await app.request(`http://localhost${path}`);
      expect(res.status).toBe(expectedStatus);
      expect(res.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(res.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    }
  });

  test("caches public waiting and cancelled entries and portraits in games/public-entries/* without touching games/completed/*, and purges on lifecycle/visibility/agent changes", async () => {
    await seedPublicHouseData();
    const waitingAgentId = "66666666-6666-4666-8666-666666666666";
    await db.insert(schema.agentProfiles).values({
      id: waitingAgentId,
      userId: "admin-1",
      name: "Lobby Envoy",
      personality: "diplomatic",
      personaKey: "diplomatic",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    await db.insert(schema.gamePlayers).values({
      id: "waiting-p1",
      gameId: WAITING_UUID,
      agentProfileId: waitingAgentId,
      userId: "admin-1",
      persona: JSON.stringify({ name: "Lobby Envoy", personality: "diplomatic" }),
      agentConfig: "{}",
      joinedAt: "2026-12-06T12:01:00.000Z",
    });

    const entryApp = createGameEntryRoutes(db, { store });
    const zeroEntryApp = createGameEntryRoutes(throwingDbProxy(), { store });

    // 1. Cache-miss reads for waiting game populate games/public-entries/* and NEVER games/completed/*.
    const missCard = await entryApp.request("http://localhost/api/game-entries/open-parlor/card");
    expect(missCard.status).toBe(200);
    expect(missCard.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(await missCard.json()).toMatchObject({
      id: WAITING_UUID,
      slug: "open-parlor",
      status: "waiting",
      cast: [{ id: "waiting-p1", name: "Lobby Envoy" }],
    });

    const missPortrait = await entryApp.request(
      "http://localhost/api/game-entries/open-parlor/card/portrait/waiting-p1?kind=cutout",
    );
    expect(missPortrait.status).toBe(404);
    expect(missPortrait.headers.get(PROJECTION_HEADER)).toBe("miss");

    expect(store.keys().filter((k) => k.startsWith("games/completed"))).toEqual([]);
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameEntry("open-parlor"))).not.toBeNull();
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameIdIndex(WAITING_UUID))).not.toBeNull();
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameCardPortraits("open-parlor"))).not.toBeNull();

    // 2. Subsequent reads (by slug and UUID) hit S3 with 0 DB queries!
    for (const [path, expectedStatus] of [
      ["/api/game-entries/open-parlor", 200],
      [`/api/game-entries/${WAITING_UUID}/card?view=metadata`, 200],
      ["/api/game-entries/open-parlor/card", 200],
      ["/api/game-entries/open-parlor/card/portrait/waiting-p1?kind=cutout", 404],
      [`/api/game-entries/${WAITING_UUID}/card/portrait/waiting-p1?kind=cutout`, 404],
    ] as const) {
      const res = await zeroEntryApp.request(`http://localhost${path}`);
      expect(res.status).toBe(expectedStatus);
      expect(res.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(res.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    }

    // 3. Seat join + game_changed refreshes the waiting entry with the new cast and purges stale portraits.
    await db.insert(schema.gamePlayers).values({
      id: "waiting-p2",
      gameId: WAITING_UUID,
      persona: JSON.stringify({ name: "Second Guest", personality: "bold" }),
      agentConfig: "{}",
      joinedAt: "2026-12-06T12:02:00.000Z",
    });
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_changed", gameId: WAITING_UUID, gameSlug: "open-parlor" },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameCardPortraits("open-parlor"))).toBeNull();
    const updatedCard = await zeroEntryApp.request("http://localhost/api/game-entries/open-parlor/card");
    expect(updatedCard.status).toBe(200);
    expect(updatedCard.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await updatedCard.json()).toMatchObject({
      cast: [
        { id: "waiting-p1", name: "Lobby Envoy" },
        { id: "waiting-p2", name: "Second Guest" },
      ],
    });

    // 4. Agent profile update purges the seated waiting game's public-entries cache.
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "agent_profile_updated", agentId: waitingAgentId },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameEntry("open-parlor"))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameIdIndex(WAITING_UUID))).toBeNull();

    // 5. Backfill warms public waiting/cancelled games under games/public-entries/*.
    await db
      .update(schema.games)
      .set({ status: "cancelled", endedAt: "2026-12-06T12:10:00.000Z" })
      .where(eq(schema.games.id, WAITING_UUID));
    const backfillSummary = await runBackfillPublicProjections(db, {
      sections: new Set(["games"]),
      store,
    });
    expect(backfillSummary.games.idlePublicExamined).toBe(1);
    expect(backfillSummary.games.idlePublicEntriesWritten).toBe(1);
    expect(backfillSummary.games.idlePublicCardPortraitMaps).toBe(1);

    const cancelledHit = await zeroEntryApp.request("http://localhost/api/game-entries/open-parlor/card");
    expect(cancelledHit.status).toBe(200);
    expect(cancelledHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await cancelledHit.json()).toMatchObject({ status: "cancelled" });

    // 6. Transitioning to in_progress purges games/public-entries/* completely.
    await db
      .update(schema.games)
      .set({ status: "in_progress", startedAt: "2026-12-06T12:15:00.000Z", endedAt: null })
      .where(eq(schema.games.id, WAITING_UUID));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_changed", gameId: WAITING_UUID, gameSlug: "open-parlor" },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameEntry("open-parlor"))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameIdIndex(WAITING_UUID))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameCardPortraits("open-parlor"))).toBeNull();

    // 7. Re-warm as waiting, then hide -> game_hidden purges games/public-entries/* completely.
    await db
      .update(schema.games)
      .set({ status: "waiting", startedAt: null })
      .where(eq(schema.games.id, WAITING_UUID));
    expect((await entryApp.request("http://localhost/api/game-entries/open-parlor/card")).status).toBe(200);
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameEntry("open-parlor"))).not.toBeNull();

    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-06T12:20:00.000Z" })
      .where(eq(schema.games.id, WAITING_UUID));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_hidden", gameId: WAITING_UUID, gameSlug: "open-parlor" },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameEntry("open-parlor"))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameIdIndex(WAITING_UUID))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameCardPortraits("open-parlor"))).toBeNull();
  });

  test("refreshes all episode-bearing completed views (detail, results, werewolf-lobby, episode) when episode copy changes while preserving immutable views", async () => {
    await seedPublicHouseData();
    const prevJwtSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "episode-refresh-test-secret";
    try {
      await seedRBAC(db);
      const [sysopRole] = await db
        .select({ id: schema.roles.id })
        .from(schema.roles)
        .where(eq(schema.roles.name, "sysop"));
      await db.insert(schema.userRoles).values({ userId: "admin-1", roleId: sysopRole!.id });
      await db.insert(schema.legalAcceptances).values({
        id: "77777777-7777-4777-8777-777777777778",
        userId: "admin-1",
        termsVersion: CURRENT_TERMS_VERSION,
        privacyVersion: CURRENT_PRIVACY_VERSION,
        deploymentSha: "0123456789abcdef0123456789abcdef01234567",
        source: "existing_account",
        acceptedAt: "2026-12-06T12:00:00.000Z",
      });
      const adminToken = await createSessionToken("admin-1", {
        roles: ["sysop"],
        permissions: ["manage_postgame_media", "manage_roles"],
      });

      // 1. Influence completed game: auto-warm everything, then PATCH episode copy.
      await db
        .insert(schema.gameEpisodePresentations)
        .values({
          gameId: GAME_UUID,
          title: "Old Influence Title",
          description: "Old Influence summary.",
          status: "ready",
          revision: 1,
        })
        .onConflictDoUpdate({
          target: schema.gameEpisodePresentations.gameId,
          set: {
            title: "Old Influence Title",
            description: "Old Influence summary.",
            status: "ready",
            revision: 1,
          },
        });
      await refreshPublicProjectionsForTransition(
        db,
        { kind: "game_completed", gameId: GAME_UUID, gameSlug: "gilded-alibi", seasonId: "season-1" },
        { store },
      );

      const transcriptKey = PROJECTION_KEYS.completedGameView("gilded-alibi", "transcript");
      const beforeTranscript = await store.get(transcriptKey);
      expect(beforeTranscript).not.toBeNull();

      const episodeApp = createEpisodeRoutes(db, { store });
      const patchRes = await episodeApp.request(`http://localhost/api/admin/games/${GAME_UUID}/episode`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          title: "Fresh Influence Title",
          description: "Fresh Influence summary.",
          locked: true,
          coverUrl: null,
          revision: 1,
          frameOrder: [],
        }),
      });
      expect(patchRes.status).toBe(200);

      // Zero-DB reads for episode, detail, and card entry immediately reflect the new title,
      // while transcript remains untouched in S3.
      const zeroDb = throwingDbProxy();
      const zeroEpisodeRes = await createEpisodeRoutes(zeroDb, { store }).request(
        "http://localhost/api/games/gilded-alibi/episode",
      );
      expect(zeroEpisodeRes.status).toBe(200);
      expect(zeroEpisodeRes.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(await zeroEpisodeRes.json()).toMatchObject({
        episode: { title: "Fresh Influence Title", description: "Fresh Influence summary." },
      });

      const zeroDetailRes = await createGameRoutes(zeroDb, { store }).request(
        "http://localhost/api/games/gilded-alibi",
      );
      expect(zeroDetailRes.status).toBe(200);
      expect(zeroDetailRes.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(await zeroDetailRes.json()).toMatchObject({
        episode: { title: "Fresh Influence Title", description: "Fresh Influence summary." },
      });

      expect((await store.get(transcriptKey))?.etag).toBe(beforeTranscript!.etag);

      // 2. Werewolf completed game: update episode copy and trigger episode-dependent targeted refresh ->
      //    werewolf-lobby, results, and episode all serve the new title while werewolf-watch-mystery stays untouched.
      const wolf = await createCompletedPublicWerewolfGame();
      await db
        .insert(schema.gameEpisodePresentations)
        .values({
          gameId: wolf.id,
          title: "Old Wolf Title",
          description: "Old Wolf summary.",
          status: "ready",
          revision: 1,
        })
        .onConflictDoUpdate({
          target: schema.gameEpisodePresentations.gameId,
          set: {
            title: "Old Wolf Title",
            description: "Old Wolf summary.",
            status: "ready",
            revision: 1,
          },
        });
      await refreshPublicProjectionsForTransition(
        db,
        { kind: "game_completed", gameId: wolf.id, gameSlug: wolf.slug },
        { store },
      );

      const watchKey = PROJECTION_KEYS.completedGameView(wolf.slug, "werewolf-watch-mystery");
      const beforeWatch = await store.get(watchKey);
      expect(beforeWatch).not.toBeNull();

      await db
        .update(schema.gameEpisodePresentations)
        .set({ title: "Fresh Wolf Title", description: "Fresh Wolf summary.", status: "ready", revision: 2 })
        .where(eq(schema.gameEpisodePresentations.gameId, wolf.id));
      await refreshPublicProjectionsForTransition(
        db,
        { kind: "game_changed", gameId: wolf.id, views: EPISODE_DEPENDENT_COMPLETED_GAME_VIEWS },
        { store },
      );

      const zeroLobbyRes = await createWerewolfRoutes(zeroDb, { store }).request(
        `http://localhost/api/werewolf/${wolf.slug}/lobby`,
      );
      expect(zeroLobbyRes.status).toBe(200);
      expect(zeroLobbyRes.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(await zeroLobbyRes.json()).toMatchObject({
        episode: { title: "Fresh Wolf Title", description: "Fresh Wolf summary." },
      });

      const zeroWolfResultsRes = await createGameResultsRoutes(zeroDb, { store }).request(
        `http://localhost/api/games/${wolf.slug}/results`,
      );
      expect(zeroWolfResultsRes.status).toBe(200);
      expect(zeroWolfResultsRes.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(await zeroWolfResultsRes.json()).toMatchObject({
        ok: true,
        game: { episode: { title: "Fresh Wolf Title", description: "Fresh Wolf summary." } },
      });

      expect((await store.get(watchKey))?.etag).toBe(beforeWatch!.etag);
    } finally {
      if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwtSecret;
    }
  });

  test("revalidates positive idle lobby portraits under the projection lock so stale artwork cannot overwrite a concurrent update", async () => {
    await seedPublicHouseData();
    const agentId = "88888888-8888-4888-8888-888888888888";
    await db.insert(schema.agentProfiles).values({
      id: agentId,
      userId: "admin-1",
      name: "Portrait Envoy",
      personality: "diplomatic",
      personaKey: "diplomatic",
      avatarUrl: "/avatars/personas/diplomatic.png",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    await db.insert(schema.gamePlayers).values({
      id: "idle-portrait-p1",
      gameId: WAITING_UUID,
      agentProfileId: agentId,
      userId: "admin-1",
      persona: JSON.stringify({
        name: "Portrait Envoy",
        personality: "diplomatic",
        personaKey: "diplomatic",
      }),
      agentConfig: "{}",
      joinedAt: "2026-12-06T12:01:00.000Z",
    });

    const [waitingGame] = await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, WAITING_UUID));

    // Pass a preloadedCast snapshot representing the pre-update avatar while the DB
    // already holds a newer avatarUrl (simulating a concurrent agent_profile_updated
    // between pre-lock rendering and lock acquisition).
    await db
      .update(schema.agentProfiles)
      .set({ avatarUrl: "/avatars/personas/strategic.png" })
      .where(eq(schema.agentProfiles.id, agentId));

    const warmed = await warmIdlePublicNonCompletedGameProjections(db, waitingGame!, {
      store,
      preloadedCast: [
        {
          id: "idle-portrait-p1",
          name: "Portrait Envoy",
          avatarUrl: "/avatars/personas/diplomatic.png",
          personaKey: "diplomatic",
        },
      ],
    });
    expect(warmed.entryWritten).toBe(true);
    // Stale positive portrait must NOT be written under the lock!
    expect(warmed.cardPortraitMapWritten).toBe(false);
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameCardPortraits("open-parlor"))).toBeNull();
  });

  test("revalidates Influence cutout artwork sources under lock in game-entries route so racing renders cannot cache stale idle cutouts", async () => {
    await seedPublicHouseData();
    const makeCutoutPng = async (rgb: { r: number; g: number; b: number }) =>
      sharp({
        create: { width: 100, height: 150, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
      })
        .composite([
          {
            input: await sharp({
              create: { width: 40, height: 80, channels: 4, background: { ...rgb, alpha: 1 } },
            })
              .png()
              .toBuffer(),
            top: 20,
            left: 30,
          },
        ])
        .png()
        .toBuffer();

    const opaquePng = await sharp({
      create: { width: 100, height: 150, channels: 4, background: { r: 210, g: 185, b: 150, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const cutoutV1Png = await makeCutoutPng({ r: 60, g: 120, b: 220 });
    const cutoutV2Png = await makeCutoutPng({ r: 40, g: 200, b: 90 });

    const [opaquePayload, v1Payload, v2Payload] = await Promise.all([
      storeImage(opaquePng),
      storeImage(cutoutV1Png),
      storeImage(cutoutV2Png),
    ]);

    await db.insert(schema.gamePlayers).values({
      id: "idle-cutout-p1",
      gameId: WAITING_UUID,
      userId: "admin-1",
      persona: JSON.stringify({
        name: "Cutout Duelist",
        personality: "strategic",
        personaKey: "strategic",
      }),
      agentConfig: "{}",
      joinedAt: "2026-12-06T12:01:00.000Z",
    });
    await db.insert(schema.visualArtifacts).values([
      { id: "idle-src-1", gameId: WAITING_UUID, contentHash: opaquePayload.sha256, image: opaquePayload, width: 100, height: 150 },
      { id: "idle-cutout-v1", gameId: WAITING_UUID, contentHash: v1Payload.sha256, image: v1Payload, width: 100, height: 150 },
      { id: "idle-cutout-v2", gameId: WAITING_UUID, contentHash: v2Payload.sha256, image: v2Payload, width: 100, height: 150 },
    ]);
    await db.insert(schema.visualGameAssets).values({
      gameId: WAITING_UUID,
      profiles: [],
      cast: [
        {
          id: "idle-cutout-p1",
          name: "Cutout Duelist",
          referenceArtifactId: "idle-src-1",
          performanceInstructions: "",
          headRectangle: { x: 0.3, y: 0.1, width: 0.3, height: 0.2 },
        },
      ],
    });
    await db.insert(schema.visualCharacterCutouts).values({
      sourceArtifactId: "idle-src-1",
      artifactId: "idle-cutout-v1",
    });

    const entryApp = createGameEntryRoutes(db, { store });
    const idlePortraitsKey = PROJECTION_KEYS.publicNonCompletedGameCardPortraits("open-parlor");

    // Hold the per-game projection lock while a cutout request renders v1 and blocks
    // waiting to persist it; commit a newer cutout artifact (matching saveReadyCharacterArt
    // + projection purge) inside the lock before releasing.
    let racingRequest!: Response | Promise<Response>;
    await withGameProjectionLock(db, WAITING_UUID, async (tx) => {
      racingRequest = entryApp.request(
        "http://localhost/api/game-entries/open-parlor/card/portrait/idle-cutout-p1?kind=cutout",
      );
      const deadline = Date.now() + 5_000;
      let blocked = false;
      while (Date.now() < deadline) {
        const waiting = await tx.execute(
          sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) LIMIT 1`,
        );
        if (waiting.length > 0) {
          blocked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true);

      await tx
        .update(schema.visualCharacterCutouts)
        .set({ artifactId: "idle-cutout-v2" })
        .where(eq(schema.visualCharacterCutouts.sourceArtifactId, "idle-src-1"));
      await store.delete(idlePortraitsKey);
    });

    const racedRes = await racingRequest;
    expect(racedRes.status).toBe(200);
    const v1RenderedBytes = Buffer.from(await racedRes.arrayBuffer());
    // The stale v1 PNG must NOT have been cached after v2 committed under lock.
    expect(await store.get(idlePortraitsKey)).toBeNull();

    // Subsequent request renders and caches v2, then serves v2 from S3 with zero DB queries.
    const freshRes = await entryApp.request(
      "http://localhost/api/game-entries/open-parlor/card/portrait/idle-cutout-p1?kind=cutout",
    );
    expect(freshRes.status).toBe(200);
    const v2RenderedBytes = Buffer.from(await freshRes.arrayBuffer());
    expect(Buffer.compare(v2RenderedBytes, v1RenderedBytes)).not.toBe(0);

    const zeroEntryApp = createGameEntryRoutes(throwingDbProxy(), { store });
    const cachedHit = await zeroEntryApp.request(
      "http://localhost/api/game-entries/open-parlor/card/portrait/idle-cutout-p1?kind=cutout",
    );
    expect(cachedHit.status).toBe(200);
    expect(cachedHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(cachedHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(Buffer.compare(Buffer.from(await cachedHit.arrayBuffer()), v2RenderedBytes)).toBe(0);
  });

  test("serves idle public Werewolf /lobby and Influence /api/games/:id from games/public-entries/* with zero DB queries and invalidates on mutations", async () => {
    await seedPublicHouseData();
    const wwLobbyId = "99999999-9999-4999-8999-999999999991";
    const wwAgentId = "99999999-9999-4999-8999-999999999992";
    const infAgentId = "99999999-9999-4999-8999-999999999993";
    await db.insert(schema.agentProfiles).values([
      {
        id: wwAgentId,
        userId: "admin-1",
        name: "Moonlit Scout",
        personality: "strategic",
        personaKey: "strategic",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: infAgentId,
        userId: "admin-1",
        name: "Parlor Envoy",
        personality: "diplomatic",
        personaKey: "diplomatic",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ]);
    await db.insert(schema.games).values({
      id: wwLobbyId,
      slug: "mad-jade-crane",
      gameKind: "werewolf",
      config: JSON.stringify({
        visibility: "public",
        preset: "one_wolf",
        rulesVersion: 14,
        providerManifest: [{ catalogId: DEFAULT_MODEL_CATALOG_ID }],
      }),
      status: "waiting",
      trackType: "custom",
      minPlayers: 6,
      maxPlayers: 6,
      createdAt: "2026-12-06T12:00:00.000Z",
    });
    await db.insert(schema.werewolfLobbySeats).values({
      id: "ww-seat-1",
      gameId: wwLobbyId,
      agentProfileId: wwAgentId,
      joinedAt: "2026-12-06T12:01:00.000Z",
    });
    await db.insert(schema.gamePlayers).values({
      id: "inf-waiting-p1",
      gameId: WAITING_UUID,
      agentProfileId: infAgentId,
      userId: "admin-1",
      persona: JSON.stringify({ name: "Parlor Envoy", personality: "diplomatic" }),
      agentConfig: "{}",
      joinedAt: "2026-12-06T12:01:00.000Z",
    });

    const wwApp = createWerewolfRoutes(db, { store });
    const zeroWwApp = createWerewolfRoutes(throwingDbProxy(), { store });
    const gamesApp = createGameRoutes(db, { store });
    const zeroGamesApp = createGameRoutes(throwingDbProxy(), { store });

    // 1. Lazy miss -> hit for waiting Werewolf lobby by slug and UUID, never touching games/completed/*.
    const wwMiss = await wwApp.request("http://localhost/api/werewolf/mad-jade-crane/lobby");
    expect(wwMiss.status).toBe(200);
    expect(wwMiss.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(await wwMiss.json()).toMatchObject({
      id: wwLobbyId,
      slug: "mad-jade-crane",
      status: "waiting",
      players: [{ id: "ww-seat-1", name: "Moonlit Scout" }],
    });
    expect(store.keys().filter((k) => k.startsWith("games/completed"))).toEqual([]);
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameView("mad-jade-crane", "werewolf-lobby"))).not.toBeNull();

    for (const locator of ["mad-jade-crane", wwLobbyId]) {
      const hit = await zeroWwApp.request(`http://localhost/api/werewolf/${locator}/lobby`);
      expect(hit.status).toBe(200);
      expect(hit.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(hit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      expect(await hit.json()).toMatchObject({
        slug: "mad-jade-crane",
        status: "waiting",
        players: [{ id: "ww-seat-1", name: "Moonlit Scout" }],
      });
    }

    // 2. Lazy miss -> hit for waiting Influence /api/games/:id by slug and UUID.
    const infMiss = await gamesApp.request("http://localhost/api/games/open-parlor");
    expect(infMiss.status).toBe(200);
    expect(infMiss.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(await infMiss.json()).toMatchObject({
      id: WAITING_UUID,
      slug: "open-parlor",
      status: "waiting",
      players: [{ id: "inf-waiting-p1", name: "Parlor Envoy" }],
    });
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameView("open-parlor", "detail"))).not.toBeNull();

    for (const locator of ["open-parlor", WAITING_UUID]) {
      const hit = await zeroGamesApp.request(`http://localhost/api/games/${locator}`);
      expect(hit.status).toBe(200);
      expect(hit.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(hit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      expect(await hit.json()).toMatchObject({
        slug: "open-parlor",
        status: "waiting",
        players: [{ id: "inf-waiting-p1", name: "Parlor Envoy" }],
      });
    }

    // 3. Slug-based game_changed (matching /api/werewolf/:slug/join) resolves UUID lock, purges, and re-warms immediately.
    await db.insert(schema.werewolfLobbySeats).values({
      id: "ww-seat-2",
      gameId: wwLobbyId,
      houseCharacter: {
        name: "House Watchman",
        personality: "cautious",
        personaKey: "cautious",
        strategy: "Careful observer",
        backstory: "Guarding the village",
        avatarUrl: null,
      },
      joinedAt: "2026-12-06T12:02:00.000Z",
    });
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_changed", gameId: "mad-jade-crane" },
      { store },
    );
    const wwUpdatedHit = await zeroWwApp.request("http://localhost/api/werewolf/mad-jade-crane/lobby");
    expect(wwUpdatedHit.status).toBe(200);
    expect(wwUpdatedHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await wwUpdatedHit.json()).toMatchObject({
      players: [
        { id: "ww-seat-1", name: "Moonlit Scout" },
        { id: "ww-seat-2", name: "House Watchman" },
      ],
    });

    // Idle Werewolf entry also short-circuits GET /api/games/:slug -> 409 with zero DB hits.
    const ww409 = await zeroGamesApp.request("http://localhost/api/games/mad-jade-crane");
    expect(ww409.status).toBe(409);
    expect(ww409.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(ww409.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // 4. Agent profile update purges seated idle views (both werewolf-lobby and detail).
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "agent_profile_updated", agentId: wwAgentId },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameView("mad-jade-crane", "werewolf-lobby"))).toBeNull();

    // 5. Backfill warms idle public entries AND page views (`idlePublicViewsWritten`).
    const backfill = await runBackfillPublicProjections(db, {
      sections: new Set(["games"]),
      store,
    });
    expect(backfill.games.idlePublicExamined).toBe(2);
    expect(backfill.games.idlePublicEntriesWritten).toBe(2);
    expect(backfill.games.idlePublicViewsWritten).toBe(2);
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameView("mad-jade-crane", "werewolf-lobby"))).not.toBeNull();
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameView("open-parlor", "detail"))).not.toBeNull();

    // 6. season_changed purges idle public detail for waiting games in that season.
    await db
      .update(schema.games)
      .set({ seasonId: "season-1" })
      .where(eq(schema.games.id, WAITING_UUID));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "season_changed", seasonId: "season-1" },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameView("open-parlor", "detail"))).toBeNull();

    // 7. Transitioning to in_progress purges idle werewolf-lobby completely.
    await db
      .update(schema.games)
      .set({ status: "in_progress", startedAt: "2026-12-06T12:15:00.000Z" })
      .where(eq(schema.games.id, wwLobbyId));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_changed", gameId: wwLobbyId },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.publicNonCompletedGameView("mad-jade-crane", "werewolf-lobby"))).toBeNull();
  });

  test("serializes idle detail caching under the projection lock so concurrent start cannot leave stale waiting cache", async () => {
    await seedPublicHouseData();
    const gamesApp = createGameRoutes(db, { store });
    const detailKey = PROJECTION_KEYS.publicNonCompletedGameView("open-parlor", "detail");

    let racingRequest!: Response | Promise<Response>;
    await withGameProjectionLock(db, WAITING_UUID, async (tx) => {
      racingRequest = gamesApp.request("http://localhost/api/games/open-parlor");
      const deadline = Date.now() + 5_000;
      let blocked = false;
      while (Date.now() < deadline) {
        const waiting = await tx.execute(
          sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) LIMIT 1`,
        );
        if (waiting.length > 0) {
          blocked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true);

      await tx
        .update(schema.games)
        .set({ status: "in_progress", startedAt: "2026-12-06T12:15:00.000Z" })
        .where(eq(schema.games.id, WAITING_UUID));
      await store.delete(detailKey);
    });

    const res = await racingRequest;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ slug: "open-parlor", status: "in_progress" });
    expect(await store.get(detailKey)).toBeNull();
  });

  test("re-warms completed game views when game_changed specifies rewarmCompleted (postgame audio completion)", async () => {
    await seedPublicHouseData();
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_changed", gameId: GAME_UUID, rewarmCompleted: true },
      { store },
    );

    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "media"))).not.toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "episode"))).not.toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "detail"))).not.toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "cuts-default"))).not.toBeNull();

    const zeroDb = throwingDbProxy();
    const detailHit = await createGameRoutes(zeroDb, { store }).request(
      "http://localhost/api/games/gilded-alibi",
    );
    expect(detailHit.status).toBe(200);
    expect(detailHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(detailHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const episodeHit = await createEpisodeRoutes(zeroDb, { store }).request(
      "http://localhost/api/games/gilded-alibi/episode",
    );
    expect(episodeHit.status).toBe(200);
    expect(episodeHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(episodeHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // Verify SQS retry serialization + parsing preserves rewarmCompleted=true end-to-end.
    const prevQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-test";
    const sentBodies: string[] = [];
    setCloudJobTransportForTests({
      async send(message) {
        sentBodies.push(message.body);
        return { messageId: `msg-${sentBodies.length}` };
      },
    });
    const failingStore: PublicProjectionStore = {
      ...store,
      async put() {
        throw new Error("simulated S3 outage");
      },
    };
    setPublicProjectionStoreForTests(failingStore);
    try {
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId: GAME_UUID,
        rewarmCompleted: true,
      });
      await flushPendingCloudDispatches();
    } finally {
      if (prevQueueUrl === undefined) {
        delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      } else {
        process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
      }
      setCloudJobTransportForTests(null);
      setPublicProjectionStoreForTests(store);
    }

    const retryEnvelope = sentBodies
      .map((body) => parseAsyncJobEnvelope(body))
      .find((env) => env?.kind === "public_projection_refresh");
    expect(retryEnvelope).toBeDefined();
    expect(retryEnvelope?.payload).toMatchObject({
      transitionKind: "game_changed",
      gameId: GAME_UUID,
      rewarmCompleted: true,
    });
    // Failure fallback purged stale completed views; replaying the SQS retry re-warms them.
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "detail"))).toBeNull();
    const retryOutcome = await executeAsyncJob(db, retryEnvelope!);
    expect(retryOutcome.kind).toBe("public_projection_refresh");
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "detail"))).not.toBeNull();
    expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "episode"))).not.toBeNull();
  });

  test("warms the full opening-cast card-portraits map on first miss so all 4 players (cutout + portrait) hit S3 with 0 DB queries, and preserves card-portraits on player_profile_updated", async () => {
    await seedPublicHouseData();
    const agentId = "aaaa1111-1111-4111-8111-111111111111";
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
      .set({
        agentProfileId: agentId,
        userId: "admin-1",
        persona: JSON.stringify({
          name: "Mira Vance",
          avatarUrl: "/avatars/personas/observer.png",
          personaKey: "observer",
        }),
      })
      .where(eq(schema.gamePlayers.id, "player-1"));
    await db.insert(schema.gamePlayers).values([
      {
        id: "player-2",
        gameId: GAME_UUID,
        agentConfig: "{}",
        persona: JSON.stringify({
          name: "Dorian Slate",
          avatarUrl: "/avatars/personas/observer.png",
          personaKey: "observer",
        }),
        joinedAt: "2026-12-01T00:01:00.000Z",
      },
      {
        id: "player-3",
        gameId: GAME_UUID,
        agentConfig: "{}",
        persona: JSON.stringify({ name: "Sable Reed", personaKey: "strategic" }),
        joinedAt: "2026-12-01T00:02:00.000Z",
      },
      {
        id: "player-4",
        gameId: GAME_UUID,
        agentConfig: "{}",
        persona: JSON.stringify({ name: "Kestrel Vale", personaKey: "loyalist" }),
        joinedAt: "2026-12-01T00:03:00.000Z",
      },
    ]);

    let wakes = 0;
    const wakeOpts = {
      store,
      ensureDatabaseReady: async () => {
        wakes += 1;
        return "woken" as const;
      },
    };
    const entryApp = createGameEntryRoutes(db, wakeOpts);

    // Single cold miss on player-1 cutout wakes DB once, returns immediately, and
    // warms all remaining opening-cast slots in a bounded background task.
    const first = await entryApp.request(
      "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-1?kind=cutout",
    );
    expect(first.status).toBe(404);
    expect(first.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(wakes).toBe(1);
    await flushPendingCardPortraitWarms();

    // Every remaining player + kind hits S3 with 0 DB queries and 0 wakes.
    const zeroEntryApp = createGameEntryRoutes(throwingDbProxy(), wakeOpts);
    for (const [playerId, kind, expectedStatus] of [
      ["player-1", "cutout", 404],
      ["player-1", "portrait", 200],
      ["player-2", "cutout", 404],
      ["player-2", "portrait", 200],
      ["player-3", "cutout", 404],
      ["player-3", "portrait", 404],
      ["player-4", "cutout", 404],
      ["player-4", "portrait", 404],
    ] as const) {
      const url = `http://localhost/api/game-entries/gilded-alibi/card/portrait/${playerId}${kind === "cutout" ? "?kind=cutout" : ""}`;
      const res = await zeroEntryApp.request(url);
      expect(res.status).toBe(expectedStatus);
      expect(res.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(res.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      if (expectedStatus === 200) {
        expect(res.headers.get("Content-Type")).toBe("image/png");
        expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(100);
      }
    }
    expect(wakes).toBe(1);

    // Owner display-name edit (player_profile_updated) must NOT purge card-portraits.
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "player_profile_updated", userId: "admin-1" },
      { store },
    );
    expect(
      await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits")),
    ).not.toBeNull();
    const afterOwnerRename = await zeroEntryApp.request(
      "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-1",
    );
    expect(afterOwnerRename.status).toBe(200);
    expect(afterOwnerRename.headers.get(PROJECTION_HEADER)).toBe("hit");

    // Agent profile edit (agent_profile_updated) still purges card-portraits.
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "agent_profile_updated", agentId },
      { store },
    );
    expect(
      await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits")),
    ).toBeNull();

    // Idle public waiting lobby also warms all opening-cast slots on first miss.
    await db.insert(schema.gamePlayers).values([
      {
        id: "wait-p1",
        gameId: WAITING_UUID,
        agentConfig: "{}",
        persona: JSON.stringify({
          name: "Wait One",
          avatarUrl: "/avatars/personas/observer.png",
          personaKey: "observer",
        }),
        joinedAt: "2026-12-02T00:00:00.000Z",
      },
      {
        id: "wait-p2",
        gameId: WAITING_UUID,
        agentConfig: "{}",
        persona: JSON.stringify({ name: "Wait Two", personaKey: "strategic" }),
        joinedAt: "2026-12-02T00:01:00.000Z",
      },
    ]);
    const idleFirst = await entryApp.request(
      "http://localhost/api/game-entries/open-parlor/card/portrait/wait-p1?kind=cutout",
    );
    expect(idleFirst.status).toBe(404);
    expect(wakes).toBe(2);
    await flushPendingCardPortraitWarms();

    const idlePortraitHit = await zeroEntryApp.request(
      "http://localhost/api/game-entries/open-parlor/card/portrait/wait-p1",
    );
    expect(idlePortraitHit.status).toBe(200);
    expect(idlePortraitHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(idlePortraitHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const idleSiblingHit = await zeroEntryApp.request(
      "http://localhost/api/game-entries/open-parlor/card/portrait/wait-p2?kind=cutout",
    );
    expect(idleSiblingHit.status).toBe(404);
    expect(idleSiblingHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(wakes).toBe(2);

    // F-010: A stalled unused sibling remote avatar must NEVER delay returning an already-rendered
    // requested portrait, abortable sibling warming aborts stalled fetches without pinning false
    // 404s, and background warming respects the shared artwork admission capacity bound.
    const prevLinodeEndpoint = process.env.LINODE_OBJ_ENDPOINT;
    const prevLinodeBucket = process.env.LINODE_OBJ_BUCKET;
    const prevFetch = globalThis.fetch;
    process.env.LINODE_OBJ_ENDPOINT = "https://objects.thehouse.test";
    process.env.LINODE_OBJ_BUCKET = "house-media";
    const stalledAvatarUrl = "https://house-media.objects.thehouse.test/pfp/stalled-sibling-avatar.png";
    let stalledFetchAborted = false;
    const stalledFetchGate = { release: () => {} };
    const stalledFetchStarted = new Promise<void>((resolveStarted) => {
      globalThis.fetch = (async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === stalledAvatarUrl) {
          resolveStarted();
          return new Promise<Response>((resolve, reject) => {
            const onAbort = () => {
              stalledFetchAborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            };
            if (init?.signal?.aborted) {
              onAbort();
              return;
            }
            init?.signal?.addEventListener("abort", onAbort, { once: true });
            stalledFetchGate.release = () => {
              init?.signal?.removeEventListener("abort", onAbort);
              resolve(new Response(new Uint8Array(0), { status: 500 }));
            };
          });
        }
        return prevFetch(input, init);
      }) as typeof fetch;
    });
    try {
      await store.delete(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));
      await db
        .update(schema.gamePlayers)
        .set({
          persona: JSON.stringify({
            name: "Stalled Sibling",
            personality: "strategic",
            personaKey: "strategic",
            avatarUrl: stalledAvatarUrl,
          }),
        })
        .where(and(eq(schema.gamePlayers.gameId, GAME_UUID), eq(schema.gamePlayers.id, "player-2")));

      // Request player-1 portrait while player-2's remote avatar fetch hangs indefinitely:
      // the HTTP response must return immediately without waiting on player-2.
      const startedAt = Date.now();
      const fastPortraitRes = await entryApp.request(
        "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-1",
      );
      const elapsedMs = Date.now() - startedAt;
      expect(fastPortraitRes.status).toBe(200);
      expect(fastPortraitRes.headers.get("Content-Type")).toBe("image/png");
      expect(elapsedMs).toBeLessThan(2_000);
      // Release the background warm's stalled fetch so flush finishes fast in tests.
      await stalledFetchStarted;
      stalledFetchGate.release();
      await flushPendingCardPortraitWarms();

      // Verify warmOpeningCastCardPortraits aborts a stalled remote fetch via budgetMs/perSlotTimeoutMs
      // and leaves the timed-out slot uncached (never pinning a false null).
      await store.delete(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));
      stalledFetchAborted = false;
      const [gildedRow] = await db.select().from(schema.games).where(eq(schema.games.id, GAME_UUID)).limit(1);
      const budgetStart = Date.now();
      await warmOpeningCastCardPortraits(
        db,
        gildedRow!,
        [
          { id: "player-1", name: "Mira Vance", avatarUrl: "/avatars/personas/honest.png", personaKey: "honest" },
          { id: "player-2", name: "Stalled Sibling", avatarUrl: stalledAvatarUrl, personaKey: "strategic" },
        ],
        { store, budgetMs: 400, perSlotTimeoutMs: 50 },
      );
      expect(Date.now() - budgetStart).toBeLessThan(1_500);
      expect(stalledFetchAborted).toBe(true);
      const rawAfterBudget = await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));
      expect(rawAfterBudget).not.toBeNull();
      const mapAfterBudget = (JSON.parse(rawAfterBudget!.body) as { payload: Record<string, unknown> }).payload;
      expect(Object.hasOwn(mapAfterBudget, "portrait:player-2")).toBe(false);

      // F-014 (a): An opaque remote full-body image returning null on the first render followed
      // by a stalled remote fetch during the under-lock negative recheck must abort promptly
      // within the warming budget and never pin an unverifiable negative entry.
      const opaquePng = await sharp({
        create: { width: 16, height: 16, channels: 3, background: { r: 100, g: 120, b: 140 } },
      }).png().toBuffer();
      const opaqueBodyHash = "b".repeat(64);
      const opaqueThenStallUrl = `https://house-media.objects.thehouse.test/characters/${opaqueBodyHash}.png`;
      const stalledWolfUrl = "https://house-media.objects.thehouse.test/pfp/stalled-werewolf-portrait.png";
      let opaqueFetchCount = 0;
      let recheckAborted = false;
      let wolfFetchAborted = false;
      globalThis.fetch = (async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === opaqueThenStallUrl) {
          opaqueFetchCount += 1;
          if (opaqueFetchCount === 1) {
            return new Response(new Uint8Array(opaquePng), {
              status: 200,
              headers: { "Content-Type": "image/png" },
            });
          }
          return new Promise<Response>((_resolve, reject) => {
            const onAbort = () => {
              recheckAborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            };
            if (init?.signal?.aborted) {
              onAbort();
              return;
            }
            init?.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        if (url === stalledWolfUrl) {
          return new Promise<Response>((_resolve, reject) => {
            const onAbort = () => {
              wolfFetchAborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            };
            if (init?.signal?.aborted) {
              onAbort();
              return;
            }
            init?.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        return prevFetch(input, init);
      }) as typeof fetch;

      await store.delete(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));
      await db
        .update(schema.gamePlayers)
        .set({
          persona: JSON.stringify({
            name: "Opaque Recheck",
            personality: "strategic",
            personaKey: "strategic",
            fullBodyReferenceUrl: opaqueThenStallUrl,
            headPosition: {
              sourceUrl: opaqueThenStallUrl,
              sourceHash: opaqueBodyHash,
              rect: { x: 0.3, y: 0.1, width: 0.3, height: 0.25 },
              confirmation: { source: "manual", at: "2026-12-01T00:00:00.000Z" },
            },
          }),
        })
        .where(and(eq(schema.gamePlayers.gameId, GAME_UUID), eq(schema.gamePlayers.id, "player-2")));
      const recheckStart = Date.now();
      await warmOpeningCastCardPortraits(
        db,
        gildedRow!,
        [
          { id: "player-2", name: "Opaque Recheck", avatarUrl: null, personaKey: "strategic" },
        ],
        { store, skipKeys: new Set(["portrait:player-2"]), budgetMs: 800, perSlotTimeoutMs: 120 },
      );
      expect(Date.now() - recheckStart).toBeLessThan(1_500);
      expect(opaqueFetchCount).toBe(2);
      expect(recheckAborted).toBe(true);
      const rawAfterRecheck = await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));
      const mapAfterRecheck = rawAfterRecheck
        ? (JSON.parse(rawAfterRecheck.body) as { payload: Record<string, unknown> }).payload
        : {};
      expect(Object.hasOwn(mapAfterRecheck, "cutout:player-2")).toBe(false);

      // F-014 (b): Werewolf derivative portrait reads propagate the warming abort signal to readVisualProfileImage.
      const wolfGame = await createCompletedPublicWerewolfGame();
      const [wolfStartRow] = await db
        .select()
        .from(schema.werewolfEvents)
        .where(and(eq(schema.werewolfEvents.gameId, wolfGame.id), eq(schema.werewolfEvents.sequence, 1)));
      const wolfStartEvent = wolfStartRow!.event;
      if (wolfStartEvent.type !== "werewolf.started") throw new Error("Expected werewolf.started");
      const wolfTargetPlayer = wolfStartEvent.payload.players[0]!;
      const wolfPortraitStored = await storeImage(opaquePng);
      const wolfAvatarSourceUrl = `https://house-media.objects.thehouse.test/pfp/${wolfPortraitStored.sha256}.png`;
      const wolfRevisionId = "bbbb2222-2222-4222-8222-222222222222";
      await db.insert(schema.agentContentAssets).values({
        hash: wolfPortraitStored.sha256,
        bytes: wolfPortraitStored,
        transparentUrl: stalledWolfUrl,
        isPublic: true,
      });
      await db.insert(schema.agentContentRevisions).values({
        id: wolfRevisionId,
        agentProfileId: agentId,
        userId: "admin-1",
        fingerprint: "c".repeat(64),
        snapshot: await storeJson({
          avatarUrl: wolfAvatarSourceUrl,
          assets: { [wolfAvatarSourceUrl]: wolfPortraitStored.sha256 },
        }),
        createdAt: "2026-12-01T00:00:00.000Z",
      });
      await db
        .update(schema.werewolfEvents)
        .set({
          event: {
            ...wolfStartEvent,
            payload: {
              ...wolfStartEvent.payload,
              players: wolfStartEvent.payload.players.map((p, idx) =>
                idx === 0
                  ? {
                      ...p,
                      agentProfileId: agentId,
                      contentRevisionId: wolfRevisionId,
                      personaKey: undefined,
                      avatarUrl: wolfAvatarSourceUrl,
                      fullBodyReferenceUrl: undefined,
                    }
                  : p,
              ),
            },
          },
        })
        .where(and(eq(schema.werewolfEvents.gameId, wolfGame.id), eq(schema.werewolfEvents.sequence, 1)));
      const [wolfRow] = await db.select().from(schema.games).where(eq(schema.games.id, wolfGame.id)).limit(1);
      await store.delete(PROJECTION_KEYS.completedGameView(wolfRow!.slug, "card-portraits"));
      const wolfWarmStart = Date.now();
      await warmOpeningCastCardPortraits(
        db,
        wolfRow!,
        [{ id: wolfTargetPlayer.id, name: wolfTargetPlayer.name, avatarUrl: wolfAvatarSourceUrl, personaKey: null }],
        { store, skipKeys: new Set([`cutout:${wolfTargetPlayer.id}`]), budgetMs: 400, perSlotTimeoutMs: 50 },
      );
      expect(Date.now() - wolfWarmStart).toBeLessThan(1_500);
      expect(wolfFetchAborted).toBe(true);
      const rawAfterWolf = await store.get(PROJECTION_KEYS.completedGameView(wolfRow!.slug, "card-portraits"));
      const mapAfterWolf = rawAfterWolf
        ? (JSON.parse(rawAfterWolf.body) as { payload: Record<string, unknown> }).payload
        : {};
      expect(Object.hasOwn(mapAfterWolf, `portrait:${wolfTargetPlayer.id}`)).toBe(false);

      // F-014 (c): Stored-payload reads (frozen Werewolf agentContentAssets bytes AND under-lock
      // readyPublicCutout rechecks) propagate the warming abort signal into PayloadObjectStore.get
      // and release locks/permits promptly without pinning false negatives.
      await db
        .update(schema.agentContentAssets)
        .set({ transparentUrl: null })
        .where(eq(schema.agentContentAssets.hash, wolfPortraitStored.sha256));
      await store.delete(PROJECTION_KEYS.completedGameView(wolfRow!.slug, "card-portraits"));

      const storedCutoutSource = await storeImage(
        await sharp({
          create: { width: 20, height: 20, channels: 3, background: { r: 80, g: 90, b: 100 } },
        }).png().toBuffer(),
      );
      const storedOpaqueCutoutImg = await storeImage(
        await sharp({
          create: { width: 20, height: 20, channels: 3, background: { r: 10, g: 20, b: 30 } },
        }).png().toBuffer(),
      );
      const storedCutoutUrl = `https://house-media.objects.thehouse.test/characters/${storedCutoutSource.sha256}.png`;
      await db.insert(schema.characterCutouts).values({
        id: "cutout-stored-recheck-1",
        privateSource: false,
        sourceHash: storedCutoutSource.sha256,
        recipe: "v1",
        source: storedCutoutSource,
        image: storedOpaqueCutoutImg,
        width: 20,
        height: 20,
        status: "ready",
      });
      await db
        .update(schema.gamePlayers)
        .set({
          persona: JSON.stringify({
            name: "Stored Cutout Recheck",
            personality: "strategic",
            personaKey: "strategic",
            fullBodyReferenceUrl: storedCutoutUrl,
            headPosition: {
              sourceUrl: storedCutoutUrl,
              sourceHash: storedCutoutSource.sha256,
              rect: { x: 0.3, y: 0.1, width: 0.3, height: 0.25 },
              confirmation: { source: "manual", at: "2026-12-01T00:00:00.000Z" },
            },
          }),
        })
        .where(and(eq(schema.gamePlayers.gameId, GAME_UUID), eq(schema.gamePlayers.id, "player-2")));
      await store.delete(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));

      let wolfPayloadAborted = false;
      let cutoutPayloadReads = 0;
      let cutoutRecheckPayloadAborted = false;
      const stallingPayloadStore: PayloadObjectStore = {
        putIfAbsent: (key, bytes, contentType) => testPayloadStore.putIfAbsent(key, bytes, contentType),
        async get(key, signal) {
          if (key === wolfPortraitStored.key) {
            return new Promise<Uint8Array>((_resolve, reject) => {
              const onAbort = () => {
                wolfPayloadAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          if (key === storedOpaqueCutoutImg.key) {
            cutoutPayloadReads += 1;
            if (cutoutPayloadReads === 1) {
              return testPayloadStore.get(key);
            }
            return new Promise<Uint8Array>((_resolve, reject) => {
              const onAbort = () => {
                cutoutRecheckPayloadAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          return testPayloadStore.get(key);
        },
      };
      setPayloadObjectStoreForTests(stallingPayloadStore);
      try {
        const wolfPayloadStart = Date.now();
        await warmOpeningCastCardPortraits(
          db,
          wolfRow!,
          [{ id: wolfTargetPlayer.id, name: wolfTargetPlayer.name, avatarUrl: wolfAvatarSourceUrl, personaKey: null }],
          { store, skipKeys: new Set([`cutout:${wolfTargetPlayer.id}`]), budgetMs: 600, perSlotTimeoutMs: 80 },
        );
        expect(Date.now() - wolfPayloadStart).toBeLessThan(1_500);
        expect(wolfPayloadAborted).toBe(true);
        const rawWolfPayload = await store.get(PROJECTION_KEYS.completedGameView(wolfRow!.slug, "card-portraits"));
        const mapWolfPayload = rawWolfPayload
          ? (JSON.parse(rawWolfPayload.body) as { payload: Record<string, unknown> }).payload
          : {};
        expect(Object.hasOwn(mapWolfPayload, `portrait:${wolfTargetPlayer.id}`)).toBe(false);

        const cutoutPayloadStart = Date.now();
        await warmOpeningCastCardPortraits(
          db,
          gildedRow!,
          [{ id: "player-2", name: "Stored Cutout Recheck", avatarUrl: null, personaKey: "strategic" }],
          { store, skipKeys: new Set(["portrait:player-2"]), budgetMs: 800, perSlotTimeoutMs: 120 },
        );
        expect(Date.now() - cutoutPayloadStart).toBeLessThan(1_500);
        expect(cutoutPayloadReads).toBe(2);
        expect(cutoutRecheckPayloadAborted).toBe(true);
        const rawCutoutPayload = await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));
        const mapCutoutPayload = rawCutoutPayload
          ? (JSON.parse(rawCutoutPayload.body) as { payload: Record<string, unknown> }).payload
          : {};
        expect(Object.hasOwn(mapCutoutPayload, "cutout:player-2")).toBe(false);

        // F-014 (d): Stalled frozen metadata reads (agentContentRevisions.snapshot during
        // under-lock signature recheck AND championshipEntries.build during Werewolf warming)
        // honor the warming deadline and release locks/permits without pinning false negatives.
        const revSnapshotStored = await storeJson({
          avatarUrl: wolfAvatarSourceUrl,
          assets: { [wolfAvatarSourceUrl]: wolfPortraitStored.sha256 },
        });
        const lockRecheckRevId = "cccc3333-3333-4333-8333-333333333333";
        await db.insert(schema.agentContentRevisions).values({
          id: lockRecheckRevId,
          agentProfileId: agentId,
          userId: "admin-1",
          fingerprint: "d".repeat(64),
          snapshot: revSnapshotStored,
          createdAt: "2026-12-01T00:00:00.000Z",
        });
        await db
          .update(schema.gamePlayers)
          .set({
            agentProfileId: agentId,
            persona: JSON.stringify({
              name: "Revision Lock Recheck",
              personality: "strategic",
              personaKey: "strategic",
              contentRevisionId: lockRecheckRevId,
              fullBodyReferenceUrl: storedCutoutUrl,
              headPosition: {
                sourceUrl: storedCutoutUrl,
                sourceHash: storedCutoutSource.sha256,
                rect: { x: 0.3, y: 0.1, width: 0.3, height: 0.25 },
                confirmation: { source: "manual", at: "2026-12-01T00:00:00.000Z" },
              },
            }),
          })
          .where(and(eq(schema.gamePlayers.gameId, GAME_UUID), eq(schema.gamePlayers.id, "player-2")));
        await store.delete(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));

        let revSnapshotReads = 0;
        let revSnapshotLockRecheckAborted = false;
        const champBuildPayload = await storeJson({
          version: 1,
          competitionRevisionId: "entry-stall-1",
          agentId,
          ownerId: "admin-1",
          character: { name: "Champ Wolf", avatarUrl: null, fullBodyReferenceUrl: null, personaKey: "" },
        });
        let champBuildAborted = false;
        const stalledMetadataStore: PayloadObjectStore = {
          putIfAbsent: (key, bytes, contentType) => testPayloadStore.putIfAbsent(key, bytes, contentType),
          async get(key, signal) {
            if (key === revSnapshotStored.key) {
              revSnapshotReads += 1;
              // Reads 1 (pre-render signature) and 2 (render) succeed; read 3 (under-lock signature recheck) stalls.
              if (revSnapshotReads <= 2) {
                return testPayloadStore.get(key);
              }
              return new Promise<Uint8Array>((_resolve, reject) => {
                const onAbort = () => {
                  revSnapshotLockRecheckAborted = true;
                  reject(new DOMException("Aborted", "AbortError"));
                };
                if (signal?.aborted) {
                  onAbort();
                  return;
                }
                signal?.addEventListener("abort", onAbort, { once: true });
              });
            }
            if (key === champBuildPayload.key) {
              return new Promise<Uint8Array>((_resolve, reject) => {
                const onAbort = () => {
                  champBuildAborted = true;
                  reject(new DOMException("Aborted", "AbortError"));
                };
                if (signal?.aborted) {
                  onAbort();
                  return;
                }
                signal?.addEventListener("abort", onAbort, { once: true });
              });
            }
            return testPayloadStore.get(key);
          },
        };
        setPayloadObjectStoreForTests(stalledMetadataStore);

        const revLockStart = Date.now();
        await warmOpeningCastCardPortraits(
          db,
          gildedRow!,
          [{ id: "player-2", name: "Revision Lock Recheck", avatarUrl: null, personaKey: "strategic" }],
          { store, skipKeys: new Set(["portrait:player-2"]), budgetMs: 800, perSlotTimeoutMs: 120 },
        );
        expect(Date.now() - revLockStart).toBeLessThan(1_500);
        expect(revSnapshotReads).toBe(3);
        expect(revSnapshotLockRecheckAborted).toBe(true);
        const rawRevLock = await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));
        const mapRevLock = rawRevLock
          ? (JSON.parse(rawRevLock.body) as { payload: Record<string, unknown> }).payload
          : {};
        expect(Object.hasOwn(mapRevLock, "cutout:player-2")).toBe(false);

        // Now attach a championship match + entry to wolfGame and verify stalled championshipEntries.build
        // aborts within budget via championshipCharacterArt -> readJson(entry.build, { signal }).
        const champEntryId = "entry-stall-1";
        const champMatchId = "match-stall-1";
        await db.insert(schema.championshipEntries).values({
          id: champEntryId,
          eventId: "champ-1",
          agentId,
          ownerId: "admin-1",
          name: "Champ Wolf",
          qualificationRank: 1,
          seasonPoints: 10,
          build: champBuildPayload as never,
        });
        await db.insert(schema.championshipMatches).values({
          id: champMatchId,
          eventId: "champ-1",
          ordinal: 1,
          gameKind: "werewolf",
          scheduledAt: "2026-12-06T12:00:00.000Z",
          gameId: wolfGame.id,
          status: "completed",
        });
        const champSeatId = `${champMatchId}:${champEntryId}`;
        await db
          .update(schema.werewolfEvents)
          .set({
            event: {
              ...wolfStartEvent,
              payload: {
                ...wolfStartEvent.payload,
                players: wolfStartEvent.payload.players.map((p, idx) =>
                  idx === 0
                    ? {
                        ...p,
                        id: champSeatId,
                        agentProfileId: agentId,
                      }
                    : p,
                ),
              },
            },
          })
          .where(and(eq(schema.werewolfEvents.gameId, wolfGame.id), eq(schema.werewolfEvents.sequence, 1)));
        await store.delete(PROJECTION_KEYS.completedGameView(wolfRow!.slug, "card-portraits"));
        const champWarmStart = Date.now();
        await warmOpeningCastCardPortraits(
          db,
          wolfRow!,
          [{ id: champSeatId, name: "Champ Wolf", avatarUrl: null, personaKey: null }],
          { store, skipKeys: new Set([`cutout:${champSeatId}`]), budgetMs: 800, perSlotTimeoutMs: 120 },
        );
        expect(Date.now() - champWarmStart).toBeLessThan(1_500);
        expect(champBuildAborted).toBe(true);
        const rawChampWarm = await store.get(PROJECTION_KEYS.completedGameView(wolfRow!.slug, "card-portraits"));
        const mapChampWarm = rawChampWarm
          ? (JSON.parse(rawChampWarm.body) as { payload: Record<string, unknown> }).payload
          : {};
        expect(Object.hasOwn(mapChampWarm, `portrait:${champSeatId}`)).toBe(false);
      } finally {
        setPayloadObjectStoreForTests(testPayloadStore);
      }

      // Verify background warming skips cleanly when all 4 artwork permits are already held.
      await store.delete(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));
      const releasePermits: Array<() => void> = [];
      const permitHolders = Array.from({ length: 4 }, () =>
        withPublicArtworkCapacity(
          () =>
            new Promise<void>((resolve) => {
              releasePermits.push(resolve);
            }),
        ),
      );
      scheduleOpeningCastCardPortraitWarm(
        db,
        gildedRow!,
        [{ id: "player-1", name: "Mira Vance", avatarUrl: "/avatars/personas/honest.png", personaKey: "honest" }],
        { store },
      );
      await flushPendingCardPortraitWarms();
      expect(await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"))).toBeNull();
      for (const release of releasePermits) release();
      await Promise.all(permitHolders);
    } finally {
      stalledFetchGate.release();
      await flushPendingCardPortraitWarms();
      globalThis.fetch = prevFetch;
      if (prevLinodeEndpoint === undefined) {
        delete process.env.LINODE_OBJ_ENDPOINT;
      } else {
        process.env.LINODE_OBJ_ENDPOINT = prevLinodeEndpoint;
      }
      if (prevLinodeBucket === undefined) {
        delete process.env.LINODE_OBJ_BUCKET;
      } else {
        process.env.LINODE_OBJ_BUCKET = prevLinodeBucket;
      }
    }
  }, 20_000);

  test("honors warming deadlines for waiting-game under-lock cast revalidation and late null negative rechecks (F-014)", async () => {
    await seedPublicHouseData();
    const prevFetch = globalThis.fetch;
    try {
      const waitingInfRevId = "dddd4444-4444-4444-8444-444444444441";
      const waitingInfAgentId = "dddd4444-4444-4444-8444-444444444442";
      const waitingInfGameId = "dddd4444-4444-4444-8444-444444444443";
      const waitingInfSlug = "waiting-influence-stall-budget";
      const waitingInfSnapshot = await storeJson({
        name: "Waiting Influence Agent",
        avatarUrl: "/avatars/personas/honest.png",
        assets: {},
      });
      await db.insert(schema.agentProfiles).values({
        id: waitingInfAgentId,
        userId: "admin-1",
        name: "Waiting Influence Agent",
        personality: "Steady",
        personaKey: "honest",
        avatarUrl: "/avatars/personas/honest.png",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      await db.insert(schema.agentContentRevisions).values({
        id: waitingInfRevId,
        agentProfileId: waitingInfAgentId,
        userId: "admin-1",
        fingerprint: "e".repeat(64),
        snapshot: waitingInfSnapshot,
        createdAt: "2026-12-01T00:00:00.000Z",
      });
      await db
        .update(schema.agentProfiles)
        .set({ contentRevisionId: waitingInfRevId })
        .where(eq(schema.agentProfiles.id, waitingInfAgentId));
      await db.insert(schema.games).values({
        id: waitingInfGameId,
        slug: waitingInfSlug,
        gameKind: "influence",
        status: "waiting",
        config: JSON.stringify({ visibility: "public" }),
        createdAt: "2026-12-07T00:00:00.000Z",
      });
      await db.insert(schema.gamePlayers).values({
        id: "waiting-inf-seat-1",
        gameId: waitingInfGameId,
        agentProfileId: waitingInfAgentId,
        persona: JSON.stringify({
          name: "Waiting Influence Agent",
          personality: "Steady",
          personaKey: "honest",
          avatarUrl: "/avatars/personas/honest.png",
        }),
        agentConfig: JSON.stringify({}),
        joinedAt: "2026-12-07T00:00:01.000Z",
      });
      const [waitingInfRow] = await db
        .select()
        .from(schema.games)
        .where(eq(schema.games.id, waitingInfGameId));

      const waitingWolfRevId = "eeee5555-5555-4555-8555-555555555551";
      const waitingWolfAgentId = "eeee5555-5555-4555-8555-555555555552";
      const waitingWolfGameId = "eeee5555-5555-4555-8555-555555555553";
      const waitingWolfSlug = "waiting-werewolf-stall-budget";
      const waitingWolfSnapshot = await storeJson({
        name: "Waiting Wolf Agent",
        personality: "Alert",
        personaKey: "strategic",
        avatarUrl: "/avatars/personas/honest.png",
        assets: {},
      });
      await db.insert(schema.agentProfiles).values({
        id: waitingWolfAgentId,
        userId: "admin-1",
        name: "Waiting Wolf Agent",
        personality: "Alert",
        personaKey: "strategic",
        avatarUrl: "/avatars/personas/honest.png",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
      await db.insert(schema.agentContentRevisions).values({
        id: waitingWolfRevId,
        agentProfileId: waitingWolfAgentId,
        userId: "admin-1",
        fingerprint: "f".repeat(64),
        snapshot: waitingWolfSnapshot,
        createdAt: "2026-12-01T00:00:00.000Z",
      });
      await db
        .update(schema.agentProfiles)
        .set({ contentRevisionId: waitingWolfRevId })
        .where(eq(schema.agentProfiles.id, waitingWolfAgentId));
      await db.insert(schema.games).values({
        id: waitingWolfGameId,
        slug: waitingWolfSlug,
        gameKind: "werewolf",
        status: "waiting",
        config: JSON.stringify({ visibility: "public" }),
        createdAt: "2026-12-07T00:05:00.000Z",
      });
      await db.insert(schema.werewolfLobbySeats).values({
        id: "waiting-wolf-seat-1",
        gameId: waitingWolfGameId,
        agentProfileId: waitingWolfAgentId,
        joinedAt: "2026-12-07T00:05:01.000Z",
      });
      const [waitingWolfRow] = await db
        .select()
        .from(schema.games)
        .where(eq(schema.games.id, waitingWolfGameId));

      let waitingInfAborted = false;
      let waitingWolfAborted = false;
      const stalledWaitingRevStore: PayloadObjectStore = {
        putIfAbsent: (key, bytes, contentType) => testPayloadStore.putIfAbsent(key, bytes, contentType),
        async get(key, signal) {
          if (key === waitingInfSnapshot.key || key === waitingWolfSnapshot.key) {
            return new Promise<Uint8Array>((_resolve, reject) => {
              const onAbort = () => {
                if (key === waitingInfSnapshot.key) waitingInfAborted = true;
                if (key === waitingWolfSnapshot.key) waitingWolfAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          return testPayloadStore.get(key);
        },
      };

      setPayloadObjectStoreForTests(stalledWaitingRevStore);
      const releaseHeldPermits: Array<() => void> = [];
      const heldPermits = Array.from({ length: 3 }, () =>
        withPublicArtworkCapacity(
          () =>
            new Promise<void>((resolve) => {
              releaseHeldPermits.push(resolve);
            }),
        ),
      );
      try {
        // Hold 3 of 4 artwork permits so the stalled warm consumes the 4th (final) permit;
        // a follow-up acquisition can succeed ONLY if the stalled warm truly released its permit (F-024).
        // 1. Waiting Influence: under-lock readEpisodeCast -> readAgentTransparentArtwork -> readJson(snapshot)
        //    must honor the warming deadline and release both the 4th artwork permit and projection lock.
        const infStart = Date.now();
        const infPersisted = await withPublicArtworkCapacity(() =>
          warmOpeningCastCardPortraits(
            db,
            waitingInfRow!,
            [{ id: "waiting-inf-seat-1", name: "Waiting Influence Agent", avatarUrl: "/avatars/personas/honest.png", personaKey: "honest" }],
            { store, skipKeys: new Set(["cutout:waiting-inf-seat-1"]), budgetMs: 300, perSlotTimeoutMs: 50 },
          ),
        );
        expect(infPersisted).toBe(false);
        expect(Date.now() - infStart).toBeLessThan(1_500);
        expect(waitingInfAborted).toBe(true);
        expect(await readPublicNonCompletedCardPortraitsProjection(waitingInfSlug, { store })).toBeNull();
        // Verify the 4th artwork permit is immediately available and the projection merge callback runs.
        const infFollowUpStart = Date.now();
        let infMergeCallbackRan = false;
        await withPublicArtworkCapacity(() =>
          mergePublicNonCompletedCardPortraitsProjection<StoredPayload<Buffer> | null>(
            db,
            waitingInfRow!,
            async () => {
              infMergeCallbackRan = true;
              return null;
            },
            { store },
          ),
        );
        expect(infMergeCallbackRan).toBe(true);
        expect(Date.now() - infFollowUpStart).toBeLessThan(1_500);

        // 2. Waiting Werewolf: under-lock readEpisodeCast -> readWerewolfCastingPlayers ->
        //    readPublishedWerewolfCharacters / readAgentTransparentArtwork must honor the deadline.
        const wolfStart = Date.now();
        const wolfPersisted = await withPublicArtworkCapacity(() =>
          warmOpeningCastCardPortraits(
            db,
            waitingWolfRow!,
            [{ id: "waiting-wolf-seat-1", name: "Waiting Wolf Agent", avatarUrl: "/avatars/personas/honest.png", personaKey: "strategic" }],
            { store, skipKeys: new Set(["cutout:waiting-wolf-seat-1"]), budgetMs: 300, perSlotTimeoutMs: 50 },
          ),
        );
        expect(wolfPersisted).toBe(false);
        expect(Date.now() - wolfStart).toBeLessThan(1_500);
        expect(waitingWolfAborted).toBe(true);
        expect(await readPublicNonCompletedCardPortraitsProjection(waitingWolfSlug, { store })).toBeNull();
        const wolfFollowUpStart = Date.now();
        let wolfMergeCallbackRan = false;
        await withPublicArtworkCapacity(() =>
          mergePublicNonCompletedCardPortraitsProjection<StoredPayload<Buffer> | null>(
            db,
            waitingWolfRow!,
            async () => {
              wolfMergeCallbackRan = true;
              return null;
            },
            { store },
          ),
        );
        expect(wolfMergeCallbackRan).toBe(true);
        expect(Date.now() - wolfFollowUpStart).toBeLessThan(1_500);
      } finally {
        for (const release of releaseHeldPermits) release();
        await Promise.all(heldPermits);
        setPayloadObjectStoreForTests(testPayloadStore);
      }

      // 2b. F-023: Unexpected under-lock revision storage failure during strict (unbudgeted)
      //     idle-game backfill must propagate to the caller instead of silently returning false.
      let strictUnderLockRevReads = 0;
      const failUnderLockRevStore: PayloadObjectStore = {
        putIfAbsent: (key, bytes, contentType) => testPayloadStore.putIfAbsent(key, bytes, contentType),
        async get(key) {
          if (key === waitingInfSnapshot.key) {
            strictUnderLockRevReads += 1;
            if (strictUnderLockRevReads >= 2) {
              throw new Error("Simulated strict backfill under-lock revision read failure");
            }
          }
          return testPayloadStore.get(key);
        },
      };
      setPayloadObjectStoreForTests(failUnderLockRevStore);
      try {
        await expect(
          warmIdlePublicNonCompletedGameProjections(db, waitingInfRow!, {
            store,
            skipEntryWrite: true,
            bestEffort: false,
          }),
        ).rejects.toThrow("Simulated strict backfill under-lock revision read failure");
        expect(strictUnderLockRevReads).toBe(2);
      } finally {
        setPayloadObjectStoreForTests(testPayloadStore);
      }

      // 3. Under-lock null negative recheck completing after warming deadline expiration
      //    must NEVER accept and cache a negative (null) entry even when renderGameCardPortraitPng
      //    resolves cleanly to null (opaque cutout) without throwing.
      const prevLinodeEndpoint = process.env.LINODE_OBJ_ENDPOINT;
      const prevLinodeBucket = process.env.LINODE_OBJ_BUCKET;
      process.env.LINODE_OBJ_ENDPOINT = "https://objects.thehouse.test";
      process.env.LINODE_OBJ_BUCKET = "house-media";
      try {
        const opaquePng = await sharp({
          create: { width: 16, height: 16, channels: 3, background: { r: 80, g: 100, b: 120 } },
        }).png().toBuffer();
        const lateNullBodyHash = "a".repeat(64);
        const lateNullBodyUrl = `https://house-media.objects.thehouse.test/characters/${lateNullBodyHash}.png`;
        await db
          .update(schema.gamePlayers)
          .set({
            agentProfileId: null,
            persona: JSON.stringify({
              name: "Late Null Recheck",
              personality: "Calm",
              personaKey: "honest",
              fullBodyReferenceUrl: lateNullBodyUrl,
              headPosition: {
                sourceUrl: lateNullBodyUrl,
                sourceHash: lateNullBodyHash,
                rect: { x: 0.3, y: 0.1, width: 0.3, height: 0.25 },
                confirmation: { source: "manual", at: "2026-12-01T00:00:00.000Z" },
              },
            }),
          })
          .where(and(eq(schema.gamePlayers.gameId, GAME_UUID), eq(schema.gamePlayers.id, "player-1")));
        await store.delete(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));
        const [gildedForNullCheck] = await db
          .select()
          .from(schema.games)
          .where(eq(schema.games.id, GAME_UUID));

        let lateNullFetchCount = 0;
        let lateNullRecheckObservedAbort = false;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url === lateNullBodyUrl) {
            lateNullFetchCount += 1;
            if (lateNullFetchCount === 1) {
              return new Response(new Uint8Array(opaquePng), {
                status: 200,
                headers: { "Content-Type": "image/png" },
              });
            }
            // Second fetch (under-lock negative recheck): resolve 200 opaque PNG ONLY after the
            // slot/budget abort signal fires so renderGameCardPortraitPng resolves to null post-expiration.
            await new Promise<void>((resolve) => {
              if (init?.signal?.aborted) {
                lateNullRecheckObservedAbort = true;
                resolve();
                return;
              }
              const timer = setTimeout(resolve, 400);
              init?.signal?.addEventListener(
                "abort",
                () => {
                  lateNullRecheckObservedAbort = true;
                  clearTimeout(timer);
                  resolve();
                },
                { once: true },
              );
            });
            return new Response(new Uint8Array(opaquePng), {
              status: 200,
              headers: { "Content-Type": "image/png" },
            });
          }
          return prevFetch(input, init);
        }) as typeof fetch;

        const lateNullPersisted = await warmOpeningCastCardPortraits(
          db,
          gildedForNullCheck!,
          [{ id: "player-1", name: "Late Null Recheck", avatarUrl: null, personaKey: "honest" }],
          { store, skipKeys: new Set(["portrait:player-1"]), budgetMs: 800, perSlotTimeoutMs: 120 },
        );
        expect(lateNullFetchCount).toBe(2);
        expect(lateNullRecheckObservedAbort).toBe(true);
        expect(lateNullPersisted).toBe(false);
        const rawLateNull = await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));
        const mapLateNull = rawLateNull
          ? (JSON.parse(rawLateNull.body) as { payload: Record<string, unknown> }).payload
          : {};
        expect(Object.hasOwn(mapLateNull, "cutout:player-1")).toBe(false);
      } finally {
        if (prevLinodeEndpoint === undefined) {
          delete process.env.LINODE_OBJ_ENDPOINT;
        } else {
          process.env.LINODE_OBJ_ENDPOINT = prevLinodeEndpoint;
        }
        if (prevLinodeBucket === undefined) {
          delete process.env.LINODE_OBJ_BUCKET;
        } else {
          process.env.LINODE_OBJ_BUCKET = prevLinodeBucket;
        }
      }
    } finally {
      globalThis.fetch = prevFetch;
    }
  }, 20_000);

  test("serves completed /api/games/:id/presentation and /replay-watch-frames for afterSequence > 0 (+ compact=1 + limit) from S3 with exact Postgres parity and 0 DB queries", async () => {
    await seedPublicHouseData();
    const formatGameId = "77777777-7777-4777-8777-777777777771";
    const formatSlug = "silver-velvet-crown";
    await db.insert(schema.games).values({
      id: formatGameId,
      slug: formatSlug,
      gameKind: "influence",
      gameKernel: "format",
      status: "completed",
      trackType: "custom",
      config: PUBLIC_CONFIG,
      createdAt: "2026-12-05T10:00:00.000Z",
      endedAt: "2026-12-05T11:00:00.000Z",
    });
    await db.insert(schema.gamePlayers).values([
      {
        id: "fp-a",
        gameId: formatGameId,
        agentConfig: "{}",
        persona: JSON.stringify({
          name: "Aurelia",
          personality: "Calculated strategist",
          personaKey: "strategic",
        }),
        joinedAt: "2026-12-05T10:00:01.000Z",
      },
      {
        id: "fp-b",
        gameId: formatGameId,
        agentConfig: "{}",
        persona: JSON.stringify({
          name: "Bastian",
          personality: "Charming diplomat",
          personaKey: "diplomatic",
        }),
        joinedAt: "2026-12-05T10:00:02.000Z",
      },
    ]);
    const ownerEpoch = await insertOwner(db, formatGameId);
    const turnId = "77777777-7777-4777-8777-777777777772";
    const hash = `sha256:${"2".repeat(64)}`;
    const emptyObj = JSON.stringify(await storeJson({}));
    await db.execute(sql`INSERT INTO game_turns (id,game_id,turn_sequence,status,planned_owner_epoch,committed_owner_epoch,base_event_sequence,base_dialogue_sequence,base_publication_sequence,intent_object,intent_hash,effect_hash,commit_result_object,committed_at)
      VALUES (${turnId},${formatGameId},1,'committed',${ownerEpoch},${ownerEpoch},0,0,0,${emptyObj}::jsonb,${hash},${hash},${emptyObj}::jsonb,now()::text)`);

    const state = new GameState(
      [{ id: "fp-a", name: "Aurelia" }, { id: "fp-b", name: "Bastian" }],
      { gameId: formatGameId },
    );
    state.startRound();
    state.recordFormatMenu("fp-a", ["save_or_eliminate", "vote_bomb"]);
    state.recordFormatSelected("fp-a", "save_or_eliminate");
    state.recordPhaseEntered(Phase.FORMAT_MINGLE);
    const mingleSeq = state.getCanonicalEvents().at(-1)!.sequence;
    state.recordPhaseEntered(Phase.FORMAT_RESOLVE);
    const resolveBoundarySeq = state.getCanonicalEvents().at(-1)!.sequence;
    state.recordFormatBallot({ formatId: "save_or_eliminate", voterId: "fp-a", targetId: "fp-b", polarity: "save" });
    state.recordFormatBallot({ formatId: "save_or_eliminate", voterId: "fp-b", targetId: "fp-a", polarity: "save" });
    state.recordFormatResolution({
      formatId: "save_or_eliminate",
      empoweredId: "fp-a",
      eliminatedId: "fp-b",
      resolutionKind: "clear",
      tiedPlayerIds: ["fp-a", "fp-b"],
      tiebreakerId: "fp-a",
      aggregate: { capability: "sealed_polarity", nets: { "fp-a": 1, "fp-b": 1 }, savesReceived: { "fp-a": 1, "fp-b": 1 }, eliminateReceived: { "fp-a": 0, "fp-b": 0 } },
    });
    const resolveSeq = state.getCanonicalEvents().at(-1)!.sequence;
    state.recordPhaseEntered(Phase.LOBBY);
    const allEvents = [...state.getCanonicalEvents()];
    await appendGameEvents(db, { gameId: formatGameId, ownerEpoch, events: allEvents });

    let pubSeq = 0;
    for (const event of allEvents) {
      if (!projectViewerDecisionEvent(event)) continue;
      pubSeq += 1;
      await db.insert(schema.gamePublications).values({
        gameId: formatGameId,
        turnId,
        turnSequence: 1,
        turnPublicationOrdinal: pubSeq,
        publicationSequence: pubSeq,
        kind: "canonical_event",
        payload: { version: 1, kind: "canonical_event", eventSequence: event.sequence },
        availableAt: "2026-01-01T00:00:00Z",
      });
    }
    await db.insert(schema.transcripts).values([
      {
        gameId: formatGameId,
        round: 0,
        phase: Phase.INTRODUCTION,
        fromPlayerId: "fp-a",
        scope: "public",
        text: "Legacy unanchored intro",
        timestamp: 1000,
        captureVersion: null,
      },
      {
        gameId: formatGameId,
        round: 1,
        phase: Phase.FORMAT_MINGLE,
        fromPlayerId: "fp-a",
        speakerPlayerId: "fp-a",
        scope: "mingle",
        text: "Opening mingle speech",
        timestamp: 2000,
        entrySequence: 1,
        firstDurableEventSequence: mingleSeq,
        audiencePlayerIds: ["fp-a", "fp-b"],
        captureVersion: 1,
        dialogueKind: "mingle_speech",
        safeContext: { version: 1 },
        gameTurnId: turnId,
        gameTurnTranscriptOrdinal: 1,
      },
      {
        gameId: formatGameId,
        round: 1,
        phase: Phase.FORMAT_RESOLVE,
        fromPlayerId: "fp-a",
        speakerPlayerId: "fp-a",
        scope: "public",
        text: "Tiebreak speech",
        timestamp: 3000,
        entrySequence: 2,
        firstDurableEventSequence: resolveSeq,
        audiencePlayerIds: ["fp-a", "fp-b"],
        captureVersion: 1,
        dialogueKind: "public_speech",
        safeContext: { version: 1, decisionSpeech: { actorId: "fp-a", action: "format-tiebreak" } },
        gameTurnId: turnId,
        gameTurnTranscriptOrdinal: 2,
      },
    ]);
    for (const ordinal of [1, 2]) {
      pubSeq += 1;
      await db.insert(schema.gamePublications).values({
        gameId: formatGameId,
        turnId,
        turnSequence: 1,
        turnPublicationOrdinal: pubSeq,
        publicationSequence: pubSeq,
        kind: "transcript_entry",
        payload: { version: 1, kind: "transcript_entry", turnId, transcriptOrdinal: ordinal },
        availableAt: "2026-01-01T00:00:00Z",
      });
    }

    let wakes = 0;
    const wakeOpts = {
      store,
      ensureDatabaseReady: async () => {
        wakes += 1;
        return "woken" as const;
      },
    };
    const dbGamesApp = createGameRoutes(db, wakeOpts);
    const zeroGamesApp = createGameRoutes(throwingDbProxy(), wakeOpts);

    // 1. Even a first cold miss with afterSequence > 0 populates the full presentation snapshot in S3.
    const firstPresMiss = await dbGamesApp.request(
      `http://localhost/api/games/${formatSlug}/presentation?afterSequence=${resolveBoundarySeq}&compact=1`,
    );
    expect(firstPresMiss.status).toBe(200);
    expect(firstPresMiss.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(firstPresMiss.headers.get("Cache-Control")).toBe(REPLAY_PUBLIC_CACHE_CONTROL);
    expect(wakes).toBe(1);

    const fullExpected = await readGamePresentation(db, formatSlug, 0);
    expect(fullExpected).not.toBeNull();
    const endSeq = fullExpected!.throughSequence;

    // 2. Verify exact JSON parity on S3 hits against direct Postgres readGamePresentation (not the route slicer)
    //    across afterSequence=0, mid, end, and independent compact=1 assertions with 0 DB queries.
    for (const cursor of [0, mingleSeq, resolveBoundarySeq, endSeq]) {
      const directPg = await readGamePresentation(db, formatSlug, cursor);
      expect(directPg).not.toBeNull();
      const s3Res = await zeroGamesApp.request(
        `http://localhost/api/games/${formatSlug}/presentation?afterSequence=${cursor}`,
      );
      expect(s3Res.status).toBe(200);
      expect(s3Res.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(s3Res.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      expect(s3Res.headers.get("Cache-Control")).toBe(REPLAY_PUBLIC_CACHE_CONTROL);
      expect(await s3Res.json()).toEqual(directPg);

      const s3CompactRes = await zeroGamesApp.request(
        `http://localhost/api/games/${formatSlug}/presentation?afterSequence=${cursor}&compact=1`,
      );
      expect(s3CompactRes.status).toBe(200);
      expect(s3CompactRes.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(s3CompactRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      expect(s3CompactRes.headers.get("Cache-Control")).toBe(REPLAY_PUBLIC_CACHE_CONTROL);
      const compactBody: unknown = await s3CompactRes.json();
      const staticPresentationIds = new Set(directPg!.watchState.players.map((player) => player.id));
      const expectedCompactPresentation = {
        ...directPg!,
        frames: directPg!.frames.map((frame) => ({
          ...frame,
          players: frame.players.map((player) => {
            if (!staticPresentationIds.has(player.id)) return player;
            return {
              id: player.id,
              name: player.name,
              status: player.status,
              shielded: player.shielded,
              ...(player.pressureStatus !== undefined && { pressureStatus: player.pressureStatus }),
              ...(player.exposeScore !== undefined && { exposeScore: player.exposeScore }),
            };
          }),
        })),
      };
      expect(compactBody).toEqual(expectedCompactPresentation);
    }
    expect(wakes).toBe(1);

    // 3. Cursor ahead of finished game's throughSequence fails cleanly without waking DB.
    const aheadRes = await zeroGamesApp.request(
      `http://localhost/api/games/${formatSlug}/presentation?afterSequence=${endSeq + 100}`,
    );
    expect(aheadRes.status).toBe(500);
    expect(wakes).toBe(1);

    // 4. Legacy snapshot missing explicit firstDurableEventSequence anchors falls back to PostgreSQL cleanly.
    const presKey = PROJECTION_KEYS.completedGameView(formatSlug, "presentation");
    const savedPresRaw = (await store.get(presKey))!.body;
    const legacyPresDoc = JSON.parse(savedPresRaw) as {
      payload: { messages: Array<{ id: string; entry: Record<string, unknown> }> };
    };
    delete legacyPresDoc.payload.messages[0]!.entry.firstDurableEventSequence;
    await store.put(presKey, JSON.stringify(legacyPresDoc));
    const legacyFallbackRes = await dbGamesApp.request(
      `http://localhost/api/games/${formatSlug}/presentation?afterSequence=${mingleSeq}`,
    );
    expect(legacyFallbackRes.status).toBe(200);
    expect(legacyFallbackRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(await legacyFallbackRes.json()).toEqual(await readGamePresentation(db, formatSlug, mingleSeq));
    expect(wakes).toBe(2);

    // 5. replay-watch-frames: first miss with afterSequence > 0 + limit populates S3, and all slices match
    //    direct Postgres getGameWatchReplayFrames with 0 DB queries + independent compact=1 assertions.
    for (const presentationOnly of [false, true]) {
      const presParam = presentationOnly ? "&presentationOnly=true" : "";
      const missRes = await dbGamesApp.request(
        `http://localhost/api/games/${formatSlug}/replay-watch-frames?afterSequence=${mingleSeq}&limit=2${presParam}`,
      );
      expect(missRes.status).toBe(200);
      expect(missRes.headers.get(PROJECTION_HEADER)).toBe("miss");
      expect(missRes.headers.get("Cache-Control")).toBe(REPLAY_PUBLIC_CACHE_CONTROL);

      for (const cursor of [0, mingleSeq, resolveBoundarySeq, endSeq]) {
        for (const limit of [undefined, 1, 2]) {
          const directPgFrames = await getGameWatchReplayFrames(db, formatSlug, {
            afterSequence: cursor,
            presentationOnly,
            limit,
          });
          const params = new URLSearchParams({ afterSequence: String(cursor) });
          if (presentationOnly) params.set("presentationOnly", "true");
          if (limit !== undefined) params.set("limit", String(limit));
          const s3Res = await zeroGamesApp.request(
            `http://localhost/api/games/${formatSlug}/replay-watch-frames?${params}`,
          );
          expect(s3Res.status).toBe(200);
          expect(s3Res.headers.get(PROJECTION_HEADER)).toBe("hit");
          expect(s3Res.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
          expect(s3Res.headers.get("Cache-Control")).toBe(REPLAY_PUBLIC_CACHE_CONTROL);
          expect(await s3Res.json()).toEqual(directPgFrames);

          params.set("compact", "1");
          const s3CompactRes = await zeroGamesApp.request(
            `http://localhost/api/games/${formatSlug}/replay-watch-frames?${params}`,
          );
          expect(s3CompactRes.status).toBe(200);
          expect(s3CompactRes.headers.get(PROJECTION_HEADER)).toBe("hit");
          const compactFrames: unknown = await s3CompactRes.json();
          const staticFrameIds = new Set((directPgFrames![0]?.players ?? []).map((player) => player.id));
          const expectedCompactFrames = directPgFrames!.map((frame, index) => {
            if (index === 0 || staticFrameIds.size === 0) return frame;
            return {
              ...frame,
              players: frame.players.map((player) => {
                if (!staticFrameIds.has(player.id)) return player;
                return {
                  id: player.id,
                  name: player.name,
                  status: player.status,
                  shielded: player.shielded,
                  ...(player.pressureStatus !== undefined && { pressureStatus: player.pressureStatus }),
                  ...(player.exposeScore !== undefined && { exposeScore: player.exposeScore }),
                };
              }),
            };
          });
          expect(compactFrames).toEqual(expectedCompactFrames);
        }
      }
    }
    expect(wakes).toBe(4); // 1 initial pres + 1 legacy fallback + 2 replay-frames views, 0 wakes on any S3 hit!

    // 6. Unfinished completed-game presentation (delayed future publication) is NEVER cached in S3 or marked
    //    publicly cacheable, bypasses any pre-existing finished=false snapshot, and advances once due (F-001).
    await store.delete(presKey);
    await db
      .update(schema.gamePublications)
      .set({ availableAt: "2099-01-01T00:00:00Z" })
      .where(and(
        eq(schema.gamePublications.gameId, formatGameId),
        eq(schema.gamePublications.publicationSequence, pubSeq),
      ));
    const delayedRes = await dbGamesApp.request(
      `http://localhost/api/games/${formatSlug}/presentation?afterSequence=0`,
    );
    expect(delayedRes.status).toBe(200);
    expect(delayedRes.headers.get("Cache-Control")).toBe("private, no-store");
    const delayedBody = (await delayedRes.json()) as NonNullable<typeof fullExpected>;
    expect(delayedBody.finished).toBe(false);
    expect(await store.get(presKey)).toBeNull();

    // Even if a pre-fix finished=false snapshot exists in S3, polling bypasses it once the publication becomes due.
    await writeCompletedGameViewProjection(db, {
      id: formatGameId,
      slug: formatSlug,
      gameKind: "influence",
      status: "completed",
      hiddenAt: null,
      config: PUBLIC_CONFIG,
    }, "presentation", delayedBody, { store });
    await db
      .update(schema.gamePublications)
      .set({ availableAt: "2026-01-01T00:00:00Z" })
      .where(and(
        eq(schema.gamePublications.gameId, formatGameId),
        eq(schema.gamePublications.publicationSequence, pubSeq),
      ));
    const resumedAfterDue = await dbGamesApp.request(
      `http://localhost/api/games/${formatSlug}/presentation?afterSequence=${delayedBody.throughSequence}`,
    );
    expect(resumedAfterDue.status).toBe(200);
    expect(resumedAfterDue.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(resumedAfterDue.headers.get("Cache-Control")).toBe(REPLAY_PUBLIC_CACHE_CONTROL);
    const resumedBody = (await resumedAfterDue.json()) as NonNullable<typeof fullExpected>;
    expect(resumedBody.finished).toBe(true);
    expect(resumedBody.throughSequence).toBe(endSeq);

    // 7. Unlisted completed games keep private, no-store and never write public S3 projections (F-008).
    await store.delete(presKey);
    await store.delete(PROJECTION_KEYS.completedGameView(formatSlug, "replay-frames-full"));
    await db
      .update(schema.games)
      .set({ config: UNLISTED_CONFIG })
      .where(eq(schema.games.id, formatGameId));
    const unlistedPresRes = await dbGamesApp.request(
      `http://localhost/api/games/${formatSlug}/presentation?afterSequence=${mingleSeq}`,
    );
    expect(unlistedPresRes.status).toBe(200);
    expect(unlistedPresRes.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await store.get(presKey)).toBeNull();

    const unlistedFramesRes = await dbGamesApp.request(
      `http://localhost/api/games/${formatSlug}/replay-watch-frames?limit=2`,
    );
    expect(unlistedFramesRes.status).toBe(200);
    expect(unlistedFramesRes.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await store.get(PROJECTION_KEYS.completedGameView(formatSlug, "replay-frames-full"))).toBeNull();

    // 8. F-012 & F-016: Concurrent hide or public->unlisted mutation between initial route lookup
    //    and projection lock acquisition must fail closed (404 private, no-store on hide;
    //    200 private, no-store on unlisted) and never write public S3 views. Deterministic DB
    //    transaction barriers prove every request completed its outer public lookup and entered
    //    withGameProjectionLock BEFORE the concurrent mutation commits.
    const createLockBarrierDb = (expectedEnters: number) => {
      let entered = 0;
      const allEnteredGate = { resolve: () => {} };
      const allEntered = new Promise<void>((resolve) => {
        allEnteredGate.resolve = resolve;
      });
      const barrierDb = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return (...args: Parameters<DrizzleDB["transaction"]>) => {
              entered += 1;
              if (entered >= expectedEnters) allEnteredGate.resolve();
              return target.transaction(...args);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return { barrierDb, allEntered };
    };

    const awaitBarrierOrFailFast = async (
      barrier: Promise<void>,
      racingRequests: readonly Promise<Response>[],
      label: string,
    ) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label}: timed out waiting for request(s) to reach projection lock`));
        }, 5_000);
      });
      const prematureFinish = racingRequests.map((req, index) =>
        req.then(
          (res) => {
            throw new Error(`${label}: request #${index + 1} finished early with HTTP ${res.status} before reaching projection lock`);
          },
          (err) => {
            throw new Error(`${label}: request #${index + 1} failed early before reaching projection lock: ${String(err)}`);
          },
        ),
      );
      try {
        await Promise.race([barrier, timeout, ...prematureFinish]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    };

    await db
      .update(schema.games)
      .set({ config: PUBLIC_CONFIG, hiddenAt: null })
      .where(eq(schema.games.id, formatGameId));
    await store.delete(presKey);
    await store.delete(PROJECTION_KEYS.completedGameView(formatSlug, "replay-frames-full"));

    const unlistedLockGate = { enter: () => {}, release: () => {} };
    const unlistedLockHeld = new Promise<void>((resolve) => {
      unlistedLockGate.enter = resolve;
    });
    const unlistedLockPromise = withGameProjectionLock(db, formatGameId, async (tx) => {
      unlistedLockGate.enter();
      await new Promise<void>((resolve) => {
        unlistedLockGate.release = resolve;
      });
      await tx
        .update(schema.games)
        .set({ config: UNLISTED_CONFIG })
        .where(eq(schema.games.id, formatGameId));
    });
    let racingUnlistedFramesPromise!: Promise<Response>;
    try {
      await unlistedLockHeld;
      const unlistedBarrier = createLockBarrierDb(1);
      const racingUnlistedApp = createGameRoutes(unlistedBarrier.barrierDb, wakeOpts);
      racingUnlistedFramesPromise = Promise.resolve(
        racingUnlistedApp.request(
          `http://localhost/api/games/${formatSlug}/replay-watch-frames?limit=1`,
        ),
      );
      await awaitBarrierOrFailFast(
        unlistedBarrier.allEntered,
        [racingUnlistedFramesPromise],
        "unlisted-visibility-race",
      );
    } finally {
      unlistedLockGate.release();
      await unlistedLockPromise;
    }
    const racingUnlistedFrames = await racingUnlistedFramesPromise;
    expect(racingUnlistedFrames.status).toBe(200);
    expect(racingUnlistedFrames.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await store.get(PROJECTION_KEYS.completedGameView(formatSlug, "replay-frames-full"))).toBeNull();

    // Now race an admin hide against both /replay-watch-frames?limit=1 and /presentation?afterSequence=...
    await db
      .update(schema.games)
      .set({ config: PUBLIC_CONFIG, hiddenAt: null })
      .where(eq(schema.games.id, formatGameId));
    const hideLockGate = { enter: () => {}, release: () => {} };
    const hideLockHeld = new Promise<void>((resolve) => {
      hideLockGate.enter = resolve;
    });
    const hideLockPromise = withGameProjectionLock(db, formatGameId, async (tx) => {
      hideLockGate.enter();
      await new Promise<void>((resolve) => {
        hideLockGate.release = resolve;
      });
      await tx
        .update(schema.games)
        .set({ hiddenAt: "2026-12-06T12:30:00.000Z" })
        .where(eq(schema.games.id, formatGameId));
    });
    let racingHiddenFramesPromise!: Promise<Response>;
    let racingHiddenPresPromise!: Promise<Response>;
    try {
      await hideLockHeld;
      const hideBarrier = createLockBarrierDb(2);
      const racingHiddenApp = createGameRoutes(hideBarrier.barrierDb, wakeOpts);
      racingHiddenFramesPromise = Promise.resolve(
        racingHiddenApp.request(
          `http://localhost/api/games/${formatSlug}/replay-watch-frames?limit=1`,
        ),
      );
      racingHiddenPresPromise = Promise.resolve(
        racingHiddenApp.request(
          `http://localhost/api/games/${formatSlug}/presentation?afterSequence=${mingleSeq}`,
        ),
      );
      await awaitBarrierOrFailFast(
        hideBarrier.allEntered,
        [racingHiddenFramesPromise, racingHiddenPresPromise],
        "hidden-visibility-race",
      );
    } finally {
      hideLockGate.release();
      await hideLockPromise;
    }
    const racingHiddenFrames = await racingHiddenFramesPromise;
    expect(racingHiddenFrames.status).toBe(404);
    expect(racingHiddenFrames.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await store.get(PROJECTION_KEYS.completedGameView(formatSlug, "replay-frames-full"))).toBeNull();
    const racingHiddenPres = await racingHiddenPresPromise;
    expect(racingHiddenPres.status).toBe(404);
    expect(racingHiddenPres.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await store.get(presKey)).toBeNull();
  });

  test("resolves season UUIDs and unknown bundle slugs from S3 seasons/index.json with 0 DB queries, with clean fallback on miss", async () => {
    await seedPublicHouseData();
    await db
      .update(schema.seasons)
      .set({ status: "final", finalizedAt: "2026-10-01T00:00:00.000Z" })
      .where(eq(schema.seasons.id, "season-1"));
    const s1Uuid = "03d98fa2-51b7-452e-a05c-ffe4b908673d";
    const s0Uuid = "6fbf8671-ef4d-45fa-9f6d-0fe6034d04c7";
    await db.insert(schema.seasons).values([
      {
        id: s1Uuid,
        slug: "season-1-3588af22",
        name: "Season One UUID",
        status: "active",
        ratedPool: "free",
        createdAt: "2026-12-02T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
      },
      {
        id: s0Uuid,
        slug: "season-0-543d919f",
        name: "Season Zero UUID",
        status: "final",
        ratedPool: "free",
        finalizedAt: "2026-11-05T02:43:34.436Z",
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-05T02:43:34.436Z",
      },
    ]);

    let wakes = 0;
    const wakeOpts = {
      store,
      ensureDatabaseReady: async () => {
        wakes += 1;
        return "woken" as const;
      },
    };
    const dbSeasonsApp = createSeasonRoutes(db, wakeOpts);
    const zeroSeasonsApp = createSeasonRoutes(throwingDbProxy(), wakeOpts);

    // 1. Cold miss by UUID wakes DB once, returns dashboard, and populates both index & by-slug bundle.
    const coldUuidRes = await dbSeasonsApp.request(`http://localhost/api/seasons/${s0Uuid}`);
    expect(coldUuidRes.status).toBe(200);
    expect(coldUuidRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    const coldUuidBody = (await coldUuidRes.json()) as { season: { id: string; slug: string } };
    expect(coldUuidBody.season).toMatchObject({ id: s0Uuid, slug: "season-0-543d919f" });
    expect(wakes).toBe(1);

    // 2. Second request by UUID and by slug both hit S3 with 0 DB queries!
    const warmUuidRes = await zeroSeasonsApp.request(`http://localhost/api/seasons/${s0Uuid}`);
    expect(warmUuidRes.status).toBe(200);
    expect(warmUuidRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(warmUuidRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await warmUuidRes.json()).toEqual(coldUuidBody);

    const warmSlugRes = await zeroSeasonsApp.request("http://localhost/api/seasons/season-0-543d919f");
    expect(warmSlugRes.status).toBe(200);
    expect(warmSlugRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await warmSlugRes.json()).toEqual(coldUuidBody);

    const warmUuidGamesRes = await zeroSeasonsApp.request(`http://localhost/api/seasons/${s0Uuid}/games`);
    expect(warmUuidGamesRes.status).toBe(200);
    expect(warmUuidGamesRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await warmUuidGamesRes.json()).toMatchObject({ seasonId: s0Uuid, games: [], nextCursor: null });
    expect(wakes).toBe(1);

    // 3. Cold bundle?season=<UUID> and bundle?season=<unknown> on a completely empty store populate
    //    seasons/index.json so the immediate second request hits S3 with 0 DB queries (F-004).
    store.clear();
    const coldBundleByUuid = await dbSeasonsApp.request(`http://localhost/api/seasons/bundle?season=${s0Uuid}`);
    expect(coldBundleByUuid.status).toBe(200);
    expect(coldBundleByUuid.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(wakes).toBe(2);
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).not.toBeNull();

    const hitBundleByUuid = await zeroSeasonsApp.request(`http://localhost/api/seasons/bundle?season=${s0Uuid}`);
    expect(hitBundleByUuid.status).toBe(200);
    expect(hitBundleByUuid.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitBundleByUuid.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect((await hitBundleByUuid.json()) as { selectedSlug: string }).toMatchObject({
      selectedSlug: "season-0-543d919f",
    });
    expect(wakes).toBe(2);

    store.clear();
    const coldBundleByUnknown = await dbSeasonsApp.request(
      "http://localhost/api/seasons/bundle?season=legacy-unknown-slug",
    );
    expect(coldBundleByUnknown.status).toBe(200);
    expect(coldBundleByUnknown.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(wakes).toBe(3);

    const hitBundleByUnknown = await zeroSeasonsApp.request(
      "http://localhost/api/seasons/bundle?season=legacy-unknown-slug",
    );
    expect(hitBundleByUnknown.status).toBe(200);
    expect(hitBundleByUnknown.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitBundleByUnknown.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect((await hitBundleByUnknown.json()) as { selectedSlug: string }).toMatchObject({
      selectedSlug: "season-1-3588af22",
    });
    expect(wakes).toBe(3);

    // 4. F-013: If receipt-totals DB query fails during a cold bundle build, NO storage PUTs
    //    (seasons/index.json or seasons/by-slug/*) may have been started before the query settles.
    store.clear();
    const startedPuts: string[] = [];
    let receiptTotalsQueryAttempted = false;
    const spyingStore: PublicProjectionStore = {
      ...store,
      async put(key: string, body: string) {
        startedPuts.push(key);
        return store.put(key, body);
      },
    };
    const failingReceiptsDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return (fn: (tx: unknown) => Promise<unknown>, config?: unknown) =>
            target.transaction(async (tx) => {
              const txProxy = new Proxy(tx, {
                get(txTarget, txProp, txReceiver) {
                  if (txProp === "select") {
                    return (...args: unknown[]) => {
                      const fields = args[0] as Record<string, unknown> | undefined;
                      const isReceiptTotalsSelect = Boolean(
                        fields
                        && "agentProfileId" in fields
                        && "totalPoints" in fields
                        && Object.keys(fields).length === 2,
                      );
                      const builder = (txTarget.select as (...a: unknown[]) => { from: (t: unknown) => unknown })(...args);
                      return new Proxy(builder, {
                        get(bTarget, bProp, bReceiver) {
                          if (bProp === "from") {
                            return (table: unknown) => {
                              if (isReceiptTotalsSelect && table === schema.competitionReceipts) {
                                receiptTotalsQueryAttempted = true;
                                throw new Error("Simulated season receipts DB failure");
                              }
                              return bTarget.from(table);
                            };
                          }
                          return Reflect.get(bTarget, bProp, bReceiver);
                        },
                      });
                    };
                  }
                  return Reflect.get(txTarget, txProp, txReceiver);
                },
              });
              return fn(txProxy);
            }, config as Parameters<DrizzleDB["transaction"]>[1]);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const failingSeasonsApp = createSeasonRoutes(failingReceiptsDb, { store: spyingStore });
    const failedBundleRes = await failingSeasonsApp.request(
      `http://localhost/api/seasons/bundle?season=${s0Uuid}`,
    );
    expect(failedBundleRes.status).toBe(500);
    expect(receiptTotalsQueryAttempted).toBe(true);
    expect(startedPuts).toEqual([]);

    // 5. F-015: If a season_changed refresh fails after a new season is created,
    //    seasons/index.json and seasons/default-bundle.json are invalidated so requests
    //    for the newly created slug or UUID fall back to PostgreSQL instead of serving the
    //    previous default season from a stale index.
    await refreshPublicProjectionsForTransition(db, { kind: "season_changed" }, { store });
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).not.toBeNull();
    expect(await store.get(PROJECTION_KEYS.seasonsDefaultBundle)).not.toBeNull();

    const s2Uuid = "22222222-51b7-452e-a05c-ffe4b908673e";
    const s2Slug = "season-2-fresh-index";
    await db
      .update(schema.seasons)
      .set({ status: "final", finalizedAt: "2026-12-03T00:00:00.000Z" })
      .where(eq(schema.seasons.id, s1Uuid));
    await db.insert(schema.seasons).values({
      id: s2Uuid,
      slug: s2Slug,
      name: "Season Two Fresh",
      status: "active",
      ratedPool: "free",
      createdAt: "2026-12-04T00:00:00.000Z",
      updatedAt: "2026-12-04T00:00:00.000Z",
    });

    const failingSeasonIndexStore: PublicProjectionStore = {
      ...store,
      async put(key: string, body: string) {
        if (key === PROJECTION_KEYS.seasonsIndex) {
          throw new Error("Simulated seasons/index.json PUT failure");
        }
        return store.put(key, body);
      },
    };
    await refreshPublicProjectionsBestEffort(
      db,
      { kind: "season_changed", seasonId: s2Uuid, seasonSlug: s2Slug },
      { store: failingSeasonIndexStore },
    );
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
    expect(await store.get(PROJECTION_KEYS.seasonsDefaultBundle)).toBeNull();

    const newSlugBundleRes = await dbSeasonsApp.request(
      `http://localhost/api/seasons/bundle?season=${s2Slug}`,
    );
    expect(newSlugBundleRes.status).toBe(200);
    expect((await newSlugBundleRes.json()) as { selectedSlug: string }).toMatchObject({
      selectedSlug: s2Slug,
    });
    const newUuidBundleRes = await zeroSeasonsApp.request(
      `http://localhost/api/seasons/bundle?season=${s2Uuid}`,
    );
    expect(newUuidBundleRes.status).toBe(200);
    expect(newUuidBundleRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect((await newUuidBundleRes.json()) as { selectedSlug: string }).toMatchObject({
      selectedSlug: s2Slug,
    });

    // 6. F-018: Unpublishing a championship whose refresh PUT fails must invalidate the source
    //    season's by-slug bundle too (not just index/default/championship), and a UUID miss
    //    must NEVER replace its fresh PostgreSQL dashboard with a stale cached slug bundle.
    const champId = "champ-unpublish-test";
    const champSlug = "autumn-crown-secret";
    await db.insert(schema.championshipEvents).values({
      id: champId,
      sourceSeasonId: s1Uuid,
      slug: champSlug,
      name: "Autumn Crown Secret",
      status: "final",
      published: true,
      policies: {} as never,
      createdById: "admin-1",
      createdAt: "2026-12-03T12:00:00.000Z",
    });
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "championship_changed", eventId: champId },
      { store },
    );
    const s1BundleKey = PROJECTION_KEYS.seasonBundleBySlug("season-1-3588af22");
    const publishedS1Bundle = await store.get(s1BundleKey);
    expect(publishedS1Bundle).not.toBeNull();
    expect(publishedS1Bundle!.body).toContain(champSlug);

    // Unpublish the championship, fail the refresh PUT, and assert every stale bundle exposing it is purged.
    await db
      .update(schema.championshipEvents)
      .set({ published: false })
      .where(eq(schema.championshipEvents.id, champId));
    await refreshPublicProjectionsBestEffort(
      db,
      { kind: "championship_changed", eventId: champId },
      { store: failingSeasonIndexStore },
    );
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
    expect(await store.get(PROJECTION_KEYS.seasonsDefaultBundle)).toBeNull();
    expect(await store.get(PROJECTION_KEYS.championshipBySlug(champSlug))).toBeNull();
    expect(await store.get(s1BundleKey)).toBeNull();

    // Neither slug nor UUID reads expose the unpublished championship before retry.
    const postUnpublishSlugRes = await dbSeasonsApp.request(
      "http://localhost/api/seasons/season-1-3588af22",
    );
    expect(postUnpublishSlugRes.status).toBe(200);
    expect(await postUnpublishSlugRes.text()).not.toContain(champSlug);

    // Even if a stale slug bundle somehow remains while seasons/index.json is absent,
    // a UUID miss rebuilds the canonical slug bundle from PostgreSQL under the "season-bundle"
    // lock before exposing seasons/index.json, so the first UUID miss, a second UUID hit, AND
    // a subsequent slug hit ALL exclude the unpublished championship before any retry (F-018).
    await store.put(s1BundleKey, publishedS1Bundle!.body);
    await store.delete(PROJECTION_KEYS.seasonsIndex);
    const postUnpublishUuidRes = await dbSeasonsApp.request(`http://localhost/api/seasons/${s1Uuid}`);
    expect(postUnpublishUuidRes.status).toBe(200);
    expect(postUnpublishUuidRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(await postUnpublishUuidRes.text()).not.toContain(champSlug);

    const postUnpublishUuidSecondHit = await zeroSeasonsApp.request(
      `http://localhost/api/seasons/${s1Uuid}`,
    );
    expect(postUnpublishUuidSecondHit.status).toBe(200);
    expect(postUnpublishUuidSecondHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(postUnpublishUuidSecondHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await postUnpublishUuidSecondHit.text()).not.toContain(champSlug);

    const postUnpublishSlugHit = await zeroSeasonsApp.request(
      "http://localhost/api/seasons/season-1-3588af22",
    );
    expect(postUnpublishSlugHit.status).toBe(200);
    expect(postUnpublishSlugHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(postUnpublishSlugHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await postUnpublishSlugHit.text()).not.toContain(champSlug);

    // 6b. F-018 (blocked slug PUT): While UUID repair's canonical slug PUT is blocked in flight,
    //     neither seasons/index.json nor the stale slug bundle is exposed to concurrent UUID or slug
    //     readers; once released, both concurrent and subsequent reads exclude the unpublished championship.
    await store.put(s1BundleKey, publishedS1Bundle!.body);
    await store.delete(PROJECTION_KEYS.seasonsIndex);
    const blockedSlugPutGate = { entered: () => {}, release: () => {} };
    const blockedSlugPutEntered = new Promise<void>((resolve) => {
      blockedSlugPutGate.entered = resolve;
    });
    const blockedSlugPutReleased = new Promise<void>((resolve) => {
      blockedSlugPutGate.release = resolve;
    });
    let slugPutBlockedOnce = false;
    const blockingSlugPutStore: PublicProjectionStore = {
      ...store,
      async put(key: string, body: string) {
        if (key === s1BundleKey && !slugPutBlockedOnce) {
          slugPutBlockedOnce = true;
          blockedSlugPutGate.entered();
          await blockedSlugPutReleased;
        }
        return store.put(key, body);
      },
    };
    const blockingUuidSeasonsApp = createSeasonRoutes(db, {
      ...wakeOpts,
      store: blockingSlugPutStore,
    });
    const repairReqPromise = Promise.resolve(
      blockingUuidSeasonsApp.request(`http://localhost/api/seasons/${s1Uuid}`),
    );
    await blockedSlugPutEntered;
    let concurrentUuidPromise: Promise<Response>;
    let concurrentSlugPromise: Promise<Response>;
    try {
      // Index has NOT been published yet and stale canonical slug bundle has already been purged.
      expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
      expect(await store.get(s1BundleKey)).toBeNull();
      expect(await tryReadPublicSeasonBundleByIdOrSlugFromStore(s1Uuid, { store })).toBeNull();
      expect(
        await tryReadPublicSeasonBundleByIdOrSlugFromStore("season-1-3588af22", { store }),
      ).toBeNull();
      const wakesBeforeConcurrent = wakes;
      concurrentUuidPromise = Promise.resolve(
        dbSeasonsApp.request(`http://localhost/api/seasons/${s1Uuid}`),
      );
      concurrentSlugPromise = Promise.resolve(
        dbSeasonsApp.request("http://localhost/api/seasons/season-1-3588af22"),
      );
      const concurrentDeadline = Date.now() + 3_000;
      while (wakes < wakesBeforeConcurrent + 2 && Date.now() < concurrentDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(wakes).toBe(wakesBeforeConcurrent + 2);
    } finally {
      blockedSlugPutGate.release();
    }
    const [repairRes, concurrentUuidRes, concurrentSlugRes] = await Promise.all([
      repairReqPromise,
      concurrentUuidPromise!,
      concurrentSlugPromise!,
    ]);
    for (const res of [repairRes, concurrentUuidRes, concurrentSlugRes]) {
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain(champSlug);
    }
    const afterBlockedUuidHit = await zeroSeasonsApp.request(`http://localhost/api/seasons/${s1Uuid}`);
    expect(afterBlockedUuidHit.status).toBe(200);
    expect(afterBlockedUuidHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await afterBlockedUuidHit.text()).not.toContain(champSlug);
    const afterBlockedSlugHit = await zeroSeasonsApp.request(
      "http://localhost/api/seasons/season-1-3588af22",
    );
    expect(afterBlockedSlugHit.status).toBe(200);
    expect(afterBlockedSlugHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await afterBlockedSlugHit.text()).not.toContain(champSlug);

    // 6b-ii. F-018 (bundle UUID blocked slug PUT): GET /api/seasons/bundle?season=<uuid> must also
    //        purge the stale canonical slug bundle BEFORE starting store.put, even though VALID_SLUG_RE
    //        accepts lowercase UUIDs.
    await store.put(s1BundleKey, publishedS1Bundle!.body);
    await store.delete(PROJECTION_KEYS.seasonsIndex);
    const blockedBundlePutGate = { entered: () => {}, release: () => {} };
    const blockedBundlePutEntered = new Promise<void>((resolve) => {
      blockedBundlePutGate.entered = resolve;
    });
    const blockedBundlePutReleased = new Promise<void>((resolve) => {
      blockedBundlePutGate.release = resolve;
    });
    let bundleSlugPutBlockedOnce = false;
    const blockingBundlePutStore: PublicProjectionStore = {
      ...store,
      async put(key: string, body: string) {
        if (key === s1BundleKey && !bundleSlugPutBlockedOnce) {
          bundleSlugPutBlockedOnce = true;
          blockedBundlePutGate.entered();
          await blockedBundlePutReleased;
        }
        return store.put(key, body);
      },
    };
    const blockingBundleSeasonsApp = createSeasonRoutes(db, {
      ...wakeOpts,
      store: blockingBundlePutStore,
    });
    const bundleRepairPromise = Promise.resolve(
      blockingBundleSeasonsApp.request(`http://localhost/api/seasons/bundle?season=${s1Uuid}`),
    );
    await blockedBundlePutEntered;
    let concurrentBundleSlugPromise: Promise<Response>;
    try {
      expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
      expect(await store.get(s1BundleKey)).toBeNull();
      expect(
        await tryReadPublicSeasonBundleByIdOrSlugFromStore("season-1-3588af22", { store }),
      ).toBeNull();
      const wakesBeforeBundleConcurrent = wakes;
      concurrentBundleSlugPromise = Promise.resolve(
        dbSeasonsApp.request("http://localhost/api/seasons/season-1-3588af22"),
      );
      const bundleConcurrentDeadline = Date.now() + 3_000;
      while (wakes < wakesBeforeBundleConcurrent + 1 && Date.now() < bundleConcurrentDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(wakes).toBe(wakesBeforeBundleConcurrent + 1);
    } finally {
      blockedBundlePutGate.release();
    }
    const [bundleRepairRes, concurrentBundleSlugRes] = await Promise.all([
      bundleRepairPromise,
      concurrentBundleSlugPromise!,
    ]);
    for (const res of [bundleRepairRes, concurrentBundleSlugRes]) {
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain(champSlug);
    }
    const afterBundleBlockedSlugHit = await zeroSeasonsApp.request(
      "http://localhost/api/seasons/season-1-3588af22",
    );
    expect(afterBundleBlockedSlugHit.status).toBe(200);
    expect(afterBundleBlockedSlugHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await afterBundleBlockedSlugHit.text()).not.toContain(champSlug);
    const afterBundleBlockedUuidHit = await zeroSeasonsApp.request(
      `http://localhost/api/seasons/${s1Uuid}`,
    );
    expect(afterBundleBlockedUuidHit.status).toBe(200);
    expect(afterBundleBlockedUuidHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await afterBundleBlockedUuidHit.text()).not.toContain(champSlug);

    // 6c. F-018 (rejected slug PUT): If replacing the stale canonical slug bundle fails, the
    //     fresh PostgreSQL response is preserved, the stale slug bundle is deleted, seasons/index.json
    //     is NOT published, and subsequent UUID and slug requests exclude the unpublished championship.
    await store.put(s1BundleKey, publishedS1Bundle!.body);
    await store.delete(PROJECTION_KEYS.seasonsIndex);
    const rejectingSlugPutStore: PublicProjectionStore = {
      ...store,
      async put(key: string, body: string) {
        if (key === s1BundleKey) {
          throw new Error("Simulated canonical slug PUT rejection");
        }
        return store.put(key, body);
      },
    };
    const rejectingUuidSeasonsApp = createSeasonRoutes(db, {
      ...wakeOpts,
      store: rejectingSlugPutStore,
    });
    const rejectedPutUuidRes = await rejectingUuidSeasonsApp.request(
      `http://localhost/api/seasons/${s1Uuid}`,
    );
    expect(rejectedPutUuidRes.status).toBe(200);
    expect(rejectedPutUuidRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(await rejectedPutUuidRes.text()).not.toContain(champSlug);
    expect(await store.get(s1BundleKey)).toBeNull();
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
    expect(await tryReadPublicSeasonBundleByIdOrSlugFromStore(s1Uuid, { store })).toBeNull();
    expect(
      await tryReadPublicSeasonBundleByIdOrSlugFromStore("season-1-3588af22", { store }),
    ).toBeNull();
    const afterRejectedSlugRes = await dbSeasonsApp.request(
      "http://localhost/api/seasons/season-1-3588af22",
    );
    expect(afterRejectedSlugRes.status).toBe(200);
    expect(await afterRejectedSlugRes.text()).not.toContain(champSlug);
    const afterRejectedUuidRes = await zeroSeasonsApp.request(
      `http://localhost/api/seasons/${s1Uuid}`,
    );
    expect(afterRejectedUuidRes.status).toBe(200);
    expect(afterRejectedUuidRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await afterRejectedUuidRes.text()).not.toContain(champSlug);

    // 6c-ii. F-022 (games-first & index-first with stale slug fixture): Neither first-page
    //        GET /api/seasons/<uuid>/games nor independent GET /api/seasons can republish
    //        seasons/index.json pointing to an unvalidated stale by-slug dashboard.
    await store.put(s1BundleKey, publishedS1Bundle!.body);
    await store.delete(PROJECTION_KEYS.seasonsIndex);
    const gamesFirstRes = await dbSeasonsApp.request(`http://localhost/api/seasons/${s1Uuid}/games`);
    expect(gamesFirstRes.status).toBe(200);
    expect(gamesFirstRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    const afterGamesFirstUuidHit = await zeroSeasonsApp.request(
      `http://localhost/api/seasons/${s1Uuid}`,
    );
    expect(afterGamesFirstUuidHit.status).toBe(200);
    expect(afterGamesFirstUuidHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await afterGamesFirstUuidHit.text()).not.toContain(champSlug);
    const afterGamesFirstSlugHit = await zeroSeasonsApp.request(
      "http://localhost/api/seasons/season-1-3588af22",
    );
    expect(afterGamesFirstSlugHit.status).toBe(200);
    expect(afterGamesFirstSlugHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await afterGamesFirstSlugHit.text()).not.toContain(champSlug);

    await store.put(s1BundleKey, publishedS1Bundle!.body);
    await store.delete(PROJECTION_KEYS.seasonsIndex);
    const indexFirstRes = await dbSeasonsApp.request("http://localhost/api/seasons");
    expect(indexFirstRes.status).toBe(200);
    expect(indexFirstRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    // Independent index rebuild purged the unvalidated stale slug bundle before publishing index.json.
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).not.toBeNull();
    expect(await store.get(s1BundleKey)).toBeNull();
    expect(await tryReadPublicSeasonBundleByIdOrSlugFromStore(s1Uuid, { store })).toBeNull();
    expect(
      await tryReadPublicSeasonBundleByIdOrSlugFromStore("season-1-3588af22", { store }),
    ).toBeNull();
    const afterIndexFirstUuidRes = await dbSeasonsApp.request(
      `http://localhost/api/seasons/${s1Uuid}`,
    );
    expect(afterIndexFirstUuidRes.status).toBe(200);
    expect(afterIndexFirstUuidRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(await afterIndexFirstUuidRes.text()).not.toContain(champSlug);
    const afterIndexFirstSlugHit = await zeroSeasonsApp.request(
      "http://localhost/api/seasons/season-1-3588af22",
    );
    expect(afterIndexFirstSlugHit.status).toBe(200);
    expect(afterIndexFirstSlugHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await afterIndexFirstSlugHit.text()).not.toContain(champSlug);

    // 6d. F-021: Repeated/persistent season enumeration failures during player_visibility_changed
    //     after deleting a visible owner must still purge non-default by-slug bundles (using the
    //     cached seasons/index.json before deleting it) and keep both direct slug and UUID reads
    //     incapable of serving stale deleted owner identities before background retry.
    const visibleOwnerId = "season-owner-visibility-test";
    const visibleOwnerPublicId = "44444444-4444-4444-8444-444444444499";
    const visibleOwnerAgentId = "44444444-4444-4444-8444-444444444498";
    await db.insert(schema.users).values({
      id: visibleOwnerId,
      publicId: visibleOwnerPublicId,
      displayName: "Season Visible Owner",
      handle: "seasonvisibleowner",
    });
    await db.insert(schema.agentProfiles).values({
      id: visibleOwnerAgentId,
      userId: visibleOwnerId,
      name: "Season Champion Agent",
      personality: "Measured",
      personaKey: "honest",
    });
    await db.insert(schema.seasonHonors).values({
      id: "honor-s1-visibility-test",
      seasonId: s1Uuid,
      agentChampionAgentProfileId: visibleOwnerAgentId,
      agentChampionOwnerId: visibleOwnerId,
      agentChampionNameSnapshot: "Season Champion Agent",
      agentChampionOwnerNameSnapshot: "Season Visible Owner",
      agentChampionPoints: 42,
      architectChampionOwnerId: visibleOwnerId,
      architectChampionOwnerNameSnapshot: "Season Visible Owner",
      architectChampionPointsHundredths: 4200,
      architectContributions: [],
    });
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "season_changed", seasonId: s1Uuid, seasonSlug: "season-1-3588af22" },
      { store },
    );
    const warmedOwnerBundleRaw = await store.get(s1BundleKey);
    expect(warmedOwnerBundleRaw).not.toBeNull();
    const warmedOwnerUuidRes = await zeroSeasonsApp.request(
      `http://localhost/api/seasons/${s1Uuid}`,
    );
    expect(warmedOwnerUuidRes.status).toBe(200);
    expect(warmedOwnerUuidRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    const warmedOwnerUuidText = await warmedOwnerUuidRes.text();
    expect(warmedOwnerUuidText).toContain("Season Visible Owner");
    expect(warmedOwnerUuidText).toContain("seasonvisibleowner");

    // Soft-delete the owner and reject EVERY schema.seasons query (both refreshPublicProjectionsForTransition
    // and invalidateStaleKeysAfterFailure) so DB enumeration is completely unavailable.
    await db
      .update(schema.users)
      .set({ deletedAt: "2026-12-08T00:00:00.000Z" })
      .where(eq(schema.users.id, visibleOwnerId));
    let persistentSeasonQueryFailures = 0;
    const rejectSeasonQueries = <T extends Pick<DrizzleDB, "select">>(connection: T) => new Proxy(connection, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: Parameters<DrizzleDB["select"]>) => {
            const builder = target.select(...args);
            return new Proxy(builder, {
              get(bTarget, bProp, bReceiver) {
                if (bProp === "from") {
                  return (table: unknown) => {
                    if (table === schema.seasons) {
                      persistentSeasonQueryFailures += 1;
                      throw new Error("Simulated persistent schema.seasons enumeration failure");
                    }
                    return bTarget.from(table as Parameters<typeof bTarget.from>[0]);
                  };
                }
                return Reflect.get(bTarget, bProp, bReceiver);
              },
            });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    // Refresh enumerates inside an advisory-locked transaction. Failure cleanup
    // can also enumerate on the original connection. Exercise both.
    const alwaysFailSeasonsQueryDb = new Proxy(rejectSeasonQueries(db), {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return (run: Parameters<DrizzleDB["transaction"]>[0]) =>
            target.transaction((tx) => run(rejectSeasonQueries(tx)));
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    await refreshPublicProjectionsBestEffort(
      alwaysFailSeasonsQueryDb,
      {
        kind: "player_visibility_changed",
        userId: visibleOwnerId,
        userPublicId: visibleOwnerPublicId,
        previousHandle: "seasonvisibleowner",
        agentIds: [visibleOwnerAgentId],
      },
      { store },
    );
    expect(persistentSeasonQueryFailures).toBeGreaterThanOrEqual(2);
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
    expect(await store.get(PROJECTION_KEYS.seasonsDefaultBundle)).toBeNull();
    expect(await store.get(s1BundleKey)).toBeNull();

    // Even if a stale non-default slug object survived while seasons/index.json is absent,
    // neither direct slug reads nor UUID reads accept it without a valid seasons/index.json gate.
    await store.put(s1BundleKey, warmedOwnerBundleRaw!.body);
    expect(await tryReadPublicSeasonBundleByIdOrSlugFromStore(s1Uuid, { store })).toBeNull();
    expect(
      await tryReadPublicSeasonBundleByIdOrSlugFromStore("season-1-3588af22", { store }),
    ).toBeNull();

    const postDeleteOwnerSlugRes = await dbSeasonsApp.request(
      "http://localhost/api/seasons/season-1-3588af22",
    );
    expect(postDeleteOwnerSlugRes.status).toBe(200);
    expect(postDeleteOwnerSlugRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    const postDeleteOwnerSlugText = await postDeleteOwnerSlugRes.text();
    expect(postDeleteOwnerSlugText).not.toContain("Season Visible Owner");
    expect(postDeleteOwnerSlugText).not.toContain("seasonvisibleowner");

    const postDeleteOwnerUuidRes = await zeroSeasonsApp.request(
      `http://localhost/api/seasons/${s1Uuid}`,
    );
    expect(postDeleteOwnerUuidRes.status).toBe(200);
    expect(postDeleteOwnerUuidRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    const postDeleteOwnerUuidText = await postDeleteOwnerUuidRes.text();
    expect(postDeleteOwnerUuidText).not.toContain("Season Visible Owner");
    expect(postDeleteOwnerUuidText).not.toContain("seasonvisibleowner");

    // 6e. F-025: Readers MUST validate seasons/index.json BEFORE fetching any by-slug or default
    //     bundle so a concurrent index rebuild that purges a surviving stale bundle and publishes
    //     a fresh index can never validate pre-purge stale bundle bytes.
    const exerciseConcurrentIndexRebuildInterleaving = async (
      label: string,
      staleKey: string,
      invokeReader: (interleavingStore: PublicProjectionStore) => Promise<string | null>,
    ) => {
      await store.put(staleKey, warmedOwnerBundleRaw!.body);
      await store.delete(PROJECTION_KEYS.seasonsIndex);
      const getOrder: string[] = [];
      let indexGetDelayedOnce = false;
      const indexGate = { entered: () => {}, release: () => {} };
      const indexEntered = new Promise<void>((resolve) => {
        indexGate.entered = resolve;
      });
      const indexReleased = new Promise<void>((resolve) => {
        indexGate.release = resolve;
      });
      const interleavingStore: PublicProjectionStore = {
        ...store,
        async get(key: string) {
          getOrder.push(key);
          if (key === PROJECTION_KEYS.seasonsIndex && !indexGetDelayedOnce) {
            indexGetDelayedOnce = true;
            indexGate.entered();
            await indexReleased;
          }
          return store.get(key);
        },
      };

      const readerPromise = invokeReader(interleavingStore);
      await indexEntered;
      try {
        // Before index GET returns, no bundle GET may have been issued yet!
        expect(getOrder, `${label}: seasons/index.json must be read before bundle`).toEqual([
          PROJECTION_KEYS.seasonsIndex,
        ]);
        // Concurrent independent index rebuild purges stale bundle and publishes fresh index.
        await readPublicSeasonsIndexSnapshot(db, { store });
        expect(await store.get(PROJECTION_KEYS.seasonsIndex)).not.toBeNull();
        expect(await store.get(staleKey)).toBeNull();
      } finally {
        indexGate.release();
      }
      const readerResult = await readerPromise;
      expect(readerResult ?? "", `${label}: must never return deleted owner`).not.toContain(
        "Season Visible Owner",
      );
      expect(readerResult ?? "", `${label}: must never return deleted owner handle`).not.toContain(
        "seasonvisibleowner",
      );
      expect(getOrder[0], `${label}: first store GET must be seasons/index.json`).toBe(
        PROJECTION_KEYS.seasonsIndex,
      );
    };

    await exerciseConcurrentIndexRebuildInterleaving(
      "tryReadPublicSeasonBundleFromStore(slug)",
      s1BundleKey,
      async (s) => {
        const res = await tryReadPublicSeasonBundleFromStore("season-1-3588af22", { store: s });
        return res ? JSON.stringify(res) : null;
      },
    );
    await exerciseConcurrentIndexRebuildInterleaving(
      "tryReadPublicSeasonBundleByIdOrSlugFromStore(slug)",
      s1BundleKey,
      async (s) => {
        const res = await tryReadPublicSeasonBundleByIdOrSlugFromStore("season-1-3588af22", {
          store: s,
        });
        return res ? JSON.stringify(res) : null;
      },
    );
    await exerciseConcurrentIndexRebuildInterleaving(
      "readPublicSeasonBundleSnapshot(slug)",
      s1BundleKey,
      async (s) => {
        const res = await readPublicSeasonBundleSnapshot(db, "season-1-3588af22", { store: s });
        expect(res.source).toBe("miss");
        return res.body;
      },
    );
    await exerciseConcurrentIndexRebuildInterleaving(
      "readPublicSeasonBundleSnapshot(default)",
      PROJECTION_KEYS.seasonsDefaultBundle,
      async (s) => {
        const res = await readPublicSeasonBundleSnapshot(db, null, { store: s });
        expect(res.source).toBe("miss");
        return res.body;
      },
    );

    // F-030: Extend index-first ordering regression to tryReadSeasonReceiptTotalsFromStore so
    // stale receipt totals cannot be fetched before seasons/index.json validation completes.
    const s1TotalsKey = PROJECTION_KEYS.seasonReceiptTotalsBySlug("season-1-3588af22");
    const staleTotalsBody = JSON.stringify({
      schemaVersion: 1,
      generatedAt: "2026-12-03T00:00:00.000Z",
      seasonId: s1Uuid,
      seasonSlug: "season-1-3588af22",
      totalsByAgent: { "stale-agent-id": 9999 },
    });
    await store.put(s1TotalsKey, staleTotalsBody);
    await store.delete(PROJECTION_KEYS.seasonsIndex);
    const totalsGetOrder: string[] = [];
    let totalsIndexDelayedOnce = false;
    const totalsIndexGate = { entered: () => {}, release: () => {} };
    const totalsIndexEntered = new Promise<void>((resolve) => {
      totalsIndexGate.entered = resolve;
    });
    const totalsIndexReleased = new Promise<void>((resolve) => {
      totalsIndexGate.release = resolve;
    });
    const totalsInterleavingStore: PublicProjectionStore = {
      ...store,
      async get(key: string) {
        totalsGetOrder.push(key);
        if (key === PROJECTION_KEYS.seasonsIndex && !totalsIndexDelayedOnce) {
          totalsIndexDelayedOnce = true;
          totalsIndexGate.entered();
          await totalsIndexReleased;
        }
        return store.get(key);
      },
    };
    const delayedTotalsPromise = tryReadSeasonReceiptTotalsFromStore("season-1-3588af22", {
      store: totalsInterleavingStore,
    });
    await totalsIndexEntered;
    try {
      expect(totalsGetOrder).toEqual([PROJECTION_KEYS.seasonsIndex]);
      await readPublicSeasonsIndexSnapshot(db, { store });
      expect(await store.get(PROJECTION_KEYS.seasonsIndex)).not.toBeNull();
      expect(await store.get(s1TotalsKey)).toBeNull();
    } finally {
      totalsIndexGate.release();
    }
    expect(await delayedTotalsPromise).toBeNull();
    expect(totalsGetOrder[0]).toBe(PROJECTION_KEYS.seasonsIndex);

    // 6f. F-027: A queued independent index miss waiting behind a blocked canonical repair
    //     rechecks seasons/index.json under the "season-bundle" lock and reuses the fresh index
    //     without evicting the newly rebuilt canonical bundle.
    await store.delete(s1BundleKey);
    await store.delete(PROJECTION_KEYS.seasonsIndex);
    const queuedRepairGate = { entered: () => {}, release: () => {} };
    const queuedRepairEntered = new Promise<void>((resolve) => {
      queuedRepairGate.entered = resolve;
    });
    const queuedRepairReleased = new Promise<void>((resolve) => {
      queuedRepairGate.release = resolve;
    });
    let queuedRepairBlockedOnce = false;
    const queuedRepairStore: PublicProjectionStore = {
      ...store,
      async put(key: string, body: string) {
        if (key === s1BundleKey && !queuedRepairBlockedOnce) {
          queuedRepairBlockedOnce = true;
          queuedRepairGate.entered();
          await queuedRepairReleased;
        }
        return store.put(key, body);
      },
    };
    const queuedRepairApp = createSeasonRoutes(db, { store: queuedRepairStore });
    const queuedRepairPromise = Promise.resolve(
      queuedRepairApp.request(`http://localhost/api/seasons/${s1Uuid}`),
    );
    await queuedRepairEntered;
    let queuedIndexEnteredLock = false;
    const lockObservingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return (...args: Parameters<DrizzleDB["transaction"]>) => {
            queuedIndexEnteredLock = true;
            return target.transaction(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const queuedIndexPromise = readPublicSeasonsIndexSnapshot(lockObservingDb, { store });
    try {
      const waitDeadline = Date.now() + 3_000;
      while (!queuedIndexEnteredLock && Date.now() < waitDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(queuedIndexEnteredLock).toBe(true);
    } finally {
      queuedRepairGate.release();
    }
    const [queuedRepairRes, queuedIndexRes] = await Promise.all([
      queuedRepairPromise,
      queuedIndexPromise,
    ]);
    expect(queuedRepairRes.status).toBe(200);
    expect(queuedIndexRes.data.seasons.some((s) => s.id === s1Uuid)).toBe(true);
    // The newly rebuilt canonical slug bundle MUST still be present so the next dashboard read is an S3 hit.
    expect(await store.get(s1BundleKey)).not.toBeNull();
    const afterQueuedIndexHit = await zeroSeasonsApp.request(`http://localhost/api/seasons/${s1Uuid}`);
    expect(afterQueuedIndexHit.status).toBe(200);
    expect(afterQueuedIndexHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(afterQueuedIndexHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // 6g. F-026: Failed game_hidden invalidation with persistent schema.seasons lookup failures
    //     must invalidate seasons/index.json and cached season bundles under lock so hidden season
    //     games cannot remain visible via slug, UUID, first-page games, or bundle endpoints before retry.
    const hiddenSeasonGameId = "55555555-5555-4555-8555-555555555551";
    const hiddenSeasonGameSlug = "secret-season-game-hide";
    await db.insert(schema.games).values({
      id: hiddenSeasonGameId,
      slug: hiddenSeasonGameSlug,
      seasonId: s1Uuid,
      gameKind: "influence",
      status: "completed",
      config: PUBLIC_CONFIG,
      createdAt: "2026-12-03T18:00:00.000Z",
    });
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "season_changed", seasonId: s1Uuid, seasonSlug: "season-1-3588af22" },
      { store },
    );
    const warmedHiddenGamesHit = await zeroSeasonsApp.request(
      `http://localhost/api/seasons/${s1Uuid}/games`,
    );
    expect(warmedHiddenGamesHit.status).toBe(200);
    expect(warmedHiddenGamesHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await warmedHiddenGamesHit.text()).toContain(hiddenSeasonGameSlug);

    // Commit hiddenAt and run game_hidden with persistent schema.seasons query failures.
    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-09T00:00:00.000Z" })
      .where(eq(schema.games.id, hiddenSeasonGameId));
    const failuresBeforeHide = persistentSeasonQueryFailures;
    await refreshPublicProjectionsBestEffort(
      alwaysFailSeasonsQueryDb,
      {
        kind: "game_hidden",
        gameId: hiddenSeasonGameId,
        gameSlug: hiddenSeasonGameSlug,
        seasonId: s1Uuid,
      },
      { store },
    );
    expect(persistentSeasonQueryFailures).toBeGreaterThanOrEqual(failuresBeforeHide + 2);
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
    expect(await store.get(PROJECTION_KEYS.seasonsDefaultBundle)).toBeNull();
    expect(await store.get(s1BundleKey)).toBeNull();

    const postHideUuidGamesRes = await dbSeasonsApp.request(
      `http://localhost/api/seasons/${s1Uuid}/games`,
    );
    expect(postHideUuidGamesRes.status).toBe(200);
    expect(postHideUuidGamesRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(await postHideUuidGamesRes.text()).not.toContain(hiddenSeasonGameSlug);

    for (const url of [
      "http://localhost/api/seasons/season-1-3588af22/games",
      `http://localhost/api/seasons/${s1Uuid}`,
      "http://localhost/api/seasons/season-1-3588af22",
      `http://localhost/api/seasons/bundle?season=${s1Uuid}`,
    ]) {
      const res = await zeroSeasonsApp.request(url);
      expect(res.status, `post-hide ${url}`).toBe(200);
      expect(res.headers.get(PROJECTION_HEADER), `post-hide ${url}`).toBe("hit");
      const text = await res.text();
      expect(text, `post-hide ${url} must exclude hidden game slug`).not.toContain(
        hiddenSeasonGameSlug,
      );
      expect(text, `post-hide ${url} must exclude hidden game id`).not.toContain(
        hiddenSeasonGameId,
      );
    }

    // 6g-ii. F-031: Cover empty schema.seasons lookup (no-valid-slug branch) and throwing
    //        resolveGameContext lookup for both game_hidden and game_completed fallbacks.
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "season_changed", seasonId: s1Uuid, seasonSlug: "season-1-3588af22" },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).not.toBeNull();
    expect(await store.get(s1BundleKey)).not.toBeNull();
    expect(await store.get(s1TotalsKey)).not.toBeNull();
    const emptySeasonsSelectDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: Parameters<DrizzleDB["select"]>) => {
            const builder = target.select(...args);
            return new Proxy(builder, {
              get(bTarget, bProp, bReceiver) {
                if (bProp === "from") {
                  return (table: unknown) => {
                    if (table === schema.seasons) {
                      const emptyChain = {
                        where: () => emptyChain,
                        orderBy: () => emptyChain,
                        limit: () => Promise.resolve([]),
                        then: (
                          onFulfilled?: (v: unknown[]) => unknown,
                          onRejected?: (e: unknown) => unknown,
                        ) => Promise.resolve([]).then(onFulfilled, onRejected),
                      };
                      return emptyChain;
                    }
                    return bTarget.from(table as Parameters<typeof bTarget.from>[0]);
                  };
                }
                return Reflect.get(bTarget, bProp, bReceiver);
              },
            });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const failingPutForFallbackStore: PublicProjectionStore = {
      ...store,
      async put() {
        throw new Error("Simulated transition refresh failure");
      },
    };
    await refreshPublicProjectionsBestEffort(
      emptySeasonsSelectDb,
      {
        kind: "game_completed",
        gameId: hiddenSeasonGameId,
        gameSlug: hiddenSeasonGameSlug,
        seasonId: s1Uuid,
      },
      { store: failingPutForFallbackStore },
    );
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
    expect(await store.get(PROJECTION_KEYS.seasonsDefaultBundle)).toBeNull();
    expect(await store.get(s1BundleKey)).toBeNull();
    expect(await store.get(s1TotalsKey)).toBeNull();

    // Re-warm and exercise throwing resolveGameContext (schema.games select throws) on game_completed.
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "season_changed", seasonId: s1Uuid, seasonSlug: "season-1-3588af22" },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).not.toBeNull();
    expect(await store.get(s1BundleKey)).not.toBeNull();
    expect(await store.get(s1TotalsKey)).not.toBeNull();
    const throwingGameContextDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: Parameters<DrizzleDB["select"]>) => {
            const builder = target.select(...args);
            return new Proxy(builder, {
              get(bTarget, bProp, bReceiver) {
                if (bProp === "from") {
                  return (table: unknown) => {
                    if (table === schema.games) {
                      throw new Error("Simulated resolveGameContext games lookup failure");
                    }
                    return bTarget.from(table as Parameters<typeof bTarget.from>[0]);
                  };
                }
                return Reflect.get(bTarget, bProp, bReceiver);
              },
            });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    await refreshPublicProjectionsBestEffort(
      throwingGameContextDb,
      {
        kind: "game_completed",
        gameId: hiddenSeasonGameId,
        gameSlug: hiddenSeasonGameSlug,
      },
      { store: failingPutForFallbackStore },
    );
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
    expect(await store.get(PROJECTION_KEYS.seasonsDefaultBundle)).toBeNull();
    expect(await store.get(s1BundleKey)).toBeNull();
    expect(await store.get(s1TotalsKey)).toBeNull();

    // 6h. F-028 & F-029: Active-season receipt misses restore the canonical season bundle,
    //     receipt totals, and seasons/index.json so the second HTTP request and MCP zero-wake
    //     read both hit S3 with 0 DB queries; AND if stale receipt totals cannot be overwritten
    //     or confirmed deleted, seasons/index.json is withheld so stale points never become readable.
    const receiptGameId = "66666666-6666-4666-8666-666666666661";
    const receiptGameSlug = "active-season-receipt-recovery";
    const receiptAgentId = "66666666-6666-4666-8666-666666666662";
    const receiptRevId = "66666666-6666-4666-8666-666666666663";
    await db.insert(schema.games).values({
      id: receiptGameId,
      slug: receiptGameSlug,
      seasonId: s2Uuid,
      gameKind: "influence",
      status: "completed",
      config: PUBLIC_CONFIG,
      createdAt: "2026-12-05T00:00:00.000Z",
    });
    await db.insert(schema.agentProfiles).values({
      id: receiptAgentId,
      userId: "admin-1",
      name: "Receipt Agent",
      personality: "Analytical",
      personaKey: "strategic",
    });
    await db.insert(schema.agentRevisions).values({
      id: receiptRevId,
      agentProfileId: receiptAgentId,
      ordinal: 1,
      trigger: "profile_create",
      magnitude: "initial",
      fingerprint: "fp-active-season-receipt",
      behaviorSnapshot: await storeJson({}),
      effectiveRuntimeSnapshot: await storeJson({}),
      revisionPolicyVersion: "v1",
    });
    await db.insert(schema.competitionReceipts).values({
      id: "66666666-6666-4666-8666-666666666664",
      seasonId: s2Uuid,
      gameId: receiptGameId,
      ownerId: "admin-1",
      agentProfileId: receiptAgentId,
      agentRevisionId: receiptRevId,
      ownerDisplayNameSnapshot: "House Curator",
      agentNameSnapshot: "Receipt Agent",
      eligibilityStatus: "eligible",
      lobbySize: 6,
      placement: 1,
      basePoints: 10,
      fieldBonus: 2,
      totalPoints: 12,
      scoringPolicyVersion: "season-scoring-v1",
      earnedAt: "2026-12-05T01:00:00.000Z",
    });

    // Warm receipt once, then invalidate seasons/index.json and the active season bundle.
    const initialReceiptRes = await dbSeasonsApp.request(
      `http://localhost/api/seasons/${s2Slug}/games/${receiptGameSlug}/receipts`,
    );
    expect(initialReceiptRes.status).toBe(200);
    await store.delete(PROJECTION_KEYS.seasonsIndex);
    await store.delete(PROJECTION_KEYS.seasonBundleBySlug(s2Slug));

    // F-028: First post-invalidation HTTP receipt request repairs bundle + totals + index;
    // second HTTP request AND MCP zero-wake read both hit S3 with 0 DB queries!
    const repairReceiptRes = await dbSeasonsApp.request(
      `http://localhost/api/seasons/${s2Slug}/games/${receiptGameSlug}/receipts`,
    );
    expect(repairReceiptRes.status).toBe(200);
    expect(repairReceiptRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    const hitReceiptRes = await zeroSeasonsApp.request(
      `http://localhost/api/seasons/${s2Slug}/games/${receiptGameSlug}/receipts`,
    );
    expect(hitReceiptRes.status).toBe(200);
    expect(hitReceiptRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitReceiptRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const hitReceiptBody = (await hitReceiptRes.json()) as {
      receipts: Array<{ agentId: string; seasonTotalPoints: number }>;
    };
    expect(hitReceiptBody.receipts[0]).toMatchObject({
      agentId: receiptAgentId,
      seasonTotalPoints: 12,
    });
    const mcpZeroWakeReceipts = await tryZeroWakeReadSeasonGameReceipts(s2Slug, receiptGameSlug, {
      store,
    });
    expect(mcpZeroWakeReceipts).not.toBeNull();
    expect(mcpZeroWakeReceipts!.receipts[0]).toMatchObject({
      agentId: receiptAgentId,
      seasonTotalPoints: 12,
    });

    // F-029: Seed stale receipt totals with missing index and fail BOTH totals delete and totals
    // PUT while allowing bundle writes. seasons/index.json MUST remain withheld so neither HTTP
    // nor MCP receipt readers can serve stale points.
    const s2TotalsKey = PROJECTION_KEYS.seasonReceiptTotalsBySlug(s2Slug);
    await store.put(
      s2TotalsKey,
      JSON.stringify({
        schemaVersion: 1,
        generatedAt: "2026-12-05T00:00:00.000Z",
        seasonId: s2Uuid,
        seasonSlug: s2Slug,
        totalsByAgent: { [receiptAgentId]: 9999 },
      }),
    );
    await store.delete(PROJECTION_KEYS.seasonsIndex);
    const failingTotalsStore: PublicProjectionStore = {
      ...store,
      async put(key: string, body: string) {
        if (key === s2TotalsKey) {
          throw new Error("Simulated receipt totals PUT failure");
        }
        return store.put(key, body);
      },
      async delete(key: string) {
        if (key === s2TotalsKey) {
          throw new Error("Simulated receipt totals DELETE failure");
        }
        return store.delete(key);
      },
    };
    await refreshPublicSeasonBundleSnapshot(db, s2Slug, { store: failingTotalsStore });
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
    expect(await tryReadSeasonReceiptTotalsFromStore(s2Slug, { store })).toBeNull();
    expect(await tryZeroWakeReadSeasonGameReceipts(s2Slug, receiptGameSlug, { store })).toBeNull();
    const postFailedTotalsHttpRes = await dbSeasonsApp.request(
      `http://localhost/api/seasons/${s2Slug}/games/${receiptGameSlug}/receipts`,
    );
    expect(postFailedTotalsHttpRes.status).toBe(200);
    expect(postFailedTotalsHttpRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    const postFailedTotalsBody = (await postFailedTotalsHttpRes.json()) as {
      receipts: Array<{ agentId: string; seasonTotalPoints: number }>;
    };
    expect(postFailedTotalsBody.receipts[0]).toMatchObject({
      agentId: receiptAgentId,
      seasonTotalPoints: 12,
    });

    // F-029 (existing index): Even when seasons/index.json already exists before a failed
    // totals PUT + DELETE, the failure path removes the existing index so stale totals cannot stay readable.
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).not.toBeNull();
    await store.put(
      s2TotalsKey,
      JSON.stringify({
        schemaVersion: 1,
        generatedAt: "2026-12-05T00:00:00.000Z",
        seasonId: s2Uuid,
        seasonSlug: s2Slug,
        totalsByAgent: { [receiptAgentId]: 8888 },
      }),
    );
    await refreshPublicSeasonBundleSnapshot(db, s2Slug, { store: failingTotalsStore });
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
    expect(await tryReadSeasonReceiptTotalsFromStore(s2Slug, { store })).toBeNull();
    expect(await tryZeroWakeReadSeasonGameReceipts(s2Slug, receiptGameSlug, { store })).toBeNull();

    // 6i. F-032: When game_hidden resolves the season slug cleanly (leaving seasons/index.json
    //     out of the initial target set) and selective bundle PUT + DELETE failures leave the
    //     stale by-slug bundle behind, the locked cleanup MUST delete seasons/index.json so
    //     neither UUID nor slug requests can read the hidden game from the surviving stale bundle.
    const selectiveHideGameId = "77777777-7777-4777-8777-777777777761";
    const selectiveHideGameSlug = "selective-bundle-delete-fail-game";
    await db.insert(schema.games).values({
      id: selectiveHideGameId,
      slug: selectiveHideGameSlug,
      seasonId: s1Uuid,
      gameKind: "influence",
      status: "completed",
      config: PUBLIC_CONFIG,
      createdAt: "2026-12-03T19:00:00.000Z",
    });
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "season_changed", seasonId: s1Uuid, seasonSlug: "season-1-3588af22" },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).not.toBeNull();
    expect((await store.get(s1BundleKey))!.body).toContain(selectiveHideGameSlug);

    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-09T01:00:00.000Z" })
      .where(eq(schema.games.id, selectiveHideGameId));
    const selectiveBundleFailStore: PublicProjectionStore = {
      ...store,
      async put(key: string, body: string) {
        if (key === s1BundleKey) {
          throw new Error("Simulated selective canonical bundle PUT failure");
        }
        return store.put(key, body);
      },
      async delete(key: string) {
        if (key === s1BundleKey) {
          throw new Error("Simulated selective canonical bundle DELETE failure");
        }
        return store.delete(key);
      },
    };
    await refreshPublicProjectionsBestEffort(
      db,
      {
        kind: "game_hidden",
        gameId: selectiveHideGameId,
        gameSlug: selectiveHideGameSlug,
        seasonId: s1Uuid,
      },
      { store: selectiveBundleFailStore },
    );
    // Even though the stale canonical bundle survived its selective DELETE failure,
    // seasons/index.json was invalidated under the lock so both UUID and slug reads reject it.
    expect(await store.get(s1BundleKey)).not.toBeNull();
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
    expect(await tryReadPublicSeasonBundleByIdOrSlugFromStore(s1Uuid, { store })).toBeNull();
    expect(
      await tryReadPublicSeasonBundleByIdOrSlugFromStore("season-1-3588af22", { store }),
    ).toBeNull();

    const afterSelectiveFailUuidGames = await dbSeasonsApp.request(
      `http://localhost/api/seasons/${s1Uuid}/games`,
    );
    expect(afterSelectiveFailUuidGames.status).toBe(200);
    expect(afterSelectiveFailUuidGames.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(await afterSelectiveFailUuidGames.text()).not.toContain(selectiveHideGameSlug);
    const afterSelectiveFailSlugGames = await zeroSeasonsApp.request(
      "http://localhost/api/seasons/season-1-3588af22/games",
    );
    expect(afterSelectiveFailSlugGames.status).toBe(200);
    expect(afterSelectiveFailSlugGames.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await afterSelectiveFailSlugGames.text()).not.toContain(selectiveHideGameSlug);

    // 6j. F-033: When broad invalidation includes seasons/index.json, a one-shot initial index
    //     DELETE rejection followed by a persistent canonical bundle DELETE rejection MUST still
    //     retry deleting seasons/index.json under the same advisory lock so both UUID and slug
    //     reads return null.
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "season_changed", seasonId: s1Uuid, seasonSlug: "season-1-3588af22" },
      { store },
    );
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).not.toBeNull();
    expect(await store.get(s1BundleKey)).not.toBeNull();
    let indexDeleteAttempts = 0;
    const flakyInitialIndexDeleteStore: PublicProjectionStore = {
      ...store,
      async put() {
        throw new Error("Simulated broad invalidation refresh failure");
      },
      async delete(key: string) {
        if (key === PROJECTION_KEYS.seasonsIndex) {
          indexDeleteAttempts += 1;
          if (indexDeleteAttempts === 1) {
            throw new Error("Simulated transient initial seasons/index.json DELETE failure");
          }
        }
        if (key === s1BundleKey) {
          throw new Error("Simulated persistent canonical bundle DELETE failure");
        }
        return store.delete(key);
      },
    };
    await refreshPublicProjectionsBestEffort(
      db,
      {
        kind: "player_visibility_changed",
        userId: visibleOwnerId,
        userPublicId: visibleOwnerPublicId,
      },
      { store: flakyInitialIndexDeleteStore },
    );
    expect(indexDeleteAttempts).toBe(2);
    expect(await store.get(s1BundleKey)).not.toBeNull();
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
    expect(await tryReadPublicSeasonBundleByIdOrSlugFromStore(s1Uuid, { store })).toBeNull();
    expect(
      await tryReadPublicSeasonBundleByIdOrSlugFromStore("season-1-3588af22", { store }),
    ).toBeNull();

    // 6k. F-035: Every season bundle embeds publicQueue.todayGame, so hiding a free game MUST
    //     refresh unrelated finalized season bundles (happy path) AND purge them on failure so
    //     neither UUID nor slug /api/seasons/bundle lookups can serve the hidden game.
    const hiddenFreeTodayGameId = "88888888-8888-4888-8888-888888888861";
    const hiddenFreeTodayGameSlug = "secret-free-today-queue-game";
    const s0BundleKey = PROJECTION_KEYS.seasonBundleBySlug("season-0-543d919f");
    await db.insert(schema.games).values({
      id: hiddenFreeTodayGameId,
      slug: hiddenFreeTodayGameSlug,
      seasonId: s2Uuid,
      trackType: "free",
      gameKind: "influence",
      status: "waiting",
      config: PUBLIC_CONFIG,
      createdAt: "2026-12-09T12:00:00.000Z",
    });
    const warmedFinalizedBundleRes = await dbSeasonsApp.request(
      `http://localhost/api/seasons/bundle?season=${s0Uuid}`,
    );
    expect(warmedFinalizedBundleRes.status).toBe(200);
    expect(await warmedFinalizedBundleRes.text()).toContain(hiddenFreeTodayGameSlug);
    const warmedFinalizedSlugHit = await zeroSeasonsApp.request(
      "http://localhost/api/seasons/bundle?season=season-0-543d919f",
    );
    expect(warmedFinalizedSlugHit.status).toBe(200);
    expect(warmedFinalizedSlugHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await warmedFinalizedSlugHit.text()).toContain(hiddenFreeTodayGameSlug);

    // Happy-path game_hidden refreshes unrelated finalized season bundle too.
    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-09T13:00:00.000Z" })
      .where(eq(schema.games.id, hiddenFreeTodayGameId));
    await refreshPublicProjectionsForTransition(
      db,
      {
        kind: "game_hidden",
        gameId: hiddenFreeTodayGameId,
        gameSlug: hiddenFreeTodayGameSlug,
        seasonId: s2Uuid,
      },
      { store },
    );
    for (const bundleUrl of [
      `http://localhost/api/seasons/bundle?season=${s0Uuid}`,
      "http://localhost/api/seasons/bundle?season=season-0-543d919f",
    ]) {
      const res = await zeroSeasonsApp.request(bundleUrl);
      expect(res.status, `post-hide happy-path ${bundleUrl}`).toBe(200);
      expect(res.headers.get(PROJECTION_HEADER), `post-hide happy-path ${bundleUrl}`).toBe("hit");
      const text = await res.text();
      expect(text, `post-hide happy-path ${bundleUrl}`).not.toContain(hiddenFreeTodayGameSlug);
      expect(text, `post-hide happy-path ${bundleUrl}`).not.toContain(hiddenFreeTodayGameId);
    }

    // Failed game_hidden invalidates unrelated finalized season bundle too (even when owning season resolves).
    await db
      .update(schema.games)
      .set({ hiddenAt: null })
      .where(eq(schema.games.id, hiddenFreeTodayGameId));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "season_changed", seasonId: s0Uuid, seasonSlug: "season-0-543d919f" },
      { store },
    );
    expect((await store.get(s0BundleKey))!.body).toContain(hiddenFreeTodayGameSlug);
    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-09T14:00:00.000Z" })
      .where(eq(schema.games.id, hiddenFreeTodayGameId));
    await refreshPublicProjectionsBestEffort(
      db,
      {
        kind: "game_hidden",
        gameId: hiddenFreeTodayGameId,
        gameSlug: hiddenFreeTodayGameSlug,
        seasonId: s2Uuid,
      },
      { store: failingPutForFallbackStore },
    );
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
    expect(await store.get(s0BundleKey)).toBeNull();
    const postFailedHideFinalizedUuid = await dbSeasonsApp.request(
      `http://localhost/api/seasons/bundle?season=${s0Uuid}`,
    );
    expect(postFailedHideFinalizedUuid.status).toBe(200);
    expect(postFailedHideFinalizedUuid.headers.get(PROJECTION_HEADER)).toBe("miss");
    const postFailedHideFinalizedUuidText = await postFailedHideFinalizedUuid.text();
    expect(postFailedHideFinalizedUuidText).not.toContain(hiddenFreeTodayGameSlug);
    expect(postFailedHideFinalizedUuidText).not.toContain(hiddenFreeTodayGameId);
    const postFailedHideFinalizedSlug = await zeroSeasonsApp.request(
      "http://localhost/api/seasons/bundle?season=season-0-543d919f",
    );
    expect(postFailedHideFinalizedSlug.status).toBe(200);
    expect(postFailedHideFinalizedSlug.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await postFailedHideFinalizedSlug.text()).not.toContain(hiddenFreeTodayGameSlug);

    // 7. F-020: Championship invalidation serializes under the "season-bundle" advisory lock so
    //    an older pre-unpublish bundle PUT already in flight cannot overwrite the invalidation
    //    and resurrect an unpublished championship in public storage.
    await db
      .update(schema.championshipEvents)
      .set({ published: true })
      .where(eq(schema.championshipEvents.id, champId));
    await store.delete(s1BundleKey);
    await store.delete(PROJECTION_KEYS.seasonsIndex);

    const stalePutGate = { entered: () => {}, release: () => {} };
    const stalePutEntered = new Promise<void>((resolve) => {
      stalePutGate.entered = resolve;
    });
    const stalePutReleased = new Promise<void>((resolve) => {
      stalePutGate.release = resolve;
    });
    let blockedOnce = false;
    const blockingOlderWriterStore: PublicProjectionStore = {
      ...store,
      async put(key: string, body: string) {
        if (key === s1BundleKey && !blockedOnce) {
          blockedOnce = true;
          stalePutGate.entered();
          await stalePutReleased;
        }
        return store.put(key, body);
      },
    };
    const olderWriterPromise = readPublicSeasonBundleSnapshot(db, "season-1-3588af22", {
      store: blockingOlderWriterStore,
    });
    // Wait until older writer has read the published championship and is paused mid-PUT inside the lock.
    await stalePutEntered;

    // Admin unpublishes championship while older writer still holds the "season-bundle" lock.
    await db
      .update(schema.championshipEvents)
      .set({ published: false })
      .where(eq(schema.championshipEvents.id, champId));

    // Simulate a connection failure before the first lock. Invalidation must still
    // wait on the "season-bundle" lock held by the older writer.
    let failFirstTransaction = true;
    let invalidationEnteredLock = false;
    const failBeforeLockDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return (...args: Parameters<DrizzleDB["transaction"]>) => {
            if (failFirstTransaction) {
              failFirstTransaction = false;
              return Promise.reject(new Error("Simulated pre-lock transaction failure"));
            }
            invalidationEnteredLock = true;
            return target.transaction(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    let invalidationFinished = false;
    const failedRefreshPromise = refreshPublicProjectionsBestEffort(
      failBeforeLockDb,
      { kind: "championship_changed", eventId: champId },
      { store },
    ).finally(() => {
      invalidationFinished = true;
    });
    try {
      // Wait deterministically until invalidation has reached the "season-bundle" lock acquisition.
      const waitDeadline = Date.now() + 3_000;
      while (!invalidationEnteredLock && Date.now() < waitDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(invalidationEnteredLock).toBe(true);
      expect(invalidationFinished).toBe(false);
    } finally {
      stalePutGate.release();
      await Promise.all([olderWriterPromise, failedRefreshPromise]);
    }
    // Invalidation ran AFTER the older writer released the lock, so the stale bundle is gone
    // and subsequent public reads never expose the unpublished championship.
    expect(await store.get(s1BundleKey)).toBeNull();
    expect(await store.get(PROJECTION_KEYS.seasonsIndex)).toBeNull();
    const freshAfterRaceSlug = await dbSeasonsApp.request(
      "http://localhost/api/seasons/season-1-3588af22",
    );
    expect(freshAfterRaceSlug.status).toBe(200);
    expect(await freshAfterRaceSlug.text()).not.toContain(champSlug);
    const freshAfterRaceUuid = await zeroSeasonsApp.request(
      `http://localhost/api/seasons/${s1Uuid}`,
    );
    expect(freshAfterRaceUuid.status).toBe(200);
    expect(freshAfterRaceUuid.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(await freshAfterRaceUuid.text()).not.toContain(champSlug);

    // 8. Nonexistent season UUID on /api/seasons/:idOrSlug falls back to DB cleanly and returns 404.
    const missingRes = await dbSeasonsApp.request(
      "http://localhost/api/seasons/99999999-9999-4999-8999-999999999999",
    );
    expect(missingRes.status).toBe(404);
    expect(missingRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(wakes).toBe(26);
  });

  test("serves GET /api/billing/catalog from S3 with 0 DB queries on hit, populates on miss, and refreshes automatically on syncBillingCatalogFromStripe", async () => {
    let wakes = 0;
    const ensureReady = async () => {
      wakes += 1;
      return "woken" as const;
    };
    let runtimeConfig = {
      configured: true,
      webhookConfigured: true,
      secretKey: "sk_test_mock",
      webhookSecret: "whsec_test_mock",
      mode: "test" as const,
    };

    const dbBillingApp = createBillingRoutes(db, {
      store,
      ensureDatabaseReady: ensureReady,
      resolveConfig: () => runtimeConfig,
    });
    const zeroBillingApp = createBillingRoutes(throwingDbProxy(), {
      store,
      ensureDatabaseReady: ensureReady,
      resolveConfig: () => runtimeConfig,
    });

    // 1. Cold miss wakes DB once, populates billing/catalog-test.json, and returns active test items.
    const firstRes = await dbBillingApp.request("http://localhost/api/billing/catalog");
    expect(firstRes.status).toBe(200);
    expect(firstRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(firstRes.headers.get(DATABASE_STATE_HEADER)).toBe("woken");
    expect(firstRes.headers.get("Cache-Control")).toBe("public, max-age=60");
    const firstBody = (await firstRes.json()) as {
      stripeConfigured: boolean;
      checkoutConfigured: boolean;
      stripeMode: string;
      items: Array<{ catalogKey: string; unitAmountCents: number }>;
    };
    expect(firstBody.stripeConfigured).toBe(true);
    expect(firstBody.checkoutConfigured).toBe(true);
    expect(firstBody.stripeMode).toBe("test");
    expect(firstBody.items.length).toBeGreaterThan(0);
    expect(wakes).toBe(1);
    expect(await store.get(PROJECTION_KEYS.billingCatalog("test"))).not.toBeNull();

    // 2. Subsequent call hits S3 with 0 DB queries & 0 wakes while reflecting live runtime config flags.
    runtimeConfig = { ...runtimeConfig, webhookConfigured: false, webhookSecret: null as unknown as string };
    const hitRes = await zeroBillingApp.request("http://localhost/api/billing/catalog");
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await hitRes.json()).toEqual({
      stripeConfigured: true,
      checkoutConfigured: false,
      stripeMode: "test",
      items: firstBody.items,
    });
    expect(wakes).toBe(1);

    // 3. syncBillingCatalogFromStripe automatically refreshes the S3 catalog projection!
    const fakeStripeClient = {
      async listActiveProductsWithPrices() {
        return [
          {
            id: "prod_updated_pack",
            object: "product",
            active: true,
            livemode: false,
            name: "Updated Credit Pack",
            description: "Freshly synced pack",
            metadata: {
              app: "the-house",
              catalog_key: "credit_pack_1000",
              kind: "credit_pack",
              credits: "1000",
              sort_order: "5",
            },
            default_price: {
              id: "price_updated_1000",
              object: "price",
              active: true,
              currency: "usd",
              unit_amount: 1200,
              recurring: null,
            },
          },
        ];
      },
    } as unknown as StripeBillingClient;

    await syncBillingCatalogFromStripe(db, fakeStripeClient, "test", { projectionStore: store });

    const afterSyncHit = await zeroBillingApp.request("http://localhost/api/billing/catalog");
    expect(afterSyncHit.status).toBe(200);
    expect(afterSyncHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(afterSyncHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const afterSyncBody = (await afterSyncHit.json()) as typeof firstBody;
    expect(afterSyncBody.items).toHaveLength(1);
    expect(afterSyncBody.items[0]).toMatchObject({
      catalogKey: "credit_pack_1000",
      name: "Updated Credit Pack",
      unitAmountCents: 1200,
    });
    expect(wakes).toBe(1);

    // 4. Failed S3 overwrite during syncBillingCatalogFromStripe purges stale catalog key and
    //    schedules a durable billing_catalog_changed SQS retry that reconciles cleanly (F-002).
    const prevQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-test";
    const sentBodies: string[] = [];
    setCloudJobTransportForTests({
      async send(message) {
        sentBodies.push(message.body);
        return { messageId: `msg-${sentBodies.length}` };
      },
    });
    const failingPutStore: PublicProjectionStore = {
      ...store,
      async put() {
        throw new Error("Simulated S3 billing catalog write failure");
      },
    };
    const nextStripeClient = {
      async listActiveProductsWithPrices() {
        return [
          {
            id: "prod_updated_pack_v2",
            object: "product",
            active: true,
            livemode: false,
            name: "Reconciled Credit Pack V2",
            description: "Post-outage price",
            metadata: {
              app: "the-house",
              catalog_key: "credit_pack_2000",
              kind: "credit_pack",
              credits: "2000",
              sort_order: "5",
            },
            default_price: {
              id: "price_updated_2000",
              object: "price",
              active: true,
              currency: "usd",
              unit_amount: 2200,
              recurring: null,
            },
          },
        ];
      },
    } as unknown as StripeBillingClient;
    try {
      await syncBillingCatalogFromStripe(db, nextStripeClient, "test", {
        projectionStore: failingPutStore,
      });
      await flushPendingCloudDispatches();
    } finally {
      if (prevQueueUrl === undefined) {
        delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      } else {
        process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
      }
      setCloudJobTransportForTests(null);
    }
    // Stale catalog projection was purged on write failure (never serving obsolete prices indefinitely).
    expect(await store.get(PROJECTION_KEYS.billingCatalog("test"))).toBeNull();
    const billingRetryEnvelope = sentBodies
      .map((body) => parseAsyncJobEnvelope(body))
      .find((env) => env?.kind === "public_projection_refresh");
    expect(billingRetryEnvelope?.payload).toMatchObject({
      transitionKind: "billing_catalog_changed",
      stripeMode: "test",
    });
    // Replaying the durable SQS job reconciles the updated catalog into S3.
    const retryOutcome = await executeAsyncJob(db, billingRetryEnvelope!);
    expect(retryOutcome.kind).toBe("public_projection_refresh");
    const reconciledRes = await zeroBillingApp.request("http://localhost/api/billing/catalog");
    expect(reconciledRes.status).toBe(200);
    expect(reconciledRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect((await reconciledRes.json()) as typeof firstBody).toMatchObject({
      items: [{ catalogKey: "credit_pack_2000", name: "Reconciled Credit Pack V2", unitAmountCents: 2200 }],
    });

    // 5. F-011: A transient failure in the post-commit response SELECT (listBillingCatalog)
    //    must NEVER skip projection refresh/invalidation after the Stripe catalog transaction commits.
    const postCommitSelectFailDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return () => {
            throw new Error("Simulated transient post-commit response SELECT failure");
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const postCommitStripeClient = {
      async listActiveProductsWithPrices() {
        return [
          {
            id: "prod_updated_pack_v3",
            object: "product",
            active: true,
            livemode: false,
            name: "Post-Commit Safe Pack V3",
            description: "Refreshed even when response SELECT fails",
            metadata: {
              app: "the-house",
              catalog_key: "credit_pack_3000",
              kind: "credit_pack",
              credits: "3000",
              sort_order: "3",
            },
            default_price: {
              id: "price_updated_3000",
              object: "price",
              active: true,
              currency: "usd",
              unit_amount: 3300,
              recurring: null,
            },
          },
        ];
      },
    } as unknown as StripeBillingClient;
    await expect(
      syncBillingCatalogFromStripe(postCommitSelectFailDb, postCommitStripeClient, "test", {
        projectionStore: store,
      }),
    ).rejects.toThrow("Simulated transient post-commit response SELECT failure");
    const afterPostCommitFailRes = await zeroBillingApp.request("http://localhost/api/billing/catalog");
    expect(afterPostCommitFailRes.status).toBe(200);
    expect(afterPostCommitFailRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect((await afterPostCommitFailRes.json()) as typeof firstBody).toMatchObject({
      items: [{ catalogKey: "credit_pack_3000", name: "Post-Commit Safe Pack V3", unitAmountCents: 3300 }],
    });

    // 6. `all` transition (used by backfill-public-projections) warms both test & live catalog projections.
    store.clear();
    await refreshPublicProjectionsForTransition(db, { kind: "all" }, { store });
    expect(await store.get(PROJECTION_KEYS.billingCatalog("test"))).not.toBeNull();
    expect(await store.get(PROJECTION_KEYS.billingCatalog("live"))).not.toBeNull();
  });

  test("dispatches sibling card-portrait warming durably via SQS when queue is configured, deduplicates bursts, flushes on Lambda, retries transient failures, and enforces visibility/transition guards", async () => {
    await seedPublicHouseData();
    const indexSource = readFileSync(resolve(import.meta.dir, "../index.ts"), "utf8");
    expect(indexSource).toContain("createPendingWorkFlushMiddleware({ isLambdaPlatform })");

    const prevQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    const prevFetch = globalThis.fetch;
    const prevLinodeEndpoint = process.env.LINODE_OBJ_ENDPOINT;
    const prevLinodeBucket = process.env.LINODE_OBJ_BUCKET;
    const sentBodies: string[] = [];
    let sqsSendStarted: (() => void) | null = null;
    let sqsSendGate: Promise<void> | null = null;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-test";
    setCloudJobTransportForTests({
      async send(input) {
        sentBodies.push(input.body);
        sqsSendStarted?.();
        if (sqsSendGate) {
          await sqsSendGate;
        }
        return { messageId: `msg-${sentBodies.length}` };
      },
    });

    try {
      const [gildedRow] = await db
        .select()
        .from(schema.games)
        .where(eq(schema.games.slug, "gilded-alibi"))
        .limit(1);
      expect(gildedRow).toBeDefined();
      const gildedGameId = gildedRow!.id;
      await db
        .update(schema.gamePlayers)
        .set({
          persona: JSON.stringify({
            name: "Mira Vance",
            personality: "strategic",
            personaKey: "honest",
            avatarUrl: "/avatars/personas/honest.png",
          }),
        })
        .where(eq(schema.gamePlayers.id, "player-1"));
      await db.insert(schema.gamePlayers).values({
        id: "player-2",
        gameId: gildedGameId,
        persona: JSON.stringify({
          name: "Dorian Vale",
          personality: "calculating",
          personaKey: "honest",
          avatarUrl: "/avatars/personas/honest.png",
        }),
        agentConfig: JSON.stringify({ temperature: 0.7 }),
        joinedAt: "2026-12-05T10:02:00.000Z",
      });

      const lambdaEntriesApp = new Hono();
      lambdaEntriesApp.use("*", createPendingWorkFlushMiddleware({ isLambdaPlatform: true }));
      lambdaEntriesApp.route("/", createGameEntryRoutes(db, { store }));
      const zeroDbEntriesApp = createGameEntryRoutes(throwingDbProxy(), { store });

      // 1. First miss writes only the requested slot inline and enqueues ONE durable SQS warm job.
      //    Through the production Lambda flush middleware, the HTTP response waits for SQS enqueue
      //    completion without any manual flush calls (leaving no volatile in-memory warm promises).
      let releaseSqsSend!: () => void;
      sqsSendGate = new Promise<void>((resolveGate) => {
        releaseSqsSend = resolveGate;
      });
      const sqsStartedPromise = new Promise<void>((resolveStarted) => {
        sqsSendStarted = resolveStarted;
      });
      let firstMissSettled = false;
      const firstMissPromise = Promise.resolve(
        lambdaEntriesApp.request(
          "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-1?kind=cutout",
        ),
      ).then((res) => {
        firstMissSettled = true;
        return res;
      });
      await sqsStartedPromise;
      await new Promise((r) => setTimeout(r, 25));
      expect(firstMissSettled).toBe(false);
      releaseSqsSend();
      const firstMiss = await firstMissPromise;
      sqsSendGate = null;
      sqsSendStarted = null;

      expect(firstMiss.status).toBe(404);
      expect(firstMiss.headers.get(PROJECTION_HEADER)).toBe("miss");
      await flushPendingCardPortraitWarms();

      const afterFirstMiss = await store.get(
        PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"),
      );
      expect(afterFirstMiss).not.toBeNull();
      const firstMap = (JSON.parse(afterFirstMiss!.body) as { payload: Record<string, unknown> })
        .payload;
      expect(Object.keys(firstMap)).toEqual(["cutout:player-1"]);
      expect(sentBodies).toHaveLength(1);

      const warmEnvelope = parseAsyncJobEnvelope(sentBodies[0]!);
      expect(warmEnvelope).not.toBeNull();
      expect(warmEnvelope!.kind).toBe("public_projection_refresh");
      expect(warmEnvelope!.targetId).toBe(gildedGameId);
      expect(warmEnvelope!.payload).toEqual({
        transitionKind: "game_card_portraits_warm",
        gameId: gildedGameId,
        gameSlug: "gilded-alibi",
      });

      // 2. A rapid second miss for another sibling slot is deduplicated by the dispatch cooldown.
      const secondMiss = await lambdaEntriesApp.request(
        "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-2?kind=cutout",
      );
      expect(secondMiss.status).toBe(404);
      expect(sentBodies).toHaveLength(1);

      // 3. F-001: Transient sibling upload failure preserves successfully merged slots (portrait:player-1)
      //    and throws so SQS redelivers without purging cached slots; redelivery fills portrait:player-2.
      let imagePutCount = 0;
      const flakyImagePayloadStore: PayloadObjectStore = {
        async putIfAbsent(key, bytes, contentType) {
          imagePutCount += 1;
          if (imagePutCount === 2) {
            throw new Error("Simulated transient sibling image upload outage");
          }
          return testPayloadStore.putIfAbsent(key, bytes, contentType);
        },
        get: (key) => testPayloadStore.get(key),
      };
      setPayloadObjectStoreForTests(flakyImagePayloadStore);
      try {
        await expect(executeAsyncJob(db, warmEnvelope!)).rejects.toThrow(
          /Card portrait warm incomplete for gilded-alibi/,
        );
      } finally {
        setPayloadObjectStoreForTests(testPayloadStore);
      }
      const afterPartialFailure = await store.get(
        PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"),
      );
      expect(afterPartialFailure).not.toBeNull();
      const partialMap = (
        JSON.parse(afterPartialFailure!.body) as { payload: Record<string, unknown> }
      ).payload;
      expect(Object.keys(partialMap).sort()).toEqual([
        "cutout:player-1",
        "cutout:player-2",
        "portrait:player-1",
      ]);

      // F-007: the index PUT must finish under the lock before portraits start.
      // No delayed index write can undo a hide after the worker reports failure.
      const completedIdIndexKey = PROJECTION_KEYS.completedGameIdIndex(gildedGameId);
      await store.delete(completedIdIndexKey);
      const completedWriteOrder: string[] = [];
      const failingViewPutStore: PublicProjectionStore = {
        backend: "memory",
        get: (key) => store.get(key),
        put: async (key, body) => {
          if (key === PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits")) {
            completedWriteOrder.push("portraits started");
            throw new Error("Simulated transient S3 card-portraits PUT outage");
          }
          const result = await store.put(key, body);
          if (key === completedIdIndexKey) completedWriteOrder.push("index verified");
          return result;
        },
        delete: (key) => store.delete(key),
      };
      setPublicProjectionStoreForTests(failingViewPutStore);
      try {
        await expect(executeAsyncJob(db, warmEnvelope!)).rejects.toThrow(
          "Simulated transient S3 card-portraits PUT outage",
        );
      } finally {
        setPublicProjectionStoreForTests(store);
      }
      expect(completedWriteOrder).toEqual(["index verified", "portraits started"]);
      expect(await store.get(completedIdIndexKey)).not.toBeNull();
      // Preserved slots were not purged on failure.
      expect(
        await store.get(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits")),
      ).not.toBeNull();

      // SQS redelivery completes the remaining missing slot cleanly.
      const workerOutcome = await executeAsyncJob(db, warmEnvelope!);
      expect(workerOutcome.kind).toBe("public_projection_refresh");
      expect(workerOutcome.status).toBe("updated:1,deleted:0");

      const afterWorker = await store.get(
        PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"),
      );
      const warmedMap = (JSON.parse(afterWorker!.body) as { payload: Record<string, unknown> })
        .payload;
      expect(Object.keys(warmedMap).sort()).toEqual([
        "cutout:player-1",
        "cutout:player-2",
        "portrait:player-1",
        "portrait:player-2",
      ]);

      // Every opening-cast portrait + cutout now hits S3 with 0 DB queries.
      for (const [playerId, kind, expectedStatus] of [
        ["player-1", "cutout", 404],
        ["player-2", "cutout", 404],
        ["player-1", "portrait", 200],
        ["player-2", "portrait", 200],
      ] as const) {
        const hit = await zeroDbEntriesApp.request(
          `http://localhost/api/game-entries/gilded-alibi/card/portrait/${playerId}?kind=${kind}`,
        );
        expect(hit.status).toBe(expectedStatus);
        expect(hit.headers.get(PROJECTION_HEADER)).toBe("hit");
        expect(hit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      }

      // 4. When only a single missing slot remains, filling it emits ZERO extra SQS jobs
      //    and publishes the final slot so subsequent zero-DB requests hit S3 (F-006).
      resetCardPortraitWarmDispatchCooldownForTests();
      const partialEnvelope = JSON.parse(afterWorker!.body) as {
        payload: Record<string, StoredPayload<Buffer> | null>;
      };
      delete partialEnvelope.payload["portrait:player-2"];
      await store.put(
        PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"),
        JSON.stringify(partialEnvelope),
      );
      const lastSlotMiss = await lambdaEntriesApp.request(
        "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-2?kind=portrait",
      );
      expect(lastSlotMiss.status).toBe(200);
      expect(sentBodies).toHaveLength(1);
      const lastSlotHit = await zeroDbEntriesApp.request(
        "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-2?kind=portrait",
      );
      expect(lastSlotHit.status).toBe(200);
      expect(lastSlotHit.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(lastSlotHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

      // 5. F-004: Lambda fallback without SQS waits for in-process sibling warming before returning,
      //    while non-Lambda returns immediately without waiting for sibling warming.
      delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      const controlledPng = await sharp({
        create: { width: 16, height: 16, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } },
      })
        .png()
        .toBuffer();
      process.env.LINODE_OBJ_ENDPOINT = "https://objects.test.local";
      process.env.LINODE_OBJ_BUCKET = "house-public";
      const controlledAvatarUrl = "https://objects.test.local/house-public/controlled-sibling.png";
      await db
        .update(schema.gamePlayers)
        .set({
          persona: JSON.stringify({
            name: "Dorian Vale",
            personality: "calculating",
            personaKey: "honest",
            avatarUrl: controlledAvatarUrl,
          }),
        })
        .where(eq(schema.gamePlayers.id, "player-2"));

      let siblingFetchStarted: (() => void) | null = null;
      let siblingFetchGate: Promise<void> | null = null;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === controlledAvatarUrl) {
          siblingFetchStarted?.();
          if (siblingFetchGate) {
            await siblingFetchGate;
          }
          return new Response(new Uint8Array(controlledPng), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }
        return prevFetch(input, init);
      }) as typeof fetch;

      await store.delete(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));
      let releaseLambdaSibling!: () => void;
      siblingFetchGate = new Promise<void>((resolveGate) => {
        releaseLambdaSibling = resolveGate;
      });
      const lambdaSiblingStarted = new Promise<void>((resolveStarted) => {
        siblingFetchStarted = resolveStarted;
      });
      let lambdaNoSqsSettled = false;
      const lambdaNoSqsPromise = Promise.resolve(
        lambdaEntriesApp.request(
          "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-1?kind=portrait",
        ),
      ).then((res) => {
        lambdaNoSqsSettled = true;
        return res;
      });
      await lambdaSiblingStarted;
      await new Promise((r) => setTimeout(r, 25));
      expect(lambdaNoSqsSettled).toBe(false);
      releaseLambdaSibling();
      const lambdaNoSqsRes = await lambdaNoSqsPromise;
      expect(lambdaNoSqsRes.status).toBe(200);
      // Sibling slot is already published in S3 by the time the Lambda HTTP response resolves.
      const lambdaWarmedSiblingHit = await zeroDbEntriesApp.request(
        "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-2?kind=portrait",
      );
      expect(lambdaWarmedSiblingHit.status).toBe(200);
      expect(lambdaWarmedSiblingHit.headers.get(PROJECTION_HEADER)).toBe("hit");

      // F-008: Non-Lambda with no SQS starts sibling warming, returns HTTP 200 BEFORE the blocked
      // sibling fetch finishes, and completes the sibling cache write once released.
      const nonLambdaEntriesApp = new Hono();
      nonLambdaEntriesApp.use("*", createPendingWorkFlushMiddleware({ isLambdaPlatform: false }));
      nonLambdaEntriesApp.route("/", createGameEntryRoutes(db, { store }));
      await store.delete(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));
      let releaseLocalSibling!: () => void;
      let localSiblingGateReleased = false;
      siblingFetchGate = new Promise<void>((resolveGate) => {
        releaseLocalSibling = () => {
          localSiblingGateReleased = true;
          resolveGate();
        };
      });
      const localSiblingStarted = new Promise<void>((resolveStarted) => {
        siblingFetchStarted = resolveStarted;
      });
      const nonLambdaRes = await nonLambdaEntriesApp.request(
        "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-1?kind=portrait",
      );
      expect(nonLambdaRes.status).toBe(200);
      await localSiblingStarted;
      expect(localSiblingGateReleased).toBe(false);
      releaseLocalSibling();
      await flushPendingCardPortraitWarms();
      siblingFetchGate = null;
      siblingFetchStarted = null;
      globalThis.fetch = prevFetch;
      const nonLambdaWarmedSiblingHit = await zeroDbEntriesApp.request(
        "http://localhost/api/game-entries/gilded-alibi/card/portrait/player-2?kind=portrait",
      );
      expect(nonLambdaWarmedSiblingHit.status).toBe(200);
      expect(nonLambdaWarmedSiblingHit.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(nonLambdaWarmedSiblingHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

      // 5b. Reserved merge budget: when a slow later slot exhausts the rendering deadline,
      //     earlier successfully rendered slots are still merged into S3 rather than discarded
      //     (both for best-effort in-process warming and retryable durable worker warming).
      let stallControlledFetch = true;
      let controlledFetchAttempts = 0;
      let controlledFetchAborts = 0;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === controlledAvatarUrl) {
          controlledFetchAttempts += 1;
          if (stallControlledFetch) {
            return new Promise<Response>((_resolve, reject) => {
              const onAbort = () => {
                controlledFetchAborts += 1;
                reject(new DOMException("Aborted", "AbortError"));
              };
              if (init?.signal?.aborted) {
                onAbort();
                return;
              }
              init?.signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          return new Response(new Uint8Array(controlledPng), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }
        return prevFetch(input, init);
      }) as typeof fetch;

      const twoPlayerCast = [
        { id: "player-1", name: "Mira Vance", avatarUrl: "/avatars/personas/honest.png", personaKey: "honest" },
        { id: "player-2", name: "Dorian Vale", avatarUrl: controlledAvatarUrl, personaKey: "honest" },
      ];
      // Best-effort budgeted warm: slot 1 succeeds, slot 2 exhausts the render deadline -> slot 1 persists!
      await store.delete(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));
      const bestEffortMerged = await warmOpeningCastCardPortraits(db, gildedRow!, twoPlayerCast, {
        store,
        skipKeys: new Set(["cutout:player-1", "cutout:player-2"]),
        budgetMs: 600,
        perSlotTimeoutMs: 600,
      });
      expect(bestEffortMerged).toBe(true);
      expect(controlledFetchAttempts).toBe(1);
      expect(controlledFetchAborts).toBe(1);
      const bestEffortRaw = await store.get(
        PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"),
      );
      const bestEffortPayload = (
        JSON.parse(bestEffortRaw!.body) as { payload: Record<string, unknown> }
      ).payload;
      expect(Object.keys(bestEffortPayload)).toEqual(["portrait:player-1"]);
      expect(bestEffortPayload["portrait:player-1"]).toMatchObject({
        storage: "private-payload-v1",
        codec: "binary",
      });

      // Durable worker warm (`throwOnIncomplete: true`): merges slot 1 AND throws for SQS retry;
      // subsequent retry skips already-cached slot 1 (only 1 image upload) and fills slot 2 once healthy.
      await store.delete(PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"));
      await expect(
        warmOpeningCastCardPortraits(db, gildedRow!, twoPlayerCast, {
          store,
          skipKeys: new Set(["cutout:player-1", "cutout:player-2"]),
          budgetMs: 600,
          perSlotTimeoutMs: 600,
          throwOnIncomplete: true,
        }),
      ).rejects.toThrow(/Card portrait warm incomplete for gilded-alibi/);
      expect(controlledFetchAttempts).toBe(2);
      expect(controlledFetchAborts).toBe(2);
      const durablePartialRaw = await store.get(
        PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"),
      );
      const durablePartialPayload = (
        JSON.parse(durablePartialRaw!.body) as { payload: Record<string, unknown> }
      ).payload;
      expect(Object.keys(durablePartialPayload)).toEqual(["portrait:player-1"]);
      const preservedPlayer1Ref = durablePartialPayload["portrait:player-1"];
      expect(preservedPlayer1Ref).toMatchObject({
        storage: "private-payload-v1",
        codec: "binary",
      });

      stallControlledFetch = false;
      let retryImagePutCalls = 0;
      setPayloadObjectStoreForTests({
        async putIfAbsent(key, bytes, contentType) {
          retryImagePutCalls += 1;
          return testPayloadStore.putIfAbsent(key, bytes, contentType);
        },
        get: (key) => testPayloadStore.get(key),
      });
      try {
        const durableRetryMerged = await warmOpeningCastCardPortraits(db, gildedRow!, twoPlayerCast, {
          store,
          skipKeys: new Set(["cutout:player-1", "cutout:player-2"]),
          budgetMs: 2_000,
          perSlotTimeoutMs: 1_000,
          throwOnIncomplete: true,
        });
        expect(durableRetryMerged).toBe(true);
      } finally {
        setPayloadObjectStoreForTests(testPayloadStore);
      }
      expect(retryImagePutCalls).toBe(1);
      expect(controlledFetchAttempts).toBe(3);
      expect(controlledFetchAborts).toBe(2);
      const durableFullRaw = await store.get(
        PROJECTION_KEYS.completedGameView("gilded-alibi", "card-portraits"),
      );
      const durableFullPayload = (
        JSON.parse(durableFullRaw!.body) as { payload: Record<string, unknown> }
      ).payload;
      expect(Object.keys(durableFullPayload).sort()).toEqual([
        "portrait:player-1",
        "portrait:player-2",
      ]);
      expect(durableFullPayload["portrait:player-1"]).toEqual(preservedPlayer1Ref);
      expect(durableFullPayload["portrait:player-2"]).toMatchObject({
        storage: "private-payload-v1",
        codec: "binary",
      });
      globalThis.fetch = prevFetch;
      for (const playerId of ["player-1", "player-2"] as const) {
        const reservedHit = await zeroDbEntriesApp.request(
          `http://localhost/api/game-entries/gilded-alibi/card/portrait/${playerId}?kind=portrait`,
        );
        expect(reservedHit.status).toBe(200);
        expect(reservedHit.headers.get(PROJECTION_HEADER)).toBe("hit");
        expect(reservedHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
      }

      // Restore SQS queue URL for worker transition checks below.
      process.env.HOUSE_ASYNC_JOBS_QUEUE_URL =
        "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-test";

      // 6. Idle waiting public game warms its non-completed card-portraits projection via SQS worker.
      const waitingGameId = "ffff6666-6666-4666-8666-666666666661";
      const waitingSlug = "waiting-sqs-portrait-warm";
      await db.insert(schema.games).values({
        id: waitingGameId,
        slug: waitingSlug,
        gameKind: "influence",
        status: "waiting",
        config: PUBLIC_CONFIG,
        createdAt: "2026-12-08T00:00:00.000Z",
      });
      await db.insert(schema.gamePlayers).values([
        {
          id: "wait-p1",
          gameId: waitingGameId,
          persona: JSON.stringify({
            name: "Waiting One",
            personality: "Steady",
            personaKey: "honest",
            avatarUrl: "/avatars/personas/honest.png",
          }),
          agentConfig: JSON.stringify({}),
          joinedAt: "2026-12-08T00:00:01.000Z",
        },
        {
          id: "wait-p2",
          gameId: waitingGameId,
          persona: JSON.stringify({
            name: "Waiting Two",
            personality: "Calm",
            personaKey: "honest",
            avatarUrl: "/avatars/personas/honest.png",
          }),
          agentConfig: JSON.stringify({}),
          joinedAt: "2026-12-08T00:00:02.000Z",
        },
      ]);
      // F-007 also holds for the waiting-game worker.
      const waitingIdIndexKey = PROJECTION_KEYS.publicNonCompletedGameIdIndex(waitingGameId);
      const waitingWriteOrder: string[] = [];
      const failingWaitingPortraitsStore: PublicProjectionStore = {
        backend: "memory",
        get: (key) => store.get(key),
        put: async (key, body) => {
          if (key === PROJECTION_KEYS.publicNonCompletedGameCardPortraits(waitingSlug)) {
            waitingWriteOrder.push("portraits started");
            throw new Error("Simulated transient S3 waiting portraits PUT outage");
          }
          const result = await store.put(key, body);
          if (key === waitingIdIndexKey) waitingWriteOrder.push("index verified");
          return result;
        },
        delete: (key) => store.delete(key),
      };
      setPublicProjectionStoreForTests(failingWaitingPortraitsStore);
      try {
        await expect(
          executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "public_projection_refresh",
            targetId: waitingGameId,
            payload: {
              transitionKind: "game_card_portraits_warm",
              gameId: waitingGameId,
              gameSlug: waitingSlug,
            },
          }),
        ).rejects.toThrow("Simulated transient S3 waiting portraits PUT outage");
      } finally {
        setPublicProjectionStoreForTests(store);
      }
      expect(waitingWriteOrder).toEqual(["index verified", "portraits started"]);
      expect(await store.get(waitingIdIndexKey)).not.toBeNull();

      const waitingOutcome = await executeAsyncJob(db, {
        schema: "house.async-job.v1",
        kind: "public_projection_refresh",
        targetId: waitingGameId,
        payload: {
          transitionKind: "game_card_portraits_warm",
          gameId: waitingGameId,
          gameSlug: waitingSlug,
        },
      });
      expect(waitingOutcome.status).toBe("updated:1,deleted:0");
      const waitingPortraitHit = await zeroDbEntriesApp.request(
        `http://localhost/api/game-entries/${waitingSlug}/card/portrait/wait-p2?kind=portrait`,
      );
      expect(waitingPortraitHit.status).toBe(200);
      expect(waitingPortraitHit.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(waitingPortraitHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

      // 7. F-005: Unlisted, hidden completed, and non-ordinary games with renderable opening-cast
      //    artwork all skip cleanly without writing any public portrait projection.
      const unlistedGameId = "ffff6666-6666-4666-8666-666666666662";
      const unlistedSlug = "unlisted-sqs-portrait-warm";
      const hiddenGameId = "ffff6666-6666-4666-8666-666666666663";
      const hiddenSlug = "hidden-sqs-portrait-warm";
      const nonOrdinaryGameId = "ffff6666-6666-4666-8666-666666666664";
      const nonOrdinarySlug = "puzzler-sqs-portrait-warm";
      await db.insert(schema.games).values([
        {
          id: unlistedGameId,
          slug: unlistedSlug,
          gameKind: "influence",
          status: "waiting",
          config: UNLISTED_CONFIG,
          createdAt: "2026-12-08T00:00:00.000Z",
        },
        {
          id: hiddenGameId,
          slug: hiddenSlug,
          gameKind: "influence",
          status: "completed",
          config: PUBLIC_CONFIG,
          hiddenAt: "2026-12-08T01:00:00.000Z",
          createdAt: "2026-12-08T00:00:00.000Z",
          endedAt: "2026-12-08T00:30:00.000Z",
        },
        {
          id: nonOrdinaryGameId,
          slug: nonOrdinarySlug,
          gameKind: "puzzler",
          status: "completed",
          config: PUBLIC_CONFIG,
          createdAt: "2026-12-08T00:00:00.000Z",
          endedAt: "2026-12-08T00:30:00.000Z",
        },
      ]);
      await db.insert(schema.gamePlayers).values([
        {
          id: "unlisted-p1",
          gameId: unlistedGameId,
          persona: JSON.stringify({
            name: "Unlisted Agent",
            personality: "Quiet",
            personaKey: "honest",
            avatarUrl: "/avatars/personas/honest.png",
          }),
          agentConfig: JSON.stringify({}),
          joinedAt: "2026-12-08T00:00:01.000Z",
        },
        {
          id: "hidden-p1",
          gameId: hiddenGameId,
          persona: JSON.stringify({
            name: "Hidden Agent",
            personality: "Shrouded",
            personaKey: "honest",
            avatarUrl: "/avatars/personas/honest.png",
          }),
          agentConfig: JSON.stringify({}),
          joinedAt: "2026-12-08T00:00:01.000Z",
        },
        {
          id: "puzzler-p1",
          gameId: nonOrdinaryGameId,
          persona: JSON.stringify({
            name: "Puzzler Agent",
            personality: "Clever",
            personaKey: "honest",
            avatarUrl: "/avatars/personas/honest.png",
          }),
          agentConfig: JSON.stringify({}),
          joinedAt: "2026-12-08T00:00:01.000Z",
        },
      ]);
      for (const [ineligibleId, ineligibleSlug] of [
        [unlistedGameId, unlistedSlug],
        [hiddenGameId, hiddenSlug],
        [nonOrdinaryGameId, nonOrdinarySlug],
      ] as const) {
        const outcome = await executeAsyncJob(db, {
          schema: "house.async-job.v1",
          kind: "public_projection_refresh",
          targetId: ineligibleId,
          payload: {
            transitionKind: "game_card_portraits_warm",
            gameId: ineligibleId,
            gameSlug: ineligibleSlug,
          },
        });
        expect(outcome.status).toBe("updated:0,deleted:0");
        expect(
          await store.get(PROJECTION_KEYS.completedGameView(ineligibleSlug, "card-portraits")),
        ).toBeNull();
        expect(
          await store.get(PROJECTION_KEYS.publicNonCompletedGameCardPortraits(ineligibleSlug)),
        ).toBeNull();
      }

      // 8. F-002: Malformed wire SQS bodies (non-object payload with targetId "all") are rejected
      //    at parseAsyncJobEnvelope, and missing/non-string/unknown transitionKind values (even with
      //    a real game UUID as targetId) are safely ignored and NEVER trigger `{ kind: "all" }`,
      //    while explicit `all` transitions still work.
      for (const badPayload of [null, [], "all", 42, true]) {
        expect(
          parseAsyncJobEnvelope(
            JSON.stringify({
              schema: "house.async-job.v1",
              kind: "public_projection_refresh",
              targetId: "all",
              payload: badPayload,
            }),
          ),
        ).toBeNull();
      }
      const parsedBareAllEnvelope = parseAsyncJobEnvelope(
        JSON.stringify({
          schema: "house.async-job.v1",
          kind: "public_projection_refresh",
          targetId: "all",
        }),
      );
      expect(parsedBareAllEnvelope).toEqual({
        schema: "house.async-job.v1",
        kind: "public_projection_refresh",
        targetId: "all",
      });

      store.clear();
      for (const invalidEnvelope of [
        {
          schema: "house.async-job.v1" as const,
          kind: "public_projection_refresh" as const,
          targetId: gildedGameId,
        },
        {
          schema: "house.async-job.v1" as const,
          kind: "public_projection_refresh" as const,
          targetId: gildedGameId,
          payload: {},
        },
        {
          schema: "house.async-job.v1" as const,
          kind: "public_projection_refresh" as const,
          targetId: gildedGameId,
          payload: { transitionKind: 42 },
        },
        {
          schema: "house.async-job.v1" as const,
          kind: "public_projection_refresh" as const,
          targetId: gildedGameId,
          payload: { transitionKind: "unrecognized_transition_kind" },
        },
        {
          schema: "house.async-job.v1" as const,
          kind: "public_projection_refresh" as const,
          targetId: gildedGameId,
          payload: { transitionKind: "game_card_portraits_warm" },
        },
      ]) {
        const outcome = await executeAsyncJob(db, invalidEnvelope);
        expect(outcome.status).toBe("ignored:invalid_transition");
        expect(store.size()).toBe(0);
      }

      const explicitAllOutcome = await executeAsyncJob(db, {
        schema: "house.async-job.v1",
        kind: "public_projection_refresh",
        targetId: "all",
        payload: { transitionKind: "all" },
      });
      expect(explicitAllOutcome.status).not.toBe("ignored:invalid_transition");
      expect(store.size()).toBeGreaterThan(0);

      store.clear();
      const legacyBareAllOutcome = await executeAsyncJob(db, {
        schema: "house.async-job.v1",
        kind: "public_projection_refresh",
        targetId: "all",
      });
      expect(legacyBareAllOutcome.status).not.toBe("ignored:invalid_transition");
      expect(store.size()).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = prevFetch;
      setPayloadObjectStoreForTests(testPayloadStore);
      setPublicProjectionStoreForTests(store);
      if (prevLinodeEndpoint === undefined) {
        delete process.env.LINODE_OBJ_ENDPOINT;
      } else {
        process.env.LINODE_OBJ_ENDPOINT = prevLinodeEndpoint;
      }
      if (prevLinodeBucket === undefined) {
        delete process.env.LINODE_OBJ_BUCKET;
      } else {
        process.env.LINODE_OBJ_BUCKET = prevLinodeBucket;
      }
      if (prevQueueUrl === undefined) {
        delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      } else {
        process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
      }
      setCloudJobTransportForTests(null);
      resetCardPortraitWarmDispatchCooldownForTests();
    }
  });
});
