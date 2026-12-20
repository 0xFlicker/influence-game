import { grantTestAuthority } from "./rbac-fixtures.js";
import { adoptDurableGameRunOwner } from "../services/game-ownership.js";
import { createSessionToken } from "../middleware/auth.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { GameState, Phase, type DurableGameTurnSnapshotV1 } from "@influence/engine";
import { planVisualScene } from "@influence/engine/visual-scene-plan";
import { VISUAL_HOUSE_STYLE, VISUAL_ROOMS, visualRoomBackgroundKey, visualRoomDefinition } from "@influence/engine/visual-mode";
import { storeFields } from "../services/payload-storage.js";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { insertOwner, insertCanonicalEventRows } from "./durable-run-test-utils.js";
import { previewFinalsRebuild } from "../services/visual-rebuild-preview.js";
import { hashCanonicalEvent } from "../services/game-events.js";
import { initialGameTranscriptStateValues } from "../services/transcript-capture.js";
import { createInitialGameExecutionStateV1, initializeGameExecutionAuthority } from "../services/game-turn-commit.js";
import { createVisualGameRuntime } from "../services/visual-game-runtime.js";
import { prepareVisualGameAssets } from "../services/visual-game-assets.js";
import { visualExecutionBoundaryGuard } from "../services/visual-execution-boundary.js";
import { reserveVisualRender } from "../services/visual-render-journal.js";
import { pauseForVisualRepair, readGameVisualImageConfig, resumeVisualGame, setVisualFailurePolicy, VisualPreparationBlocked } from "../services/visual-policy.js";
import { readVisualOperationEvents, recordVisualOperationEvent } from "../services/visual-diagnostics.js";
import { readVisualProductionExport } from "../services/visual-production-export.js";
import { acceptVisualScene, prepareVisualScene, storeVisualArtifact } from "../services/visual-scene-store.js";
import { prepareVisualRepair } from "../services/visual-repair.js";
import { createVisualRoutes } from "../routes/visual.js";
import { renderPlannedVisualScene } from "../services/visual-scene-renderer.js";
let db: DrizzleDB, snapshot: DurableGameTurnSnapshotV1, ownerEpoch: string, png: Buffer;
let calls: number;
const originalFetch = globalThis.fetch;
const originalKey = process.env.OPENAI_API_KEY;
const originalGemini = process.env.GEMINI_API_KEY;
beforeEach(async () => {
  db = await setupTestDB();
  process.env.OPENAI_API_KEY = "test"; process.env.GEMINI_API_KEY = "test"; calls = 0;
  await db.insert(schema.games).values({ id: "visual-ops", slug: "visual-ops", status: "in_progress", config: JSON.stringify({ visualMode: true }) });
  ownerEpoch = await insertOwner(db, "visual-ops", { expiresAt: "2099-01-01T00:00:00.000Z" });
  await db.insert(schema.gameTranscriptStates).values(initialGameTranscriptStateValues("visual-ops"));
  const execution = createInitialGameExecutionStateV1({ gameId: "visual-ops", ownerEpoch, xstateSnapshot: { value: "lobby" }, cursor: { version: 1, kind: "phase_enter", actor: "lobby" } });
  await initializeGameExecutionAuthority(db, execution);
  png = await sharp({ create: { width: 256, height: 256, channels: 3, background: "#ddccaa" } }).png().toBuffer();
  const artifact = await storeVisualArtifact(db, "visual-ops", png);
  const cast = [{ id: "p1", name: "Arden", referenceArtifactId: artifact, performanceInstructions: "Quiet" }];
  await db.insert(schema.visualGameAssets).values({ gameId: "visual-ops", profiles: [], cast, portraits: {}, backgrounds: Object.fromEntries(Object.values(VISUAL_ROOMS).map((room) => [visualRoomBackgroundKey(room.id, room.version), artifact])), status: "ready" });
  snapshot = { version: 1, execution, canonicalEvents: [...new GameState(cast, { gameId: "visual-ops" }).getCanonicalEvents()], transcriptEntries: [] };
  globalThis.fetch = Object.assign(async () => { calls++; return Response.json({ error: { code: "invalid_api_key", message: "Test credential rejected" } }, { status: 401 }); }, { preconnect: originalFetch.preconnect });
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = originalKey;
  if (originalGemini === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = originalGemini;
});
const runtime = () => createVisualGameRuntime(db, "visual-ops", ownerEpoch);

test.each([
  ["judgment_opening", Phase.OPENING_STATEMENTS, "getOpeningStatement"],
  ["judgment_jury_questions", Phase.JURY_QUESTIONS, "getJuryAnswer"],
  ["judgment_closing", Phase.CLOSING_ARGUMENTS, "getClosingArgument"],
] as const)("%s reuses the five-person Finals scene and supplies both finalists without pausing", async (actor, phase, method) => {
  const [assets] = await db.select().from(schema.visualGameAssets);
  const referenceArtifactId = assets!.cast[0]!.referenceArtifactId;
  const cast = Array.from({ length: 6 }, (_, index) => ({ id: `p${index + 1}`, name: `Player ${index + 1}`, referenceArtifactId, performanceInstructions: "Quiet" }));
  const gameState = new GameState(cast, { gameId: "visual-ops" });
  for (const member of cast.slice(2)) gameState.eliminatePlayer(member.id);
  gameState.setEndgameStage("judgment");
  snapshot.canonicalEvents = [...gameState.getCanonicalEvents()];
  snapshot.execution.xstateSnapshot = { value: actor };
  snapshot.execution.cursor = { version: 1, kind: "phase_enter", actor };
  await db.update(schema.gameExecutionStates).set({ xstateSnapshot: snapshot.execution.xstateSnapshot, executionCursor: snapshot.execution.cursor }).where(eq(schema.gameExecutionStates.gameId, "visual-ops"));
  await db.update(schema.visualGameAssets).set({ cast }).where(eq(schema.visualGameAssets.gameId, "visual-ops"));
  await setVisualFailurePolicy(db, "visual-ops", "require_visuals", "operator");
  const expectedIds = ["p1", "p2", "p4", "p5", "p6"];
  const plan = planVisualScene({ roomId: "finals", backgroundArtifactId: referenceArtifactId, cast: cast.filter((member) => expectedIds.includes(member.id)),
    roles: { p1: "finalist", p2: "finalist", p4: "juror", p5: "juror", p6: "juror" } });
  const planned = await prepareVisualScene(db, { gameId: "visual-ops", boundarySequence: 0, plan });
  const scene = await acceptVisualScene(db, { sceneId: planned.id, planHash: planned.planHash, imageArtifactId: referenceArtifactId,
    anchors: expectedIds.map((playerId, index) => ({ playerId, label: index + 1, confidence: "clear", head: { x: index * 0.18, y: 0.2, width: 0.1, height: 0.1 } })) });
  const visual = runtime();
  await visual.prepareVisualBoundary!(snapshot);
  for (const finalist of cast.slice(0, 2)) {
    const context = await visual.prepareVisualTurn!({ context: { gameId: "visual-ops", selfId: finalist.id, selfName: finalist.name, round: 1, phase,
      endgameStage: "judgment", alivePlayers: cast.slice(0, 2), jury: gameState.jury.slice(1), publicMessages: [], mingleMessages: [] },
      method, turnId: `turn-${finalist.id}`, committedHeads: snapshot.execution.heads, committedCursor: snapshot.execution.cursor });
    expect(context.room?.scene.id).toBe(scene.id);
    expect(context.room?.scene.participantIds).toEqual(expectedIds);
    expect(context.room?.scene.annotatedImageUrl).toStartWith("influence-image:");
  }
  expect(calls).toBe(0);
  expect((await db.select().from(schema.games))[0]?.status).toBe("in_progress");
});

test("Best effort continues, retains evidence and does not reset its budget on restart", async () => {
  const events = await runtime().prepareVisualBoundary!(snapshot);
  expect(events?.some((event) => event.outcome === "portraits")).toBe(true);
  expect((await db.select().from(schema.games))[0]?.status).toBe("in_progress");
  const paidCalls = calls;
  await runtime().prepareVisualBoundary!(snapshot);
  expect(calls).toBe(paidCalls);
  const exported = await readVisualProductionExport(db, "visual-ops");
  expect(exported.policy).toBe("best_effort");
  expect(exported.accounting.attempts[0]?.receipt?.failure?.responseBody).toContain("invalid_api_key");
  expect(exported.accounting.attempts[0]?.request).toHaveProperty("prompt");
  expect(exported.metrics.find((metric) => metric.provider === "google")?.failed).toBeGreaterThan(0);
  const accepted = new GameState([], { gameId: "visual-ops" });
  for (const event of events ?? []) accepted.recordVisualOperation(event);
  const replay = GameState.fromCanonicalEvents(accepted.getCanonicalEvents());
  expect(replay.getCanonicalEvents().filter((event) => event.type === "visual.operation_recorded")).toHaveLength(events?.length ?? 0);
  const repeated = await runtime().prepareVisualBoundary!({ ...snapshot, canonicalEvents: [...snapshot.canonicalEvents, ...accepted.getCanonicalEvents().filter((event) => event.type === "visual.operation_recorded")] });
  expect(repeated).toEqual([]);
});

test("rebuilds an unused incorrect Finals plan at the same boundary, preserving evidence and fencing old results", async () => {
  const [assets] = await db.select().from(schema.visualGameAssets);
  const artifact = assets!.cast[0]!.referenceArtifactId;
  const cast = Array.from({ length: 6 }, (_, index) => ({ id: `p${index + 1}`, name: `Player ${index + 1}`, referenceArtifactId: artifact, performanceInstructions: "Quiet" }));
  const state = new GameState(cast, { gameId: "visual-ops" });
  for (const member of cast.slice(2)) state.eliminatePlayer(member.id);
  state.setEndgameStage("judgment");
  const events = [...state.getCanonicalEvents()];
  await insertCanonicalEventRows(db, "visual-ops", ownerEpoch, events);
  const last = events.at(-1)!;
  snapshot.canonicalEvents = events;
  snapshot.execution.heads.eventSequence = last.sequence;
  snapshot.execution.heads.eventHash = hashCanonicalEvent(last);
  snapshot.execution.xstateSnapshot = { value: "judgment_opening" };
  snapshot.execution.cursor = { version: 1, kind: "phase_enter", actor: "judgment_opening" };
  await db.update(schema.gameExecutionStates).set({ eventHeadSequence: last.sequence, eventHeadHash: hashCanonicalEvent(last), xstateSnapshot: snapshot.execution.xstateSnapshot, executionCursor: snapshot.execution.cursor }).where(eq(schema.gameExecutionStates.gameId, "visual-ops"));
  await db.update(schema.visualGameAssets).set({ cast }).where(eq(schema.visualGameAssets.gameId, "visual-ops"));
  const wrong = await prepareVisualScene(db, { gameId: "visual-ops", boundarySequence: 0, plan: planVisualScene({ roomId: "finals", backgroundArtifactId: artifact, cast }) });
  const anchors = cast.map((member, index) => ({ playerId: member.id, label: index + 1, confidence: "clear" as const, head: { x: index * 0.15, y: 0.2, width: 0.1, height: 0.1 } }));
  await acceptVisualScene(db, { sceneId: wrong.id, planHash: wrong.planHash, imageArtifactId: artifact, anchors });
  await setVisualFailurePolicy(db, "visual-ops", "require_visuals", "operator");
  await pauseForVisualRepair(db, new VisualPreparationBlocked("Participant mismatch", snapshot));
  const preview = await previewFinalsRebuild(db, "visual-ops", wrong.id);
  expect(preview.expectedParticipants.map((p) => p.id)).toEqual(["p1", "p2", "p4", "p5", "p6"]);
  expect(preview.extraIds).toEqual(["p3"]);
  const request = { gameId: "visual-ops", sceneId: wrong.id, expectedRevision: 0, mode: "rebuild" as const, operatorId: "operator", previewHash: preview.previewHash };
  await db.update(schema.gameExecutionStates).set({ dialogueHeadSequence: 1 }).where(eq(schema.gameExecutionStates.gameId, "visual-ops"));
  await expect(prepareVisualRepair(db, request)).rejects.toThrow("unused scene");
  expect((await db.select().from(schema.visualScenes))[0]?.planHash).toBe(wrong.planHash);
  await db.update(schema.gameExecutionStates).set({ dialogueHeadSequence: 0 }).where(eq(schema.gameExecutionStates.gameId, "visual-ops"));
  await expect(prepareVisualRepair(db, { ...request, previewHash: "stale" })).rejects.toThrow("preview changed");
  await prepareVisualRepair(db, request);
  expect(calls).toBe(0);
  await expect(prepareVisualRepair(db, request)).rejects.toThrow("revision changed");
  await expect(acceptVisualScene(db, { sceneId: wrong.id, planHash: wrong.planHash, renderRevision: 0, imageArtifactId: artifact, anchors })).rejects.toThrow("does not match");
  const [repaired] = await db.select().from(schema.visualScenes);
  expect(repaired!.renderRevision).toBe(1);
  expect(repaired!.plan.cast).toHaveLength(5);
  const audit = (await readVisualOperationEvents(db, "visual-ops")).find((row) => row.evidence?.repair);
  expect(audit?.evidence?.repair?.before).toMatchObject({ imageArtifactId: artifact, planHash: wrong.planHash, renderRevision: 0 });
  // Restarted preparation computes exactly the stored replacement plan, without changing the boundary.
  await resumeVisualGame(db, "visual-ops", "operator");
  const adopted = await adoptDurableGameRunOwner(db, "visual-ops", { processId: "rebuild-worker" });
  expect(adopted.ok).toBe(true);
  if (!adopted.ok) throw new Error(adopted.error);
  ownerEpoch = adopted.claim.ownerEpoch;
  snapshot.execution = adopted.claim.executionState;
  const ids = preview.expectedParticipants.map((member) => member.id);
  globalThis.fetch = Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
    calls++;
    if (String(url).includes("/v1beta/interactions") || String(url).includes("/v1/interactions")) {
      return Response.json({
        id: "int_ops_rebuild",
        status: "completed",
        steps: [{ type: "model_output", content: [{ type: "image", mime_type: "image/png", data: png.toString("base64") }] }],
        usage: { total_output_tokens: 1680 },
      });
    }
    if (String(url).includes("/images/")) return Response.json({ data: [{ b64_json: png.toString("base64") }] });
    const properties = JSON.parse(String(init?.body)).text.format.schema.properties;
    const groupIds: string[] = (properties.identities ?? properties.matches ?? properties.anchors).items.properties.playerId.enum;
    const output = properties.identities ? { count: groupIds.length, identities: groupIds.map((playerId) => ({ playerId, confidence: "clear" })) }
      : properties.matches ? { count: groupIds.length, matches: groupIds.map((playerId, index) => ({ playerId, label: index + 1, confidence: "clear" })) }
      : { count: groupIds.length, anchors: groupIds.map((playerId, index) => ({ playerId, label: index + 1, confidence: "clear", head: { x: index * 0.18, y: 0.2, width: 0.1, height: 0.1 } })) };
    return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(output) }] }] });
  }, { preconnect: originalFetch.preconnect });
  const resumed = runtime();
  await resumed.prepareVisualBoundary!(snapshot);
  expect((await db.select().from(schema.visualScenes))[0]?.status).toBe("ready");
  expect((await db.select().from(schema.gameExecutionStates))[0]?.committedTurnSequence).toBe(0);
  for (const finalist of cast.slice(0, 2)) {
    const context = await resumed.prepareVisualTurn!({ context: { gameId: "visual-ops", selfId: finalist.id, selfName: finalist.name,
      round: state.round, phase: Phase.OPENING_STATEMENTS, endgameStage: "judgment", alivePlayers: cast.slice(0, 2), jury: state.jury.slice(1), publicMessages: [], mingleMessages: [] },
      method: "getOpeningStatement", turnId: `repaired-${finalist.id}`, committedHeads: snapshot.execution.heads, committedCursor: snapshot.execution.cursor });
    expect(context.room?.scene.participantIds).toEqual(ids);
    expect(context.room?.scene.annotatedImageUrl).toStartWith("influence-image:");
  }
});

