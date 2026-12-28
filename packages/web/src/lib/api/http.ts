import { beginHouseRequest, markHouseWaking } from "../house-wake";
import type { RequestObservation } from "../request-diagnostics";
import { applyStagingGate, credentialedApiUrl, resolveApiUrl } from "./base";
import { DATABASE_WAKING_ERROR_CODE, readApiError } from "./errors";

const MAX_DATABASE_WAKE_RETRIES = 2;

export function hasReplayableBody(options?: RequestInit): boolean {
  return !(typeof ReadableStream !== "undefined" && options?.body instanceof ReadableStream);
}

export function jsonHeaders(options?: RequestInit): Headers {
  const headers = new Headers(options?.headers);
  if (!options?.body && headers.get("Accept") === "text/event-stream") return headers;
  // The browser sets the multipart boundary itself.
  if (!(options?.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return headers;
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

interface RequestPolicy<T> {
  anonymous?: boolean;
  retryOnDatabaseWaking: boolean;
  refreshBearer?: () => Promise<string | null>;
  sessionIsCurrent?: () => boolean;
  observation?: RequestObservation;
  decode?: (response: Response) => Promise<T>;
}

/**
 * One wake registration spans all attempts, including decoding and any refresh.
 * Retry only explicit, retryable database_waking responses or a single 401 with
 * a replacement bearer. Network errors and ambiguous outcomes propagate.
 */
export async function request<T>(path: string, init: RequestInit, policy: RequestPolicy<T>): Promise<T> {
  const { observation, decode, anonymous } = policy;
  const url = anonymous ? resolveApiUrl(path) : credentialedApiUrl(path);
  const headers = new Headers(init.headers);
  if (anonymous) {
    headers.delete("Authorization");
    headers.delete("Cookie");
  }
  applyStagingGate(headers, url);
  const replayable = hasReplayableBody(init);
  let refreshed = false;
  const endWake = beginHouseRequest(path);
  try {
    for (let attempt = 0; ; attempt++) {
      init.signal?.throwIfAborted();
      if (policy.sessionIsCurrent && !policy.sessionIsCurrent()) {
        throw new DOMException("Session changed before dispatch", "AbortError");
      }
      if (observation) {
        observation.stage = "transport";
        observation.response = undefined;
      }
      const response = await fetch(url, {
        ...init,
        ...(anonymous ? { credentials: "omit" } : {}),
        headers: new Headers(headers),
      });
      if (observation) {
        observation.response = response;
        observation.stage = response.ok ? "decode" : "http";
      }
      if (response.ok) {
        return decode ? await decode(response) : ((await response.json()) as T);
      }

      const error = await readApiError(response);
      if (
        error.status === 503 &&
        error.payload?.code === DATABASE_WAKING_ERROR_CODE &&
        error.retryable !== false
      ) {
        markHouseWaking();
        if (policy.retryOnDatabaseWaking && replayable && attempt < MAX_DATABASE_WAKE_RETRIES) {
          await waitForRetryDelay(databaseWakeRetryDelayMs(response), init.signal);
          continue;
        }
      }
      if (error.status === 401 && replayable && !refreshed && policy.refreshBearer) {
        const replacement = await policy.refreshBearer();
        if (replacement) {
          headers.set("Authorization", `Bearer ${replacement}`);
          refreshed = true;
          continue;
        }
      }
      throw error;
    }
  } finally {
    endWake();
  }
}

/** Warm-ups spend one Turnstile proof. They must never be replayed or wait on a DB wake. */
export async function postVerificationProof<T>(
  path: "/api/agent-profiles/anonymous/warm" | "/api/auth/signup-warm",
  turnstileToken: string,
  signal?: AbortSignal,
): Promise<T> {
  const url = credentialedApiUrl(path);
  const headers = jsonHeaders();
  applyStagingGate(headers, url);
  const response = await fetch(url, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    signal,
    headers,
    body: JSON.stringify({ turnstileToken }),
  });
  if (!response.ok) throw await readApiError(response);
  return response.json() as Promise<T>;
}
