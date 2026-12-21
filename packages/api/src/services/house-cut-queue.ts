import { storeFields } from "./payload-storage.js";
import { and, eq, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { isViewerGame } from "./game-visibility.js";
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
  db: Pick<DrizzleDB, "select" | "insert" | "execute">,
  options: HouseCutBackfillOptions = {},
): Promise<HouseCutBackfillResult> {
  const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20)));
  const kinds: ("influence" | "werewolf")[] = options.gameKind
    ? [options.gameKind]
    : ["influence", "werewolf"];
  const kindList = sql.join(kinds.map((k) => sql`${k}`), sql`, `);

  // Single CTE query under one MVCC snapshot: computes covered count and returns
  // at most `limit` ordered missing candidate IDs without materializing full history.
  const cteResult = await db.execute<{
    candidate_ids: string[] | null;
    covered_count: number;
  }>(sql`
    WITH eligible AS (
      SELECT
        g.id,
        g.ended_at,
        EXISTS (
          SELECT 1
          FROM ${schema.houseCutJobs} hcj
          WHERE hcj.game_id = g.id
            AND hcj.audience = CASE
              WHEN g.game_kind = 'werewolf' THEN 'mystery'
              ELSE 'public'
            END
        ) AS covered
      FROM ${schema.games} g
      WHERE g.game_kind IN (${kindList})
        AND g.status = 'completed'
        AND g.ended_at IS NOT NULL
        AND g.hidden_at IS NULL
        AND public.public_game_is_public(g.config)
    ),
    missing AS (
      SELECT id, ended_at
      FROM eligible
      WHERE NOT covered
      ORDER BY ended_at::timestamptz DESC, id ASC
      LIMIT ${limit}
    )
    SELECT
      COALESCE(
        (SELECT array_agg(id ORDER BY ended_at::timestamptz DESC, id ASC) FROM missing),
        ARRAY[]::text[]
      ) AS candidate_ids,
      (SELECT count(*)::int FROM eligible WHERE covered) AS covered_count
  `);

  const summaryRow = cteResult[0];
  const candidateIds = Array.isArray(summaryRow?.candidate_ids) ? summaryRow.candidate_ids : [];
  let skipped = Number(summaryRow?.covered_count ?? 0);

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
