import {
  inspectStoredSessionToken,
  readSessionTokenClaims,
  type DecodedSessionTokenClaims,
} from "./session-token";

export type AuthSessionEvent =
  | "auth:session-ready"
  | "auth:session-cleared"
  | "auth:expired";

export type AuthSessionTransition =
  | "signed-in"
  | "logout"
  | "expired"
  | "refreshed";

export interface AuthSessionSnapshot<Account> {
  ready: boolean;
  authenticated: boolean;
  account: Account | null;
  hydrationError: boolean;
}

export interface AuthSessionPersistence {
  getToken(): string | null;
  setToken(token: string): void;
  clearToken(): void;
  getGeneration(): string;
  setGeneration(generation: string): void;
  getProviderAttempt(): string | null;
  setProviderAttempt(attempt: string | null): void;
  hasRefreshHint?(): boolean;
  setRefreshHint?(): void;
  clearRefreshHint?(): void;
}

export interface AuthSessionRemoteMessage {
  generation: string;
  sourceId: string;
  transition: AuthSessionTransition;
}

export interface AuthSessionTransport {
  publish(message: AuthSessionRemoteMessage): void;
  subscribe(listener: (message: AuthSessionRemoteMessage) => void): () => void;
}

export interface ProviderAuthenticationResult<Account> {
  token: string;
  account: Account;
}

export interface ProviderAuthenticationAttempt {
  generation: string;
}

/**
 * Owns the optional completion callback for one provider UI attempt. Starting a
 * replacement settles the prior attempt as cancelled, and settling is
 * destructive so an old provider callback cannot leak into a later attempt.
 */
export class ProviderAuthenticationSettlement<Result> {
  private pending: ((result: Result) => void) | null = null;

  constructor(private readonly cancelledResult: Result) {}

  begin(onSettled?: (result: Result) => void): void {
    this.settle(this.cancelledResult);
    this.pending = onSettled ?? null;
  }

  settle(result: Result): void {
    const onSettled = this.pending;
    this.pending = null;
    onSettled?.(result);
  }
}

interface RefreshSessionOptions {
  bearerToken?: string;
  expectedUserId?: string;
  rebind?: boolean;
}

interface InfluenceSessionCoordinatorOptions<Account> {
  persistence: AuthSessionPersistence;
  transport: AuthSessionTransport;
  hydrate: () => Promise<Account>;
  refresh?: (
    options?: RefreshSessionOptions,
  ) => Promise<ProviderAuthenticationResult<Account> | null>;
  serverLogout?: () => Promise<void>;
  providerLogouts: Array<() => Promise<void>>;
  emit: (event: AuthSessionEvent) => void;
  createGeneration: () => string;
  /**
   * When true during bootstrap for a valid, non-expiring JWT, settle as
   * `ready: true, authenticated: true` using local JWT claims without calling
   * `/api/auth/me` (avoiding a database wake on passive public pages).
   */
  deferHydrate?: () => boolean;
  now?: () => number;
  providerLogoutTimeoutMs?: number;
  sourceId?: string;
}

const DEFAULT_PROVIDER_LOGOUT_TIMEOUT_MS = 3_000;

function isUnauthorized(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === "object"
    && "status" in error
    && error.status === 401,
  );
}

/**
 * Owns Influence browser-session state without depending on either provider's
 * authenticated flag. Provider assertions enter only through explicit,
 * generation-bound attempts.
 */
export class InfluenceSessionCoordinator<Account> {
  private readonly persistence: AuthSessionPersistence;
  private readonly transport: AuthSessionTransport;
  private readonly hydrateAccount: () => Promise<Account>;
  private readonly refreshSession?: (
    options?: RefreshSessionOptions,
  ) => Promise<ProviderAuthenticationResult<Account> | null>;
  private readonly serverLogout?: () => Promise<void>;
  private readonly providerLogouts: Array<() => Promise<void>>;
  private readonly emit: (event: AuthSessionEvent) => void;
  private readonly createGeneration: () => string;
  private readonly deferHydrate?: () => boolean;
  private readonly now: () => number;
  private readonly providerLogoutTimeoutMs: number;
  private readonly sourceId: string;
  private readonly listeners = new Set<() => void>();
  private unsubscribeTransport: (() => void) | null = null;
  private exitPromise: Promise<void> | null = null;
  private hydrateInFlight: Promise<void> | null = null;
  // A newer login or synchronous refresh notification can settle while a
  // bootstrap is pending. The new session can even reuse the same bearer.
  private sessionRevision = 0;
  private localAttempt: string | null = null;
  private remoteSignInGeneration: string | undefined;
  private tokenClaims: DecodedSessionTokenClaims | null = null;
  private snapshot: AuthSessionSnapshot<Account> = {
    ready: false,
    authenticated: false,
    account: null,
    hydrationError: false,
  };

