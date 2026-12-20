import { describe, expect, test } from "bun:test";
import type { ProductionMoment } from "@influence/engine/production-moments";
import type { EditorialSource } from "../services/production-editorial-source.js";
import { buildMomentDisplayMeta } from "../services/production-editorial.js";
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

  test("resolveToolHouseVisuals short-circuits rejected producer tool payloads with zero DB calls", async () => {
    const store = createMemoryStore({});
    const out = await resolveToolHouseVisuals(
      "list_production_scenes",
      { gameIdOrSlug: "g-1", audience: "public" },
      { status: "rejected", code: "forbidden", message: "Current producer access required." },
      { store, db: createFailOnAccessDb() },
    );
    expect(out).toBeNull();
  });

  test("buildMomentDisplayMeta derives staged canonical summaries for jury tiebreaks, Two Names, and Save-or-Exit (F-007..F-009)", () => {
    const players = [
      { id: "p-sage", name: "Sage" },
      { id: "p-rex", name: "Rex" },
      { id: "p-finn", name: "Finn" },
      { id: "p-nyx", name: "Nyx" },
    ];
    const makeSource = (frames: Array<{ sequence: number; viewerDecisionEvent: unknown }>): EditorialSource =>
      ({
        game: { players },
        frames,
        messages: [],
        acceptedThoughts: [],
        snapshot: { projectionVersion: 12 },
        catalog: { gameId: "g-1", gameKind: "influence", audience: "public", moments: [] },
      }) as unknown as EditorialSource;

    const makeMoment = (
      eventSequence: number,
      presentation: Extract<ProductionMoment["part"], { kind: "influence-presentation" }>["presentation"],
      kind: ProductionMoment["kind"],
    ): ProductionMoment => ({
      id: `m-${eventSequence}-${presentation.kind}`,
      sourceKey: `sk-${eventSequence}`,
      source: { kind: "influence-event", eventSequence },
      part: { kind: "influence-presentation", presentation },
      kind,
      order: { anchor: eventSequence, offset: 0 },
      semanticOrder: 0,
      defaultIncluded: true,
    });

    // F-007: Jury tiebreak tally uses juryTiebreakerVotes, ordinary tally uses votes
    const jurySource = makeSource([
      {
        sequence: 50,
        viewerDecisionEvent: {
          sequence: 50,
          timestamp: "2026-12-20T00:00:00Z",
          round: 5,
          phase: "COUNCIL",
          type: "endgame.elimination_resolved",
          payload: {
            stage: "tribunal",
            votes: { "p-sage": "p-rex", "p-nyx": "p-finn" },
            juryTiebreakerVotes: { "p-j1": "p-rex", "p-j2": "p-rex", "p-j3": "p-finn" },
            eliminatedId: "p-rex",
          },
        },
      },
    ]);
    const ordinaryTally = buildMomentDisplayMeta(
      jurySource,
      makeMoment(50, { kind: "ballot_tally", purpose: "eliminate", juryTiebreaker: false, revote: false }, "tally"),
      null,
    );
    const juryTally = buildMomentDisplayMeta(
      jurySource,
      makeMoment(50, { kind: "ballot_tally", purpose: "eliminate", juryTiebreaker: true, revote: false }, "tally"),
      null,
    );
    const juryElim = buildMomentDisplayMeta(
      jurySource,
      makeMoment(50, { kind: "endgame_elimination" }, "outcome"),
      null,
    );
    expect(ordinaryTally.summary).toBe("Tribunal tally: Rex 1, Finn 1");
    expect(juryTally.summary).toBe("Tribunal jury tiebreak tally: Rex 2, Finn 1");
    expect(juryElim.summary).toBe("Tribunal: Rex eliminated (Rex 2, Finn 1)");

    // F-008: Format resolved uses typed aggregate and separates tally/tiebreak/deciding/elimination reveals
    const formatSource = makeSource([
      {
        sequence: 30,
        viewerDecisionEvent: {
          sequence: 30,
          timestamp: "2026-12-20T00:00:00Z",
          round: 2,
          phase: "VOTE",
          type: "format.resolved",
          payload: {
            formatId: "save_or_exit",
            empoweredId: "p-sage",
            eliminatedId: "p-rex",
            resolutionKind: "clear",
            tiedPlayerIds: ["p-rex", "p-finn"],
            tiebreakerId: "p-sage",
            aggregate: {
              capability: "sealed_polarity",
              nets: { "p-rex": -2, "p-finn": -2 },
              savesReceived: { "p-rex": 1, "p-finn": 0 },
              eliminateReceived: { "p-rex": 3, "p-finn": 2 },
            },
          },
        },
      },
    ]);
    const polarityAgg = buildMomentDisplayMeta(
      formatSource,
      makeMoment(30, { kind: "format_aggregate" }, "tally"),
      null,
    );
    const polarityTie = buildMomentDisplayMeta(
      formatSource,
      makeMoment(30, { kind: "format_tiebreak" }, "action"),
      null,
    );
    const polarityElim = buildMomentDisplayMeta(
      formatSource,
      makeMoment(30, { kind: "format_elimination" }, "outcome"),
      null,
    );
    expect(polarityAgg.summary).toContain("Save Or Exit tie: Rex & Finn");
    expect(polarityAgg.summary).toContain("Rex -2 (+1/-3)");
    expect(polarityAgg.summary).not.toContain("eliminated");
    expect(polarityTie.summary).toBe("Sage breaks tie between Rex & Finn");
    expect(polarityElim.summary).toContain("Save Or Exit: Rex eliminated");

    // F-009: Two Names setup discloses progressively per presentation kind
    const twoNamesSource = makeSource([
      {
        sequence: 20,
        viewerDecisionEvent: {
          sequence: 20,
          timestamp: "2026-12-20T00:00:00Z",
          round: 1,
          phase: "POWER",
          type: "format.two_names_setup",
          payload: {
            empoweredId: "p-sage",
            initialNomineeIds: ["p-rex", "p-finn"],
            overrideHolderId: "p-nyx",
          },
        },
      },
    ]);
    const intro = buildMomentDisplayMeta(
      twoNamesSource,
      makeMoment(20, { kind: "two_names_empowered_intro" }, "scene"),
      null,
    );
    const initial = buildMomentDisplayMeta(
      twoNamesSource,
      makeMoment(20, { kind: "two_names_initial_names" }, "outcome"),
      null,
    );
    const draw = buildMomentDisplayMeta(
      twoNamesSource,
      makeMoment(20, { kind: "two_names_override_draw" }, "outcome"),
      null,
    );
    expect(intro.summary).toBe("Sage introduces Two Names");
    expect(intro.summary).not.toContain("Rex");
    expect(intro.summary).not.toContain("Nyx");
    expect(initial.summary).toBe("Sage nominated Rex & Finn");
    expect(initial.summary).not.toContain("Nyx");
    expect(draw.summary).toBe("Nyx drew the override");

    // F-012: Textless individual ballots must never leak downstream tally/elimination/winner outcomes
    const ballotEndgame = buildMomentDisplayMeta(
      jurySource,
      makeMoment(50, { kind: "endgame_ballot", voterId: "p-sage", juryTiebreaker: false }, "ballot"),
      null,
    );
    const ballotFormat = buildMomentDisplayMeta(
      formatSource,
      makeMoment(30, { kind: "format_roll_call", voterId: "p-sage" }, "ballot"),
      null,
    );
    expect(ballotEndgame.summary).toBeUndefined();
    expect(ballotFormat.summary).toBeUndefined();

    // F-016: Empower revote ballot_tally must not prematurely disclose the empowered winner
    const revoteSource = makeSource([
      {
        sequence: 18,
        viewerDecisionEvent: {
          sequence: 18,
          timestamp: "2026-12-20T00:00:00Z",
          round: 1,
          phase: "VOTE",
          type: "vote.empowered_set",
          payload: {
            empowered: "p-sage",
            method: "revote",
          },
        },
      },
    ]);
    const revoteTally = buildMomentDisplayMeta(
      revoteSource,
      makeMoment(18, { kind: "ballot_tally", purpose: "empower", juryTiebreaker: false, revote: true }, "tally"),
      null,
    );
    const revoteResult = buildMomentDisplayMeta(
      revoteSource,
      makeMoment(18, { kind: "empowered_tally" }, "outcome"),
      null,
    );
    expect(revoteTally.summary).toBe("Empower revote tally");
    expect(revoteTally.summary).not.toContain("Sage");
    expect(revoteResult.summary).toBe("Sage empowered (Revote)");
  });
});
