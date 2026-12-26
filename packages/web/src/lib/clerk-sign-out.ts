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
   *
   * Even when false (used for reload-recovery "Use another account" where a
   * definitive rejection should keep recovery buttons intact), timing out while
   * the provider signOut promise is still in flight still transitions into the
   * protected timeout recovery state so the user cannot re-enter the previous
   * session while its sign-out is still pending.
   */
  trackIncomplete?: boolean;
}

export const CLERK_SIGN_OUT_PENDING_KEY = "influence_clerk_sign_out_pending";

const DEFAULT_CLERK_TOTAL_TIMEOUT_MS = 2_500;
const DEFAULT_CLERK_LOAD_TIMEOUT_MS = 1_500;
const SESSION_MARKER_PREFIX = "session:";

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

const PERSISTED_INCOMPLETE_STATES: Record<
  ClerkSignOutFailureReason,
  Extract<ClerkSignOutState, { status: "incomplete" }>
> = {
  load_timeout: { status: "incomplete", reason: "load_timeout", inFlight: false },
  load_error: { status: "incomplete", reason: "load_error", inFlight: false },
  sign_out_failed: { status: "incomplete", reason: "sign_out_failed", inFlight: false },
  timeout: { status: "incomplete", reason: "timeout", inFlight: false },
};

type PersistedSignOutMarker =
  | { scope: "full"; reason: ClerkSignOutFailureReason }
  | { scope: "session"; sessionId: string; reason: ClerkSignOutFailureReason };

interface InFlightClerkSignOut {
  promise: Promise<void>;
  providerSignOutStarted: boolean;
  trackIncomplete: boolean;
  fullSignOutRequested: boolean;
  activeFullSignOutWaiters: number;
  timedOut: boolean;
  sessionId?: string;
}

class ClerkSignOutPhaseError extends Error {
  constructor(
    readonly reason: ClerkSignOutFailureReason,
    message: string,
  ) {
    super(message);
  }
}

let clerkSignOutState: ClerkSignOutState = IDLE_CLERK_SIGN_OUT_STATE;
let pendingFullSignOutReason: ClerkSignOutFailureReason | null = null;
let activeSignOutOperation: InFlightClerkSignOut | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function isClerkSignOutFailureReason(value: string | null): value is ClerkSignOutFailureReason {
  return (
    value === "load_timeout"
    || value === "load_error"
    || value === "sign_out_failed"
    || value === "timeout"
  );
}

