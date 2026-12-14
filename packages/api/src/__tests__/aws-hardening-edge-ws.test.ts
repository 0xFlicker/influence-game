import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Hono } from "hono";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  loadSsmEnvironmentIfConfigured,
  resetSsmEnvironmentCacheForTests,
} from "../lib/ssm-env-bootstrap.js";
import { setCloudWsTransportForTests } from "../lib/aws-dynamodb-ws.js";
import {
  constantTimeUtf8Equals,
  createEdgeOriginGuardMiddleware,
  createLambdaSqsEventRoutes,
  shouldEnableLambdaSqsEventsRoute,
  validateLambdaGatewayEdgeSecretConfig,
} from "../routes/lambda-sqs-events.js";
import {
  createRenderJobRoutes,
  safeUtf8TimingEqual,
} from "../routes/render-jobs.js";
import {
  createCloudWsRoutes,
  mintWsTicket,
  prunePreviousCloudWsBindings,
  setCloudWsSubscriptionPrunerForTests,
} from "../routes/ws-cloud.js";
import {
  getApiRuntimeRoleCapabilities,
  readApiRuntimeRole,
} from "../services/game-execution-worker.js";
import {
  getDueGamePublicationHead,
  readDueGamePublicationSuffix,
} from "../services/game-publications.js";
import {
  broadcastGamePublication,
  broadcastWatchStateAndFlush,
  disconnectCloudGameSockets,
  flushPendingCloudWsPushes,
  setCloudWsAdminHooksForTests,
  setViewerAvailableForTests,
  type WsPublicationEvent,
} from "../services/ws-manager.js";
import { setupTestDB } from "./test-utils.js";

const repoRoot = resolve(import.meta.dir, "../../../..");
const apiRoot = resolve(import.meta.dir, "../..");

interface WebWsHelpersModule {
  GamePublicationBuffer: new (
    gameId: string,
    afterPublicationSequence?: number,
  ) => {
    readonly cursor: number;
    accept(event: WsPublicationEvent): WsPublicationEvent[];
  };
  appendWsTicketToUrl(rawUrl: string, ticket: string | null | undefined): string;
  buildGameWebSocketUrl(
    wsBase: string,
    gameLocator: string,
    afterPublicationSequence: number,
    ticket?: string | null,
  ): { url: string; usesSubscribeFrame: boolean };
  requiresCrossOriginWsTicket(
    wsBase: string,
    pageLocation?: { protocol: string; host: string } | null,
  ): boolean;
  setWsBase(url: string): void;
  useGameWebSocket(
    gameLocator: string,
    canonicalGameId: string,
    gameStatus: "in_progress" | "suspended" | "waiting" | "completed" | "cancelled" | undefined,
    onEvent: (ev: unknown) => void,
    initialPublicationSequence?: number,
  ): string;
}

interface WebServerApiModule {
  getServerApiEdgeHeaders(env?: NodeJS.ProcessEnv): Record<string, string>;
  serverApiFetch<T>(path: string, options?: RequestInit): Promise<T>;
}

afterEach(() => {
  setCloudWsTransportForTests(null);
  setCloudWsAdminHooksForTests(null);
  setViewerAvailableForTests(undefined);
  setCloudWsSubscriptionPrunerForTests(null);
  resetSsmEnvironmentCacheForTests();
});

function createZeroQueryDbTrap(): DrizzleDB {
  return new Proxy({} as DrizzleDB, {
    get(_target, prop) {
      throw new Error(`Unexpected PostgreSQL query access (${String(prop)}) — 0-ACU sleep violated!`);
    },
  });
}

