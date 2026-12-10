import { Hono } from "hono";
import { eq, or } from "drizzle-orm";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { DATABASE_STATE_HEADER, databaseWakingResponse } from "../middleware/database-wake.js";
import { isViewerGame } from "../services/game-visibility.js";
import {
  buildCompletedWatchIntelligencePlaybackProjection,
  evaluateCompletedWatchIntelligenceProjection,
  getPublicWatchIntelligence,
  type CompletedWatchIntelligencePlaybackProjection,
} from "../services/public-watch-intelligence.js";
import {
  buildAndWriteCompletedGameViewProjection,
  readCompletedGameViewProjection,
  writeCompletedGameViewProjection,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";

export interface WatchIntelligenceRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  store?: PublicProjectionStore;
}

export function createWatchIntelligenceRoutes(
  db: DrizzleDB,
  options: WatchIntelligenceRoutesOptions = {},
) {
  const app = new Hono();
  const storeOptions = options.store ? { store: options.store } : {};

  app.get("/api/games/:idOrSlug/watch-intelligence", async (c) => {
    for (const key of ["throughEventSequence", "throughTranscriptSequence"]) {
      const raw = c.req.query(key);
      if (raw !== undefined && (raw.trim() === "" || !Number.isSafeInteger(Number(raw)) || Number(raw) < 0)) return c.json({error:"Invalid replay cutoff"},400);
    }
    c.header("Cache-Control", "private, no-store");
    const idOrSlug = c.req.param("idOrSlug");
    const actorPlayerId = optionalQuery(c.req.query("actorPlayerId"));
    const round = parseNonNegativeInt(c.req.query("round"));
    const phase = optionalQuery(c.req.query("phase"));
    const throughEventSequence = parseNonNegativeInt(c.req.query("throughEventSequence"));
    const throughTranscriptSequence = parseNonNegativeInt(c.req.query("throughTranscriptSequence"));
    const limit = parseNonNegativeInt(c.req.query("limit"));
    const isUnfiltered =
      actorPlayerId === undefined
      && round === undefined
      && phase === undefined
      && throughEventSequence === undefined
      && throughTranscriptSequence === undefined
      && limit === undefined;

    try {
      const cachedPlayback = await readCompletedGameViewProjection<CompletedWatchIntelligencePlaybackProjection>(
        idOrSlug,
        "watch-intelligence-playback",
        storeOptions,
      );
      if (cachedPlayback) {
        if (cachedPlayback.gameKind === "werewolf") {
          return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);
        }
        if (cachedPlayback.payload?.game) {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json(
            evaluateCompletedWatchIntelligenceProjection(cachedPlayback.payload, {
              actorPlayerId,
              round,
              phase,
              throughEventSequence,
              throughTranscriptSequence,
              limit,
            }),
            200,
          );
        }
      }
      if (isUnfiltered) {
        const cached = await readCompletedGameViewProjection<Awaited<ReturnType<typeof getPublicWatchIntelligence>>>(
          idOrSlug,
          "watch-intelligence",
          storeOptions,
        );
        if (cached) {
          if (cached.gameKind === "werewolf") {
            return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);
          }
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json(cached.payload, 200);
        }
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const [game] = await db
        .select({ id: schema.games.id, slug: schema.games.slug, gameKind: schema.games.gameKind, status: schema.games.status, hiddenAt: schema.games.hiddenAt, config: schema.games.config })
        .from(schema.games)
        .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)))
        .limit(1);
      if (game && !isViewerGame(game)) {
        return c.json({ error: "Game not found" }, 404);
      }
      if (game?.gameKind === "werewolf") {
        return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);
      }
      if (game && game.status === "completed") {
        const built = await buildAndWriteCompletedGameViewProjection(
          db,
          game,
          "watch-intelligence-playback",
          async (readDb) => buildCompletedWatchIntelligencePlaybackProjection(readDb, game.id),
          storeOptions,
        );
        if (built) {
          const evaluated = evaluateCompletedWatchIntelligenceProjection(built, {
            actorPlayerId,
            round,
            phase,
            throughEventSequence,
            throughTranscriptSequence,
            limit,
          });
          if (isUnfiltered) {
            await writeCompletedGameViewProjection(db, game, "watch-intelligence", evaluated, storeOptions);
          }
          return c.json(evaluated, 200);
        }
      }
      const result = await getPublicWatchIntelligence(db, {
        gameIdOrSlug: idOrSlug,
        actorPlayerId,
        round,
        phase,
        throughEventSequence,
        throughTranscriptSequence,
        limit,
      });

      if (isUnfiltered && result.ok && game && game.status === "completed") {
        await writeCompletedGameViewProjection(db, game, "watch-intelligence", result, storeOptions);
      }

      return c.json(result, result.ok ? 200 : 404);
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  return app;
}

function optionalQuery(value: string | undefined): string | undefined {
  return value && value.length > 0 ? value : undefined;
}

function parseNonNegativeInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return undefined;
  return parsed;
}
