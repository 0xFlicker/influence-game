import { sql, eq, and } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../../db/index.js";
import { ordinaryGameFilter } from "../../game-visibility.js";
import type { ReadProjectionOptions } from "../contracts.js";
import { PROJECTION_KEYS } from "../keys.js";
import { withSnapshotProjectionLock } from "../locks.js";
import { activePublicProjectionStore } from "../store/active.js";
import { isValidProjectionSlug } from "../store/contract.js";
import { tryStorePutJson } from "../store/json.js";
import { tryReadPublicSeasonsIndexFromStore } from "./index-snapshot.js";

export interface SeasonReceiptTotalsSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  seasonId: string;
  seasonSlug: string;
  totalsByAgent: Record<string, number>;
}

function isSeasonReceiptTotalsSnapshot(value: unknown): value is SeasonReceiptTotalsSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (
    r.schemaVersion !== 1
    || typeof r.generatedAt !== "string"
    || typeof r.seasonId !== "string"
    || typeof r.seasonSlug !== "string"
    || !r.totalsByAgent
    || typeof r.totalsByAgent !== "object"
    || Array.isArray(r.totalsByAgent)
  ) {
    return false;
  }
  for (const val of Object.values(r.totalsByAgent as Record<string, unknown>)) {
    if (typeof val !== "number" || !Number.isFinite(val)) return false;
  }
  return true;
}

/**
 * Computes full-scope eligible season receipt totals per agent (matching
 * `getPublicGameCompetitionReceipts`, without the discovery-only visibility
 * filter so hiding another rated game never reduces canonical season points).
 */
export async function buildSeasonReceiptTotalsSnapshot(
  db: Pick<DrizzleDB, "select">,
  seasonId: string,
  seasonSlug: string,
  now = new Date(),
): Promise<SeasonReceiptTotalsSnapshot> {
  const rows = await db
    .select({
      agentProfileId: schema.competitionReceipts.agentProfileId,
      totalPoints: sql<number>`coalesce(sum(${schema.competitionReceipts.totalPoints}), 0)::int`,
    })
    .from(schema.competitionReceipts)
    .innerJoin(schema.games, eq(schema.competitionReceipts.gameId, schema.games.id))
    .where(
      and(
        ordinaryGameFilter(),
        eq(schema.competitionReceipts.seasonId, seasonId),
        eq(schema.competitionReceipts.eligibilityStatus, "eligible"),
      ),
    )
    .groupBy(schema.competitionReceipts.agentProfileId);
  const totalsByAgent: Record<string, number> = {};
  for (const row of rows) {
    totalsByAgent[row.agentProfileId] = row.totalPoints;
  }
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    seasonId,
    seasonSlug,
    totalsByAgent,
  };
}

export async function tryReadSeasonReceiptTotalsFromStore(
  seasonSlug: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<SeasonReceiptTotalsSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled" || !isValidProjectionSlug(seasonSlug)) return null;
  // Validate the freshness index BEFORE fetching receipt totals so a concurrent
  // index republication can never validate receipt bytes read prior to purge.
  const seasonsIndex = await tryReadPublicSeasonsIndexFromStore({ store });
  if (!seasonsIndex || !seasonsIndex.seasons.some((season) => season.slug === seasonSlug)) {
    return null;
  }
  const cached = await store.get(PROJECTION_KEYS.seasonReceiptTotalsBySlug(seasonSlug));
  if (!cached) return null;
  try {
    const parsed: unknown = JSON.parse(cached.body);
    return isSeasonReceiptTotalsSnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function refreshSeasonReceiptTotalsProjection(
  db: DrizzleDB,
  seasonId: string,
  seasonSlug: string,
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
): Promise<void> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled" || !isValidProjectionSlug(seasonSlug)) return;
  const now = options.now?.() ?? new Date();
  await withSnapshotProjectionLock(db, "season-bundle", async (tx) => {
    const totals = await buildSeasonReceiptTotalsSnapshot(
      tx as unknown as DrizzleDB,
      seasonId,
      seasonSlug,
      now,
    );
    await tryStorePutJson(store, PROJECTION_KEYS.seasonReceiptTotalsBySlug(seasonSlug), totals);
  });
}
