import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AccessToken, AccessTokenProvider } from "@anthropic-ai/sdk/lib/credentials";

export const DEFAULT_OPENAI_API_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_OIDC_AUDIENCE = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";

export const DEFAULT_ANTHROPIC_OIDC_AUDIENCE = "https://api.anthropic.com";
export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_TOKEN_PATH = "/v1/oauth/token";
const ANTHROPIC_OAUTH_API_BETA_HEADER = "oauth-2025-04-20";
const ANTHROPIC_FEDERATION_BETA_HEADER = "oidc-federation-2026-04-01";

export const DEFAULT_GEMINI_OIDC_AUDIENCE = "https://generativelanguage.googleapis.com";
export const DEFAULT_GEMINI_WIF_STS_URL = "https://sts.googleapis.com/v1/token";
export const DEFAULT_GEMINI_WIF_IAM_CREDENTIALS_URL = "https://iamcredentials.googleapis.com";
export const DEFAULT_GEMINI_WIF_SCOPE =
  "https://www.googleapis.com/auth/generative-language https://www.googleapis.com/auth/cloud-platform";
const GCP_STS_IMPERSONATION_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

export const OPENAI_WIF_SENTINEL_API_KEY = "aws-oidc-wif-openai";
export const GEMINI_WIF_SENTINEL_API_KEY = "aws-oidc-wif-gemini";

const DEFAULT_AWS_REGION = "us-west-1";
const DEFAULT_OIDC_DURATION_SECONDS = 300;
const MIN_OIDC_DURATION_SECONDS = 60;
const MAX_OIDC_DURATION_SECONDS = 300;
const DEFAULT_REFRESH_MARGIN_MS = 90_000;
const AWS_CREDENTIAL_REFRESH_MARGIN_MS = 60_000;
const TOKEN_EXCHANGE_TIMEOUT_MS = 15_000;
const METADATA_TIMEOUT_MS = 3_000;
const PROFILE_EXPORT_TIMEOUT_MS = 10_000;
const PROFILE_WARN_COOLDOWN_MS = 60_000;
const VALID_AWS_PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._@:/+=,-]{0,127}$/;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export type AwsOidcSigningAlgorithm = "RS256" | "ES384";

export type AwsProfileCredentialExporter = (
  profile: string,
  env: NodeJS.ProcessEnv,
) => Promise<string>;

export interface LocalAwsOidcStartupStatus {
  checked: boolean;
  ok: boolean;
  providers: Array<"openai" | "anthropic" | "gemini">;
  profile?: string;
  expiresAtMs?: number;
  detail: string;
}

export interface AwsRuntimeCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export type AwsRuntimeCredentialResolver = (
  region: string,
  env: NodeJS.ProcessEnv,
  fetchFn: typeof fetch,
) => Promise<AwsRuntimeCredentials>;

export interface OpenAIOidcConfig {
  identityProviderId: string;
  serviceAccountId: string;
  audience: string;
  tokenUrl: string;
  region: string;
  signingAlgorithm: AwsOidcSigningAlgorithm;
  durationSeconds: number;
}

export interface AnthropicOidcConfig {
  federationRuleId: string;
  organizationId: string;
  serviceAccountId?: string;
  workspaceId?: string;
  audience: string;
  baseUrl: string;
  region: string;
  signingAlgorithm: AwsOidcSigningAlgorithm;
  durationSeconds: number;
}

export interface GeminiOidcConfig {
  wifAudience: string;
  projectId: string;
  serviceAccountEmail?: string;
  oidcAudience: string;
  stsUrl: string;
  iamCredentialsUrl: string;
  scope: string;
  region: string;
  signingAlgorithm: AwsOidcSigningAlgorithm;
  durationSeconds: number;
}

export interface AwsOidcAuthRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  resolveCredentials?: AwsRuntimeCredentialResolver;
  exportProfileCredentials?: AwsProfileCredentialExporter;
  nowMs?: () => number;
}

export interface ProviderAuthResolution {
  mode: "aws-oidc-wif" | "api-key";
  source: string;
  headers: Record<string, string>;
  secretValues: string[];
  token?: string;
}

export type AwsOidcAuthErrorKind =
  | "authentication"
  | "configuration"
  | "rate_limit"
  | "service_error"
  | "transport_timeout"
  | "transport_error";

export class AwsOidcAuthError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly errorKind?: AwsOidcAuthErrorKind;
  readonly beforeProviderDispatch?: boolean;
  readonly aborted?: boolean;
  constructor(
    message: string,
    options?: {
      status?: number;
      code?: string;
      errorKind?: AwsOidcAuthErrorKind;
      cause?: unknown;
      beforeProviderDispatch?: boolean;
      aborted?: boolean;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AwsOidcAuthError";
    if (options?.status !== undefined) this.status = options.status;
    if (options?.code !== undefined) this.code = options.code;
    if (options?.errorKind !== undefined) this.errorKind = options.errorKind;
    if (options?.beforeProviderDispatch !== undefined) {
      this.beforeProviderDispatch = options.beforeProviderDispatch;
    }
    if (options?.aborted !== undefined) this.aborted = options.aborted;
  }
}

export function awaitAbortableOidcAuth<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  options?: { beforeProviderDispatch?: boolean },
): Promise<T> {
  const beforeProviderDispatch = options?.beforeProviderDispatch ?? true;
  const makeAbortError = () =>
    new AwsOidcAuthError("Provider authentication aborted before dispatch", {
      cause: signal?.reason,
      beforeProviderDispatch,
      aborted: true,
    });
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(makeAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => undefined);
      reject(makeAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export interface PreDispatchAuthScope {
  signal?: AbortSignal;
  recordPreDispatchFailure: (error: unknown) => void;
}

const activePreDispatchAuthScope = new AsyncLocalStorage<PreDispatchAuthScope>();

/** Tracks attempt-scoped pre-dispatch auth failures across SDK error translation (e.g. APIUserAbortError). */
export function withPreDispatchAuthTracking<T>(
  scope: PreDispatchAuthScope,
  fn: () => Promise<T>,
): Promise<T> {
  return activePreDispatchAuthScope.run(scope, fn);
}

function wrapPreDispatchAuthError(error: unknown, isFirstAttempt: boolean): never {
  if (error instanceof AwsOidcAuthError) {
    const tagged =
      isFirstAttempt && error.beforeProviderDispatch === undefined
        ? new AwsOidcAuthError(error.message, {
            ...(error.status !== undefined ? { status: error.status } : {}),
            ...(error.code !== undefined ? { code: error.code } : {}),
            ...(error.errorKind !== undefined ? { errorKind: error.errorKind } : {}),
            ...(error.cause !== undefined ? { cause: error.cause } : {}),
            ...(error.aborted !== undefined ? { aborted: error.aborted } : {}),
            beforeProviderDispatch: true,
          })
        : error;
    if (isFirstAttempt && tagged.beforeProviderDispatch === true) {
      activePreDispatchAuthScope.getStore()?.recordPreDispatchFailure(tagged);
    }
    throw tagged;
  }
  if (isFirstAttempt) {
    const wrapped = new AwsOidcAuthError(
      error instanceof Error ? error.message : "Provider authentication failed before dispatch",
      { cause: error, beforeProviderDispatch: true },
    );
    activePreDispatchAuthScope.getStore()?.recordPreDispatchFailure(wrapped);
    throw wrapped;
  }
  throw error;
}

interface CachedProviderToken {
  token: string;
  expiresAtMs: number;
  refreshAtMs: number;
}

interface CachedAwsCredentials {
  credentials: AwsRuntimeCredentials;
  expiresAtMs: number;
}

const providerTokenCache = new Map<string, CachedProviderToken>();
const providerTokenInFlight = new Map<string, Promise<CachedProviderToken>>();
const providerTokenGeneration = new Map<string, number>();
const awsCredentialCache = new Map<string, CachedAwsCredentials>();
const awsCredentialInFlight = new Map<string, Promise<CachedAwsCredentials>>();
const awsCredentialGeneration = new Map<string, number>();
const awsProfileWarnedAtMs = new Map<string, number>();
const customFunctionIds = new WeakMap<Function, number>();
let nextCustomFunctionId = 1;

function getCustomFunctionId(fn: Function): number {
  let id = customFunctionIds.get(fn);
  if (id === undefined) {
    id = nextCustomFunctionId++;
    customFunctionIds.set(fn, id);
  }
  return id;
}

export function resetAwsOidcTokenCacheForTests(): void {
  providerTokenCache.clear();
  providerTokenInFlight.clear();
  providerTokenGeneration.clear();
  awsCredentialCache.clear();
  awsCredentialInFlight.clear();
  awsCredentialGeneration.clear();
  awsProfileWarnedAtMs.clear();
}

function resolveAwsRegion(env: NodeJS.ProcessEnv): string {
  return (
    env.AWS_REGION?.trim()
    || env.HOUSE_SSM_REGION?.trim()
    || env.AWS_DEFAULT_REGION?.trim()
    || DEFAULT_AWS_REGION
  );
}

function resolveSigningAlgorithm(env: NodeJS.ProcessEnv): AwsOidcSigningAlgorithm {
  const raw = env.HOUSE_AWS_OIDC_SIGNING_ALGORITHM?.trim().toUpperCase();
  if (raw === "ES384") return "ES384";
  return "RS256";
}

function resolveDurationSeconds(env: NodeJS.ProcessEnv): number {
  const raw = env.HOUSE_AWS_OIDC_DURATION_SECONDS?.trim();
  if (!raw) return DEFAULT_OIDC_DURATION_SECONDS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_OIDC_DURATION_SECONDS;
  return Math.max(MIN_OIDC_DURATION_SECONDS, Math.min(MAX_OIDC_DURATION_SECONDS, Math.floor(parsed)));
}

function assertSecureEndpointUrl(rawUrl: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AwsOidcAuthError(`Invalid ${label} URL`, { errorKind: "configuration" });
  }
  if (parsed.protocol === "https:") return parsed;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (parsed.protocol === "http:" && (host === "localhost" || host === "127.0.0.1" || host === "::1")) {
    return parsed;
  }
  throw new AwsOidcAuthError(`Refusing insecure non-HTTPS ${label} endpoint`, { errorKind: "configuration" });
}

function assertAllowedContainerCredentialsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AwsOidcAuthError("Invalid AWS_CONTAINER_CREDENTIALS_FULL_URI", { errorKind: "configuration" });
  }
  if (parsed.protocol === "https:") return parsed;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    parsed.protocol === "http:"
    && (
      host === "127.0.0.1"
      || host === "localhost"
      || host === "::1"
      || host === "169.254.170.2"
      || host === "169.254.170.23"
    )
  ) {
    return parsed;
  }
  throw new AwsOidcAuthError("Disallowed host for AWS_CONTAINER_CREDENTIALS_FULL_URI", { errorKind: "configuration" });
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function formatAmzDate(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function canonicalUriPath(pathname: string): string {
  return pathname
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");
}

function canonicalQueryString(searchParams: URLSearchParams): string {
  const entries = [...searchParams.entries()].map(
    ([k, v]) => [encodeURIComponent(k), encodeURIComponent(v)] as const,
  );
  entries.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  return entries.map(([k, v]) => `${k}=${v}`).join("&");
}

function signAwsStsRequest(input: {
  url: string;
  region: string;
  body: string;
  headers: Record<string, string>;
  credentials: AwsRuntimeCredentials;
  now: Date;
}): Record<string, string> {
  const parsed = new URL(input.url);
  const { amzDate, dateStamp } = formatAmzDate(input.now);
  const payloadHash = sha256Hex(input.body);

  const lowerHeaders = new Map<string, string>();
  for (const [k, v] of Object.entries(input.headers)) {
    lowerHeaders.set(k.toLowerCase(), v.trim());
  }
  lowerHeaders.set("host", parsed.host);
  lowerHeaders.set("x-amz-date", amzDate);
  lowerHeaders.set("x-amz-content-sha256", payloadHash);
  if (input.credentials.sessionToken) {
    lowerHeaders.set("x-amz-security-token", input.credentials.sessionToken);
  }

  const sortedHeaderKeys = [...lowerHeaders.keys()].sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${lowerHeaders.get(k)}\n`).join("");
  const signedHeaders = sortedHeaderKeys.join(";");

  const canonicalRequest = [
    "POST",
    canonicalUriPath(parsed.pathname || "/"),
    canonicalQueryString(parsed.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${input.region}/sts/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${input.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, input.region);
  const kService = hmacSha256(kRegion, "sts");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const outHeaders: Record<string, string> = {};
  for (const k of sortedHeaderKeys) {
    if (k === "host") continue;
    outHeaders[k] = lowerHeaders.get(k)!;
  }
  outHeaders.authorization = `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return outHeaders;
}

function parseAwsCredentialsPayload(
  raw: unknown,
  nowMs: () => number = Date.now,
): CachedAwsCredentials {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AwsOidcAuthError("AWS credential response was not a JSON object");
  }
  const record = raw as Record<string, unknown>;
  const accessKeyId = typeof record.AccessKeyId === "string" ? record.AccessKeyId.trim() : "";
  const secretAccessKey = typeof record.SecretAccessKey === "string" ? record.SecretAccessKey.trim() : "";
  const rawSessionToken =
    typeof record.SessionToken === "string"
      ? record.SessionToken.trim()
      : typeof record.Token === "string"
        ? record.Token.trim()
        : "";
  const sessionToken = rawSessionToken || undefined;
  if (!accessKeyId || !secretAccessKey) {
    throw new AwsOidcAuthError("AWS credential response missed required keys");
  }
  const parsedExpiry = typeof record.Expiration === "string" ? Date.parse(record.Expiration) : Number.NaN;
  const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : nowMs() + 5 * 60_000;
  return {
    credentials: {
      accessKeyId,
      secretAccessKey,
      ...(sessionToken ? { sessionToken } : {}),
    },
    expiresAtMs,
  };
}

function buildProfileChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env === process.env) return process.env;
  const childEnv: NodeJS.ProcessEnv = { ...env };
  if (childEnv.PATH === undefined && process.env.PATH !== undefined) childEnv.PATH = process.env.PATH;
  if (childEnv.HOME === undefined && process.env.HOME !== undefined) childEnv.HOME = process.env.HOME;
  if (childEnv.USERPROFILE === undefined && process.env.USERPROFILE !== undefined) {
    childEnv.USERPROFILE = process.env.USERPROFILE;
  }
  if (childEnv.AWS_CONFIG_FILE === undefined && process.env.AWS_CONFIG_FILE !== undefined) {
    childEnv.AWS_CONFIG_FILE = process.env.AWS_CONFIG_FILE;
  }
  if (childEnv.AWS_SHARED_CREDENTIALS_FILE === undefined && process.env.AWS_SHARED_CREDENTIALS_FILE !== undefined) {
    childEnv.AWS_SHARED_CREDENTIALS_FILE = process.env.AWS_SHARED_CREDENTIALS_FILE;
  }
  if (childEnv.AWS_SSO_CACHE_DIR === undefined && process.env.AWS_SSO_CACHE_DIR !== undefined) {
    childEnv.AWS_SSO_CACHE_DIR = process.env.AWS_SSO_CACHE_DIR;
  }
  return childEnv;
}

function defaultExportAwsProfileCredentials(
  profile: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "aws",
      ["configure", "export-credentials", "--profile", profile, "--format", "process"],
      {
        timeout: PROFILE_EXPORT_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        env: buildProfileChildEnv(env),
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const enriched = Object.assign(new Error(error.message), {
            code: (error as NodeJS.ErrnoException).code,
            killed: (error as { killed?: boolean }).killed,
            stderr: typeof stderr === "string" ? stderr : "",
          });
          reject(enriched);
          return;
        }
        resolve(typeof stdout === "string" ? stdout : "");
      },
    );
  });
}

function classifyAwsProfileExportError(profile: string, error: unknown): {
  message: string;
  needsSsoLogin: boolean;
  errorKind: AwsOidcAuthErrorKind;
} {
  const errObj = (error && typeof error === "object" ? error : {}) as {
    code?: unknown;
    killed?: unknown;
    stderr?: unknown;
    message?: unknown;
  };
  const code = typeof errObj.code === "string" ? errObj.code : "";
  const stderr = typeof errObj.stderr === "string" ? errObj.stderr : "";
  const message = typeof errObj.message === "string" ? errObj.message : "";
  const combined = `${stderr}\n${message}`;

  if (code === "ENOENT") {
    return {
      message: `AWS_PROFILE "${profile}" is configured for AWS OIDC auth, but the "aws" CLI was not found in PATH. Install AWS CLI v2 or export AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY/AWS_SESSION_TOKEN.`,
      needsSsoLogin: false,
      errorKind: "configuration",
    };
  }
  if (/could not be found|profile\s+.*\s+not found/i.test(combined)) {
    return {
      message: `AWS_PROFILE "${profile}" was not found in ~/.aws/config. Check your AWS CLI profile configuration.`,
      needsSsoLogin: false,
      errorKind: "configuration",
    };
  }
  if (code === "ETIMEDOUT" || errObj.killed === true) {
    return {
      message: `Timed out loading AWS credentials for AWS_PROFILE "${profile}". Run: aws sso login --profile ${profile}`,
      needsSsoLogin: true,
      errorKind: "authentication",
    };
  }
  return {
    message: `AWS SSO session for profile "${profile}" is expired or not signed in. Run: aws sso login --profile ${profile}`,
    needsSsoLogin: true,
    errorKind: "authentication",
  };
}

function formatRemainingDuration(ms: number): string {
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return "<1m";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) return `${minutes}m`;
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

async function getOrFetchCachedAwsCredentials(
  cacheKey: string,
  loader: () => Promise<CachedAwsCredentials>,
  nowMs: () => number,
  forceRefresh = false,
): Promise<CachedAwsCredentials> {
  if (!forceRefresh) {
    const cached = awsCredentialCache.get(cacheKey);
    if (cached && nowMs() < cached.expiresAtMs - AWS_CREDENTIAL_REFRESH_MARGIN_MS) {
      return cached;
    }
  } else {
    awsCredentialCache.delete(cacheKey);
  }
  const existingFlight = awsCredentialInFlight.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const generation = (awsCredentialGeneration.get(cacheKey) ?? 0) + 1;
  awsCredentialGeneration.set(cacheKey, generation);
  const flight = (async () => {
    const loaded = await loader();
    if (awsCredentialGeneration.get(cacheKey) === generation) {
      awsCredentialCache.set(cacheKey, loaded);
    }
    return loaded;
  })();
  awsCredentialInFlight.set(cacheKey, flight);
  try {
    return await flight;
  } finally {
    if (awsCredentialInFlight.get(cacheKey) === flight) {
      awsCredentialInFlight.delete(cacheKey);
    }
  }
}

