import { sha256StableJson } from "./stable-hash.js";
import { and, eq, inArray, sql } from "drizzle-orm";
import { acceptedActionSourcePointerMatches, providerAcceptedDecisionId } from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { loadPayloads } from "./payload-storage.js";
import type { AcceptedActionDecisionRef } from "./accepted-action-correlation.js";

export function captureProvenanceKey(ref: Pick<AcceptedActionDecisionRef, "gameId" | "eventSequence" | "decisionId">): string {
  return `${ref.gameId}:${ref.eventSequence}:${ref.decisionId}`;
}

/** Resolve original capture owners only through terminal accepted journal facts. */
export async function acceptedCaptureProvenance(db: Pick<DrizzleDB, "select" | "execute">, refs: readonly AcceptedActionDecisionRef[], crossEpochOnly = false) {
  const result = new Map<string, { ownerEpoch: string; attemptId: string }>();
  if (!refs.length) return result;
  const gameIds = [...new Set(refs.map(ref => ref.gameId))];
  const attempts = await db.select({
    gameId: schema.providerLogicalCalls.gameId,
    sequence: schema.providerLogicalCalls.canonicalEventSequence,
    canonicalCommittedAt: schema.providerLogicalCalls.canonicalCommittedAt,
    turnId: schema.providerLogicalCalls.gameTurnId,
    subcallSlot: schema.providerLogicalCalls.gameTurnSubcallSlot,
    committedAt: schema.providerLogicalCalls.gameTurnCommittedAt,
    actorId: schema.providerLogicalCalls.actorId,
    action: schema.providerLogicalCalls.action,
    phase: schema.providerLogicalCalls.phase,
    round: schema.providerLogicalCalls.round,
    attemptId: schema.providerCallAttempts.id,
    ownerEpoch: schema.providerCallAttempts.ownerEpoch,
  }).from(schema.providerLogicalCalls).innerJoin(schema.providerCallAttempts, and(
    eq(schema.providerCallAttempts.id, schema.providerLogicalCalls.acceptedAttemptId),
    eq(schema.providerCallAttempts.logicalCallId, schema.providerLogicalCalls.id),
    eq(schema.providerCallAttempts.gameId, schema.providerLogicalCalls.gameId),
  )).where(and(
    inArray(schema.providerLogicalCalls.gameId, gameIds),
    eq(schema.providerCallAttempts.authorityKind, "game"),
    eq(schema.providerCallAttempts.status, "terminal"),
    eq(schema.providerCallAttempts.disposition, "accepted"),
    eq(schema.providerCallAttempts.outcomeKind, "usable"),
  ));
  const byDecision = new Map(attempts.map(attempt => [`${attempt.gameId}:${providerAcceptedDecisionId(attempt.attemptId)}`, attempt]));
  // Older atomic turns could execute journaled calls without assigning planned
  // subcall slots. Locate their committing turn by its canonical event boundary;
  // the immutable receipt below must still prove the exact event and actor.
  const unboundRefs = refs.filter(ref => {
    const attempt = byDecision.get(`${ref.gameId}:${ref.decisionId}`);
    return !ref.canonicalConflict && attempt && (!crossEpochOnly || attempt.ownerEpoch !== ref.ownerEpoch)
      && attempt.sequence === null && attempt.canonicalCommittedAt === null
      && attempt.turnId === null && attempt.subcallSlot === null && attempt.committedAt === null;
  });
  const candidates = unboundRefs.length ? await db.execute<{
    game_id: string; owner_epoch: string; event_sequence: number; turn_id: string;
  }>(sql`
    WITH requested(game_id, owner_epoch, event_sequence) AS (VALUES ${sql.join(
      unboundRefs.map(ref => sql`(${ref.gameId}::text, ${ref.ownerEpoch}::text, ${ref.eventSequence}::integer)`),
      sql`, `,
    )})
    SELECT DISTINCT requested.game_id, requested.owner_epoch, requested.event_sequence, candidate.id AS turn_id
    FROM requested
    CROSS JOIN LATERAL (
      SELECT id FROM game_turns
      WHERE game_id = requested.game_id AND committed_owner_epoch = requested.owner_epoch
        AND status = 'committed' AND base_event_sequence < requested.event_sequence
      ORDER BY turn_sequence DESC LIMIT 1
    ) AS candidate
  `) : [];
  const candidateByRef = new Map(unboundRefs.flatMap(ref => {
    const turn = candidates.find(candidate => candidate.game_id === ref.gameId
      && candidate.owner_epoch === ref.ownerEpoch && candidate.event_sequence === ref.eventSequence);
    return turn ? [[captureProvenanceKey(ref), turn.turn_id] as const] : [];
  }));
  const turnIds = [...new Set(refs.flatMap(ref => {
    const attempt = byDecision.get(`${ref.gameId}:${ref.decisionId}`);
    if (crossEpochOnly && attempt?.ownerEpoch === ref.ownerEpoch) return [];
    if (attempt?.sequence == null && attempt?.turnId && attempt.committedAt) return [attempt.turnId];
    const candidate = candidateByRef.get(captureProvenanceKey(ref));
    return candidate ? [candidate] : [];
  }))];
  const turns = turnIds.length ? await loadPayloads(db.select({
    id: schema.gameTurns.id, gameId: schema.gameTurns.gameId,
    ownerEpoch: schema.gameTurns.committedOwnerEpoch, committedAt: schema.gameTurns.committedAt,
    turnSequence: schema.gameTurns.turnSequence, baseEventSequence: schema.gameTurns.baseEventSequence,
    intentHash: schema.gameTurns.intentHash, effectHash: schema.gameTurns.effectHash,
    commitResult: schema.gameTurns.commitResult,
  }).from(schema.gameTurns).where(and(inArray(schema.gameTurns.id, turnIds), inArray(schema.gameTurns.gameId, gameIds), eq(schema.gameTurns.status, "committed")))) : [];
  const turnsById = new Map(turns.map(turn => [turn.id, turn]));
  for (const ref of refs) {
    if (ref.canonicalConflict) continue;
    const attempt = byDecision.get(`${ref.gameId}:${ref.decisionId}`);
    if (!attempt || (crossEpochOnly && attempt.ownerEpoch === ref.ownerEpoch)) continue;
    let bound = attempt.sequence === ref.eventSequence;
    // Atomic durable turns bind provider calls to their commit, rather than
    // filling the older per-call canonical_event_sequence column.
    if (attempt.sequence === null && attempt.turnId && attempt.committedAt) {
      const turn = turnsById.get(attempt.turnId);
      bound = Boolean(turn && turn.gameId === ref.gameId && turn.ownerEpoch === ref.ownerEpoch
        && turn.committedAt === attempt.committedAt && turn.commitResult?.gameId === ref.gameId
        && turn.commitResult.turnId === turn.id
        && turn.commitResult.canonicalEvents.some(({ sequence, event, eventHash }) => sequence === ref.eventSequence
          && eventHash === ref.canonicalEventHash && sha256StableJson(event) === eventHash
          && event.sequence === sequence && event.gameId === ref.gameId
          && acceptedActionSourcePointerMatches(event).some(({ pointer, traceAction }) => pointer.decisionId === ref.decisionId && traceAction === ref.traceAction)));
    }
    const candidateId = candidateByRef.get(captureProvenanceKey(ref));
    if (candidateId) {
      const turn = turnsById.get(candidateId);
      const receipt = turn?.commitResult;
      bound = Boolean(turn && receipt && turn.gameId === ref.gameId && turn.ownerEpoch === ref.ownerEpoch
        && turn.baseEventSequence < ref.eventSequence && turn.committedAt === receipt.committedAt
        && receipt.gameId === ref.gameId && receipt.turnId === turn.id && receipt.turnSequence === turn.turnSequence
        && receipt.intentHash === turn.intentHash && receipt.effectHash === turn.effectHash
        && receipt.state.gameId === ref.gameId && receipt.state.ownerEpoch === ref.ownerEpoch
        && receipt.state.heads.turnSequence === turn.turnSequence && receipt.state.heads.eventSequence >= ref.eventSequence
        && receipt.canonicalEvents.some(({ sequence, event, eventHash }) => sequence === ref.eventSequence
          && eventHash === ref.canonicalEventHash && sha256StableJson(event) === eventHash
          && event.sequence === sequence && event.gameId === ref.gameId
          && event.phase === attempt.phase && event.round === attempt.round && attempt.action === ref.traceAction
          && acceptedActionSourcePointerMatches(event).some(({ pointer, traceAction }) => pointer.decisionId === ref.decisionId
            && pointer.actorId === attempt.actorId && traceAction === ref.traceAction)));
    }
    if (bound) result.set(captureProvenanceKey(ref), { ownerEpoch: attempt.ownerEpoch, attemptId: attempt.attemptId });
  }
  return result;
}