test("Require visuals pauses at the unchanged durable boundary and explicitly resumes", async () => {
  await setVisualFailurePolicy(db, "visual-ops", "require_visuals", "operator");
  let failure: VisualPreparationBlocked | undefined;
  try { await runtime().prepareVisualBoundary!(snapshot); } catch (error) { if (error instanceof VisualPreparationBlocked) failure = error; else throw error; }
  expect(failure).toBeDefined();
  await pauseForVisualRepair(db, failure!);
  expect((await db.select().from(schema.games))[0]?.status).toBe("suspended");
  expect((await db.select().from(schema.gameExecutionStates))[0]?.committedTurnSequence).toBe(0);
  expect((await db.select().from(schema.gameRunOwners))[0]?.status).toBe("expired");
  await setVisualFailurePolicy(db, "visual-ops", "best_effort", "operator");
  expect((await db.select().from(schema.games))[0]?.status).toBe("suspended");
  await resumeVisualGame(db, "visual-ops", "operator");
  expect((await db.select().from(schema.games))[0]?.status).toBe("in_progress");
  expect((await db.select().from(schema.gameExecutionStates))[0]?.committedTurnSequence).toBe(0);
  expect((await readVisualOperationEvents(db, "visual-ops")).map((row) => row.event.kind)).toContain("resumed");
  await expect(resumeVisualGame(db, "visual-ops", "operator")).rejects.toThrow("not paused");
  const adopted = await adoptDurableGameRunOwner(db, "visual-ops", { processId: "review-worker" });
  expect(adopted.ok).toBe(true);
  if (!adopted.ok) throw new Error(adopted.error);
  expect(adopted.claim.ownerEpoch).not.toBe(ownerEpoch);
  expect(adopted.claim.executionState.cursor).toEqual(snapshot.execution.cursor);
  expect(adopted.claim.executionState.heads).toEqual(snapshot.execution.heads);

});

