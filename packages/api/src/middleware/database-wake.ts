import { AsyncLocalStorage } from "node:async_hooks";
import type { Context, MiddlewareHandler } from "hono";
import {
  isServerlessDatabaseWakeEnabled,
  isTransientDatabaseWakeError,
  waitForDatabaseReady,
  type DrizzleDB,
} from "../db/index.js";
import { markApiFailure } from "./request-diagnostics.js";
import { isCloudAuthStateActive } from "../lib/aws-dynamodb-auth-state.js";

export const DATABASE_WAKING_ERROR_CODE = "database_waking";
export const DATABASE_WAKING_RETRY_AFTER_SECONDS = 3;
export const DATABASE_STATE_HEADER = "X-House-Db-State";
export const AUTH_STATE_UNAVAILABLE_ERROR_CODE = "AUTH_STATE_UNAVAILABLE";
export const AUTH_STATE_UNAVAILABLE_RETRY_AFTER_SECONDS = 2;

export type DatabaseWakeState = "warm" | "waking" | "cold";
export type DatabaseWakeUserAgentClass = "bot" | "ssr" | "browser" | "mcp" | "other";

export interface DatabaseWakeTelemetryEvent {
  trigger: "middleware" | "deferred_miss";
  dbState: "woken" | "warm" | "waking_503";
  method: string;
  route: string;
  queryKeys: string[];
  hasAuth: boolean;
  hasRefreshCookie: boolean;
  uaClass: DatabaseWakeUserAgentClass;
  durationMs: number;
}

interface ActiveWakeRequestContext {
  method: string;
  route: string;
  queryKeys: string[];
  hasAuth: boolean;
  hasRefreshCookie: boolean;
  uaClass: DatabaseWakeUserAgentClass;
  onEnsureReady?: (state: "warm" | "woken") => void;
}

const activeWakeRequestStorage = new AsyncLocalStorage<ActiveWakeRequestContext>();

/**
 * Endpoints that do not depend on PostgreSQL must stay zero-DB so Lambda
 * readiness checks, wake-status probes, stateless WS tickets, OAuth discovery
 * metadata, and the 5-minute wakeup-outbox sweep never wake a 0-ACU Aurora cluster.
 */
const DATABASE_WAKE_BYPASS_PATHS = new Set([
  "/",
  "/health",
  "/api/health",
  "/api/config",
  "/api/wake-status",
  "/api/ws-ticket",
  "/api/uploads/local",
  "/api/internal/lambda-sqs-events",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
]);

/**
 * Projection-backed endpoints bypass proactive DB wake so cache hits never
 * touch PostgreSQL and never wake a 0-ACU Aurora cluster. On a cache miss,
 * the route explicitly invokes `controller.ensureReady()` before reading
 * PostgreSQL (automatically logging a `deferred_miss` `[db-wake]` event via
 * the active request's AsyncLocalStorage context).
 */
