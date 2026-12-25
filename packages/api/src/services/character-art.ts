import { eq, inArray } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { validHeadRectangle, type CharacterHeadPosition } from "@influence/engine/character-portrait";
import { loadPayloads } from "./payload-storage.js";

/** Select the game's frozen picture, then its derivative. Never read today's profile. */
export async function readCharacterArtworkWithMeta(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
  artifactUrl = (id: string) => `/api/games/${gameId}/visual/artifacts/${id}`,
  options?: { signal?: AbortSignal },
) {
  const players = await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, gameId));
  const [prepared] = await db.select().from(schema.visualGameAssets).where(eq(schema.visualGameAssets.gameId, gameId));
  const personas = players.map(player => ({ player, persona: JSON.parse(player.persona) as {
    fullBodyReferenceUrl?: string; contentRevisionId?: string; headPosition?: CharacterHeadPosition;
  } }));
  const revisionIds = personas.flatMap(({ persona }) => persona.contentRevisionId ? [persona.contentRevisionId] : []);
  const revisions = revisionIds.length
    ? await loadPayloads(
        db
          .select({
            id: schema.agentContentRevisions.id,
            agentProfileId: schema.agentContentRevisions.agentProfileId,
            snapshot: schema.agentContentRevisions.snapshot,
          })
          .from(schema.agentContentRevisions)
          .where(inArray(schema.agentContentRevisions.id, revisionIds)),
        options,
      )
    : [];
  const artifactIds = prepared?.cast.map(member => member.referenceArtifactId) ?? [];
  const artifacts = artifactIds.length ? await db.select({ id: schema.visualArtifacts.id, image: schema.visualArtifacts.image }).from(schema.visualArtifacts)
    .where(inArray(schema.visualArtifacts.id, artifactIds)) : [];
  const originals = personas.map(({ player, persona }) => {
    const member = prepared?.cast.find(member => member.id === player.id && !member.portraitFallback);
    const snapshot = player.agentProfileId && persona.contentRevisionId
      ? revisions.find(
          revision => revision.id === persona.contentRevisionId && revision.agentProfileId === player.agentProfileId,
        )?.snapshot
      : undefined;
    const rawAssets = snapshot?.assets;
    const hashes = rawAssets && typeof rawAssets === "object" && !Array.isArray(rawAssets)
      ? (rawAssets as Record<string, unknown>)
      : undefined;
    const personaFullBody =
      typeof persona.fullBodyReferenceUrl === "string" && persona.fullBodyReferenceUrl.trim().length > 0
        ? persona.fullBodyReferenceUrl
        : null;
    const snapshotFullBody =
      typeof snapshot?.fullBodyReferenceUrl === "string" && snapshot.fullBodyReferenceUrl.trim().length > 0
        ? snapshot.fullBodyReferenceUrl
        : null;
    const frozenFullBody = personaFullBody ?? snapshotFullBody;
    const url = member ? artifactUrl(member.referenceArtifactId) : frozenFullBody;
    const rawFrozenHash = frozenFullBody ? hashes?.[frozenFullBody] : undefined;
    const frozenAssetHash = typeof rawFrozenHash === "string" && /^[a-f0-9]{64}$/.test(rawFrozenHash)
      ? rawFrozenHash
      : undefined;
    const snapshotHead = snapshot?.headPosition as CharacterHeadPosition | undefined;
    const candidateHead = !member ? (persona.headPosition ?? snapshotHead ?? null) : null;
    const confirmedHead = Boolean(
      candidateHead?.confirmation
      && url !== null
      && candidateHead.sourceUrl === url
      && validHeadRectangle(candidateHead.rect)
      && (!frozenAssetHash || candidateHead.sourceHash === frozenAssetHash),
    );
    const headPosition = confirmedHead ? candidateHead : null;
    // Older frozen personas retain the approved source identity with their head box.
    const confirmedHash = headPosition && /^[a-f0-9]{64}$/.test(headPosition.sourceHash) ? headPosition.sourceHash : undefined;
    const hash = member ? artifacts.find(artifact => artifact.id === member.referenceArtifactId)?.image.sha256
      : (frozenFullBody ? frozenAssetHash ?? confirmedHash : undefined);
    const headRectangle = member?.headRectangle ?? headPosition?.rect;
    return { id: player.id, fullBodyReferenceUrl: url, headPosition, headRectangle, hash, sourceArtifactId: member?.referenceArtifactId };
  });
  const assetHashes = [...new Set(originals.flatMap(art => art.hash ? [art.hash] : []))].sort();
  const assets = assetHashes.length ? await db.select({ hash: schema.agentContentAssets.hash, transparentUrl: schema.agentContentAssets.transparentUrl })
    .from(schema.agentContentAssets).where(inArray(schema.agentContentAssets.hash, assetHashes)) : [];
  const transparentUrls: Record<string, string | null> = Object.fromEntries(
    assetHashes.map(hash => [hash, assets.find(asset => asset.hash === hash)?.transparentUrl ?? null]),
  );
  const artwork = originals.map(({ hash, ...art }) => {
    const transparent = hash ? transparentUrls[hash] : null;
    return transparent ? { ...art, sourceArtifactId: undefined, fullBodyReferenceUrl: transparent,
      headPosition: art.headPosition ? { ...art.headPosition, sourceUrl: transparent } : null } : art;
  });
  return { artwork, assetHashes, transparentUrls };
}

export async function readCharacterArtwork(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
  artifactUrl = (id: string) => `/api/games/${gameId}/visual/artifacts/${id}`,
  options?: { signal?: AbortSignal },
) {
  return (await readCharacterArtworkWithMeta(db, gameId, artifactUrl, options)).artwork;
}
