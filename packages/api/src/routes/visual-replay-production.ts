import { ordinaryGameFilter } from "../services/game-visibility";
import { loadPayloads } from "../services/payload-storage.js";
import { isVisualFallbackImageModelId, isVisualFallbackTrigger, isVisualImageModelId } from "@influence/engine/visual-mode";
import { readWerewolfVisualPause, queueWerewolfFormRepair } from "../services/werewolf-visual-policy.js";
import { setVisualFailurePolicy, setVisualFallbackConfig, resumeVisualGame } from "../services/visual-policy.js";
import { requirePermission } from "../middleware/auth.js";
import { readVisualReviewSources } from "../services/visual-shot-review.js";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { and, eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { getPermissionsForUser } from "../db/rbac.js";
import { requireAuth, type AuthEnv } from "../middleware/auth.js";
import { controlVisualMedia } from "../services/visual-media-repair.js";
import { decodeVisualMediaControl } from "../services/visual-media-control.js";
import { canDiscoverProduction, parseProductionLibraryQuery, ProductionLibraryInputError, readProductionLibrary } from "../services/production-library.js";
import { readReplayVisualProduction, renderMissingReplayScene, ReplayVisualError } from "../services/visual-replay-production.js";
import { reconcileVisualAttempt } from "../services/visual-render-journal.js";
import {
  CreditAccountPausedError,
  CreditMeteringInputError,
  extractStudioSessionId,
  InsufficientCreditsError,
  STUDIO_SESSION_ID_HEADER,
} from "../services/credit-metering.js";

/** Paid replay production requires a current Producer role, including on reads. */
export function createVisualReplayProductionRoutes(db: DrizzleDB) {
  const app = new Hono<AuthEnv>();
  const producer = createMiddleware<AuthEnv>(async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const userId = c.get("user").id;
    let roles: string[];
    try { roles = (await getPermissionsForUser(db, userId)).roles; }
    catch { return c.json({ error: "Production authorization is temporarily unavailable" }, 503); }
    if (!roles.includes("producer")) return c.json({ error: "Producer role required" }, 403);
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof InsufficientCreditsError) return c.json({ error: error.message, availableMillicredits: error.availableMillicredits, requiredMillicredits: error.requiredMillicredits }, 402);
    if (error instanceof CreditAccountPausedError) return c.json({ error: error.message }, 403);
    if (error instanceof CreditMeteringInputError) return c.json({ error: error.message }, 400);
    if (error instanceof ReplayVisualError) return c.json({ error: error.message, code: error.code }, error.status);
    if (error instanceof ProductionLibraryInputError) return c.json({ error: error.message }, 400);
    console.error("[replay-production]", error);
    return c.json({ error: "Replay production could not complete this request. Refresh to check its saved state." }, 500);
  });
  const root = "/api/admin/production";
  app.use(`${root}/*`, requireAuth(db));
  app.get(`${root}/library`, async c => {
    c.header("Cache-Control", "private, no-store");
    const access = { roles: c.get("userRoles"), permissions: c.get("userPermissions") };
    if (!canDiscoverProduction(access)) return c.json({ error: "Admin or production discovery access required" }, 403);
    return c.json(await readProductionLibrary(db, parseProductionLibraryQuery(c.req.query()), access));
  });
  app.get(`${root}/games/:id`,async c => {
    c.header("Cache-Control","private, no-store");
    const access = {roles:c.get("userRoles"),permissions:c.get("userPermissions")};
    if (!canDiscoverProduction(access)) return c.json({error:"Admin or production discovery access required"},403);
    const page = await readProductionLibrary(db,parseProductionLibraryQuery({id:c.req.param("id"),limit:"1"}),access);
    return page.items[0] ? c.json(page.items[0]) : c.json({error:"Production game not found"},404);
  });
  // Discovery is deliberately separate; every existing detail or paid command remains producer-only.
  app.use(`${root}/*`, producer);
  app.use(`${root}/games/:id/visual/*`, async (c, next) => {
    if (c.req.path.endsWith("/visual/batch")) {
      await next();
      return;
    }
    const [game] = await db.select({ id: schema.games.id }).from(schema.games)
      .where(and(ordinaryGameFilter(), eq(schema.games.id, c.req.param("id")!)));
    if (!game) return c.json({ error: "Production game not found" }, 404);
    await next();
  });
  app.get(`${root}/games/:id/visual`, async c => c.json(await readReplayVisualProduction(db, c.req.param("id"))));
  app.post(`${root}/games/:id/visual/control`, requirePermission("start_game"), async c => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({error:"Invalid JSON"},400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({error:"Invalid visual control"},400);
    const value = body as Record<string, unknown>;
    try {
      if (value.action === "policy" && Object.keys(value).length === 2 && (value.policy === "best_effort" || value.policy === "require_visuals")) await setVisualFailurePolicy(db,c.req.param("id"),value.policy,c.get("user").id);
      else if (
        value.action === "fallback"
        && Object.keys(value).every(key => ["action", "model", "trigger"].includes(key))
        && (value.model !== undefined || value.trigger !== undefined)
        && (value.model === undefined || isVisualFallbackImageModelId(value.model))
        && (value.trigger === undefined || isVisualFallbackTrigger(value.trigger))
      ) {
        await setVisualFallbackConfig(db, c.req.param("id"), {
          ...(value.model !== undefined ? { model: value.model } : {}),
          ...(value.trigger !== undefined ? { trigger: value.trigger } : {}),
        }, c.get("user").id);
      }
      else if (value.action === "resume" && Object.keys(value).length === 1) await resumeVisualGame(db,c.req.param("id"),c.get("user").id);
      else return c.json({error:"Invalid visual control"},400);
      return c.json({accepted:true});
    } catch(error) { return c.json({error:error instanceof Error ? error.message : "Visual control failed"},409); }
  });
  app.post(`${root}/games/:id/visual/forms`, async c => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({error:"Invalid JSON"},400); }
    const value = body as Record<string, unknown> | null;
    const f = value as Record<string, unknown> | null;
    if (!f || typeof f !== "object" || Array.isArray(f) || Object.keys(f).some(key => !["pauseId", "requestId", "imageModel"].includes(key))
      || typeof f.pauseId !== "string" || typeof f.requestId !== "string" || !f.requestId.trim() || f.requestId.length > 200
      || (f.imageModel !== undefined && !isVisualImageModelId(f.imageModel))) return c.json({error:"Pause and request IDs required"},400);
    try { return c.json({accepted:true,...await queueWerewolfFormRepair(db,c.req.param("id"),c.get("user").id,f.pauseId,f.requestId,f.imageModel)}); }
    catch(error) { return c.json({error:error instanceof Error ? error.message : "Wolf form repair failed"},409); }
  });
  app.post(`${root}/games/:id/visual/missing`, async c => {
    let value: unknown;
    try { value = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
    const b = value as Record<string, unknown> | null;
    if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).some(key => !["key", "previewHash", "requestId", "imageModel"].includes(key))
      || !("key" in b) || typeof b.key !== "string" || !("previewHash" in b) || typeof b.previewHash !== "string"
      || !("requestId" in b) || typeof b.requestId !== "string" || !b.requestId.trim() || b.requestId.length > 200
      || (b.imageModel !== undefined && !isVisualImageModelId(b.imageModel))) return c.json({ error: "Scene key, preview hash and request ID are required" }, 400);
    const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
    const receipt = await renderMissingReplayScene(db, c.req.param("id"), c.get("user").id, { key: b.key, previewHash: b.previewHash, requestId: b.requestId, ...(b.imageModel ? { imageModel: b.imageModel } : {}) }, { studioSessionId });
    return c.json({ ...receipt, ...(!receipt.accepted && { error: receipt.message }) }, receipt.accepted ? 200 : 409);
  });
  app.post(`${root}/games/:id/visual/media`, async c => {
    let b: unknown;
    try { b = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
    const control = decodeVisualMediaControl(b);
    if (!control) return c.json({ error: "Invalid scene media control" }, 400);
    const [game] = await db.select({ status: schema.games.status }).from(schema.games).where(eq(schema.games.id, c.req.param("id")));
    if (!game) return c.json({ error: "Game not found" }, 404);
    if (game.status !== "completed" && !await readWerewolfVisualPause(db, c.req.param("id"))) return c.json({ error: "Replay image production requires a completed game" }, 409);
    const studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
    const receipt = await controlVisualMedia(db, c.req.param("id"), c.get("user").id, control, { studioSessionId });
    return c.json({ ...receipt, ...(!receipt.accepted && { error: receipt.message }) }, receipt.accepted ? 200 : 409);
  });
  app.get(`${root}/games/:id/visual/scenes/:scene/review`, async c => {
    const [scene] = await db.select().from(schema.visualScenes).where(and(eq(schema.visualScenes.gameId, c.req.param("id")), eq(schema.visualScenes.id, c.req.param("scene"))));
    if (!scene) return c.json({ error: "Scene not found" }, 404);
    c.header("Cache-Control", "private, no-store");
    return c.json({ expectedRevision: scene.renderRevision, planHash: scene.planHash, players: scene.plan.cast.map(m => ({ id: m.id, name: m.name })), sources: await readVisualReviewSources(db, scene) });
  });
  app.get(`${root}/games/:id/visual/evidence/attempt/:attempt`, async c => {
    const [attempt] = await loadPayloads(db.select({ image: schema.visualRenderAttempts.image }).from(schema.visualRenderAttempts)
      .innerJoin(schema.visualRenderOperations, eq(schema.visualRenderOperations.id, schema.visualRenderAttempts.operationId))
      .where(and(eq(schema.visualRenderOperations.gameId, c.req.param("id")), eq(schema.visualRenderAttempts.id, c.req.param("attempt")))));
    if (!attempt?.image) return c.json({ error: "Image not found" }, 404);
    c.header("Cache-Control", "private, no-store");
    return c.json({ imageUrl: `data:image/png;base64,${attempt.image.toString("base64")}` });
  });
  app.get(`${root}/games/:id/visual/evidence/artifact/:artifact`, async c => {
    const [artifact] = await loadPayloads(db.select({ image: schema.visualArtifacts.image }).from(schema.visualArtifacts)
      .where(and(eq(schema.visualArtifacts.gameId, c.req.param("id")), eq(schema.visualArtifacts.id, c.req.param("artifact")))));
    if (!artifact) return c.json({ error: "Image not found" }, 404);
    return c.json({ imageUrl: `data:image/png;base64,${Buffer.from(artifact.image).toString("base64")}` });
  });
  app.get(`${root}/games/:id/visual/artifacts/:artifact`, async c => {
    const [artifact] = await loadPayloads(db.select({image:schema.visualArtifacts.image}).from(schema.visualArtifacts)
      .where(and(eq(schema.visualArtifacts.gameId,c.req.param("id")),eq(schema.visualArtifacts.id,c.req.param("artifact")))));
    if (!artifact) return c.json({error:"Image not found"},404);
    c.header("Cache-Control","private, max-age=3600, immutable");
    c.header("Content-Type","image/png");
    return c.body(new Uint8Array(artifact.image));
  });
  app.post(`${root}/games/:id/visual/attempts/:attempt/reconcile`, async c => {
    let value: unknown;
    try { value = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
    const b = value as Record<string, unknown> | null;
    if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).length !== 2 || typeof b.note !== "string" || !b.note.trim() || b.note.length > 2_000
      || typeof b.costMicrousd !== "number" || !Number.isSafeInteger(b.costMicrousd) || b.costMicrousd < 0) return c.json({ error: "Billing evidence and a nonnegative confirmed cost are required" }, 400);
    const [attempt] = await db.select({ id: schema.visualRenderAttempts.id }).from(schema.visualRenderAttempts)
      .innerJoin(schema.visualRenderOperations, eq(schema.visualRenderAttempts.operationId, schema.visualRenderOperations.id))
      .where(and(eq(schema.visualRenderAttempts.id, c.req.param("attempt")), eq(schema.visualRenderOperations.gameId, c.req.param("id"))));
    if (!attempt) return c.json({ error: "Attempt not found for this game" }, 404);
    try {
      await reconcileVisualAttempt(db, { attemptId: attempt.id, operatorId: c.get("user").id, note: b.note, costMicrousd: b.costMicrousd });
      return c.json({ reconciled: true });
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : "Reconciliation failed" }, 409); }
  });
  return app;
}
