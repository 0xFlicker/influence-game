import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import Ajv from "ajv";
import { Hono, type Context } from "hono";
import { and, eq, gt, isNull } from "drizzle-orm";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { DATABASE_STATE_HEADER, databaseWakingResponse } from "../middleware/database-wake.js";
import { gameAssetAuth, requireAssetManager, type GameAssetEnv } from "../middleware/game-asset-auth.js";
import { getMcpOAuthResourceUri } from "../services/mcp-oauth.js";
import { GameAssetsService, assetDto, operationDto, type GameAssetMetadata, type GameAssetMutation } from "../services/game-assets.js";
import { GAME_ASSET_LIMITS, GameAssetError, S3GameAssetStorage, normalizeGameImage, readBoundedBytes, type GameAssetStorage } from "../services/game-asset-storage.js";
import {
  buildAndWriteCompletedGameViewProjection,
  readCompletedGameViewProjection,
  refreshPublicProjectionsBestEffort,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";

const string = { type: "string", minLength: 1, maxLength: 200 };
const properties = {
  requestId: string, expectedRevision: { type: "integer", minimum: 1 },
  label: { type: "string", pattern: "^[a-z0-9]+(-[a-z0-9]+)*$", maxLength: 64 },
  visibility: { type: "string", enum: ["public", "spoiler"] },
  altText: { type: "string", minLength: 1, maxLength: 500, pattern: "\\S" },
  sourceWorkflow: { anyOf: [string, { type: "null" }] }, sourceRunId: { anyOf: [string, { type: "null" }] },
};
const ajv = new Ajv({ allErrors: true });
const validators = {
  upload: ajv.compile({ type: "object", additionalProperties: false, properties: { ...properties, expectedRevision: false }, required: ["requestId", "label", "visibility", "altText"] }),
  update: ajv.compile({ type: "object", additionalProperties: false, properties, required: ["requestId", "expectedRevision"], anyOf: ["label", "visibility", "altText", "sourceWorkflow", "sourceRunId"].map((key) => ({ required: [key] })) }),
  replace: ajv.compile({ type: "object", additionalProperties: false, properties: { requestId: properties.requestId, expectedRevision: properties.expectedRevision }, required: ["requestId", "expectedRevision"] }),
  delete: ajv.compile({ type: "object", additionalProperties: false, properties: { requestId: properties.requestId, expectedRevision: properties.expectedRevision }, required: ["requestId", "expectedRevision"] }),
};
function parseMetadata(raw: string, kind: keyof typeof validators): GameAssetMutation {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new GameAssetError("asset_invalid", 400, "Metadata must be JSON"); }
  if (!validators[kind](value)) throw new GameAssetError("asset_invalid", 400, "Invalid metadata fields or bounds");
  const record = value as { requestId: string; expectedRevision?: number } & Partial<GameAssetMetadata>;
  const { requestId, expectedRevision, ...metadata } = record;
  return { requestId, expectedRevision, metadata };
}
async function multipart(request: Request, kind: "upload" | "replace"): Promise<GameAssetMutation> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.startsWith("multipart/form-data;")) throw new GameAssetError("asset_invalid", 400, "Use multipart/form-data");
  const bytes = await readBoundedBytes(request.body, GAME_ASSET_LIMITS.bodyBytes);
  let form: Awaited<ReturnType<Response["formData"]>>;
  try { form = await new Response(bytes, { headers: { "content-type": contentType } }).formData(); }
  catch { throw new GameAssetError("asset_invalid", 400, "Malformed multipart upload"); }
  if ([...form.keys()].some((key) => key !== "file" && key !== "metadata") || form.getAll("file").length !== 1 || form.getAll("metadata").length !== 1) throw new GameAssetError("asset_invalid", 400, "Upload requires exactly one file and metadata field");
  const file = form.get("file");
  const metadata = form.get("metadata");
  if (!(file instanceof File) || typeof metadata !== "string" || metadata.length > 8192) throw new GameAssetError("asset_invalid", 400, "Invalid upload fields");
  const parsed = parseMetadata(metadata, kind);
  parsed.image = await normalizeGameImage(new Uint8Array(await file.arrayBuffer()), file.type);
  return parsed;
}
function cursorSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new GameAssetError("asset_storage_unavailable", 503, "Cursor signing is not configured");
  return secret;
}
function encodeCursor(lastId: string, binding: string): string {
  const payload = Buffer.from(JSON.stringify({ lastId, binding })).toString("base64url");
  return `${payload}.${createHmac("sha256", cursorSecret()).update(payload).digest("base64url")}`;
}
function decodeCursor(cursor: string, binding: string): string {
  try {
    if (cursor.length > 1024) throw new Error("Cursor too long");
    const [payload, mac, extra] = cursor.split(".");
    if (!payload || !mac || extra) throw new Error("Invalid cursor");
    const expected = createHmac("sha256", cursorSecret()).update(payload).digest();
    const supplied = Buffer.from(mac, "base64url");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new Error("Invalid cursor");
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString()) as { lastId?: unknown; binding?: unknown };
    if (typeof parsed.lastId !== "string" || parsed.lastId.length > 200 || parsed.binding !== binding) throw new Error("Invalid cursor");
    return parsed.lastId;
  } catch (error) {
    if (error instanceof GameAssetError) throw error;
    throw new GameAssetError("asset_invalid", 400, "Cursor does not match the game and filters");
  }
}

