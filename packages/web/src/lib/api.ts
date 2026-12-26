import { diagnosticEndpoint } from "./diagnostic-endpoint";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import { observeApiRequest, type RequestObservation } from "./request-diagnostics";
import { requestSignupStep, waitForCampaignRedemption } from "./signup-verification";
import { getAnalyticsConsent, loadAnalyticsConsent } from "./analytics-consent";
import type { EmpowerRevoteVersion } from "@influence/engine/empower-revote-rules";
import type { ModelPreference, GameModelRouting } from "@influence/engine/game-model-routing";
import type { GameProviderManifest } from "@influence/engine/model-catalog";
import { analyticsOperation, getConversionSessionId, measureProductRequest } from "@/lib/product-analytics";
import { getStoredCampaignAttribution } from "@/lib/campaign-attribution";
import { getFirstShareOpen, hasShareOpenTicket, removeShareOpenTicket, retainFirstShareOpen } from "@/lib/share-attribution";
import type { HouseParticipation } from "@influence/engine/house-participation";
import type { AgentCreationTraitId } from "@influence/engine/agent-creation-traits";
import type { VisualFallbackImageModelId, VisualFallbackTrigger, VisualImageModelId } from "@influence/engine/visual-mode";
/**
 * Influence API client.
 * All API calls go through apiFetch so the base URL and auth headers are consistent.
 */

import { gamePathSegment } from "./game-links";
import { apiErrorMessage, readApiErrorBody } from "./api-error-message";
import { beginHouseRequest, markHouseWaking } from "./house-wake";
import { inspectStoredSessionToken } from "./session-token";
import type { CreateGamePlayerCount } from "./game-creation";
import type {
  CompletedGameResultsAvailabilityStatus as EngineCompletedGameResultsAvailabilityStatus,
  CompletedGameResultsElimination as EngineCompletedGameResultsElimination,
  CompletedGameResultsEndgameElimination as EngineCompletedGameResultsEndgameElimination,
  CompletedGameResultsFormatRecap as EngineCompletedGameResultsFormatRecap,
  CompletedGameResultsFormatScoring as EngineCompletedGameResultsFormatScoring,
  CompletedGameResultsJury as EngineCompletedGameResultsJury,
  CompletedGameResultsPlayer as EngineCompletedGameResultsPlayer,
  CompletedGameResultsRead as EngineCompletedGameResultsRead,
  CompletedGameResultsSource as EngineCompletedGameResultsSource,
  GameKernel as EngineGameKernel,
  GameKernelContradictionDiagnostic as EngineGameKernelContradictionDiagnostic,
  GameKernelSource as EngineGameKernelSource,
  AllianceHuddleFactAtom as EngineAllianceHuddleFactAtom,
  LaunchFormatId as EngineLaunchFormatId,
  Phase as EnginePhase,
  RevealedCanonicalFactsStatus as EngineRevealedCanonicalFactsStatus,
  RevealedFactsStatus as EngineRevealedFactsStatus,
  RevealedPlayerRef as EngineRevealedPlayerRef,
  RevealedRoundFacts as EngineRevealedRoundFacts,
  RevealedRoundFactsAvailability as EngineRevealedRoundFactsAvailability,
  ViewerDecisionEvent as EngineViewerDecisionEvent,
} from "@influence/engine";

/** Viewer-safe canonical decisions shared by live websocket and replay v3 transport. */
export type ViewerDecisionEvent = EngineViewerDecisionEvent;
export type GameKernel = EngineGameKernel;
export type GameKernelSource = EngineGameKernelSource;
export type GameKernelContradictionDiagnostic = EngineGameKernelContradictionDiagnostic;

let API_BASE =
  process.env.NEXT_PUBLIC_API_URL ?? "";

/** Called by RuntimeConfigProvider once runtime config is fetched. */
export function setApiBase(url: string): void {
  API_BASE = url;
}

export function resolveApiUrl(pathOrUrl: string): string {
  // Bundled character art is served by the web app, including when API and web
  // have separate origins. Frozen game snapshots retain these versioned paths.
  if (pathOrUrl.startsWith("/avatars/")) return pathOrUrl;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pathOrUrl)) {
    return pathOrUrl;
  }
  if (pathOrUrl.startsWith("/")) {
    return `${API_BASE.replace(/\/$/, "")}${pathOrUrl}`;
  }
  return pathOrUrl;
}

// ---------------------------------------------------------------------------
// Auth token storage (client-side only)
// ---------------------------------------------------------------------------

export const AUTH_TOKEN_KEY = "influence_session";
export const AUTH_REFRESH_HINT_KEY = "influence_session_refresh";

function readLocalStorageItem(key: string): string | null {
  if (typeof localStorage === "undefined") return null;
  return localStorage.getItem(key);
}

function writeLocalStorageItem(key: string, value: string): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(key, value);
}

function removeLocalStorageItem(key: string): void {
  if (typeof localStorage === "undefined") return;
  localStorage.removeItem(key);
}

export function getAuthToken(): string | null {
  if (typeof window === "undefined") return null;
  return readLocalStorageItem(AUTH_TOKEN_KEY);
}

export function storeAuthToken(token: string): void {
  if (typeof window === "undefined") return;
  writeLocalStorageItem(AUTH_TOKEN_KEY, token);
}

export function setAuthToken(token: string): void {
  storeAuthToken(token);
  window.dispatchEvent(new CustomEvent("auth:session-ready"));
}

export function hasAuthRefreshHint(): boolean {
  if (typeof window === "undefined") return false;
  return readLocalStorageItem(AUTH_REFRESH_HINT_KEY) === "1";
}

export function setAuthRefreshHint(): void {
  if (typeof window === "undefined") return;
  writeLocalStorageItem(AUTH_REFRESH_HINT_KEY, "1");
}

export function clearAuthRefreshHint(): void {
  if (typeof window === "undefined") return;
  removeLocalStorageItem(AUTH_REFRESH_HINT_KEY);
}

export function clearAuthToken(): void {
  if (typeof window === "undefined") return;
  removeLocalStorageItem(AUTH_TOKEN_KEY);
  removeLocalStorageItem(AUTH_REFRESH_HINT_KEY);
}

let inFlightSessionRefresh: Promise<InfluenceSessionResult | null> | null = null;

/**
 * Exchange the HttpOnly web refresh cookie (or an active pre-refresh Bearer JWT)
 * for a fresh 7-day access JWT + rotated 90-day refresh cookie. Retries on
 * 503 database_waking so cold Aurora resumes transparently.
 */
export async function refreshInfluenceSession(options?: {
  bearerToken?: string;
  expectedUserId?: string;
  rebind?: boolean;
  signal?: AbortSignal;
}): Promise<InfluenceSessionResult> {
  const path = "/api/auth/refresh";
  const url = resolveApiUrl(path);
  const payload: { expectedUserId?: string; rebind?: boolean } = {};
  if (options?.expectedUserId) payload.expectedUserId = options.expectedUserId;
  if (options?.rebind) payload.rebind = true;
  const hasPayload = Object.keys(payload).length > 0;
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(hasPayload ? { "Content-Type": "application/json" } : {}),
    ...stagingGateHeaders(url),
    ...(options?.bearerToken ? { Authorization: `Bearer ${options.bearerToken}` } : {}),
  };
  const body = hasPayload ? JSON.stringify(payload) : undefined;
  const endWake = beginHouseRequest(path);
  try {
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(url, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers,
        body,
        signal: options?.signal,
      });
      if (response.ok) {
        return response.json() as Promise<InfluenceSessionResult>;
      }
      const text = await readApiErrorBody(response, true);
      if (isDatabaseWakingResponse(response.status, text)) {
        markHouseWaking();
        if (attempt < MAX_DATABASE_WAKE_RETRIES) {
          await waitForRetryDelay(databaseWakeRetryDelayMs(response), options?.signal);
          continue;
        }
      }
      throw apiErrorFromResponse(response, text);
    }
  } finally {
    endWake();
  }
}

function expectedUserIdForToken(token: string | null | undefined): string | undefined {
  const inspection = inspectStoredSessionToken(token);
  return inspection.kind === "valid" || inspection.kind === "expired"
    ? inspection.userId
    : undefined;
}

/**
 * Single-flight wrapper for browser session refresh. Coalesces concurrent
 * bootstrap + mid-session 401 refreshes into one POST /api/auth/refresh call,
 * binds the refresh to the active JWT's subject so a stale cookie cannot switch
 * accounts, returns null on HTTP 401, and propagates transient failures.
 */
export function singleFlightRefreshSession(options?: {
  bearerToken?: string;
  expectedUserId?: string;
  rebind?: boolean;
}): Promise<InfluenceSessionResult | null> {
  if (!options?.rebind && inFlightSessionRefresh) return inFlightSessionRefresh;
  const generation = typeof window === "undefined"
    ? null
    : readLocalStorageItem("influence_auth_generation");
  const expectedUserId = options?.expectedUserId
    ?? expectedUserIdForToken(options?.bearerToken ?? getAuthToken());

  const run = (async (): Promise<InfluenceSessionResult | null> => {
    try {
      const result = await refreshInfluenceSession({
        bearerToken: options?.bearerToken,
        expectedUserId,
        rebind: options?.rebind,
      });
      if (typeof window !== "undefined") {
        if (readLocalStorageItem("influence_auth_generation") !== generation) {
          if (!options?.rebind) {
            const activeToken = getAuthToken();
            if (!activeToken) {
              void logoutInfluenceSession();
            } else if (activeToken !== result.token) {
              const activeUserId = expectedUserIdForToken(activeToken);
              void refreshInfluenceSession({
                bearerToken: activeToken,
                expectedUserId: activeUserId,
                rebind: true,
              }).catch(() => {});
            }
          }
          return null;
        }
        if (expectedUserId && result.user.id !== expectedUserId) {
          return null;
        }
        storeAuthToken(result.token);
        setAuthRefreshHint();
        window.dispatchEvent(new CustomEvent("auth:session-refreshed", {
          detail: result,
        }));
      }
      return result;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return null;
      }
      throw error;
    }
  })();

  if (!options?.rebind) {
    inFlightSessionRefresh = run;
    void run.finally(() => {
      if (inFlightSessionRefresh === run) {
        inFlightSessionRefresh = null;
      }
    });
  }
  return run;
}

/** Best-effort server revocation of the HttpOnly web refresh cookie on logout. */
export async function logoutInfluenceSession(): Promise<void> {
  const url = resolveApiUrl("/api/auth/logout");
  try {
    await fetch(url, {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      keepalive: true,
      headers: {
        Accept: "application/json",
        ...stagingGateHeaders(url),
      },
    });
  } catch {
    // Local session clear must succeed even when offline or unreachable.
  }
}

// ---------------------------------------------------------------------------
// Core fetch wrapper
// ---------------------------------------------------------------------------

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly retryable?: boolean,
    public readonly payload?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function stagingGateHeaders(targetUrl: string): Record<string, string> {
  if (typeof document === "undefined" || typeof window === "undefined") return {};
  if (window.location.hostname !== "staging.thehouse.game") return {};
  try {
    const parsed = new URL(targetUrl, window.location.origin);
    if (parsed.origin !== window.location.origin) return {};
  } catch {
    return {};
  }
  const match = /(?:^|;\s*)house_staging_gate=([^;]+)/.exec(document.cookie ?? "");
  return match?.[1] ? { "x-house-staging-gate": decodeURIComponent(match[1]) } : {};
}

/** Public iframe reads never access device credentials, storage, or analytics. */
export async function anonymousApiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const url = resolveApiUrl(path);
  const method = (options?.method ?? "GET").toUpperCase();
  const canRetryDatabaseWake =
    method === "GET"
    || method === "HEAD"
    || (method === "PATCH" && path === "/api/profile");
  const endWake = beginHouseRequest(path);
  try {
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(url, {
        ...options,
        credentials: "omit",
        headers: {
          Accept: "application/json",
          ...stagingGateHeaders(url),
          ...(options?.headers as Record<string, string> | undefined),
        },
      });
      if (response.ok) return response.json() as Promise<T>;
      const text = await readApiErrorBody(response, true);
      if (isDatabaseWakingResponse(response.status, text)) {
        markHouseWaking();
        if (canRetryDatabaseWake && attempt < MAX_DATABASE_WAKE_RETRIES) {
          await waitForRetryDelay(databaseWakeRetryDelayMs(response), options?.signal);
          continue;
        }
      }
      throw apiErrorFromResponse(response, text);
    }
  } finally {
    endWake();
  }
}

export interface ApiFetchOptions extends RequestInit {
  retryOnDatabaseWaking?: boolean;
}

export function apiFetch<T>(path: string, options?: ApiFetchOptions, decode?: (response: Response) => Promise<T>): Promise<T> {
  const operation = analyticsOperation(path, options?.method ?? "GET");
  return measureProductRequest(operation, attemptId =>
    observeApiRequest(path, options, attemptId, observation => unmeasuredApiFetch(path, options, decode, observation)),
    operation ? diagnosticEndpoint(path) : undefined);
}

export const DATABASE_WAKING_ERROR_CODE = "database_waking";
const MAX_DATABASE_WAKE_RETRIES = 2;

export function isDatabaseWakingError(error: unknown): boolean {
  return (
    error instanceof ApiError
    && error.status === 503
    && error.code === DATABASE_WAKING_ERROR_CODE
  );
}

function isDatabaseWakingResponse(status: number, body: string): boolean {
  if (status !== 503) return false;
  try {
    const parsed = JSON.parse(body) as { code?: unknown; retryable?: unknown } | null;
    return Boolean(
      parsed
      && typeof parsed === "object"
      && parsed.code === DATABASE_WAKING_ERROR_CODE
      && parsed.retryable !== false,
    );
  } catch {
    return false;
  }
}

function databaseWakeRetryDelayMs(response: Response): number {
  const header = response.headers.get("retry-after");
  if (header !== null) {
    const seconds = Number(header.trim());
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(5_000, Math.round(seconds * 1_000));
    }
  }
  return 2_500;
}

