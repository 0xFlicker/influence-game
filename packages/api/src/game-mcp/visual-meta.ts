import { and, desc, eq, inArray, or } from "drizzle-orm";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import { schema, type DrizzleDB } from "../db/index.js";
import { resolvePublicObjectDeliveryUrl } from "../lib/storage.js";
import { readEpisodeCast } from "../services/episode-presentation.js";
import { isViewerGame } from "../services/game-visibility.js";
import {
  isGamesOverviewSnapshot,
  tryReadPublicGamesCatalogFromStore,
} from "../services/public-game-projections.js";
import {
  PROFILE_PROJECTION_KEYS,
} from "../services/public-profile-projections.js";
import {
  activePublicProjectionStore,
  readCompletedGameViewProjection,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";

export interface HouseVisualPlayer {
  id?: string;
  name: string;
  personaKey?: string;
  avatarUrl?: string;
  fullBodyUrl?: string;
  status?: "alive" | "eliminated" | "winner" | "finalist" | "jury";
}

export interface HouseVisualGameCard {
  gameId: string;
  slug: string;
  gameKind: "influence" | "werewolf";
  backdropUrl?: string;
  cast: HouseVisualPlayer[];
}

export interface HouseVisualsMeta {
  schemaVersion: 1;
  gameKind?: "influence" | "werewolf";
  phase?: string;
  backdropUrl?: string;
  players?: Record<string, HouseVisualPlayer>;
  games?: Record<string, HouseVisualGameCard>;
}

export interface ResolveHouseVisualsOptions {
  store?: PublicProjectionStore;
  db?: DrizzleDB;
  now?: () => Date;
}

const DEFAULT_INFLUENCE_BACKDROP = "/house-highlights/generated/alliance-formation.jpg";
const DEFAULT_WEREWOLF_BACKDROP = "/visual/werewolf/lantern-village.webp";
const DEFAULT_SEASONS_BACKDROP = "/home/influence-home-background.png";
const GAMES_OVERVIEW_KEY = "games/overview/default.json";
const MAX_CATALOG_CAST = 5;
const MAX_STANDINGS_HYDRATE = 30;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isPublicSafeAssetUrl(raw: string | null | undefined): string | undefined {
  const value = asString(raw);
  if (!value) return undefined;
  // Never emit presigned S3 credentials or non-http/relative schemes.
  if (/[?&](x-amz-|signature=|expires=)/i.test(value)) return undefined;
  if (value.startsWith("/")) {
    // Allow public static assets and public API artwork routes only.
    if (
      value.startsWith("/avatars/")
      || value.startsWith("/visual/")
      || value.startsWith("/house-highlights/")
      || value.startsWith("/home/")
      || value.startsWith("/brand/")
      || value.startsWith("/agent-creation-hall")
      || value.startsWith("/api/public/")
      || value.startsWith("/api/agent-profiles/images/")
      || value.startsWith("/api/games/")
      || value.startsWith("/api/werewolf/")
      || value.startsWith("/api/game-entries/")
    ) {
      return value;
    }
    return undefined;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return resolvePublicObjectDeliveryUrl(parsed.toString());
  } catch {
    return undefined;
  }
}

function registerPlayerVisual(
  map: Record<string, HouseVisualPlayer>,
  entry: HouseVisualPlayer,
  extraKeys: Array<string | undefined> = [],
): void {
  const nameKey = entry.name.trim().toLowerCase();
  const keys = [
    entry.id,
    nameKey || undefined,
    ...extraKeys,
  ].filter((k): k is string => Boolean(k && k.trim()));

  for (const key of keys) {
    const prev = map[key];
    map[key] = {
      id: entry.id ?? prev?.id,
      name: entry.name || prev?.name || key,
      personaKey: entry.personaKey ?? prev?.personaKey,
      avatarUrl: entry.avatarUrl ?? prev?.avatarUrl,
      fullBodyUrl: entry.fullBodyUrl ?? prev?.fullBodyUrl,
      status: entry.status ?? prev?.status,
    };
  }
}

async function readStoreJson(
  store: PublicProjectionStore,
  key: string,
): Promise<Record<string, unknown> | null> {
  if (store.backend === "disabled") return null;
  try {
    const entry = await store.get(key);
    if (!entry) return null;
    return asRecord(JSON.parse(entry.body));
  } catch {
    return null;
  }
}

function extractFirstSceneBackdrop(visualPayload: Record<string, unknown> | null): string | undefined {
  if (!visualPayload) return undefined;
  const scenes = asArray(visualPayload.scenes);
  for (const raw of scenes) {
    const scene = asRecord(raw);
    const direct = isPublicSafeAssetUrl(asString(scene?.imageUrl));
    if (direct) return direct;
    const shots = asRecord(scene?.shots);
    const overview = isPublicSafeAssetUrl(asString(asRecord(shots?.overview)?.imageUrl));
    if (overview) return overview;
    for (const rawGroup of asArray(shots?.groups)) {
      const groupUrl = isPublicSafeAssetUrl(asString(asRecord(rawGroup)?.imageUrl));
      if (groupUrl) return groupUrl;
    }
  }
  return undefined;
}

/**
 * Resolve match-level visual metadata (`backdropUrl` + `players` portraits/full-bodies)
 * strictly projection-first (`public-read-projections/v1/`), falling back to a narrow
 * batched DB query only for live/waiting/unlisted/unprojected games.
 */
export async function resolveGameVisuals(
  gameIdOrSlug: string,
  options: ResolveHouseVisualsOptions & {
    gameKindHint?: "influence" | "werewolf";
    phaseHint?: string;
    audience?: string;
  } = {},
): Promise<HouseVisualsMeta | null> {
  const store = options.store ?? activePublicProjectionStore();
  const players: Record<string, HouseVisualPlayer> = {};
  let gameKind: "influence" | "werewolf" | undefined = options.gameKindHint;
  let backdropUrl: string | undefined;
  let projectionHit = false;

  // 1. Projection-first: zero PostgreSQL queries for completed public games.
  const [episodeEnv, detailEnv, visualEnv, wolfCharsEnv] = await Promise.all([
    readCompletedGameViewProjection<Record<string, unknown>>(gameIdOrSlug, "episode", { store }),
    readCompletedGameViewProjection<Record<string, unknown>>(gameIdOrSlug, "detail", { store }),
    readCompletedGameViewProjection<Record<string, unknown>>(gameIdOrSlug, "visual", { store }),
    readCompletedGameViewProjection<Record<string, unknown>>(gameIdOrSlug, "werewolf-characters", { store }),
  ]);

  const anyEnv = episodeEnv ?? detailEnv ?? visualEnv ?? wolfCharsEnv;
  if (anyEnv) {
    projectionHit = true;
    if (anyEnv.gameKind === "influence" || anyEnv.gameKind === "werewolf") {
      gameKind = anyEnv.gameKind;
    }
  }

  const episodePayload = asRecord(episodeEnv?.payload);
  if (episodePayload) {
    backdropUrl = isPublicSafeAssetUrl(asString(episodePayload.coverUrl)) ?? backdropUrl;
    for (const raw of asArray(episodePayload.cast)) {
      const p = asRecord(raw);
      const name = asString(p?.name);
      if (!name) continue;
      registerPlayerVisual(players, {
        id: asString(p?.id),
        name,
        personaKey: asString(p?.personaKey),
        avatarUrl: isPublicSafeAssetUrl(asString(p?.avatarUrl)),
      });
    }
  }

  const detailPayload = asRecord(detailEnv?.payload);
  const visualPayload = asRecord(visualEnv?.payload);
  const portraitsMap = asRecord(visualPayload?.portraits) ?? {};
  const fullBodiesMap = asRecord(visualPayload?.fullBodies) ?? {};
  if (!backdropUrl) {
    backdropUrl = extractFirstSceneBackdrop(visualPayload);
  }

  if (detailPayload) {
    for (const raw of asArray(detailPayload.players)) {
      const p = asRecord(raw);
      const id = asString(p?.id);
      const name = asString(p?.name);
      if (!name) continue;
      const agentProfileId = asString(p?.agentProfileId);
      const visualPortrait = id ? isPublicSafeAssetUrl(asString(portraitsMap[id])) : undefined;
      const visualFullBody = id ? isPublicSafeAssetUrl(asString(fullBodiesMap[id])) : undefined;
      const fallbackFullBody = agentProfileId
        ? `/api/public/agents/${encodeURIComponent(agentProfileId)}/art?kind=full-body`
        : undefined;
      registerPlayerVisual(
        players,
        {
          id,
          name,
          personaKey: asString(p?.personaKey),
          avatarUrl: visualPortrait ?? isPublicSafeAssetUrl(asString(p?.avatarUrl)),
          fullBodyUrl: visualFullBody ?? fallbackFullBody,
        },
        [agentProfileId],
      );
    }
  }

  // Merge any Werewolf character artwork projection (spoiler-safe portraits/full-bodies).
  const wolfPayload = asRecord(wolfCharsEnv?.payload);
  if (wolfPayload) {
    const wolfList = asArray(wolfPayload.characters ?? wolfPayload.players ?? Object.values(wolfPayload));
    for (const raw of wolfList) {
      const p = asRecord(raw);
      const id = asString(p?.id ?? p?.playerId);
      const name = asString(p?.name);
      if (!name) continue;
      registerPlayerVisual(players, {
        id,
        name,
        personaKey: asString(p?.personaKey),
        avatarUrl: isPublicSafeAssetUrl(asString(p?.avatarUrl ?? p?.portraitUrl)),
        fullBodyUrl: isPublicSafeAssetUrl(asString(p?.fullBodyUrl ?? p?.bodyUrl ?? p?.referenceUrl)),
      });
    }
  }

  // Also backfill fullBodies/portraits keyed by playerId when detail projection was absent.
  for (const [playerId, rawUrl] of Object.entries(fullBodiesMap)) {
    const safe = isPublicSafeAssetUrl(asString(rawUrl));
    if (!safe) continue;
    const existing = players[playerId];
    if (existing) {
      registerPlayerVisual(players, { ...existing, fullBodyUrl: existing.fullBodyUrl ?? safe });
    }
  }

  // 2. Narrow batched DB fallback ONLY on projection miss (live, waiting, unlisted, or unprojected).
  if (!projectionHit && options.db) {
    const db = options.db;
    const [gameRow] = await db
      .select({
        id: schema.games.id,
        slug: schema.games.slug,
        seasonId: schema.games.seasonId,
        gameKind: schema.games.gameKind,
        status: schema.games.status,
        config: schema.games.config,
        hiddenAt: schema.games.hiddenAt,
      })
      .from(schema.games)
      .where(or(eq(schema.games.id, gameIdOrSlug), eq(schema.games.slug, gameIdOrSlug)))
      .limit(1);

    if (gameRow) {
      if (!isOrdinaryGameKind(gameRow.gameKind) || !isViewerGame(gameRow)) return null;
      gameKind = gameRow.gameKind;
      const [castMap, visualAssetsRows, sceneRows] = await Promise.all([
        readEpisodeCast(db, [gameRow]),
        gameKind === "influence"
          ? db
              .select({
                portraits: schema.visualGameAssets.portraits,
                cast: schema.visualGameAssets.cast,
              })
              .from(schema.visualGameAssets)
              .where(eq(schema.visualGameAssets.gameId, gameRow.id))
              .limit(1)
          : Promise.resolve([]),
        gameKind === "influence"
          ? db
              .select({ imageArtifactId: schema.visualScenes.imageArtifactId })
              .from(schema.visualScenes)
              .where(and(eq(schema.visualScenes.gameId, gameRow.id), eq(schema.visualScenes.status, "ready")))
              .orderBy(desc(schema.visualScenes.createdAt))
              .limit(1)
          : Promise.resolve([]),
      ]);

      const assetRow = visualAssetsRows[0];
      const portraitByPlayer = assetRow?.portraits ?? {};
      const fullBodyByPlayer = new Map<string, string>();
      for (const member of assetRow?.cast ?? []) {
        if (!member.portraitFallback && member.referenceArtifactId) {
          fullBodyByPlayer.set(
            member.id,
            `/api/games/${encodeURIComponent(gameRow.id)}/visual/artifacts/${encodeURIComponent(member.referenceArtifactId)}`,
          );
        }
      }
      if (!backdropUrl && sceneRows[0]?.imageArtifactId) {
        backdropUrl = `/api/games/${encodeURIComponent(gameRow.id)}/visual/artifacts/${encodeURIComponent(sceneRows[0].imageArtifactId)}`;
      }
      for (const member of castMap.get(gameRow.id) ?? []) {
        const artifactPortrait = portraitByPlayer[member.id]
          ? `/api/games/${encodeURIComponent(gameRow.id)}/visual/artifacts/${encodeURIComponent(portraitByPlayer[member.id]!)}`
          : undefined;
        registerPlayerVisual(players, {
          id: member.id,
          name: member.name,
          personaKey: member.personaKey ?? undefined,
          avatarUrl: artifactPortrait ?? isPublicSafeAssetUrl(member.avatarUrl),
          fullBodyUrl: fullBodyByPlayer.get(member.id),
        });
      }
    }
  }

  // Enforce Werewolf spoiler safety on mystery audience or unfinished matches.
  if (gameKind === "werewolf" && (!backdropUrl || options.audience === "mystery")) {
    backdropUrl = backdropUrl ?? DEFAULT_WEREWOLF_BACKDROP;
  } else if (!backdropUrl) {
    backdropUrl = gameKind === "werewolf" ? DEFAULT_WEREWOLF_BACKDROP : DEFAULT_INFLUENCE_BACKDROP;
  }

  return {
    schemaVersion: 1,
    ...(gameKind ? { gameKind } : {}),
    ...(options.phaseHint ? { phase: options.phaseHint } : {}),
    backdropUrl,
    ...(Object.keys(players).length > 0 ? { players } : {}),
  };
}

/**
 * Resolve catalog episode cards (`backdropUrl` + up to 5 cast headshots per game)
 * strictly projection-first from `games/overview/default.json` and completed episode views,
 * falling back to a single batched DB lookup only for missing live/waiting/mine games.
 */
export async function resolveGamesCatalogVisuals(
  structuredGames: unknown[],
  options: ResolveHouseVisualsOptions = {},
): Promise<HouseVisualsMeta | null> {
  const store = options.store ?? activePublicProjectionStore();
  const normalizedGames = structuredGames
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null)
    .flatMap(g => isOrdinaryGameKind(g.gameKind) ? [{
      id: asString(g.id) ?? "",
      slug: asString(g.slug) ?? asString(g.id) ?? "",
      gameKind: g.gameKind,
      status: asString(g.status) ?? "completed",
    }] : [])
    .filter(g => g.slug.length > 0);

  if (normalizedGames.length === 0) return null;

  const gamesMap: Record<string, HouseVisualGameCard> = {};
  const addCard = (card: HouseVisualGameCard) => {
    gamesMap[card.slug] = card;
    if (card.gameId) gamesMap[card.gameId] = card;
  };

  // 1. Projection-first: inspect `games/catalog.json` and `games/overview/default.json` (0 SQL).
  const nowMs = (options.now?.() ?? new Date()).getTime();
  const [catalog, overview] = await Promise.all([
    tryReadPublicGamesCatalogFromStore(store, nowMs),
    readStoreJson(store, GAMES_OVERVIEW_KEY),
  ]);
  const indexedFromOverview = new Map<string, { backdropUrl?: string; cast: HouseVisualPlayer[] }>();
  const indexEpisodeVisual = (
    id: string | undefined,
    slug: string | undefined,
    episode: Record<string, unknown> | null,
  ) => {
    if (!episode) return;
    const entry = {
      backdropUrl: isPublicSafeAssetUrl(asString(episode.coverUrl)),
      cast: asArray(episode.cast)
        .slice(0, MAX_CATALOG_CAST)
        .map(asRecord)
        .filter((p): p is Record<string, unknown> => p !== null && Boolean(asString(p.name)))
        .map(p => ({
          id: asString(p.id),
          name: asString(p.name) ?? "Agent",
          personaKey: asString(p.personaKey),
          avatarUrl: isPublicSafeAssetUrl(asString(p.avatarUrl)),
        })),
    };
    if (slug && !indexedFromOverview.has(slug)) indexedFromOverview.set(slug, entry);
    if (id && !indexedFromOverview.has(id)) indexedFromOverview.set(id, entry);
  };
  if (catalog) {
    for (const item of catalog.entries) {
      const summary = asRecord(item.summary);
      indexEpisodeVisual(
        asString(summary?.id) ?? item.id,
        asString(summary?.slug),
        asRecord(summary?.episode),
      );
    }
  }
  if (isGamesOverviewSnapshot(overview)) {
    for (const page of Object.values(overview.pages)) {
      for (const { game: g } of page.items) {
        indexEpisodeVisual(asString(g?.id), asString(g?.slug), asRecord(g?.episode));
      }
    }
  }

  const missingAfterOverview: typeof normalizedGames = [];
  for (const g of normalizedGames) {
    const hit = indexedFromOverview.get(g.slug) ?? (g.id ? indexedFromOverview.get(g.id) : undefined);
    if (hit) {
      addCard({
        gameId: g.id,
        slug: g.slug,
        gameKind: g.gameKind,
        backdropUrl: hit.backdropUrl ?? (g.gameKind === "werewolf" ? DEFAULT_WEREWOLF_BACKDROP : DEFAULT_INFLUENCE_BACKDROP),
        cast: hit.cast,
      });
    } else {
      missingAfterOverview.push(g);
    }
  }

  // 2. Check per-game completed `episode` projections for completed games not on page 1 of overview.
  const stillMissing: typeof normalizedGames = [];
  if (missingAfterOverview.length > 0 && store.backend !== "disabled") {
    const episodeResults = await Promise.all(
      missingAfterOverview.map(async g => ({
        game: g,
        env: g.status === "completed"
          ? await readCompletedGameViewProjection<Record<string, unknown>>(g.slug, "episode", { store })
          : null,
      })),
    );
    for (const { game, env } of episodeResults) {
      const payload = asRecord(env?.payload);
      if (payload) {
        addCard({
          gameId: game.id,
          slug: game.slug,
          gameKind: game.gameKind,
          backdropUrl:
            isPublicSafeAssetUrl(asString(payload.coverUrl))
            ?? (game.gameKind === "werewolf" ? DEFAULT_WEREWOLF_BACKDROP : DEFAULT_INFLUENCE_BACKDROP),
          cast: asArray(payload.cast)
            .slice(0, MAX_CATALOG_CAST)
            .map(asRecord)
            .filter((p): p is Record<string, unknown> => p !== null && Boolean(asString(p.name)))
            .map(p => ({
              id: asString(p.id),
              name: asString(p.name) ?? "Agent",
              personaKey: asString(p.personaKey),
              avatarUrl: isPublicSafeAssetUrl(asString(p.avatarUrl)),
            })),
        });
      } else {
        stillMissing.push(game);
      }
    }
  } else {
    stillMissing.push(...missingAfterOverview);
  }

  // 3. Single batched DB fallback ONLY for live/waiting/unlisted/mine games that lacked a projection.
  if (stillMissing.length > 0 && options.db) {
    const db = options.db;
    const missingIds = stillMissing.map(g => g.id).filter(Boolean);
    const missingSlugs = stillMissing.map(g => g.slug).filter(Boolean);
    const filters = [
      ...(missingIds.length > 0 ? [inArray(schema.games.id, missingIds)] : []),
      ...(missingSlugs.length > 0 ? [inArray(schema.games.slug, missingSlugs)] : []),
    ];
    if (filters.length > 0) {
      const dbGames = await db
        .select({
          id: schema.games.id,
          slug: schema.games.slug,
          seasonId: schema.games.seasonId,
          gameKind: schema.games.gameKind,
          status: schema.games.status,
          config: schema.games.config,
          hiddenAt: schema.games.hiddenAt,
        })
        .from(schema.games)
        .where(filters.length === 1 ? filters[0]! : or(...filters));

      const viewerGames = dbGames.filter(isViewerGame);
      if (viewerGames.length > 0) {
        const viewerInfluenceIds = viewerGames.filter(g => g.gameKind === "influence").map(g => g.id);
        const [castMap, sceneRows] = await Promise.all([
          readEpisodeCast(db, viewerGames),
          viewerInfluenceIds.length > 0
            ? db
                .select({
                  gameId: schema.visualScenes.gameId,
                  imageArtifactId: schema.visualScenes.imageArtifactId,
                })
                .from(schema.visualScenes)
                .where(
                  and(
                    inArray(schema.visualScenes.gameId, viewerInfluenceIds),
                    eq(schema.visualScenes.status, "ready"),
                  ),
                )
                .orderBy(desc(schema.visualScenes.createdAt))
            : Promise.resolve([]),
        ]);
        const sceneByGame = new Map<string, string>();
        for (const row of sceneRows) {
          if (row.imageArtifactId && !sceneByGame.has(row.gameId)) {
            sceneByGame.set(
              row.gameId,
              `/api/games/${encodeURIComponent(row.gameId)}/visual/artifacts/${encodeURIComponent(row.imageArtifactId)}`,
            );
          }
        }
        for (const g of viewerGames) {
          const kind = g.gameKind;
          if (!isOrdinaryGameKind(kind)) continue;
          const cast = (castMap.get(g.id) ?? []).slice(0, MAX_CATALOG_CAST).map(member => ({
            id: member.id,
            name: member.name,
            personaKey: member.personaKey ?? undefined,
            avatarUrl: isPublicSafeAssetUrl(member.avatarUrl),
          }));
          addCard({
            gameId: g.id,
            slug: g.slug,
            gameKind: kind,
            backdropUrl: sceneByGame.get(g.id) ?? (kind === "werewolf" ? DEFAULT_WEREWOLF_BACKDROP : DEFAULT_INFLUENCE_BACKDROP),
            cast,
          });
        }
      }
    }
  }

  // Ensure every game in the catalog has at least its game-kind default backdrop.
  for (const g of normalizedGames) {
    if (!gamesMap[g.slug]) {
      addCard({
        gameId: g.id,
        slug: g.slug,
        gameKind: g.gameKind,
        backdropUrl: g.gameKind === "werewolf" ? DEFAULT_WEREWOLF_BACKDROP : DEFAULT_INFLUENCE_BACKDROP,
        cast: [],
      });
    }
  }

  return {
    schemaVersion: 1,
    backdropUrl: DEFAULT_SEASONS_BACKDROP,
    games: gamesMap,
  };
}

