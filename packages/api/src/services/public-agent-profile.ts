import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  AGENT_MEMORY_MAX_PUBLIC_QUOTES,
  type AgentMemoryGameKind,
  type AgentMemoryPublicQuoteStance,
} from "@influence/engine/agent-memory-contract";
import {
  summarizeWerewolfParticipation,
  type HouseParticipation,
  type ParticipationFilter,
  type WerewolfParticipationRecord,
} from "@influence/engine/house-participation";
import { schema, type DrizzleDB } from "../db/index.js";
import { publiclyVisibleAgentContent } from "./agent-content-eligibility.js";
import { readPublishedAgentImages, resolvePublicArtworkUrl } from "./agent-draft-images.js";
import { loadNotebookDocumentForProfile } from "./agent-memory.js";
import { readAgentTransparentBodies } from "./agent-transparent-bodies.js";
import { isViewerGame, storedGameVisibility } from "./game-visibility.js";
import { computePublicArtworkVersion } from "./public-agent-artwork.js";
import {
  getPublicAgentPreviewsByProfileIds,
  getPublicReplayAgentPreviewsByProfileIds,
  publicAgentFullBodyHref,
  type PublicAgentPreview,
  type PublicReplayAgentPreview,
} from "./public-agent-preview.js";
import { isImportedSyntheticPlayer, type PublicPlayerIdentityRef } from "./public-player-identity.js";
import { publicAgentAwards } from "./awards.js";
import { readHouseParticipation } from "./house-participation.js";

export const PUBLIC_AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface PublicAgentImpressionQuote {
  id: string;
  opponentName: string;
  opponentAvatarUrl: string | null;
  opponentProfileHref: string | null;
  gameSlug: string;
  gameTitle: string | null;
  gameKind: AgentMemoryGameKind;
  stance: AgentMemoryPublicQuoteStance;
  quote: string;
  createdAt: string;
}

export interface PublicAgentProfileData {
  name: string;
  avatarUrl: string | null;
  role: PublicReplayAgentPreview["role"];
  profileHref: string;
  fullBodyImageUrl: string | null;
  owner: PublicPlayerIdentityRef | null;
  competition: PublicReplayAgentPreview["competition"];
  werewolfRecord: WerewolfParticipationRecord;
  awards: Awaited<ReturnType<typeof publicAgentAwards>>;
  recentResults: HouseParticipation[];
  publicImpressions?: PublicAgentImpressionQuote[];
}

export type PublicAgentProfileEnvelope =
  | {
      schemaVersion: 1;
      status: "found";
      profile: PublicAgentProfileData;
    }
  | {
      schemaVersion: 1;
      status: "not_found";
    };

export const PUBLIC_AGENT_NOT_FOUND = {
  schemaVersion: 1,
  status: "not_found",
} as const satisfies PublicAgentProfileEnvelope;

export function isValidPublicAgentId(id: string): boolean {
  return PUBLIC_AGENT_ID_PATTERN.test(id);
}

/** One lightweight visibility check for the public page, cards and short links. */
export async function readPublicAgentIdentity(db: Pick<DrizzleDB, "select">, id: string) {
  if (!isValidPublicAgentId(id)) return null;
  const [row] = await db.select({
    id: schema.agentProfiles.id,
    ownerId: schema.agentProfiles.userId,
    name: schema.agentProfiles.name,
    avatarUrl: schema.agentProfiles.avatarUrl,
    fullBodyReferenceUrl: schema.agentProfiles.fullBodyReferenceUrl,
    contentRevisionId: schema.agentProfiles.contentRevisionId,
    headPosition: schema.agentProfiles.headPosition,
    wallet: schema.users.walletAddress,
  }).from(schema.agentProfiles)
    .innerJoin(schema.users, eq(schema.agentProfiles.userId, schema.users.id))
    .where(and(eq(schema.agentProfiles.id, id), publiclyVisibleAgentContent()));
  if (!row || isImportedSyntheticPlayer(row.wallet)) return null;
  const transparent = (await readAgentTransparentBodies(db, [row])).get(id) ?? null;
  const rawFullBodyUrl = transparent ?? row.fullBodyReferenceUrl;
  const publishedImages = await readPublishedAgentImages(db, [rawFullBodyUrl]);
  const effectiveFullBodyUrl = resolvePublicArtworkUrl(rawFullBodyUrl, publishedImages);
  const fullBodyVersion = computePublicArtworkVersion({
    contentRevisionId: row.contentRevisionId,
    sourceUrl: effectiveFullBodyUrl,
  });
  return {
    ownerId: row.ownerId,
    name: row.name,
    avatarUrl: row.avatarUrl,
    fullBodyReferenceUrl: effectiveFullBodyUrl,
    fullBodyVersion,
  };
}