function invalidateCachedAwsCredentialsIfMatching(
  cacheKey: string,
  failedCredentials: AwsRuntimeCredentials,
): void {
  const current = awsCredentialCache.get(cacheKey);
  if (
    current
    && current.credentials.accessKeyId === failedCredentials.accessKeyId
    && current.credentials.sessionToken === failedCredentials.sessionToken
  ) {
    awsCredentialCache.delete(cacheKey);
  }
}

function resolveDefaultAwsCredentialCacheKey(
  env: NodeJS.ProcessEnv,
  options: { exportProfileCredentials?: AwsProfileCredentialExporter } = {},
): string | null {
  const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
  if (accessKeyId && secretAccessKey) {
    return null;
  }
  const relativeUri = env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI?.trim();
  const fullUri = env.AWS_CONTAINER_CREDENTIALS_FULL_URI?.trim();
  if (relativeUri || fullUri) {
    const endpoint = relativeUri
      ? (() => {
          if (!relativeUri.startsWith("/")) {
            throw new AwsOidcAuthError("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI must start with /", {
              errorKind: "configuration",
            });
          }
          return `http://169.254.170.2${relativeUri}`;
        })()
      : assertAllowedContainerCredentialsUrl(fullUri!).toString();
    const authToken = env.AWS_CONTAINER_AUTHORIZATION_TOKEN?.trim();
    const authTokenFile = env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE?.trim();
    const authScope = authToken
      ? `tok:${sha256Hex(authToken).slice(0, 12)}`
      : authTokenFile
        ? `file:${sha256Hex(authTokenFile).slice(0, 12)}`
        : "no-auth";
    return `ecs:${endpoint}:${authScope}`;
  }
  const profile = env.AWS_PROFILE?.trim();
  if (profile && !env.AWS_LAMBDA_FUNCTION_NAME && !env.AWS_EXECUTION_ENV) {
    if (!VALID_AWS_PROFILE_RE.test(profile)) {
      throw new AwsOidcAuthError(`Invalid AWS_PROFILE name "${profile}"`, { errorKind: "configuration" });
    }
    const exporterSuffix = options.exportProfileCredentials
      ? `:exporter-${getCustomFunctionId(options.exportProfileCredentials)}`
      : "";
    const effectiveEnv = buildProfileChildEnv(env);
    const configSources = [
      effectiveEnv.HOME?.trim() ?? "",
      effectiveEnv.USERPROFILE?.trim() ?? "",
      effectiveEnv.AWS_CONFIG_FILE?.trim() ?? "",
      effectiveEnv.AWS_SHARED_CREDENTIALS_FILE?.trim() ?? "",
      effectiveEnv.AWS_SSO_CACHE_DIR?.trim() ?? "",
    ];
    const configScope = configSources.some(Boolean)
      ? `:cfg-${sha256Hex(configSources.join("\0")).slice(0, 12)}`
      : "";
    return `aws-profile:${profile}${exporterSuffix}${configScope}`;
  }
  return "ec2-imds-v2";
}

function resolveAwsCredentialSourceScope(
  env: NodeJS.ProcessEnv,
  options: Pick<AwsOidcAuthRuntimeOptions, "resolveCredentials" | "exportProfileCredentials"> = {},
): string {
  if (options.resolveCredentials) {
    return `custom-resolver:${getCustomFunctionId(options.resolveCredentials)}`;
  }
  const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
  if (accessKeyId && secretAccessKey) {
    const tokenHash = env.AWS_SESSION_TOKEN?.trim()
      ? sha256Hex(env.AWS_SESSION_TOKEN.trim()).slice(0, 12)
      : "no-session";
    return `env:${sha256Hex(accessKeyId).slice(0, 12)}:${tokenHash}`;
  }
  return resolveDefaultAwsCredentialCacheKey(env, options) ?? "ambient";
}

export async function resolveDefaultAwsRuntimeCredentials(
  _region: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: typeof fetch = fetch,
  nowMs: () => number = Date.now,
  options: {
    exportProfileCredentials?: AwsProfileCredentialExporter;
    forceRefresh?: boolean;
    quiet?: boolean;
  } = {},
): Promise<AwsRuntimeCredentials> {
  // 1. Ambient environment credentials (standard on AWS Lambda and explicit env exports)
  const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
  if (accessKeyId && secretAccessKey) {
    const sessionToken = env.AWS_SESSION_TOKEN?.trim();
    return {
      accessKeyId,
      secretAccessKey,
      ...(sessionToken ? { sessionToken } : {}),
    };
  }

  // 2. ECS Fargate / container task role credentials
  const relativeUri = env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI?.trim();
  const fullUri = env.AWS_CONTAINER_CREDENTIALS_FULL_URI?.trim();
  if (relativeUri || fullUri) {
    let url: string;
    if (relativeUri) {
      if (!relativeUri.startsWith("/")) {
        throw new AwsOidcAuthError("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI must start with /", {
          errorKind: "configuration",
        });
      }
      url = `http://169.254.170.2${relativeUri}`;
    } else {
      url = assertAllowedContainerCredentialsUrl(fullUri!).toString();
    }

    const cacheKey = resolveDefaultAwsCredentialCacheKey(env, options)!;
    const loaded = await getOrFetchCachedAwsCredentials(
      cacheKey,
      async () => {
        const headers: Record<string, string> = {};
        const authToken = env.AWS_CONTAINER_AUTHORIZATION_TOKEN?.trim();
        const authTokenFile = env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE?.trim();
        if (authToken) {
          headers.Authorization = authToken;
        } else if (authTokenFile) {
          headers.Authorization = readFileSync(authTokenFile, "utf8").trim();
        }

        const res = await fetchFn(url, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
        });
        if (!res.ok) {
          throw new AwsOidcAuthError(`ECS container credential endpoint failed with HTTP ${res.status}`, {
            status: res.status,
          });
        }
        return parseAwsCredentialsPayload(await res.json(), nowMs);
      },
      nowMs,
      options.forceRefresh ?? false,
    );
    return loaded.credentials;
  }

  // 3. Local development AWS CLI / AWS SSO profile (`AWS_PROFILE`, e.g. from Doppler dev or shell)
  const profile = env.AWS_PROFILE?.trim();
  if (profile && !env.AWS_LAMBDA_FUNCTION_NAME && !env.AWS_EXECUTION_ENV) {
    if (!VALID_AWS_PROFILE_RE.test(profile)) {
      throw new AwsOidcAuthError(`Invalid AWS_PROFILE name "${profile}"`, { errorKind: "configuration" });
    }
    const cacheKey = resolveDefaultAwsCredentialCacheKey(env, options)!;
    const exporter = options.exportProfileCredentials ?? defaultExportAwsProfileCredentials;
    const emitConsoleLogs = !options.quiet && !options.exportProfileCredentials;

    try {
      const loaded = await getOrFetchCachedAwsCredentials(
        cacheKey,
        async () => {
          const rawJson = await exporter(profile, env);
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(rawJson);
          } catch {
            throw new AwsOidcAuthError(
              `AWS_PROFILE "${profile}" returned invalid JSON from aws configure export-credentials`,
              { errorKind: "configuration" },
            );
          }
          return parseAwsCredentialsPayload(parsedJson, nowMs);
        },
        nowMs,
        options.forceRefresh ?? false,
      );
      if (awsProfileWarnedAtMs.has(profile)) {
        awsProfileWarnedAtMs.delete(profile);
        if (emitConsoleLogs) {
          console.info(`[aws-oidc] Local AWS_PROFILE="${profile}" session restored.`);
        }
      }
      return loaded.credentials;
    } catch (error) {
      if (error instanceof AwsOidcAuthError) throw error;
      const classified = classifyAwsProfileExportError(profile, error);
      if (emitConsoleLogs) {
        const now = nowMs();
        const lastWarned = awsProfileWarnedAtMs.get(profile);
        if (lastWarned === undefined || now - lastWarned >= PROFILE_WARN_COOLDOWN_MS) {
          awsProfileWarnedAtMs.set(profile, now);
          console.warn(`[aws-oidc] ${classified.message}`);
        }
      }
      throw new AwsOidcAuthError(classified.message, { errorKind: classified.errorKind });
    }
  }

  // 4. EC2 IMDSv2 fallback
  const imdsCacheKey = "ec2-imds-v2";
  try {
    const loaded = await getOrFetchCachedAwsCredentials(
      imdsCacheKey,
      async () => {
        const tokenRes = await fetchFn("http://169.254.169.254/latest/api/token", {
          method: "PUT",
          headers: { "X-aws-ec2-metadata-token-ttl-seconds": "21600" },
          signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
        });
        if (!tokenRes.ok) {
          throw new AwsOidcAuthError(`IMDSv2 token request failed with HTTP ${tokenRes.status}`, {
            status: tokenRes.status,
          });
        }
        const imdsToken = (await tokenRes.text()).trim();
        const roleRes = await fetchFn("http://169.254.169.254/latest/meta-data/iam/security-credentials/", {
          method: "GET",
          headers: { "X-aws-ec2-metadata-token": imdsToken },
          signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
        });
        if (!roleRes.ok) {
          throw new AwsOidcAuthError(`IMDSv2 role lookup failed with HTTP ${roleRes.status}`, {
            status: roleRes.status,
          });
        }
        const roleName = (await roleRes.text()).trim().split(/\r?\n/)[0]?.trim();
        if (!roleName) {
          throw new AwsOidcAuthError("IMDSv2 returned no IAM role name", { errorKind: "configuration" });
        }
        const credsRes = await fetchFn(
          `http://169.254.169.254/latest/meta-data/iam/security-credentials/${encodeURIComponent(roleName)}`,
          {
            method: "GET",
            headers: { "X-aws-ec2-metadata-token": imdsToken },
            signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
          },
        );
        if (!credsRes.ok) {
          throw new AwsOidcAuthError(`IMDSv2 credential fetch failed with HTTP ${credsRes.status}`, {
            status: credsRes.status,
          });
        }
        return parseAwsCredentialsPayload(await credsRes.json(), nowMs);
      },
      nowMs,
      options.forceRefresh ?? false,
    );
    return loaded.credentials;
  } catch (error) {
    if (error instanceof AwsOidcAuthError) throw error;
    throw new AwsOidcAuthError("AWS runtime credentials are unavailable for OIDC federation", {
      cause: error,
    });
  }
}

