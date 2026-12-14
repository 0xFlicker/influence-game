import { asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../../db";
import { firstSuccessfulPlaytest } from "../competitions/qualification/release";
import { currentRulesCheck } from "../competitions/qualification/version-checks";
const matches = schema.puzzlerMatches;
export async function listPresentationRecordings(db: DrizzleDB, versionDigest: string) {
  const games = schema.games;
  const [version] = await db.select().from(schema.competitionVersions).where(eq(schema.competitionVersions.digest, versionDigest));
  const check = version && await currentRulesCheck(version);
  const first = check && version.qualification
    ? await firstSuccessfulPlaytest(db, versionDigest, version.qualification.sha256, check.report.bindings.commissionDigest)
    : undefined;
  const canRelease = first ? eq(matches.gameId, first.gameId) : sql<boolean>`false`;
  const rows = await db.select({
    gameId: matches.gameId,
    name: games.slug,
    createdAt: games.createdAt,
    status: matches.status,
    head: matches.head,
    failure: matches.failure,
    canRelease,
  })
    .from(matches).innerJoin(games, eq(games.id, matches.gameId)).where(eq(matches.versionDigest, versionDigest)).orderBy(desc(games.createdAt), asc(games.id));
  const gameIds = rows.map(row => row.gameId);
  const counts = gameIds.length
    ? new Map((await db.select({ gameId: schema.puzzlerFailures.gameId, total: count() })
      .from(schema.puzzlerFailures)
      .where(inArray(schema.puzzlerFailures.gameId, gameIds))
      .groupBy(schema.puzzlerFailures.gameId)).map(row => [row.gameId, Number(row.total)]))
    : new Map<string, number>();
  return { matches: rows.map(row => ({ ...row, failureCount: counts.get(row.gameId) ?? 0 })) };
}
