import { createHash } from "node:crypto";
import { and, eq, inArray, or } from "drizzle-orm";
import type { ProductionAudience } from "@influence/engine/production-moments";
import type { PublishedAudioTrack } from "@influence/engine/audio-track";
import { schema, type DrizzleDB } from "../db/index.js";
import { audioSourceHash } from "./audio-source.js";
import { readJson, readPayload } from "./payload-storage.js";
import { isViewerGame } from "./game-visibility.js";
import { BoundedLruCache } from "./production-snapshot-cache.js";

interface ClipAuthMeta {
  eventSequence: number;
  audiences: readonly ProductionAudience[];
  context: string;
  sourceHash: string;
}

const clipAuthMetaCache = new BoundedLruCache<ClipAuthMeta>(2048, 15 * 60_000);

export function clearAudioClipAuthCache(): void {
  clipAuthMetaCache.clear();
}

export async function readAudioPublication(db: Pick<DrizzleDB,"select">, id: string, audience: ProductionAudience, thinking: boolean, producer = false, versionIds?: readonly string[]): Promise<PublishedAudioTrack | null> {
  const [game] = await db.select().from(schema.games).where(or(eq(schema.games.id, id), eq(schema.games.slug, id)));
  if (!game) return null;
  if (game.gameKind === "puzzler") {
    if (!producer) return null;
    if ((audience !== "public" && audience !== "omniscient") || (audience === "public" && thinking)) return null;
  } else if (!isViewerGame(producer ? {...game, hiddenAt: null} : game) || (game.gameKind === "werewolf" ? audience === "public" : audience !== "public") || audience === "mystery" && thinking) {
    return null;
  }
  if (versionIds?.length === 0) return null;
  const pinnedTracks = versionIds ? await db.select({trackId: schema.gameAudioClips.trackId}).from(schema.gameAudioVersions)
    .innerJoin(schema.gameAudioClips, eq(schema.gameAudioVersions.clipId, schema.gameAudioClips.id))
    .where(inArray(schema.gameAudioVersions.id, [...versionIds])) : null;
  if (pinnedTracks?.length === 0) return null;
  const tracks = await db.select().from(schema.gameAudioTracks).where(and(eq(schema.gameAudioTracks.gameId, game.id),
    pinnedTracks ? inArray(schema.gameAudioTracks.id, [...new Set(pinnedTracks.map(row => row.trackId))]) : eq(schema.gameAudioTracks.active, true)));
  const publications = await Promise.all(tracks.map(track => readTrackPublication(db, game.id, track, audience, thinking, producer, versionIds)));
  const visible = publications.filter((publication): publication is PublishedAudioTrack => publication !== null);
  return visible.length ? {id: visible[0]!.id, clips: visible.flatMap(publication => publication.clips)} : null;
}

/** A historical ready frontier is publication authority even after a successor becomes active.
 * Pinned selections resolve by immutable (clipId, sourceHash), never mutable recipeHash,
 * so historical frozen exports pinning v1 remain valid after directed retakes activate v2+. */
