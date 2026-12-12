import { and, asc, desc, eq, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../../db";
import { modelPlaytestPredicate } from "../competitions/qualification/release";
import { currentRulesCheck } from "../competitions/qualification/version-checks";
const matches = schema.puzzlerMatches;
export async function listPresentationRecordings(db: DrizzleDB, versionDigest: string) {
  const games = schema.games;
  const [version] = await db.select().from(schema.competitionVersions).where(eq(schema.competitionVersions.digest, versionDigest));
  const check = version && await currentRulesCheck(version);
  const canRelease = check && version.qualification
    ? sql<boolean>`coalesce((${and(modelPlaytestPredicate(version.qualification.sha256), eq(matches.commissionHash, check.report.bindings.commissionDigest))}), false)`
    : sql<boolean>`false`;
  return { matches: await db.select({ gameId: matches.gameId, name: games.slug, createdAt: games.createdAt, status: matches.status, failure: matches.failure, canRelease })
    .from(matches).innerJoin(games, eq(games.id, matches.gameId)).where(eq(matches.versionDigest, versionDigest)).orderBy(desc(games.createdAt), asc(games.id)) };
}