export function isDeferredDatabaseWakePath(
  path: string,
  queryView?: string | null,
  method = "GET",
  hasAuth = false,
  hasCursor = false,
  hasCampaignCookie = false,
): boolean {
  // When DynamoDB auth state is configured, browser auth validation/refresh/logout,
  // global logged-in shell reads/retain, MCP OAuth token/authorize/register/revoke/introspect,
  // and MCP JSON-RPC handshake/static tools run at 0 ACU and wake Aurora lazily only on
  // cache miss or DB-backed writes/tool execution.
  if (isCloudAuthStateActive()) {
    if (
      (method === "GET" && (
        path === "/api/auth/me"
        || path === "/api/admin/puzzler/access"
        || path === "/api/moderation/pending-count"
        || path === "/api/billing/production-tasks"
        || path === "/api/account/next-actions"
        || path === "/api/agent-learning/eligible-inputs"
      ))
      || (method === "POST" && (
        path === "/api/auth/refresh"
        || path === "/api/auth/logout"
        || path === "/api/attribution/retain"
        || path === "/api/oauth/mcp/register"
        || path === "/api/oauth/mcp/authorize"
        || path === "/api/oauth/mcp/token"
        || path === "/api/oauth/mcp/revoke"
        || path === "/api/oauth/mcp/introspect"
      ))
      || ((method === "GET" || method === "POST") && (path === "/mcp" || path === "/mcp/"))
    ) {
      return true;
    }
  }
  // Anonymous agent creation checks input validity, Turnstile human
  // verification, LLM config, and DynamoDB cooldown before touching
  // PostgreSQL; wake DB only when explicitly needed (or asynchronously via visual-design).
  if (
    method === "POST"
    && (
      path === "/api/agent-profiles/anonymous"
      || path === "/api/agent-profiles/anonymous/warm"
      || path === "/api/agent-profiles/anonymous/visual-design"
    )
  ) {
    return true;
  }
  // Stripe webhooks verify HMAC Stripe-Signature and livemode at 0 ACU before
  // lazily waking Aurora so forged or wrong-mode probes never wake a 0-ACU cluster.
  if (method === "POST" && path === "/api/webhooks/stripe") {
    return true;
  }
  // Auth signup/login entry points validate provider JWTs, Turnstile human
  // verification, DynamoDB campaign sessions, and S3 signup projections before
  // touching PostgreSQL so unverified probes/bots or campaign landings never wake Aurora.
  if (
    method === "POST"
    && (
      path === "/api/auth/signup-warm"
      || path === "/api/auth/signup-campaign/session"
      || path === "/api/auth/managed/create"
      || path === "/api/auth/login"
      || path === "/api/auth/farcaster/login"
    )
  ) {
    return true;
  }
  // Zero-DB watch progress, view counts, and moment reactions hit DynamoDB with
  // stateless JWT verification in AWS and only touch Postgres in local fallback.
  if (
    (method === "GET" || method === "POST" || method === "PUT")
    && (
      path === "/api/watch/view"
      || path === "/api/watch/moment-reaction"
      || path === "/api/watch/progress/batch"
      || /^\/api\/watch\/progress\/[^/]+$/.test(path)
    )
  ) {
    return true;
  }
  if (method !== "GET" && method !== "HEAD") return false;
  // Social-card metadata, full card reads, and card portraits check S3
  // completed-game projections first and wake PostgreSQL only on cache miss.
  if (
    /^\/api\/game-entries\/[^/]+$/.test(path)
    || /^\/api\/game-entries\/[^/]+\/card$/.test(path)
    || /^\/api\/game-entries\/[^/]+\/card\/portrait\/[^/]+$/.test(path)
  ) {
    return true;
  }
  // Public agent and user/player profile endpoints (including all pages of
  // cursor-paginated player history) check S3 read projections first so
  // ordinary profile views never wake a 0-ACU Aurora cluster.
  if (
    /^\/api\/public\/agents\/[^/]+(?:\/(?:card|art))?$/.test(path)
    || /^\/api\/players\/[^/]+(?:\/history)?$/.test(path)
  ) {
    return true;
  }
  // Public seasons, championships, leaderboard, award definitions, unified
  // game catalog/discovery listings, auth settings, and anonymous visitor
  // allowance check S3 / DynamoDB first.
  if (
    path === "/api/seasons"
    || path === "/api/seasons/bundle"
    || /^\/api\/seasons\/[^/]+(?:\/games)?$/.test(path)
    || /^\/api\/seasons\/[^/]+\/games\/[^/]+\/receipts$/.test(path)
    || /^\/api\/championships\/[^/]+$/.test(path)
    || path === "/api/games"
    || path === "/api/games/recently-finished"
    || path === "/api/homepage/scenes"
    || path === "/api/public-games/overview"
    || path === "/api/public-games/page"
    || path === "/api/public-games/preview"
    || path === "/api/werewolf"
    || path === "/api/werewolf-search"
    || path === "/api/postgame/trailers"
    || path === "/api/leaderboard"
    || path === "/api/free-queue/leaderboard"
    || path === "/api/award-definitions"
    || path === "/api/billing/catalog"
    || /^\/api\/awards\/(?:agents|accounts)\/[^/]+$/.test(path)
    || (path === "/api/free-queue" && !hasAuth)
    || /^\/api\/share-links\/[^/]+$/.test(path)
    || path === "/api/agent-profiles/anonymous"
    || /^\/api\/agent-profiles\/images\/[a-f0-9]{64}$/i.test(path)
    || /^\/api\/agent-profiles\/voice-samples\/[^/]+\/[^/]+$/.test(path)
    || path === "/api/auth/invite-required"
    || path === "/api/auth/signup-availability"
  ) {
    return true;
  }
  void hasCampaignCookie;
  // Completed public game viewer, replay, postgame, audio & media endpoints check S3 read projections first.
  if (
    /^\/api\/games\/[^/]+(?:\/(?:results|episode|cuts|alliances|retrospective|visual|transcript|presentation|replay-watch-frames|watch-intelligence|postgame\/(?:brief|jury|turning-points|highlights|media)|postgame\/players\/[^/]+\/summary|visual\/artifacts\/[^/]+|audio(?:\/[^/]+)?))?$/.test(path)
    || (!hasAuth && /^\/api\/games\/[^/]+\/assets(?:\/[^/]+(?:\/(?:content|download-url))?)?$/.test(path))
    || /^\/api\/werewolf\/[^/]+(?:\/(?:lobby|presentation|watch|watch-position|thinking|decisions|characters\/[^/]+|media\/[^/]+))?$/.test(path)
  ) {
    return true;
  }
  void queryView;
  void hasCursor;
  return false;
}