export async function readPublicAgentImpressions(
  db: Pick<DrizzleDB, "select">,
  agentProfileId: string,
): Promise<PublicAgentImpressionQuote[]> {
  const [profile] = await db
    .select({
      publicImpressionsEnabled: schema.agentProfiles.publicImpressionsEnabled,
    })
    .from(schema.agentProfiles)
    .where(eq(schema.agentProfiles.id, agentProfileId))
    .limit(1);
  if (!profile?.publicImpressionsEnabled) return [];

  const { document } = await loadNotebookDocumentForProfile(db, agentProfileId);
  const rawQuotes = document.publicQuotes ?? [];
  if (rawQuotes.length === 0) return [];

  const candidateGameIds = [...new Set(rawQuotes.map((q) => q.gameId).filter(Boolean))];
  const gameRows = candidateGameIds.length > 0
    ? await db
        .select({
          id: schema.games.id,
          slug: schema.games.slug,
          episodeTitle: schema.gameEpisodePresentations.title,
          gameKind: schema.games.gameKind,
          config: schema.games.config,
          hiddenAt: schema.games.hiddenAt,
        })
        .from(schema.games)
        .leftJoin(
          schema.gameEpisodePresentations,
          eq(schema.gameEpisodePresentations.gameId, schema.games.id),
        )
        .where(inArray(schema.games.id, candidateGameIds))
    : [];

  const publicGameById = new Map<string, { slug: string; title: string | null }>();
  for (const game of gameRows) {
    if (!isViewerGame(game)) continue;
    try {
      if (storedGameVisibility(game.config) !== "public") continue;
    } catch {
      continue;
    }
    if (!game.slug) continue;
    publicGameById.set(game.id, { slug: game.slug, title: game.episodeTitle?.trim() || null });
  }

  const opponentProfileIds = [
    ...new Set(
      rawQuotes
        .map((q) => q.opponentProfileId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  // Use public discovery visibility (excludes banned/deleted owners, archived, restricted, and synthetic profiles) (F-002).
  const publicOpponentPreviews = opponentProfileIds.length > 0
    ? await getPublicAgentPreviewsByProfileIds(db, opponentProfileIds)
    : new Map<string, PublicAgentPreview>();

  const out: PublicAgentImpressionQuote[] = [];
  for (const q of rawQuotes) {
    const publicGame = publicGameById.get(q.gameId);
    if (!publicGame) continue;
    if (!q.quote.trim()) continue;

    let opponentName = q.opponentName;
    let opponentAvatarUrl: string | null = null;
    let opponentProfileHref: string | null = null;

    if (q.opponentProfileId) {
      const preview = publicOpponentPreviews.get(q.opponentProfileId);
      // Exclude restricted/archived/moderated player-owned opponents completely
      // so neither their identity nor artwork can appear on another agent's profile (F-002).
      if (!preview?.profileHref) continue;
      opponentName = preview.name;
      opponentAvatarUrl = preview.avatarUrl;
      opponentProfileHref = preview.profileHref;
    } else if (
      q.opponentAvatarUrl
      && q.opponentAvatarUrl.startsWith("/")
      && !q.opponentAvatarUrl.startsWith("//")
    ) {
      opponentAvatarUrl = q.opponentAvatarUrl;
    }

    // Ensure quote ID is always opaque and never embeds opponentProfileId (F-002).
    const publicId = q.id.includes(":")
      ? createHash("sha256").update(q.id).digest("hex").slice(0, 24)
      : q.id;

    out.push({
      id: publicId,
      opponentName,
      opponentAvatarUrl,
      opponentProfileHref,
      gameSlug: publicGame.slug,
      gameTitle: publicGame.title ?? q.gameTitle ?? null,
      gameKind: q.gameKind,
      stance: q.stance,
      quote: q.quote,
      createdAt: q.createdAt,
    });
    if (out.length >= AGENT_MEMORY_MAX_PUBLIC_QUOTES) break;
  }

  return out;
}

export function assemblePublicAgentProfileData(input: {
  id: string;
  preview: PublicReplayAgentPreview & { profileHref: string };
  fullBodyReferenceUrl: string | null;
  fullBodyVersion?: string | null;
  awards: Awaited<ReturnType<typeof publicAgentAwards>>;
  recentResults: HouseParticipation[];
  werewolfHistory: HouseParticipation[];
  publicImpressions?: PublicAgentImpressionQuote[];
}): PublicAgentProfileData {
  return {
    name: input.preview.name,
    avatarUrl: input.preview.avatarUrl,
    role: input.preview.role,
    profileHref: input.preview.profileHref,
    fullBodyImageUrl: publicAgentFullBodyHref(input.id, input.fullBodyReferenceUrl, input.fullBodyVersion),
    owner: input.preview.owner ?? null,
    competition: input.preview.competition,
    werewolfRecord: summarizeWerewolfParticipation(input.werewolfHistory),
    awards: input.awards,
    recentResults: input.recentResults,
    publicImpressions: input.publicImpressions ?? [],
  };
}

/** Explicit public projection. Never serialize profile/revision rows or owner account details. */
export async function getPublicAgentProfile(
  db: DrizzleDB,
  id: string,
  gameKind: ParticipationFilter = "all",
): Promise<PublicAgentProfileEnvelope> {
  const identity = await readPublicAgentIdentity(db, id);
  if (!identity) return PUBLIC_AGENT_NOT_FOUND;
  const preview = (await getPublicReplayAgentPreviewsByProfileIds(db, [id])).get(id);
  if (!preview?.profileHref) return PUBLIC_AGENT_NOT_FOUND;
  const history = { agentProfileId: id, publicOnly: true, limit: 20 };
  const recentResultsRead = readHouseParticipation(db, identity.ownerId, { ...history, gameKind });
  const [awards, recentResults, werewolfHistory, publicImpressions] = await Promise.all([
    publicAgentAwards(db, id),
    recentResultsRead,
    gameKind === "werewolf" ? recentResultsRead : readHouseParticipation(db, identity.ownerId, { ...history, gameKind: "werewolf" }),
    readPublicAgentImpressions(db, id),
  ]);
  return {
    schemaVersion: 1,
    status: "found",
    profile: assemblePublicAgentProfileData({
      id,
      preview: { ...preview, profileHref: preview.profileHref },
      fullBodyReferenceUrl: identity.fullBodyReferenceUrl,
      fullBodyVersion: identity.fullBodyVersion,
      awards,
      recentResults,
      werewolfHistory,
      publicImpressions,
    }),
  };
}
