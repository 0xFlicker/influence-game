import { and, desc, eq, inArray } from "drizzle-orm";
import sharp from "sharp";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import { validHeadRectangle, type HeadRectangle } from "@influence/engine/character-portrait";
import { schema, type DrizzleDB } from "../db/index.js";
import { readCharacterArtwork } from "./character-art.js";
import { readVisualArtifact } from "./visual-scene-store.js";
import { readVisualProfileImage } from "./visual-game-assets.js";
import { readWerewolfCharacter } from "./werewolf-presentation.js";
import { werewolfReferenceMetadata } from "./werewolf-production.js";
import { readPayload } from "./payload-storage.js";

/** Crop around the confirmed head, retaining the subject's shoulders and alpha. */
export async function gameCardCutoutPng(bytes: Buffer, head: HeadRectangle): Promise<Buffer | null> {
  if (!validHeadRectangle(head)) return null;
  // Normalization makes the crop use the same coordinate space as the saved box.
  const normalized = await sharp(bytes, { limitInputPixels: 40_000_000 }).rotate().png().toBuffer();
  const source = sharp(normalized, { limitInputPixels: 40_000_000 });
  const [{ width, height }, stats] = await Promise.all([source.metadata(), source.stats()]);
  if (!width || !height || stats.isOpaque) return null;
  const headWidth = head.width * width, headHeight = head.height * height;
  const centerX = (head.x + head.width / 2) * width;
  const top = Math.max(0, Math.floor((head.y * height) - headHeight * 0.55));
  const bottom = Math.min(height, Math.ceil((head.y * height) + headHeight * 2.3));
  const cropWidth = Math.min(width, Math.max(headWidth * 3.2, (bottom - top) * 0.8));
  const left = Math.max(0, Math.min(width - cropWidth, centerX - cropWidth / 2));
  const area = { left: Math.floor(left), top, width: Math.max(1, Math.floor(cropWidth)), height: Math.max(1, bottom - top) };
  return sharp(normalized).extract(area).resize(480, 600, { fit: "contain", position: "bottom", background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
}

async function readyPublicCutout(
  db: DrizzleDB,
  sourceHash: string,
  options?: { signal?: AbortSignal },
): Promise<Buffer | null> {
  if (!/^[a-f0-9]{64}$/.test(sourceHash)) return null;
  const [cutout] = await db.select({ source: schema.characterCutouts.source, image: schema.characterCutouts.image }).from(schema.characterCutouts)
    .where(and(eq(schema.characterCutouts.sourceHash, sourceHash), eq(schema.characterCutouts.privateSource, false), eq(schema.characterCutouts.status, "ready")))
    .orderBy(desc(schema.characterCutouts.createdAt)).limit(1);
  return cutout?.image && cutout.source.sha256 === sourceHash ? readPayload(cutout.image, options) : null;
}

async function readReadyPublicCutoutSignatures(
  db: DrizzleDB,
  sourceHashes: readonly string[],
): Promise<Map<string, string>> {
  const validHashes = [...new Set(sourceHashes.filter((v) => /^[a-f0-9]{64}$/.test(v)))];
  if (validHashes.length === 0) return new Map();
  const rows = await db
    .select({
      sourceHash: schema.characterCutouts.sourceHash,
      id: schema.characterCutouts.id,
      source: schema.characterCutouts.source,
      image: schema.characterCutouts.image,
    })
    .from(schema.characterCutouts)
    .where(
      and(
        inArray(schema.characterCutouts.sourceHash, validHashes),
        eq(schema.characterCutouts.privateSource, false),
        eq(schema.characterCutouts.status, "ready"),
      ),
    )
    .orderBy(desc(schema.characterCutouts.createdAt));
  const latestByHash = new Map<string, string>();
  for (const row of rows) {
    if (!latestByHash.has(row.sourceHash)) {
      const validMatch = Boolean(row.image && row.source.sha256 === row.sourceHash);
      latestByHash.set(
        row.sourceHash,
        validMatch ? `${row.id}:${row.image?.sha256 ?? ""}` : `invalid:${row.id}`,
      );
    }
  }
  return latestByHash;
}

/**
 * Computes a deterministic source signature for each requested player's card
 * cutout inputs (`readCharacterArtwork`, `visualCharacterCutouts`,
 * `werewolfReferenceMetadata`, and ready public `characterCutouts`). Comparing
 * before-render and under-lock signatures prevents a racing render from
 * caching stale cutout bytes after `saveReadyCharacterArt` or profile updates
 * publish newer artwork.
 */
export async function readGameCardCutoutSourceSignatures(
  db: DrizzleDB,
  game: { id: string; gameKind: typeof schema.games.$inferSelect.gameKind; status: string },
  playerIds: readonly string[],
  options?: { signal?: AbortSignal },
): Promise<Map<string, string>> {
  if (!isOrdinaryGameKind(game.gameKind)) return new Map();
  const wanted = new Set(playerIds);
  if (wanted.size === 0) return new Map();

  if (game.gameKind === "influence") {
    const artRows = (await readCharacterArtwork(db, game.id, undefined, options)).filter((item) => wanted.has(item.id));
    const sourceArtifactIds = [
      ...new Set(artRows.map((a) => a.sourceArtifactId).filter((v): v is string => Boolean(v))),
    ];
    const sourceHashes = artRows
      .map((a) => (a.headPosition?.confirmation ? a.headPosition.sourceHash : null))
      .filter((v): v is string => Boolean(v));
    const [visualCutouts, latestReadyCutoutByHash] = await Promise.all([
      sourceArtifactIds.length > 0
        ? db
            .select({
              sourceArtifactId: schema.visualCharacterCutouts.sourceArtifactId,
              artifactId: schema.visualCharacterCutouts.artifactId,
            })
            .from(schema.visualCharacterCutouts)
            .where(inArray(schema.visualCharacterCutouts.sourceArtifactId, sourceArtifactIds))
        : Promise.resolve([]),
      readReadyPublicCutoutSignatures(db, sourceHashes),
    ]);
    const visualCutoutBySource = new Map(
      visualCutouts.map((row) => [row.sourceArtifactId, row.artifactId]),
    );
    const result = new Map<string, string>();
    for (const item of artRows) {
      const confirmedHash = item.headPosition?.confirmation ? item.headPosition.sourceHash : null;
      result.set(
        item.id,
        JSON.stringify({
          kind: "influence",
          sourceArtifactId: item.sourceArtifactId ?? null,
          visualCutoutArtifactId: item.sourceArtifactId
            ? (visualCutoutBySource.get(item.sourceArtifactId) ?? null)
            : null,
          fullBodyReferenceUrl: item.fullBodyReferenceUrl ?? null,
          headRectangle: item.headRectangle ?? null,
          headSourceHash: confirmedHash,
          readyCutout: confirmedHash ? (latestReadyCutoutByHash.get(confirmedHash) ?? null) : null,
        }),
      );
    }
    return result;
  }

  const result = new Map<string, string>();
  if (game.status === "waiting") {
    for (const id of wanted) {
      result.set(id, "werewolf:waiting");
    }
    return result;
  }
  const [opening] = await db
    .select({ event: schema.werewolfEvents.event })
    .from(schema.werewolfEvents)
    .where(and(eq(schema.werewolfEvents.gameId, game.id), eq(schema.werewolfEvents.sequence, 1)));
  if (
    !opening
    || opening.event.type !== "werewolf.started"
    || opening.event.gameId !== game.id
    || opening.event.sequence !== 1
  ) {
    return result;
  }
  const openingPlayers = opening.event.payload.players.filter((player) => wanted.has(player.id));
  if (openingPlayers.length === 0) return result;
  const refs = await werewolfReferenceMetadata(db, game.id, openingPlayers, { signal: options?.signal });
  const bodyHashes = refs
    .map((ref) => ref.bodyHash)
    .filter((v): v is string => Boolean(v));
  const latestReadyCutoutByHash = await readReadyPublicCutoutSignatures(db, bodyHashes);
  for (const ref of refs) {
    result.set(
      ref.profile.id,
      JSON.stringify({
        kind: "werewolf",
        refKind: ref.kind,
        bodyHash: ref.bodyHash ?? null,
        transparentUrl: ref.transparentUrl ?? null,
        bodyPayloadSha: ref.bodyPayload?.sha256 ?? null,
        headRectangle: ref.profile.headPosition?.rect ?? null,
        readyCutout: ref.bodyHash ? (latestReadyCutoutByHash.get(ref.bodyHash) ?? null) : null,
      }),
    );
  }
  return result;
}

/** Only frozen opening artwork may be composed into a game preview. */
export async function readGameCardCutout(
  db: DrizzleDB,
  game: { id: string; gameKind: "influence" | "werewolf"; status: string },
  playerId: string,
  options?: { signal?: AbortSignal },
): Promise<Buffer | null> {
  if (game.gameKind === "influence") {
    const art = (await readCharacterArtwork(db, game.id, undefined, options)).find(item => item.id === playerId);
    if (!art || !validHeadRectangle(art.headRectangle)) return null;
    let bytes: Buffer | null = null;
    // Some historical derivatives exist as durable ready jobs but have not been
    // published as profile art. Their exact source hash is frozen with the head box.
    if (art.headPosition?.confirmation) bytes = await readyPublicCutout(db, art.headPosition.sourceHash, options);
    if (!bytes && art.sourceArtifactId) {
      const [cutout] = await db.select({ artifactId: schema.visualCharacterCutouts.artifactId }).from(schema.visualCharacterCutouts)
        .where(eq(schema.visualCharacterCutouts.sourceArtifactId, art.sourceArtifactId));
      bytes = await readVisualArtifact(db, game.id, cutout?.artifactId ?? art.sourceArtifactId, options);
    }
    if (!bytes && art.fullBodyReferenceUrl) {
      bytes = await readVisualProfileImage(
        art.fullBodyReferenceUrl,
        { name: "", personaKey: "" },
        { db, signal: options?.signal },
      );
    }
    return bytes ? gameCardCutoutPng(bytes, art.headRectangle) : null;
  }
  // Waiting seats have no frozen opening snapshot; use their public portraits.
  if (game.status === "waiting") return null;
  const [opening] = await db.select({ event: schema.werewolfEvents.event }).from(schema.werewolfEvents)
    .where(and(eq(schema.werewolfEvents.gameId, game.id), eq(schema.werewolfEvents.sequence, 1)));
  if (!opening || opening.event.type !== "werewolf.started" || opening.event.gameId !== game.id || opening.event.sequence !== 1) return null;
  const player = opening.event.payload.players.find(item => item.id === playerId);
  if (!player) return null;
  const ref = (await werewolfReferenceMetadata(db, game.id, [player], { signal: options?.signal }))[0];
  if (!ref) return null;
  const head = ref.profile.headPosition?.rect;
  if (!validHeadRectangle(head)) return null;
  const bytes =
    (ref.bodyHash ? await readyPublicCutout(db, ref.bodyHash, options) : null)
    ?? await readWerewolfCharacter(db, game.id, playerId, "body", undefined, options);
  return bytes ? gameCardCutoutPng(bytes, head) : null;
}
