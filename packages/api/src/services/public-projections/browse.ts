import type { StripeMode } from "../../db/billing-schema.js";
import type { DrizzleDB } from "../../db/index.js";
import {
  readPublicSignupBucketSnapshot as readSignupBucketFromStore,
  readPublicInviteRequiredSnapshot as readInviteRequiredFromStore,
  readOccupiedAgentNamesSnapshotZeroDb,
} from "./admission.js";
import { readPublicBillingCatalogSnapshot as readBillingCatalogFromStore } from "./billing.js";
import { readPublicChampionshipSnapshot as readChampionshipFromStore } from "./championships.js";
import type { ReadProjectionOptions } from "./contracts.js";
import {
  readPublicGamesCatalogSnapshot as readGamesCatalogFromStore,
  type PublicGamesCatalogSnapshot,
  tryReadPublicGamesCatalogFromStore,
} from "./games/catalog.js";
import { readPublicGamesPageSnapshot as readGamesPageFromStore } from "./games/collections.js";
import {
  readPublicLeaderboardSnapshot as readLeaderboardFromStore,
  readPublicAwardDefinitionsSnapshot as readAwardDefinitionsFromStore,
} from "./rankings.js";
import { readPublicShareLinkSnapshot as readShareLinkFromStore } from "./share-links.js";
import { activePublicProjectionStore } from "./store/active.js";

export async function readPublicGamesCatalogProjection(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readGamesCatalogFromStore(db, { ...options, store });
}

export async function tryReadPublicGamesCatalogProjectionZeroDb(
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
): Promise<PublicGamesCatalogSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  const nowMs = (options.now?.() ?? new Date()).getTime();
  return tryReadPublicGamesCatalogFromStore(store, nowMs);
}

export async function readPublicGamesPageProjection(
  db: DrizzleDB,
  searchParams: URLSearchParams,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readGamesPageFromStore(db, searchParams, { ...options, store });
}

export async function readPublicChampionshipProjection(
  db: DrizzleDB,
  slugOrId: string,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readChampionshipFromStore(db, slugOrId, { ...options, store });
}

export async function readPublicLeaderboardProjection(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readLeaderboardFromStore(db, { ...options, store });
}

export async function readPublicAwardDefinitionsProjection(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readAwardDefinitionsFromStore(db, { ...options, store });
}

export async function readPublicBillingCatalogProjection(
  db: DrizzleDB,
  mode: StripeMode,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readBillingCatalogFromStore(db, mode, { ...options, store });
}

export async function readPublicSignupBucketProjection(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readSignupBucketFromStore(db, { ...options, store });
}

export async function readPublicInviteRequiredProjection(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readInviteRequiredFromStore(db, { ...options, store });
}

export async function readOccupiedAgentNamesProjectionZeroDb(
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<string[] | null> {
  const store = options.store ?? activePublicProjectionStore();
  return readOccupiedAgentNamesSnapshotZeroDb(store);
}

export async function readPublicShareLinkProjection(
  db: DrizzleDB,
  code: string,
  options: ReadProjectionOptions & { issueOpenTicket?: boolean } = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readShareLinkFromStore(db, code, { ...options, store });
}