test("changing to Best effort while a request is in flight prevents championship suspension", async () => {
  await setVisualFailurePolicy(db, "visual-ops", "require_visuals", "operator");
  const failure = new VisualPreparationBlocked("Image failed", snapshot);
  await setVisualFailurePolicy(db, "visual-ops", "best_effort", "operator");
  await pauseForVisualRepair(db, failure);
  expect((await db.select().from(schema.games))[0]?.status).toBe("in_progress");
});

test("stale owners cannot pause games and unrelated suspensions cannot be resumed by visual controls", async () => {
  await setVisualFailurePolicy(db, "visual-ops", "require_visuals", "operator");
  await db.update(schema.gameRunOwners).set({ status: "revoked" }).where(eq(schema.gameRunOwners.ownerEpoch, ownerEpoch));
  await expect(pauseForVisualRepair(db, new VisualPreparationBlocked("Image failed", snapshot))).rejects.toThrow("active");
  await db.update(schema.games).set({ status: "suspended" }).where(eq(schema.games.id, "visual-ops"));
  await expect(resumeVisualGame(db, "visual-ops", "operator")).rejects.toThrow("not owned");
});

test("rejected composition retains exact evidence and can be reverified without another image charge", async () => {
  let valid = false, imageCalls = 0;
  globalThis.fetch = Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes("/v1beta/interactions") || String(url).includes("/v1/interactions")) {
      imageCalls++;
      return Response.json({
        id: "int_ops_reverify",
        status: "completed",
        steps: [{ type: "model_output", content: [{ type: "image", mime_type: "image/png", data: png.toString("base64") }] }],
        usage: { total_output_tokens: 1680 },
      });
    }
    if (String(url).includes("/images/")) { imageCalls++; return Response.json({ data: [{ b64_json: png.toString("base64") }] }); }
    const body = JSON.parse(String(init?.body));
    const properties = body.text.format.schema.properties;
    const output = properties.identities ? { count: valid ? 1 : 2, identities: [{ playerId: "p1", confidence: "clear" }] }
      : properties.matches ? { count: 1, matches: [{ playerId: "p1", label: 1, confidence: "clear" }] }
      : { ...(properties.missingParticipantIds ? { missingParticipantIds: [] } : {}), count: valid ? 1 : 2, anchors: [{ playerId: "p1", label: 1, confidence: "clear", head: { x: .2, y: .2, width: .1, height: .1 } }] };
    return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(output) }] }] });
  }, { preconnect: originalFetch.preconnect });
  await runtime().prepareVisualBoundary!(snapshot);
  const [scene] = await db.select().from(schema.visualScenes);
  expect(scene?.status).toBe("failed"); expect(scene?.candidateArtifactId).toBeTruthy();
  const before = imageCalls;
  expect((await readVisualProductionExport(db, "visual-ops")).accounting.attempts.some((attempt) => attempt.receipt?.failure?.responseBody?.includes('\\"count\\":2'))).toBe(true);
  await setVisualFailurePolicy(db, "visual-ops", "require_visuals", "operator");
  await pauseForVisualRepair(db, new VisualPreparationBlocked("Identity mismatch", snapshot));
  await prepareVisualRepair(db, { gameId: "visual-ops", sceneId: scene!.id, expectedRevision: scene!.renderRevision, mode: "verify", operatorId: "operator" });
  await expect(prepareVisualRepair(db, { gameId: "visual-ops", sceneId: scene!.id, expectedRevision: scene!.renderRevision, mode: "verify", operatorId: "operator" })).rejects.toThrow("revision changed");
  const [repaired] = await db.select().from(schema.visualScenes);
  valid = true;
  expect((await renderPlannedVisualScene(db, repaired!)).status).toBe("ready");
  expect(imageCalls).toBe(before);
});