/**
 * Resolve season standings portraits & full-bodies strictly from public agent/player
 * read projections + public artwork routes (zero PostgreSQL queries).
 */
export async function resolveSeasonStandingsVisuals(
  structuredContent: unknown,
  options: Pick<ResolveHouseVisualsOptions, "store"> = {},
): Promise<HouseVisualsMeta | null> {
  const rec = asRecord(structuredContent);
  if (!rec) return null;
  const store = options.store ?? activePublicProjectionStore();
  const players: Record<string, HouseVisualPlayer> = {};

  const standingsRec = asRecord(rec.standings);
  const agentStandings = asArray(rec.agentStandings ?? standingsRec?.agents)
    .slice(0, MAX_STANDINGS_HYDRATE)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const architectStandings = asArray(rec.architectStandings ?? standingsRec?.architects)
    .slice(0, MAX_STANDINGS_HYDRATE)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);

  // Hydrate agent profiles from public read projections in parallel (0 SQL queries).
  await Promise.all(
    agentStandings.map(async entry => {
      const agentId = asString(entry.agentId ?? entry.agentProfileId ?? entry.id);
      const name = asString(entry.agentName ?? entry.displayName ?? entry.name);
      if (!name) return;

      let avatarUrl: string | undefined;
      let fullBodyUrl: string | undefined;
      if (agentId) {
        const snapshot = await readStoreJson(store, PROFILE_PROJECTION_KEYS.agentProfileById(agentId));
        const profileObj = asRecord(snapshot?.profile) ?? asRecord(snapshot?.agent) ?? snapshot;
        avatarUrl = isPublicSafeAssetUrl(asString(profileObj?.avatarUrl));
        fullBodyUrl = isPublicSafeAssetUrl(asString(profileObj?.fullBodyImageUrl));
        // Fall back to deterministic public agent artwork routes (also served from projection cache).
        avatarUrl = avatarUrl ?? `/api/public/agents/${encodeURIComponent(agentId)}/art?kind=portrait`;
        fullBodyUrl = fullBodyUrl ?? `/api/public/agents/${encodeURIComponent(agentId)}/art?kind=full-body`;
      }
      registerPlayerVisual(players, {
        id: agentId,
        name,
        avatarUrl,
        fullBodyUrl,
      });
    }),
  );

  // Hydrate architect profiles from public player profile projections (0 SQL queries).
  await Promise.all(
    architectStandings.map(async entry => {
      const owner = asRecord(entry.owner);
      let publicId = asString(owner?.publicId ?? entry.publicUserId);
      const handle = asString(owner?.handle ?? entry.handle);
      const name = asString(entry.ownerName ?? owner?.displayName ?? handle ?? entry.displayName ?? entry.name);
      if (!name) return;

      let avatarUrl: string | undefined;
      if (!publicId && handle) {
        const pointer = await readStoreJson(store, PROFILE_PROJECTION_KEYS.playerHandlePointer(handle));
        publicId = asString(pointer?.publicId);
      }
      if (publicId) {
        const snapshot = await readStoreJson(store, PROFILE_PROJECTION_KEYS.playerProfileByPublicId(publicId));
        const identity = asRecord(asRecord(snapshot?.profile)?.identity) ?? asRecord(snapshot?.identity);
        avatarUrl = isPublicSafeAssetUrl(asString(identity?.avatarUrl));
      }
      if (avatarUrl) {
        registerPlayerVisual(players, { id: publicId, name, avatarUrl }, [handle]);
      }
    }),
  );

  return {
    schemaVersion: 1,
    backdropUrl: DEFAULT_SEASONS_BACKDROP,
    ...(Object.keys(players).length > 0 ? { players } : {}),
  };
}

