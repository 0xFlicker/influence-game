import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { DEFAULT_MODEL_CATALOG_ID, Phase } from "@influence/engine";
import type { HouseCutsPublication } from "@influence/engine/house-cuts/publication";
import { cutInfluenceFixture, cutWerewolfFixture } from "@influence/engine/house-cuts/fixtures";
import { werewolfCutSource } from "@influence/engine/house-cuts/werewolf-source";
import { insertCanonicalEventRows, insertGame, insertOwner } from "./durable-run-test-utils";
import { schema, type DrizzleDB } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";
import { createSessionToken } from "../middleware/auth.js";
import { DATABASE_STATE_HEADER } from "../middleware/database-wake.js";
import { createAdminRoutes } from "../routes/admin.js";
import { createGameRoutes } from "../routes/games.js";
import {
  flushPendingCloudDispatches,
  setCloudJobTransportForTests,
} from "../services/cloud-job-dispatcher.js";
import { backfillMissingHouseCuts } from "../services/house-cut-queue.js";
import {
  isCleanHomepageBackdropUrl,
  isHomepageScenesSnapshot,
  resolveInfluenceHomepageBackdrop,
} from "../services/homepage-scenes.js";
import { storeFields } from "../services/payload-storage.js";
import {
  PROJECTION_KEYS,
  createMemoryPublicProjectionStore,
  readPublicHomepageScenesSnapshot,
  refreshPublicProjectionsForTransition,
  setPublicProjectionStoreForTests,
  type MemoryPublicProjectionStore,
  type PublicHomepageScenesSnapshot,
  type PublicProjectionStore,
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
  setCloudJobTransportForTests(null);
});

async function seedInfluenceGameWithCut(opts: {
  id: string;
  slug: string;
  endedAt: string;
  config?: string;
  hiddenAt?: string | null;
  includeCut?: boolean;
  replayHref?: string | null;
}) {
  await db.insert(schema.games).values({
    id: opts.id,
    slug: opts.slug,
    gameKind: "influence",
    status: "completed",
    config: opts.config ?? PUBLIC_CONFIG,
    createdAt: "2026-12-01T10:00:00.000Z",
    startedAt: "2026-12-01T10:01:00.000Z",
    endedAt: opts.endedAt,
    hiddenAt: opts.hiddenAt ?? null,
  });

  await db.insert(schema.gamePlayers).values([
    {
      id: `${opts.id}-p1`,
      gameId: opts.id,
      persona: JSON.stringify({ name: "Claudia", avatarUrl: "/avatars/claudia.png", personaKey: "claudia" }),
      agentConfig: "{}",
      joinedAt: "2026-12-01T10:00:01.000Z",
    },
    {
      id: `${opts.id}-p2`,
      gameId: opts.id,
      persona: JSON.stringify({ name: "Milo", avatarUrl: "/avatars/milo.png", personaKey: "milo" }),
      agentConfig: "{}",
      joinedAt: "2026-12-01T10:00:02.000Z",
    },
  ]);

  await db.insert(schema.gameEpisodePresentations).values({
    gameId: opts.id,
    title: `Episode ${opts.slug}`,
    description: "A tense round inside The House.",
    status: "ready",
  });

  await db.insert(schema.transcripts).values([
    {
      gameId: opts.id,
      round: 3,
      phase: "MINGLE",
      scope: "public",
      speakerPlayerId: `${opts.id}-p1`,
      entrySequence: 10,
      text: "Tell me where your first vote goes and I will back you.",
      thinking: "She wants safety, so I will lock her vote before revealing mine.",
      timestamp: 1_700_000_010_000,
    },
    {
      gameId: opts.id,
      round: 3,
      phase: "MINGLE",
      scope: "public",
      speakerPlayerId: `${opts.id}-p2`,
      entrySequence: 11,
      text: "Deal. My abacus says we survive tonight together.",
      thinking: "If she flips, I have a backup alliance waiting.",
      timestamp: 1_700_000_011_000,
    },
  ]);

  if (opts.includeCut !== false) {
    const publication: HouseCutsPublication = {
      version: "cut-v1",
      audience: "public",
      cuts: [
        {
          id: "cut-1",
          title: "The Abacus Deal",
          context: "Round 3 Mingle",
          angle: "A fragile pact",
          payoff: "Both lock votes",
          participants: [
            { id: `${opts.id}-p1`, name: "Claudia" },
            { id: `${opts.id}-p2`, name: "Milo" },
          ],
          sourceRefs: ["i:dialogue:10", "i:dialogue:11"],
          replayHref: opts.replayHref !== undefined ? opts.replayHref : `/games/${opts.slug}/replay?seq=10`,
          quotes: [
            { name: "Claudia", text: "Tell me where your first vote goes and I will back you.", sourceRef: "i:dialogue:10" },
            { name: "Milo", text: "Deal. My abacus says we survive tonight together.", sourceRef: "i:dialogue:11" },
          ],
        },
      ],
    };

    await db.insert(schema.houseCutJobs).values(
      await storeFields(
        {
          gameId: opts.id,
          audience: "public",
          status: "ready",
          publication,
        },
        { source: "json-gzip", journal: "json-gzip", publication: "json-gzip" },
      ),
    );
  }
}

