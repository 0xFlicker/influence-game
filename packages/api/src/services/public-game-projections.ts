/**
 * Event-driven public read projections for collection pages, championships,
 * global leaderboard, award definitions, share links, and completed public
 * game views.
 *
 * Strictly public, credential-free documents only. Live, waiting, suspended,
 * cancelled, unlisted, and hidden games are NEVER persisted to completed-game
 * keys. Visibility transitions (`game_hidden`, unpublish, account deletion)
 * purge affected keys immediately before any downstream refresh.
 */

export {
  type PublicSignupBucketSnapshot,
  type PublicInviteRequiredSnapshot,
  buildPublicSignupBucketSnapshot,
  buildPublicInviteRequiredSnapshot,
  readPublicSignupBucketSnapshot,
  type OccupiedAgentNamesSnapshot,
  isOccupiedAgentNamesSnapshot,
  buildOccupiedAgentNamesSnapshot,
  refreshOccupiedAgentNamesSnapshot,
  readOccupiedAgentNamesSnapshotZeroDb,
  readPublicInviteRequiredSnapshot,
} from "./public-projections/admission.js";
export {
  type StoredPayloadPointerDoc,
  readPublicAgentImagePointerFromStore,
  writePublicAgentImagePointerToStore,
  deletePublicAgentImagePointerFromStore,
  readVoiceSamplePointerFromStore,
  writeVoiceSamplePointerToStore,
} from "./public-projections/asset-pointers.js";
export {
  type PublicBillingCatalogItem,
  type PublicBillingCatalogSnapshot,
  buildPublicBillingCatalogSnapshot,
  refreshPublicBillingCatalogSnapshot,
  readPublicBillingCatalogSnapshot,
} from "./public-projections/billing.js";
export {
  type PublicChampionshipDocumentSnapshot,
  readPublicChampionshipSnapshot,
  refreshPublicChampionshipSnapshots,
} from "./public-projections/championships.js";
export type { ProjectionStoreReadOptions as GameProjectionReadOptions } from "./public-projections/contracts.js";
export {
  slicePublicGamesCatalogForPage,
  slicePublicGamesCatalogForInfluenceList,
  slicePublicGamesCatalogForWerewolfList,
} from "./public-projections/games/catalog-pages.js";
export {
  type PublicInfluenceListSummary,
  type PublicWerewolfListSummary,
  type PublicCatalogHouseMetadata,
  type PublicCatalogEntry,
  type PublicGamesCatalogSnapshot,
  buildPublicGamesCatalogSnapshot,
  tryReadPublicGamesCatalogFromStore,
  readPublicGamesCatalogSnapshot,
  refreshPublicGamesCatalogSnapshot,
} from "./public-projections/games/catalog.js";
export {
  type PublicGamesCollectionSnapshot,
  canonicalPublicGamesCollectionKey,
  defaultCanonicalCollectionSpecs,
  refreshPublicGamesCollectionSnapshots,
  readPublicGamesPageSnapshot,
} from "./public-projections/games/collections.js";
export {
  type CompletedGameViewEnvelope,
  resolveCompletedGameSlugFromStore,
  type CompletedGameEntryIdentity,
  readCompletedGameEntryMetadataFromStore,
  readCompletedGameViewFromStore,
  writeCompletedGameIdIndexToStore,
  writeCompletedGameViewToStore,
  mergeCompletedGameViewMapToStore,
  buildAndWriteCompletedGameViewToStore,
  isCacheableCompletedPostgameMediaStatus,
  isCacheableCompletedEpisodePreview,
  isCacheableCompletedGameResults,
} from "./public-projections/games/completed.js";
export { publishGameProjection } from "./public-projections/games/id-index.js";
export {
  ACTIVE_INFLUENCE_SUMMARY_MAX_AGE_MS,
  isPublicGamesCatalogStaleForActiveInfluence,
  isPublicGamesPageStaleForActiveInfluence,
  isPublicGamesOverviewStaleForActiveInfluence,
} from "./public-projections/games/freshness.js";
export { slicePublicGamesCatalogForHouseList } from "./public-projections/games/house-catalog.js";
export {
  isCacheableIdlePublicNonCompletedGame,
  type PublicNonCompletedCardPortraitsEnvelope,
  type PublicNonCompletedGameViewEnvelope,
  readPublicNonCompletedGameEntryFromStore,
  writePublicNonCompletedGameEntryToStore,
  readPublicNonCompletedCardPortraitsFromStore,
  readPublicNonCompletedGameViewFromStore,
  buildAndWritePublicNonCompletedGameViewToStore,
  mergePublicNonCompletedCardPortraitsToStore,
} from "./public-projections/games/idle.js";
export { isGamesOverviewSnapshot } from "./public-projections/games/page-validation.js";
export {
  purgePublicNonCompletedGameProjections,
  purgeCompletedGameIdentityViewsForAgents,
  purgePublicNonCompletedGameViewsForGames,
  purgeCompletedGameViewProjections,
} from "./public-projections/games/purge.js";
export {
  COMPLETED_GAME_VIEW_NAMES,
  IDENTITY_BEARING_COMPLETED_GAME_VIEWS,
  type CompletedGameViewName,
  EPISODE_DEPENDENT_COMPLETED_GAME_VIEWS,
  PUBLIC_NON_COMPLETED_GAME_VIEW_NAMES,
  type PublicNonCompletedGameViewName,
} from "./public-projections/games/views.js";
export { GAME_PROJECTION_KEYS } from "./public-projections/keys.js";
export { withGameProjectionLock, withSnapshotProjectionLock } from "./public-projections/locks.js";
export {
  type PublicLeaderboardEntry,
  type PublicLeaderboardSnapshot,
  buildPublicLeaderboardSnapshot,
  readPublicLeaderboardSnapshot,
  type PublicAwardDefinitionsSnapshot,
  buildPublicAwardDefinitionsSnapshot,
  readPublicAwardDefinitionsSnapshot,
} from "./public-projections/rankings.js";
export { readPublicShareLinkSnapshot } from "./public-projections/share-links.js";
