/**
 * Public agent & user (architect) profile read-projection builders, strict
 * allowlist validators, S3 read-through helpers, and visibility-safe refresh /
 * invalidation primitives.
 *
 * Canonical snapshots are keyed strictly by stable public ID:
 *   - Agent profile:  `agents/by-id/<agentId>.json`
 *   - Agent artwork:  `agents/art-sources/by-id/<agentId>.json` (internal-only)
 *   - Player profile: `players/by-id/<publicId>.json`
 *   - Handle alias:   `players/by-handle/<normalizedHandle>.json` -> `{ publicId }`
 *
 * Every document passes a closed-object allowlist validator before being
 * written to object storage and after being parsed back, guaranteeing that
 * private strategy prompts, drafts, owner-only fields, internal user IDs,
 * emails, wallets, and hidden/unlisted games can never enter the JSON.
 */

export type { ProjectionStoreReadOptions as ProfileProjectionReadOptions } from "./public-projections/contracts.js";
export { PROFILE_PROJECTION_KEYS } from "./public-projections/keys.js";
export {
  readPublicAgentProfileSnapshot,
  readPublicAgentCardSnapshot,
  tryReadPublicAgentArtworkSource,
  backfillPublicAgentArtworkSource,
} from "./public-projections/profiles/agents.js";
export {
  buildPublicAgentProfileSnapshot,
  buildPublicAgentArtworkSourceSnapshot,
  buildPublicPlayerProfileSnapshot,
} from "./public-projections/profiles/builders.js";
export type {
  PublicAgentProfileSnapshot,
  PublicAgentCardEnvelope,
  PublicAgentArtworkSourceSnapshot,
  PublicPlayerProfileSnapshot,
  PublicPlayerHistoryPageData,
  PublicPlayerHistorySnapshot,
  PublicPlayerHandlePointerSnapshot,
  ProfileRefreshMutationCounts,
} from "./public-projections/profiles/contracts.js";
export {
  readPublicPlayerHistoryPageSnapshot,
  readPublicPlayerHistoryFirstPageSnapshot,
} from "./public-projections/profiles/history.js";
export {
  normalizePublicPlayerUuid,
  normalizePublicPlayerHandleKey,
} from "./public-projections/profiles/identity.js";
export {
  resolveGameProfileParticipants,
  resolveSeasonProfileParticipants,
  resolveChampionshipAwardProfileParticipants,
} from "./public-projections/profiles/participants.js";
export {
  tryReadPublicPlayerProfileFromStore,
  readPublicPlayerProfileSnapshot,
} from "./public-projections/profiles/players.js";
export {
  refreshAgentProfileProjection,
  refreshPlayerProfileProjection,
} from "./public-projections/profiles/refresh.js";
export {
  assertPublicAgentProfileSnapshot,
  assertPublicPlayerProfileSnapshot,
  assertPublicPlayerHandlePointer,
  assertPublicAgentArtworkSourceSnapshot,
} from "./public-projections/profiles/validation.js";
