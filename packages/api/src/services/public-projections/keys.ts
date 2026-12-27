import type { StripeMode } from "../../db/billing-schema.js";
import { publicAgentImagePointerKey, agentArtworkCachePrefix } from "../public-agent-artwork.js";
import type { CompletedGameViewName, PublicNonCompletedGameViewName } from "./games/views.js";

export const GAME_PROJECTION_KEYS = {
  gamesCatalog: "games/catalog.json",
  gamesCollection: (collectionKey: string) => `games/collections/${collectionKey}.json`,
  completedGameIdIndex: (gameId: string) => `games/completed-id-index/${gameId.toLowerCase()}.json`,
  completedGameView: (slug: string, view: CompletedGameViewName) =>
    `games/completed-views/${slug}/${view}.json`,
  publicNonCompletedGameEntry: (slug: string) => `games/public-entries/by-slug/${slug}.json`,
  publicNonCompletedGameIdIndex: (gameId: string) => `games/public-entries/by-id/${gameId.toLowerCase()}.json`,
  publicNonCompletedGameCardPortraits: (slug: string) => `games/public-entries/portraits/${slug}.json`,
  publicNonCompletedGameView: (slug: string, view: PublicNonCompletedGameViewName) =>
    `games/public-entries/${view}/${slug}.json`,
  championshipBySlug: (slug: string) => `championships/by-slug/${slug}.json`,
  leaderboardGlobal: "leaderboard/global.json",
  awardDefinitions: "awards/definitions.json",
  billingCatalog: (mode: StripeMode) => `billing/catalog-${mode}.json`,
  authSignupBucket: "auth/signup-bucket.json",
  authInviteRequired: "auth/invite-required.json",
  occupiedAgentNames: "agents/occupied-names.json",
  shareLinkByCode: (code: string) => `share-links/by-code/${code}.json`,
  publicAgentImageByHash: publicAgentImagePointerKey,
  voiceSample: (version: string, voice: string) => `voice-samples/${version}/${voice}.json`,
} as const;

export const PROFILE_PROJECTION_KEYS = {
  agentProfileById: (agentId: string) => `agents/by-id/${agentId}.json`,
  agentArtworkById: (agentId: string) => `agents/art-sources/by-id/${agentId}.json`,
  agentArtworkCachePrefix: (agentId: string) => agentArtworkCachePrefix(agentId),
  playerProfileByPublicId: (publicId: string) => `players/by-id/${publicId.toLowerCase()}.json`,
  playerHistoryByPublicId: (publicId: string) => `players/history/${publicId.toLowerCase()}.json`,
  playerHandlePointer: (handle: string) => `players/by-handle/${handle.toLowerCase()}.json`,
} as const;

export const PROJECTION_KEYS = {
  seasonsIndex: "seasons/index.json",
  postgameTrailersIndex: "postgame-trailers/index.json",
  seasonsDefaultBundle: "seasons/default-bundle.json",
  seasonBundleBySlug: (slug: string) => `seasons/by-slug/${slug}.json`,
  seasonReceiptTotalsBySlug: (slug: string) => `seasons/receipt-totals/${slug}.json`,
  gamesOverviewDefault: "games/overview/default.json",
  gamesRecentlyFinished: "games/recently-finished.json",
  homepageScenes: "homepage/scenes.json",
  completedGameEntry: (slug: string) => `games/completed/${slug}.json`,
  ...PROFILE_PROJECTION_KEYS,
  ...GAME_PROJECTION_KEYS,
} as const;
