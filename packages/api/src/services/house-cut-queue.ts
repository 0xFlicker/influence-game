import { storeFields } from "./payload-storage.js";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { isViewerGame, publicGameFilter } from "./game-visibility.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";

/** Called inside completion's transaction; no historical paid backfill on startup. */
export async function queueHouseCuts(db: Pick<DrizzleDB, "select" | "insert">, gameId: string) {
  const [game] = await db.select().from(schema.games).where(and(eq(schema.games.id, gameId), eq(schema.games.status, "completed")));
  if (!game || (game.gameKind !== "influence" && game.gameKind !== "werewolf") || !isViewerGame(game)) return;
  const audiences = game.gameKind === "werewolf" ? ["mystery", "omniscient"] as const : ["public"] as const;
  await db.insert(schema.houseCutJobs).values(await storeFields(audiences.map(audience => ({ gameId, audience })), {"source":"json-gzip","journal":"json-gzip","publication":"json-gzip"})).onConflictDoNothing();
  fireAndForgetAsyncJob("house_cut", gameId, { delaySeconds: 2 });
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
 * job onto the existing AWS `house_cut` async task queue.
 */
export async function backfillMissingHouseCuts(
  db: Pick<DrizzleDB, "select" | "insert">,
  options: HouseCutBackfillOptions = {},
): Promise<HouseCutBackfillResult> {
  const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20)));
  const kinds: ("influence" | "werewolf")[] = options.gameKind
    ? [options.gameKind]
    : ["influence", "werewolf"];

  const candidates = await db
    .select({
      id: schema.games.id,
      gameKind: schema.games.gameKind,
    })
    .from(schema.games)
    .where(
      and(
        inArray(schema.games.gameKind, kinds),
        eq(schema.games.status, "completed"),
        isNotNull(schema.games.endedAt),
        publicGameFilter(),
      ),
    )
    .orderBy(desc(sql`${schema.games.endedAt}::timestamptz`), asc(schema.games.id))
    .limit(limit * 3);

  if (candidates.length === 0) {
    return { gameIds: [], queued: !options.preview, skipped: 0 };
  }

  const existingJobs = await db
    .select({
      gameId: schema.houseCutJobs.gameId,
      audience: schema.houseCutJobs.audience,
      status: schema.houseCutJobs.status,
    })
    .from(schema.houseCutJobs)
    .where(inArray(schema.houseCutJobs.gameId, candidates.map((g) => g.id)));

  const coveredByGame = new Set<string>();
  for (const job of existingJobs) {
    // Skip any game that already has a job (including failed, which must go through
    // house-cut-recovery inspection rather than silent re-dispatch).
    coveredByGame.add(`${job.gameId}:${job.audience}`);
  }

  const missing: string[] = [];
  let skipped = 0;
  for (const game of candidates) {
    const primaryAudience = game.gameKind === "werewolf" ? "mystery" : "public";
    if (coveredByGame.has(`${game.id}:${primaryAudience}`)) {
      skipped += 1;
      continue;
    }
    if (missing.length >= limit) break;
    missing.push(game.id);
  }

  if (!options.preview) {
    for (const gameId of missing) {
      await queueHouseCuts(db, gameId);
    }
  }

  return {
    gameIds: missing,
    queued: !options.preview,
    skipped,
  };
}