test("durable diagnostics are idempotent and private routes reject unauthenticated access", async () => {
  await Promise.all([1, 2].map(() => recordVisualOperationEvent(db, "visual-ops", "same-key", { kind: "failure", outcome: "failed", message: "Preserved" })));
  expect(await readVisualOperationEvents(db, "visual-ops")).toHaveLength(1);
  const app = createVisualRoutes(db);
  expect((await app.request("/api/admin/games/visual-ops/visual")).status).toBe(401);
  expect((await app.request("/api/admin/games/visual-ops/visual/evidence/artifact/anything")).status).toBe(401);
  expect((await app.request("/api/admin/games/visual-ops/visual/control", { method: "POST", body: JSON.stringify({ action: "resume" }) })).status).toBe(401);
});


test("read-only admins can inspect evidence but cannot change policy or resume", async () => {
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "visual-ops-test-only";
  try {
    await db.insert(schema.users).values({ id: "read-only-reviewer", displayName: "Reviewer" });
    await grantTestAuthority(db, "read-only-reviewer", ["view_admin"]);
    const token = await createSessionToken("read-only-reviewer", { roles: ["admin"], permissions: ["view_admin"] });
    const app = createVisualRoutes(db);
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    expect((await app.request("/api/admin/games/visual-ops/visual", { headers })).status).toBe(200);
    const response = await app.request("/api/admin/games/visual-ops/visual/control", { method: "POST", headers, body: JSON.stringify({ action: "policy", policy: "require_visuals" }) });
    expect(response.status).toBe(403);
    expect((await readVisualProductionExport(db, "visual-ops")).policy).toBe("best_effort");
  } finally {
    if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret;
  }
});

test("viewer exposes only frozen full-body cast art, not annotations or other private artifacts", async () => {
  const app = createVisualRoutes(db);
  const [assets] = await db.select().from(schema.visualGameAssets);
  const body = assets!.cast[0]!.referenceArtifactId;
  const privateArtifact = await storeVisualArtifact(db, "visual-ops", await sharp({ create: { width: 32, height: 32, channels: 3, background: "#000000" } }).png().toBuffer());
  await db.update(schema.visualGameAssets).set({ cast: [...assets!.cast, { id: "fallback", name: "Fallback", referenceArtifactId: privateArtifact, portraitFallback: true, performanceInstructions: "private" }] }).where(eq(schema.visualGameAssets.gameId, "visual-ops"));
  const response = await app.request("/api/games/visual-ops/visual");
  const payload = await response.json() as { fullBodies: Record<string, string> };
  expect(payload.fullBodies).toEqual({ p1: `/api/games/visual-ops/visual/artifacts/${body}` });
  expect(JSON.stringify(payload)).not.toContain("performanceInstructions");
  expect((await app.request(payload.fullBodies.p1!)).status).toBe(200);
  expect((await app.request(`/api/games/visual-ops/visual/artifacts/${privateArtifact}`)).status).toBe(404);
  expect(calls).toBe(0);
});

test("games without generated scenes return full-body art from the game-start profile", async () => {
  await db.insert(schema.games).values({ id: "body-only", slug: "body-only", status: "completed", config: "{}" });
  await db.insert(schema.gamePlayers).values({ id: "frozen-player", gameId: "body-only", persona: JSON.stringify({ name: "Frozen", fullBodyReferenceUrl: "/immutable-body.png" }), agentConfig: "{}" });
  const payload = await (await createVisualRoutes(db).request("/api/games/body-only/visual")).json();
  expect(payload).toMatchObject({ enabled: false, fullBodies: { "frozen-player": "/immutable-body.png" }, scenes: [] });
  expect(calls).toBe(0);
});

