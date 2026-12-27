import type { ParticipationFilter } from "@influence/engine/house-participation";
import { eq, and } from "drizzle-orm";
import { schema, type DrizzleDB } from "../../../db/index.js";
import { publiclyVisibleAgentContent } from "../../agent-content-eligibility.js";
import { readPublishedAgentImages, resolvePublicArtworkUrl } from "../../agent-draft-images.js";
import { readAgentTransparentArtwork } from "../../agent-transparent-bodies.js";
import { publicAgentAwards, publicAccountAwards } from "../../awards.js";
import { readHouseParticipationInTransaction, readHouseParticipation } from "../../house-participation.js";
import { isPublicPrivatePayloadPointer, publicAgentImagePointerKey } from "../../public-agent-artwork.js";
import {
  getPublicReplayAgentPreviewsByProfileIds,
  getPublicPlayerCompetitionFacts,
} from "../../public-agent-preview.js";
import {
  isValidPublicAgentId,
  readPublicAgentIdentity,
  readPublicAgentImpressions,
  assemblePublicAgentProfileData,
} from "../../public-agent-profile.js";
import { isImportedSyntheticPlayer, resolvePublicPlayer } from "../../public-player-identity.js";
import { assemblePublicPlayerProfile } from "../../public-player-profile.js";
import { getCurrentPublicSeasonDashboard } from "../../season-read-model.js";
import type { ProjectionReadDB } from "../locks.js";
import { type PublicProjectionStore, waitForProjectionWrites } from "../store/contract.js";
import { tryStorePutJson } from "../store/json.js";
import type {
  PublicAgentProfileSnapshot,
  PublicAgentArtworkSourceSnapshot,
  PublicPlayerProfileSnapshot,
} from "./contracts.js";
import {
  assertPublicAgentProfileSnapshot,
  assertPublicAgentArtworkSourceSnapshot,
  assertPublicPlayerProfileSnapshot,
} from "./validation.js";

export async function warmPublicAgentImagePointers(
  store: PublicProjectionStore,
  pointers: ReadonlyMap<string, typeof schema.agentContentAssets.$inferSelect["bytes"]>,
  now: Date,
  options: { strictWrite?: boolean } = {},
): Promise<void> {
  if (store.backend === "disabled" || pointers.size === 0) return;
  await waitForProjectionWrites(
    Array.from(pointers.entries(), async ([hash, payload]) => {
      if (!isPublicPrivatePayloadPointer(payload)) return;
      const key = publicAgentImagePointerKey(hash);
      const snapshot = { schemaVersion: 1, generatedAt: now.toISOString(), payload };
      if (options.strictWrite) await store.put(key, JSON.stringify(snapshot));
      else await tryStorePutJson(store, key, snapshot);
    }),
  );
}

// ---------------------------------------------------------------------------
// Builders (PostgreSQL -> canonical allowlisted JSON snapshot)
// ---------------------------------------------------------------------------

export async function buildPublicAgentProfileSnapshotInternal(
  db: ProjectionReadDB,
  agentId: string,
  now: Date,
  inTransaction: boolean,
): Promise<PublicAgentProfileSnapshot | null> {
  if (!isValidPublicAgentId(agentId)) return null;
  const identity = await readPublicAgentIdentity(db, agentId);
  if (!identity) return null;
  const preview = (await getPublicReplayAgentPreviewsByProfileIds(db, [agentId])).get(agentId);
  if (!preview?.profileHref) return null;

  const history = { agentProfileId: agentId, publicOnly: true, limit: 20 };
  const readHistory = (gameKind: ParticipationFilter) =>
    inTransaction
      ? readHouseParticipationInTransaction(db, identity.ownerId, { ...history, gameKind })
      : readHouseParticipation(db as DrizzleDB, identity.ownerId, { ...history, gameKind });

  const [awards, allHistory, influenceHistory, werewolfHistory, publicImpressions] = await Promise.all([
    publicAgentAwards(db, agentId),
    readHistory("all"),
    readHistory("influence"),
    readHistory("werewolf"),
    readPublicAgentImpressions(db, agentId),
  ]);

  const profile = assemblePublicAgentProfileData({
    id: agentId,
    preview: { ...preview, profileHref: preview.profileHref },
    fullBodyReferenceUrl: identity.fullBodyReferenceUrl,
    fullBodyVersion: identity.fullBodyVersion,
    awards,
    recentResults: allHistory,
    werewolfHistory,
    publicImpressions,
  });

  const snapshot: PublicAgentProfileSnapshot = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    agentId,
    profile,
    recentResultsByGameKind: {
      all: allHistory,
      influence: influenceHistory,
      werewolf: werewolfHistory,
    },
  };
  assertPublicAgentProfileSnapshot(snapshot);
  return snapshot;
}

