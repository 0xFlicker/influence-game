import { type DrizzleDB, schema } from "../../../db/index.js";
import type { ReadProjectionOptions } from "../contracts.js";
import type { PublicGameEntryMetadataSnapshot } from "../snapshots.js";
import { activePublicProjectionStore } from "../store/active.js";
import {
  readCompletedGameEntryMetadataFromStore,
  type CompletedGameViewEnvelope,
  readCompletedGameViewFromStore,
  writeCompletedGameViewToStore,
  mergeCompletedGameViewMapToStore,
  buildAndWriteCompletedGameViewToStore,
} from "./completed.js";
import type { GameProjectionSource, GameProjectionWriteOptions } from "./id-index.js";
import {
  readPublicNonCompletedGameEntryFromStore,
  type PublicNonCompletedGameViewEnvelope,
  readPublicNonCompletedGameViewFromStore,
  buildAndWritePublicNonCompletedGameViewToStore,
  type PublicNonCompletedCardPortraitsEnvelope,
  readPublicNonCompletedCardPortraitsFromStore,
  mergePublicNonCompletedCardPortraitsToStore,
} from "./idle.js";
import type { CompletedGameViewName, PublicNonCompletedGameViewName } from "./views.js";

type WriteOptions = Pick<ReadProjectionOptions, "store" | "now"> & GameProjectionWriteOptions;

export async function readCompletedGameEntryMetadataProjection(
  idOrSlug: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readCompletedGameEntryMetadataFromStore(store, idOrSlug);
}

export async function readCompletedGameViewProjection<T>(
  idOrSlug: string,
  view: CompletedGameViewName,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<CompletedGameViewEnvelope<T> | null> {
  const store = options.store ?? activePublicProjectionStore();
  return readCompletedGameViewFromStore<T>(store, idOrSlug, view);
}

export async function writeCompletedGameViewProjection<T>(
  db: DrizzleDB,
  game: GameProjectionSource,
  view: CompletedGameViewName,
  payload: T,
  options: WriteOptions = {},
): Promise<boolean> {
  const store = options.store ?? activePublicProjectionStore();
  return writeCompletedGameViewToStore(db, store, game, view, payload, options.now?.(), options);
}

export async function mergeCompletedGameViewMapProjection<V>(
  db: DrizzleDB,
  game: GameProjectionSource,
  view: CompletedGameViewName,
  mergeEntries: (
    existing: Record<string, V>,
    tx: DrizzleDB,
  ) => Record<string, V> | null | Promise<Record<string, V> | null>,
  options: WriteOptions = {},
): Promise<boolean> {
  const store = options.store ?? activePublicProjectionStore();
  return mergeCompletedGameViewMapToStore(
    db,
    store,
    game,
    view,
    mergeEntries,
    options.now?.(),
    options,
  );
}

export async function readPublicNonCompletedGameEntryProjection(
  idOrSlug: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<PublicGameEntryMetadataSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  return readPublicNonCompletedGameEntryFromStore(store, idOrSlug);
}

export async function readPublicNonCompletedGameViewProjection<T>(
  idOrSlug: string,
  view: PublicNonCompletedGameViewName,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<PublicNonCompletedGameViewEnvelope<T> | null> {
  const store = options.store ?? activePublicProjectionStore();
  return readPublicNonCompletedGameViewFromStore<T>(store, idOrSlug, view);
}

export async function buildAndWritePublicNonCompletedGameViewProjection<T>(
  db: DrizzleDB,
  game: typeof schema.games.$inferSelect,
  view: PublicNonCompletedGameViewName,
  build: (
    tx: DrizzleDB,
    freshGame: typeof schema.games.$inferSelect,
  ) => Promise<{ payload: T; shouldCache?: boolean }>,
  options: WriteOptions = {},
): Promise<T> {
  const store = options.store ?? activePublicProjectionStore();
  return buildAndWritePublicNonCompletedGameViewToStore(db, store, game, view, build, {
    now: options.now?.() ?? new Date(),
    onWritten: options.onWritten,
    strictWrite: options.strictWrite,
  });
}

export async function readPublicNonCompletedCardPortraitsProjection<T>(
  idOrSlug: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<PublicNonCompletedCardPortraitsEnvelope<T> | null> {
  const store = options.store ?? activePublicProjectionStore();
  return readPublicNonCompletedCardPortraitsFromStore<T>(store, idOrSlug);
}

export async function mergePublicNonCompletedCardPortraitsProjection<V>(
  db: DrizzleDB,
  game: GameProjectionSource,
  mergeEntries: (
    existing: Record<string, V>,
    tx: DrizzleDB,
  ) => Record<string, V> | null | Promise<Record<string, V> | null>,
  options: WriteOptions = {},
): Promise<boolean> {
  const store = options.store ?? activePublicProjectionStore();
  return mergePublicNonCompletedCardPortraitsToStore(
    db,
    store,
    game,
    mergeEntries,
    options.now?.(),
    options,
  );
}

export async function buildAndWriteCompletedGameViewProjection<T>(
  db: DrizzleDB,
  game: GameProjectionSource,
  view: CompletedGameViewName,
  build: (tx: DrizzleDB) => Promise<{ payload: T; shouldCache?: boolean; additionalViews?: readonly CompletedGameViewName[] }>,
  options: WriteOptions = {},
): Promise<T> {
  const store = options.store ?? activePublicProjectionStore();
  return buildAndWriteCompletedGameViewToStore(db, store, game, view, build, options.now?.(), options);
}
