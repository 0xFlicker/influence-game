import { eq, inArray } from "drizzle-orm";
import { schema } from "../../../db/index.js";
import { PROJECTION_KEYS } from "../keys.js";
import { resolveChampionshipAwardProfileParticipants } from "../profiles/participants.js";
import { isValidProjectionSlug } from "../store/contract.js";
import type { InvalidationContext, TransitionOf } from "./context.js";

export async function invalidateSeason(
  { db, keys }: InvalidationContext,
  transition: TransitionOf<"season_changed">,
): Promise<void> {
  keys.add(PROJECTION_KEYS.seasonsIndex);
  keys.add(PROJECTION_KEYS.seasonsDefaultBundle);
  if (transition.seasonSlug && isValidProjectionSlug(transition.seasonSlug)) {
    keys.add(PROJECTION_KEYS.seasonBundleBySlug(transition.seasonSlug));
    keys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(transition.seasonSlug));
  }
  if (transition.seasonId) {
    try {
      const [season] = await db
        .select({ slug: schema.seasons.slug })
        .from(schema.seasons)
        .where(eq(schema.seasons.id, transition.seasonId))
        .limit(1);
      if (season?.slug && isValidProjectionSlug(season.slug)) {
        keys.add(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
        keys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
      }
    } catch {
      // Best-effort lookup; still delete seasonsIndex & seasonsDefaultBundle below.
    }
  }
}

export async function invalidateChampionship(
  { db, keys, addPlayerPublicId }: InvalidationContext,
  transition: TransitionOf<"championship_changed">,
): Promise<void> {
  keys.add(PROJECTION_KEYS.seasonsIndex);
  keys.add(PROJECTION_KEYS.seasonsDefaultBundle);
  const invalidateAllSeasonBundles = async () => {
    const seasons = await db.select({ slug: schema.seasons.slug }).from(schema.seasons);
    for (const season of seasons) {
      if (isValidProjectionSlug(season.slug)) {
        keys.add(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
        keys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
      }
    }
  };
  if (transition.eventId) {
    try {
      const [event] = await db
        .select({
          slug: schema.championshipEvents.slug,
          sourceSeasonId: schema.championshipEvents.sourceSeasonId,
        })
        .from(schema.championshipEvents)
        .where(eq(schema.championshipEvents.id, transition.eventId))
        .limit(1);
      if (event?.slug && isValidProjectionSlug(event.slug)) {
        keys.add(PROJECTION_KEYS.championshipBySlug(event.slug));
      }
      if (event?.sourceSeasonId) {
        const [sourceSeason] = await db
          .select({ slug: schema.seasons.slug })
          .from(schema.seasons)
          .where(eq(schema.seasons.id, event.sourceSeasonId))
          .limit(1);
        if (sourceSeason?.slug && isValidProjectionSlug(sourceSeason.slug)) {
          keys.add(PROJECTION_KEYS.seasonBundleBySlug(sourceSeason.slug));
          keys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(sourceSeason.slug));
        }
      } else {
        await invalidateAllSeasonBundles();
      }
      const participants = await resolveChampionshipAwardProfileParticipants(db, transition.eventId);
      for (const agentId of participants.agentIds) {
        keys.add(PROJECTION_KEYS.agentProfileById(agentId));
      }
      if (participants.userIds.length > 0) {
        const users = await db
          .select({ publicId: schema.users.publicId })
          .from(schema.users)
          .where(inArray(schema.users.id, participants.userIds));
        for (const user of users) addPlayerPublicId(user.publicId);
      }
    } catch {
      // Best-effort lookup; still delete all statically known keys below.
    }
  } else {
    try {
      await invalidateAllSeasonBundles();
    } catch {
      // Best-effort lookup; still delete seasonsIndex & seasonsDefaultBundle below.
    }
  }
}