describe("AWS hardening — Edge auth, role isolation, WebSockets, render auth & SSM generations", () => {
  test("#8 & #11: Dockerfile.api removes shadowing auth/LWA ENV vars and index.ts isolates Lambda WS/SQS routes", () => {
    const dockerfile = readFileSync(resolve(repoRoot, "Dockerfile.api"), "utf8");
    expect(dockerfile).not.toMatch(/^\s*ENV\s+MANAGED_AUTH_MODE=/m);
    expect(dockerfile).not.toMatch(/^\s*ENV\s+PRIVY_COMPATIBILITY_BRIDGE_ENABLED=/m);
    expect(dockerfile).not.toMatch(/^\s*ENV\s+AWS_LWA_PASS_THROUGH_PATH=/m);

    const indexSource = readFileSync(resolve(apiRoot, "src/index.ts"), "utf8");
    expect(indexSource).toContain("if (!isLambdaPlatform)");
    expect(indexSource).toContain("shouldEnableLambdaSqsEventsRoute({ isLambdaPlatform, apiRuntimeRole })");
    expect(indexSource).toContain("validateLambdaGatewayEdgeSecretConfig");

    const webDockerfile = readFileSync(resolve(repoRoot, "Dockerfile.web"), "utf8");
    expect(webDockerfile).toContain("ln -s /tmp/next-cache /app/packages/web/.next/cache");
    expect(webDockerfile).toContain("mkdir -p /tmp/next-cache && exec bun run packages/web/server.js");
  });

  test("#11: job-worker role capabilities, Lambda SQS isolation, fail-closed edge secret, and dual-secret rotation", async () => {
    expect(readApiRuntimeRole({})).toBe("gateway");
    expect(readApiRuntimeRole({ INFLUENCE_API_ROLE: "game-worker" })).toBe("game-worker");
    expect(readApiRuntimeRole({ INFLUENCE_API_ROLE: "job-worker" })).toBe("job-worker");
    expect(getApiRuntimeRoleCapabilities("job-worker")).toEqual({
      httpServer: true,
      gameExecution: false,
      backgroundLoops: false,
    });

    expect(
      shouldEnableLambdaSqsEventsRoute({
        isLambdaPlatform: true,
        apiRuntimeRole: "gateway",
        env: {},
      }),
    ).toBe(false);
    expect(
      shouldEnableLambdaSqsEventsRoute({
        isLambdaPlatform: true,
        apiRuntimeRole: "job-worker",
        env: {},
      }),
    ).toBe(true);

    // Fail-closed config check on Lambda gateway
    expect(
      validateLambdaGatewayEdgeSecretConfig({
        isLambdaPlatform: true,
        apiRuntimeRole: "gateway",
        env: {},
      }).ok,
    ).toBe(false);
    expect(
      validateLambdaGatewayEdgeSecretConfig({
        isLambdaPlatform: true,
        apiRuntimeRole: "gateway",
        env: { HOUSE_EDGE_SECRET: "too-short-secret" },
      }).ok,
    ).toBe(false);

    const currentSecret = "current-edge-origin-secret-at-least-32-chars";
    const previousSecret = "previous-edge-origin-secret-at-least-32-chars";
    expect(
      validateLambdaGatewayEdgeSecretConfig({
        isLambdaPlatform: true,
        apiRuntimeRole: "gateway",
        env: {
          HOUSE_EDGE_SECRET: currentSecret,
          HOUSE_EDGE_SECRET_PREVIOUS: previousSecret,
        },
      }),
    ).toEqual({ ok: true });

    // Multi-byte UTF-8 safety on constantTimeUtf8Equals
    const multibyteSameCodeUnits = "é" + currentSecret.slice(1);
    expect(multibyteSameCodeUnits.length).toBe(currentSecret.length);
    expect(constantTimeUtf8Equals(multibyteSameCodeUnits, currentSecret)).toBe(false);

    // Middleware fail-closed 503 when Lambda gateway has missing/short secret
    const unconfiguredGateway = new Hono();
    unconfiguredGateway.use(
      "*",
      createEdgeOriginGuardMiddleware({
        isLambdaPlatform: true,
        apiRuntimeRole: "gateway",
        env: { HOUSE_RUNTIME_PLATFORM: "aws-lambda" },
      }),
    );
    unconfiguredGateway.get("/api/config", (c) => c.json({ ok: true }));
    unconfiguredGateway.get("/health", (c) => c.json({ ok: true }));

    const failClosedRes = await unconfiguredGateway.fetch(
      new Request("http://localhost/api/config", {
        headers: { "x-amz-cf-id": "cf-1" },
      }),
    );
    expect(failClosedRes.status).toBe(503);

    // Configured Lambda gateway accepts current & previous edge secrets, blocks /api/internal/lambda-sqs-events
    const gatewayEnv: NodeJS.ProcessEnv = {
      HOUSE_RUNTIME_PLATFORM: "aws-lambda",
      INFLUENCE_API_ROLE: "gateway",
      HOUSE_EDGE_SECRET: currentSecret,
      HOUSE_EDGE_SECRET_PREVIOUS: previousSecret,
    };
    const gatewayApp = new Hono();
    gatewayApp.use(
      "*",
      createEdgeOriginGuardMiddleware({
        isLambdaPlatform: true,
        apiRuntimeRole: "gateway",
        env: gatewayEnv,
      }),
    );
    gatewayApp.get("/api/config", (c) => c.json({ ok: true }));
    gatewayApp.post("/api/internal/lambda-sqs-events", (c) => c.json({ unexpected: true }));

    expect(
      (await gatewayApp.fetch(new Request("http://localhost/api/config"))).status,
    ).toBe(403);
    expect(
      (
        await gatewayApp.fetch(
          new Request("http://localhost/api/config", {
            headers: { "x-house-edge-secret": currentSecret },
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await gatewayApp.fetch(
          new Request("http://localhost/api/config", {
            headers: { "x-house-edge-secret": previousSecret },
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await gatewayApp.fetch(
          new Request("http://localhost/api/config", {
            headers: { "x-house-edge-secret": multibyteSameCodeUnits },
          }),
        )
      ).status,
    ).toBe(403);
    // Lambda gateway NEVER exempts /api/internal/lambda-sqs-events even from 127.0.0.1
    expect(
      (
        await gatewayApp.fetch(
          new Request("http://localhost/api/internal/lambda-sqs-events", { method: "POST" }),
          { clientAddress: "127.0.0.1" },
        )
      ).status,
    ).toBe(403);

    // Direct createLambdaSqsEventRoutes defense-in-depth rejects explicit Lambda gateway role
    // while allowing standalone test mounts when INFLUENCE_API_ROLE is unset.
    const prevPlatform = process.env.HOUSE_RUNTIME_PLATFORM;
    const prevRole = process.env.INFLUENCE_API_ROLE;
    process.env.HOUSE_RUNTIME_PLATFORM = "aws-lambda";
    process.env.INFLUENCE_API_ROLE = "gateway";
    try {
      let extendedCalls = 0;
      const sqsRoutes = createLambdaSqsEventRoutes(createZeroQueryDbTrap());
      const res = await sqsRoutes.fetch(
        new Request("http://localhost/api/internal/lambda-sqs-events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ Records: [] }),
        }),
        { clientAddress: "127.0.0.1", allowLongAsyncJob: () => { extendedCalls++; } },
      );
      expect(res.status).toBe(403);
      expect(extendedCalls).toBe(0);

      delete process.env.INFLUENCE_API_ROLE;
      const explicitOptionRoutes = createLambdaSqsEventRoutes(createZeroQueryDbTrap(), {
        apiRuntimeRole: "gateway",
      });
      const explicitOptionRes = await explicitOptionRoutes.fetch(
        new Request("http://localhost/api/internal/lambda-sqs-events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ Records: [] }),
        }),
        { clientAddress: "127.0.0.1", allowLongAsyncJob: () => { extendedCalls++; } },
      );
      expect(explicitOptionRes.status).toBe(403);
      expect(extendedCalls).toBe(0);

      const standaloneRoutes = createLambdaSqsEventRoutes(createZeroQueryDbTrap());
      const externalRes = await standaloneRoutes.fetch(
        new Request("http://localhost/api/internal/lambda-sqs-events", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": "203.0.113.10",
          },
          body: JSON.stringify({ Records: [] }),
        }),
        { clientAddress: "127.0.0.1", allowLongAsyncJob: () => { extendedCalls++; } },
      );
      expect(externalRes.status).toBe(403);
      expect(extendedCalls).toBe(0);

      const standaloneRes = await standaloneRoutes.fetch(
        new Request("http://localhost/api/internal/lambda-sqs-events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ Records: [] }),
        }),
        { clientAddress: "127.0.0.1", allowLongAsyncJob: () => { extendedCalls++; } },
      );
      expect(standaloneRes.status).toBe(200);
      expect(extendedCalls).toBe(1);
    } finally {
      if (prevPlatform === undefined) delete process.env.HOUSE_RUNTIME_PLATFORM;
      else process.env.HOUSE_RUNTIME_PLATFORM = prevPlatform;
      if (prevRole === undefined) delete process.env.INFLUENCE_API_ROLE;
      else process.env.INFLUENCE_API_ROLE = prevRole;
    }

    // Subprocess startup check: Lambda gateway without HOUSE_EDGE_SECRET exits 1 before DB connect
    const proc = Bun.spawn(["bun", "run", "src/index.ts"], {
      cwd: apiRoot,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        HOUSE_RUNTIME_PLATFORM: "aws-lambda",
        INFLUENCE_API_ROLE: "gateway",
        PRIVY_APP_ID: "privy-app",
        PRIVY_APP_SECRET: "privy-secret",
        JWT_SECRET: "jwt-secret",
        ADMIN_ADDRESS: "0x0000000000000000000000000000000000000001",
        DATABASE_URL: "postgresql://invalid:invalid@127.0.0.1:1/influence",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("HOUSE_EDGE_SECRET");
  });

  test("#12: GET /api/ws-ticket mints stateless HMAC ticket with 0 DB queries and web WS helpers append ticket", async () => {
    const wsRoutes = createCloudWsRoutes(createZeroQueryDbTrap());
    const prevToken = process.env.HOUSE_WS_INTERNAL_TOKEN;
    try {
      delete process.env.HOUSE_WS_INTERNAL_TOKEN;
      const localRes = await wsRoutes.fetch(new Request("http://localhost/api/ws-ticket"));
      expect(localRes.status).toBe(200);
      expect(localRes.headers.get("cache-control")).toBe("no-store");
      expect(await localRes.json()).toEqual({ ticket: null });

      process.env.HOUSE_WS_INTERNAL_TOKEN = "ws-internal-hmac-secret-test-32chars";
      const cloudRes = await wsRoutes.fetch(new Request("http://localhost/api/ws-ticket"));
      expect(cloudRes.status).toBe(200);
      expect(cloudRes.headers.get("cache-control")).toBe("no-store");
      const data = (await cloudRes.json()) as { ticket: string; expiresAt: number };
      expect(data.ticket).toMatch(/^v1\.\d+\.[A-Za-z0-9_-]+$/);
      expect(typeof data.expiresAt).toBe("number");

      const minted = mintWsTicket("ws-internal-hmac-secret-test-32chars", 1_765_000_000_000);
      expect(minted.ticket).toStartWith("v1.1765000060.");
      expect(minted.expiresAt).toBe(1_765_000_060_000);
    } finally {
      if (prevToken === undefined) delete process.env.HOUSE_WS_INTERNAL_TOKEN;
      else process.env.HOUSE_WS_INTERNAL_TOKEN = prevToken;
    }

    const webWsModulePath = resolve(
      repoRoot,
      "packages/web/src/app/games/[slug]/components/use-game-websocket.ts",
    );
    const {
      appendWsTicketToUrl,
      buildGameWebSocketUrl,
      requiresCrossOriginWsTicket,
    } = (await import(webWsModulePath)) as WebWsHelpersModule;

    expect(
      requiresCrossOriginWsTicket(
        "wss://abc12345.execute-api.us-west-1.amazonaws.com/ws",
        null,
      ),
    ).toBe(true);
    expect(
      requiresCrossOriginWsTicket("wss://ws-staging.thehouse.game", {
        protocol: "https:",
        host: "staging.thehouse.game",
      }),
    ).toBe(true);
    expect(
      requiresCrossOriginWsTicket("ws://localhost:3001", {
        protocol: "http:",
        host: "localhost:3000",
      }),
    ).toBe(false);

    const built = buildGameWebSocketUrl(
      "wss://abc12345.execute-api.us-west-1.amazonaws.com/ws",
      "slug-abc",
      3,
    );
    expect(appendWsTicketToUrl(built.url, "v1.123.sig")).toBe(
      "wss://abc12345.execute-api.us-west-1.amazonaws.com/ws?game=slug-abc&afterPublicationSequence=3&ticket=v1.123.sig",
    );
    expect(appendWsTicketToUrl(built.url, null)).toBe(built.url);

    // Verify useGameWebSocket hook fetches /api/ws-ticket before opening cross-origin AWS WS
    const hookCheck = Bun.spawn(
      [
        "bun",
        "-e",
        `
import { renderHook, cleanup } from "@testing-library/react";
import { Window as HappyDOMWindow } from "happy-dom";
import { setWsBase, useGameWebSocket } from "./src/app/games/[slug]/components/use-game-websocket";

const dom = new HappyDOMWindow();
for (const key of ["window", "document", "navigator", "Element", "HTMLElement", "Node", "Event", "localStorage"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? dom : dom[key] });
}
const openedUrls = [];
const fetchCalls = [];
class MockWs {
  constructor(url) { this.url = url; openedUrls.push(url); }
  send() {}
  close() {}
}
Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: MockWs });
globalThis.fetch = async (url, init) => {
  fetchCalls.push({ url: String(url), credentials: init?.credentials, cache: init?.cache });
  return new Response(JSON.stringify({ ticket: "v1.1765000060.test-sig" }), { status: 200 });
};
setWsBase("wss://abc12345.execute-api.us-west-1.amazonaws.com/ws");
renderHook(() => useGameWebSocket("slug-live", "game-uuid-1", "in_progress", () => {}, 4));
await new Promise((r) => setTimeout(r, 30));
cleanup();
dom.close();
if (fetchCalls.length !== 1 || fetchCalls[0].url !== "/api/ws-ticket" || fetchCalls[0].credentials !== "same-origin" || fetchCalls[0].cache !== "no-store") {
  throw new Error("Unexpected fetchCalls: " + JSON.stringify(fetchCalls));
}
if (openedUrls.length !== 1 || openedUrls[0] !== "wss://abc12345.execute-api.us-west-1.amazonaws.com/ws?game=slug-live&afterPublicationSequence=4&ticket=v1.1765000060.test-sig") {
  throw new Error("Unexpected openedUrls: " + JSON.stringify(openedUrls));
}
`,
      ],
      {
        cwd: resolve(repoRoot, "packages/web"),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [hookExit, hookStderr] = await Promise.all([
      hookCheck.exited,
      new Response(hookCheck.stderr).text(),
    ]);
    if (hookExit !== 0) {
      throw new Error(`Web hook ticket test failed: ${hookStderr}`);
    }
    expect(hookExit).toBe(0);
  });

  test("#12: /api/internal/ws/catchup validates cursor BEFORE binding, binds BEFORE suffix catch-up, and prunes previous subscriptions", async () => {
    const db = await setupTestDB();
    const gameA = randomUUID();
    const gameB = randomUUID();
    await db.insert(schema.games).values([
      {
        id: gameA,
        slug: "ws-game-a",
        status: "in_progress",
        config: JSON.stringify({ visibility: "public" }),
      },
      {
        id: gameB,
        slug: "ws-game-b",
        status: "in_progress",
        config: JSON.stringify({ visibility: "public" }),
      },
    ]);

    const bound: Array<[string, string]> = [];
    const prunedCalls: Array<[string, string]> = [];
    const closedSockets: string[] = [];
    const steps: string[] = [];
    const deliveredPayloads: Array<{ connectionId: string; raw: string }> = [];
    let simulatedPublications: WsPublicationEvent[] = [];
    let onBindHook: (() => Promise<void>) | null = null;

    setCloudWsTransportForTests({
      async bindConnection(gameId, connectionId) {
        steps.push(`bind:${connectionId}:${gameId}`);
        bound.push([gameId, connectionId]);
        if (onBindHook) {
          await onBindHook();
        }
      },
      async deleteConnection() {},
      async listConnections(gameId) {
        return bound.filter(([gid]) => gid === gameId).map(([, cid]) => cid);
      },
      async postToConnection(connectionId, payload) {
        deliveredPayloads.push({ connectionId, raw: payload });
        return "delivered";
      },
      async closeSocket(connectionId) {
        steps.push(`close:${connectionId}`);
        closedSockets.push(connectionId);
      },
    });
    setCloudWsSubscriptionPrunerForTests(async (connectionId, keepGameId) => {
      steps.push(`prune:${connectionId}:${keepGameId}`);
      prunedCalls.push([connectionId, keepGameId]);
    });

    const prevToken = process.env.HOUSE_WS_INTERNAL_TOKEN;
    process.env.HOUSE_WS_INTERNAL_TOKEN = "ws-internal-test-token";
    try {
      const wsApp = createCloudWsRoutes(db, {
        async getDueGamePublicationHead(innerDb, gameId, now) {
          steps.push(`dueHead:${gameId}`);
          if (simulatedPublications.length > 0 && gameId === gameA) {
            return simulatedPublications.at(-1)!.publicationSequence;
          }
          return getDueGamePublicationHead(innerDb, gameId, now);
        },
        async readDueGamePublicationSuffix(innerDb, gameId, options) {
          steps.push(`readSuffix:${gameId}`);
          if (simulatedPublications.length > 0 && gameId === gameA) {
            const after = options?.afterPublicationSequence ?? 0;
            return simulatedPublications.filter((pub) => pub.publicationSequence > after);
          }
          return readDueGamePublicationSuffix(innerDb, gameId, options);
        },
      });

      // Cursor ahead of feed (afterPublicationSequence: 5 > dueHead: 0) must 409 WITHOUT binding or reading suffix
      const aheadRes = await wsApp.fetch(
        new Request("http://localhost/api/internal/ws/catchup", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-house-ws-internal-token": "ws-internal-test-token",
          },
          body: JSON.stringify({
            connectionId: "conn-ahead",
            game: "ws-game-a",
            afterPublicationSequence: 5,
          }),
        }),
      );
      expect(aheadRes.status).toBe(409);
      expect(bound).toEqual([]);
      expect(closedSockets).toContain("conn-ahead");
      expect(steps).toEqual([`dueHead:${gameA}`, "close:conn-ahead"]);

      // Valid subscribe binds strictly BEFORE readDueGamePublicationSuffix so concurrent
      // publications overlap safely and GamePublicationBuffer deduplicates without sequence gaps.
      steps.length = 0;
      deliveredPayloads.length = 0;
      const pub1: WsPublicationEvent = {
        type: "publication",
        gameId: gameA,
        publicationSequence: 1,
        turnSequence: 1,
        payload: { type: "phase_change", phase: "LOBBY", round: 1, alivePlayers: ["p1", "p2"] },
      };
      const pub2: WsPublicationEvent = {
        type: "publication",
        gameId: gameA,
        publicationSequence: 2,
        turnSequence: 2,
        payload: { type: "phase_change", phase: "WHISPER", round: 1, alivePlayers: ["p1", "p2"] },
      };
      simulatedPublications = [pub1];
      setViewerAvailableForTests(async () => true);
      onBindHook = async () => {
        // Simulate publication #2 committing & broadcasting right after bindConnection
        // and BEFORE readDueGamePublicationSuffix executes.
        simulatedPublications = [pub1, pub2];
        broadcastGamePublication(pub2);
        await flushPendingCloudWsPushes();
      };

      const overlapRes = await wsApp.fetch(
        new Request("http://localhost/api/internal/ws/catchup", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-house-ws-internal-token": "ws-internal-test-token",
          },
          body: JSON.stringify({
            connectionId: "conn-overlap",
            game: "ws-game-a",
            afterPublicationSequence: 0,
          }),
        }),
      );
      expect(overlapRes.status).toBe(200);
      onBindHook = null;
      simulatedPublications = [];
      bound.length = 0;
      prunedCalls.length = 0;

      const bindIdx = steps.indexOf(`bind:conn-overlap:${gameA}`);
      const readSuffixIdx = steps.indexOf(`readSuffix:${gameA}`);
      expect(steps[0]).toBe(`dueHead:${gameA}`);
      expect(steps[1]).toBe(`prune:conn-overlap:${gameA}`);
      expect(bindIdx).toBe(2);
      expect(readSuffixIdx).toBeGreaterThan(bindIdx);

      // Verify overlapping live push (seq 2) + catch-up suffix ([seq 1, seq 2]) deduplicates cleanly in GamePublicationBuffer
      const webWsModulePath = resolve(
        repoRoot,
        "packages/web/src/app/games/[slug]/components/use-game-websocket.ts",
      );
      const { GamePublicationBuffer } = (await import(webWsModulePath)) as WebWsHelpersModule;
      const clientBuffer = new GamePublicationBuffer(gameA, 0);
      const acceptedSeqs: number[] = [];
      for (const frame of deliveredPayloads.filter((f) => f.connectionId === "conn-overlap")) {
        const parsed = JSON.parse(frame.raw) as { type?: string };
        if (parsed.type === "publication") {
          for (const accepted of clientBuffer.accept(parsed as WsPublicationEvent)) {
            acceptedSeqs.push(accepted.publicationSequence);
          }
        }
      }
      expect(acceptedSeqs).toEqual([1, 2]);
      expect(clientBuffer.cursor).toBe(2);

      // Valid subscribe binds and prunes previous subscriptions when switching games
      for (const slug of ["ws-game-a", "ws-game-b"]) {
        const okRes = await wsApp.fetch(
          new Request("http://localhost/api/internal/ws/catchup", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-house-ws-internal-token": "ws-internal-test-token",
            },
            body: JSON.stringify({
              connectionId: "conn-switch",
              game: slug,
              afterPublicationSequence: 0,
            }),
          }),
        );
        expect(okRes.status).toBe(200);
      }

      expect(prunedCalls).toEqual([
        ["conn-switch", gameA],
        ["conn-switch", gameB],
      ]);
      expect(bound).toEqual([
        [gameA, "conn-switch"],
        [gameB, "conn-switch"],
      ]);

      // Also verify real SigV4 GSI query + DeleteItem pruning in prunePreviousCloudWsBindings
      setCloudWsSubscriptionPrunerForTests(null);
      const ddbActions: Array<{ target: string; body: Record<string, unknown> }> = [];
      await prunePreviousCloudWsBindings("conn-switch", gameB, {
        env: {
          WS_CONNECTIONS_TABLE_NAME: "HouseWsConnections-staging",
          AWS_REGION: "us-west-1",
        },
        resolveCredentials: async () => ({
          accessKeyId: "ASIA_WS",
          secretAccessKey: "secret",
        }),
        fetchFn: (async (_url, init) => {
          const target = (init?.headers as Record<string, string>)["x-amz-target"]!;
          const parsedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          ddbActions.push({ target, body: parsedBody });
          if (target === "DynamoDB_20120810.Query") {
            return new Response(
              JSON.stringify({
                Items: [{ gameId: { S: gameA } }, { gameId: { S: gameB } }],
              }),
              { status: 200 },
            );
          }
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      });
      expect(ddbActions).toHaveLength(2);
      expect(ddbActions[0]!.target).toBe("DynamoDB_20120810.Query");
      expect(ddbActions[0]!.body.IndexName).toBe("ConnectionIdIndex");
      expect(ddbActions[1]!.target).toBe("DynamoDB_20120810.DeleteItem");
      expect(ddbActions[1]!.body.Key).toEqual({
        gameId: { S: gameA },
        connectionId: { S: "conn-switch" },
      });
    } finally {
      if (prevToken === undefined) delete process.env.HOUSE_WS_INTERNAL_TOKEN;
      else process.env.HOUSE_WS_INTERNAL_TOKEN = prevToken;
    }
  });

  test("#12 & #13: ws-manager enforces viewerAvailable, disconnects hidden/adopted game sockets, and flushes pending pushes", async () => {
    // No-op when WS_CONNECTIONS_TABLE_NAME / HOUSE_WS_CONNECTIONS_TABLE is unset
    await expect(disconnectCloudGameSockets("game-unset", { env: {} })).resolves.toBeUndefined();

    const wireCalls: Array<{ method: string; url: string; target?: string; body?: unknown }> = [];
    setCloudWsAdminHooksForTests({
      resolveCredentials: async () => ({
        accessKeyId: "ASIA_ADMIN",
        secretAccessKey: "secret",
      }),
      fetchFn: (async (url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const target = headers["x-amz-target"];
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        wireCalls.push({
          method: init?.method ?? "GET",
          url: String(url),
          target,
          body,
        });
        if (target === "DynamoDB_20120810.Query") {
          return new Response(
            JSON.stringify({
              Items: [{ connectionId: { S: "conn-1" } }, { connectionId: { S: "conn-2" } }],
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    const prevTable = process.env.WS_CONNECTIONS_TABLE_NAME;
    const prevEndpoint = process.env.HOUSE_WS_MANAGEMENT_ENDPOINT;
    process.env.WS_CONNECTIONS_TABLE_NAME = "HouseWsConnections-staging";
    process.env.HOUSE_WS_MANAGEMENT_ENDPOINT =
      "https://ws123.execute-api.us-west-1.amazonaws.com/ws";

    const delivered: Array<[string, string]> = [];
    let pushRelease: (() => void) | null = null;
    setCloudWsTransportForTests({
      async bindConnection() {},
      async deleteConnection() {},
      async listConnections() {
        return ["conn-1"];
      },
      async postToConnection(connectionId, payload) {
        if (pushRelease) {
          await new Promise<void>((resolvePromise) => {
            const prev = pushRelease!;
            pushRelease = () => {
              prev();
              resolvePromise();
            };
          });
        }
        delivered.push([connectionId, payload]);
        return "delivered";
      },
    });

    try {
      let visible = true;
      setViewerAvailableForTests(async () => visible);

      // Track in-flight fire-and-forget cloud push and await flushPendingCloudWsPushes()
      let gateOpen = false;
      pushRelease = () => {
        gateOpen = true;
      };
      broadcastGamePublication({
        type: "publication",
        gameId: "game-vis",
        publicationSequence: 1,
        turnSequence: 1,
        payload: { type: "game_over", totalRounds: 3 },
      });
      setTimeout(() => pushRelease?.(), 15);
      await flushPendingCloudWsPushes();
      expect(gateOpen).toBe(true);
      expect(delivered).toHaveLength(1);

      // Hide game -> subsequent push is suppressed AND cloud WS sockets are disconnected/pruned
      pushRelease = null;
      wireCalls.length = 0;
      visible = false;
      await broadcastWatchStateAndFlush(
        "game-vis",
        { gameId: "game-vis", status: "in_progress" } as never,
        1,
      );
      expect(delivered).toHaveLength(1);
      expect(wireCalls.some((c) => c.target === "DynamoDB_20120810.Query")).toBe(true);
      expect(
        wireCalls.filter((c) => c.method === "DELETE" && c.url.includes("/@connections/")),
      ).toHaveLength(2);
      expect(
        wireCalls.filter((c) => c.target === "DynamoDB_20120810.DeleteItem"),
      ).toHaveLength(2);
    } finally {
      if (prevTable === undefined) delete process.env.WS_CONNECTIONS_TABLE_NAME;
      else process.env.WS_CONNECTIONS_TABLE_NAME = prevTable;
      if (prevEndpoint === undefined) delete process.env.HOUSE_WS_MANAGEMENT_ENDPOINT;
      else process.env.HOUSE_WS_MANAGEMENT_ENDPOINT = prevEndpoint;
    }
  });

  test("#15: SSR serverApiFetch, profile-card, and card-image attach X-House-Edge-Secret when configured", async () => {
    const prevSecret = process.env.HOUSE_EDGE_SECRET;
    const prevBackend = process.env.API_BACKEND_URL;
    const originalFetch = globalThis.fetch;
    process.env.HOUSE_EDGE_SECRET = "ssr-edge-secret-value-at-least-32-chars";
    process.env.API_BACKEND_URL = "https://api-origin.example.test";

    const observedHeaders: Array<Headers> = [];
    globalThis.fetch = (async (_input, init) => {
      observedHeaders.push(new Headers(init?.headers));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const webServerApiPath = resolve(repoRoot, "packages/web/src/lib/server-api.ts");
      const { getServerApiEdgeHeaders, serverApiFetch } = (await import(
        webServerApiPath
      )) as WebServerApiModule;
      expect(getServerApiEdgeHeaders()).toEqual({
        "X-House-Edge-Secret": "ssr-edge-secret-value-at-least-32-chars",
      });
      const res = await serverApiFetch<{ ok: boolean }>("/api/config", {
        headers: new Headers({ "x-custom-test": "1" }),
      });
      expect(res).toEqual({ ok: true });
      expect(observedHeaders[0]!.get("x-house-edge-secret")).toBe(
        "ssr-edge-secret-value-at-least-32-chars",
      );
      expect(observedHeaders[0]!.get("user-agent")).toBe("HouseWebSSR/1.0");
      expect(observedHeaders[0]!.get("x-custom-test")).toBe("1");

      const profileCardSource = readFileSync(
        resolve(repoRoot, "packages/web/src/lib/profile-card.tsx"),
        "utf8",
      );
      const gameCardSource = readFileSync(
        resolve(repoRoot, "packages/web/src/app/games/[slug]/card-image/route.tsx"),
        "utf8",
      );
      expect(profileCardSource).toMatch(/headers:\s*\{[^}]*\.\.\.getServerApiEdgeHeaders\(\)[^}]*\}/);
      expect(gameCardSource).toMatch(/headers:\s*\{[^}]*\.\.\.getServerApiEdgeHeaders\(\)[^}]*\}/);
      expect(profileCardSource).toContain('"User-Agent": "HouseWebSSR/1.0"');
      expect(gameCardSource).toContain('"User-Agent": "HouseWebSSR/1.0"');
    } finally {
      globalThis.fetch = originalFetch;
      if (prevSecret === undefined) delete process.env.HOUSE_EDGE_SECRET;
      else process.env.HOUSE_EDGE_SECRET = prevSecret;
      if (prevBackend === undefined) delete process.env.API_BACKEND_URL;
      else process.env.API_BACKEND_URL = prevBackend;
    }
  });

  test("#28: /api/internal/renders/:id/* rejects invalid UUIDs and malformed Bearer tokens with 0 DB queries", async () => {
    const routes = createRenderJobRoutes(createZeroQueryDbTrap());
    const validUuid = "11111111-2222-3333-4444-555555555555";
    const validFormatBearer = `Bearer ${"a".repeat(64)}`;

    // Invalid UUID -> 400 with 0 DB queries
    const badIdRes = await routes.request(
      "http://localhost/api/internal/renders/not-a-uuid/status",
      {
        method: "POST",
        headers: { Authorization: validFormatBearer },
      },
    );
    expect(badIdRes.status).toBe(400);

    // Missing or non-64-hex Authorization -> 401 with 0 DB queries
    for (const badAuth of [
      undefined,
      "Bearer short",
      `Bearer ${"Z".repeat(64)}`,
      `Bearer é${"a".repeat(63)}`,
    ]) {
      const unauthRes = await routes.request(
        `http://localhost/api/internal/renders/${validUuid}/status`,
        {
          method: "POST",
          headers: badAuth ? { Authorization: badAuth } : {},
        },
      );
      expect(unauthRes.status).toBe(401);
    }

    // UTF-8 byte-length safe compare never throws RangeError on multi-byte inputs
    const hex64 = "b".repeat(64);
    const multibyte64 = "é" + "b".repeat(63);
    expect(multibyte64.length).toBe(hex64.length);
    expect(safeUtf8TimingEqual(multibyte64, hex64)).toBe(false);
    expect(safeUtf8TimingEqual(hex64, hex64)).toBe(true);
  });

  test("#37: loadSsmEnvironmentIfConfigured reads atomic active-generation in batches of 10, fails closed on missing chunks, and falls back on ParameterNotFound", async () => {
    const creds = async () => ({
      accessKeyId: "ASIA_SSM",
      secretAccessKey: "secret",
      sessionToken: "tok",
    });

    // 1. Atomic generation with 12 chunks (2 batches: 10 + 2)
    const genEnv: NodeJS.ProcessEnv = {
      HOUSE_SSM_ENV_PATH: "/house/app/staging",
      HOUSE_SSM_REGION: "us-west-1",
    };
    const getParamBatches: string[][] = [];
    const genResult = await loadSsmEnvironmentIfConfigured({
      env: genEnv,
      resolveCredentials: creds,
      fetchFn: (async (_url, init) => {
        const target = (init?.headers as Record<string, string>)["x-amz-target"];
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (target === "AmazonSSM.GetParameter") {
          expect(body).toEqual({
            Name: "/house/app/staging/active-generation",
            WithDecryption: true,
          });
          return new Response(
            JSON.stringify({
              Parameter: {
                Name: "/house/app/staging/active-generation",
                Value: JSON.stringify({ generation: "20261205T160000Z-abc123", chunks: 12 }),
              },
            }),
            { status: 200 },
          );
        }
        expect(target).toBe("AmazonSSM.GetParameters");
        const names = body.Names as string[];
        getParamBatches.push(names);
        return new Response(
          JSON.stringify({
            Parameters: names.map((name) => {
              const idx = Number(name.split("runtime-json-")[1]);
              return {
                Name: name,
                Value: JSON.stringify({ [`KEY_${idx}`]: `val-${idx}` }),
              };
            }),
            InvalidParameters: [],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    expect(genResult).toEqual({ loadedKeys: 12, path: "/house/app/staging" });
    expect(getParamBatches.map((b) => b.length)).toEqual([10, 2]);
    expect(genEnv.KEY_0).toBe("val-0");
    expect(genEnv.KEY_11).toBe("val-11");

    // 2. Fail closed when InvalidParameters is non-empty or a chunk is omitted
    await expect(
      loadSsmEnvironmentIfConfigured({
        env: { HOUSE_SSM_ENV_PATH: "/house/app/staging" },
        resolveCredentials: creds,
        fetchFn: (async (_url, init) => {
          const target = (init?.headers as Record<string, string>)["x-amz-target"];
          if (target === "AmazonSSM.GetParameter") {
            return new Response(
              JSON.stringify({
                Parameter: {
                  Value: JSON.stringify({ generation: "gen-broken", chunks: 2 }),
                },
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              Parameters: [
                {
                  Name: "/house/app/staging/generations/gen-broken/runtime-json-0",
                  Value: JSON.stringify({ A: "1" }),
                },
              ],
              InvalidParameters: [
                "/house/app/staging/generations/gen-broken/runtime-json-1",
              ],
            }),
            { status: 200 },
          );
        }) as typeof fetch,
      }),
    ).rejects.toThrow("invalid/missing parameter");

    // 3. Fallback to GetParametersByPath when active-generation returns ParameterNotFound
    const fallbackEnv: NodeJS.ProcessEnv = {
      HOUSE_SSM_ENV_PATH: "/house/app/staging",
    };
    const fallbackTargets: string[] = [];
    const fallbackResult = await loadSsmEnvironmentIfConfigured({
      env: fallbackEnv,
      resolveCredentials: creds,
      fetchFn: (async (_url, init) => {
        const target = (init?.headers as Record<string, string>)["x-amz-target"]!;
        fallbackTargets.push(target);
        if (target === "AmazonSSM.GetParameter") {
          return new Response(
            JSON.stringify({ __type: "ParameterNotFound", message: "Not found" }),
            { status: 400 },
          );
        }
        expect(target).toBe("AmazonSSM.GetParametersByPath");
        return new Response(
          JSON.stringify({
            Parameters: [
              {
                Name: "/house/app/staging/runtime-json-0",
                Value: JSON.stringify({ LEGACY_KEY: "legacy-ok" }),
              },
            ],
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    expect(fallbackTargets).toEqual([
      "AmazonSSM.GetParameter",
      "AmazonSSM.GetParametersByPath",
    ]);
    expect(fallbackResult).toEqual({ loadedKeys: 1, path: "/house/app/staging" });
    expect(fallbackEnv.LEGACY_KEY).toBe("legacy-ok");
  });
});
