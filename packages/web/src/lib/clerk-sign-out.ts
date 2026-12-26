type ClerkStatusValue = "degraded" | "error" | "loading" | "ready";

export type ClerkSignOutFailureReason =
  | "load_timeout"
  | "load_error"
  | "sign_out_failed"
  | "timeout";

export type ClerkSignOutState =
  | { status: "idle" }
  | { status: "signing_out" }
  | {
      status: "incomplete";
      reason: ClerkSignOutFailureReason;
      inFlight: boolean;
    };

export interface ClerkSignOutTarget {
  loaded?: boolean;
  status?: ClerkStatusValue;
  session?: { id: string } | null;
  client?: { sessions?: readonly unknown[] } | null;
  on?: (
    event: "status",
    handler: (status: ClerkStatusValue) => void,
    opt?: { notify: boolean },
  ) => void;
  off?: (event: "status", handler: (status: ClerkStatusValue) => void) => void;
  signOut: (
    signOutCallback?: () => void | Promise<unknown>,
    options?: { sessionId?: string; redirectUrl?: string },
  ) => Promise<void>;
}

export interface ClerkInPlaceSignOutOptions {
  sessionId?: string;
  loadTimeoutMs?: number;
  totalTimeoutMs?: number;
  /**
   * When true (default, used for House logout and explicit incomplete-sign-out
   * recovery), tracks incomplete cleanup so ClerkPasswordFlow will not offer
   * passwordless recovery of the signed-out account.
   */
  trackIncomplete?: boolean;
}

const DEFAULT_CLERK_TOTAL_TIMEOUT_MS = 2_500;
const DEFAULT_CLERK_LOAD_TIMEOUT_MS = 1_500;

const ACCESS_REQUEST_ALLOWED_QUERY_KEYS: Record<string, readonly string[]> = {
  "/oauth/mcp/authorize": [
    "response_type",
    "client_id",
    "redirect_uri",
    "resource",
    "scope",
    "state",
    "code_challenge",
    "code_challenge_method",
  ],
  "/auth/cli": ["api", "callback", "state"],
};

export const IDLE_CLERK_SIGN_OUT_STATE: ClerkSignOutState = { status: "idle" };

interface InFlightClerkSignOut {
  promise: Promise<void>;
  trackIncomplete: boolean;
}

let clerkSignOutState: ClerkSignOutState = IDLE_CLERK_SIGN_OUT_STATE;
let activeSignOutAttempt = 0;
let activeSignOutOperation: InFlightClerkSignOut | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function setClerkSignOutState(next: ClerkSignOutState): void {
  if (
    clerkSignOutState.status === next.status
    && (next.status !== "incomplete"
      || (clerkSignOutState.status === "incomplete"
        && clerkSignOutState.reason === next.reason
        && clerkSignOutState.inFlight === next.inFlight))
  ) {
    return;
  }
  clerkSignOutState = next;
  notify();
}

export function getClerkSignOutState(): ClerkSignOutState {
  return clerkSignOutState;
}

export function subscribeClerkSignOutState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function hasRemainingClerkSession(
  clerk: Pick<ClerkSignOutTarget, "session" | "client">,
): boolean {
  if (clerk.session) return true;
  const sessions = clerk.client?.sessions;
  return Boolean(sessions && sessions.length > 0);
}

/**
 * Clears a prior incomplete-sign-out marker once Clerk has finished loading
 * and confirms no Clerk session exists (for example, a Privy-only user whose
 * Clerk script was slow to load during House logout).
 */
export function clearIncompleteClerkSignOutIfNoSession(
  clerk: Pick<ClerkSignOutTarget, "loaded" | "session" | "client">,
): void {
  if (
    clerkSignOutState.status === "incomplete"
    && !clerkSignOutState.inFlight
    && activeSignOutOperation === null
    && clerk.loaded === true
    && !hasRemainingClerkSession(clerk)
  ) {
    setClerkSignOutState(IDLE_CLERK_SIGN_OUT_STATE);
  }
}

export function resetClerkSignOutStateForTests(): void {
  activeSignOutAttempt += 1;
  activeSignOutOperation = null;
  setClerkSignOutState(IDLE_CLERK_SIGN_OUT_STATE);
}

/**
 * Builds a sanitized same-origin fallback redirect URL for Clerk's optional
 * cookie-repair flow: always strips fragments (such as operator pairing
 * secrets) and keeps only the exact allowlisted query parameters for OAuth/CLI
 * access-request routes.
 */
export function buildSafeClerkRedirectUrl(href?: string): string | undefined {
  const raw = href ?? (typeof window !== "undefined" ? window.location?.href : undefined);
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    const normalizedPath = parsed.pathname.replace(/\/+$/, "") || "/";
    const allowedKeys = ACCESS_REQUEST_ALLOWED_QUERY_KEYS[normalizedPath];
    const safeUrl = new URL(parsed.pathname, parsed.origin);
    if (allowedKeys) {
      for (const key of allowedKeys) {
        const value = parsed.searchParams.get(key);
        if (value !== null) {
          safeUrl.searchParams.set(key, value);
        }
      }
    }
    return safeUrl.href;
  } catch {
    return undefined;
  }
}