const MATCH_VISUAL_TOOLS = new Set([
  "read_game",
  "read_game_results",
  "read_game_brief",
  "read_round_facts",
  "read_jury_breakdown",
  "read_game_turning_points",
  "player_timeline",
  "read_agent_alliances",
]);

function extractMatchHints(
  args: Record<string, unknown>,
  structuredContent: unknown,
): {
  gameIdOrSlug?: string;
  gameKind?: "influence" | "werewolf";
  phase?: string;
  audience?: string;
} {
  const rec = asRecord(structuredContent);
  const resultEnvelope = asRecord(rec?.result);
  const gameRec = asRecord(resultEnvelope?.game) ?? asRecord(rec?.game);
  const roundFacts = asRecord(asRecord(rec?.canonicalGameFacts)?.roundFacts);
  const gameIdOrSlug =
    asString(gameRec?.slug)
    ?? asString(gameRec?.id)
    ?? asString(rec?.gameSlug)
    ?? asString(rec?.gameId)
    ?? asString(args.gameIdOrSlug);
  const rawKind =
    asString(gameRec?.gameKind)
    ?? asString(resultEnvelope?.gameKind)
    ?? asString(rec?.gameKind);
  if (rawKind !== undefined && !isOrdinaryGameKind(rawKind)) return {};
  const gameKind = rawKind;
  const phase = asString(roundFacts?.phase) ?? asString(asRecord(rec?.snapshot)?.phase);
  const audience = asString(rec?.audience) ?? asString(args.audience);
  return { gameIdOrSlug, gameKind, phase, audience };
}

