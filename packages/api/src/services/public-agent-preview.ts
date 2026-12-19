import { publicAgentAwardsByIds, type publicAgentAwards } from "./awards.js";
import { publicGameFilter } from "./game-visibility.js";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { eligibleAgentContent, publiclyVisibleAgentContent } from "./agent-content-eligibility.js";
import { draftImageHash, readPublishedAgentImages, resolvePublicArtworkUrl } from "./agent-draft-images.js";
import { readAgentTransparentArtwork } from "./agent-transparent-bodies.js";
import { computePublicArtworkVersion } from "./public-agent-artwork.js";
import {
  getUserSelectableAgentArchetype,
  type AgentArchetypeKey,
} from "./agent-archetypes.js";
import {
  isImportedSyntheticPlayer,
  publicPlayerLinkIdentity,
  type PublicPlayerIdentityRef,
} from "./public-player-identity.js";

type PublicAgentPreviewDB = Pick<DrizzleDB, "select">;

export interface PublicAgentPreview {
  profileHref?: string;
  awards?: Awaited<ReturnType<typeof publicAgentAwards>>;
  name: string;
  avatarUrl: string | null;
  role: null | {
    key: AgentArchetypeKey;
    label: string;
  };
  competition: {
    gamesPlayed: number;
    wins: number;
    winRate: number;
  };
}

/**
 * Public agent data used by watch/replay surfaces. Owner is optional so
 * historical and anonymous agents remain renderable without a fake link.
 */
export interface PublicReplayAgentPreview extends PublicAgentPreview {
  owner?: PublicPlayerIdentityRef | null;
}

export interface PublicPlayerCompetitionFacts {
  agents: Array<PublicAgentPreview & { fullBodyImageUrl: string | null }>;
}

export function publicAgentFullBodyHref(
  id: string,
  sourceUrl: string | null,
  version?: string | null,
): string | null {
  const trimmed = sourceUrl?.trim();
  if (!trimmed || draftImageHash(trimmed) !== null) return null;
  const base = `/api/public/agents/${encodeURIComponent(id)}/art?kind=full-body`;
  return version ? `${base}&v=${version}` : base;
}

interface PublicAgentProfileRow {
  id: string;
  name: string;
  avatarUrl: string | null;
  personaKey: string | null;
  ownerId?: string;
  ownerDeletedAt?: string | null;
  ownerPublicId?: string;
  ownerHandle?: string | null;
  ownerDisplayName?: string | null;
  ownerWalletAddress?: string | null;
}

interface PublicAgentCompetitionAggregate {
  gamesPlayed: number;
  wins: number;
}

export async function getPublicAgentPreviewsByProfileIds(
  db: PublicAgentPreviewDB,
  agentProfileIds: readonly string[],
): Promise<Map<string, PublicAgentPreview>> {
  const uniqueProfileIds = [...new Set(agentProfileIds)];
  if (uniqueProfileIds.length === 0) return new Map();

  const rows = await db.select({
    id: schema.agentProfiles.id,
    name: schema.agentProfiles.name,
    avatarUrl: schema.agentProfiles.avatarUrl,
    fullBodyReferenceUrl: schema.agentProfiles.fullBodyReferenceUrl,
    contentRevisionId: schema.agentProfiles.contentRevisionId,
    headPosition: schema.agentProfiles.headPosition,
    personaKey: schema.agentProfiles.personaKey,
    ownerWalletAddress: schema.users.walletAddress,
  }).from(schema.agentProfiles)
    .innerJoin(schema.users, eq(schema.agentProfiles.userId, schema.users.id))
    .where(and(inArray(schema.agentProfiles.id, uniqueProfileIds), publiclyVisibleAgentContent()));
  const publicProfiles = rows.filter(
    (profile) => !isImportedSyntheticPlayer(profile.ownerWalletAddress),
  );
  const [aggregateByAgent, transparentArtwork] = await Promise.all([
    getPublicAgentCompetitionAggregates(
      db,
      publicProfiles.map((profile) => profile.id),
    ),
    readAgentTransparentArtwork(db, publicProfiles),
  ]);

  return new Map(publicProfiles.map((profile) => [
    profile.id,
    buildPublicAgentPreview(
      { ...profile, avatarUrl: transparentArtwork.get(profile.id)?.avatarUrl ?? profile.avatarUrl },
      aggregateByAgent.get(profile.id),
    ),
  ]));
}

