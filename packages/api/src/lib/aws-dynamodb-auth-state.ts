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
  /** Tokens issued before this timestamp (ms) are rejected even after an unban. */
  revokedBeforeMs: number;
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

export interface CloudOwnerLearningActiveMcpMarker {
  userId: string;
  expiresAtMs: number;
  scopes: string[];
}

export interface CloudAuthSeedMarker {
  seededAtMs: number;
}

export type CloudAuthRotationResult =
  | { ok: true }
  | { ok: false; reason: "conflict" | "family_revoked" };

export interface CloudAuthStateTransport {
  isSeeded(): Promise<boolean>;
  markSeeded(nowMs: number): Promise<void>;

  getUserSnapshot(userId: string): Promise<CloudUserAuthSnapshot | null>;
  putUserSnapshot(snapshot: CloudUserAuthSnapshot, ttlEpochSeconds: number): Promise<void>;

  getMcpClient(clientId: string): Promise<CloudMcpOAuthClient | null>;
  putMcpClient(client: CloudMcpOAuthClient): Promise<void>;

  getMcpAuthorizationCode(codeHash: string): Promise<CloudMcpOAuthAuthorizationCode | null>;
  putMcpAuthorizationCode(
    code: CloudMcpOAuthAuthorizationCode,
    ttlEpochSeconds: number,
  ): Promise<void>;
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
  putMcpFamily(family: CloudTokenFamilyState, ttlEpochSeconds: number): Promise<void>;
  revokeMcpAccessToken(tokenHash: string, revokedAtIso: string): Promise<void>;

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

  hasOwnerLearningPendingOffer(userId: string): Promise<boolean>;
  setOwnerLearningPendingOffer(userId: string, nowMs: number, ttlEpochSeconds: number): Promise<void>;
  clearOwnerLearningPendingOffer(userId: string): Promise<void>;
  getOwnerLearningActiveMcp(userId: string): Promise<CloudOwnerLearningActiveMcpMarker | null>;
  setOwnerLearningActiveMcp(
    marker: CloudOwnerLearningActiveMcpMarker,
    ttlEpochSeconds: number,
  ): Promise<void>;
  clearOwnerLearningActiveMcp(userId: string): Promise<void>;

  putWebRefreshToken(
    token: CloudWebRefreshToken,
    ttlEpochSeconds: number,
    family: { state: CloudTokenFamilyState; ttlEpochSeconds: number },
  ): Promise<void>;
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

export function createAwsSigV4AuthStateTransport(
  config: AuthStateTableConfig,
  options: {
    fetchFn?: typeof fetch;
    resolveCredentials?: AwsCredentialResolver;
  } = {},
): CloudAuthStateTransport {
  const fetchFn = options.fetchFn ?? fetch;
  const resolveCredentials = options.resolveCredentials ?? resolveAwsRuntimeCredentials;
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
    const response = await fetchFn(signed.url, {
      method: "POST",
      headers: signed.headers,
      body,
      signal: AbortSignal.timeout(5_000),
    });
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
    for (let attempt = 0; attempt < 3 && pending.length > 0; attempt += 1) {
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
    return out;
  }

  async function putItem(item: DynamoItem): Promise<void> {
    await ddbRequest("PutItem", {
      TableName: config.tableName,
      Item: item,
    });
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
      return parseJsonPayload<CloudUserAuthSnapshot>(item);
    },

    async putUserSnapshot(
      snapshot: CloudUserAuthSnapshot,
      ttlEpochSeconds: number,
    ): Promise<void> {
      await putItem({
        pk: { S: userPk(snapshot.userId) },
        payload: { S: JSON.stringify(snapshot) },
        revokedBeforeMs: { N: String(Math.floor(snapshot.revokedBeforeMs)) },
        ttl: { N: String(Math.floor(ttlEpochSeconds)) },
      });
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
        await ddbRequest("TransactWriteItems", { TransactItems: transactItems });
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
        user: parseJsonPayload<CloudUserAuthSnapshot>(related.get(userPk(token.userId))),
        client: params.includeClient
          ? parseJsonPayload<CloudMcpOAuthClient>(related.get(mcpClientPk(token.clientId)))
          : null,
      };
    },

    async putMcpAccessToken(token, ttlEpochSeconds): Promise<void> {
      await putItem(buildMcpAccessTokenItem(token, ttlEpochSeconds));
    },