const AUTH_REQUIRED_EXACT_PATHS = new Set([
  "/api/auth/me",
  "/api/auth/refresh",
  "/api/auth/logout",
  "/api/auth/legal-acceptance",
  "/api/account",
  "/api/account/next-actions",
  "/api/attribution/retain",
  "/api/profile",
  "/api/provider-models",
  "/api/game-assets/capabilities",
  "/api/agent-profiles",
  "/api/agent-memory/badges",
  "/api/billing/wallet",
  "/api/billing/portal",
  "/api/billing/production-tasks",
  "/api/custom-games",
  "/api/discord/connection",
  "/mcp",
]);

const AUTH_REQUIRED_PREFIXES = [
  "/api/account/",
  "/api/admin/",
  "/api/player/",
  "/api/profile/",
  "/api/agent-learning/",
  "/api/billing/checkout/",
  "/api/custom-games/",
  "/api/moderation/",
  "/api/model-routing/",
  "/api/discord/",
  "/api/internal/discord/",
  "/api/game-asset-operations/",
  "/mcp/",
] as const;

function hasAuthorizationHeader(c: Context): boolean {
  const auth = c.req.header("Authorization");
  return typeof auth === "string" && auth.trim().length > 0;
}

function hasRefreshCookieHeader(c: Context): boolean {
  const cookie = c.req.header("Cookie");
  return typeof cookie === "string" && /\b(?:house_session_refresh|house_web_refresh)=/.test(cookie);
}

function hasSignupCampaignCookie(c: Context): boolean {
  const cookie = c.req.header("Cookie");
  return typeof cookie === "string" && /\bhouse_signup_campaign=/.test(cookie);
}

/**
 * Strictly credential-gated routes reject unauthenticated callers before
 * running any database query. Bypassing proactive DB wake when neither an
 * Authorization header nor a refresh cookie is present prevents internet
 * scanners and unauthenticated probes from waking 0-ACU Aurora.
 */
