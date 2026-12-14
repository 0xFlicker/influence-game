import { beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { cutSource } from "@influence/engine/house-cuts/source";
import { cutTrialSpend, newCutTrialJournal } from "@influence/engine/house-cuts/trial";
import { cutInfluenceFixture } from "@influence/engine/house-cuts/fixtures";
import { discoverCuts } from "@influence/engine/house-cuts/editorial";
import { loadPayloads, storeFields } from "../services/payload-storage.js";
import { readCutDiagnostics, recoverHouseCuts } from "../services/house-cut-recovery.js";
import { runHouseCutJob } from "../services/house-cut-worker.js";
import { insertCanonicalEventRows, insertGame, insertOwner } from "./durable-run-test-utils.js";
let db: DrizzleDB;
beforeEach(async () => { db = await setupTestDB(); });
async function fixture() {
  await db.insert(schema.users).values([{ id: "cuts-operator" }, { id: "cuts-reader" }, { id: "cuts-admin-only" }, { id: "cuts-sysop-only" }]);
  await db.insert(schema.roles).values([
    { id: "cuts-producer", name: "producer" },
    { id: "cuts-admin", name: "admin" },
    { id: "cuts-sysop", name: "sysop" },
  ]).onConflictDoNothing();
  const [producerRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "producer"));
  const [adminRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "admin"));
  const [sysopRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "sysop"));
  await db.insert(schema.userRoles).values([
    { userId: "cuts-operator", roleId: producerRole!.id },
    { userId: "cuts-admin-only", roleId: adminRole!.id },
    { userId: "cuts-sysop-only", roleId: sysopRole!.id },
  ]);
  await db.insert(schema.games).values({ id: "cuts-recovery", slug: "cuts-recovery", gameKind: "influence", status: "completed", config: '{"visibility":"public"}' });
  const source = cutSource({ game: { id: "cuts-recovery", slug: "cuts-recovery", kind: "influence" }, audience: "public", cast: [{ id: "a", name: "A" }], evidence: [], limitations: [] });
  const journal = newCutTrialJournal(source, 1);
  const [job] = await loadPayloads(db.insert(schema.houseCutJobs).values(await storeFields({ gameId: source.game.id, audience: "public" as const, status: "failed" as const, failure: "old failure", source, journal }, { source: "json-gzip", journal: "json-gzip" })).returning());
  return { job: job!, input: { audience: "public" as const, expectedUpdatedAt: job!.updatedAt.toISOString(), idempotencyKey: "reviewed-recovery" } };
}
test("recovery is authorized, fenced, idempotent and retains the old journal", async () => {
  const { job, input } = await fixture();
  for (const unauthorized of ["cuts-reader", "cuts-admin-only", "cuts-sysop-only"]) {
    await expect(readCutDiagnostics(db, "cuts-recovery", unauthorized)).rejects.toThrow("producer");
    await expect(recoverHouseCuts(db, "cuts-recovery", input, unauthorized)).rejects.toThrow("producer");
  }
  await expect(recoverHouseCuts(db, "cuts-recovery", { ...input, expectedUpdatedAt: "stale" }, "cuts-operator")).rejects.toThrow("changed");
  expect((await recoverHouseCuts(db, "cuts-recovery", input, "cuts-operator")).status).toBe("queued");
  expect((await recoverHouseCuts(db, "cuts-recovery", input, "cuts-operator")).status).toBe("queued");
  const [saved] = await loadPayloads(db.select().from(schema.houseCutJobs).where(eq(schema.houseCutJobs.id, job.id)));
  expect(saved!.journal!.recovery!.previous).toEqual(job.journal!);
  expect(saved!.journal!.recovery!.failure).toBe("old failure");
  expect(saved!.journal!.recovery!.requestedBy).toBe("cuts-operator");
  expect(saved!.journal!.attempts).toHaveLength(0);
  expect((await readCutDiagnostics(db, "cuts-recovery", "cuts-operator"))[0]!.status).toBe("queued");
});
test("published output is never replaced by recovery", async () => {
  const { job, input } = await fixture();
  await db.update(schema.houseCutJobs).set(await storeFields({ publication: { version: "kept", audience: "public", cuts: [] } }, { publication: "json-gzip" })).where(eq(schema.houseCutJobs.id, job.id));
  await expect(recoverHouseCuts(db, "cuts-recovery", input, "cuts-operator")).rejects.toThrow("changed");
});
test("recovery refuses unknown dispatches and spent budgets", async () => {
  const { job, input } = await fixture();
  const intent = { coordinate: { actor: { name: "House", role: "producer" as const }, action: "house_cut_discovery",
    semantic: { version: 1 as const, kind: "house_cut_discovery" as const, sourceHash: job.source!.hash, windowId: "window-1", editorialVersion: "old" } },
    attemptId: "attempt", attemptOrdinal: 1, startedAt: new Date().toISOString(),
    preparedRequest: { transport: "openai.responses", providerProfileId: "openai" as const, model: "gpt-6-luna", body: {} } };
  const journal = { ...job.journal!, attempts: [{ windowId: "window-1", intent, reservedUsd: 1 }] };
  await db.update(schema.houseCutJobs).set(await storeFields({ journal }, { journal: "json-gzip" })).where(eq(schema.houseCutJobs.id, job.id));
  await expect(recoverHouseCuts(db, "cuts-recovery", input, "cuts-operator")).rejects.toThrow("Unknown paid dispatch");
  const known = { ...journal, attempts: [{ ...journal.attempts[0]!, terminal: { ...intent, completedAt: new Date().toISOString(), latencyMs: 1,
    outcome: { kind: "malformed_output" as const, retryable: true, message: "bad" }, disposition: "exhausted" as const } }] };
  await db.update(schema.houseCutJobs).set(await storeFields({ journal: known }, { journal: "json-gzip" })).where(eq(schema.houseCutJobs.id, job.id));
  await expect(recoverHouseCuts(db, "cuts-recovery", input, "cuts-operator")).rejects.toThrow("budget exhausted");
});
test("HTTP diagnostics and recovery require current producer role (rejecting admin and sysop)", async () => {
  await fixture();
  const { createGameResultsRoutes } = await import("../routes/game-results");
  const { createSessionToken } = await import("../middleware/auth");
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "cuts-recovery-test-secret";
  try {
    const app = createGameResultsRoutes(db);
    expect((await app.request("/api/games/cuts-recovery/cuts/diagnostics")).status).toBe(401);
    expect((await app.request("/api/games/cuts-recovery/cuts/backfill", { method: "POST" })).status).toBe(401);
    for (const [userId, claimedRoles] of [
      ["cuts-reader", ["producer"]],
      ["cuts-admin-only", ["admin"]],
      ["cuts-sysop-only", ["sysop"]],
    ] as const) {
      const token = await createSessionToken(userId, { roles: [...claimedRoles] });
      expect((await app.request("/api/games/cuts-recovery/cuts/diagnostics", { headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
      expect((await app.request("/api/games/cuts-recovery/cuts/recover", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ audience: "public", expectedUpdatedAt: "stale", idempotencyKey: "unauthorized" }) })).status).toBe(403);
      expect((await app.request("/api/games/cuts-recovery/cuts/backfill", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ audience: "public" }) })).status).toBe(403);
    }
    const producerToken = await createSessionToken("cuts-operator", { roles: ["producer"] });
    expect((await app.request("/api/games/cuts-recovery/cuts/diagnostics", { headers: { authorization: `Bearer ${producerToken}` } })).status).toBe(200);
  } finally { if (previous === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previous; }
});