function unescapeXml(value: string): string {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", "\"")
    .replaceAll("&apos;", "'");
}

function extractXmlTag(xml: string, tagName: string): string | null {
  const match = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`).exec(xml);
  return match?.[1] ? unescapeXml(match[1].trim()) : null;
}

function extractSafeOAuthErrorCode(bodyText: string): string | undefined {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const topCode = typeof parsed.error === "string" ? parsed.error.trim() : "";
    if (topCode && SAFE_ERROR_CODE_RE.test(topCode)) {
      return topCode;
    }
    const nestedErr = parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
      ? parsed.error as Record<string, unknown>
      : null;
    const nestedStatus = typeof nestedErr?.status === "string" ? nestedErr.status.trim() : "";
    if (nestedStatus && SAFE_ERROR_CODE_RE.test(nestedStatus)) {
      return nestedStatus;
    }
    const nestedType = typeof nestedErr?.type === "string" ? nestedErr.type.trim() : "";
    if (nestedType && SAFE_ERROR_CODE_RE.test(nestedType)) {
      return nestedType;
    }
    const nestedCode = typeof nestedErr?.code === "string"
      ? nestedErr.code.trim()
      : typeof nestedErr?.code === "number"
        ? String(nestedErr.code)
        : "";
    if (nestedCode && SAFE_ERROR_CODE_RE.test(nestedCode)) {
      return nestedCode;
    }
  } catch {
    // Non-JSON response; never echo raw bodies or messages that might reflect assertions.
  }
  return undefined;
}

function sanitizeOAuthErrorSummary(status: number, bodyText: string): string {
  const code = extractSafeOAuthErrorCode(bodyText);
  return code ? `HTTP ${status}: ${code}` : `HTTP ${status}`;
}

function isStsExpiredCredentialError(status: number, code: string | null): boolean {
  if (status !== 400 && status !== 403) return false;
  return code === "ExpiredToken" || code === "ExpiredTokenException" || code === "InvalidClientTokenId";
}

export async function fetchAwsWebIdentityToken(input: {
  audience: string;
  region: string;
  signingAlgorithm: AwsOidcSigningAlgorithm;
  durationSeconds: number;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  resolveCredentials?: AwsRuntimeCredentialResolver;
  exportProfileCredentials?: AwsProfileCredentialExporter;
  nowMs?: () => number;
}): Promise<{ webIdentityToken: string; expiresAtMs: number }> {
  const env = input.env ?? process.env;
  const fetchFn = input.fetchFn ?? fetch;
  const nowMs = input.nowMs ?? Date.now;
  const stsUrl = `https://sts.${input.region}.amazonaws.com/`;
  const params = new URLSearchParams({
    Action: "GetWebIdentityToken",
    Version: "2011-06-15",
    "Audience.member.1": input.audience,
    DurationSeconds: String(input.durationSeconds),
    SigningAlgorithm: input.signingAlgorithm,
  });
  const body = params.toString();

  const sendAttempt = async () => {
    const credentials = input.resolveCredentials
      ? await input.resolveCredentials(input.region, env, fetchFn)
      : await resolveDefaultAwsRuntimeCredentials(input.region, env, fetchFn, nowMs, {
          ...(input.exportProfileCredentials ? { exportProfileCredentials: input.exportProfileCredentials } : {}),
        });
    const headers = signAwsStsRequest({
      url: stsUrl,
      region: input.region,
      body,
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      credentials,
      now: new Date(nowMs()),
    });
    const response = await fetchFn(stsUrl, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
    });
    return { response, xml: await response.text(), credentials };
  };

  let attempt = await sendAttempt();
  if (!attempt.response.ok) {
    const code = extractXmlTag(attempt.xml, "Code");
    if (!input.resolveCredentials && isStsExpiredCredentialError(attempt.response.status, code)) {
      const cacheKey = resolveDefaultAwsCredentialCacheKey(env, {
        ...(input.exportProfileCredentials ? { exportProfileCredentials: input.exportProfileCredentials } : {}),
      });
      if (cacheKey) {
        invalidateCachedAwsCredentialsIfMatching(cacheKey, attempt.credentials);
        attempt = await sendAttempt();
      }
    }
  }

  const { response, xml } = attempt;
  if (!response.ok) {
    const rawCode = extractXmlTag(xml, "Code")?.trim() ?? "";
    const safeCode = rawCode && SAFE_ERROR_CODE_RE.test(rawCode) ? rawCode : "";
    throw new AwsOidcAuthError(
      `AWS STS GetWebIdentityToken failed (HTTP ${response.status}${safeCode ? ` — ${safeCode}` : ""})`,
      { status: response.status, ...(safeCode ? { code: safeCode } : {}) },
    );
  }

  const webIdentityToken = extractXmlTag(xml, "WebIdentityToken");
  if (!webIdentityToken || webIdentityToken.split(".").length !== 3) {
    throw new AwsOidcAuthError("AWS STS GetWebIdentityToken response missing valid WebIdentityToken JWT");
  }
  const expirationRaw = extractXmlTag(xml, "Expiration");
  const parsedExpiration = expirationRaw ? Date.parse(expirationRaw) : Number.NaN;
  const expiresAtMs = Number.isFinite(parsedExpiration)
    ? parsedExpiration
    : nowMs() + input.durationSeconds * 1_000;
  return { webIdentityToken, expiresAtMs };
}

export function resolveOpenAIOidcConfig(env: NodeJS.ProcessEnv = process.env): OpenAIOidcConfig | null {
  const identityProviderId = env.OPENAI_IDENTITY_PROVIDER_ID?.trim();
  const serviceAccountId = env.OPENAI_SERVICE_ACCOUNT_ID?.trim();
  if (!identityProviderId || !serviceAccountId) return null;
  const tokenUrl = env.OPENAI_OAUTH_TOKEN_URL?.trim() || DEFAULT_OPENAI_OAUTH_TOKEN_URL;
  assertSecureEndpointUrl(tokenUrl, "OpenAI OAuth token");
  return {
    identityProviderId,
    serviceAccountId,
    audience: env.OPENAI_OIDC_AUDIENCE?.trim() || DEFAULT_OPENAI_OIDC_AUDIENCE,
    tokenUrl,
    region: resolveAwsRegion(env),
    signingAlgorithm: resolveSigningAlgorithm(env),
    durationSeconds: resolveDurationSeconds(env),
  };
}

export function resolveAnthropicOidcConfig(env: NodeJS.ProcessEnv = process.env): AnthropicOidcConfig | null {
  const federationRuleId = env.ANTHROPIC_FEDERATION_RULE_ID?.trim();
  const organizationId = env.ANTHROPIC_ORGANIZATION_ID?.trim();
  if (!federationRuleId || !organizationId) return null;
  const baseUrl = (env.ANTHROPIC_BASE_URL?.trim() || DEFAULT_ANTHROPIC_BASE_URL).replace(/\/+$/, "");
  assertSecureEndpointUrl(baseUrl, "Anthropic token");
  const serviceAccountId = env.ANTHROPIC_SERVICE_ACCOUNT_ID?.trim() || undefined;
  const workspaceId = env.ANTHROPIC_WORKSPACE_ID?.trim() || undefined;
  return {
    federationRuleId,
    organizationId,
    ...(serviceAccountId ? { serviceAccountId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    audience: env.ANTHROPIC_OIDC_AUDIENCE?.trim() || DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
    baseUrl,
    region: resolveAwsRegion(env),
    signingAlgorithm: resolveSigningAlgorithm(env),
    durationSeconds: resolveDurationSeconds(env),
  };
}

export function resolveGeminiOidcConfig(env: NodeJS.ProcessEnv = process.env): GeminiOidcConfig | null {
  const wifAudience = env.GEMINI_WIF_AUDIENCE?.trim();
  const projectId = env.GEMINI_WIF_PROJECT_ID?.trim();
  if (!wifAudience || !projectId) return null;
  const stsUrl = env.GEMINI_WIF_STS_URL?.trim() || DEFAULT_GEMINI_WIF_STS_URL;
  const iamCredentialsUrl = (
    env.GEMINI_WIF_IAM_CREDENTIALS_URL?.trim() || DEFAULT_GEMINI_WIF_IAM_CREDENTIALS_URL
  ).replace(/\/+$/, "");
  assertSecureEndpointUrl(stsUrl, "Google STS");
  assertSecureEndpointUrl(iamCredentialsUrl, "Google IAM Credentials");
  const serviceAccountEmail = env.GEMINI_WIF_SERVICE_ACCOUNT_EMAIL?.trim() || undefined;
  return {
    wifAudience,
    projectId,
    ...(serviceAccountEmail ? { serviceAccountEmail } : {}),
    oidcAudience: env.GEMINI_OIDC_AUDIENCE?.trim() || DEFAULT_GEMINI_OIDC_AUDIENCE,
    stsUrl,
    iamCredentialsUrl,
    scope: env.GEMINI_WIF_SCOPE?.trim() || DEFAULT_GEMINI_WIF_SCOPE,
    region: resolveAwsRegion(env),
    signingAlgorithm: resolveSigningAlgorithm(env),
    durationSeconds: resolveDurationSeconds(env),
  };
}

export function isOpenAIOidcConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.OPENAI_IDENTITY_PROVIDER_ID?.trim() && env.OPENAI_SERVICE_ACCOUNT_ID?.trim());
}

