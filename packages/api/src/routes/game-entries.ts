import { Hono } from "hono";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import { and, eq, or } from "drizzle-orm";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { optionalAuth, type AuthEnv } from "../middleware/auth.js";
import { DATABASE_STATE_HEADER, databaseWakingResponse } from "../middleware/database-wake.js";
import {
  isCacheableIdlePublicNonCompletedGame,
  mergeCompletedGameViewMapProjection,
  mergePublicNonCompletedCardPortraitsProjection,
  readCompletedGameViewProjection,
  readPublicGameEntrySnapshot,
  readPublicNonCompletedCardPortraitsProjection,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { readPayload, storeImage, type StoredPayload } from "../services/payload-storage.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";
import { canAccessPuzzler, hasPuzzlerAccess } from "../services/puzzler/access";
import { isViewerGame } from "../services/game-visibility.js";
import { readEpisodeCast, type EpisodeCast } from "../services/episode-presentation.js";
import { readWerewolfCharacter } from "../services/werewolf-presentation.js";
import { readGameCardCutout, readGameCardCutoutSourceSignatures } from "../services/game-card-cutout.js";
import {
  hasMissingOpeningCastCardPortraitSlot,
  renderGameCardPortraitPng,
  scheduleOpeningCastCardPortraitWarm,
  type CardPortraitGameIdentity,
} from "../services/game-card-portraits.js";
import { PublicArtworkOverloadedError, withPublicArtworkCapacity } from "../services/public-artwork-admission.js";
import { registerWatchableGameBestEffort } from "../services/watch-tracking.js";

export { renderGameCardPortraitPng };

export interface GameEntryRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  store?: PublicProjectionStore;
}

