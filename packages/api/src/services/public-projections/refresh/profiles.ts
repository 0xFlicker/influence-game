import { eq, inArray } from "drizzle-orm";
import { schema } from "../../../db/index.js";
import { isValidPublicAgentId } from "../../public-agent-profile.js";
import { refreshOccupiedAgentNamesSnapshot } from "../admission.js";
import { purgeCompletedGameIdentityViewsForAgents } from "../games/purge.js";
import { GAME_PROJECTION_KEYS } from "../keys.js";
import { refreshAgentProfileProjection, refreshPlayerProfileProjection } from "../profiles/refresh.js";
import type { RefreshContext, TransitionOf } from "./context.js";
import { refreshSeasonBundles } from "./seasons.js";
import { refreshLeaderboard } from "./snapshots.js";

export async function refreshAgent(
  ctx: RefreshContext,
  transition: TransitionOf<"agent_profile_updated" | "agent_visibility_changed">,
): Promise<void> {
  const { db, store, now, updatedKeys, deletedKeys, recordCounts } = ctx;
  const purgeFirst = transition.kind === "agent_visibility_changed";
  recordCounts(
    await refreshAgentProfileProjection(db, store, transition.agentId, now, { purgeFirst }),
  );
  if (transition.kind === "agent_profile_updated") {
    if (await refreshOccupiedAgentNamesSnapshot(db, store, now)) {
      updatedKeys.push(GAME_PROJECTION_KEYS.occupiedAgentNames);
    }
  }
  deletedKeys.push(
    ...(await purgeCompletedGameIdentityViewsForAgents(db, store, [transition.agentId])),
  );
  // Invalidate/rebuild any quoting agents whose public cast notes reference this opponent (F-002).
  const quotingRows = await db
    .select({ agentProfileId: schema.agentMemoryPublicQuoteOpponents.agentProfileId })
    .from(schema.agentMemoryPublicQuoteOpponents)
    .where(eq(schema.agentMemoryPublicQuoteOpponents.opponentProfileId, transition.agentId));
  for (const row of quotingRows) {
    if (row.agentProfileId === transition.agentId) continue;
    recordCounts(
      await refreshAgentProfileProjection(db, store, row.agentProfileId, now, { purgeFirst }),
    );
  }
  let ownerUserId = transition.ownerUserId ?? null;
  if (!ownerUserId && isValidPublicAgentId(transition.agentId)) {
    const [agentRow] = await db
      .select({ userId: schema.agentProfiles.userId })
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, transition.agentId))
      .limit(1);
    ownerUserId = agentRow?.userId ?? null;
  }
  const ownerPublicId =
    transition.kind === "agent_visibility_changed" ? transition.ownerPublicId ?? null : null;
  if (ownerUserId || ownerPublicId) {
    recordCounts(
      await refreshPlayerProfileProjection(
        db,
        store,
        { userId: ownerUserId, userPublicId: ownerPublicId },
        now,
      ),
    );
  }
}

export async function refreshPlayer(
  ctx: RefreshContext,
  transition: TransitionOf<"player_profile_updated">,
): Promise<void> {
  const { db, store, now, deletedKeys, recordCounts } = ctx;
  const playerResult = await refreshPlayerProfileProjection(
    db,
    store,
    {
      userId: transition.userId,
      userPublicId: transition.userPublicId,
      previousHandle: transition.previousHandle,
    },
    now,
  );
  recordCounts(playerResult);
  await refreshLeaderboard(ctx);
  if (playerResult.resolvedUserId) {
    const ownedAgents = await db
      .select({ id: schema.agentProfiles.id })
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.userId, playerResult.resolvedUserId));
    for (const agent of ownedAgents) {
      recordCounts(await refreshAgentProfileProjection(db, store, agent.id, now));
    }
    deletedKeys.push(
      ...(await purgeCompletedGameIdentityViewsForAgents(
        db,
        store,
        ownedAgents.map((agent) => agent.id),
        { excludeCardPortraits: true },
      )),
    );
  }
}

export async function refreshPlayerVisibility(
  ctx: RefreshContext,
  transition: TransitionOf<"player_visibility_changed">,
): Promise<void> {
  const { db, store, now, deletedKeys, recordCounts } = ctx;
  // Run player and owned-agent purges/rebuilds through their per-entity
  // advisory locks (`purgeFirst: true`) so concurrent read-through backfills
  // cannot resurrect a deleted or suspended profile or any of its agents.
  const playerResult = await refreshPlayerProfileProjection(
    db,
    store,
    {
      userId: transition.userId,
      userPublicId: transition.userPublicId,
      previousHandle: transition.previousHandle,
    },
    now,
    { purgeFirst: true },
  );
  recordCounts(playerResult);

  const allAgentIds = new Set<string>();
  for (const agentId of transition.agentIds ?? []) {
    if (isValidPublicAgentId(agentId)) allAgentIds.add(agentId);
  }
  if (playerResult.resolvedUserId) {
    const ownedAgents = await db
      .select({ id: schema.agentProfiles.id })
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.userId, playerResult.resolvedUserId));
    for (const agent of ownedAgents) {
      if (isValidPublicAgentId(agent.id)) allAgentIds.add(agent.id);
    }
  }

  for (const agentId of allAgentIds) {
    recordCounts(
      await refreshAgentProfileProjection(db, store, agentId, now, { purgeFirst: true }),
    );
  }
  deletedKeys.push(
    ...(await purgeCompletedGameIdentityViewsForAgents(db, store, [...allAgentIds])),
  );
  if (allAgentIds.size > 0) {
    const quotingRows = await db
      .select({ agentProfileId: schema.agentMemoryPublicQuoteOpponents.agentProfileId })
      .from(schema.agentMemoryPublicQuoteOpponents)
      .where(inArray(schema.agentMemoryPublicQuoteOpponents.opponentProfileId, [...allAgentIds]));
    const dependentAgentIds = new Set(
      quotingRows.map((r) => r.agentProfileId).filter((id) => !allAgentIds.has(id)),
    );
    for (const dependentId of dependentAgentIds) {
      recordCounts(
        await refreshAgentProfileProjection(db, store, dependentId, now, { purgeFirst: true }),
      );
    }
  }

  await refreshSeasonBundles(ctx);
  await refreshLeaderboard(ctx);
}
