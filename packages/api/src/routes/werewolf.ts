import { resolveTrustedBundledPersonaFile, type TrustedBundledPersonaAssetResult } from "../services/visual-game-assets.js";
import { GameModelRoutingError } from "../services/game-model-routing.js";
import { refundFrontierSeatsOnGameCancelled } from "../services/frontier-seat-billing.js";
import { loadPayloads, PORTRAIT_URL_TTL_SECONDS, readImageDelivery, readPayload } from "../services/payload-storage.js";
import { isViewerGame } from "../services/game-visibility.js";
import { enabledGameKinds } from "@influence/engine/game-availability";
import { Hono } from "hono";
import { and, eq, isNull, or } from "drizzle-orm";
import { WerewolfRulesVersionError, replayWerewolf } from "@influence/engine/werewolf";
import { resolveWerewolfWatchPosition, type WerewolfWatchPositionIndex } from "@influence/engine/werewolf/watch";
import type { WerewolfThinking } from "@influence/engine/werewolf/thinking";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { requireAuth, requirePermission, requireRole, type AuthEnv } from "../middleware/auth.js";
import { DATABASE_STATE_HEADER, databaseWakingResponse } from "../middleware/database-wake.js";
import { createWerewolfGame, readWerewolfEvents, readWerewolfLiveView, readWerewolfViewWithLatest, WerewolfGameError } from "../services/werewolf-games.js";
import {
  buildCompletedWerewolfMediaProjection,
  buildCompletedWerewolfPresentationProjection,
  buildCompletedWerewolfWatchPositionsProjection,
  buildCompletedWerewolfWatchProjection,
  canServeCompletedWerewolfMediaProjection,
  canServeCompletedWerewolfWatchProjection,
  readWerewolfPresentation,
  resolveCompletedWerewolfMediaAsset,
  resolveCompletedWerewolfPresentation,
  resolvePublicWerewolfCharacter,
  readWerewolfWatch,
  readWerewolfWatchPosition,
  sliceCompletedWerewolfWatchProjection,
  type CompletedWerewolfMediaProjection,
  type CompletedWerewolfPresentationProjection,
  type CompletedWerewolfWatchProjection,
} from "../services/werewolf-presentation.js";
import {
  buildCompletedWerewolfDecisionsProjection,
  readWerewolfDecisions,
  sliceCompletedWerewolfDecisions,
  type CompletedWerewolfDecisionsProjection,
} from "../services/werewolf-decisions.js";
import {
  buildCompletedWerewolfThinkingProjection,
  readWerewolfThinking,
  sliceCompletedWerewolfThinking,
} from "../services/werewolf-thinking.js";
import {
  FrontierSeatBillingError,
  isValidAuthorizedFrontierCredits,
  MAX_AUTHORIZED_FRONTIER_CREDITS,
} from "../services/frontier-seat-billing.js";
import { createWerewolfLobby, fillWerewolfLobby, joinWerewolfLobby, leaveWerewolfLobby, readWerewolfLobby, startWerewolfLobby } from "../services/werewolf-lobbies.js";
import {
  buildAndWriteCompletedGameViewProjection,
  buildAndWritePublicNonCompletedGameViewProjection,
  isCacheableIdlePublicNonCompletedGame,
  mergeCompletedGameViewMapProjection,
  readCompletedGameViewProjection,
  readPublicGamesCatalogProjection,
  readPublicNonCompletedGameViewProjection,
  refreshPublicProjectionsBestEffort,
  slicePublicGamesCatalogForWerewolfList,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";
import { purgeGameMemoryIndex } from "../services/game-memory-index.js";
import { abortWerewolf } from "../services/werewolf-runtime.js";
import { registerWatchableGameBestEffort } from "../services/watch-tracking.js";

export interface WerewolfRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  store?: PublicProjectionStore;
}

type CachedWerewolfCharacterRef = NonNullable<Awaited<ReturnType<typeof resolvePublicWerewolfCharacter>>>;
type CachedWerewolfCharacterMap = Record<string, { portrait?: CachedWerewolfCharacterRef | null; body?: CachedWerewolfCharacterRef | null }>;

