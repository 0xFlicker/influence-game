import { Hono, type Context } from "hono";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import {
  DATABASE_STATE_HEADER,
  databaseWakingResponse,
} from "../middleware/database-wake.js";
import { publiclyVisibleAgentContent } from "../services/agent-content-eligibility.js";
import { AgentDraftImageUnavailable, draftImageHash } from "../services/agent-draft-images.js";
import { readAgentTransparentBodies } from "../services/agent-transparent-bodies.js";
import { HistoryPageUnavailable, parseHistoryCursor, readHouseParticipationPage } from "../services/house-participation.js";
import { isValidPublicAgentId } from "../services/public-agent-profile.js";
import { PublicArtworkOverloadedError, withPublicArtworkCapacity } from "../services/public-artwork-admission.js";
import { isImportedSyntheticPlayer, resolvePublicPlayer } from "../services/public-player-identity.js";
import {
  readPublicAgentArtworkSourceFromStore,
  readPublicAgentCardSnapshot,
  readPublicAgentProfileSnapshot,
  readPublicPlayerProfileSnapshot,
  writePublicAgentArtworkSourceToStore,
  type PublicAgentArtworkSourceSnapshot,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { readVisualProfileImage } from "../services/visual-game-assets.js";
import { PROJECTION_HEADER } from "./public-snapshots.js";

export interface PublicPlayerRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  now?: () => Date;
  store?: PublicProjectionStore;
}

function sanitizeArtworkUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  if (draftImageHash(url)) return null;
  return url;
}