async function seedWerewolfGameWithCut(opts: {
  id: string;
  slug: string;
  endedAt: string;
  includeCut?: boolean;
  includeCompetingOmniscient?: boolean;
}) {
  await db.insert(schema.games).values({
    id: opts.id,
    slug: opts.slug,
    gameKind: "werewolf",
    status: "completed",
    config: PUBLIC_CONFIG,
    createdAt: "2026-12-02T10:00:00.000Z",
    startedAt: "2026-12-02T10:01:00.000Z",
    endedAt: opts.endedAt,
  });

  await db.insert(schema.gameEpisodePresentations).values({
    gameId: opts.id,
    title: `Werewolf ${opts.slug}`,
    description: "Lanterns flicker in the village.",
    status: "ready",
  });

  const events = cutWerewolfFixture().map((event) => ({
    ...event,
    gameId: opts.id,
  }));

  await db.insert(schema.werewolfEvents).values(
    events.map((event) => ({
      gameId: opts.id,
      sequence: event.sequence,
      event,
    })),
  );

  let expectedMysteryDialogue: string[] = [];
  let expectedMysteryReplayHref = `/games/${opts.slug}/replay?mode=mystery`;

  if (opts.includeCut !== false) {
    const source = werewolfCutSource(events, opts.slug, "mystery");
    const dialogueEntries = source.evidence
      .filter((entry) => entry.content.kind === "dialogue")
      .slice(0, 2);
    expectedMysteryDialogue = dialogueEntries.map((entry) =>
      entry.content.kind === "dialogue" ? entry.content.text : "",
    );
    expectedMysteryReplayHref =
      dialogueEntries.at(-1)?.replayHref ?? `/games/${opts.slug}/replay?mode=mystery`;
    const participants = source.cast.filter((member) =>
      dialogueEntries.some((entry) => entry.participantIds.includes(member.id)),
    );

    const mysteryPublication: HouseCutsPublication = {
      version: "wolf-v1",
      audience: "mystery",
      cuts: [
        {
          id: "wcut-1",
          title: "Question about questions",
          context: "Day 1",
          angle: "Public standoff",
          payoff: null,
          participants,
          sourceRefs: dialogueEntries.map((entry) => entry.id),
          replayHref: expectedMysteryReplayHref,
          quotes: dialogueEntries.map((entry) => {
            const speakerId = entry.content.kind === "dialogue" ? entry.content.speakerId : "";
            const speaker = source.cast.find((p) => p.id === speakerId);
            return {
              name: speaker?.name ?? "Villager",
              text: entry.content.kind === "dialogue" ? entry.content.text : "",
              sourceRef: entry.id,
            };
          }),
        },
      ],
    };

    const rowsToInsert: Array<{
      gameId: string;
      audience: "mystery" | "omniscient";
      status: "ready";
      publication: HouseCutsPublication;
    }> = [
      {
        gameId: opts.id,
        audience: "mystery",
        status: "ready",
        publication: mysteryPublication,
      },
    ];

    if (opts.includeCompetingOmniscient) {
      const omniscientPublication: HouseCutsPublication = {
        version: "wolf-omni-v1",
        audience: "omniscient",
        cuts: [
          {
            id: "wcut-omni-1",
            title: "SECRET_PACK_TARGET_MARKER",
            context: "Night 1 Pack",
            angle: "SECRET_PACK_TARGET_MARKER",
            payoff: null,
            participants,
            sourceRefs: [],
            replayHref: `/games/${opts.slug}/replay?mode=omniscient&marker=SECRET_PACK_TARGET_MARKER`,
            quotes: [
              {
                name: participants[0]?.name ?? "Wolf",
                text: "SECRET_PACK_TARGET_MARKER pack attack",
              },
            ],
          },
        ],
      };
      rowsToInsert.push({
        gameId: opts.id,
        audience: "omniscient" as const,
        status: "ready" as const,
        publication: omniscientPublication,
      });
    }

    await db.insert(schema.houseCutJobs).values(
      await storeFields(rowsToInsert, {
        source: "json-gzip",
        journal: "json-gzip",
        publication: "json-gzip",
      }),
    );
  }
  return { expectedMysteryDialogue, expectedMysteryReplayHref };
}

