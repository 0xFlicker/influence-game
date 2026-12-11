import {
  resolveAwsRuntimeCredentials,
  signAwsV4Request,
  type AwsCredentialResolver,
} from "./aws-sigv4.js";

export type PostgresSslMode = "require" | "verify-full" | "prefer" | "allow" | "disable";

export interface ResolvedDatabaseConnection {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  sslMode: PostgresSslMode;
  secretArn?: string;
  versionId?: string;
  generation: number;
}

export interface AwsDbSecretConfig {
  secretArn: string;
  region: string;
  host?: string;
  port?: number;
  database?: string;
  sslMode: PostgresSslMode;
  cacheTtlMs: number;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface AwsDbCredentialOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: FetchLike;
  resolveCredentials?: AwsCredentialResolver;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  rotationFlipRetryDelayMs?: number;
  forceRefresh?: boolean;
  failedPassword?: string;
  failedGeneration?: number;
}

export interface AwsDbCredentialTransport {
  fetchFn?: FetchLike;
  resolveCredentials?: AwsCredentialResolver;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  rotationFlipRetryDelayMs?: number;
}

export const DEFAULT_AWS_DB_SECRET_CACHE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_ROTATION_FLIP_RETRY_DELAY_MS = 350;

const VALID_SSL_MODES = new Set<PostgresSslMode>([
  "require",
  "verify-full",
  "prefer",
  "allow",
  "disable",
]);

interface SecretsManagerGetSecretValueResponse {
  ARN?: string;
  Name?: string;
  VersionId?: string;
  SecretString?: string;
  SecretBinary?: string;
}

interface CachedSecretEntry {
  connection: ResolvedDatabaseConnection;
  fetchedAtMs: number;
}

const secretCache = new Map<string, CachedSecretEntry>();
const inFlightFetches = new Map<string, Promise<ResolvedDatabaseConnection>>();
let globalGeneration = 0;
let customTransportForTests: AwsDbCredentialTransport | null = null;

export function setAwsDbCredentialTransportForTests(
  transport: AwsDbCredentialTransport | null,
): void {
  customTransportForTests = transport;
}

export function resetAwsDbCredentialsCacheForTests(): void {
  secretCache.clear();
  inFlightFetches.clear();
  globalGeneration = 0;
}

export function isAwsDbSecretConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.HOUSE_DB_SECRET_ARN?.trim());
}

export function extractRegionFromSecretsManagerArn(secretArn: string): string | null {
  const parts = secretArn.split(":");
  // arn:<partition>:secretsmanager:<region>:<account>:secret:<name>
  if (parts.length < 7 || parts[0] !== "arn" || parts[2] !== "secretsmanager") {
    return null;
  }
  const region = parts[3]?.trim();
  return region && /^[a-z0-9-]+$/.test(region) ? region : null;
}

function parsePort(raw: unknown, label: string): number {
  const numeric = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > 65535) {
    throw new Error(`${label} must be an integer between 1 and 65535`);
  }
  return numeric;
}

function parseSslMode(raw: string | undefined): PostgresSslMode {
  const normalized = (raw?.trim().toLowerCase() || "require") as PostgresSslMode;
  if (!VALID_SSL_MODES.has(normalized)) {
    throw new Error(
      `Unsupported HOUSE_DB_SSL_MODE "${raw}"; expected one of: ${[...VALID_SSL_MODES].join(", ")}`,
    );
  }
  return normalized;
}

export function readAwsDbSecretConfig(
  env: NodeJS.ProcessEnv = process.env,
): AwsDbSecretConfig | null {
  const secretArn = env.HOUSE_DB_SECRET_ARN?.trim();
  if (!secretArn) return null;

  const arnRegion = extractRegionFromSecretsManagerArn(secretArn);
  if (!arnRegion) {
    throw new Error(
      "HOUSE_DB_SECRET_ARN must be a valid AWS Secrets Manager ARN (arn:aws:secretsmanager:<region>:<account>:secret:...)",
    );
  }

  const region =
    env.HOUSE_DB_SECRET_REGION?.trim()
    || arnRegion
    || env.AWS_REGION?.trim()
    || env.HOUSE_SSM_REGION?.trim()
    || "us-west-1";

  const host = env.HOUSE_DB_HOST?.trim() || undefined;
  const rawPort = env.HOUSE_DB_PORT?.trim();
  const port = rawPort ? parsePort(rawPort, "HOUSE_DB_PORT") : undefined;
  const database = env.HOUSE_DB_NAME?.trim() || undefined;
  const sslMode = parseSslMode(env.HOUSE_DB_SSL_MODE);

  const rawTtl = env.HOUSE_DB_SECRET_CACHE_TTL_MS?.trim();
  let cacheTtlMs = DEFAULT_AWS_DB_SECRET_CACHE_TTL_MS;
  if (rawTtl) {
    const parsedTtl = Number(rawTtl);
    if (!Number.isInteger(parsedTtl) || parsedTtl < 1_000 || parsedTtl > 24 * 60 * 60 * 1000) {
      throw new Error("HOUSE_DB_SECRET_CACHE_TTL_MS must be an integer between 1000 and 86400000");
    }
    cacheTtlMs = parsedTtl;
  }

  return {
    secretArn,
    region,
    ...(host ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(database ? { database } : {}),
    sslMode,
    cacheTtlMs,
  };
}

function sanitizeSecretsManagerErrorMessage(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const type = typeof parsed.__type === "string" ? parsed.__type : "";
    const message =
      typeof parsed.Message === "string"
        ? parsed.Message
        : typeof parsed.message === "string"
          ? parsed.message
          : "";
    const detail = [type, message].filter(Boolean).join(": ");
    if (detail) {
      return `Secrets Manager GetSecretValue failed with HTTP ${status} (${detail})`;
    }
  } catch {
    // Fall through to status-only message so raw response bodies are never leaked.
  }
  return `Secrets Manager GetSecretValue failed with HTTP ${status}`;
}