export function isUnauthenticatedCredentialRequiredRequest(c: Context): boolean {
  if (hasAuthorizationHeader(c) || hasRefreshCookieHeader(c)) {
    return false;
  }
  const path = c.req.path;
  if (AUTH_REQUIRED_EXACT_PATHS.has(path) || path === "/api/admin" || path === "/api/moderation") {
    return true;
  }
  if (AUTH_REQUIRED_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    return true;
  }
  if (
    path.startsWith("/api/agent-profiles/")
    && path !== "/api/agent-profiles/anonymous"
    && !path.startsWith("/api/agent-profiles/images/")
    && !path.startsWith("/api/agent-profiles/voice-samples/")
  ) {
    return true;
  }
  if (
    /^\/api\/games\/[^/]+\/cognitive-artifacts(?:\/[^/]+)?$/.test(path)
    || /^\/api\/games\/[^/]+\/cuts\/diagnostics$/.test(path)
    || /^\/api\/games\/[^/]+\/production-upgrade(?:\/quote)?$/.test(path)
    || /^\/api\/seasons\/[^/]+\/(?:agents\/[^/]+|export)$/.test(path)
  ) {
    return true;
  }
  return false;
}

function hasMatchedConcreteRoute(c: Context): boolean {
  const matched = c.req.matchedRoutes;
  if (!Array.isArray(matched) || matched.length === 0) return false;
  return matched.some((route) => route.method !== "ALL");
}

function resolveTelemetryRoute(c: Context): string {
  const matched = c.req.matchedRoutes;
  if (Array.isArray(matched)) {
    for (let i = 0; i < matched.length; i += 1) {
      const entry = matched[i];
      if (entry && entry.method !== "ALL" && entry.path) {
        return entry.path;
      }
    }
  }
  return "/unmatched";
}

function extractSafeQueryKeys(rawUrl: string): string[] {
  try {
    const url = new URL(rawUrl, "http://localhost");
    const keys = [...new Set(url.searchParams.keys())].sort();
    return keys.slice(0, 12);
  } catch {
    return [];
  }
}

export function classifyWakeUserAgent(userAgent: string | undefined): DatabaseWakeUserAgentClass {
  if (!userAgent) return "other";
  const ua = userAgent.toLowerCase();
  if (
    /bot|crawler|spider|slurp|facebookexternalhit|twitterbot|discordbot|whatsapp|telegrambot|linkedinbot|embedly|quora|pinterest|applebot|bingpreview|google-inspectiontool|ahrefs|semrush|mj12bot|dotbot|bytespider|gptbot|claudebot|anthropic-ai|oai-searchbot|perplexitybot|ccbot|yandex|duckduckbot|petalbot|headlesschrome|lighthouse|uptime|pingdom|datadog|statuscake|monitor/i.test(
      ua,
    )
  ) {
    return "bot";
  }
  if (/housewebssr|^node$|undici|next\.js|nextjs/i.test(ua)) {
    return "ssr";
  }
  if (/mcp|curl|bun\/|python|httpx|axios|got\//i.test(ua)) {
    return "mcp";
  }
  if (/mozilla\/|chrome\/|safari\/|firefox\/|edg\//i.test(ua)) {
    return "browser";
  }
  return "other";
}

function buildWakeRequestContext(c: Context): ActiveWakeRequestContext {
  return {
    method: c.req.method,
    route: resolveTelemetryRoute(c),
    queryKeys: extractSafeQueryKeys(c.req.url),
    hasAuth: hasAuthorizationHeader(c),
    hasRefreshCookie: hasRefreshCookieHeader(c),
    uaClass: classifyWakeUserAgent(c.req.header("User-Agent")),
  };
}

function defaultEmitWakeTelemetry(event: DatabaseWakeTelemetryEvent): void {
  console.info("[db-wake]", JSON.stringify(event));
}

/**
 * Default HTTP wake budget: covers typical 12-30s Aurora Serverless v2 0-ACU
 * resumes while finishing safely inside CloudFront's and Lambda's 60s timeout
 * (even after a ~4-5s Lambda cold init) so clients receive a structured 503
 * instead of an unhandled 500 or raw gateway timeout.
 */
export const DEFAULT_HTTP_DATABASE_WAKE_MAX_WAIT_MS = 42_000;

/**
 * Re-validate DB connectivity after 50s of inactivity inside a warm Lambda
 * container, staying safely below Aurora's 60s idle_session_timeout and 600s
 * auto-pause window while adding zero overhead to active traffic.
 */