export interface CompletedGameAssetStorageEntry {
  objectKey: string;
  sha256: string;
  byteLength: number;
}

export interface CompletedGameAssetsProjection {
  gameId: string;
  assets: ReturnType<typeof assetDto>[];
  objectsById?: Record<string, CompletedGameAssetStorageEntry>;
}

export async function buildCompletedGameAssetsProjection(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
): Promise<CompletedGameAssetsProjection> {
  const rows = await db
    .select()
    .from(schema.gameAssets)
    .where(and(eq(schema.gameAssets.gameId, gameId), isNull(schema.gameAssets.deletedAt)))
    .orderBy(schema.gameAssets.id);
  const objectsById: Record<string, CompletedGameAssetStorageEntry> = {};
  for (const row of rows) {
    objectsById[row.id] = {
      objectKey: row.objectKey,
      sha256: row.sha256,
      byteLength: row.byteLength,
    };
  }
  return {
    gameId,
    assets: rows.map((asset) => assetDto(asset)),
    objectsById,
  };
}

export interface GameAssetRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  store?: PublicProjectionStore;
}

export function createGameAssetRoutes(
  db: DrizzleDB,
  storage: GameAssetStorage = new S3GameAssetStorage(),
  options: GameAssetRoutesOptions = {},
) {
  const app = new Hono<GameAssetEnv>();
  const service = new GameAssetsService(db, storage);
  const storeOptions = options.store ? { store: options.store } : {};
  for (const path of ["/api/game-assets/*", "/api/game-asset-operations/*", "/api/games/:idOrSlug/assets", "/api/games/:idOrSlug/assets/*"]) {
  app.use(path, async (c, next) => {
    c.header("Cache-Control", "private, no-store"); c.header("Vary", "Authorization"); c.header("X-Content-Type-Options", "nosniff");
    await next();
  });
  app.use(path, gameAssetAuth(db));
  }
  app.onError((error, c) => {
    if (isTransientDatabaseWakeError(error)) {
      options.onDatabaseWakeFailure?.();
      return databaseWakingResponse(c, error);
    }
    if (error instanceof GameAssetError) return c.json({ code: error.code, error: error.message }, error.status);
    console.error("[game-assets] operation failed", { errorType: error.name });
    return c.json({ code: "asset_storage_unavailable", error: "Asset operation did not complete; inspect its receipt" }, 503);
  });
  app.get("/api/game-assets/capabilities", (c) => {
    const actor = requireAssetManager(c.get("assetActor"));
    return c.json({
      actorId: actor.id,
      authority: actor.authority,
      scope: actor.scope,
      permission: "manage_game_assets",
      resource: getMcpOAuthResourceUri(),
      limits: GAME_ASSET_LIMITS,
      directUpload: Boolean(storage.presignStageUpload),
      directDownload: Boolean(storage.presignDownload),
    });
  });
  app.get("/api/games/:idOrSlug/assets", async (c) => {
    const query = c.req.query();
    if (Object.keys(query).some((key) => !["label", "visibility", "limit", "cursor"].includes(key)) || [...new URL(c.req.url).searchParams.keys()].some((key) => c.req.queries(key)!.length !== 1)) throw new GameAssetError("asset_invalid", 400, "Unsupported or duplicate list parameter");
    const limit = query.limit === undefined ? 20 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (query.label !== undefined && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(query.label)) || (query.label?.length ?? 0) > 64) throw new GameAssetError("asset_invalid", 400, "Invalid list filters or limit");
    if (query.visibility !== undefined && !["public", "spoiler"].includes(query.visibility)) throw new GameAssetError("asset_invalid", 400, "Visibility must be public or spoiler; it is a presentation label");

    const idOrSlug = c.req.param("idOrSlug");
    const actor = c.get("assetActor");
    if (!actor) {
      const cached = await readCompletedGameViewProjection<CompletedGameAssetsProjection>(
        idOrSlug,
        "assets",
        storeOptions,
      );
      if (cached && cached.payload && Array.isArray(cached.payload.assets)) {
        const binding = createHash("sha256")
          .update(JSON.stringify({ game: cached.payload.gameId, label: query.label, visibility: query.visibility, limit }))
          .digest("hex");
        const afterId = query.cursor ? decodeCursor(query.cursor, binding) : null;
        const filtered = cached.payload.assets.filter((asset) => {
          if (query.label && asset.label !== query.label) return false;
          if (query.visibility && asset.visibility !== query.visibility) return false;
          if (afterId && !(asset.id > afterId)) return false;
          return true;
        });
        c.header(PROJECTION_HEADER, "hit");
        c.header(DATABASE_STATE_HEADER, "bypassed");
        return c.json({
          assets: filtered.slice(0, limit),
          nextCursor: filtered.length > limit ? encodeCursor(filtered[limit - 1]!.id, binding) : null,
        });
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
    }

    const game = await service.game(idOrSlug, actor);
    const binding = createHash("sha256").update(JSON.stringify({ game: game.id, label: query.label, visibility: query.visibility, limit })).digest("hex");
    if (!actor && game.status === "completed") {
      const projected = await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "assets",
        async (readDb) => ({ payload: await buildCompletedGameAssetsProjection(readDb, game.id) }),
        storeOptions,
      );
      const afterId = query.cursor ? decodeCursor(query.cursor, binding) : null;
      const filtered = projected.assets.filter((asset) => {
        if (query.label && asset.label !== query.label) return false;
        if (query.visibility && asset.visibility !== query.visibility) return false;
        if (afterId && !(asset.id > afterId)) return false;
        return true;
      });
      return c.json({
        assets: filtered.slice(0, limit),
        nextCursor: filtered.length > limit ? encodeCursor(filtered[limit - 1]!.id, binding) : null,
      });
    }
    const where = [eq(schema.gameAssets.gameId, game.id), isNull(schema.gameAssets.deletedAt)];
    if (query.label) where.push(eq(schema.gameAssets.label, query.label));
    // Explicit metadata filtering is shared by all viewers; there is no role-based asset filter.
    if (query.visibility) where.push(eq(schema.gameAssets.visibility, query.visibility as "public" | "spoiler"));
    if (query.cursor) where.push(gt(schema.gameAssets.id, decodeCursor(query.cursor, binding)));
    const rows = await db.select().from(schema.gameAssets).where(and(...where)).orderBy(schema.gameAssets.id).limit(limit + 1);
    return c.json({ assets: rows.slice(0, limit).map((asset) => assetDto(asset)), nextCursor: rows.length > limit ? encodeCursor(rows[limit - 1]!.id, binding) : null });
  });
  app.get("/api/games/:idOrSlug/assets/:assetId/download-url", async (c) => {
    const idOrSlug = c.req.param("idOrSlug");
    const assetId = c.req.param("assetId");
    const actor = c.get("assetActor");
    if (!actor) {
      const cached = await readCompletedGameViewProjection<CompletedGameAssetsProjection>(
        idOrSlug,
        "assets",
        storeOptions,
      );
      if (cached?.payload && Array.isArray(cached.payload.assets)) {
        const asset = cached.payload.assets.find((item) => item.id === assetId);
        const obj = cached.payload.objectsById?.[assetId];
        if (!asset) {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          throw new GameAssetError("asset_not_found", 404, "Game asset not found");
        }
        if (obj) {
          if (!storage.presignDownload) {
            throw new GameAssetError("asset_direct_unsupported", 501, "Presigned downloads are not enabled for this storage adapter");
          }
          const signed = await storage.presignDownload(obj.objectKey);
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json({
            ...signed,
            sha256: obj.sha256,
            byteLength: obj.byteLength,
            contentType: "image/png" as const,
          });
        }
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
    }
    const game = await service.game(idOrSlug, actor);
    if (!actor && game.status === "completed") {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "assets",
        async (readDb) => ({ payload: await buildCompletedGameAssetsProjection(readDb, game.id) }),
        storeOptions,
      );
    }
    return c.json(await service.downloadUrl(game.id, assetId, actor));
  });
  app.get("/api/games/:idOrSlug/assets/:assetId/content", async (c) => {
    const idOrSlug = c.req.param("idOrSlug");
    const assetId = c.req.param("assetId");
    const actor = c.get("assetActor");
    if (!actor) {
      const cached = await readCompletedGameViewProjection<CompletedGameAssetsProjection>(
        idOrSlug,
        "assets",
        storeOptions,
      );
      if (cached?.payload && Array.isArray(cached.payload.assets)) {
        const asset = cached.payload.assets.find((item) => item.id === assetId);
        const obj = cached.payload.objectsById?.[assetId];
        if (!asset) {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          throw new GameAssetError("asset_not_found", 404, "Game asset not found");
        }
        if (obj) {
          if (
            storage.presignDownload
            && (c.req.query("redirect") === "1" || (process.env.HOUSE_RUNTIME_PLATFORM === "aws-lambda" && obj.byteLength > 5 * 1024 * 1024))
          ) {
            const { downloadUrl } = await storage.presignDownload(obj.objectKey);
            c.header(PROJECTION_HEADER, "hit");
            c.header(DATABASE_STATE_HEADER, "bypassed");
            return c.redirect(downloadUrl, 307);
          }
          const bytes = await storage.get(obj.objectKey);
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          c.header("Content-Type", "image/png");
          return c.body(Buffer.from(bytes));
        }
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
    }
    const game = await service.game(idOrSlug, actor);
    if (!actor && game.status === "completed") {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "assets",
        async (readDb) => ({ payload: await buildCompletedGameAssetsProjection(readDb, game.id) }),
        storeOptions,
      );
    }
    const asset = await service.read(game.id, assetId);
    if (
      storage.presignDownload
      && (c.req.query("redirect") === "1" || (process.env.HOUSE_RUNTIME_PLATFORM === "aws-lambda" && asset.byteLength > 5 * 1024 * 1024))
    ) {
      const { downloadUrl } = await service.downloadUrl(game.id, asset.id, actor);
      return c.redirect(downloadUrl, 307);
    }
    const bytes = await service.content(game.id, assetId, actor);
    c.header("Content-Type", "image/png"); return c.body(Buffer.from(bytes));
  });
  app.get("/api/games/:idOrSlug/assets/:assetId", async (c) => {
    const idOrSlug = c.req.param("idOrSlug");
    const assetId = c.req.param("assetId");
    const actor = c.get("assetActor");
    if (!actor) {
      const cached = await readCompletedGameViewProjection<CompletedGameAssetsProjection>(
        idOrSlug,
        "assets",
        storeOptions,
      );
      if (cached?.payload && Array.isArray(cached.payload.assets)) {
        const asset = cached.payload.assets.find((item) => item.id === assetId);
        c.header(PROJECTION_HEADER, "hit");
        c.header(DATABASE_STATE_HEADER, "bypassed");
        if (!asset) throw new GameAssetError("asset_not_found", 404, "Game asset not found");
        return c.json({ asset });
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
    }
    const game = await service.game(idOrSlug, actor);
    if (!actor && game.status === "completed") {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "assets",
        async (readDb) => ({ payload: await buildCompletedGameAssetsProjection(readDb, game.id) }),
        storeOptions,
      );
    }
    return c.json({ asset: assetDto(await service.read(game.id, assetId)) });
  });
  const handleStageUrl = async (c: Context<GameAssetEnv>) => {
    const actor = requireAssetManager(c.get("assetActor"));
    const game = await service.game(c.req.param("idOrSlug")!, actor, true);
    const bytes = await readBoundedBytes(c.req.raw.body, 4096);
    let body: unknown;
    try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new GameAssetError("asset_invalid", 400, "Stage request must be JSON"); }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new GameAssetError("asset_invalid", 400, "Invalid stage request");
    const rec = body as Record<string, unknown>;
    const requestId = typeof rec.requestId === "string" ? rec.requestId : "";
    const contentType = rec.contentType;
    const byteLength = rec.byteLength;
    const sha256 = typeof rec.sha256 === "string" ? rec.sha256.toLowerCase() : "";
    if (
      !requestId || requestId.length > 200
      || (contentType !== "image/png" && contentType !== "image/jpeg" && contentType !== "image/webp")
      || typeof byteLength !== "number" || !Number.isInteger(byteLength) || byteLength < 1 || byteLength > GAME_ASSET_LIMITS.fileBytes
      || !/^[a-f0-9]{64}$/.test(sha256)
    ) {
      throw new GameAssetError("asset_invalid", 400, "Valid requestId, contentType, byteLength (1..10 MiB), and sha256 are required");
    }
    return c.json(await service.createStageUpload(game.id, actor, { requestId, contentType, byteLength, sha256 }));
  };
  const handleStageCommit = async (c: Context<GameAssetEnv>, kind: "upload" | "replace") => {
    const actor = requireAssetManager(c.get("assetActor"));
    const game = await service.game(c.req.param("idOrSlug")!, actor, true);
    const bytes = await readBoundedBytes(c.req.raw.body, 8192);
    let body: unknown;
    try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new GameAssetError("asset_invalid", 400, "Commit body must be JSON"); }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new GameAssetError("asset_invalid", 400, "Invalid commit body");
    const rec = body as Record<string, unknown>;
    if (typeof rec.stageKey !== "string" || typeof rec.contentType !== "string" || !rec.metadata || typeof rec.metadata !== "object") {
      throw new GameAssetError("asset_invalid", 400, "Commit requires stageKey, contentType, and metadata");
    }
    const parsed = parseMetadata(JSON.stringify(rec.metadata), kind);
    const result = await service.commitStagedUpload(
      game.id,
      actor,
      kind,
      rec.stageKey,
      rec.contentType,
      parsed,
      normalizeGameImage,
      kind === "replace" ? c.req.param("assetId") : undefined,
    );
    await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId: game.id, gameSlug: game.slug, views: ["assets"] }, storeOptions);
    return c.json(result, kind === "upload" ? 201 : 200);
  };
  app.post("/api/games/:idOrSlug/assets/upload-url", (c) => handleStageUrl(c));
  app.post("/api/games/:idOrSlug/assets/commit", (c) => handleStageCommit(c, "upload"));
  app.post("/api/games/:idOrSlug/assets/:assetId/replace-url", (c) => handleStageUrl(c));
  app.put("/api/games/:idOrSlug/assets/:assetId/commit", (c) => handleStageCommit(c, "replace"));
  app.post("/api/games/:idOrSlug/assets", async (c) => {
    const actor = requireAssetManager(c.get("assetActor"));
    const game = await service.game(c.req.param("idOrSlug"), actor, true);
    const result = await service.mutate(game.id, actor, "upload", await multipart(c.req.raw, "upload"));
    await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId: game.id, gameSlug: game.slug, views: ["assets"] }, storeOptions);
    return c.json(result, 201);
  });
  app.put("/api/games/:idOrSlug/assets/:assetId/content", async (c) => {
    const actor = requireAssetManager(c.get("assetActor"));
    const game = await service.game(c.req.param("idOrSlug"), actor, true);
    const result = await service.mutate(game.id, actor, "replace", await multipart(c.req.raw, "replace"), c.req.param("assetId"));
    await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId: game.id, gameSlug: game.slug, views: ["assets"] }, storeOptions);
    return c.json(result);
  });
  for (const kind of ["update", "delete"] as const) {
    app.on(kind === "update" ? "PATCH" : "DELETE", "/api/games/:idOrSlug/assets/:assetId", async (c) => {
      const actor = requireAssetManager(c.get("assetActor"));
      const game = await service.game(c.req.param("idOrSlug"), actor, true);
      const bytes = await readBoundedBytes(c.req.raw.body, 8192);
      const result = await service.mutate(game.id, actor, kind, parseMetadata(new TextDecoder().decode(bytes), kind), c.req.param("assetId"));
      await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId: game.id, gameSlug: game.slug, views: ["assets"] }, storeOptions);
      return c.json(result);
    });
  }
  app.get("/api/game-asset-operations/:requestId", async (c) => c.json({ operation: operationDto(await service.operation(requireAssetManager(c.get("assetActor")), c.req.param("requestId"))) }));
  app.post("/api/game-asset-operations/:requestId/cleanup", async (c) => {
    const actor = requireAssetManager(c.get("assetActor"));
    const bytes = await readBoundedBytes(c.req.raw.body, 1024);
    if (bytes.length) throw new GameAssetError("asset_invalid", 400, "Cleanup does not accept a body");
    return c.json({ operation: operationDto(await service.cleanup(actor, c.req.param("requestId"))) });
  });
  return app;
}