export async function buildPublicAgentProfileSnapshot(
  db: DrizzleDB,
  agentId: string,
  now = new Date(),
): Promise<PublicAgentProfileSnapshot | null> {
  return buildPublicAgentProfileSnapshotInternal(db, agentId, now, false);
}

export async function buildPublicAgentArtworkSourceWithPointers(
  db: Pick<DrizzleDB, "select">,
  agentId: string,
  now = new Date(),
): Promise<{
  snapshot: PublicAgentArtworkSourceSnapshot;
  publicImagePointers: Map<string, typeof schema.agentContentAssets.$inferSelect["bytes"]>;
} | null> {
  if (!isValidPublicAgentId(agentId)) return null;
  const [row] = await db
    .select({
      profile: schema.agentProfiles,
      wallet: schema.users.walletAddress,
    })
    .from(schema.agentProfiles)
    .innerJoin(schema.users, eq(schema.agentProfiles.userId, schema.users.id))
    .where(and(eq(schema.agentProfiles.id, agentId), publiclyVisibleAgentContent()))
    .limit(1);

  if (!row || isImportedSyntheticPlayer(row.wallet)) return null;
  const profile = row.profile;
  const artwork = (await readAgentTransparentArtwork(db, [profile])).get(agentId);
  const transparent = artwork?.bodyUrl ?? null;
  const rawPortrait = artwork?.avatarUrl ?? profile.avatarUrl;
  const rawFullBody = transparent ?? profile.fullBodyReferenceUrl;
  const publishedImages = await readPublishedAgentImages(db, [
    rawPortrait,
    transparent,
    rawFullBody,
  ]);

  const snapshot: PublicAgentArtworkSourceSnapshot = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    agentId,
    name: profile.name,
    personaKey: profile.personaKey ?? "",
    contentRevisionId: profile.contentRevisionId,
    portraitUrl: resolvePublicArtworkUrl(rawPortrait, publishedImages),
    bodyUrl: resolvePublicArtworkUrl(transparent, publishedImages),
    fullBodyUrl: resolvePublicArtworkUrl(rawFullBody, publishedImages),
  };
  assertPublicAgentArtworkSourceSnapshot(snapshot);
  return { snapshot, publicImagePointers: publishedImages };
}

export async function buildPublicAgentArtworkSourceSnapshot(
  db: Pick<DrizzleDB, "select">,
  agentId: string,
  now = new Date(),
): Promise<PublicAgentArtworkSourceSnapshot | null> {
  return (await buildPublicAgentArtworkSourceWithPointers(db, agentId, now))?.snapshot ?? null;
}

export async function buildPublicPlayerProfileSnapshotInternal(
  db: ProjectionReadDB,
  identifier: string,
  now: Date,
  inTransaction: boolean,
): Promise<PublicPlayerProfileSnapshot | null> {
  const player = await resolvePublicPlayer(db, identifier);
  if (!player) return null;

  const readHistory = (gameKind: ParticipationFilter, limit: number) =>
    inTransaction
      ? readHouseParticipationInTransaction(db, player.internalUserId, { publicOnly: true, gameKind, limit })
      : readHouseParticipation(db as DrizzleDB, player.internalUserId, { publicOnly: true, gameKind, limit });

  const [
    competition,
    currentSeasonDashboard,
    allRecentResults,
    influenceRecentResults,
    recentWerewolfResults,
    awards,
  ] = await Promise.all([
    getPublicPlayerCompetitionFacts(db, player.internalUserId),
    getCurrentPublicSeasonDashboard(db),
    readHistory("all", 5),
    readHistory("influence", 5),
    readHistory("werewolf", 20),
    publicAccountAwards(db, player.internalUserId),
  ]);

  const profile = assemblePublicPlayerProfile({
    player,
    competition,
    currentSeasonDashboard,
    recentResults: allRecentResults,
    recentWerewolfResults,
    awards,
  });

  const snapshot: PublicPlayerProfileSnapshot = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    publicId: player.identity.publicId.toLowerCase(),
    profile,
    recentResultsByGameKind: {
      all: allRecentResults,
      influence: influenceRecentResults,
      werewolf: recentWerewolfResults.slice(0, 5),
    },
  };
  assertPublicPlayerProfileSnapshot(snapshot);
  return snapshot;
}

export async function buildPublicPlayerProfileSnapshot(
  db: DrizzleDB,
  identifier: string,
  now = new Date(),
): Promise<PublicPlayerProfileSnapshot | null> {
  return buildPublicPlayerProfileSnapshotInternal(db, identifier, now, false);
}