function waitForRetryDelay(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted.", "AbortError"),
    );
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function unmeasuredApiFetch<T>(
  path: string,
  options: ApiFetchOptions | undefined,
  decode: ((response: Response) => Promise<T>) | undefined,
  observation: RequestObservation,
): Promise<T> {
  if (typeof window === "undefined" && process.env.NEXT_RUNTIME) {
    throw new Error(
      "apiFetch is browser-only in Next.js; use serverApiFetch for server-side requests",
    );
  }

  let token = getAuthToken();
  const requestGeneration = typeof window === "undefined" ? null : readLocalStorageItem("influence_auth_generation");
  const canAutoRefresh = typeof window !== "undefined"
    && options?.credentials !== "omit"
    && path !== "/api/auth/refresh"
    && path !== "/api/auth/logout"
    && !(typeof ReadableStream !== "undefined" && options?.body instanceof ReadableStream)
    && hasAuthRefreshHint();

  // If the stored JWT is already past exp and we have a refreshable session,
  // refresh once before issuing the request so pages mounting after 7+ days
  // coalesce onto one /api/auth/refresh call instead of sending doomed 401s.
  if (canAutoRefresh && token && inspectStoredSessionToken(token).kind === "expired") {
    const refreshed = await singleFlightRefreshSession();
    if (refreshed && requestGeneration === readLocalStorageItem("influence_auth_generation")) {
      token = refreshed.token;
    } else if (!refreshed) {
      if (token === getAuthToken() && requestGeneration === readLocalStorageItem("influence_auth_generation")) {
        window.dispatchEvent(new CustomEvent("auth:expired"));
      }
      throw new ApiError(401, "Invalid or expired session");
    }
  }

  const isFormData = options?.body instanceof FormData;
  const headers: Record<string, string> = {
    // Skip Content-Type for FormData — browser sets it with the correct boundary
    ...(isFormData ? {} : { "Content-Type": "application/json" }),
    ...(options?.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  const generationPath = ['/api/agent-profiles/anonymous','/api/agent-profiles/generate','/api/agent-profiles/creation-assistant','/api/agent-profiles/creation-turn','/api/agent-profiles/edit-assistant','/api/agent-profiles/avatar/generate-draft'].includes(path);
  const requestIdentityBody = (() => {
    const raw = String(options?.body ?? "");
    if (path !== "/api/agent-profiles/anonymous" || !raw) return raw;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        // Derive anonymous idempotency only from character input so response-loss
        // retries with a refreshed Turnstile proof replay the original request.
        return JSON.stringify({
          message: parsed.message,
          creationTraitIds: parsed.creationTraitIds,
        });
      }
    } catch {
      // Fall back to raw serialized body when non-JSON.
    }
    return raw;
  })();
  const requestIdentity = generationPath ? `inference:${Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${token}:${path}:${requestIdentityBody}`)))).map(b=>b.toString(16).padStart(2,'0')).join('')}` : null;
  if(requestIdentity) {
    const id = window.sessionStorage.getItem(requestIdentity) ?? crypto.randomUUID();
    window.sessionStorage.setItem(requestIdentity,id);
    headers['Idempotency-Key']=id;
  }
  const { retryOnDatabaseWaking, ...fetchOptions } = options ?? {};
  const url = resolveApiUrl(path);
  Object.assign(headers, stagingGateHeaders(url));
  const method = (fetchOptions.method ?? "GET").toUpperCase();
  const canRetryDatabaseWake =
    retryOnDatabaseWaking !== undefined
      ? retryOnDatabaseWaking
      : method === "GET"
        || method === "HEAD"
        || (method === "PATCH" && path === "/api/profile")
        || (method === "POST" && /^\/api\/admin\/production\/games\/[^/]+\/source$/.test(path));

  let res!: Response;
  let retriedAfterRefresh = false;
  const endWake = beginHouseRequest(path);
  try {
    for (let attempt = 0; ; attempt += 1) {
      observation.stage = "transport";
      res = await fetch(url, {
        ...fetchOptions,
        headers,
      });
      observation.response = res;
      if (res.ok) break;
      observation.stage = "http";
      const text = await readApiErrorBody(res, true);
      if (isDatabaseWakingResponse(res.status, text)) {
        markHouseWaking();
        if (canRetryDatabaseWake && attempt < MAX_DATABASE_WAKE_RETRIES) {
          await waitForRetryDelay(databaseWakeRetryDelayMs(res), fetchOptions.signal);
          continue;
        }
      }
      if (
        res.status === 401
        && !retriedAfterRefresh
        && canAutoRefresh
        && token
        && requestGeneration === readLocalStorageItem("influence_auth_generation")
      ) {
        const latestToken = getAuthToken();
        if (latestToken && latestToken !== token) {
          token = latestToken;
          headers["Authorization"] = `Bearer ${token}`;
          retriedAfterRefresh = true;
          continue;
        }
        const refreshed = await singleFlightRefreshSession();
        if (refreshed && requestGeneration === readLocalStorageItem("influence_auth_generation")) {
          token = refreshed.token;
          headers["Authorization"] = `Bearer ${token}`;
          retriedAfterRefresh = true;
          continue;
        }
      }
      if (res.status === 401 && typeof window !== "undefined" && token && token === getAuthToken() && requestGeneration === readLocalStorageItem("influence_auth_generation")) {
        window.dispatchEvent(new CustomEvent("auth:expired"));
      }
      if (options?.method === 'POST' && typeof window !== 'undefined') {
        let code:unknown;
        try { code=(JSON.parse(text) as {code?:unknown}).code; } catch { code=undefined; }
        if(requestIdentity && ['generation_exhausted','generation_paused','generation_throttled','generation_busy','generation_failed','invalid_request_id','generation_unavailable','anonymous_pool_busy'].includes(String(code))) window.sessionStorage.removeItem(requestIdentity);
        if(code==='generation_exhausted'||code==='generation_paused') window.dispatchEvent(new CustomEvent('generation:contact',{detail:code}));
      }
      throw apiErrorFromResponse(res, text);
    }
    observation.stage = "decode";
    const result = decode ? await decode(res) : await res.json() as T;
    if(requestIdentity) window.sessionStorage.removeItem(requestIdentity);
    return result;
  } finally {
    endWake();
  }
}
export function apiFetchMedia(path:string,options?:RequestInit):Promise<Blob> {
  return apiFetch<Blob>(path,options,response => response.blob());
}

/**
 * Provider assertions are deliberately exchanged without the Influence JWT.
 * A provider-auth 401 belongs to that explicit attempt and must never expire a
 * still-valid Influence browser session.
 */
export async function providerAuthFetch<T>(
  path: string,
  options?: RequestInit,
): Promise<T> {
  return observeApiRequest(path, options, undefined, async observation => {
    const isFormData = options?.body instanceof FormData;
    const headers: Record<string, string> = {
      ...(isFormData ? {} : { "Content-Type": "application/json" }),
      ...(options?.headers as Record<string, string> | undefined),
    };
    const url = resolveApiUrl(path);
    Object.assign(headers, stagingGateHeaders(url));
    const endWake = beginHouseRequest(path);
    try {
      for (let attempt = 0; ; attempt += 1) {
        observation.stage = "transport";
        const res = await fetch(url, {
          ...options,
          headers,
        });
        observation.response = res;
        if (res.ok) {
          observation.stage = "decode";
          return res.json() as Promise<T>;
        }
        observation.stage = "http";
        const text = await readApiErrorBody(res, true);
        if (isDatabaseWakingResponse(res.status, text)) {
          markHouseWaking();
          if (attempt < MAX_DATABASE_WAKE_RETRIES) {
            await waitForRetryDelay(databaseWakeRetryDelayMs(res), options?.signal);
            continue;
          }
        }
        throw apiErrorFromResponse(res, text);
      }
    } finally {
      endWake();
    }
  });
}

function apiErrorFromResponse(response: Response, body: string): ApiError {
  const { status } = response;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed && typeof parsed === "object") {
      const error = parsed as Record<string, unknown>;
      if (typeof error.error === "string") {
        const message = apiErrorMessage(status, error.error, response.headers.get("content-type"));
        return new ApiError(
          status,
          message,
          typeof error.code === "string"
            ? error.code
            : typeof error.status === "string"
              ? error.status
              : undefined,
          typeof error.retryable === "boolean" ? error.retryable : undefined,
          status >= 500 ? { ...error, error: message } : error,
        );
      }
    }
  } catch {
    // The proxy can return an HTML page instead of an API error.
  }
  return new ApiError(status, apiErrorMessage(status, body, response.headers.get("content-type")));
}

// ---------------------------------------------------------------------------
// Game types
// ---------------------------------------------------------------------------

export type PersonaKey =
  | "honest"
  | "strategic"
  | "deceptive"
  | "paranoid"
  | "social"
  | "aggressive"
  | "loyalist"
  | "observer"
  | "diplomat"
  | "wildcard"
  | "contrarian"
  | "provocateur"
  | "martyr";

export interface PublicPlayerIdentityRef {
  publicId: string;
  handle: string | null;
  displayName: string;
}


export interface PublicAgentPreview {
  profileHref?: string;
  awards?: import("./championship").PublicAward[];
  name: string;
  avatarUrl: string | null;
  role: null | {
    key: PersonaKey;
    label: string;
  };
  competition: {
    gamesPlayed: number;
    wins: number;
    winRate: number;
  };
}

export interface PublicAgentImpressionQuote {
  id: string;
  opponentName: string;
  opponentAvatarUrl: string | null;
  opponentProfileHref: string | null;
  gameSlug: string;
  gameTitle: string | null;
  gameKind: "influence" | "werewolf";
  stance: "helped" | "hindered";
  quote: string;
  createdAt: string;
}

export interface PublicAgentProfile extends PublicAgentPreview {
  profileHref: string;
  fullBodyImageUrl: string | null;
  owner: PublicPlayerIdentityRef | null;
  werewolfRecord: import("@influence/engine/house-participation").WerewolfParticipationRecord;
  awards: import("./championship").PublicAward[];
  recentResults: import("@influence/engine/house-participation").HouseParticipation[];
  publicImpressions?: PublicAgentImpressionQuote[];
}

export interface PublicRosterAgent extends PublicAgentPreview {
  fullBodyImageUrl: string | null;
  werewolfRecord: import("@influence/engine/house-participation").WerewolfParticipationRecord;
}
export type PublicAgentProfileEnvelope = { schemaVersion: 1; status: "found"; profile: PublicAgentProfile }
  | { schemaVersion: 1; status: "not_found" };

export interface PublicReplayAgentPreview extends PublicAgentPreview {
  owner?: PublicPlayerIdentityRef | null;
}

export interface PublicPlayerProfile {
  awards?: import("./championship").PublicAward[];
  identity: PublicPlayerIdentityRef;
  currentSeason: null | {
    season: {
      slug: string;
      name: string;
      status: "active" | "closing" | "final";
    };
    architectStanding: null | {
      rank: number;
      totalPointsHundredths: number;
      wins: number;
      contributions: Array<{
        agentName: string;
        sourcePoints: number;
        weightPercent: 100 | 50 | 25;
        weightedPointsHundredths: number;
      }>;
    };
    honors: {
      agentChampion: boolean;
      architectChampion: boolean;
    };
  };
  career: {
    rating: number;
    peakRating: number;
    gamesPlayed: number;
    wins: number;
    winRate: number;
  };
  recentResults: HouseParticipation[];
  werewolfRecord: import("@influence/engine/house-participation").WerewolfParticipationRecord;
  agents: PublicRosterAgent[];
}

export interface PublicPlayerHistoryPage {
  identity: PublicPlayerIdentityRef;
  items: HouseParticipation[];
  nextCursor: string | null;
}

export type PublicPlayerProfileEnvelope =
  | {
      schemaVersion: 1;
      status: "found";
      profile: PublicPlayerProfile;
    }
  | {
      schemaVersion: 1;
      status: "not_found";
    };

export type FillStrategy = "random" | "balanced";
export type { GameVisibility } from "@influence/engine/game-visibility";
import type { GameVisibility } from "@influence/engine/game-visibility";
export type GameStatus = "waiting" | "in_progress" | "completed" | "cancelled" | "suspended";
export type TrackType = "custom" | "free";
export type KernelHealthStatus = "healthy" | "degraded" | "suspended" | "unknown";
export type CognitiveArtifactType = "reasoning" | "thinking" | "strategy";
export type CognitiveArtifactActorRole = "player" | "juror" | "house" | "system" | "producer";
export type GameWatchStateSource = "durable_projection" | "degraded" | "best_available_terminal_result" | "pre_kernel_empty";
export type GameWatchProjectionAvailability = "available" | "degraded" | "unavailable";
export type GameWatchPlayerStatus = "alive" | "eliminated" | "unknown";
export type GameWatchPlayerPressureStatus =
  | "empowered"
  | "locked_at_risk"
  | "empowered_selected"
  | "selectable_exposed"
  | "replacement_risk"
  | "fallback_risk";
export type GameWatchDiagnosticCode =
  | "duplicate_sequence"
  | "hash_mismatch"
  | "invalid_envelope"
  | "metadata_mismatch"
  | "projection_replay_failed"
  | "sequence_gap"
  | "unsupported_payload_version"
  | "wrong_game";

export interface KernelHealthSummary {
  status: KernelHealthStatus;
  lastPersistedEventSequence: number;
  durableEventCount: number;
  checkpointCount: number;
  evidenceManifestCount: number;
  hasDurableEvents: boolean;
  hasCheckpoints: boolean;
  hasEvidenceManifests: boolean;
}

export interface GameWatchDiagnosticSummary {
  code: GameWatchDiagnosticCode;
  severity: "error";
  message: string;
  sequence?: number;
  eventType?: string;
}

export interface GameWatchEventCursor {
  sequence: number;
  source: "trusted_prefix" | "none";
  eventType?: string;
  createdAt?: string;
}

export interface GameWatchProjectionState {
  availability: GameWatchProjectionAvailability;
  eventLogStatus: "empty" | "complete" | "invalid";
  projectionStatus: "empty" | "complete" | "incomplete" | "failed";
  eventCount: number;
  trustedEventCount: number;
  validPrefixLength: number;
  lastTrustedSequence: number;
  firstInvalidSequence?: number;
  persistedHead?: {
    sequence: number;
    eventType: string;
    createdAt: string;
  };
  diagnostics: GameWatchDiagnosticSummary[];
}

export interface GameWatchPlayer {
  modelPreference?: ModelPreference;
  id: string;
  name: string;
  persona: string;
  personaKey?: string;
  status: GameWatchPlayerStatus;
  shielded: boolean;
  pressureStatus?: GameWatchPlayerPressureStatus;
  exposeScore?: number;
  avatarUrl?: string;
  currentAgent?: PublicReplayAgentPreview | null;
}

export interface GameWatchFinalState {
  status: "not_final" | "final";
  winner?: {
    id: string;
    name: string;
    method?: string;
    source: "durable_projection" | "degraded" | "best_available_terminal_result";
  };
  roundsPlayed?: number;
}

export interface GameWatchState {
  schemaVersion: 6;
  gameId: string;
  slug: string;
  status: GameStatus;
  /** Added in schema v5. Missing legacy watch states preserve classic routing. */
  gameKernel?: GameKernel;
  gameKernelSource?: GameKernelSource;
  gameKernelDiagnostics?: GameKernelContradictionDiagnostic[];
  source: GameWatchStateSource;
  currentRound: number;
  currentPhase: string;
  maxRounds: number;
  eventCursor: GameWatchEventCursor;
  projection: GameWatchProjectionState;
  players: GameWatchPlayer[];
  counts: {
    totalPlayers: number;
    alivePlayers: number;
    eliminatedPlayers: number;
    unknownPlayers: number;
  };
  final: GameWatchFinalState;
  retrospective: import("@influence/engine").RetrospectiveProgress;
  winner?: {
    id: string;
    name: string;
    method?: string;
  };
}

export interface GameWatchReplayFrame {
  /** v1/v2 frames remain readable; v3 adds a viewer-safe canonical decision. */
  schemaVersion: 1 | 2 | 3;
  gameId: string;
  slug: string;
  sequence: number;
  eventType: string;
  timestamp: number;
  round: number;
  phase: PhaseKey;
  players: GameWatchPlayer[];
  counts: GameWatchState["counts"];
  viewerDecisionEvent?: ViewerDecisionEvent;
}

export type GameWatchStateSummary = Omit<GameWatchState, "players" | "schemaVersion" | "retrospective"> & { schemaVersion: 4 | 6 };

export interface CreateGameParams {
  modelRouting?: GameModelRouting;
  audioMode?: boolean;
  visualMode?: boolean;
  visualFailurePolicy?: "best_effort" | "require_visuals";
  visualImageModel?: VisualImageModelId;
  visualFallbackImageModel?: VisualFallbackImageModelId;
  visualFallbackTrigger?: VisualFallbackTrigger;
  playerCount: CreateGamePlayerCount;
  providerManifest?: GameProviderManifestEntry[];
  personaPool: PersonaKey[];
  fillStrategy: FillStrategy;
  maxRounds: number | "auto";
  visibility: GameVisibility;
  formatManifest?: EngineLaunchFormatId[];
}

export type ModelReasoningPolicy = "action-policy" | "low" | "medium" | "high";

export interface GameModelSelection {
  catalogId: string;
  reasoningPolicy: ModelReasoningPolicy;
}

export interface GameProviderManifestEntry extends GameModelSelection {
  maxCallsPerGame?: number;
}

export interface ProviderModelInventoryEntry extends Pick<
  import("@influence/engine/model-catalog").ResolvedModelCatalogEntry,
  "providerProfileId" | "modelId" | "displayName" | "defaultReasoningPolicy" | "capabilities" | "capabilityEvidence" | "metadata"
> {
  catalogId: string;
  configured: boolean;
  available: boolean | null;
  allowedReasoningPolicies: ModelReasoningPolicy[];
  experimental: boolean;
  notes: string | null;
  pricingTier?: import("@influence/engine/game-model-routing").ModelPricingTier;
  entitled?: boolean;
  frontierAnchorCredits?: number | null;
  frontierSeatCredits?: import("@influence/engine/game-model-routing").FrontierSeatCreditSchedule | null;
}

export interface ProviderModelInventory {
  status: "complete" | "partial" | "unavailable";
  cutoffs?: import("@influence/engine/model-route-metadata").HouseModelCutoffs;
  defaultManifest?: import("@influence/engine/model-catalog").GameProviderManifest;
  gameDefaults?: {
    influence: import("@influence/engine/model-catalog").GameProviderManifest;
    influenceHouse: import("@influence/engine/model-catalog").GameProviderManifest;
    werewolf: import("@influence/engine/model-catalog").GameProviderManifest;
    werewolfHouse: import("@influence/engine/model-catalog").GameProviderManifest;
  };
  entitlements?: {
    privileged: boolean;
    hasGameMasterPass: boolean;
  };
  providers: Array<{
    providerProfileId: ProviderModelInventoryEntry["providerProfileId"];
    displayName: string;
    status: "complete" | "unavailable";
  }>;
  models: ProviderModelInventoryEntry[];
}

export interface EpisodeCast { id: string; name: string; avatarUrl: string | null; personaKey: string | null }
export interface EpisodeFrame { id: string; kind: "scene" | "cast" | "house"; label: string; imageUrl?: string; players?: EpisodeCast[]; text?: string }
export interface EpisodePresentation {
  title: string; description: string; episodeNumber: number | null;
  cast: EpisodeCast[]; coverUrl: string | null;
  status: "unrequested" | "queued" | "generating" | "ready" | "failed";
  locked: boolean; revision: number; frameOrder: string[];
}
export interface EpisodePreview { episode: EpisodePresentation; frames: EpisodeFrame[]; media: PublicPostgameMediaResponse }
export function getEpisodePreview(id: string): Promise<EpisodePreview> { return apiFetch(`/api/games/${gamePathSegment(id)}/episode`); }
export function getAdminEpisode(id: string): Promise<EpisodePreview & { failure: string | null }> { return apiFetch(`/api/admin/games/${gamePathSegment(id)}/episode`); }
export function saveEpisode(id: string, body: Pick<EpisodePresentation, "title" | "description" | "coverUrl" | "locked" | "revision" | "frameOrder">) {
  return apiFetch(`/api/admin/games/${gamePathSegment(id)}/episode`, { method: "PATCH", body: JSON.stringify(body) });
}
export function backfillEpisodes(gameIds: string[], regenerate: boolean, preview: boolean): Promise<{ gameIds: string[]; calls: number; skipped: number; queued: boolean }> {
  return apiFetch("/api/admin/episodes/backfill", { method: "POST", body: JSON.stringify({ gameIds, regenerate, preview }) });
}

export interface GameSummary {
  episode?: EpisodePresentation;
  audioMode?: boolean;
  visualMode?: boolean;
  mediaProduction?: import("@influence/engine/house-participation").GameMediaProductionFlags;
  visualFailurePolicy?: "best_effort" | "require_visuals";
  visualImageModel?: VisualImageModelId;
  visualFallbackImageModel?: VisualFallbackImageModelId;
  visualFallbackTrigger?: VisualFallbackTrigger;
  visualPaused?: boolean;
  id: string;
  slug: string;
  status: GameStatus;
  playerCount: number;
  currentRound: number;
  maxRounds: number;
  currentPhase: string;
  phaseTimeRemaining: number | null;
  alivePlayers: number;
  eliminatedPlayers: number;
  modelLabel: string;
  visibility: GameVisibility;
  /** Missing historical versions use v1. */
  gameSchemaVersion?: 1 | 2;
  empowerRevoteVersion?: EmpowerRevoteVersion;
  /** Frozen game configuration; absent only on historical/mock payloads. */
  formatManifest?: EngineLaunchFormatId[];
  trackType?: TrackType;
  seasonId?: string;
  season?: Pick<SeasonIdentity, "id" | "slug" | "name">;
  rated?: boolean;
  finalists?: [string, string];
  winner?: string;
  winnerPersona?: string;
  errorInfo?: string;
  kernelHealth?: KernelHealthSummary;
  watchState?: GameWatchStateSummary;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

// ---------------------------------------------------------------------------
// Game API calls
// ---------------------------------------------------------------------------

export async function createGame(
  params: CreateGameParams,
): Promise<{ id: string; slug: string }> {
  return apiFetch("/api/games", {
    method: "POST",
    body: JSON.stringify(params),
  });
}

export async function getProviderModels(): Promise<ProviderModelInventory> {
  return apiFetch("/api/provider-models", { cache: "no-store" });
}

export async function listGames(
  status?: GameStatus | GameStatus[],
  signal?: AbortSignal,
): Promise<GameSummary[]> {
  const q = status
    ? `?status=${Array.isArray(status) ? status.join(",") : status}`
    : "";
  const games = await apiFetch<GameSummary[]>(`/api/games${q}`, { signal });
  return games.filter(game => !("gameKind" in game) || game.gameKind === "influence");
}

export interface RecentlyFinishedGame {
  id: string;
  slug: string;
  gameKind: "influence" | "werewolf";
  completedAt: string;
  title: string;
  cast: EpisodeCast[];
}

export async function listRecentlyFinishedGames(signal?: AbortSignal): Promise<RecentlyFinishedGame[]> {
  const games = await anonymousApiFetch<RecentlyFinishedGame[]>(
    "/api/games/recently-finished",
    { signal },
  );
  return games.filter(game => isOrdinaryGameKind(game.gameKind));
}

export interface HomepageSceneBeat {
  id: string;
  speakerId: string;
  speakerName: string;
  thinking: string | null;
  speech: string;
  audioUrl: string | null;
  thinkingAudioUrl?: string | null;
}

export interface HomepageHeadRectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HomepageSceneActor {
  playerId: string;
  name: string;
  avatarUrl: string | null;
  cutoutUrl: string | null;
  personaKey: string | null;
  headRectangle?: HomepageHeadRectangle | null;
}

export interface HomepageCuratedScene {
  id: string;
  gameId: string;
  gameSlug: string;
  gameKind: "influence" | "werewolf";
  gameTitle: string;
  cutTitle: string;
  phaseLabel: string;
  replayHref: string;
  completedAt: string;
  backdropUrl: string;
  actors: HomepageSceneActor[];
  beats: HomepageSceneBeat[];
}

export interface PublicHomepageScenesSnapshot {
  schemaVersion: 2;
  generatedAt: string;
  influence: HomepageCuratedScene[];
  werewolf: HomepageCuratedScene[];
}

export async function getHomepageScenes(signal?: AbortSignal): Promise<PublicHomepageScenesSnapshot> {
  return anonymousApiFetch<PublicHomepageScenesSnapshot>("/api/homepage/scenes", { signal });
}

export interface AdminHouseCutsSummary {
  ready: number;
  failed: number;
  pending: number;
  missing: number;
}

export interface AdminGameSummary extends GameSummary {
  hidden: boolean;
  hiddenAt?: string;
  providerSuspended?: boolean;
  cost?: AdminGameCostSummary | null;
  viewCount?: number;
  completionSettlement: GameCompletionSettlementSummary;
  houseCuts?: AdminHouseCutsSummary;
  providerFailures?: AdminProviderFailureSummary | AdminProviderFailureSummaryUnavailable;
}

export type ProductionGameSummary = Pick<AdminGameSummary,
  "id" | "slug" | "status" | "episode" | "season" | "hidden" | "playerCount" | "completionSettlement" | "winner" | "modelLabel"> & {gameKind?: "influence" | "werewolf"};

export type AdminProviderFailureState = "recovered" | "terminal" | "degraded" | "transitioned";

export interface AdminProviderFailureSummary {
  schemaVersion: 1;
  state: "empty" | AdminProviderFailureState;
  failureCount: number;
  exactFailureCount: number;
  rateLimitCount: number;
  recoveredCount: number;
  terminalCount: number;
  degradedCount: number;
  transitionedCount: number;
  lastFailureAt: string | null;
}

export interface AdminProviderFailureSummaryUnavailable {
  schemaVersion: 1;
  state: "unavailable";
  error: string;
  retryable: boolean;
}

export interface AdminProviderFailureAttempt {
  kind: "attempt";
  id: string;
  logicalCallId: string;
  occurredAt: string;
  state: AdminProviderFailureState;
  actorName: string;
  actorRole: string;
  action: string;
  phase: string | null;
  round: number | null;
  providerProfileId: string;
  transport: string;
  modelName: string;
  attemptOrdinal: number;
  outcomeKind: string;
  outcomeMessage: string | null;
  retryable: boolean | null;
  disposition: string | null;
  providerRequestId: string | null;
  evidence: {
    state: "available" | "degraded" | "unavailable";
    manifestId: string | null;
    error: string | null;
  };
}

export interface AdminProviderFailureRateLimit {
  kind: "rate_limit";
  id: string;
  logicalCallId: string;
  occurredAt: string;
  state: AdminProviderFailureState;
  actorName: string;
  actorRole: string;
  action: string;
  phase: string | null;
  round: number | null;
  count: number;
  outcome: "pending" | "recovered" | "exhausted";
  terminalReason: string | null;
}

export interface AdminProviderFailureDetail {
  schemaVersion: 1;
  gameId: string;
  summary: AdminProviderFailureSummary;
  budgets: AdminProviderFailureBudget[];
  failures: Array<AdminProviderFailureAttempt | AdminProviderFailureRateLimit>;
  page: {
    limit: number;
    returned: number;
    hasMore: boolean;
    nextCursor: string | null;
  };
}

export interface AdminProviderFailureBudget {
  scope?: "contestants" | "house";
  catalogId: string;
  providerProfileId: string;
  modelName: string;
  role: "primary" | "fallback";
  usedCalls: number;
  maxCallsPerGame: number | null;
  remainingCalls: number | null;
  state: "unbounded" | "available" | "exhausted";
  cost: {
    state: "no_calls" | "actual" | "estimated" | "unavailable";
    callCount: number;
    actualCostMicrousd: number;
    estimatedCostMicrousd: number;
    unpricedCallCount: number;
  };
}

export interface AdminProviderFailureContent {
  schemaVersion: 1;
  state: "partial" | "complete" | "final_chunk";
  content: string;
  contentType?: string;
  byteLength: number;
  returnedByteLength: number;
  totalByteLength?: number;
  offsetBytes: number;
  nextOffsetBytes?: number;
  truncated: boolean;
  sha256: string;
  hashScope: "complete_object" | "chunk";
}

export interface GameCompletionSettlementSummary {
  schemaVersion: 1;
  state: "not_applicable" | "pending" | "repair_required" | "completed";
  retryEligible: boolean;
  attemptCount: number;
  resultHash: string | null;
  boundary: {
    ownerEpoch: string;
    finalEventSequence: number;
    finalEventHash: string;
  } | null;
  failureCode: string | null;
  capturedAt: string | null;
  retryReadyAt: string | null;
  lastAttemptedAt: string | null;
  completedAt: string | null;
}

export interface RetryGameSettlementResult {
  outcome: "completed" | "already_completed";
  settlement: GameCompletionSettlementSummary;
  watchRefreshed: boolean;
  mediaReconciliation: {
    outcome: "queued" | "waiting_inputs" | "suppressed" | "not_completed";
    gameId: string;
    previousRenderVersion: number | null;
    currentRenderVersion: number | null;
  } | null;
}

export type AdminGameCostState = "no_calls" | "unavailable" | "estimated" | "actual";

export interface AdminGameCostSummary {
  callCount: number;
  failedCallCount: number;
  unpricedCallCount: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  actualCostMicrousd: number;
  estimatedCostMicrousd: number;
  totalCostMicrousd?: number;
  totalCostUsd?: number;
  costSource?: string;
  costCurrency: string;
  costSourceCounts: Record<string, number>;
  captureSourceCounts: Record<string, number>;
  providerNativeTotals: Record<string, number>;
  lastEntryAt?: string;
  state: AdminGameCostState;
}

export interface AdminGameCostDetail extends AdminGameCostSummary {
  gameId: string;
  ownerEpochBreakdowns: Array<{
    ownerEpoch: string;
    summary: AdminGameCostSummary;
  }>;
  breakdowns: Record<string, Record<string, {
    callCount: number;
    actualCostMicrousd: number;
    estimatedCostMicrousd: number;
    totalTokens: number;
  }>>;
  expensiveCalls: Array<{
    actorName?: string | null;
    actorRole?: string | null;
    action?: string | null;
    phase?: string | null;
    round?: number | null;
    provider?: string | null;
    modelName?: string | null;
    costSource: string;
    actualCostMicrousd?: number | null;
    estimatedCostMicrousd?: number | null;
    totalTokens: number;
    callStatus: string;
  }>;
  retryFailureSpend: {
    failedCallCount: number;
    retryCallCount: number;
    actualCostMicrousd: number;
    estimatedCostMicrousd: number;
  };
  backfill: {
    traceBackfilledEntries: number;
    terminalBackfilledEntries: number;
    hasTerminalAggregate: boolean;
  };
  pricing: {
    rateCardVersions: string[];
    pricingSourceIds: string[];
    pricedAt: string[];
  };
  reconciliation: Array<Record<string, unknown>>;
  promptReuse?: { version: number; coverage: "none" | "partial"; ownerEpochs: Array<{ ownerEpoch: string; requestCount: number; comparableCount: number; reusableCharacters: number; reusableTokenEstimate: number; firstBreakCounts: Record<string, number>; watermark: number; coverage: string }> };
}

export async function listAdminGames(): Promise<AdminGameSummary[]> {
  return apiFetch("/api/admin/games", { cache: "no-store" });
}

export async function getAdminProviderFailures(
  idOrSlug: string,
  options: { cursor?: string; limit?: number } = {},
): Promise<AdminProviderFailureDetail> {
  const query = new URLSearchParams();
  if (options.cursor !== undefined) query.set("cursor", options.cursor);
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  const suffix = query.size > 0 ? `?${query}` : "";
  return apiFetch(`/api/admin/games/${encodeURIComponent(idOrSlug)}/provider-failures${suffix}`, {
    cache: "no-store",
  });
}

export async function getAdminProviderFailureContent(
  idOrSlug: string,
  manifestId: string,
  options: { offsetBytes?: number; maxBytes?: number } = {},
): Promise<AdminProviderFailureContent> {
  const query = new URLSearchParams();
  if (options.offsetBytes !== undefined) query.set("offsetBytes", String(options.offsetBytes));
  if (options.maxBytes !== undefined) query.set("maxBytes", String(options.maxBytes));
  return apiFetch(
    `/api/admin/games/${encodeURIComponent(idOrSlug)}/provider-failures/${encodeURIComponent(manifestId)}/content?${query}`,
    { cache: "no-store" },
  );
}

export async function retryGameSettlement(
  idOrSlug: string,
  reason: string,
): Promise<RetryGameSettlementResult> {
  return apiFetch(`/api/admin/games/${encodeURIComponent(idOrSlug)}/completion-settlement/retry`, {
    method: "POST",
    body: JSON.stringify({ reason, confirmation: "RETRY_SETTLEMENT" }),
  });
}

export async function getAdminGameCosts(idOrSlug: string): Promise<AdminGameCostDetail> {
  return apiFetch(`/api/admin/games/${idOrSlug}/costs`);
}

export async function backfillAdminGameCosts(idOrSlug: string): Promise<{
  gameId: string;
  inserted: number;
  skipped: number;
  rebuilt: boolean;
  diagnostics: string[];
}> {
  return apiFetch(`/api/admin/games/${idOrSlug}/costs/backfill`, { method: "POST" });
}

export async function stopGame(id: string): Promise<void> {
  await apiFetch(`/api/games/${id}/stop`, { method: "POST" });
}

export async function startGame(id: string): Promise<void> {
  await apiFetch(`/api/games/${id}/start`, { method: "POST" });
}

export async function removeGameSeat(id: string, playerId: string): Promise<void> {
  await apiFetch(`/api/games/${encodeURIComponent(id)}/seats/${encodeURIComponent(playerId)}`, { method: "DELETE" });
}

export interface FillGameResult {
  filled: number;
  totalPlayers: number;
  maxPlayers: number;
  players: Array<{ id: string; name: string; archetype: string }>;
}

export async function fillGame(id: string): Promise<FillGameResult> {
  const path = `/api/games/${id}/fill`;
  return observeApiRequest(path, { method: "POST" }, undefined, async observation => {
    const token = getAuthToken();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    const url = `${API_BASE}/api/games/${id}/fill`;
    observation.stage = "transport";
    const res = await fetch(url, { method: "POST", headers });
    observation.response = res;
    if (!res.ok) {
      observation.stage = "http";
      const text = await res.text().catch(() => res.statusText);
      if (res.status === 401 && typeof window !== "undefined" && token) {
        window.dispatchEvent(new CustomEvent("auth:expired"));
      }
      throw new ApiError(res.status, text);
    }
    observation.stage = "decode";
    return res.json() as Promise<FillGameResult>;
  });
}

export interface CognitiveArtifactIndexEntry {
  id: string;
  uri: string;
  gameId: string;
  artifactType: CognitiveArtifactType;
  actorRole: CognitiveArtifactActorRole;
  actorPlayerId?: string;
  actorUserId?: string;
  actorAgentProfileId?: string;
  action: string;
  phase?: string;
  round?: number;
  eventSequence?: number;
  visibilityStatus: "active" | "capture_degraded";
  redactionStatus: "active" | "expired" | "redacted";
  payloadByteLength: number;
  createdAt: string;
}

export type CognitiveArtifactListResult =
  | {
    ok: true;
    game: {
      id: string;
      slug: string;
      status: GameStatus;
      cognitiveArtifactCaptureVersion: number;
    };
    artifacts: CognitiveArtifactIndexEntry[];
  }
  | {
    ok: false;
    status: "denied" | "not_found" | "not_captured_for_game";
    error: string;
  };

export type CognitiveArtifactReadResult =
  | {
    ok: true;
    game: {
      id: string;
      slug: string;
      status: GameStatus;
      cognitiveArtifactCaptureVersion: number;
    };
    artifact: CognitiveArtifactIndexEntry & { payload: Record<string, unknown> };
  }
  | {
    ok: false;
    status: "denied" | "not_found" | "not_captured" | "not_captured_for_game" | "capture_degraded" | "expired" | "redacted";
    error: string;
    game?: {
      id: string;
      slug: string;
      status: GameStatus;
      cognitiveArtifactCaptureVersion: number;
    };
    artifact?: CognitiveArtifactIndexEntry;
  };

export async function listCognitiveArtifacts(
  gameIdOrSlug: string,
  params: {
    artifactType?: CognitiveArtifactType;
    actorPlayerId?: string;
    limit?: number;
  } = {},
): Promise<CognitiveArtifactListResult> {
  const search = new URLSearchParams();
  if (params.artifactType) search.set("artifactType", params.artifactType);
  if (params.actorPlayerId) search.set("actorPlayerId", params.actorPlayerId);
  if (params.limit !== undefined) search.set("limit", String(params.limit));
  const query = search.toString();
  return apiFetch(`/api/games/${gameIdOrSlug}/cognitive-artifacts${query ? `?${query}` : ""}`);
}

export async function readCognitiveArtifact(
  gameIdOrSlug: string,
  artifactId: string,
  params: {
    artifactType?: CognitiveArtifactType;
    actorRole?: CognitiveArtifactActorRole;
    actorPlayerId?: string;
  } = {},
): Promise<CognitiveArtifactReadResult> {
  const search = new URLSearchParams();
  if (params.artifactType) search.set("artifactType", params.artifactType);
  if (params.actorRole) search.set("actorRole", params.actorRole);
  if (params.actorPlayerId) search.set("actorPlayerId", params.actorPlayerId);
  const query = search.toString();
  return apiFetch(`/api/games/${gameIdOrSlug}/cognitive-artifacts/${artifactId}${query ? `?${query}` : ""}`);
}

export type PublicWatchIntelligenceSectionStatus = "available" | "select_player" | "unavailable";
export type PublicWatchIntelligenceCardKind = "thinking" | "strategy";
export type PublicWatchIntelligenceCardSource = "cognitive_artifact" | "transcript";
export type PublicWatchIntelligenceCardContext = "current_phase" | "current_round" | "recent";
export type RevealedFactsStatus = EngineRevealedFactsStatus;
export type RevealedCanonicalFactsStatus = EngineRevealedCanonicalFactsStatus;

export interface PublicWatchIntelligenceCard {
  id: string;
  kind: PublicWatchIntelligenceCardKind;
  source: PublicWatchIntelligenceCardSource;
  actorPlayerId: string;
  title: string;
  text: string;
  context: PublicWatchIntelligenceCardContext;
  round?: number;
  phase?: string;
  action?: string;
  eventSequence?: number;
  createdAt?: string;
}

export interface PublicWatchIntelligenceSection {
  status: PublicWatchIntelligenceSectionStatus;
  cards: PublicWatchIntelligenceCard[];
  reason?: string;
}

/** Canonical-event-derived round facts; the engine owns this dual-kernel shape. */
export type PublicWatchIntelligenceRoundFacts = EngineRevealedRoundFacts;

export interface PublicWatchIntelligenceReceipts {
  status: "available" | "unavailable";
  canonicalGameFacts: {
    roundFacts: PublicWatchIntelligenceRoundFacts;
    availability: EngineRevealedRoundFactsAvailability;
  };
  reason?: string;
}

export type PublicWatchIntelligenceResult =
  | {
      ok: true;
      schemaVersion: 1;
      game: {
        id: string;
        slug: string;
        status: GameStatus;
      };
      context: {
        selectedPlayerId?: string;
        selectedPlayerName?: string;
        round: number;
        phase: string;
        source: string;
      };
      intelligence: {
        thinking: PublicWatchIntelligenceSection;
        strategy: PublicWatchIntelligenceSection;
        receipts: PublicWatchIntelligenceReceipts;
      };
    }
  | {
      ok: false;
      status: "not_found";
      error: string;
    };

export async function getPublicWatchIntelligence(
  gameIdOrSlug: string,
  params: {
    actorPlayerId?: string;
    round?: number;
    phase?: string;
    limit?: number;
    throughEventSequence?: number;
    throughTranscriptSequence?: number;
  } = {},
  signal?: AbortSignal,
  anonymous = false,
): Promise<PublicWatchIntelligenceResult> {
  const search = new URLSearchParams();
  if (params.actorPlayerId) search.set("actorPlayerId", params.actorPlayerId);
  if (params.round !== undefined) search.set("round", String(params.round));
  if (params.phase) search.set("phase", params.phase);
  if (params.limit !== undefined) search.set("limit", String(params.limit));
  if (params.throughEventSequence !== undefined) search.set("throughEventSequence", String(params.throughEventSequence));
  if (params.throughTranscriptSequence !== undefined) search.set("throughTranscriptSequence", String(params.throughTranscriptSequence));
  const query = search.toString();
  return (anonymous ? anonymousApiFetch : apiFetch)(`/api/games/${gameIdOrSlug}/watch-intelligence${query ? `?${query}` : ""}`, {signal, cache:"no-store"});
}

/** The results endpoint returns the engine's canonical-event-derived read model verbatim. */
export type CompletedGameResultsSource = EngineCompletedGameResultsSource;
export type CompletedGameResultsAvailabilityStatus = EngineCompletedGameResultsAvailabilityStatus;
export type CompletedGameResultsPlayerRef = EngineRevealedPlayerRef;
export type CompletedGameResultsPlayer = EngineCompletedGameResultsPlayer;
export type CompletedGameResultsElimination = EngineCompletedGameResultsElimination;
export type CompletedGameResultsEndgameElimination = EngineCompletedGameResultsEndgameElimination;
export type CompletedGameResultsFormatRecap = EngineCompletedGameResultsFormatRecap;
export type CompletedGameResultsFormatScoring = EngineCompletedGameResultsFormatScoring;
export type CompletedGameResultsJury = EngineCompletedGameResultsJury;
export type CompletedGameResultsRead = EngineCompletedGameResultsRead;

export interface CompletedGameResultsResponse {
  gameKind: "influence";
  ok: true;
  schemaVersion: 3;
  game: {
    id: string;
    slug: string;
    status: GameStatus;
    completedAt?: string;
    gameKernel?: GameKernel;
    gameKernelSource?: GameKernelSource;
    gameKernelDiagnostics?: GameKernelContradictionDiagnostic[];
  };
  results: CompletedGameResultsRead;
  retrospective: import("@influence/engine").RetrospectiveProgress;
}

export interface WerewolfCompletedResultsResponse {
  ok: true;
  gameKind: "werewolf";
  schemaVersion: 2;
  game: { id: string; slug: string; status: GameStatus; completedAt: string | null; episode?: EpisodePresentation };
  retrospective: import("@influence/engine").RetrospectiveProgress;
  results: import("@influence/engine/werewolf/results-contract").WerewolfResults & {
    players: Array<import("@influence/engine/werewolf/results-contract").WerewolfResultPlayer & { avatarUrl: string }>;
  };
}
export type HouseGameResultsResponse = CompletedGameResultsResponse | WerewolfCompletedResultsResponse;
export async function getHouseGameResults(gameIdOrSlug: string, signal?: AbortSignal): Promise<HouseGameResultsResponse> {
  return apiFetch(`/api/games/${encodeURIComponent(gameIdOrSlug)}/results`, {signal, cache: "no-store"});
}
export interface GameRetrospectiveResponse {
  schemaVersion: 1; gameKind: "influence" | "werewolf";
  game: { id: string; slug: string; gameKind: "influence" | "werewolf"; status: GameDetail["status"]; createdAt: string; href: string };
  source: { sequence: number; hash: string }; outcome: import("@influence/engine").RetrospectiveOutcomeSource;
  initialized: boolean; progress: import("@influence/engine").RetrospectiveProgress;
  speakers: Array<{ actorId: string; name: string; ordinal: number; avatarUrl: string | null; part:
    { gameKind: "influence"; won: boolean; eliminatedRound: number | null } | { gameKind: "werewolf"; role: "werewolf" | "villager" | "seer" | "doctor" | "hunter"; won: boolean; alive: boolean; eliminatedDay: number | null; eliminatedBy: "night" | "vote" | null } }>;
  statements: Array<{ actorId: string; ordinal: number; eventSequence: number; speech: string; href: string }>;
  nextCursor: string | null; pollCursor: string | null;
  recovery: { expectedHead: { sequence: number; hash: string }; expectedFailureId: string | null; reasonCode: string } | null;
  resultsHref: string; contentTrust: "untrusted_game_authored";
}
export async function getGameRetrospective(gameIdOrSlug: string, signal?: AbortSignal): Promise<GameRetrospectiveResponse> {
  return apiFetch(`/api/games/${encodeURIComponent(gameIdOrSlug)}/retrospective`, { signal, cache: "no-store" });
}
export async function resumeGameRetrospective(input: { gameIdOrSlug: string; gameKind: "influence" | "werewolf";
  expectedHead: { sequence: number; hash: string }; expectedFailureId: string | null; idempotencyKey: string }): Promise<{ schemaVersion: 1; gameId: string; gameKind: "influence" | "werewolf"; status: GameDetail["status"]; alreadyResumed: boolean }> {
  return apiFetch(`/api/games/${encodeURIComponent(input.gameIdOrSlug)}/retrospective/resume`, { method: "POST", body: JSON.stringify(input) });
}
export async function getCompletedGameResults(gameIdOrSlug: string): Promise<CompletedGameResultsResponse> {
  const result = await getHouseGameResults(gameIdOrSlug);
  if (result.gameKind !== "influence") throw new Error("Expected Influence results");
  return result;
}

export type HouseHighlightsState =
  | "main_cut"
  | "mini_highlight_pack"
  | "no_cut"
  | "unsupported_ineligible";

export type HouseHighlightCategory =
  | "betrayal"
  | "suspense"
  | "irony"
  | "revenge"
  | "loyalty"
  | "chaos"
  | "collapse"
  | "triumph"
  | "humiliation"
  | "jury_judgment"
  | "unlikely_survival";

export type HouseHighlightReceiptTier =
  | "vote_record"
  | "alliance_receipt"
  | "derived_signal"
  | "public_quote"
  | "presentation_direction";

export type HouseHighlightConfidence = "low" | "medium" | "high";

export interface HouseHighlightPlayerRef {
  id: string;
  name: string;
  avatarUrl?: string | null;
  persona?: string;
  personaKey?: string;
  currentAgent?: PublicAgentPreview | null;
}

export interface HouseHighlightEvidenceRef {
  eventType: string;
  round: number | null;
  sequence: number;
  players: HouseHighlightPlayerRef[];
}

export interface HouseHighlightReceipt {
  id: string;
  tier: HouseHighlightReceiptTier;
  label: string;
  description: string;
  factRefs: string[];
}

export interface AdminHouseHighlightReceipt extends HouseHighlightReceipt {
  eventRefs?: HouseHighlightEvidenceRef[];
}

export interface HouseHighlightDeepLink {
  surface: "results" | "replay";
  label: string;
  round: number | null;
  anchor: string;
}

export type HouseHighlightVisualType =
  | "alliance_formation"
  | "alliance_rupture"
  | "betrayal_vote"
  | "vote_flip"
  | "unlikely_survival"
  | "shield_survival"
  | "power_streak"
  | "council_slate"
  | "revenge_vote"
  | "jury_judgment"
  | "endgame_collapse";

export type HouseHighlightVisualSlotKey =
  | "primary_agent"
  | "exposed_agent"
  | "targeted_agent"
  | "eliminated_agent"
  | "surviving_agent"
  | "protected_agent"
  | "voters"
  | "alliance_members"
  | "finalists"
  | "jurors"
  | "round"
  | "vote_outcome"
  | "receipt_types";

export type HouseHighlightVisualSlotSource = "receipt" | "canonical_fact" | "scene_context";

export interface HouseHighlightVisualSlot {
  key: HouseHighlightVisualSlotKey;
  label: string;
  status: "filled" | "missing";
  source: HouseHighlightVisualSlotSource;
  agents?: HouseHighlightPlayerRef[];
  value?: string;
  receiptIds: string[];
}

export type HouseHighlightTruthOverlay =
  | "agent_identity"
  | "round_label"
  | "vote_marker"
  | "alliance_line"
  | "receipt_badge"
  | "outcome_caption"
  | "proof_link"
  | "shield_marker"
  | "jury_tally"
  | "power_tally";

export type HouseHighlightBackdropCategory =
  | "none"
  | "empty_council_chamber"
  | "jury_wall"
  | "abstract_vote_board"
  | "fractured_alliance_table"
  | "spotlight_stage"
  | "surveillance_board_texture";

export interface HouseHighlightVisualBackdrop {
  category: HouseHighlightBackdropCategory;
  generatedAllowed: boolean;
  description: string;
}

export type HouseHighlightShareFraming = "page_native" | "square" | "vertical" | "wide";

export interface HouseHighlightVisualBriefDiagnostics {
  forbiddenInventions: string[];
  warnings: string[];
  rejectedBackdropCategories: HouseHighlightBackdropCategory[];
}

export interface HouseHighlightVisualBrief {
  visualType: HouseHighlightVisualType;
  templateLabel: string;
  primaryAgents: HouseHighlightPlayerRef[];
  secondaryAgents: HouseHighlightPlayerRef[];
  backdrop: HouseHighlightVisualBackdrop;
  shareFraming: HouseHighlightShareFraming[];
}

export type HouseHighlightVisualCardTemplate =
  | "hero_vote_action"
  | "generic_scene";

export type HouseHighlightVisualCardFactKind =
  | "vote_action"
  | "alliance_membership"
  | "elimination"
  | "protection"
  | "survival"
  | "jury_outcome"
  | "round_context"
  | "outcome";

export interface HouseHighlightVisualCardFact {
  id: string;
  kind: HouseHighlightVisualCardFactKind;
  text: string;
  agentIds: string[];
  receiptIds: string[];
}

export interface HouseHighlightVisualCard {
  template: HouseHighlightVisualCardTemplate;
  title: string;
  eyebrow: string;
  altText: string;
  primaryAgents: HouseHighlightPlayerRef[];
  secondaryAgents: HouseHighlightPlayerRef[];
  roundLabel: string | null;
  outcome: string;
  factLines: HouseHighlightVisualCardFact[];
  backdrop: HouseHighlightVisualBackdrop;
  shareFraming: HouseHighlightShareFraming[];
}

export interface AdminHouseHighlightVisualBrief extends HouseHighlightVisualBrief {
  factualSlots: HouseHighlightVisualSlot[];
  truthOverlays: HouseHighlightTruthOverlay[];
  diagnostics: HouseHighlightVisualBriefDiagnostics;
}

export interface HouseHighlightSceneCard {
  id: string;
  title: string;
  category: HouseHighlightCategory;
  involvedAgents: HouseHighlightPlayerRef[];
  houseHook: string;
  setup: string;
  conflict: string;
  payoff: string;
  receipts: HouseHighlightReceipt[];
  deepLink: HouseHighlightDeepLink;
  visualBrief: HouseHighlightVisualBrief;
  visualCard: HouseHighlightVisualCard;
}

export interface HouseHighlightsCut {
  kind: "main" | "mini_pack";
  title: string;
  thesis: string | null;
  shareCaption: string;
  scenes: HouseHighlightSceneCard[];
}

export interface PublicHouseHighlightsProjection {
  schemaVersion: 3;
  state: HouseHighlightsState;
  eligibility: {
    status: "eligible" | "unsupported";
    reason: string | null;
    allianceReceiptCount: number;
  };
  thesis: string | null;
  cut: HouseHighlightsCut | null;
  scenes: HouseHighlightSceneCard[];
  noCutReason: string | null;
  fallbackLinks: HouseHighlightDeepLink[];
}

export interface HouseHighlightsResponse {
  ok: true;
  schemaVersion: 3;
  game: {
    id: string;
    slug: string;
    status: GameStatus;
    trackType: string;
    startedAt?: string;
    endedAt?: string;
    playerCount: number;
    roundCount: number;
  };
  highlights: PublicHouseHighlightsProjection;
}

export async function getPostgameHighlights(gameIdOrSlug: string): Promise<HouseHighlightsResponse> {
  return apiFetch(`/api/games/${gamePathSegment(gameIdOrSlug)}/postgame/highlights`);
}

export type PublicPostgameMediaStatus =
  | "not_requested"
  | "waiting_inputs"
  | "waiting_music"
  | "queued"
  | "rendering"
  | "ready"
  | "failed";

export type PublicPostgameMediaResponse =
  | {
      schemaVersion: 1;
      mediaType: "house_highlights_trailer";
      status: Exclude<PublicPostgameMediaStatus, "ready">;
    }
  | {
      schemaVersion: 1;
      mediaType: "house_highlights_trailer";
      status: "ready";
      renderVersion: number;
      durationSeconds: number;
      publishedAt: string;
      preview: {
        title: string;
        description: string;
      };
      video: {
        url: string;
        contentType: string;
        width: number;
        height: number;
      };
      poster: {
        url: string;
        contentType: string;
        altText: string;
      };
      captions: {
        url: string;
        contentType: string;
        language: string;
        label: string;
      };
      manifest: {
        url: string;
        contentType: string;
      };
    };

export type ReadyPostgameMediaResponse = Extract<PublicPostgameMediaResponse, { status: "ready" }>;

export interface PublicPostgameTrailerIndexEntry {
  slug: string;
  gameKind: "influence" | "werewolf";
  gameTitle: string;
  media: Pick<
    ReadyPostgameMediaResponse,
    "status" | "durationSeconds" | "publishedAt" | "preview" | "video" | "poster"
  >;
}

export interface PublicPostgameTrailerIndexResponse {
  schemaVersion: 1;
  generatedAt?: string;
  trailers: PublicPostgameTrailerIndexEntry[];
}

export async function getPostgameMedia(
  gameIdOrSlug: string,
): Promise<PublicPostgameMediaResponse> {
  return apiFetch(`/api/games/${gamePathSegment(gameIdOrSlug)}/postgame/media`);
}

export interface AdminHouseHighlightSceneCard extends Omit<HouseHighlightSceneCard, "receipts" | "visualBrief" | "visualCard"> {
  confidence: HouseHighlightConfidence;
  receipts: AdminHouseHighlightReceipt[];
  visualBrief: AdminHouseHighlightVisualBrief;
}

export interface AdminHouseHighlightsCut extends Omit<HouseHighlightsCut, "scenes"> {
  scenes: AdminHouseHighlightSceneCard[];
}

export interface HouseHighlightsCandidateDiagnostic {
  id: string;
  title: string;
  category: HouseHighlightCategory;
  source: string;
  confidence: HouseHighlightConfidence;
  selected: boolean;
  score: number;
  receiptCount: number;
  reasons: string[];
  visualBrief: Pick<AdminHouseHighlightVisualBrief, "visualType" | "templateLabel" | "factualSlots" | "backdrop" | "diagnostics">;
}

export interface AdminHouseHighlightsProjection extends Omit<PublicHouseHighlightsProjection, "schemaVersion" | "cut" | "scenes"> {
  schemaVersion: 2;
  cut: AdminHouseHighlightsCut | null;
  scenes: AdminHouseHighlightSceneCard[];
  diagnostics: {
    selectedSceneIds: string[];
    selectedCandidates: HouseHighlightsCandidateDiagnostic[];
    rejectedCandidates: HouseHighlightsCandidateDiagnostic[];
    notes: Array<{ code: string; severity: "info" | "warning"; message: string }>;
  };
}

export interface AdminHouseHighlightsDiagnosticsResponse {
  ok: true;
  schemaVersion: 2;
  game: HouseHighlightsResponse["game"];
  highlights: AdminHouseHighlightsProjection;
}

export async function getAdminPostgameHighlightsDiagnostics(
  gameIdOrSlug: string,
): Promise<AdminHouseHighlightsDiagnosticsResponse> {
  return apiFetch(`/api/admin/games/${gamePathSegment(gameIdOrSlug)}/postgame/highlights/diagnostics`);
}

export type AdminPostgameMediaStatus =
  | "waiting_inputs"
  | "waiting_music"
  | "queued"
  | "claimed"
  | "rendering"
  | "composing"
  | "uploading"
  | "ready"
  | "failed";

export interface AdminPostgameMediaArtifact {
  publicUrl: string;
  objectKey: string;
  contentType: string;
  byteLength: number;
  sha256: string;
}

export interface AdminPostgameMediaArtifactMetadata {
  preview: { title: string; description: string };
  video: AdminPostgameMediaArtifact & { width: number; height: number };
  poster: AdminPostgameMediaArtifact & { altText: string };
  captions: AdminPostgameMediaArtifact & { language: string; label: string };
  manifest: AdminPostgameMediaArtifact;
  storage: { provider: string; bucket: string };
}

export type AdminPostgameMediaResponse =
  | {
      schemaVersion: 1;
      mediaType: "house_highlights_trailer";
      status: "not_requested";
    }
  | {
      schemaVersion: 1;
      mediaType: "house_highlights_trailer";
      status: AdminPostgameMediaStatus;
      renderVersion: number;
      artifactVersion?: string;
      attemptNumber: number;
      lease?: { active: boolean; expiresAt: string | null };
      failure?: { category: string | null; message: string | null };
      artifactMetadata?: AdminPostgameMediaArtifactMetadata;
      cueMetadata?: Record<string, unknown>;
      diagnostics?: Record<string, unknown>;
      provenance?: {
        renderInputSnapshotHash: string;
        renderInputSnapshotVersion: number;
        rendererVersion: string;
        timingContractVersion: string;
        musicAssetId: string;
      };
      currentReady?: {
        renderVersion: number;
        durationSeconds: number;
        publishedAt: string;
        artifactMetadata: AdminPostgameMediaArtifactMetadata;
      };
      timestamps: {
        createdAt: string;
        updatedAt: string;
        claimedAt: string | null;
        attemptStartedAt: string | null;
        attemptFinishedAt: string | null;
      };
    };

export type AdminPostgameMediaAction = "backfill" | "rerender";

export async function getAdminPostgameMedia(
  gameIdOrSlug: string,
): Promise<AdminPostgameMediaResponse> {
  return apiFetch(`/api/admin/games/${gamePathSegment(gameIdOrSlug)}/postgame/media`);
}

export async function requestAdminPostgameMedia(
  gameIdOrSlug: string,
  action: AdminPostgameMediaAction,
  reason: string,
): Promise<{ outcome: string }> {
  return apiFetch(`/api/admin/games/${gamePathSegment(gameIdOrSlug)}/postgame/media/${action}`, {
    method: "POST",
    body: JSON.stringify({ reason, confirmation: action.toUpperCase() }),
  });
}

export interface PublicAlliancePlayerRead {
  id: string;
  name: string;
  agentProfileId?: string;
}

export interface PublicAllianceTermsRead {
  name: string;
  memberIds: string[];
  memberNames: string[];
  purpose: string;
  timebox: string | null;
}

export interface PublicAllianceProposalRead {
  lineageId: string;
  allianceId: string;
  name: string;
  status: string;
  proposedRound: number;
  proposedPhase?: PhaseKey | null;
  resolvedRound?: number;
  resolvedPhase?: PhaseKey | null;
  memberNames: string[];
  currentVersionId: string;
  currentTerms: PublicAllianceTermsRead;
  proposer: { id: string; name: string };
  responses: Array<{ player: { id: string; name: string }; response: string }>;
  finalResult: string;
}

export interface PublicAllianceOutcomeRead {
  id: string;
  round: number;
  window: string;
  facts: EngineAllianceHuddleFactAtom[];
}

export interface PublicAllianceConsequenceRead {
  type: "alliance_member_cut";
  round: number;
  description: string;
  confidence: string;
  playerNames: string[];
}

export interface PublicAllianceRecordRead extends PublicAllianceTermsRead {
  id: string;
  status: string;
  createdRound: number;
  createdPhase?: PhaseKey | null;
  updatedRound: number;
  updatedPhase?: PhaseKey | null;
  huddleOutcomeCount: number;
  latestOutcome?: PublicAllianceOutcomeRead;
  consequences: PublicAllianceConsequenceRead[];
}

export interface PublicAllianceHuddleRead {
  allianceId: string;
  allianceName: string;
  round: number;
  phase?: PhaseKey | null;
  window: string;
  pass: number;
  speakers: Array<{ id: string; name: string }>;
  messages: Array<{ from: { id?: string; name: string }; text: string; timestamp: number }>;
  outcome?: PublicAllianceOutcomeRead;
}

export interface PublicAllianceFactsRead {
  summary: {
    proposalCount: number;
    activeAllianceCount: number;
    closedAllianceCount: number;
    archivedAllianceCount: number;
    huddleCount: number;
    latestHuddleRound: number | null;
  };
  proposals: PublicAllianceProposalRead[];
  alliances: PublicAllianceRecordRead[];
  huddles: PublicAllianceHuddleRead[];
}

export interface PublicGameAlliancesResponse {
  ok: true;
  schemaVersion: 1;
  game: {
    id: string;
    slug: string;
    status: GameStatus;
    createdAt: string;
    startedAt?: string;
    endedAt?: string;
  };
  players: PublicAlliancePlayerRead[];
  allianceFacts: PublicAllianceFactsRead;
  availability: {
    status: "available";
    eventLogStatus: string;
    transcriptStatus: "available" | "not_available";
    diagnostics: Array<{ code: string; severity: "info" | "warning"; message: string }>;
  };
}

export async function getGameAlliances(gameIdOrSlug: string, cutoff?: {throughEventSequence: number; throughTranscriptSequence: number}): Promise<PublicGameAlliancesResponse> {
  return apiFetch(`/api/games/${gameIdOrSlug}/alliances${cutoff ? `?throughEventSequence=${cutoff.throughEventSequence}&throughTranscriptSequence=${cutoff.throughTranscriptSequence}` : ""}`);
}

// ---------------------------------------------------------------------------
// Auth API calls
// ---------------------------------------------------------------------------

export type PublicIdentityOnboardingState = "complete" | "required" | "deferrable";

export interface AuthenticatedPublicIdentity {
  publicId: string;
  handle: string | null;
  displayName: string;
  publicIdentityOnboarding: {
    state: PublicIdentityOnboardingState;
    diagnosticCode:
      | "created_at_missing"
      | "created_at_invalid"
      | "created_at_timezone_required"
      | null;
  };
}

export interface AuthMeAnalyticsPreference {
  analytics: boolean;
  advertising: boolean;
  version: string;
  analyticsExplicit?: boolean;
  advertisingExplicit?: boolean;
  webUserAgentSynced?: boolean;
}

export interface AuthMe extends AuthenticatedPublicIdentity {
  id: string;
  walletAddress: string | null;
  isAdmin: boolean;
  roles: string[];
  permissions: string[];
  loginMethods: {
    privy: boolean;
    emailPassword: boolean;
    farcaster?: boolean;
  };
  /** True only when a verified external wallet is the user's sole connection (e.g., Privy without a connected email). */
  walletOnlyConnection?: boolean;
  /** Verified external login wallet address ONLY when `walletOnlyConnection` is true; never an embedded product wallet. */
  walletOnlyLoginAddress?: string | null;
  legal: {
    termsVersion: string;
    privacyVersion: string;
    accepted: boolean;
    acceptedAt: string | null;
  };
  analyticsPreference?: AuthMeAnalyticsPreference | null;
}

export const PRESENTED_LEGAL_ACCEPTANCE = {
  acceptTerms: true,
  termsVersion: "2026-11-12",
  privacyVersion: "2026-12-11",
  deploymentSha: process.env.NEXT_PUBLIC_GIT_SHA ?? "unknown",
} as const;

export type PresentedLegalAcceptance = typeof PRESENTED_LEGAL_ACCEPTANCE;

export type SignupAvailability = { available: boolean; nextAvailableAt: string | null; rate: number };

export async function getSignupAvailability(signal?: AbortSignal): Promise<SignupAvailability> {
  await waitForCampaignRedemption();
  return providerAuthFetch("/api/auth/signup-availability", { credentials: "include", cache: "no-store", signal });
}

export async function warmSignupHumanVerification(
  turnstileToken: string,
  signal?: AbortSignal,
): Promise<{ verified: true; signupProof: string; db: "warm" | "waking" }> {
  const url = resolveApiUrl("/api/auth/signup-warm");
  const response = await fetch(url, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    signal,
    headers: {
      "Content-Type": "application/json",
      ...stagingGateHeaders(url),
    },
    body: JSON.stringify({ turnstileToken }),
  });
  if (!response.ok) {
    const text = await readApiErrorBody(response, true);
    throw apiErrorFromResponse(response, text);
  }
  return response.json() as Promise<{ verified: true; signupProof: string; db: "warm" | "waking" }>;
}

async function signupFetch<T>(
  path: string,
  body: () => { token: string } & Record<string, unknown>,
  headers?: Record<string, string>,
  refreshToken?: () => Promise<string>,
): Promise<T> {
  await waitForCampaignRedemption();
  // Farcaster can start signup automatically before the page analytics effect.
  if (typeof location !== "undefined" && location.hostname === "thehouse.game" && hasShareOpenTicket()) {
    await loadAnalyticsConsent();
    await recordCurrentShareLinkOpen();
  } else if (getAnalyticsConsent().analytics) await pendingShareOpen;
  let turnstileToken: string | undefined;
  let refreshedToken: string | undefined;
  for (;;) {
    try {
      // A visitor can change tracking choices in another tab while waiting.
      const current = body();
      return await providerAuthFetch<T>(path, {
        method: "POST", credentials: "include", headers,
        body: JSON.stringify({ ...current, token: refreshedToken ?? current.token, turnstileToken }),
      });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (!["SIGNUP_VERIFICATION_REQUIRED", "SIGNUP_VERIFICATION_UNAVAILABLE", "SIGNUP_LIMIT_REACHED"].includes(error.code ?? "")) throw error;
      if (error.code === "SIGNUP_LIMIT_REACHED") {
        const next = error.payload?.nextAvailableAt;
        await requestSignupStep({ kind: "availability", nextAvailableAt: typeof next === "string" ? next : undefined });
        turnstileToken = undefined;
      } else {
        turnstileToken = await requestSignupStep({
          kind: "verification",
          notice: error.code === "SIGNUP_VERIFICATION_UNAVAILABLE"
            ? "Human verification is temporarily unavailable. Try again."
            : turnstileToken ? "Complete a fresh human verification." : undefined,
        });
      }
      if (refreshToken) refreshedToken = await refreshToken();
    }
  }
}

export type PrivyAuthenticationRequest =
  | { intent: "sign_in" }
  | {
    intent: "create_account";
    legalAcceptance: PresentedLegalAcceptance;
    inviteCode?: string;
  };

export async function getMe(): Promise<AuthMe> {
  return apiFetch("/api/auth/me");
}

export async function loginWithPrivyToken(
  privyToken: string,
  request: PrivyAuthenticationRequest,
  refreshToken?: () => Promise<string>,
): Promise<{
  token: string;
  user: Omit<AuthMe, "isAdmin">;
}> {
  const body = () => ({
    token: privyToken,
    intent: request.intent,
    ...authenticationTrackingPreferences(),
    ...(request.intent === "create_account"
      ? {
        ...(request.inviteCode ? { inviteCode: request.inviteCode } : {}),
        ...request.legalAcceptance,
        posthogSessionId: getConversionSessionId(),
        // First-touch campaign attribution (identities only, never prompt
        // text). The server re-validates every field; absent stays unknown.
        attribution: signupAttribution(),
      }
      : {}),
  });
  return request.intent === "create_account"
    ? signupFetch("/api/auth/login", body, undefined, refreshToken)
    : providerAuthFetch("/api/auth/login", { method: "POST", credentials: "include", body: JSON.stringify(body()) });
}

export async function loginWithFarcasterToken(
  farcasterToken: string,
  inviteCode?: string,
  refreshToken?: () => Promise<string>,
): Promise<{
  token: string;
  user: Omit<AuthMe, "isAdmin">;
}> {
  return signupFetch("/api/auth/farcaster/login", () => ({
    token: farcasterToken, inviteCode, ...authenticationTrackingPreferences(),
    attribution: signupAttribution(), posthogSessionId: getConversionSessionId(),
  }), undefined, refreshToken);
}

export type InfluenceSessionResult = {
  token: string;
  user: Omit<AuthMe, "isAdmin">;
};

export async function exchangeManagedAuthentication(
  token: string,
  correlationId?: string,
): Promise<InfluenceSessionResult> {
  return providerAuthFetch("/api/auth/managed/exchange", {
    method: "POST",
    credentials: "include",
    headers: correlationId ? { "x-correlation-id": correlationId } : undefined,
    body: JSON.stringify({ token }),
  });
}

export async function createManagedAuthentication(
  token: string,
  correlationId?: string,
  inviteCode?: string,
  refreshToken?: () => Promise<string>,
): Promise<InfluenceSessionResult> {
  return signupFetch("/api/auth/managed/create", () => ({
    token,
    ...(inviteCode ? { inviteCode } : {}),
    ...PRESENTED_LEGAL_ACCEPTANCE,
    posthogSessionId: getConversionSessionId(),
    ...authenticationTrackingPreferences(),
    attribution: signupAttribution(),
  }), correlationId ? { "x-correlation-id": correlationId } : undefined, refreshToken);
}

function authenticationTrackingPreferences() {
  const { ready, analytics, advertising, choice } = getAnalyticsConsent();
  return ready ? { analytics, advertising, analyticsExplicit: choice?.analytics === true, advertisingExplicit: choice?.advertising === true } : {};
}

function permittedCampaignAttribution() {
  const consent = getAnalyticsConsent();
  return consent.ready && (consent.analytics || consent.advertising) ? getStoredCampaignAttribution() : { firstTouch: null, lastNonDirectTouch: null };
}

function signupAttribution() {
  const { firstTouch } = permittedCampaignAttribution();
  const shareOpenId = getAnalyticsConsent().analytics ? getFirstShareOpen() : undefined;
  return firstTouch || shareOpenId ? { ...firstTouch, shareOpenId } : undefined;
}

type ShareOpen = { openId: string; share_link_id: string; sharing_account_id: string; openedAt: string | null };
let pendingShareOpen: Promise<void> | undefined;
let shareOpenEvent: { properties: Pick<ShareOpen, "share_link_id" | "sharing_account_id">; timestamp: Date; token: string | null; revision: number } | undefined;

export function takeShareLinkOpenEvent() {
  const event = shareOpenEvent;
  shareOpenEvent = undefined;
  const consent = getAnalyticsConsent();
  if (event && consent.analytics && event.revision === consent.choiceRevision && (!event.token || event.token === getAuthToken())) return event;
}

export function recordCurrentShareLinkOpen() {
  const ticket = removeShareOpenTicket();
  if (!ticket) return pendingShareOpen;
  const consent = getAnalyticsConsent();
  if (!consent.analytics || location.hostname !== "thehouse.game") return;
  const token = getAuthToken();
  const eligibleForSignup = !token && !getStoredCampaignAttribution().firstTouch;
  const request = apiFetch<ShareOpen | null>("/api/share-links/open", {
    method: "POST",
    body: JSON.stringify({ ticket, analytics: true }),
    keepalive: true,
    signal: AbortSignal.timeout(2500),
  }).then(result => {
    const current = getAnalyticsConsent();
    if (!result || !current.analytics || current.choiceRevision !== consent.choiceRevision || getAuthToken() !== token) return;
    if (eligibleForSignup && !getStoredCampaignAttribution().firstTouch) retainFirstShareOpen(result.openId);
    if (result.openedAt) {
      shareOpenEvent = { properties: { share_link_id: result.share_link_id, sharing_account_id: result.sharing_account_id },
        timestamp: new Date(result.openedAt), token, revision: consent.choiceRevision };
    }
  }).catch(() => {
    console.warn("[Analytics] Share link open could not be recorded");
  }).finally(() => { if (pendingShareOpen === request) pendingShareOpen = undefined; });
  pendingShareOpen = request;
  return request;
}

/** Sync even denials and empty attribution. Capture the session before starting the request. */
export async function retainCampaignAttribution(explicitChoice = false, expectedVersion?: string): Promise<{ analytics: boolean; advertising: boolean; version: string; webUserAgentSynced?: boolean }> {
  const consent = getAnalyticsConsent();
  const stored = permittedCampaignAttribution();
  return apiFetch("/api/attribution/retain", {
    method: "POST",
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ advertising: consent.ready && consent.advertising, advertisingExplicit: consent.choice?.advertising === true, analytics: consent.ready && consent.analytics, analyticsExplicit: consent.choice?.analytics === true, explicitChoice, expectedVersion,
      firstTouch: stored.firstTouch, lastTouch: stored.lastNonDirectTouch }),
  });
}

export async function acceptCurrentLegalTerms(): Promise<AuthMe["legal"]> {
  const influenceToken = getAuthToken();
  if (!influenceToken) throw new Error("Authentication required");
  const session = await acceptCurrentLegalTermsForSession(influenceToken);
  if (getAuthToken() !== influenceToken) {
    throw new Error("Your session changed before acceptance finished. Sign in again.");
  }
  setAuthToken(session.token);
  return session.user.legal;
}

export async function acceptCurrentLegalTermsForSession(
  influenceToken: string,
): Promise<InfluenceSessionResult> {
  return providerAuthFetch("/api/auth/legal-acceptance", {
      method: "POST",
      credentials: "include",
      headers: { Authorization: `Bearer ${influenceToken}` },
      body: JSON.stringify(PRESENTED_LEGAL_ACCEPTANCE),
  });
}

export async function linkManagedAuthentication(
  token: string,
  privyToken?: string,
  correlationId?: string,
): Promise<InfluenceSessionResult> {
  const influenceToken = getAuthToken();
  return providerAuthFetch("/api/auth/managed/link", {
    method: "POST",
    credentials: "include",
    headers: {
      ...(influenceToken ? { Authorization: `Bearer ${influenceToken}` } : {}),
      ...(correlationId ? { "x-correlation-id": correlationId } : {}),
    },
    body: JSON.stringify({
      token,
      confirm: true,
      ...(privyToken ? { privyToken } : {}),
    }),
  });
}

export async function linkPrivyAuthentication(
  privyToken: string,
  influenceToken: string,
  correlationId?: string,
): Promise<InfluenceSessionResult> {
  return providerAuthFetch("/api/auth/privy/link", {
    method: "POST",
    credentials: "include",
    headers: {
      Authorization: `Bearer ${influenceToken}`,
      ...(correlationId ? { "x-correlation-id": correlationId } : {}),
    },
    body: JSON.stringify({
      token: privyToken,
      confirm: true,
    }),
  });
}

export async function checkInviteRequired(): Promise<{ required: boolean }> {
  return apiFetch("/api/auth/invite-required");
}

// ---------------------------------------------------------------------------
// MCP OAuth API calls
// ---------------------------------------------------------------------------

export interface McpOAuthAuthorizeRequest {
  response_type: "code";
  client_id: string;
  redirect_uri: string;
  resource?: string;
  scope: string;
  state: string;
  code_challenge: string;
  code_challenge_method: "S256";
}

export type McpOAuthDecision = "inspect" | "approve" | "deny" | "cancel";
export type McpOAuthScope = "agents:read" | "agents:write" | "games:read" | "games:resume" | "producer" | "moderation:read" | "moderation:write" | "assets:manage";

export interface McpOAuthScopePreview {
  scope: McpOAuthScope;
  label: string;
  description: string;
  group: "agents" | "games" | "competitions" | "developer" | "moderation" | "assets";
  requiredScopes: McpOAuthScope[];
}

export interface McpOAuthBlockedScopePreview extends McpOAuthScopePreview {
  reason: string;
}

export interface McpOAuthAuthorizePreview {
  clientId: string;
  redirectUri: string;
  resource: string;
  scope: string;
  requestedScopes: McpOAuthScopePreview[];
  grantableScopes: McpOAuthScopePreview[];
  blockedScopes: McpOAuthBlockedScopePreview[];
  defaultSelectedScopes: McpOAuthScope[];
  selectedScopes: McpOAuthScope[];
  authProfile?: "subject" | "producer";
  hasProducerRole: boolean;
  expiresIn: number;
  walletAddress: string | null;
}

export interface McpOAuthAuthorizeRedirect {
  redirectTo: string;
  expiresIn?: number;
}

export type McpOAuthAuthorizeResponse =
  | McpOAuthAuthorizePreview
  | McpOAuthAuthorizeRedirect;

export async function authorizeMcpOAuth(
  request: McpOAuthAuthorizeRequest,
  decision: McpOAuthDecision,
  selectedScopes?: string[],
  options?: { signal?: AbortSignal },
): Promise<McpOAuthAuthorizeResponse> {
  return apiFetch("/api/oauth/mcp/authorize", {
    method: "POST",
    signal: options?.signal,
    retryOnDatabaseWaking: decision === "inspect",
    body: JSON.stringify({
      ...request,
      decision,
      ...(selectedScopes ? { selected_scope: selectedScopes.join(" ") } : {}),
    }),
  });
}

// ---------------------------------------------------------------------------
// Invite code types
// ---------------------------------------------------------------------------

export interface InviteCodesResponse {
  enabled: boolean;
  available: { code: string; createdAt: string }[];
  used: { code: string; usedAt: string | null }[];
  totalAvailable: number;
  totalUsed: number;
}

export async function getMyInviteCodes(): Promise<InviteCodesResponse> {
  return apiFetch("/api/profile/invite-codes");
}

// ---------------------------------------------------------------------------
// Admin invite code types & calls
// ---------------------------------------------------------------------------

export interface AdminInviteCode {
  id: string;
  code: string;
  ownerId: string;
  usedById: string | null;
  usedAt: string | null;
  createdAt: string;
  ownerDisplayName: string | null;
}

export async function getAdminInviteSetting(): Promise<{ inviteRequired: boolean }> {
  return apiFetch("/api/admin/settings/invite");
}

export async function setAdminInviteSetting(inviteRequired: boolean): Promise<{ inviteRequired: boolean }> {
  return apiFetch("/api/admin/settings/invite", {
    method: "PATCH",
    body: JSON.stringify({ inviteRequired }),
  });
}

export async function getAdminInviteCodes(params?: { userId?: string; status?: "available" | "used" }): Promise<AdminInviteCode[]> {
  const qs = new URLSearchParams();
  if (params?.userId) qs.set("userId", params.userId);
  if (params?.status) qs.set("status", params.status);
  const query = qs.toString();
  return apiFetch(`/api/admin/invite-codes${query ? `?${query}` : ""}`);
}

export async function adminGenerateInviteCodes(userId: string, count?: number): Promise<{ generated: number; codes: string[] }> {
  return apiFetch("/api/admin/invite-codes", {
    method: "POST",
    body: JSON.stringify({ userId, count }),
  });
}

export async function adminRefillInviteCodes(minCodes: number, minAgeDays?: number): Promise<{ usersProcessed: number; totalGenerated: number }> {
  return apiFetch("/api/admin/invite-codes/refill", {
    method: "POST",
    body: JSON.stringify({ minCodes, minAgeDays }),
  });
}

// ---------------------------------------------------------------------------
// Player types
// ---------------------------------------------------------------------------

export type JoinGameConfig = {
  agentProfileId: string;
  acceptedMaxFrontierCredits?: number;
  useDefaultModel?: boolean;
};

export type PlayerGameResult = HouseParticipation;

// ---------------------------------------------------------------------------
// Player API calls
// ---------------------------------------------------------------------------

export async function joinGame(
  gameId: string,
  config: JoinGameConfig,
): Promise<void> {
  await apiFetch(`/api/games/${gameId}/join`, {
    method: "POST",
    body: JSON.stringify(config),
  });
}

export async function getPlayerGames(): Promise<PlayerGameResult[]> {
  return apiFetch("/api/player/games");
}

export async function getPlayerGamesPage(cursor?: string, limit = 20, game: "all" | "influence" | "werewolf" = "all"): Promise<{ items: PlayerGameResult[]; nextCursor: string | null }> {
  const params = new URLSearchParams({ limit: String(limit), game });
  if (cursor) params.set("cursor", cursor);
  return apiFetch(`/api/player/games-page?${params}`);
}

// ---------------------------------------------------------------------------
// Saved agent profile types
// ---------------------------------------------------------------------------

export type AgentContentSnapshot = Pick<SavedAgent, "name" | "personality" | "personaKey" | "gender" | "backstory" | "strategyStyle" | "werewolfStrategyStyle" | "performanceInstructions" | "visualDesign" | "avatarUrl" | "fullBodyReferenceUrl" | "portraitCrop" | "headPosition" | "modelPreference">;

export interface SavedAgent {
  profileHref?: string | null;
  transparentBodyUrl?: string | null;
  transparentAvatarUrl?: string | null;
  submittedArtwork?: { imageUrl: string | null; hasFullBody: boolean } | null;
  reviewState?: "accepted" | "reviewing" | "held";
  voiceId?: string | null;
  entryIntent?: import("./agent-entry").AgentEntryIntent | null;
  visualActivity?: {id?:string;status:string;stage:string;message?:string|null}|null;
  modelPreference?: ModelPreference;
  ownerContent?: {
    entryIntent?: import("./agent-entry").AgentEntryIntent | null;
    reviewMessage?:string|null;
    reviewState?: "accepted" | "reviewing" | "held";
    voiceId?: string | null;
    published: AgentContentSnapshot | null;
    submitted: { revisionId: string; content: AgentContentSnapshot; disposition: "allowed" | "rejected" | null; held: boolean; status: string | null } | null;
    availability: "archived" | "withheld" | "available";
    moderationVersion: number;
  };
  contentRevisionId?: string | null;
  latestContentRevisionId?: string | null;
  moderationRequired?: boolean;
  visualDesign?: string | null;
  headPosition?: import("@influence/engine/character-portrait").CharacterHeadPosition | null;
  portraitCrop?: { sourceUrl: string; x: number; y: number; width: number; height: number } | null;
  id: string;
  name: string;
  backstory: string | null;
  personality: string;
  strategyStyle: string | null;
  werewolfStrategyStyle?: string | null;
  personaKey: PersonaKey | null;
  gender?: AgentGender | null;
  avatarUrl: string | null;
  fullBodyReferenceUrl?: string | null;
  performanceInstructions?: string | null;
  gamesPlayed: number;
  gamesWon: number;
  profileRevisionId?: string | null;
  createdAt: string;
  updatedAt: string;
  receipt?: AgentMutationReceipt;
}

export interface AgentMutationReceipt {
  contentRevisionId?: string;
  moderationRecordId?: string;
  publication?: "published" | "reviewing" | "held";
  schemaVersion: 1;
  operation: "created" | "updated";
  agent: {
    agentProfileId: string;
    identityDisposition: "created" | "preserved";
  };
  profileRevision: {
    revisionId: string;
    ordinal: number;
    outcome: "created" | "preserved";
    active: true;
  };
  dailyFree: "not_enrolled" | "preserved_follows_profile";
  waitingSeats: {
    total: number;
    reconciled: number;
    alreadyCurrent: number;
    crossedFreeze: number;
    games: Array<{
      gameId: string;
      slug: string;
      disposition: "reconciled" | "already_current" | "crossed_freeze";
      effectiveRevisionId: string | null;
    }>;
    truncatedCount: number;
  };
  frozenSeats: { unchanged: number };
  warnings: string[];
}

export interface AgentProfileWriteParams {
  entryIntent?: Exclude<import("./agent-entry").AgentEntryIntent,{flow:"update"}>;
  voiceId?: string | null;
  modelPreference?: ModelPreference;
  acceptedMaxFrontierAnchor?: number;
  submissionId?: string;
  expectedContentRevisionId?: string | null;
  visualDesign?: string | null;
  headPosition?: import("@influence/engine/character-portrait").CharacterHeadPosition | null;
  portraitCrop?: { sourceUrl: string; x: number; y: number; width: number; height: number } | null;
  name: string;
  personality: string;
  backstory?: string;
  strategyStyle?: string;
  werewolfStrategyStyle?: string;
  personaKey?: PersonaKey;
  gender: AgentGender;
  avatarUrl?: string;
  fullBodyReferenceUrl?: string | null;
  performanceInstructions?: string;
  avatarGenerationRequestId?: string;
}

export interface CreateAgentParams extends AgentProfileWriteParams {
  creationRequestId: string;
}

export const AGENT_GENDER_OPTIONS = [
  { value: "male", label: "Male" },
  { value: "female", label: "Female" },
  { value: "non-binary", label: "Non-binary" },
] as const;

export type AgentGender = typeof AGENT_GENDER_OPTIONS[number]["value"];

export type UpdateAgentParams = Partial<AgentProfileWriteParams> & {
  sourceReviewId?: string;
  expectedRevisionId?: string;
};

export type OwnerLearningAnalysisTrack =
  | "awaiting_evidence"
  | "evidence_rich"
  | "strategy_health_check";

export type OwnerLearningAnalysisStatus = "queued" | "retry_queued" | "running" | "ready" | "no_change" | "failed";
export type OwnerLearningStage =
  | "preparing_evidence"
  | "evidence_ready"
  | "scanning_narratives"
  | "investigating_moments"
  | "drafting_recommendations"
  | "complete";
export type OwnerLearningExecutionPhase =
  | "selection"
  | "evidence_projection"
  | "materialization"
  | "call_reservation"
  | "provider_invocation"
  | "output_validation"
  | "checkpoint_persistence"
  | "finalization";
export type OwnerLearningModelTier = "balanced" | "high_craft" | "flagship";
export type OwnerLearningReviewScope = "strategy_only" | "full_profile";
export type OwnerLearningEditableField =
  | "strategyStyle"
  | "werewolfStrategyStyle"
  | "personality"
  | "performanceInstructions";
export interface OwnerLearningPublicModelTier {
  tier: OwnerLearningModelTier;
  label: string;
  tagline: string;
  description: string;
}
export interface OwnerLearningProfilePromptState {
  threshold: 1 | 3 | null;
  prominent: boolean;
  suppressedByDismissal: boolean;
  shouldSurfaceBanner: boolean;
  hasCompletedReviewOnRevision: boolean;
  freshGamesUntilNextNudge: number;
}
export type OwnerLearningResolution =
  | "applied"
  | "manual_update"
  | "declined"
  | "no_change"
  | "failed"
  | "superseded";
export type OwnerLearningApplyDisposition =
  | "not_ready"
  | "awaiting_owner"
  | "submitted"
  | "available"
  | "applied"
  | "manual_update"
  | "declined"
  | "no_change"
  | "failed"
  | "superseded"
  | "unavailable";

interface OwnerLearningCreditDetails {
  latestEligibleCompletion: { gameId: string; completionAt: string } | null;
  refillCompletion: { gameId: string; completionAt: string } | null;
  qualifyingCompletionCount: number;
}

export type OwnerLearningCredit = OwnerLearningCreditDetails & (
  | { mode: "metered"; balance: 1; nextAvailableAt: null }
  | { mode: "metered"; balance: 0; nextAvailableAt: string | null }
  | { mode: "unlimited"; balance: null; nextAvailableAt: null }
);

export type OwnerLearningEligibleGameSummary =
  | {
      gameKind: "influence";
      outcome: "won" | "finalist" | "eliminated" | "completed";
      placement: number | null;
      playerCount: number | null;
      roundsPlayed: number | null;
      eliminatedRound: number | null;
    }
  | {
      gameKind: "werewolf";
      outcome: "won" | "lost" | "draw";
      role: "werewolf" | "villager" | "seer" | "doctor" | "hunter" | null;
      faction: "wolves" | "village" | null;
      survived: boolean | null;
      playerCount: number | null;
      daysPlayed: number | null;
      eliminationDay: number | null;
    };

export interface OwnerLearningReviewPricing {
  hasGameMasterPass: boolean;
  privileged: boolean;
  houseCreditBalance: number;
  rollingCooldownHours: number;
  tiers: {
    balanced: { includedWithEarned: boolean; extraReviewCredits: number };
    high_craft: { includedWithEarned: boolean; creditCost: number };
    flagship: { includedWithEarned: boolean; creditCost: number };
  };
}

export interface OwnerLearningEligibleInputs {
  eligibilityPolicyVersion: string;
  credit: OwnerLearningCredit;
  canSelectModelTier?: boolean;
  modelTiers?: OwnerLearningPublicModelTier[];
  reviewPricing?: OwnerLearningReviewPricing;
  profiles: Array<{
    gameKind: "influence" | "werewolf";
    agentProfileId: string;
    name: string;
    currentRevisionId: string;
    strategyStyle: string | null;
    qualifyingGameCount: number;
    freshGameCount?: number;
    games: Array<{
      gameId: string;
      slug: string;
      title?: string;
      playerId: string;
      completionAt: string;
      analyticalRevisionId: string;
      transcriptCaptureVersion: number;
      cognitiveArtifactCaptureVersion: number;
      previouslyAnalyzed: boolean;
      olderThanLastReview?: boolean;
      summary?: OwnerLearningEligibleGameSummary | null;
    }>;
    recommendedGameIds: string[];
    prompt?: OwnerLearningProfilePromptState;
  }>;
  recommendedAgentProfileId: string | null;
  prompt: {
    threshold: 1 | 3 | null;
    prominent: boolean;
    suppressedByDismissal: boolean;
  };
  openReview: null | {
    id: string;
    agentProfileId: string;
    analysisStatus: OwnerLearningAnalysisStatus;
    stage: OwnerLearningStage;
    analysisTrack: Exclude<OwnerLearningAnalysisTrack, "awaiting_evidence">;
  };
  mcp: {
    connectionState: "connected" | "not_connected";
    requiredScopesVersion: string;
  };
}

export interface OwnerLearningRecommendation {
  id?: string;
  title: string;
  disposition: "change" | "keep" | "gather_more_evidence";
  confidence: "low" | "medium" | "high";
  rationale: string;
  keepGuidance?: string;
  evidenceRefs: OwnerLearningEvidenceRef[];
  proof?: {
    kind: "observed_pattern" | "prompt_guidance_defect" | "combined";
    rubricCategory?: string;
    observedEvidence: string;
    strategicInterpretation: string;
    proposedGuidance: string;
    exactGuidanceTarget: string;
  };
}

export interface OwnerLearningEvidenceRef {
  kind: "canonical_event" | "decision" | "dialogue" | "cognition" | "game_summary";
  gameId: string;
  coordinate: string;
  sourceHash: string;
  sourceVersion: string;
}

export interface OwnerLearningFieldProposal {
  field: OwnerLearningEditableField;
  before: string;
  after: string;
  rationale?: string;
}

export interface OwnerLearningScorecardEntry {
  dimension: string;
  rating: "strong" | "solid" | "mixed" | "needs_work";
  summary: string;
}

export interface OwnerLearningStrength {
  title: string;
  summary: string;
  evidenceRefs: OwnerLearningEvidenceRef[];
}

export interface OwnerLearningProfileConflict {
  field: "personality" | "backstory" | "performanceInstructions";
  summary: string;
}

export interface OwnerLearningReviewHistoryItem {
  id: string;
  agentProfileId: string;
  gameKind: "influence" | "werewolf";
  reviewScope: OwnerLearningReviewScope;
  modelTier: OwnerLearningModelTier;
  analysisTrack: OwnerLearningAnalysisTrack;
  analysisStatus: OwnerLearningAnalysisStatus;
  resolution: OwnerLearningResolution | null;
  selectedGameCount: number;
  diagnosisPreview: string | null;
  recommendationCount: number;
  scorecard: OwnerLearningScorecardEntry[] | null;
  appliedFields: OwnerLearningEditableField[];
  createdAt: string;
  completedAt: string | null;
  resolvedAt: string | null;
}

export interface OwnerLearningReview {
  gameKind: "influence" | "werewolf";
  id: string;
  agentProfileId: string;
  reviewedRevisionId: string;
  selectedGameIds: string[];
  reviewScope?: OwnerLearningReviewScope;
  modelTier?: OwnerLearningModelTier;
  analysisTrack: OwnerLearningAnalysisTrack;
  analysisStatus: OwnerLearningAnalysisStatus;
  stage: OwnerLearningStage;
  executionPhase?: OwnerLearningExecutionPhase | null;
  capacitySubstatus: "waiting_for_capacity" | "using_standard_capacity" | null;
  resolution: OwnerLearningResolution | null;
  result: null | {
    diagnosis: string;
    analysisTrack: Exclude<OwnerLearningAnalysisTrack, "awaiting_evidence">;
    strategyHealthClassification?: "guidance_gap" | "execution_gap" | "no_clear_strategy_defect";
    scorecard?: OwnerLearningScorecardEntry[];
    strengths?: OwnerLearningStrength[];
    profileConflicts?: OwnerLearningProfileConflict[];
    recommendations: OwnerLearningRecommendation[];
    proposal?: {
      field: OwnerLearningEditableField;
      before: string;
      after: string;
      fieldChanges?: OwnerLearningFieldProposal[];
    };
    noChange?: { rationale: string };
  };
  proposalFingerprint: string | null;
  safeFailureCode: string | null;
  retryable: boolean;
  ownerRetriesRemaining: 0 | 1;
  logicalCallCount: number;
  diveCount: number;
  liveThemes?: string[];
  applyDisposition: OwnerLearningApplyDisposition;
  applySubmissionState?: "reviewing" | "held" | null;
  evidence: {
    games: Array<{
      gameId: string;
      slug?: string;
      title?: string;
      position: number;
      canonicalFacts: unknown;
      candidateMoments: Array<Record<string, unknown>>;
      sourceCaptureVersion: string;
      sourceHash: string;
    }>;
  };
  application: null | {
    sourceRecommendationIds: string[];
    priorRevisionId: string;
    resultingRevisionId: string | null;
    priorStrategyStyle: string;
    resultingStrategyStyle: string;
    appliedFieldChanges?: Partial<Record<OwnerLearningEditableField, { before: string; after: string }>> | null;
    mutationReceipt: Record<string, unknown>;
    appliedAt: string | null;
  };
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export type OwnerLearningReviewStatus = Pick<
  OwnerLearningReview,
  | "analysisStatus"
  | "stage"
  | "executionPhase"
  | "capacitySubstatus"
  | "resolution"
  | "proposalFingerprint"
  | "safeFailureCode"
  | "retryable"
  | "ownerRetriesRemaining"
  | "logicalCallCount"
  | "diveCount"
  | "applyDisposition"
  | "applySubmissionState"
  | "updatedAt"
  | "resolvedAt"
> & {
  hasCheckpoint?: boolean;
};

export interface OwnerLearningPreflight {
  status: "awaiting_evidence" | "ready" | "generation_unavailable";
  selection: {
    gameKind: "influence" | "werewolf";
    agentProfileId: string;
    agentProfileName: string;
    reviewedRevisionId: string;
    gameIds: string[];
  };
  evidence: {
    analysisTrack: OwnerLearningAnalysisTrack;
    games: Array<{
      gameId: string;
      canonicalFacts: unknown;
      candidateMoments: Array<{
        id: string;
        gameId: string;
        anchorKind: "canonical_event" | "decision" | "dialogue" | "cognition";
        sourceCoordinate: string;
        sourceHash: string;
        round: number | null;
        phase: string | null;
      }>;
      narrativeCoverage: "rich" | "thin";
      sourceHash: string;
      sourceCaptureVersion: string;
    }>;
  };
}

export interface OwnerLearningStartResult {
  status:
    | "started"
    | "existing_review"
    | "existing_open_review"
    | "awaiting_evidence"
    | "generation_unavailable"
    | "no_credit"
    | "rolling_limited";
  reviewId: string | null;
  nextEligibleAt: string | null;
  preflight: OwnerLearningPreflight | null;
}

export interface OwnerLearningApplyResult {
  reviewId: string;
  proposalFingerprint: string;
  sourceRecommendationIds: string[];
  priorRevisionId: string;
  resultingRevisionId: string | null;
  priorStrategyStyle: string;
  resultingStrategyStyle: string;
  receipt: AgentMutationReceipt;
  appliedAt: string | null;
  replayed: boolean;
}

export interface CharacterImageDraft {
  basedOn?: { name:string;personaKey:string;visualDesign:string;performanceInstructions:string };
  requestId: string; fullBodyReferenceUrl: string; width: number; height: number;
  headSuggestion?: import("@influence/engine/character-portrait").CharacterHeadPosition | null;
  avatarUrl: string | null; portraitCrop: import("@influence/engine/character-portrait").PortraitCrop | null; cropWarning: string | null;
}
export interface GeneratePersonalityParams {
  selectedFields?: import("@influence/engine/agent-creation-assistant").CharacterField[];
  changeRequest?: string;
  allowPersonaChange?: boolean;
  creationTraitIds?: string[];
  traits?: string;
  occupation?: string;
  backstoryIdea?: string;
  archetype?: string;
  name?: string;
  gender?: AgentGender;
  existingProfile?: {
    name?: string;
    backstory?: string;
    personality?: string;
    strategyStyle?: string;
    werewolfStrategyStyle?: string;
    performanceInstructions?: string;
    visualDesign?: string;
    avatarUrl?: string | null;
    fullBodyReferenceUrl?: string | null;
    personaKey?: string;
    gender?: AgentGender;
  };
}

export interface GeneratePersonalityResult {
  introQuips: string[];
  performanceInstructions: string;
  visualDesign: string;
  name: string;
  backstory: string | null;
  personality: string;
  strategyStyle: string | null;
  werewolfStrategyStyle: string | null;
  personaKey: PersonaKey;
  gender: AgentGender;
}

// ---------------------------------------------------------------------------
// Saved agent profile API calls
// ---------------------------------------------------------------------------

export async function listAgents(signal?: AbortSignal): Promise<SavedAgent[]> {
  return apiFetch("/api/agent-profiles", { cache: "no-store",signal });
}

export async function getAgent(id: string): Promise<SavedAgent> {
  return apiFetch(`/api/agent-profiles/${id}`, { cache: "no-store" });
}

export async function getAgentByCreationRequestId(creationRequestId: string): Promise<SavedAgent | null> {
  try {
    return await apiFetch(`/api/agent-profiles/creation-requests/${encodeURIComponent(creationRequestId)}`);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export async function createAgent(
  params: CreateAgentParams,
): Promise<SavedAgent> {
  const agent = await apiFetch<SavedAgent>("/api/agent-profiles", {
    method: "POST",
    body: JSON.stringify({ ...params, posthogSessionId: getConversionSessionId() }),
  });
  return agent;
}

export async function updateAgent(
  id: string,
  params: UpdateAgentParams,
): Promise<SavedAgent> {
  const agent = await apiFetch<SavedAgent>(`/api/agent-profiles/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ ...params, posthogSessionId: getConversionSessionId() }),
  });
  return agent;
}