async function waitForClerkReady(
  clerk: ClerkSignOutTarget,
  timeoutMs: number,
): Promise<"ready" | "error" | "timeout"> {
  if (clerk.loaded !== false) return "ready";
  if (clerk.status === "error") return "error";
  if (typeof clerk.on !== "function") return "timeout";

  return new Promise<"ready" | "error" | "timeout">((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: "ready" | "error" | "timeout") => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      clerk.off?.("status", handleStatus);
      resolve(outcome);
    };
    const handleStatus = (status: ClerkStatusValue) => {
      if (status === "error") {
        finish("error");
        return;
      }
      if (clerk.loaded || status === "ready" || status === "degraded") {
        finish(clerk.loaded ? "ready" : "timeout");
      }
    };
    clerk.on?.("status", handleStatus, { notify: true });
    if (!settled) {
      timer = setTimeout(
        () => finish(clerk.loaded ? "ready" : "timeout"),
        timeoutMs,
      );
    }
  });
}

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), Math.max(0, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Signs out of Clerk without letting Clerk navigate away to its default
 * afterSignOutUrl (`/`).
 *
 * Passing a no-op `signOutCallback` keeps sign-out strictly in-place so active
 * OAuth (`/oauth/mcp/authorize`), CLI (`/auth/cli`), and permission-gated
 * routes preserve their URL and query parameters across account switches.
 * Passing a sanitized same-origin `redirectUrl` also ensures Clerk's fallback
 * cookie-repair bounce returns to the same request without exposing fragments
 * or unrelated query parameters.
 */
export async function signOutClerkInPlace(
  clerk: ClerkSignOutTarget,
  options?: ClerkInPlaceSignOutOptions,
): Promise<void> {
  const trackIncomplete = options?.trackIncomplete ?? true;
  const totalTimeoutMs = options?.totalTimeoutMs ?? DEFAULT_CLERK_TOTAL_TIMEOUT_MS;
  const loadTimeoutMs = Math.min(
    options?.loadTimeoutMs ?? DEFAULT_CLERK_LOAD_TIMEOUT_MS,
    totalTimeoutMs,
  );
  const deadline = Date.now() + totalTimeoutMs;
  const attempt = ++activeSignOutAttempt;

  if (trackIncomplete) {
    setClerkSignOutState({ status: "signing_out" });
  }

  // If a prior signOut is still in flight, await it first instead of issuing
  // an overlapping request against Clerk.
  if (activeSignOutOperation) {
    const existing = activeSignOutOperation;
    if (trackIncomplete) existing.trackIncomplete = true;
    try {
      const raced = await raceWithTimeout(existing.promise, deadline - Date.now());
      if (raced.timedOut) {
        if (existing.trackIncomplete && activeSignOutOperation === existing) {
          setClerkSignOutState({ status: "incomplete", reason: "timeout", inFlight: true });
        }
        throw new Error("Clerk sign-out timed out.");
      }
      if (!hasRemainingClerkSession(clerk)) {
        if (activeSignOutOperation === null || activeSignOutOperation === existing) {
          setClerkSignOutState(IDLE_CLERK_SIGN_OUT_STATE);
        }
        return;
      }
    } catch (error) {
      if (error instanceof Error && error.message === "Clerk sign-out timed out.") {
        throw error;
      }
      // Prior sign-out rejected; fall through to perform a fresh attempt.
    }
  }

  const readyTimeoutMs = Math.min(loadTimeoutMs, Math.max(0, deadline - Date.now()));
  const readyResult = await waitForClerkReady(clerk, readyTimeoutMs);
  if (readyResult !== "ready" || clerk.loaded === false) {
    const reason: ClerkSignOutFailureReason =
      readyResult === "error" ? "load_error" : "load_timeout";
    if (trackIncomplete && attempt === activeSignOutAttempt) {
      setClerkSignOutState({ status: "incomplete", reason, inFlight: false });
    }
    throw new Error(
      reason === "load_error"
        ? "Clerk failed to load before sign-out."
        : "Clerk did not finish loading before sign-out.",
    );
  }

  const redirectUrl = buildSafeClerkRedirectUrl();
  const signOutOptions: { sessionId?: string; redirectUrl?: string } = {};
  if (options?.sessionId) signOutOptions.sessionId = options.sessionId;
  if (redirectUrl) signOutOptions.redirectUrl = redirectUrl;

  const signOutPromise = Promise.resolve().then(() =>
    clerk.signOut(
      () => {},
      Object.keys(signOutOptions).length > 0 ? signOutOptions : undefined,
    ),
  );
  const operation: InFlightClerkSignOut = {
    promise: signOutPromise,
    trackIncomplete,
  };
  activeSignOutOperation = operation;

  void signOutPromise.then(
    () => {
      if (activeSignOutOperation === operation) {
        activeSignOutOperation = null;
        if (operation.trackIncomplete) {
          setClerkSignOutState(IDLE_CLERK_SIGN_OUT_STATE);
        }
      }
    },
    () => {
      if (activeSignOutOperation === operation) {
        activeSignOutOperation = null;
        if (operation.trackIncomplete) {
          setClerkSignOutState({
            status: "incomplete",
            reason: "sign_out_failed",
            inFlight: false,
          });
        }
      }
    },
  );

  let raced: { timedOut: false; value: void } | { timedOut: true };
  try {
    raced = await raceWithTimeout(signOutPromise, deadline - Date.now());
  } catch (error) {
    if (activeSignOutOperation === operation) {
      activeSignOutOperation = null;
    }
    if (operation.trackIncomplete && activeSignOutOperation === null) {
      setClerkSignOutState({
        status: "incomplete",
        reason: "sign_out_failed",
        inFlight: false,
      });
    }
    throw error;
  }

  if (raced.timedOut) {
    if (operation.trackIncomplete && activeSignOutOperation === operation) {
      setClerkSignOutState({
        status: "incomplete",
        reason: "timeout",
        inFlight: true,
      });
    }
    throw new Error("Clerk sign-out timed out.");
  }

  if (activeSignOutOperation === operation) {
    activeSignOutOperation = null;
  }
  if (attempt === activeSignOutAttempt) {
    setClerkSignOutState(IDLE_CLERK_SIGN_OUT_STATE);
  }
}
