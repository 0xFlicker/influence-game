import { emitAuthSessionEvent } from "../auth-session-events";
import { inspectStoredSessionToken } from "../session-token";
import { applyStagingGate, credentialedApiUrl } from "./base";
import { ApiError } from "./errors";
import { request } from "./http";
import type { InfluenceSessionResult } from "./session-types";

export const AUTH_GENERATION_KEY = "influence_auth_generation";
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
  emitAuthSessionEvent("auth:session-ready");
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

export function getAuthGeneration(): string | null {
  return typeof window === "undefined" ? null : readLocalStorageItem(AUTH_GENERATION_KEY);
}

interface RefreshOptions {
  bearerToken?: string;
  expectedUserId?: string;
  rebind?: boolean;
}

/** Exchange the HttpOnly refresh cookie or a pre-refresh bearer for a fresh session. */
export async function refreshInfluenceSession(
  options?: RefreshOptions & { signal?: AbortSignal },
): Promise<InfluenceSessionResult> {
  const generation = getAuthGeneration();
  const token = getAuthToken();
  const headers = new Headers({ Accept: "application/json" });
  if (options?.bearerToken) headers.set("Authorization", `Bearer ${options.bearerToken}`);
  const payload = {
    ...(options?.expectedUserId ? { expectedUserId: options.expectedUserId } : {}),
    ...(options?.rebind ? { rebind: true } : {}),
  };
  const body = Object.keys(payload).length ? JSON.stringify(payload) : undefined;
  if (body) headers.set("Content-Type", "application/json");
  return request(
    "/api/auth/refresh",
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers,
      body,
      signal: options?.signal,
    },
    {
      retryOnDatabaseWaking: true,
      // Cookies are read anew on each dispatch. A superseded refresh must not
      // retry against the replacement account's cookie after a database wake.
      sessionIsCurrent: () => generation === getAuthGeneration() && sameSessionSubject(token, getAuthToken()),
    },
  );
}

export function expectedUserIdForToken(token: string | null): string | undefined {
  const inspection = inspectStoredSessionToken(token);
  return inspection.kind === "valid" || inspection.kind === "expired" ? inspection.userId : undefined;
}

/** A newly stored bearer can replace the one we captured only for the same known subject. */
export function sameSessionSubject(captured: string | null, current: string | null): boolean {
  if (captured === current) return true;
  const userId = expectedUserIdForToken(captured);
  return !!userId && userId === expectedUserIdForToken(current);
}

/** A finished response may have replaced the HttpOnly cookie after the user signed out or switched. */
function reconcileStaleCookie(staleToken: string): void {
  const activeToken = getAuthToken();
  if (!activeToken) {
    void logoutInfluenceSession();
  } else if (activeToken !== staleToken) {
    void refreshInfluenceSession({
      bearerToken: activeToken,
      expectedUserId: expectedUserIdForToken(activeToken),
      rebind: true,
    }).catch(() => console.warn("[InfluenceAuth] Could not restore the current refresh cookie"));
  }
}

async function refreshCurrentSession(
  options: RefreshOptions,
  generation: string | null,
): Promise<InfluenceSessionResult | null> {
  const captured = getAuthToken();
  let result: InfluenceSessionResult;
  try {
    result = await refreshInfluenceSession(options);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
  if (typeof window === "undefined") return result;
  const inspection = inspectStoredSessionToken(typeof result?.token === "string" ? result.token : null);
  if (
    typeof result?.token !== "string" ||
    !result.token.trim() ||
    typeof result.user?.id !== "string" ||
    !result.user.id ||
    inspection.kind === "malformed" ||
    inspection.kind === "expired" ||
    (inspection.kind === "valid" && inspection.userId !== result.user.id)
  ) {
    throw new Error("Invalid session refresh response");
  }
  if (getAuthGeneration() !== generation || !sameSessionSubject(captured, getAuthToken())) {
    if (!options.rebind) reconcileStaleCookie(result.token);
    return null;
  }
  if (options.expectedUserId && result.user.id !== options.expectedUserId) return null;
  storeAuthToken(result.token);
  setAuthRefreshHint();
  emitAuthSessionEvent("auth:session-refreshed", result);
  return result;
}

let inFlight:
  | {
      generation: string | null;
      expectedUserId?: string;
      promise: Promise<InfluenceSessionResult | null>;
    }
  | undefined;

/**
 * Bootstrap and 401 recovery share a refresh only for the same session and subject.
 * Rebinding the browser cookie after an account switch always needs a fresh POST.
 */
export function singleFlightRefreshSession(options?: RefreshOptions): Promise<InfluenceSessionResult | null> {
  const generation = getAuthGeneration();
  const active = getAuthToken();
  const userId = expectedUserIdForToken(active);
  // Rebinding can be queued behind a provider logout. Never send an old
  // account's explicit assertion with the newly signed-in account's cookie.
  if (typeof window !== "undefined" && (
    (options?.bearerToken && options.bearerToken !== active) ||
    (options?.expectedUserId && userId && options.expectedUserId !== userId)
  )) return Promise.resolve(null);
  const expectedUserId = options?.expectedUserId ?? userId ?? expectedUserIdForToken(options?.bearerToken ?? null);
  if (options?.rebind) return refreshCurrentSession({ ...options, expectedUserId }, generation);
  if (inFlight && inFlight.generation === generation && inFlight.expectedUserId === expectedUserId) {
    return inFlight.promise;
  }

  const promise = refreshCurrentSession({ ...options, expectedUserId }, generation).finally(() => {
    if (inFlight?.promise === promise) inFlight = undefined;
  });
  inFlight = { generation, expectedUserId, promise };
  return promise;
}

/** Local logout must succeed even when the server cannot revoke the refresh cookie. */
export async function logoutInfluenceSession(): Promise<void> {
  try {
    const url = credentialedApiUrl("/api/auth/logout");
    const headers = new Headers({ Accept: "application/json" });
    applyStagingGate(headers, url);
    await fetch(url, {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      keepalive: true,
      headers,
    });
  } catch {
    console.warn("[InfluenceAuth] Could not reach the server to revoke the refresh cookie");
  }
}
