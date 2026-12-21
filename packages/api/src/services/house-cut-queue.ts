import { storeFields } from "./payload-storage.js";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { isViewerGame, publicGameFilter } from "./game-visibility.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";

/** Called inside completion's transaction; no historical paid backfill on startup. Returns true only if this caller inserted new job rows. */
export async function queueHouseCuts(db: Pick<DrizzleDB, "select" | "insert">, gameId: string): Promise<boolean> {
  const [game] = await db.select().from(schema.games).where(and(eq(schema.games.id, gameId), eq(schema.games.status, "completed")));
  if (!game || (game.gameKind !== "influence" && game.gameKind !== "werewolf") || !isViewerGame(game)) return false;
  const audiences = game.gameKind === "werewolf" ? ["mystery", "omniscient"] as const : ["public"] as const;
  const inserted = await db
    .insert(schema.houseCutJobs)
    .values(
      await storeFields(
        audiences.map((audience) => ({ gameId, audience })),
        { source: "json-gzip", journal: "json-gzip", publication: "json-gzip" },
      ),
    )
    .onConflictDoNothing()
    .returning({ id: schema.houseCutJobs.id });
  if (inserted.length === 0) return false;
  fireAndForgetAsyncJob("house_cut", gameId, { delaySeconds: 2 });
  return true;
}

export interface HouseCutBackfillOptions {
  limit?: number;
  gameKind?: "influence" | "werewolf";
  preview?: boolean;
}

export interface HouseCutBackfillResult {
  gameIds: string[];
  queued: boolean;
  skipped: number;
}

/**
 * Enqueues completed public Influence and/or Werewolf games lacking a House Cuts
 * job onto the existing AWS `house_cut` async task queue. Excludes any game that
 * already has a primary-audience job (including failed, which must go through
 * house-cut-recovery inspection) directly in SQL before ordering and limiting.
 */
export async function backfillMissingHouseCuts(
  db: Pick<DrizzleDB, "select" | "insert">,
  options: HouseCutBackfillOptions = {},
): Promise<HouseCutBackfillResult> {
  const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20)));
  const kinds: ("influence" | "werewolf")[] = options.gameKind
    ? [options.gameKind]
    : ["influence", "werewolf"];

  const primaryAudienceMissing = sql`NOT EXISTS (
    SELECT 1
    FROM ${schema.houseCutJobs} hcj
    WHERE hcj.game_id = ${schema.games.id}
      AND hcj.audience = CASE
        WHEN ${schema.games.gameKind} = 'werewolf' THEN 'mystery'
        ELSE 'public'
      END
  )`;

  const [missingRows, coveredRows] = await Promise.all([
    db
      .select({ id: schema.games.id })
      .from(schema.games)
      .where(
        and(
          inArray(schema.games.gameKind, kinds),
          eq(schema.games.status, "completed"),
          isNotNull(schema.games.endedAt),
          publicGameFilter(),
          primaryAudienceMissing,
        ),
      )
      .orderBy(desc(sql`${schema.games.endedAt}::timestamptz`), asc(schema.games.id))
      .limit(limit),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.games)
      .where(
        and(
          inArray(schema.games.gameKind, kinds),
          eq(schema.games.status, "completed"),
          isNotNull(schema.games.endedAt),
          publicGameFilter(),
          sql`NOT (${primaryAudienceMissing})`,
        ),
      ),
  ]);

  const candidateIds = missingRows.map((row) => row.id);
  let skipped = Number(coveredRows[0]?.count ?? 0);

  if (options.preview) {
    return {
      gameIds: candidateIds,
      queued: false,
      skipped,
    };
  }

  const queuedIds: string[] = [];
  for (const gameId of candidateIds) {
    const inserted = await queueHouseCuts(db, gameId);
    if (inserted) {
      queuedIds.push(gameId);
    } else {
      skipped += 1;
    }
  }

  return {
    gameIds: queuedIds,
    queued: true,
    skipped,
  };
}
