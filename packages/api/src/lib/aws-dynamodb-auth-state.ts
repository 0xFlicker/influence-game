import {
  resolveAwsRuntimeCredentials,
  signAwsV4Request,
  type AwsCredentialResolver,
} from "./aws-sigv4.js";

export interface AuthStateTableConfig {
  region: string;
  tableName: string;
}

export interface CloudUserLegalSnapshot {
  termsVersion: string;
  privacyVersion: string;
  acceptedAt: string;
}

export interface CloudUserLoginMethodsSnapshot {
  privy: boolean;
  emailPassword: boolean;
  farcaster: boolean;
}

export interface CloudUserAnalyticsPreferenceSnapshot {
  analytics: boolean;
  advertising: boolean;
  version: string;
  analyticsExplicit?: boolean;
  advertisingExplicit?: boolean;
  webUserAgentHash?: string | null;
  lastAttributionTouchHash?: string | null;
}

export interface CloudUserAuthSnapshot {
  userId: string;
  publicId: string;
  handle: string | null;
  walletAddress: string | null;
  displayName: string | null;
  createdAt: string;
  deletedAt: string | null;
  bannedAt: string | null;
  isServicePrincipal: boolean;
  servicePrincipalEnabled: boolean;
  roles: string[];
  permissions: string[];
  legalAcceptance: CloudUserLegalSnapshot | null;
  loginMethods: CloudUserLoginMethodsSnapshot;
  /** True only when a verified external login wallet is the account's sole active connection (no connected email, password, or Farcaster). */
  walletOnlyConnection?: boolean;
  /** Verified external login wallet address ONLY when `walletOnlyConnection` is true; never an embedded product wallet. */
  walletOnlyLoginAddress?: string | null;
  analyticsPreference?: CloudUserAnalyticsPreferenceSnapshot | null;
  /** Tokens issued before this timestamp (ms) are rejected even after an unban. */
  revokedBeforeMs: number;
  updatedAtMs: number;
  /** Strictly monotonic per-user snapshot revision for optimistic concurrency. */
  revision?: number;
}

export const MAX_SHELL_STATE_PAYLOAD_BYTES = 250_000;

export type CloudShellStateKey =
  | "meta:moderation-pending-count:v1"
  | "meta:active-season:v1"
  | `shell:prod-tasks:${string}`
  | `shell:next-actions:${string}`
  | `shell:learning-eligible:${string}`;

export interface CloudShellStateRecord<T = unknown> {
  pk: CloudShellStateKey;
  generation: number;
  dirty: boolean;
  oversized: boolean;
  payload: T | null;
  updatedAtMs: number;
}

export interface CloudMcpOAuthClient {
  clientId: string;
  clientName: string | null;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  scope: string;
  tokenEndpointAuthMethod: string;
  clientUri: string | null;
  logoUri: string | null;
  tosUri: string | null;
  policyUri: string | null;
  createdAt: string;
}

export interface CloudMcpOAuthAuthorizationCode {
  id: string;
  codeHash: string;
  userId: string;
  walletAddress: string | null;
  clientId: string;
  redirectUri: string;
  resourceUri: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface CloudMcpOAuthAccessToken {
  id: string;
  tokenHash: string;
  userId: string;
  walletAddress: string | null;
  clientId: string;
  resourceUri: string;
  scope: string;
  audience: string;
  purpose: string;
  refreshTokenId: string | null;
  refreshTokenFamilyId: string | null;
  expiresAt: string;
  revokedAt: string | null;
  createdAtMs: number;
}

export interface CloudMcpOAuthRefreshToken {
  id: string;
  tokenHash: string;
  tokenFamilyId: string;
  userId: string;
  walletAddress: string | null;
  clientId: string;
  resourceUri: string;
  scope: string;
  audience: string;
  purpose: string;
  expiresAt: string;
  replacedAt: string | null;
  revokedAt: string | null;
  reusedAt: string | null;
  createdAtMs: number;
}

export interface CloudTokenFamilyState {
  familyId: string;
  userId: string;
  revokedAt: string | null;
  createdAtMs: number;
}

export interface CloudWebRefreshToken {
  id: string;
  tokenHash: string;
  tokenFamilyId: string;
  userId: string;
  authenticatedAtMs: number;
  expiresAtMs: number;
  replacedAtMs: number | null;
  revokedAtMs: number | null;
  reusedAtMs: number | null;
  createdAtMs: number;
}

/**
 * Tracks all qualifying owner-learning MCP grants for a user keyed by
 * `fam:<familyId>` or `at:<tokenId>` -> `expiresAtMs`. Revoking one client
 * removes only its grant key while preserving other active clients.
 */
export interface CloudOwnerLearningActiveMcpGrant {
  expiresAtMs: number;
  familyId: string | null;
  createdAtMs?: number;
}

export interface CloudOwnerLearningActiveMcpMarker {
  userId: string;
  /** Unique write-generation UUID replaced on every mutation (prevents ABA revision reuse). */
  version: string;
  grants: Record<string, CloudOwnerLearningActiveMcpGrant>;
}

export interface CloudAuthSeedMarker {
  seededAtMs: number;
}

export type CloudAuthRotationResult =
  | { ok: true }
  | { ok: false; reason: "conflict" | "family_revoked" };

/**
 * Typed transient availability error thrown when DynamoDB auth-state reads or
 * writes cannot complete cleanly (e.g. exhausted BatchGetItem UnprocessedKeys,
 * exhausted TransactionConflict retries, or strict write-through sync failure).
 * Callers must return a retryable 503 without clearing valid cookies or waking Aurora.
 */
export class DynamoAuthUnavailableError extends Error {
  readonly retryable = true;
  constructor(message: string, readonly causeError?: unknown) {
    super(message);
    this.name = "DynamoAuthUnavailableError";
  }
}

export function isDynamoAuthUnavailableError(error: unknown): boolean {
  return (
    error instanceof DynamoAuthUnavailableError
    || (error instanceof DynamoAuthRequestError && error.isTransientAvailabilityError)
  );
}

export interface CloudAuthStateTransport {
  isSeeded(): Promise<boolean>;
  markSeeded(nowMs: number): Promise<void>;

  getUserSnapshot(userId: string): Promise<CloudUserAuthSnapshot | null>;
  /**
   * Persist a non-expiring user auth snapshot. When `expectedRevision` or
   * `expectedRevokedBeforeMs` is supplied (`null` = expect absent item, number
   * = expect exact previous value), returns `false` on optimistic-concurrency
   * conflict so callers reload authoritative state and retry without
   * overwriting newer profile, legal, role, or revocation state.
   */
  putUserSnapshot(
    snapshot: CloudUserAuthSnapshot,
    options?: {
      expectedRevision?: number | null;
      expectedRevokedBeforeMs?: number | null;
    },
  ): Promise<boolean>;

  getMcpClient(clientId: string): Promise<CloudMcpOAuthClient | null>;
  putMcpClient(client: CloudMcpOAuthClient): Promise<void>;
  putMcpClientIfAbsent(client: CloudMcpOAuthClient): Promise<boolean>;

  getMcpAuthorizationCode(codeHash: string): Promise<CloudMcpOAuthAuthorizationCode | null>;
  putMcpAuthorizationCode(
    code: CloudMcpOAuthAuthorizationCode,
    ttlEpochSeconds: number,
  ): Promise<void>;
  putMcpAuthorizationCodeIfAbsent(
    code: CloudMcpOAuthAuthorizationCode,
    ttlEpochSeconds: number,
  ): Promise<boolean>;
  consumeMcpAuthorizationCodeAndIssueTokens(params: {
    codeHash: string;
    usedAtIso: string;
    accessToken: CloudMcpOAuthAccessToken;
    accessTtlEpochSeconds: number;
    refreshToken?: CloudMcpOAuthRefreshToken;
    refreshTtlEpochSeconds?: number;
    family?: CloudTokenFamilyState;
    familyTtlEpochSeconds?: number;
  }): Promise<boolean>;

  getMcpAccessTokenBundle(params: {
    tokenHash: string;
    includeClient?: boolean;
  }): Promise<{
    token: CloudMcpOAuthAccessToken | null;
    family: CloudTokenFamilyState | null;
    user: CloudUserAuthSnapshot | null;
    client: CloudMcpOAuthClient | null;
  }>;
  putMcpAccessToken(token: CloudMcpOAuthAccessToken, ttlEpochSeconds: number): Promise<void>;
  putMcpAccessTokenIfAbsent(token: CloudMcpOAuthAccessToken, ttlEpochSeconds: number): Promise<boolean>;
  putMcpFamily(family: CloudTokenFamilyState, ttlEpochSeconds: number): Promise<void>;
  putFamilyMonotonic(
    kind: "mcp" | "web",
    family: CloudTokenFamilyState,
    ttlEpochSeconds: number,
  ): Promise<{ revokedAt: string | null }>;
  revokeMcpAccessToken(tokenHash: string, revokedAtIso: string): Promise<void>;
  revokeMcpAccessTokenOrInsert(
    token: CloudMcpOAuthAccessToken,
    ttlEpochSeconds: number,
  ): Promise<void>;

  getMcpRefreshTokenBundle(tokenHash: string): Promise<{
    token: CloudMcpOAuthRefreshToken | null;
    family: CloudTokenFamilyState | null;
    user: CloudUserAuthSnapshot | null;
  }>;
  putMcpRefreshToken(
    token: CloudMcpOAuthRefreshToken,
    ttlEpochSeconds: number,
    family?: { state: CloudTokenFamilyState; ttlEpochSeconds: number },
  ): Promise<void>;
  putMcpRefreshTokenIfAbsent(
    token: CloudMcpOAuthRefreshToken,
    ttlEpochSeconds: number,
  ): Promise<boolean>;
  rotateMcpRefreshToken(params: {
    oldTokenHash: string;
    tokenFamilyId: string;
    nowIso: string;
    newRefreshToken: CloudMcpOAuthRefreshToken;
    newRefreshTtlEpochSeconds: number;
    newAccessToken: CloudMcpOAuthAccessToken;
    newAccessTtlEpochSeconds: number;
    familyTtlEpochSeconds: number;
  }): Promise<CloudAuthRotationResult>;
  revokeMcpFamily(
    familyId: string,
    userId: string,
    revokedAtIso: string,
    ttlEpochSeconds: number,
    reusedTokenHash?: string,
  ): Promise<void>;