test("backfill exposes missing audiences and creates each job once without replacing existing work", async () => {
  const { backfillHouseCuts } = await import("../services/house-cut-recovery");
  const { job } = await fixture();
  await db.delete(schema.houseCutJobs).where(eq(schema.houseCutJobs.id, job.id));
  expect((await readCutDiagnostics(db, "cuts-recovery", "cuts-operator"))[0]).toMatchObject({ status: "missing", action: "backfill" });
  await expect(backfillHouseCuts(db, "cuts-recovery", { audience: "public" }, "cuts-reader")).rejects.toThrow("producer");
  await expect(backfillHouseCuts(db, "cuts-recovery", { audience: "public" }, "cuts-sysop-only")).rejects.toThrow("producer");
  await expect(backfillHouseCuts(db, "cuts-recovery", { audience: "mystery" }, "cuts-operator")).rejects.toThrow("Audience");
  await expect(backfillHouseCuts(db, "cuts-recovery", { audience: "public", extra: true }, "cuts-operator")).rejects.toThrow("valid audience");
  await expect(backfillHouseCuts(db, "cuts-recovery", { audience: ["public"] }, "cuts-operator")).rejects.toThrow("valid audience");
  const first = await backfillHouseCuts(db, "cuts-recovery", { audience: "public" }, "cuts-operator");
  expect(first.status).toBe("queued");
  expect(await backfillHouseCuts(db, "cuts-recovery", { audience: "public" }, "cuts-operator")).toEqual(first);
  await db.update(schema.houseCutJobs).set({ status: "ready" }).where(eq(schema.houseCutJobs.id, first.id));
  expect(await backfillHouseCuts(db, "cuts-recovery", { audience: "public" }, "cuts-operator")).toEqual({ ...first, status: "ready" });
});