  constructor(options: InfluenceSessionCoordinatorOptions<Account>) {
    this.persistence = options.persistence;
    this.transport = options.transport;
    this.hydrateAccount = options.hydrate;
    this.refreshSession = options.refresh;
    this.serverLogout = options.serverLogout;
    this.providerLogouts = options.providerLogouts;
    this.emit = options.emit;
    this.createGeneration = options.createGeneration;
    this.deferHydrate = options.deferHydrate;
    this.now = options.now ?? Date.now;
    this.providerLogoutTimeoutMs =
      options.providerLogoutTimeoutMs ?? DEFAULT_PROVIDER_LOGOUT_TIMEOUT_MS;
    this.sourceId = options.sourceId ?? this.createGeneration();
  }

  getSnapshot = (): AuthSessionSnapshot<Account> => this.snapshot;

  getTokenClaims = (): DecodedSessionTokenClaims | null => this.tokenClaims;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  start(): void {
    if (this.unsubscribeTransport) return;
    this.unsubscribeTransport = this.transport.subscribe((message) => {
      this.handleRemoteTransition(message);
    });
  }

  async bootstrap(options?: { forceHydrate?: boolean }): Promise<void> {
    const token = this.persistence.getToken();
    const hasRefreshHint = this.persistence.hasRefreshHint?.() ?? false;
    const inspection = inspectStoredSessionToken(token, this.now());

    // Anonymous visitor with neither a stored token nor a refresh hint: settle
    // immediately on frame 1 without waking the API or database.
    if (inspection.kind === "missing" && !hasRefreshHint) {
      this.updateSnapshot({
        ready: true,
        authenticated: false,
        account: null,
        hydrationError: false,
      }, null);
      return;
    }

    // Clearly expired or malformed token with no refresh capability/hint:
    // clear locally without waking Aurora just to return 401.
    if (
      (inspection.kind === "expired" || inspection.kind === "malformed")
      && (!hasRefreshHint || !this.refreshSession)
    ) {
      this.persistence.clearToken();
      this.persistence.clearRefreshHint?.();
      this.updateSnapshot({
        ready: true,
        authenticated: false,
        account: null,
        hydrationError: false,
      }, null);
      return;
    }

    const claims = inspection.kind === "valid"
      ? {
        userId: inspection.userId,
        roles: inspection.roles,
        permissions: inspection.permissions,
      }
      : null;

    const generation = this.persistence.getGeneration();
    const shouldRefreshDirectly = Boolean(
      this.refreshSession
      && hasRefreshHint
      && (
        inspection.kind === "missing"
        || inspection.kind === "expired"
        || inspection.kind === "malformed"
        || (inspection.kind === "valid" && inspection.shouldProactivelyRefresh)
      ),
    );

    // Passive public route with a valid, non-expiring JWT: settle immediately
    // from decoded JWT claims without calling /api/auth/me or waking Aurora.
    if (
      !options?.forceHydrate
      && !shouldRefreshDirectly
      && inspection.kind === "valid"
      && this.deferHydrate?.()
    ) {
      this.updateSnapshot({
        ready: true,
        authenticated: true,
        account: null,
        hydrationError: false,
      }, claims);
      return;
    }

    // Optimistic-valid: assume the stored or refreshable session is signed in
    // immediately (so nav chrome and public pages never go blank or flash
    // "Sign in" during a cold wake) while keeping `ready: false` until server
    // verification hydrates `account` and permissions.
    this.updateSnapshot({
      ready: false,
      authenticated: true,
      account: null,
      hydrationError: false,
    }, claims);

    // The current session can refresh during bootstrap, even with an unchanged
    // generation and bearer. A later hydration must not overwrite that result.
    const revision = this.sessionRevision;
    const ownsSession = (replacement?: string) => {
      const current = this.persistence.getToken();
      return this.sessionRevision === revision
        && this.persistence.getGeneration() === generation
        && (current === token || current === replacement);
    };
    const restartIfPending = () => {
      // A completed login or logout already settled this tab's snapshot.
      if (!this.snapshot.ready && this.sessionRevision === revision) this.restartBootstrap();
    };

    const refresh = hasRefreshHint ? this.refreshSession : undefined;
    const refreshSession = refresh && (async () => {
      if (!ownsSession()) return restartIfPending();
      const refreshed = await refresh();
      if (!ownsSession(refreshed?.token)) {
        if (refreshed && this.persistence.getToken() !== refreshed.token) {
          await this.reconcileSupersededBrowserCookie(refreshed.token);
        }
        return restartIfPending();
      }
      if (!refreshed) return this.expire();
      this.persistence.setToken(refreshed.token);
      this.applyRefreshedSession(refreshed);
    });

    const hydrationTask = (async () => {
      try {
        if (shouldRefreshDirectly && refreshSession) return await refreshSession();

        let account: Account;
        try {
          account = await this.hydrateAccount();
        } catch (error) {
          if (isUnauthorized(error) && refreshSession) return await refreshSession();
          throw error;
        }
        if (!ownsSession()) return restartIfPending();
        this.updateSnapshot({
          ready: true,
          authenticated: true,
          account,
          hydrationError: false,
        }, readSessionTokenClaims(token, this.now()));

        // One-time silent upgrade for active pre-refresh sessions: DB is already
        // warm from /api/auth/me, so establish a refresh cookie in the background.
        if (!hasRefreshHint && this.refreshSession && inspection.kind === "valid" && token) {
          void this.upgradePreRefreshSession(generation, token);
        }
      } catch (error) {
        if (!ownsSession()) return restartIfPending();
        if (isUnauthorized(error)) return this.expire();
        this.updateSnapshot({
          ready: true,
          authenticated: true,
          account: null,
          hydrationError: true,
        });
      }
    })();

    const tracked = hydrationTask.finally(() => {
      if (this.hydrateInFlight === tracked) {
        this.hydrateInFlight = null;
      }
    });
    this.hydrateInFlight = tracked;
    await tracked;
  }