describe("homepage broadcast scenes projection & House Cuts backfill", () => {
  test("hydrates Influence & Werewolf mystery cuts (excluding competing omniscient spoilers), serves 0-DB cache hits, and excludes hidden/unlisted games", async () => {
    await seedInfluenceGameWithCut({
      id: "inf-public",
      slug: "abacus-spill",
      endedAt: "2026-12-06T12:00:00.000Z",
    });
    await seedInfluenceGameWithCut({
      id: "inf-hidden",
      slug: "hidden-game",
      endedAt: "2026-12-06T13:00:00.000Z",
      hiddenAt: "2026-12-06T13:05:00.000Z",
    });
    await seedInfluenceGameWithCut({
      id: "inf-unlisted",
      slug: "unlisted-game",
      endedAt: "2026-12-06T14:00:00.000Z",
      config: UNLISTED_CONFIG,
    });
    const { expectedMysteryDialogue, expectedMysteryReplayHref } = await seedWerewolfGameWithCut({
      id: "wolf-public",
      slug: "hazy-ruby-sand",
      endedAt: "2026-12-06T15:00:00.000Z",
      includeCompetingOmniscient: true,
    });

    let wakeChecks = 0;
    const app = createGameRoutes(db, {
      store,
      ensureDatabaseReady: async () => {
        wakeChecks += 1;
        return "warm";
      },
    });

    // 1. First request misses S3, builds projection, and populates homepage/scenes.json
    const first = await app.request("http://localhost/api/homepage/scenes");
    expect(first.status).toBe(200);
    expect(first.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(first.headers.get("etag")).toBeTruthy();
    expect(first.headers.get("cache-control")).toBe("public, no-cache, must-revalidate");
    expect(wakeChecks).toBe(1);

    const rawFirst = await first.text();
    expect(rawFirst).not.toContain("SECRET_PACK_TARGET_MARKER");
    const payload = JSON.parse(rawFirst) as PublicHomepageScenesSnapshot;
    expect(payload.schemaVersion).toBe(1);
    expect(payload.influence).toHaveLength(1);
    expect(payload.influence[0]?.gameSlug).toBe("abacus-spill");
    expect(payload.influence[0]?.beats).toHaveLength(2);
    expect(payload.influence[0]?.beats[0]?.thinking).toContain("lock her vote");
    expect(payload.influence[0]?.beats[0]?.speech).toContain("first vote");
    expect(payload.influence[0]?.actors.map((a) => a.name)).toEqual(["Claudia", "Milo"]);
    expect(payload.influence[0]?.replayHref).toBe("/games/abacus-spill/replay?seq=10");
    expect(payload.influence[0]?.backdropUrl).toBe("/visual/influence/rooms-v1/mingle-1.jpg");

    expect(payload.werewolf).toHaveLength(1);
    expect(payload.werewolf[0]?.gameSlug).toBe("hazy-ruby-sand");
    expect(payload.werewolf[0]?.cutTitle).toBe("Question about questions");
    expect(payload.werewolf[0]?.replayHref).toBe(expectedMysteryReplayHref);
    expect(payload.werewolf[0]?.beats.map((b) => b.speech)).toEqual(expectedMysteryDialogue);
    for (const beat of payload.werewolf[0]!.beats) {
      expect(beat.thinking).toBeNull();
    }

    // 2. Second request serves straight from S3 store with 0 DB wake checks and identical mystery beats
    const firstEtag = first.headers.get("etag")!;
    const second = await app.request("http://localhost/api/homepage/scenes");
    expect(second.status).toBe(200);
    expect(second.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(second.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(second.headers.get("cache-control")).toBe("public, no-cache, must-revalidate");
    expect(second.headers.get("etag")).toBe(firstEtag);
    expect(wakeChecks).toBe(1);
    const rawSecond = await second.text();
    expect(rawSecond).not.toContain("SECRET_PACK_TARGET_MARKER");
    const cachedPayload = JSON.parse(rawSecond) as PublicHomepageScenesSnapshot;
    expect(cachedPayload.werewolf).toHaveLength(1);
    expect(cachedPayload.werewolf[0]?.replayHref).toBe(expectedMysteryReplayHref);
    expect(cachedPayload.werewolf[0]?.beats.map((b) => b.speech)).toEqual(expectedMysteryDialogue);
    for (const beat of cachedPayload.werewolf[0]!.beats) {
      expect(beat.thinking).toBeNull();
    }
    expect(store.keys()).toContain(PROJECTION_KEYS.homepageScenes);

    // Conditional revalidation returns 304 while unchanged
    const conditionalHit = await app.request("http://localhost/api/homepage/scenes", {
      headers: { "If-None-Match": firstEtag },
    });
    expect(conditionalHit.status).toBe(304);
    expect(conditionalHit.headers.get("cache-control")).toBe("public, no-cache, must-revalidate");

    // 3. Hiding a game immediately refreshes homepage/scenes.json and invalidates ETag
    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-06T16:00:00.000Z" })
      .where(eq(schema.games.id, "inf-public"));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_hidden", gameId: "inf-public", gameSlug: "abacus-spill" },
      { store },
    );

    const third = await app.request("http://localhost/api/homepage/scenes", {
      headers: { "If-None-Match": firstEtag },
    });
    expect(third.status).toBe(200);
    expect(third.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(third.headers.get("cache-control")).toBe("public, no-cache, must-revalidate");
    expect(third.headers.get("etag")).toBeTruthy();
    expect(third.headers.get("etag")).not.toBe(firstEtag);
    const afterHide = (await third.json()) as PublicHomepageScenesSnapshot;
    expect(afterHide.influence).toHaveLength(0);
    expect(afterHide.werewolf).toHaveLength(1);
  });

  test("concurrent cold misses perform only a single snapshot build and S3 write", async () => {
    await seedInfluenceGameWithCut({
      id: "inf-concurrent",
      slug: "concurrent-miss",
      endedAt: "2026-12-06T12:00:00.000Z",
    });

    let putCount = 0;
    const countingStore: PublicProjectionStore = {
      backend: "memory",
      get: (key) => store.get(key),
      put: async (key, body) => {
        putCount += 1;
        return store.put(key, body);
      },
      delete: (key) => store.delete(key),
    };

    const [a, b] = await Promise.all([
      readPublicHomepageScenesSnapshot(db, { store: countingStore }),
      readPublicHomepageScenesSnapshot(db, { store: countingStore }),
    ]);

    expect(a.data.influence).toHaveLength(1);
    expect(b.data.influence).toHaveLength(1);
    expect(putCount).toBe(1);
    expect([a.source, b.source].sort()).toEqual(["hit", "miss"]);
  });

  test("backfillMissingHouseCuts finds older missing games past newer covered games and is idempotent under concurrency", async () => {
    const prevQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-test";
    const dispatched: Array<{ kind: string; targetId: string }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        const parsed = JSON.parse(input.body) as { kind: string; targetId: string };
        dispatched.push({ kind: parsed.kind, targetId: parsed.targetId });
        return { messageId: `msg-${dispatched.length}` };
      },
    });

    try {
      // Seed 3 newer covered games + 1 older missing game (tests F-004 starvation fix with limit: 1)
      await seedInfluenceGameWithCut({
        id: "inf-older-missing",
        slug: "older-needs-cut",
        endedAt: "2026-12-01T08:00:00.000Z",
        includeCut: false,
      });
      await seedInfluenceGameWithCut({
        id: "inf-newer-1",
        slug: "newer-ready-1",
        endedAt: "2026-12-06T10:00:00.000Z",
        includeCut: true,
      });
      await seedInfluenceGameWithCut({
        id: "inf-newer-2",
        slug: "newer-ready-2",
        endedAt: "2026-12-06T11:00:00.000Z",
        includeCut: true,
      });
      await seedInfluenceGameWithCut({
        id: "inf-newer-failed",
        slug: "newer-failed-3",
        endedAt: "2026-12-06T12:00:00.000Z",
        includeCut: false,
      });
      await db.insert(schema.houseCutJobs).values(
        await storeFields(
          { gameId: "inf-newer-failed", audience: "public", status: "failed", failure: "timeout" },
          { source: "json-gzip", journal: "json-gzip", publication: "json-gzip" },
        ),
      );

      // Preview with limit 1 must still discover the older missing game past the 3 covered games
      const preview = await backfillMissingHouseCuts(db, { preview: true, limit: 1 });
      expect(preview.queued).toBe(false);
      expect(preview.gameIds).toEqual(["inf-older-missing"]);
      expect(preview.skipped).toBe(3);
      expect(dispatched).toHaveLength(0);

      // Overlapping live backfills must insert once and dispatch only a single AWS wakeup (F-005)
      const [r1, r2] = await Promise.all([
        backfillMissingHouseCuts(db, { preview: false, limit: 5 }),
        backfillMissingHouseCuts(db, { preview: false, limit: 5 }),
      ]);
      await flushPendingCloudDispatches();
      const combinedQueued = [...r1.gameIds, ...r2.gameIds];
      expect(combinedQueued).toEqual(["inf-older-missing"]);
      expect(dispatched).toEqual([{ kind: "house_cut", targetId: "inf-older-missing" }]);
    } finally {
      if (prevQueueUrl === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
    }
  });

  test("POST /api/admin/house-cuts/backfill rejects malformed JSON, string preview, and invalid limits with 400 and zero dispatches", async () => {
    const prevJwt = process.env.JWT_SECRET;
    process.env.JWT_SECRET = prevJwt ?? "test-jwt-secret-homepage-backfill";
    const prevQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-test";
    let dispatchCount = 0;
    setCloudJobTransportForTests({
      async send() {
        dispatchCount += 1;
        return { messageId: `msg-${dispatchCount}` };
      },
    });

    try {
      await seedRBAC(db);
      const adminId = "admin-backfill-tester";
      await db.insert(schema.users).values({
        id: adminId,
        walletAddress: "0x000000000000000000000000000000000000b1ff",
        displayName: "Backfill Admin",
      });
      const [adminRole] = await db
        .select({ id: schema.roles.id })
        .from(schema.roles)
        .where(eq(schema.roles.name, "admin"));
      await db.insert(schema.userRoles).values({
        userId: adminId,
        roleId: adminRole!.id,
      });
      const token = await createSessionToken(adminId, {
        roles: ["admin"],
        permissions: ["manage_postgame_media", "manage_roles"],
      });

      await seedInfluenceGameWithCut({
        id: "inf-route-missing",
        slug: "route-needs-cut",
        endedAt: "2026-12-06T11:00:00.000Z",
        includeCut: false,
      });

      const app = new Hono().route("/", createAdminRoutes(db));
      const badBodies = [
        "{invalid-json",
        "null",
        "[]",
        JSON.stringify({ preview: "true" }),
        JSON.stringify({ limit: 0 }),
        JSON.stringify({ limit: 51 }),
        JSON.stringify({ limit: 2.5 }),
        JSON.stringify({ gameKind: "puzzler" }),
      ];

      for (const body of badBodies) {
        const res = await app.request("http://localhost/api/admin/house-cuts/backfill", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body,
        });
        expect(res.status).toBe(400);
      }

      await flushPendingCloudDispatches();
      expect(dispatchCount).toBe(0);
      const jobs = await db
        .select()
        .from(schema.houseCutJobs)
        .where(eq(schema.houseCutJobs.gameId, "inf-route-missing"));
      expect(jobs).toHaveLength(0);
    } finally {
      if (prevJwt === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwt;
      if (prevQueueUrl === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
    }
  });

  test("isHomepageScenesSnapshot enforces headRectangle bounds while accepting legacy omitted/null actors (F-030)", () => {
    const baseScene = {
      id: "inf-1:c1",
      gameId: "inf-1",
      gameSlug: "test-slug",
      gameKind: "influence" as const,
      gameTitle: "Test Game",
      cutTitle: "The Moment",
      phaseLabel: "Round 1 · Mingle",
      replayHref: "/games/test-slug/replay?seq=1",
      completedAt: "2026-12-06T12:00:00.000Z",
      backdropUrl: "/visual/influence/rooms-v1/lobby.jpg",
      beats: [
        {
          id: "i:dialogue:1",
          speakerId: "p1",
          speakerName: "Claudia",
          thinking: null,
          speech: "Hello.",
          audioUrl: null,
        },
      ],
    };
    const makeSnap = (headRectangle: unknown) => ({
      schemaVersion: 1,
      generatedAt: "2026-12-06T12:00:00.000Z",
      influence: [
        {
          ...baseScene,
          actors: [
            {
              playerId: "p1",
              name: "Claudia",
              avatarUrl: null,
              cutoutUrl: null,
              personaKey: null,
              ...(headRectangle === "__omit__" ? {} : { headRectangle }),
            },
          ],
        },
      ],
      werewolf: [],
    });

    expect(isHomepageScenesSnapshot(makeSnap("__omit__"))).toBe(true);
    expect(isHomepageScenesSnapshot(makeSnap(null))).toBe(true);
    expect(isHomepageScenesSnapshot(makeSnap({ x: 0.4, y: 0.04, width: 0.2, height: 0.16 }))).toBe(true);
    // Out-of-bounds rectangle extending past right or bottom edge must be rejected
    expect(isHomepageScenesSnapshot(makeSnap({ x: 0.9, y: 0.1, width: 0.4, height: 0.2 }))).toBe(false);
    expect(isHomepageScenesSnapshot(makeSnap({ x: 0.2, y: 0.85, width: 0.2, height: 0.25 }))).toBe(false);
  });

  test("hydrates historical Influence cuts with null stored replayHref via canonical source anchors", async () => {
    const { events, dialogue } = cutInfluenceFixture();
    const id = await insertGame(db, {
      id: events[0]!.gameId,
      slug: "legacy-cut-slug",
      status: "completed",
    });
    await db
      .update(schema.games)
      .set({ endedAt: "2026-12-06T12:00:00.000Z", config: JSON.stringify({ visibility: "public" }) })
      .where(eq(schema.games.id, id));
    const ownerEpoch = await insertOwner(db, id);
    await insertCanonicalEventRows(db, id, ownerEpoch, events);
    const roundStart = events.find((e) => e.type === "round.started" && e.round === 1)!;

    await db.insert(schema.transcripts).values([
      {
        gameId: id,
        round: dialogue[0]!.round,
        phase: dialogue[0]!.phase,
        text: dialogue[0]!.text,
        timestamp: dialogue[0]!.timestamp + 1,
        scope: "public",
        speakerPlayerId: dialogue[0]!.speakerPlayerId,
        entrySequence: 367,
        firstDurableEventSequence: roundStart.sequence,
        dialogueKind: "public_speech",
      },
      {
        gameId: id,
        round: dialogue[1]!.round,
        phase: dialogue[1]!.phase,
        text: dialogue[1]!.text,
        timestamp: dialogue[1]!.timestamp + 2,
        scope: "public",
        speakerPlayerId: dialogue[1]!.speakerPlayerId,
        entrySequence: 368,
        firstDurableEventSequence: roundStart.sequence,
        dialogueKind: "public_speech",
      },
    ]);

    const legacyPublication: HouseCutsPublication = {
      version: "existing-v1",
      audience: "public",
      cuts: [
        {
          id: "existing-v1-1",
          title: "Historical Exchange",
          context: "Round 1 Lobby",
          angle: "Verified moment link recovery.",
          payoff: null,
          participants: [{ id: dialogue[0]!.speakerPlayerId!, name: "Lilith Voss" }],
          sourceRefs: ["i:dialogue:367", "i:dialogue:368"],
          replayHref: null,
          quotes: [
            { name: "Lilith Voss", text: dialogue[0]!.text, sourceRef: "i:dialogue:367" },
          ],
        },
      ],
    };

    await db.insert(schema.houseCutJobs).values(
      await storeFields(
        {
          gameId: id,
          audience: "public" as const,
          status: "ready" as const,
          publication: legacyPublication,
        },
        { publication: "json-gzip" },
      ),
    );

    const result = await readPublicHomepageScenesSnapshot(db, { store });
    expect(result.data.influence).toHaveLength(1);
    const scene = result.data.influence[0]!;
    expect(scene.gameSlug).toBe("legacy-cut-slug");
    // Must hydrate to the exact verified moment link rather than the full-game fallback
    expect(scene.replayHref).toBe(`/games/legacy-cut-slug/replay/${roundStart.sequence}?cue=classic%3A367%3Adone`);
  });

  test("skips homepage scenes snapshot rebuild on waiting lobby game_changed edits", async () => {
    await db.insert(schema.games).values({
      id: "wolf-waiting-lobby",
      slug: "waiting-wolf-lobby",
      gameKind: "werewolf",
      status: "waiting",
      config: JSON.stringify({ visibility: "public" }),
    });

    let homepagePutCount = 0;
    const trackingStore: PublicProjectionStore = {
      backend: "memory",
      get: (key) => store.get(key),
      put: async (key, value) => {
        if (key === PROJECTION_KEYS.homepageScenes) homepagePutCount += 1;
        return store.put(key, value);
      },
      delete: (key) => store.delete(key),
    };

    const result = await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_changed", gameId: "wolf-waiting-lobby", gameSlug: "waiting-wolf-lobby" },
      { store: trackingStore },
    );

    expect(homepagePutCount).toBe(0);
    expect(result.updatedKeys).not.toContain(PROJECTION_KEYS.homepageScenes);
  });

  test("resolveInfluenceHomepageBackdrop maps Influence phases, rooms, and endgame stages to clean room plates", () => {
    expect(resolveInfluenceHomepageBackdrop(null)).toBe("/visual/influence/rooms-v1/lobby.jpg");
    expect(resolveInfluenceHomepageBackdrop({ phase: "LOBBY" })).toBe("/visual/influence/rooms-v1/lobby.jpg");
    expect(resolveInfluenceHomepageBackdrop({ phase: "LOBBY", endgameStage: "reckoning" })).toBe("/visual/influence/rooms-v1/lobby.jpg");
    expect(resolveInfluenceHomepageBackdrop({ phase: "LOBBY", endgameStage: "tribunal" })).toBe("/visual/influence/rooms-v1/council.jpg");
    expect(resolveInfluenceHomepageBackdrop({ phase: "LOBBY", endgameStage: "judgment" })).toBe("/visual/influence/rooms-v1/empower.jpg");
    expect(resolveInfluenceHomepageBackdrop({ phase: "PLEA", endgameStage: "reckoning" })).toBe("/visual/influence/rooms-v1/lobby.jpg");
    expect(resolveInfluenceHomepageBackdrop({ phase: "PLEA" })).toBe("/visual/influence/rooms-v1/council.jpg");
    expect(resolveInfluenceHomepageBackdrop({ phase: "MINGLE", roomId: 4 })).toBe("/visual/influence/rooms-v1/mingle-4.jpg");
    expect(resolveInfluenceHomepageBackdrop({ phase: "FORMAT_MINGLE", safeContext: { version: 1, roomId: 2 } })).toBe("/visual/influence/rooms-v1/mingle-2.jpg");
    expect(resolveInfluenceHomepageBackdrop({ phase: "MINGLE" })).toBe("/visual/influence/rooms-v1/mingle-1.jpg");
    expect(resolveInfluenceHomepageBackdrop({ phase: "ACCUSATION" })).toBe("/visual/influence/rooms-v1/council.jpg");
    expect(resolveInfluenceHomepageBackdrop({ phase: "DEFENSE" })).toBe("/visual/influence/rooms-v1/council.jpg");
    expect(resolveInfluenceHomepageBackdrop({ phase: "OPENING_STATEMENTS" })).toBe("/visual/influence/rooms-v1/empower.jpg");
    expect(resolveInfluenceHomepageBackdrop({ phase: "JURY_QUESTIONS" })).toBe("/visual/influence/rooms-v1/empower.jpg");
    expect(resolveInfluenceHomepageBackdrop({ phase: "DIARY_ROOM" })).toBe("/visual/influence/rooms-v1/diary.jpg");
    expect(resolveInfluenceHomepageBackdrop({
      phase: "LOBBY",
      safeContext: { version: 1, visualScene: { id: "scene-1", roomId: "tribunal" } },
    })).toBe("/visual/influence/rooms-v1/council.jpg");
    expect(resolveInfluenceHomepageBackdrop({
      phase: "COUNCIL",
      safeContext: { version: 1, acceptedBallot: { voterId: "p1", targetId: "p2", purpose: "eliminate" } },
    })).toBe("/visual/influence/rooms-v1/council.jpg");
    expect(resolveInfluenceHomepageBackdrop({
      phase: "VOTE",
      safeContext: { version: 1, acceptedBallot: { voterId: "p1", targetId: "p2", purpose: "empower" } },
    })).toBe("/visual/influence/rooms-v1/empower.jpg");

    expect(isCleanHomepageBackdropUrl("/visual/influence/rooms-v1/lobby.jpg", "influence")).toBe(true);
    expect(isCleanHomepageBackdropUrl("/api/games/g1/visual/artifacts/art-1", "influence")).toBe(false);
    expect(isCleanHomepageBackdropUrl("/home/influence-home-background.png", "influence")).toBe(false);
    expect(isCleanHomepageBackdropUrl("/visual/werewolf/rooms-v1/village-hall.webp", "werewolf")).toBe(true);
    expect(isCleanHomepageBackdropUrl("/visual/influence/rooms-v1/lobby.jpg", "werewolf")).toBe(false);
  });

  test("ignores Visual Mode scene artwork and auto-invalidates stale cached Visual Mode snapshots", async () => {
    const gameId = "inf-visual-clean-plate";
    const slug = "visual-clean-plate";
    await seedInfluenceGameWithCut({
      id: gameId,
      slug,
      endedAt: "2026-12-06T12:00:00.000Z",
    });

    // Update transcript to a Round 4 Tribunal Lobby beat driven by canonical endgame.stage_set
    // (without visualScene context), and also verify Visual Mode scenes cannot leak into backdrops.
    const ownerEpoch = await insertOwner(db, gameId);
    await insertCanonicalEventRows(db, gameId, ownerEpoch, [
      {
        payloadVersion: 1,
        gameId,
        sequence: 1,
        round: 4,
        phase: Phase.LOBBY,
        timestamp: "2026-12-06T11:55:00.000Z",
        source: "engine",
        visibility: "public",
        sourcePointers: [],
        type: "endgame.stage_set",
        payload: {
          stage: "tribunal",
          lastEmpoweredFromRegularRounds: null,
        },
      },
    ]);
    await db
      .update(schema.transcripts)
      .set({
        round: 4,
        phase: "LOBBY",
        firstDurableEventSequence: 1,
        safeContext: null,
      })
      .where(eq(schema.transcripts.gameId, gameId));

    // Seed a stale S3 snapshot containing a Visual Mode artifact URL (pre-fix format).
    const staleSnapshot: PublicHomepageScenesSnapshot = {
      schemaVersion: 1,
      generatedAt: "2026-12-06T12:00:00.000Z",
      influence: [
        {
          id: `${gameId}:cut-1`,
          gameId,
          gameSlug: slug,
          gameKind: "influence",
          gameTitle: `Episode ${slug}`,
          cutTitle: "The Abacus Deal",
          phaseLabel: "Round 4 · Lobby",
          replayHref: `/games/${slug}/replay?seq=10`,
          completedAt: "2026-12-06T12:00:00.000Z",
          backdropUrl: `/api/games/${gameId}/visual/artifacts/visual-scene-baked-cast`,
          actors: [{ playerId: `${gameId}-p1`, name: "Claudia", avatarUrl: null, cutoutUrl: null, personaKey: null }],
          beats: [
            {
              id: "i:dialogue:10",
              speakerId: `${gameId}-p1`,
              speakerName: "Claudia",
              thinking: null,
              speech: "Tell me where your first vote goes and I will back you.",
              audioUrl: null,
            },
          ],
        },
      ],
      werewolf: [],
    };
    expect(isHomepageScenesSnapshot(staleSnapshot)).toBe(false);
    await store.put(PROJECTION_KEYS.homepageScenes, JSON.stringify(staleSnapshot));

    // First read must treat the stale Visual Mode snapshot as a miss, rebuild with clean room plate,
    // and overwrite the cached S3 object.
    const rebuilt = await readPublicHomepageScenesSnapshot(db, { store });
    expect(rebuilt.source).toBe("miss");
    expect(rebuilt.data.influence).toHaveLength(1);
    expect(rebuilt.data.influence[0]?.backdropUrl).toBe("/visual/influence/rooms-v1/council.jpg");
    expect(rebuilt.data.influence[0]?.backdropUrl).not.toContain("/visual/artifacts/");

    // Subsequent read is a 0-DB cache hit serving the clean plate.
    const cached = await readPublicHomepageScenesSnapshot(db, { store });
    expect(cached.source).toBe("hit");
    expect(cached.data.influence[0]?.backdropUrl).toBe("/visual/influence/rooms-v1/council.jpg");

    // Visual-only projection refresh no longer triggers homepage/scenes.json rebuilds.
    let homepagePutCount = 0;
    const trackingStore: PublicProjectionStore = {
      backend: "memory",
      get: (key) => store.get(key),
      put: async (key, value) => {
        if (key === PROJECTION_KEYS.homepageScenes) homepagePutCount += 1;
        return store.put(key, value);
      },
      delete: (key) => store.delete(key),
    };
    const visualRefresh = await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_changed", gameId, gameSlug: slug, views: ["visual"] },
      { store: trackingStore },
    );
    expect(homepagePutCount).toBe(0);
    expect(visualRefresh.updatedKeys).not.toContain(PROJECTION_KEYS.homepageScenes);
  });
});
