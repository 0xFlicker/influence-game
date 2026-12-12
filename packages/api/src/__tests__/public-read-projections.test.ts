import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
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
import {
  PROJECTION_KEYS,
  createLocalFsPublicProjectionStore,
  createMemoryPublicProjectionStore,
  createS3PublicProjectionStore,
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