export function createPublicPlayerRoutes(
  db: DrizzleDB,
  options: PublicPlayerRoutesOptions = {},
) {
  const app = new Hono();

  const readOptions = {
    ...(options.ensureDatabaseReady ? { ensureDatabaseReady: options.ensureDatabaseReady } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.store ? { store: options.store } : {}),
  };
  const storeOptions = options.store ? { store: options.store } : {};

  const handleWakeError = (c: Context, error: unknown): Response => {
    if (isTransientDatabaseWakeError(error)) {
      options.onDatabaseWakeFailure?.();
      return databaseWakingResponse(c, error);
    }
    throw error;
  };

  app.get("/api/players/:identifier", async (c) => {
    c.header("Cache-Control", "no-store");
    const kind = c.req.query("game") ?? "all";
    if (kind !== "all" && kind !== "influence" && kind !== "werewolf") return c.json({ error: "Invalid game type" }, 400);
    try {
      const result = await readPublicPlayerProfileSnapshot(db, c.req.param("identifier"), kind, readOptions);
      c.header(PROJECTION_HEADER, result.source);
      c.header(DATABASE_STATE_HEADER, result.dbState);
      c.header("Content-Type", "application/json; charset=utf-8");
      return c.body(result.body, result.data.status === "found" ? 200 : 404);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  app.get("/api/players/:identifier/history", async c => {
    c.header("Cache-Control", "no-store");
    const kind = c.req.query("game") ?? "all";
    if (kind !== "all" && kind !== "influence" && kind !== "werewolf") return c.json({ error: "Invalid game type" }, 400);
    const rawCursor = c.req.query("cursor");
    const cursor = rawCursor === undefined ? null : parseHistoryCursor(rawCursor);
    if (rawCursor !== undefined && cursor?.gameKind !== kind) return c.json({ error: "Invalid history cursor" }, 400);
    const player = await resolvePublicPlayer(db, c.req.param("identifier"));
    if (!player) return c.notFound();
    try {
      const page = await readHouseParticipationPage(db, player.internalUserId, 20, cursor, kind, { publicOnly: true });
      return c.json({ identity: player.identity, ...page });
    } catch (error) {
      if (error instanceof HistoryPageUnavailable) return c.json({ error: error.message }, 503);
      throw error;
    }
  });

  app.get("/api/public/agents/:identifier", async c => {
    c.header("Cache-Control", "no-store");
    const kind = c.req.query("game") ?? "all";
    if (kind !== "all" && kind !== "influence" && kind !== "werewolf") return c.json({ error: "Invalid game type" }, 400);
    try {
      const result = await readPublicAgentProfileSnapshot(db, c.req.param("identifier"), kind, readOptions);
      c.header(PROJECTION_HEADER, result.source);
      c.header(DATABASE_STATE_HEADER, result.dbState);
      c.header("Content-Type", "application/json; charset=utf-8");
      return c.body(result.body, result.data.status === "found" ? 200 : 404);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  // Cards need only current public identity and awards, not game history.
  app.get("/api/public/agents/:identifier/card", async c => {
    c.header("Cache-Control", "no-store");
    const id = c.req.param("identifier");
    try {
      const result = await readPublicAgentCardSnapshot(db, id, readOptions);
      c.header(PROJECTION_HEADER, result.source);
      c.header(DATABASE_STATE_HEADER, result.dbState);
      if (!result.data) return c.notFound();
      c.header("Content-Type", "application/json; charset=utf-8");
      return c.body(result.body, 200);
    } catch (error) {
      return handleWakeError(c, error);
    }
  });

  // Expose only the artwork of an eligible public agent. Never accept a URL
  // from the caller: the visual reader enforces application-owned storage.
  app.get("/api/public/agents/:identifier/art", async c => {
    c.header("Cache-Control", "private, no-store");
    const id = c.req.param("identifier"), kind = c.req.query("kind");
    if (kind !== "body" && kind !== "portrait" && kind !== "full-body") return c.json({ error: "Invalid artwork kind" }, 400);
    if (!isValidPublicAgentId(id)) {
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return c.notFound();
    }
    try {
      return await withPublicArtworkCapacity(async () => {
        const cached = await readPublicAgentArtworkSourceFromStore(id, storeOptions);
        if (cached) {
          const url = kind === "portrait"
            ? cached.portraitUrl
            : kind === "body"
              ? cached.bodyUrl
              : cached.fullBodyUrl;
          if (!url) {
            c.header(PROJECTION_HEADER, "hit");
            c.header(DATABASE_STATE_HEADER, "bypassed");
            return c.notFound();
          }
          const bytes = await readVisualProfileImage(url, { name: cached.name, personaKey: cached.personaKey });
          const resized = sharp(bytes, { limitInputPixels: 32_000_000 }).resize(800, 800, { fit: "inside", withoutEnlargement: true });
          const image = await (kind === "full-body" ? resized.webp({ quality: 88 }) : resized.png()).toBuffer();
          // Revalidate against the projection snapshot before returning bytes:
          // visibility changes purge this snapshot immediately.
          const current = await readPublicAgentArtworkSourceFromStore(id, storeOptions);
          if (!current) {
            c.header(PROJECTION_HEADER, "hit");
            c.header(DATABASE_STATE_HEADER, "bypassed");
            return c.notFound();
          }
          if (
            current.contentRevisionId !== cached.contentRevisionId
            || current.portraitUrl !== cached.portraitUrl
            || current.bodyUrl !== cached.bodyUrl
            || current.fullBodyUrl !== cached.fullBodyUrl
          ) {
            return new Response(null, {
              status: 503,
              headers: {
                "Cache-Control": "private, no-store",
                "Retry-After": "1",
                [PROJECTION_HEADER]: "hit",
                [DATABASE_STATE_HEADER]: "bypassed",
              },
            });
          }
          return new Response(new Uint8Array(image), {
            headers: {
              "Content-Type": kind === "full-body" ? "image/webp" : "image/png",
              "Cache-Control": "private, no-store",
              "X-Content-Type-Options": "nosniff",
              [PROJECTION_HEADER]: "hit",
              [DATABASE_STATE_HEADER]: "bypassed",
            },
          });
        }

        const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
        const [initial] = await db.select({ profile: schema.agentProfiles, wallet: schema.users.walletAddress }).from(schema.agentProfiles)
          .innerJoin(schema.users, eq(schema.agentProfiles.userId, schema.users.id))
          .where(and(eq(schema.agentProfiles.id, id), publiclyVisibleAgentContent()));
        if (!initial || isImportedSyntheticPlayer(initial.wallet)) {
          c.header(PROJECTION_HEADER, "miss");
          c.header(DATABASE_STATE_HEADER, dbState);
          return c.notFound();
        }
        const profile = initial.profile;
        const transparent = (await readAgentTransparentBodies(db, [profile])).get(id) ?? null;
        const snapshotToBackfill: PublicAgentArtworkSourceSnapshot = {
          schemaVersion: 1,
          generatedAt: (options.now?.() ?? new Date()).toISOString(),
          agentId: id,
          name: profile.name,
          personaKey: profile.personaKey ?? "",
          contentRevisionId: profile.contentRevisionId,
          portraitUrl: sanitizeArtworkUrl(profile.avatarUrl),
          bodyUrl: sanitizeArtworkUrl(transparent),
          fullBodyUrl: sanitizeArtworkUrl(transparent ?? profile.fullBodyReferenceUrl),
        };
        const url = kind === "portrait" ? profile.avatarUrl
          : transparent ?? (kind === "full-body" ? profile.fullBodyReferenceUrl : null);
        if (!url) {
          await writePublicAgentArtworkSourceToStore(snapshotToBackfill, storeOptions);
          c.header(PROJECTION_HEADER, "miss");
          c.header(DATABASE_STATE_HEADER, dbState);
          return c.notFound();
        }
        const bytes = await readVisualProfileImage(url, { name: profile.name, personaKey: profile.personaKey ?? "" }, { db });
        const resized = sharp(bytes, { limitInputPixels: 32_000_000 }).resize(800, 800, { fit: "inside", withoutEnlargement: true });
        const image = await (kind === "full-body" ? resized.webp({ quality: 88 }) : resized.png()).toBuffer();
        // A profile can be hidden or changed while the image is being fetched.
        // Revalidate before returning the old bytes, never cache visibility.
        const [current] = await db.select({ revision: schema.agentProfiles.contentRevisionId, body: schema.agentProfiles.fullBodyReferenceUrl, avatar: schema.agentProfiles.avatarUrl, wallet: schema.users.walletAddress })
          .from(schema.agentProfiles).innerJoin(schema.users, eq(schema.agentProfiles.userId, schema.users.id))
          .where(and(eq(schema.agentProfiles.id, id), publiclyVisibleAgentContent()));
        if (!current || isImportedSyntheticPlayer(current.wallet)) {
          c.header(PROJECTION_HEADER, "miss");
          c.header(DATABASE_STATE_HEADER, dbState);
          return c.notFound();
        }
        if (current.revision !== profile.contentRevisionId || current.body !== profile.fullBodyReferenceUrl || current.avatar !== profile.avatarUrl) {
          return new Response(null, {
            status: 503,
            headers: {
              "Cache-Control": "private, no-store",
              "Retry-After": "1",
              [PROJECTION_HEADER]: "miss",
              [DATABASE_STATE_HEADER]: dbState,
            },
          });
        }
        await writePublicAgentArtworkSourceToStore(snapshotToBackfill, storeOptions);
        return new Response(new Uint8Array(image), {
          headers: {
            "Content-Type": kind === "full-body" ? "image/webp" : "image/png",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            [PROJECTION_HEADER]: "miss",
            [DATABASE_STATE_HEADER]: dbState,
          },
        });
      });
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      if (error instanceof AgentDraftImageUnavailable) return c.notFound();
      if (error instanceof PublicArtworkOverloadedError) return new Response(null, { status: 503, headers: { "Cache-Control": "private, no-store", "Retry-After": "5" } });
      throw error;
    }
  });
  return app;
}
