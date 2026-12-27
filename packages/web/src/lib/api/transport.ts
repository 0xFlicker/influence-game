import { emitAuthSessionEvent } from "../auth-session-events";
import { diagnosticEndpoint } from "../diagnostic-endpoint";
import { analyticsOperation, measureProductRequest } from "../product-analytics";
import { observeApiRequest, type RequestObservation } from "../request-diagnostics";
import { inspectStoredSessionToken } from "../session-token";
import { ApiError } from "./errors";
import { hasReplayableBody, jsonHeaders, request } from "./http";
import { handleGenerationFailure, inferenceRequest, releaseInferenceRequest } from "./inference";
import {
  getAuthGeneration,
  getAuthToken,
  expectedUserIdForToken,
  hasAuthRefreshHint,
  sameSessionSubject,
  singleFlightRefreshSession,
} from "./session";

export interface ApiFetchOptions extends RequestInit {
  /** Only opt a write in when the route guarantees no action occurred on database_waking. */
  retryOnDatabaseWaking?: boolean;
}

function retryWakeByDefault(method: string, path: string): boolean {
  return method === "GET" || method === "HEAD" || (method === "PATCH" && path === "/api/profile");
}

/** Public iframe reads never access device credentials, session storage, or analytics. */
export async function anonymousApiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const headers = new Headers(options?.headers);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  return request(
    path,
    { ...options, headers },
    {
      anonymous: true,
      retryOnDatabaseWaking: retryWakeByDefault((options?.method ?? "GET").toUpperCase(), path),
    },
  );
}

/** A provider 401 is scoped to this assertion. Linking and legal acceptance supply explicit bearers. */
export async function providerAuthFetch<T>(path: string, options?: RequestInit): Promise<T> {
  return observeApiRequest(path, options, undefined, observation =>
    request<T>(
      path,
      { ...options, headers: jsonHeaders(options) },
      {
        observation,
        retryOnDatabaseWaking: true,
      },
    ),
  );
}

/** Use serverApiFetch from server components. One product measurement covers retries and decoding. */
export function apiFetch<T>(
  path: string,
  options?: ApiFetchOptions,
  decode?: (response: Response) => Promise<T>,
): Promise<T> {
  const operation = analyticsOperation(path, options?.method ?? "GET");
  return measureProductRequest(
    operation,
    attemptId =>
      observeApiRequest(path, options, attemptId, observation =>
        sessionRequest(path, options, decode, observation),
      ),
    operation ? diagnosticEndpoint(path) : undefined,
  );
}

export function apiFetchMedia(path: string, options?: RequestInit): Promise<Blob> {
  return apiFetch(path, options, response => response.blob());
}

/** Cancelling one request stops its wait without cancelling another caller's refresh. */
async function waitForSessionRefresh(signal?: AbortSignal | null) {
  if (!signal) return singleFlightRefreshSession();
  signal.throwIfAborted();
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([singleFlightRefreshSession(), cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function sessionRequest<T>(
  path: string,
  options: ApiFetchOptions | undefined,
  decode: ((response: Response) => Promise<T>) | undefined,
  observation: RequestObservation,
): Promise<T> {
  if (typeof window === "undefined" && process.env.NEXT_RUNTIME) {
    throw new Error("apiFetch is browser-only in Next.js; use serverApiFetch for server-side requests");
  }

  const { retryOnDatabaseWaking, ...init } = options ?? {};
  const method = (init.method ?? "GET").toUpperCase();
  const generation = getAuthGeneration();
  let token = getAuthToken();
  const canRefresh =
    !!token &&
    init.credentials !== "omit" &&
    path !== "/api/auth/refresh" &&
    path !== "/api/auth/logout" &&
    hasReplayableBody(init) &&
    hasAuthRefreshHint();

  function expireIfCurrent() {
    if (token && token === getAuthToken() && generation === getAuthGeneration()) {
      emitAuthSessionEvent("auth:expired");
    }
  }

  async function refreshBearer(): Promise<string | null> {
    // Bootstrap can recover an unknown session. A pending operation must stay bound to a known user.
    if (generation !== getAuthGeneration() || !expectedUserIdForToken(token)) return null;
    const latest = getAuthToken();
    if (!latest || !sameSessionSubject(token, latest)) return null;
    // A concurrent request may have already rotated this session.
    const next = latest !== token ? latest : (await waitForSessionRefresh(init.signal))?.token;
    if (!next || generation !== getAuthGeneration()) return null;
    token = next;
    return next;
  }

  // Avoid a burst of doomed requests when the app opens with an expired JWT.
  if (canRefresh && inspectStoredSessionToken(token).kind === "expired" && !(await refreshBearer())) {
    expireIfCurrent();
    throw new ApiError(401, "Invalid or expired session");
  }

  const headers = jsonHeaders(init);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const pending = inferenceRequest(path, method, token, init.body);
  const inference = pending && (await pending);
  if (inference) headers.set("Idempotency-Key", inference.id);

  try {
    // Studio source is a paged read sent by POST because the snapshot can be large.
    const retryWake =
      retryOnDatabaseWaking ??
      (retryWakeByDefault(method, path) ||
        (method === "POST" && /^\/api\/admin\/production\/games\/[^/?#]+\/source$/.test(path)));
    const result = await request(
      path,
      { ...init, headers },
      {
        decode,
        observation,
        retryOnDatabaseWaking: retryWake,
        refreshBearer: canRefresh ? refreshBearer : undefined,
        sessionIsCurrent: () => generation === getAuthGeneration() && sameSessionSubject(token, getAuthToken()),
      },
    );
    if (inference) releaseInferenceRequest(inference);
    return result;
  } catch (error) {
    if (
      error instanceof ApiError &&
      observation.stage === "http" &&
      observation.response?.status === error.status
    ) {
      if (error.status === 401) expireIfCurrent();
      // ApiError.code also accepts status text for display. Only a wire code can release a request ID.
      if (method === "POST" && typeof error.payload?.code === "string") {
        handleGenerationFailure(error.payload.code, inference);
      }
    }
    throw error;
  }
}