export function isAnthropicOidcConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.ANTHROPIC_FEDERATION_RULE_ID?.trim() && env.ANTHROPIC_ORGANIZATION_ID?.trim());
}

export function isGeminiOidcConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.GEMINI_WIF_AUDIENCE?.trim() && env.GEMINI_WIF_PROJECT_ID?.trim());
}

export function isOpenAIAuthConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return isOpenAIOidcConfigured(env) || Boolean(env.OPENAI_API_KEY?.trim());
}

export function isAnthropicAuthConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return isAnthropicOidcConfigured(env) || Boolean(env.ANTHROPIC_API_KEY?.trim());
}

export function isGeminiAuthConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return isGeminiOidcConfigured(env) || Boolean(env.GEMINI_API_KEY?.trim());
}

export function getOpenAIAuthSource(env: NodeJS.ProcessEnv = process.env): string | null {
  if (isOpenAIOidcConfigured(env)) return "aws-oidc-wif";
  if (env.OPENAI_API_KEY?.trim()) return "OPENAI_API_KEY";
  return null;
}

export function getAnthropicAuthSource(env: NodeJS.ProcessEnv = process.env): string | null {
  if (isAnthropicOidcConfigured(env)) return "aws-oidc-wif";
  if (env.ANTHROPIC_API_KEY?.trim()) return "ANTHROPIC_API_KEY";
  return null;
}

export function getGeminiAuthSource(env: NodeJS.ProcessEnv = process.env): string | null {
  if (isGeminiOidcConfigured(env)) return "aws-oidc-wif";
  if (env.GEMINI_API_KEY?.trim()) return "GEMINI_API_KEY";
  return null;
}

function buildCachedToken(token: string, expiresAtMs: number, nowMs: number): CachedProviderToken {
  const ttlMs = Math.max(0, expiresAtMs - nowMs);
  const marginMs = Math.min(DEFAULT_REFRESH_MARGIN_MS, Math.floor(ttlMs / 2));
  return {
    token,
    expiresAtMs,
    refreshAtMs: expiresAtMs - marginMs,
  };
}

async function getOrMintCachedToken(
  cacheKey: string,
  mint: () => Promise<CachedProviderToken>,
  nowMs: () => number,
  forceRefresh = false,
): Promise<CachedProviderToken> {
  if (!forceRefresh) {
    const cached = providerTokenCache.get(cacheKey);
    if (cached && nowMs() < cached.refreshAtMs) {
      return cached;
    }
  } else {
    providerTokenCache.delete(cacheKey);
  }
  const existingFlight = providerTokenInFlight.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const generation = (providerTokenGeneration.get(cacheKey) ?? 0) + 1;
  providerTokenGeneration.set(cacheKey, generation);
  const flight = (async () => {
    const minted = await mint();
    if (providerTokenGeneration.get(cacheKey) === generation) {
      providerTokenCache.set(cacheKey, minted);
    }
    return minted;
  })();
  providerTokenInFlight.set(cacheKey, flight);
  try {
    return await flight;
  } finally {
    if (providerTokenInFlight.get(cacheKey) === flight) {
      providerTokenInFlight.delete(cacheKey);
    }
  }
}

function invalidateCachedTokenIfMatching(cacheKey: string, failedToken: string): void {
  const current = providerTokenCache.get(cacheKey);
  if (current?.token === failedToken) {
    providerTokenCache.delete(cacheKey);
  }
}

function openAICacheKey(config: OpenAIOidcConfig, credentialSourceScope: string): string {
  return `openai:${credentialSourceScope}:${config.region}:${config.tokenUrl}:${config.audience}:${config.identityProviderId}:${config.serviceAccountId}`;
}

function anthropicCacheKey(config: AnthropicOidcConfig, credentialSourceScope: string): string {
  return `anthropic:${credentialSourceScope}:${config.region}:${config.baseUrl}:${config.audience}:${config.organizationId}:${config.federationRuleId}:${config.serviceAccountId ?? ""}:${config.workspaceId ?? ""}`;
}

function geminiCacheKey(config: GeminiOidcConfig, credentialSourceScope: string): string {
  return `gemini:${credentialSourceScope}:${config.region}:${config.stsUrl}:${config.iamCredentialsUrl}:${config.oidcAudience}:${config.wifAudience}:${config.projectId}:${config.serviceAccountEmail ?? ""}:${config.scope}`;
}

export async function mintOpenAIOidcToken(
  config: OpenAIOidcConfig,
  options: AwsOidcAuthRuntimeOptions & { forceRefresh?: boolean } = {},
): Promise<CachedProviderToken> {
  const env = options.env ?? process.env;
  const fetchFn = options.fetchFn ?? fetch;
  const nowMs = options.nowMs ?? Date.now;
  const cacheKey = openAICacheKey(config, resolveAwsCredentialSourceScope(env, options));

  return getOrMintCachedToken(
    cacheKey,
    async () => {
      const { webIdentityToken } = await fetchAwsWebIdentityToken({
        audience: config.audience,
        region: config.region,
        signingAlgorithm: config.signingAlgorithm,
        durationSeconds: config.durationSeconds,
        env,
        fetchFn,
        resolveCredentials: options.resolveCredentials,
        exportProfileCredentials: options.exportProfileCredentials,
        nowMs,
      });

      const response = await fetchFn(config.tokenUrl, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
          subject_token: webIdentityToken,
          identity_provider_id: config.identityProviderId,
          service_account_id: config.serviceAccountId,
        }),
        signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
      });

      const bodyText = await response.text();
      if (!response.ok) {
        const errorCode = extractSafeOAuthErrorCode(bodyText);
        throw new AwsOidcAuthError(
          `OpenAI OIDC token exchange failed (${sanitizeOAuthErrorSummary(response.status, bodyText)})`,
          { status: response.status, ...(errorCode ? { code: errorCode } : {}) },
        );
      }

      let parsed: Record<string, unknown>;
      try {
        const value = JSON.parse(bodyText) as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("Non-object JSON");
        }
        parsed = value as Record<string, unknown>;
      } catch {
        throw new AwsOidcAuthError("OpenAI OIDC token exchange returned invalid JSON");
      }

      const accessToken = typeof parsed.access_token === "string" ? parsed.access_token.trim() : "";
      const expiresIn = Number(parsed.expires_in);
      if (!accessToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
        throw new AwsOidcAuthError("OpenAI OIDC token exchange response missing access_token or expires_in");
      }

      const currentMs = nowMs();
      return buildCachedToken(accessToken, currentMs + Math.min(expiresIn, 3600) * 1_000, currentMs);
    },
    nowMs,
    options.forceRefresh ?? false,
  );
}