export async function getOwnerLearningEligibleInputs(): Promise<OwnerLearningEligibleInputs> {
  return apiFetch("/api/agent-learning/eligible-inputs");
}

export async function recordOwnerLearningPromptImpression(
  threshold: 1 | 3,
): Promise<{ recorded: boolean }> {
  return apiFetch("/api/agent-learning/prompts/impression", {
    method: "POST",
    body: JSON.stringify({ threshold }),
  });
}

export async function dismissOwnerLearningPrompt(input?: {
  agentProfileId?: string;
  gameKind?: "influence" | "werewolf";
}): Promise<{ recorded: boolean }> {
  return apiFetch("/api/agent-learning/prompts/dismiss", {
    method: "POST",
    ...(input?.agentProfileId
      ? { body: JSON.stringify(input) }
      : {}),
  });
}

export async function getAgentLearningHistory(
  agentProfileId: string,
  limit = 10,
): Promise<{ reviews: OwnerLearningReviewHistoryItem[] }> {
  return apiFetch(
    `/api/agent-learning/agents/${encodeURIComponent(agentProfileId)}/history?limit=${encodeURIComponent(String(limit))}`,
  );
}

export async function preflightOwnerLearningReview(input: {
  agentProfileId: string;
  gameIds: string[];
}): Promise<OwnerLearningPreflight> {
  return apiFetch("/api/agent-learning/reviews/preflight", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function listOpenOwnerLearningReviews(): Promise<OwnerLearningReview[]> {
  return apiFetch("/api/agent-learning/reviews/open");
}

export async function startOwnerLearningReview(input: {
  agentProfileId: string;
  gameIds: string[];
  idempotencyKey: string;
  reviewScope?: OwnerLearningReviewScope;
  modelTier?: OwnerLearningModelTier;
  useHouseCredits?: boolean;
  includePendingMemory?: boolean;
}): Promise<OwnerLearningStartResult> {
  return apiFetch("/api/agent-learning/reviews", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function getOwnerLearningReview(
  reviewId: string,
  agentProfileId?: string,
): Promise<OwnerLearningReview> {
  const query = agentProfileId
    ? `?agentProfileId=${encodeURIComponent(agentProfileId)}`
    : "";
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}${query}`);
}

export async function getOwnerLearningReviewStatus(
  reviewId: string,
  agentProfileId?: string,
): Promise<OwnerLearningReviewStatus> {
  const query = agentProfileId
    ? `?agentProfileId=${encodeURIComponent(agentProfileId)}`
    : "";
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}/status${query}`);
}

export async function retryOwnerLearningReview(reviewId: string): Promise<OwnerLearningReview> {
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}/retry`, {
    method: "POST",
  });
}

export async function recordOwnerLearningRecommendationsViewed(
  reviewId: string,
): Promise<{ recorded: boolean }> {
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}/viewed`, {
    method: "POST",
  });
}