  ensureHydrated(): Promise<void> {
    if (!this.snapshot.authenticated || this.snapshot.account) {
      return Promise.resolve();
    }
    if (this.hydrateInFlight) return this.hydrateInFlight;
    return this.bootstrap({ forceHydrate: true });
  }

  applyRefreshedSession(result: ProviderAuthenticationResult<Account>): void {
    if (this.persistence.getToken() !== result.token) return;
    this.sessionRevision += 1;
    this.persistence.setRefreshHint?.();
    this.updateSnapshot({
      ready: true,
      authenticated: true,
      account: result.account,
      hydrationError: false,
    }, readSessionTokenClaims(result.token, this.now()));
    this.transport.publish({
      generation: this.persistence.getGeneration(),
      sourceId: this.sourceId,
      transition: "refreshed",
    });
  }

  beginProviderAttempt(): ProviderAuthenticationAttempt {
    // Pending dialogs compete with each other, independently of the active
    // session's reads, refresh, image streams and buffered logout messages.
    this.localAttempt = this.createGeneration();
    this.persistence.setProviderAttempt(this.localAttempt);
    return { generation: this.localAttempt };
  }

  isProviderAttemptCurrent(attempt: ProviderAuthenticationAttempt): boolean {
    return this.isCurrentAttempt(attempt);
  }

  async completeProviderAttempt(
    attempt: ProviderAuthenticationAttempt,
    exchange: () => Promise<ProviderAuthenticationResult<Account>>,
  ): Promise<boolean> {
    if (!this.isCurrentAttempt(attempt)) return false;
    const result = await exchange();
    if (!this.isCurrentAttempt(attempt)) {
      await this.reconcileSupersededBrowserCookie(result.token);
      return false;
    }

    this.sessionRevision += 1;
    this.persistence.setGeneration(attempt.generation);
    this.persistence.setToken(result.token);
    this.persistence.setRefreshHint?.();
    this.cancelProviderAttempt();
    this.updateSnapshot({
      ready: true,
      authenticated: true,
      account: result.account,
      hydrationError: false,
    }, readSessionTokenClaims(result.token, this.now()));
    this.transport.publish({
      generation: attempt.generation,
      sourceId: this.sourceId,
      transition: "signed-in",
    });
    this.emit("auth:session-ready");
    return true;
  }

  logout(): Promise<void> {
    return this.exit("logout");
  }

  expire(): Promise<void> {
    return this.exit("expired");
  }

  destroy(): void {
    this.unsubscribeTransport?.();
    this.unsubscribeTransport = null;
    this.listeners.clear();
  }

  cancelProviderAttempt(): void {
    if (this.localAttempt && this.persistence.getProviderAttempt() === this.localAttempt) {
      this.persistence.setProviderAttempt(null);
    }
    this.localAttempt = null;
  }

  private isCurrentAttempt(attempt: ProviderAuthenticationAttempt): boolean {
    return this.localAttempt === attempt.generation
      && this.persistence.getProviderAttempt() === attempt.generation;
  }

  private restartBootstrap(): void {
    queueMicrotask(() => {
      void this.bootstrap();
    });
  }

