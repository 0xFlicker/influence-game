import { readCharacterArtwork } from "../services/character-art.js";
import { loadPayloads, readPayload, type StoredPayload } from "../services/payload-storage.js";
import { isViewerGame } from "../services/game-visibility.js";
import { readVisualReviewSources } from "../services/visual-shot-review.js";
import { validHeadRectangle, type HeadRectangle } from "@influence/engine/character-portrait";
import { readViewerMedia } from "../services/visual-media-viewer.js";
import { controlVisualMedia } from "../services/visual-media-repair.js";
import {
  CreditAccountPausedError,
  CreditMeteringInputError,
  extractStudioSessionId,
  InsufficientCreditsError,
  STUDIO_SESSION_ID_HEADER,
} from "../services/credit-metering.js";
import { decodeVisualMediaControl } from "../services/visual-media-control.js";
import { prepareVisualRepair, prepareVisualAssetRepair } from "../services/visual-repair.js";
import { isVisualFallbackImageModelId, isVisualFallbackTrigger } from "@influence/engine/visual-mode";
import { setVisualFailurePolicy, setVisualFallbackConfig, resumeVisualGame } from "../services/visual-policy.js";
import { Hono } from "hono";
import { and, asc, eq, or } from "drizzle-orm";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { readVisualProductionExport } from "../services/visual-production-export.js";
import { reconcileVisualAttempt } from "../services/visual-render-journal.js";
import { requireAuth, requirePermission, requireRole } from "../middleware/auth.js";
import type { AuthEnv } from "../middleware/auth.js";
import { DATABASE_STATE_HEADER, databaseWakingResponse } from "../middleware/database-wake.js";
import { recordVisualOperationEvent } from "../services/visual-diagnostics.js";
import {
  buildAndWriteCompletedGameViewProjection,
  mergeCompletedGameViewMapProjection,
  readCompletedGameViewProjection,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";

export interface VisualRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  store?: PublicProjectionStore;
}

/** Shared builder for the Influence public viewer `/visual` payload (live miss & backfill). */
export async function buildCompletedInfluenceVisualProjection(
  readDb: DrizzleDB,
  game: Pick<typeof schema.games.$inferSelect, "id" | "status" | "config">,
  snapshot?: Record<string, number>,
) {
  const enabled = (JSON.parse(game.config) as { visualMode?: boolean }).visualMode === true;
  const [rows, assets, players] = await Promise.all([
    readDb.select().from(schema.visualScenes).where(eq(schema.visualScenes.gameId, game.id)).orderBy(asc(schema.visualScenes.boundarySequence)),
    readDb.select().from(schema.visualGameAssets).where(eq(schema.visualGameAssets.gameId, game.id)),
    readCharacterArtwork(readDb, game.id),
  ]);
  const url = (id: string) => `/api/games/${game.id}/visual/artifacts/${id}`;
  // Each frozen picture may use its own transparent derivative.
  const fullBodies: Record<string, string> = {};
  const fullBodyHeads: Record<string, HeadRectangle> = {};
  for (const player of players) {
    const profile = player;
    if (typeof profile.fullBodyReferenceUrl === "string" && profile.fullBodyReferenceUrl) fullBodies[player.id] = profile.fullBodyReferenceUrl;
    if (validHeadRectangle(player.headRectangle)) fullBodyHeads[player.id] = player.headRectangle;
  }
  for (const member of assets[0]?.cast ?? []) {
    if (!member.portraitFallback && !fullBodies[member.id]) {
      fullBodies[member.id] = url(member.referenceArtifactId);
      delete fullBodyHeads[member.id];
      if (validHeadRectangle(member.headRectangle)) fullBodyHeads[member.id] = member.headRectangle;
    }
  }
  const viewerMedia = await readViewerMedia(readDb, game.id, snapshot);
  const portraits = Object.fromEntries(Object.entries(assets[0]?.portraits ?? {}).map(([id, artifact]) => [id, url(artifact)]));
  return {
    enabled: enabled || viewerMedia.scenes.length > 0,
    status: game.status !== "completed" && rows.some(row => row.status === "preparing") ? "preparing" : null,
    fullBodies,
    fullBodyHeads,
    portraits,
    ...viewerMedia,
  };
}