async function readTrackPublication(db: Pick<DrizzleDB,"select">, gameId: string, track: typeof schema.gameAudioTracks.$inferSelect,
  audience: ProductionAudience, thinking: boolean, producer: boolean, versionIds?: readonly string[]): Promise<PublishedAudioTrack | null> {
  if (!track?.manifest || (track.mode !== "live" && track.status !== "ready" && track.coverage !== "partial")) return null;
  const manifest = await readJson(track.manifest);
  const readyFrontier = track.coverage === "partial" ? track.throughEventSequence : track.readyEventSequence;
  const permitted = new Map(manifest.lines.filter(line => line.eventSequence <= readyFrontier && line.audiences.includes(audience) && (thinking || !line.context.endsWith("thinking"))).map(line => [line.momentId, line]));
  // Resolve live dialogue identity only in the read projection. Changing saved
  // sources or recipes here would invalidate existing tracks.
  const transcriptIds = [...new Set([...permitted.values()].flatMap(line => {
    const watch = line.watch?.[audience];
    if (watch?.kind !== "influence" || !watch.transcriptId || !/^[1-9]\d*$/.test(watch.transcriptId)) return [];
    const id = Number(watch.transcriptId);
    return Number.isSafeInteger(id) && id <= 2_147_483_647 ? [id] : [];
  }))];
  const transcripts = transcriptIds.length ? await db.select({ id: schema.transcripts.id, entrySequence: schema.transcripts.entrySequence })
    .from(schema.transcripts).where(and(eq(schema.transcripts.gameId, gameId), inArray(schema.transcripts.id, transcriptIds))) : [];
  const entrySequences = new Map(transcripts.flatMap(row => row.entrySequence === null ? [] : [[String(row.id), row.entrySequence] as const]));
  const rows = await db.select({ clipId: schema.gameAudioClips.id, momentId: schema.gameAudioClips.momentId, sourceHash: schema.gameAudioClips.sourceHash, version: schema.gameAudioVersions }).from(schema.gameAudioClips)
    .innerJoin(
      schema.gameAudioVersions,
      versionIds
        ? eq(schema.gameAudioClips.id, schema.gameAudioVersions.clipId)
        : and(
            eq(schema.gameAudioClips.id, schema.gameAudioVersions.clipId),
            eq(schema.gameAudioClips.activeVersionId, schema.gameAudioVersions.id),
          ),
    )
    .where(and(eq(schema.gameAudioClips.trackId, track.id), versionIds ? inArray(schema.gameAudioVersions.id, [...versionIds]) : undefined));
  const order = new Map(manifest.lines.map((line,index)=>[line.momentId,index]));
  rows.sort((a,b)=>(order.get(a.momentId) ?? 0)-(order.get(b.momentId) ?? 0));
  return { id: track.id, clips: rows.flatMap(row => {
    const line = permitted.get(row.momentId);
    if (!line) return [];
    if (row.sourceHash !== audioSourceHash(line)) return [];
    const watch = line.watch?.[audience];
    const entrySequence = watch?.kind === "influence" && watch.transcriptId ? entrySequences.get(watch.transcriptId) : undefined;
    return [{ momentId: producer ? line.productionMomentId ?? line.momentId : row.clipId, ...(watch && {watch: entrySequence === undefined ? watch : {...watch, entrySequence}}), speakerId: line.speakerId, textHash: createHash("sha256").update(line.text).digest("hex"), versionId: row.version.id,
      sha256: row.version.audio.sha256, durationMs: row.version.durationMs,
      url: `${producer ? "/api/admin/production/games" : "/api/games"}/${encodeURIComponent(gameId)}/audio/${row.version.id}?audience=${audience}&thinking=${thinking ? "on" : "off"}` }];
  }) };
}
export interface EligiblePublishedAudioVersion {
  versionId: string;
  audio: typeof schema.gameAudioVersions.$inferSelect["audio"];
  durationMs: number;
}

/**
 * Shared publication eligibility authority for both proxy byte streaming (`readPublishedAudioBytes`)
 * and direct S3 presigning (`presignProductionRenderMedia`). Enforces game visibility, audience,
 * thinking scope, track manifest presence, active version / ready frontier (for public viewers),
 * and immutable recipe `sourceHash` integrity.
 */
