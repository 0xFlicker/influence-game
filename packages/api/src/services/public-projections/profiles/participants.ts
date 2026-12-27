import { eq, and, inArray, or } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../../db/index.js";

const MAX_SEASON_PARTICIPANT_REFRESH = 200;

// ---------------------------------------------------------------------------
// Participant discovery & targeted refresh / purge helpers
// ---------------------------------------------------------------------------

export async function resolveGameProfileParticipants(
  db: DrizzleDB,
  gameId: string,
): Promise<{ agentIds: string[]; userIds: string[] }> {
  const agentIdSet = new Set<string>();
  const userIdSet = new Set<string>();

  const [gamePlayers, receipts, werewolfOpening] = await Promise.all([
    db
      .select({
        userId: schema.gamePlayers.userId,
        agentProfileId: schema.gamePlayers.agentProfileId,
      })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, gameId)),
    db
      .select({
        ownerId: schema.competitionReceipts.ownerId,
        agentProfileId: schema.competitionReceipts.agentProfileId,
      })
      .from(schema.competitionReceipts)
      .where(eq(schema.competitionReceipts.gameId, gameId)),
    db
      .select({ event: schema.werewolfEvents.event })
      .from(schema.werewolfEvents)
      .where(
        and(
          eq(schema.werewolfEvents.gameId, gameId),
          eq(schema.werewolfEvents.sequence, 1),
        ),
      )
      .limit(1),
  ]);

  for (const row of gamePlayers) {
    if (row.userId) userIdSet.add(row.userId);
    if (row.agentProfileId) agentIdSet.add(row.agentProfileId);
  }
  for (const row of receipts) {
    if (row.ownerId) userIdSet.add(row.ownerId);
    if (row.agentProfileId) agentIdSet.add(row.agentProfileId);
  }

  const opening = werewolfOpening[0]?.event;
  if (opening?.type === "werewolf.started" && Array.isArray(opening.payload?.players)) {
    for (const player of opening.payload.players) {
      if (typeof player.agentProfileId === "string" && player.agentProfileId) {
        agentIdSet.add(player.agentProfileId);
      }
    }
  }

  if (agentIdSet.size > 0) {
    const owners = await db
      .select({ userId: schema.agentProfiles.userId })
      .from(schema.agentProfiles)
      .where(inArray(schema.agentProfiles.id, [...agentIdSet]));
    for (const row of owners) {
      if (row.userId) userIdSet.add(row.userId);
    }
  }

  return {
    agentIds: [...agentIdSet].sort(),
    userIds: [...userIdSet].sort(),
  };
}

export async function resolveSeasonProfileParticipants(
  db: DrizzleDB,
  seasonId: string,
): Promise<{ agentIds: string[]; userIds: string[] }> {
  const [honors, awards, receipts] = await Promise.all([
    db
      .select({
        agentChampionAgentProfileId: schema.seasonHonors.agentChampionAgentProfileId,
        agentChampionOwnerId: schema.seasonHonors.agentChampionOwnerId,
        architectChampionOwnerId: schema.seasonHonors.architectChampionOwnerId,
      })
      .from(schema.seasonHonors)
      .where(eq(schema.seasonHonors.seasonId, seasonId)),
    db
      .select({
        agentId: schema.awardGrants.agentId,
        accountId: schema.awardGrants.accountId,
      })
      .from(schema.awardGrants)
      .where(eq(schema.awardGrants.sourceSeasonId, seasonId))
      .limit(MAX_SEASON_PARTICIPANT_REFRESH),
    db
      .selectDistinct({
        ownerId: schema.competitionReceipts.ownerId,
        agentProfileId: schema.competitionReceipts.agentProfileId,
      })
      .from(schema.competitionReceipts)
      .where(eq(schema.competitionReceipts.seasonId, seasonId))
      .limit(MAX_SEASON_PARTICIPANT_REFRESH),
  ]);

  const agentIdSet = new Set<string>();
  const userIdSet = new Set<string>();

  for (const honor of honors) {
    if (honor.agentChampionAgentProfileId) agentIdSet.add(honor.agentChampionAgentProfileId);
    if (honor.agentChampionOwnerId) userIdSet.add(honor.agentChampionOwnerId);
    if (honor.architectChampionOwnerId) userIdSet.add(honor.architectChampionOwnerId);
  }
  for (const award of awards) {
    if (award.agentId) agentIdSet.add(award.agentId);
    if (award.accountId) userIdSet.add(award.accountId);
  }
  for (const receipt of receipts) {
    if (receipt.agentProfileId) agentIdSet.add(receipt.agentProfileId);
    if (receipt.ownerId) userIdSet.add(receipt.ownerId);
  }

  if (agentIdSet.size > 0) {
    const owners = await db
      .select({ userId: schema.agentProfiles.userId })
      .from(schema.agentProfiles)
      .where(inArray(schema.agentProfiles.id, [...agentIdSet]));
    for (const row of owners) {
      if (row.userId) userIdSet.add(row.userId);
    }
  }

  return {
    agentIds: [...agentIdSet].slice(0, MAX_SEASON_PARTICIPANT_REFRESH).sort(),
    userIds: [...userIdSet].slice(0, MAX_SEASON_PARTICIPANT_REFRESH).sort(),
  };
}

export async function resolveChampionshipAwardProfileParticipants(
  db: DrizzleDB,
  eventId: string,
): Promise<{ agentIds: string[]; userIds: string[] }> {
  const allocations = await db
    .select({ id: schema.championshipAwardAllocations.id })
    .from(schema.championshipAwardAllocations)
    .where(eq(schema.championshipAwardAllocations.eventId, eventId));
  const allocationIds = allocations.map((row) => row.id);

  // Include revoked grants so former recipients whose championship awards were
  // superseded during a correction or pending replay have their cached profiles rebuilt.
  const grantPredicate = allocationIds.length > 0
    ? or(
        eq(schema.awardGrants.sourceEventId, eventId),
        inArray(schema.awardGrants.allocationId, allocationIds),
      )
    : eq(schema.awardGrants.sourceEventId, eventId);

  const grants = await db
    .select({
      agentId: schema.awardGrants.agentId,
      accountId: schema.awardGrants.accountId,
    })
    .from(schema.awardGrants)
    .where(grantPredicate);

  const agentIdSet = new Set<string>();
  const userIdSet = new Set<string>();
  for (const grant of grants) {
    if (grant.agentId) agentIdSet.add(grant.agentId);
    if (grant.accountId) userIdSet.add(grant.accountId);
  }

  if (agentIdSet.size > 0) {
    const owners = await db
      .select({ userId: schema.agentProfiles.userId })
      .from(schema.agentProfiles)
      .where(inArray(schema.agentProfiles.id, [...agentIdSet]));
    for (const row of owners) {
      if (row.userId) userIdSet.add(row.userId);
    }
  }

  return {
    agentIds: [...agentIdSet].sort(),
    userIds: [...userIdSet].sort(),
  };
}
