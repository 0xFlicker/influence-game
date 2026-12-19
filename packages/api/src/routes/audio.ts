import { Hono, type Context } from "hono";
import { eq, inArray, or } from "drizzle-orm";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { DATABASE_STATE_HEADER, databaseWakingResponse } from "../middleware/database-wake.js";
import { audioRange, readAudioPublication, readPublishedAudioBytes } from "../services/audio-publication.js";
import { isCompletedGameAudioSettled } from "../services/audio-frontier.js";
import { readPayload, type StoredPayload } from "../services/payload-storage.js";
import {
  buildAndWriteCompletedGameViewProjection,
  readCompletedGameViewProjection,
  type CompletedGameViewName,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";
import type { ProductionAudience } from "@influence/engine/production-moments";
import type { PublishedAudioTrack } from "@influence/engine/audio-track";

export interface AudioRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  store?: PublicProjectionStore;
}

export interface AudioViewPayload {
  publication: PublishedAudioTrack | null;
  versionPayloads: Record<string, StoredPayload<Buffer>>;
}

export function audioViewName(
  audience: ProductionAudience,
  thinking: boolean,
): CompletedGameViewName | null {
  if (audience === "public") return thinking ? "audio-public-on" : "audio-public-off";
  if (audience === "mystery") return thinking ? null : "audio-mystery-off";
  if (audience === "omniscient") return thinking ? "audio-omniscient-on" : "audio-omniscient-off";
  return null;
}

/** Shared builder for settled completed-game audio publication + clip pointers (live miss & backfill). */
export async function buildCompletedGameAudioViewProjection(
  readDb: DrizzleDB,
  game: Pick<typeof schema.games.$inferSelect, "id" | "gameKind" | "status" | "config">,
  audience: ProductionAudience,
  includeThinking: boolean,
): Promise<{ payload: AudioViewPayload; shouldCache: boolean }> {
  if (game.gameKind === "puzzler") {
    return { payload: { publication: null, versionPayloads: {} }, shouldCache: false };
  }
  const publication = await readAudioPublication(readDb, game.id, audience, includeThinking);
  const settled = game.status === "completed" && (await isCompletedGameAudioSettled(readDb, game));
  const versionPayloads: Record<string, StoredPayload<Buffer>> = {};
  if (settled) {
    const versionIds = publication ? [...new Set(publication.clips.map(clip => clip.versionId))] : [];
    if (versionIds.length > 0) {
      const versionRows = await readDb
        .select({ id: schema.gameAudioVersions.id, audio: schema.gameAudioVersions.audio })
        .from(schema.gameAudioVersions)
        .where(inArray(schema.gameAudioVersions.id, versionIds));
      for (const row of versionRows) {
        if (row.audio && typeof row.audio === "object" && "storage" in row.audio && row.audio.storage === "private-payload-v1") {
          versionPayloads[row.id] = row.audio;
        }
      }
    }
  }
  return {
    payload: { publication, versionPayloads },
    shouldCache: settled,
  };
}

export function createAudioRoutes(db: DrizzleDB, options: AudioRoutesOptions = {}) {
  const app = new Hono();
  const storeOptions = options.store ? { store: options.store } : {};
  app.get("/api/games/:id/audio/:version?", async c => {
    c.header("Cache-Control", "private, no-store");
    const audience = c.req.query("audience"), thinking = c.req.query("thinking");
    if (!["public", "mystery", "omniscient"].includes(audience ?? "") || thinking !== "on" && thinking !== "off") return c.json({ error: "Invalid audio audience" }, 400);
    const typedAudience = audience as ProductionAudience;
    const includeThinking = thinking === "on";
    const version = c.req.param("version");
    const idOrSlug = c.req.param("id");
    // Mystery thinking audio is never permitted for spectators.
    if (typedAudience === "mystery" && includeThinking) {
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return version ? c.json({ error: "Audio not found" }, 404) : c.json(null);
    }
    if (version && !/^[a-f0-9-]{36}$/.test(version)) return c.json({ error: "Audio not found" }, 404);

    const viewName = audioViewName(typedAudience, includeThinking);
    try {
      if (viewName) {
        const cached = await readCompletedGameViewProjection<AudioViewPayload>(
          idOrSlug,
          viewName,
          storeOptions,
        );
        if (cached) {
          if (!version) {
            c.header(PROJECTION_HEADER, "hit");
            c.header(DATABASE_STATE_HEADER, "bypassed");
            return c.json(cached.payload.publication);
          }
          const pointer = cached.payload.versionPayloads[version];
          if (pointer && pointer.storage === "private-payload-v1") {
            const bytes = await readPayload(pointer);
            c.header(PROJECTION_HEADER, "hit");
            c.header(DATABASE_STATE_HEADER, "bypassed");
            return audioBytesResponse(c, bytes, { immutable: true });
          }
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
      // Puzzler remains operator/producer-only and must always fail closed on public routes.
      if (game?.gameKind === "puzzler") {
        return c.json({ error: "Audio not found" }, 404);
      }
      if (!version) {
        if (viewName && game && game.status === "completed") {
          const audioView = await buildAndWriteCompletedGameViewProjection(
            db,
            game,
            viewName,
            async (readDb) => buildCompletedGameAudioViewProjection(readDb, game, typedAudience, includeThinking),
            storeOptions,
          );
          return c.json(audioView.publication);
        }
        const publication = await readAudioPublication(db, idOrSlug, typedAudience, includeThinking);
        return c.json(publication);
      }
      const bytes = await readPublishedAudioBytes(db, idOrSlug, version, typedAudience, includeThinking);
      return audioBytesResponse(c, bytes, { immutable: true });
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

/** Shared transport only; each route must authorize its exact stored version first. */
export function audioBytesResponse(c: Context, bytes: Uint8Array | null, options: { immutable?: boolean } = {}) {
  if (!bytes) return c.json({ error: "Audio not found" }, 404);
  const requested = c.req.header("Range"), range = audioRange(requested, bytes.length);
  c.header("Accept-Ranges", "bytes");
  if (!range) { c.header("Content-Range", `bytes */${bytes.length}`); return c.body(null, 416); }
  if (options.immutable) c.header("Cache-Control", "private, max-age=3600, immutable");
  c.header("Content-Type", "audio/mpeg"); c.header("Content-Length", String(range.end - range.start + 1));
  if (requested) c.header("Content-Range", `bytes ${range.start}-${range.end}/${bytes.length}`);
  return c.body(new Uint8Array(bytes.subarray(range.start, range.end + 1)), requested ? 206 : 200);
}
