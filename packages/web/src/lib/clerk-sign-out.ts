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
export const CLERK_SIGN_OUT_SESSION_KEY_PREFIX = `${CLERK_SIGN_OUT_PENDING_KEY}:session:`;

export function clerkSignOutSessionPendingKey(sessionId: string): string {
  return `${CLERK_SIGN_OUT_SESSION_KEY_PREFIX}${sessionId}`;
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

const PERSISTED_INCOMPLETE_STATES: Record<
  ClerkSignOutFailureReason,
  Extract<ClerkSignOutState, { status: "incomplete" }>
> = {
  load_timeout: { status: "incomplete", reason: "load_timeout", inFlight: false },
  load_error: { status: "incomplete", reason: "load_error", inFlight: false },
  sign_out_failed: { status: "incomplete", reason: "sign_out_failed", inFlight: false },
  timeout: { status: "incomplete", reason: "timeout", inFlight: false },
};

interface InFlightClerkSignOut {
  promise: Promise<void>;
  providerSignOutStarted: boolean;
  trackIncomplete: boolean;
  fullSignOutRequested: boolean;
  activeFullSignOutWaiters: number;
  timedOut: boolean;
  finalized: boolean;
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

function isClerkSignOutFailureReason(value: string | null): value is ClerkSignOutFailureReason {
  return (
    value === "load_timeout"
    || value === "load_error"
    || value === "sign_out_failed"
    || value === "timeout"
  );
}

function readPersistedFullMarker(): ClerkSignOutFailureReason | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage?.getItem(CLERK_SIGN_OUT_PENDING_KEY) ?? null;
    return isClerkSignOutFailureReason(raw) ? raw : null;
  } catch {
    return null;
  }
}

function readPersistedSessionMarkers(): Array<{
  sessionId: string;
  reason: ClerkSignOutFailureReason;
}> {
  if (typeof window === "undefined") return [];
  try {
    const storage = window.localStorage;
    if (!storage) return [];
    const results: Array<{ sessionId: string; reason: ClerkSignOutFailureReason }> = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (!key || !key.startsWith(CLERK_SIGN_OUT_SESSION_KEY_PREFIX)) continue;
      const sessionId = key.slice(CLERK_SIGN_OUT_SESSION_KEY_PREFIX.length);
      if (!sessionId) continue;
      const raw = storage.getItem(key);
      if (isClerkSignOutFailureReason(raw)) {
        results.push({ sessionId, reason: raw });
      }
    }
    return results;
  } catch {
    return [];
  }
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

export interface ClerkSignOutController {
  getClerkSignOutState: () => ClerkSignOutState;
  subscribeClerkSignOutState: (listener: () => void) => () => void;
  clearIncompleteClerkSignOutIfNoSession: (
    clerk: Pick<ClerkSignOutTarget, "loaded" | "session" | "client">,
  ) => void;
  signOutClerkInPlace: (
    clerk: ClerkSignOutTarget,
    options?: ClerkInPlaceSignOutOptions,
  ) => Promise<void>;
  resetForTests: () => void;
}

