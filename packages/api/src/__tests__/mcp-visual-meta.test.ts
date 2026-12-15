import { describe, expect, test } from "bun:test";
import type { DrizzleDB } from "../db/index.js";
import {
  computeProjectionEtag,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { GAME_PROJECTION_KEYS } from "../services/public-game-projections.js";
import { PROFILE_PROJECTION_KEYS } from "../services/public-profile-projections.js";
import {
  resolveGameVisuals,
  resolveGamesCatalogVisuals,
  resolveSeasonStandingsVisuals,
  resolveToolHouseVisuals,
} from "../game-mcp/visual-meta.js";

function createMemoryStore(initial: Record<string, unknown>): PublicProjectionStore {
  const map = new Map<string, string>(
    Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]),
  );
  return {
    backend: "memory",
    async get(key: string) {
      const body = map.get(key);
      if (body === undefined) return null;
      return { body, etag: computeProjectionEtag(body) };
    },
    async put(key: string, body: string) {
      map.set(key, body);
      return { etag: computeProjectionEtag(body) };
    },
    async delete(key: string) {
      map.delete(key);
    },
  };
}

function createFailOnAccessDb(): DrizzleDB {
  return new Proxy({} as DrizzleDB, {
    get(_target, prop) {
      throw new Error(`Unexpected SQL DB access on projection hit: db.${String(prop)}`);
    },
  });
}

function completedEnvelope(
  gameId: string,
  slug: string,
  gameKind: "influence" | "werewolf",
  view: "episode" | "detail" | "visual" | "werewolf-characters",
  payload: Record<string, unknown>,
) {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-10T00:00:00.000Z",
    gameId,
    slug,
    gameKind,
    status: "completed",
    visibility: "public",
    view,
    payload,
  };
}

