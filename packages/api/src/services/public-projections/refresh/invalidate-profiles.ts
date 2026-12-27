import { eq, inArray } from "drizzle-orm";
import { schema } from "../../../db/index.js";
import { isValidPublicAgentId } from "../../public-agent-profile.js";
import { purgeCompletedGameIdentityViewsForAgents } from "../games/purge.js";
import { PROJECTION_KEYS } from "../keys.js";
import { normalizePublicPlayerUuid } from "../profiles/identity.js";
import { tryReadPublicSeasonsIndexFromStore } from "../seasons/index-snapshot.js";
import { isValidProjectionSlug } from "../store/contract.js";
import type { InvalidationContext, TransitionOf } from "./context.js";

export async function invalidateAgent(
  { db, store, keys, addAgentKeys, addPlayerPublicId }: InvalidationContext,
  transition: TransitionOf<"agent_profile_updated" | "agent_visibility_changed">,
): Promise<void> {
  addAgentKeys(transition.agentId);
  try {
    await purgeCompletedGameIdentityViewsForAgents(db, store, [transition.agentId], {
      bestEffort: true,
    });
  } catch {
    // Best-effort lookup; static keys are still deleted below.
  }
  try {
    const quotingRows = await db
      .select({ agentProfileId: schema.agentMemoryPublicQuoteOpponents.agentProfileId })
      .from(schema.agentMemoryPublicQuoteOpponents)
      .where(eq(schema.agentMemoryPublicQuoteOpponents.opponentProfileId, transition.agentId));
    for (const row of quotingRows) {
      if (row.agentProfileId !== transition.agentId && isValidPublicAgentId(row.agentProfileId)) {
        keys.add(PROJECTION_KEYS.agentProfileById(row.agentProfileId));
      }
    }
  } catch {
    // Best-effort lookup; static keys are still deleted below.
  }
  if (transition.kind === "agent_visibility_changed") {
    addPlayerPublicId(transition.ownerPublicId);
    try {
      let ownerUserId = transition.ownerUserId ?? null;
      if (!ownerUserId && isValidPublicAgentId(transition.agentId)) {
        const [agent] = await db
          .select({ userId: schema.agentProfiles.userId })
          .from(schema.agentProfiles)
          .where(eq(schema.agentProfiles.id, transition.agentId))
          .limit(1);
        ownerUserId = agent?.userId ?? null;
      }
      if (ownerUserId) {
        const [owner] = await db
          .select({ publicId: schema.users.publicId })
          .from(schema.users)
          .where(eq(schema.users.id, ownerUserId))
          .limit(1);
        addPlayerPublicId(owner?.publicId);
      }
    } catch {
      // Best-effort lookup; agent keys are still deleted below.
    }
  }
}

export async function invalidatePlayer(
  { db, store, keys, addAgentKeys, addPlayerPublicId, addPlayerHandle }: InvalidationContext,
  transition: TransitionOf<"player_profile_updated" | "player_visibility_changed">,
): Promise<void> {
  addPlayerPublicId(transition.userPublicId);
  addPlayerHandle(transition.previousHandle);
  keys.add(PROJECTION_KEYS.leaderboardGlobal);
  if (transition.kind === "player_visibility_changed") {
    keys.add(PROJECTION_KEYS.seasonsIndex);
    keys.add(PROJECTION_KEYS.seasonsDefaultBundle);
    for (const agentId of transition.agentIds ?? []) addAgentKeys(agentId);
    // Collect affected season slugs from both PostgreSQL and the currently
    // cached seasons/index.json (before deleting it under lock) so repeated
    // database enumeration failures cannot leave non-default by-slug bundles
    // behind.
    try {
      const cachedIndex = await tryReadPublicSeasonsIndexFromStore({ store });
      for (const season of cachedIndex?.seasons ?? []) {
        if (isValidProjectionSlug(season.slug)) {
          keys.add(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
          keys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
        }
      }
    } catch {
      // Best-effort S3 index inspection; database enumeration and static deletions still run.
    }
    try {
      const seasons = await db.select({ slug: schema.seasons.slug }).from(schema.seasons);
      for (const season of seasons) {
        if (isValidProjectionSlug(season.slug)) {
          keys.add(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
          keys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
        }
      }
    } catch {
      // Best-effort lookup; cached-index slugs and static index/default keys are still deleted under lock below.
    }
  }
  try {
    const knownPublicId = normalizePublicPlayerUuid(transition.userPublicId);
    const user = transition.userId || knownPublicId
      ? (
          await db
            .select({
              id: schema.users.id,
              publicId: schema.users.publicId,
              handle: schema.users.handle,
            })
            .from(schema.users)
            .where(
              transition.userId
                ? eq(schema.users.id, transition.userId)
                : eq(schema.users.publicId, knownPublicId!),
            )
            .limit(1)
        )[0]
      : undefined;
    addPlayerPublicId(user?.publicId);
    if (transition.kind === "player_visibility_changed") {
      addPlayerHandle(user?.handle);
    }
    const affectedAgentIds = new Set<string>(
      transition.kind === "player_visibility_changed" ? (transition.agentIds ?? []) : [],
    );
    if (user?.id) {
      const ownedAgents = await db
        .select({ id: schema.agentProfiles.id })
        .from(schema.agentProfiles)
        .where(eq(schema.agentProfiles.userId, user.id));
      for (const agent of ownedAgents) {
        addAgentKeys(agent.id);
        affectedAgentIds.add(agent.id);
      }
    }
    if (affectedAgentIds.size > 0) {
      await purgeCompletedGameIdentityViewsForAgents(db, store, [...affectedAgentIds], {
        bestEffort: true,
        excludeCardPortraits: transition.kind === "player_profile_updated",
      });
      try {
        const quotingRows = await db
          .select({ agentProfileId: schema.agentMemoryPublicQuoteOpponents.agentProfileId })
          .from(schema.agentMemoryPublicQuoteOpponents)
          .where(inArray(schema.agentMemoryPublicQuoteOpponents.opponentProfileId, [...affectedAgentIds]));
        for (const row of quotingRows) {
          if (!affectedAgentIds.has(row.agentProfileId) && isValidPublicAgentId(row.agentProfileId)) {
            keys.add(PROJECTION_KEYS.agentProfileById(row.agentProfileId));
          }
        }
      } catch {
        // Best-effort lookup; static keys are still deleted below.
      }
    }
  } catch {
    // Best-effort lookup; statically known keys are still deleted below.
  }
}
