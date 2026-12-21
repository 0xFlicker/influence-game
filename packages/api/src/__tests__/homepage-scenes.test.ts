import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { DEFAULT_MODEL_CATALOG_ID } from "@influence/engine";
import type { HouseCutsPublication } from "@influence/engine/house-cuts/publication";
import { cutWerewolfFixture } from "@influence/engine/house-cuts/fixtures";
import { werewolfCutSource } from "@influence/engine/house-cuts/werewolf-source";
import { schema, type DrizzleDB } from "../db/index.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";
import { DATABASE_STATE_HEADER } from "../middleware/database-wake.js";
import { createGameRoutes } from "../routes/games.js";
import {
  flushPendingCloudDispatches,
  setCloudJobTransportForTests,
} from "../services/cloud-job-dispatcher.js";
import { backfillMissingHouseCuts } from "../services/house-cut-queue.js";
import { storeFields } from "../services/payload-storage.js";
import {
  PROJECTION_KEYS,
  createMemoryPublicProjectionStore,
  refreshPublicProjectionsForTransition,
  setPublicProjectionStoreForTests,
  type MemoryPublicProjectionStore,
  type PublicHomepageScenesSnapshot,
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
          replayHref: `/games/${opts.slug}/replay?seq=10`,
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

  if (opts.includeCut !== false) {
    const source = werewolfCutSource(events, opts.slug, "mystery");
    const dialogueEntries = source.evidence
      .filter((entry) => entry.content.kind === "dialogue")
      .slice(0, 2);
    const participants = source.cast.filter((member) =>
      dialogueEntries.some((entry) => entry.participantIds.includes(member.id)),
    );

    const publication: HouseCutsPublication = {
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
          replayHref: dialogueEntries.at(-1)?.replayHref ?? `/games/${opts.slug}/replay?mode=mystery`,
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

    await db.insert(schema.houseCutJobs).values(
      await storeFields(
        {
          gameId: opts.id,
          audience: "mystery",
          status: "ready",
          publication,
        },
        { source: "json-gzip", journal: "json-gzip", publication: "json-gzip" },
      ),
    );
  }
}

describe("homepage broadcast scenes projection & House Cuts backfill", () => {
  test("hydrates Influence & Werewolf ready cuts, serves 0-DB cache hits, and excludes hidden/unlisted games", async () => {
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
    await seedWerewolfGameWithCut({
      id: "wolf-public",
      slug: "hazy-ruby-sand",
      endedAt: "2026-12-06T15:00:00.000Z",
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
    expect(wakeChecks).toBe(1);

    const payload = (await first.json()) as PublicHomepageScenesSnapshot;
    expect(payload.schemaVersion).toBe(1);
    expect(payload.influence).toHaveLength(1);
    expect(payload.influence[0]?.gameSlug).toBe("abacus-spill");
    expect(payload.influence[0]?.beats).toHaveLength(2);
    expect(payload.influence[0]?.beats[0]?.thinking).toContain("lock her vote");
    expect(payload.influence[0]?.beats[0]?.speech).toContain("first vote");
    expect(payload.influence[0]?.actors.map((a) => a.name)).toEqual(["Claudia", "Milo"]);
    expect(payload.influence[0]?.replayHref).toBe("/games/abacus-spill/replay?seq=10");

    expect(payload.werewolf).toHaveLength(1);
    expect(payload.werewolf[0]?.gameSlug).toBe("hazy-ruby-sand");
    expect(payload.werewolf[0]?.beats.length).toBeGreaterThanOrEqual(2);
    // Mystery mode must NEVER expose private wolf thinking
    for (const beat of payload.werewolf[0]!.beats) {
      expect(beat.thinking).toBeNull();
    }

    // 2. Second request serves straight from S3 store with 0 DB wake checks
    const second = await app.request("http://localhost/api/homepage/scenes");
    expect(second.status).toBe(200);
    expect(second.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(second.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(wakeChecks).toBe(1);
    expect(store.keys()).toContain(PROJECTION_KEYS.homepageScenes);

    // 3. Hiding a game immediately refreshes homepage/scenes.json
    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-06T16:00:00.000Z" })
      .where(eq(schema.games.id, "inf-public"));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_hidden", gameId: "inf-public", gameSlug: "abacus-spill" },
      { store },
    );

    const third = await app.request("http://localhost/api/homepage/scenes");
    expect(third.status).toBe(200);
    expect(third.headers.get(PROJECTION_HEADER)).toBe("hit");
    const afterHide = (await third.json()) as PublicHomepageScenesSnapshot;
    expect(afterHide.influence).toHaveLength(0);
    expect(afterHide.werewolf).toHaveLength(1);
  });

  test("backfillMissingHouseCuts enqueues missing completed public games onto the AWS house_cut task queue without touching existing or failed jobs", async () => {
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
      await seedInfluenceGameWithCut({
        id: "inf-ready",
        slug: "already-ready",
        endedAt: "2026-12-06T10:00:00.000Z",
        includeCut: true,
      });
      await seedInfluenceGameWithCut({
        id: "inf-missing",
        slug: "needs-cut",
        endedAt: "2026-12-06T11:00:00.000Z",
        includeCut: false,
      });
      await seedInfluenceGameWithCut({
        id: "inf-failed",
        slug: "failed-cut",
        endedAt: "2026-12-06T12:00:00.000Z",
        includeCut: false,
      });
      await db.insert(schema.houseCutJobs).values(
        await storeFields(
          { gameId: "inf-failed", audience: "public", status: "failed", failure: "timeout" },
          { source: "json-gzip", journal: "json-gzip", publication: "json-gzip" },
        ),
      );
      await seedWerewolfGameWithCut({
        id: "wolf-missing",
        slug: "wolf-needs-cut",
        endedAt: "2026-12-06T13:00:00.000Z",
        includeCut: false,
      });

      // Preview mode makes zero writes or dispatches
      const preview = await backfillMissingHouseCuts(db, { preview: true, limit: 10 });
      expect(preview.queued).toBe(false);
      expect(preview.gameIds).toEqual(["wolf-missing", "inf-missing"]);
      expect(preview.skipped).toBe(2);
      expect(dispatched).toHaveLength(0);

      // Live backfill inserts queued house_cut_jobs and dispatches house_cut AWS jobs
      const queued = await backfillMissingHouseCuts(db, { preview: false, limit: 10 });
      await flushPendingCloudDispatches();
      expect(queued.queued).toBe(true);
      expect(queued.gameIds).toEqual(["wolf-missing", "inf-missing"]);
      expect(dispatched).toEqual([
        { kind: "house_cut", targetId: "wolf-missing" },
        { kind: "house_cut", targetId: "inf-missing" },
      ]);

      const wolfJobs = await db
        .select()
        .from(schema.houseCutJobs)
        .where(eq(schema.houseCutJobs.gameId, "wolf-missing"));
      expect(wolfJobs.map((j) => j.audience).sort()).toEqual(["mystery", "omniscient"]);

      // Subsequent call finds nothing new to queue
      const secondRun = await backfillMissingHouseCuts(db, { preview: false, limit: 10 });
      expect(secondRun.gameIds).toEqual([]);
    } finally {
      if (prevQueueUrl === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
    }
  });
});
