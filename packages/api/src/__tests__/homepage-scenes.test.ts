import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import sharp from "sharp";
import {
  DEFAULT_MODEL_CATALOG_ID,
  Phase,
  type GameTurnIntentV1,
} from "@influence/engine";
import type { HouseCutsPublication } from "@influence/engine/house-cuts/publication";
import { cutInfluenceFixture, cutWerewolfFixture } from "@influence/engine/house-cuts/fixtures";
import { werewolfCutSource } from "@influence/engine/house-cuts/werewolf-source";
import { HOUSE_VOICE } from "@influence/engine/voice-catalog";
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
import { createInitialGameExecutionStateV1 } from "../services/game-turn-commit.js";
import { backfillMissingHouseCuts } from "../services/house-cut-queue.js";
import {
  isCleanHomepageBackdropUrl,
  isHomepageScenesSnapshot,
  resolveInfluenceHomepageBackdrop,
} from "../services/homepage-scenes.js";
import { readCharacterArtwork } from "../services/character-art.js";
import { audioRecipe, audioSourceHash, type AudioSourceManifest } from "../services/audio-source.js";
import { storeBinary, storeFields, storeJson } from "../services/payload-storage.js";
import { readViewerMedia } from "../services/visual-media-viewer.js";
import { storeVisualArtifact } from "../services/visual-scene-store.js";
import { readWerewolfCharacter, resolvePublicWerewolfCharacter } from "../services/werewolf-presentation.js";
import {
  PROJECTION_KEYS,
  createMemoryPublicProjectionStore,
  invalidateStalePublicProjectionsAfterFailure,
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
    expect(payload.schemaVersion).toBe(2);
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
          thinkingAudioUrl: null,
        },
      ],
    };
    const makeSnap = (headRectangle: unknown) => ({
      schemaVersion: 2,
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
    // Legacy cached beats missing thinkingAudioUrl must be rejected so S3 auto-rebuilds with thinking audio
    const legacyNoThinkingAudio = makeSnap(null);
    delete (legacyNoThinkingAudio.influence[0]!.beats[0] as Record<string, unknown>).thinkingAudioUrl;
    expect(isHomepageScenesSnapshot(legacyNoThinkingAudio)).toBe(false);
    // Legacy schemaVersion 1 snapshots must be rejected so cached portrait-only Werewolf scenes rebuild
    expect(isHomepageScenesSnapshot({ ...makeSnap(null), schemaVersion: 1 })).toBe(false);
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

  test("ignores live published Visual Mode bindings, respects canonical endgame stage ordering, and auto-invalidates stale Visual Mode snapshots", async () => {
    const gameId = "inf-visual-clean-plate";
    const slug = "visual-clean-plate";
    await seedInfluenceGameWithCut({
      id: gameId,
      slug,
      endedAt: "2026-12-06T12:00:00.000Z",
    });

    // Seed multiple endgame.stage_set transitions (reckoning -> tribunal -> judgment) and anchor
    // entrySequence 10 at sequence 2 (tribunal) to verify canonical stage ordering selects
    // council.jpg rather than earlier lobby.jpg or later empower.jpg.
    const ownerEpoch = await insertOwner(db, gameId);
    await insertCanonicalEventRows(db, gameId, ownerEpoch, [
      {
        payloadVersion: 1,
        gameId,
        sequence: 1,
        round: 3,
        phase: Phase.LOBBY,
        timestamp: "2026-12-06T11:50:00.000Z",
        source: "engine",
        visibility: "public",
        sourcePointers: [],
        type: "endgame.stage_set",
        payload: {
          stage: "reckoning",
          lastEmpoweredFromRegularRounds: null,
        },
      },
      {
        payloadVersion: 1,
        gameId,
        sequence: 2,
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
      {
        payloadVersion: 1,
        gameId,
        sequence: 3,
        round: 5,
        phase: Phase.LOBBY,
        timestamp: "2026-12-06T11:59:00.000Z",
        source: "engine",
        visibility: "public",
        sourcePointers: [],
        type: "endgame.stage_set",
        payload: {
          stage: "judgment",
          lastEmpoweredFromRegularRounds: null,
        },
      },
    ]);

    // Seed a committed turn + ready Visual Mode scene bound to entrySequence 10 so readViewerMedia
    // resolves a live Visual Mode artifact URL for this exact beat.
    const turnId = `${gameId}-turn-1`;
    const committedAt = "2026-12-06T11:56:00.000Z";
    const intentHash = `sha256:${"a".repeat(64)}`;
    const effectHash = `sha256:${"b".repeat(64)}`;
    const execution = createInitialGameExecutionStateV1({
      gameId,
      ownerEpoch,
      xstateSnapshot: { value: "lobby" },
      cursor: { version: 1, kind: "phase_enter", actor: "lobby" },
    });
    const intent: GameTurnIntentV1 = {
      version: 1,
      gameId,
      turnId,
      turnSequence: 1,
      seed: "test",
      baseHeads: execution.heads,
      branch: { version: 1, kind: "engine", action: "round_start" },
      actorIds: [],
      targetIds: [],
      handles: [],
      participantIds: [],
      providerSubcalls: [],
    };
    await db.insert(schema.gameTurns).values(
      await storeFields(
        {
          id: turnId,
          gameId,
          turnSequence: 1,
          plannedOwnerEpoch: ownerEpoch,
          committedOwnerEpoch: ownerEpoch,
          baseEventSequence: 2,
          baseDialogueSequence: 9,
          basePublicationSequence: 0,
          intent,
          intentHash,
          effectHash,
          status: "committed",
          committedAt,
          commitResult: {
            version: 1,
            gameId,
            turnId,
            turnSequence: 1,
            intentHash,
            effectHash,
            committedAt,
            state: execution,
            canonicalEvents: [],
            dialogueSequences: [10],
            publications: [],
            alreadyCommitted: false,
          },
        },
        { intent: "json-gzip", commitResult: "json-gzip" },
      ),
    );

    const img = await sharp({
      create: { width: 8, height: 8, channels: 3, background: "#222222" },
    }).png().toBuffer();
    const artifactId = await storeVisualArtifact(db, gameId, img);
    const visualSceneId = `${gameId}-scene-tribunal`;
    await db.insert(schema.visualScenes).values({
      id: visualSceneId,
      gameId,
      roomId: "tribunal",
      boundarySequence: 0,
      afterDialogueSequence: 0,
      plan: {
        version: 1,
        roomId: "tribunal",
        roomVersion: 2,
        backgroundArtifactId: null,
        cast: [
          { id: `${gameId}-p1`, name: "Claudia", referenceArtifactId: "ref-p1", performanceInstructions: "Calm" },
          { id: `${gameId}-p2`, name: "Milo", referenceArtifactId: "ref-p2", performanceInstructions: "Alert" },
        ],
        placements: [
          { playerId: `${gameId}-p1`, sectionId: "tribunal-arc", position: "left chair", role: "participant" },
          { playerId: `${gameId}-p2`, sectionId: "tribunal-arc", position: "right chair", role: "participant" },
        ],
        allianceGroups: [],
        cues: [],
      },
      planHash: "sha256:plan-visual-test",
      status: "ready",
      imageArtifactId: artifactId,
      annotatedArtifactId: artifactId,
      anchors: [],
    });

    await db
      .update(schema.transcripts)
      .set({
        round: 4,
        phase: "LOBBY",
        gameTurnId: turnId,
        gameTurnTranscriptOrdinal: 1,
        firstDurableEventSequence: 2,
        safeContext: {
          version: 1,
          visualScene: { id: visualSceneId, roomId: "tribunal" },
        },
      })
      .where(eq(schema.transcripts.entrySequence, 10));

    // Confirm readViewerMedia genuinely binds entrySequence 10 to the Visual Mode artifact URL.
    const viewerMedia = await readViewerMedia(db, gameId);
    expect(viewerMedia.bindings["10"]).toBe(visualSceneId);
    expect(viewerMedia.scenes.find((scene) => scene.id === visualSceneId)?.imageUrl).toBe(
      `/api/games/${gameId}/visual/artifacts/${artifactId}`,
    );

    // Seed a stale S3 snapshot containing that Visual Mode artifact URL (pre-fix format).
    const staleSnapshot: PublicHomepageScenesSnapshot = {
      schemaVersion: 2,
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
          backdropUrl: `/api/games/${gameId}/visual/artifacts/${artifactId}`,
          actors: [{ playerId: `${gameId}-p1`, name: "Claudia", avatarUrl: null, cutoutUrl: null, personaKey: null }],
          beats: [
            {
              id: "i:dialogue:10",
              speakerId: `${gameId}-p1`,
              speakerName: "Claudia",
              thinking: null,
              speech: "Tell me where your first vote goes and I will back you.",
              audioUrl: null,
              thinkingAudioUrl: null,
            },
          ],
        },
      ],
      werewolf: [],
    };
    expect(isHomepageScenesSnapshot(staleSnapshot)).toBe(false);
    await store.put(PROJECTION_KEYS.homepageScenes, JSON.stringify(staleSnapshot));

    // First read must treat the stale Visual Mode snapshot as a miss, ignore the live Visual Mode
    // binding, rebuild with the clean Tribunal room plate, and overwrite the cached S3 object.
    const rebuilt = await readPublicHomepageScenesSnapshot(db, { store });
    expect(rebuilt.source).toBe("miss");
    expect(rebuilt.data.influence).toHaveLength(1);
    expect(rebuilt.data.influence[0]?.backdropUrl).toBe("/visual/influence/rooms-v1/council.jpg");
    expect(rebuilt.data.influence[0]?.backdropUrl).not.toContain("/visual/artifacts/");

    // Also verify canonical endgame.stage_set resolution works identically without safeContext.visualScene.
    await db
      .update(schema.transcripts)
      .set({ safeContext: null })
      .where(eq(schema.transcripts.entrySequence, 10));
    await store.delete(PROJECTION_KEYS.homepageScenes);
    const rebuiltFromStageEvent = await readPublicHomepageScenesSnapshot(db, { store });
    expect(rebuiltFromStageEvent.source).toBe("miss");
    expect(rebuiltFromStageEvent.data.influence[0]?.backdropUrl).toBe("/visual/influence/rooms-v1/council.jpg");

    // Subsequent read is a 0-DB cache hit serving the clean plate.
    const cached = await readPublicHomepageScenesSnapshot(db, { store });
    expect(cached.source).toBe("hit");
    expect(cached.data.influence[0]?.backdropUrl).toBe("/visual/influence/rooms-v1/council.jpg");
  });

  test("targeted completed-game refreshes and failure invalidation update homepage/scenes.json only for episode, cuts, and audio views", async () => {
    const gameId = "inf-targeted-refresh";
    const slug = "targeted-refresh";
    await seedInfluenceGameWithCut({
      id: gameId,
      slug,
      endedAt: "2026-12-06T12:00:00.000Z",
    });

    // Prime the cached homepage snapshot first.
    await readPublicHomepageScenesSnapshot(db, { store });
    expect(await store.get(PROJECTION_KEYS.homepageScenes)).not.toBeNull();

    const runTrackedRefresh = async (
      views: Array<"visual" | "episode" | "cuts-public" | "audio-public-off">,
    ) => {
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
      const outcome = await refreshPublicProjectionsForTransition(
        db,
        { kind: "game_changed", gameId, gameSlug: slug, views },
        { store: trackingStore },
      );
      return { homepagePutCount, outcome };
    };

    // Visual-only refresh must skip homepage/scenes.json.
    const visualOnly = await runTrackedRefresh(["visual"]);
    expect(visualOnly.homepagePutCount).toBe(0);
    expect(visualOnly.outcome.updatedKeys).not.toContain(PROJECTION_KEYS.homepageScenes);

    // Episode, cuts, audio, and mixed visual+cuts refreshes must rebuild homepage/scenes.json.
    for (const relevantViews of [
      ["episode"] as const,
      ["cuts-public"] as const,
      ["audio-public-off"] as const,
      ["visual", "cuts-public"] as const,
    ]) {
      const result = await runTrackedRefresh([...relevantViews]);
      expect(result.homepagePutCount).toBe(1);
      expect(result.outcome.updatedKeys).toContain(PROJECTION_KEYS.homepageScenes);
    }

    // Failure invalidation parity: when refresh fails, visual-only preserves homepage/scenes.json,
    // while episode, cuts, audio, and mixed visual+cuts invalidate (delete) homepage/scenes.json.
    const runFailingRefresh = async (
      views: Array<"visual" | "episode" | "cuts-public" | "audio-public-off">,
    ) => {
      await readPublicHomepageScenesSnapshot(db, { store });
      expect(await store.get(PROJECTION_KEYS.homepageScenes)).not.toBeNull();
      const deletedKeys: string[] = [];
      const failingStore: PublicProjectionStore = {
        backend: "memory",
        get: (key) => store.get(key),
        put: async () => {
          throw new Error("Simulated S3 put failure");
        },
        delete: async (key) => {
          deletedKeys.push(key);
          return store.delete(key);
        },
      };
      await expect(
        refreshPublicProjectionsForTransition(
          db,
          { kind: "game_changed", gameId, gameSlug: slug, views },
          { store: failingStore },
        ),
      ).rejects.toThrow("Simulated S3 put failure");
      await invalidateStalePublicProjectionsAfterFailure(
        db,
        { kind: "game_changed", gameId, gameSlug: slug, views },
        { store: failingStore },
      );
      return { deletedKeys, stillCached: (await store.get(PROJECTION_KEYS.homepageScenes)) !== null };
    };

    const failedVisual = await runFailingRefresh(["visual"]);
    expect(failedVisual.deletedKeys).not.toContain(PROJECTION_KEYS.homepageScenes);
    expect(failedVisual.stillCached).toBe(true);

    for (const relevantViews of [
      ["episode"] as const,
      ["cuts-public"] as const,
      ["audio-public-off"] as const,
      ["visual", "cuts-public"] as const,
    ]) {
      const failedRelevant = await runFailingRefresh([...relevantViews]);
      expect(failedRelevant.deletedKeys).toContain(PROJECTION_KEYS.homepageScenes);
      expect(failedRelevant.stillCached).toBe(false);
    }
  });

  test("hydrates both Influence thinking and speaking audio URLs (and omits thinkingAudioUrl when thinking text is absent)", async () => {
    const gameId = "inf-thinking-audio";
    const slug = "thinking-audio-game";
    await seedInfluenceGameWithCut({
      id: gameId,
      slug,
      endedAt: "2026-12-06T12:00:00.000Z",
    });

    // Clear thinking text on entrySequence 11 to verify thinkingAudioUrl stays null when no thinking bubble is shown.
    await db
      .update(schema.transcripts)
      .set({ thinking: null })
      .where(eq(schema.transcripts.entrySequence, 11));

    const trRows = await db
      .select({ id: schema.transcripts.id, entrySequence: schema.transcripts.entrySequence })
      .from(schema.transcripts)
      .where(eq(schema.transcripts.gameId, gameId));
    const tr10 = trRows.find((r) => r.entrySequence === 10)!;
    const tr11 = trRows.find((r) => r.entrySequence === 11)!;

    const lines = [
      {
        momentId: "m-10-think",
        speakerId: `${gameId}-p1`,
        text: "She wants safety, so I will lock her vote before revealing mine.",
        synthesisText: "She wants safety, so I will lock her vote before revealing mine.",
        context: "thinking" as const,
        eventSequence: 1,
        audiences: ["public" as const],
        watch: {
          public: {
            kind: "influence" as const,
            transcriptId: String(tr10.id),
            eventSequence: 1,
            actorId: `${gameId}-p1`,
            part: "thinking" as const,
          },
        },
      },
      {
        momentId: "m-10-speech",
        speakerId: `${gameId}-p1`,
        text: "Tell me where your first vote goes and I will back you.",
        synthesisText: "Tell me where your first vote goes and I will back you.",
        context: "speech" as const,
        eventSequence: 1,
        audiences: ["public" as const],
        watch: {
          public: {
            kind: "influence" as const,
            transcriptId: String(tr10.id),
            eventSequence: 1,
            actorId: `${gameId}-p1`,
            part: "speech" as const,
          },
        },
      },
      {
        momentId: "m-11-think",
        speakerId: `${gameId}-p2`,
        text: "Orphaned thinking audio when transcript thinking is null.",
        synthesisText: "Orphaned thinking audio when transcript thinking is null.",
        context: "thinking" as const,
        eventSequence: 1,
        audiences: ["public" as const],
        watch: {
          public: {
            kind: "influence" as const,
            transcriptId: String(tr11.id),
            eventSequence: 1,
            actorId: `${gameId}-p2`,
            part: "thinking" as const,
          },
        },
      },
      {
        momentId: "m-11-speech",
        speakerId: `${gameId}-p2`,
        text: "Deal. My abacus says we survive tonight together.",
        synthesisText: "Deal. My abacus says we survive tonight together.",
        context: "speech" as const,
        eventSequence: 1,
        audiences: ["public" as const],
        watch: {
          public: {
            kind: "influence" as const,
            transcriptId: String(tr11.id),
            eventSequence: 1,
            actorId: `${gameId}-p2`,
            part: "speech" as const,
          },
        },
      },
    ];

    const manifest: AudioSourceManifest = {
      version: 1,
      gameId,
      throughEventSequence: 5,
      lines,
    };

    const [track] = await db
      .insert(schema.gameAudioTracks)
      .values({
        gameId,
        mode: "backfill",
        status: "ready",
        active: true,
        voices: await storeJson({ house: HOUSE_VOICE }),
        manifest: await storeJson(manifest),
        budgetUsd: 1,
        throughEventSequence: 5,
        readyEventSequence: 5,
      })
      .returning();

    const audioBytes = await storeBinary(Buffer.from("fake-mp3-bytes"));
    const versionsByMoment = new Map<string, string>();
    for (const [idx, line] of lines.entries()) {
      const recipe = audioRecipe(line, HOUSE_VOICE);
      const recipeHash = `${idx}`.repeat(64);
      const [clip] = await db
        .insert(schema.gameAudioClips)
        .values({
          trackId: track!.id,
          momentId: line.momentId,
          sourceHash: audioSourceHash(line),
          recipeHash,
          recipe: await storeJson(recipe),
          status: "ready",
        })
        .returning();
      const [version] = await db
        .insert(schema.gameAudioVersions)
        .values({
          clipId: clip!.id,
          recipeHash,
          audio: audioBytes,
          durationMs: 1400,
        })
        .returning();
      await db
        .update(schema.gameAudioClips)
        .set({ activeVersionId: version!.id })
        .where(eq(schema.gameAudioClips.id, clip!.id));
      versionsByMoment.set(line.momentId, version!.id);
    }

    const snap = await readPublicHomepageScenesSnapshot(db, { store });
    expect(snap.data.influence).toHaveLength(1);
    const beats = snap.data.influence[0]!.beats;
    expect(beats).toHaveLength(2);
    expect(beats[0]?.thinkingAudioUrl).toBe(
      `/api/games/${gameId}/audio/${versionsByMoment.get("m-10-think")}?audience=public&thinking=on`,
    );
    expect(beats[0]?.audioUrl).toBe(
      `/api/games/${gameId}/audio/${versionsByMoment.get("m-10-speech")}?audience=public&thinking=on`,
    );
    // Beat 11 has null thinking text -> thinkingAudioUrl must remain null even if an audio clip existed.
    expect(beats[1]?.thinking).toBeNull();
    expect(beats[1]?.thinkingAudioUrl).toBeNull();
    expect(beats[1]?.audioUrl).toBe(
      `/api/games/${gameId}/audio/${versionsByMoment.get("m-11-speech")}?audience=public&thinking=on`,
    );
  });

  test("preserves full unclipped thinking and speech text beyond legacy 200/240 char caps", async () => {
    const gameId = "inf-unclipped-1";
    await seedInfluenceGameWithCut({
      id: gameId,
      slug: "full-unclipped-speech",
      endedAt: "2026-12-06T12:00:00.000Z",
    });

    const longThinking =
      "I saw the exit coming the moment Lyra framed it as a clean count, and I tried to split that trust before it hardened. "
      + "With no stage left for me, I want my last line to sound gracious while making every remaining player question whether they are next on the chopping block tonight.";
    const longSpeech =
      "Look around this room before you lock your ballots because the three people whispering in the corner already settled the order for the next two eliminations. "
      + "If you hand them another free round right now, nobody outside that pact gets a second chance to flip the numbers before the finale begins.";
    expect(longThinking.length).toBeGreaterThan(260);
    expect(longSpeech.length).toBeGreaterThan(290);

    await db
      .update(schema.transcripts)
      .set({ thinking: `  ${longThinking}  `, text: `${longSpeech}\n` })
      .where(eq(schema.transcripts.gameId, gameId));

    const snap = await readPublicHomepageScenesSnapshot(db, { store });
    const beat = snap.data.influence[0]?.beats[0];
    expect(beat?.thinking).toBe(longThinking);
    expect(beat?.speech).toBe(longSpeech);
    expect(beat?.thinking?.endsWith("…")).toBe(false);
    expect(beat?.speech.endsWith("…")).toBe(false);
  });

  test("resolves frozen full-body cutouts and headRectangle for user-created Werewolf agents via werewolfReferenceMetadata", async () => {
    const gameId = "ww-user-agents-fullbody-1";
    const slug = "silence-favors-fault-lines";
    await db.insert(schema.users).values({ id: "owner-ww-1" });
    const bodyBytes = await storeBinary(
      await sharp({ create: { width: 16, height: 24, channels: 4, background: { r: 20, g: 30, b: 40, alpha: 1 } } })
        .png()
        .toBuffer(),
    );
    const portraitBytes = await storeBinary(
      await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 60, g: 40, b: 80, alpha: 1 } } })
        .png()
        .toBuffer(),
    );
    const bodyHashTransparent = "a".repeat(64);
    const bodyHashRaw = "b".repeat(64);
    const portraitHash1 = "c".repeat(64);
    const portraitHash2 = "d".repeat(64);
    const portraitHash3 = "e".repeat(64);

    await db.insert(schema.agentContentAssets).values([
      {
        hash: bodyHashTransparent,
        bytes: bodyBytes,
        transparentUrl: "/api/uploads/local?key=transparent-insaf.png",
      },
      { hash: bodyHashRaw, bytes: bodyBytes, transparentUrl: null },
      { hash: portraitHash1, bytes: portraitBytes },
      { hash: portraitHash2, bytes: portraitBytes },
      { hash: portraitHash3, bytes: portraitBytes },
    ]);

    await db.insert(schema.agentProfiles).values([
      { id: "agent-insaf", userId: "owner-ww-1", name: "Insaf Aloui", personality: "Sharp investigator" },
      { id: "agent-iole", userId: "owner-ww-1", name: "Iole", personality: "Calm observer" },
      { id: "agent-bust", userId: "owner-ww-1", name: "Portrait Only", personality: "Legacy headshot" },
    ]);

    const headRectInsaf = { x: 0.34, y: 0.04, width: 0.3, height: 0.16 };
    const headRectIole = { x: 0.36, y: 0.05, width: 0.26, height: 0.15 };
    await db.insert(schema.agentContentRevisions).values([
      {
        id: "rev-insaf",
        agentProfileId: "agent-insaf",
        userId: "owner-ww-1",
        fingerprint: "fp-insaf",
        snapshot: await storeJson({
          name: "Insaf Aloui",
          avatarUrl: "/api/uploads/local?key=insaf-head.png",
          fullBodyReferenceUrl: "/api/uploads/local?key=insaf-body.png",
          headPosition: {
            rect: headRectInsaf,
            sourceUrl: "/api/uploads/local?key=insaf-body.png",
            sourceHash: bodyHashTransparent,
            confirmation: { mode: "user", confirmedAt: "2026-12-20T00:00:00.000Z" },
          },
          assets: {
            "/api/uploads/local?key=insaf-body.png": bodyHashTransparent,
            "/api/uploads/local?key=insaf-head.png": portraitHash1,
          },
        }),
      },
      {
        id: "rev-iole",
        agentProfileId: "agent-iole",
        userId: "owner-ww-1",
        fingerprint: "fp-iole",
        snapshot: await storeJson({
          name: "Iole",
          avatarUrl: "/api/uploads/local?key=iole-head.png",
          fullBodyReferenceUrl: "/api/uploads/local?key=iole-body.png",
          headPosition: {
            rect: headRectIole,
            sourceUrl: "/api/uploads/local?key=iole-body.png",
            sourceHash: bodyHashRaw,
            confirmation: { mode: "user", confirmedAt: "2026-12-20T00:00:00.000Z" },
          },
          assets: {
            "/api/uploads/local?key=iole-body.png": bodyHashRaw,
            "/api/uploads/local?key=iole-head.png": portraitHash2,
          },
        }),
      },
      {
        id: "rev-bust",
        agentProfileId: "agent-bust",
        userId: "owner-ww-1",
        fingerprint: "fp-bust",
        snapshot: await storeJson({
          name: "Portrait Only",
          avatarUrl: "/api/uploads/local?key=bust-head.png",
          fullBodyReferenceUrl: null,
          assets: {
            "/api/uploads/local?key=bust-head.png": portraitHash3,
          },
        }),
      },
    ]);

    await db.insert(schema.games).values({
      id: gameId,
      slug,
      gameKind: "werewolf",
      status: "completed",
      config: PUBLIC_CONFIG,
      createdAt: "2026-12-22T10:00:00.000Z",
      startedAt: "2026-12-22T10:01:00.000Z",
      endedAt: "2026-12-22T10:30:00.000Z",
    });

    await db.insert(schema.gameEpisodePresentations).values({
      gameId,
      title: "Silence, Favors, and Fault Lines",
      description: "Tension rises in the hall.",
      status: "ready",
    });

    // Mirror real non-championship Werewolf games (werewolf-games.ts): user-created agents record
    // agentProfileId + contentRevisionId + avatarUrl on werewolf.started, WITHOUT fullBodyReferenceUrl.
    const rawEvents = cutWerewolfFixture().map((event) => ({ ...event, gameId }));
    const started = rawEvents.find((event) => event.type === "werewolf.started");
    if (!started || started.type !== "werewolf.started") throw new Error("Missing started fixture");
    const source = werewolfCutSource(rawEvents, slug, "mystery");
    const dialogueEntries = source.evidence
      .filter((entry) => entry.content.kind === "dialogue")
      .slice(0, 2);
    const participantIds = [
      ...new Set(dialogueEntries.flatMap((entry) => entry.participantIds)),
    ];
    expect(participantIds.length).toBeGreaterThanOrEqual(2);
    const pTransparentId = participantIds[0]!;
    const pRawBodyId = participantIds[1]!;
    const pBustId = started.payload.players.find(
      (p) => p.id !== pTransparentId && p.id !== pRawBodyId,
    )!.id;

    const patchedPlayers = started.payload.players.map((p) => {
      if (p.id === pTransparentId) {
        const { fullBodyReferenceUrl: _drop, ...rest } = p;
        return {
          ...rest,
          agentProfileId: "agent-insaf",
          contentRevisionId: "rev-insaf",
          avatarUrl: "/api/uploads/local?key=insaf-head.png",
        };
      }
      if (p.id === pRawBodyId) {
        const { fullBodyReferenceUrl: _drop, ...rest } = p;
        return {
          ...rest,
          agentProfileId: "agent-iole",
          contentRevisionId: "rev-iole",
          avatarUrl: "/api/uploads/local?key=iole-head.png",
        };
      }
      if (p.id === pBustId) {
        const { fullBodyReferenceUrl: _drop, ...rest } = p;
        return {
          ...rest,
          agentProfileId: "agent-bust",
          contentRevisionId: "rev-bust",
          avatarUrl: "/api/uploads/local?key=bust-head.png",
        };
      }
      return p;
    });
    const patchedEvents = rawEvents.map((event) =>
      event.type === "werewolf.started"
        ? { ...event, payload: { ...event.payload, players: patchedPlayers } }
        : event,
    );
    await db.insert(schema.werewolfEvents).values(
      patchedEvents.map((event) => ({ gameId, sequence: event.sequence, event })),
    );

    const cutParticipants = [pTransparentId, pRawBodyId, pBustId]
      .map((id) => source.cast.find((c) => c.id === id))
      .filter((c): c is NonNullable<typeof c> => Boolean(c));
    const publication: HouseCutsPublication = {
      version: "wolf-v1",
      audience: "mystery",
      cuts: [
        {
          id: "wcut-user-agents",
          title: "Ledger reckoning",
          context: "Day 1",
          angle: "Who silenced the note-taker?",
          payoff: null,
          participants: cutParticipants,
          sourceRefs: dialogueEntries.map((entry) => entry.id),
          replayHref: dialogueEntries.at(-1)?.replayHref ?? `/games/${slug}/replay?mode=mystery`,
          quotes: dialogueEntries.map((entry) => ({
            name: "Villager",
            text: entry.content.kind === "dialogue" ? entry.content.text : "",
            sourceRef: entry.id,
          })),
        },
      ],
    };
    await db.insert(schema.houseCutJobs).values(
      await storeFields(
        [
          {
            gameId,
            audience: "mystery" as const,
            status: "ready" as const,
            publication,
          },
        ],
        {
          source: "json-gzip",
          journal: "json-gzip",
          publication: "json-gzip",
        },
      ),
    );

    const snap = await readPublicHomepageScenesSnapshot(db, { store });
    expect(snap.data.werewolf).toHaveLength(1);
    const actors = snap.data.werewolf[0]!.actors;
    const insaf = actors.find((a) => a.playerId === pTransparentId);
    const iole = actors.find((a) => a.playerId === pRawBodyId);
    const bust = actors.find((a) => a.playerId === pBustId);

    // User agent with derived transparent cutout gets direct transparent cutoutUrl + confirmed headRectangle
    expect(insaf?.cutoutUrl).toBe("/api/uploads/local?key=transparent-insaf.png");
    expect(insaf?.headRectangle).toEqual(headRectInsaf);
    // User agent with frozen full-body reference (no transparentUrl yet) gets Werewolf ?image=body endpoint + headRectangle
    expect(iole?.cutoutUrl).toBe(
      `/api/werewolf/${encodeURIComponent(gameId)}/characters/${encodeURIComponent(pRawBodyId)}?audience=mystery&cursor=1&image=body`,
    );
    expect(iole?.headRectangle).toEqual(headRectIole);
    // Portrait-only agent falls back to its Werewolf portrait avatarUrl with headRectangle: null
    expect(bust?.cutoutUrl).toBe(bust?.avatarUrl);
    expect(bust?.cutoutUrl).not.toContain("image=body");
    expect(bust?.headRectangle).toBeNull();
  });

  test("resolves Influence full-body artwork from frozen contentRevisionId when persona.fullBodyReferenceUrl is absent", async () => {
    const gameId = "inf-revision-fallback-1";
    await seedInfluenceGameWithCut({
      id: gameId,
      slug: "frozen-revision-art",
      endedAt: "2026-12-22T12:00:00.000Z",
    });
    await db.insert(schema.users).values({ id: "owner-inf-1" });
    const bodyHash = "f".repeat(64);
    await db.insert(schema.agentContentAssets).values({
      hash: bodyHash,
      bytes: await storeBinary(Buffer.from("png")),
      transparentUrl: "/api/uploads/local?key=transparent-inf-body.png",
    });
    await db.insert(schema.agentProfiles).values({
      id: "agent-inf-1",
      userId: "owner-inf-1",
      name: "P1",
      personality: "Calculated",
    });
    const expectedHead = { x: 0.38, y: 0.04, width: 0.24, height: 0.14 };
    await db.insert(schema.agentContentRevisions).values({
      id: "rev-inf-1",
      agentProfileId: "agent-inf-1",
      userId: "owner-inf-1",
      fingerprint: "fp-inf-1",
      snapshot: await storeJson({
        name: "P1",
        avatarUrl: "/api/uploads/local?key=inf-head.png",
        fullBodyReferenceUrl: "/api/uploads/local?key=inf-body.png",
        headPosition: {
          rect: expectedHead,
          sourceUrl: "/api/uploads/local?key=inf-body.png",
          sourceHash: bodyHash,
          confirmation: { mode: "user", confirmedAt: "2026-12-20T00:00:00.000Z" },
        },
        assets: {
          "/api/uploads/local?key=inf-body.png": bodyHash,
        },
      }),
    });

    const players = await db
      .select()
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, gameId));
    const targetPlayer = players[0]!;
    const parsed = JSON.parse(targetPlayer.persona) as Record<string, unknown>;
    delete parsed.fullBodyReferenceUrl;
    parsed.contentRevisionId = "rev-inf-1";
    await db
      .update(schema.gamePlayers)
      .set({
        agentProfileId: "agent-inf-1",
        persona: JSON.stringify(parsed),
      })
      .where(eq(schema.gamePlayers.id, targetPlayer.id));

    const snap = await readPublicHomepageScenesSnapshot(db, { store });
    const actor = snap.data.influence[0]?.actors.find((a) => a.playerId === targetPlayer.id);
    expect(actor?.cutoutUrl).toBe("/api/uploads/local?key=transparent-inf-body.png");
    expect(actor?.headRectangle).toEqual(expectedHead);
  });

  test("readCharacterArtwork requires matching non-null agentProfileId for revision snapshots and preserves independent persona art (F-001)", async () => {
    const gameId = "inf-revision-ownership";
    await insertGame(db, { id: gameId, slug: "inf-revision-ownership", status: "completed" });
    await db.insert(schema.users).values({ id: "owner-own-1" });
    await db.insert(schema.agentProfiles).values([
      { id: "agent-owner-a", userId: "owner-own-1", name: "Owner A", personality: "Sharp" },
      { id: "agent-owner-b", userId: "owner-own-1", name: "Owner B", personality: "Calm" },
    ]);
    const revHash = "a".repeat(64);
    const independentHash = "b".repeat(64);
    await db.insert(schema.agentContentAssets).values([
      { hash: revHash, bytes: await storeBinary(Buffer.from("png")), transparentUrl: "/api/uploads/local?key=owner-a-transparent.png" },
      { hash: independentHash, bytes: await storeBinary(Buffer.from("png")), transparentUrl: "/api/uploads/local?key=indep-transparent.png" },
    ]);
    const revHead = { x: 0.35, y: 0.04, width: 0.28, height: 0.16 };
    const indepHead = { x: 0.4, y: 0.06, width: 0.22, height: 0.14 };
    await db.insert(schema.agentContentRevisions).values({
      id: "rev-owner-a",
      agentProfileId: "agent-owner-a",
      userId: "owner-own-1",
      fingerprint: "fp-owner-a",
      snapshot: await storeJson({
        name: "Owner A",
        fullBodyReferenceUrl: "/api/uploads/local?key=owner-a-body.png",
        headPosition: {
          rect: revHead,
          sourceUrl: "/api/uploads/local?key=owner-a-body.png",
          sourceHash: revHash,
          confirmation: { mode: "user", confirmedAt: "2026-12-20T00:00:00.000Z" },
        },
        assets: { "/api/uploads/local?key=owner-a-body.png": revHash },
      }),
    });

    await db.insert(schema.gamePlayers).values([
      {
        id: "seat-null-profile",
        gameId,
        agentProfileId: null,
        agentConfig: "{}",
        persona: JSON.stringify({ name: "Null Profile", contentRevisionId: "rev-owner-a" }),
      },
      {
        id: "seat-mismatched-profile",
        gameId,
        agentProfileId: "agent-owner-b",
        agentConfig: "{}",
        persona: JSON.stringify({ name: "Wrong Profile", contentRevisionId: "rev-owner-a" }),
      },
      {
        id: "seat-independent-null",
        gameId,
        agentProfileId: null,
        agentConfig: "{}",
        persona: JSON.stringify({
          name: "Legacy Bot",
          contentRevisionId: "rev-owner-a",
          fullBodyReferenceUrl: "/api/uploads/local?key=indep-body.png",
          headPosition: {
            rect: indepHead,
            sourceUrl: "/api/uploads/local?key=indep-body.png",
            sourceHash: independentHash,
            confirmation: { mode: "user", confirmedAt: "2026-12-20T00:00:00.000Z" },
          },
        }),
      },
    ]);

    const artwork = await readCharacterArtwork(db, gameId);
    const nullSeat = artwork.find((a) => a.id === "seat-null-profile");
    const wrongSeat = artwork.find((a) => a.id === "seat-mismatched-profile");
    const indepSeat = artwork.find((a) => a.id === "seat-independent-null");

    expect(nullSeat?.fullBodyReferenceUrl).toBeNull();
    expect(nullSeat?.headPosition).toBeNull();
    expect(nullSeat?.headRectangle).toBeUndefined();

    expect(wrongSeat?.fullBodyReferenceUrl).toBeNull();
    expect(wrongSeat?.headPosition).toBeNull();
    expect(wrongSeat?.headRectangle).toBeUndefined();

    expect(indepSeat?.fullBodyReferenceUrl).toBe("/api/uploads/local?key=indep-transparent.png");
    expect(indepSeat?.headRectangle).toEqual(indepHead);
    expect(indepSeat?.headPosition?.sourceHash).toBe(independentHash);
  });

  test("readCharacterArtwork excludes stale sourceHash, mismatched sourceUrl, and unconfirmed headPosition (F-002)", async () => {
    const gameId = "inf-head-integrity";
    await insertGame(db, { id: gameId, slug: "inf-head-integrity", status: "completed" });
    await db.insert(schema.users).values({ id: "owner-head-1" });
    await db.insert(schema.agentProfiles).values({
      id: "agent-head-1",
      userId: "owner-head-1",
      name: "Head Tester",
      personality: "Methodical",
    });
    const currentHash = "c".repeat(64);
    const staleHash = "d".repeat(64);
    await db.insert(schema.agentContentAssets).values({
      hash: currentHash,
      bytes: await storeBinary(Buffer.from("png")),
      transparentUrl: "/api/uploads/local?key=head-current-transparent.png",
    });
    const rect = { x: 0.35, y: 0.04, width: 0.26, height: 0.16 };
    await db.insert(schema.agentContentRevisions).values([
      {
        id: "rev-stale-hash",
        agentProfileId: "agent-head-1",
        userId: "owner-head-1",
        fingerprint: "fp-stale-hash",
        snapshot: await storeJson({
          name: "Stale Hash",
          fullBodyReferenceUrl: "/api/uploads/local?key=head-body.png",
          headPosition: {
            rect,
            sourceUrl: "/api/uploads/local?key=head-body.png",
            sourceHash: staleHash,
            confirmation: { mode: "user", confirmedAt: "2026-12-20T00:00:00.000Z" },
          },
          assets: { "/api/uploads/local?key=head-body.png": currentHash },
        }),
      },
      {
        id: "rev-wrong-url",
        agentProfileId: "agent-head-1",
        userId: "owner-head-1",
        fingerprint: "fp-wrong-url",
        snapshot: await storeJson({
          name: "Wrong URL",
          fullBodyReferenceUrl: "/api/uploads/local?key=head-body.png",
          headPosition: {
            rect,
            sourceUrl: "/api/uploads/local?key=other-body.png",
            sourceHash: currentHash,
            confirmation: { mode: "user", confirmedAt: "2026-12-20T00:00:00.000Z" },
          },
          assets: { "/api/uploads/local?key=head-body.png": currentHash },
        }),
      },
      {
        id: "rev-unconfirmed",
        agentProfileId: "agent-head-1",
        userId: "owner-head-1",
        fingerprint: "fp-unconfirmed",
        snapshot: await storeJson({
          name: "Unconfirmed",
          fullBodyReferenceUrl: "/api/uploads/local?key=head-body.png",
          headPosition: {
            rect,
            sourceUrl: "/api/uploads/local?key=head-body.png",
            sourceHash: currentHash,
          },
          assets: { "/api/uploads/local?key=head-body.png": currentHash },
        }),
      },
    ]);

    await db.insert(schema.gamePlayers).values([
      {
        id: "p-stale-hash",
        gameId,
        agentProfileId: "agent-head-1",
        agentConfig: "{}",
        persona: JSON.stringify({ name: "Stale Hash", contentRevisionId: "rev-stale-hash" }),
      },
      {
        id: "p-wrong-url",
        gameId,
        agentProfileId: "agent-head-1",
        agentConfig: "{}",
        persona: JSON.stringify({ name: "Wrong URL", contentRevisionId: "rev-wrong-url" }),
      },
      {
        id: "p-unconfirmed",
        gameId,
        agentProfileId: "agent-head-1",
        agentConfig: "{}",
        persona: JSON.stringify({ name: "Unconfirmed", contentRevisionId: "rev-unconfirmed" }),
      },
    ]);

    const artwork = await readCharacterArtwork(db, gameId);
    for (const id of ["p-stale-hash", "p-wrong-url", "p-unconfirmed"]) {
      const row = artwork.find((a) => a.id === id);
      expect(row?.fullBodyReferenceUrl).toBe("/api/uploads/local?key=head-current-transparent.png");
      expect(row?.headPosition).toBeNull();
      expect(row?.headRectangle).toBeUndefined();
    }
  });

  test("rejected versioned AWS S3 transparentUrl falls back cleanly through homepage and Werewolf body character delivery (F-003)", async () => {
    const gameId = "ww-versioned-s3-fallback";
    const slug = "ww-versioned-s3-fallback";
    await db.insert(schema.users).values({ id: "owner-ww-s3" });
    const bodyHash = "9".repeat(64);
    const portraitHash = "8".repeat(64);
    const bodyRawBytes = await sharp({
      create: { width: 8, height: 12, channels: 4, background: { r: 40, g: 120, b: 200, alpha: 1 } },
    }).png().toBuffer();
    const portraitRawBytes = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 200, g: 80, b: 40, alpha: 1 } },
    }).png().toBuffer();

    const versionedS3Url =
      "https://house-public-test.s3.us-west-1.amazonaws.com/characters/" + bodyHash + ".png?versionId=legacy-v1";
    await db.insert(schema.agentContentAssets).values([
      { hash: bodyHash, bytes: await storeBinary(bodyRawBytes), transparentUrl: versionedS3Url },
      { hash: portraitHash, bytes: await storeBinary(portraitRawBytes), transparentUrl: null },
    ]);
    await db.insert(schema.agentProfiles).values({
      id: "agent-ww-s3",
      userId: "owner-ww-s3",
      name: "Insaf S3",
      personality: "Sharp",
    });
    const headRect = { x: 0.34, y: 0.04, width: 0.28, height: 0.16 };
    await db.insert(schema.agentContentRevisions).values({
      id: "rev-ww-s3",
      agentProfileId: "agent-ww-s3",
      userId: "owner-ww-s3",
      fingerprint: "fp-ww-s3",
      snapshot: await storeJson({
        name: "Insaf S3",
        avatarUrl: "https://house-public-test.s3.us-west-1.amazonaws.com/avatars/insaf-head.png",
        fullBodyReferenceUrl: "https://house-public-test.s3.us-west-1.amazonaws.com/avatars/insaf-body.png",
        headPosition: {
          rect: headRect,
          sourceUrl: "https://house-public-test.s3.us-west-1.amazonaws.com/avatars/insaf-body.png",
          sourceHash: bodyHash,
          confirmation: { mode: "user", confirmedAt: "2026-12-20T00:00:00.000Z" },
        },
        assets: {
          "https://house-public-test.s3.us-west-1.amazonaws.com/avatars/insaf-body.png": bodyHash,
          "https://house-public-test.s3.us-west-1.amazonaws.com/avatars/insaf-head.png": portraitHash,
        },
      }),
    });

    await db.insert(schema.games).values({
      id: gameId,
      slug,
      gameKind: "werewolf",
      status: "completed",
      config: PUBLIC_CONFIG,
      createdAt: "2026-12-22T10:00:00.000Z",
      startedAt: "2026-12-22T10:01:00.000Z",
      endedAt: "2026-12-22T10:30:00.000Z",
    });
    await db.insert(schema.gameEpisodePresentations).values({
      gameId,
      title: "S3 Versioned Fallback",
      description: "Testing versioned S3 fallback.",
      status: "ready",
    });

    const rawEvents = cutWerewolfFixture().map((event) => ({ ...event, gameId }));
    const started = rawEvents.find((event) => event.type === "werewolf.started");
    if (!started || started.type !== "werewolf.started") throw new Error("Missing started fixture");
    const source = werewolfCutSource(rawEvents, slug, "mystery");
    const dialogueEntries = source.evidence
      .filter((entry) => entry.content.kind === "dialogue")
      .slice(0, 2);
    const targetId = dialogueEntries[0]!.participantIds[0]!;
    const patchedPlayers = started.payload.players.map((p) => {
      if (p.id !== targetId) return p;
      const { fullBodyReferenceUrl: _drop, ...rest } = p;
      return {
        ...rest,
        agentProfileId: "agent-ww-s3",
        contentRevisionId: "rev-ww-s3",
        avatarUrl: "https://house-public-test.s3.us-west-1.amazonaws.com/avatars/insaf-head.png",
      };
    });
    await db.insert(schema.werewolfEvents).values(
      rawEvents.map((event) => ({
        gameId,
        sequence: event.sequence,
        event: event.type === "werewolf.started"
          ? { ...event, payload: { ...event.payload, players: patchedPlayers } }
          : event,
      })),
    );
    const publication: HouseCutsPublication = {
      version: "wolf-v1",
      audience: "mystery",
      cuts: [
        {
          id: "wcut-s3",
          title: "Versioned fallback cut",
          context: "Day 1",
          angle: "S3 fallback",
          payoff: null,
          participants: source.cast.filter((c) => dialogueEntries[0]!.participantIds.includes(c.id)),
          sourceRefs: dialogueEntries.map((entry) => entry.id),
          replayHref: dialogueEntries.at(-1)?.replayHref ?? `/games/${slug}/replay?mode=mystery`,
          quotes: dialogueEntries.map((entry) => ({
            name: "Villager",
            text: entry.content.kind === "dialogue" ? entry.content.text : "",
            sourceRef: entry.id,
          })),
        },
      ],
    };
    await db.insert(schema.houseCutJobs).values(
      await storeFields(
        [{ gameId, audience: "mystery" as const, status: "ready" as const, publication }],
        { source: "json-gzip", journal: "json-gzip", publication: "json-gzip" },
      ),
    );

    const envKeys = [
      "HOUSE_OBJECT_STORAGE_PROVIDER",
      "HOUSE_OBJECT_STORAGE_REGION",
      "HOUSE_PUBLIC_BUCKET",
      "HOUSE_DATA_BUCKET",
      "HOUSE_EVIDENCE_BUCKET",
      "HOUSE_PUBLIC_BASE_URL",
      "INFLUENCE_STORAGE_BACKEND",
      "HOUSE_LOCAL_OBJECT_STORAGE",
    ] as const;
    const savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    try {
      delete process.env.INFLUENCE_STORAGE_BACKEND;
      delete process.env.HOUSE_LOCAL_OBJECT_STORAGE;
      process.env.HOUSE_OBJECT_STORAGE_PROVIDER = "aws";
      process.env.HOUSE_OBJECT_STORAGE_REGION = "us-west-1";
      process.env.HOUSE_PUBLIC_BUCKET = "house-public-test";
      process.env.HOUSE_DATA_BUCKET = "house-data-test";
      process.env.HOUSE_EVIDENCE_BUCKET = "house-evidence-test";
      process.env.HOUSE_PUBLIC_BASE_URL = "https://cdn.house.example";

      const snap = await readPublicHomepageScenesSnapshot(db, { store });
      const actor = snap.data.werewolf[0]?.actors.find((a) => a.playerId === targetId);
      expect(actor?.cutoutUrl).toBe(
        `/api/werewolf/${encodeURIComponent(gameId)}/characters/${encodeURIComponent(targetId)}?audience=mystery&cursor=1&image=body`,
      );
      expect(actor?.headRectangle).toEqual(headRect);

      // The emitted Werewolf character body endpoint must skip the unusable versioned derivative
      // and deliver the frozen body payload cleanly without throwing.
      const resolved = await resolvePublicWerewolfCharacter(db, gameId, targetId, "body");
      expect(resolved).toBeTruthy();
      expect(resolved && "key" in resolved).toBe(true);
      const deliveredBytes = await readWerewolfCharacter(db, gameId, targetId, "body");
      expect(deliveredBytes).toEqual(bodyRawBytes);
    } finally {
      for (const key of envKeys) {
        const prev = savedEnv[key];
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
    }
  });

  test("transient Werewolf metadata errors propagate instead of persisting degraded portrait snapshots, and recover on retry (F-004)", async () => {
    const gameId = "ww-transient-metadata-failure";
    const slug = "ww-transient-metadata-failure";
    await db.insert(schema.users).values({ id: "owner-ww-fail" });
    const bodyHash = "7".repeat(64);
    await db.insert(schema.agentContentAssets).values({
      hash: bodyHash,
      bytes: await storeBinary(Buffer.from("png")),
      transparentUrl: "/api/uploads/local?key=ww-recovered-body.png",
    });
    await db.insert(schema.agentProfiles).values({
      id: "agent-ww-fail",
      userId: "owner-ww-fail",
      name: "Recoverable Agent",
      personality: "Steady",
    });
    await db.insert(schema.agentContentRevisions).values({
      id: "rev-ww-fail",
      agentProfileId: "agent-ww-fail",
      userId: "owner-ww-fail",
      fingerprint: "fp-ww-fail",
      snapshot: await storeJson({
        name: "Recoverable Agent",
        avatarUrl: "/api/uploads/local?key=ww-fail-head.png",
        fullBodyReferenceUrl: "/api/uploads/local?key=ww-fail-body.png",
        assets: { "/api/uploads/local?key=ww-fail-body.png": bodyHash },
      }),
    });
    await db.insert(schema.games).values({
      id: gameId,
      slug,
      gameKind: "werewolf",
      status: "completed",
      config: PUBLIC_CONFIG,
      createdAt: "2026-12-22T10:00:00.000Z",
      startedAt: "2026-12-22T10:01:00.000Z",
      endedAt: "2026-12-22T10:30:00.000Z",
    });
    await db.insert(schema.gameEpisodePresentations).values({
      gameId,
      title: "Transient Failure Recovery",
      description: "Testing retry durability.",
      status: "ready",
    });

    const rawEvents = cutWerewolfFixture().map((event) => ({ ...event, gameId }));
    const started = rawEvents.find((event) => event.type === "werewolf.started");
    if (!started || started.type !== "werewolf.started") throw new Error("Missing started fixture");
    const source = werewolfCutSource(rawEvents, slug, "mystery");
    const dialogueEntries = source.evidence
      .filter((entry) => entry.content.kind === "dialogue")
      .slice(0, 2);
    const targetId = dialogueEntries[0]!.participantIds[0]!;
    const patchedPlayers = started.payload.players.map((p) => {
      if (p.id !== targetId) return p;
      const { fullBodyReferenceUrl: _drop, ...rest } = p;
      return {
        ...rest,
        agentProfileId: "agent-ww-fail",
        contentRevisionId: "rev-ww-fail",
        avatarUrl: "/api/uploads/local?key=ww-fail-head.png",
      };
    });
    await db.insert(schema.werewolfEvents).values(
      rawEvents.map((event) => ({
        gameId,
        sequence: event.sequence,
        event: event.type === "werewolf.started"
          ? { ...event, payload: { ...event.payload, players: patchedPlayers } }
          : event,
      })),
    );
    const publication: HouseCutsPublication = {
      version: "wolf-v1",
      audience: "mystery",
      cuts: [
        {
          id: "wcut-transient",
          title: "Transient test",
          context: "Day 1",
          angle: "Retry safety",
          payoff: null,
          participants: source.cast.filter((c) => dialogueEntries[0]!.participantIds.includes(c.id)),
          sourceRefs: dialogueEntries.map((entry) => entry.id),
          replayHref: dialogueEntries.at(-1)?.replayHref ?? `/games/${slug}/replay?mode=mystery`,
          quotes: dialogueEntries.map((entry) => ({
            name: "Villager",
            text: entry.content.kind === "dialogue" ? entry.content.text : "",
            sourceRef: entry.id,
          })),
        },
      ],
    };
    await db.insert(schema.houseCutJobs).values(
      await storeFields(
        [{ gameId, audience: "mystery" as const, status: "ready" as const, publication }],
        { source: "json-gzip", journal: "json-gzip", publication: "json-gzip" },
      ),
    );

    // Inject a transient DB error specifically when werewolfReferenceMetadata queries agentContentRevisions.
    let failOnce = true;
    const wrapSelect = <T extends Pick<DrizzleDB, "select">>(target: T): T =>
      new Proxy(target, {
        get(obj, prop, receiver) {
          if (prop === "select") {
            return (...args: Parameters<DrizzleDB["select"]>) => {
              const builder = obj.select(...args);
              return new Proxy(builder, {
                get(bObj, bProp, bReceiver) {
                  if (bProp === "from") {
                    return (table: unknown) => {
                      if (failOnce && table === schema.agentContentRevisions) {
                        failOnce = false;
                        throw new Error("Simulated transient revision read failure");
                      }
                      return bObj.from(table as Parameters<typeof bObj.from>[0]);
                    };
                  }
                  return Reflect.get(bObj, bProp, bReceiver);
                },
              });
            };
          }
          if (prop === "transaction") {
            return (callback: (tx: DrizzleDB) => Promise<unknown>) =>
              (obj as unknown as DrizzleDB).transaction((tx) =>
                callback(wrapSelect(tx as unknown as DrizzleDB)),
              );
          }
          return Reflect.get(obj, prop, receiver);
        },
      });

    await expect(
      readPublicHomepageScenesSnapshot(wrapSelect(db), { store }),
    ).rejects.toThrow("Simulated transient revision read failure");
    // No degraded portrait-only snapshot was persisted to S3.
    expect(await store.get(PROJECTION_KEYS.homepageScenes)).toBeNull();

    // Once the transient error clears, retry builds and persists the full-body snapshot.
    const recovered = await readPublicHomepageScenesSnapshot(db, { store });
    expect(recovered.source).toBe("miss");
    const actor = recovered.data.werewolf[0]?.actors.find((a) => a.playerId === targetId);
    expect(actor?.cutoutUrl).toBe("/api/uploads/local?key=ww-recovered-body.png");
    expect(await store.get(PROJECTION_KEYS.homepageScenes)).not.toBeNull();
  });

  test("invalidates pre-fix schemaVersion 1 cached portrait-only Werewolf snapshots and rebuilds with full-body cutouts (F-005)", async () => {
    const gameId = "ww-stale-v1-cache";
    const slug = "ww-stale-v1-cache";
    await db.insert(schema.users).values({ id: "owner-ww-v1" });
    const bodyHash = "6".repeat(64);
    await db.insert(schema.agentContentAssets).values({
      hash: bodyHash,
      bytes: await storeBinary(Buffer.from("png")),
      transparentUrl: "/api/uploads/local?key=ww-v2-fullbody.png",
    });
    await db.insert(schema.agentProfiles).values({
      id: "agent-ww-v1",
      userId: "owner-ww-v1",
      name: "Insaf Cached",
      personality: "Sharp",
    });
    const headRect = { x: 0.35, y: 0.04, width: 0.28, height: 0.16 };
    await db.insert(schema.agentContentRevisions).values({
      id: "rev-ww-v1",
      agentProfileId: "agent-ww-v1",
      userId: "owner-ww-v1",
      fingerprint: "fp-ww-v1",
      snapshot: await storeJson({
        name: "Insaf Cached",
        avatarUrl: "/api/uploads/local?key=ww-v1-head.png",
        fullBodyReferenceUrl: "/api/uploads/local?key=ww-v1-body.png",
        headPosition: {
          rect: headRect,
          sourceUrl: "/api/uploads/local?key=ww-v1-body.png",
          sourceHash: bodyHash,
          confirmation: { mode: "user", confirmedAt: "2026-12-20T00:00:00.000Z" },
        },
        assets: { "/api/uploads/local?key=ww-v1-body.png": bodyHash },
      }),
    });
    await db.insert(schema.games).values({
      id: gameId,
      slug,
      gameKind: "werewolf",
      status: "completed",
      config: PUBLIC_CONFIG,
      createdAt: "2026-12-22T10:00:00.000Z",
      startedAt: "2026-12-22T10:01:00.000Z",
      endedAt: "2026-12-22T10:30:00.000Z",
    });
    await db.insert(schema.gameEpisodePresentations).values({
      gameId,
      title: "Legacy Cached Snapshot",
      description: "Stale v1 portrait cache test.",
      status: "ready",
    });

    const rawEvents = cutWerewolfFixture().map((event) => ({ ...event, gameId }));
    const started = rawEvents.find((event) => event.type === "werewolf.started");
    if (!started || started.type !== "werewolf.started") throw new Error("Missing started fixture");
    const source = werewolfCutSource(rawEvents, slug, "mystery");
    const dialogueEntries = source.evidence
      .filter((entry) => entry.content.kind === "dialogue")
      .slice(0, 2);
    const targetId = dialogueEntries[0]!.participantIds[0]!;
    const patchedPlayers = started.payload.players.map((p) => {
      if (p.id !== targetId) return p;
      const { fullBodyReferenceUrl: _drop, ...rest } = p;
      return {
        ...rest,
        agentProfileId: "agent-ww-v1",
        contentRevisionId: "rev-ww-v1",
        avatarUrl: "/api/uploads/local?key=ww-v1-head.png",
      };
    });
    await db.insert(schema.werewolfEvents).values(
      rawEvents.map((event) => ({
        gameId,
        sequence: event.sequence,
        event: event.type === "werewolf.started"
          ? { ...event, payload: { ...event.payload, players: patchedPlayers } }
          : event,
      })),
    );
    const publication: HouseCutsPublication = {
      version: "wolf-v1",
      audience: "mystery",
      cuts: [
        {
          id: "wcut-v1",
          title: "Stale cache cut",
          context: "Day 1",
          angle: "Cache invalidation",
          payoff: null,
          participants: source.cast.filter((c) => dialogueEntries[0]!.participantIds.includes(c.id)),
          sourceRefs: dialogueEntries.map((entry) => entry.id),
          replayHref: dialogueEntries.at(-1)?.replayHref ?? `/games/${slug}/replay?mode=mystery`,
          quotes: dialogueEntries.map((entry) => ({
            name: "Villager",
            text: entry.content.kind === "dialogue" ? entry.content.text : "",
            sourceRef: entry.id,
          })),
        },
      ],
    };
    await db.insert(schema.houseCutJobs).values(
      await storeFields(
        [{ gameId, audience: "mystery" as const, status: "ready" as const, publication }],
        { source: "json-gzip", journal: "json-gzip", publication: "json-gzip" },
      ),
    );

    // Seed a pre-fix schemaVersion 1 cached projection with square portrait fallback URLs.
    const staleV1Snapshot = {
      schemaVersion: 1,
      generatedAt: "2026-12-22T11:00:00.000Z",
      influence: [],
      werewolf: [
        {
          id: `${gameId}:wcut-v1`,
          gameId,
          gameSlug: slug,
          gameKind: "werewolf",
          gameTitle: "Legacy Cached Snapshot",
          cutTitle: "Stale cache cut",
          phaseLabel: "Day 1 · Village",
          replayHref: `/games/${slug}/replay?mode=mystery`,
          completedAt: "2026-12-22T10:30:00.000Z",
          backdropUrl: "/visual/werewolf/rooms-v1/village-hall.webp",
          actors: [
            {
              playerId: targetId,
              name: "Insaf Cached",
              avatarUrl: `/api/werewolf/${gameId}/characters/${targetId}?audience=mystery&cursor=1`,
              cutoutUrl: `/api/werewolf/${gameId}/characters/${targetId}?audience=mystery&cursor=1`,
              personaKey: null,
              headRectangle: null,
            },
          ],
          beats: [
            {
              id: "w:1",
              speakerId: targetId,
              speakerName: "Insaf Cached",
              thinking: null,
              speech: "Legacy portrait beat.",
              audioUrl: null,
              thinkingAudioUrl: null,
            },
          ],
        },
      ],
    };
    expect(isHomepageScenesSnapshot(staleV1Snapshot)).toBe(false);
    await store.put(PROJECTION_KEYS.homepageScenes, JSON.stringify(staleV1Snapshot));

    // First read invalidates the v1 portrait snapshot and rebuilds with v2 full-body cutouts.
    const rebuilt = await readPublicHomepageScenesSnapshot(db, { store });
    expect(rebuilt.source).toBe("miss");
    expect(rebuilt.data.schemaVersion).toBe(2);
    const actor = rebuilt.data.werewolf[0]?.actors.find((a) => a.playerId === targetId);
    expect(actor?.cutoutUrl).toBe("/api/uploads/local?key=ww-v2-fullbody.png");
    expect(actor?.headRectangle).toEqual(headRect);

    // Subsequent read is a cache hit serving the refreshed v2 snapshot.
    const cached = await readPublicHomepageScenesSnapshot(db, { store });
    expect(cached.source).toBe("hit");
    expect(cached.data.schemaVersion).toBe(2);
  });
});