export async function recordOwnerLearningManualEditorOpened(
  reviewId: string,
): Promise<{ recorded: boolean }> {
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}/manual-editor-opened`, {
    method: "POST",
    keepalive: true,
  });
}

export async function recordOwnerLearningMcpOfferViewed(
  reviewId: string,
): Promise<{ recorded: boolean }> {
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}/mcp-offer-viewed`, {
    method: "POST",
  });
}

export async function applyOwnerLearningReview(
  reviewId: string,
  proposalFingerprint: string,
  options?: {
    selectedFields?: OwnerLearningEditableField[];
    overrides?: Partial<Record<OwnerLearningEditableField, string>>;
  },
): Promise<OwnerLearningApplyResult> {
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}/apply`, {
    method: "POST",
    body: JSON.stringify({
      proposalFingerprint,
      ...(options?.selectedFields ? { selectedFields: options.selectedFields } : {}),
      ...(options?.overrides && Object.keys(options.overrides).length > 0
        ? { overrides: options.overrides }
        : {}),
    }),
  });
}

export async function resolveOwnerLearningReview(
  reviewId: string,
  resolution: "declined" | "failed",
): Promise<OwnerLearningReview> {
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}/resolve`, {
    method: "POST",
    body: JSON.stringify({ resolution }),
  });
}