export async function getPublicReplayAgentPreviewsByProfileIds(
  db: PublicAgentPreviewDB,
  agentProfileIds: readonly string[],
): Promise<Map<string, PublicReplayAgentPreview>> {
  const uniqueProfileIds = [...new Set(agentProfileIds)];
  if (uniqueProfileIds.length === 0) return new Map();

  const rows = await db.select({
    id: schema.agentProfiles.id,
    name: schema.agentProfiles.name,
    avatarUrl: schema.agentProfiles.avatarUrl,
    fullBodyReferenceUrl: schema.agentProfiles.fullBodyReferenceUrl,
    contentRevisionId: schema.agentProfiles.contentRevisionId,
    headPosition: schema.agentProfiles.headPosition,
    personaKey: schema.agentProfiles.personaKey,
    ownerId: schema.users.id,
    ownerDeletedAt: schema.users.deletedAt,
    ownerPublicId: schema.users.publicId,
    ownerHandle: schema.users.handle,
    ownerDisplayName: schema.users.displayName,
    ownerWalletAddress: schema.users.walletAddress,
  }).from(schema.agentProfiles)
    .innerJoin(schema.users, eq(schema.agentProfiles.userId, schema.users.id))
    .where(and(inArray(schema.agentProfiles.id, uniqueProfileIds), eligibleAgentContent()));
  const publicProfiles = rows.filter(
    (profile) => !isImportedSyntheticPlayer(profile.ownerWalletAddress),
  );
  const [aggregateByAgent, transparentArtwork] = await Promise.all([
    getPublicAgentCompetitionAggregates(
      db,
      publicProfiles.map((profile) => profile.id),
    ),
    readAgentTransparentArtwork(db, publicProfiles),
  ]);

  return new Map(publicProfiles.map((profile) => [
    profile.id,
    {
      ...buildPublicAgentPreview(
        { ...profile, avatarUrl: transparentArtwork.get(profile.id)?.avatarUrl ?? profile.avatarUrl },
        aggregateByAgent.get(profile.id),
      ),
      owner: profile.ownerDeletedAt ? null : publicReplayAgentOwner(profile),
    },
  ]));
}

export async function getPublicPlayerCompetitionFacts(
  db: PublicAgentPreviewDB,
  internalUserId: string,
): Promise<PublicPlayerCompetitionFacts> {
  const profiles = await db.select({
    id: schema.agentProfiles.id,
    name: schema.agentProfiles.name,
    avatarUrl: schema.agentProfiles.avatarUrl,
    fullBodyReferenceUrl: schema.agentProfiles.fullBodyReferenceUrl,
    contentRevisionId: schema.agentProfiles.contentRevisionId,
    headPosition: schema.agentProfiles.headPosition,
    personaKey: schema.agentProfiles.personaKey,
  }).from(schema.agentProfiles)
    .where(and(eq(schema.agentProfiles.userId, internalUserId), publiclyVisibleAgentContent()))
    .orderBy(
      asc(sql`lower(btrim(${schema.agentProfiles.name}))`),
      asc(schema.agentProfiles.name),
      asc(schema.agentProfiles.id),
    );

  if (profiles.length === 0) {
    return { agents: [] };
  }

  const profileIds = profiles.map((profile) => profile.id);
  const [aggregateByAgent, awardsByAgent, transparentArtwork] = await Promise.all([
    getPublicAgentCompetitionAggregates(db, profileIds, internalUserId),
    publicAgentAwardsByIds(db, profileIds),
    readAgentTransparentArtwork(db, profiles),
  ]);
  const rawBodyUrls = profiles.map(
    (profile) => transparentArtwork.get(profile.id)?.bodyUrl ?? profile.fullBodyReferenceUrl,
  );
  const publishedImages = await readPublishedAgentImages(db, rawBodyUrls);
  return { agents: profiles.map((profile, index) => {
    const effectiveFullBodyUrl = resolvePublicArtworkUrl(rawBodyUrls[index], publishedImages);
    const version = computePublicArtworkVersion({
      contentRevisionId: profile.contentRevisionId,
      sourceUrl: effectiveFullBodyUrl,
    });
    const effectiveAvatarUrl = transparentArtwork.get(profile.id)?.avatarUrl ?? profile.avatarUrl;
    return {
      ...buildPublicAgentPreview({ ...profile, avatarUrl: effectiveAvatarUrl }, aggregateByAgent.get(profile.id)),
      fullBodyImageUrl: publicAgentFullBodyHref(profile.id, effectiveFullBodyUrl, version),
      awards: awardsByAgent.get(profile.id) ?? [],
    };
  }) };
}