test("backfill requires a completed visible game and keeps Werewolf audiences independent", async () => {
  const { backfillHouseCuts } = await import("../services/house-cut-recovery");
  await fixture();
  await db.insert(schema.games).values({ id: "cuts-wolf", slug: "cuts-wolf", gameKind: "werewolf", status: "completed", config: '{}' });
  expect((await readCutDiagnostics(db, "cuts-wolf", "cuts-operator")).map(row => row.audience)).toEqual(["mystery", "omniscient"]);
  await backfillHouseCuts(db, "cuts-wolf", { audience: "mystery" }, "cuts-operator");
  expect((await readCutDiagnostics(db, "cuts-wolf", "cuts-operator")).map(row => row.status)).toEqual(["queued", "missing"]);
  await db.update(schema.games).set({ status: "in_progress" }).where(eq(schema.games.id, "cuts-wolf"));
  await expect(backfillHouseCuts(db, "cuts-wolf", { audience: "omniscient" }, "cuts-operator")).rejects.toThrow("Completed game");
  await db.update(schema.games).set({ status: "completed", hiddenAt: new Date().toISOString() }).where(eq(schema.games.id, "cuts-wolf"));
  await expect(backfillHouseCuts(db, "cuts-wolf", { audience: "omniscient" }, "cuts-operator")).rejects.toThrow("Completed game");
});

async function completedInfluenceFixture(slug: string) {
  const { events, dialogue } = cutInfluenceFixture();
  const gameId = await insertGame(db, { id: events[0]!.gameId, slug, status: "completed" });
  const ownerEpoch = await insertOwner(db, gameId);
  await insertCanonicalEventRows(db, gameId, ownerEpoch, events);
  await db.insert(schema.transcripts).values(dialogue.map(entry => ({
    gameId,
    round: entry.round,
    phase: entry.phase,
    text: entry.text,
    timestamp: entry.timestamp,
    scope: entry.scope,
    speakerPlayerId: entry.speakerPlayerId,
    entrySequence: entry.entrySequence,
    dialogueKind: entry.dialogueKind,
  })));
  return { gameId, slug };
}

const emptyGenerate: NonNullable<Parameters<typeof runHouseCutJob>[1]> = async ({ source }) => ({
  report: await discoverCuts(
    source,
    async r => ({ decoded: { sourceHash: source.hash, windowId: r.window.id, candidates: [] }, kind: "fixture", costUsd: 0 }),
    { maxCalls: 64, maxInputBytesPerCall: 32_000, maxOutputTokensPerCall: 4_000 },
  ),
  selection: { sourceHash: source.hash, windowId: "selection", candidates: [] },
});