export async function deleteAgent(id: string): Promise<void> {
  await apiFetch(`/api/agent-profiles/${id}`, { method: "DELETE" });
}

export interface AnonymousUsageSummary {
  used: boolean;
  count?: number;
  limit?: number;
  remaining?: number;
  humanSessionValid?: boolean;
}

export interface AnonymousCreationTurn {
  action?: import("@influence/engine/agent-creation-assistant").AgentCreationAction;
  reply: string;
  profile: GeneratePersonalityResult | null;
  updatedFields?: import("@influence/engine/agent-creation-assistant").CharacterField[];
  continuationToken?: string;
  usage?: {
    used: boolean;
    count: number;
    limit: number;
    remaining: number;
  };
}

export interface AgentCreationTurnRequest {
  message: string;
  creationTraitIds: AgentCreationTraitId[];
  history?: string[];
  draft?: Partial<
    Record<
      import("@influence/engine/agent-creation-assistant").CharacterField,
      string
    >
  >;
  sections?: import("@influence/engine/agent-creation-assistant").CharacterField[];
  hasImage?: boolean;
  editing?: boolean;
  continuationToken?: string;
}

export interface AgentCreationTurnResponse {
  action: import("@influence/engine/agent-creation-assistant").AgentCreationAction;
  reply: string;
  profile: GeneratePersonalityResult | null;
  updatedFields: import("@influence/engine/agent-creation-assistant").CharacterField[];
  continuationToken?: string;
}

