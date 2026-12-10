import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DrizzleQueryError } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { FAILURE_HEADER, REQUEST_ID_HEADER } from "@influence/engine/operational-errors";
import {
  isServerlessDatabaseWakeEnabled,
  isTransientDatabaseWakeError,
} from "../db/index.js";
import {
  DATABASE_STATE_HEADER,
  DATABASE_WAKING_ERROR_CODE,
  createDatabaseWakeController,
  databaseWakingResponse,
  type DatabaseWakeTelemetryEvent,
} from "../middleware/database-wake.js";
import { requestDiagnostics } from "../middleware/request-diagnostics.js";

function createTestApp(options: {
  db: { execute: (query: unknown) => Promise<unknown> };
  enabled?: boolean;
  maxWaitMs?: number;
  staleAfterMs?: number;
  now?: () => number;
  onWakeEvent?: (event: DatabaseWakeTelemetryEvent) => void;
  routeHandler?: () => Promise<Response> | Response;
}) {
  const app = new Hono();
  const wake = createDatabaseWakeController(options.db as never, {
    enabled: options.enabled ?? true,
    maxWaitMs: options.maxWaitMs ?? 5_000,
    staleAfterMs: options.staleAfterMs ?? 50_000,
    initialDelayMs: 1,
    maxDelayMs: 5,
    sleep: async () => {},
    now: options.now,
    onWakeEvent: options.onWakeEvent ?? (() => {}),
  });

  app.use("*", requestDiagnostics);
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    if (isTransientDatabaseWakeError(error)) {
      wake.invalidate();
      return databaseWakingResponse(c, error);
    }
    return c.json({ error: "The House API could not complete the request." }, 500);
  });
  app.use("*", wake.middleware);

  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/api/health", (c) => c.json({ status: "ok" }));
  app.get("/api/config", (c) => c.json({}));
  app.get("/api/wake-status", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ status: "ok", ...wake.status() });
  });
  app.get("/", (c) => c.json({ name: "Influence Game API" }));
  app.post("/api/internal/lambda-sqs-events", (c) => c.json({ ok: true }));
  app.post("/api/ws-ticket", (c) => c.json({ error: "ws_auth" }, 401));
  app.get("/api/uploads/local", (c) => c.body("png"));
  app.get("/.well-known/oauth-protected-resource", (c) => c.json({ resource: "house" }));
  app.get("/.well-known/oauth-protected-resource/mcp", (c) => c.json({ resource: "house-mcp" }));
  app.get("/.well-known/oauth-authorization-server", (c) => c.json({ issuer: "house" }));
  app.options("/api/seasons", () => new Response(null, { status: 204 }));
  app.get("/api/seasons", (c) => c.json({ schemaVersion: 1, seasons: [{ id: "s1", slug: "season-1" }] }));
  app.get("/api/seasons/:slug", async (c) => {
    if (c.req.query("miss") === "1") {
      await wake.ensureReady();
    }
    return c.json({ slug: c.req.param("slug") });
  });
  app.get("/api/seasons/:slug/games", (c) => c.json({ games: [] }));
  app.get("/api/championships/:slug", (c) => c.json({ slug: c.req.param("slug") }));
  app.get("/api/games/recently-finished", (c) => c.json([]));
  app.get("/api/public-games/page", (c) => c.json({ items: [] }));
  app.get("/api/leaderboard", (c) => c.json({ players: [] }));
  app.get("/api/free-queue/leaderboard", (c) => c.json({ players: [] }));
  app.get("/api/award-definitions", (c) => c.json({ awards: [] }));
  app.get("/api/awards/agents/:id", (c) => c.json({ awards: [] }));
  app.get("/api/awards/accounts/:id", (c) => c.json({ awards: [] }));
  app.get("/api/free-queue", (c) => c.json({ count: 0 }));
  app.get("/api/share-links/:code", (c) => c.json({ code: c.req.param("code") }));
  app.get("/api/agent-profiles/images/:hash", (c) => c.body("webp"));
  app.get("/api/agent-profiles/voice-samples/:ver/:voice", (c) => c.body("mp3"));
  app.get("/api/games/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/games/:id/assets", (c) => c.json({ assets: [], nextCursor: null }));
  app.get("/api/games/:id/results", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/episode", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/cuts", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/alliances", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/retrospective", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/visual", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/visual/artifacts/:artifact", (c) => c.body("png"));
  app.get("/api/games/:id/transcript", (c) => c.json([]));
  app.get("/api/games/:id/presentation", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/replay-watch-frames", (c) => c.json([]));
  app.get("/api/games/:id/watch-intelligence", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/postgame/highlights", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/postgame/media", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/audio/:version?", (c) => c.json(null));
  app.get("/api/werewolf/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/werewolf/:id/lobby", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/werewolf/:id/watch", (c) => c.json({ moments: [] }));
  app.get("/api/werewolf/:id/watch-position", (c) => c.json({ cursor: 1 }));
  app.get("/api/werewolf/:id/thinking", (c) => c.json({ entries: [] }));
  app.get("/api/werewolf/:id/decisions", (c) => c.json({ entries: [] }));
  app.get("/api/werewolf/:id/media/:asset", (c) => c.body("png"));
  app.get("/api/werewolf/:id/characters/:player", (c) => c.body("png"));
  app.get("/api/auth/me", (c) => c.json({ id: "user-1" }));
  app.post("/api/auth/refresh", (c) => c.json({ ok: true }));
  app.get("/api/admin/users", (c) => c.json({ users: [] }));
  app.get("/api/player/games", (c) => c.json({ games: [] }));
  app.get("/api/provider-models", (c) => c.json({ models: [] }));
  app.post("/mcp", (c) => c.json({ ok: true }));
  app.get("/api/public/snapshots/seasons/bundle", (c) => c.json({ source: "snapshot" }));
  app.get("/api/public/snapshots/agents/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/public/snapshots/players/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/public/agents/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/public/agents/:id/card", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/public/agents/:id/art", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/players/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/players/:id/history", async (c) => {
    if (options.routeHandler) return options.routeHandler();
    return c.json({ id: c.req.param("id"), items: [] });
  });
  app.get("/api/game-entries/:slug", (c) => c.json({ slug: c.req.param("slug") }));
  app.get("/api/game-entries/:slug/card", (c) => c.json({ slug: c.req.param("slug") }));
  app.get("/api/game-entries/:slug/card/portrait/:player", (c) => c.body("png"));

  return { app, wake };
}

describe("serverless Aurora database wake middleware", () => {
  test("classifies Aurora pause, idle-session timeout, and reset errors as transient while rejecting permanent SQL errors", () => {
    for (const code of ["57P01", "57P03", "57P05", "53300", "08000", "08004", "08006", "CONNECT_TIMEOUT", "CONNECTION_CLOSED", "CONNECTION_ENDED", "ECONNRESET", "EPIPE"]) {
      const wrapped = new DrizzleQueryError("SELECT 1", [], Object.assign(new Error(`pg ${code}`), { code }));
      expect(isTransientDatabaseWakeError(wrapped)).toBe(true);
    }

    expect(
      isTransientDatabaseWakeError(
        new DrizzleQueryError("SELECT 1", [], new Error("terminating connection due to idle-session timeout")),
      ),
    ).toBe(true);
    expect(
      isTransientDatabaseWakeError(
        new DrizzleQueryError("SELECT 1", [], new Error("terminating connection due to administrator command")),
      ),
    ).toBe(true);

    expect(
      isTransientDatabaseWakeError(
        new DrizzleQueryError("SELECT 1", [], Object.assign(new Error("password auth failed"), { code: "28P01" })),
      ),
    ).toBe(false);
    expect(
      isTransientDatabaseWakeError(
        new DrizzleQueryError("SELECT 1", [], Object.assign(new Error("relation missing"), { code: "42P01" })),
      ),
    ).toBe(false);
  });

  test("enables database wake detection on AWS Lambda or explicit DB_WAKE_ON_DEMAND only", () => {
    expect(isServerlessDatabaseWakeEnabled({})).toBe(false);
    expect(isServerlessDatabaseWakeEnabled({ HOUSE_RUNTIME_PLATFORM: "aws-lambda" })).toBe(true);
    expect(isServerlessDatabaseWakeEnabled({ AWS_LAMBDA_FUNCTION_NAME: "house-api-gateway-prod" })).toBe(true);
    expect(isServerlessDatabaseWakeEnabled({ DB_WAKE_ON_DEMAND: "true" })).toBe(true);
    expect(isServerlessDatabaseWakeEnabled({ DB_WAKE_ON_DEMAND: "1" })).toBe(true);
    expect(isServerlessDatabaseWakeEnabled({ DB_WAKE_ON_DEMAND: "false" })).toBe(false);
  });

  test("wakes paused Aurora on cold HTTP request, coalesces concurrent callers, and returns 200 instead of 500", async () => {
    let probes = 0;
    const { app } = createTestApp({
      db: {
        async execute() {
          probes += 1;
          if (probes === 1) {
            throw Object.assign(new Error("write CONNECT_TIMEOUT"), { code: "CONNECT_TIMEOUT" });
          }
          if (probes === 2) {
            throw new DrizzleQueryError(
              "SELECT 1",
              [],
              Object.assign(new Error("the database system is starting up"), { code: "57P03" }),
            );
          }
          return [{ "?column?": 1 }];
        },
      },
    });

    const [historyRes, meRes] = await Promise.all([
      app.request("http://localhost/api/players/p1/history?cursor=c1"),
      app.request("http://localhost/api/auth/me", {
        headers: { Authorization: "Bearer test-token" },
      }),
    ]);

    expect(historyRes.status).toBe(200);
    expect(meRes.status).toBe(200);
    expect(historyRes.headers.get(DATABASE_STATE_HEADER)).toBe("woken");
    expect(meRes.headers.get(DATABASE_STATE_HEADER)).toBe("woken");
    expect(await historyRes.json()).toEqual({ id: "p1", items: [] });
    expect(probes).toBe(3);

    // Warm follow-up within staleAfterMs executes with zero extra readiness probes.
    const warmRes = await app.request("http://localhost/api/players/p1/history?cursor=c1");
    expect(warmRes.status).toBe(200);
    expect(warmRes.headers.get(DATABASE_STATE_HEADER)).toBe("warm");
    expect(probes).toBe(3);
  });

  test("re-validates connectivity once staleAfterMs elapses and keeps zero-DB, 404, and unauthenticated credential-only endpoints probe-free", async () => {
    let currentTime = 1_000;
    let probes = 0;
    const { app } = createTestApp({
      now: () => currentTime,
      staleAfterMs: 50_000,
      db: {
        async execute() {
          probes += 1;
          return [{ "?column?": 1 }];
        },
      },
    });

    // Zero-DB static/stateless endpoints, 404 probes, and unauthenticated credential-gated routes must never wake Aurora.
    for (const req of [
      new Request("http://localhost/health"),
      new Request("http://localhost/api/health"),
      new Request("http://localhost/api/config"),
      new Request("http://localhost/api/wake-status"),
      new Request("http://localhost/"),
      new Request("http://localhost/api/internal/lambda-sqs-events", { method: "POST" }),
      new Request("http://localhost/api/ws-ticket", { method: "POST" }),
      new Request("http://localhost/api/uploads/local?key=sample.png"),
      new Request("http://localhost/.well-known/oauth-protected-resource"),
      new Request("http://localhost/.well-known/oauth-protected-resource/mcp"),
      new Request("http://localhost/.well-known/oauth-authorization-server"),
      new Request("http://localhost/api/seasons", { method: "OPTIONS" }),
      // Unmatched 404 scanner probes
      new Request("http://localhost/wp-login.php"),
      new Request("http://localhost/api/does-not-exist"),
      new Request("http://localhost/xmlrpc.php", { method: "POST" }),
      // Unauthenticated credential-required endpoints (no Bearer token & no refresh cookie)
      new Request("http://localhost/api/auth/me"),
      new Request("http://localhost/api/auth/refresh", { method: "POST" }),
      new Request("http://localhost/api/admin/users"),
      new Request("http://localhost/api/player/games"),
      new Request("http://localhost/api/provider-models"),
      new Request("http://localhost/mcp", { method: "POST" }),
    ]) {
      await app.request(req);
    }
    expect(probes).toBe(0);
    expect(await (await app.request("http://localhost/api/wake-status")).json()).toEqual({
      status: "ok",
      enabled: true,
      db: "cold",
    });
    expect(probes).toBe(0);

    // First DB-backed request probes once.
    expect((await app.request("http://localhost/api/players/p1/history?cursor=c1")).status).toBe(200);
    expect(probes).toBe(1);
    expect(await (await app.request("http://localhost/api/wake-status")).json()).toEqual({
      status: "ok",
      enabled: true,
      db: "warm",
    });

    // Request before staleAfterMs reuses warm readiness.
    currentTime += 40_000;
    expect((await app.request("http://localhost/api/players/p1/history?cursor=c1")).status).toBe(200);
    expect(probes).toBe(1);

    // Request after staleAfterMs re-validates.
    currentTime += 60_000;
    expect((await app.request("http://localhost/api/players/p1/history?cursor=c1")).status).toBe(200);
    expect(probes).toBe(2);

    // Refresh cookie on /api/auth/refresh DOES wake proactively after staleAfterMs.
    currentTime += 60_000;
    expect(
      (
        await app.request("http://localhost/api/auth/refresh", {
          method: "POST",
          headers: { Cookie: "house_web_refresh=opaque-cookie" },
        })
      ).status,
    ).toBe(200);
    expect(probes).toBe(3);
  });

  test("returns structured 503 database_waking (never 500) when wake budget is exhausted", async () => {
    const events: DatabaseWakeTelemetryEvent[] = [];
    const { app } = createTestApp({
      maxWaitMs: 10,
      onWakeEvent: (event) => events.push(event),
      db: {
        async execute() {
          throw Object.assign(new Error("write CONNECT_TIMEOUT"), { code: "CONNECT_TIMEOUT" });
        },
      },
    });

    const res = await app.request("http://localhost/api/players/p1/history?cursor=c1");
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("3");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get(DATABASE_STATE_HEADER)).toBe("waking");
    expect(res.headers.get(FAILURE_HEADER)).toBe("app_unavailable");
    expect(res.headers.get(REQUEST_ID_HEADER)).toBeTruthy();
    expect(await res.json()).toEqual({
      error: "The House is waking up. Please try again in a moment.",
      code: DATABASE_WAKING_ERROR_CODE,
      retryable: true,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      trigger: "middleware",
      dbState: "waking_503",
      method: "GET",
      route: "/api/players/:id/history",
    });
  });

  test("translates mid-route transient DB disconnects into 503 database_waking and invalidates warm readiness", async () => {
    let probes = 0;
    let routeCalls = 0;
    const { app } = createTestApp({
      db: {
        async execute() {
          probes += 1;
          return [{ "?column?": 1 }];
        },
      },
      routeHandler: () => {
        routeCalls += 1;
        if (routeCalls === 1) {
          throw new DrizzleQueryError(
            "SELECT * FROM games",
            [],
            Object.assign(new Error("connection ended unexpectedly"), { code: "CONNECTION_ENDED" }),
          );
        }
        return Response.json({ id: "p1", items: [] });
      },
    });

    const first = await app.request("http://localhost/api/players/p1/history?cursor=c1");
    expect(first.status).toBe(503);
    expect(first.headers.get(FAILURE_HEADER)).toBe("app_unavailable");
    expect(await first.json()).toMatchObject({
      code: DATABASE_WAKING_ERROR_CODE,
      retryable: true,
    });
    expect(probes).toBe(1);

    // Invalidation forces the next request to re-verify readiness before running the route.
    const second = await app.request("http://localhost/api/players/p1/history?cursor=c1");
    expect(second.status).toBe(200);
    expect(probes).toBe(2);
  });

  test("keeps permanent database errors as HTTP 500 app_error", async () => {
    const { app } = createTestApp({
      db: {
        async execute() {
          throw new DrizzleQueryError(
            "SELECT 1",
            [],
            Object.assign(new Error("password authentication failed"), { code: "28P01" }),
          );
        },
      },
    });

    const res = await app.request("http://localhost/api/players/p1/history?cursor=c1");
    expect(res.status).toBe(500);
    expect(res.headers.get(FAILURE_HEADER)).toBe("app_error");
  });

  test("reports waking on /api/wake-status while a wake probe is in flight without probing the DB", async () => {
    let probes = 0;
    let releaseWake: (() => void) | null = null;
    const { app } = createTestApp({
      db: {
        async execute() {
          probes += 1;
          await new Promise<void>((resolve) => {
            releaseWake = resolve;
          });
          return [{ "?column?": 1 }];
        },
      },
    });

    const pending = app.request("http://localhost/api/players/p1/history?cursor=c1");
    await Promise.resolve();
    const statusDuringWake = await app.request("http://localhost/api/wake-status");
    expect(statusDuringWake.status).toBe(200);
    expect(statusDuringWake.headers.get("Cache-Control")).toBe("no-store");
    expect(await statusDuringWake.json()).toEqual({ status: "ok", enabled: true, db: "waking" });
    expect(probes).toBe(1);

    releaseWake!();
    const finished = await pending;
    expect(finished.status).toBe(200);
    expect(finished.headers.get(DATABASE_STATE_HEADER)).toBe("woken");
  });

  test("defers DB wake for all S3-backed public discovery, media, share, and completed-game endpoints while waking authenticated/deep routes", async () => {
    let probes = 0;
    const { app, wake } = createTestApp({
      db: {
        async execute() {
          probes += 1;
          return [{ "?column?": 1 }];
        },
      },
    });

    const sampleHash = "a".repeat(64);
    for (const deferredPath of [
      "/api/public/snapshots/seasons/bundle",
      "/api/public/snapshots/agents/a1",
      "/api/public/snapshots/players/p1",
      "/api/seasons",
      "/api/seasons/season-1",
      "/api/seasons/season-1/games",
      "/api/championships/champ-1",
      "/api/games/recently-finished",
      "/api/public-games/page?kind=all&status=all",
      "/api/leaderboard",
      "/api/free-queue/leaderboard",
      "/api/award-definitions",
      "/api/awards/agents/a1",
      "/api/awards/accounts/p1",
      "/api/free-queue",
      "/api/share-links/AbCd123456",
      `/api/agent-profiles/images/${sampleHash}`,
      "/api/agent-profiles/voice-samples/v1/narrator",
      "/api/game-entries/alpha",
      "/api/game-entries/alpha/card",
      "/api/game-entries/alpha/card?view=metadata",
      "/api/game-entries/alpha/card/portrait/p1",
      "/api/public/agents/a1",
      "/api/public/agents/a1/card",
      "/api/public/agents/a1/art?kind=portrait",
      "/api/players/p1",
      "/api/games/alpha",
      "/api/games/alpha/assets",
      "/api/games/alpha/results",
      "/api/games/alpha/episode",
      "/api/games/alpha/cuts",
      "/api/games/alpha/alliances",
      "/api/games/alpha/retrospective",
      "/api/games/alpha/visual",
      "/api/games/alpha/visual/artifacts/art-1",
      "/api/games/alpha/transcript",
      "/api/games/alpha/presentation",
      "/api/games/alpha/replay-watch-frames",
      "/api/games/alpha/watch-intelligence",
      "/api/games/alpha/postgame/highlights",
      "/api/games/alpha/postgame/media",
      "/api/games/alpha/audio?audience=public&thinking=off",
      "/api/games/alpha/audio/00000000-0000-0000-0000-000000000001?audience=public&thinking=off",
      "/api/werewolf/wolf-1",
      "/api/werewolf/wolf-1/lobby",
      "/api/werewolf/wolf-1/watch?audience=mystery&fromCursor=1&limit=32",
      "/api/werewolf/wolf-1/watch-position?from=mystery&to=omniscient&cursor=1&cue=c1",
      "/api/werewolf/wolf-1/thinking?audience=omniscient&cursor=1",
      "/api/werewolf/wolf-1/decisions?audience=mystery&cursor=1&actorId=p1",
      "/api/werewolf/wolf-1/media/art-1?audience=mystery&cursor=1",
      "/api/werewolf/wolf-1/characters/p1",
    ]) {
      const res = await app.request(`http://localhost${deferredPath}`);
      expect(res.status).toBe(200);
    }
    expect(probes).toBe(0);

    // Explicit on-demand wake (used on S3 cache miss) probes once and transitions to warm.
    expect(await wake.ensureReady()).toBe("woken");
    expect(probes).toBe(1);
    expect(await wake.ensureReady()).toBe("warm");
    expect(probes).toBe(1);

    // First-page player history checks S3 first (deferred); deep cursor pagination
    // and authenticated /api/free-queue wake proactively when cold.
    wake.invalidate();
    const firstPageHistoryRes = await app.request("http://localhost/api/players/p1/history");
    expect(firstPageHistoryRes.status).toBe(200);
    expect(probes).toBe(1);

    wake.invalidate();
    const historyRes = await app.request("http://localhost/api/players/p1/history?cursor=abc");
    expect(historyRes.status).toBe(200);
    expect(probes).toBe(2);

    wake.invalidate();
    const authedQueueRes = await app.request("http://localhost/api/free-queue", {
      headers: { Authorization: "Bearer test-token" },
    });
    expect(authedQueueRes.status).toBe(200);
    expect(probes).toBe(3);

    wake.invalidate();
    const authedAssetsRes = await app.request("http://localhost/api/games/alpha/assets", {
      headers: { Authorization: "Bearer test-token" },
    });
    expect(authedAssetsRes.status).toBe(200);
    expect(probes).toBe(4);
  });

  test("emits parameterized, PII-free [db-wake] telemetry for middleware wakes and deferred S3 misses", async () => {
    const events: DatabaseWakeTelemetryEvent[] = [];
    const { app, wake } = createTestApp({
      onWakeEvent: (event) => events.push(event),
      db: {
        async execute() {
          return [{ "?column?": 1 }];
        },
      },
    });

    // 1. Middleware wake logs parameterized route & query key names only (never param/query values).
    const res1 = await app.request(
      "http://localhost/api/players/secret-user-uuid-123/history?limit=10&cursor=super-secret-cursor",
      { headers: { "User-Agent": "Googlebot/2.1 (+http://www.google.com/bot.html)" } },
    );
    expect(res1.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      trigger: "middleware",
      dbState: "woken",
      method: "GET",
      route: "/api/players/:id/history",
      queryKeys: ["cursor", "limit"],
      hasAuth: false,
      hasRefreshCookie: false,
      uaClass: "bot",
    });
    expect(JSON.stringify(events[0])).not.toContain("secret-user-uuid-123");
    expect(JSON.stringify(events[0])).not.toContain("super-secret-cursor");

    // 2. Deferred S3 cache miss logs `deferred_miss` with exact parameterized route via AsyncLocalStorage.
    wake.invalidate();
    const res2 = await app.request("http://localhost/api/seasons/season-99?miss=1", {
      headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
    });
    expect(res2.status).toBe(200);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      trigger: "deferred_miss",
      dbState: "woken",
      method: "GET",
      route: "/api/seasons/:slug",
      queryKeys: ["miss"],
      hasAuth: false,
      hasRefreshCookie: false,
      uaClass: "browser",
    });
    // 3. Internal Next.js SSR fetches (`HouseWebSSR/1.0`) classify cleanly as `ssr`, not `mcp`.
    wake.invalidate();
    const res3 = await app.request("http://localhost/api/seasons/season-99?miss=1", {
      headers: { "User-Agent": "HouseWebSSR/1.0" },
    });
    expect(res3.status).toBe(200);
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({
      trigger: "deferred_miss",
      dbState: "woken",
      route: "/api/seasons/:slug",
      uaClass: "ssr",
    });
  });

  test("configures Bun.serve idleTimeout for 60s Aurora cold wakes in api entrypoint", () => {
    const entry = readFileSync(path.resolve(import.meta.dir, "../index.ts"), "utf8");
    expect(entry).toContain("idleTimeout: 60");
    expect(entry).toContain("createDatabaseWakeController(db)");
    expect(entry).toContain("databaseWakingResponse(c, error)");
    expect(entry).toContain('app.get("/api/wake-status"');
  });
});