/** Routing identity only. Detail, watch and media routes still authorize their own reads. */
export function createGameEntryRoutes(db: DrizzleDB, options: GameEntryRoutesOptions = {}) {
  const app = new Hono<AuthEnv>();
  const readOptions = {
    ...(options.ensureDatabaseReady ? { ensureDatabaseReady: options.ensureDatabaseReady } : {}),
    ...(options.store ? { store: options.store } : {}),
  };
  const readSession = optionalAuth(db);
  app.get("/api/game-entries/:idOrSlug", async c => {
    c.header("Cache-Control", "private, no-store");
    const key = c.req.param("idOrSlug");
    try {
      const result = await readPublicGameEntrySnapshot(db, key, readOptions);
      // Restricted routing identities never enter the public snapshot or shared ID map.
      if (!result) {
        // A completed public hit must stay free of account queries, even with a bearer.
        await readSession(c, async () => {});
        if (!hasPuzzlerAccess(c.get("userPermissions") ?? [])) return c.json({ error: "Game not found" }, 404);
        const { id, slug, gameKind } = schema.games;
        const [match] = await db.select({ id, slug, gameKind }).from(schema.games)
          .where(and(eq(gameKind, "puzzler"), or(eq(id, key), eq(slug, key))));
        if (match && await canAccessPuzzler(db, c.get("user")?.id)) {
          return c.json({ ...match, visibility: "unlisted" });
        }
      }
      if (!result) return c.json({ error: "Game not found" }, 404);
      c.header(PROJECTION_HEADER, result.source);
      c.header(DATABASE_STATE_HEADER, result.dbState);
      const { id, slug, gameKind, visibility } = result.data;
      if (result.source === "miss" && (gameKind === "influence" || gameKind === "werewolf")) {
        await registerWatchableGameBestEffort(id, gameKind);
      }
      return c.json({ id, slug, gameKind, visibility });
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });
  // Anonymous share data. Page metadata and full card read completed-public games from S3 with zero DB queries.
  app.get("/api/game-entries/:idOrSlug/card", async c => {
    c.header("Cache-Control", "private, no-store");
    const key = c.req.param("idOrSlug");
    const metadataOnly = c.req.query("view") === "metadata";
    try {
      if (metadataOnly) {
        const result = await readPublicGameEntrySnapshot(db, key, readOptions);
        if (!result) return c.json({ error: "Game not found" }, 404);
        c.header(PROJECTION_HEADER, result.source);
        c.header(DATABASE_STATE_HEADER, result.dbState);
        const { id, slug, gameKind, status, visibility, title, description, coverUrl } = result.data;
        return c.json({ id, slug, gameKind, status, visibility, title, description, coverUrl });
      }
      return await withPublicArtworkCapacity(async () => {
        const result = await readPublicGameEntrySnapshot(db, key, {
          ...readOptions,
          requireCast: true,
        });
        if (!result) return c.json({ error: "Game not found" }, 404);
        c.header(PROJECTION_HEADER, result.source);
        c.header(DATABASE_STATE_HEADER, result.dbState);
        const { id, slug, gameKind, status, visibility, title, description, coverUrl, cast } = result.data;
        return c.json({ id, slug, gameKind, status, visibility, title, description, coverUrl, cast: cast ?? [] });
      });
    } catch (error) {
      if (error instanceof PublicArtworkOverloadedError) {
        c.header("Retry-After", "5");
        return c.json({ error: "Artwork is busy. Try again shortly." }, 503);
      }
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });
  // The caller selects only an opening-cast identity, never a URL or later scene.
  // The underlying reader accepts application-owned assets only and disallows redirects.
  app.get("/api/game-entries/:idOrSlug/card/portrait/:player", async c => {
    c.header("Cache-Control", "private, no-store");
    const kind = c.req.query("kind") ?? "portrait";
    if (kind !== "portrait" && kind !== "cutout") return c.json({error:"Invalid artwork kind"},400);
    const key = c.req.param("idOrSlug");
    const playerId = c.req.param("player");
    const portraitKey = `${kind}:${playerId}`;
    const storeOptions = options.store ? { store: options.store } : {};
    try {
      const completedCached = await readCompletedGameViewProjection<Record<string, StoredPayload<Buffer> | null>>(
        key,
        "card-portraits",
        storeOptions,
      );
      const cached =
        completedCached
        ?? (await readPublicNonCompletedCardPortraitsProjection<Record<string, StoredPayload<Buffer> | null>>(
          key,
          storeOptions,
        ));
      if (cached && Object.hasOwn(cached.payload, portraitKey)) {
        const pointer = cached.payload[portraitKey];
        if (pointer === null) {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json({ error: "Portrait not found" }, 404);
        }
        if (pointer && pointer.storage === "private-payload-v1") {
          const bytes = await readPayload(pointer);
          c.header("Content-Type", "image/png");
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.body(new Uint8Array(bytes));
        }
      }

      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const [game] = await db.select({id:schema.games.id, slug:schema.games.slug, gameKind:schema.games.gameKind,
        status:schema.games.status, seasonId:schema.games.seasonId, config:schema.games.config, hiddenAt:schema.games.hiddenAt})
        .from(schema.games).where(or(eq(schema.games.id,key), eq(schema.games.slug,key)));
      if (!game || !isViewerGame(game) || !isOrdinaryGameKind(game.gameKind)) return c.json({error:"Game not found"},404);
      const portraitGame = { ...game!, gameKind: game!.gameKind };
      let siblingWarmTarget: { game: CardPortraitGameIdentity; cast: EpisodeCast[] } | null = null;
      const response = await withPublicArtworkCapacity(async () => {
      const cast = ((await readEpisodeCast(db, [game!])).get(game!.id) ?? []).slice(0, 4);
      const player = cast.find(p => p.id === playerId);
      if (!player) return c.json({error:"Portrait not found"},404);
      const cacheMissingCardPortrait = async () => {
        const isCompleted = game!.status === "completed";
        const isIdlePublic = isCacheableIdlePublicNonCompletedGame(game!);
        if (!isCompleted && !isIdlePublic) return;
        let lockedSiblingWarmCast: EpisodeCast[] | null = null;
        const mergeMissing = async (
          existing: Record<string, StoredPayload<Buffer> | null>,
          tx: DrizzleDB,
        ): Promise<Record<string, StoredPayload<Buffer> | null> | null> => {
          // Never overwrite an already-populated entry (such as a positive
          // pointer written concurrently) or repeat a negative write.
          if (Object.hasOwn(existing, portraitKey)) {
            return null;
          }
          // Revalidate artwork absence under the per-game projection lock so an
          // in-flight miss cannot persist a stale 404 after saveReadyCharacterArt
          // or a cast update commits and purges the view.
          const freshCast = ((await readEpisodeCast(tx, [game!])).get(game!.id) ?? []).slice(0, 4);
          const freshPlayer = freshCast.find((p) => p.id === playerId);
          if (!freshPlayer) {
            return null;
          }
          if (kind === "portrait") {
            if (game!.gameKind === "werewolf" && game!.status !== "waiting") {
              if (await readWerewolfCharacter(tx, game!.id, freshPlayer.id)) {
                return null;
              }
            } else if (freshPlayer.avatarUrl) {
              return null;
            }
          } else if (await readGameCardCutout(tx, portraitGame, freshPlayer.id)) {
            return null;
          }
          lockedSiblingWarmCast = hasMissingOpeningCastCardPortraitSlot(existing, freshCast, portraitKey)
            ? freshCast
            : null;
          return { ...existing, [portraitKey]: null };
        };
        try {
          const wrote = isCompleted
            ? await mergeCompletedGameViewMapProjection<StoredPayload<Buffer> | null>(
                db,
                game!,
                "card-portraits",
                mergeMissing,
                storeOptions,
              )
            : await mergePublicNonCompletedCardPortraitsProjection<StoredPayload<Buffer> | null>(
                db,
                game!,
                mergeMissing,
                storeOptions,
              );
          if (wrote && lockedSiblingWarmCast) {
            siblingWarmTarget = { game: game!, cast: lockedSiblingWarmCast };
          }
        } catch {
          // Best-effort negative cache; never block returning 404.
        }
      };
      if (kind === "portrait" && !player.avatarUrl && (game!.gameKind !== "werewolf" || game!.status === "waiting")) {
        await cacheMissingCardPortrait();
        return c.json({error:"Portrait not found"},404);
      }
      const [[originalSeat], originalCutoutSig] = kind === "cutout"
        ? await Promise.all([
            game!.gameKind === "influence"
              ? db.select({persona:schema.gamePlayers.persona}).from(schema.gamePlayers).where(and(eq(schema.gamePlayers.id,player.id),eq(schema.gamePlayers.gameId,game!.id)))
              : Promise.resolve([]),
            readGameCardCutoutSourceSignatures(db, game!, [player.id]).then((m) => m.get(player.id)),
          ])
        : [[], undefined];
      const png = await renderGameCardPortraitPng(db, game!, player, kind);
      if (!png) {
        await cacheMissingCardPortrait();
        return c.json({error:"Portrait not found"},404);
      }
      // Visibility may have changed while waiting for artwork storage or decoding.
      const [current] = await db.select({id:schema.games.id,slug:schema.games.slug,gameKind:schema.games.gameKind,
        status:schema.games.status,seasonId:schema.games.seasonId,config:schema.games.config,hiddenAt:schema.games.hiddenAt})
        .from(schema.games).where(eq(schema.games.id,game!.id));
      if (!isViewerGame(current)) return c.json({error:"Game not found"},404);
      const currentPlayer = ((await readEpisodeCast(db, [current!])).get(current!.id) ?? []).slice(0, 4).find(p => p.id === player.id);
      if (!currentPlayer) return c.json({error:"Portrait not found"},404);
      if (currentPlayer.name !== player.name || currentPlayer.avatarUrl !== player.avatarUrl || currentPlayer.personaKey !== player.personaKey) {
        c.header("Retry-After", "5");
        return c.json({error:"Cast changed. Try again shortly."},503);
      }
      if (kind === "cutout" && game!.gameKind === "influence") {
        const [currentSeat] = await db.select({persona:schema.gamePlayers.persona}).from(schema.gamePlayers).where(and(eq(schema.gamePlayers.id,player.id),eq(schema.gamePlayers.gameId,game!.id)));
        if (!originalSeat || !currentSeat || originalSeat.persona !== currentSeat.persona) {
          c.header("Retry-After", "5");
          return c.json({error:"Cast changed. Try again shortly."},503);
        }
      }
      const revalidatePositivePortraitUnderLock = async (
        tx: DrizzleDB,
      ): Promise<EpisodeCast[] | null> => {
        const [freshGame] = await tx
          .select({
            id: schema.games.id,
            slug: schema.games.slug,
            seasonId: schema.games.seasonId,
            gameKind: schema.games.gameKind,
            status: schema.games.status,
          })
          .from(schema.games)
          .where(eq(schema.games.id, current!.id))
          .limit(1);
        if (!freshGame || freshGame.status !== current!.status) {
          return null;
        }
        const freshCast = ((await readEpisodeCast(tx, [freshGame])).get(current!.id) ?? []).slice(0, 4);
        const freshPlayer = freshCast.find((p) => p.id === player.id);
        if (
          !freshPlayer
          || freshPlayer.name !== player.name
          || freshPlayer.avatarUrl !== player.avatarUrl
          || freshPlayer.personaKey !== player.personaKey
        ) {
          return null;
        }
        if (kind === "cutout") {
          const [[freshSeat], freshCutoutSig] = await Promise.all([
            current!.gameKind === "influence"
              ? tx
                  .select({ persona: schema.gamePlayers.persona })
                  .from(schema.gamePlayers)
                  .where(and(eq(schema.gamePlayers.id, player.id), eq(schema.gamePlayers.gameId, current!.id)))
              : Promise.resolve([]),
            readGameCardCutoutSourceSignatures(tx, freshGame, [player.id]).then((m) => m.get(player.id)),
          ]);
          if (
            originalCutoutSig === undefined
            || freshCutoutSig !== originalCutoutSig
            || (current!.gameKind === "influence"
              && (!originalSeat || !freshSeat || originalSeat.persona !== freshSeat.persona))
          ) {
            return null;
          }
        }
        return freshCast;
      };
      if (current!.status === "completed") {
        try {
          const stored = await storeImage(png);
          let lockedSiblingWarmCast: EpisodeCast[] | null = null;
          const wrote = await mergeCompletedGameViewMapProjection<StoredPayload<Buffer> | null>(
            db,
            current!,
            "card-portraits",
            async (existing, tx) => {
              const freshCast = await revalidatePositivePortraitUnderLock(tx);
              if (!freshCast) {
                return null;
              }
              lockedSiblingWarmCast = hasMissingOpeningCastCardPortraitSlot(existing, freshCast, portraitKey)
                ? freshCast
                : null;
              return { ...existing, [portraitKey]: stored };
            },
            storeOptions,
          );
          if (wrote && lockedSiblingWarmCast) {
            siblingWarmTarget = { game: current!, cast: lockedSiblingWarmCast };
          }
        } catch {
          // Best-effort cache backfill; never block serving the portrait.
        }
      } else if (isCacheableIdlePublicNonCompletedGame(current!)) {
        try {
          const stored = await storeImage(png);
          let lockedSiblingWarmCast: EpisodeCast[] | null = null;
          const wrote = await mergePublicNonCompletedCardPortraitsProjection<StoredPayload<Buffer> | null>(
            db,
            current!,
            async (existing, tx) => {
              const freshCast = await revalidatePositivePortraitUnderLock(tx);
              if (!freshCast) {
                return null;
              }
              lockedSiblingWarmCast = hasMissingOpeningCastCardPortraitSlot(existing, freshCast, portraitKey)
                ? freshCast
                : null;
              return { ...existing, [portraitKey]: stored };
            },
            storeOptions,
          );
          if (wrote && lockedSiblingWarmCast) {
            siblingWarmTarget = { game: current!, cast: lockedSiblingWarmCast };
          }
        } catch {
          // Best-effort cache backfill; never block serving the portrait.
        }
      }
      c.header("Content-Type", "image/png");
      return c.body(new Uint8Array(png));
      });
      if (siblingWarmTarget) {
        const target: { game: CardPortraitGameIdentity; cast: EpisodeCast[] } = siblingWarmTarget;
        scheduleOpeningCastCardPortraitWarm(db, target.game, target.cast, {
          ...storeOptions,
          skipKeys: new Set([portraitKey]),
        });
      }
      return response;
    } catch (error) {
      if (error instanceof PublicArtworkOverloadedError) {
        c.header("Retry-After", "5");
        return c.json({error:"Artwork is busy. Try again shortly."},503);
      }
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      console.error("[game-card] Portrait unavailable", error);
      return c.json({error:"Portrait unavailable. Try again shortly."},503);
    }
  });
  return app;
}