test("head positions follow the frozen image, and are dropped when a different prepared artifact is selected", async () => {
  const rect = { x: .35, y: .06, width: .2, height: .15 };
  await db.insert(schema.gamePlayers).values({ id: "head-player", gameId: "visual-ops", persona: JSON.stringify({ fullBodyReferenceUrl: "/frozen-body.png", headPosition: {
    sourceUrl: "/frozen-body.png", sourceHash: "a".repeat(64), sourceWidth: 1024, sourceHeight: 1536, rect, confirmation: { userId: "owner", at: "2026-09-22" },
  } }), agentConfig: "{}" });
  const app = createVisualRoutes(db);
  expect((await (await app.request("/api/games/visual-ops/visual")).json() as { fullBodyHeads: unknown }).fullBodyHeads).toEqual({ "head-player": rect });
  const body = await storeVisualArtifact(db, "visual-ops", png);
  await db.insert(schema.visualGameAssets).values({ gameId: "visual-ops", profiles: [], cast: [{ id: "head-player", name: "Head", referenceArtifactId: body, performanceInstructions: "" }] }).onConflictDoUpdate({ target: schema.visualGameAssets.gameId, set: { cast: [{ id: "head-player", name: "Head", referenceArtifactId: body, performanceInstructions: "" }] } });
  const result = await (await app.request("/api/games/visual-ops/visual")).json() as { fullBodies: Record<string, string>; fullBodyHeads: unknown };
  expect(result.fullBodies["head-player"]).toContain(body);
  expect(result.fullBodyHeads).toEqual({});
  expect(JSON.stringify(result)).not.toContain("confirmation");
});

test("a fully marked published correction repairs a failed required scene at the next boundary without another render", async () => {
  const { controlVisualMedia } = await import("../services/visual-media-repair.js");
  const [assets] = await db.select().from(schema.visualGameAssets);
  const imageArtifactId = assets!.backgrounds.lobby!;
  const scene = await prepareVisualScene(db, { gameId: "visual-ops", boundarySequence: 0,
    plan: planVisualScene({ roomId: "lobby", backgroundArtifactId: imageArtifactId, cast: assets!.cast }) });
  await db.update(schema.visualScenes).set({ status: "failed", renderRevision: 1, candidateArtifactId: imageArtifactId, failure: "Rejected identity" }).where(eq(schema.visualScenes.id, scene.id));
  const review = await controlVisualMedia(db, "visual-ops", "operator", { action: "review", sceneId: scene.id, requestId: "mark", expectedVersion: 0,
    review: { expectedRevision: 1, planHash: scene.planHash, mode: "scene", shots: [{ sourceId: `artifact:${imageArtifactId}`, role: "overview", participantIds: ["p1"], visibleParticipantIds: ["p1"],
      anchors: [{ playerId: "p1", label: 1, confidence: "clear", head: { x: .2, y: .2, width: .1, height: .1 } }], pointers: [] }] } });
  expect(review.accepted).toBe(true);
  await controlVisualMedia(db, "visual-ops", "operator", { action: "publish", sceneId: scene.id, requestId: "publish-mark", expectedVersion: 1, versionId: review.versionId!, expectedPublication: 0 });
  await setVisualFailurePolicy(db, "visual-ops", "require_visuals", "operator");
  const visual = runtime();
  await visual.prepareVisualBoundary!(snapshot);
  expect(calls).toBe(0);
  const result = await visual.prepareVisualTurn!({ context: { gameId: "visual-ops", selfId: "p1", selfName: "Arden", round: 1, phase: Phase.LOBBY, alivePlayers: [{ id: "p1", name: "Arden" }], publicMessages: [], mingleMessages: [] },
    method: "getLobbyMessage", turnId: "corrected-turn", committedHeads: snapshot.execution.heads, committedCursor: snapshot.execution.cursor });
  expect(result.room?.scene.visibleParticipantIds).toEqual(["p1"]);
  expect((await db.select().from(schema.visualScenes))[0]?.status).toBe("failed");
});

test("visual control updates fallback configuration, rejects same-provider fallback, and exports saved values", async () => {
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "visual-ops-fallback-test";
  try {
    await db.insert(schema.users).values({ id: "fallback-operator", displayName: "Operator" });
    await grantTestAuthority(db, "fallback-operator", ["view_admin", "start_game"]);
    const token = await createSessionToken("fallback-operator", { roles: ["admin"], permissions: ["view_admin", "start_game"] });
    const app = createVisualRoutes(db);
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    expect(await readVisualProductionExport(db, "visual-ops")).toMatchObject({
      visualImageModel: "google:gemini-nano-banana-3",
      visualFallbackImageModel: "openai:gpt-image-2.6",
      visualFallbackTrigger: "availability_and_moderation",
    });

    // Reject same-provider fallback (primary is google:gemini-nano-banana-3).
    const sameProvider = await app.request("/api/admin/games/visual-ops/visual/control", {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "fallback", model: "google:gemini-3-pro-image" }),
    });
    expect(sameProvider.status).toBe(409);

    // Update to OpenAI GPT Image 2.6 fallback on outages only.
    const updated = await app.request("/api/admin/games/visual-ops/visual/control", {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "fallback", model: "openai:gpt-image-2.6", trigger: "availability_only" }),
    });
    expect(updated.status).toBe(200);
    expect(await readVisualProductionExport(db, "visual-ops")).toMatchObject({
      visualFallbackImageModel: "openai:gpt-image-2.6",
      visualFallbackTrigger: "availability_only",
    });

    // Disable fallback explicitly with "none".
    const disabled = await app.request("/api/admin/games/visual-ops/visual/control", {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "fallback", model: "none" }),
    });
    expect(disabled.status).toBe(200);
    expect(await readVisualProductionExport(db, "visual-ops")).toMatchObject({
      visualFallbackImageModel: "none",
      visualFallbackTrigger: "availability_only",
    });
    expect((await readVisualOperationEvents(db, "visual-ops")).some((row) => row.event.message.includes("set visual fallback"))).toBe(true);
  } finally {
    if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret;
  }
});