  getOwnerLearningPendingOfferVersion(userId: string): Promise<string | null>;
  setOwnerLearningPendingOffer(
    userId: string,
    version: string,
    nowMs: number,
    ttlEpochSeconds: number,
  ): Promise<void>;
  clearOwnerLearningPendingOfferIfVersion(userId: string, expectedVersion: string): Promise<void>;
  getOwnerLearningActiveMcp(userId: string): Promise<CloudOwnerLearningActiveMcpMarker | null>;
  setOwnerLearningActiveMcp(
    marker: CloudOwnerLearningActiveMcpMarker,
    ttlEpochSeconds: number,
    options?: { expectedVersion?: string | null },
  ): Promise<boolean>;
  clearOwnerLearningActiveMcpIfVersion(
    userId: string,
    expectedVersion: string,
  ): Promise<boolean>;
  clearOwnerLearningActiveMcp(userId: string): Promise<void>;

  putWebRefreshToken(
    token: CloudWebRefreshToken,
    ttlEpochSeconds: number,
    family: { state: CloudTokenFamilyState; ttlEpochSeconds: number },
  ): Promise<void>;
  putWebRefreshTokenIfAbsent(
    token: CloudWebRefreshToken,
    ttlEpochSeconds: number,
  ): Promise<boolean>;
  getWebRefreshTokenBundle(tokenHash: string): Promise<{
    token: CloudWebRefreshToken | null;
    family: CloudTokenFamilyState | null;
    user: CloudUserAuthSnapshot | null;
  }>;
  rotateWebRefreshToken(params: {
    oldTokenHash: string;
    tokenFamilyId: string;
    replacedAtMs: number;
    newToken: CloudWebRefreshToken;
    newTtlEpochSeconds: number;
    familyTtlEpochSeconds: number;
  }): Promise<CloudAuthRotationResult>;
  revokeWebFamily(
    familyId: string,
    userId: string,
    revokedAtIso: string,
    ttlEpochSeconds: number,
    reusedTokenHash?: string,
  ): Promise<void>;

  getShellState<T = unknown>(pk: CloudShellStateKey): Promise<CloudShellStateRecord<T> | null>;
  batchGetShellStates(
    pks: readonly CloudShellStateKey[],
  ): Promise<Map<CloudShellStateKey, CloudShellStateRecord<unknown>>>;
  markShellStateDirty(
    pk: CloudShellStateKey,
    nowMs: number,
    options?: { ttlEpochSeconds?: number },
  ): Promise<number>;
  commitShellStateIfGeneration<T = unknown>(
    pk: CloudShellStateKey,
    expectedGeneration: number | null,
    payload: T | null,
    nowMs: number,
    options?: { ttlEpochSeconds?: number },
  ): Promise<boolean>;
}

const SEED_MARKER_PK = "meta:seeded:v1";
const userPk = (userId: string) => `user:${userId}`;
const mcpClientPk = (clientId: string) => `mcp:client:${clientId}`;
const mcpCodePk = (codeHash: string) => `mcp:code:${codeHash}`;
const mcpAtPk = (tokenHash: string) => `mcp:at:${tokenHash}`;
const mcpRtPk = (tokenHash: string) => `mcp:rt:${tokenHash}`;
const mcpFamPk = (familyId: string) => `mcp:fam:${familyId}`;
const mcpOlPendingPk = (userId: string) => `mcp:ol-pending:${userId}`;
const mcpOlActivePk = (userId: string) => `mcp:ol-active:${userId}`;
const webRtPk = (tokenHash: string) => `web:rt:${tokenHash}`;
const webFamPk = (familyId: string) => `web:fam:${familyId}`;

let customAuthStateTransport: CloudAuthStateTransport | null = null;
let cachedSeededTrue = false;

export function setCloudAuthStateTransportForTests(
  transport: CloudAuthStateTransport | null,
): void {
  customAuthStateTransport = transport;
  cachedSeededTrue = false;
}

export function resetCloudAuthStateSeedCacheForTests(): void {
  cachedSeededTrue = false;
}

export function configuredAuthStateEnv(
  env: NodeJS.ProcessEnv = process.env,
): AuthStateTableConfig | null {
  const tableName = env.HOUSE_AUTH_STATE_TABLE?.trim();
  if (!tableName) return null;
  const region = (env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "us-west-1").trim();
  return { region, tableName };
}

export function isCloudAuthStateActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(customAuthStateTransport || configuredAuthStateEnv(env));
}

export function getCloudAuthStateTransport(
  env: NodeJS.ProcessEnv = process.env,
): CloudAuthStateTransport | null {
  if (customAuthStateTransport) return customAuthStateTransport;
  const config = configuredAuthStateEnv(env);
  if (!config) return null;
  return createAwsSigV4AuthStateTransport(config);
}

/**
 * Execute a cloud-auth lookup cleanly across the pre-seed -> seeded cutover boundary (RUN-18).
 * - Checks `isSeeded()` BEFORE the lookup (0 DynamoDB calls once cached seeded).
 * - If the lookup hits, returns `{ hit: true, value }`.
 * - If the lookup misses while `seededBefore === true`, returns `{ hit: false, authoritativeMiss: true }` (0 DB).
 * - If the lookup misses while `seededBefore === false`, checks `isSeeded()` again:
 *   if backfill completed `markSeeded()` during our lookup, re-runs `lookup()` ONCE before deciding.
 */
export async function lookupAcrossSeedBoundary<T>(
  transport: CloudAuthStateTransport,
  lookup: () => Promise<T | null>,
): Promise<{ hit: true; value: T } | { hit: false; authoritativeMiss: boolean }> {
  const seededBefore = await transport.isSeeded();
  const first = await lookup();
  if (first !== null) return { hit: true, value: first };
  if (seededBefore) return { hit: false, authoritativeMiss: true };
  if (await transport.isSeeded()) {
    const retry = await lookup();
    if (retry !== null) return { hit: true, value: retry };
    return { hit: false, authoritativeMiss: true };
  }
  return { hit: false, authoritativeMiss: false };
}

interface DynamoAttributeValue {
  S?: string;
  N?: string;
  BOOL?: boolean;
}

type DynamoItem = Record<string, DynamoAttributeValue>;

interface DynamoErrorPayload {
  __type?: string;
  message?: string;
  Message?: string;
  CancellationReasons?: Array<{ Code?: string; Message?: string }>;
}

class DynamoAuthRequestError extends Error {
  constructor(
    readonly action: string,
    readonly status: number,
    readonly errorType: string,
    readonly cancellationReasons: Array<{ Code?: string; Message?: string }>,
    detail: string,
  ) {
    super(`DynamoDB ${action} failed (${status} ${errorType}): ${detail.slice(0, 240)}`);
    this.name = "DynamoAuthRequestError";
  }

  get isConditionalCheckFailed(): boolean {
    return this.errorType.endsWith("ConditionalCheckFailedException");
  }

  get isTransactionCanceled(): boolean {
    return this.errorType.endsWith("TransactionCanceledException");
  }

  get isTransactionConflictOnly(): boolean {
    return (
      this.isTransactionCanceled
      && this.cancellationReasons.some((r) => r.Code === "TransactionConflict")
      && !this.cancellationReasons.some((r) => r.Code === "ConditionalCheckFailed")
    );
  }

  get isTransientAvailabilityError(): boolean {
    return (
      this.status >= 500
      || this.status === 429
      || /(?:ProvisionedThroughputExceeded|Throttling|RequestLimitExceeded|InternalServerError|ServiceUnavailable|TransactionInProgress)/i.test(
        this.errorType,
      )
    );
  }
}

function parseJsonPayload<T>(item: DynamoItem | undefined): T | null {
  const raw = item?.payload?.S;
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function isItemExpired(item: DynamoItem | undefined, nowSeconds: number): boolean {
  const ttlRaw = item?.ttl?.N;
  if (!ttlRaw) return false;
  const ttl = Number(ttlRaw);
  return Number.isFinite(ttl) && ttl <= nowSeconds;
}

function normalizeOwnerLearningActiveMcpMarker(
  raw: unknown,
  itemVersion?: string,
): CloudOwnerLearningActiveMcpMarker | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as {
    userId?: unknown;
    version?: unknown;
    grants?: Record<string, unknown>;
  };
  if (typeof obj.userId !== "string") return null;
  const grants: Record<string, CloudOwnerLearningActiveMcpGrant> = {};
  for (const [key, value] of Object.entries(obj.grants ?? {})) {
    if (typeof value === "number" && Number.isFinite(value)) {
      grants[key] = { expiresAtMs: value, familyId: null };
    } else if (
      value
      && typeof value === "object"
      && typeof (value as { expiresAtMs?: unknown }).expiresAtMs === "number"
      && Number.isFinite((value as { expiresAtMs: number }).expiresAtMs)
    ) {
      const fam = (value as { familyId?: unknown }).familyId;
      const createdAt = (value as { createdAtMs?: unknown }).createdAtMs;
      grants[key] = {
        expiresAtMs: (value as { expiresAtMs: number }).expiresAtMs,
        familyId: typeof fam === "string" ? fam : null,
        ...(typeof createdAt === "number" && Number.isFinite(createdAt)
          ? { createdAtMs: createdAt }
          : {}),
      };
    }
  }
  const version = typeof itemVersion === "string"
    ? itemVersion
    : typeof obj.version === "string"
      ? obj.version
      : "";
  return { userId: obj.userId, version, grants };
}

function overlayUserSnapshot(item: DynamoItem | undefined): CloudUserAuthSnapshot | null {
  const parsed = parseJsonPayload<CloudUserAuthSnapshot>(item);
  if (!parsed) return null;
  const snapshotVersion = item?.snapshotVersion?.N !== undefined
    ? Number(item.snapshotVersion.N)
    : parsed.revision ?? 0;
  const revokedBeforeMs = item?.revokedBeforeMs?.N !== undefined
    ? Number(item.revokedBeforeMs.N)
    : parsed.revokedBeforeMs;
  return {
    ...parsed,
    revokedBeforeMs: Number.isFinite(revokedBeforeMs) ? revokedBeforeMs : parsed.revokedBeforeMs,
    revision: Number.isFinite(snapshotVersion) ? snapshotVersion : 0,
  };
}