/** Collect every Influence visual artifact ID referenced in a viewer `/visual` payload. */
export function collectInfluenceVisualArtifactIds(
  payload: Awaited<ReturnType<typeof buildCompletedInfluenceVisualProjection>>,
): string[] {
  const ids = new Set<string>();
  const addUrl = (raw: string | null | undefined) => {
    if (!raw) return;
    const match = /\/api\/games\/[^/]+\/visual\/artifacts\/([^/?#]+)/.exec(raw);
    if (match?.[1]) ids.add(match[1]);
  };
  for (const url of Object.values(payload.fullBodies)) addUrl(url);
  for (const url of Object.values(payload.portraits)) addUrl(url);
  for (const scene of payload.scenes) {
    addUrl(scene.imageUrl);
    if (scene.shots) {
      for (const shot of scene.shots.groups) addUrl(shot.imageUrl);
      if (scene.shots.overview) addUrl(scene.shots.overview.imageUrl);
    }
  }
  return [...ids];
}

/** Viewer surface intentionally excludes numbered copies, references and private cues. */
export function createVisualRoutes(db: DrizzleDB, options: VisualRoutesOptions = {}) {
  const app = new Hono<AuthEnv>();
  const storeOptions = options.store ? { store: options.store } : {};
  const legacyWerewolfGuard: import("hono").MiddlewareHandler<AuthEnv> = async (c, next) => {
    const key = c.req.param("id")!;
    const [game] = await db.select({ kind: schema.games.gameKind }).from(schema.games)
      .where(or(eq(schema.games.id, key), eq(schema.games.slug, key)));
    if (game?.kind === "werewolf") return c.json({ error: "Use Werewolf production administration" }, 409);
    if (game?.kind !== "influence") return c.json({ error: "Game not found" }, 404);
    await next();
  };
  app.use("/api/admin/games/:id/visual", legacyWerewolfGuard);
  app.use("/api/admin/games/:id/visual/*", legacyWerewolfGuard);
  app.get("/api/games/:id/visual", async (c) => {
    c.header("Cache-Control", "no-store");
    const idOrSlug = c.req.param("id");
    const rawSnapshot = c.req.query("snapshot");
    let snapshot: Record<string, number> | undefined;
    if (rawSnapshot) {
      try {
        const parsed: unknown = JSON.parse(rawSnapshot);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.values(parsed).some(v => !Number.isSafeInteger(v) || Number(v) < 0)) throw new Error("Invalid snapshot");
        snapshot = parsed as Record<string, number>;
      } catch { return c.json({ error: "Invalid publication snapshot" }, 400); }
    }
    try {
      if (!snapshot) {
        const cached = await readCompletedGameViewProjection<Record<string, unknown>>(
          idOrSlug,
          "visual",
          storeOptions,
        );
        if (cached) {
          if (cached.gameKind === "werewolf") return c.json({ error: "Game not found" }, 404);
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json(cached.payload);
        }
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const [game] = await db.select().from(schema.games).where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)));
      if (!game || game.gameKind === "werewolf" || !isViewerGame(game)) return c.json({ error: "Game not found" }, 404);
      const payload = !snapshot && game.status === "completed"
        ? await buildAndWriteCompletedGameViewProjection(
            db,
            game,
            "visual",
            async (readDb) => ({ payload: await buildCompletedInfluenceVisualProjection(readDb, game) }),
            storeOptions,
          )
        : await buildCompletedInfluenceVisualProjection(db, game, snapshot);
      return c.json(payload);
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });
  app.get("/api/games/:id/visual/artifacts/:artifact", async (c) => {
    const gameId = c.req.param("id"), artifactId = c.req.param("artifact");
    try {
      const cached = await readCompletedGameViewProjection<Record<string, StoredPayload<Buffer>>>(
        gameId,
        "visual-artifacts",
        storeOptions,
      );
      if (cached && cached.gameKind === "influence") {
        const pointer = cached.payload[artifactId];
        if (pointer && pointer.storage === "private-payload-v1") {
          const bytes = await readPayload(pointer);
          return c.body(new Uint8Array(bytes), 200, {
            "Content-Type": "image/png",
            "Cache-Control": "public, max-age=31536000, immutable",
            "X-Content-Type-Options": "nosniff",
            [PROJECTION_HEADER]: "hit",
            [DATABASE_STATE_HEADER]: "bypassed",
          });
        }
      }

      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      const [game] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
      if (!game || game.gameKind === "werewolf" || !isViewerGame(game)) return c.json({ error: "Visual artifact not found" }, 404);
      const [scenes, assets, published, shotScenes, shotVersions] = await Promise.all([
        db.select({ id: schema.visualScenes.id }).from(schema.visualScenes).where(and(eq(schema.visualScenes.gameId, gameId), eq(schema.visualScenes.status, "ready"), eq(schema.visualScenes.imageArtifactId, artifactId))),
        db.select({ portraits: schema.visualGameAssets.portraits, cast: schema.visualGameAssets.cast }).from(schema.visualGameAssets).where(eq(schema.visualGameAssets.gameId, gameId)),
        db.select({ id: schema.visualMediaVersions.id }).from(schema.visualMediaVersions).innerJoin(schema.visualMediaPublications, eq(schema.visualMediaPublications.versionId, schema.visualMediaVersions.id)).where(and(eq(schema.visualMediaVersions.gameId, gameId), eq(schema.visualMediaVersions.imageArtifactId, artifactId))),
        db.select({ shots: schema.visualScenes.shots }).from(schema.visualScenes).where(and(eq(schema.visualScenes.gameId, gameId), eq(schema.visualScenes.status, "ready"))),
        db.select({ shots: schema.visualMediaVersions.shots }).from(schema.visualMediaVersions).innerJoin(schema.visualMediaPublications, eq(schema.visualMediaPublications.versionId, schema.visualMediaVersions.id)).where(eq(schema.visualMediaVersions.gameId, gameId)),
      ]);
      const allowedShot = [...shotScenes, ...shotVersions].some(({ shots }) => shots && [...shots.groups, ...(shots.overview ? [shots.overview] : [])].some(shot => shot.imageArtifactId === artifactId));
      if (!allowedShot && !scenes.length && !published.length && !Object.values(assets[0]?.portraits ?? {}).includes(artifactId) && !assets[0]?.cast.some(member => !member.portraitFallback && member.referenceArtifactId === artifactId)) return c.json({ error: "Visual artifact not found" }, 404);
      const [rawArtifact] = await db.select({ image: schema.visualArtifacts.image }).from(schema.visualArtifacts).where(and(eq(schema.visualArtifacts.id, artifactId), eq(schema.visualArtifacts.gameId, gameId)));
      if (!rawArtifact) return c.json({ error: "Visual artifact not found" }, 404);
      const bytes = await readPayload(rawArtifact.image);
      if (rawArtifact.image && typeof rawArtifact.image === "object" && "storage" in rawArtifact.image && rawArtifact.image.storage === "private-payload-v1") {
        const artifactPointer = rawArtifact.image as StoredPayload<Buffer>;
        await mergeCompletedGameViewMapProjection<StoredPayload<Buffer>>(
          db,
          game,
          "visual-artifacts",
          (existing) => ({ ...existing, [artifactId]: artifactPointer }),
          storeOptions,
        );
      }
      return c.body(new Uint8Array(bytes), 200, {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        [PROJECTION_HEADER]: "miss",
        [DATABASE_STATE_HEADER]: dbState,
      });
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });
  app.get("/api/admin/games/:id/visual", requireAuth(db), requirePermission("view_admin"), async (c) => {
    return c.json(await readVisualProductionExport(db, c.req.param("id")));
  });
  app.get("/api/admin/games/:id/visual/scenes/:scene/review", requireAuth(db), requirePermission("view_admin"), async c => {
    const [scene] = await db.select().from(schema.visualScenes).where(and(eq(schema.visualScenes.gameId, c.req.param("id")), eq(schema.visualScenes.id, c.req.param("scene"))));
    if (!scene) return c.json({ error: "Scene not found" }, 404);
    c.header("Cache-Control", "private, no-store");
    return c.json({ expectedRevision: scene.renderRevision, planHash: scene.planHash, players: scene.plan.cast.map(m => ({ id: m.id, name: m.name })), sources: await readVisualReviewSources(db, scene) });
  });
  app.post("/api/admin/games/:id/visual/media", requireAuth(db), requireRole("producer", "sysop"), requirePermission("start_game"), async c => {
    const gameId = c.req.param("id"), operatorId = c.get("user").id;
    const [game] = await db.select({ id: schema.games.id }).from(schema.games).where(eq(schema.games.id, gameId));
    if (!game) return c.json({ error: "Game not found" }, 404);
    const invalid = async (message: string) => {
      const code = "invalid_media_request", auditId = crypto.randomUUID();
      await recordVisualOperationEvent(db, gameId, `media-rejected:${auditId}`, { kind: "failure", outcome: "failed", message },
        { kind: "internal", name: code, message: JSON.stringify({ operatorId, reason: message }) });
      return c.json({ accepted: false, code, error: message, auditId }, 400);
    };
    let value: unknown;
    try { value = await c.req.json(); } catch { return invalid("Invalid JSON"); }
    const control = decodeVisualMediaControl(value);
    if (!control) return invalid("Invalid media control fields");
    let studioSessionId: string | undefined;
    try {
      studioSessionId = extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));
    } catch (error) {
      if (error instanceof CreditMeteringInputError) return c.json({ error: error.message }, 400);
      throw error;
    }
    try {
      const receipt = await controlVisualMedia(db, c.req.param("id"), c.get("user").id, control, { studioSessionId });
      return c.json({ ...receipt, ...(!receipt.accepted && { error: receipt.message }) }, receipt.accepted ? 200 : 409);
    } catch (error) {
      if (error instanceof InsufficientCreditsError) return c.json({ error: error.message, availableMillicredits: error.availableMillicredits, requiredMillicredits: error.requiredMillicredits }, 402);
      if (error instanceof CreditAccountPausedError) return c.json({ error: error.message }, 403);
      throw error;
    }
  });
  app.post("/api/admin/games/:id/visual/attempts/:attempt/reconcile", requireAuth(db), requirePermission("start_game"), async (c) => {
    const [attempt] = await db.select({ id: schema.visualRenderAttempts.id }).from(schema.visualRenderAttempts)
      .innerJoin(schema.visualRenderOperations, eq(schema.visualRenderAttempts.operationId, schema.visualRenderOperations.id))
      .where(and(eq(schema.visualRenderAttempts.id, c.req.param("attempt")), eq(schema.visualRenderOperations.gameId, c.req.param("id"))));
    if (!attempt) return c.json({ error: "Attempt not found" }, 404);
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
    if (!body || typeof body !== "object" || !("note" in body) || typeof body.note !== "string" || !("costMicrousd" in body) || typeof body.costMicrousd !== "number") return c.json({ error: "Evidence note and costMicrousd are required" }, 400);
    try {
      await reconcileVisualAttempt(db, { attemptId: attempt.id, operatorId: c.get("user").id, note: body.note, costMicrousd: body.costMicrousd });
      return c.json({ reconciled: true });
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : "Reconciliation failed" }, 409); }
  });
  app.post("/api/admin/games/:id/visual/control", requireAuth(db), requirePermission("start_game"), async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body) || !("action" in body)) return c.json({ error: "Action required" }, 400);
    const gameId = c.req.param("id"), operatorId = c.get("user").id;
    try {
      if (body.action === "policy" && "policy" in body && (body.policy === "best_effort" || body.policy === "require_visuals")) await setVisualFailurePolicy(db, gameId, body.policy, operatorId);
      else if (body.action === "fallback") {
        const model = "model" in body ? body.model : undefined;
        const trigger = "trigger" in body ? body.trigger : undefined;
        if (
          (model === undefined && trigger === undefined)
          || (model !== undefined && !isVisualFallbackImageModelId(model))
          || (trigger !== undefined && !isVisualFallbackTrigger(trigger))
        ) return c.json({ error: "Invalid visual fallback control" }, 400);
        await setVisualFallbackConfig(db, gameId, {
          ...(model !== undefined ? { model } : {}),
          ...(trigger !== undefined ? { trigger } : {}),
        }, operatorId);
      }
      else if (body.action === "resume") await resumeVisualGame(db, gameId, operatorId);
      else if (body.action === "repair_assets") await prepareVisualAssetRepair(db, gameId, operatorId);
      else if (body.action === "repair_scene" && "sceneId" in body && typeof body.sceneId === "string" && "expectedRevision" in body && typeof body.expectedRevision === "number" && Number.isSafeInteger(body.expectedRevision) && "mode" in body && (body.mode === "verify" || body.mode === "regenerate" || body.mode === "rebuild")) {
        await prepareVisualRepair(db, { gameId, operatorId, sceneId: body.sceneId, expectedRevision: body.expectedRevision, mode: body.mode,
          previewHash: "previewHash" in body && typeof body.previewHash === "string" ? body.previewHash : undefined });
      } else return c.json({ error: "Invalid visual control" }, 400);
      return c.json({ accepted: true });
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : "Visual operation failed" }, 409); }
  });
  app.get("/api/admin/games/:id/visual/evidence/:kind/:artifact", requireAuth(db), requirePermission("view_admin"), async (c) => {
    const gameId = c.req.param("id"), id = c.req.param("artifact");
    let image: Buffer | null = null;
    if (c.req.param("kind") === "attempt") {
      const [row] = await loadPayloads(db.select({ image: schema.visualRenderAttempts.image }).from(schema.visualRenderAttempts).innerJoin(schema.visualRenderOperations, eq(schema.visualRenderOperations.id, schema.visualRenderAttempts.operationId)).where(and(eq(schema.visualRenderAttempts.id, id), eq(schema.visualRenderOperations.gameId, gameId))));
      image = row?.image ?? null;
    } else if (c.req.param("kind") === "artifact") {
      const [row] = await loadPayloads(db.select({ image: schema.visualArtifacts.image }).from(schema.visualArtifacts).where(and(eq(schema.visualArtifacts.id, id), eq(schema.visualArtifacts.gameId, gameId))));
      image = row?.image ?? null;
    }
    if (!image) return c.json({ error: "Evidence image not found" }, 404);
    c.header("Cache-Control", "private, no-store");
    return c.json({ imageUrl: `data:image/png;base64,${image.toString("base64")}` });
  });
  return app;
}