test("resuming an interrupted v1 Tribunal boundary reuses its frozen v1 plan, v1 background and framing, while new boundaries adopt v2 with a distinct v2 background", async () => {
  const [assets] = await db.select().from(schema.visualGameAssets);
  const v1BgPng = await sharp({ create: { width: 256, height: 144, channels: 3, background: "#443322" } }).png().toBuffer();
  const v2BgPng = await sharp({ create: { width: 256, height: 144, channels: 3, background: "#1f2428" } }).png().toBuffer();
  const v1BgArtifact = await storeVisualArtifact(db, "visual-ops", v1BgPng);
  // Start with a COLD v2 library so resuming boundary 0 proves zero v2 dispatches occur before advancing.
  await db.delete(schema.visualRoomLibrary).where(and(eq(schema.visualRoomLibrary.roomId, "tribunal"), eq(schema.visualRoomLibrary.version, 2)));
  // Simulate an upgraded game whose visual_game_assets only has the frozen v1 "tribunal" key (no "tribunal:v2" yet).
  const legacyBackgrounds: NonNullable<typeof assets>["backgrounds"] = { ...assets!.backgrounds, tribunal: v1BgArtifact };
  delete legacyBackgrounds["tribunal:v2"];
  const cast = [
    { id: "p1", name: "Arden", referenceArtifactId: assets!.cast[0]!.referenceArtifactId, performanceInstructions: "Quiet" },
    { id: "p2", name: "Bram", referenceArtifactId: assets!.cast[0]!.referenceArtifactId, performanceInstructions: "Tense" },
    { id: "p3", name: "Cora", referenceArtifactId: assets!.cast[0]!.referenceArtifactId, performanceInstructions: "Composed" },
  ];
  const gameState = new GameState(cast, { gameId: "visual-ops" });
  gameState.setEndgameStage("tribunal");
  snapshot.canonicalEvents = [...gameState.getCanonicalEvents()];
  snapshot.execution.xstateSnapshot = { value: "tribunal_accusation" };
  snapshot.execution.cursor = { version: 1, kind: "phase_enter", actor: "tribunal_accusation" };
  await db.update(schema.gameExecutionStates).set({ xstateSnapshot: snapshot.execution.xstateSnapshot, executionCursor: snapshot.execution.cursor }).where(eq(schema.gameExecutionStates.gameId, "visual-ops"));
  await db.update(schema.visualGameAssets).set({ cast, backgrounds: legacyBackgrounds }).where(eq(schema.visualGameAssets.gameId, "visual-ops"));
  await setVisualFailurePolicy(db, "visual-ops", "require_visuals", "operator");

  // Persist an interrupted (preparing) roomVersion: 1 Tribunal scene at boundarySequence 0 referencing v1BgArtifact.
  const v1Plan = {
    version: 1 as const,
    roomId: "tribunal" as const,
    roomVersion: 1,
    backgroundArtifactId: v1BgArtifact,
    cast,
    placements: [
      { playerId: "p1", sectionId: "listeners", position: "left seat", role: "participant" as const },
      { playerId: "p2", sectionId: "listeners", position: "center seat", role: "participant" as const },
      { playerId: "p3", sectionId: "address", position: "left seat", role: "addressing" as const },
    ],
    allianceGroups: [],
    cues: [],
  };
  const persistedV1 = await prepareVisualScene(db, { gameId: "visual-ops", boundarySequence: 0, plan: v1Plan });
  expect(persistedV1.status).toBe("preparing");

  const prompts: string[] = [];
  const pngBase64 = png.toString("base64");
  globalThis.fetch = Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
    calls++;
    const bodyText = typeof init?.body === "string" ? init.body : "";
    if (String(url).includes("/v1beta/interactions") || String(url).includes("/v1/interactions")) {
      const collectText = (value: unknown): string => {
        if (typeof value === "string") return value;
        if (Array.isArray(value)) return value.map(collectText).join("\n");
        if (value && typeof value === "object") {
          return Object.entries(value)
            .filter(([key]) => key !== "data")
            .map(([, val]) => collectText(val))
            .join("\n");
        }
        return "";
      };
      prompts.push(collectText(JSON.parse(bodyText)));
      return Response.json({
        id: `int_tribunal_${calls}`,
        status: "completed",
        steps: [{ type: "model_output", content: [{ type: "image", mime_type: "image/png", data: pngBase64 }] }],
        usage: { total_output_tokens: 1680 },
      });
    }
    if (String(url).includes("/images/")) return Response.json({ data: [{ b64_json: pngBase64 }] });
    const properties = JSON.parse(bodyText).text.format.schema.properties;
    const groupIds: string[] = (properties.identities ?? properties.matches ?? properties.anchors).items.properties.playerId.enum;
    const output = properties.identities
      ? { count: groupIds.length, identities: groupIds.map((playerId) => ({ playerId, confidence: "clear" })) }
      : properties.matches
        ? { count: groupIds.length, matches: groupIds.map((playerId, index) => ({ playerId, label: index + 1, confidence: "clear" })) }
        : { count: groupIds.length, anchors: groupIds.map((playerId, index) => ({ playerId, label: index + 1, confidence: "clear", head: { x: 0.15 + index * 0.25, y: 0.2, width: 0.1, height: 0.1 } })) };
    return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(output) }] }] });
  }, { preconnect: originalFetch.preconnect });

  // Resuming at boundarySequence 0 must NOT throw "Visual plan changed at a committed boundary"
  // and must preserve v1 framing, v1 backgroundArtifactId, and address-before-listeners crop order ("p3", "p1", "p2").
  const visual = runtime();
  await visual.prepareVisualBoundary!(snapshot);
  const [resumedScene] = await db.select().from(schema.visualScenes).where(eq(schema.visualScenes.id, persistedV1.id));
  expect(resumedScene?.status).toBe("ready");
  expect(resumedScene?.plan.roomVersion).toBe(1);
  expect(resumedScene?.plan.backgroundArtifactId).toBe(v1BgArtifact);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("Show the whole conversation in one wide view.");
  expect(prompts[0]).not.toContain("three-chair semicircular arc");
  expect(prompts[0]!.indexOf("\"id\":\"p3\"")).toBeLessThan(prompts[0]!.indexOf("\"id\":\"p1\""));

  // Re-entering the same ready v1 boundary again must reuse it with zero additional provider calls.
  const callsAfterV1 = calls;
  await visual.prepareVisualBoundary!(snapshot);
  expect(calls).toBe(callsAfterV1);

  // Advancing to a NEW boundarySequence (1) admits a fresh v2 Tribunal scene using the v2 background artifact (NOT v1BgArtifact).
  await db.insert(schema.visualRoomLibrary).values(
    await storeFields({ roomId: "tribunal", version: 2, image: v2BgPng }, { image: "image" }),
  ).onConflictDoNothing();
  snapshot.execution.heads.turnSequence = 1;
  await db.update(schema.gameExecutionStates).set({ committedTurnSequence: 1 }).where(eq(schema.gameExecutionStates.gameId, "visual-ops"));
  await visual.prepareVisualBoundary!(snapshot);
  const allScenes = await db.select().from(schema.visualScenes).where(eq(schema.visualScenes.gameId, "visual-ops"));
  const v2Scene = allScenes.find((row) => row.boundarySequence === 1);
  const [updatedAssets] = await db.select().from(schema.visualGameAssets).where(eq(schema.visualGameAssets.gameId, "visual-ops"));
  expect(v2Scene?.status).toBe("ready");
  expect(v2Scene?.plan.roomVersion).toBe(2);
  expect(v2Scene?.plan.backgroundArtifactId).toBeTruthy();
  expect(v2Scene?.plan.backgroundArtifactId).not.toBe(v1BgArtifact);
  expect(updatedAssets?.backgrounds.tribunal).toBe(v1BgArtifact);
  expect(updatedAssets?.backgrounds["tribunal:v2"]).toBe(v2Scene?.plan.backgroundArtifactId ?? undefined);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("three-chair semicircular arc");
});