function readPersistedIncompleteMarker(): PersistedSignOutMarker | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage?.getItem(CLERK_SIGN_OUT_PENDING_KEY) ?? null;
    if (!raw) return null;
    if (isClerkSignOutFailureReason(raw)) {
      return { scope: "full", reason: raw };
    }
    if (raw.startsWith(SESSION_MARKER_PREFIX)) {
      const separator = raw.lastIndexOf(":");
      if (separator > SESSION_MARKER_PREFIX.length) {
        const sessionId = raw.slice(SESSION_MARKER_PREFIX.length, separator);
        const reason = raw.slice(separator + 1);
        if (sessionId && isClerkSignOutFailureReason(reason)) {
          return { scope: "session", sessionId, reason };
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

function writePersistedIncompleteMarker(
  reason: ClerkSignOutFailureReason,
  sessionId?: string,
): void {
  if (!sessionId) {
    pendingFullSignOutReason = reason;
  }
  if (typeof window === "undefined") return;
  try {
    if (sessionId) {
      // Never downgrade an existing full-logout marker (from this or another tab)
      // to a narrower single-session marker.
      const existing = readPersistedIncompleteMarker();
      if (existing?.scope === "full" || pendingFullSignOutReason !== null) {
        return;
      }
      window.localStorage?.setItem(
        CLERK_SIGN_OUT_PENDING_KEY,
        `${SESSION_MARKER_PREFIX}${sessionId}:${reason}`,
      );
      return;
    }
    window.localStorage?.setItem(CLERK_SIGN_OUT_PENDING_KEY, reason);
  } catch {
    // Best-effort persistence when storage is blocked.
  }
}

function clearPersistedIncompleteMarker(): void {
  pendingFullSignOutReason = null;
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.removeItem(CLERK_SIGN_OUT_PENDING_KEY);
  } catch {
    // Best-effort cleanup when storage is blocked.
  }
}

function outstandingFullSignOutReason(): ClerkSignOutFailureReason | null {
  const persisted = readPersistedIncompleteMarker();
  if (persisted?.scope === "full") return persisted.reason;
  return pendingFullSignOutReason;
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
  if (clerkSignOutState.status !== "idle") {
    return clerkSignOutState;
  }
  const persisted = readPersistedIncompleteMarker();
  if (persisted) return PERSISTED_INCOMPLETE_STATES[persisted.reason];
  if (pendingFullSignOutReason) return PERSISTED_INCOMPLETE_STATES[pendingFullSignOutReason];
  return IDLE_CLERK_SIGN_OUT_STATE;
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

function hasClerkSessionId(
  clerk: Pick<ClerkSignOutTarget, "session" | "client">,
  sessionId: string,
): boolean {
  if (clerk.session?.id === sessionId) return true;
  const sessions = clerk.client?.sessions;
  return Boolean(
    sessions?.some(
      (entry) =>
        typeof entry === "object"
        && entry !== null
        && "id" in entry
        && (entry as { id?: unknown }).id === sessionId,
    ),
  );
}

/**
 * Clears a prior incomplete-sign-out marker once Clerk has finished loading
 * and confirms the pending sign-out scope has no remaining session (for
 * example, a Privy-only user whose Clerk script was slow to load during House
 * logout, or after reload when the earlier server sign-out had already taken
 * effect).
 */
export function clearIncompleteClerkSignOutIfNoSession(
  clerk: Pick<ClerkSignOutTarget, "loaded" | "session" | "client">,
): void {
  const current = getClerkSignOutState();
  if (
    current.status !== "incomplete"
    || current.inFlight
    || activeSignOutOperation !== null
    || clerk.loaded !== true
  ) {
    return;
  }

  const persisted = readPersistedIncompleteMarker();
  const fullPending = pendingFullSignOutReason !== null || persisted?.scope === "full";
  const canClear = fullPending
    ? !hasRemainingClerkSession(clerk)
    : persisted?.scope === "session"
      ? !hasClerkSessionId(clerk, persisted.sessionId)
      : !hasRemainingClerkSession(clerk);

  if (!canClear) return;

  const hadPersisted = persisted !== null || pendingFullSignOutReason !== null;
  clearPersistedIncompleteMarker();
  if (clerkSignOutState.status !== "idle") {
    setClerkSignOutState(IDLE_CLERK_SIGN_OUT_STATE);
  } else if (hadPersisted) {
    notify();
  }
}

export function resetClerkSignOutStateForTests(): void {
  activeSignOutOperation = null;
  clearPersistedIncompleteMarker();
  setClerkSignOutState(IDLE_CLERK_SIGN_OUT_STATE);
}

/**
 * Builds a sanitized same-origin fallback redirect URL for Clerk's optional
 * cookie-repair flow: always strips fragments (such as operator pairing
 * secrets), preserves the exact current origin even for double-slash paths,
 * and keeps only the exact allowlisted query parameters for OAuth/CLI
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
    const safeUrl = new URL(parsed.origin);
    safeUrl.pathname = parsed.pathname;
    if (safeUrl.origin !== parsed.origin) {
      return undefined;
    }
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

function finalizeResolvedOperation(
  operation: InFlightClerkSignOut,
  clerk: Pick<ClerkSignOutTarget, "session" | "client">,
): void {
  if (activeSignOutOperation === operation) {
    activeSignOutOperation = null;
  }
  if (activeSignOutOperation !== null) return;

  if (!operation.sessionId || !hasRemainingClerkSession(clerk)) {
    clearPersistedIncompleteMarker();
    setClerkSignOutState(IDLE_CLERK_SIGN_OUT_STATE);
    return;
  }

  // A targeted session sign-out resolved while another Clerk session remains.
  if (operation.activeFullSignOutWaiters > 0) {
    // An active full-logout waiter is about to reserve the replacement operation.
    return;
  }

  const fullReason =
    outstandingFullSignOutReason()
    ?? (operation.fullSignOutRequested ? "timeout" : null);
  if (fullReason !== null) {
    // Preserve an outstanding full-logout marker (from an earlier timed-out
    // full logout or another tab) while sessions still remain.
    writePersistedIncompleteMarker(fullReason);
    setClerkSignOutState({
      status: "incomplete",
      reason: fullReason,
      inFlight: false,
    });
    return;
  }

  if (!hasClerkSessionId(clerk, operation.sessionId)) {
    const persisted = readPersistedIncompleteMarker();
    if (
      persisted?.scope === "session"
      && persisted.sessionId !== operation.sessionId
      && hasClerkSessionId(clerk, persisted.sessionId)
    ) {
      // Another session's marker still applies; preserve it and leave inFlight false.
      setClerkSignOutState({
        status: "incomplete",
        reason: persisted.reason,
        inFlight: false,
      });
      return;
    }
    // Pure targeted sign-out removed its requested session and owns any marker.
    clearPersistedIncompleteMarker();
    setClerkSignOutState(IDLE_CLERK_SIGN_OUT_STATE);
    return;
  }

  if (operation.trackIncomplete || clerkSignOutState.status !== "idle") {
    writePersistedIncompleteMarker("sign_out_failed", operation.sessionId);
    setClerkSignOutState({
      status: "incomplete",
      reason: "sign_out_failed",
      inFlight: false,
    });
  }
}

function finalizeRejectedOperation(
  operation: InFlightClerkSignOut,
  error: unknown,
): void {
  if (activeSignOutOperation === operation) {
    activeSignOutOperation = null;
  }
  if (activeSignOutOperation !== null) return;
  if (operation.trackIncomplete) {
    const reason: ClerkSignOutFailureReason =
      error instanceof ClerkSignOutPhaseError ? error.reason : "sign_out_failed";
    const markerSessionId =
      operation.fullSignOutRequested ? undefined : operation.sessionId;
    writePersistedIncompleteMarker(reason, markerSessionId);
    setClerkSignOutState({
      status: "incomplete",
      reason,
      inFlight: false,
    });
  }
}

function handleOperationTimeout(operation: InFlightClerkSignOut): never {
  operation.timedOut = true;
  const inFlight = operation.providerSignOutStarted;
  // If the provider signOut promise is already running, protect the session
  // even for session-specific switches (trackIncomplete: false) so users can
  // reload safely instead of re-entering a session whose logout is hung.
  if (inFlight) {
    operation.trackIncomplete = true;
  }
  if (operation.trackIncomplete && activeSignOutOperation === operation) {
    const reason: ClerkSignOutFailureReason = inFlight ? "timeout" : "load_timeout";
    const markerSessionId =
      operation.fullSignOutRequested ? undefined : operation.sessionId;
    writePersistedIncompleteMarker(reason, markerSessionId);
    setClerkSignOutState({
      status: "incomplete",
      reason,
      inFlight,
    });
  }
  throw new Error(
    inFlight
      ? "Clerk sign-out timed out."
      : "Clerk did not finish loading before sign-out.",
  );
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
  const wantsFullSignOut = !options?.sessionId;
  let retriedAfterTimedOutRejection = false;

  if (trackIncomplete) {
    // Persist immediately so even a manual browser reload mid-logout returns
    // to the protected incomplete-sign-out state until cleanup is confirmed.
    writePersistedIncompleteMarker("timeout", wantsFullSignOut ? undefined : options?.sessionId);
    setClerkSignOutState({ status: "signing_out" });
  }

  while (true) {
    // Synchronously join any already-reserved sign-out operation before
    // awaiting anything so same-turn concurrent calls and concurrent retries
    // after unsatisfied joins / rejections always funnel through one operation.
    if (activeSignOutOperation) {
      const existing = activeSignOutOperation;
      if (trackIncomplete) existing.trackIncomplete = true;
      let countedAsFullWaiter = false;
      if (wantsFullSignOut) {
        existing.fullSignOutRequested = true;
        existing.activeFullSignOutWaiters += 1;
        countedAsFullWaiter = true;
      }
      const releaseFullWaiter = () => {
        if (!countedAsFullWaiter) return;
        countedAsFullWaiter = false;
        existing.activeFullSignOutWaiters = Math.max(0, existing.activeFullSignOutWaiters - 1);
      };
      const wasAlreadyTimedOut = existing.timedOut;
      try {
        const raced = await raceWithTimeout(existing.promise, deadline - Date.now());
        if (raced.timedOut) {
          releaseFullWaiter();
          handleOperationTimeout(existing);
        }
        const satisfied =
          !hasRemainingClerkSession(clerk)
          || (Boolean(options?.sessionId) && !hasClerkSessionId(clerk, options!.sessionId!))
          || (!existing.sessionId && wantsFullSignOut);
        releaseFullWaiter();
        if (satisfied) {
          finalizeResolvedOperation(existing, clerk);
          return;
        }
        // Existing targeted operation finished, but our broader sign-out still
        // has sessions remaining: loop back through the shared reservation gate.
        continue;
      } catch (error) {
        releaseFullWaiter();
        if (
          !wasAlreadyTimedOut
          || retriedAfterTimedOutRejection
          || (error instanceof Error && (
            error.message === "Clerk sign-out timed out."
            || error.message === "Clerk did not finish loading before sign-out."
          ))
        ) {
          throw error;
        }
        // Prior timed-out operation rejected; loop back through the shared
        // reservation gate so concurrent waiting retries share one replacement.
        retriedAfterTimedOutRejection = true;
        continue;
      }
    }

    if (trackIncomplete) {
      writePersistedIncompleteMarker("timeout", wantsFullSignOut ? undefined : options?.sessionId);
      setClerkSignOutState({ status: "signing_out" });
    }

    // Reserve the shared operation synchronously BEFORE the first await.
    const operation: InFlightClerkSignOut = {
      promise: Promise.resolve(),
      providerSignOutStarted: false,
      trackIncomplete,
      fullSignOutRequested: wantsFullSignOut,
      activeFullSignOutWaiters: 0,
      timedOut: false,
      sessionId: options?.sessionId,
    };

    const workPromise = (async () => {
      const readyTimeoutMs = Math.min(loadTimeoutMs, Math.max(0, deadline - Date.now()));
      const readyResult = await waitForClerkReady(clerk, readyTimeoutMs);
      if (readyResult !== "ready" || clerk.loaded === false) {
        const reason: ClerkSignOutFailureReason =
          readyResult === "error" ? "load_error" : "load_timeout";
        throw new ClerkSignOutPhaseError(
          reason,
          reason === "load_error"
            ? "Clerk failed to load before sign-out."
            : "Clerk did not finish loading before sign-out.",
        );
      }
      if (operation.timedOut) {
        throw new ClerkSignOutPhaseError(
          "load_timeout",
          "Clerk did not finish loading before sign-out.",
        );
      }

      operation.providerSignOutStarted = true;
      const redirectUrl = buildSafeClerkRedirectUrl();
      const signOutOptions: { sessionId?: string; redirectUrl?: string } = {};
      if (options?.sessionId) signOutOptions.sessionId = options.sessionId;
      if (redirectUrl) signOutOptions.redirectUrl = redirectUrl;

      await clerk.signOut(
        () => {},
        Object.keys(signOutOptions).length > 0 ? signOutOptions : undefined,
      );
    })();

    operation.promise = workPromise;
    activeSignOutOperation = operation;

    void workPromise.then(
      () => finalizeResolvedOperation(operation, clerk),
      (error: unknown) => finalizeRejectedOperation(operation, error),
    );

    let raced: { timedOut: false; value: void } | { timedOut: true };
    try {
      raced = await raceWithTimeout(workPromise, deadline - Date.now());
    } catch (error) {
      finalizeRejectedOperation(operation, error);
      throw error;
    }

    if (raced.timedOut) {
      handleOperationTimeout(operation);
    }

    finalizeResolvedOperation(operation, clerk);
    return;
  }
}
