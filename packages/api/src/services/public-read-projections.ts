/**
 * Event-driven public read-projection storage layer.
 *
 * Stores pre-built, strictly public, credential-free JSON snapshots in object
 * storage (`HOUSE_DATA_BUCKET` under `public-read-projections/v1/` in AWS, or
 * local filesystem in non-test local dev) behind a pluggable
 * `PublicProjectionStore` interface so read paths serve in ~15-35ms with zero
 * PostgreSQL queries while Aurora Serverless v2 remains paused at 0.0 ACU.
 *
 * All snapshots are rebuilt on known domain transitions (queue join/leave,
 * game draw/start/end/cancel/hide, season/championship transitions) and
 * backfilled lazily on cache miss.
 */

export type {
  HomepageCuratedScene,
  HomepageSceneActor,
  HomepageSceneBeat,
  PublicHomepageScenesSnapshot,
} from "./homepage-scenes.js";
export {
  readPublicAgentImagePointer,
  writePublicAgentImagePointer,
  deletePublicAgentImagePointer,
  readVoiceSamplePointer,
  writeVoiceSamplePointer,
  readPublicAgentArtworkSourceFromStore,
  backfillPublicAgentArtworkSourceInStore,
  readPublicAgentArtworkDerivativeFromStore,
  writePublicAgentArtworkDerivativeInStore,
  deletePublicAgentArtworkDerivativeInStore,
  purgePublicAgentArtworkCacheInStore,
} from "./public-projections/artwork.js";
export {
  buildPublicBillingCatalogSnapshot,
  type PublicBillingCatalogItem,
  type PublicBillingCatalogSnapshot,
} from "./public-projections/billing.js";
export {
  readPublicGamesCatalogProjection,
  tryReadPublicGamesCatalogProjectionZeroDb,
  readPublicGamesPageProjection,
  readPublicChampionshipProjection,
  readPublicLeaderboardProjection,
  readPublicAwardDefinitionsProjection,
  readPublicBillingCatalogProjection,
  readPublicSignupBucketProjection,
  readPublicInviteRequiredProjection,
  readOccupiedAgentNamesProjectionZeroDb,
  readPublicShareLinkProjection,
} from "./public-projections/browse.js";
export type { PublicChampionshipDocumentSnapshot } from "./public-projections/championships.js";
export type { ProjectionReadResult, ReadProjectionOptions } from "./public-projections/contracts.js";
export {
  defaultOverviewShelfQueries,
  buildPublicGamesOverviewSnapshot,
  buildPublicRecentlyFinishedSnapshot,
  readPublicGamesOverviewSnapshot,
  readPublicRecentlyFinishedSnapshot,
  readPublicHomepageScenesSnapshot,
} from "./public-projections/discovery.js";
export {
  readCompletedGameEntryMetadataProjection,
  readCompletedGameViewProjection,
  writeCompletedGameViewProjection,
  mergeCompletedGameViewMapProjection,
  readPublicNonCompletedGameEntryProjection,
  readPublicNonCompletedGameViewProjection,
  buildAndWritePublicNonCompletedGameViewProjection,
  readPublicNonCompletedCardPortraitsProjection,
  mergePublicNonCompletedCardPortraitsProjection,
  buildAndWriteCompletedGameViewProjection,
} from "./public-projections/games/access.js";
export {
  slicePublicGamesCatalogForInfluenceList,
  slicePublicGamesCatalogForWerewolfList,
} from "./public-projections/games/catalog-pages.js";
export {
  tryReadPublicGamesCatalogFromStore,
  type PublicGamesCatalogSnapshot,
} from "./public-projections/games/catalog.js";
export {
  canonicalPublicGamesCollectionKey,
  defaultCanonicalCollectionSpecs,
  type PublicGamesCollectionSnapshot,
} from "./public-projections/games/collections.js";
export {
  isCacheableCompletedEpisodePreview,
  isCacheableCompletedGameResults,
  isCacheableCompletedPostgameMediaStatus,
  type CompletedGameViewEnvelope,
} from "./public-projections/games/completed.js";
export {
  buildPublicGameEntryMetadata,
  readPublicGameEntrySnapshot,
} from "./public-projections/games/entry.js";
export { slicePublicGamesCatalogForHouseList } from "./public-projections/games/house-catalog.js";
export {
  isCacheableIdlePublicNonCompletedGame,
  type PublicNonCompletedCardPortraitsEnvelope,
  type PublicNonCompletedGameViewEnvelope,
} from "./public-projections/games/idle.js";
export {
  purgeCompletedGameViewProjections,
  purgePublicNonCompletedGameProjections,
} from "./public-projections/games/purge.js";
export {
  COMPLETED_GAME_VIEW_NAMES,
  EPISODE_DEPENDENT_COMPLETED_GAME_VIEWS,
  PUBLIC_NON_COMPLETED_GAME_VIEW_NAMES,
  type CompletedGameViewName,
  type PublicNonCompletedGameViewName,
} from "./public-projections/games/views.js";
export { PROJECTION_KEYS } from "./public-projections/keys.js";
export {
  readPublicAgentProfileSnapshot,
  readPublicAgentCardSnapshot,
  readPublicPlayerProfileSnapshot,
  tryReadPublicPlayerProfileProjectionZeroDb,
  readPublicPlayerHistoryPageSnapshot,
  readPublicPlayerHistoryFirstPageSnapshot,
} from "./public-projections/profiles/access.js";
export {
  buildPublicAgentArtworkSourceSnapshot,
  buildPublicAgentProfileSnapshot,
  buildPublicPlayerProfileSnapshot,
} from "./public-projections/profiles/builders.js";
export type {
  PublicAgentArtworkSourceSnapshot,
  PublicAgentCardEnvelope,
  PublicAgentProfileSnapshot,
  PublicPlayerHandlePointerSnapshot,
  PublicPlayerProfileSnapshot,
} from "./public-projections/profiles/contracts.js";
export {
  assertPublicAgentArtworkSourceSnapshot,
  assertPublicAgentProfileSnapshot,
  assertPublicPlayerHandlePointer,
  assertPublicPlayerProfileSnapshot,
} from "./public-projections/profiles/validation.js";
export {
  buildPublicAwardDefinitionsSnapshot,
  buildPublicLeaderboardSnapshot,
  type PublicAwardDefinitionsSnapshot,
  type PublicLeaderboardEntry,
  type PublicLeaderboardSnapshot,
} from "./public-projections/rankings.js";
export type { PublicProjectionTransition } from "./public-projections/refresh/context.js";
export { refreshPublicProjectionsForTransition } from "./public-projections/refresh/dispatch.js";
export { invalidateStalePublicProjectionsAfterFailure } from "./public-projections/refresh/invalidate.js";
export {
  flushPendingPublicProjectionRefreshes,
  refreshPublicProjectionsBestEffort,
} from "./public-projections/refresh/retry.js";
export {
  buildPublicSeasonsIndexSnapshot,
  buildPublicSeasonBundleSnapshot,
  isSeasonBundleExpiredByAdmissionBoundary,
} from "./public-projections/seasons/build.js";
export {
  tryReadPublicSeasonBundleFromStore,
  tryReadPublicSeasonBundleByIdOrSlugFromStore,
  readPublicSeasonBundleSnapshot,
  refreshPublicSeasonBundleSnapshot,
} from "./public-projections/seasons/bundle.js";
export {
  tryReadPublicSeasonsIndexFromStore,
  readPublicSeasonsIndexSnapshot,
} from "./public-projections/seasons/index-snapshot.js";
export {
  type SeasonReceiptTotalsSnapshot,
  buildSeasonReceiptTotalsSnapshot,
  tryReadSeasonReceiptTotalsFromStore,
  refreshSeasonReceiptTotalsProjection,
} from "./public-projections/seasons/receipts.js";
export type {
  PublicSeasonsIndexSnapshot,
  PublicPostgameTrailersIndexSnapshot,
  PublicSeasonDashboardWithEnrollment,
  PublicSeasonGameSummary,
  PublicChampionshipSnapshot,
  PublicQueueSnapshot,
  PublicSeasonBundleSnapshot,
  PublicGamesOverviewSnapshot,
  PublicRecentlyFinishedGameSnapshot,
  PublicRecentlyFinishedSnapshot,
  PublicGameEntryMetadataSnapshot,
} from "./public-projections/snapshots.js";
export {
  setPublicProjectionStoreForTests,
  activePublicProjectionStore,
} from "./public-projections/store/active.js";
export {
  type StoredPublicProjection,
  type StoredPublicBinary,
  type PublicProjectionStore,
  computeProjectionEtag,
  matchesIfNoneMatch,
  isValidProjectionSlug,
} from "./public-projections/store/contract.js";
export { createLocalFsPublicProjectionStore } from "./public-projections/store/local.js";
export {
  type MemoryPublicProjectionStore,
  createMemoryPublicProjectionStore,
} from "./public-projections/store/memory.js";
export {
  PUBLIC_PROJECTION_PREFIX,
  createS3PublicProjectionStore,
  type S3ProjectionOptions,
} from "./public-projections/store/s3.js";
export {
  buildPublicPostgameTrailersSnapshot,
  readPublicPostgameTrailersSnapshot,
} from "./public-projections/trailers.js";
