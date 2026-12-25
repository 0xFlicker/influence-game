import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { storeImage, readPayload } from "./payload-storage.js";
export class AgentDraftImageUnavailable extends Error {}
type Reader = Pick<DrizzleDB, "select">;
export const draftImageHash = (url: string | null) =>
  url?.match(/^\/api\/agent-profiles\/images\/([a-f0-9]{64})$/)?.[1] ?? null;

export const PUBLIC_AGENT_IMAGE_SOURCE_PREFIX = "public-agent-image:";
export const publicAgentImageSource = (hash: string) =>
  `${PUBLIC_AGENT_IMAGE_SOURCE_PREFIX}${hash.toLowerCase()}`;
export const publishedAgentImageHash = (url: string | null | undefined) =>
  url?.match(/^public-agent-image:([a-f0-9]{64})$/)?.[1] ?? null;

export async function readPublishedAgentImages(
  db: Reader,
  urls: Iterable<string | null | undefined>,
): Promise<Map<string, typeof schema.agentContentAssets.$inferSelect["bytes"]>> {
  const hashes = [
    ...new Set(
      Array.from(urls, (url) => draftImageHash(url ?? null)).filter(
        (hash): hash is string => hash !== null,
      ),
    ),
  ];
  if (!hashes.length) return new Map();
  const rows = await db
    .select({
      hash: schema.agentContentAssets.hash,
      bytes: schema.agentContentAssets.bytes,
    })
    .from(schema.agentContentAssets)
    .where(
      and(
        inArray(schema.agentContentAssets.hash, hashes),
        eq(schema.agentContentAssets.isPublic, true),
      ),
    );
  return new Map(rows.map((row) => [row.hash, row.bytes]));
}

/**
 * Resolve an artwork URL for public projections.
 * - Non-draft URLs (bundled personas, public-bucket cutouts) pass through as-is.
 * - `/api/agent-profiles/images/<hash>` URLs are promoted to `public-agent-image:<hash>`
 *   ONLY when `<hash>` is verified `is_public = true` in `published`; unpublished drafts stay null.
 */
export function resolvePublicArtworkUrl(
  url: string | null | undefined,
  published: ReadonlyMap<string, unknown> | ReadonlySet<string>,
): string | null {
  const trimmed = url?.trim();
  if (!trimmed) return null;
  const hash = draftImageHash(trimmed);
  if (hash !== null) {
    return published.has(hash) ? publicAgentImageSource(hash) : null;
  }
  return trimmed;
}
export async function storeAgentDraftImage(
  db: DrizzleDB,
  userId: string,
  bytes: Uint8Array,
) {
  const hash = createHash("sha256").update(bytes).digest("hex"),
    reference = await storeImage(bytes);
  await readPayload(reference);
  await db.transaction(async (tx) => {
    await tx
      .insert(schema.agentContentAssets)
      .values({ hash, bytes: reference, isPublic: false })
      .onConflictDoNothing();
    await tx
      .insert(schema.agentImageOwners)
      .values({ userId, hash })
      .onConflictDoNothing();
  });
  return "/api/agent-profiles/images/" + hash;
}
export async function readAgentDraftImage(
  db: Reader,
  hash: string,
  userId?: string,
  options?: { signal?: AbortSignal },
) {
  return readPayload(await readAgentDraftImageReference(db, hash, userId), options);
}
export async function readAgentDraftImageReference(
  db: Reader,
  hash: string,
  userId?: string,
) {
  const [asset] = await db
    .select()
    .from(schema.agentContentAssets)
    .where(eq(schema.agentContentAssets.hash, hash));
  if (!asset) throw new AgentDraftImageUnavailable("Character image not found");
  if (!asset.isPublic) {
    const [owner] = userId
      ? await db
          .select()
          .from(schema.agentImageOwners)
          .where(
            and(
              eq(schema.agentImageOwners.hash, hash),
              eq(schema.agentImageOwners.userId, userId),
            ),
          )
      : [];
    if (!owner)
      throw new AgentDraftImageUnavailable("Character image is private");
  }
  return asset.bytes;
}
export async function publishContentImages(
  db: Pick<DrizzleDB, "update">,
  snapshot: Record<string, unknown>,
) {
  const assets = snapshot.assets;
  if (!assets || typeof assets !== "object" || Array.isArray(assets))
    throw new Error("Accepted image evidence is missing");
  const hashes = Object.values(assets).filter(
    (hash): hash is string => typeof hash === "string",
  );
  if (hashes.length)
    await db
      .update(schema.agentContentAssets)
      .set({ isPublic: true })
      .where(inArray(schema.agentContentAssets.hash, hashes));
}