test("F-020: resuming a ready frozen v1 Tribunal boundary under Require visuals succeeds on a cold v2 library with zero image generation dispatches", async () => {
  const [assets] = await db.select().from(schema.visualGameAssets);
  const v1BgPng = await sharp({ create: { width: 256, height: 144, channels: 3, background: "#443322" } }).png().toBuffer();
  const v1BgArtifact = await storeVisualArtifact(db, "visual-ops", v1BgPng);

  // Remove any v2 Tribunal background from BOTH visual_room_library (cold v2 library) AND visual_game_assets,
  // leaving ONLY the legacy v1 "tribunal" background.
  await db.delete(schema.visualRoomLibrary).where(and(eq(schema.visualRoomLibrary.roomId, "tribunal"), eq(schema.visualRoomLibrary.version, 2)));
  const legacyBackgrounds: NonNullable<typeof assets>["backgrounds"] = { ...assets!.backgrounds, tribunal: v1BgArtifact };
  delete legacyBackgrounds["tribunal:v2"];

  const cast = [
    { id: "p1", name: "Arden", referenceArtifactId: assets!.cast[0]!.referenceArtifactId, performanceInstructions: "Quiet" },
    { id: "p2", name: "Bram", referenceArtifactId: assets!.cast[0]!.referenceArtifactId, performanceInstructions: "Tense" },
    { id: "p3", name: "Cora", referenceArtifactId: assets!.cast[0]!.referenceArtifactId, performanceInstructions: "Composed" },
  ];
  const gameState = new GameState(cast, { gameId: "visual-ops" });
  gameState.setEndgameStage("tribunal");
  snapshot.canonicalEvents = [...gameState.getCanonicalEvents()];
  snapshot.execution.xstateSnapshot = { value: "tribunal_accusation" };
  snapshot.execution.cursor = { version: 1, kind: "phase_enter", actor: "tribunal_accusation" };
  await db.update(schema.gameExecutionStates).set({ xstateSnapshot: snapshot.execution.xstateSnapshot, executionCursor: snapshot.execution.cursor }).where(eq(schema.gameExecutionStates.gameId, "visual-ops"));
  await db.update(schema.visualGameAssets).set({ cast, backgrounds: legacyBackgrounds, status: "ready" }).where(eq(schema.visualGameAssets.gameId, "visual-ops"));
  await setVisualFailurePolicy(db, "visual-ops", "require_visuals", "operator");

  // Pre-seed a READY frozen v1 Tribunal scene at boundarySequence 0 with complete anchors.
  const v1Plan = {
    version: 1 as const,
    roomId: "tribunal" as const,
    roomVersion: 1,
    backgroundArtifactId: v1BgArtifact,
    cast,
    placements: [
      { playerId: "p1", sectionId: "listeners", position: "left seat", role: "participant" as const },
      { playerId: "p2", sectionId: "listeners", position: "center seat", role: "participant" as const },
      { playerId: "p3", sectionId: "address", position: "left seat", role: "addressing" as const },
    ],
    allianceGroups: [],
    cues: [],
  };
  const v1Scene = await prepareVisualScene(db, { gameId: "visual-ops", boundarySequence: 0, plan: v1Plan });
  await acceptVisualScene(db, {
    sceneId: v1Scene.id,
    planHash: v1Scene.planHash,
    imageArtifactId: v1BgArtifact,
    verifiedParticipantIds: cast.map((member) => member.id),
    anchors: cast.map((member, index) => ({
      playerId: member.id,
      label: index + 1,
      head: { x: 0.1 + index * 0.3, y: 0.15, width: 0.15, height: 0.2 },
      confidence: "clear" as const,
    })),
  });

  // Image provider is completely unavailable (throws on ANY call) — resuming the ready v1 boundary
  // MUST perform ZERO generation dispatches and MUST NOT block under Require visuals!
  let generationDispatches = 0;
  globalThis.fetch = Object.assign(async () => {
    generationDispatches++;
    throw new Error("provider unavailable");
  }, { preconnect: fetch.preconnect });

  await runtime().prepareVisualBoundary!(snapshot);

  expect(generationDispatches).toBe(0);
  const [afterAssets] = await db.select().from(schema.visualGameAssets).where(eq(schema.visualGameAssets.gameId, "visual-ops"));
  expect(afterAssets?.backgrounds.tribunal).toBe(v1BgArtifact);
  expect(afterAssets?.backgrounds["tribunal:v2"]).toBeUndefined();
});

