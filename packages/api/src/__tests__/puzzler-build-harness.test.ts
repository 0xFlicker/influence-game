import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { getOpenAIAuthSource } from "@influence/engine/aws-oidc-auth";
import { defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { schema, type DrizzleDB } from "../db/index.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createPuzzlerLibraryRoutes } from "../routes/puzzler-library.js";
import { createPuzzlerRoutes } from "../routes/puzzler.js";
import { setPayloadObjectStoreForTests, storeBinary, storeImage, storeJson, storeText } from "../services/payload-storage.js";
import { byteDigest, packageDigest } from "@influence/engine/competitions/package-integrity";
import { operations, type OperationContracts } from "@influence/engine/competitions/protocol";
import type { CompetitionManifest } from "@influence/engine/competitions/manifest";
import {
  appendBuildActivity, readBuildPendingControls, readBuildRuntime, recordBuildTrace, saveBuildWipSnapshot, upsertBuildRuntime,
} from "../services/competitions/authoring/build-runtime.js";
import { applyBuildControl } from "../services/competitions/authoring/build-controls.js";
import {
  setCloudJobTransportForTests,
  setCloudWakeupOutboxStoreForTests,
} from "../services/cloud-job-dispatcher.js";
import { builds, loadBuild, type BuildCheckpoint } from "../services/competitions/authoring/build-store.js";
import { fixtureAudit, fixtureDesign } from "../services/competitions/authoring/test-fixtures.js";
import { counterDraft } from "../competition-authoring/workbench/test-counter.js";
import { MemoryPayloadStore, testPayloadStore } from "./payload-test-store.js";
import { grantTestAuthority } from "./rbac-fixtures.js";
import { setupTestDB } from "./test-utils.js";

let db: DrizzleDB;
let app: Hono<AuthEnv>;
const testEnv = {
  OPENAI_API_KEY: "test-openai-key",
  OPENAI_PUZZLER_API_KEY: "puzzler-codex-fixture",
  OPENAI_IDENTITY_PROVIDER_ID: "idp_fixture",
  OPENAI_SERVICE_ACCOUNT_ID: "sa_fixture",
  OPENAI_BASE_URL: "https://other-provider.invalid/v1",
  JWT_SECRET: "puzzler-harness-test-secret",
};
const prior = Object.fromEntries(Object.keys(testEnv).map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  db = await setupTestDB();
  Object.assign(process.env, testEnv);
  setPayloadObjectStoreForTests(new MemoryPayloadStore());
  app = new Hono<AuthEnv>();
  app.route("/", createPuzzlerLibraryRoutes(db));
  app.route("/", createPuzzlerRoutes(db));
});