function overlayMcpCode(item: DynamoItem | undefined): CloudMcpOAuthAuthorizationCode | null {
  const parsed = parseJsonPayload<CloudMcpOAuthAuthorizationCode>(item);
  if (!parsed) return null;
  const usedAt = item?.usedAt?.S ?? parsed.usedAt ?? null;
  return { ...parsed, usedAt };
}

function overlayMcpAccessToken(item: DynamoItem | undefined): CloudMcpOAuthAccessToken | null {
  const parsed = parseJsonPayload<CloudMcpOAuthAccessToken>(item);
  if (!parsed) return null;
  const revokedAt = item?.revokedAt?.S ?? parsed.revokedAt ?? null;
  return { ...parsed, revokedAt };
}

function overlayMcpRefreshToken(item: DynamoItem | undefined): CloudMcpOAuthRefreshToken | null {
  const parsed = parseJsonPayload<CloudMcpOAuthRefreshToken>(item);
  if (!parsed) return null;
  return {
    ...parsed,
    replacedAt: item?.replacedAt?.S ?? parsed.replacedAt ?? null,
    revokedAt: item?.revokedAt?.S ?? parsed.revokedAt ?? null,
    reusedAt: item?.reusedAt?.S ?? parsed.reusedAt ?? null,
  };
}

function overlayFamily(item: DynamoItem | undefined): CloudTokenFamilyState | null {
  const parsed = parseJsonPayload<CloudTokenFamilyState>(item);
  if (!parsed) return null;
  return {
    ...parsed,
    revokedAt: item?.revokedAt?.S ?? parsed.revokedAt ?? null,
  };
}

function overlayWebRefreshToken(item: DynamoItem | undefined): CloudWebRefreshToken | null {
  const parsed = parseJsonPayload<CloudWebRefreshToken>(item);
  if (!parsed) return null;
  const replacedAtMs = item?.replacedAtMs?.N !== undefined
    ? Number(item.replacedAtMs.N)
    : parsed.replacedAtMs;
  const revokedAtMs = item?.revokedAtMs?.N !== undefined
    ? Number(item.revokedAtMs.N)
    : parsed.revokedAtMs;
  const reusedAtMs = item?.reusedAtMs?.N !== undefined
    ? Number(item.reusedAtMs.N)
    : parsed.reusedAtMs;
  return {
    ...parsed,
    replacedAtMs: Number.isFinite(replacedAtMs) ? replacedAtMs : null,
    revokedAtMs: Number.isFinite(revokedAtMs) ? revokedAtMs : null,
    reusedAtMs: Number.isFinite(reusedAtMs) ? reusedAtMs : null,
  };
}

function overlayShellState<T>(item: DynamoItem | undefined): CloudShellStateRecord<T> | null {
  const pk = item?.pk?.S;
  if (!pk) return null;
  const generation = item?.generation?.N !== undefined ? Number(item.generation.N) : 0;
  const updatedAtMs = item?.updatedAtMs?.N !== undefined ? Number(item.updatedAtMs.N) : 0;
  return {
    pk: pk as CloudShellStateKey,
    generation: Number.isFinite(generation) ? generation : 0,
    dirty: item?.dirty?.BOOL === true,
    oversized: item?.oversized?.BOOL === true,
    payload: parseJsonPayload<T>(item),
    updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
  };
}

function buildMcpAccessTokenItem(
  token: CloudMcpOAuthAccessToken,
  ttlEpochSeconds: number,
): DynamoItem {
  const item: DynamoItem = {
    pk: { S: mcpAtPk(token.tokenHash) },
    payload: { S: JSON.stringify(token) },
    ttl: { N: String(Math.floor(ttlEpochSeconds)) },
  };
  if (token.revokedAt) item.revokedAt = { S: token.revokedAt };
  return item;
}

function buildMcpRefreshTokenItem(
  token: CloudMcpOAuthRefreshToken,
  ttlEpochSeconds: number,
): DynamoItem {
  const item: DynamoItem = {
    pk: { S: mcpRtPk(token.tokenHash) },
    payload: { S: JSON.stringify(token) },
    ttl: { N: String(Math.floor(ttlEpochSeconds)) },
  };
  if (token.replacedAt) item.replacedAt = { S: token.replacedAt };
  if (token.revokedAt) item.revokedAt = { S: token.revokedAt };
  if (token.reusedAt) item.reusedAt = { S: token.reusedAt };
  return item;
}

function buildFamilyItem(
  pk: string,
  state: CloudTokenFamilyState,
  ttlEpochSeconds: number,
): DynamoItem {
  const item: DynamoItem = {
    pk: { S: pk },
    payload: { S: JSON.stringify(state) },
    ttl: { N: String(Math.floor(ttlEpochSeconds)) },
  };
  if (state.revokedAt) item.revokedAt = { S: state.revokedAt };
  return item;
}

function buildWebRefreshTokenItem(
  token: CloudWebRefreshToken,
  ttlEpochSeconds: number,
): DynamoItem {
  const item: DynamoItem = {
    pk: { S: webRtPk(token.tokenHash) },
    payload: { S: JSON.stringify(token) },
    ttl: { N: String(Math.floor(ttlEpochSeconds)) },
  };
  if (token.replacedAtMs !== null) item.replacedAtMs = { N: String(Math.floor(token.replacedAtMs)) };
  if (token.revokedAtMs !== null) item.revokedAtMs = { N: String(Math.floor(token.revokedAtMs)) };
  if (token.reusedAtMs !== null) item.reusedAtMs = { N: String(Math.floor(token.reusedAtMs)) };
  return item;
}

const DEFAULT_RETRY_DELAYS_MS = [25, 75, 175] as const;