export function encodePostgresUrlComponent(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function formatHostForPostgresUrl(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}

export function buildPostgresConnectionUrl(conn: {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  sslMode?: PostgresSslMode;
}): string {
  const user = encodePostgresUrlComponent(conn.username);
  const pass = encodePostgresUrlComponent(conn.password);
  const host = formatHostForPostgresUrl(conn.host);
  const db = encodePostgresUrlComponent(conn.database);
  const query = conn.sslMode && conn.sslMode !== "disable"
    ? `?sslmode=${encodeURIComponent(conn.sslMode)}`
    : "";
  return `postgresql://${user}:${pass}@${host}:${conn.port}/${db}${query}`;
}

export function mapSslModeToPostgresOption(
  sslMode: PostgresSslMode,
): false | "require" | "verify-full" | "prefer" | "allow" {
  return sslMode === "disable" ? false : sslMode;
}

interface ParsedSecretPayload {
  username: string;
  password: string;
  host?: string;
  port?: number;
  database?: string;
}

function parseSecretPayload(rawSecretString: string): ParsedSecretPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawSecretString);
  } catch {
    throw new Error("AWS Secrets Manager DB secret must contain a valid JSON object");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("AWS Secrets Manager DB secret must contain a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  const username = typeof record.username === "string" ? record.username : "";
  const password = typeof record.password === "string" ? record.password : "";
  if (!username.trim() || !password) {
    throw new Error("AWS Secrets Manager DB secret must include non-empty username and password");
  }

  const host = typeof record.host === "string" && record.host.trim() ? record.host.trim() : undefined;
  const rawPort = record.port;
  const port = rawPort !== undefined && rawPort !== null && String(rawPort).trim() !== ""
    ? parsePort(rawPort, "secret.port")
    : undefined;
  const rawDb =
    typeof record.dbname === "string" && record.dbname.trim()
      ? record.dbname.trim()
      : typeof record.database === "string" && record.database.trim()
        ? record.database.trim()
        : undefined;

  return {
    username,
    password,
    ...(host ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(rawDb ? { database: rawDb } : {}),
  };
}

async function fetchSecretOnce(
  config: AwsDbSecretConfig,
  deps: {
    fetchFn: FetchLike;
    resolveCredentials: AwsCredentialResolver;
  },
): Promise<ResolvedDatabaseConnection> {
  const credentials = await deps.resolveCredentials(config.region);
  const endpoint = `https://secretsmanager.${config.region}.amazonaws.com/`;
  const body = JSON.stringify({
    SecretId: config.secretArn,
    VersionStage: "AWSCURRENT",
  });
  const signed = signAwsV4Request({
    url: endpoint,
    method: "POST",
    region: config.region,
    service: "secretsmanager",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": "secretsmanager.GetSecretValue",
    },
    body,
    credentials,
  });

  const response = await deps.fetchFn(signed.url, {
    method: signed.method,
    headers: signed.headers,
    body: signed.body,
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    throw new Error(sanitizeSecretsManagerErrorMessage(response.status, errorBody));
  }

  const payload = (await response.json()) as SecretsManagerGetSecretValueResponse;
  const rawSecretString =
    typeof payload.SecretString === "string" && payload.SecretString.length > 0
      ? payload.SecretString
      : typeof payload.SecretBinary === "string" && payload.SecretBinary.length > 0
        ? Buffer.from(payload.SecretBinary, "base64").toString("utf8")
        : "";

  if (!rawSecretString) {
    throw new Error("AWS Secrets Manager GetSecretValue returned an empty secret payload");
  }

  const secret = parseSecretPayload(rawSecretString);
  const host = config.host ?? secret.host;
  const port = config.port ?? secret.port ?? 5432;
  const database = config.database ?? secret.database;

  if (!host) {
    throw new Error("HOUSE_DB_HOST is required when the DB secret does not include host");
  }
  if (!database) {
    throw new Error("HOUSE_DB_NAME is required when the DB secret does not include dbname");
  }

  globalGeneration += 1;
  return {
    host,
    port,
    database,
    username: secret.username,
    password: secret.password,
    sslMode: config.sslMode,
    secretArn: config.secretArn,
    ...(typeof payload.VersionId === "string" && payload.VersionId
      ? { versionId: payload.VersionId }
      : {}),
    generation: globalGeneration,
  };
}

function buildCacheKey(config: AwsDbSecretConfig): string {
  return [
    config.secretArn,
    config.region,
    config.host ?? "",
    String(config.port ?? ""),
    config.database ?? "",
    config.sslMode,
  ].join("|");
}

/**
 * Resolves live PostgreSQL connection details from AWS Secrets Manager when
 * `HOUSE_DB_SECRET_ARN` is configured. Returns `null` when running locally or
 * in CI without `HOUSE_DB_SECRET_ARN`.
 *
 * Caching & rotation semantics:
 * - Lazy: never performs network I/O until a DB connection is actually needed.
 * - Cached in memory across warm Lambda invocations / Fargate turns for `cacheTtlMs` (default 15m).
 * - Concurrent cold fetches and concurrent `28P01` refreshes coalesce onto one single-flight request.
 * - On `forceRefresh`, if Secrets Manager briefly returns the exact password that just failed `28P01`
 *   (mid-rotation single-user flip race), waits `rotationFlipRetryDelayMs` and re-fetches once.
 */
export async function resolveAwsDbConnection(
  options: AwsDbCredentialOptions = {},
): Promise<ResolvedDatabaseConnection | null> {
  const env = options.env ?? process.env;
  const config = readAwsDbSecretConfig(env);
  if (!config) return null;

  const now = options.now ?? customTransportForTests?.now ?? (() => Date.now());
  const sleep =
    options.sleep
    ?? customTransportForTests?.sleep
    ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const fetchFn = options.fetchFn ?? customTransportForTests?.fetchFn ?? fetch;
  const resolveCredentials =
    options.resolveCredentials
    ?? customTransportForTests?.resolveCredentials
    ?? resolveAwsRuntimeCredentials;
  const rotationFlipRetryDelayMs =
    options.rotationFlipRetryDelayMs
    ?? customTransportForTests?.rotationFlipRetryDelayMs
    ?? DEFAULT_ROTATION_FLIP_RETRY_DELAY_MS;

  const cacheKey = buildCacheKey(config);
  const cached = secretCache.get(cacheKey);

  if (options.forceRefresh) {
    // If another concurrent caller already refreshed past the generation that failed 28P01,
    // reuse that refreshed credential immediately instead of stampeding Secrets Manager.
    if (
      cached
      && options.failedGeneration !== undefined
      && cached.connection.generation > options.failedGeneration
      && (options.failedPassword === undefined || cached.connection.password !== options.failedPassword)
    ) {
      return cached.connection;
    }
    if (cached && (options.failedGeneration === undefined || cached.connection.generation <= options.failedGeneration)) {
      secretCache.delete(cacheKey);
    }
  } else if (cached && now() - cached.fetchedAtMs < config.cacheTtlMs) {
    return cached.connection;
  }

  const existingInFlight = inFlightFetches.get(cacheKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const fetchPromise = (async () => {
    let resolved = await fetchSecretOnce(config, { fetchFn, resolveCredentials });
    if (
      options.forceRefresh
      && options.failedPassword !== undefined
      && resolved.password === options.failedPassword
      && rotationFlipRetryDelayMs > 0
    ) {
      await sleep(rotationFlipRetryDelayMs);
      resolved = await fetchSecretOnce(config, { fetchFn, resolveCredentials });
    }
    secretCache.set(cacheKey, {
      connection: resolved,
      fetchedAtMs: now(),
    });
    return resolved;
  })().finally(() => {
    if (inFlightFetches.get(cacheKey) === fetchPromise) {
      inFlightFetches.delete(cacheKey);
    }
  });

  inFlightFetches.set(cacheKey, fetchPromise);
  return fetchPromise;
}

export function invalidateAwsDbCredentialsCache(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const config = readAwsDbSecretConfig(env);
  if (!config) return;
  secretCache.delete(buildCacheKey(config));
}
