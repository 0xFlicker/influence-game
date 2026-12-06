import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { DEFAULT_MODEL_CATALOG_ID } from "@influence/engine";
import { schema, type DrizzleDB } from "../db/index.js";
import { DATABASE_STATE_HEADER, DATABASE_WAKING_ERROR_CODE } from "../middleware/database-wake.js";
import { createGameEntryRoutes } from "../routes/game-entries.js";
import { createPublicSnapshotRoutes, PROJECTION_HEADER } from "../routes/public-snapshots.js";
import {
  PROJECTION_KEYS,
  createLocalFsPublicProjectionStore,
  createMemoryPublicProjectionStore,
  createS3PublicProjectionStore,
  refreshPublicProjectionsForTransition,
  setPublicProjectionStoreForTests,
  type MemoryPublicProjectionStore,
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

describe("S3 public read projections & /api/public/snapshots/* routes", () => {
  test("serves season bundle, games overview, recently-finished, and completed entry with 0 DB queries on cache hit", async () => {
    await seedSeasonAndGames();
    let wakeCalls = 0;
    let currentClock = new Date("2026-12-06T12:00:00.000Z");

    const app = createPublicSnapshotRoutes(db, {
      store,
      now: () => currentClock,
      ensureDatabaseReady: async () => {
        wakeCalls += 1;
        return "woken";
      },
    });

    // 1. Cold misses wake DB once per uncached projection and backfill storage.
    const missBundle = await app.request("http://localhost/api/public/snapshots/seasons/bundle");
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
    expect(wakeCalls).toBe(1);

    const missOverview = await app.request("http://localhost/api/public/snapshots/games/overview");
    expect(missOverview.status).toBe(200);
    expect(missOverview.headers.get(PROJECTION_HEADER)).toBe("miss");
    const overviewBody = (await missOverview.json()) as {
      seasons: Array<{ slug: string }>;
      pages: Record<string, { items: unknown[] }>;
    };
    expect(overviewBody.seasons.map((s) => s.slug)).toEqual(["season-one", "season-zero"]);
    expect(Object.keys(overviewBody.pages).length).toBeGreaterThanOrEqual(2);

    const missRecent = await app.request(
      "http://localhost/api/public/snapshots/games/recently-finished",
    );
    expect(missRecent.status).toBe(200);
    expect(missRecent.headers.get(PROJECTION_HEADER)).toBe("miss");
    const recentBody = (await missRecent.json()) as {
      games: Array<{ slug: string; title: string }>;
    };
    expect(recentBody.games).toHaveLength(1);
    expect(recentBody.games[0]).toMatchObject({
      slug: "crimson-crown",
      title: "The Crimson Crown",
    });

    const missEntry = await app.request(
      "http://localhost/api/public/snapshots/games/crimson-crown/entry",
    );
    expect(missEntry.status).toBe(200);
    expect(missEntry.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(missEntry.headers.get("Cache-Control")).toContain("s-maxage=3600");

    // 2. Now replace DB with a throwing proxy and verify EVERY cached route executes 0 DB queries and 0 wakes.
    const wakeBeforeHits = wakeCalls;
    const zeroDbApp = createPublicSnapshotRoutes(throwingDbProxy(), {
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
      "http://localhost/api/public/snapshots/seasons/bundle",
    );
    expect(hitBundle.status).toBe(200);
    expect(hitBundle.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitBundle.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(hitBundle.headers.get("ETag")).toBe(missEtag);

    // Conditional 304 Not Modified on matching ETag (including weak ETag).
    const notModified = await zeroDbApp.request(
      "http://localhost/api/public/snapshots/seasons/bundle",
      { headers: { "If-None-Match": `W/${missEtag}` } },
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(notModified.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // Clock-derived draw timestamps refresh automatically on cache hits without touching DB.
    currentClock = new Date("2026-12-14T12:00:00.000Z");
    const laterHitBundle = await zeroDbApp.request(
      "http://localhost/api/public/snapshots/seasons/bundle",
    );
    expect(laterHitBundle.status).toBe(200);
    const laterBody = (await laterHitBundle.json()) as PublicSeasonBundleSnapshot;
    expect(laterBody.publicQueue.nextDrawAt).not.toBe(bundleBody.publicQueue.nextDrawAt);
    expect(laterBody.dashboard?.enrollment?.nextDrawAt).toBe(laterBody.publicQueue.nextDrawAt);

    // Overview, recently-finished, completed entry, and social metadata card all hit S3 with 0 DB queries.
    const hitOverview = await zeroDbApp.request(
      "http://localhost/api/public/snapshots/games/overview",
    );
    expect(hitOverview.status).toBe(200);
    expect(hitOverview.headers.get(PROJECTION_HEADER)).toBe("hit");

    const hitRecent = await zeroDbApp.request(
      "http://localhost/api/public/snapshots/games/recently-finished",
    );
    expect(hitRecent.status).toBe(200);
    expect(hitRecent.headers.get(PROJECTION_HEADER)).toBe("hit");

    const hitEntry = await zeroDbApp.request(
      "http://localhost/api/public/snapshots/games/crimson-crown/entry",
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
    const app = createPublicSnapshotRoutes(db, { store });

    // Waiting and unlisted games return private, no-store and are NOT stored in S3.
    const openEntry = await app.request(
      "http://localhost/api/public/snapshots/games/open-table/entry",
    );
    expect(openEntry.status).toBe(200);
    expect(openEntry.headers.get("Cache-Control")).toBe("private, no-store");
    expect(store.keys()).not.toContain(PROJECTION_KEYS.completedGameEntry("open-table"));

    const unlistedEntry = await app.request(
      "http://localhost/api/public/snapshots/games/secret-table/entry",
    );
    expect(unlistedEntry.status).toBe(200);
    expect(unlistedEntry.headers.get("Cache-Control")).toBe("private, no-store");
    expect(store.keys()).not.toContain(PROJECTION_KEYS.completedGameEntry("secret-table"));

    // Unknown season slug falls back to default season without polluting S3 with garbage keys.
    const bogusSeason = await app.request(
      "http://localhost/api/public/snapshots/seasons/bundle?season=bot-junk-slug",
    );
    expect(bogusSeason.status).toBe(200);
    expect(((await bogusSeason.json()) as PublicSeasonBundleSnapshot).selectedSlug).toBe(
      "season-one",
    );
    expect(store.keys()).not.toContain(PROJECTION_KEYS.seasonBundleBySlug("bot-junk-slug"));

    // Cache completed public game, then hide it and verify immediate purge.
    const completedBefore = await app.request(
      "http://localhost/api/public/snapshots/games/crimson-crown/entry",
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
      "http://localhost/api/public/snapshots/games/crimson-crown/entry",
    );
    expect(afterHide.status).toBe(404);

    const recentAfterHide = (await (
      await app.request("http://localhost/api/public/snapshots/games/recently-finished")
    ).json()) as { games: unknown[] };
    expect(recentAfterHide.games).toHaveLength(0);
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
    const app = createPublicSnapshotRoutes(db, { store, now: () => now });

    const beforeOpen = await app.request("http://localhost/api/public/snapshots/seasons/bundle");
    const beforeBody = (await beforeOpen.json()) as PublicSeasonBundleSnapshot;
    expect(beforeBody.publicQueue.acceptingSeasonId).toBeNull();
    expect(beforeBody.admissionBoundaryAt).toBe("2026-12-06T15:00:00.000Z");

    // Advance past admissionStartsAt: snapshot expires automatically and rebuilds with acceptingSeasonId set.
    now = new Date("2026-12-06T15:01:00.000Z");
    const afterOpen = await app.request("http://localhost/api/public/snapshots/seasons/bundle");
    expect(afterOpen.headers.get(PROJECTION_HEADER)).toBe("miss");
    const afterBody = (await afterOpen.json()) as PublicSeasonBundleSnapshot;
    expect(afterBody.publicQueue.acceptingSeasonId).toBe("season-scheduled");
    expect(afterBody.admissionBoundaryAt).toBeNull();
  });

  test("returns structured 503 database_waking on transient DB wake failure during cache miss", async () => {
    let invalidated = 0;
    const app = createPublicSnapshotRoutes(db, {
      store,
      ensureDatabaseReady: async () => {
        throw Object.assign(new Error("the database system is starting up"), { code: "57P03" });
      },
      onDatabaseWakeFailure: () => {
        invalidated += 1;
      },
    });

    const res = await app.request("http://localhost/api/public/snapshots/seasons/bundle");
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
});
