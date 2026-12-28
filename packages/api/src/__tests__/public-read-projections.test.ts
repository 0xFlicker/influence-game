import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { DEFAULT_MODEL_CATALOG_ID } from "@influence/engine";
import { schema, type DrizzleDB } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { createSessionToken } from "../middleware/auth.js";
import { DATABASE_STATE_HEADER, DATABASE_WAKING_ERROR_CODE } from "../middleware/database-wake.js";
import { Hono } from "hono";
import { createEpisodeRoutes } from "../routes/episodes.js";
import { createGameEntryRoutes } from "../routes/game-entries.js";
import { createGameRoutes } from "../routes/games.js";
import { createPublicGamesPageRoutes } from "../routes/public-games-page.js";
import { createSeasonRoutes } from "../routes/seasons.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";
import { executeAsyncJob, parseAsyncJobEnvelope } from "../services/async-job-runner.js";
import {
  flushPendingCloudDispatches,
  setCloudJobTransportForTests,
} from "../services/cloud-job-dispatcher.js";
import { warmTargetedCompletedGameViews } from "../services/completed-game-projection-warmer.js";
import {
  buildAndWriteCompletedGameViewToStore,
  buildAndWritePublicNonCompletedGameViewToStore,
  mergeCompletedGameViewMapToStore,
  mergePublicNonCompletedCardPortraitsToStore,
  purgeCompletedGameIdentityViewsForAgents,
  readCompletedGameEntryMetadataFromStore,
  readCompletedGameViewFromStore,
  readPublicGamesCatalogSnapshot,
  readPublicNonCompletedCardPortraitsFromStore,
} from "../services/public-game-projections.js";
import {
  PROJECTION_KEYS,
  createLocalFsPublicProjectionStore,
  createMemoryPublicProjectionStore,
  createS3PublicProjectionStore,
  invalidateStalePublicProjectionsAfterFailure,
  readPublicGameEntrySnapshot,
  readPublicPostgameTrailersSnapshot,
  refreshPublicProjectionsBestEffort,
  refreshPublicProjectionsForTransition,
  setPublicProjectionStoreForTests,
  type MemoryPublicProjectionStore,
  type PublicProjectionStore,
  type PublicSeasonBundleSnapshot,
} from "../services/public-read-projections.js";
import { setupTestDB } from "./test-utils.js";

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

async function seedSeasonAndGames() {
  const now = "2026-12-06T12:00:00.000Z";
  await db.insert(schema.seasons).values([
    {
      id: "season-1",
      slug: "season-one",
      name: "Season 1",
      status: "active",
      ratedPool: "free",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: "season-0",
      slug: "season-zero",
      name: "Season 0",
      status: "final",
      ratedPool: "free",
      finalizedAt: "2026-11-30T00:00:00.000Z",
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-30T00:00:00.000Z",
    },
  ]);

  await db.insert(schema.games).values([
    {
      id: "g-done",
      slug: "crimson-crown",
      config: PUBLIC_CONFIG,
      status: "completed",
      trackType: "free",
      seasonId: "season-1",
      createdAt: "2026-12-05T10:00:00.000Z",
      startedAt: "2026-12-05T10:05:00.000Z",
      endedAt: "2026-12-05T11:00:00.000Z",
    },
    {
      id: "g-open",
      slug: "open-table",
      config: PUBLIC_CONFIG,
      status: "waiting",
      trackType: "custom",
      createdAt: now,
    },
    {
      id: "g-unlisted",
      slug: "secret-table",
      config: UNLISTED_CONFIG,
      status: "completed",
      trackType: "custom",
      createdAt: "2026-12-04T10:00:00.000Z",
      endedAt: "2026-12-04T11:00:00.000Z",
    },
  ]);

  await db.insert(schema.gameEpisodePresentations).values({
    gameId: "g-done",
    status: "ready",
    title: "The Crimson Crown",
    description: "An alliance fractures before dawn.",
    coverUrl: "https://cdn.example.com/crimson-crown.webp",
    updatedAt: now,
  });
}

function throwingDbProxy(): DrizzleDB {
  return new Proxy({} as DrizzleDB, {
    get(_target, prop) {
      throw new Error(`Database must not be touched on projection hit (accessed ${String(prop)})`);
    },
  });
}

function mountUnifiedPublicRoutes(
  targetDb: DrizzleDB,
  opts: {
    store: PublicProjectionStore;
    now?: () => Date;
    ensureDatabaseReady?: () => Promise<"warm" | "woken">;
    onDatabaseWakeFailure?: () => void;
  },
) {
  const app = new Hono();
  app.route("/", createSeasonRoutes(targetDb, opts));
  app.route("/", createPublicGamesPageRoutes(targetDb, opts));
  app.route("/", createGameEntryRoutes(targetDb, opts));
  app.route("/", createGameRoutes(targetDb, opts));
  return app;
}

