import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { subscribeSessionReady } from "../hooks/use-session-ready";
import { AUTH_GENERATION_KEY } from "../lib/api/session";
import { observeCharacterReferenceJob } from "../app/dashboard/agents/character-reference-stream";
import {
  ApiError,
  PRESENTED_LEGAL_ACCEPTANCE,
  acceptCurrentLegalTerms,
  anonymousApiFetch,
  apiFetch,
  deleteAgent,
  fillGame,
  getAgent,
  getAnonymousCharacterUsage,
  getAuthToken,
  providerAuthFetch,
  setApiBase,
  setAuthRefreshHint,
  singleFlightRefreshSession,
  storeAuthToken,
  warmAnonymousHumanVerification,
  warmSignupHumanVerification,
} from "../lib/api";
import { getProfile } from "../lib/api/profiles";
import { emitAuthSessionEvent, subscribeAuthSessionEvents } from "../lib/auth-session-events";
import { getHouseWakeSnapshot, resetHouseWakeForTests } from "../lib/house-wake";

const globalKeys = ["window", "document", "CustomEvent", "localStorage", "fetch"] as const;
const originals = new Map(globalKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
let browser: Window;

function intercept(request: (url: string, init: RequestInit) => Promise<Response>) {
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: (url: RequestInfo | URL, init: RequestInit) => request(String(url), init),
  });
}

beforeEach(() => {
  browser = new Window({ url: "https://thehouse.game/" });
  for (const key of ["window", "document", "CustomEvent", "localStorage"] as const) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? browser : browser[key],
    });
  }
  setApiBase("");
  intercept(async () => {
    throw new Error("Unexpected fetch");
  });
});

