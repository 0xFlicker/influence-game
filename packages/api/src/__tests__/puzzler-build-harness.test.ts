import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { schema, type DrizzleDB } from "../db/index.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createPuzzlerLibraryRoutes } from "../routes/puzzler-library.js";
import { setPayloadObjectStoreForTests, storeBinary, storeJson } from "../services/payload-storage.js";
import {
  appendBuildActivity, recordBuildTrace, saveBuildWipSnapshot, upsertBuildRuntime,
} from "../services/competitions/authoring/build-runtime.js";
import { builds, loadBuild, type BuildCheckpoint } from "../services/competitions/authoring/build-store.js";
import { fixtureAudit, fixtureDesign } from "../services/competitions/authoring/test-fixtures.js";
import { counterDraft } from "../competition-authoring/workbench/test-counter.js";
import { MemoryPayloadStore, testPayloadStore } from "./payload-test-store.js";
import { grantTestAuthority } from "./rbac-fixtures.js";
import { setupTestDB } from "./test-utils.js";

let db: DrizzleDB;
let app: Hono<AuthEnv>;
const prevKey = process.env.OPENAI_API_KEY;
const prevJwt = process.env.JWT_SECRET;

beforeEach(async () => {
  db = await setupTestDB();
  process.env.OPENAI_API_KEY = "test-openai-key";
  process.env.JWT_SECRET = "puzzler-harness-test-secret";
  setPayloadObjectStoreForTests(new MemoryPayloadStore());
  app = new Hono<AuthEnv>();
  app.route("/", createPuzzlerLibraryRoutes(db));
});

afterEach(() => {
  setPayloadObjectStoreForTests(testPayloadStore);
  if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = prevKey;
  if (prevJwt === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = prevJwt;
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

    // 7. Warm continue in-place on original parked build transitions back to authoring with extraAttempts + steering!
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

    // 8. SSE stream returns initial snapshot event on terminal stage cleanly
    await db.update(builds).set({ stage: "cancelled", ownerEpoch: null, leaseExpiresAt: null }).where(eq(builds.id, created.id));
    const sseRes = await app.request(`/api/admin/puzzler/builds/${created.id}/stream`, { headers: op.headers });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await sseRes.text();
    expect(sseText).toContain("event: snapshot");
    expect(sseText).toContain("Vault of Favors");
  });
});
