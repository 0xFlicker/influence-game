import { afterEach, describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { fileURLToPath } from "node:url";
import {
  InfluenceSessionCoordinator,
  type AuthSessionPersistence,
  type AuthSessionRemoteMessage,
  type AuthSessionTransport,
  type ProviderAuthenticationResult,
} from "../lib/auth-session-coordinator";
import { inspectStoredSessionToken } from "../lib/session-token";
import { subscribeAuthSessionEvents } from "../lib/auth-session-events";
import {
  apiFetch,
  AUTH_REFRESH_HINT_KEY,
  AUTH_TOKEN_KEY,
  clearAuthToken,
  getAuthToken,
  hasAuthRefreshHint,
  refreshInfluenceSession,
  setApiBase,
  setAuthRefreshHint,
  singleFlightRefreshSession,
  storeAuthToken,
} from "../lib/api";

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.sig`;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface TestAccount {
  id: string;
  email: string | null;
}

function createSharedHarness(initial?: { token?: string | null; refreshHint?: boolean }) {
  const state = {
    token: initial?.token ?? null,
    refreshHint: initial?.refreshHint ?? false,
    generation: "initial",
    attempt: null as string | null,
    listeners: new Set<(message: AuthSessionRemoteMessage) => void>(),
  };
  const persistence: AuthSessionPersistence = {
    getToken: () => state.token,
    setToken: (token) => { state.token = token; },
    clearToken: () => { state.token = null; },
    getGeneration: () => state.generation,
    setGeneration: (generation) => { state.generation = generation; },
    getProviderAttempt: () => state.attempt,
    setProviderAttempt: (attempt) => { state.attempt = attempt; },
    hasRefreshHint: () => state.refreshHint,
    setRefreshHint: () => { state.refreshHint = true; },
    clearRefreshHint: () => { state.refreshHint = false; },
  };
  const transport: AuthSessionTransport = {
    publish: (message) => {
      for (const listener of state.listeners) listener(message);
    },
    subscribe: (listener) => {
      state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    },
  };
  return { state, persistence, transport };
}

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;
const originalLocalStorage = globalThis.localStorage;

afterEach(() => {
  globalThis.fetch = originalFetch;
  setApiBase("");
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
    });
  }
  if (originalLocalStorage === undefined) {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  } else {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: originalLocalStorage,
    });
  }
});

describe("inspectStoredSessionToken", () => {
  const nowMs = Date.UTC(2026, 11, 7, 12, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);

  test("classifies missing, opaque, malformed, valid, proactive-refresh, clock-skew, and expired tokens", () => {
    expect(inspectStoredSessionToken(null, nowMs)).toEqual({ kind: "missing" });
    expect(inspectStoredSessionToken("opaque-test-token", nowMs)).toEqual({ kind: "opaque" });
    expect(inspectStoredSessionToken("a.not-json.c", nowMs)).toEqual({ kind: "malformed" });

    const fresh = inspectStoredSessionToken(
      makeJwt({ sub: "u1", exp: nowSec + 5 * 24 * 60 * 60 }),
      nowMs,
    );
    expect(fresh).toMatchObject({ kind: "valid", userId: "u1", shouldProactivelyRefresh: false });

    const expiringSoon = inspectStoredSessionToken(
      makeJwt({ sub: "u1", exp: nowSec + 6 * 60 * 60 }),
      nowMs,
    );
    expect(expiringSoon).toMatchObject({ kind: "valid", userId: "u1", shouldProactivelyRefresh: true });

    // Within 60s clock-skew tolerance: still treated as valid rather than abruptly logging out.
    const withinSkew = inspectStoredSessionToken(
      makeJwt({ sub: "u1", exp: nowSec - 30 }),
      nowMs,
    );
    expect(withinSkew).toMatchObject({ kind: "valid", userId: "u1", shouldProactivelyRefresh: true });

    // Past 60s skew tolerance: expired.
    const expired = inspectStoredSessionToken(
      makeJwt({ sub: "u1", exp: nowSec - 120 }),
      nowMs,
    );
    expect(expired).toMatchObject({ kind: "expired", userId: "u1" });
  });

  test("decodes roles and perms from valid JWTs without touching the API", () => {
    const valid = inspectStoredSessionToken(
      makeJwt({
        sub: "mod-1",
        exp: nowSec + 5 * 24 * 60 * 60,
        roles: ["moderator", 42, ""],
        perms: ["review_agent_content", "view_admin", null],
      }),
      nowMs,
    );
    expect(valid).toMatchObject({
      kind: "valid",
      userId: "mod-1",
      roles: ["moderator"],
      permissions: ["review_agent_content", "view_admin"],
    });
  });
});

describe("optimistic-valid session coordinator and refresh lifecycle", () => {
  const nowMs = Date.UTC(2026, 11, 7, 12, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);

  test("a passive tab replaces prior roles on remote sign-in without waking the API", async () => {
    const harness = createSharedHarness({
      token: makeJwt({ sub: "old", exp: nowSec + 7 * 86400, roles: ["admin"], perms: ["view_admin"] }),
    });
    let requests = 0;
    const coordinator = new InfluenceSessionCoordinator<TestAccount>({
      persistence: harness.persistence,
      transport: harness.transport,
      hydrate: async () => {
        requests++;
        throw new Error("Passive sessions must not hydrate");
      },
      providerLogouts: [],
      emit: () => {},
      createGeneration: () => "passive",
      now: () => nowMs,
      deferHydrate: () => true,
    });
    const observed: string[] = [];
    coordinator.subscribe(() => {
      const claims = coordinator.getTokenClaims();
      if (claims) observed.push([claims.userId, ...claims.roles, ...claims.permissions].join("/"));
    });
    coordinator.start();
    await coordinator.bootstrap();
    harness.state.generation = "new-session";
    harness.state.token = makeJwt({ sub: "new", exp: nowSec + 7 * 86400, roles: [], perms: [] });
    harness.transport.publish({ transition: "signed-in", sourceId: "other", generation: "new-session" });
    await Promise.resolve();
    expect(observed).toEqual(["old/admin/view_admin", "new"]);
    expect(requests).toBe(0);
    coordinator.destroy();
  });

  test("exposes optimistic authenticated=true immediately for an unexpired JWT while keeping ready=false until hydration finishes", async () => {
    const validJwt = makeJwt({ sub: "user-1", exp: nowSec + 5 * 24 * 60 * 60 });
    const harness = createSharedHarness({ token: validJwt, refreshHint: true });
    const pendingHydrate = deferred<TestAccount>();
    const coordinator = new InfluenceSessionCoordinator<TestAccount>({
      persistence: harness.persistence,
      transport: harness.transport,
      hydrate: () => pendingHydrate.promise,
      refresh: async () => null,
      providerLogouts: [],
      emit: () => {},
      createGeneration: () => "gen-1",
      now: () => nowMs,
    });
    coordinator.start();

    const boot = coordinator.bootstrap();

    // Before /api/auth/me resolves (e.g., while Aurora is waking), UI sees
    // optimistic authenticated=true while AuthGate/Analytics stay gated on ready=false.
    expect(coordinator.getSnapshot()).toEqual({
      ready: false,
      authenticated: true,
      account: null,
      hydrationError: false,
    });

    pendingHydrate.resolve({ id: "user-1", email: "user@example.test" });
    await boot;

    expect(coordinator.getSnapshot()).toEqual({
      ready: true,
      authenticated: true,
      account: { id: "user-1", email: "user@example.test" },
      hydrationError: false,
    });
  });

  test("short-circuits clearly expired JWTs without a refresh hint and never wakes the API", async () => {
    const expiredJwt = makeJwt({ sub: "user-1", exp: nowSec - 3600 });
    const harness = createSharedHarness({ token: expiredJwt, refreshHint: false });
    let hydrateCalls = 0;
    let refreshCalls = 0;
    const coordinator = new InfluenceSessionCoordinator<TestAccount>({
      persistence: harness.persistence,
      transport: harness.transport,
      hydrate: async () => {
        hydrateCalls += 1;
        return { id: "user-1", email: null };
      },
      refresh: async () => {
        refreshCalls += 1;
        return null;
      },
      providerLogouts: [],
      emit: () => {},
      createGeneration: () => "gen-1",
      now: () => nowMs,
    });

    await coordinator.bootstrap();

    expect(hydrateCalls).toBe(0);
    expect(refreshCalls).toBe(0);
    expect(harness.state.token).toBeNull();
    expect(coordinator.getSnapshot()).toEqual({
      ready: true,
      authenticated: false,
      account: null,
      hydrationError: false,
    });
  });

  test("defers /api/auth/me on passive public routes while exposing decoded JWT claims, then hydrates on ensureHydrated()", async () => {
    const validJwt = makeJwt({
      sub: "admin-1",
      exp: nowSec + 5 * 24 * 60 * 60,
      roles: ["admin"],
      perms: ["view_admin", "review_agent_content"],
    });
    const harness = createSharedHarness({ token: validJwt, refreshHint: true });
    let hydrateCalls = 0;
    const coordinator = new InfluenceSessionCoordinator<TestAccount>({
      persistence: harness.persistence,
      transport: harness.transport,
      hydrate: async () => {
        hydrateCalls += 1;
        return { id: "admin-1", email: "admin@example.test" };
      },
      refresh: async () => null,
      providerLogouts: [],
      emit: () => {},
      createGeneration: () => "gen-passive",
      deferHydrate: () => true,
      now: () => nowMs,
    });

    await coordinator.bootstrap();

    expect(hydrateCalls).toBe(0);
    expect(coordinator.getSnapshot()).toEqual({
      ready: true,
      authenticated: true,
      account: null,
      hydrationError: false,
    });
    expect(coordinator.getTokenClaims()).toEqual({
      userId: "admin-1",
      roles: ["admin"],
      permissions: ["view_admin", "review_agent_content"],
    });

    await coordinator.ensureHydrated();
    expect(hydrateCalls).toBe(1);
    expect(coordinator.getSnapshot()).toEqual({
      ready: true,
      authenticated: true,
      account: { id: "admin-1", email: "admin@example.test" },
      hydrationError: false,
    });
  });

  test("ensureHydrated shares an already in-flight bootstrap hydration instead of firing a second /api/auth/me", async () => {
    const validJwt = makeJwt({
      sub: "user-dedupe",
      exp: nowSec + 5 * 24 * 60 * 60,
    });
    const harness = createSharedHarness({ token: validJwt, refreshHint: true });
    const pendingHydrate = deferred<TestAccount>();
    let hydrateCalls = 0;
    const coordinator = new InfluenceSessionCoordinator<TestAccount>({
      persistence: harness.persistence,
      transport: harness.transport,
      hydrate: () => {
        hydrateCalls += 1;
        return pendingHydrate.promise;
      },
      refresh: async () => null,
      providerLogouts: [],
      emit: () => {},
      createGeneration: () => "gen-dedupe",
      now: () => nowMs,
    });

    const boot = coordinator.bootstrap();
    const joined = coordinator.ensureHydrated();
    expect(hydrateCalls).toBe(1);

    pendingHydrate.resolve({ id: "user-dedupe", email: "dedupe@example.test" });
    await Promise.all([boot, joined]);
    expect(hydrateCalls).toBe(1);
    expect(coordinator.getSnapshot()).toEqual({
      ready: true,
      authenticated: true,
      account: { id: "user-dedupe", email: "dedupe@example.test" },
      hydrationError: false,
    });
  });

  test("optimistically shows signed-in and refreshes directly in one call when JWT expired after 7+ days with a refresh hint", async () => {
    const expiredJwt = makeJwt({ sub: "user-1", exp: nowSec - 24 * 60 * 60 });
    const freshJwt = makeJwt({ sub: "user-1", exp: nowSec + 7 * 24 * 60 * 60 });
    const harness = createSharedHarness({ token: expiredJwt, refreshHint: true });
    const pendingRefresh = deferred<ProviderAuthenticationResult<TestAccount> | null>();
    let hydrateCalls = 0;
    let refreshCalls = 0;

    const coordinator = new InfluenceSessionCoordinator<TestAccount>({
      persistence: harness.persistence,
      transport: harness.transport,
      hydrate: async () => {
        hydrateCalls += 1;
        return { id: "user-1", email: null };
      },
      refresh: () => {
        refreshCalls += 1;
        return pendingRefresh.promise;
      },
      providerLogouts: [],
      emit: () => {},
      createGeneration: () => "gen-1",
      now: () => nowMs,
    });

    const boot = coordinator.bootstrap();
    expect(coordinator.getSnapshot()).toEqual({
      ready: false,
      authenticated: true,
      account: null,
      hydrationError: false,
    });

    pendingRefresh.resolve({
      token: freshJwt,
      account: { id: "user-1", email: "user@example.test" },
    });
    await boot;

    expect(hydrateCalls).toBe(0);
    expect(refreshCalls).toBe(1);
    expect(harness.state.token).toBe(freshJwt);
    expect(harness.state.refreshHint).toBe(true);
    expect(coordinator.getSnapshot()).toEqual({
      ready: true,
      authenticated: true,
      account: { id: "user-1", email: "user@example.test" },
      hydrationError: false,
    });
  });

  test("falls back to signed-out when refresh rejects with null/401, and preserves session on transient 503", async () => {
    const expiredJwt = makeJwt({ sub: "user-1", exp: nowSec - 3600 });
    const harness401 = createSharedHarness({ token: expiredJwt, refreshHint: true });
    const events: string[] = [];
    const coord401 = new InfluenceSessionCoordinator<TestAccount>({
      persistence: harness401.persistence,
      transport: harness401.transport,
      hydrate: async () => ({ id: "user-1", email: null }),
      refresh: async () => null,
      providerLogouts: [],
      emit: (e) => events.push(e),
      createGeneration: () => "gen-1",
      now: () => nowMs,
    });

    await coord401.bootstrap();
    expect(harness401.state.token).toBeNull();
    expect(harness401.state.refreshHint).toBe(false);
    expect(coord401.getSnapshot()).toEqual({
      ready: true,
      authenticated: false,
      account: null,
      hydrationError: false,
    });
    expect(events).toContain("auth:expired");

    // Transient 503/network error during refresh keeps authenticated=true with hydrationError=true.
    const harness503 = createSharedHarness({ token: expiredJwt, refreshHint: true });
    const coord503 = new InfluenceSessionCoordinator<TestAccount>({
      persistence: harness503.persistence,
      transport: harness503.transport,
      hydrate: async () => ({ id: "user-1", email: null }),
      refresh: async () => {
        throw Object.assign(new Error("The House is waking up"), { status: 503 });
      },
      providerLogouts: [],
      emit: () => {},
      createGeneration: () => "gen-1",
      now: () => nowMs,
    });

    await coord503.bootstrap();
    expect(harness503.state.token).toBe(expiredJwt);
    expect(coord503.getSnapshot()).toEqual({
      ready: true,
      authenticated: true,
      account: null,
      hydrationError: true,
    });
  });

  test("a late /me response cannot put the previous account under the new provider login", async () => {
    const harness = createSharedHarness({
      token: makeJwt({ sub: "old", exp: nowSec + 7 * 86400 }),
      refreshHint: true,
    });
    const pending = deferred<TestAccount>();
    const coordinator = new InfluenceSessionCoordinator<TestAccount>({
      persistence: harness.persistence,
      transport: harness.transport,
      hydrate: () => pending.promise,
      providerLogouts: [],
      emit: () => {},
      createGeneration: () => "login",
      now: () => nowMs,
    });
    const attempt = coordinator.beginProviderAttempt();
    const boot = coordinator.bootstrap();
    const token = makeJwt({ sub: "winner", exp: nowSec + 7 * 86400 });
    await coordinator.completeProviderAttempt(attempt, async () => ({
      token, account: { id: "winner", email: null },
    }));
    pending.resolve({ id: "old", email: null });
    await boot;
    expect(harness.state.token).toBe(token);
    expect(coordinator.getSnapshot().account?.id).toBe("winner");
    expect(coordinator.getTokenClaims()?.userId).toBe("winner");
  });

  test("upgrades an active pre-refresh JWT silently in the background after hydration and revokes on explicit logout", async () => {
    const preRefreshJwt = makeJwt({ sub: "user-1", exp: nowSec + 5 * 24 * 60 * 60 });
    const upgradedJwt = makeJwt({ sub: "user-1", exp: nowSec + 7 * 24 * 60 * 60 });
    const harness = createSharedHarness({ token: preRefreshJwt, refreshHint: false });
    const seenBearers: Array<string | undefined> = [];
    let serverLogoutCalls = 0;

    const coordinator = new InfluenceSessionCoordinator<TestAccount>({
      persistence: harness.persistence,
      transport: harness.transport,
      hydrate: async () => ({ id: "user-1", email: null }),
      refresh: async (options) => {
        seenBearers.push(options?.bearerToken);
        return { token: upgradedJwt, account: { id: "user-1", email: null } };
      },
      serverLogout: async () => {
        serverLogoutCalls += 1;
      },
      providerLogouts: [],
      emit: () => {},
      createGeneration: () => "gen-1",
      now: () => nowMs,
    });

    await coordinator.bootstrap();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(seenBearers).toEqual([preRefreshJwt]);
    expect(harness.state.token).toBe(upgradedJwt);
    expect(harness.state.refreshHint).toBe(true);

    await coordinator.logout();
    expect(serverLogoutCalls).toBe(1);
    expect(harness.state.token).toBeNull();
    expect(harness.state.refreshHint).toBe(false);
  });

  test("reconciles stale Set-Cookie after a superseded login completes following logout or account switch", async () => {
    const tokenA = makeJwt({ sub: "user-a", exp: nowSec + 7 * 86400 });
    const tokenB = makeJwt({ sub: "user-b", exp: nowSec + 7 * 86400 });

    // 1. Stale Account A exchange completes after logout -> calls serverLogout to clear stale cookie.
    const logoutHarness = createSharedHarness();
    let serverLogouts = 0;
    const logoutCoord = new InfluenceSessionCoordinator<TestAccount>({
      persistence: logoutHarness.persistence,
      transport: logoutHarness.transport,
      hydrate: async () => ({ id: "user-a", email: null }),
      serverLogout: async () => { serverLogouts += 1; },
      providerLogouts: [],
      emit: () => {},
      createGeneration: () => `gen-${Math.random()}`,
      now: () => nowMs,
    });
    const staleAttemptAfterLogout = logoutCoord.beginProviderAttempt();
    const pendingExchangeA = deferred<ProviderAuthenticationResult<TestAccount>>();
    const completionAfterLogout = logoutCoord.completeProviderAttempt(
      staleAttemptAfterLogout,
      () => pendingExchangeA.promise,
    );
    await logoutCoord.logout();
    const logoutsBeforeLateArrival = serverLogouts;
    pendingExchangeA.resolve({ token: tokenA, account: { id: "user-a", email: null } });
    expect(await completionAfterLogout).toBe(false);
    expect(serverLogouts).toBe(logoutsBeforeLateArrival + 1);

    // 2. Stale Account A exchange completes after Account B signed in -> rebinds cookie to Account B.
    const switchHarness = createSharedHarness();
    const rebindCalls: Array<{ bearerToken?: string; rebind?: boolean }> = [];
    const switchCoord = new InfluenceSessionCoordinator<TestAccount>({
      persistence: switchHarness.persistence,
      transport: switchHarness.transport,
      hydrate: async () => ({ id: "user-b", email: null }),
      refresh: async (options) => {
        rebindCalls.push({ bearerToken: options?.bearerToken, rebind: options?.rebind });
        return { token: tokenB, account: { id: "user-b", email: null } };
      },
      providerLogouts: [],
      emit: () => {},
      createGeneration: () => `gen-${Math.random()}`,
      now: () => nowMs,
    });
    const attemptA = switchCoord.beginProviderAttempt();
    const exchangeA = deferred<ProviderAuthenticationResult<TestAccount>>();
    const completionA = switchCoord.completeProviderAttempt(attemptA, () => exchangeA.promise);

    // User switches to Account B before Account A's HTTP response arrives.
    const attemptB = switchCoord.beginProviderAttempt();
    const completedB = await switchCoord.completeProviderAttempt(attemptB, async () => ({
      token: tokenB,
      account: { id: "user-b", email: null },
    }));
    expect(completedB).toBe(true);

    // Now Account A's stale HTTP response resolves after browser applied Set-Cookie A.
    exchangeA.resolve({ token: tokenA, account: { id: "user-a", email: null } });
    expect(await completionA).toBe(false);
    expect(switchHarness.state.token).toBe(tokenB);
    expect(rebindCalls).toEqual([{ bearerToken: tokenB, rebind: true }]);
  });
});

describe("apiFetch transparent single-flight refresh and cold-start wake retries", () => {
  function installBrowserStorage() {
    const store = new Map<string, string>();
    const browser = new EventTarget();
    const events: Array<{ type: string; detail?: unknown }> = [];
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => { store.clear(); },
    };
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: storage,
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: { hostname: "thehouse.game", origin: "https://thehouse.game" },
        localStorage: storage,
        addEventListener: browser.addEventListener.bind(browser),
        removeEventListener: browser.removeEventListener.bind(browser),
        dispatchEvent: (event: Event) => {
          events.push({ type: event.type, detail: (event as CustomEvent).detail });
          return browser.dispatchEvent(event);
        },
      },
    });
    return { store, events };
  }

  test("bootstrap applies and publishes each browser refresh once, including a later same-bearer refresh", async () => {
    const { events } = installBrowserStorage();
    const jwt = makeJwt({ sub: "user", exp: Math.floor(Date.now() / 1000) + 3600 });
    storeAuthToken(jwt);
    setAuthRefreshHint();
    let calls = 0;
    globalThis.fetch = Object.assign(async () => {
      calls += 1;
      return Response.json({ token: jwt, user: { id: "user", handle: `profile-${calls}` } });
    }, { preconnect: originalFetch.preconnect });

    const harness = createSharedHarness();
    const publications: string[] = [];
    harness.transport.subscribe(({ transition }) => publications.push(transition));
    const coordinator = new InfluenceSessionCoordinator<{ handle: string | null }>({
      persistence: {
        ...harness.persistence,
        getToken: getAuthToken,
        setToken: storeAuthToken,
        hasRefreshHint: hasAuthRefreshHint,
        setRefreshHint: setAuthRefreshHint,
      },
      transport: harness.transport,
      hydrate: async () => { throw new Error("Unexpected /me call"); },
      refresh: async options => {
        const result = await singleFlightRefreshSession(options);
        return result && { token: result.token, account: { handle: result.user.handle } };
      },
      providerLogouts: [],
      emit: () => {},
      createGeneration: () => crypto.randomUUID(),
    });
    const settled: Array<string | null> = [];
    coordinator.subscribe(() => {
      const { ready, account } = coordinator.getSnapshot();
      if (ready && account) settled.push(account.handle);
    });
    const unsubscribe = subscribeAuthSessionEvents({
      "auth:session-refreshed": ({ detail }) => coordinator.applyRefreshedSession({
        token: detail.token,
        account: { handle: detail.user.handle },
      }),
    });
    try {
      await Promise.all([coordinator.bootstrap(), coordinator.bootstrap()]);
      expect(calls).toBe(1);
      expect(publications).toEqual(["refreshed"]);
      expect(settled).toEqual(["profile-1"]);
      await coordinator.bootstrap();
      expect(events.map(event => event.type)).toEqual(["auth:session-refreshed", "auth:session-refreshed"]);
      expect(publications).toEqual(["refreshed", "refreshed"]);
      expect(settled).toEqual(["profile-1", "profile-2"]);
    } finally {
      unsubscribe();
      coordinator.destroy();
    }
  });

  for (const mode of ["proactive", "401 recovery"] as const) {
    test(`a late ${mode} refresh cannot expire a login started before it`, async () => {
      const { store } = installBrowserStorage();
      const now = Math.floor(Date.now() / 1000);
      const original = makeJwt({ sub: "old", exp: now + (mode === "proactive" ? 3600 : 7 * 86400) });
      const winner = makeJwt({ sub: "winner", exp: now + 7 * 86400 });
      storeAuthToken(original);
      setAuthRefreshHint();
      const started = deferred<void>();
      const pending = deferred<Response>();
      const calls: unknown[] = [];
      const events: string[] = [];
      globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
        expect(String(url)).toBe("/api/auth/refresh");
        calls.push(JSON.parse(String(init?.body)));
        if (calls.length === 1) {
          started.resolve();
          return pending.promise;
        }
        return Response.json({ token: winner, user: { id: "winner" } });
      }) as typeof fetch;
      const coordinator = new InfluenceSessionCoordinator<TestAccount>({
        persistence: {
          getToken: getAuthToken, setToken: storeAuthToken, clearToken: clearAuthToken,
          setRefreshHint: setAuthRefreshHint, hasRefreshHint: hasAuthRefreshHint,
          getGeneration: () => store.get("influence_auth_generation") ?? "initial",
          setGeneration: value => { store.set("influence_auth_generation", value); },
          getProviderAttempt: () => store.get("providerAttempt") ?? null,
          setProviderAttempt: value => {
            if (value) store.set("providerAttempt", value);
            else store.delete("providerAttempt");
          },
        },
        transport: createSharedHarness().transport,
        hydrate: async () => { throw Object.assign(new Error("Expired"), { status: 401 }); },
        refresh: async options => {
          const result = await singleFlightRefreshSession(options);
          return result && { token: result.token, account: { id: result.user.id, email: null } };
        },
        providerLogouts: [],
        emit: event => events.push(event),
        createGeneration: () => crypto.randomUUID(),
      });
      // Bootstrap can begin before sign-in finishes. Only the successful exchange changes the session.
      const attempt = coordinator.beginProviderAttempt();
      const boot = coordinator.bootstrap();
      await started.promise;
      await coordinator.completeProviderAttempt(attempt, async () => ({
        token: winner, account: { id: "winner", email: null },
      }));
      pending.resolve(Response.json({ token: original, user: { id: "old" } }));
      await boot;
      expect(calls).toEqual([{ expectedUserId: "old" }, { expectedUserId: "winner", rebind: true }]);
      expect(events).toEqual(["auth:session-ready"]);
      expect(getAuthToken()).toBe(winner);
      expect(hasAuthRefreshHint()).toBe(true);
      expect(coordinator.getSnapshot().account?.id).toBe("winner");
    });
  }

  test("a wake retry cannot send the previous account's refresh against a new cookie", async () => {
    const { store } = installBrowserStorage();
    const exp = Math.floor(Date.now() / 1000) + 7 * 86400;
    const original = makeJwt({ sub: "old", exp });
    const winner = makeJwt({ sub: "winner", exp });
    for (const change of ["subject", "generation"]) {
      storeAuthToken(original);
      store.set("influence_auth_generation", "initial");
      let calls = 0;
      globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
        expect(String(url)).toBe("/api/auth/refresh");
        expect(init?.body).toBe(JSON.stringify({ expectedUserId: "old" }));
        calls++;
        if (change === "subject") storeAuthToken(winner);
        else store.set("influence_auth_generation", "next");
        return Response.json({ code: "database_waking" }, { status: 503, headers: { "Retry-After": "0" } });
      }) as typeof fetch;
      await expect(refreshInfluenceSession({ expectedUserId: "old" })).rejects.toMatchObject({ name: "AbortError" });
      expect(calls).toBe(1);
    }
  });

  test("a queued cookie rebind cannot replace the new account with the previous bearer", async () => {
    installBrowserStorage();
    const exp = Math.floor(Date.now() / 1000) + 7 * 86400;
    const original = makeJwt({ sub: "old", exp });
    const winner = makeJwt({ sub: "winner", exp });
    storeAuthToken(winner);
    let calls = 0;
    globalThis.fetch = Object.assign(async () => {
      calls++;
      return Response.json({ token: original, user: { id: "old" } });
    }, { preconnect: originalFetch.preconnect });
    expect(await singleFlightRefreshSession({ bearerToken: original, rebind: true })).toBeNull();
    expect(await singleFlightRefreshSession({ expectedUserId: "old" })).toBeNull();
    expect(calls).toBe(0);
    expect(getAuthToken()).toBe(winner);
  });

  test("coalesces concurrent expired-token requests onto one POST /api/auth/refresh and succeeds without auth:expired", async () => {
    const { store, events } = installBrowserStorage();
    const expiredJwt = makeJwt({ sub: "user-1", exp: Math.floor(Date.now() / 1000) - 3600 });
    const freshJwt = makeJwt({ sub: "user-1", exp: Math.floor(Date.now() / 1000) + 7 * 86400 });
    storeAuthToken(expiredJwt);
    setAuthRefreshHint();
    store.set("influence_auth_generation", "gen-live");

    let refreshCount = 0;
    const seenAuthHeaders: string[] = [];
    const pendingRefresh = deferred<Response>();

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/auth/refresh")) {
        refreshCount += 1;
        expect(init?.credentials).toBe("include");
        return pendingRefresh.promise;
      }
      seenAuthHeaders.push(new Headers(init?.headers).get("Authorization") ?? "");
      return new Response(JSON.stringify({ ok: true, url }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const reqA = apiFetch<{ ok: boolean }>("/api/agent-profiles");
    const reqB = apiFetch<{ ok: boolean }>("/api/seasons");

    pendingRefresh.resolve(new Response(JSON.stringify({
      token: freshJwt,
      user: { id: "user-1", roles: [], permissions: [] },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    const [resA, resB] = await Promise.all([reqA, reqB]);
    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
    expect(refreshCount).toBe(1);
    expect(seenAuthHeaders).toEqual([`Bearer ${freshJwt}`, `Bearer ${freshJwt}`]);
    expect(getAuthToken()).toBe(freshJwt);
    expect(hasAuthRefreshHint()).toBe(true);
    expect(events.filter((e) => e.type === "auth:expired")).toHaveLength(0);
    expect(events.filter((e) => e.type === "auth:session-refreshed")).toHaveLength(1);
  });

  test("retries mid-session 401 once after silent refresh, while skipping cookie refresh when credentials: omit is set", async () => {
    const { store, events } = installBrowserStorage();
    const initialJwt = makeJwt({ sub: "user-1", exp: Math.floor(Date.now() / 1000) + 3600 });
    const freshJwt = makeJwt({ sub: "user-1", exp: Math.floor(Date.now() / 1000) + 7 * 86400 });
    storeAuthToken(initialJwt);
    setAuthRefreshHint();
    store.set("influence_auth_generation", "gen-1");

    let refreshCount = 0;
    let protectedAttempts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/auth/refresh")) {
        refreshCount += 1;
        return new Response(JSON.stringify({
          token: freshJwt,
          user: { id: "user-1", roles: [], permissions: [] },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      protectedAttempts += 1;
      if (new Headers(init?.headers).get("Authorization") === `Bearer ${initialJwt}`) {
        return new Response(JSON.stringify({ error: "Expired" }), { status: 401 });
      }
      return new Response(JSON.stringify({ recovered: true }), { status: 200 });
    }) as typeof fetch;

    const result = await apiFetch<{ recovered: boolean }>("/api/protected");
    expect(result.recovered).toBe(true);
    expect(refreshCount).toBe(1);
    expect(protectedAttempts).toBe(2);
    expect(events.filter((e) => e.type === "auth:expired")).toHaveLength(0);

    // Explicit credentials: "omit" (used by CLI verification) must NOT auto-refresh.
    let omitRefreshCalled = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/api/auth/refresh")) {
        omitRefreshCalled = true;
      }
      return new Response(JSON.stringify({ error: "Expired" }), { status: 401 });
    }) as typeof fetch;

    await expect(
      apiFetch("/api/auth/me", { credentials: "omit" }),
    ).rejects.toThrow();
    expect(omitRefreshCalled).toBe(false);

    clearAuthToken();
    expect(store.has(AUTH_TOKEN_KEY)).toBe(false);
    expect(store.has(AUTH_REFRESH_HINT_KEY)).toBe(false);
  });

  test("refreshInfluenceSession retries on 503 database_waking and resolves once Aurora wakes", async () => {
    installBrowserStorage();
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({
          error: "The House is waking up.",
          code: "database_waking",
          retryable: true,
        }), {
          status: 503,
          headers: { "Content-Type": "application/json", "Retry-After": "0" },
        });
      }
      return new Response(JSON.stringify({
        token: "fresh-jwt-after-wake",
        user: { id: "user-1", roles: [], permissions: [] },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;

    const result = await refreshInfluenceSession();
    expect(attempts).toBe(2);
    expect(result.token).toBe("fresh-jwt-after-wake");
  });

  test("binds apiFetch refresh requests to the active JWT subject and rejects mismatched account responses", async () => {
    const { store, events } = installBrowserStorage();
    const expiredJwtB = makeJwt({ sub: "user-b", exp: Math.floor(Date.now() / 1000) - 3600 });
    const jwtA = makeJwt({ sub: "user-a", exp: Math.floor(Date.now() / 1000) + 7 * 86400 });
    storeAuthToken(expiredJwtB);
    setAuthRefreshHint();
    store.set("influence_auth_generation", "gen-b");

    let seenRefreshBody: unknown = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/auth/refresh")) {
        seenRefreshBody = init?.body ? JSON.parse(String(init.body)) : null;
        // Even if a broken/stale response returned Account A, client refuses to adopt it.
        return new Response(JSON.stringify({
          token: jwtA,
          user: { id: "user-a", roles: [], permissions: [] },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    await expect(apiFetch("/api/agent-profiles")).rejects.toThrow();
    expect(seenRefreshBody).toEqual({ expectedUserId: "user-b" });
    expect(getAuthToken()).toBe(expiredJwtB);
    expect(events.filter((e) => e.type === "auth:expired")).toHaveLength(1);
  });
});

test("Nav renders Dashboard and Sign out immediately during optimistic cold-start auth without Checking session text", async () => {
  if (process.env.OPTIMISTIC_NAV_RENDER_TEST !== "1") {
    const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url), "-t", "Nav renders Dashboard and Sign out"], {
      env: { ...process.env, OPTIMISTIC_NAV_RENDER_TEST: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, errors: code ? stdout + stderr : "" }).toEqual({ code: 0, errors: "" });
    return;
  }

  let authState = { ready: false, authenticated: true };
  mock.module("next/navigation", () => ({ usePathname: () => "/seasons" }));
  mock.module("@/hooks/use-auth", () => ({
    AUTH_GENERATION_KEY: "influence_auth_generation",
    useAuth: () => ({
      ...authState,
      openSignIn() {},
      logout() {},
    }),
  }));
  mock.module("@/hooks/use-permissions", () => ({
    usePermissions: () => ({
      isAdmin: false,
      roles: [],
      loading: !authState.ready,
      hasPermission: () => false,
    }),
  }));
  mock.module("@/components/farcaster-miniapp-provider", () => ({
    useMiniApp: () => ({
      suppressWebsiteAuthChrome: false,
      isMiniApp: false,
      contextUser: null,
    }),
  }));

  const { Nav } = await import("../components/nav");
  const optimisticHtml = renderToStaticMarkup(<Nav />);
  expect(optimisticHtml).toContain('href="/dashboard"');
  expect(optimisticHtml).toContain("Sign out");
  expect(optimisticHtml).not.toContain("Sign in");
  expect(optimisticHtml).not.toContain("Checking session");

  authState = { ready: true, authenticated: false };
  const signedOutHtml = renderToStaticMarkup(<Nav />);
  expect(signedOutHtml).toContain("Sign in");
  expect(signedOutHtml).not.toContain("Sign out");
  expect(signedOutHtml).not.toContain('href="/dashboard"');
});