test("pre-dispatch failed jobs (no saved source or journal) can be recovered and run to ready", async () => {
  await fixture();
  const { gameId, slug } = await completedInfluenceFixture("cuts-pre-dispatch");
  const [failedJob] = await db.insert(schema.houseCutJobs).values({
    gameId,
    audience: "public",
    status: "failed",
    failure: "Discovery needs 45 calls; budget allows 40. No calls started.",
  }).returning();

  const [diag] = await readCutDiagnostics(db, slug, "cuts-operator");
  expect(diag).toMatchObject({
    status: "failed",
    action: "recover",
    blockedReason: null,
    spentUsd: 0,
    budgetUsd: 1,
    failure: "Discovery needs 45 calls; budget allows 40. No calls started.",
  });

  const input = { audience: "public" as const, expectedUpdatedAt: failedJob!.updatedAt.toISOString(), idempotencyKey: "pre-dispatch-retry" };
  expect((await recoverHouseCuts(db, slug, input, "cuts-operator")).status).toBe("queued");
  // Idempotent repeat with the same key returns queued without error.
  expect((await recoverHouseCuts(db, slug, input, "cuts-operator")).status).toBe("queued");

  const [queued] = await loadPayloads(db.select().from(schema.houseCutJobs).where(eq(schema.houseCutJobs.id, failedJob!.id)));
  expect(queued!.source).not.toBeNull();
  expect(queued!.journal!.recovery).toMatchObject({
    key: "pre-dispatch-retry",
    previous: null,
    failure: "Discovery needs 45 calls; budget allows 40. No calls started.",
    requestedBy: "cuts-operator",
  });
  expect(cutTrialSpend(queued!.journal!)).toBe(0);

  expect(await runHouseCutJob(db, emptyGenerate)).toBe(true);
  const [ready] = await loadPayloads(db.select().from(schema.houseCutJobs).where(eq(schema.houseCutJobs.id, failedJob!.id)));
  expect(ready!.status).toBe("ready");
  expect(ready!.publication).not.toBeNull();
});

test("half-missing source/journal state stays blocked from automatic recovery", async () => {
  const { job, input } = await fixture();
  await db.update(schema.houseCutJobs).set(await storeFields({ journal: null }, { journal: "json-gzip" })).where(eq(schema.houseCutJobs.id, job.id));
  const [diagMissingJournal] = await readCutDiagnostics(db, "cuts-recovery", "cuts-operator");
  expect(diagMissingJournal!.action).toBeNull();
  expect(diagMissingJournal!.blockedReason).toContain("missing");
  await expect(recoverHouseCuts(db, "cuts-recovery", input, "cuts-operator")).rejects.toThrow("missing");
});

test("recovering a failed job with a stale source snapshot refreshes the source while preserving prior spend", async () => {
  await fixture();
  const { gameId, slug } = await completedInfluenceFixture("cuts-stale-source");
  const staleSource = cutSource({
    game: { id: gameId, slug, kind: "influence" },
    audience: "public",
    cast: [{ id: "stale", name: "Stale" }],
    evidence: [],
    limitations: [],
  });
  const priorJournal = newCutTrialJournal(staleSource, 1);
  priorJournal.attempts.push({
    windowId: "window-1",
    reservedUsd: 0.05,
    intent: {
      coordinate: {
        actor: { name: "House", role: "producer" },
        action: "house_cut_discovery",
        semantic: { version: 1, kind: "house_cut_discovery", sourceHash: staleSource.hash, windowId: "window-1", editorialVersion: "old" },
      },
      attemptId: "prior-attempt",
      attemptOrdinal: 1,
      startedAt: "2026-11-01T00:00:00.000Z",
      preparedRequest: { transport: "openai.responses", providerProfileId: "openai", model: "gpt-6-luna", body: {} },
    },
    terminal: {
      coordinate: {
        actor: { name: "House", role: "producer" },
        action: "house_cut_discovery",
        semantic: { version: 1, kind: "house_cut_discovery", sourceHash: staleSource.hash, windowId: "window-1", editorialVersion: "old" },
      },
      attemptId: "prior-attempt",
      attemptOrdinal: 1,
      startedAt: "2026-11-01T00:00:00.000Z",
      completedAt: "2026-11-01T00:00:01.000Z",
      latencyMs: 1000,
      preparedRequest: { transport: "openai.responses", providerProfileId: "openai", model: "gpt-6-luna", body: {} },
      outcome: { kind: "rate_limit", retryable: true, message: "capacity" },
      disposition: "exhausted",
    },
  });
  const [staleJob] = await loadPayloads(db.insert(schema.houseCutJobs).values(await storeFields({
    gameId,
    audience: "public" as const,
    status: "failed" as const,
    failure: "Editorial source changed",
    source: staleSource,
    journal: priorJournal,
  }, { source: "json-gzip", journal: "json-gzip" })).returning());

  const input = { audience: "public" as const, expectedUpdatedAt: staleJob!.updatedAt.toISOString(), idempotencyKey: "refresh-stale-source" };
  expect((await recoverHouseCuts(db, slug, input, "cuts-operator")).status).toBe("queued");

  const [refreshed] = await loadPayloads(db.select().from(schema.houseCutJobs).where(eq(schema.houseCutJobs.id, staleJob!.id)));
  expect(refreshed!.source!.hash).not.toBe(staleSource.hash);
  expect(refreshed!.journal!.recovery!.previous).toEqual(priorJournal);
  expect(cutTrialSpend(refreshed!.journal!)).toBeCloseTo(0.05, 6);

  expect(await runHouseCutJob(db, emptyGenerate)).toBe(true);
  const [ready] = await loadPayloads(db.select().from(schema.houseCutJobs).where(eq(schema.houseCutJobs.id, staleJob!.id)));
  expect(ready!.status).toBe("ready");
});

