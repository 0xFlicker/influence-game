/**
 * Browser API surface. Each domain owns its requests and wire types.
 * Import a domain directly for focused clients. See api/README.md for policies.
 */
export { resolveApiUrl, setApiBase } from "./api/base";
export { ApiError, DATABASE_WAKING_ERROR_CODE, isDatabaseWakingError } from "./api/errors";
export * from "./api/transport";
export {
  AUTH_REFRESH_HINT_KEY,
  AUTH_TOKEN_KEY,
  clearAuthRefreshHint,
  clearAuthToken,
  getAuthToken,
  hasAuthRefreshHint,
  logoutInfluenceSession,
  refreshInfluenceSession,
  setAuthRefreshHint,
  setAuthToken,
  singleFlightRefreshSession,
  storeAuthToken,
} from "./api/session";

// Account and authentication
export type * from "./api/session-types";
export * from "./api/auth";
export {
  recordCurrentShareLinkOpen,
  retainCampaignAttribution,
  takeShareLinkOpenEvent,
} from "./api/attribution";
export * from "./api/oauth";
export * from "./api/invites";
export * from "./api/profiles";
export * from "./api/notifications";

// Agent profiles and learning
export * from "./api/agents";
export * from "./api/agent-generation";
export * from "./api/owner-learning";

// Games and viewing
export * from "./api/games";
export * from "./api/discovery";
export type * from "./api/watch-state";
export * from "./api/game-viewer";
export * from "./api/cognition";
export * from "./api/alliances";
export * from "./api/results";
export * from "./api/highlights";
export * from "./api/media";

// Competitions and operations
export * from "./api/free-queue";
export * from "./api/seasons";
export * from "./api/standings";
export * from "./api/admin";
export * from "./api/admin-games";
export * from "./api/admin-learning";
