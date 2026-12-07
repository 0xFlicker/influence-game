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
} from "../middleware/database-wake.js";
import { requestDiagnostics } from "../middleware/request-diagnostics.js";

function createTestApp(options: {
  db: { execute: (query: unknown) => Promise<unknown> };
  enabled?: boolean;
  maxWaitMs?: number;
  staleAfterMs?: number;
  now?: () => number;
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
  app.options("/api/seasons", () => new Response(null, { status: 204 }));
  app.get("/api/seasons", async (c) => {
    if (options.routeHandler) return options.routeHandler();
    return c.json({ schemaVersion: 1, seasons: [{ id: "s1", slug: "season-1" }] });
  });
  app.get("/api/auth/me", (c) => c.json({ id: "user-1" }));
  app.get("/api/public/snapshots/seasons/bundle", (c) => c.json({ source: "snapshot" }));
  app.get("/api/public/snapshots/agents/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/public/snapshots/players/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/public/agents/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/public/agents/:id/card", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/public/agents/:id/art", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/players/:id", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/players/:id/history", (c) => c.json({ id: c.req.param("id") }));
  app.get("/api/game-entries/:slug/card", (c) => c.json({ slug: c.req.param("slug") }));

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

    const [seasonsRes, meRes] = await Promise.all([
      app.request("http://localhost/api/seasons"),
      app.request("http://localhost/api/auth/me"),
    ]);

    expect(seasonsRes.status).toBe(200);
    expect(meRes.status).toBe(200);
    expect(seasonsRes.headers.get(DATABASE_STATE_HEADER)).toBe("woken");
    expect(meRes.headers.get(DATABASE_STATE_HEADER)).toBe("woken");
    expect(await seasonsRes.json()).toEqual({
      schemaVersion: 1,
      seasons: [{ id: "s1", slug: "season-1" }],
    });
    expect(probes).toBe(3);

    // Warm follow-up within staleAfterMs executes with zero extra readiness probes.
    const warmRes = await app.request("http://localhost/api/seasons");
    expect(warmRes.status).toBe(200);
    expect(warmRes.headers.get(DATABASE_STATE_HEADER)).toBe("warm");
    expect(probes).toBe(3);
  });

  test("re-validates connectivity once staleAfterMs elapses and keeps zero-DB endpoints probe-free", async () => {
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

    // Zero-DB endpoints must never wake Aurora.
    for (const req of [
      new Request("http://localhost/health"),
      new Request("http://localhost/api/health"),
      new Request("http://localhost/api/config"),
      new Request("http://localhost/api/wake-status"),
      new Request("http://localhost/"),
      new Request("http://localhost/api/internal/lambda-sqs-events", { method: "POST" }),
      new Request("http://localhost/api/seasons", { method: "OPTIONS" }),
    ]) {
      const res = await app.request(req);
      expect(res.status).toBeLessThan(300);
    }
    expect(probes).toBe(0);
    expect(await (await app.request("http://localhost/api/wake-status")).json()).toEqual({
      status: "ok",
      enabled: true,
      db: "cold",
    });
    expect(probes).toBe(0);

    // First DB-backed request probes once.
    expect((await app.request("http://localhost/api/seasons")).status).toBe(200);
    expect(probes).toBe(1);
    expect(await (await app.request("http://localhost/api/wake-status")).json()).toEqual({
      status: "ok",
      enabled: true,
      db: "warm",
    });

    // Request before staleAfterMs reuses warm readiness.
    currentTime += 40_000;
    expect((await app.request("http://localhost/api/seasons")).status).toBe(200);
    expect(probes).toBe(1);

    // Request after staleAfterMs re-validates.
    currentTime += 60_000;
    expect((await app.request("http://localhost/api/seasons")).status).toBe(200);
    expect(probes).toBe(2);
  });

  test("returns structured 503 database_waking (never 500) when wake budget is exhausted", async () => {
    const { app } = createTestApp({
      maxWaitMs: 10,
      db: {
        async execute() {
          throw Object.assign(new Error("write CONNECT_TIMEOUT"), { code: "CONNECT_TIMEOUT" });
        },
      },
    });

    const res = await app.request("http://localhost/api/seasons");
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
            "SELECT * FROM seasons",
            [],
            Object.assign(new Error("connection ended unexpectedly"), { code: "CONNECTION_ENDED" }),
          );
        }
        return Response.json({ schemaVersion: 1, seasons: [] });
      },
    });

    const first = await app.request("http://localhost/api/seasons");
    expect(first.status).toBe(503);
    expect(first.headers.get(FAILURE_HEADER)).toBe("app_unavailable");
    expect(await first.json()).toMatchObject({
      code: DATABASE_WAKING_ERROR_CODE,
      retryable: true,
    });
    expect(probes).toBe(1);

    // Invalidation forces the next request to re-verify readiness before running the route.
    const second = await app.request("http://localhost/api/seasons");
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

    const res = await app.request("http://localhost/api/seasons");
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

    const pending = app.request("http://localhost/api/seasons");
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

  test("defers DB wake for S3 snapshot, metadata card, and public profile endpoints while still waking deep history and full cards", async () => {
    let probes = 0;
    const { app, wake } = createTestApp({
      db: {
        async execute() {
          probes += 1;
          return [{ "?column?": 1 }];
        },
      },
    });

    for (const deferredPath of [
      "/api/public/snapshots/seasons/bundle",
      "/api/public/snapshots/agents/a1",
      "/api/public/snapshots/players/p1",
      "/api/game-entries/alpha/card?view=metadata",
      "/api/public/agents/a1",
      "/api/public/agents/a1/card",
      "/api/public/agents/a1/art?kind=portrait",
      "/api/players/p1",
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

    // Deep player history pagination and non-metadata game cards still wake proactively when cold.
    wake.invalidate();
    const historyRes = await app.request("http://localhost/api/players/p1/history");
    expect(historyRes.status).toBe(200);
    expect(probes).toBe(2);

    wake.invalidate();
    const fullCardRes = await app.request("http://localhost/api/game-entries/alpha/card");
    expect(fullCardRes.status).toBe(200);
    expect(probes).toBe(3);
  });

  test("configures Bun.serve idleTimeout for 60s Aurora cold wakes in api entrypoint", () => {
    const entry = readFileSync(path.resolve(import.meta.dir, "../index.ts"), "utf8");
    expect(entry).toContain("idleTimeout: 60");
    expect(entry).toContain("createDatabaseWakeController(db)");
    expect(entry).toContain("databaseWakingResponse(c, error)");
    expect(entry).toContain('app.get("/api/wake-status"');
  });
});