export function createClerkSignOutController(): ClerkSignOutController {
  let clerkSignOutState: ClerkSignOutState = IDLE_CLERK_SIGN_OUT_STATE;
  let pendingFullSignOutReason: ClerkSignOutFailureReason | null = null;
  const pendingSessionSignOutReasons = new Map<string, ClerkSignOutFailureReason>();
  let activeSignOutOperation: InFlightClerkSignOut | null = null;
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function writePersistedFullMarker(reason: ClerkSignOutFailureReason): void {
    pendingFullSignOutReason = reason;
    if (typeof window === "undefined") return;
    try {
      window.localStorage?.setItem(CLERK_SIGN_OUT_PENDING_KEY, reason);
    } catch {
      // Best-effort persistence when storage is blocked.
    }
  }

  function writePersistedSessionMarker(
    sessionId: string,
    reason: ClerkSignOutFailureReason,
  ): void {
    pendingSessionSignOutReasons.set(sessionId, reason);
    if (typeof window === "undefined") return;
    try {
      window.localStorage?.setItem(clerkSignOutSessionPendingKey(sessionId), reason);
    } catch {
      // Best-effort persistence when storage is blocked.
    }
  }

  function writePersistedIncompleteMarker(
    reason: ClerkSignOutFailureReason,
    sessionId?: string,
  ): void {
    if (sessionId) {
      writePersistedSessionMarker(sessionId, reason);
    } else {
      writePersistedFullMarker(reason);
    }
  }

  function clearPersistedSessionMarker(sessionId: string): void {
    pendingSessionSignOutReasons.delete(sessionId);
    if (typeof window === "undefined") return;
    try {
      window.localStorage?.removeItem(clerkSignOutSessionPendingKey(sessionId));
    } catch {
      // Best-effort cleanup when storage is blocked.
    }
  }

  function clearAllPersistedIncompleteMarkers(): void {
    pendingFullSignOutReason = null;
    pendingSessionSignOutReasons.clear();
    if (typeof window === "undefined") return;
    try {
      const storage = window.localStorage;
      if (!storage) return;
      storage.removeItem(CLERK_SIGN_OUT_PENDING_KEY);
      const sessionKeys: string[] = [];
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (key && key.startsWith(CLERK_SIGN_OUT_SESSION_KEY_PREFIX)) {
          sessionKeys.push(key);
        }
      }
      for (const key of sessionKeys) {
        storage.removeItem(key);
      }
    } catch {
      // Best-effort cleanup when storage is blocked.
    }
  }

  function outstandingFullSignOutReason(): ClerkSignOutFailureReason | null {
    return readPersistedFullMarker() ?? pendingFullSignOutReason;
  }

  function outstandingIncompleteReason(): ClerkSignOutFailureReason | null {
    const full = outstandingFullSignOutReason();
    if (full) return full;
    const persistedSessions = readPersistedSessionMarkers();
    if (persistedSessions.length > 0) return persistedSessions[0]!.reason;
    const inMemorySession = pendingSessionSignOutReasons.values().next();
    return inMemorySession.done ? null : inMemorySession.value;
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

  function getClerkSignOutState(): ClerkSignOutState {
    if (clerkSignOutState.status !== "idle") {
      return clerkSignOutState;
    }
    const outstanding = outstandingIncompleteReason();
    return outstanding ? PERSISTED_INCOMPLETE_STATES[outstanding] : IDLE_CLERK_SIGN_OUT_STATE;
  }

  function subscribeClerkSignOutState(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function clearIncompleteClerkSignOutIfNoSession(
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

    if (!hasRemainingClerkSession(clerk)) {
      const hadAny = outstandingIncompleteReason() !== null;
      clearAllPersistedIncompleteMarkers();
      if (clerkSignOutState.status !== "idle") {
        setClerkSignOutState(IDLE_CLERK_SIGN_OUT_STATE);
      } else if (hadAny) {
        notify();
      }
      return;
    }

    // Some Clerk session(s) remain: prune only targeted session markers whose
    // own session is already gone, never touching any full-logout marker.
    let removedAny = false;
    const targetedSessionIds = new Set<string>([
      ...pendingSessionSignOutReasons.keys(),
      ...readPersistedSessionMarkers().map((entry) => entry.sessionId),
    ]);
    for (const sessionId of targetedSessionIds) {
      if (!hasClerkSessionId(clerk, sessionId)) {
        clearPersistedSessionMarker(sessionId);
        removedAny = true;
      }
    }

    const remaining = outstandingIncompleteReason();
    if (remaining === null) {
      if (clerkSignOutState.status !== "idle") {
        setClerkSignOutState(IDLE_CLERK_SIGN_OUT_STATE);
      } else if (removedAny) {
        notify();
      }
    } else if (clerkSignOutState.status !== "idle") {
      setClerkSignOutState(PERSISTED_INCOMPLETE_STATES[remaining]);
    } else if (removedAny) {
      notify();
    }
  }

  function finalizeResolvedOperation(
    operation: InFlightClerkSignOut,
    clerk: Pick<ClerkSignOutTarget, "session" | "client">,
  ): void {
    if (operation.finalized) return;
    operation.finalized = true;
    const prevSnapshot = getClerkSignOutState();
    if (activeSignOutOperation === operation) {
      activeSignOutOperation = null;
    }
    if (activeSignOutOperation !== null) return;

    if (!operation.sessionId) {
      clearAllPersistedIncompleteMarkers();
      clerkSignOutState = IDLE_CLERK_SIGN_OUT_STATE;
      if (getClerkSignOutState() !== prevSnapshot) {
        notify();
      }
      return;
    }

    // Targeted session sign-out: update ONLY this targeted session's own key;
    // never delete the full-logout key or another session's key even if this
    // tab's local session list becomes empty (another tab may still hold an
    // active session or pending sign-out). Unrelated markers are cleared only
    // by a completed full sign-out or explicit loaded-client reconciliation.
    if (!hasClerkSessionId(clerk, operation.sessionId)) {
      clearPersistedSessionMarker(operation.sessionId);
    } else if (operation.trackIncomplete || clerkSignOutState.status !== "idle") {
      writePersistedSessionMarker(operation.sessionId, "sign_out_failed");
    }

    if (operation.activeFullSignOutWaiters > 0) {
      // An active full-logout waiter is about to reserve the replacement full sign-out.
      return;
    }

    if (operation.fullSignOutRequested) {
      writePersistedFullMarker(outstandingFullSignOutReason() ?? "timeout");
    }

    clerkSignOutState = IDLE_CLERK_SIGN_OUT_STATE;
    if (getClerkSignOutState() !== prevSnapshot) {
      notify();
    }
  }

  function finalizeRejectedOperation(
    operation: InFlightClerkSignOut,
    error: unknown,
  ): void {
    if (operation.finalized) return;
    operation.finalized = true;
    const prevSnapshot = getClerkSignOutState();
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
      clerkSignOutState = IDLE_CLERK_SIGN_OUT_STATE;
      if (getClerkSignOutState() !== prevSnapshot) {
        notify();
      }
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
      const prevSnapshot = getClerkSignOutState();
      const reason: ClerkSignOutFailureReason = inFlight ? "timeout" : "load_timeout";
      const markerSessionId =
        operation.fullSignOutRequested ? undefined : operation.sessionId;
      writePersistedIncompleteMarker(reason, markerSessionId);
      if (inFlight) {
        setClerkSignOutState({
          status: "incomplete",
          reason,
          inFlight: true,
        });
      } else {
        clerkSignOutState = IDLE_CLERK_SIGN_OUT_STATE;
        if (getClerkSignOutState() !== prevSnapshot) {
          notify();
        }
      }
    }
    throw new Error(
      inFlight
        ? "Clerk sign-out timed out."
        : "Clerk did not finish loading before sign-out.",
    );
  }

  async function signOutClerkInPlace(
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
            (!existing.sessionId && (wantsFullSignOut || !hasRemainingClerkSession(clerk)))
            || (Boolean(options?.sessionId) && !hasClerkSessionId(clerk, options!.sessionId!));
          if (satisfied) {
            releaseFullWaiter();
            finalizeResolvedOperation(existing, clerk);
            if (options?.sessionId && options.sessionId !== existing.sessionId) {
              const prevSnapshot = getClerkSignOutState();
              clearPersistedSessionMarker(options.sessionId);
              if (activeSignOutOperation === null && getClerkSignOutState() !== prevSnapshot) {
                notify();
              }
            }
            return;
          }
          // Ensure the finished operation is cleared from activeSignOutOperation
          // before looping to reserve the replacement while keeping this waiter
          // registered so UI state stays in signing_out.
          finalizeResolvedOperation(existing, clerk);
          releaseFullWaiter();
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
          // Prior timed-out operation rejected; ensure it is cleared before
          // looping back so concurrent waiting retries share one replacement.
          finalizeRejectedOperation(existing, error);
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
        finalized: false,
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

  function resetForTests(): void {
    activeSignOutOperation = null;
    clearAllPersistedIncompleteMarkers();
    setClerkSignOutState(IDLE_CLERK_SIGN_OUT_STATE);
  }

  return {
    getClerkSignOutState,
    subscribeClerkSignOutState,
    clearIncompleteClerkSignOutIfNoSession,
    signOutClerkInPlace,
    resetForTests,
  };
}

const defaultController = createClerkSignOutController();

export function getClerkSignOutState(): ClerkSignOutState {
  return defaultController.getClerkSignOutState();
}

export function subscribeClerkSignOutState(listener: () => void): () => void {
  return defaultController.subscribeClerkSignOutState(listener);
}

/**
 * Reconciles persisted and in-memory incomplete-sign-out markers against the
 * loaded Clerk client. Clears targeted session markers whose session is no
 * longer present (even if another session is active), and clears full-logout
 * markers only once no Clerk sessions remain.
 */
export function clearIncompleteClerkSignOutIfNoSession(
  clerk: Pick<ClerkSignOutTarget, "loaded" | "session" | "client">,
): void {
  defaultController.clearIncompleteClerkSignOutIfNoSession(clerk);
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
export function signOutClerkInPlace(
  clerk: ClerkSignOutTarget,
  options?: ClerkInPlaceSignOutOptions,
): Promise<void> {
  return defaultController.signOutClerkInPlace(clerk, options);
}

export function resetClerkSignOutStateForTests(): void {
  defaultController.resetForTests();
}
