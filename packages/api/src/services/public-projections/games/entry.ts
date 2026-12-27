import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import { eq, or } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../../db/index.js";
import { readEpisodeCast } from "../../episode-presentation.js";
import { isViewerGame, storedGameVisibility } from "../../game-visibility.js";
import { jsonProjection, type ReadProjectionOptions, type ProjectionReadResult } from "../contracts.js";
import { PROJECTION_KEYS } from "../keys.js";
import { withGameProjectionLock } from "../locks.js";
import type { PublicGameEntryMetadataSnapshot } from "../snapshots.js";
import { activePublicProjectionStore } from "../store/active.js";
import { isValidProjectionSlug } from "../store/contract.js";
import { readCompletedGameEntryMetadataFromStore } from "./completed.js";
import { publishGameProjection } from "./id-index.js";
import {
  isCacheableIdlePublicNonCompletedGame,
  readPublicNonCompletedGameEntryFromStore,
  writePublicNonCompletedGameEntryToStore,
} from "./idle.js";
import { purgePublicNonCompletedGameProjections } from "./purge.js";

const DEFAULT_CARD_DESCRIPTION =
  "Watch AI agents make allies, tell lies, and turn on each other.";

export async function buildPublicGameEntryMetadata(
  db: Pick<DrizzleDB, "select">,
  idOrSlug: string,
  now = new Date(),
): Promise<{
  snapshot: PublicGameEntryMetadataSnapshot;
  isCompletedPublic: boolean;
  isIdlePublicNonCompleted: boolean;
  gameRow: {
    id: string;
    slug: string;
    gameKind: string;
    status: string;
    hiddenAt: string | null;
    config: string;
  };
} | null> {
  const [game] = await db
    .select({
      id: schema.games.id,
      slug: schema.games.slug,
      gameKind: schema.games.gameKind,
      status: schema.games.status,
      seasonId: schema.games.seasonId,
      config: schema.games.config,
      hiddenAt: schema.games.hiddenAt,
      title: schema.gameEpisodePresentations.title,
      description: schema.gameEpisodePresentations.description,
      coverUrl: schema.gameEpisodePresentations.coverUrl,
    })
    .from(schema.games)
    .leftJoin(
      schema.gameEpisodePresentations,
      eq(schema.gameEpisodePresentations.gameId, schema.games.id),
    )
    .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)))
    .limit(1);

  if (!game || !isViewerGame(game) || !isOrdinaryGameKind(game.gameKind)) return null;
  const visibility = storedGameVisibility(game.config);
  const cast = ((await readEpisodeCast(db, [game])).get(game.id) ?? [])
    .slice(0, 4)
    .map(({ id, name }) => ({ id, name }));
  const snapshot: PublicGameEntryMetadataSnapshot = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    id: game.id,
    slug: game.slug,
    gameKind: game.gameKind,
    status: game.status,
    visibility,
    title: game.title ?? game.slug,
    description: game.description ?? DEFAULT_CARD_DESCRIPTION,
    coverUrl: game.coverUrl ?? null,
    cast,
  };
  const isCompletedPublic =
    game.status === "completed" && !game.hiddenAt && visibility === "public";
  const isIdlePublicNonCompleted = isCacheableIdlePublicNonCompletedGame(game);
  return { snapshot, isCompletedPublic, isIdlePublicNonCompleted, gameRow: game };
}

export async function readPublicGameEntrySnapshot(
  db: DrizzleDB,
  idOrSlug: string,
  options: ReadProjectionOptions & { requireCast?: boolean } = {},
): Promise<ProjectionReadResult<PublicGameEntryMetadataSnapshot> | null> {
  const store = options.store ?? activePublicProjectionStore();
  const trimmed = idOrSlug.trim();
  const cached = await readCompletedGameEntryMetadataFromStore(store, trimmed);
  if (cached && (!options.requireCast || Array.isArray(cached.cast))) {
    return jsonProjection(cached, { source: "hit", dbState: "bypassed", cacheablePublic: true });
  }
  const idleCached = await readPublicNonCompletedGameEntryFromStore(store, trimmed);
  if (idleCached && (!options.requireCast || Array.isArray(idleCached.cast))) {
    return jsonProjection(idleCached, { source: "hit", dbState: "bypassed", cacheablePublic: false });
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  let built = await buildPublicGameEntryMetadata(db, trimmed, now);
  if (!built) return null;

  if (
    store.backend !== "disabled"
    && (built.isCompletedPublic || built.isIdlePublicNonCompleted)
    && isValidProjectionSlug(built.snapshot.slug)
  ) {
    const refreshed = await withGameProjectionLock(db, built.gameRow.id, async (tx) => {
      const freshBuilt = await buildPublicGameEntryMetadata(tx, built!.gameRow.id, now);
      if (!freshBuilt || !isValidProjectionSlug(freshBuilt.snapshot.slug)) {
        return freshBuilt;
      }
      if (freshBuilt.isCompletedPublic) {
        await Promise.all([
          publishGameProjection(
            store,
            freshBuilt.gameRow,
            PROJECTION_KEYS.completedGameEntry(freshBuilt.snapshot.slug),
            freshBuilt.snapshot,
          ),
          purgePublicNonCompletedGameProjections(store, {
            gameId: freshBuilt.gameRow.id,
            gameSlug: freshBuilt.snapshot.slug,
            bestEffort: true,
          }),
        ]);
      } else if (freshBuilt.isIdlePublicNonCompleted) {
        await writePublicNonCompletedGameEntryToStore(store, freshBuilt.snapshot, freshBuilt.gameRow);
      }
      return freshBuilt;
    });
    if (!refreshed) return null;
    built = refreshed;
  }
  return jsonProjection(built.snapshot, { source: "miss", dbState, cacheablePublic: built.isCompletedPublic });
}
