import { inArray } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { readJson } from "./payload-storage.js";
import { savedCharacterArtHash } from "./character-art-save.js";
import { draftImageHash } from "./agent-draft-images.js";
import { decodeContentSnapshot } from "./agent-content-submissions.js";

type Profile = typeof schema.agentProfiles.$inferSelect;
type ArtworkSource = Pick<Profile, "id" | "fullBodyReferenceUrl" | "headPosition"> & {
  avatarUrl?: string | null;
  snapshot?: Record<string, unknown>;
};

export interface TransparentAgentArtwork {
  bodyUrl: string | null;
  avatarUrl: string | null;
}

async function readArtworkSnapshots(
  db: Pick<DrizzleDB, "select">,
  ids: string[],
  options?: { signal?: AbortSignal },
) {
  const revisions = ids.length ? await db.select({
    id: schema.agentContentRevisions.id,
    agentProfileId: schema.agentContentRevisions.agentProfileId,
    userId: schema.agentContentRevisions.userId,
    snapshot: schema.agentContentRevisions.snapshot,
  }).from(schema.agentContentRevisions).where(inArray(schema.agentContentRevisions.id, ids)) : [];
  return new Map(await Promise.all(revisions.map(async ({ snapshot, ...revision }) => [
    revision.id, { ...revision, snapshot: await readJson(snapshot, options) },
  ] as const)));
}

async function readTransparentArtworkSources(db: Pick<DrizzleDB, "select">, profiles: ArtworkSource[]) {
  const bodyHashes = new Map<string, string>();
  const avatarHashes = new Map<string, string>();
  for (const profile of profiles) {
    const assets = profile.snapshot?.assets as Record<string, string> | undefined;
    const bodyUrl = profile.fullBodyReferenceUrl;
    if (bodyUrl) {
      const hash =
        assets?.[bodyUrl]
        ?? (profile.headPosition?.sourceUrl === bodyUrl ? profile.headPosition.sourceHash : null)
        ?? draftImageHash(bodyUrl)
        ?? savedCharacterArtHash(bodyUrl);
      if (hash) bodyHashes.set(profile.id, hash);
    }
    const avatarUrl = profile.avatarUrl ?? null;
    if (avatarUrl) {
      const hash =
        assets?.[avatarUrl]
        ?? draftImageHash(avatarUrl)
        ?? savedCharacterArtHash(avatarUrl);
      if (hash) avatarHashes.set(profile.id, hash);
    }
  }
  const allHashes = [...new Set([...bodyHashes.values(), ...avatarHashes.values()])];
  const assets = allHashes.length
    ? await db
        .select({ hash: schema.agentContentAssets.hash, url: schema.agentContentAssets.transparentUrl })
        .from(schema.agentContentAssets)
        .where(inArray(schema.agentContentAssets.hash, allHashes))
    : [];
  const urls = new Map(assets.map(a => [a.hash, a.url]));
  return new Map<string, TransparentAgentArtwork>(profiles.map(p => [
    p.id,
    {
      bodyUrl: urls.get(bodyHashes.get(p.id) ?? "") ?? (savedCharacterArtHash(p.fullBodyReferenceUrl) ? p.fullBodyReferenceUrl : null),
      avatarUrl: urls.get(avatarHashes.get(p.id) ?? "") ?? (savedCharacterArtHash(p.avatarUrl) ? (p.avatarUrl ?? null) : null),
    },
  ]));
}

type TransparentBodyProfile = Pick<Profile, "id" | "contentRevisionId" | "fullBodyReferenceUrl" | "headPosition">;
type TransparentArtworkProfile = Pick<Profile, "id" | "contentRevisionId" | "fullBodyReferenceUrl" | "avatarUrl" | "headPosition"> & {
  snapshot?: Record<string, unknown>;
};

/** Resolve accepted transparent body and avatar derivatives for public and game-entry surfaces. */
export async function readAgentTransparentArtwork(
  db: Pick<DrizzleDB, "select">,
  profiles: TransparentArtworkProfile[],
  options?: { signal?: AbortSignal },
): Promise<Map<string, TransparentAgentArtwork>> {
  const missingRevisionIds = [...new Set(
    profiles.flatMap(p => (!p.snapshot && p.contentRevisionId ? [p.contentRevisionId] : [])),
  )];
  const revisions = await readArtworkSnapshots(db, missingRevisionIds, options);
  return readTransparentArtworkSources(db, profiles.map(profile => ({
    ...profile,
    snapshot: profile.snapshot ?? revisions.get(profile.contentRevisionId ?? "")?.snapshot,
  })));
}

/** Resolve the accepted body for public and game-entry surfaces. */
export async function readAgentTransparentBodies(
  db: Pick<DrizzleDB, "select">,
  profiles: TransparentBodyProfile[],
  options?: { signal?: AbortSignal },
) {
  const ids = [...new Set(profiles.flatMap(p => p.contentRevisionId ? [p.contentRevisionId] : []))];
  const revisions = await readArtworkSnapshots(db, ids, options);
  const artwork = await readTransparentArtworkSources(db, profiles.map(profile => ({
    ...profile,
    snapshot: revisions.get(profile.contentRevisionId ?? "")?.snapshot,
  })));
  return new Map([...artwork.entries()].map(([id, art]) => [id, art.bodyUrl]));
}

/** Read the latest saved, unpublished artwork for already owner-scoped profiles. */
export async function readSubmittedAgentArtwork(db: DrizzleDB, profiles: Profile[]) {
  const pending = profiles.filter(p => p.latestContentRevisionId && p.latestContentRevisionId !== p.contentRevisionId);
  const revisions = await readArtworkSnapshots(db, pending.map(p => p.latestContentRevisionId!));
  const sources = pending.map(profile => {
    const revision = revisions.get(profile.latestContentRevisionId!);
    if (revision?.agentProfileId !== profile.id || revision.userId !== profile.userId) {
      throw new Error("The submitted character artwork revision is unavailable.");
    }
    const { avatarUrl, fullBodyReferenceUrl, headPosition } = decodeContentSnapshot(revision.snapshot, profile);
    return { id: profile.id, avatarUrl, fullBodyReferenceUrl, headPosition, snapshot: revision.snapshot };
  });
  const artwork = await readTransparentArtworkSources(db, sources);
  return new Map(sources.map(({ id, avatarUrl, fullBodyReferenceUrl }) => [id, {
    imageUrl: artwork.get(id)?.bodyUrl ?? fullBodyReferenceUrl ?? artwork.get(id)?.avatarUrl ?? avatarUrl,
    hasFullBody: fullBodyReferenceUrl !== null,
  }]));
}