describe("S3 public read projections & unified canonical public routes", () => {
  for (const episodeOnly of [true, false]) {
    const scope = episodeOnly ? "episode" : "all views";
    test(`an ID-only hide revokes documents preserved after a failed refresh of ${scope}`, async () => {
      // Both jobs arrive after the row is gone. The index is the only way to discover the slug.
      const gameId = crypto.randomUUID();
      const slug = "former-public-game";
      const index = PROJECTION_KEYS.completedGameIdIndex(gameId);
      const pointer = { schemaVersion: 1, gameId, slug, gameKind: "influence" };
      const identity = { ...pointer, status: "completed", visibility: "public", generatedAt: new Date().toISOString() };
      await store.put(index, JSON.stringify(pointer));
      await store.put(PROJECTION_KEYS.completedGameEntry(slug), JSON.stringify({ ...identity, id: gameId }));
      for (const view of ["episode", "replay-frames-full"] as const) {
        await store.put(PROJECTION_KEYS.completedGameView(slug, view), JSON.stringify({ ...identity, payload: {} }));
      }

      await invalidateStalePublicProjectionsAfterFailure(
        db,
        episodeOnly
          ? { kind: "game_changed", gameId, views: ["episode"] }
          : { kind: "game_changed", gameId, rewarmCompleted: true },
        { store },
      );
      expect(await readCompletedGameViewFromStore(store, slug, "episode")).toBeNull();
      expect(Boolean(await readCompletedGameViewFromStore(store, slug, "replay-frames-full"))).toBe(episodeOnly);
      expect(Boolean(await readCompletedGameEntryMetadataFromStore(store, slug))).toBe(!episodeOnly);
      expect(await store.get(index)).not.toBeNull();

      await refreshPublicProjectionsForTransition(db, { kind: "game_hidden", gameId }, { store });
      expect(await readCompletedGameViewFromStore(store, slug, "replay-frames-full")).toBeNull();
      expect(await readCompletedGameEntryMetadataFromStore(store, slug)).toBeNull();
      expect(await store.get(index)).toBeNull();
    });
  }

  test("an ID-only hide revokes waiting portraits preserved by a profile update", async () => {
    const gameId = crypto.randomUUID();
    const agentId = crypto.randomUUID();
    const slug = "waiting-room";
    const index = PROJECTION_KEYS.publicNonCompletedGameIdIndex(gameId);
    const pointer = { schemaVersion: 1, gameId, slug, gameKind: "influence", status: "waiting" };
    await db.insert(schema.users).values({ id: "owner" });
    await db.insert(schema.agentProfiles).values({ id: agentId, userId: "owner", name: "Silver Quill", personality: "Calm" });
    await db.insert(schema.games).values({ id: gameId, slug, config: PUBLIC_CONFIG, status: "waiting" });
    await db.insert(schema.gamePlayers).values({
      id: "p1", agentProfileId: agentId, gameId, persona: "{}", agentConfig: "{}",
    });
    await store.put(index, JSON.stringify(pointer));
    await store.put(PROJECTION_KEYS.publicNonCompletedGameCardPortraits(slug), JSON.stringify({
      ...pointer, generatedAt: new Date().toISOString(), visibility: "public", payload: {},
    }));

    await purgeCompletedGameIdentityViewsForAgents(db, store, [agentId], { excludeCardPortraits: true });
    expect(await readPublicNonCompletedCardPortraitsFromStore(store, slug)).not.toBeNull();
    expect(await store.get(index)).not.toBeNull();

    await db.delete(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, gameId));
    await db.delete(schema.games).where(eq(schema.games.id, gameId));
    await refreshPublicProjectionsForTransition(db, { kind: "game_hidden", gameId }, { store });
    expect(await readPublicNonCompletedCardPortraitsFromStore(store, slug)).toBeNull();
    expect(await store.get(index)).toBeNull();
  });

  test("a failed view waits for sibling aliases under the game lock before an ID-only hide", async () => {
    const gameId = crypto.randomUUID();
    const slug = "parallel-cuts";
    const [game] = await db.insert(schema.games)
      .values({ id: gameId, slug, config: PUBLIC_CONFIG, status: "completed" }).returning();
    const primary = PROJECTION_KEYS.completedGameView(slug, "cuts-default");
    const alias = PROJECTION_KEYS.completedGameView(slug, "cuts-public");
    const index = PROJECTION_KEYS.completedGameIdIndex(gameId);
    const aliasStarted = Promise.withResolvers<void>();
    const finishAlias = Promise.withResolvers<void>();
    const failedStore: PublicProjectionStore = {
      ...store,
      async put(key, body) {
        if (key === primary) throw new Error("Primary write failed");
        if (key === alias) {
          aliasStarted.resolve();
          await finishAlias.promise;
        }
        return store.put(key, body);
      },
    };
    const writing = buildAndWriteCompletedGameViewToStore(
      db, failedStore, game!, "cuts-default",
      async () => ({ payload: {}, additionalViews: ["cuts-public"] }),
      new Date(), { strictWrite: true },
    );
    try {
      await Promise.race([aliasStarted.promise, writing]);
      const [probe] = await db.execute<{ locked: boolean }>(sql`
        SELECT NOT pg_try_advisory_xact_lock(hashtext('public-game-projection'), hashtext(${gameId})) AS locked
      `);
      expect(probe!.locked).toBe(true);
      expect(await store.get(index)).not.toBeNull();
    } finally {
      finishAlias.resolve();
      await expect(writing).rejects.toThrow("Primary write failed");
    }
    expect(await store.get(alias)).not.toBeNull();
    await db.delete(schema.games).where(eq(schema.games.id, gameId));
    await refreshPublicProjectionsForTransition(db, { kind: "game_hidden", gameId }, { store });
    expect(await store.get(alias)).toBeNull();
    expect(await store.get(index)).toBeNull();
  });

  test("targeted warming counts only published keys and propagates strict index failures", async () => {
    const gameId = crypto.randomUUID();
    const slug = "targeted-game";
    const [game] = await db.insert(schema.games)
      .values({ id: gameId, slug, config: PUBLIC_CONFIG, status: "completed" }).returning();
    const failedStore: PublicProjectionStore = {
      ...store,
      async put(key, body) {
        if (key === PROJECTION_KEYS.completedGameIdIndex(gameId)) throw new Error("Index unavailable");
        return store.put(key, body);
      },
    };
    await expect(warmTargetedCompletedGameViews(db, game!, ["assets"], { store: failedStore }))
      .rejects.toThrow("Index unavailable");
    expect(await warmTargetedCompletedGameViews(db, game!, ["assets"], { store: failedStore, bestEffort: true }))
      .toEqual([]);
    expect(store.keys()).toEqual([]);
    expect(await warmTargetedCompletedGameViews(db, game!, ["assets"], { store }))
      .toEqual([PROJECTION_KEYS.completedGameView(slug, "assets")]);
  });

  for (const status of ["waiting", "completed"] as const) {
    test(`a failed ${status} game ID lookup write cannot acknowledge a refresh`, async () => {
      const gameId = crypto.randomUUID();
      const slug = "retry-game-index";
      await db.insert(schema.games).values({ id: gameId, slug, config: PUBLIC_CONFIG, status });
      const indexKey = status === "completed"
        ? PROJECTION_KEYS.completedGameIdIndex(gameId)
        : PROJECTION_KEYS.publicNonCompletedGameIdIndex(gameId);
      const entryKey = status === "completed"
        ? PROJECTION_KEYS.completedGameEntry(slug)
        : PROJECTION_KEYS.publicNonCompletedGameEntry(slug);
      const failedStore: PublicProjectionStore = {
        ...store,
        async put(key, body) {
          if (key === indexKey) throw new Error("Index upload failed verification");
          return store.put(key, body);
        },
      };
      const transition = { kind: "game_changed", gameId, gameSlug: slug } as const;
      await expect(refreshPublicProjectionsForTransition(db, transition, { store: failedStore }))
        .rejects.toThrow("Index upload failed verification");
      expect(await store.get(entryKey)).toBeNull();
      await refreshPublicProjectionsForTransition(db, transition, { store });
      expect(JSON.parse((await store.get(indexKey))!.body)).toMatchObject({ gameId, slug });
      expect(await store.get(entryKey)).not.toBeNull();
    });

    test(`a ${status} game without a verified index serves live data but never publishes by slug`, async () => {
      const gameId = crypto.randomUUID();
      const slug = "unverified-game-index";
      const [game] = await db.insert(schema.games)
        .values({ id: gameId, slug, config: PUBLIC_CONFIG, status }).returning();
      const indexKey = status === "completed"
        ? PROJECTION_KEYS.completedGameIdIndex(gameId)
        : PROJECTION_KEYS.publicNonCompletedGameIdIndex(gameId);
      const attempts: string[] = [];
      const failedStore: PublicProjectionStore = {
        ...store,
        async put(key, body) {
          attempts.push(key);
          if (key === indexKey) throw new Error("Index unavailable");
          return store.put(key, body);
        },
      };

      const live = await readPublicGameEntrySnapshot(db, slug, { store: failedStore });
      expect(live).toMatchObject({ source: "miss", data: { id: gameId, slug, status } });
      const build = async () => ({ payload: "live", additionalViews: ["cuts-public"] as const });
      if (status === "completed") {
        expect(await buildAndWriteCompletedGameViewToStore(db, failedStore, game!, "cuts-default", build)).toBe("live");
      } else {
        let written = false;
        expect(await buildAndWritePublicNonCompletedGameViewToStore(db, failedStore, game!, "detail", build, {
          onWritten: () => { written = true; },
        })).toBe("live");
        expect(written).toBe(false);
      }
      const merge = (strictWrite: boolean) => status === "completed"
        ? mergeCompletedGameViewMapToStore(db, failedStore, game!, "card-portraits", () => ({ p1: null }), new Date(), { strictWrite })
        : mergePublicNonCompletedCardPortraitsToStore(db, failedStore, game!, () => ({ p1: null }), new Date(), { strictWrite });
      expect(await merge(false)).toBe(false);
      await expect(merge(true)).rejects.toThrow("Index unavailable");
      expect(attempts).toEqual(Array(4).fill(indexKey));
      expect(store.keys()).toEqual([]);
    });
  }

  test("a failed catalog write serves the live read but makes a hide worker revoke stale listings and retry", async () => {
    await seedSeasonAndGames();
    const failedStore: PublicProjectionStore = {
      ...store,
      async put(key, body) {
        if (key === PROJECTION_KEYS.gamesCatalog) throw new Error("Catalog upload failed verification");
        return store.put(key, body);
      },
    };
    const live = await readPublicGamesCatalogSnapshot(db, { store: failedStore });
    expect(live.source).toBe("miss");
    expect(live.data.entries.map((entry) => entry.id)).toContain("g-done");
    expect(await store.get(PROJECTION_KEYS.gamesCatalog)).toBeNull();

    await readPublicGamesCatalogSnapshot(db, { store });
    expect(await store.get(PROJECTION_KEYS.gamesCatalog)).not.toBeNull();
    await db.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(eq(schema.games.id, "g-done"));
    const job = {
      schema: "house.async-job.v1",
      kind: "public_projection_refresh",
      targetId: "g-done",
      payload: { transitionKind: "game_hidden", gameId: "g-done", gameSlug: "crimson-crown", seasonId: "season-1" },
    } as const;
    setPublicProjectionStoreForTests(failedStore);
    await expect(executeAsyncJob(db, job)).rejects.toThrow("Catalog upload failed verification");
    expect(await store.get(PROJECTION_KEYS.gamesCatalog)).toBeNull();

    setPublicProjectionStoreForTests(store);
    await executeAsyncJob(db, job);
    const fresh = await readPublicGamesCatalogSnapshot(throwingDbProxy(), { store });
    expect(fresh.source).toBe("hit");
    expect(fresh.data.entries.map((entry) => entry.id)).not.toContain("g-done");
  });

  test("a targeted completed-game refresh retries a failed idle entry purge before dropping its ID index", async () => {
    const gameId = crypto.randomUUID();
    const slug = "targeted-idle-retry";
    await db.insert(schema.games).values({ id: gameId, slug, config: PUBLIC_CONFIG, status: "waiting" });
    await readPublicGameEntrySnapshot(db, slug, { store });
    const entryKey = PROJECTION_KEYS.publicNonCompletedGameEntry(slug);
    const indexKey = PROJECTION_KEYS.publicNonCompletedGameIdIndex(gameId);
    expect(await store.get(entryKey)).not.toBeNull();
    expect(await store.get(indexKey)).not.toBeNull();

    await db.update(schema.games).set({ status: "completed" }).where(eq(schema.games.id, gameId));
    const failedStore: PublicProjectionStore = {
      ...store,
      async delete(key) {
        if (key === entryKey) throw new Error("Idle entry deletion failed");
        return store.delete(key);
      },
    };
    const transition = { kind: "game_changed", gameId, gameSlug: slug, views: ["assets"] } as const;
    await expect(refreshPublicProjectionsForTransition(db, transition, { store: failedStore }))
      .rejects.toThrow("Idle entry deletion failed");
    expect(await store.get(entryKey)).not.toBeNull();
    expect(await store.get(indexKey)).not.toBeNull();

    await refreshPublicProjectionsForTransition(db, transition, { store });
    expect(await store.get(entryKey)).toBeNull();
    expect(await store.get(indexKey)).toBeNull();
  });

  test("failed game hides revoke the trailer index under the same lock as a cache fill", async () => {
    await seedSeasonAndGames();
    const key = PROJECTION_KEYS.postgameTrailersIndex;
    const publishedAt = "2026-12-05T11:30:00.000Z";
    await store.put(key, JSON.stringify({
      schemaVersion: 1,
      generatedAt: publishedAt,
      trailers: [{
        slug: "crimson-crown",
        gameKind: "influence",
        gameTitle: "The Crimson Crown",
        media: { status: "ready", publishedAt },
      }],
    }));
    const before = await readPublicPostgameTrailersSnapshot(throwingDbProxy(), { store });
    expect(before.data.trailers.map((trailer) => trailer.slug)).toEqual(["crimson-crown"]);
    await db.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(eq(schema.games.id, "g-done"));

    const remove = store.delete;
    const locks: boolean[] = [];
    store.delete = async (target) => {
      if (target === key) {
        // A second connection cannot take this lock while revocation is in progress.
        const [probe] = await db.execute<{ locked: boolean }>(sql`
          SELECT NOT pg_try_advisory_xact_lock(
            hashtext('public-snapshot-projection'), hashtext('postgame-trailers-index')
          ) AS locked
        `);
        locks.push(probe!.locked);
      }
      await remove(target);
    };
    await invalidateStalePublicProjectionsAfterFailure(db, {
      kind: "game_hidden", gameId: "g-done", gameSlug: "crimson-crown",
    }, { store });
    expect(locks).toEqual([true]);
    const after = await readPublicPostgameTrailersSnapshot(db, { store });
    expect(after.source).toBe("miss");
    expect(after.data.trailers).toEqual([]);
  });

  test("a database outage cannot block removal of a stale trailer index after a media change", async () => {
    const key = PROJECTION_KEYS.postgameTrailersIndex;
    await store.put(key, JSON.stringify({ schemaVersion: 1, trailers: [] }));
    const unavailable = new Proxy(db, {
      get() { throw new Error("Database unavailable"); },
    });
    await invalidateStalePublicProjectionsAfterFailure(unavailable, {
      kind: "game_changed", gameId: "g-done", views: ["media"],
    }, { store });
    expect(await store.get(key)).toBeNull();
  });

  test("a queued refresh cannot republish a season removed before the lock", async () => {
    const season = { id: "removed", slug: "last-season", name: "Last season" };
    await db.insert(schema.seasons).values(season);
    await refreshPublicProjectionsForTransition(db, { kind: "queue_changed" }, { store });
    expect(store.keys()).toContain(PROJECTION_KEYS.seasonBundleBySlug(season.slug));

    // The deletion commits while the refresh waits to enter its critical section.
    const queuedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<DrizzleDB["transaction"]>) => {
            await target.delete(schema.seasons).where(eq(schema.seasons.id, season.id));
            return target.transaction(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const { updatedKeys } = await refreshPublicProjectionsForTransition(
      queuedDb, { kind: "queue_changed" }, { store },
    );
    expect(updatedKeys).not.toContain(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
    const index = await store.get(PROJECTION_KEYS.seasonsIndex);
    const bundle = await store.get(PROJECTION_KEYS.seasonsDefaultBundle);
    expect(JSON.parse(index!.body).seasons).toEqual([]);
    expect(JSON.parse(bundle!.body)).toMatchObject({ seasons: [], dashboard: null, selectedSlug: null });
  });

  test("serves season bundle, games overview, recently-finished, and completed entry with 0 DB queries on cache hit", async () => {
    await seedSeasonAndGames();
    let wakeCalls = 0;
    let currentClock = new Date("2026-12-06T12:00:00.000Z");

    const app = mountUnifiedPublicRoutes(db, {
      store,
      now: () => currentClock,
      ensureDatabaseReady: async () => {
        wakeCalls += 1;
        return "woken";
      },
    });

    // 1. Cold misses wake DB once per uncached projection and backfill storage.
    const missBundle = await app.request("http://localhost/api/seasons/bundle");
    expect(missBundle.status).toBe(200);
    expect(missBundle.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(missBundle.headers.get(DATABASE_STATE_HEADER)).toBe("woken");
    expect(missBundle.headers.get("Cache-Control")).toContain("s-maxage=60");
    const missEtag = missBundle.headers.get("ETag");
    expect(missEtag).toBeTruthy();
    const bundleBody = (await missBundle.json()) as PublicSeasonBundleSnapshot;
    expect(bundleBody.selectedSlug).toBe("season-one");
    expect(bundleBody.seasons.map((s) => s.slug)).toEqual(["season-one", "season-zero"]);
    expect(bundleBody.games.map((g) => g.slug)).toEqual(["crimson-crown"]);
    expect(bundleBody.publicQueue.acceptingSeasonId).toBe("season-1");
    expect(bundleBody.dashboard?.enrollment?.nextDrawAt).toBe(bundleBody.publicQueue.nextDrawAt);
    expect(wakeCalls).toBe(1);

    const missOverview = await app.request("http://localhost/api/public-games/overview");
    expect(missOverview.status).toBe(200);
    expect(missOverview.headers.get(PROJECTION_HEADER)).toBe("miss");
    const overviewBody = (await missOverview.json()) as {
      seasons: Array<{ slug: string }>;
      pages: Record<string, { items: unknown[] }>;
    };
    expect(overviewBody.seasons.map((s) => s.slug)).toEqual(["season-one", "season-zero"]);
    expect(Object.keys(overviewBody.pages).length).toBeGreaterThanOrEqual(2);

    const missRecent = await app.request(
      "http://localhost/api/games/recently-finished",
    );
    expect(missRecent.status).toBe(200);
    expect(missRecent.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(missRecent.headers.get("Cache-Control")).toContain("s-maxage=60");
    const recentBody = (await missRecent.json()) as Array<{ slug: string; title: string }>;
    expect(recentBody).toHaveLength(1);
    expect(recentBody[0]).toMatchObject({
      slug: "crimson-crown",
      title: "The Crimson Crown",
    });

    const missEntry = await app.request(
      "http://localhost/api/game-entries/crimson-crown/card?view=metadata",
    );
    expect(missEntry.status).toBe(200);
    expect(missEntry.headers.get(PROJECTION_HEADER)).toBe("miss");

    // 2. Now replace DB with a throwing proxy and verify EVERY cached route executes 0 DB queries and 0 wakes.
    const wakeBeforeHits = wakeCalls;
    const zeroDbApp = mountUnifiedPublicRoutes(throwingDbProxy(), {
      store,
      now: () => currentClock,
      ensureDatabaseReady: async () => {
        wakeCalls += 1;
        return "woken";
      },
    });
    const zeroDbGameEntries = createGameEntryRoutes(throwingDbProxy(), {
      ensureDatabaseReady: async () => {
        wakeCalls += 1;
        return "woken";
      },
    });

    const hitBundle = await zeroDbApp.request(
      "http://localhost/api/seasons/bundle",
    );
    expect(hitBundle.status).toBe(200);
    expect(hitBundle.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitBundle.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(hitBundle.headers.get("ETag")).toBe(missEtag);

    // Conditional 304 Not Modified on matching ETag (including weak ETag).
    const notModified = await zeroDbApp.request(
      "http://localhost/api/seasons/bundle",
      { headers: { "If-None-Match": `W/${missEtag}` } },
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(notModified.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // Clock-derived draw timestamps refresh automatically on cache hits without touching DB.
    currentClock = new Date("2026-12-14T12:00:00.000Z");
    const laterHitBundle = await zeroDbApp.request(
      "http://localhost/api/seasons/bundle",
    );
    expect(laterHitBundle.status).toBe(200);
    const laterBody = (await laterHitBundle.json()) as PublicSeasonBundleSnapshot;
    expect(laterBody.publicQueue.nextDrawAt).not.toBe(bundleBody.publicQueue.nextDrawAt);
    expect(laterBody.dashboard?.enrollment?.nextDrawAt).toBe(laterBody.publicQueue.nextDrawAt);

    // Overview, recently-finished, completed entry, and social metadata card all hit S3 with 0 DB queries.
    const hitOverview = await zeroDbApp.request(
      "http://localhost/api/public-games/overview",
    );
    expect(hitOverview.status).toBe(200);
    expect(hitOverview.headers.get(PROJECTION_HEADER)).toBe("hit");

    const hitRecent = await zeroDbApp.request(
      "http://localhost/api/games/recently-finished",
    );
    expect(hitRecent.status).toBe(200);
    expect(hitRecent.headers.get(PROJECTION_HEADER)).toBe("hit");

    const hitEntry = await zeroDbApp.request(
      "http://localhost/api/game-entries/crimson-crown",
    );
    expect(hitEntry.status).toBe(200);
    expect(hitEntry.headers.get(PROJECTION_HEADER)).toBe("hit");

    const hitMetadataCard = await zeroDbGameEntries.request(
      "http://localhost/api/game-entries/crimson-crown/card?view=metadata",
    );
    expect(hitMetadataCard.status).toBe(200);
    expect(hitMetadataCard.headers.get("Cache-Control")).toBe("private, no-store");
    expect(hitMetadataCard.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await hitMetadataCard.json()).toMatchObject({
      id: "g-done",
      slug: "crimson-crown",
      title: "The Crimson Crown",
    });

    expect(wakeCalls).toBe(wakeBeforeHits);
  });

  test("never caches waiting or unlisted games, purges hidden games immediately, and prevents unknown-slug key pollution", async () => {
    await seedSeasonAndGames();
    const app = mountUnifiedPublicRoutes(db, { store });

    // Waiting and unlisted games return private, no-store and are NOT stored in S3.
    const openEntry = await app.request(
      "http://localhost/api/game-entries/open-table/card?view=metadata",
    );
    expect(openEntry.status).toBe(200);
    expect(openEntry.headers.get("Cache-Control")).toBe("private, no-store");
    expect(store.keys()).not.toContain(PROJECTION_KEYS.completedGameEntry("open-table"));

    const unlistedEntry = await app.request(
      "http://localhost/api/game-entries/secret-table/card?view=metadata",
    );
    expect(unlistedEntry.status).toBe(200);
    expect(unlistedEntry.headers.get("Cache-Control")).toBe("private, no-store");
    expect(store.keys()).not.toContain(PROJECTION_KEYS.completedGameEntry("secret-table"));

    // Unknown season slug falls back to default season without polluting S3 with garbage keys.
    const bogusSeason = await app.request(
      "http://localhost/api/seasons/bundle?season=bot-junk-slug",
    );
    expect(bogusSeason.status).toBe(200);
    expect(((await bogusSeason.json()) as PublicSeasonBundleSnapshot).selectedSlug).toBe(
      "season-one",
    );
    expect(store.keys()).not.toContain(PROJECTION_KEYS.seasonBundleBySlug("bot-junk-slug"));

    // Cache completed public game, then hide it and verify immediate purge.
    const completedBefore = await app.request(
      "http://localhost/api/game-entries/crimson-crown/card?view=metadata",
    );
    expect(completedBefore.status).toBe(200);
    expect(store.keys()).toContain(PROJECTION_KEYS.completedGameEntry("crimson-crown"));

    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-06T13:00:00.000Z" })
      .where(eq(schema.games.id, "g-done"));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_hidden", gameId: "g-done", gameSlug: "crimson-crown", seasonId: "season-1" },
      { store },
    );

    expect(store.keys()).not.toContain(PROJECTION_KEYS.completedGameEntry("crimson-crown"));
    const afterHide = await app.request(
      "http://localhost/api/game-entries/crimson-crown/card?view=metadata",
    );
    expect(afterHide.status).toBe(404);

    const recentAfterHide = (await (
      await app.request("http://localhost/api/games/recently-finished")
    ).json()) as unknown[];
    expect(recentAfterHide).toHaveLength(0);
  });

  test("invalidates cached season bundle automatically once a scheduled admission boundary passes", async () => {
    await db.insert(schema.seasons).values({
      id: "season-scheduled",
      slug: "season-scheduled",
      name: "Scheduled Season",
      status: "active",
      ratedPool: "free",
      admissionStartsAt: "2026-12-06T15:00:00.000Z",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    let now = new Date("2026-12-06T14:00:00.000Z");
    const app = mountUnifiedPublicRoutes(db, { store, now: () => now });

    const beforeOpen = await app.request("http://localhost/api/seasons/bundle");
    const beforeBody = (await beforeOpen.json()) as PublicSeasonBundleSnapshot;
    expect(beforeBody.publicQueue.acceptingSeasonId).toBeNull();
    expect(beforeBody.dashboard?.enrollment).toBeNull();
    expect(beforeBody.admissionBoundaryAt).toBe("2026-12-06T15:00:00.000Z");

    // Advance past admissionStartsAt: snapshot expires automatically and rebuilds with acceptingSeasonId set.
    now = new Date("2026-12-06T15:01:00.000Z");
    const afterOpen = await app.request("http://localhost/api/seasons/bundle");
    expect(afterOpen.headers.get(PROJECTION_HEADER)).toBe("miss");
    const afterBody = (await afterOpen.json()) as PublicSeasonBundleSnapshot;
    expect(afterBody.publicQueue.acceptingSeasonId).toBe("season-scheduled");
    expect(afterBody.dashboard?.enrollment?.nextDrawAt).toBe(afterBody.publicQueue.nextDrawAt);
    expect(afterBody.admissionBoundaryAt).toBeNull();
  });

  test("returns structured 503 database_waking on transient DB wake failure during cache miss", async () => {
    let invalidated = 0;
    const app = mountUnifiedPublicRoutes(db, {
      store,
      ensureDatabaseReady: async () => {
        throw Object.assign(new Error("the database system is starting up"), { code: "57P03" });
      },
      onDatabaseWakeFailure: () => {
        invalidated += 1;
      },
    });

    const res = await app.request("http://localhost/api/seasons/bundle");
    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get(DATABASE_STATE_HEADER)).toBe("waking");
    expect(await res.json()).toMatchObject({
      code: DATABASE_WAKING_ERROR_CODE,
      retryable: true,
    });
    expect(invalidated).toBe(1);
  });

  test("S3 and local filesystem projection stores round-trip, verify checksums, and tolerate 404/NoSuchKey", async () => {
    const objects = new Map<string, { body: Buffer; contentType?: string; checksum?: string }>();
    const s3Store = createS3PublicProjectionStore({
      bucket: "test-data-bucket",
      client: {
        async send(command: unknown) {
          const cmd = command as {
            constructor: { name: string };
            input: { Bucket: string; Key: string; Body?: Buffer; ContentType?: string; ChecksumSHA256?: string };
          };
          if (cmd.constructor.name === "PutObjectCommand") {
            objects.set(cmd.input.Key, {
              body: Buffer.from(cmd.input.Body ?? ""),
              contentType: cmd.input.ContentType,
              checksum: cmd.input.ChecksumSHA256,
            });
            return {};
          }
          if (cmd.constructor.name === "HeadObjectCommand") {
            const entry = objects.get(cmd.input.Key);
            return {
              ContentLength: entry?.body.byteLength,
              ContentType: entry?.contentType,
              ChecksumSHA256: entry?.checksum,
            };
          }
          if (cmd.constructor.name === "GetObjectCommand") {
            const entry = objects.get(cmd.input.Key);
            if (!entry) {
              throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
            }
            return {
              Body: {
                transformToString: async () => entry.body.toString("utf8"),
              },
            };
          }
          if (cmd.constructor.name === "DeleteObjectCommand") {
            objects.delete(cmd.input.Key);
            return {};
          }
          throw new Error(`Unexpected S3 command ${cmd.constructor.name}`);
        },
      },
    });

    expect(await s3Store.get("seasons/index.json")).toBeNull();
    const putResult = await s3Store.put("seasons/index.json", '{"seasons":[]}');
    expect(putResult.etag).toMatch(/^"[a-f0-9]{32}"$/);
    const savedObj = objects.get("public-read-projections/v1/seasons/index.json");
    expect(savedObj?.contentType).toBe("application/json");
    expect(savedObj?.checksum).toBeTruthy();
    expect((await s3Store.get("seasons/index.json"))?.body).toBe('{"seasons":[]}');
    await s3Store.delete("seasons/index.json");
    expect(await s3Store.get("seasons/index.json")).toBeNull();

    // Local FS store atomic round-trip
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "house-projections-test-"));
    try {
      const fsStore = createLocalFsPublicProjectionStore(tmpDir);
      expect(await fsStore.get("seasons/index.json")).toBeNull();
      await fsStore.put("seasons/index.json", '{"ok":true}');
      expect((await fsStore.get("seasons/index.json"))?.body).toBe('{"ok":true}');
      await fsStore.delete("seasons/index.json");
      expect(await fsStore.get("seasons/index.json")).toBeNull();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("purges hidden game entries first and durably enqueues a public_projection_refresh retry when S3 writes fail", async () => {
    await seedSeasonAndGames();
    const prevQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-test";
    const enqueuedBodies: string[] = [];
    setCloudJobTransportForTests({
      async send(input) {
        enqueuedBodies.push(input.body);
        return { messageId: "msg-1" };
      },
    });

    try {
      // Seed cached completed entry, overview, and recently-finished snapshots.
      await refreshPublicProjectionsForTransition(
        db,
        { kind: "game_completed", gameId: "g-done", gameSlug: "crimson-crown", seasonId: "season-1" },
        { store },
      );
      expect(store.keys()).toContain(PROJECTION_KEYS.completedGameEntry("crimson-crown"));
      expect(store.keys()).toContain(PROJECTION_KEYS.gamesOverviewDefault);
      expect(store.keys()).toContain(PROJECTION_KEYS.postgameTrailersIndex);
      expect(store.keys()).toContain(PROJECTION_KEYS.seasonBundleBySlug("season-one"));

      // Hide the game in PostgreSQL, then simulate S3 put() failing while delete() still works.
      await db
        .update(schema.games)
        .set({ hiddenAt: "2026-12-06T14:00:00.000Z" })
        .where(eq(schema.games.id, "g-done"));

      const operations: string[] = [];
      const failingPutStore: PublicProjectionStore = {
        backend: "memory",
        get: (key) => store.get(key),
        async put(key) {
          operations.push(`put:${key}`);
          throw new Error("Simulated S3 PutObject outage");
        },
        async delete(key) {
          operations.push(`delete:${key}`);
          await store.delete(key);
        },
      };

      await refreshPublicProjectionsBestEffort(
        db,
        { kind: "game_hidden", gameId: "g-done", gameSlug: "crimson-crown", seasonId: "season-1" },
        { store: failingPutStore },
      );
      await flushPendingCloudDispatches();

      // Completed-entry delete ran FIRST before any put, and stale snapshots were invalidated.
      expect(operations[0]).toBe(`delete:${PROJECTION_KEYS.completedGameEntry("crimson-crown")}`);
      expect(store.keys()).not.toContain(PROJECTION_KEYS.completedGameEntry("crimson-crown"));
      expect(store.keys()).not.toContain(PROJECTION_KEYS.gamesOverviewDefault);
      expect(store.keys()).not.toContain(PROJECTION_KEYS.gamesRecentlyFinished);
      expect(store.keys()).not.toContain(PROJECTION_KEYS.postgameTrailersIndex);
      expect(store.keys()).not.toContain(PROJECTION_KEYS.seasonsDefaultBundle);
      expect(store.keys()).not.toContain(PROJECTION_KEYS.seasonBundleBySlug("season-one"));

      // A durable public_projection_refresh SQS retry was enqueued and reconciles cleanly once S3 recovers.
      expect(enqueuedBodies).toHaveLength(1);
      const envelope = parseAsyncJobEnvelope(enqueuedBodies[0]!);
      expect(envelope).toMatchObject({
        kind: "public_projection_refresh",
        targetId: "g-done",
        payload: {
          transitionKind: "game_hidden",
          gameId: "g-done",
          gameSlug: "crimson-crown",
          seasonId: "season-1",
        },
      });

      const retryResult = await executeAsyncJob(db, envelope!);
      expect(retryResult.kind).toBe("public_projection_refresh");
      expect(store.keys()).toContain(PROJECTION_KEYS.gamesOverviewDefault);
      expect(store.keys()).toContain(PROJECTION_KEYS.postgameTrailersIndex);
      expect(store.keys()).not.toContain(PROJECTION_KEYS.completedGameEntry("crimson-crown"));
    } finally {
      setCloudJobTransportForTests(null);
      if (prevQueueUrl === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
    }
  });

  test("refreshes overview snapshot after waiting-lobby fill and refreshes completed-entry/overview/recent snapshots after admin episode edits", async () => {
    const prevJwtSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = prevJwtSecret ?? "test-jwt-secret-for-public-projections";
    try {
      await seedSeasonAndGames();
      await seedRBAC(db);
      const adminUserId = crypto.randomUUID();
      await db.insert(schema.users).values({
        id: adminUserId,
        walletAddress: "0xprojectionadmin",
        displayName: "Producer",
      });
      const [adminRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "admin"));
      await db.insert(schema.userRoles).values({
        userId: adminUserId,
        roleId: adminRole!.id,
        grantedBy: "test",
      });
      const token = await createSessionToken(adminUserId, {
        roles: ["admin"],
        permissions: ["fill_game", "view_admin", "manage_postgame_media", "manage_roles"],
      });
      const authHeaders = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };

      const unifiedApp = mountUnifiedPublicRoutes(db, { store });
      const gamesApp = createGameRoutes(db);
      const episodesApp = createEpisodeRoutes(db);

      // 1. Prime cached overview & completed entry snapshots.
      const initialOverview = (await (
        await unifiedApp.request("http://localhost/api/public-games/overview")
      ).json()) as {
        pages: Record<
          string,
          {
            items: Array<{
              kind: string;
              game: {
                id: string;
                slug: string;
                episode?: { title: string; cast: Array<{ id: string; name: string }> };
              };
            }>;
          }
        >;
      };
      const openKey = "status=waiting&category=all&limit=8&kind=all&collection=all";
      expect(
        initialOverview.pages[openKey]?.items.find((i) => i.game.id === "g-open")?.game.episode?.cast,
      ).toHaveLength(0);

      const initialEntry = (await (
        await unifiedApp.request("http://localhost/api/game-entries/crimson-crown/card?view=metadata")
      ).json()) as { title: string; description: string };
      expect(initialEntry.title).toBe("The Crimson Crown");

      // 2. Fill waiting lobby via HTTP route -> cached overview updates immediately without manual rebuild.
      const fillRes = await gamesApp.request("http://localhost/api/games/g-open/fill", {
        method: "POST",
        headers: authHeaders,
      });
      expect(fillRes.status).toBe(200);

      const zeroDbUnified = mountUnifiedPublicRoutes(throwingDbProxy(), { store });
      const updatedOverview = (await (
        await zeroDbUnified.request("http://localhost/api/public-games/overview")
      ).json()) as {
        pages: Record<
          string,
          {
            items: Array<{
              kind: string;
              game: { id: string; episode?: { cast: Array<{ id: string; name: string }> } };
            }>;
          }
        >;
      };
      expect(
        updatedOverview.pages[openKey]?.items.find((i) => i.game.id === "g-open")?.game.episode?.cast
          .length,
      ).toBeGreaterThan(0);

      // 3. Edit completed game's episode copy via PATCH /api/admin/games/:id/episode ->
      // completed entry, overview, and recently-finished snapshots all update immediately.
      const patchRes = await episodesApp.request("http://localhost/api/admin/games/g-done/episode", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          title: "Crown of Embers",
          description: "A corrected editorial summary.",
          locked: true,
          revision: 0,
          coverUrl: null,
          frameOrder: ["house"],
        }),
      });
      expect(patchRes.status).toBe(200);

      const editedEntry = (await (
        await zeroDbUnified.request("http://localhost/api/game-entries/crimson-crown/card?view=metadata")
      ).json()) as { title: string; description: string };
      expect(editedEntry.title).toBe("Crown of Embers");
      expect(editedEntry.description).toBe("A corrected editorial summary.");

      const editedRecent = (await (
        await zeroDbUnified.request("http://localhost/api/games/recently-finished")
      ).json()) as Array<{ slug: string; title: string }>;
      expect(editedRecent[0]).toMatchObject({
        slug: "crimson-crown",
        title: "Crown of Embers",
      });
    } finally {
      if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwtSecret;
    }
  });
});
