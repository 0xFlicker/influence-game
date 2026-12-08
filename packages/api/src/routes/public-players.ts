import { Hono, type Context } from "hono";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import {
  DATABASE_STATE_HEADER,
  databaseWakingResponse,
} from "../middleware/database-wake.js";
import { publiclyVisibleAgentContent } from "../services/agent-content-eligibility.js";
import {
  AgentDraftImageUnavailable,
  publishedAgentImageHash,
  readPublishedAgentImages,
  resolvePublicArtworkUrl,
} from "../services/agent-draft-images.js";
import { readAgentTransparentBodies } from "../services/agent-transparent-bodies.js";
import { HistoryPageUnavailable, parseHistoryCursor, readHouseParticipationPage } from "../services/house-participation.js";
import { readPayload } from "../services/payload-storage.js";
import { isValidPublicAgentId } from "../services/public-agent-profile.js";
import {
  computePublicArtworkEtag,
  computePublicArtworkVersion,
  isPublicAgentArtworkKind,
  isPublicPrivatePayloadPointer,
  parsePublicArtworkVersion,
  parsePublicArtworkWidth,
  PUBLIC_ARTWORK_CACHE_HEADER,
  PUBLIC_ARTWORK_UNVERSIONED_CACHE_CONTROL,
  PUBLIC_ARTWORK_VERSIONED_CACHE_CONTROL,
  type PublicAgentArtworkKind,
  type PublicAgentArtworkWidth,
} from "../services/public-agent-artwork.js";
import { PublicArtworkOverloadedError, withPublicArtworkCapacity } from "../services/public-artwork-admission.js";
import { isImportedSyntheticPlayer, resolvePublicPlayer } from "../services/public-player-identity.js";
import {
  backfillPublicAgentArtworkSourceInStore,
  deletePublicAgentArtworkDerivativeInStore,
  matchesIfNoneMatch,
  readPublicAgentArtworkDerivativeFromStore,
  readPublicAgentArtworkSourceFromStore,
  readPublicAgentCardSnapshot,
  readPublicAgentImagePointer,
  readPublicAgentProfileSnapshot,
  readPublicPlayerHistoryFirstPageSnapshot,
  readPublicPlayerProfileSnapshot,
  writePublicAgentArtworkDerivativeInStore,
  writePublicAgentImagePointer,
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
    try {
      if (rawCursor === undefined) {
        const result = await readPublicPlayerHistoryFirstPageSnapshot(
          db,
          c.req.param("identifier"),
          kind,
          readOptions,
        );
        c.header(PROJECTION_HEADER, result.source);
        c.header(DATABASE_STATE_HEADER, result.dbState);
        if (result.status === "not_found") return c.notFound();
        c.header("Content-Type", "application/json; charset=utf-8");
        return c.body(result.body, 200);
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const player = await resolvePublicPlayer(db, c.req.param("identifier"));
      if (!player) return c.notFound();
      const page = await readHouseParticipationPage(db, player.internalUserId, 20, cursor, kind, { publicOnly: true });
      return c.json({ identity: player.identity, ...page });
    } catch (error) {
      if (error instanceof HistoryPageUnavailable) return c.json({ error: error.message }, 503);
      return handleWakeError(c, error);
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
    c.header("Cache-Control", PUBLIC_ARTWORK_UNVERSIONED_CACHE_CONTROL);
    const id = c.req.param("identifier");
    const kind = c.req.query("kind");
    if (!isPublicAgentArtworkKind(kind)) return c.json({ error: "Invalid artwork kind" }, 400);
    const width = parsePublicArtworkWidth(c.req.query("w"));
    if (width === null) return c.json({ error: "Invalid artwork width" }, 400);
    const requestedVersion = parsePublicArtworkVersion(c.req.query("v"));
    if (requestedVersion === "invalid") return c.json({ error: "Invalid artwork version" }, 400);
    if (!isValidPublicAgentId(id)) {
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return c.notFound();
    }

    const contentType = kind === "full-body" ? "image/webp" : "image/png";
    const ifNoneMatch = c.req.header("if-none-match");
    const makeArtworkResponse = (
      body: Uint8Array | null,
      params: {
        status?: 200 | 304;
        projection: "hit" | "miss";
        dbState: "warm" | "woken" | "bypassed";
        cacheState: "hit" | "miss";
        etag: string | null;
      },
    ): Response => {
      const headers: Record<string, string> = {
        "Cache-Control": requestedVersion !== null
          ? PUBLIC_ARTWORK_VERSIONED_CACHE_CONTROL
          : PUBLIC_ARTWORK_UNVERSIONED_CACHE_CONTROL,
        "X-Content-Type-Options": "nosniff",
        [PROJECTION_HEADER]: params.projection,
        [DATABASE_STATE_HEADER]: params.dbState,
        [PUBLIC_ARTWORK_CACHE_HEADER]: params.cacheState,
      };
      if (params.etag) headers.ETag = params.etag;
      if (params.status === 304) {
        return new Response(null, { status: 304, headers });
      }
      headers["Content-Type"] = contentType;
      return new Response(body ? new Uint8Array(body) : null, { status: 200, headers });
    };

    const renderDerivative = async (
      bytes: Buffer,
      targetKind: PublicAgentArtworkKind,
      targetWidth: PublicAgentArtworkWidth,
    ): Promise<Uint8Array> => {
      // Resize strictly by width (without upscaling) so every `w` variant
      // matches the intrinsic width advertised in responsive `srcSet` (`256w`, etc.).
      const resized = sharp(bytes, { limitInputPixels: 32_000_000 })
        .resize({ width: targetWidth, withoutEnlargement: true });
      const buffer = await (targetKind === "full-body" ? resized.webp({ quality: 88 }) : resized.png()).toBuffer();
      return new Uint8Array(buffer);
    };

    const readPublicArtworkBytes = async (
      sourceUrl: string,
      profileMeta: { name: string; personaKey: string },
      opts: {
        prefetchedPointers?: ReadonlyMap<string, typeof schema.agentContentAssets.$inferSelect["bytes"]>;
        onDbAccess?: () => Promise<void>;
      } = {},
    ): Promise<Buffer> => {
      const publicHash = publishedAgentImageHash(sourceUrl);
      if (publicHash) {
        const prefetched = opts.prefetchedPointers?.get(publicHash);
        if (prefetched) {
          if (isPublicPrivatePayloadPointer(prefetched)) {
            await writePublicAgentImagePointer(publicHash, prefetched, storeOptions).catch(() => {});
          }
          return readPayload(prefetched);
        }
        const cachedPointer = await readPublicAgentImagePointer(publicHash, storeOptions);
        if (cachedPointer) {
          return readPayload(cachedPointer);
        }
        await opts.onDbAccess?.();
        const [asset] = await db
          .select({ bytes: schema.agentContentAssets.bytes })
          .from(schema.agentContentAssets)
          .where(and(
            eq(schema.agentContentAssets.hash, publicHash),
            eq(schema.agentContentAssets.isPublic, true),
          ));
        if (!asset) throw new AgentDraftImageUnavailable("Character image not found");
        if (isPublicPrivatePayloadPointer(asset.bytes)) {
          await writePublicAgentImagePointer(publicHash, asset.bytes, storeOptions).catch(() => {});
        }
        return readPayload(asset.bytes);
      }
      return readVisualProfileImage(sourceUrl, profileMeta, opts.onDbAccess ? undefined : { db });
    };

    try {
      const cached = await readPublicAgentArtworkSourceFromStore(id, storeOptions);
      if (cached) {
        const url = kind === "portrait"
          ? cached.portraitUrl
          : kind === "body"
            ? cached.bodyUrl
            : cached.fullBodyUrl;
        const expectedVersion = computePublicArtworkVersion({
          contentRevisionId: cached.contentRevisionId,
          sourceUrl: url,
        });
        if (!url || !expectedVersion || (requestedVersion !== null && requestedVersion !== expectedVersion)) {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.notFound();
        }
        const etag = requestedVersion !== null
          ? computePublicArtworkEtag(expectedVersion, kind, width)
          : null;
        if (etag && matchesIfNoneMatch(ifNoneMatch, etag)) {
          return makeArtworkResponse(null, {
            status: 304,
            projection: "hit",
            dbState: "bypassed",
            cacheState: "hit",
            etag,
          });
        }
        const revalidateArtworkSource = async (): Promise<Response | null> => {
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
                "Cache-Control": PUBLIC_ARTWORK_UNVERSIONED_CACHE_CONTROL,
                "Retry-After": "1",
                [PROJECTION_HEADER]: "hit",
                [DATABASE_STATE_HEADER]: "bypassed",
              },
            });
          }
          return null;
        };

        const cachedDerivative = await readPublicAgentArtworkDerivativeFromStore(
          id,
          expectedVersion,
          kind,
          width,
          storeOptions,
        );
        if (cachedDerivative) {
          const invalidationResponse = await revalidateArtworkSource();
          if (invalidationResponse) return invalidationResponse;
          return makeArtworkResponse(cachedDerivative.bytes, {
            projection: "hit",
            dbState: "bypassed",
            cacheState: "hit",
            etag,
          });
        }

        return await withPublicArtworkCapacity(async () => {
          let hitDbState: "warm" | "woken" | "bypassed" = "bypassed";
          const bytes = await readPublicArtworkBytes(
            url,
            { name: cached.name, personaKey: cached.personaKey },
            {
              onDbAccess: async () => {
                hitDbState = options.ensureDatabaseReady
                  ? await options.ensureDatabaseReady()
                  : "warm";
              },
            },
          );
          const image = await renderDerivative(bytes, kind, width);
          const invalidationResponse = await revalidateArtworkSource();
          if (invalidationResponse) return invalidationResponse;
          const wroteDerivative = await writePublicAgentArtworkDerivativeInStore(
            id,
            expectedVersion,
            kind,
            width,
            image,
            contentType,
            storeOptions,
          );
          // Revalidate again after the awaited PUT completes: because visibility
          // transitions delete/update the source snapshot strictly before sweeping
          // derivatives, any race during the PUT is observable here and cleaned up.
          const postWriteInvalidation = await revalidateArtworkSource();
          if (postWriteInvalidation) {
            if (wroteDerivative) {
              await deletePublicAgentArtworkDerivativeInStore(id, expectedVersion, kind, width, storeOptions);
            }
            return postWriteInvalidation;
          }
          return makeArtworkResponse(image, {
            projection: "hit",
            dbState: hitDbState,
            cacheState: "miss",
            etag,
          });
        });
      }

      return await withPublicArtworkCapacity(async () => {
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
        const rawFullBodyUrl = transparent ?? profile.fullBodyReferenceUrl;
        const publishedImages = await readPublishedAgentImages(db, [
          profile.avatarUrl,
          transparent,
          rawFullBodyUrl,
        ]);
        const expectedPortraitUrl = resolvePublicArtworkUrl(profile.avatarUrl, publishedImages);
        const expectedBodyUrl = resolvePublicArtworkUrl(transparent, publishedImages);
        const expectedFullBodyUrl = resolvePublicArtworkUrl(rawFullBodyUrl, publishedImages);
        const url = kind === "portrait" ? expectedPortraitUrl
          : kind === "body" ? expectedBodyUrl : expectedFullBodyUrl;
        const expectedVersion = computePublicArtworkVersion({
          contentRevisionId: profile.contentRevisionId,
          sourceUrl: url,
        });
        if (!url || !expectedVersion || (requestedVersion !== null && requestedVersion !== expectedVersion)) {
          await backfillPublicAgentArtworkSourceInStore(db, id, {
            ...storeOptions,
            now: options.now,
          });
          c.header(PROJECTION_HEADER, "miss");
          c.header(DATABASE_STATE_HEADER, dbState);
          return c.notFound();
        }
        const etag = requestedVersion !== null
          ? computePublicArtworkEtag(expectedVersion, kind, width)
          : null;
        if (etag && matchesIfNoneMatch(ifNoneMatch, etag)) {
          const currentArtwork = await backfillPublicAgentArtworkSourceInStore(db, id, {
            ...storeOptions,
            now: options.now,
          });
          if (!currentArtwork) {
            c.header(PROJECTION_HEADER, "miss");
            c.header(DATABASE_STATE_HEADER, dbState);
            return c.notFound();
          }
          if (
            currentArtwork.contentRevisionId === profile.contentRevisionId
            && currentArtwork.portraitUrl === expectedPortraitUrl
            && currentArtwork.bodyUrl === expectedBodyUrl
            && currentArtwork.fullBodyUrl === expectedFullBodyUrl
          ) {
            return makeArtworkResponse(null, {
              status: 304,
              projection: "miss",
              dbState,
              cacheState: "hit",
              etag,
            });
          }
        }
        const cachedDerivative = await readPublicAgentArtworkDerivativeFromStore(
          id,
          expectedVersion,
          kind,
          width,
          storeOptions,
        );
        const image = cachedDerivative
          ? cachedDerivative.bytes
          : await renderDerivative(
              await readPublicArtworkBytes(
                url,
                { name: profile.name, personaKey: profile.personaKey ?? "" },
                { prefetchedPointers: publishedImages },
              ),
              kind,
              width,
            );
        // A profile can be hidden or changed while the image is being fetched.
        // Revalidate and backfill inside the per-agent projection lock so a stale
        // reader can never resurrect artwork for a newly archived or hidden agent.
        const currentArtwork = await backfillPublicAgentArtworkSourceInStore(db, id, {
          ...storeOptions,
          now: options.now,
        });
        if (!currentArtwork) {
          c.header(PROJECTION_HEADER, "miss");
          c.header(DATABASE_STATE_HEADER, dbState);
          return c.notFound();
        }
        if (
          currentArtwork.contentRevisionId !== profile.contentRevisionId
          || currentArtwork.portraitUrl !== expectedPortraitUrl
          || currentArtwork.bodyUrl !== expectedBodyUrl
          || currentArtwork.fullBodyUrl !== expectedFullBodyUrl
        ) {
          return new Response(null, {
            status: 503,
            headers: {
              "Cache-Control": PUBLIC_ARTWORK_UNVERSIONED_CACHE_CONTROL,
              "Retry-After": "1",
              [PROJECTION_HEADER]: "miss",
              [DATABASE_STATE_HEADER]: dbState,
            },
          });
        }
        if (!cachedDerivative) {
          const wroteDerivative = await writePublicAgentArtworkDerivativeInStore(
            id,
            expectedVersion,
            kind,
            width,
            image,
            contentType,
            storeOptions,
          );
          if (wroteDerivative) {
            const afterWrite = await readPublicAgentArtworkSourceFromStore(id, storeOptions);
            if (!afterWrite) {
              await deletePublicAgentArtworkDerivativeInStore(id, expectedVersion, kind, width, storeOptions);
              c.header(PROJECTION_HEADER, "miss");
              c.header(DATABASE_STATE_HEADER, dbState);
              return c.notFound();
            }
            if (
              afterWrite.contentRevisionId !== currentArtwork.contentRevisionId
              || afterWrite.portraitUrl !== currentArtwork.portraitUrl
              || afterWrite.bodyUrl !== currentArtwork.bodyUrl
              || afterWrite.fullBodyUrl !== currentArtwork.fullBodyUrl
            ) {
              await deletePublicAgentArtworkDerivativeInStore(id, expectedVersion, kind, width, storeOptions);
              return new Response(null, {
                status: 503,
                headers: {
                  "Cache-Control": PUBLIC_ARTWORK_UNVERSIONED_CACHE_CONTROL,
                  "Retry-After": "1",
                  [PROJECTION_HEADER]: "miss",
                  [DATABASE_STATE_HEADER]: dbState,
                },
              });
            }
          }
        }
        return makeArtworkResponse(image, {
          projection: "miss",
          dbState,
          cacheState: cachedDerivative ? "hit" : "miss",
          etag,
        });
      });
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      if (error instanceof AgentDraftImageUnavailable) return c.notFound();
      if (error instanceof PublicArtworkOverloadedError) return new Response(null, { status: 503, headers: { "Cache-Control": PUBLIC_ARTWORK_UNVERSIONED_CACHE_CONTROL, "Retry-After": "5" } });
      throw error;
    }
  });
  return app;
}