export function createWerewolfRoutes(db: DrizzleDB, options: WerewolfRoutesOptions = {}) {
  const app = new Hono<AuthEnv>();
  const storeOptions = options.store ? { store: options.store } : {};
  app.use("/api/werewolf/*", async (c, next) => { c.header("Cache-Control", "private, no-store"); await next(); });
  app.onError((error, c) => {
    if (isTransientDatabaseWakeError(error)) {
      options.onDatabaseWakeFailure?.();
      return databaseWakingResponse(c, error);
    }
    if (error instanceof GameModelRoutingError) return c.json({ error: error.message }, error.status);
    if (error instanceof WerewolfRulesVersionError) return c.json({ error: error.message }, 409);
    if (error instanceof FrontierSeatBillingError) {
      return c.json(
        {
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
          ...(error.details ?? {}),
        },
        error.status,
      );
    }
    if (error instanceof WerewolfGameError) return c.json({ error: error.message }, error.status);
    console.error("[werewolf] Request failed", error);
    return c.json({ error: "Werewolf request failed. Try again." }, 500);
  });
  app.post("/api/werewolf", requireAuth(db), requirePermission("create_game"), requirePermission("start_game"), requireRole("gamer", "admin", "sysop"), async (c) => {
    let input: Record<string, unknown>;
    try { input = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
    if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some((key) => !["audioMode", "visibility", "preset", "agentProfileIds", "providerManifest", "modelRouting", "maxDays", "setup"].includes(key))
      || (input.preset !== "one_wolf" && input.preset !== "two_wolves")
      || !Array.isArray(input.agentProfileIds) || input.agentProfileIds.some((id) => typeof id !== "string")
      || (input.maxDays !== undefined && (!Number.isInteger(input.maxDays) || Number(input.maxDays) < 1 || Number(input.maxDays) > 20))) {
      return c.json({ error: "Choose a valid Werewolf preset, character list, day limit (1–20)." }, 400);
    }
    try {
      const game = await createWerewolfGame(db, c.get("user")!.id, { audioMode: input.audioMode as boolean | undefined, visibility: input.visibility, preset: input.preset,
        agentProfileIds: input.agentProfileIds as string[], providerManifest: input.providerManifest, modelRouting: input.modelRouting,
        ...(input.setup !== undefined ? { setup: input.setup as import("@influence/engine/werewolf/types").WerewolfSetup } : {}),
        ...(input.maxDays !== undefined ? { maxDays: Number(input.maxDays) } : {}) });
      await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId: game.id, gameSlug: game.slug });
      return c.json(game, 201);
    } catch (error) {
      if (error instanceof WerewolfGameError) throw error;
      // Input validation errors are raised before any game is created.
      if (error instanceof Error && /provider manifest|model selection|catalog|Werewolf roster|distinct player names/i.test(error.message)) return c.json({ error: error.message }, 400);
      throw error;
    }
  });
  app.post("/api/werewolf/lobbies", requireAuth(db), requirePermission("create_game"), async c => {
    const input = await c.req.json().catch(() => null);
    if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some(key => !["audioMode", "visibility", "preset", "providerManifest", "modelRouting", "maxDays", "setup", "personaPool", "fillStrategy", "visualMode", "visualFailurePolicy", "visualImageModel", "visualFallbackImageModel", "visualFallbackTrigger"].includes(key))
      || !["one_wolf", "two_wolves"].includes(input.preset)
      || (input.maxDays !== undefined && (!Number.isInteger(input.maxDays) || input.maxDays < 1 || input.maxDays > 20))) return c.json({ error: "Choose a Werewolf preset and a day limit from 1 to 20." }, 400);
    const lobby = await createWerewolfLobby(db, c.get("user").id, input);
    await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId: lobby.id, gameSlug: lobby.slug });
    return c.json(lobby, 201);
  });
  app.get("/api/werewolf/:id/lobby", async c => {
    const id = c.req.param("id");
    const cached =
      (await readCompletedGameViewProjection<Awaited<ReturnType<typeof readWerewolfLobby>>>(
        id,
        "werewolf-lobby",
        storeOptions,
      ))
      ?? (await readPublicNonCompletedGameViewProjection<Awaited<ReturnType<typeof readWerewolfLobby>>>(
        id,
        "werewolf-lobby",
        storeOptions,
      ));
    if (cached && cached.gameKind === "werewolf") {
      c.header(PROJECTION_HEADER, "hit");
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return c.json(cached.payload);
    }
    const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
    c.header(PROJECTION_HEADER, "miss");
    c.header(DATABASE_STATE_HEADER, dbState);
    const [game] = await db
      .select()
      .from(schema.games)
      .where(and(eq(schema.games.gameKind, "werewolf"), or(eq(schema.games.id, id), eq(schema.games.slug, id))))
      .limit(1);
    const lobby = game?.status === "completed"
      ? await buildAndWriteCompletedGameViewProjection(
          db,
          game,
          "werewolf-lobby",
          async (readDb) => ({ payload: await readWerewolfLobby(readDb, id) }),
          storeOptions,
        )
      : game && isCacheableIdlePublicNonCompletedGame(game)
        ? await buildAndWritePublicNonCompletedGameViewProjection(
            db,
            game,
            "werewolf-lobby",
            async (readDb, freshGame) => {
              const built = await readWerewolfLobby(readDb, freshGame.id);
              const shouldCache =
                !built.episode
                || (built.episode.status !== "queued" && built.episode.status !== "generating");
              return { payload: built, shouldCache };
            },
            storeOptions,
          )
        : await readWerewolfLobby(db, id);
    if (game && (game.status === "in_progress" || game.status === "suspended")) {
      await registerWatchableGameBestEffort(game.id, "werewolf");
    }
    return c.json(lobby);
  });
  app.post("/api/werewolf/:id/join", requireAuth(db), async c => {
    const input = await c.req.json().catch(() => null);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return c.json({ error: "Choose an owned agent." }, 400);
    }
    const keys = Object.keys(input);
    const allowedKeys = new Set([
      "agentProfileId",
      "acceptedMaxFrontierCredits",
      "useDefaultModel",
    ]);
    if (
      keys.some((k) => !allowedKeys.has(k)) ||
      typeof input.agentProfileId !== "string" ||
      !input.agentProfileId.trim()
    ) {
      return c.json({ error: "Choose an owned agent." }, 400);
    }
    let acceptedMaxFrontierCredits: number | undefined;
    if (input.acceptedMaxFrontierCredits !== undefined) {
      if (!isValidAuthorizedFrontierCredits(input.acceptedMaxFrontierCredits)) {
        return c.json(
          {
            error: `acceptedMaxFrontierCredits must be an integer between 0 and ${MAX_AUTHORIZED_FRONTIER_CREDITS}.`,
          },
          400,
        );
      }
      acceptedMaxFrontierCredits = input.acceptedMaxFrontierCredits;
    }
    let useDefaultModel: boolean | undefined;
    if (input.useDefaultModel !== undefined) {
      if (typeof input.useDefaultModel !== "boolean") {
        return c.json({ error: "useDefaultModel must be a boolean." }, 400);
      }
      useDefaultModel = input.useDefaultModel;
    }
    const joinOptions =
      acceptedMaxFrontierCredits !== undefined || useDefaultModel !== undefined
        ? {
            ...(acceptedMaxFrontierCredits !== undefined ? { acceptedMaxFrontierCredits } : {}),
            ...(useDefaultModel !== undefined ? { useDefaultModel } : {}),
          }
        : undefined;
    const joined = await joinWerewolfLobby(
      db,
      c.req.param("id"),
      c.get("user").id,
      input.agentProfileId,
      joinOptions,
    );
    await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId: c.req.param("id") });
    return c.json(joined);
  });
  app.delete("/api/werewolf/:id/seats/:playerId", requireAuth(db), async c => {
    await leaveWerewolfLobby(db, c.req.param("id"), c.get("user").id, c.req.param("playerId"));
    await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId: c.req.param("id") });
    return c.json({ removed: true });
  });
  app.post("/api/werewolf/:id/fill", requireAuth(db), requirePermission("fill_game"), async c => {
    const filled = await fillWerewolfLobby(db, c.req.param("id"));
    await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId: c.req.param("id") });
    return c.json(filled);
  });
  app.post("/api/werewolf/:id/start", requireAuth(db), requirePermission("start_game"), requireRole("gamer", "admin", "sysop"), async c => {
    const started = await startWerewolfLobby(db, c.req.param("id"));
    await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId: c.req.param("id") });
    await registerWatchableGameBestEffort(started.id ?? c.req.param("id"), "werewolf");
    return c.json(started);
  });
  const readOptions = {
    ...(options.ensureDatabaseReady ? { ensureDatabaseReady: options.ensureDatabaseReady } : {}),
    ...(options.store ? { store: options.store } : {}),
  };
  app.get("/api/werewolf", async (c) => {
    c.header("Cache-Control", "private, no-store");
    if (!enabledGameKinds().includes("werewolf")) {
      c.header(PROJECTION_HEADER, "hit");
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return c.json([]);
    }
    const catalog = await readPublicGamesCatalogProjection(db, readOptions);
    c.header(PROJECTION_HEADER, catalog.source);
    c.header(DATABASE_STATE_HEADER, catalog.dbState);
    return c.json(slicePublicGamesCatalogForWerewolfList(catalog.data, { limit: 100 }));
  });
  // Search invokes this only on demand. Unlike the legacy list, it includes older games.
  app.get("/api/werewolf-search", async c => {
    c.header("Cache-Control", "private, no-store");
    if (!enabledGameKinds().includes("werewolf")) {
      c.header(PROJECTION_HEADER, "hit");
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return c.json([]);
    }
    const catalog = await readPublicGamesCatalogProjection(db, readOptions);
    c.header(PROJECTION_HEADER, catalog.source);
    c.header(DATABASE_STATE_HEADER, catalog.dbState);
    return c.json(slicePublicGamesCatalogForWerewolfList(catalog.data));
  });
  for (const route of ["/api/werewolf/:id/presentation", "/api/werewolf/:id/media/:asset", "/api/werewolf/:id/characters/:player"]) {
    app.get(route, async c => {
      const audience = c.req.query("audience") ?? "mystery";
      if (audience !== "mystery" && audience !== "omniscient") return c.json({ error: "Choose mystery or omniscient" }, 400);
      const raw = c.req.query("cursor"), cursor = raw === undefined ? undefined : Number(raw);
      if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 1)) return c.json({ error: "Invalid replay position" }, 400);
      const publishedBefore = c.req.query("publishedBefore");
      if (publishedBefore !== undefined && (!Number.isFinite(Date.parse(publishedBefore)) || new Date(publishedBefore).toISOString() !== publishedBefore)) return c.json({ error: "Invalid publication snapshot" }, 400);
      const player = c.req.param("player");
      if (player) {
        const imageKind = c.req.query("image") === "body" ? "body" : "portrait";
        const gameKey = c.req.param("id")!;
        const parseCachedWerewolfCharacterRef = (
          raw: unknown,
        ): { status: "negative" } | { status: "valid"; ref: CachedWerewolfCharacterRef } | { status: "malformed" } => {
          if (raw === null) return { status: "negative" };
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { status: "malformed" };
          const candidate = raw as Record<string, unknown>;
          if ("kind" in candidate) {
            if (candidate.kind === "bundled") {
              if (typeof candidate.file !== "string" || typeof candidate.contentType !== "string") {
                return { status: "malformed" };
              }
              return { status: "valid", ref: raw as CachedWerewolfCharacterRef };
            }
            if (candidate.kind === "local") {
              if (typeof candidate.key !== "string" || !candidate.key) return { status: "malformed" };
              return { status: "valid", ref: raw as CachedWerewolfCharacterRef };
            }
            if (candidate.kind === "public") {
              if (typeof candidate.url !== "string" || !candidate.url) return { status: "malformed" };
              return { status: "valid", ref: raw as CachedWerewolfCharacterRef };
            }
            return { status: "malformed" };
          }
          if (
            typeof candidate.key === "string"
            && candidate.key.length > 0
            && typeof candidate.byteLength === "number"
            && Number.isFinite(candidate.byteLength)
          ) {
            return { status: "valid", ref: raw as CachedWerewolfCharacterRef };
          }
          return { status: "malformed" };
        };

        const deliverWerewolfCharacter = async (
          image: CachedWerewolfCharacterRef,
          source: "hit" | "miss",
          dbState: "bypassed" | "warm" | "woken",
          preResolvedBundled?: TrustedBundledPersonaAssetResult,
        ) => {
          c.header(PROJECTION_HEADER, source);
          c.header(DATABASE_STATE_HEADER, dbState);
          if ("kind" in image) {
            if (image.kind === "bundled") {
              const trusted = preResolvedBundled ?? await resolveTrustedBundledPersonaFile(image.file, imageKind);
              if (trusted.status === "missing_canonical") {
                console.warn("[werewolf] Bundled character asset missing at canonical path", {
                  gameKey,
                  player,
                  imageKind,
                  path: trusted.path,
                });
                return c.json({ error: "Frozen character reference unavailable" }, 404);
              }
              if (trusted.status !== "ready") {
                return c.json({ error: "Frozen character reference unavailable" }, 404);
              }
              const file = Bun.file(trusted.path);
              if (!await file.exists()) return c.json({ error: "Frozen character reference unavailable" }, 404);
              c.header("Content-Type", trusted.contentType);
              c.header("Content-Length", String(file.size));
              if (c.req.raw.method === "HEAD") return c.body(null);
              return c.body(file.stream());
            }
            const url = image.kind === "local" ? `/api/uploads/local?${new URLSearchParams({ key: image.key })}` : image.url;
            c.header("Referrer-Policy", "no-referrer");
            return c.redirect(url, 307);
          }
          const expiresIn = c.req.raw.method === "HEAD" ? undefined : PORTRAIT_URL_TTL_SECONDS;
          const { contentType, url } = await readImageDelivery(image, expiresIn, c.req.raw.signal);
          if (url) {
            c.header("Referrer-Policy", "no-referrer");
            return c.redirect(url, 302);
          }
          c.header("Content-Type", contentType);
          c.header("Content-Length", String(image.byteLength));
          return c.body(null);
        };

        const cachedMap = await readCompletedGameViewProjection<CachedWerewolfCharacterMap>(
          gameKey,
          "werewolf-characters",
          storeOptions,
        );
        if (cachedMap && cachedMap.gameKind === "werewolf" && Object.hasOwn(cachedMap.payload, player)) {
          const entry = cachedMap.payload[player];
          if (entry && typeof entry === "object" && !Array.isArray(entry) && Object.hasOwn(entry, imageKind)) {
            const parsed = parseCachedWerewolfCharacterRef(entry[imageKind]);
            if (parsed.status === "negative") {
              c.header(PROJECTION_HEADER, "hit");
              c.header(DATABASE_STATE_HEADER, "bypassed");
              return c.json({ error: "Frozen character reference unavailable" }, 404);
            }
            if (parsed.status === "valid") {
              const cachedRef = parsed.ref;
              if ("kind" in cachedRef && cachedRef.kind === "bundled") {
                const trusted = await resolveTrustedBundledPersonaFile(cachedRef.file, imageKind);
                if (trusted.status === "ready" || trusted.status === "missing_canonical") {
                  return deliverWerewolfCharacter(cachedRef, "hit", "bypassed", trusted);
                }
                // Untrusted, symlink-escaped, or stale foreign bundled path: fall through to canonical DB resolution and heal cache.
              } else {
                return deliverWerewolfCharacter(cachedRef, "hit", "bypassed");
              }
            }
            // Malformed cached entry: fall through to canonical DB resolution and heal cache.
          }
        }

        const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
        const image = await resolvePublicWerewolfCharacter(db, gameKey, player, imageKind);
        const [gameRow] = await db
          .select({ id: schema.games.id, slug: schema.games.slug, gameKind: schema.games.gameKind, status: schema.games.status, hiddenAt: schema.games.hiddenAt, config: schema.games.config })
          .from(schema.games)
          .where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, gameKey), eq(schema.games.slug, gameKey))))
          .limit(1);
        if (gameRow && gameRow.status === "completed") {
          await mergeCompletedGameViewMapProjection<CachedWerewolfCharacterMap[string]>(
            db,
            gameRow,
            "werewolf-characters",
            (existing) => ({
              ...existing,
              [player]: {
                ...(existing[player] ?? {}),
                [imageKind]: image ?? null,
              },
            }),
            storeOptions,
          );
        }
        if (!image) {
          c.header(PROJECTION_HEADER, "miss");
          c.header(DATABASE_STATE_HEADER, dbState);
          return c.json({ error: "Frozen character reference unavailable" }, 404);
        }
        return deliverWerewolfCharacter(image, "miss", dbState);
      }
      const asset = c.req.param("asset");
      if (asset) {
        const gameKey = c.req.param("id")!;
        const cachedMedia = await readCompletedGameViewProjection<CompletedWerewolfMediaProjection>(
          gameKey,
          "werewolf-media",
          storeOptions,
        );
        if (
          cachedMedia
          && cachedMedia.gameKind === "werewolf"
          && cachedMedia.payload?.permitted
          && canServeCompletedWerewolfMediaProjection(cachedMedia.payload, publishedBefore)
        ) {
          const resolved = resolveCompletedWerewolfMediaAsset(cachedMedia.payload, audience, cursor, asset);
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          if (!resolved.permitted) return c.json({ error: "Image not available at this replay position" }, 404);
          if (!resolved.payload) return c.json({ error: "Image not found" }, 404);
          const bytes = await readPayload(resolved.payload);
          c.header("Content-Type", "image/png");
          return c.body(new Uint8Array(bytes));
        }

        const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
        c.header(PROJECTION_HEADER, "miss");
        c.header(DATABASE_STATE_HEADER, dbState);
        const [gameRow] = await db
          .select({ id: schema.games.id, slug: schema.games.slug, gameKind: schema.games.gameKind, status: schema.games.status, hiddenAt: schema.games.hiddenAt, config: schema.games.config })
          .from(schema.games)
          .where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, gameKey), eq(schema.games.slug, gameKey))))
          .limit(1);
        if (gameRow && isViewerGame(gameRow) && gameRow.status === "completed") {
          const built = await buildAndWriteCompletedGameViewProjection(
            db,
            gameRow,
            "werewolf-media",
            async (readDb) => buildCompletedWerewolfMediaProjection(readDb, gameRow.id),
            storeOptions,
          );
          if (built && canServeCompletedWerewolfMediaProjection(built, publishedBefore)) {
            const resolved = resolveCompletedWerewolfMediaAsset(built, audience, cursor, asset);
            if (!resolved.permitted) return c.json({ error: "Image not available at this replay position" }, 404);
            if (!resolved.payload) return c.json({ error: "Image not found" }, 404);
            const bytes = await readPayload(resolved.payload);
            c.header("Content-Type", "image/png");
            return c.body(new Uint8Array(bytes));
          }
        }
        const { presentation, permitted } = await readWerewolfPresentation(db, gameKey, audience, cursor, publishedBefore);
        if (!permitted.has(asset)) return c.json({ error: "Image not available at this replay position" }, 404);
        const [image] = await loadPayloads(db.select({ bytes: schema.visualArtifacts.image }).from(schema.visualArtifacts)
          .where(and(eq(schema.visualArtifacts.id, asset), eq(schema.visualArtifacts.gameId, presentation.view.gameId))));
        if (!image) return c.json({ error: "Image not found" }, 404);
        c.header("Content-Type", "image/png"); return c.body(new Uint8Array(image.bytes));
      }
      const gameKey = c.req.param("id")!;
      const presentationView = audience === "omniscient"
        ? "werewolf-presentation-omniscient"
        : "werewolf-presentation-mystery";
      const cachedPresentation = await readCompletedGameViewProjection<CompletedWerewolfPresentationProjection>(
        gameKey,
        presentationView,
        storeOptions,
      );
      if (
        cachedPresentation
        && cachedPresentation.gameKind === "werewolf"
        && cachedPresentation.payload?.frames
        && canServeCompletedWerewolfMediaProjection(cachedPresentation.payload, publishedBefore)
      ) {
        c.header(PROJECTION_HEADER, "hit");
        c.header(DATABASE_STATE_HEADER, "bypassed");
        return c.json(resolveCompletedWerewolfPresentation(cachedPresentation.payload, cursor, publishedBefore));
      }

      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const [gameRow] = await db
        .select({ id: schema.games.id, slug: schema.games.slug, gameKind: schema.games.gameKind, status: schema.games.status, hiddenAt: schema.games.hiddenAt, config: schema.games.config })
        .from(schema.games)
        .where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, gameKey), eq(schema.games.slug, gameKey))))
        .limit(1);
      if (gameRow && isViewerGame(gameRow) && gameRow.status === "completed") {
        const built = await buildAndWriteCompletedGameViewProjection(
          db,
          gameRow,
          presentationView,
          async (readDb) => buildCompletedWerewolfPresentationProjection(readDb, gameRow.id, audience),
          storeOptions,
        );
        if (built && canServeCompletedWerewolfMediaProjection(built, publishedBefore)) {
          return c.json(resolveCompletedWerewolfPresentation(built, cursor, publishedBefore));
        }
      }

      const { presentation } = await readWerewolfPresentation(db, gameKey, audience, cursor, publishedBefore);
      return c.json(presentation);
    });
  }
  app.get("/api/werewolf/:id/watch-position", async c => {
    const id = c.req.param("id");
    const from = c.req.query("from"), to = c.req.query("to"), rawCursor = c.req.query("cursor"), cursor = Number(rawCursor), key = c.req.query("cue");
    if (["from","to","cursor","cue"].some(name => c.req.queries(name)?.length !== 1) || (from !== "mystery" && from !== "omniscient") || (to !== "mystery" && to !== "omniscient") || !rawCursor || !/^[1-9]\d*$/.test(rawCursor) || !Number.isSafeInteger(cursor) || !key || key.length > 512) return c.json({error:"Invalid watch position"}, 400);

    const resolveFromIndex = (index: WerewolfWatchPositionIndex) => {
      try {
        return resolveWerewolfWatchPosition(index, from, to, cursor, key);
      } catch (error) {
        if (error instanceof Error && ["Invalid watch position", "Unavailable watch cue", "Unavailable watch position", "Invalid watch cue"].includes(error.message)) {
          throw new WerewolfGameError(error.message, 400);
        }
        throw error;
      }
    };

    const cached = await readCompletedGameViewProjection<WerewolfWatchPositionIndex>(
      id,
      "werewolf-watch-positions",
      storeOptions,
    );
    if (cached && cached.gameKind === "werewolf" && cached.payload?.gameId) {
      c.header(PROJECTION_HEADER, "hit");
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return c.json(resolveFromIndex(cached.payload));
    }

    const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
    c.header(PROJECTION_HEADER, "miss");
    c.header(DATABASE_STATE_HEADER, dbState);
    const [gameRow] = await db
      .select({ id: schema.games.id, slug: schema.games.slug, gameKind: schema.games.gameKind, status: schema.games.status, hiddenAt: schema.games.hiddenAt, config: schema.games.config })
      .from(schema.games)
      .where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))))
      .limit(1);
    if (gameRow && isViewerGame(gameRow) && gameRow.status === "completed") {
      const built = await buildAndWriteCompletedGameViewProjection(
        db,
        gameRow,
        "werewolf-watch-positions",
        async (readDb) => buildCompletedWerewolfWatchPositionsProjection(readDb, gameRow.id),
        storeOptions,
      );
      if (built) {
        return c.json(resolveFromIndex(built));
      }
    }
    return c.json(await readWerewolfWatchPosition(db, id, from, to, cursor, key));
  });
  app.get("/api/werewolf/:id/watch", async c => {
    const id = c.req.param("id");
    const audience = c.req.query("audience") ?? "mystery";
    if (audience !== "mystery" && audience !== "omniscient") return c.json({ error: "Choose mystery or omniscient" }, 400);
    const fromCursor = Number(c.req.query("fromCursor") ?? 1), limit = Number(c.req.query("limit") ?? 32);
    if (!Number.isSafeInteger(fromCursor) || fromCursor < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 64) return c.json({error: "Invalid watch window"}, 400);
    const cutoff = c.req.query("publishedBefore");
    if (cutoff !== undefined && (!Number.isFinite(Date.parse(cutoff)) || new Date(cutoff).toISOString() !== cutoff)) return c.json({error: "Invalid publication snapshot"}, 400);

    const viewName = audience === "omniscient" ? "werewolf-watch-omniscient" : "werewolf-watch-mystery";
    const cached = await readCompletedGameViewProjection<CompletedWerewolfWatchProjection>(
      id,
      viewName,
      storeOptions,
    );
    if (
      cached
      && cached.gameKind === "werewolf"
      && cached.payload?.fullWindow
      && canServeCompletedWerewolfWatchProjection(cached.payload, cutoff)
    ) {
      c.header(PROJECTION_HEADER, "hit");
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return c.json(sliceCompletedWerewolfWatchProjection(cached.payload, fromCursor, limit, cutoff));
    }

    const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
    c.header(PROJECTION_HEADER, "miss");
    c.header(DATABASE_STATE_HEADER, dbState);
    const [game] = await db
      .select({ id: schema.games.id, slug: schema.games.slug, gameKind: schema.games.gameKind, status: schema.games.status, hiddenAt: schema.games.hiddenAt, config: schema.games.config })
      .from(schema.games)
      .where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))))
      .limit(1);
    if (game && isViewerGame(game) && game.status === "completed") {
      const built = await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        viewName,
        async (readDb) => buildCompletedWerewolfWatchProjection(readDb, game.id, audience),
        storeOptions,
      );
      if (built && canServeCompletedWerewolfWatchProjection(built, cutoff)) {
        return c.json(sliceCompletedWerewolfWatchProjection(built, fromCursor, limit, cutoff));
      }
    }
    if (game && (game.status === "in_progress" || game.status === "suspended")) {
      await registerWatchableGameBestEffort(game.id, "werewolf");
    }
    return c.json(await readWerewolfWatch(db, id, audience, fromCursor, limit, cutoff));
  });
  app.get("/api/werewolf/:id/decisions", async c => {
    const id = c.req.param("id");
    const audience = c.req.query("audience") ?? "mystery";
    const cursor = Number(c.req.query("cursor"));
    const actorId = c.req.query("actorId") ?? "";
    if (audience !== "mystery" && audience !== "omniscient") return c.json({ error: "Choose mystery or omniscient" }, 400);
    if (!Number.isSafeInteger(cursor) || cursor < 1 || !actorId.trim()) return c.json({ error: "Choose a player and replay position" }, 400);

    const viewName = audience === "omniscient" ? "werewolf-decisions-omniscient" : "werewolf-decisions-mystery";
    const cached = await readCompletedGameViewProjection<CompletedWerewolfDecisionsProjection>(
      id,
      viewName,
      storeOptions,
    );
    if (cached && cached.gameKind === "werewolf" && cached.payload?.byActor) {
      c.header(PROJECTION_HEADER, "hit");
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return c.json(sliceCompletedWerewolfDecisions(cached.payload, cursor, actorId));
    }

    const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
    c.header(PROJECTION_HEADER, "miss");
    c.header(DATABASE_STATE_HEADER, dbState);
    const [gameRow] = await db
      .select({ id: schema.games.id, slug: schema.games.slug, gameKind: schema.games.gameKind, status: schema.games.status, hiddenAt: schema.games.hiddenAt, config: schema.games.config })
      .from(schema.games)
      .where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))))
      .limit(1);
    if (gameRow && isViewerGame(gameRow) && gameRow.status === "completed") {
      const built = await buildAndWriteCompletedGameViewProjection(
        db,
        gameRow,
        viewName,
        async (readDb) => buildCompletedWerewolfDecisionsProjection(readDb, gameRow.id, audience),
        storeOptions,
      );
      if (built) {
        return c.json(sliceCompletedWerewolfDecisions(built, cursor, actorId));
      }
    }
    return c.json(await readWerewolfDecisions(db, id, audience, cursor, actorId));
  });
  app.get("/api/werewolf/:id/thinking", async c => {
    const id = c.req.param("id");
    const audience = c.req.query("audience") ?? "mystery";
    const cursor = Number(c.req.query("cursor"));
    if (!Number.isSafeInteger(cursor) || cursor < 1) return c.json({ error: "Choose a replay position" }, 400);
    if (audience !== "omniscient") {
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return c.json({ error: "Thinking is available only in Omniscient mode" }, 403);
    }

    const cached = await readCompletedGameViewProjection<WerewolfThinking>(
      id,
      "werewolf-thinking-omniscient",
      storeOptions,
    );
    if (cached && cached.gameKind === "werewolf" && Array.isArray(cached.payload?.entries)) {
      c.header(PROJECTION_HEADER, "hit");
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return c.json(sliceCompletedWerewolfThinking(cached.payload, cursor));
    }

    const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
    c.header(PROJECTION_HEADER, "miss");
    c.header(DATABASE_STATE_HEADER, dbState);
    const [gameRow] = await db
      .select({ id: schema.games.id, slug: schema.games.slug, gameKind: schema.games.gameKind, status: schema.games.status, hiddenAt: schema.games.hiddenAt, config: schema.games.config })
      .from(schema.games)
      .where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))))
      .limit(1);
    if (gameRow && isViewerGame(gameRow) && gameRow.status === "completed") {
      const built = await buildAndWriteCompletedGameViewProjection(
        db,
        gameRow,
        "werewolf-thinking-omniscient",
        async (readDb) => buildCompletedWerewolfThinkingProjection(readDb, gameRow.id),
        storeOptions,
      );
      if (built) {
        return c.json(sliceCompletedWerewolfThinking(built, cursor));
      }
    }
    return c.json(await readWerewolfThinking(db, id, audience, cursor));
  });
  app.get("/api/werewolf/:id", async (c) => {
    const id = c.req.param("id");
    const audience = c.req.query("audience") ?? "mystery";
    if (audience !== "mystery" && audience !== "omniscient") return c.json({ error: "Choose mystery or omniscient" }, 400);
    const cursor = c.req.query("cursor");
    const viewName = audience === "omniscient" ? "werewolf-view-omniscient" : "werewolf-view-mystery";
    if (cursor === undefined) {
      const cached = await readCompletedGameViewProjection<Record<string, unknown>>(id, viewName, storeOptions);
      if (cached && cached.gameKind === "werewolf") {
        c.header(PROJECTION_HEADER, "hit");
        c.header(DATABASE_STATE_HEADER, "bypassed");
        return c.json(cached.payload);
      }
    }
    const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
    c.header(PROJECTION_HEADER, "miss");
    c.header(DATABASE_STATE_HEADER, dbState);
    const [game] = await db.select().from(schema.games).where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))));
    if (!game || !isViewerGame(game)) return c.json({ error: "Game not found" }, 404);
    if (!game.startedAt) throw new WerewolfGameError("This game has not started. Open its casting lobby.");
    if (game.status === "in_progress" || game.status === "suspended") {
      await registerWatchableGameBestEffort(game.id, "werewolf");
    }
    if (cursor === undefined) {
      const payload = game.status === "completed"
        ? await buildAndWriteCompletedGameViewProjection(
            db,
            game,
            viewName,
            async (readDb) => {
              const { view, voteProgress } = await readWerewolfLiveView(readDb, game.id, audience, false, game.config);
              return { payload: { slug: game.slug, status: game.status, latestCursor: view.cursor, view, voteProgress } };
            },
            storeOptions,
          )
        : await (async () => {
            const { view, voteProgress } = await readWerewolfLiveView(db, game.id, audience, game.status === "in_progress", game.config);
            return { slug: game.slug, status: game.status, latestCursor: view.cursor, view, voteProgress };
          })();
      return c.json(payload);
    }
    const { view, latestCursor } = await readWerewolfViewWithLatest(db, game.id, audience, Number(cursor), game.config);
    return c.json({ slug: game.slug, status: game.status, latestCursor, view, voteProgress: null });
  });
  app.post("/api/werewolf/:id/stop", requireAuth(db), requirePermission("stop_game"), async (c) => {
    const id = c.req.param("id");
    const stopped = await db.transaction(async (tx) => {
      const [game] = await tx.select().from(schema.games).where(and(eq(schema.games.id, id), eq(schema.games.gameKind, "werewolf"))).for("update");
      if (!game || !["waiting", "in_progress", "suspended"].includes(game.status)) return null;
      const events = await readWerewolfEvents(tx, id);
      let outcome;
      try { outcome = events.length ? replayWerewolf(events).outcome : null; }
      catch { throw new WerewolfGameError("Canonical history needs repair before changing execution", 409); }
      const status = outcome ? "suspended" as const : "cancelled" as const;
      await tx.update(schema.games).set({ status, ...(outcome ? {} : { endedAt: new Date().toISOString() }) }).where(eq(schema.games.id, id));
      if (status === "cancelled") {
        await refundFrontierSeatsOnGameCancelled(tx, { gameId: id, reason: "operator_stop" });
        await purgeGameMemoryIndex(tx, id);
      }
      await tx.update(schema.gameRunOwners).set({ status: "revoked", revokedAt: new Date().toISOString(), failureReason: outcome ? "retrospective_paused" : "operator_stop" })
        .where(and(eq(schema.gameRunOwners.gameId, id), eq(schema.gameRunOwners.status, "active")));
      return status;
    });
    if (!stopped) return c.json({ error: "Game is not running" }, 409);
    abortWerewolf(id);
    await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId: id });
    return c.json({ stopped: true, status: stopped });
  });
  return app;
}
