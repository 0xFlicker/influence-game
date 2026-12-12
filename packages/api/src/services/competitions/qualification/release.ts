import { and, eq, sql } from "drizzle-orm";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { schema, type DrizzleDB } from "../../../db";
import { readJson } from "../../payload-storage";
import { assertModelMatch, PuzzlerError, verifiedJson } from "../../puzzler/journal";
import { assertCompetitionOperator } from "../../puzzler/access";
import { loadPackageMatch } from "../../puzzler/package-runtime";
import { readPuzzlerAcceptedResultReceipt } from "../../puzzler/scene-source";
import { requireRulesCheck } from "./version-checks";

const versions = schema.competitionVersions;
const matches = schema.puzzlerMatches;
const games = schema.games;
const calls = schema.providerLogicalCalls;
const turns = schema.puzzlerTurns;
const seats = schema.puzzlerSeats;

/** A policy label alone is insufficient. A lookup cannot stand in for a final decision
 * because each lookup changes the frozen turn input hash. */
export function modelPlaytestPredicate(checkDigest: string) {
  return and(eq(matches.status, "completed"), eq(games.status, "completed"), eq(games.gameKind, "puzzler"),
    sql`${games.config}::jsonb->>'executionPolicy' = 'models'`,
    sql`${games.config}::jsonb->>'checkDigest' = ${checkDigest}`,
    sql`exists (select 1 from ${schema.puzzlerResults} where ${schema.puzzlerResults.gameId} = ${matches.gameId}
      and ${schema.puzzlerResults.sourceHead} = ${matches.head} and ${schema.puzzlerResults.commissionHash} = ${matches.commissionHash})`,
    sql`exists (select 1 from ${turns} where ${turns.gameId} = ${matches.gameId} and ${turns.status} = 'accepted')`,
    sql`not exists (select 1 from ${turns} where ${turns.gameId} = ${matches.gameId} and
      (${turns.status} <> 'accepted' or not exists (select 1 from ${calls}
        inner join ${seats} on ${seats.gameId} = ${calls.gameId} and ${seats.seatId} = ${calls.actorId}
        where ${calls.gameId} = ${matches.gameId} and ${calls.actorRole} = 'player'
        and ${calls.semanticCoordinate}->>'kind' = 'puzzler_action'
        and ${calls.semanticCoordinate}->>'packageDigest' = ${matches.versionDigest}
        and ${calls.semanticCoordinate}->>'slot' = ${turns.slot}
        and ${calls.semanticCoordinate}->>'inputHash' = ${turns.inputHash}
        and ${calls.acceptedAttemptId} is not null and ${calls.acceptedValue} is not null)))`);
}

/** Review selects a recording, never a caller-supplied receipt or a foreign installation's approval. */
export async function releasePortablePackage(db: DrizzleDB, actorId: string, versionDigest: string, gameId: string) {
  const success = { versionDigest, status: "qualified" as const };
  const [version] = await db.select().from(versions).where(eq(versions.digest, versionDigest));
  if (version?.status === "qualified" && version.qualification) {
    const saved = await readJson(version.qualification) as { kind: string; gameId: string };
    if (saved.kind === "playtest_release" && saved.gameId === gameId) return success;
    throw new PuzzlerError("This version has already been released");
  }
  const { check, reference } = await requireRulesCheck(db, versionDigest);
  const [eligible] = await db.select({ requestId: matches.requestId }).from(matches).innerJoin(games, eq(games.id, matches.gameId))
    .where(and(eq(matches.gameId, gameId), eq(matches.versionDigest, versionDigest), modelPlaytestPredicate(reference.sha256)));
  if (!eligible) throw new PuzzlerError("Select a completed model playtest of this checked version");
  const { row, input } = await loadPackageMatch(db, gameId);
  assertModelMatch(input);
  if (input.purpose !== "qualification" || input.checkDigest !== reference.sha256 || row.commissionHash !== check.report.bindings.commissionDigest ||
      canonicalDigest(input.seats.map(seat => seat.id)) !== canonicalDigest(input.initialize.roster)) {
    throw new PuzzlerError("The cast or stakes differ from the checked playtest");
  }
  const accepted = await readPuzzlerAcceptedResultReceipt(db, gameId, { versionDigest, requestId: eligible.requestId });
  const evidence = await verifiedJson({ kind: "playtest_release", status: "qualified", actorId, versionDigest, gameId, checks: reference,
    environment: check.environment, input: row.input, requestHash: row.requestHash, headHash: row.headHash, policy: "models", accepted });
  return db.transaction(async tx => {
    await assertCompetitionOperator(tx, actorId);
    const [current] = await tx.select().from(versions).where(eq(versions.digest, versionDigest)).for("update");
    if (current?.status === "qualified" && current.qualification?.sha256 === evidence.sha256) return success;
    if (current?.status !== "candidate" || current.qualification?.sha256 !== reference.sha256) {
      throw new PuzzlerError("The reviewed version or rules check changed. Refresh the library.");
    }
    await tx.update(versions).set({ status: "qualified", qualification: evidence }).where(eq(versions.digest, versionDigest));
    return success;
  });
}