afterEach(() => {
  setPayloadObjectStoreForTests(testPayloadStore);
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function createOperatorHeaders(grant = true) {
  const userId = "op_" + randomUUID().slice(0, 8);
  await db.insert(schema.users).values({ id: userId });
  if (grant) await grantTestAuthority(db, userId, ["manage_competitions"]);
  const token = await createSessionToken(userId);
  return { userId, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } };
}

describe("Puzzler agentic build harness controls, telemetry, WIP resume, and reasoning", () => {
  test("admits builds with per-stage reasoning and configurable workspace timeout, enforces operator auth, and supports live controls + SSE + WIP resume", async () => {
    const op = await createOperatorHeaders(true);
    const outsider = await createOperatorHeaders(false);
    const otherOp = await createOperatorHeaders(true);

    // 1. Create build with custom per-stage reasoning & 60m workspace window
    const createRes = await app.request("/api/admin/puzzler/builds", {
      method: "POST",
      headers: op.headers,
      body: JSON.stringify({
        requestId: randomUUID(),
        brief: "A sealed bluffing game with hidden favors",
        seatCount: 4,
        outcome: { kind: "ranking" },
        backgroundId: defaultCompetitionBackgroundId,
        maxBuildAttempts: 2,
        maxBuildCostUsd: 4,
        maxWorkspaceMinutes: 60,
        reasoning: { planning: "high", engine: "high", rendering: "medium", validator: "low" },
      }),
    });
    expect(createRes.status).toBe(202);
    const created = await createRes.json() as {
      id: string; maxWorkspaceMinutes: number; reasoning: Record<string, string>; maxBuildCostUsd: number;
    };
    expect(created.maxWorkspaceMinutes).toBe(60);
    expect(created.reasoning).toEqual({ planning: "high", engine: "high", rendering: "medium", validator: "low" });
    expect(created.maxBuildCostUsd).toBe(4);

    // 2. Non-operator and non-owner are denied on all new harness endpoints
    for (const path of [
      `/api/admin/puzzler/builds/${created.id}/activity`,
      `/api/admin/puzzler/builds/${created.id}/trace`,
      `/api/admin/puzzler/builds/${created.id}/stream`,
    ]) {
      expect((await app.request(path, { headers: outsider.headers })).status).toBe(403);
      expect((await app.request(path, { headers: otherOp.headers })).status).toBe(404);
    }
    expect((await app.request(`/api/admin/puzzler/builds/${created.id}/controls`, {
      method: "POST",
      headers: outsider.headers,
      body: JSON.stringify({ action: "extend_time", addMinutes: 15 }),
    })).status).toBe(403);

    // 3. Simulate an active Codex authoring build with runtime telemetry, traces, and roomAssets
    const [row] = await db.select().from(builds).where(eq(builds.id, created.id));
    const loaded = await loadBuild(row!);
    const storedRooms = await storeJson([{
      asset: {
        id: "main_arena", role: "background" as const, audience: "all" as const, path: "assets/main_arena.png",
        sha256: `sha256:${"a".repeat(64)}` as `sha256:${string}`, byteLength: 100, mimeType: "image/png" as const, width: 1280, height: 720,
        provenance: { kind: "library" as const, libraryId: defaultCompetitionBackgroundId },
      },
      label: "Vault Table",
      purpose: "Main game table",
      bytesRef: await storeBinary(new Uint8Array([1, 2, 3, 4])),
    }]);
    const progress: BuildCheckpoint = {
      ...loaded.progress,
      sessionTitle: "Vault of Favors",
      design: await storeJson(fixtureDesign),
      audit: await storeJson(fixtureAudit),
      roomAssets: storedRooms,
      roomGenerationAttempted: true,
      codex: { id: "sess_live_1", deadline: Date.now() + 10 * 60_000, accounted: 0.5, tokenEstimate: 0.5, activeModel: "openai:gpt-6.1-terra", activeReasoning: "high" },
      calls: { design: 1, audit: 1, implement: 2 },
      estimatedCostUsd: 0.89,
    };
    await db.update(builds).set({ stage: "authoring", checkpoint: await storeJson(progress) }).where(eq(builds.id, created.id));
    await upsertBuildRuntime(db, created.id, {
      sessionTitle: "Vault of Favors",
      workspaceId: "sess_live_1",
      workspaceStatus: "active",
      workspaceDeadlineAt: new Date(Date.now() + 10 * 60_000),
      activeModel: "openai:gpt-6.1-terra",
      activeReasoning: "high",
      liveStep: "Running: ./house test",
    });
    await appendBuildActivity(db, created.id, [{
      id: "codex:cmd_1",
      at: new Date().toISOString(),
      stage: "authoring",
      phase: "engine",
      kind: "command",
      status: "completed",
      title: "./house test",
      command: "./house test",
      exitCode: 0,
      durationMs: 900,
      output: "passed 3 scenarios",
    }]);
    await recordBuildTrace(db, created.id, {
      sessionId: "sess_live_1",
      traces: [{ id: "trace_1", payload: { resourceSpans: [] } }],
      receipt: { turnId: "turn_1", phase: "engine", capturedAt: new Date().toISOString(), model: "gpt-6.1-terra", status: "cancelled", spendConsumedCents: 89 },
    });

    // 4. Live extend_time + update_budget + pause controls
    expect(getOpenAIAuthSource()).toBe("aws-oidc-wif");
    const sessionCalls: { method: string; url: string; usesPuzzlerKey: boolean }[] = [];
    globalThis.fetch = Object.assign(async (input: Request | URL | string, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      sessionCalls.push({
        method: req.method,
        url: req.url,
        usesPuzzlerKey: req.headers.get("authorization") === `Bearer ${testEnv.OPENAI_PUZZLER_API_KEY}`,
      });
      return Response.json({ id: "sess_live_1", status: "idle" });
    }, { preconnect: originalFetch.preconnect });
    const extRes = await app.request(`/api/admin/puzzler/builds/${created.id}/controls`, {
      method: "POST",
      headers: op.headers,
      body: JSON.stringify({ action: "extend_time", addMinutes: 30 }),
    });
    expect(extRes.status).toBe(200);
    const extended = await extRes.json() as { sessionTitle: string; live: { workspaceDeadlineAt: string } };
    expect(extended.sessionTitle).toBe("Vault of Favors");
    expect(new Date(extended.live.workspaceDeadlineAt).getTime()).toBeGreaterThan(Date.now() + 35 * 60_000);

    const budgetRes = await app.request(`/api/admin/puzzler/builds/${created.id}/controls`, {
      method: "POST",
      headers: op.headers,
      body: JSON.stringify({ action: "update_budget", maxBuildCostUsd: 12.5 }),
    });
    expect(budgetRes.status).toBe(200);
    expect((await budgetRes.json() as { maxBuildCostUsd: number }).maxBuildCostUsd).toBe(12.5);

    const pauseRes = await app.request(`/api/admin/puzzler/builds/${created.id}/controls`, {
      method: "POST",
      headers: op.headers,
      body: JSON.stringify({ action: "pause" }),
    });
    expect(pauseRes.status).toBe(200);
    expect((await pauseRes.json() as { live: { pauseRequested: boolean } }).live.pauseRequested).toBe(true);

    // 5. Activity & Trace endpoints return sanitized logs and receipts
    const activity = await (await app.request(`/api/admin/puzzler/builds/${created.id}/activity`, { headers: op.headers })).json() as {
      entries: Array<{ id: string; kind: string }>;
    };
    expect(activity.entries.some(e => e.id === "codex:cmd_1")).toBe(true);
    expect(activity.entries.some(e => e.kind === "control")).toBe(true);

    const trace = await (await app.request(`/api/admin/puzzler/builds/${created.id}/trace`, { headers: op.headers })).json() as {
      sessionId: string; traces: unknown[]; receipts: Array<{ spendConsumedCents: number }>;
    };
    expect(trace.sessionId).toBe("sess_live_1");
    expect(trace.traces).toHaveLength(1);
    expect(trace.receipts[0]!.spendConsumedCents).toBe(89);

    // 6. Save a WIP snapshot, park in needs_revision, verify checkpoints list + cold resume preserving roomAssets & sessionTitle!
    const wipDraft = counterDraft();
    await saveBuildWipSnapshot(db, created.id, wipDraft);
    await db.update(builds).set({ stage: "needs_revision", ownerEpoch: null, leaseExpiresAt: null }).where(eq(builds.id, created.id));
    await upsertBuildRuntime(db, created.id, { workspaceStatus: "warm_paused", pauseRequestedAt: null });

    const cpRes = await app.request(`/api/admin/puzzler/builds/${created.id}/checkpoints`, { headers: op.headers });
    expect(cpRes.status).toBe(200);
    const cpBody = await cpRes.json() as { checkpoints: Array<{ key: string; kind: string; files: string[] }> };
    expect(cpBody.checkpoints).toHaveLength(1);
    expect(cpBody.checkpoints[0]).toMatchObject({ key: "wip", kind: "wip" });

    const wipFilesRes = await app.request(`/api/admin/puzzler/builds/${created.id}/checkpoints/wip`, { headers: op.headers });
    expect(wipFilesRes.status).toBe(200);
    expect((await wipFilesRes.json() as { files: unknown[] }).files.length).toBeGreaterThanOrEqual(3);

    // Cold resume from WIP snapshot preserves roomAssets + sessionTitle!
    const coldRes = await app.request(`/api/admin/puzzler/builds/${created.id}/checkpoints/wip/resume`, {
      method: "POST",
      headers: op.headers,
      body: JSON.stringify({
        requestId: randomUUID(),
        maxBuildAttempts: 2,
        maxWorkspaceMinutes: 90,
        feedback: "Finish scoring rules",
      }),
    });
    expect(coldRes.status).toBe(202);
    const coldBuild = await coldRes.json() as {
      id: string; sessionTitle: string; maxWorkspaceMinutes: number; rooms?: Array<{ id: string }>; resume?: { kind: string };
    };
    expect(coldBuild.sessionTitle).toBe("Vault of Favors");
    expect(coldBuild.maxWorkspaceMinutes).toBe(90);
    expect(coldBuild.rooms?.[0]?.id).toBe("main_arena");
    expect(coldBuild.resume?.kind).toBe("wip");

    // 7. Discard workspace clears progress.codex from checkpoint so next Continue reseeds cleanly, and Continue preserves priorDiagnostic!
    await db.update(builds).set({
      checkpoint: await storeJson({
        ...progress,
        diagnostic: "Presentation scene schema validation failed on presentation.ts",
      }),
    }).where(eq(builds.id, created.id));
    // A gateway without the dedicated key must preserve the paused session and budget.
    delete process.env.OPENAI_PUZZLER_API_KEY;
    for (const control of [
      { action: "update_budget", maxBuildCostUsd: 20 },
      { action: "discard_workspace" },
      { action: "continue" },
    ]) {
      const rejected = await app.request(`/api/admin/puzzler/builds/${created.id}/controls`, {
        method: "POST", headers: op.headers, body: JSON.stringify(control),
      });
      expect(rejected.status).toBe(503);
      expect(await rejected.text()).toContain("OPENAI_PUZZLER_API_KEY");
    }
    expect(await readBuildRuntime(db, created.id)).toMatchObject({
      workspaceId: "sess_live_1", workspaceStatus: "warm_paused", maxBuildCostMicrousd: 12_500_000,
    });
    process.env.OPENAI_PUZZLER_API_KEY = testEnv.OPENAI_PUZZLER_API_KEY;
    const discardRes = await app.request(`/api/admin/puzzler/builds/${created.id}/controls`, {
      method: "POST",
      headers: op.headers,
      body: JSON.stringify({ action: "discard_workspace" }),
    });
    expect(discardRes.status).toBe(200);
    expect(sessionCalls).toEqual(["POST", "GET", "DELETE"].map(method => ({
      method,
      url: "https://api.openai.com/v1/agents/sessions/sess_live_1",
      usesPuzzlerKey: true,
    })));
    expect(getOpenAIAuthSource()).toBe("aws-oidc-wif");
    const [afterDiscardRow] = await db.select().from(builds).where(eq(builds.id, created.id));
    const afterDiscard = await loadBuild(afterDiscardRow!);
    expect(afterDiscard.progress.codex).toBeUndefined();

    // Warm/reseed continue in-place on original parked build transitions back to authoring with extraAttempts + steering + priorDiagnostic!
    const contRes = await app.request(`/api/admin/puzzler/builds/${created.id}/controls`, {
      method: "POST",
      headers: op.headers,
      body: JSON.stringify({
        action: "continue",
        addMinutes: 45,
        reasoning: "medium",
        steeringNote: "Focus on fixing the tie-break scenario first.",
      }),
    });
    expect(contRes.status).toBe(200);
    const continued = await contRes.json() as { stage: string; maxBuildAttempts: number; live: { activeReasoning: string; workspaceStatus: string } };
    expect(continued.stage).toBe("authoring");
    expect(continued.maxBuildAttempts).toBe(3); // 2 + 1 extraAttempt
    expect(continued.live.activeReasoning).toBe("medium");
    expect(continued.live.workspaceStatus).toBe("active");
    const contAct = await (await app.request(`/api/admin/puzzler/builds/${created.id}/activity`, { headers: op.headers })).json() as {
      queuedSteering?: { steeringNote?: string; priorDiagnostic?: string } | null;
    };
    expect(contAct.queuedSteering?.steeringNote).toBe("Focus on fixing the tie-break scenario first.");
    expect(contAct.queuedSteering?.priorDiagnostic).toBe("Presentation scene schema validation failed on presentation.ts");

    // 8. SSE stream returns initial snapshot event on terminal stage cleanly
    await db.update(builds).set({ stage: "cancelled", ownerEpoch: null, leaseExpiresAt: null }).where(eq(builds.id, created.id));
    const sseRes = await app.request(`/api/admin/puzzler/builds/${created.id}/stream`, { headers: op.headers });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await sseRes.text();
    expect(sseText).toContain("event: snapshot");
    expect(sseText).toContain("Vault of Favors");
  });

  test("supports steer/queue_steer/clear_queued_steer controls, sanitized session image endpoints, and enriched library rooms/matchStats", async () => {
    const op = await createOperatorHeaders(true);
    const outsider = await createOperatorHeaders(false);
    const otherOp = await createOperatorHeaders(true);

    // 1. Create a build and simulate an active authoring session with room assets + visual critic PNGs
    const createRes = await app.request("/api/admin/puzzler/builds", {
      method: "POST",
      headers: op.headers,
      body: JSON.stringify({
        requestId: randomUUID(),
        brief: "A sealed bluffing game with visual gallery",
        seatCount: 4,
        outcome: { kind: "ranking" },
        backgroundId: defaultCompetitionBackgroundId,
        maxBuildAttempts: 2,
      }),
    });
    expect(createRes.status).toBe(202);
    const created = await createRes.json() as { id: string };

    const [row] = await db.select().from(builds).where(eq(builds.id, created.id));
    const loaded = await loadBuild(row!);
    const roomPngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const criticPngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8]);
    const roomRef = await storeImage(roomPngBytes, "image/png");
    const criticRef = await storeImage(criticPngBytes, "image/png");
    const storedRooms = await storeJson([{
      asset: {
        id: "main_arena", role: "background" as const, audience: "all" as const, path: "assets/main_arena.png",
        sha256: `sha256:${"b".repeat(64)}` as `sha256:${string}`, byteLength: roomPngBytes.byteLength, mimeType: "image/png" as const,
        width: 1280, height: 720,
        provenance: { kind: "generated" as const, model: "test-model", promptHash: `sha256:${"c".repeat(64)}` as `sha256:${string}`, sourceAssetId: defaultCompetitionBackgroundId },
      },
      label: "Obsidian Council",
      purpose: "Primary bidding floor",
      bytesRef: roomRef,
    }]);

    await db.update(builds).set({
      stage: "authoring",
      checkpoint: await storeJson({
        ...loaded.progress,
        sessionTitle: "Obsidian Council",
        roomAssets: storedRooms,
        roomGenerationAttempted: true,
        codex: { id: "sess_steer_1", deadline: Date.now() + 20 * 60_000, accounted: 0.2, tokenEstimate: 0.2 },
      }),
    }).where(eq(builds.id, created.id));
    await upsertBuildRuntime(db, created.id, {
      sessionTitle: "Obsidian Council",
      workspaceId: "sess_steer_1",
      workspaceStatus: "active",
      workspaceDeadlineAt: new Date(Date.now() + 20 * 60_000),
      activeModel: "openai:gpt-6.1-terra",
      activeReasoning: "medium",
    });

    // Historical room entry (no images field on entry -> hydrated from progress.roomAssets!) + visual critic snapshot entry
    await appendBuildActivity(db, created.id, [
      {
        id: "stage:rooms:done",
        at: new Date().toISOString(),
        stage: "designing",
        kind: "stage",
        status: "completed",
        title: "Generated 1 custom room background",
      },
      {
        id: "visual_critic:snapshots:1",
        at: new Date().toISOString(),
        stage: "checking",
        phase: "visual_critic",
        kind: "stage",
        status: "completed",
        title: "Captured 1 visual preview render for critic",
        images: [{
          id: "vc-1-desktop",
          label: "Round 2 · Desktop (1280×720)",
          caption: "Desktop viewport",
          viewport: "desktop",
          mimeType: "image/png",
          width: 1280,
          height: 720,
          ref: criticRef,
        }],
      },
    ]);

    // 2. Queue steering (Ctrl+Enter) without pausing
    const queueRes = await app.request(`/api/admin/puzzler/builds/${created.id}/controls`, {
      method: "POST",
      headers: op.headers,
      body: JSON.stringify({
        action: "queue_steer",
        steeringNote: "Show bids per round clearly in the ledger.",
        reasoning: "high",
      }),
    });
    expect(queueRes.status).toBe(200);
    const queuedBuild = await queueRes.json() as { live: { pauseRequested?: boolean } };
    expect(queuedBuild.live.pauseRequested).toBeFalsy();

    let actBody = await (await app.request(`/api/admin/puzzler/builds/${created.id}/activity`, { headers: op.headers })).json() as {
      queuedSteering?: { steeringNote?: string; nextReasoning?: string; autoContinue?: boolean } | null;
      entries: Array<{ id: string; images?: Array<{ id: string; label: string; url: string; ref?: unknown }> }>;
    };
    expect(actBody.queuedSteering?.steeringNote).toBe("Show bids per round clearly in the ledger.");
    expect(actBody.queuedSteering?.nextReasoning).toBe("high");
    expect(actBody.queuedSteering?.autoContinue).toBe(false);

    // Clear queued steer
    const clearRes = await app.request(`/api/admin/puzzler/builds/${created.id}/controls`, {
      method: "POST",
      headers: op.headers,
      body: JSON.stringify({ action: "clear_queued_steer" }),
    });
    expect(clearRes.status).toBe(200);
    actBody = await (await app.request(`/api/admin/puzzler/builds/${created.id}/activity`, { headers: op.headers })).json() as typeof actBody;
    expect(actBody.queuedSteering).toBeNull();

    // 3. Immediate steer (Enter) requests pause + sets autoContinue: true
    const steerRes = await app.request(`/api/admin/puzzler/builds/${created.id}/controls`, {
      method: "POST",
      headers: op.headers,
      body: JSON.stringify({
        action: "steer",
        steeringNote: "Stop and switch the scoreboard layout.",
        reasoning: "medium",
      }),
    });
    expect(steerRes.status).toBe(200);
    const steeredBuild = await steerRes.json() as { live: { pauseRequested?: boolean } };
    expect(steeredBuild.live.pauseRequested).toBe(true);

    actBody = await (await app.request(`/api/admin/puzzler/builds/${created.id}/activity`, { headers: op.headers })).json() as typeof actBody;
    expect(actBody.queuedSteering?.steeringNote).toBe("Stop and switch the scoreboard layout.");
    expect(actBody.queuedSteering?.autoContinue).toBe(true);

    // 4. Activity images expose sanitized URLs (never raw ref) and serve exact bytes with auth gates
    const roomEntry = actBody.entries.find(e => e.id === "stage:rooms:done");
    expect(roomEntry?.images).toHaveLength(1);
    expect(roomEntry?.images?.[0]?.label).toBe("Obsidian Council");
    expect(roomEntry?.images?.[0]?.url).toContain(`/api/admin/puzzler/builds/${created.id}/images/room-main_arena-0`);
    expect(roomEntry?.images?.[0]?.ref).toBeUndefined();

    const criticEntry = actBody.entries.find(e => e.id === "visual_critic:snapshots:1");
    expect(criticEntry?.images).toHaveLength(1);
    expect(criticEntry?.images?.[0]?.url).toContain(`/api/admin/puzzler/builds/${created.id}/images/vc-1-desktop`);
    expect(criticEntry?.images?.[0]?.ref).toBeUndefined();

    // Serve room image & visual critic image to owner operator
    const roomImgRes = await app.request(roomEntry!.images![0]!.url, { headers: op.headers });
    expect(roomImgRes.status).toBe(200);
    expect(roomImgRes.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await roomImgRes.arrayBuffer())).toEqual(roomPngBytes);

    const criticImgRes = await app.request(criticEntry!.images![0]!.url, { headers: op.headers });
    expect(criticImgRes.status).toBe(200);
    expect(new Uint8Array(await criticImgRes.arrayBuffer())).toEqual(criticPngBytes);

    // Auth & missing-image checks
    expect((await app.request(criticEntry!.images![0]!.url, { headers: outsider.headers })).status).toBe(403);
    expect((await app.request(criticEntry!.images![0]!.url, { headers: otherOp.headers })).status).toBe(404);
    expect((await app.request(`/api/admin/puzzler/builds/${created.id}/images/does-not-exist`, { headers: op.headers })).status).toBe(404);

    // 5. Enriched library returns slug, rooms[], matchStats, and serves version room media
    const roomAssetBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
    const roomAssetSha = byteDigest(roomAssetBytes);
    const dummySha = `sha256:${"d".repeat(64)}` as `sha256:${string}`;
    const emptySchema = { type: "object", properties: {}, required: [], additionalProperties: false };
    const contracts = Object.fromEntries(
      operations.map(opName => [opName, { inputSchema: emptySchema, outputSchema: emptySchema }]),
    ) as OperationContracts;
    const manifestWithRoom: CompetitionManifest = {
      protocolVersion: 1,
      sdkVersion: "3",
      packageId: "vault-counter",
      title: "Vault Counter",
      version: "1.0.0",
      handoffDigest: dummySha,
      buildImage: dummySha,
      runtimeImage: dummySha,
      platform: "wasm32",
      rendererDigest: dummySha,
      entries: { rules: "rules.js", context: "context.js", presentation: "presentation.js" },
      files: [
        { path: "rules.js", role: "rules", sha256: dummySha, byteLength: 1 },
        { path: "context.js", role: "context", sha256: dummySha, byteLength: 1 },
        { path: "presentation.js", role: "presentation", sha256: dummySha, byteLength: 1 },
        { path: "assets/main_arena.png", role: "asset", sha256: roomAssetSha, byteLength: roomAssetBytes.byteLength },
      ],
      contracts,
      game: {
        seatCount: 4,
        criteriaId: "score",
        tiePolicyId: "ties",
        config: {},
        communication: [],
      },
      presentation: {
        version: 3,
        viewContract: "scene.v1",
        backgroundAssetId: "main_arena",
        assets: [{
          id: "main_arena",
          role: "background",
          audience: "all",
          path: "assets/main_arena.png",
          sha256: roomAssetSha,
          byteLength: roomAssetBytes.byteLength,
          mimeType: "image/png",
          width: 1280,
          height: 720,
          provenance: { kind: "library", libraryId: defaultCompetitionBackgroundId },
        }],
      },
    };
    const versionDigest = packageDigest(manifestWithRoom);
    await db.insert(schema.competitions).values({
      id: "vault-counter",
      slug: "vault-counter",
      title: "Vault Counter",
      ownerId: op.userId,
      specification: await storeText("Spec"),
    });
    await db.insert(schema.competitionVersions).values({
      digest: versionDigest,
      competitionId: "vault-counter",
      version: 1,
      status: "candidate",
      manifest: await storeJson(manifestWithRoom),
      files: await storeJson([{ path: "assets/main_arena.png", body: await storeBinary(roomAssetBytes) }]),
      qualification: await storeJson({ checked: true, checkedOutcome: { kind: "ranking" } }),
    });

    const libRes = await app.request("/api/admin/puzzler/library", { headers: op.headers });
    expect(libRes.status).toBe(200);
    const lib = await libRes.json() as {
      versions: Array<{
        digest: string;
        slug: string;
        rooms: Array<{ id: string; url: string }>;
        matchStats: { total: number; running: number; interrupted: number; completed: number };
      }>;
    };
    const installedItem = lib.versions.find(v => v.digest === versionDigest);
    expect(installedItem?.slug).toBe("vault-counter");
    expect(installedItem?.rooms).toHaveLength(1);
    expect(installedItem?.rooms[0]?.url).toContain(`/api/admin/puzzler/versions/${encodeURIComponent(versionDigest)}/rooms/main_arena`);
    expect(installedItem?.matchStats).toEqual({ total: 0, running: 0, interrupted: 0, completed: 0 });

    const verRoomRes = await app.request(installedItem!.rooms[0]!.url, { headers: op.headers });
    expect(verRoomRes.status).toBe(200);
    expect(verRoomRes.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await verRoomRes.arrayBuffer())).toEqual(roomAssetBytes);
    expect((await app.request(installedItem!.rooms[0]!.url, { headers: outsider.headers })).status).toBe(403);
    expect((await app.request(`/api/admin/puzzler/versions/${encodeURIComponent(versionDigest)}/rooms/missing`, { headers: op.headers })).status).toBe(404);
  });

  test("PR #583 R3 Finding 3: continue build persists controls, budget override, and cleared pause atomically with stage transition before wakeup", async () => {
    const prevQueue = process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
    let wakeups = 0;
    setCloudJobTransportForTests({
      async send() {
        wakeups++;
        return { messageId: `msg-${wakeups}` };
      },
    });
    process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = "https://sqs.example.test/puzzler-continue";
    try {
      const op = await createOperatorHeaders(true);
      const createRes = await app.request("/api/admin/puzzler/builds", {
        method: "POST",
        headers: op.headers,
        body: JSON.stringify({
          requestId: `continue-atomic-${randomUUID()}`,
          brief: "Build a clean hidden-bid auction with clear round scoring.",
          seatCount: 3,
          outcome: { kind: "ranking" },
          backgroundId: defaultCompetitionBackgroundId,
          maxBuildAttempts: 2,
          maxBuildCostUsd: 1,
        }),
      });
      expect(createRes.status).toBe(202);
      const created = await createRes.json() as { id: string };
      const [row] = await db.select().from(builds).where(eq(builds.id, created.id));
      const loaded = await loadBuild(row!);
      const designRef = await storeJson(fixtureDesign);
      const auditRef = await storeJson(fixtureAudit);
      const pauseAt = new Date();

      await db.update(builds).set({
        stage: "needs_revision",
        checkpoint: await storeJson({
          ...loaded.progress,
          design: designRef,
          audit: auditRef,
          estimatedCostUsd: 1.0,
        }),
      }).where(eq(builds.id, created.id));
      await upsertBuildRuntime(db, created.id, {
        workspaceStatus: "warm_paused",
        maxBuildCostMicrousd: 1_000_000,
        pauseRequestedAt: pauseAt,
      });

      // 1. If durable wakeup fails in both SQS and the recovery outbox, BOTH builds.stage and
      //    competition_build_runtime controls/budget roll back cleanly.
      setCloudJobTransportForTests({
        async send() {
          throw new Error("simulated SQS outage during continue");
        },
      });
      setCloudWakeupOutboxStoreForTests(
        {
          async put() {
            throw new Error("simulated outbox failure");
          },
          async list() {
            return [];
          },
          async delete() {},
        },
        { retryDelaysMs: [0] },
      );
      await expect(
        applyBuildControl(db, op.userId, created.id, {
          action: "continue",
          maxBuildCostUsd: 8,
          steeringNote: "Raise budget and tighten scoring labels.",
        }),
      ).rejects.toThrow("Puzzler job dispatch failed in both SQS and the recovery outbox");

      const [rowAfterFail] = await db.select().from(builds).where(eq(builds.id, created.id));
      const runtimeAfterFail = await readBuildRuntime(db, created.id);
      expect(rowAfterFail?.stage).toBe("needs_revision");
      expect(runtimeAfterFail?.maxBuildCostMicrousd).toBe(1_000_000);
      expect(runtimeAfterFail?.pauseRequestedAt).not.toBeNull();
      expect(await readBuildPendingControls(db, created.id)).toBeNull();

      // 2. Transaction-boundary proof (F-005): hold a row lock on competition_build_runtime so an
      //    atomic continue MUST wait before committing builds.stage = "authoring" or sending any
      //    wakeup (whereas post-transaction runtime writes would already commit stage + send wakeup).
      wakeups = 0;
      setCloudWakeupOutboxStoreForTests(null);
      setCloudJobTransportForTests({
        async send() {
          wakeups++;
          return { messageId: `msg-continue-${wakeups}` };
        },
      });

      let signalLocked!: (pid: number) => void;
      const runtimeLocked = new Promise<number>((resolve) => {
        signalLocked = resolve;
      });
      let releaseLock!: () => void;
      const lockReleased = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const lockHolder = db.transaction(async (tx) => {
        const [lockedRow] = await tx
          .select({
            buildId: schema.competitionBuildRuntime.buildId,
            pid: sql<number>`pg_backend_pid()::int`,
          })
          .from(schema.competitionBuildRuntime)
          .where(eq(schema.competitionBuildRuntime.buildId, created.id))
          .for("update");
        signalLocked(lockedRow!.pid);
        await Promise.race([lockReleased, new Promise((resolve) => setTimeout(resolve, 5_000))]);
      });

      let continuePromise: ReturnType<typeof applyBuildControl> | undefined;
      try {
        const holderPid = await runtimeLocked;
        let continueSettled = false;
        continuePromise = applyBuildControl(db, op.userId, created.id, {
          action: "continue",
          maxBuildCostUsd: 8,
          steeringNote: "Raise budget and tighten scoring labels.",
        });
        void continuePromise.then(
          () => { continueSettled = true; },
          () => { continueSettled = true; },
        );

        let blockedOnRuntime = false;
        const deadline = Date.now() + 4_000;
        while (Date.now() < deadline && !continueSettled) {
          const blockedRows = [
            ...(await db.execute(sql`
              SELECT pid FROM pg_stat_activity
              WHERE ${holderPid} = ANY(pg_blocking_pids(pid))
              LIMIT 1
            `)),
          ];
          if (blockedRows.length > 0) {
            blockedOnRuntime = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        expect(blockedOnRuntime).toBe(true);
        expect(continueSettled).toBe(false);

        const [rowWhileRuntimeLocked] = await db.select().from(builds).where(eq(builds.id, created.id));
        expect(rowWhileRuntimeLocked?.stage).toBe("needs_revision");
        expect(wakeups).toBe(0);
      } finally {
        releaseLock();
        await lockHolder.catch(() => {});
        if (continuePromise) await continuePromise.catch(() => {});
      }
      const continued = await continuePromise!;
      expect(continued.stage).toBe("authoring");
      expect(wakeups).toBe(1);

      const runtimeAfterOk = await readBuildRuntime(db, created.id);
      const pendingControls = await readBuildPendingControls(db, created.id);
      expect(runtimeAfterOk?.maxBuildCostMicrousd).toBe(8_000_000);
      expect(runtimeAfterOk?.pauseRequestedAt).toBeNull();
      expect(runtimeAfterOk?.workspaceStatus).toBe("active");
      expect(pendingControls?.steeringNote).toBe("Raise budget and tighten scoring labels.");
    } finally {
      setCloudWakeupOutboxStoreForTests(null);
      setCloudJobTransportForTests(null);
      if (prevQueue === undefined) delete process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
      else process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = prevQueue;
    }
  });
});