export async function mintAnthropicOidcToken(
  config: AnthropicOidcConfig,
  options: AwsOidcAuthRuntimeOptions & { forceRefresh?: boolean } = {},
): Promise<CachedProviderToken> {
  const env = options.env ?? process.env;
  const fetchFn = options.fetchFn ?? fetch;
  const nowMs = options.nowMs ?? Date.now;
  const cacheKey = anthropicCacheKey(config, resolveAwsCredentialSourceScope(env, options));

  return getOrMintCachedToken(
    cacheKey,
    async () => {
      const { webIdentityToken } = await fetchAwsWebIdentityToken({
        audience: config.audience,
        region: config.region,
        signingAlgorithm: config.signingAlgorithm,
        durationSeconds: config.durationSeconds,
        env,
        fetchFn,
        resolveCredentials: options.resolveCredentials,
        exportProfileCredentials: options.exportProfileCredentials,
        nowMs,
      });

      const payload: Record<string, string> = {
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: webIdentityToken,
        federation_rule_id: config.federationRuleId,
        organization_id: config.organizationId,
      };
      if (config.serviceAccountId) payload.service_account_id = config.serviceAccountId;
      if (config.workspaceId) payload.workspace_id = config.workspaceId;

      const response = await fetchFn(`${config.baseUrl}${ANTHROPIC_TOKEN_PATH}`, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          "anthropic-beta": `${ANTHROPIC_OAUTH_API_BETA_HEADER},${ANTHROPIC_FEDERATION_BETA_HEADER}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
      });

      const bodyText = await response.text();
      if (!response.ok) {
        const errorCode = extractSafeOAuthErrorCode(bodyText);
        throw new AwsOidcAuthError(
          `Anthropic OIDC token exchange failed (${sanitizeOAuthErrorSummary(response.status, bodyText)})`,
          { status: response.status, ...(errorCode ? { code: errorCode } : {}) },
        );
      }

      let parsed: Record<string, unknown>;
      try {
        const value = JSON.parse(bodyText) as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("Non-object JSON");
        }
        parsed = value as Record<string, unknown>;
      } catch {
        throw new AwsOidcAuthError("Anthropic OIDC token exchange returned invalid JSON");
      }

      const accessToken = typeof parsed.access_token === "string" ? parsed.access_token.trim() : "";
      const expiresIn = Number(parsed.expires_in);
      if (!accessToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
        throw new AwsOidcAuthError("Anthropic OIDC token exchange response missing access_token or expires_in");
      }

      const currentMs = nowMs();
      return buildCachedToken(accessToken, currentMs + expiresIn * 1_000, currentMs);
    },
    nowMs,
    options.forceRefresh ?? false,
  );
}

export async function mintGeminiOidcToken(
  config: GeminiOidcConfig,
  options: AwsOidcAuthRuntimeOptions & { forceRefresh?: boolean } = {},
): Promise<CachedProviderToken> {
  const env = options.env ?? process.env;
  const fetchFn = options.fetchFn ?? fetch;
  const nowMs = options.nowMs ?? Date.now;
  const cacheKey = geminiCacheKey(config, resolveAwsCredentialSourceScope(env, options));

  return getOrMintCachedToken(
    cacheKey,
    async () => {
      const { webIdentityToken } = await fetchAwsWebIdentityToken({
        audience: config.oidcAudience,
        region: config.region,
        signingAlgorithm: config.signingAlgorithm,
        durationSeconds: config.durationSeconds,
        env,
        fetchFn,
        resolveCredentials: options.resolveCredentials,
        exportProfileCredentials: options.exportProfileCredentials,
        nowMs,
      });

      const parsedScopes = config.scope
        .split(/[\s,]+/)
        .map((entry) => entry.trim())
        .filter(Boolean);
      const effectiveScopes = parsedScopes.length > 0
        ? parsedScopes
        : [GCP_STS_IMPERSONATION_SCOPE];

      const stsResponse = await fetchFn(config.stsUrl, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
          audience: config.wifAudience,
          scope: config.serviceAccountEmail ? GCP_STS_IMPERSONATION_SCOPE : effectiveScopes.join(" "),
          requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
          subjectToken: webIdentityToken,
          subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
        }),
        signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
      });

      const stsBodyText = await stsResponse.text();
      if (!stsResponse.ok) {
        const errorCode = extractSafeOAuthErrorCode(stsBodyText);
        throw new AwsOidcAuthError(
          `Google Cloud STS token exchange failed (${sanitizeOAuthErrorSummary(stsResponse.status, stsBodyText)})`,
          { status: stsResponse.status, ...(errorCode ? { code: errorCode } : {}) },
        );
      }

      let stsParsed: Record<string, unknown>;
      try {
        const value = JSON.parse(stsBodyText) as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("Non-object JSON");
        }
        stsParsed = value as Record<string, unknown>;
      } catch {
        throw new AwsOidcAuthError("Google Cloud STS token exchange returned invalid JSON");
      }

      const federatedToken = typeof stsParsed.access_token === "string" ? stsParsed.access_token.trim() : "";
      const stsExpiresIn = Number(stsParsed.expires_in);
      if (!federatedToken || !Number.isFinite(stsExpiresIn) || stsExpiresIn <= 0) {
        throw new AwsOidcAuthError("Google Cloud STS response missing access_token or expires_in");
      }

      if (!config.serviceAccountEmail) {
        const currentMs = nowMs();
        return buildCachedToken(federatedToken, currentMs + stsExpiresIn * 1_000, currentMs);
      }

      const impersonationUrl = `${config.iamCredentialsUrl}/v1/projects/-/serviceAccounts/${encodeURIComponent(config.serviceAccountEmail)}:generateAccessToken`;
      const saResponse = await fetchFn(impersonationUrl, {
        method: "POST",
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${federatedToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          scope: effectiveScopes,
          lifetime: "3600s",
        }),
        signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
      });

      const saBodyText = await saResponse.text();
      if (!saResponse.ok) {
        const errorCode = extractSafeOAuthErrorCode(saBodyText);
        throw new AwsOidcAuthError(
          `Google IAM Credentials generateAccessToken failed (${sanitizeOAuthErrorSummary(saResponse.status, saBodyText)})`,
          { status: saResponse.status, ...(errorCode ? { code: errorCode } : {}) },
        );
      }

      let saParsed: Record<string, unknown>;
      try {
        const value = JSON.parse(saBodyText) as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("Non-object JSON");
        }
        saParsed = value as Record<string, unknown>;
      } catch {
        throw new AwsOidcAuthError("Google IAM Credentials generateAccessToken returned invalid JSON");
      }

      const accessToken = typeof saParsed.accessToken === "string" ? saParsed.accessToken.trim() : "";
      const expireTime = typeof saParsed.expireTime === "string" ? Date.parse(saParsed.expireTime) : Number.NaN;
      if (!accessToken) {
        throw new AwsOidcAuthError("Google IAM Credentials response missing accessToken");
      }
      const currentMs = nowMs();
      const expiresAtMs = Number.isFinite(expireTime) ? expireTime : currentMs + 3600 * 1_000;
      return buildCachedToken(accessToken, expiresAtMs, currentMs);
    },
    nowMs,
    options.forceRefresh ?? false,
  );
}

/**
 * Returns an `@anthropic-ai/sdk` AccessTokenProvider backed by AWS STS
 * GetWebIdentityToken + Anthropic OIDC federation. Pass as `credentials` with
 * `apiKey: null` so the SDK natively handles `Authorization: Bearer`,
 * `anthropic-beta: oauth-2025-04-20`, caching, and 401 refresh.
 */
export function createAnthropicOidcAccessTokenProvider(
  config: AnthropicOidcConfig,
  options: AwsOidcAuthRuntimeOptions = {},
): AccessTokenProvider {
  const env = options.env ?? process.env;
  let lastIssued: { token: string; cacheKey: string } | null = null;
  return async (opts): Promise<AccessToken> => {
    const cacheKey = anthropicCacheKey(config, resolveAwsCredentialSourceScope(env, options));
    if (opts?.forceRefresh) {
      if (lastIssued && lastIssued.cacheKey === cacheKey) {
        invalidateCachedTokenIfMatching(cacheKey, lastIssued.token);
      } else {
        providerTokenCache.delete(cacheKey);
      }
    }
    const scope = activePreDispatchAuthScope.getStore();
    const isFirstAttempt = !opts?.forceRefresh;
    let cached: { token: string; expiresAtMs: number };
    try {
      cached = await awaitAbortableOidcAuth(
        mintAnthropicOidcToken(config, options),
        scope?.signal,
        { beforeProviderDispatch: isFirstAttempt },
      );
    } catch (error) {
      wrapPreDispatchAuthError(error, isFirstAttempt);
    }
    if (scope?.signal?.aborted) {
      const abortErr = new AwsOidcAuthError("Provider authentication aborted before dispatch", {
        cause: scope.signal.reason,
        beforeProviderDispatch: isFirstAttempt,
        aborted: true,
      });
      if (isFirstAttempt) scope.recordPreDispatchFailure(abortErr);
      throw abortErr;
    }
    lastIssued = { token: cached.token, cacheKey };
    return {
      token: cached.token,
      expiresAt: Math.floor(cached.expiresAtMs / 1_000),
    };
  };
}

/**
 * Auth-only single 401 replay transport wrapper for `@anthropic-ai/sdk` WIF clients.
 * Always injects the latest shared OIDC Bearer token (so the SDK's internal token cache
 * cannot keep re-sending an invalidated token on subsequent requests), preserves `maxRetries: 0`
 * (no generic 5xx/429/network retries for durable attempts), and replays once on 401.
 */
export function createAnthropicOidcFetch(
  config: AnthropicOidcConfig,
  baseFetch: typeof fetch = fetch,
  options: AwsOidcAuthRuntimeOptions & { onTokenUsed?: (token: string) => void } = {},
): typeof fetch {
  const env = options.env ?? process.env;
  const authFetch = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const canRetry = input instanceof Request
      ? input.body === null || !input.bodyUsed
      : isReplayableInitBody(init?.body);
    const retryClone: Parameters<typeof fetch>[0] | null =
      canRetry && input instanceof Request
        ? (input.clone() as unknown as Parameters<typeof fetch>[0])
        : null;

    const sendWithCurrentToken = async (
      reqInput: Parameters<typeof fetch>[0],
      isFirstAttempt: boolean,
    ): Promise<{ response: Response; token: string; cacheKey: string }> => {
      const scope = activePreDispatchAuthScope.getStore();
      const reqSignal =
        init?.signal ?? (reqInput instanceof Request ? reqInput.signal : undefined) ?? scope?.signal;
      const cacheKey = anthropicCacheKey(config, resolveAwsCredentialSourceScope(env, options));
      let minted: { token: string; expiresAtMs: number };
      try {
        minted = await awaitAbortableOidcAuth(
          mintAnthropicOidcToken(config, options),
          reqSignal,
          { beforeProviderDispatch: isFirstAttempt },
        );
      } catch (error) {
        wrapPreDispatchAuthError(error, isFirstAttempt);
      }
      if (reqSignal?.aborted) {
        const abortErr = new AwsOidcAuthError("Provider authentication aborted before dispatch", {
          cause: reqSignal.reason,
          beforeProviderDispatch: isFirstAttempt,
          aborted: true,
        });
        if (isFirstAttempt) scope?.recordPreDispatchFailure(abortErr);
        throw abortErr;
      }
      options.onTokenUsed?.(minted.token);
      if (reqInput instanceof Request) {
        const headers = cloneRequestHeaders(reqInput, init);
        headers.set("Authorization", `Bearer ${minted.token}`);
        const nextReq = new Request(reqInput, { ...init, headers });
        return { response: await baseFetch(nextReq), token: minted.token, cacheKey };
      }
      const headers = mergePlainHeaders(init?.headers, { Authorization: `Bearer ${minted.token}` });
      return {
        response: await baseFetch(reqInput, { ...init, headers }),
        token: minted.token,
        cacheKey,
      };
    };

    const first = await sendWithCurrentToken(input, true);
    if (first.response.status !== 401 || !canRetry) {
      return first.response;
    }

    await first.response.body?.cancel().catch(() => undefined);
    invalidateCachedTokenIfMatching(first.cacheKey, first.token);
    const secondInput = retryClone ?? input;
    const second = await sendWithCurrentToken(secondInput, false);
    return second.response;
  };
  return authFetch as typeof fetch;
}

export async function resolveOpenAIAuthHeaders(
  options: AwsOidcAuthRuntimeOptions & { apiKey?: string; forceRefresh?: boolean } = {},
): Promise<ProviderAuthResolution | null> {
  const explicitKey = options.apiKey?.trim();
  if (explicitKey && explicitKey !== OPENAI_WIF_SENTINEL_API_KEY) {
    return {
      mode: "api-key",
      source: "explicit",
      headers: { Authorization: `Bearer ${explicitKey}` },
      secretValues: [explicitKey],
      token: explicitKey,
    };
  }
  const env = options.env ?? process.env;
  const oidcConfig = resolveOpenAIOidcConfig(env);
  if (oidcConfig) {
    const minted = await mintOpenAIOidcToken(oidcConfig, options);
    return {
      mode: "aws-oidc-wif",
      source: "aws-oidc-wif",
      headers: { Authorization: `Bearer ${minted.token}` },
      secretValues: [minted.token],
      token: minted.token,
    };
  }
  const envKey = env.OPENAI_API_KEY?.trim();
  if (!envKey) return null;
  return {
    mode: "api-key",
    source: "OPENAI_API_KEY",
    headers: { Authorization: `Bearer ${envKey}` },
    secretValues: [envKey],
    token: envKey,
  };
}

export async function resolveGeminiAuthHeaders(
  options: AwsOidcAuthRuntimeOptions & { apiKey?: string; forceRefresh?: boolean } = {},
): Promise<ProviderAuthResolution | null> {
  const explicitKey = options.apiKey?.trim();
  if (explicitKey && explicitKey !== GEMINI_WIF_SENTINEL_API_KEY) {
    return {
      mode: "api-key",
      source: "explicit",
      headers: { "x-goog-api-key": explicitKey },
      secretValues: [explicitKey],
      token: explicitKey,
    };
  }
  const env = options.env ?? process.env;
  const oidcConfig = resolveGeminiOidcConfig(env);
  if (oidcConfig) {
    const minted = await mintGeminiOidcToken(oidcConfig, options);
    return {
      mode: "aws-oidc-wif",
      source: "aws-oidc-wif",
      headers: {
        Authorization: `Bearer ${minted.token}`,
        "x-goog-user-project": oidcConfig.projectId,
      },
      secretValues: [minted.token],
      token: minted.token,
    };
  }
  const envKey = env.GEMINI_API_KEY?.trim();
  if (!envKey) return null;
  return {
    mode: "api-key",
    source: "GEMINI_API_KEY",
    headers: { "x-goog-api-key": envKey },
    secretValues: [envKey],
    token: envKey,
  };
}

function isReplayableInitBody(body: RequestInit["body"]): boolean {
  if (body === undefined || body === null) return true;
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) return false;
  return true;
}

function cloneRequestHeaders(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
): Headers {
  if (init?.headers !== undefined) {
    return new Headers(init.headers);
  }
  if (input instanceof Request) {
    return new Headers(input.headers);
  }
  return new Headers();
}

function mergePlainHeaders(
  existing: RequestInit["headers"],
  updates: Record<string, string>,
  deletes: readonly string[] = [],
): Record<string, string> {
  const result: Record<string, string> = {};
  const deleteSet = new Set(deletes.map((k) => k.toLowerCase()));
  const updateLowerSet = new Set(Object.keys(updates).map((k) => k.toLowerCase()));
  const addEntry = (key: string, value: string) => {
    const lower = key.toLowerCase();
    if (deleteSet.has(lower) || updateLowerSet.has(lower)) return;
    result[key] = value;
  };
  if (existing instanceof Headers) {
    existing.forEach((value, key) => addEntry(key, value));
  } else if (Array.isArray(existing)) {
    for (const [key, value] of existing) {
      if (key !== undefined && value !== undefined) addEntry(key, value);
    }
  } else if (existing && typeof existing === "object") {
    for (const [key, value] of Object.entries(existing)) {
      if (typeof value === "string") addEntry(key, value);
    }
  }
  for (const [key, value] of Object.entries(updates)) {
    result[key] = value;
  }
  return result;
}

function stripSentinelQueryKey(urlString: string, sentinel: string): string {
  try {
    const parsed = new URL(urlString);
    if (parsed.searchParams.get("key") === sentinel) {
      parsed.searchParams.delete("key");
      return parsed.toString();
    }
  } catch {
    // Preserve unparseable URL strings as-is.
  }
  return urlString;
}

function assertCanonicalOpenAIDestination(input: Parameters<typeof fetch>[0]): void {
  const rawUrl = typeof input === "string"
    ? input
    : input instanceof URL
      ? input.toString()
      : input.url;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    const err = new AwsOidcAuthError("Refusing OpenAI WIF request to unparseable destination URL", {
      errorKind: "configuration",
      beforeProviderDispatch: true,
    });
    activePreDispatchAuthScope.getStore()?.recordPreDispatchFailure(err);
    throw err;
  }
  if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "api.openai.com") {
    const err = new AwsOidcAuthError(
      "Refusing to send OpenAI WIF Bearer token to non-canonical OpenAI endpoint",
      { errorKind: "configuration", beforeProviderDispatch: true },
    );
    activePreDispatchAuthScope.getStore()?.recordPreDispatchFailure(err);
    throw err;
  }
}

/**
 * Wraps `fetch` so every outgoing OpenAI request carries a fresh short-lived
 * AWS OIDC-exchanged Bearer token (with single 401 refresh retry).
 */
export function createOpenAIOidcFetch(
  config: OpenAIOidcConfig,
  baseFetch: typeof fetch = fetch,
  options: AwsOidcAuthRuntimeOptions & { onTokenUsed?: (token: string) => void } = {},
): typeof fetch {
  const env = options.env ?? process.env;
  const authFetch = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    assertCanonicalOpenAIDestination(input);
    const canRetry = input instanceof Request
      ? input.body === null || !input.bodyUsed
      : isReplayableInitBody(init?.body);
    const retryClone: Parameters<typeof fetch>[0] | null =
      canRetry && input instanceof Request
        ? (input.clone() as unknown as Parameters<typeof fetch>[0])
        : null;

    const sendWithToken = async (
      reqInput: Parameters<typeof fetch>[0],
      isFirstAttempt: boolean,
    ): Promise<{ response: Response; token: string; cacheKey: string }> => {
      const scope = activePreDispatchAuthScope.getStore();
      const reqSignal =
        init?.signal ?? (reqInput instanceof Request ? reqInput.signal : undefined) ?? scope?.signal;
      const cacheKey = openAICacheKey(config, resolveAwsCredentialSourceScope(env, options));
      let minted: { token: string; expiresAtMs: number };
      try {
        minted = await awaitAbortableOidcAuth(
          mintOpenAIOidcToken(config, options),
          reqSignal,
          { beforeProviderDispatch: isFirstAttempt },
        );
      } catch (error) {
        wrapPreDispatchAuthError(error, isFirstAttempt);
      }
      if (reqSignal?.aborted) {
        const abortErr = new AwsOidcAuthError("Provider authentication aborted before dispatch", {
          cause: reqSignal.reason,
          beforeProviderDispatch: isFirstAttempt,
          aborted: true,
        });
        if (isFirstAttempt) scope?.recordPreDispatchFailure(abortErr);
        throw abortErr;
      }
      options.onTokenUsed?.(minted.token);
      if (reqInput instanceof Request) {
        const headers = cloneRequestHeaders(reqInput, init);
        headers.set("Authorization", `Bearer ${minted.token}`);
        const nextReq = new Request(reqInput, { ...init, headers });
        return { response: await baseFetch(nextReq), token: minted.token, cacheKey };
      }
      const headers = mergePlainHeaders(init?.headers, { Authorization: `Bearer ${minted.token}` });
      return {
        response: await baseFetch(reqInput, { ...init, headers }),
        token: minted.token,
        cacheKey,
      };
    };

    const first = await sendWithToken(input, true);
    if (first.response.status !== 401 || !canRetry) {
      return first.response;
    }

    await first.response.body?.cancel().catch(() => undefined);
    invalidateCachedTokenIfMatching(first.cacheKey, first.token);
    const secondInput = retryClone ?? input;
    const second = await sendWithToken(secondInput, false);
    return second.response;
  };
  return authFetch as typeof fetch;
}

/**
 * Wraps `fetch` so every outgoing Gemini request carries a fresh GCP OAuth
 * Bearer token + `x-goog-user-project` header (stripping any sentinel
 * `x-goog-api-key` header or `?key=` param, with single 401 refresh retry).
 */
export function createGeminiOidcFetch(
  config: GeminiOidcConfig,
  baseFetch: typeof fetch = fetch,
  options: AwsOidcAuthRuntimeOptions & { onTokenUsed?: (token: string) => void } = {},
): typeof fetch {
  const env = options.env ?? process.env;
  const authFetch = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const canRetry = input instanceof Request
      ? input.body === null || !input.bodyUsed
      : isReplayableInitBody(init?.body);
    const retryClone: Parameters<typeof fetch>[0] | null =
      canRetry && input instanceof Request
        ? (input.clone() as unknown as Parameters<typeof fetch>[0])
        : null;

    const sendWithToken = async (
      reqInput: Parameters<typeof fetch>[0],
      isFirstAttempt: boolean,
    ): Promise<{ response: Response; token: string; cacheKey: string }> => {
      const scope = activePreDispatchAuthScope.getStore();
      const reqSignal =
        init?.signal ?? (reqInput instanceof Request ? reqInput.signal : undefined) ?? scope?.signal;
      const cacheKey = geminiCacheKey(config, resolveAwsCredentialSourceScope(env, options));
      let minted: { token: string; expiresAtMs: number };
      try {
        minted = await awaitAbortableOidcAuth(
          mintGeminiOidcToken(config, options),
          reqSignal,
          { beforeProviderDispatch: isFirstAttempt },
        );
      } catch (error) {
        wrapPreDispatchAuthError(error, isFirstAttempt);
      }
      if (reqSignal?.aborted) {
        const abortErr = new AwsOidcAuthError("Provider authentication aborted before dispatch", {
          cause: reqSignal.reason,
          beforeProviderDispatch: isFirstAttempt,
          aborted: true,
        });
        if (isFirstAttempt) scope?.recordPreDispatchFailure(abortErr);
        throw abortErr;
      }
      options.onTokenUsed?.(minted.token);

      if (reqInput instanceof Request) {
        const headers = cloneRequestHeaders(reqInput, init);
        headers.delete("x-goog-api-key");
        headers.set("Authorization", `Bearer ${minted.token}`);
        headers.set("x-goog-user-project", config.projectId);
        const cleanedUrl = stripSentinelQueryKey(reqInput.url, GEMINI_WIF_SENTINEL_API_KEY);
        const nextReq = cleanedUrl === reqInput.url
          ? new Request(reqInput, { ...init, headers })
          : new Request(cleanedUrl, {
              method: init?.method ?? reqInput.method,
              headers,
              body: init?.body !== undefined ? init.body : reqInput.body,
              signal: init?.signal ?? reqInput.signal,
            });
        return { response: await baseFetch(nextReq), token: minted.token, cacheKey };
      }

      const headers = mergePlainHeaders(
        init?.headers,
        {
          Authorization: `Bearer ${minted.token}`,
          "x-goog-user-project": config.projectId,
        },
        ["x-goog-api-key"],
      );
      const rawUrl = reqInput instanceof URL ? reqInput.toString() : reqInput;
      const cleanedUrl = stripSentinelQueryKey(rawUrl, GEMINI_WIF_SENTINEL_API_KEY);
      return {
        response: await baseFetch(cleanedUrl, { ...init, headers }),
        token: minted.token,
        cacheKey,
      };
    };

    const first = await sendWithToken(input, true);
    if (first.response.status !== 401 || !canRetry) {
      return first.response;
    }

    await first.response.body?.cancel().catch(() => undefined);
    invalidateCachedTokenIfMatching(first.cacheKey, first.token);
    const secondInput = retryClone ?? input;
    const second = await sendWithToken(secondInput, false);
    return second.response;
  };
  return authFetch as typeof fetch;
}

/**
 * Executes a single HTTP request to OpenAI with either explicit API key,
 * AWS OIDC WIF (with single 401 token refresh), or `OPENAI_API_KEY` env fallback.
 */
export async function fetchWithOpenAIAuth(
  input: string | URL,
  init: RequestInit,
  options: AwsOidcAuthRuntimeOptions & { apiKey?: string; baseFetch?: typeof fetch } = {},
): Promise<Response> {
  const baseFetch = options.baseFetch ?? fetch;
  const explicitKey = options.apiKey?.trim();
  const env = options.env ?? process.env;
  if (!explicitKey || explicitKey === OPENAI_WIF_SENTINEL_API_KEY) {
    const oidcConfig = resolveOpenAIOidcConfig(env);
    if (oidcConfig) {
      const authFetch = createOpenAIOidcFetch(oidcConfig, baseFetch, options);
      return authFetch(input, init);
    }
  }
  const auth = await resolveOpenAIAuthHeaders(options);
  if (!auth) {
    throw new AwsOidcAuthError("OpenAI credentials are not configured", { errorKind: "configuration" });
  }
  const headers = mergePlainHeaders(init.headers, auth.headers);
  return baseFetch(input, { ...init, headers });
}

/**
 * Executes a single HTTP request to Gemini (`generativelanguage.googleapis.com`)
 * with either explicit API key, AWS OIDC WIF (with single 401 token refresh),
 * or `GEMINI_API_KEY` env fallback.
 */
export async function fetchWithGeminiAuth(
  input: string | URL,
  init: RequestInit,
  options: AwsOidcAuthRuntimeOptions & { apiKey?: string; baseFetch?: typeof fetch } = {},
): Promise<Response> {
  const baseFetch = options.baseFetch ?? fetch;
  const explicitKey = options.apiKey?.trim();
  const env = options.env ?? process.env;
  if (!explicitKey || explicitKey === GEMINI_WIF_SENTINEL_API_KEY) {
    const oidcConfig = resolveGeminiOidcConfig(env);
    if (oidcConfig) {
      const authFetch = createGeminiOidcFetch(oidcConfig, baseFetch, options);
      return authFetch(input, init);
    }
  }
  const auth = await resolveGeminiAuthHeaders(options);
  if (!auth) {
    throw new AwsOidcAuthError("Gemini credentials are not configured", { errorKind: "configuration" });
  }
  const headers = mergePlainHeaders(init.headers, auth.headers);
  return baseFetch(input, { ...init, headers });
}

/**
 * Best-effort startup check for local development using `AWS_PROFILE` (e.g. AWS SSO).
 * No-op on AWS Lambda / ECS / ambient key runtimes or when no WIF providers are configured.
 * Never throws; logs a concise ready status or an actionable `aws sso login` prompt.
 */
export async function checkLocalAwsOidcProfileOnStartup(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    exportProfileCredentials?: AwsProfileCredentialExporter;
    fetchFn?: typeof fetch;
    nowMs?: () => number;
    logger?: Pick<Console, "info" | "warn">;
  } = {},
): Promise<LocalAwsOidcStartupStatus> {
  const logger = options.logger ?? console;
  const nowMs = options.nowMs ?? Date.now;
  const providers: Array<"openai" | "anthropic" | "gemini"> = [];

  try {
    if (resolveOpenAIOidcConfig(env)) providers.push("openai");
  } catch {
    // Ignore invalid endpoint config during advisory startup check.
  }
  try {
    if (resolveAnthropicOidcConfig(env)) providers.push("anthropic");
  } catch {
    // Ignore invalid endpoint config during advisory startup check.
  }
  try {
    if (resolveGeminiOidcConfig(env)) providers.push("gemini");
  } catch {
    // Ignore invalid endpoint config during advisory startup check.
  }

  if (providers.length === 0) {
    return {
      checked: false,
      ok: true,
      providers,
      detail: "No AWS OIDC WIF providers configured",
    };
  }

  const hasRuntimeAwsCreds = Boolean(
    (env.AWS_ACCESS_KEY_ID?.trim() && env.AWS_SECRET_ACCESS_KEY?.trim())
    || env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI?.trim()
    || env.AWS_CONTAINER_CREDENTIALS_FULL_URI?.trim()
    || env.AWS_LAMBDA_FUNCTION_NAME?.trim()
    || env.AWS_EXECUTION_ENV?.trim(),
  );
  if (hasRuntimeAwsCreds) {
    return {
      checked: false,
      ok: true,
      providers,
      detail: "Using ambient AWS runtime credentials",
    };
  }

  const profile = env.AWS_PROFILE?.trim();
  if (!profile) {
    const detail = `WIF is configured (${providers.join(", ")}) without AWS_PROFILE or ambient AWS credentials. Set AWS_PROFILE=<profile> (e.g. in Doppler) and run 'aws sso login' for localhost.`;
    if (process.platform === "darwin" || env.NODE_ENV !== "production") {
      logger.warn(`[aws-oidc] ${detail}`);
    }
    return { checked: true, ok: false, providers, detail };
  }

  try {
    await resolveDefaultAwsRuntimeCredentials(
      resolveAwsRegion(env),
      env,
      options.fetchFn ?? fetch,
      nowMs,
      {
        ...(options.exportProfileCredentials ? { exportProfileCredentials: options.exportProfileCredentials } : {}),
        quiet: true,
      },
    );
    const profileCacheKey = resolveDefaultAwsCredentialCacheKey(env, {
      ...(options.exportProfileCredentials ? { exportProfileCredentials: options.exportProfileCredentials } : {}),
    });
    const cached = profileCacheKey ? awsCredentialCache.get(profileCacheKey) : undefined;
    const expiresAtMs = cached?.expiresAtMs;
    const remaining = expiresAtMs !== undefined ? formatRemainingDuration(Math.max(0, expiresAtMs - nowMs())) : "active";
    const detail = `Local AWS_PROFILE="${profile}" ready for WIF (${providers.join(", ")}; session expires in ${remaining})`;
    logger.info(`[aws-oidc] ${detail}`);
    return {
      checked: true,
      ok: true,
      providers,
      profile,
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      detail,
    };
  } catch (error) {
    awsProfileWarnedAtMs.set(profile, nowMs());
    const message = error instanceof Error ? error.message : String(error);
    const detail = `Local AWS_PROFILE="${profile}" needs attention for WIF (${providers.join(", ")}): ${message} (no server restart needed after login)`;
    logger.warn(`[aws-oidc] ${detail}`);
    return {
      checked: true,
      ok: false,
      providers,
      profile,
      detail,
    };
  }
}
