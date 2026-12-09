import { and, eq } from "drizzle-orm";
import {
  summarizeWerewolfParticipation,
  type HouseParticipation,
  type ParticipationFilter,
  type WerewolfParticipationRecord,
} from "@influence/engine/house-participation";
import { schema, type DrizzleDB } from "../db/index.js";
import { publiclyVisibleAgentContent } from "./agent-content-eligibility.js";
import { readPublishedAgentImages, resolvePublicArtworkUrl } from "./agent-draft-images.js";
import { readAgentTransparentBodies } from "./agent-transparent-bodies.js";
import { computePublicArtworkVersion } from "./public-agent-artwork.js";
import {
  getPublicReplayAgentPreviewsByProfileIds,
  publicAgentFullBodyHref,
  type PublicReplayAgentPreview,
} from "./public-agent-preview.js";
import { isImportedSyntheticPlayer, type PublicPlayerIdentityRef } from "./public-player-identity.js";
import { publicAgentAwards } from "./awards.js";
import { readHouseParticipation } from "./house-participation.js";

export const PUBLIC_AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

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

export function assemblePublicAgentProfileData(input: {
  id: string;
  preview: PublicReplayAgentPreview & { profileHref: string };
  fullBodyReferenceUrl: string | null;
  fullBodyVersion?: string | null;
  awards: Awaited<ReturnType<typeof publicAgentAwards>>;
  recentResults: HouseParticipation[];
  werewolfHistory: HouseParticipation[];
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
  const [awards, recentResults, werewolfHistory] = await Promise.all([
    publicAgentAwards(db, id),
    recentResultsRead,
    gameKind === "werewolf" ? recentResultsRead : readHouseParticipation(db, identity.ownerId, { ...history, gameKind: "werewolf" }),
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
    }),
  };
}