export const DEFAULT_DATABASE_READY_STALE_AFTER_MS = 50_000;

export function databaseWakingResponse(c: Context, error: unknown): Response {
  markApiFailure(c, "app_unavailable", error);
  c.header("Retry-After", String(DATABASE_WAKING_RETRY_AFTER_SECONDS));
  c.header("Cache-Control", "no-store");
  c.header(DATABASE_STATE_HEADER, "waking");
  return c.json(
    {
      error: "The House is waking up. Please try again in a moment.",
      code: DATABASE_WAKING_ERROR_CODE,
      retryable: true,
    },
    503,
  );
}

export function authStateUnavailableResponse(c: Context, error: unknown): Response {
  markApiFailure(c, "app_unavailable", error);
  c.header("Retry-After", String(AUTH_STATE_UNAVAILABLE_RETRY_AFTER_SECONDS));
  c.header("Cache-Control", "private, no-store");
  return c.json(
    {
      error: "Authentication storage is temporarily unavailable. Please try again.",
      code: AUTH_STATE_UNAVAILABLE_ERROR_CODE,
      retryable: true,
    },
    503,
  );
}

export interface DatabaseWakeControllerOptions {
  enabled?: boolean;
  maxWaitMs?: number;
  staleAfterMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  attemptTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  waitForReady?: typeof waitForDatabaseReady;
  onWakeEvent?: (event: DatabaseWakeTelemetryEvent) => void;
  onDatabaseWoken?: () => void;
}

export interface DatabaseWakeStatus {
  enabled: boolean;
  db: DatabaseWakeState;
}

export interface DatabaseWakeController {
  middleware: MiddlewareHandler;
  ensureReady(): Promise<"warm" | "woken">;
  invalidate(): void;
  markReady(): void;
  status(): DatabaseWakeStatus;
}

/**
 * Coordinates on-demand Aurora Serverless v2 cold-wake probing for stateless
 * HTTP API Lambdas. Concurrent requests on the same instance coalesce onto one
 * readiness probe, non-DB paths stay zero-DB, and exhausted wake attempts
 * degrade cleanly to HTTP 503 (`database_waking`) rather than HTTP 500.
 */