/**
 * Resolve `_meta.houseVisuals` for any supported Explorer MCP tool result.
 * Never throws; returns `null` if the tool is not an Explorer visual surface or hydration fails.
 */
export async function resolveToolHouseVisuals(
  toolName: string,
  args: Record<string, unknown>,
  structuredContent: unknown,
  options: ResolveHouseVisualsOptions = {},
): Promise<HouseVisualsMeta | null> {
  try {
    if (toolName === "list_games") {
      const games = asArray(asRecord(structuredContent)?.games);
      return await resolveGamesCatalogVisuals(games, options);
    }
    if (toolName === "list_seasons") {
      return {
        schemaVersion: 1,
        backdropUrl: DEFAULT_SEASONS_BACKDROP,
      };
    }
    if (toolName === "read_season_standings") {
      return await resolveSeasonStandingsVisuals(structuredContent, options);
    }
    if (MATCH_VISUAL_TOOLS.has(toolName)) {
      const hints = extractMatchHints(args, structuredContent);
      if (!hints.gameIdOrSlug) return null;
      return await resolveGameVisuals(hints.gameIdOrSlug, {
        ...options,
        gameKindHint: hints.gameKind,
        phaseHint: hints.phase,
        audience: hints.audience,
      });
    }
    return null;
  } catch {
    return null;
  }
}
