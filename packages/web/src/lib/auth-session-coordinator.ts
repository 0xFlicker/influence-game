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
  | "attempt"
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
      this.tokenClaims = null;
      this.updateSnapshot({
        ready: true,
        authenticated: false,
        account: null,
        hydrationError: false,
      });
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
      this.tokenClaims = null;
      this.updateSnapshot({
        ready: true,
        authenticated: false,
        account: null,
        hydrationError: false,
      });
      return;
    }

    this.tokenClaims = inspection.kind === "valid"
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
      });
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
    });

    const hydrationTask = (async () => {
      if (shouldRefreshDirectly && this.refreshSession) {
        try {
          const refreshed = await this.refreshSession();
          if (this.persistence.getGeneration() !== generation) {
            if (refreshed) {
              await this.reconcileSupersededBrowserCookie(refreshed.token);
            }
            this.restartBootstrap();
            return;
          }
          if (!refreshed) {
            await this.expire();
            return;
          }
          this.persistence.setToken(refreshed.token);
          this.persistence.setRefreshHint?.();
          this.tokenClaims = readSessionTokenClaims(refreshed.token, this.now());
          this.updateSnapshot({
            ready: true,
            authenticated: true,
            account: refreshed.account,
            hydrationError: false,
          });
          this.transport.publish({
            generation,
            sourceId: this.sourceId,
            transition: "refreshed",
          });
          return;
        } catch (error) {
          if (this.persistence.getGeneration() !== generation) {
            this.restartBootstrap();
            return;
          }
          if (isUnauthorized(error)) {
            await this.expire();
            return;
          }
          this.updateSnapshot({
            ready: true,
            authenticated: true,
            account: null,
            hydrationError: true,
          });
          return;
        }
      }

      try {
        const account = await this.hydrateAccount();
        const currentToken = this.persistence.getToken();
        if (
          this.persistence.getGeneration() !== generation
          || (currentToken !== token && !(hasRefreshHint && currentToken !== null))
        ) {
          this.restartBootstrap();
          return;
        }
        this.tokenClaims = readSessionTokenClaims(currentToken, this.now());
        this.updateSnapshot({
          ready: true,
          authenticated: true,
          account,
          hydrationError: false,
        });

        // One-time silent upgrade for active pre-refresh sessions: DB is already
        // warm from /api/auth/me, so establish a refresh cookie in the background.
        if (
          !hasRefreshHint
          && this.refreshSession
          && inspection.kind === "valid"
          && currentToken
        ) {
          void this.upgradePreRefreshSession(generation, currentToken);
        }
      } catch (error) {
        const currentToken = this.persistence.getToken();
        if (
          this.persistence.getGeneration() !== generation
          || (currentToken !== token && !(hasRefreshHint && currentToken !== null))
        ) {
          this.restartBootstrap();
          return;
        }
        if (isUnauthorized(error)) {
          if (hasRefreshHint && this.refreshSession) {
            try {
              const refreshed = await this.refreshSession();
              if (this.persistence.getGeneration() !== generation) {
                if (refreshed) {
                  await this.reconcileSupersededBrowserCookie(refreshed.token);
                }
                this.restartBootstrap();
                return;
              }
              if (refreshed) {
                this.persistence.setToken(refreshed.token);
                this.persistence.setRefreshHint?.();
                this.tokenClaims = readSessionTokenClaims(refreshed.token, this.now());
                this.updateSnapshot({
                  ready: true,
                  authenticated: true,
                  account: refreshed.account,
                  hydrationError: false,
                });
                this.transport.publish({
                  generation,
                  sourceId: this.sourceId,
                  transition: "refreshed",
                });
                return;
              }
            } catch (refreshError) {
              if (this.persistence.getGeneration() !== generation) {
                this.restartBootstrap();
                return;
              }
              if (!isUnauthorized(refreshError)) {
                this.updateSnapshot({
                  ready: true,
                  authenticated: true,
                  account: null,
                  hydrationError: true,
                });
                return;
              }
            }
          }
          await this.expire();
          return;
        }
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
    this.persistence.setRefreshHint?.();
    this.tokenClaims = readSessionTokenClaims(result.token, this.now());
    this.updateSnapshot({
      ready: true,
      authenticated: true,
      account: result.account,
      hydrationError: false,
    });
    this.transport.publish({
      generation: this.persistence.getGeneration(),
      sourceId: this.sourceId,
      transition: "refreshed",
    });
  }

  beginProviderAttempt(): ProviderAuthenticationAttempt {
    const generation = this.publishTransition("attempt");
    return { generation };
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

    this.persistence.setToken(result.token);
    this.persistence.setRefreshHint?.();
    this.tokenClaims = readSessionTokenClaims(result.token, this.now());
    this.updateSnapshot({
      ready: true,
      authenticated: true,
      account: result.account,
      hydrationError: false,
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
    this.publishTransition("attempt");
  }

  private isCurrentAttempt(attempt: ProviderAuthenticationAttempt): boolean {
    return this.persistence.getGeneration() === attempt.generation;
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
        || (currentToken !== bearerToken && currentToken !== upgraded.token)
      ) {
        return;
      }
      this.persistence.setToken(upgraded.token);
      this.persistence.setRefreshHint?.();
      this.updateSnapshot({
        ready: true,
        authenticated: true,
        account: upgraded.account,
        hydrationError: false,
      });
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
      this.publishTransition(transition);
      this.clearLocalSession(transition);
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

  private publishTransition(transition: AuthSessionTransition): string {
    const generation = this.createGeneration();
    this.persistence.setGeneration(generation);
    this.transport.publish({
      generation,
      sourceId: this.sourceId,
      transition,
    });
    return generation;
  }

  private handleRemoteTransition(message: AuthSessionRemoteMessage): void {
    if (message.sourceId === this.sourceId) return;
    if (message.transition === "refreshed") {
      if (
        this.persistence.getGeneration() === message.generation
        && this.persistence.getToken()
        && !this.snapshot.authenticated
      ) {
        this.restartBootstrap();
      }
      return;
    }
    this.persistence.setGeneration(message.generation);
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
    this.tokenClaims = null;
    this.updateSnapshot({
      ready: true,
      authenticated: false,
      account: null,
      hydrationError: false,
    });
    if (!hadSession) return;
    this.emit("auth:session-cleared");
    if (transition === "expired") this.emit("auth:expired");
  }

  private updateSnapshot(snapshot: AuthSessionSnapshot<Account>): void {
    if (
      this.snapshot.ready === snapshot.ready
      && this.snapshot.authenticated === snapshot.authenticated
      && this.snapshot.account === snapshot.account
      && this.snapshot.hydrationError === snapshot.hydrationError
    ) {
      return;
    }
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}