describe("MCP _meta.houseVisuals projection-first resolution", () => {
  test("list_games resolves catalog cards from public games overview projection with zero DB calls", async () => {
    const store = createMemoryStore({
      "games/overview/default.json": {
        schemaVersion: 1,
        generatedAt: "2026-12-10T00:00:00.000Z",
        seasons: [],
        pages: {
          "kind=all": {
            nextCursor: null,
            items: [
              { kind: "influence", game: {
                id: "g-inf-1",
                slug: "spark-match",
                gameKind: "influence",
                status: "completed",
                episode: {
                  coverUrl: "/api/games/g-inf-1/visual/artifacts/main-1.webp",
                  cast: [
                    {
                      name: "Finn",
                      avatarUrl: "/api/public/agents/a1/art?kind=portrait",
                      personaKey: "finn",
                    },
                    {
                      name: "Nyx",
                      avatarUrl: "/api/public/agents/a2/art?kind=portrait",
                    },
                  ],
                },
              } },
              { kind: "werewolf", game: {
                id: "g-ww-1",
                slug: "lantern-night",
                gameKind: "werewolf",
                status: "completed",
                episode: {
                  cast: [
                    {
                      name: "Vera",
                      avatarUrl: "/api/public/agents/a3/art?kind=portrait",
                      personaKey: "vera",
                    },
                  ],
                },
              } },
            ],
          },
        },
      },
    });

    const visuals = await resolveGamesCatalogVisuals(
      [
        { id: "g-inf-1", slug: "spark-match", gameKind: "influence", status: "completed" },
        { id: "g-ww-1", slug: "lantern-night", gameKind: "werewolf", status: "completed" },
      ],
      { store, db: createFailOnAccessDb() },
    );

    expect(visuals?.schemaVersion).toBe(1);
    expect(visuals?.games?.["spark-match"]?.backdropUrl).toBe("/api/games/g-inf-1/visual/artifacts/main-1.webp");
    expect(visuals?.games?.["spark-match"]?.cast.length).toBe(2);
    expect(visuals?.games?.["lantern-night"]?.backdropUrl).toBe("/visual/werewolf/lantern-village.webp");
    expect(visuals?.games?.["lantern-night"]?.cast[0]?.name).toBe("Vera");
  });

  test("a stale mixed overview never supplies art and unsupported rows never get Influence cards", async () => {
    const store = createMemoryStore({
      "games/overview/default.json": {
        schemaVersion: 1,
        seasons: [],
        pages: { "kind=all": { items: [
          { kind: "influence", game: { id: "a", slug: "visible", episode: { cast: [{ name: "stale" }] } } },
          { kind: "unknown", game: { id: "b", slug: "hidden" } },
        ] } },
      },
    });
    const visuals = await resolveGamesCatalogVisuals([
      { id: "a", slug: "visible", gameKind: "influence" },
      { id: "b", slug: "hidden", gameKind: "unknown" },
    ], { store });
    expect(visuals?.games?.visible?.cast).toEqual([]);
    expect(visuals?.games?.hidden).toBeUndefined();
    expect(JSON.stringify(visuals)).not.toContain("stale");
  });

  test("read_game_brief resolves Influence backdrop and player art from completed projections with zero DB calls", async () => {
    const store = createMemoryStore({
      [GAME_PROJECTION_KEYS.completedGameView("spark-match", "episode")]: completedEnvelope(
        "g-inf-1",
        "spark-match",
        "influence",
        "episode",
        {
          coverUrl: "/api/games/g-inf-1/visual/artifacts/council-bg.webp",
          cast: [
            {
              id: "p1",
              name: "Finn",
              avatarUrl: "/api/public/agents/a1/art?kind=portrait",
            },
          ],
        },
      ),
      [GAME_PROJECTION_KEYS.completedGameView("spark-match", "detail")]: completedEnvelope(
        "g-inf-1",
        "spark-match",
        "influence",
        "detail",
        {
          players: [
            {
              id: "p1",
              name: "Finn",
              agentProfileId: "a1",
              avatarUrl: "/api/public/agents/a1/art?kind=portrait",
            },
            {
              id: "p2",
              name: "Nyx",
              personaKey: "nyx",
              // Presigned S3 URL must be rejected
              avatarUrl: "https://bucket.s3.amazonaws.com/foo.png?X-Amz-Signature=secret",
            },
          ],
        },
      ),
    });

    const visuals = await resolveGameVisuals("spark-match", {
      store,
      db: createFailOnAccessDb(),
    });

    expect(visuals?.schemaVersion).toBe(1);
    expect(visuals?.backdropUrl).toBe("/api/games/g-inf-1/visual/artifacts/council-bg.webp");
    expect(visuals?.players?.p1?.fullBodyUrl).toBe("/api/public/agents/a1/art?kind=full-body");
    expect(visuals?.players?.finn?.avatarUrl).toBe("/api/public/agents/a1/art?kind=portrait");
    // Presigned URL rejected; personaKey preserved for client persona fallback
    expect(visuals?.players?.nyx?.avatarUrl).toBeUndefined();
    expect(visuals?.players?.nyx?.personaKey).toBe("nyx");
  });

  test("read_game_results resolves Werewolf characters from public characters projection without leaking role fields", async () => {
    const store = createMemoryStore({
      [GAME_PROJECTION_KEYS.completedGameView("lantern-night", "werewolf-characters")]: completedEnvelope(
        "g-ww-1",
        "lantern-night",
        "werewolf",
        "werewolf-characters",
        {
          characters: [
            {
              playerId: "wp1",
              name: "Vera",
              portraitUrl: "/api/werewolf/games/g-ww-1/visual/artifacts/vera-portrait.webp",
              fullBodyUrl: "/api/werewolf/games/g-ww-1/visual/artifacts/vera-body.webp",
              role: "werewolf",
            },
          ],
        },
      ),
      [GAME_PROJECTION_KEYS.completedGameView("lantern-night", "visual")]: completedEnvelope(
        "g-ww-1",
        "lantern-night",
        "werewolf",
        "visual",
        {
          scenes: [
            {
              sceneKey: "village-square",
              imageUrl: "/api/werewolf/games/g-ww-1/visual/artifacts/village.webp",
            },
          ],
        },
      ),
    });

    const visuals = await resolveGameVisuals("lantern-night", {
      store,
      db: createFailOnAccessDb(),
      gameKindHint: "werewolf",
    });

    expect(visuals?.gameKind).toBe("werewolf");
    expect(visuals?.backdropUrl).toBe("/api/werewolf/games/g-ww-1/visual/artifacts/village.webp");
    expect(visuals?.players?.vera?.avatarUrl).toBe("/api/werewolf/games/g-ww-1/visual/artifacts/vera-portrait.webp");
    expect(visuals?.players?.vera?.fullBodyUrl).toBe("/api/werewolf/games/g-ww-1/visual/artifacts/vera-body.webp");
    // Ensure role spoiler is never placed on HouseVisualPlayer
    expect("role" in (visuals?.players?.vera ?? {})).toBe(false);
  });

  test("read_season_standings hydrates agent and architect portraits from public profile projections with zero DB calls", async () => {
    const store = createMemoryStore({
      [PROFILE_PROJECTION_KEYS.agentProfileById("agent-1")]: {
        schemaVersion: 1,
        profile: {
          name: "Finn",
          avatarUrl: "/api/public/agents/agent-1/art?kind=portrait",
          fullBodyImageUrl: "/api/public/agents/agent-1/art?kind=full-body",
        },
      },
      [PROFILE_PROJECTION_KEYS.playerHandlePointer("flick")]: {
        publicId: "u1",
      },
      [PROFILE_PROJECTION_KEYS.playerProfileByPublicId("u1")]: {
        schemaVersion: 1,
        profile: {
          identity: {
            publicId: "u1",
            handle: "flick",
            displayName: "Flick",
            avatarUrl: "/api/agent-profiles/images/abc123",
          },
        },
      },
    });

    const visuals = await resolveSeasonStandingsVisuals(
      {
        season: { slug: "season-1", name: "Season 1" },
        agentStandings: [{ rank: 1, agentProfileId: "agent-1", agentName: "Finn" }],
        architectStandings: [{ rank: 1, owner: { handle: "flick", displayName: "Flick" } }],
      },
      { store },
    );

    expect(visuals?.players?.["agent-1"]?.fullBodyUrl).toBe("/api/public/agents/agent-1/art?kind=full-body");
    expect(visuals?.players?.flick?.avatarUrl).toBe("/api/agent-profiles/images/abc123");
  });

  test("resolveToolHouseVisuals ignores non-visual tools and returns null cleanly", async () => {
    const store = createMemoryStore({});
    const out = await resolveToolHouseVisuals(
      "get_rules",
      {},
      { rules: "Influence rules..." },
      { store, db: createFailOnAccessDb() },
    );
    expect(out).toBeNull();
  });

  test("resolves legacy Linode public asset URLs to configured AWS delivery origin", async () => {
    const envKeys = [
      "HOUSE_OBJECT_STORAGE_PROVIDER",
      "HOUSE_OBJECT_STORAGE_REGION",
      "HOUSE_PUBLIC_BUCKET",
      "HOUSE_DATA_BUCKET",
      "HOUSE_EVIDENCE_BUCKET",
      "HOUSE_PUBLIC_BASE_URL",
      "HOUSE_LEGACY_PUBLIC_BASE_URLS",
    ] as const;
    const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    const cropKey = `pfp/crops/${"a".repeat(64)}.webp`;
    const legacyVirtual = `https://influence-assets-prd.us-iad-10.linodeobjects.com/${cropKey}`;
    const legacyPath = "https://us-iad-10.linodeobjects.com/influence-assets-prd/characters/finn.webp";
    const expectedVirtual = `https://assets.thehouse.game/${cropKey}`;
    const expectedPath = "https://assets.thehouse.game/characters/finn.webp";
    Object.assign(process.env, {
      HOUSE_OBJECT_STORAGE_PROVIDER: "aws",
      HOUSE_OBJECT_STORAGE_REGION: "us-west-1",
      HOUSE_PUBLIC_BUCKET: "house-test-public",
      HOUSE_DATA_BUCKET: "house-test-data",
      HOUSE_EVIDENCE_BUCKET: "house-test-evidence",
      HOUSE_PUBLIC_BASE_URL: "https://assets.thehouse.game",
      HOUSE_LEGACY_PUBLIC_BASE_URLS: "https://influence-assets-prd.us-iad-10.linodeobjects.com,https://us-iad-10.linodeobjects.com/influence-assets-prd",
    });
    try {
      const store = createMemoryStore({
        [GAME_PROJECTION_KEYS.completedGameView("legacy-match", "episode")]: completedEnvelope(
          "g-legacy-1",
          "legacy-match",
          "influence",
          "episode",
          {
            coverUrl: legacyPath,
            cast: [{ id: "p1", name: "Finn", avatarUrl: legacyVirtual }],
          },
        ),
        [GAME_PROJECTION_KEYS.completedGameView("legacy-match", "detail")]: completedEnvelope(
          "g-legacy-1",
          "legacy-match",
          "influence",
          "detail",
          {
            players: [
              { id: "p1", name: "Finn", avatarUrl: legacyVirtual },
              { id: "p2", name: "Versioned", avatarUrl: `${legacyVirtual}?versionId=retained-v1` },
            ],
          },
        ),
        [PROFILE_PROJECTION_KEYS.agentProfileById("agent-legacy")]: {
          schemaVersion: 1,
          profile: { name: "Finn", avatarUrl: legacyVirtual, fullBodyImageUrl: legacyPath },
        },
      });

      const visuals = await resolveGameVisuals("legacy-match", {
        store,
        db: createFailOnAccessDb(),
      });
      expect(visuals?.backdropUrl).toBe(expectedPath);
      expect(visuals?.players?.p1?.avatarUrl).toBe(expectedVirtual);
      expect(visuals?.players?.p2?.avatarUrl).toBeUndefined();

      const standings = await resolveSeasonStandingsVisuals(
        {
          season: { slug: "season-0", name: "Season 0" },
          agentStandings: [{ rank: 1, agentProfileId: "agent-legacy", agentName: "Finn" }],
        },
        { store },
      );
      expect(standings?.players?.["agent-legacy"]?.avatarUrl).toBe(expectedVirtual);
      expect(standings?.players?.["agent-legacy"]?.fullBodyUrl).toBe(expectedPath);
    } finally {
      for (const key of envKeys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });
});