export async function runAgentCreationTurn(
  input: AgentCreationTurnRequest,
): Promise<AgentCreationTurnResponse> {
  return apiFetch("/api/agent-profiles/creation-turn", {
    method: "POST",
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(60_000),
  });
}

export async function getAnonymousCharacterUsage(): Promise<AnonymousUsageSummary> {
  return apiFetch("/api/agent-profiles/anonymous", {
    credentials: "include",
  });
}

export async function warmAnonymousHumanVerification(
  turnstileToken: string,
  signal?: AbortSignal,
): Promise<{
  verified: true;
  anonymousProof: string;
  expiresAt?: string;
  db: "warm" | "waking" | "cold";
}> {
  const url = resolveApiUrl("/api/agent-profiles/anonymous/warm");
  const response = await fetch(url, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    signal,
    headers: {
      "Content-Type": "application/json",
      ...stagingGateHeaders(url),
    },
    body: JSON.stringify({ turnstileToken }),
  });
  if (!response.ok) {
    const text = await readApiErrorBody(response, true);
    throw apiErrorFromResponse(response, text);
  }
  return response.json() as Promise<{
    verified: true;
    anonymousProof: string;
    expiresAt?: string;
    db: "warm" | "waking" | "cold";
  }>;
}

export interface GenerateAnonymousCharacterOptions {
  turnstileToken?: string;
  history?: string[];
  draft?: Partial<
    Record<
      import("@influence/engine/agent-creation-assistant").CharacterField,
      string
    >
  >;
  sections?: import("@influence/engine/agent-creation-assistant").CharacterField[];
  stage?: "soul" | "full";
  continuationToken?: string;
}

export async function generateAnonymousCharacter(
  message: string,
  creationTraitIds: AgentCreationTraitId[],
  turnstileOrOptions?: string | GenerateAnonymousCharacterOptions,
): Promise<AnonymousCreationTurn> {
  const options: GenerateAnonymousCharacterOptions =
    typeof turnstileOrOptions === "string"
      ? { turnstileToken: turnstileOrOptions }
      : (turnstileOrOptions ?? {});
  return apiFetch("/api/agent-profiles/anonymous", {
    method: "POST",
    credentials: "include",
    body: JSON.stringify({
      message,
      creationTraitIds,
      ...(options.turnstileToken ? { turnstileToken: options.turnstileToken } : {}),
      ...(options.history?.length ? { history: options.history } : {}),
      ...(options.draft ? { draft: options.draft } : {}),
      ...(options.sections?.length ? { sections: options.sections } : {}),
      ...(options.stage ? { stage: options.stage } : {}),
      ...(options.continuationToken ? { continuationToken: options.continuationToken } : {}),
    }),
    signal: AbortSignal.timeout(60_000),
  });
}

export interface AnonymousVisualDesignRequest {
  name: string;
  gender: string;
  personaKey: string;
  personality: string;
  backstory: string;
  performanceInstructions?: string;
  existingVisualDesign?: string;
  creationTraitIds: AgentCreationTraitId[];
  visualNote?: string;
  turnstileToken?: string;
}

export async function generateAnonymousVisualDesign(
  input: AnonymousVisualDesignRequest,
  signal?: AbortSignal,
): Promise<{ visualDesign: string; db: "warm" | "waking" }> {
  return apiFetch("/api/agent-profiles/anonymous/visual-design", {
    method: "POST",
    credentials: "include",
    body: JSON.stringify(input),
    signal: signal ?? AbortSignal.timeout(45_000),
  });
}

export async function generatePersonality(
  params: GeneratePersonalityParams,
): Promise<GeneratePersonalityResult> {
  return apiFetch("/api/agent-profiles/generate", {
    method: "POST",
    body: JSON.stringify(params),
  });
}

// ---------------------------------------------------------------------------
// Game detail types (for the game viewer)
// ---------------------------------------------------------------------------

/** Engine phase names plus the web-only suspended transport state. */
export type PhaseKey = `${EnginePhase}` | "SUSPENDED";

export type PlayerState = "alive" | "eliminated" | "unknown";

export interface GamePlayer {
  /** Selection saved for this game; not per-turn fallback attribution. */
  modelPreference?: ModelPreference;
  id: string;
  name: string;
  persona: string;
  personaKey?: string;
  status: PlayerState;
  shielded: boolean;
  pressureStatus?: GameWatchPlayerPressureStatus;
  exposeScore?: number;
  avatarUrl?: string;
  currentAgent?: PublicReplayAgentPreview | null;
}

export type TranscriptScope = "public" | "mingle" | "huddle" | "whisper" | "system" | "diary" | "thinking";

export interface WhisperRoomPlayerRef {
  id: string;
  name: string;
}

export interface WhisperRoomAllocation {
  roomId: number;
  round: number;
  beat: number;
  playerIds: string[];
}

export interface WhisperSessionDiagnostics {
  round: number;
  beat: number;
  roomCount: number;
  eligiblePlayers: WhisperRoomPlayerRef[];
  choices: Array<{
    player: WhisperRoomPlayerRef;
    requestedRoomId: number | null;
    assignedRoomId: number;
    status: "valid" | "missing" | "invalid";
  }>;
  allocatedRooms: Array<{
    roomId: number;
    beat: number;
    players: WhisperRoomPlayerRef[];
    conversationRan: boolean;
  }>;
}

export interface WhisperRoomMetadata {
  rooms: WhisperRoomAllocation[];
  excluded: string[];
  diagnostics?: WhisperSessionDiagnostics;
}

export interface WsRoomMetadata {
  rooms: WhisperRoomAllocation[];
  excluded: string[];
}

export interface TranscriptEntry {
  formalSpeech?: import("@influence/engine").FormalSpeechPresentation;
  allianceIntroduction?: import("@influence/engine/alliance-introductions").AllianceIntroduction;
  diaryHighlight?: import("@influence/engine/diary-highlights").DiaryHighlightPresentation;
  allianceSession?: import("@influence/engine/alliance-introductions").AllianceSessionPresentation;
  houseResult?: import("@influence/engine").TranscriptDialogueContext["houseResult"];
  retrospectiveSource?: { eventSequence: number; ordinal: number };
  dialogueKind?: import("@influence/engine").TranscriptDialogueKind | null;
  firstDurableEventSequence?: number | null;
  speakerPlayerId?: string | null;
  presentationPurpose?: "farewell";
  decisionSpeech?: { action: string; actorId: string; receiptEntrySequence?: number };
  acceptedBallot?: { voterId: string; targetId: string; purpose: "empower" | "eliminate" | "winner" };
  visualScene?: { id: string; roomId: import("@influence/engine/visual-mode").VisualRoomId };
  entrySequence?: number;
  anonymous?: boolean;
  /** Durable live publication identity and catch-up classification. */
  publicationSequence?: number;
  liveCatchUp?: boolean;
  id: number;
  gameId: string;
  round: number;
  phase: PhaseKey;
  fromPlayerId: string | null;
  fromPlayerName: string | null;
  scope: TranscriptScope;
  toPlayerIds: string[] | null;
  roomId?: number;
  roomMetadata?: WhisperRoomMetadata;
  text: string;
  thinking?: string | null;
  timestamp: number;
}