    async putMcpFamily(family, ttlEpochSeconds): Promise<void> {
      await putItem(buildFamilyItem(mcpFamPk(family.familyId), family, ttlEpochSeconds));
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
        user: parseJsonPayload<CloudUserAuthSnapshot>(related.get(userPk(token.userId))),
      };
    },

    async putMcpRefreshToken(token, ttlEpochSeconds, family): Promise<void> {
      const transactItems: Array<Record<string, unknown>> = [
        {
          Put: {
            TableName: config.tableName,
            Item: buildMcpRefreshTokenItem(token, ttlEpochSeconds),
          },
        },
      ];
      if (family) {
        transactItems.push({
          Put: {
            TableName: config.tableName,
            Item: buildFamilyItem(
              mcpFamPk(family.state.familyId),
              family.state,
              family.ttlEpochSeconds,
            ),
          },
        });
      }
      if (transactItems.length === 1) {
        await putItem(buildMcpRefreshTokenItem(token, ttlEpochSeconds));
        return;
      }
      await ddbRequest("TransactWriteItems", { TransactItems: transactItems });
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
        await ddbRequest("TransactWriteItems", { TransactItems: transactItems });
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

    async hasOwnerLearningPendingOffer(userId: string): Promise<boolean> {
      const item = await getItem(mcpOlPendingPk(userId));
      return Boolean(item);
    },

    async setOwnerLearningPendingOffer(
      userId: string,
      nowMs: number,
      ttlEpochSeconds: number,
    ): Promise<void> {
      await putItem({
        pk: { S: mcpOlPendingPk(userId) },
        payload: { S: JSON.stringify({ userId, setAtMs: Math.floor(nowMs) }) },
        ttl: { N: String(Math.floor(ttlEpochSeconds)) },
      });
    },

    async clearOwnerLearningPendingOffer(userId: string): Promise<void> {
      await deleteItem(mcpOlPendingPk(userId));
    },

    async getOwnerLearningActiveMcp(
      userId: string,
    ): Promise<CloudOwnerLearningActiveMcpMarker | null> {
      const item = await getItem(mcpOlActivePk(userId));
      return parseJsonPayload<CloudOwnerLearningActiveMcpMarker>(item);
    },

    async setOwnerLearningActiveMcp(marker, ttlEpochSeconds): Promise<void> {
      await putItem({
        pk: { S: mcpOlActivePk(marker.userId) },
        payload: { S: JSON.stringify(marker) },
        ttl: { N: String(Math.floor(ttlEpochSeconds)) },
      });
    },

    async clearOwnerLearningActiveMcp(userId: string): Promise<void> {
      await deleteItem(mcpOlActivePk(userId));
    },

    async putWebRefreshToken(token, ttlEpochSeconds, family): Promise<void> {
      await ddbRequest("TransactWriteItems", {
        TransactItems: [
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
        ],
      });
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
        user: parseJsonPayload<CloudUserAuthSnapshot>(related.get(userPk(token.userId))),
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
        await ddbRequest("TransactWriteItems", { TransactItems: transactItems });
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

    async putUserSnapshot(snapshot, ttlEpochSeconds) {
      setLive(userPk(snapshot.userId), snapshot, ttlEpochSeconds);
    },

    async getMcpClient(clientId) {
      return getLive<CloudMcpOAuthClient>(mcpClientPk(clientId));
    },

    async putMcpClient(client) {
      setLive(mcpClientPk(client.clientId), client);
    },

    async getMcpAuthorizationCode(codeHash) {
      return getLive<CloudMcpOAuthAuthorizationCode>(mcpCodePk(codeHash));
    },

    async putMcpAuthorizationCode(code, ttlEpochSeconds) {
      setLive(mcpCodePk(code.codeHash), code, ttlEpochSeconds);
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

    async putMcpFamily(family, ttlEpochSeconds) {
      setLive(mcpFamPk(family.familyId), family, ttlEpochSeconds);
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

    async hasOwnerLearningPendingOffer(userId) {
      return getLive(mcpOlPendingPk(userId)) !== null;
    },

    async setOwnerLearningPendingOffer(userId, tsMs, ttlEpochSeconds) {
      setLive(mcpOlPendingPk(userId), { userId, setAtMs: tsMs }, ttlEpochSeconds);
    },

    async clearOwnerLearningPendingOffer(userId) {
      items.delete(mcpOlPendingPk(userId));
    },

    async getOwnerLearningActiveMcp(userId) {
      return getLive<CloudOwnerLearningActiveMcpMarker>(mcpOlActivePk(userId));
    },

    async setOwnerLearningActiveMcp(marker, ttlEpochSeconds) {
      setLive(mcpOlActivePk(marker.userId), marker, ttlEpochSeconds);
    },

    async clearOwnerLearningActiveMcp(userId) {
      items.delete(mcpOlActivePk(userId));
    },

    async putWebRefreshToken(token, ttlEpochSeconds, family) {
      setLive(webRtPk(token.tokenHash), token, ttlEpochSeconds);
      setLive(webFamPk(family.state.familyId), family.state, family.ttlEpochSeconds);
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
  };
}