test("F-021: frozen v1 Tribunal boundary with absent backdrop preserves null under best effort, and missing v1 background generation uses v1 room definition & matches prior v1 journal prompt hash", async () => {
  const [assets] = await db.select().from(schema.visualGameAssets);
  // Remove BOTH v1 and v2 Tribunal backgrounds from library and game assets.
  await db.delete(schema.visualRoomLibrary).where(eq(schema.visualRoomLibrary.roomId, "tribunal"));
  const noTribunalBackgrounds: NonNullable<typeof assets>["backgrounds"] = { ...assets!.backgrounds };
  delete noTribunalBackgrounds.tribunal;
  delete noTribunalBackgrounds["tribunal:v2"];

  const cast = [
    { id: "p1", name: "Arden", referenceArtifactId: assets!.cast[0]!.referenceArtifactId, performanceInstructions: "Quiet" },
    { id: "p2", name: "Bram", referenceArtifactId: assets!.cast[0]!.referenceArtifactId, performanceInstructions: "Tense" },
    { id: "p3", name: "Cora", referenceArtifactId: assets!.cast[0]!.referenceArtifactId, performanceInstructions: "Composed" },
  ];
  const gameState = new GameState(cast, { gameId: "visual-ops" });
  gameState.setEndgameStage("tribunal");
  snapshot.canonicalEvents = [...gameState.getCanonicalEvents()];
  snapshot.execution.xstateSnapshot = { value: "tribunal_accusation" };
  snapshot.execution.cursor = { version: 1, kind: "phase_enter", actor: "tribunal_accusation" };
  await db.update(schema.gameExecutionStates).set({ xstateSnapshot: snapshot.execution.xstateSnapshot, executionCursor: snapshot.execution.cursor }).where(eq(schema.gameExecutionStates.gameId, "visual-ops"));
  await db.update(schema.visualGameAssets).set({ cast, backgrounds: noTribunalBackgrounds, status: "ready" }).where(eq(schema.visualGameAssets.gameId, "visual-ops"));
  await setVisualFailurePolicy(db, "visual-ops", "best_effort", "operator");

  // (1) Frozen READY v1 Tribunal boundary admitted with intentionally absent backdrop (`backgroundArtifactId: null`)
  //     under best_effort MUST resume with ZERO background-generation dispatches.
  const absentBackdropPlan = {
    version: 1 as const,
    roomId: "tribunal" as const,
    roomVersion: 1,
    backgroundArtifactId: null,
    cast,
    placements: [
      { playerId: "p1", sectionId: "listeners", position: "left seat", role: "participant" as const },
      { playerId: "p2", sectionId: "listeners", position: "center seat", role: "participant" as const },
      { playerId: "p3", sectionId: "address", position: "left seat", role: "addressing" as const },
    ],
    allianceGroups: [],
    cues: [],
  };
  const persistedScene = await prepareVisualScene(db, { gameId: "visual-ops", boundarySequence: 0, plan: absentBackdropPlan });
  await acceptVisualScene(db, {
    sceneId: persistedScene.id,
    planHash: persistedScene.planHash,
    imageArtifactId: assets!.cast[0]!.referenceArtifactId,
    verifiedParticipantIds: cast.map((m) => m.id),
    anchors: cast.map((m, idx) => ({
      playerId: m.id,
      label: idx + 1,
      head: { x: 0.1 + idx * 0.3, y: 0.15, width: 0.15, height: 0.2 },
      confidence: "clear" as const,
    })),
  });

  let bgDispatches = 0;
  globalThis.fetch = Object.assign(async () => {
    bgDispatches++;
    throw new Error("should not dispatch background generation for absent best-effort backdrop");
  }, { preconnect: originalFetch.preconnect });

  await runtime().prepareVisualBoundary!(snapshot);
  expect(bgDispatches).toBe(0);
  const [assetsAfterBestEffort] = await db.select().from(schema.visualGameAssets).where(eq(schema.visualGameAssets.gameId, "visual-ops"));
  expect(assetsAfterBestEffort?.backgrounds.tribunal).toBeUndefined();
  expect(assetsAfterBestEffort?.backgrounds["tribunal:v2"]).toBeUndefined();

  // (2) When a missing v1 Tribunal background IS generated (e.g., activeRoom version: 1 without allowMissingBackground),
  //     it MUST build the prompt from `visualRoomDefinition("tribunal", 1)` — matching any previously recorded
  //     `background:tribunal:v1` operation journal entry instead of injecting v2 seating or failing prompt-hash checks.
  const v1Def = visualRoomDefinition("tribunal", 1);
  const guard = visualExecutionBoundaryGuard(db, {
    gameId: "visual-ops",
    ownerEpoch,
    heads: snapshot.execution.heads,
    cursor: snapshot.execution.cursor,
  });

  // Record an earlier reserved v1 `background:tribunal:v1` operation using the canonical v1 room prompt.
  const seenPrompts: string[] = [];
  const pngBase64 = png.toString("base64");
  globalThis.fetch = Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
    const bodyText = typeof init?.body === "string" ? init.body : "";
    const collectText = (value: unknown): string => {
      if (typeof value === "string") return value;
      if (Array.isArray(value)) return value.map(collectText).join("\n");
      if (value && typeof value === "object") {
        return Object.entries(value)
          .filter(([key]) => key !== "data")
          .map(([, val]) => collectText(val))
          .join("\n");
      }
      return "";
    };
    if (bodyText) seenPrompts.push(collectText(JSON.parse(bodyText)));
    if (String(url).includes("/v1beta/interactions") || String(url).includes("/v1/interactions")) {
      return Response.json({
        id: "int_tribunal_v1_bg",
        status: "completed",
        steps: [{ type: "model_output", content: [{ type: "image", mime_type: "image/png", data: pngBase64 }] }],
        usage: { total_output_tokens: 1680 },
      });
    }
    return Response.json({ data: [{ b64_json: pngBase64 }] });
  }, { preconnect: originalFetch.preconnect });

  // Reserve an existing `background:tribunal:v1` operation with the canonical v1 room prompt.
  const { imageModel: gameImageModel } = await readGameVisualImageConfig(db, "visual-ops");
  await reserveVisualRender(db, "visual-ops", "background:tribunal:v1", {
    operation: "create",
    background: "opaque",
    width: 1536,
    height: 864,
    references: [],
    imageModel: gameImageModel,
    prompt: `${VISUAL_HOUSE_STYLE}. Empty setting: ${v1Def.name}. ${v1Def.direction}. Wide room view, no people, no text. Preserve uncluttered conversational furniture sections with generous headroom: ${JSON.stringify(v1Def.sections)}. This is a lived-in social strategy game house, not a clinical studio.`,
  });

  // prepareVisualGameAssets for v1 MUST match the exact reserved v1 prompt hash (no "Visual operation
  // inputs changed at an existing boundary" error!) and generate using v1's room definition (NOT v2's).
  const preparedV1 = await prepareVisualGameAssets(db, "visual-ops", guard, {
    activeRoom: { roomId: "tribunal", version: 1 },
  });
  expect(preparedV1.backgrounds.tribunal).toBeTruthy();
  expect(preparedV1.backgrounds["tribunal:v2"]).toBeUndefined();
  expect(seenPrompts.length).toBeGreaterThanOrEqual(1);
  const v1Prompt = seenPrompts.at(-1)!;
  expect(v1Prompt).toContain(v1Def.direction);
  expect(v1Prompt).not.toContain("three-chair semicircular arc");
  expect(v1Prompt).not.toContain("no coffee table");
});
