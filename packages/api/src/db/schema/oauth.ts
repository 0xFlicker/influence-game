import { sql } from "drizzle-orm";
import { pgTable, text, jsonb, index, check, uniqueIndex, timestamp } from "drizzle-orm/pg-core";
import { canonicalMcpOAuthScopeCheck } from "../../services/mcp-scope-policy.js";
import { users } from "./accounts.js";

const MCP_OAUTH_SCOPE_CHECK_SQL = sql.raw(canonicalMcpOAuthScopeCheck("scope"));

// ---------------------------------------------------------------------------
// MCP OAuth — Dynamic Public Clients
// ---------------------------------------------------------------------------

export const mcpOauthClients = pgTable("mcp_oauth_clients", {
  clientId: text("client_id").primaryKey(),
  clientName: text("client_name"),
  redirectUris: jsonb("redirect_uris").notNull().$type<string[]>(),
  grantTypes: jsonb("grant_types").notNull().$type<string[]>(),
  responseTypes: jsonb("response_types").notNull().$type<string[]>(),
  scope: text("scope").notNull(),
  tokenEndpointAuthMethod: text("token_endpoint_auth_method").notNull().default("none"),
  clientUri: text("client_uri"),
  logoUri: text("logo_uri"),
  tosUri: text("tos_uri"),
  policyUri: text("policy_uri"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("mcp_oauth_clients_created_at_idx").on(table.createdAt),
  check("mcp_oauth_clients_scope_check", MCP_OAUTH_SCOPE_CHECK_SQL),
  check("mcp_oauth_clients_token_auth_check", sql`${table.tokenEndpointAuthMethod} = 'none'`),
]);

// ---------------------------------------------------------------------------
// MCP OAuth — Authorization Codes
// ---------------------------------------------------------------------------

export const mcpOauthAuthorizationCodes = pgTable("mcp_oauth_authorization_codes", {
  id: text("id").primaryKey(), // UUID
  codeHash: text("code_hash").notNull().unique(), // sha256:<hex>; raw code is never stored
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  walletAddress: text("wallet_address"),
  clientId: text("client_id").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  resourceUri: text("resource_uri").notNull(),
  scope: text("scope").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  codeChallengeMethod: text("code_challenge_method").notNull(),
  expiresAt: text("expires_at").notNull(),
  usedAt: text("used_at"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("mcp_oauth_authorization_codes_code_hash_unique").on(table.codeHash),
  index("mcp_oauth_authorization_codes_user_id_idx").on(table.userId),
  index("mcp_oauth_authorization_codes_resource_uri_idx").on(table.resourceUri),
  index("mcp_oauth_authorization_codes_expires_at_idx").on(table.expiresAt),
  check("mcp_oauth_authorization_codes_scope_check", MCP_OAUTH_SCOPE_CHECK_SQL),
  check("mcp_oauth_authorization_codes_pkce_method_check", sql`${table.codeChallengeMethod} = 'S256'`),
]);

// ---------------------------------------------------------------------------
// MCP OAuth — Access Tokens
// ---------------------------------------------------------------------------

export const mcpOauthAccessTokens = pgTable("mcp_oauth_access_tokens", {
  id: text("id").primaryKey(), // UUID
  tokenHash: text("token_hash").notNull().unique(), // sha256:<hex>; raw token is never stored
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  walletAddress: text("wallet_address"),
  clientId: text("client_id").notNull(),
  resourceUri: text("resource_uri").notNull(),
  scope: text("scope").notNull(),
  audience: text("audience").notNull(),
  purpose: text("purpose").notNull(),
  refreshTokenId: text("refresh_token_id"),
  refreshTokenFamilyId: text("refresh_token_family_id"),
  expiresAt: text("expires_at").notNull(),
  revokedAt: text("revoked_at"),
  lastUsedAt: text("last_used_at"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("mcp_oauth_access_tokens_token_hash_unique").on(table.tokenHash),
  index("mcp_oauth_access_tokens_user_id_idx").on(table.userId),
  index("mcp_oauth_access_tokens_resource_uri_idx").on(table.resourceUri),
  index("mcp_oauth_access_tokens_refresh_token_family_id_idx").on(table.refreshTokenFamilyId),
  index("mcp_oauth_access_tokens_expires_at_idx").on(table.expiresAt),
  check("mcp_oauth_access_tokens_scope_check", MCP_OAUTH_SCOPE_CHECK_SQL),
  check("mcp_oauth_access_tokens_audience_check", sql`${table.audience} = 'game-mcp'`),
  check("mcp_oauth_access_tokens_purpose_check", sql`${table.purpose} = 'mcp_access'`),
]);

// ---------------------------------------------------------------------------
// MCP OAuth — Refresh Tokens
// ---------------------------------------------------------------------------

export const mcpOauthRefreshTokens = pgTable("mcp_oauth_refresh_tokens", {
  id: text("id").primaryKey(), // UUID
  tokenHash: text("token_hash").notNull().unique(), // sha256:<hex>; raw token is never stored
  tokenFamilyId: text("token_family_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  walletAddress: text("wallet_address"),
  clientId: text("client_id").notNull(),
  resourceUri: text("resource_uri").notNull(),
  scope: text("scope").notNull(),
  audience: text("audience").notNull(),
  purpose: text("purpose").notNull(),
  expiresAt: text("expires_at").notNull(),
  revokedAt: text("revoked_at"),
  replacedAt: text("replaced_at"),
  reusedAt: text("reused_at"),
  lastUsedAt: text("last_used_at"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("mcp_oauth_refresh_tokens_token_hash_unique").on(table.tokenHash),
  index("mcp_oauth_refresh_tokens_token_family_id_idx").on(table.tokenFamilyId),
  index("mcp_oauth_refresh_tokens_user_id_idx").on(table.userId),
  index("mcp_oauth_refresh_tokens_resource_uri_idx").on(table.resourceUri),
  index("mcp_oauth_refresh_tokens_expires_at_idx").on(table.expiresAt),
  check("mcp_oauth_refresh_tokens_scope_check", MCP_OAUTH_SCOPE_CHECK_SQL),
  check("mcp_oauth_refresh_tokens_audience_check", sql`${table.audience} = 'game-mcp'`),
  check("mcp_oauth_refresh_tokens_purpose_check", sql`${table.purpose} = 'mcp_access'`),
]);

// ---------------------------------------------------------------------------
// Web Session Refresh Tokens
// ---------------------------------------------------------------------------

export const userSessionRefreshTokens = pgTable("user_session_refresh_tokens", {
  id: text("id").primaryKey(), // UUID
  tokenHash: text("token_hash").notNull().unique(), // sha256:<hex>; raw secret is never stored
  tokenFamilyId: text("token_family_id").notNull(), // Rotation family for one browser session
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  authenticatedAt: timestamp("authenticated_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  replacedAt: timestamp("replaced_at", { withTimezone: true }),
  reusedAt: timestamp("reused_at", { withTimezone: true }),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("user_session_refresh_tokens_token_hash_unique").on(table.tokenHash),
  index("user_session_refresh_tokens_token_family_id_idx").on(table.tokenFamilyId),
  index("user_session_refresh_tokens_user_id_idx").on(table.userId),
  index("user_session_refresh_tokens_expires_at_idx").on(table.expiresAt),
  check("user_session_refresh_tokens_token_hash_check", sql`${table.tokenHash} ~ '^sha256:[0-9a-f]{64}$'`),
  check("user_session_refresh_tokens_expiry_check", sql`${table.expiresAt} > ${table.createdAt}`),
]);