test("GET /api/admin/games returns House Cuts status summary for completed visible games", async () => {
  await fixture();
  const { createAdminRoutes } = await import("../routes/admin");
  const { createSessionToken } = await import("../middleware/auth");
  const { seedRBAC } = await import("../db/rbac-seed");
  await seedRBAC(db);
  const [adminRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "admin"));
  await db.insert(schema.userRoles).values({ userId: "cuts-operator", roleId: adminRole!.id }).onConflictDoNothing();

  await db.insert(schema.games).values([
    { id: "admin-ready", slug: "admin-ready", gameKind: "influence", status: "completed", config: '{"visibility":"public"}' },
    { id: "admin-missing", slug: "admin-missing", gameKind: "influence", status: "completed", config: '{"visibility":"public"}' },
    { id: "admin-queued", slug: "admin-queued", gameKind: "influence", status: "completed", config: '{"visibility":"public"}' },
    { id: "admin-hidden", slug: "admin-hidden", gameKind: "influence", status: "completed", hiddenAt: new Date().toISOString(), config: '{"visibility":"public"}' },
    { id: "admin-live", slug: "admin-live", gameKind: "influence", status: "in_progress", config: '{"visibility":"public"}' },
  ]);
  await db.insert(schema.houseCutJobs).values([
    { gameId: "admin-ready", audience: "public", status: "ready" },
    { gameId: "admin-queued", audience: "public", status: "queued" },
  ]);

  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "cuts-admin-list-test-secret";
  try {
    const app = createAdminRoutes(db);
    const token = await createSessionToken("cuts-operator", { roles: ["admin"] });
    const res = await app.request("/api/admin/games?limit=20", { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    const games = await res.json() as Array<{ id: string; houseCuts?: { ready: number; failed: number; pending: number; missing: number } }>;
    const byId = new Map(games.map(g => [g.id, g]));
    expect(byId.get("cuts-recovery")?.houseCuts).toEqual({ ready: 0, failed: 1, pending: 0, missing: 0 });
    expect(byId.get("admin-ready")?.houseCuts).toEqual({ ready: 1, failed: 0, pending: 0, missing: 0 });
    expect(byId.get("admin-missing")?.houseCuts).toEqual({ ready: 0, failed: 0, pending: 0, missing: 1 });
    expect(byId.get("admin-queued")?.houseCuts).toEqual({ ready: 0, failed: 0, pending: 1, missing: 0 });
    expect(byId.get("admin-hidden")?.houseCuts).toBeUndefined();
    expect(byId.get("admin-live")?.houseCuts).toBeUndefined();
  } finally {
    if (previous === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previous;
  }
});