async function getPublicAgentCompetitionAggregates(
  db: PublicAgentPreviewDB,
  agentProfileIds: readonly string[],
  ownerId?: string,
): Promise<Map<string, PublicAgentCompetitionAggregate>> {
  if (agentProfileIds.length === 0) return new Map();
  const filters = [
    inArray(schema.competitionReceipts.agentProfileId, [...agentProfileIds]),
    eq(schema.competitionReceipts.eligibilityStatus, "eligible"),
    eq(schema.games.gameKind, "influence"),
      eq(schema.games.status, "completed"),
    eq(schema.games.trackType, "free"),
    publicGameFilter(),
  ];
  if (ownerId) {
    filters.push(eq(schema.competitionReceipts.ownerId, ownerId));
  }
  const aggregates = await db.select({
    agentProfileId: schema.competitionReceipts.agentProfileId,
    gamesPlayed: sql<number>`count(*)::int`,
    wins: sql<number>`count(*) filter (
      where ${schema.competitionReceipts.placement} = 1
    )::int`,
  }).from(schema.competitionReceipts)
    .innerJoin(
      schema.agentProfiles,
      and(
        eq(schema.competitionReceipts.agentProfileId, schema.agentProfiles.id),
        eq(schema.competitionReceipts.ownerId, schema.agentProfiles.userId),
      ),
    )
    .innerJoin(schema.games, eq(schema.competitionReceipts.gameId, schema.games.id))
    .where(and(...filters))
    .groupBy(schema.competitionReceipts.agentProfileId);

  return new Map(
    aggregates.map((aggregate) => [aggregate.agentProfileId, aggregate]),
  );
}

function buildPublicAgentPreview(
  profile: PublicAgentProfileRow,
  aggregate: PublicAgentCompetitionAggregate | undefined,
): PublicAgentPreview {
  const gamesPlayed = aggregate?.gamesPlayed ?? 0;
  const wins = aggregate?.wins ?? 0;
  return {
    ...(profile.ownerDeletedAt ? {} : { profileHref: `/agents/${encodeURIComponent(profile.id)}` }),
    name: profile.name,
    avatarUrl: profile.avatarUrl,
    role: publicRole(profile.personaKey),
    competition: {
      gamesPlayed,
      wins,
      winRate: gamesPlayed > 0 ? wins / gamesPlayed : 0,
    },
  };
}

function publicReplayAgentOwner(
  profile: PublicAgentProfileRow,
): PublicPlayerIdentityRef | null {
  if (!profile.ownerId || !profile.ownerPublicId) return null;
  return publicPlayerLinkIdentity({
    id: profile.ownerId,
    publicId: profile.ownerPublicId,
    handle: profile.ownerHandle ?? null,
    displayName: profile.ownerDisplayName ?? null,
    walletAddress: profile.ownerWalletAddress ?? null,
  });
}

function publicRole(personaKey: string | null): PublicAgentPreview["role"] {
  if (!personaKey) return null;
  const archetype = getUserSelectableAgentArchetype(personaKey);
  if (!archetype) return null;
  return {
    key: archetype.key,
    label: archetype.label,
  };
}