  private async upgradePreRefreshSession(
    generation: string,
    bearerToken: string,
  ): Promise<void> {
    if (!this.refreshSession) return;
    try {
      const revision = this.sessionRevision;
      const upgraded = await this.refreshSession({ bearerToken });
      const currentToken = this.persistence.getToken();
      if (this.persistence.getGeneration() !== generation) {
        if (upgraded) {
          await this.reconcileSupersededBrowserCookie(upgraded.token);
        }
        return;
      }
      if (
        !upgraded
        || revision !== this.sessionRevision
        || (currentToken !== bearerToken && currentToken !== upgraded.token)
      ) {
        return;
      }
      this.persistence.setToken(upgraded.token);
      this.applyRefreshedSession(upgraded);
    } catch {
      // Best-effort upgrade: keep the active session untouched if unavailable.
    }
  }

  /**
   * When a superseded login/refresh HTTP response finishes late, the browser
   * has already applied its Set-Cookie header. Reconcile the HttpOnly refresh
   * cookie against the current winning session: revoke & clear if signed out,
   * or rebind to the currently active Bearer token if another account won.
   */
  private async reconcileSupersededBrowserCookie(staleToken: string): Promise<void> {
    const activeToken = this.persistence.getToken();
    try {
      if (!activeToken) {
        if (this.serverLogout) {
          await this.runBoundedLogout(this.serverLogout);
        }
        return;
      }
      if (activeToken !== staleToken && this.refreshSession) {
        await this.runBoundedLogout(async () => {
          await this.refreshSession!({
            bearerToken: activeToken,
            rebind: true,
          });
        });
      }
    } catch {
      // Best-effort cookie reconciliation; expectedUserId server binding
      // independently prevents a stale cookie from switching identities.
    }
  }

  private exit(transition: "logout" | "expired"): Promise<void> {
    if (this.exitPromise) return this.exitPromise;

    this.exitPromise = (async () => {
      const generation = this.createGeneration();
      this.localAttempt = null;
      this.persistence.setProviderAttempt(null);
      this.persistence.setGeneration(generation);
      this.clearLocalSession(transition);
      this.transport.publish({ generation, sourceId: this.sourceId, transition });
      const logouts = transition === "logout" && this.serverLogout
        ? [this.serverLogout, ...this.providerLogouts]
        : this.providerLogouts;
      await Promise.allSettled(
        logouts.map((logout) => this.runBoundedLogout(logout)),
      );
    })().finally(() => {
      this.exitPromise = null;
    });
    return this.exitPromise;
  }

  private async runBoundedLogout(logout: () => Promise<void>): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(logout),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Authentication provider logout timed out")),
            this.providerLogoutTimeoutMs,
          );
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private handleRemoteTransition(message: AuthSessionRemoteMessage): void {
    if (message.sourceId === this.sourceId) return;
    // All tabs share persistence. A late BroadcastChannel or storage delivery
    // must never rewind the generation and clear a more recent sign-in.
    if (this.persistence.getGeneration() !== message.generation) return;
    if (message.transition === "signed-in") {
      // Storage and BroadcastChannel both deliver this event. Discard the old
      // account synchronously and let bootstrap honor passive-page wake policy.
      if (this.remoteSignInGeneration === message.generation || !this.persistence.getToken()) return;
      this.remoteSignInGeneration = message.generation;
      this.sessionRevision += 1;
      void this.bootstrap().then(() => {
        if (this.unsubscribeTransport && this.persistence.getGeneration() === message.generation
          && this.snapshot.ready && this.snapshot.authenticated && !this.snapshot.hydrationError) {
          this.emit("auth:session-ready");
        }
      });
      return;
    }
    if (message.transition === "refreshed") {
      if (this.persistence.getToken() && !this.snapshot.authenticated) {
        this.restartBootstrap();
      }
      return;
    }
    if (message.transition === "logout" || message.transition === "expired") {
      this.clearLocalSession(message.transition);
    }
  }

  private clearLocalSession(transition: "logout" | "expired"): void {
    const hadSession =
      this.persistence.getToken() !== null
      || (this.persistence.hasRefreshHint?.() ?? false)
      || this.snapshot.authenticated;
    this.persistence.clearToken();
    this.persistence.clearRefreshHint?.();
    this.updateSnapshot({
      ready: true,
      authenticated: false,
      account: null,
      hydrationError: false,
    }, null);
    if (!hadSession) return;
    this.emit("auth:session-cleared");
    if (transition === "expired") this.emit("auth:expired");
  }

  // A passive page has no hydrated account. Changed claims alone must notify
  // subscribers so another tab's sign-in replaces the prior roles immediately.
  private updateSnapshot(
    snapshot: AuthSessionSnapshot<Account>,
    claims: DecodedSessionTokenClaims | null = this.tokenClaims,
  ): void {
    if (
      this.snapshot.ready === snapshot.ready
      && this.snapshot.authenticated === snapshot.authenticated
      && this.snapshot.account === snapshot.account
      && this.snapshot.hydrationError === snapshot.hydrationError
      && this.tokenClaims === claims
    ) {
      return;
    }
    this.tokenClaims = claims;
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}