export async function resolveEligiblePublishedAudioVersions(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
  versionIds: readonly string[],
  audience: ProductionAudience,
  thinking: boolean,
  producer = false,
): Promise<Map<string, EligiblePublishedAudioVersion>> {
  const result = new Map<string, EligiblePublishedAudioVersion>();
  if (versionIds.length === 0 || (audience === "mystery" && thinking)) return result;
  const uniqueVersionIds = [...new Set(versionIds)];
  const rows = await db
    .select({
      versionId: schema.gameAudioVersions.id,
      durationMs: schema.gameAudioVersions.durationMs,
      game: {
        id: schema.games.id,
        gameKind: schema.games.gameKind,
        status: schema.games.status,
        hiddenAt: schema.games.hiddenAt,
        config: schema.games.config,
      },
      trackMode: schema.gameAudioTracks.mode,
      trackCoverage: schema.gameAudioTracks.coverage,
      trackStatus: schema.gameAudioTracks.status,
      trackReadyEventSequence: schema.gameAudioTracks.readyEventSequence,
      trackThroughEventSequence: schema.gameAudioTracks.throughEventSequence,
      trackManifest: schema.gameAudioTracks.manifest,
      clipActiveVersionId: schema.gameAudioClips.activeVersionId,
      clipSourceHash: schema.gameAudioClips.sourceHash,
      clipRecipe: schema.gameAudioClips.recipe,
      versionRecipe: schema.gameAudioVersions.recipe,
      audio: schema.gameAudioVersions.audio,
    })
    .from(schema.gameAudioVersions)
    .innerJoin(schema.gameAudioClips, eq(schema.gameAudioVersions.clipId, schema.gameAudioClips.id))
    .innerJoin(schema.gameAudioTracks, eq(schema.gameAudioClips.trackId, schema.gameAudioTracks.id))
    .innerJoin(schema.games, eq(schema.gameAudioTracks.gameId, schema.games.id))
    .where(and(
      inArray(schema.gameAudioVersions.id, uniqueVersionIds),
      or(eq(schema.games.id, gameId), eq(schema.games.slug, gameId)),
    ));

  const candidates = rows.filter(row => {
    if (row.game.gameKind === "puzzler") {
      if (!producer) return false;
      if ((audience !== "public" && audience !== "omniscient") || (audience === "public" && thinking)) return false;
    } else {
      if (!isViewerGame(producer ? { ...row.game, hiddenAt: null } : row.game)) return false;
      if (row.game.gameKind === "werewolf" ? audience === "public" : audience !== "public") return false;
    }
    if (!row.trackManifest) return false;
    if (!producer) {
      if (row.trackMode !== "live" && row.trackStatus !== "ready" && row.trackCoverage !== "partial") return false;
      if (row.clipActiveVersionId !== row.versionId) return false;
    }
    return true;
  });

  // Load uncached clip recipes with bounded concurrency to preserve recipe/audience/thinking parity.
  const concurrency = Math.min(16, candidates.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < candidates.length) {
      const row = candidates[cursor++]!;
      const authRecipeRef = row.versionRecipe ?? row.clipRecipe;
      let meta = clipAuthMetaCache.get(authRecipeRef.sha256);
      if (!meta) {
        const recipe = await readJson(authRecipeRef);
        meta = {
          eventSequence: recipe.eventSequence,
          audiences: recipe.audiences,
          context: recipe.context,
          sourceHash: audioSourceHash(recipe),
        };
        clipAuthMetaCache.set(authRecipeRef.sha256, meta, row.game.id);
      }
      if (meta.sourceHash !== row.clipSourceHash) continue;
      if (!producer) {
        const frontier = row.trackCoverage === "partial" ? row.trackThroughEventSequence : row.trackReadyEventSequence;
        if (meta.eventSequence > frontier) continue;
      }
      if (!meta.audiences.includes(audience)) continue;
      if (!thinking && meta.context.endsWith("thinking")) continue;
      result.set(row.versionId, {
        versionId: row.versionId,
        audio: row.audio,
        durationMs: row.durationMs,
      });
    }
  }));
  return result;
}

/**
 * Producer access is granted by the calling route's current-role check, never a request flag.
 * Resolves the exact clip via indexed SQL without fetching or parsing the full track manifest
 * or querying game transcripts on every clip byte request.
 * Producers may audition any valid immutable version for the game/audience (including non-active
 * candidate retakes and historically pinned versions); public viewers only receive published active versions.
 */
export async function readPublishedAudioBytes(db: DrizzleDB, gameId: string, versionId: string, audience: ProductionAudience, thinking: boolean, producer = false) {
  const eligible = await resolveEligiblePublishedAudioVersions(db, gameId, [versionId], audience, thinking, producer);
  const match = eligible.get(versionId);
  return match ? readPayload(match.audio) : null;
}
/** Single HTTP byte ranges support movie scrubbing. Unsatisfiable ranges are explicit. */
export function audioRange(range: string | undefined, length: number): { start: number; end: number } | null {
  if (range === undefined) return { start: 0, end: length - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || !match[1] && !match[2]) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, length - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(length - 1, Number(match[2])) : length - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && start < length ? { start, end } : null;
}