export function createAwsSigV4AuthStateTransport(
  config: AuthStateTableConfig,
  options: {
    fetchFn?: typeof fetch;
    resolveCredentials?: AwsCredentialResolver;
    sleepFn?: (ms: number) => Promise<void>;
  } = {},
): CloudAuthStateTransport {
  const fetchFn = options.fetchFn ?? fetch;
  const resolveCredentials = options.resolveCredentials ?? resolveAwsRuntimeCredentials;
  const sleepFn = options.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const ddbEndpoint = `https://dynamodb.${config.region}.amazonaws.com/`;

  async function ddbRequest<T>(
    targetAction: string,
    bodyObj: Record<string, unknown>,
  ): Promise<T> {
    const body = JSON.stringify(bodyObj);
    const credentials = await resolveCredentials(config.region);
    const signed = signAwsV4Request({
      method: "POST",
      url: ddbEndpoint,
      region: config.region,
      service: "dynamodb",
      headers: {
        "content-type": "application/x-amz-json-1.0",
        "x-amz-target": `DynamoDB_20120810.${targetAction}`,
      },
      body,
      credentials,
    });
    let response: Response;
    try {
      response = await fetchFn(signed.url, {
        method: "POST",
        headers: signed.headers,
        body,
        signal: AbortSignal.timeout(5_000),
      });
    } catch (error) {
      throw new DynamoAuthUnavailableError(
        `DynamoDB ${targetAction} request failed`,
        error,
      );
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let parsed: DynamoErrorPayload = {};
      try {
        parsed = JSON.parse(text) as DynamoErrorPayload;
      } catch {
        // Non-JSON error body
      }
      throw new DynamoAuthRequestError(
        targetAction,
        response.status,
        parsed.__type ?? "UnknownDynamoError",
        Array.isArray(parsed.CancellationReasons) ? parsed.CancellationReasons : [],
        parsed.message ?? parsed.Message ?? text,
      );
    }
    return (await response.json()) as T;
  }

  async function transactWriteWithConflictRetry(
    transactItems: Array<Record<string, unknown>>,
  ): Promise<"ok" | "transaction_conflict"> {
    for (let attempt = 0; attempt <= DEFAULT_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        await ddbRequest("TransactWriteItems", { TransactItems: transactItems });
        return "ok";
      } catch (error) {
        if (error instanceof DynamoAuthRequestError && error.isTransactionConflictOnly) {
          if (attempt < DEFAULT_RETRY_DELAYS_MS.length) {
            const base = DEFAULT_RETRY_DELAYS_MS[attempt]!;
            const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(base / 2)));
            await sleepFn(base + jitter);
            continue;
          }
          return "transaction_conflict";
        }
        throw error;
      }
    }
    return "transaction_conflict";
  }

  async function getItem(pk: string): Promise<DynamoItem | undefined> {
    const res = await ddbRequest<{ Item?: DynamoItem }>("GetItem", {
      TableName: config.tableName,
      Key: { pk: { S: pk } },
      ConsistentRead: true,
    });
    if (!res.Item) return undefined;
    if (isItemExpired(res.Item, Math.floor(Date.now() / 1000))) return undefined;
    return res.Item;
  }

  async function batchGetItems(pks: string[]): Promise<Map<string, DynamoItem>> {
    const unique = [...new Set(pks)];
    const out = new Map<string, DynamoItem>();
    if (unique.length === 0) return out;
    if (unique.length === 1) {
      const item = await getItem(unique[0]!);
      if (item) out.set(unique[0]!, item);
      return out;
    }

    let pending = unique.map((pk) => ({ pk: { S: pk } }));
    const nowSeconds = Math.floor(Date.now() / 1000);
    for (let attempt = 0; attempt <= DEFAULT_RETRY_DELAYS_MS.length && pending.length > 0; attempt += 1) {
      if (attempt > 0) {
        const base = DEFAULT_RETRY_DELAYS_MS[attempt - 1]!;
        const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(base / 2)));
        await sleepFn(base + jitter);
      }
      const res = await ddbRequest<{
        Responses?: Record<string, DynamoItem[]>;
        UnprocessedKeys?: Record<string, { Keys?: Array<{ pk: { S: string } }> }>;
      }>("BatchGetItem", {
        RequestItems: {
          [config.tableName]: {
            Keys: pending,
            ConsistentRead: true,
          },
        },
      });
      for (const item of res.Responses?.[config.tableName] ?? []) {
        const key = item.pk?.S;
        if (key && !isItemExpired(item, nowSeconds)) {
          out.set(key, item);
        }
      }
      pending = res.UnprocessedKeys?.[config.tableName]?.Keys ?? [];
    }
    if (pending.length > 0) {
      throw new DynamoAuthUnavailableError(
        `DynamoDB BatchGetItem left ${pending.length} unprocessed key(s) after retries`,
      );
    }
    return out;
  }

  async function putItem(item: DynamoItem): Promise<void> {
    await ddbRequest("PutItem", {
      TableName: config.tableName,
      Item: item,
    });
  }

  async function putItemIfAbsent(item: DynamoItem): Promise<boolean> {
    try {
      await ddbRequest("PutItem", {
        TableName: config.tableName,
        Item: item,
        ConditionExpression: "attribute_not_exists(pk)",
      });
      return true;
    } catch (error) {
      if (error instanceof DynamoAuthRequestError && error.isConditionalCheckFailed) {
        return false;
      }
      throw error;
    }
  }

  async function deleteItem(pk: string): Promise<void> {
    await ddbRequest("DeleteItem", {
      TableName: config.tableName,
      Key: { pk: { S: pk } },
    });
  }

  return {
    async isSeeded(): Promise<boolean> {
      if (cachedSeededTrue) return true;
      const item = await getItem(SEED_MARKER_PK);
      const marker = parseJsonPayload<CloudAuthSeedMarker>(item);
      if (marker && typeof marker.seededAtMs === "number") {
        cachedSeededTrue = true;
        return true;
      }
      return false;
    },

    async markSeeded(nowMs: number): Promise<void> {
      const marker: CloudAuthSeedMarker = { seededAtMs: Math.floor(nowMs) };
      await putItem({
        pk: { S: SEED_MARKER_PK },
        payload: { S: JSON.stringify(marker) },
      });
      cachedSeededTrue = true;
    },

    async getUserSnapshot(userId: string): Promise<CloudUserAuthSnapshot | null> {
      const item = await getItem(userPk(userId));
      return overlayUserSnapshot(item);
    },

    async putUserSnapshot(
      snapshot: CloudUserAuthSnapshot,
      putOptions?: {
        expectedRevision?: number | null;
        expectedRevokedBeforeMs?: number | null;
      },
    ): Promise<boolean> {
      const nextRevision = Math.max(0, Math.floor(snapshot.revision ?? 0));
      const stored: CloudUserAuthSnapshot = { ...snapshot, revision: nextRevision };
      const item: DynamoItem = {
        pk: { S: userPk(stored.userId) },
        payload: { S: JSON.stringify(stored) },
        revokedBeforeMs: { N: String(Math.floor(stored.revokedBeforeMs)) },
        snapshotVersion: { N: String(nextRevision) },
      };
      const expectedRev = putOptions?.expectedRevision;
      const expectedRevoked = putOptions?.expectedRevokedBeforeMs;
      if (expectedRev === undefined && expectedRevoked === undefined) {
        await putItem(item);
        return true;
      }
      try {
        if (expectedRev === null || (expectedRev === undefined && expectedRevoked === null)) {
          await ddbRequest("PutItem", {
            TableName: config.tableName,
            Item: item,
            ConditionExpression: "attribute_not_exists(pk)",
          });
          return true;
        }
        const clauses: string[] = ["attribute_exists(pk)"];
        const values: Record<string, DynamoAttributeValue> = {};
        if (expectedRev !== undefined && expectedRev !== null) {
          if (expectedRev === 0) {
            clauses.push("(attribute_not_exists(snapshotVersion) OR snapshotVersion = :expectedRev)");
          } else {
            clauses.push("snapshotVersion = :expectedRev");
          }
          values[":expectedRev"] = { N: String(Math.floor(expectedRev)) };
        }
        if (expectedRevoked !== undefined && expectedRevoked !== null) {
          clauses.push("(attribute_not_exists(revokedBeforeMs) OR revokedBeforeMs = :expectedRevoked)");
          values[":expectedRevoked"] = { N: String(Math.floor(expectedRevoked)) };
        }
        await ddbRequest("PutItem", {
          TableName: config.tableName,
          Item: item,
          ConditionExpression: clauses.join(" AND "),
          ExpressionAttributeValues: values,
        });
        return true;
      } catch (error) {
        if (error instanceof DynamoAuthRequestError && error.isConditionalCheckFailed) {
          return false;
        }
        throw error;
      }
    },

    async getMcpClient(clientId: string): Promise<CloudMcpOAuthClient | null> {
      const item = await getItem(mcpClientPk(clientId));
      return parseJsonPayload<CloudMcpOAuthClient>(item);
    },

    async putMcpClient(client: CloudMcpOAuthClient): Promise<void> {
      await putItem({
        pk: { S: mcpClientPk(client.clientId) },
        payload: { S: JSON.stringify(client) },
      });
    },

    async putMcpClientIfAbsent(client: CloudMcpOAuthClient): Promise<boolean> {
      return putItemIfAbsent({
        pk: { S: mcpClientPk(client.clientId) },
        payload: { S: JSON.stringify(client) },
      });
    },

    async getMcpAuthorizationCode(
      codeHash: string,
    ): Promise<CloudMcpOAuthAuthorizationCode | null> {
      const item = await getItem(mcpCodePk(codeHash));
      return overlayMcpCode(item);
    },

    async putMcpAuthorizationCode(
      code: CloudMcpOAuthAuthorizationCode,
      ttlEpochSeconds: number,
    ): Promise<void> {
      const item: DynamoItem = {
        pk: { S: mcpCodePk(code.codeHash) },
        payload: { S: JSON.stringify(code) },
        ttl: { N: String(Math.floor(ttlEpochSeconds)) },
      };
      if (code.usedAt) item.usedAt = { S: code.usedAt };
      await putItem(item);
    },

    async putMcpAuthorizationCodeIfAbsent(
      code: CloudMcpOAuthAuthorizationCode,
      ttlEpochSeconds: number,
    ): Promise<boolean> {
      const item: DynamoItem = {
        pk: { S: mcpCodePk(code.codeHash) },
        payload: { S: JSON.stringify(code) },
        ttl: { N: String(Math.floor(ttlEpochSeconds)) },
      };
      if (code.usedAt) item.usedAt = { S: code.usedAt };
      return putItemIfAbsent(item);
    },

    async consumeMcpAuthorizationCodeAndIssueTokens(params): Promise<boolean> {
      const transactItems: Array<Record<string, unknown>> = [
        {
          Update: {
            TableName: config.tableName,
            Key: { pk: { S: mcpCodePk(params.codeHash) } },
            UpdateExpression: "SET usedAt = :usedAt",
            ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(usedAt)",
            ExpressionAttributeValues: { ":usedAt": { S: params.usedAtIso } },
          },
        },
        {
          Put: {
            TableName: config.tableName,
            Item: buildMcpAccessTokenItem(params.accessToken, params.accessTtlEpochSeconds),
            ConditionExpression: "attribute_not_exists(pk)",
          },
        },
      ];
      if (params.refreshToken && params.refreshTtlEpochSeconds !== undefined) {
        transactItems.push({
          Put: {
            TableName: config.tableName,
            Item: buildMcpRefreshTokenItem(params.refreshToken, params.refreshTtlEpochSeconds),
            ConditionExpression: "attribute_not_exists(pk)",
          },
        });
      }
      if (params.family && params.familyTtlEpochSeconds !== undefined) {
        transactItems.push({
          Put: {
            TableName: config.tableName,
            Item: buildFamilyItem(
              mcpFamPk(params.family.familyId),
              params.family,
              params.familyTtlEpochSeconds,
            ),
            ConditionExpression: "attribute_not_exists(pk)",
          },
        });
      }
      try {
        const outcome = await transactWriteWithConflictRetry(transactItems);
        if (outcome === "transaction_conflict") {
          throw new DynamoAuthUnavailableError("DynamoDB transaction conflict during MCP code exchange");
        }
        return true;
      } catch (error) {
        if (error instanceof DynamoAuthRequestError && error.isTransactionCanceled) {
          if (error.cancellationReasons[0]?.Code === "ConditionalCheckFailed") {
            return false;
          }
        }
        throw error;
      }
    },

    async getMcpAccessTokenBundle(params) {
      const tokenItem = await getItem(mcpAtPk(params.tokenHash));
      const token = overlayMcpAccessToken(tokenItem);
      if (!token) {
        return { token: null, family: null, user: null, client: null };
      }
      const keys = [userPk(token.userId)];
      if (token.refreshTokenFamilyId) keys.push(mcpFamPk(token.refreshTokenFamilyId));
      if (params.includeClient) keys.push(mcpClientPk(token.clientId));
      const related = await batchGetItems(keys);
      return {
        token,
        family: token.refreshTokenFamilyId
          ? overlayFamily(related.get(mcpFamPk(token.refreshTokenFamilyId)))
          : null,
        user: overlayUserSnapshot(related.get(userPk(token.userId))),
        client: params.includeClient
          ? parseJsonPayload<CloudMcpOAuthClient>(related.get(mcpClientPk(token.clientId)))
          : null,
      };
    },

    async putMcpAccessToken(token, ttlEpochSeconds): Promise<void> {
      await putItem(buildMcpAccessTokenItem(token, ttlEpochSeconds));
    },

    async putMcpAccessTokenIfAbsent(token, ttlEpochSeconds): Promise<boolean> {
      return putItemIfAbsent(buildMcpAccessTokenItem(token, ttlEpochSeconds));
    },

    async putMcpFamily(family, ttlEpochSeconds): Promise<void> {
      await putItem(buildFamilyItem(mcpFamPk(family.familyId), family, ttlEpochSeconds));
    },

    async putFamilyMonotonic(kind, family, ttlEpochSeconds): Promise<{ revokedAt: string | null }> {
      const pk = kind === "mcp" ? mcpFamPk(family.familyId) : webFamPk(family.familyId);
      const nextTtl = Math.floor(ttlEpochSeconds);
      const inserted = await putItemIfAbsent(buildFamilyItem(pk, family, nextTtl));
      if (inserted) return { revokedAt: family.revokedAt ?? null };
      // Family already exists in DynamoDB: never clear an existing revokedAt or shrink TTL.
      // Propagate PostgreSQL revocation forward monotonically AND conditionally extend TTL
      // when a newer rotation/import requires a longer expiration (RUN-19).
      let effectiveRevokedAt: string | null = null;
      if (family.revokedAt) {
        const res = await ddbRequest<{ Attributes?: DynamoItem }>("UpdateItem", {
          TableName: config.tableName,
          Key: { pk: { S: pk } },
          UpdateExpression: "SET revokedAt = if_not_exists(revokedAt, :revokedAt)",
          ExpressionAttributeValues: { ":revokedAt": { S: family.revokedAt } },
          ReturnValues: "ALL_NEW",
        });
        effectiveRevokedAt = overlayFamily(res.Attributes)?.revokedAt ?? family.revokedAt;
      }
      try {
        const ttlRes = await ddbRequest<{ Attributes?: DynamoItem }>("UpdateItem", {
          TableName: config.tableName,
          Key: { pk: { S: pk } },
          UpdateExpression: "SET #ttl = :ttl",
          ConditionExpression: "attribute_exists(pk) AND (attribute_not_exists(#ttl) OR #ttl < :ttl)",
          ExpressionAttributeNames: { "#ttl": "ttl" },
          ExpressionAttributeValues: { ":ttl": { N: String(nextTtl) } },
          ReturnValues: "ALL_NEW",
        });
        if (!family.revokedAt) {
          effectiveRevokedAt = overlayFamily(ttlRes.Attributes)?.revokedAt ?? null;
        }
        return { revokedAt: effectiveRevokedAt };
      } catch (error) {
        if (!(error instanceof DynamoAuthRequestError && error.isConditionalCheckFailed)) {
          throw error;
        }
      }
      if (!family.revokedAt) {
        const existingItem = await getItem(pk);
        if (!existingItem) {
          await putItemIfAbsent(buildFamilyItem(pk, family, nextTtl));
          const refreshed = overlayFamily(await getItem(pk));
          return { revokedAt: refreshed?.revokedAt ?? null };
        }
        effectiveRevokedAt = overlayFamily(existingItem)?.revokedAt ?? null;
      }
      return { revokedAt: effectiveRevokedAt };
    },

    async revokeMcpAccessToken(tokenHash, revokedAtIso): Promise<void> {
      try {
        await ddbRequest("UpdateItem", {
          TableName: config.tableName,
          Key: { pk: { S: mcpAtPk(tokenHash) } },
          UpdateExpression: "SET revokedAt = :revokedAt",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":revokedAt": { S: revokedAtIso } },
        });
      } catch (error) {
        if (error instanceof DynamoAuthRequestError && error.isConditionalCheckFailed) {
          return;
        }
        throw error;
      }
    },

    async revokeMcpAccessTokenOrInsert(token, ttlEpochSeconds): Promise<void> {
      const revokedIso = token.revokedAt ?? new Date().toISOString();
      const inserted = await putItemIfAbsent(
        buildMcpAccessTokenItem({ ...token, revokedAt: revokedIso }, ttlEpochSeconds),
      );
      if (!inserted) {
        await this.revokeMcpAccessToken(token.tokenHash, revokedIso);
      }
    },

    async getMcpRefreshTokenBundle(tokenHash) {
      const tokenItem = await getItem(mcpRtPk(tokenHash));
      const token = overlayMcpRefreshToken(tokenItem);
      if (!token) {
        return { token: null, family: null, user: null };
      }
      const related = await batchGetItems([
        mcpFamPk(token.tokenFamilyId),
        userPk(token.userId),
      ]);
      return {
        token,
        family: overlayFamily(related.get(mcpFamPk(token.tokenFamilyId))),
        user: overlayUserSnapshot(related.get(userPk(token.userId))),
      };
    },

    async putMcpRefreshToken(token, ttlEpochSeconds, family): Promise<void> {
      if (!family) {
        await putItem(buildMcpRefreshTokenItem(token, ttlEpochSeconds));
        return;
      }
      const outcome = await transactWriteWithConflictRetry([
        {
          Put: {
            TableName: config.tableName,
            Item: buildMcpRefreshTokenItem(token, ttlEpochSeconds),
          },
        },
        {
          Put: {
            TableName: config.tableName,
            Item: buildFamilyItem(
              mcpFamPk(family.state.familyId),
              family.state,
              family.ttlEpochSeconds,
            ),
          },
        },
      ]);
      if (outcome === "transaction_conflict") {
        throw new DynamoAuthUnavailableError("DynamoDB transaction conflict writing MCP refresh token");
      }
    },

    async putMcpRefreshTokenIfAbsent(token, ttlEpochSeconds): Promise<boolean> {
      return putItemIfAbsent(buildMcpRefreshTokenItem(token, ttlEpochSeconds));
    },

    async rotateMcpRefreshToken(params): Promise<CloudAuthRotationResult> {
      const transactItems: Array<Record<string, unknown>> = [
        {
          Update: {
            TableName: config.tableName,
            Key: { pk: { S: mcpFamPk(params.tokenFamilyId) } },
            UpdateExpression: "SET #ttl = :famTtl",
            ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(revokedAt)",
            ExpressionAttributeNames: { "#ttl": "ttl" },
            ExpressionAttributeValues: {
              ":famTtl": { N: String(Math.floor(params.familyTtlEpochSeconds)) },
            },
          },
        },
        {
          Update: {
            TableName: config.tableName,
            Key: { pk: { S: mcpRtPk(params.oldTokenHash) } },
            UpdateExpression: "SET replacedAt = :now",
            ConditionExpression:
              "attribute_exists(pk) AND attribute_not_exists(replacedAt) AND attribute_not_exists(revokedAt)",
            ExpressionAttributeValues: { ":now": { S: params.nowIso } },
          },
        },
        {
          Put: {
            TableName: config.tableName,
            Item: buildMcpRefreshTokenItem(
              params.newRefreshToken,
              params.newRefreshTtlEpochSeconds,
            ),
            ConditionExpression: "attribute_not_exists(pk)",
          },
        },
        {
          Put: {
            TableName: config.tableName,
            Item: buildMcpAccessTokenItem(
              params.newAccessToken,
              params.newAccessTtlEpochSeconds,
            ),
            ConditionExpression: "attribute_not_exists(pk)",
          },
        },
      ];
      try {
        const outcome = await transactWriteWithConflictRetry(transactItems);
        if (outcome === "transaction_conflict") {
          const reread = await this.getMcpRefreshTokenBundle(params.oldTokenHash);
          if (!reread.token || !reread.family || reread.family.revokedAt || reread.token.revokedAt) {
            return { ok: false, reason: "family_revoked" };
          }
          if (reread.token.replacedAt) {
            return { ok: false, reason: "conflict" };
          }
          throw new DynamoAuthUnavailableError(
            "DynamoDB transaction conflict persisted while rotating MCP refresh token",
          );
        }
        return { ok: true };
      } catch (error) {
        if (error instanceof DynamoAuthRequestError && error.isTransactionCanceled) {
          if (error.cancellationReasons[0]?.Code === "ConditionalCheckFailed") {
            return { ok: false, reason: "family_revoked" };
          }
          if (error.cancellationReasons[1]?.Code === "ConditionalCheckFailed") {
            return { ok: false, reason: "conflict" };
          }
        }
        throw error;
      }
    },

    async revokeMcpFamily(
      familyId,
      userId,
      revokedAtIso,
      ttlEpochSeconds,
      reusedTokenHash,
    ): Promise<void> {
      const famState: CloudTokenFamilyState = {
        familyId,
        userId,
        revokedAt: revokedAtIso,
        createdAtMs: Date.now(),
      };
      await putItem(buildFamilyItem(mcpFamPk(familyId), famState, ttlEpochSeconds));
      if (reusedTokenHash) {
        try {
          await ddbRequest("UpdateItem", {
            TableName: config.tableName,
            Key: { pk: { S: mcpRtPk(reusedTokenHash) } },
            UpdateExpression: "SET reusedAt = :now, revokedAt = :now",
            ConditionExpression: "attribute_exists(pk)",
            ExpressionAttributeValues: { ":now": { S: revokedAtIso } },
          });
        } catch (error) {
          if (!(error instanceof DynamoAuthRequestError && error.isConditionalCheckFailed)) {
            throw error;
          }
        }
      }
    },

    async getOwnerLearningPendingOfferVersion(userId: string): Promise<string | null> {
      const item = await getItem(mcpOlPendingPk(userId));
      return item?.markerVersion?.S ?? null;
    },

    async setOwnerLearningPendingOffer(
      userId: string,
      version: string,
      nowMs: number,
      ttlEpochSeconds: number,
    ): Promise<void> {
      await putItem({
        pk: { S: mcpOlPendingPk(userId) },
        markerVersion: { S: version },
        payload: { S: JSON.stringify({ userId, version, setAtMs: Math.floor(nowMs) }) },
        ttl: { N: String(Math.floor(ttlEpochSeconds)) },
      });
    },

    async clearOwnerLearningPendingOfferIfVersion(
      userId: string,
      expectedVersion: string,
    ): Promise<void> {
      try {
        await ddbRequest("DeleteItem", {
          TableName: config.tableName,
          Key: { pk: { S: mcpOlPendingPk(userId) } },
          ConditionExpression: "markerVersion = :expectedVersion",
          ExpressionAttributeValues: { ":expectedVersion": { S: expectedVersion } },
        });
      } catch (error) {
        if (error instanceof DynamoAuthRequestError && error.isConditionalCheckFailed) {
          return;
        }
        throw error;
      }
    },

    async getOwnerLearningActiveMcp(
      userId: string,
    ): Promise<CloudOwnerLearningActiveMcpMarker | null> {
      const item = await getItem(mcpOlActivePk(userId));
      const version = item?.markerVersion?.S;
      return normalizeOwnerLearningActiveMcpMarker(parseJsonPayload<unknown>(item), version);
    },

    async setOwnerLearningActiveMcp(marker, ttlEpochSeconds, putOptions): Promise<boolean> {
      const stored: CloudOwnerLearningActiveMcpMarker = {
        userId: marker.userId,
        version: marker.version,
        grants: marker.grants,
      };
      const item: DynamoItem = {
        pk: { S: mcpOlActivePk(stored.userId) },
        payload: { S: JSON.stringify(stored) },
        markerVersion: { S: stored.version },
        ttl: { N: String(Math.floor(ttlEpochSeconds)) },
      };
      const expected = putOptions?.expectedVersion;
      if (expected === undefined) {
        await putItem(item);
        return true;
      }
      try {
        if (expected === null) {
          await ddbRequest("PutItem", {
            TableName: config.tableName,
            Item: item,
            ConditionExpression: "attribute_not_exists(pk) OR #ttl <= :nowSeconds",
            ExpressionAttributeNames: { "#ttl": "ttl" },
            ExpressionAttributeValues: {
              ":nowSeconds": { N: String(Math.floor(Date.now() / 1000)) },
            },
          });
        } else if (expected === "") {
          await ddbRequest("PutItem", {
            TableName: config.tableName,
            Item: item,
            ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(markerVersion)",
          });
        } else {
          await ddbRequest("PutItem", {
            TableName: config.tableName,
            Item: item,
            ConditionExpression: "attribute_exists(pk) AND markerVersion = :expectedVersion",
            ExpressionAttributeValues: {
              ":expectedVersion": { S: expected },
            },
          });
        }
        return true;
      } catch (error) {
        if (error instanceof DynamoAuthRequestError && error.isConditionalCheckFailed) {
          return false;
        }
        throw error;
      }
    },

    async clearOwnerLearningActiveMcpIfVersion(
      userId: string,
      expectedVersion: string,
    ): Promise<boolean> {
      try {
        await ddbRequest("DeleteItem", {
          TableName: config.tableName,
          Key: { pk: { S: mcpOlActivePk(userId) } },
          ConditionExpression: expectedVersion === ""
            ? "attribute_not_exists(markerVersion)"
            : "markerVersion = :expectedVersion",
          ...(expectedVersion === ""
            ? {}
            : {
              ExpressionAttributeValues: {
                ":expectedVersion": { S: expectedVersion },
              },
            }),
        });
        return true;
      } catch (error) {
        if (error instanceof DynamoAuthRequestError && error.isConditionalCheckFailed) {
          return false;
        }
        throw error;
      }
    },

    async clearOwnerLearningActiveMcp(userId: string): Promise<void> {
      await deleteItem(mcpOlActivePk(userId));
    },

    async putWebRefreshToken(token, ttlEpochSeconds, family): Promise<void> {
      const outcome = await transactWriteWithConflictRetry([
        {
          Put: {
            TableName: config.tableName,
            Item: buildWebRefreshTokenItem(token, ttlEpochSeconds),
          },
        },
        {
          Put: {
            TableName: config.tableName,
            Item: buildFamilyItem(
              webFamPk(family.state.familyId),
              family.state,
              family.ttlEpochSeconds,
            ),
          },
        },
      ]);
      if (outcome === "transaction_conflict") {
        throw new DynamoAuthUnavailableError("DynamoDB transaction conflict writing web refresh token");
      }
    },

    async putWebRefreshTokenIfAbsent(token, ttlEpochSeconds): Promise<boolean> {
      return putItemIfAbsent(buildWebRefreshTokenItem(token, ttlEpochSeconds));
    },

    async getWebRefreshTokenBundle(tokenHash) {
      const tokenItem = await getItem(webRtPk(tokenHash));
      const token = overlayWebRefreshToken(tokenItem);
      if (!token) {
        return { token: null, family: null, user: null };
      }
      const related = await batchGetItems([
        webFamPk(token.tokenFamilyId),
        userPk(token.userId),
      ]);
      return {
        token,
        family: overlayFamily(related.get(webFamPk(token.tokenFamilyId))),
        user: overlayUserSnapshot(related.get(userPk(token.userId))),
      };
    },

    async rotateWebRefreshToken(params): Promise<CloudAuthRotationResult> {
      const transactItems: Array<Record<string, unknown>> = [
        {
          Update: {
            TableName: config.tableName,
            Key: { pk: { S: webFamPk(params.tokenFamilyId) } },
            UpdateExpression: "SET #ttl = :famTtl",
            ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(revokedAt)",
            ExpressionAttributeNames: { "#ttl": "ttl" },
            ExpressionAttributeValues: {
              ":famTtl": { N: String(Math.floor(params.familyTtlEpochSeconds)) },
            },
          },
        },
        {
          Update: {
            TableName: config.tableName,
            Key: { pk: { S: webRtPk(params.oldTokenHash) } },
            UpdateExpression: "SET replacedAtMs = :nowMs",
            ConditionExpression:
              "attribute_exists(pk) AND attribute_not_exists(replacedAtMs) AND attribute_not_exists(revokedAtMs)",
            ExpressionAttributeValues: {
              ":nowMs": { N: String(Math.floor(params.replacedAtMs)) },
            },
          },
        },
        {
          Put: {
            TableName: config.tableName,
            Item: buildWebRefreshTokenItem(params.newToken, params.newTtlEpochSeconds),
            ConditionExpression: "attribute_not_exists(pk)",
          },
        },
      ];
      try {
        const outcome = await transactWriteWithConflictRetry(transactItems);
        if (outcome === "transaction_conflict") {
          const reread = await this.getWebRefreshTokenBundle(params.oldTokenHash);
          if (!reread.token || !reread.family || reread.family.revokedAt || reread.token.revokedAtMs !== null) {
            return { ok: false, reason: "family_revoked" };
          }
          if (reread.token.replacedAtMs !== null) {
            return { ok: false, reason: "conflict" };
          }
          throw new DynamoAuthUnavailableError(
            "DynamoDB transaction conflict persisted while rotating web refresh token",
          );
        }
        return { ok: true };
      } catch (error) {
        if (error instanceof DynamoAuthRequestError && error.isTransactionCanceled) {
          if (error.cancellationReasons[0]?.Code === "ConditionalCheckFailed") {
            return { ok: false, reason: "family_revoked" };
          }
          if (error.cancellationReasons[1]?.Code === "ConditionalCheckFailed") {
            return { ok: false, reason: "conflict" };
          }
        }
        throw error;
      }
    },

    async revokeWebFamily(
      familyId,
      userId,
      revokedAtIso,
      ttlEpochSeconds,
      reusedTokenHash,
    ): Promise<void> {
      const famState: CloudTokenFamilyState = {
        familyId,
        userId,
        revokedAt: revokedAtIso,
        createdAtMs: Date.now(),
      };
      await putItem(buildFamilyItem(webFamPk(familyId), famState, ttlEpochSeconds));
      if (reusedTokenHash) {
        const nowMs = Date.parse(revokedAtIso) || Date.now();
        try {
          await ddbRequest("UpdateItem", {
            TableName: config.tableName,
            Key: { pk: { S: webRtPk(reusedTokenHash) } },
            UpdateExpression: "SET reusedAtMs = :nowMs, revokedAtMs = :nowMs",
            ConditionExpression: "attribute_exists(pk)",
            ExpressionAttributeValues: { ":nowMs": { N: String(Math.floor(nowMs)) } },
          });
        } catch (error) {
          if (!(error instanceof DynamoAuthRequestError && error.isConditionalCheckFailed)) {
            throw error;
          }
        }
      }
    },

    async getShellState<T = unknown>(pk: CloudShellStateKey): Promise<CloudShellStateRecord<T> | null> {
      const item = await getItem(pk);
      return overlayShellState<T>(item);
    },

    async batchGetShellStates(
      pks: readonly CloudShellStateKey[],
    ): Promise<Map<CloudShellStateKey, CloudShellStateRecord<unknown>>> {
      const rawMap = await batchGetItems([...pks]);
      const out = new Map<CloudShellStateKey, CloudShellStateRecord<unknown>>();
      for (const [key, item] of rawMap.entries()) {
        const parsed = overlayShellState<unknown>(item);
        if (parsed) out.set(key as CloudShellStateKey, parsed);
      }
      return out;
    },

    async markShellStateDirty(
      pk: CloudShellStateKey,
      nowMs: number,
      markOptions?: { ttlEpochSeconds?: number },
    ): Promise<number> {
      const ttl = markOptions?.ttlEpochSeconds;
      const setClauses = ["dirty = :dirty", "updatedAtMs = :nowMs"];
      const values: Record<string, DynamoAttributeValue> = {
        ":one": { N: "1" },
        ":dirty": { BOOL: true },
        ":nowMs": { N: String(Math.floor(nowMs)) },
      };
      const names: Record<string, string> = {};
      if (ttl !== undefined) {
        setClauses.push("#ttl = :ttl");
        names["#ttl"] = "ttl";
        values[":ttl"] = { N: String(Math.floor(ttl)) };
      }
      const res = await ddbRequest<{ Attributes?: DynamoItem }>("UpdateItem", {
        TableName: config.tableName,
        Key: { pk: { S: pk } },
        UpdateExpression: `ADD generation :one SET ${setClauses.join(", ")}`,
        ...(Object.keys(names).length > 0 ? { ExpressionAttributeNames: names } : {}),
        ExpressionAttributeValues: values,
        ReturnValues: "ALL_NEW",
      });
      const gen = Number(res.Attributes?.generation?.N ?? 1);
      return Number.isFinite(gen) ? gen : 1;
    },

    async commitShellStateIfGeneration<T = unknown>(
      pk: CloudShellStateKey,
      expectedGeneration: number | null,
      payload: T | null,
      nowMs: number,
      commitOptions?: { ttlEpochSeconds?: number },
    ): Promise<boolean> {
      const serialized = payload === null ? null : JSON.stringify(payload);
      const oversized = serialized !== null
        && Buffer.byteLength(serialized, "utf8") > MAX_SHELL_STATE_PAYLOAD_BYTES;
      const storedPayload = oversized ? null : serialized;
      const ttl = commitOptions?.ttlEpochSeconds;

      try {
        if (expectedGeneration === null) {
          const item: DynamoItem = {
            pk: { S: pk },
            generation: { N: "1" },
            dirty: { BOOL: false },
            oversized: { BOOL: oversized },
            updatedAtMs: { N: String(Math.floor(nowMs)) },
          };
          if (storedPayload !== null) item.payload = { S: storedPayload };
          if (ttl !== undefined) item.ttl = { N: String(Math.floor(ttl)) };
          await ddbRequest("PutItem", {
            TableName: config.tableName,
            Item: item,
            ConditionExpression:
              "attribute_not_exists(pk) OR (attribute_exists(#ttl) AND #ttl <= :nowSeconds)",
            ExpressionAttributeNames: { "#ttl": "ttl" },
            ExpressionAttributeValues: {
              ":nowSeconds": { N: String(Math.floor(nowMs / 1000)) },
            },
          });
          return true;
        }

        const setClauses = [
          "dirty = :dirty",
          "oversized = :oversized",
          "updatedAtMs = :nowMs",
        ];
        const values: Record<string, DynamoAttributeValue> = {
          ":expectedGen": { N: String(Math.floor(expectedGeneration)) },
          ":dirty": { BOOL: false },
          ":oversized": { BOOL: oversized },
          ":nowMs": { N: String(Math.floor(nowMs)) },
        };
        const names: Record<string, string> = {};
        if (storedPayload !== null) {
          setClauses.push("payload = :payload");
          values[":payload"] = { S: storedPayload };
        }
        if (ttl !== undefined) {
          setClauses.push("#ttl = :ttl");
          names["#ttl"] = "ttl";
          values[":ttl"] = { N: String(Math.floor(ttl)) };
        }
        const removeClause = storedPayload === null ? " REMOVE payload" : "";
        await ddbRequest("UpdateItem", {
          TableName: config.tableName,
          Key: { pk: { S: pk } },
          UpdateExpression: `SET ${setClauses.join(", ")}${removeClause}`,
          ConditionExpression: "attribute_exists(pk) AND generation = :expectedGen",
          ...(Object.keys(names).length > 0 ? { ExpressionAttributeNames: names } : {}),
          ExpressionAttributeValues: values,
        });
        return true;
      } catch (error) {
        if (error instanceof DynamoAuthRequestError && error.isConditionalCheckFailed) {
          return false;
        }
        throw error;
      }
    },
  };
}