export function createDatabaseWakeController(
  db: Pick<DrizzleDB, "execute">,
  options: DatabaseWakeControllerOptions = {},
): DatabaseWakeController {
  const enabled = options.enabled ?? isServerlessDatabaseWakeEnabled();
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_HTTP_DATABASE_WAKE_MAX_WAIT_MS;
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_DATABASE_READY_STALE_AFTER_MS;
  const now = options.now ?? (() => Date.now());
  const waitForReady = options.waitForReady ?? waitForDatabaseReady;
  const emitWakeEvent = options.onWakeEvent ?? defaultEmitWakeTelemetry;

  let lastReadyAt = 0;
  let inFlightWake: Promise<void> | null = null;

  const isWarm = (): boolean => lastReadyAt > 0 && now() - lastReadyAt < staleAfterMs;

  const markReady = () => {
    lastReadyAt = now();
  };

  const invalidate = () => {
    lastReadyAt = 0;
  };

  const status = (): DatabaseWakeStatus => {
    if (!enabled) return { enabled: false, db: "warm" };
    if (inFlightWake) return { enabled: true, db: "waking" };
    if (isWarm()) return { enabled: true, db: "warm" };
    return { enabled: true, db: "cold" };
  };

  const recordWakeTelemetry = (
    trigger: "middleware" | "deferred_miss",
    dbState: "woken" | "warm" | "waking_503",
    ctx: ActiveWakeRequestContext | undefined,
    startedAtMs: number,
  ) => {
    if (!enabled || !ctx) return;
    emitWakeEvent({
      trigger,
      dbState,
      method: ctx.method,
      route: ctx.route,
      queryKeys: ctx.queryKeys,
      hasAuth: ctx.hasAuth,
      hasRefreshCookie: ctx.hasRefreshCookie,
      uaClass: ctx.uaClass,
      durationMs: Math.max(0, Math.round(now() - startedAtMs)),
    });
  };

  const runEnsureReady = async (
    trigger: "middleware" | "deferred_miss",
    ctx?: ActiveWakeRequestContext,
  ): Promise<"warm" | "woken"> => {
    if (!enabled) {
      return "warm";
    }
    const startedAtMs = now();
    if (isWarm()) {
      recordWakeTelemetry(trigger, "warm", ctx, startedAtMs);
      return "warm";
    }
    try {
      if (!inFlightWake) {
        inFlightWake = waitForReady(db, {
          maxWaitMs,
          ...(options.initialDelayMs !== undefined ? { initialDelayMs: options.initialDelayMs } : {}),
          ...(options.maxDelayMs !== undefined ? { maxDelayMs: options.maxDelayMs } : {}),
          ...(options.attemptTimeoutMs !== undefined ? { attemptTimeoutMs: options.attemptTimeoutMs } : {}),
          ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
        })
          .then(() => {
            lastReadyAt = now();
            try {
              options.onDatabaseWoken?.();
            } catch {
              // Best-effort post-wake hook must never fail the waking request.
            }
          })
          .finally(() => {
            inFlightWake = null;
          });
      }
      await inFlightWake;
      recordWakeTelemetry(trigger, "woken", ctx, startedAtMs);
      return "woken";
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        recordWakeTelemetry(trigger, "waking_503", ctx, startedAtMs);
      }
      throw error;
    }
  };

  const ensureReady = async (): Promise<"warm" | "woken"> => {
    const ctx = activeWakeRequestStorage.getStore();
    const state = await runEnsureReady("deferred_miss", ctx);
    ctx?.onEnsureReady?.(state);
    return state;
  };

  const middleware: MiddlewareHandler = async (c, next) => {
    if (
      c.req.method === "OPTIONS"
      || DATABASE_WAKE_BYPASS_PATHS.has(c.req.path)
      || !hasMatchedConcreteRoute(c)
      || isUnauthenticatedCredentialRequiredRequest(c)
    ) {
      await next();
      return;
    }

    const reqCtx = buildWakeRequestContext(c);

    if (
      isDeferredDatabaseWakePath(
        c.req.path,
        c.req.query("view"),
        c.req.method,
        reqCtx.hasAuth,
        c.req.query("cursor") !== undefined,
        hasSignupCampaignCookie(c),
      )
    ) {
      let deferredDbState: "warm" | "woken" | null = null;
      const deferredCtx: ActiveWakeRequestContext = {
        ...reqCtx,
        onEnsureReady: (state) => {
          if (deferredDbState !== "woken") {
            deferredDbState = state;
          }
        },
      };
      await activeWakeRequestStorage.run(deferredCtx, () => next());
      if (!c.res.headers.has(DATABASE_STATE_HEADER)) {
        c.header(DATABASE_STATE_HEADER, deferredDbState ?? "bypassed");
      }
      if (c.error && isTransientDatabaseWakeError(c.error)) {
        invalidate();
      } else if (enabled && deferredDbState && !c.error && c.res.status < 500) {
        markReady();
      }
      return;
    }

    let dbState: "warm" | "woken" = "warm";
    if (enabled) {
      try {
        dbState = await runEnsureReady("middleware", reqCtx);
      } catch (error) {
        if (isTransientDatabaseWakeError(error)) {
          invalidate();
          return databaseWakingResponse(c, error);
        }
        throw error;
      }
    }

    c.header(DATABASE_STATE_HEADER, dbState);
    await activeWakeRequestStorage.run(reqCtx, () => next());

    if (c.error && isTransientDatabaseWakeError(c.error)) {
      invalidate();
    } else if (enabled && !c.error && c.res.status < 500) {
      markReady();
    }
  };

  return {
    middleware,
    ensureReady,
    invalidate,
    markReady,
    status,
  };
}