export interface GameDetail {
  episode?: EpisodePresentation;
  audioMode?: boolean;
  visualMode?: boolean;
  mediaProduction?: import("@influence/engine/house-participation").GameMediaProductionFlags;
  visualFailurePolicy?: "best_effort" | "require_visuals";
  visualImageModel?: VisualImageModelId;
  visualFallbackImageModel?: VisualFallbackImageModelId;
  visualFallbackTrigger?: VisualFallbackTrigger;
  visualPaused?: boolean;
  id: string;
  slug: string;
  status: GameStatus;
  /** Missing only on legacy/mock payloads; the presentation router defaults those to classic. */
  gameKernel?: GameKernel;
  gameKernelSource?: GameKernelSource;
  gameKernelDiagnostics?: GameKernelContradictionDiagnostic[];
  currentRound: number;
  maxRounds: number;
  currentPhase: PhaseKey;
  /** Configured capacity, independent of the number of joined players. */
  playerCount: number;
  players: GamePlayer[];
  modelLabel: string;
  visibility: GameVisibility;
  /** Missing historical versions use v1. */
  gameSchemaVersion?: 1 | 2;
  empowerRevoteVersion?: EmpowerRevoteVersion;
  /** Frozen game configuration; absent only on historical/mock payloads. */
  formatManifest?: EngineLaunchFormatId[];
  seasonId?: string;
  trackType?: TrackType;
  /** Non-PII flag indicating whether this game has self-serve custom-host billing metadata. */
  hasCustomHost?: boolean;
  season?: Pick<SeasonIdentity, "id" | "slug" | "name">;
  rated?: boolean;
  /** Whether a waiting game's cast is already locked. */
  castLocked?: boolean;
  competitionReceipts?: GameCompetitionReceipt[];
  winner?: string;
  winnerPersona?: string;
  finalists?: [string, string];
  errorInfo?: string;
  kernelHealth?: KernelHealthSummary;
  watchState?: GameWatchState;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

/** Public transcript entry received over WebSocket (matches PublicWsTranscriptEntry in packages/api) */
export interface WsTranscriptEntry {
  formalSpeech?: import("@influence/engine").FormalSpeechPresentation;
  allianceIntroduction?: import("@influence/engine/alliance-introductions").AllianceIntroduction;
  diaryHighlight?: import("@influence/engine/diary-highlights").DiaryHighlightPresentation;
  allianceSession?: import("@influence/engine/alliance-introductions").AllianceSessionPresentation;
  houseResult?: import("@influence/engine").TranscriptDialogueContext["houseResult"];
  dialogueKind?: import("@influence/engine").TranscriptDialogueKind | null;
  firstDurableEventSequence?: number | null;
  speakerPlayerId?: string | null;
  presentationPurpose?: "farewell";
  decisionSpeech?: { action: string; actorId: string; receiptEntrySequence?: number };
  acceptedBallot?: { voterId: string; targetId: string; purpose: "empower" | "eliminate" | "winner" };
  visualScene?: { id: string; roomId: import("@influence/engine/visual-mode").VisualRoomId };
  /** Durable game-local dialogue identity. */
  entrySequence?: number;
  round: number;
  phase: string;
  from: string; // player UUID or "SYSTEM"
  scope: TranscriptScope;
  to?: string[];
  roomId?: number;
  roomMetadata?: WsRoomMetadata;
  text: string;
  thinking?: string | null;
  anonymous?: boolean;
  displayOrder?: number;
  timestamp: number;
}

/** Choreography payload inside one sequenced durable publication. */
export type WsPublicationPayload =
  | {
      type: "viewer_decision_event";
      /** Combined with event.sequence, this is the idempotent client key. */
      gameId: string;
      event: ViewerDecisionEvent;
    }
  | {
      type: "phase_change";
      phase: PhaseKey;
      round: number;
      alivePlayers: string[];
    }
  | { type: "message"; entry: WsTranscriptEntry }
  | {
      type: "player_eliminated";
      playerId: string;
      playerName: string;
      round: number;
    }
  | {
      type: "game_over";
      winner?: string;
      winnerName?: string;
      totalRounds: number;
    }
  | {
      type: "game_status";
      gameId: string;
      status: "suspended" | "cancelled";
      terminal: boolean;
      reasonCode: string;
      message?: string;
    };

export interface WsPublicationEvent {
  type: "publication";
  gameId: string;
  publicationSequence: number;
  turnSequence: number;
  payload: WsPublicationPayload;
}

/** WebSocket frames pushed from the server (matches WsOutboundEvent in packages/api). */
export type WsGameEvent =
  | {
      type: "watch_state";
      state: GameWatchState;
      /** Highest due publication represented by this current-state snapshot. */
      throughPublicationSequence: number;
    }
  | WsPublicationEvent
  | {
      type: "error";
      message: string;
    };

/** Viewer reducer input after the WebSocket hook unwraps durable publications. */
export type WsViewerEvent =
  | Exclude<WsGameEvent, WsPublicationEvent>
  | (WsPublicationPayload & { publicationSequence?: number; liveCatchUp?: boolean });

// ---------------------------------------------------------------------------
// Game detail API calls
// ---------------------------------------------------------------------------

export async function hideGame(id: string): Promise<void> {
  await apiFetch(`/api/games/${id}/hide`, { method: "PATCH" });
}

export async function unhideGame(id: string): Promise<void> {
  await apiFetch(`/api/games/${id}/unhide`, { method: "PATCH" });
}

export async function getGame(id: string, signal?: AbortSignal): Promise<GameDetail> {
  return apiFetch(`/api/games/${id}`, { signal });
}

export async function getGameTranscript(
  id: string,
): Promise<TranscriptEntry[]> {
  return apiFetch(`/api/games/${id}/transcript`);
}

export interface GamePresentation {
  gameId: string;
  throughSequence: number;
  phaseStartSequence: number;
  status: GameStatus;
  finished: boolean;
  watchState: GameWatchState;
  frames: GameWatchReplayFrame[];
  messages: Array<{ id: number; entry: WsTranscriptEntry }>;
}

function extractStaticWatchPlayerIdentity(player: GameWatchPlayer) {
  return {
    persona: player.persona,
    ...(player.personaKey !== undefined && { personaKey: player.personaKey }),
    ...(player.avatarUrl !== undefined && { avatarUrl: player.avatarUrl }),
    ...(player.currentAgent !== undefined && { currentAgent: player.currentAgent }),
    ...(player.modelPreference !== undefined && { modelPreference: player.modelPreference }),
  };
}

function hydrateCompactFramePlayers(
  frames: GameWatchReplayFrame[],
  identityPlayers: readonly GameWatchPlayer[],
): GameWatchReplayFrame[] {
  if (!frames.length || !identityPlayers.length) return frames;
  const staticIdentityById = new Map(
    identityPlayers.map((player) => [player.id, extractStaticWatchPlayerIdentity(player)] as const),
  );
  return frames.map((frame) => ({
    ...frame,
    players: frame.players.map((player) => {
      if (player.persona !== undefined) return player;
      const identity = staticIdentityById.get(player.id);
      if (!identity) return player;
      return {
        ...identity,
        id: player.id,
        name: player.name,
        status: player.status,
        shielded: player.shielded,
        ...(player.pressureStatus !== undefined && { pressureStatus: player.pressureStatus }),
        ...(player.exposeScore !== undefined && { exposeScore: player.exposeScore }),
      };
    }),
  }));
}

export function hydrateCompactGamePresentation(presentation: GamePresentation): GamePresentation {
  if (!presentation.frames.length || !presentation.watchState?.players?.length) return presentation;
  return {
    ...presentation,
    frames: hydrateCompactFramePlayers(presentation.frames, presentation.watchState.players),
  };
}

export function hydrateCompactReplayWatchFrames(frames: GameWatchReplayFrame[]): GameWatchReplayFrame[] {
  if (frames.length <= 1 || !frames[0]?.players?.length) return frames;
  return hydrateCompactFramePlayers(frames, frames[0].players);
}

export async function getGamePresentation(id: string, afterSequence: number, signal?: AbortSignal): Promise<GamePresentation> {
  const presentation = await apiFetch<GamePresentation>(`/api/games/${id}/presentation?afterSequence=${afterSequence}&compact=1`, { signal });
  return hydrateCompactGamePresentation(presentation);
}

export async function getGameReplayWatchFrames(
  id: string,
  options: {
    afterSequence?: number;
    presentationOnly?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<GameWatchReplayFrame[]> {
  const params = new URLSearchParams();
  if (options.afterSequence !== undefined) {
    params.set("afterSequence", String(options.afterSequence));
  }
  if (options.presentationOnly !== undefined) {
    params.set("presentationOnly", String(options.presentationOnly));
  }
  params.set("compact", "1");
  const query = params.size === 0 ? "" : `?${params.toString()}`;
  const frames = await apiFetch<GameWatchReplayFrame[]>(`/api/games/${id}/replay-watch-frames${query}`, {
    signal: options.signal,
  });
  return hydrateCompactReplayWatchFrames(frames);
}

// ---------------------------------------------------------------------------
// Admin agent profile types
// ---------------------------------------------------------------------------

export type AdminOwnerLearningAcceptance = "accepted" | "not_accepted" | "not_applicable" | "pending";
export type AdminOwnerLearningDisposition =
  | "not_ready"
  | "awaiting_owner"
  | "submitted"
  | "applied"
  | "manual_update"
  | "declined"
  | "no_change"
  | "failed"
  | "superseded";

export interface AdminOwnerLearningTokenTotals {
  input: number;
  cachedInput: number;
  totalOutput: number;
  reasoning: number;
  visibleOutput: number;
  unavailableCallCount: number;
}

export interface AdminOwnerLearningCostTotals {
  actualMicrousd: number;
  estimatedMicrousd: number;
  unavailableCallCount: number;
}

export interface AdminOwnerLearningFailureDiagnostic {
  id: string;
  phase: "selection" | "evidence_projection" | "materialization" | "call_reservation" | "provider_invocation" | "output_validation" | "checkpoint_persistence" | "finalization" | null;
  safeFailureCode: string;
  errorClass: string;
  errorCode: string | null;
  message: string;
  firstApplicationStackFrame: string | null;
  fingerprint: string;
  callId: string | null;
  callOrdinal: number | null;
  attemptOrdinal: number | null;
  providerRequestId: string | null;
  providerResponseId: string | null;
  occurredAt: string;
  evidence: {
    manifestId: string;
    state: "pending" | "stored" | "degraded" | "legacy_unavailable";
    byteLength: number | null;
    sha256: string | null;
    lastStorageError: string | null;
  };
}

export interface AdminOwnerLearningReviewSummary {
  id: string;
  gameKind: "influence" | "werewolf";
  owner: { userId: string; displayName: string | null; handle: string | null };
  agent: { profileId: string; name: string };
  reviewedRevision: { id: string; ordinal: number | null };
  track: "evidence_rich" | "strategy_health_check";
  status: OwnerLearningAnalysisStatus;
  stage: OwnerLearningStage;
  resolution: OwnerLearningResolution | null;
  model: string;
  disposition: AdminOwnerLearningDisposition;
  acceptance: AdminOwnerLearningAcceptance;
  logicalCallCount: number;
  diveCount: number;
  failure: AdminOwnerLearningFailureDiagnostic | null;
  tokens: AdminOwnerLearningTokenTotals;
  cost: AdminOwnerLearningCostTotals;
  createdAt: string;
  completedAt: string | null;
  resolvedAt: string | null;
}

export interface AdminOwnerLearningAnalytics {
  reviewCount: number;
  eventCounts: Record<string, number | undefined>;
  tokens: AdminOwnerLearningTokenTotals;
  cost: AdminOwnerLearningCostTotals;
  averageCompletionLatencyMs: number | null;
}

export interface AdminOwnerLearningReviewList {
  reviews: AdminOwnerLearningReviewSummary[];
  analytics: AdminOwnerLearningAnalytics;
  truncated: boolean;
}

export interface AdminOwnerLearningReviewDetail {
  id: string;
  gameKind: "influence" | "werewolf";
  owner: AdminOwnerLearningReviewSummary["owner"];
  agent: AdminOwnerLearningReviewSummary["agent"];
  reviewedRevision: AdminOwnerLearningReviewSummary["reviewedRevision"];
  policy: {
    eligibility: string;
    evidence: string;
    reviewer: string;
    prompt: string;
    schema: string;
    provider: string;
    model: string;
  };
  lifecycle: {
    track: "evidence_rich" | "strategy_health_check";
    status: OwnerLearningAnalysisStatus;
    stage: OwnerLearningStage;
    executionPhase: AdminOwnerLearningFailureDiagnostic["phase"];
    capacitySubstatus: string | null;
    resolution: OwnerLearningResolution | null;
    safeFailureCode: string | null;
    retryable: boolean;
    ownerRetryCount: number;
    ownerRetriesRemaining: 0 | 1;
    retryTargetAttemptId: string | null;
    logicalCallCount: number;
    diveCount: number;
    createdAt: string;
    startedAt: string | null;
    completedAt: string | null;
    resolvedAt: string | null;
    updatedAt: string;
  };
  disposition: AdminOwnerLearningDisposition;
  acceptance: AdminOwnerLearningAcceptance;
  calls: Array<{
    id: string;
    ordinal: number;
    attemptOrdinal: number;
    retryOfAttemptId: string | null;
    executionKind: "provider_invocation" | "local_recovery";
    providerTurnProtocol: string;
    executionFingerprint: string;
    retryOfExecutionFingerprint: string | null;
    state: string;
    stage: string;
    requestedTier: string;
    effectiveTier: string | null;
    requestedReasoningEffort: string;
    capacityPath: string | null;
    flex429Count: number;
    terminalHttpStatus: number | null;
    providerRequestId: string | null;
    providerResponseId: string | null;
    providerResponseObservedAt: string | null;
    providerResponseSha256: string | null;
    requestEvidence: { sha256: string | null; byteLength: number | null };
    responseEvidence: { sha256: string | null; byteLength: number | null };
    evidenceState: string;
    failureDiagnosticId: string | null;
    safeFailureCode: string | null;
    latencyMs: number | null;
    tokens: {
      input: number | null;
      cachedInput: number | null;
      totalOutput: number | null;
      reasoning: number | null;
      visibleOutput: number | null;
    };
    cost: {
      source: "actual" | "estimated" | "unavailable";
      microusd: number | null;
      pricingSourceId: string | null;
      rateCardVersion: string | null;
      pricedAt: string | null;
    };
    dispatchedAt: string | null;
    completedAt: string | null;
  }>;
  diagnostics: AdminOwnerLearningFailureDiagnostic[];
  tokens: AdminOwnerLearningTokenTotals;
  cost: AdminOwnerLearningCostTotals;
  application: null | {
    appliedAt: string | null;
  };
}

export interface AdminOwnerLearningReviewFilters {
  dateFrom?: string;
  dateTo?: string;
  track?: "evidence_rich" | "strategy_health_check";
  status?: OwnerLearningAnalysisStatus;
  model?: string;
  resolution?: OwnerLearningResolution | "open";
  application?: AdminOwnerLearningAcceptance;
}

export async function listAdminOwnerLearningReviews(
  filters: AdminOwnerLearningReviewFilters = {},
): Promise<AdminOwnerLearningReviewList> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, value);
  }
  const query = params.toString();
  return apiFetch(`/api/admin/owner-learning-reviews${query ? `?${query}` : ""}`);
}

export async function getAdminOwnerLearningReview(
  reviewId: string,
): Promise<AdminOwnerLearningReviewDetail> {
  return apiFetch(`/api/admin/owner-learning-reviews/${encodeURIComponent(reviewId)}`);
}

export type AdminOwnerLearningFailureContent = {
  schemaVersion: 1;
  state: "complete" | "partial" | "final_chunk";
  diagnostic: Omit<AdminOwnerLearningFailureDiagnostic, "evidence">;
  manifest: {
    id: string;
    state: "stored";
    contentType: string;
    byteLength: number;
    sha256: string;
    metadata: Record<string, unknown>;
  };
  content: string;
  contentBase64: string;
  offsetBytes: number;
  returnedByteLength: number;
  totalByteLength: number;
  nextOffsetBytes?: number;
  truncated: boolean;
  sha256: string;
  hashScope: "complete_object" | "chunk";
} | {
  schemaVersion: 1;
  state: "pending" | "degraded" | "legacy_unavailable" | "integrity_mismatch" | "storage_error";
  error: string;
  retryable: boolean;
};

export async function getAdminOwnerLearningFailureContent(
  reviewId: string,
  diagnosticId: string,
  options: { offsetBytes?: number; maxBytes?: number } = {},
): Promise<AdminOwnerLearningFailureContent> {
  const params = new URLSearchParams();
  if (options.offsetBytes !== undefined) params.set("offsetBytes", String(options.offsetBytes));
  if (options.maxBytes !== undefined) params.set("maxBytes", String(options.maxBytes));
  const query = params.toString();
  try {
    return await apiFetch(
      `/api/admin/owner-learning-reviews/${encodeURIComponent(reviewId)}/diagnostics/${encodeURIComponent(diagnosticId)}/content${query ? `?${query}` : ""}`,
    );
  } catch (error) {
    if (
      error instanceof ApiError
      && error.status === 503
      && error.payload?.schemaVersion === 1
      && (error.payload.state === "integrity_mismatch" || error.payload.state === "storage_error")
      && typeof error.payload.error === "string"
      && typeof error.payload.retryable === "boolean"
    ) {
      return error.payload as AdminOwnerLearningFailureContent;
    }
    throw error;
  }
}