afterEach(() => {
  setApiBase("");
  resetHouseWakeForTests();
  browser.close();
  for (const key of globalKeys) {
    const original = originals.get(key);
    if (original) Object.defineProperty(globalThis, key, original);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function wakeResponse(retryable = true, delay = "0") {
  return Response.json(
    { code: "database_waking", retryable, error: "Waking" },
    {
      status: 503,
      headers: { "Retry-After": delay },
    },
  );
}

function sessionToken(user: string, revision: number): string {
  const claims = { sub: user, exp: Math.floor(Date.now() / 1000) + 3600, revision };
  return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

describe("session-bound reads", () => {
  test("coalesces an initial read and a ready burst and permits later refreshes", async () => {
    storeAuthToken(sessionToken("alice", 1));
    const reads: Array<() => boolean> = [];
    const unsubscribe = subscribeSessionReady((current) => reads.push(current), { initial: true, ownerId: "alice" });
    emitAuthSessionEvent("auth:session-ready");
    emitAuthSessionEvent("auth:session-ready");
    await Promise.resolve();
    expect(reads).toHaveLength(1);
    storeAuthToken(sessionToken("alice", 2));
    expect(reads[0]()).toBe(true);
    emitAuthSessionEvent("auth:session-ready");
    expect(reads[0]()).toBe(false);
    await Promise.resolve();
    expect(reads).toHaveLength(2);
    expect(reads[1]()).toBe(true);
    unsubscribe();
    expect(reads[1]()).toBe(false);
  });

  test("drops queued reads on generation changes, account replacement, logout, expiry and cleanup", async () => {
    let reads = 0;
    storeAuthToken(sessionToken("alice", 1));
    const unsubscribe = subscribeSessionReady(() => { reads++; }, { ownerId: "alice" });
    emitAuthSessionEvent("auth:session-ready");
    localStorage.setItem(AUTH_GENERATION_KEY, "replacement");
    await Promise.resolve();
    emitAuthSessionEvent("auth:session-ready");
    storeAuthToken(sessionToken("bob", 1));
    await Promise.resolve();
    emitAuthSessionEvent("auth:session-ready");
    await Promise.resolve();
    storeAuthToken(sessionToken("alice", 2));
    for (const event of ["auth:logout-started", "auth:session-cleared", "auth:expired"] as const) {
      emitAuthSessionEvent("auth:session-ready");
      emitAuthSessionEvent(event);
      await Promise.resolve();
    }
    emitAuthSessionEvent("auth:session-ready");
    unsubscribe();
    await Promise.resolve();
    expect(reads).toBe(0);
  });
});

describe("character reference streams", () => {
  const path = "/api/agent-profiles/visual-references/draft%2Fone/events";
  const original = sessionToken("alice", 1);
  const rotated = sessionToken("alice", 2);

  function observe(signal?: AbortSignal) {
    return observeCharacterReferenceJob({
      requestId: "draft/one",
      isCurrent: () => true,
      deadlineMs: Date.now() + 10_000,
      onSnapshot: () => {},
      signal,
    });
  }

  beforeEach(() => {
    storeAuthToken(original);
    setAuthRefreshHint();
  });

  test("a database wake and 401 preserve SSE headers and refresh the same actor exactly once", async () => {
    const bearers: Array<string | null> = [];
    const refreshes: unknown[] = [];
    let notified = 0;
    browser.addEventListener("auth:session-refreshed", () => notified++);
    intercept(async (url, init) => {
      if (url === "/api/auth/refresh") {
        refreshes.push(JSON.parse(String(init.body)));
        return Response.json({ token: rotated, user: { id: "alice" } });
      }
      expect(url).toBe(path);
      const headers = new Headers(init.headers);
      expect(init.credentials).toBe("include");
      expect(headers.get("Accept")).toBe("text/event-stream");
      expect(headers.get("Content-Type")).toBeNull();
      bearers.push(headers.get("Authorization"));
      if (bearers.length === 1) return wakeResponse();
      if (bearers.length === 2) return new Response("Expired", { status: 401 });
      return new Response('event: status\ndata: {"status":"ready","stage":"review"}\n\n', {
        headers: { "Content-Type": "text/event-stream" },
      });
    });

    expect(await observe()).toMatchObject({ status: "ready", stage: "review" });
    expect(bearers).toEqual([`Bearer ${original}`, `Bearer ${original}`, `Bearer ${rotated}`]);
    expect(refreshes).toEqual([{ expectedUserId: "alice" }]);
    expect(notified).toBe(1);
    expect(getAuthToken()).toBe(rotated);
    expect(getHouseWakeSnapshot().phase).toBe("idle");
  });

  test("switching users stops both unauthorized retries and polling fallback", async () => {
    const replacement = sessionToken("bob", 1);
    for (const status of [401, 404]) {
      storeAuthToken(original);
      const requests: string[] = [];
      intercept(async url => {
        requests.push(url);
        storeAuthToken(replacement);
        return new Response("Unavailable", { status });
      });
      expect(await observe()).toBeNull();
      expect(requests).toEqual([path]);
      expect(getAuthToken()).toBe(replacement);
    }
  });

  test("a stream that opens after an account switch closes before reading private frames", async () => {
    let closed = false;
    intercept(async () => {
      storeAuthToken(sessionToken("bob", 1));
      return new Response(new ReadableStream({ cancel() { closed = true; } }), {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    expect(await observe()).toBeNull();
    expect(closed).toBe(true);
  });

  test("a cancelled subscriber stops waiting without aborting another caller's refresh", async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<Response>();
    const requests: string[] = [];
    intercept(async url => {
      requests.push(url);
      if (url === "/api/auth/refresh") {
        started.resolve();
        return delayed.promise;
      }
      return new Response("Expired", { status: 401 });
    });
    const stream = observe(controller.signal);
    await started.promise;
    const shared = singleFlightRefreshSession();
    controller.abort();
    expect(await stream).toBeNull();
    delayed.resolve(Response.json({ token: rotated, user: { id: "alice" } }));
    expect(await shared).toMatchObject({ token: rotated });
    expect(getAuthToken()).toBe(rotated);
    expect(requests).toEqual([path, "/api/auth/refresh"]);
  });

  test("a second 401 reports expiration once and never starts polling", async () => {
    let expired = 0;
    const requests: string[] = [];
    browser.addEventListener("auth:expired", () => expired++);
    intercept(async url => {
      requests.push(url);
      return url === "/api/auth/refresh"
        ? Response.json({ token: rotated, user: { id: "alice" } })
        : new Response("Unauthorized", { status: 401 });
    });
    await expect(observe()).rejects.toMatchObject({ status: 401 });
    expect(expired).toBe(1);
    expect(requests).toEqual([path, "/api/auth/refresh", path]);
  });
});

describe("browser API transport", () => {
  test("domain clients and the public module share one configured base and session", async () => {
    setApiBase("https://api.example/");
    storeAuthToken("current");
    intercept(async (url, init) => {
      expect(url).toBe("https://api.example/api/profile");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer current");
      return Response.json({ id: "current-player" });
    });
    expect((await getProfile()).id).toBe("current-player");
  });

  test("profile paths encode each raw identifier once for reads and writes", async () => {
    const paths: string[] = [];
    intercept(async (url, init) => {
      paths.push(`${init.method ?? "GET"} ${url}`);
      return Response.json({});
    });
    await getAgent("agent/a?#");
    await deleteAgent("agent/a?#");
    expect(paths).toEqual([
      "GET /api/agent-profiles/agent%2Fa%3F%23",
      "DELETE /api/agent-profiles/agent%2Fa%3F%23",
    ]);
  });

  test("legal acceptance posts the presented terms, stores the new token, and notifies once", async () => {
    storeAuthToken("pending");
    const accepted = {
      termsVersion: PRESENTED_LEGAL_ACCEPTANCE.termsVersion,
      privacyVersion: PRESENTED_LEGAL_ACCEPTANCE.privacyVersion,
      accepted: true,
      acceptedAt: "2026-12-15T12:00:00Z",
    };
    const ready: Array<string | null> = [];
    const unsubscribe = subscribeAuthSessionEvents({
      "auth:session-ready": () => ready.push(getAuthToken()),
    });
    intercept(async (url, init) => {
      expect(url).toBe("/api/auth/legal-acceptance");
      expect(init.method).toBe("POST");
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer pending");
      expect(JSON.parse(String(init.body))).toEqual(PRESENTED_LEGAL_ACCEPTANCE);
      return Response.json({ token: "accepted", user: { legal: accepted } });
    });
    expect(await acceptCurrentLegalTerms()).toEqual(accepted);
    unsubscribe();
    emitAuthSessionEvent("auth:session-ready");
    expect(ready).toEqual(["accepted"]);
  });

  test("a late fill failure cannot sign out the replacement account", async () => {
    storeAuthToken("old-token");
    localStorage.setItem("influence_auth_generation", "old");
    let expired = 0;
    browser.addEventListener("auth:expired", () => expired++);
    let respond!: (response: Response) => void;
    intercept(
      () =>
        new Promise(resolve => {
          respond = resolve;
        }),
    );

    const request = fillGame("example");
    storeAuthToken("new-token");
    localStorage.setItem("influence_auth_generation", "new");
    respond(new Response("No longer authorized", { status: 401 }));

    await expect(request).rejects.toMatchObject({ status: 401 });
    expect(expired).toBe(0);
    expect(getAuthToken()).toBe("new-token");
  });

  test("401 recovery may borrow a rotated bearer for the original account only", async () => {
    const initial = sessionToken("alice", 1);
    const rotated = sessionToken("alice", 2);
    const other = sessionToken("bob", 1);
    setAuthRefreshHint();
    for (const replacement of [rotated, other]) {
      storeAuthToken(initial);
      const calls: Array<string | null> = [];
      intercept(async (url, init) => {
        expect(url).toBe("/api/profile");
        calls.push(new Headers(init.headers).get("Authorization"));
        if (calls.length > 1) return Response.json({ saved: true });
        storeAuthToken(replacement);
        return new Response("Expired", { status: 401 });
      });
      const result = apiFetch("/api/profile", { method: "PATCH" });
      if (replacement === rotated) {
        await expect(result).resolves.toEqual({ saved: true });
        expect(calls).toEqual([`Bearer ${initial}`, `Bearer ${rotated}`]);
      } else {
        await expect(result).rejects.toMatchObject({ status: 401 });
        expect(calls).toEqual([`Bearer ${initial}`]);
      }
    }
  });

  test("a pending wake retry stops when the session generation changes", async () => {
    storeAuthToken("old");
    let calls = 0;
    intercept(async () => {
      calls++;
      localStorage.setItem("influence_auth_generation", "new");
      return wakeResponse();
    });
    await expect(apiFetch("/api/profile", { method: "PATCH" })).rejects.toThrow();
    expect(calls).toBe(1);
    expect(getHouseWakeSnapshot().phase).toBe("idle");
  });

  test("a 401 with no known subject cannot replay a write under the refresh cookie's account", async () => {
    setAuthRefreshHint();
    const attempts: string[] = [];
    intercept(async url => {
      attempts.push(url);
      if (url === "/api/auth/refresh") {
        return Response.json({ token: sessionToken("bob", 1), user: { id: "bob" } });
      }
      return new Response("Invalid session", { status: 401 });
    });
    for (const bearer of [null, "a.malformed.signature", "unidentified"]) {
      if (bearer) storeAuthToken(bearer);
      await expect(apiFetch("/api/profile", { method: "PATCH" })).rejects.toMatchObject({ status: 401 });
      expect(getAuthToken()).toBe(bearer);
    }
    expect(attempts).toEqual(["/api/profile", "/api/profile", "/api/profile"]);
  });

  test("a custom decoder error on HTTP 200 does not trigger transport expiry", async () => {
    storeAuthToken("valid");
    let expired = 0;
    browser.addEventListener("auth:expired", () => expired++);
    intercept(async () => Response.json({ ok: true }));
    await expect(
      apiFetch("/custom", undefined, async () => {
        throw new ApiError(401, "Decoder error");
      }),
    ).rejects.toThrow("Decoder error");
    expect(expired).toBe(0);
  });

  test("a new session never joins an older account's pending refresh", async () => {
    storeAuthToken("old-token");
    localStorage.setItem("influence_auth_generation", "old");
    let respond!: (response: Response) => void;
    const requests: string[] = [];
    intercept(async (_url, init) => {
      const { expectedUserId } = JSON.parse(String(init.body));
      requests.push(expectedUserId);
      if (expectedUserId === "old")
        return new Promise(resolve => {
          respond = resolve;
        });
      return Response.json({ token: "fresh-token", user: { id: "new" } });
    });
    const old = singleFlightRefreshSession({ expectedUserId: "old" });
    storeAuthToken("new-token");
    localStorage.setItem("influence_auth_generation", "new");
    const current = singleFlightRefreshSession({ expectedUserId: "new" });
    respond(new Response("Expired", { status: 401 }));
    expect(await old).toBeNull();
    expect(await current).toMatchObject({ token: "fresh-token" });
    expect(requests).toEqual(["old", "new"]);
    expect(getAuthToken()).toBe("fresh-token");
  });

  test("coalesced transient refresh failures have one rejection and release the next attempt", async () => {
    storeAuthToken("current");
    let attempts = 0;
    intercept(async () => {
      attempts++;
      if (attempts === 1) throw new Error("Offline");
      return Response.json({ token: "fresh", user: { id: "user" } });
    });

    const first = singleFlightRefreshSession();
    expect(singleFlightRefreshSession()).toBe(first);
    await expect(first).rejects.toThrow("Offline");
    expect(getAuthToken()).toBe("current");
    expect(await singleFlightRefreshSession()).toMatchObject({ token: "fresh" });
    expect(attempts).toBe(2);
  });

  test("incomplete or inconsistent refresh data never replaces the stored session", async () => {
    const initial = sessionToken("alice", 1);
    storeAuthToken(initial);
    for (const response of [
      { user: { id: "alice" } },
      { token: "fresh" },
      { token: "a.malformed.signature", user: { id: "alice" } },
      { token: sessionToken("bob", 1), user: { id: "alice" } },
    ]) {
      intercept(async () => Response.json(response));
      await expect(singleFlightRefreshSession()).rejects.toThrow("Invalid session refresh response");
      expect(getAuthToken()).toBe(initial);
    }
  });

  test("only the configured origin receives credentialed requests", async () => {
    storeAuthToken("house-token");
    const seen: string[] = [];
    intercept(async (url, init) => {
      seen.push(url);
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer house-token");
      return Response.json({ ok: true });
    });

    await expect(apiFetch("//elsewhere.example/api")).rejects.toThrow("origin");
    await expect(providerAuthFetch("https://elsewhere.example/login", { method: "POST" })).rejects.toThrow(
      "origin",
    );
    setApiBase("https://api.example/");
    await apiFetch("/api/me");
    await apiFetch("https://api.example/api/media");
    expect(seen).toEqual(["https://api.example/api/me", "https://api.example/api/media"]);
  });

  test("public reads ignore credentials and provider exchanges never inherit a House bearer", async () => {
    storeAuthToken("house-token");
    setAuthRefreshHint();
    const seen: string[] = [];
    intercept(async (url, init) => {
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBeNull();
      expect(headers.get("x-request-tag")).toBe("read");
      if (url === "/public") expect(init.credentials).toBe("omit");
      seen.push(url);
      return Response.json({ ok: true });
    });
    await anonymousApiFetch("/public", {
      headers: new Headers({ authorization: "Bearer caller-token", "x-request-tag": "read" }),
      credentials: "include",
    });
    await providerAuthFetch("/provider", { headers: [["x-request-tag", "read"]] });
    expect(seen).toEqual(["/public", "/provider"]);
  });

  test("a wake error never replays a fill or one-use human verification", async () => {
    const seen: string[] = [];
    intercept(async (url, init) => {
      seen.push(url);
      expect(init.method).toBe("POST");
      return wakeResponse();
    });

    await expect(fillGame("a/b")).rejects.toBeInstanceOf(ApiError);
    await expect(warmSignupHumanVerification("signup")).rejects.toBeInstanceOf(ApiError);
    await expect(warmAnonymousHumanVerification("agent")).rejects.toBeInstanceOf(ApiError);
    expect(seen).toEqual([
      "/api/games/a%2Fb/fill",
      "/api/auth/signup-warm",
      "/api/agent-profiles/anonymous/warm",
    ]);
    expect(getHouseWakeSnapshot().phase).toBe("idle");
  });

  test("only an explicit wake on the Studio source read permits that POST to replay", async () => {
    const seen: string[] = [];
    const source = "/api/admin/production/games/one/source";
    intercept(async url => {
      seen.push(url);
      if (url === source && seen.length === 1) return wakeResponse();
      if (url === source) return Response.json({ snapshot: "fixed" });
      if (url.endsWith("/render")) return wakeResponse();
      return Response.json({ status: "database_waking", error: "Proxy unavailable" }, { status: 503 });
    });
    const result = await apiFetch(source, { method: "POST" });
    expect(result).toEqual({ snapshot: "fixed" });
    await expect(apiFetch(`${source}/render`, { method: "POST" })).rejects.toMatchObject({ status: 503 });
    await expect(apiFetch("/unavailable")).rejects.toThrow("Request failed (HTTP 503).");
    expect(seen).toEqual([source, source, `${source}/render`, "/unavailable"]);
  });

  test("wake retries honor the cap, explicit refusal, abort, and one-shot streams", async () => {
    const attempts = new Map<string, number>();
    const controller = new AbortController();
    intercept(async url => {
      attempts.set(url, 1 + (attempts.get(url) ?? 0));
      if (url === "/abort") controller.abort();
      return wakeResponse(url !== "/refused");
    });
    await expect(apiFetch("/read")).rejects.toMatchObject({ code: "database_waking" });
    await expect(apiFetch("/refused")).rejects.toMatchObject({ retryable: false });
    await expect(apiFetch("/abort", { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    await expect(
      apiFetch("/stream", {
        method: "POST",
        body: new ReadableStream(),
        retryOnDatabaseWaking: true,
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(Object.fromEntries(attempts)).toEqual({ "/read": 3, "/refused": 1, "/abort": 1, "/stream": 1 });
    expect(getHouseWakeSnapshot().phase).toBe("idle");
  });

  test("only generation writes allocate a session idempotency key", async () => {
    const ids: Array<string | null> = [];
    intercept(async (_url, init) => {
      ids.push(new Headers(init.headers).get("Idempotency-Key"));
      return Response.json({ used: false });
    });
    await getAnonymousCharacterUsage();
    await apiFetch("/api/agent-profiles/anonymous", { method: "POST", body: "{}" });
    expect(ids[0]).toBeNull();
    expect(ids[1]).toBeTruthy();
    expect(browser.sessionStorage.length).toBe(0);
  });

  test("ambiguous generation failures retain the same key until an explicit rejection", async () => {
    const ids: Array<string | null> = [];
    const generate = () => apiFetch("/api/agent-profiles/generate", { method: "POST", body: "{}" });
    intercept(async (_url, init) => {
      ids.push(new Headers(init.headers).get("Idempotency-Key"));
      if (ids.length === 1) throw new Error("Response lost");
      if (ids.length === 2) return Response.json({ status: "generation_failed" }, { status: 503 });
      if (ids.length === 3) return Response.json({ code: "generation_failed" }, { status: 429 });
      return Response.json({ saved: true });
    });
    await expect(generate()).rejects.toThrow("Response lost");
    await expect(generate()).rejects.toMatchObject({ status: 503 });
    await expect(generate()).rejects.toMatchObject({ status: 429 });
    await expect(generate()).resolves.toEqual({ saved: true });
    expect(ids[0]).toBeTruthy();
    expect(ids.slice(0, 3)).toEqual([ids[0], ids[0], ids[0]]);
    expect(ids[3]).toBeTruthy();
    expect(ids[3]).not.toBe(ids[0]);
    expect(browser.sessionStorage.length).toBe(0);
  });

  test("a lost generation response keeps the key across a token rotation but never across users", async () => {
    const ids: Array<string | null> = [];
    const generate = () => apiFetch("/api/agent-profiles/generate", { method: "POST", body: "{}" });
    intercept(async (_url, init) => {
      ids.push(new Headers(init.headers).get("Idempotency-Key"));
      if (ids.length === 1) throw new Error("Response lost");
      return Response.json({ saved: true });
    });
    storeAuthToken(sessionToken("alice", 1));
    await expect(generate()).rejects.toThrow("Response lost");
    storeAuthToken(sessionToken("bob", 1));
    await generate();
    storeAuthToken("account:alice");
    await generate();
    storeAuthToken(sessionToken("alice", 2));
    await generate();
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).not.toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(ids[3]).toBe(ids[0]);
    expect(browser.sessionStorage.length).toBe(0);
  });

  test("a late generation response never releases a newer request ID for the same input", async () => {
    const ids: Array<string | null> = [];
    const generate = () => apiFetch("/api/agent-profiles/generate", { method: "POST", body: "{}" });
    const started = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<Response>();
    intercept(async (_url, init) => {
      ids.push(new Headers(init.headers).get("Idempotency-Key"));
      if (ids.length === 1) {
        started.resolve();
        return delayed.promise;
      }
      if (ids.length === 3) throw new Error("Response lost");
      return Response.json({ saved: true });
    });
    const first = generate();
    await started.promise;
    await generate();
    await expect(generate()).rejects.toThrow("Response lost");
    delayed.resolve(Response.json({ saved: true }));
    await first;
    await generate();
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(ids[3]).toBe(ids[2]);
    expect(browser.sessionStorage.length).toBe(0);
  });
});