/**
 * Deterministic in-memory transport implementing the exact atomic conditional
 * semantics of `HouseAuthState-{env}` for provider-free unit & route tests.
 */
export function createInMemoryCloudAuthStateTransport(
  options: { nowMs?: () => number } = {},
): CloudAuthStateTransport & {
  items: Map<string, { value: unknown; ttlEpochSeconds?: number }>;
} {
  const nowMs = options.nowMs ?? (() => Date.now());
  const items = new Map<string, { value: unknown; ttlEpochSeconds?: number }>();

  function getLive<T>(pk: string): T | null {
    const entry = items.get(pk);
    if (!entry) return null;
    if (
      entry.ttlEpochSeconds !== undefined
      && entry.ttlEpochSeconds <= Math.floor(nowMs() / 1000)
    ) {
      items.delete(pk);
      return null;
    }
    return structuredClone(entry.value) as T;
  }

  function setLive(pk: string, value: unknown, ttlEpochSeconds?: number): void {
    items.set(pk, { value: structuredClone(value), ttlEpochSeconds });
  }

  function setLiveIfAbsent(pk: string, value: unknown, ttlEpochSeconds?: number): boolean {
    if (getLive(pk) !== null) return false;
    setLive(pk, value, ttlEpochSeconds);
    return true;
  }

  return {
    items,

    async isSeeded() {
      return getLive<CloudAuthSeedMarker>(SEED_MARKER_PK) !== null;
    },

    async markSeeded(tsMs) {
      setLive(SEED_MARKER_PK, { seededAtMs: Math.floor(tsMs) });
    },

    async getUserSnapshot(userId) {
      return getLive<CloudUserAuthSnapshot>(userPk(userId));
    },

    async putUserSnapshot(snapshot, putOptions) {
      const existing = getLive<CloudUserAuthSnapshot>(userPk(snapshot.userId));
      const expectedRev = putOptions?.expectedRevision;
      const expectedRevoked = putOptions?.expectedRevokedBeforeMs;
      if (expectedRev !== undefined || expectedRevoked !== undefined) {
        if (expectedRev === null || (expectedRev === undefined && expectedRevoked === null)) {
          if (existing !== null) return false;
        } else {
          if (existing === null) return false;
          if (expectedRev !== undefined && (existing.revision ?? 0) !== expectedRev) {
            return false;
          }
          if (expectedRevoked !== undefined && existing.revokedBeforeMs !== expectedRevoked) {
            return false;
          }
        }
      }
      setLive(userPk(snapshot.userId), {
        ...snapshot,
        revision: Math.max(0, Math.floor(snapshot.revision ?? 0)),
      });
      return true;
    },

    async getMcpClient(clientId) {
      return getLive<CloudMcpOAuthClient>(mcpClientPk(clientId));
    },

    async putMcpClient(client) {
      setLive(mcpClientPk(client.clientId), client);
    },

    async putMcpClientIfAbsent(client) {
      return setLiveIfAbsent(mcpClientPk(client.clientId), client);
    },

    async getMcpAuthorizationCode(codeHash) {
      return getLive<CloudMcpOAuthAuthorizationCode>(mcpCodePk(codeHash));
    },

    async putMcpAuthorizationCode(code, ttlEpochSeconds) {
      setLive(mcpCodePk(code.codeHash), code, ttlEpochSeconds);
    },

    async putMcpAuthorizationCodeIfAbsent(code, ttlEpochSeconds) {
      return setLiveIfAbsent(mcpCodePk(code.codeHash), code, ttlEpochSeconds);
    },

    async consumeMcpAuthorizationCodeAndIssueTokens(params) {
      const code = getLive<CloudMcpOAuthAuthorizationCode>(mcpCodePk(params.codeHash));
      if (!code || code.usedAt !== null) return false;
      const existingEntry = items.get(mcpCodePk(params.codeHash));
      setLive(
        mcpCodePk(params.codeHash),
        { ...code, usedAt: params.usedAtIso },
        existingEntry?.ttlEpochSeconds,
      );
      setLive(
        mcpAtPk(params.accessToken.tokenHash),
        params.accessToken,
        params.accessTtlEpochSeconds,
      );
      if (params.refreshToken && params.refreshTtlEpochSeconds !== undefined) {
        setLive(
          mcpRtPk(params.refreshToken.tokenHash),
          params.refreshToken,
          params.refreshTtlEpochSeconds,
        );
      }
      if (params.family && params.familyTtlEpochSeconds !== undefined) {
        setLive(
          mcpFamPk(params.family.familyId),
          params.family,
          params.familyTtlEpochSeconds,
        );
      }
      return true;
    },

    async getMcpAccessTokenBundle(params) {
      const token = getLive<CloudMcpOAuthAccessToken>(mcpAtPk(params.tokenHash));
      if (!token) return { token: null, family: null, user: null, client: null };
      return {
        token,
        family: token.refreshTokenFamilyId
          ? getLive<CloudTokenFamilyState>(mcpFamPk(token.refreshTokenFamilyId))
          : null,
        user: getLive<CloudUserAuthSnapshot>(userPk(token.userId)),
        client: params.includeClient
          ? getLive<CloudMcpOAuthClient>(mcpClientPk(token.clientId))
          : null,
      };
    },

    async putMcpAccessToken(token, ttlEpochSeconds) {
      setLive(mcpAtPk(token.tokenHash), token, ttlEpochSeconds);
    },

    async putMcpAccessTokenIfAbsent(token, ttlEpochSeconds) {
      return setLiveIfAbsent(mcpAtPk(token.tokenHash), token, ttlEpochSeconds);
    },

    async putMcpFamily(family, ttlEpochSeconds) {
      setLive(mcpFamPk(family.familyId), family, ttlEpochSeconds);
    },

    async putFamilyMonotonic(kind, family, ttlEpochSeconds) {
      const pk = kind === "mcp" ? mcpFamPk(family.familyId) : webFamPk(family.familyId);
      const existing = getLive<CloudTokenFamilyState>(pk);
      if (!existing) {
        setLive(pk, family, ttlEpochSeconds);
        return { revokedAt: family.revokedAt ?? null };
      }
      const entry = items.get(pk);
      const mergedTtl = Math.max(entry?.ttlEpochSeconds ?? 0, ttlEpochSeconds);
      const mergedRevokedAt = existing.revokedAt ?? family.revokedAt ?? null;
      setLive(
        pk,
        { ...existing, revokedAt: mergedRevokedAt },
        mergedTtl,
      );
      return { revokedAt: mergedRevokedAt };
    },

    async revokeMcpAccessToken(tokenHash, revokedAtIso) {
      const token = getLive<CloudMcpOAuthAccessToken>(mcpAtPk(tokenHash));
      if (!token) return;
      const entry = items.get(mcpAtPk(tokenHash));
      setLive(
        mcpAtPk(tokenHash),
        { ...token, revokedAt: revokedAtIso },
        entry?.ttlEpochSeconds,
      );
    },

    async revokeMcpAccessTokenOrInsert(token, ttlEpochSeconds) {
      const revokedIso = token.revokedAt ?? new Date().toISOString();
      const inserted = setLiveIfAbsent(
        mcpAtPk(token.tokenHash),
        { ...token, revokedAt: revokedIso },
        ttlEpochSeconds,
      );
      if (!inserted) {
        await this.revokeMcpAccessToken(token.tokenHash, revokedIso);
      }
    },

    async getMcpRefreshTokenBundle(tokenHash) {
      const token = getLive<CloudMcpOAuthRefreshToken>(mcpRtPk(tokenHash));
      if (!token) return { token: null, family: null, user: null };
      return {
        token,
        family: getLive<CloudTokenFamilyState>(mcpFamPk(token.tokenFamilyId)),
        user: getLive<CloudUserAuthSnapshot>(userPk(token.userId)),
      };
    },

    async putMcpRefreshToken(token, ttlEpochSeconds, family) {
      setLive(mcpRtPk(token.tokenHash), token, ttlEpochSeconds);
      if (family) {
        setLive(mcpFamPk(family.state.familyId), family.state, family.ttlEpochSeconds);
      }
    },

    async putMcpRefreshTokenIfAbsent(token, ttlEpochSeconds) {
      return setLiveIfAbsent(mcpRtPk(token.tokenHash), token, ttlEpochSeconds);
    },

    async rotateMcpRefreshToken(params) {
      const family = getLive<CloudTokenFamilyState>(mcpFamPk(params.tokenFamilyId));
      if (!family || family.revokedAt !== null) {
        return { ok: false, reason: "family_revoked" };
      }
      const old = getLive<CloudMcpOAuthRefreshToken>(mcpRtPk(params.oldTokenHash));
      if (!old || old.replacedAt !== null || old.revokedAt !== null) {
        return { ok: false, reason: "conflict" };
      }
      const oldEntry = items.get(mcpRtPk(params.oldTokenHash));
      setLive(
        mcpRtPk(params.oldTokenHash),
        { ...old, replacedAt: params.nowIso },
        oldEntry?.ttlEpochSeconds,
      );
      setLive(mcpFamPk(params.tokenFamilyId), family, params.familyTtlEpochSeconds);
      setLive(
        mcpRtPk(params.newRefreshToken.tokenHash),
        params.newRefreshToken,
        params.newRefreshTtlEpochSeconds,
      );
      setLive(
        mcpAtPk(params.newAccessToken.tokenHash),
        params.newAccessToken,
        params.newAccessTtlEpochSeconds,
      );
      return { ok: true };
    },

    async revokeMcpFamily(familyId, userId, revokedAtIso, ttlEpochSeconds, reusedTokenHash) {
      const existing = getLive<CloudTokenFamilyState>(mcpFamPk(familyId));
      setLive(
        mcpFamPk(familyId),
        {
          familyId,
          userId: existing?.userId ?? userId,
          revokedAt: revokedAtIso,
          createdAtMs: existing?.createdAtMs ?? nowMs(),
        },
        ttlEpochSeconds,
      );
      if (reusedTokenHash) {
        const token = getLive<CloudMcpOAuthRefreshToken>(mcpRtPk(reusedTokenHash));
        if (token) {
          const entry = items.get(mcpRtPk(reusedTokenHash));
          setLive(
            mcpRtPk(reusedTokenHash),
            { ...token, reusedAt: revokedAtIso, revokedAt: revokedAtIso },
            entry?.ttlEpochSeconds,
          );
        }
      }
    },

    async getOwnerLearningPendingOfferVersion(userId) {
      const rec = getLive<{ version?: string }>(mcpOlPendingPk(userId));
      return typeof rec?.version === "string" ? rec.version : null;
    },

    async setOwnerLearningPendingOffer(userId, version, tsMs, ttlEpochSeconds) {
      setLive(mcpOlPendingPk(userId), { userId, version, setAtMs: tsMs }, ttlEpochSeconds);
    },

    async clearOwnerLearningPendingOfferIfVersion(userId, expectedVersion) {
      const rec = getLive<{ version?: string }>(mcpOlPendingPk(userId));
      if (rec?.version === expectedVersion) {
        items.delete(mcpOlPendingPk(userId));
      }
    },

    async getOwnerLearningActiveMcp(userId) {
      return normalizeOwnerLearningActiveMcpMarker(getLive<unknown>(mcpOlActivePk(userId)));
    },

    async setOwnerLearningActiveMcp(marker, ttlEpochSeconds, putOptions) {
      const existing = normalizeOwnerLearningActiveMcpMarker(
        getLive<unknown>(mcpOlActivePk(marker.userId)),
      );
      const expected = putOptions?.expectedVersion;
      if (expected !== undefined) {
        if (expected === null) {
          if (existing !== null) return false;
        } else if (existing === null || existing.version !== expected) {
          return false;
        }
      }
      setLive(
        mcpOlActivePk(marker.userId),
        { userId: marker.userId, version: marker.version, grants: marker.grants },
        ttlEpochSeconds,
      );
      return true;
    },

    async clearOwnerLearningActiveMcpIfVersion(userId, expectedVersion) {
      const existing = normalizeOwnerLearningActiveMcpMarker(
        getLive<unknown>(mcpOlActivePk(userId)),
      );
      if (!existing) return true;
      if (existing.version !== expectedVersion) return false;
      items.delete(mcpOlActivePk(userId));
      return true;
    },

    async clearOwnerLearningActiveMcp(userId) {
      items.delete(mcpOlActivePk(userId));
    },

    async putWebRefreshToken(token, ttlEpochSeconds, family) {
      setLive(webRtPk(token.tokenHash), token, ttlEpochSeconds);
      setLive(webFamPk(family.state.familyId), family.state, family.ttlEpochSeconds);
    },

    async putWebRefreshTokenIfAbsent(token, ttlEpochSeconds) {
      return setLiveIfAbsent(webRtPk(token.tokenHash), token, ttlEpochSeconds);
    },

    async getWebRefreshTokenBundle(tokenHash) {
      const token = getLive<CloudWebRefreshToken>(webRtPk(tokenHash));
      if (!token) return { token: null, family: null, user: null };
      return {
        token,
        family: getLive<CloudTokenFamilyState>(webFamPk(token.tokenFamilyId)),
        user: getLive<CloudUserAuthSnapshot>(userPk(token.userId)),
      };
    },

    async rotateWebRefreshToken(params) {
      const family = getLive<CloudTokenFamilyState>(webFamPk(params.tokenFamilyId));
      if (!family || family.revokedAt !== null) {
        return { ok: false, reason: "family_revoked" };
      }
      const old = getLive<CloudWebRefreshToken>(webRtPk(params.oldTokenHash));
      if (!old || old.replacedAtMs !== null || old.revokedAtMs !== null) {
        return { ok: false, reason: "conflict" };
      }
      const oldEntry = items.get(webRtPk(params.oldTokenHash));
      setLive(
        webRtPk(params.oldTokenHash),
        { ...old, replacedAtMs: params.replacedAtMs },
        oldEntry?.ttlEpochSeconds,
      );
      setLive(webFamPk(params.tokenFamilyId), family, params.familyTtlEpochSeconds);
      setLive(
        webRtPk(params.newToken.tokenHash),
        params.newToken,
        params.newTtlEpochSeconds,
      );
      return { ok: true };
    },

    async revokeWebFamily(familyId, userId, revokedAtIso, ttlEpochSeconds, reusedTokenHash) {
      const existing = getLive<CloudTokenFamilyState>(webFamPk(familyId));
      setLive(
        webFamPk(familyId),
        {
          familyId,
          userId: existing?.userId ?? userId,
          revokedAt: revokedAtIso,
          createdAtMs: existing?.createdAtMs ?? nowMs(),
        },
        ttlEpochSeconds,
      );
      if (reusedTokenHash) {
        const token = getLive<CloudWebRefreshToken>(webRtPk(reusedTokenHash));
        if (token) {
          const tsMs = Date.parse(revokedAtIso) || nowMs();
          const entry = items.get(webRtPk(reusedTokenHash));
          setLive(
            webRtPk(reusedTokenHash),
            { ...token, reusedAtMs: tsMs, revokedAtMs: tsMs },
            entry?.ttlEpochSeconds,
          );
        }
      }
    },

    async getShellState<T = unknown>(pk: CloudShellStateKey) {
      return getLive<CloudShellStateRecord<T>>(pk);
    },

    async batchGetShellStates(pks) {
      const out = new Map<CloudShellStateKey, CloudShellStateRecord<unknown>>();
      for (const pk of pks) {
        const rec = getLive<CloudShellStateRecord<unknown>>(pk);
        if (rec) out.set(pk, rec);
      }
      return out;
    },

    async markShellStateDirty(pk, tsMs, markOptions) {
      const existing = getLive<CloudShellStateRecord<unknown>>(pk);
      const nextGen = (existing?.generation ?? 0) + 1;
      const existingEntry = items.get(pk);
      const next: CloudShellStateRecord<unknown> = {
        pk,
        generation: nextGen,
        dirty: true,
        oversized: existing?.oversized ?? false,
        payload: existing?.payload ?? null,
        updatedAtMs: Math.floor(tsMs),
      };
      setLive(pk, next, markOptions?.ttlEpochSeconds ?? existingEntry?.ttlEpochSeconds);
      return nextGen;
    },

    async commitShellStateIfGeneration<T = unknown>(
      pk: CloudShellStateKey,
      expectedGeneration: number | null,
      payload: T | null,
      tsMs: number,
      commitOptions?: { ttlEpochSeconds?: number },
    ) {
      const serialized = payload === null ? null : JSON.stringify(payload);
      const oversized = serialized !== null
        && Buffer.byteLength(serialized, "utf8") > MAX_SHELL_STATE_PAYLOAD_BYTES;
      const existing = getLive<CloudShellStateRecord<unknown>>(pk);
      if (expectedGeneration === null) {
        if (existing !== null) return false;
        setLive(
          pk,
          {
            pk,
            generation: 1,
            dirty: false,
            oversized,
            payload: oversized ? null : payload,
            updatedAtMs: Math.floor(tsMs),
          } satisfies CloudShellStateRecord<T>,
          commitOptions?.ttlEpochSeconds,
        );
        return true;
      }
      if (!existing || existing.generation !== expectedGeneration) {
        return false;
      }
      const existingEntry = items.get(pk);
      setLive(
        pk,
        {
          pk,
          generation: existing.generation,
          dirty: false,
          oversized,
          payload: oversized ? null : payload,
          updatedAtMs: Math.floor(tsMs),
        } satisfies CloudShellStateRecord<T>,
        commitOptions?.ttlEpochSeconds ?? existingEntry?.ttlEpochSeconds,
      );
      return true;
    },
  };
}