export interface AdminAgent {
  modelPreference?: ModelPreference;
  id: string;
  publicProfileAvailable: boolean;
  userId: string;
  name: string;
  backstory: string | null;
  personality: string;
  strategyStyle: string | null;
  personaKey: PersonaKey | null;
  avatarUrl: string | null;
  gamesPlayed: number;
  gamesWon: number;
  ownerWallet: string | null;
  ownerDisplayName: string | null;
  ownerPublicId?: string | null;
  ownerHandle?: string | null;
  ownerBannedAt?: string | null;
  archivedAt?: string | null;
  moderationRequired?: boolean;
  moderationStatus?: "approved" | "pending" | "rejected" | "unscreened";
  pendingModerationReviewId?: string | null;
  lastGameAt?: string | null;
  lastActivityAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Admin agent profile API calls
// ---------------------------------------------------------------------------

export async function listAdminAgents(): Promise<AdminAgent[]> {
  return apiFetch("/api/admin/agents");
}

export interface AdminAnonymousWindowStats {
  text_requests: number;
  visitors: number;
  failures: number;
  pending: number;
  unpriced: number;
  estimated_microusd: number;
  last_activity: string | null;
}

export interface AdminAnonymousOverview {
  last24h: AdminAnonymousWindowStats;
  last7d: AdminAnonymousWindowStats;
  last30d: AdminAnonymousWindowStats;
  source: "postgres" | "cloud_dynamodb" | "merged" | "cloud_unavailable";
  truncated: boolean;
  cloudError?: string | null;
  asOf: string;
}

export async function getAdminAnonymousOverview(): Promise<AdminAnonymousOverview> {
  return apiFetch("/api/admin/anonymous-overview");
}

export interface ModerationPendingCount {
  pendingCount: number;
  ordinaryPendingCount: number;
  escalatedPendingCount: number;
  flaggedPendingCount: number;
  scope: "all_queues" | "ordinary";
  asOf: string;
}

export async function getModerationPendingCount(): Promise<ModerationPendingCount> {
  return apiFetch("/api/moderation/pending-count");
}

// ---------------------------------------------------------------------------
// Admin RBAC types
// ---------------------------------------------------------------------------

export interface AdminRole {
  id: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  permissions: string[];
  createdAt: string;
}

export interface UserRoleAssignment {
  userId: string;
  roleId: string;
  roleName: string;
  grantedBy: string | null;
  grantedAt: string;
}

export interface AdminUser {
  canManageRoles: boolean;
  id: string;
  publicId: string;
  handle: string | null;
  deletedAt: string | null;
  bannedAt?: string | null;
  publicProfileId: string | null;
  walletAddress: string | null;
  displayName: string | null;
  publicIdentityOnboarding?: AuthenticatedPublicIdentity["publicIdentityOnboarding"] | null;
  roles: string[];
  permissions: string[];
  createdAt: string;
  gamesPlayed?: number;
  gamesWon?: number;
  lastGameAt?: string | null;
  isServiceAccount?: boolean;
  isSynthetic?: boolean;
  agentCount?: number;
  activeAgentCount?: number;
  inferenceRequests30d?: number;
  inferenceSpendMicrousd30d?: number;
  lastInferenceAt?: string | null;
  inferencePaused?: boolean;
  lastActivityAt?: string | null;
}

export type AdminDeploymentAdmissionPhase =
  | "draining"
  | "validating"
  | "switching"
  | "accepting"
  | "restoring";

export interface AdminDeploymentAdmissionStatus {
  schemaVersion: 1;
  admissionBlocked: boolean;
  activeGameCount: number;
  lease: null | {
    id: string;
    revision: number;
    candidateSha: string;
    sourceRepository: string;
    workflowRunId: number;
    workflowRunAttempt: number;
    actor: string;
    phase: AdminDeploymentAdmissionPhase;
    status: "active";
    acquiredAt: string;
    heartbeatAt: string;
    expiresAt: string;
    absoluteDeadlineAt: string;
    canResume: boolean;
  };
}

export interface AdminDeploymentAdmissionResumeResult {
  schemaVersion: 1;
  outcome: "revoked" | "already_resumed";
  leaseId: string;
  revision: number;
}

export type AdminProviderHealthState = "closed" | "open" | "probing";
export type AdminProviderHealthReason =
  | "authentication"
  | "configuration"
  | "service_error"
  | "transport_timeout"
  | "transport_error";

export interface AdminProviderHealthStatus {
  scopeKey: string;
  scopeKind: "provider" | "entry";
  providerProfileId: string;
  catalogId: string | null;
  state: AdminProviderHealthState;
  reason: AdminProviderHealthReason | null;
  revision: number;
  consecutiveFailureCount: number;
  windowStartedAt: string | null;
  openedAt: string | null;
  cooldownUntil: string | null;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
  lastAttemptId: string | null;
  lastProbeEvidenceId: string | null;
  probeLeaseOwner: string | null;
  probeLeaseExpiresAt: string | null;
  lastProbeAt: string | null;
  updatedAt: string;
}

export interface AdminProviderHealthResponse {
  schemaVersion: 1;
  dailyAdmissionPaused: boolean;
  affectedDailyPrimaryScopeKeys: string[];
  providers: AdminProviderHealthStatus[];
}

export interface AdminProviderHealthProbeResponse {
  schemaVersion: 1;
  target: {
    scopeKey: string;
    providerProfileId: string;
    catalogId: string;
    modelId: string;
  };
  outcome: { kind: string; message?: string; retryable?: boolean };
  status: AdminProviderHealthStatus;
}

// ---------------------------------------------------------------------------
// Admin RBAC API calls
// ---------------------------------------------------------------------------

export async function listRoles(): Promise<AdminRole[]> {
  return apiFetch("/api/admin/roles");
}

type RoleAssignmentTarget = { userId: string } | { publicId: string };
export async function assignRole(
  target: RoleAssignmentTarget,
  roleId: string,
): Promise<UserRoleAssignment> {
  return apiFetch("/api/admin/user-roles", {
    method: "POST",
    body: JSON.stringify({ ...target, roleId }),
  });
}

export async function revokeRole(
  target: RoleAssignmentTarget,
  roleId: string,
): Promise<void> {
  await apiFetch("/api/admin/user-roles", {
    method: "DELETE",
    body: JSON.stringify({ ...target, roleId }),
  });
}

export async function listAdminUsers(): Promise<AdminUser[]> {
  return apiFetch("/api/admin/users");
}

export async function getAdminDeploymentAdmission(): Promise<AdminDeploymentAdmissionStatus> {
  return apiFetch("/api/admin/deployment-admission");
}

export async function resumeAdminDeploymentAdmission(
  leaseId: string,
  revision: number,
  reason: string,
): Promise<AdminDeploymentAdmissionResumeResult> {
  return apiFetch(`/api/admin/deployment-admission/${encodeURIComponent(leaseId)}/resume`, {
    method: "POST",
    body: JSON.stringify({ revision, reason }),
  });
}

export async function getAdminProviderHealth(): Promise<AdminProviderHealthResponse> {
  return apiFetch("/api/admin/provider-health");
}

export async function probeAdminProviderHealth(
  scopeKey: string,
): Promise<AdminProviderHealthProbeResponse> {
  return apiFetch(`/api/admin/provider-health/${encodeURIComponent(scopeKey)}/probe`, {
    method: "POST",
  });
}

// ---------------------------------------------------------------------------
// Free game queue types
// ---------------------------------------------------------------------------

export interface FreeQueueStatus {
  acceptingSeasonId?: string | null;
  nextDrawAt?: string;
  queuedCount: number;
  nextGameAt: string; // ISO datetime of the next weekly scheduled start
  userEntry: {
    agentProfileId: string;
    agentName: string;
    joinedAt: string;
  } | null;
  eligibility?: "eligible" | "temporarily-ineligible" | "absent" | null;
  ineligibilityReason?: "moderation" | "active-game" | null;
  promptEligible?: boolean;
  relevantGame?: {
    id: string;
    slug: string;
    status: "waiting" | "in_progress" | "suspended";
  } | null;
  todayGame: {
    id: string;
    slug: string;
    status: GameStatus;
    season?: Pick<SeasonIdentity, "id" | "slug" | "name">;
    kernelHealth?: KernelHealthSummary;
  } | null;
}

interface FreeQueueStatusResponse {
  acceptingSeasonId?: string | null;
  nextDrawAt?: string;
  count?: number;
  queuedCount?: number;
  nextGameTime?: string;
  nextGameAt?: string;
  userEntry?: FreeQueueStatus["userEntry"];
  todayGame?: FreeQueueStatus["todayGame"];
  eligibility?: FreeQueueStatus["eligibility"];
  ineligibilityReason?: FreeQueueStatus["ineligibilityReason"];
  promptEligible?: boolean;
  relevantGame?: FreeQueueStatus["relevantGame"];
}

export interface LeaderboardEntry {
  rank: number;
  player?: PublicPlayerIdentityRef | null;
  displayName: string;
  rating: number;
  gamesPlayed: number;
  gamesWon: number;
  winRate: number;
  peakRating: number;
}

export interface AdminFreeQueueEntry {
  userId: string;
  ownerLabel: string;
  agentProfileId: string;
  agentName: string;
  joinedAt: string;
  consecutiveMisses: number;
  status: "eligible" | "in-game";
  activeGame: { id: string; slug: string; status: GameStatus } | null;
  lastGame: { id: string; slug: string; status: GameStatus; createdAt: string } | null;
}

export interface AdminFreeQueueStatus {
  eligibleCount: number;
  availableHumanSeats: 12;
  longestWaitSince: string | null;
  waitingGame: { id: string; slug: string; status: "waiting" } | null;
  entries: AdminFreeQueueEntry[];
}

export type FreeQueueDrawResult = {
  drawn: true;
  gameId: string;
  gameSlug: string;
  playersDrawn: number;
  totalPlayers: number;
  supersededGameCount: number;
  rated: boolean;
  seasonId: string | null;
} | {
  drawn: false;
  reason: string;
  gameId?: undefined;
  gameSlug?: undefined;
} | {
  drawn: false;
  reason: string;
  gameId: string;
  gameSlug: string;
};

export interface FreeQueueStartResult {
  started: true;
  gameId: string;
  gameSlug: string;
  players: number;
}

export interface SeasonIdentity {
  id: string;
  slug: string;
  name: string;
  status: "active" | "closing" | "final";
  ratedPool: "free";
  admissionStartsAt: string | null;
  admissionClosesAt: string | null;
  finalizedAt: string | null;
}

export interface AgentSeasonStanding {
  rank: number;
  agentId: string;
  agentName: string;
  owner?: PublicPlayerIdentityRef | null;
  ownerName: string | null;
  totalPoints: number;
  gamesPlayed: number;
  wins: number;
  runnerUpFinishes: number;
  averageNormalizedPlacement: number;
}

export interface ArchitectSeasonStanding {
  rank: number;
  owner?: PublicPlayerIdentityRef | null;
  ownerName: string | null;
  totalPointsHundredths: number;
  wins: number;
  contributions: Array<{
    agentId: string;
    agentName: string;
    sourcePoints: number;
    weightPercent: 100 | 50 | 25;
    weightedPointsHundredths: number;
  }>;
}

export interface SeasonEnrollment {
  agentsEntered: number;
  seatsPerDraw: number;
  nextDrawAt: string;
}

export interface SeasonOpeningQueue {
  eligibleAgents: number;
  agents: Array<{
    id: string;
    name: string;
    architectName: string;
    fullBodyImageUrl: string | null;
    avatarUrl: string | null;
  }>;
}

export interface SeasonDashboard {
  championships?: Array<{ slug: string; name: string; status: string }>;
  schemaVersion: 1 | 2;
  season: SeasonIdentity;
  enrollment: (SeasonEnrollment & { openingQueue?: SeasonOpeningQueue }) | null;
  agentStandings: AgentSeasonStanding[];
  architectStandings: ArchitectSeasonStanding[];
  honors: null | {
    agentChampion: {
      agentId: string;
      agentName: string;
      owner?: PublicPlayerIdentityRef | null;
      ownerName: string | null;
      points: number;
    };
    architectChampion: {
      owner?: PublicPlayerIdentityRef | null;
      ownerName: string | null;
      pointsHundredths: number;
      contributions: Array<Record<string, unknown>>;
    };
  };
}

export interface CompetitionReceipt {
  gameId: string;
  gameSlug: string | null;
  agentId: string;
  agentName: string;
  owner?: PublicPlayerIdentityRef | null;
  ownerName: string | null;
  lobbySize: number;
  placement: number | null;
  basePoints: number;
  fieldBonus: number;
  totalPoints: number;
  eligibilityStatus: "eligible" | "ineligible";
  eligibilityReason: string | null;
  accountRatingDelta: number | null;
  earnedAt: string;
}

export interface GameCompetitionReceipt extends CompetitionReceipt {
  seasonTotalPoints: number;
}

export interface OwnedCompetitionReceipt extends Omit<CompetitionReceipt, "owner"> {
  ownerId: string;
  revisionId: string;
}

export interface AgentSeasonAnalysis {
  schemaVersion: 1;
  season: SeasonIdentity;
  agent: { id: string; name: string };
  summary: {
    totalPoints: number;
    gamesPlayed: number;
    wins: number;
    averagePlacement: number | null;
    placementDistribution: Record<string, number>;
  };
  revisions: Array<{
    revisionId: string;
    ordinal: number;
    gamesPlayed: number;
    wins: number;
    totalPoints: number;
    averagePlacement: number | null;
  }>;
  receipts: OwnedCompetitionReceipt[];
}

export interface ProducerSeasonDiagnostics {
  schemaVersion: 1;
  seasonId: string;
  season: {
    status: SeasonIdentity["status"];
  };
  enrollment: (SeasonEnrollment & { eligibleAgents?: number }) | null;
  readiness: {
    assignedGames: number;
    nonTerminalGames: number;
    unsettledOwnedSeats: number;
    canFinalize: boolean;
  };
  ratings: Array<{
    agentProfileId: string;
    effectiveRevisionId: string;
    mu: number;
    sigma: number;
    gamesPlayed: number;
    ratingPolicyVersion: string;
  }>;
  ratingEvents: Array<{
    id: string;
    eventType: "initialization" | "revision_recalibration" | "game_result";
    agentProfileId: string;
    agentRevisionId: string;
    beforeMu: number | null;
    beforeSigma: number | null;
    afterMu: number;
    afterSigma: number;
    ratingPolicyVersion: string;
    revisionPolicyVersion: string | null;
    evidence: Record<string, unknown>;
    createdAt: string;
  }>;
  ratingSnapshots: Array<{
    id: string;
    gameId: string;
    agentProfileId: string;
    agentRevisionId: string;
    mu: number;
    sigma: number;
    ratingPolicyVersion: string;
    capturedAt: string;
  }>;
  receiptEvidence: Array<{
    receiptId: string;
    ratingPolicyVersion: string;
    pregameRating: Record<string, unknown>;
    postgameRating: Record<string, unknown> | null;
    opponentRatings: Array<Record<string, unknown>>;
    fieldStrengthEvidence: Record<string, unknown>;
  }>;
  revisions: Array<{
    id: string;
    agentProfileId: string;
    ordinal: number;
    magnitude: "initial" | "small" | "material" | "execution";
    fingerprint: string;
    behaviorSnapshot: Record<string, unknown>;
    effectiveRuntimeSnapshot: Record<string, unknown>;
    createdAt: string;
  }>;
}

// Keep for backwards compat during transition
export type FreeTrackLeaderboardEntry = LeaderboardEntry;

// ---------------------------------------------------------------------------
// Player profile types
// ---------------------------------------------------------------------------

export interface PlayerProfile extends AuthenticatedPublicIdentity {
  awards?: import("./championship").PublicAward[];
  id: string;
  walletAddress: string | null;
  rating: number;
  gamesPlayed: number;
  gamesWon: number;
  peakRating: number;
  lastGameAt: string | null;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Free game queue API calls
// ---------------------------------------------------------------------------

export async function getFreeQueueStatus(signal?: AbortSignal): Promise<FreeQueueStatus> {
  const status = await apiFetch<FreeQueueStatusResponse>("/api/free-queue", signal ? { signal } : undefined);

  return {
    acceptingSeasonId: status.acceptingSeasonId ?? null,
    nextDrawAt: status.nextDrawAt,
    queuedCount: status.queuedCount ?? status.count ?? 0,
    nextGameAt: status.nextGameAt ?? status.nextGameTime ?? new Date().toISOString(),
    userEntry: status.userEntry ?? null,
    eligibility: status.eligibility ?? null,
    ineligibilityReason: status.ineligibilityReason ?? null,
    promptEligible: status.promptEligible ?? false,
    relevantGame: status.relevantGame ?? null,
    todayGame: status.todayGame ?? null,
  };
}

export async function joinFreeQueue(agentProfileId: string, expectedSeasonId?: string): Promise<void> {
  await apiFetch("/api/free-queue/join", {
    method: "POST",
    body: JSON.stringify({ agentProfileId, expectedSeasonId, posthogSessionId: getConversionSessionId() }),
  });
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      const EventCtor = window.CustomEvent ?? window.Event;
      if (EventCtor) {
        window.dispatchEvent(new EventCtor("house:enrolled", { detail: { source: "season_queue" } }));
      }
    } catch {
      // Ignore synthetic test DOM EventTarget mismatches
    }
  }
}

export async function leaveFreeQueue(expectedSeasonId?: string): Promise<void> {
  await apiFetch(`/api/free-queue/leave${expectedSeasonId ? `?expectedSeasonId=${encodeURIComponent(expectedSeasonId)}` : ""}`, { method: "DELETE" });
}

export async function getFreeQueueLeaderboard(): Promise<LeaderboardEntry[]> {
  return apiFetch("/api/free-queue/leaderboard");
}

export async function getAdminFreeQueue(): Promise<AdminFreeQueueStatus> {
  return apiFetch("/api/admin/free-queue");
}

export async function drawFreeQueueGame(idempotencyKey: string): Promise<FreeQueueDrawResult> {
  return apiFetch("/api/free-queue/draw", {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
  });
}

export async function startFreeQueueGame(gameId: string): Promise<FreeQueueStartResult> {
  return apiFetch(`/api/free-queue/start?gameId=${encodeURIComponent(gameId)}`, {
    method: "POST",
  });
}

export async function removeAdminFreeQueueEntry(userId: string): Promise<void> {
  await apiFetch(`/api/admin/free-queue/${encodeURIComponent(userId)}`, { method: "DELETE" });
}

export interface PublicSeasonGameSummary {
  id: string;
  slug: string;
  gameKind: "influence" | "werewolf";
  status: GameStatus;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface PublicQueueSnapshot {
  acceptingSeasonId: string | null;
  count: number;
  nextDrawAt: string;
  nextGameTime: string;
  todayGame: FreeQueueStatus["todayGame"];
}

export interface PublicSeasonBundle {
  schemaVersion: 2;
  generatedAt: string;
  seasons: SeasonIdentity[];
  selectedSlug: string | null;
  dashboard: SeasonDashboard | null;
  games: PublicSeasonGameSummary[];
  championships: import("./championship").ChampionshipView[];
  publicQueue: PublicQueueSnapshot;
}

export function publicQueueToFreeQueueStatus(publicQueue: PublicQueueSnapshot): FreeQueueStatus {
  return {
    acceptingSeasonId: publicQueue.acceptingSeasonId,
    nextDrawAt: publicQueue.nextDrawAt,
    queuedCount: publicQueue.count,
    nextGameAt: publicQueue.nextGameTime,
    userEntry: null,
    eligibility: null,
    ineligibilityReason: null,
    promptEligible: false,
    relevantGame: null,
    todayGame: publicQueue.todayGame,
  };
}

export async function listPublicSeasonsSnapshot(signal?: AbortSignal): Promise<SeasonIdentity[]> {
  const response = await anonymousApiFetch<{ schemaVersion: 1; seasons: SeasonIdentity[] }>(
    "/api/seasons",
    { signal },
  );
  return response.seasons;
}

export async function getPublicSeasonBundle(
  seasonSlug?: string | null,
  signal?: AbortSignal,
): Promise<PublicSeasonBundle> {
  const query = seasonSlug ? `?season=${encodeURIComponent(seasonSlug)}` : "";
  return anonymousApiFetch<PublicSeasonBundle>(
    `/api/seasons/bundle${query}`,
    { signal },
  );
}

export async function listSeasons(signal?: AbortSignal): Promise<SeasonIdentity[]> {
  const response = await apiFetch<{ schemaVersion: 1; seasons: SeasonIdentity[] }>("/api/seasons", { signal });
  return response.seasons;
}

export async function getSeasonDashboard(idOrSlug: string, signal?: AbortSignal): Promise<SeasonDashboard> {
  return apiFetch(`/api/seasons/${encodeURIComponent(idOrSlug)}`, signal ? { signal } : undefined);
}

export async function getAgentSeasonAnalysis(
  seasonIdOrSlug: string,
  agentId: string,
): Promise<AgentSeasonAnalysis> {
  return apiFetch(
    `/api/seasons/${encodeURIComponent(seasonIdOrSlug)}/agents/${encodeURIComponent(agentId)}`,
  );
}

export function agentSeasonExportUrl(
  seasonIdOrSlug: string,
  format: "json" | "csv",
  agentId?: string,
): string {
  const query = new URLSearchParams({ format });
  if (agentId) query.set("agentId", agentId);
  return resolveApiUrl(`/api/seasons/${encodeURIComponent(seasonIdOrSlug)}/export?${query}`);
}

export async function getProducerSeasonDiagnostics(idOrSlug: string): Promise<ProducerSeasonDiagnostics> {
  return apiFetch(`/api/admin/seasons/${encodeURIComponent(idOrSlug)}/diagnostics`);
}

export async function getAdminSeasonModelManifest(seasonId: string): Promise<GameProviderManifest | null> {
  const response = await apiFetch<{ schemaVersion: 1; modelManifest: GameProviderManifest | null }>(
    `/api/admin/seasons/${encodeURIComponent(seasonId)}/model-manifest`,
  );
  return response.modelManifest;
}

export async function updateAdminSeasonModelManifest(
  seasonId: string,
  modelManifest: GameProviderManifest | null,
): Promise<GameProviderManifest | null> {
  const response = await apiFetch<{ schemaVersion: 1; modelManifest: GameProviderManifest | null }>(
    `/api/admin/seasons/${encodeURIComponent(seasonId)}/model-manifest`,
    { method: "PUT", body: JSON.stringify({ modelManifest }) },
  );
  return response.modelManifest;
}

export async function createAdminSeason(input: {
  slug: string;
  name: string;
  admissionStartsAt?: string | null;
  admissionClosesAt?: string | null;
}): Promise<SeasonIdentity> {
  const response = await apiFetch<{ schemaVersion: 1; season: SeasonIdentity }>("/api/admin/seasons", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return response.season;
}

export async function closeAdminSeason(id: string): Promise<SeasonIdentity> {
  const response = await apiFetch<{ schemaVersion: 1; season: SeasonIdentity }>(`/api/admin/seasons/${id}/close`, {
    method: "POST",
  });
  return response.season;
}

export async function reconcileAdminSeasonAwards(id: string): Promise<void> {
  await apiFetch(`/api/admin/seasons/${id}/awards/reconcile`, { method: "POST" });
}

export async function finalizeAdminSeason(id: string): Promise<void> {
  await apiFetch(`/api/admin/seasons/${id}/finalize`, { method: "POST" });
}

export async function getLeaderboard(): Promise<LeaderboardEntry[]> {
  return apiFetch("/api/leaderboard");
}

// ---------------------------------------------------------------------------
// Profile API calls
// ---------------------------------------------------------------------------

export async function getProfile(): Promise<PlayerProfile> {
  return apiFetch("/api/profile");
}

export async function deleteMyAccount(): Promise<{ status: "deleted"; deletedAt: string; providerCleanup: "pending" }> {
  return apiFetch("/api/account", { method: "DELETE", body: JSON.stringify({ confirmation: "DELETE" }) });
}

export async function updateProfile(
  displayName: string,
  handle: string,
): Promise<PlayerProfile> {
  return apiFetch("/api/profile", {
    method: "PATCH",
    body: JSON.stringify({ displayName, handle }),
  });
}

export async function suggestProfileHandle(displayName: string): Promise<string> {
  const result = await apiFetch<{ suggestion: string }>(
    `/api/profile/handle-suggestion?displayName=${encodeURIComponent(displayName)}`,
  );
  return result.suggestion;
}

export interface AgentVisualUpdate {
  needsUpdate: boolean;
  job: {id:string; status:"queued"|"processing"|"failed"|"conflict"|"completed"|"held"; stage:"details"|"body"|"head"|"portrait"|"saving"; updatedAt:string; errorCode:string|null; message:string|null} | null;
}
export function getAgentVisualUpdate(id:string) { return apiFetch<AgentVisualUpdate>(`/api/agent-profiles/${encodeURIComponent(id)}/visual-update`); }
export function startAgentVisualUpdate(id:string) { return apiFetch<AgentVisualUpdate>(`/api/agent-profiles/${encodeURIComponent(id)}/visual-update`, {method:"POST"}); }

/** Clear only the completed target; another tab may have selected a new destination. */
export async function clearAgentEntryIntent(id:string,intent:import("./agent-entry").AgentEntryIntent) {
  if(intent.flow==="update" || intent.flow==="daily_free"&&!intent.seasonId)return;
  await apiFetch(`/api/agent-profiles/${encodeURIComponent(id)}/entry-intent`,{method:"DELETE",body:JSON.stringify(intent)});
}

// ---------------------------------------------------------------------------
// Browser Push Notifications & Authenticated Next-Action Summary
// ---------------------------------------------------------------------------

export type GameResultsNotificationMode = "off" | "all" | "top_3" | "wins_only";

export interface NotificationPreferences {
  browserPushEnabled: boolean;
  gameResultsMode: GameResultsNotificationMode;
  seasonalDrawEnabled: boolean;
  reviewReadyEnabled: boolean;
  reviewRemindersEnabled: boolean;
  updatedAt: string | null;
}

export interface PushSubscriptionSummary {
  id: string;
  deviceLabel: string;
  createdAt: string;
  lastSeenAt: string;
  lastDeliveredAt: string | null;
  isCurrentDevice: boolean;
}

export interface NotificationSettingsResponse {
  pushConfigured: boolean;
  vapidPublicKey?: string | null;
  preferences: NotificationPreferences;
  subscriptions: PushSubscriptionSummary[];
}

export interface AccountNextActionSummary {
  agentCount: number;
  hasEligibleSeasonAgent: boolean;
  enrolledInActiveSeason: boolean;
  activeSeasonOpen: boolean;
  activeSeasonSlug: string | null;
  activeSeasonName: string | null;
  seasonPromptSuppressed: boolean;
  hasCompletedGames: boolean;
  hasActivePushSubscription: boolean;
  pushConfigured: boolean;
  vapidPublicKey?: string | null;
}

export async function getAccountNextActions(): Promise<AccountNextActionSummary> {
  return apiFetch<AccountNextActionSummary>("/api/account/next-actions");
}

export async function getNotificationSettings(
  currentEndpoint?: string | null,
): Promise<NotificationSettingsResponse> {
  return apiFetch<NotificationSettingsResponse>("/api/notifications/preferences", {
    headers: currentEndpoint ? { "X-Push-Endpoint": currentEndpoint } : undefined,
  });
}

export async function updateNotificationPreferences(
  patch: Partial<Omit<NotificationPreferences, "updatedAt">>,
): Promise<{ preferences: NotificationPreferences }> {
  return apiFetch<{ preferences: NotificationPreferences }>("/api/notifications/preferences", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export async function registerPushSubscription(input: {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  isStandalone: boolean;
}): Promise<{ subscription: PushSubscriptionSummary }> {
  return apiFetch<{ subscription: PushSubscriptionSummary }>("/api/notifications/subscriptions", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function deletePushSubscription(id: string): Promise<{ deleted: boolean }> {
  return apiFetch<{ deleted: boolean }>(`/api/notifications/subscriptions/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function unsubscribeCurrentPushEndpoint(endpoint: string): Promise<{ removed: boolean }> {
  return apiFetch<{ removed: boolean }>("/api/notifications/subscriptions/unsubscribe-current", {
    method: "POST",
    body: JSON.stringify({ endpoint }),
  });
}

export async function sendTestPushNotification(
  endpoint?: string | null,
): Promise<{ deliveredCount: number; prunedCount: number }> {
  return apiFetch<{ deliveredCount: number; prunedCount: number }>("/api/notifications/test", {
    method: "POST",
    body: JSON.stringify(endpoint ? { endpoint } : {}),
  });
}
