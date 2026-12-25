import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
  isDeferredDatabaseWakePath,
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
  app.get("/api/seasons/bundle", async (c) => {
    if (c.req.query("miss") === "1") {
      await wake.ensureReady();
    }
    return c.json({ schemaVersion: 2, seasons: [] });
  });
  app.get("/api/seasons/:slug", async (c) => {
    if (c.req.query("miss") === "1") {
      await wake.ensureReady();
    }
    return c.json({ slug: c.req.param("slug") });
  });
  app.get("/api/seasons/:slug/games", (c) => c.json({ games: [] }));
  app.get("/api/seasons/:slug/games/:game/receipts", (c) => c.json({ receipts: [] }));
  app.get("/api/seasons/:slug/agents/:agent", (c) => c.json({ ok: true }));
  app.get("/api/seasons/:slug/export", (c) => c.json({ ok: true }));
  app.get("/api/championships/:slug", (c) => c.json({ slug: c.req.param("slug") }));
  app.get("/api/games", (c) => c.json([]));
  app.get("/api/games/recently-finished", (c) => c.json([]));
  app.get("/api/public-games/overview", (c) => c.json({ featured: null }));
  app.get("/api/public-games/page", (c) => c.json({ items: [] }));
  app.get("/api/public-games/preview", (c) => c.json({ items: [] }));
  app.get("/api/werewolf", (c) => c.json([]));
  app.get("/api/werewolf-search", (c) => c.json({ games: [] }));
  app.get("/api/postgame/trailers", (c) => c.json({ trailers: [] }));
  app.get("/api/leaderboard", (c) => c.json({ players: [] }));
  app.get("/api/free-queue/leaderboard", (c) => c.json({ players: [] }));
  app.get("/api/award-definitions", (c) => c.json({ awards: [] }));
  app.get("/api/billing/catalog", (c) => c.json({ items: [] }));
  app.get("/api/awards/agents/:id", (c) => c.json({ awards: [] }));
  app.get("/api/awards/accounts/:id", (c) => c.json({ awards: [] }));
  app.get("/api/free-queue", (c) => c.json({ count: 0 }));
  app.get("/api/share-links/:code", (c) => c.json({ code: c.req.param("code") }));
  app.get("/api/agent-profiles", (c) => c.json({ agents: [] }));
  app.get("/api/agent-profiles/drafts", (c) => c.json({ drafts: [] }));
  app.get("/api/agent-profiles/anonymous", (c) => c.json({ used: false }));
  app.post("/api/agent-profiles/anonymous", (c) => c.json({ ok: true }));
  app.post("/api/agent-profiles/anonymous/warm", (c) => c.json({ verified: true }));
  app.get("/api/agent-profiles/images/:hash", (c) => c.body("webp"));
  app.get("/api/agent-profiles/voice-samples/:ver/:voice", (c) => c.body("mp3"));
  app.get("/api/discord/connection", (c) => c.json({ connected: false }));
  app.get("/api/game-asset-operations/:id", (c) => c.json({ ok: true }));
  app.get("/api/games/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/games/:id/assets", (c) => c.json({ assets: [], nextCursor: null }));
  app.get("/api/games/:id/assets/:asset", (c) => c.json({ asset: null }));
  app.get("/api/games/:id/assets/:asset/content", (c) => c.body("png"));
  app.get("/api/games/:id/assets/:asset/download-url", (c) => c.json({ url: "https://example.test" }));
  app.get("/api/games/:id/cognitive-artifacts", (c) => c.json({ artifacts: [] }));
  app.get("/api/games/:id/cuts/diagnostics", (c) => c.json({ ok: true }));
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
  app.get("/api/games/:id/postgame/brief", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/postgame/jury", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/postgame/turning-points", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/postgame/players/:player/summary", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/postgame/highlights", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/postgame/media", (c) => c.json({ ok: true }));
  app.get("/api/games/:id/audio/:version?", (c) => c.json(null));
  app.get("/api/werewolf/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/werewolf/:id/lobby", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/werewolf/:id/presentation", (c) => c.json({ ok: true }));
  app.get("/api/werewolf/:id/watch", (c) => c.json({ moments: [] }));
  app.get("/api/werewolf/:id/watch-position", (c) => c.json({ cursor: 1 }));
  app.get("/api/werewolf/:id/thinking", (c) => c.json({ entries: [] }));
  app.get("/api/werewolf/:id/decisions", (c) => c.json({ entries: [] }));
  app.get("/api/werewolf/:id/media/:asset", (c) => c.body("png"));
  app.get("/api/werewolf/:id/characters/:player", (c) => c.body("png"));
  app.get("/api/auth/invite-required", (c) => c.json({ required: false }));
  app.get("/api/auth/signup-availability", async (c) => {
    if (options.routeHandler) return options.routeHandler();
    return c.json({ available: true });
  });
  app.get("/api/auth/me", (c) => c.json({ id: "user-1" }));
  app.post("/api/auth/refresh", (c) => c.json({ ok: true }));
  app.get("/api/admin/users", (c) => c.json({ users: [] }));
  app.get("/api/player/games", async (c) => {
    if (options.routeHandler) return options.routeHandler();
    return c.json({ games: [] });
  });
  app.get("/api/provider-models", (c) => c.json({ models: [] }));
  app.post("/mcp", (c) => c.json({ ok: true }));
  app.get("/api/public/agents/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/public/agents/:id/card", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/public/agents/:id/art", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/players/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/players/:id/history", (c) => c.json({ id: c.req.param("id"), items: [] }));
  app.get("/api/game-entries/:slug", (c) => c.json({ slug: c.req.param("slug") }));
  app.get("/api/game-entries/:slug/card", (c) => c.json({ slug: c.req.param("slug") }));
  app.get("/api/game-entries/:slug/card/portrait/:player", (c) => c.body("png"));

  return { app, wake };
}

describe("serverless Aurora database wake middleware", () => {
  let savedAuthStateTable: string | undefined;

  beforeEach(() => {
    savedAuthStateTable = process.env.HOUSE_AUTH_STATE_TABLE;
    delete process.env.HOUSE_AUTH_STATE_TABLE;
  });

  afterEach(() => {
    if (savedAuthStateTable === undefined) {
      delete process.env.HOUSE_AUTH_STATE_TABLE;
    } else {
      process.env.HOUSE_AUTH_STATE_TABLE = savedAuthStateTable;
    }
  });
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

    const [playerGamesRes, meRes] = await Promise.all([
      app.request("http://localhost/api/player/games", {
        headers: { Authorization: "Bearer test-token" },
      }),
      app.request("http://localhost/api/auth/me", {
        headers: { Authorization: "Bearer test-token" },
      }),
    ]);

    expect(playerGamesRes.status).toBe(200);
    expect(meRes.status).toBe(200);
    expect(playerGamesRes.headers.get(DATABASE_STATE_HEADER)).toBe("woken");
    expect(meRes.headers.get(DATABASE_STATE_HEADER)).toBe("woken");
    expect(await playerGamesRes.json()).toEqual({ games: [] });
    expect(probes).toBe(3);

    // Warm follow-up within staleAfterMs executes with zero extra readiness probes.
    const warmRes = await app.request("http://localhost/api/player/games", {
      headers: { Authorization: "Bearer test-token" },
    });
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
      new Request("http://localhost/api/agent-profiles"),
      new Request("http://localhost/api/agent-profiles/drafts"),
      new Request("http://localhost/api/discord/connection"),
      new Request("http://localhost/api/game-asset-operations/op-1"),
      new Request("http://localhost/api/games/alpha/cognitive-artifacts"),
      new Request("http://localhost/api/games/alpha/cuts/diagnostics"),
      new Request("http://localhost/api/seasons/s1/agents/a1"),
      new Request("http://localhost/api/seasons/s1/export"),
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
    expect(
      (await app.request("http://localhost/api/player/games", { headers: { Authorization: "Bearer test-token" } })).status,
    ).toBe(200);
    expect(probes).toBe(1);
    expect(await (await app.request("http://localhost/api/wake-status")).json()).toEqual({
      status: "ok",
      enabled: true,
      db: "warm",
    });

    // Request before staleAfterMs reuses warm readiness.
    currentTime += 40_000;
    expect(
      (await app.request("http://localhost/api/player/games", { headers: { Authorization: "Bearer test-token" } })).status,
    ).toBe(200);
    expect(probes).toBe(1);

    // Request after staleAfterMs re-validates.
    currentTime += 60_000;
    expect(
      (await app.request("http://localhost/api/player/games", { headers: { Authorization: "Bearer test-token" } })).status,
    ).toBe(200);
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

    const res = await app.request("http://localhost/api/player/games", {
      headers: { Authorization: "Bearer test-token" },
    });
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
      route: "/api/player/games",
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
        return Response.json({ games: [] });
      },
    });

    const first = await app.request("http://localhost/api/player/games", {
      headers: { Authorization: "Bearer test-token" },
    });
    expect(first.status).toBe(503);
    expect(first.headers.get(FAILURE_HEADER)).toBe("app_unavailable");
    expect(await first.json()).toMatchObject({
      code: DATABASE_WAKING_ERROR_CODE,
      retryable: true,
    });
    expect(probes).toBe(1);

    // Invalidation forces the next request to re-verify readiness before running the route.
    const second = await app.request("http://localhost/api/player/games", {
      headers: { Authorization: "Bearer test-token" },
    });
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

    const res = await app.request("http://localhost/api/player/games", {
      headers: { Authorization: "Bearer test-token" },
    });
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

    const pending = app.request("http://localhost/api/player/games", {
      headers: { Authorization: "Bearer test-token" },
    });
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

  test("defers DB wake for all S3/DynamoDB-backed unified public endpoints while waking authenticated and campaign-scoped routes", async () => {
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
      "/api/seasons",
      "/api/seasons/bundle",
      "/api/seasons/season-1",
      "/api/seasons/season-1/games",
      "/api/seasons/season-1/games/alpha/receipts",
      "/api/championships/champ-1",
      "/api/games",
      "/api/games/recently-finished",
      "/api/public-games/overview",
      "/api/public-games/page?kind=all&status=all",
      "/api/public-games/preview",
      "/api/werewolf",
      "/api/werewolf-search?q=alpha",
      "/api/postgame/trailers",
      "/api/leaderboard",
      "/api/free-queue/leaderboard",
      "/api/award-definitions",
      "/api/billing/catalog",
      "/api/awards/agents/a1",
      "/api/awards/accounts/p1",
      "/api/free-queue",
      "/api/share-links/AbCd123456",
      "/api/agent-profiles/anonymous",
      `/api/agent-profiles/images/${sampleHash}`,
      "/api/agent-profiles/voice-samples/v1/narrator",
      "/api/auth/invite-required",
      "/api/auth/signup-availability",
      "/api/game-entries/alpha",
      "/api/game-entries/alpha/card",
      "/api/game-entries/alpha/card?view=metadata",
      "/api/game-entries/alpha/card/portrait/p1",
      "/api/public/agents/a1",
      "/api/public/agents/a1/card",
      "/api/public/agents/a1/art?kind=portrait",
      "/api/players/p1",
      "/api/players/p1/history",
      "/api/players/p1/history?cursor=abc",
      "/api/games/alpha",
      "/api/games/alpha/assets",
      "/api/games/alpha/assets/asset-1",
      "/api/games/alpha/assets/asset-1/content",
      "/api/games/alpha/assets/asset-1/download-url",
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
      "/api/games/alpha/postgame/brief",
      "/api/games/alpha/postgame/jury",
      "/api/games/alpha/postgame/turning-points",
      "/api/games/alpha/postgame/players/p1/summary",
      "/api/games/alpha/postgame/highlights",
      "/api/games/alpha/postgame/media",
      "/api/games/alpha/audio?audience=public&thinking=off",
      "/api/games/alpha/audio/00000000-0000-0000-0000-000000000001?audience=public&thinking=off",
      "/api/werewolf/wolf-1",
      "/api/werewolf/wolf-1/lobby",
      "/api/werewolf/wolf-1/presentation?audience=mystery",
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
    // POST /api/agent-profiles/anonymous and /warm also defer wake until after input, Turnstile & DynamoDB cooldown checks.
    const anonPostRes = await app.request("http://localhost/api/agent-profiles/anonymous", { method: "POST" });
    expect(anonPostRes.status).toBe(200);
    const anonWarmRes = await app.request("http://localhost/api/agent-profiles/anonymous/warm", { method: "POST" });
    expect(anonWarmRes.status).toBe(200);
    expect(probes).toBe(0);

    // Explicit on-demand wake (used on S3 cache miss) probes once and transitions to warm.
    expect(await wake.ensureReady()).toBe("woken");
    expect(probes).toBe(1);
    expect(await wake.ensureReady()).toBe("warm");
    expect(probes).toBe(1);

    // Campaign-cookie /api/auth/signup-availability stays deferred (zero-DB via DynamoDB + S3),
    // while authenticated /api/free-queue and /api/games/:id/assets* wake proactively when cold.
    wake.invalidate();
    const campaignAvailabilityRes = await app.request("http://localhost/api/auth/signup-availability", {
      headers: { Cookie: "house_signup_campaign=promo-123" },
    });
    expect(campaignAvailabilityRes.status).toBe(200);
    expect(probes).toBe(1);

    wake.invalidate();
    const authedQueueRes = await app.request("http://localhost/api/free-queue", {
      headers: { Authorization: "Bearer test-token" },
    });
    expect(authedQueueRes.status).toBe(200);
    expect(probes).toBe(2);

    wake.invalidate();
    const authedAssetsRes = await app.request("http://localhost/api/games/alpha/assets", {
      headers: { Authorization: "Bearer test-token" },
    });
    expect(authedAssetsRes.status).toBe(200);
    expect(probes).toBe(3);

    wake.invalidate();
    const authedAssetDetailRes = await app.request("http://localhost/api/games/alpha/assets/asset-1", {
      headers: { Authorization: "Bearer test-token" },
    });
    expect(authedAssetDetailRes.status).toBe(200);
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
      "http://localhost/api/free-queue?limit=10&code=super-secret-code",
      {
        headers: {
          Authorization: "Bearer secret-bearer-token",
          "User-Agent": "Googlebot/2.1 (+http://www.google.com/bot.html)",
        },
      },
    );
    expect(res1.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      trigger: "middleware",
      dbState: "woken",
      method: "GET",
      route: "/api/free-queue",
      queryKeys: ["code", "limit"],
      hasAuth: true,
      hasRefreshCookie: false,
      uaClass: "bot",
    });
    expect(JSON.stringify(events[0])).not.toContain("secret-bearer-token");
    expect(JSON.stringify(events[0])).not.toContain("super-secret-code");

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

    // 4. Static route registered before wildcard sibling (/api/seasons/bundle before /api/seasons/:slug)
    //    logs its own exact route path rather than the wildcard route.
    wake.invalidate();
    const res4 = await app.request("http://localhost/api/seasons/bundle?season=unknown&miss=1", {
      headers: { "User-Agent": "HouseWebSSR/1.0" },
    });
    expect(res4.status).toBe(200);
    expect(events).toHaveLength(4);
    expect(events[3]).toMatchObject({
      trigger: "deferred_miss",
      dbState: "woken",
      route: "/api/seasons/bundle",
      queryKeys: ["miss", "season"],
      uaClass: "ssr",
    });
  });

  test("keeps X-House-Db-State sticky at woken when a deferred request calls ensureReady twice", async () => {
    let probes = 0;
    const wake = createDatabaseWakeController(
      {
        async execute() {
          probes += 1;
          return [{ "?column?": 1 }];
        },
      } as unknown as Parameters<typeof createDatabaseWakeController>[0],
      { enabled: true, initialDelayMs: 1, maxDelayMs: 2, sleep: async () => undefined },
    );
    const app = new Hono();
    app.use("*", wake.middleware);
    app.get("/api/seasons/:slug", async (c) => {
      const first = await wake.ensureReady();
      const second = await wake.ensureReady();
      return c.json({ first, second });
    });

    const res = await app.request("http://localhost/api/seasons/cold-double-check");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ first: "woken", second: "warm" });
    expect(res.headers.get(DATABASE_STATE_HEADER)).toBe("woken");
    expect(probes).toBe(1);
  });

  test("defers proactive Aurora wake for exact POST /api/webhooks/stripe only and gates unauthenticated billing/monetization routes", () => {
    expect(isDeferredDatabaseWakePath("/api/webhooks/stripe", null, "POST")).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/webhooks/stripe", null, "GET")).toBe(false);
    expect(isDeferredDatabaseWakePath("/api/webhooks/stripe", null, "HEAD")).toBe(false);
    expect(isDeferredDatabaseWakePath("/api/webhooks/stripe/", null, "POST")).toBe(false);
    expect(isDeferredDatabaseWakePath("/api/webhooks/stripe/extra", null, "POST")).toBe(false);
    expect(isDeferredDatabaseWakePath("/api/billing/summary", null, "GET")).toBe(false);
  });

  test("does not proactively wake Aurora on unauthenticated /api/account/next-actions probes", async () => {
    let probes = 0;
    const wake = createDatabaseWakeController(
      {
        async execute() {
          probes += 1;
          return [{ "?column?": 1 }];
        },
      } as unknown as Parameters<typeof createDatabaseWakeController>[0],
      { enabled: true, initialDelayMs: 1, maxDelayMs: 2, sleep: async () => undefined },
    );
    const app = new Hono();
    app.use("*", wake.middleware);
    app.get("/api/account/next-actions", (c) => c.json({ error: "Unauthorized" }, 401));

    const unauth = await app.request("http://localhost/api/account/next-actions");
    expect(unauth.status).toBe(401);
    expect(probes).toBe(0);

    const authed = await app.request("http://localhost/api/account/next-actions", {
      headers: { Authorization: "Bearer token" },
    });
    expect(authed.status).toBe(401);
    expect(probes).toBe(1);
  });

  test("configures Bun.serve idleTimeout for 60s Aurora cold wakes in api entrypoint", () => {
    const entry = readFileSync(path.resolve(import.meta.dir, "../index.ts"), "utf8");
    expect(entry).toContain("idleTimeout: 60");
    expect(entry).toContain("allowLongAsyncJob: () => server.timeout(req, 0)");
    expect(entry).toContain("createDatabaseWakeController(db");
    expect(entry).toContain("onDatabaseWoken:");
    expect(entry).toContain("databaseWakingResponse(c, error)");
    expect(entry).toContain('app.get("/api/wake-status"');
    expect(entry).toContain("createBillingRoutes(db, wakeRouteOptions)");
  });
});
