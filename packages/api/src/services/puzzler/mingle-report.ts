import { and, asc, eq, sql } from "drizzle-orm";
import type { MingleDecision, MingleState } from "@influence/engine/competitions/communication";
import { schema, type DrizzleDB } from "../../db";
import { estimateAttemptCostForBudget } from "../provider-cost-accounting";
import { readPackageEvent } from "./package-runtime";

/** Keep attempts separate. A correction, fallback or structured lookup can have
 * different billing and cache evidence from the final answer in the same slot. */
async function modelAttempts(db: DrizzleDB, gameId: string) {
  const { providerLogicalCalls: calls, providerCallAttempts: attempts } = schema;
  const rows = await db.select({
    slot: sql<string>`${calls.semanticCoordinate}->>'slot'`,
    modelName: attempts.modelName, providerProfileId: attempts.providerProfileId, catalogId: attempts.catalogId,
    rateCard: attempts.rateCard, accounting: attempts.accounting, latencyMs: attempts.latencyMs,
    disposition: attempts.disposition, status: attempts.status,
  }).from(attempts).innerJoin(calls, eq(calls.id, attempts.logicalCallId))
    .where(and(eq(attempts.gameId, gameId), sql`${calls.semanticCoordinate}->>'kind' = 'puzzler_action'`))
    .orderBy(asc(attempts.createdAt), asc(attempts.attemptOrdinal));
  return Map.groupBy(rows.map(row => {
    const { slot, accounting, latencyMs, disposition, status } = row;
    const { promptTokens, cachedTokens, cacheWriteTokens, completionTokens, reasoningTokens } = accounting?.usage ?? {};
    const remainder = promptTokens !== undefined && cachedTokens !== undefined && cacheWriteTokens !== undefined
      ? promptTokens - cachedTokens - cacheWriteTokens : null;
    const price = estimateAttemptCostForBudget(row);
    const actual = accounting?.actualCostMicrousd !== undefined;
    const estimated = !actual && accounting && !price.missingCostEvidenceCount;
    return {
      slot, model: row.catalogId ?? row.modelName, status, disposition, latencyMs,
      promptTokens: promptTokens ?? null, cachedTokens: cachedTokens ?? null, cacheWriteTokens: cacheWriteTokens ?? null,
      uncachedTokens: !accounting?.partialUsage && remainder !== null && remainder >= 0 ? remainder : null,
      completionTokens: completionTokens ?? null, reasoningTokens: reasoningTokens ?? null,
      partialUsage: accounting?.partialUsage ?? false,
      costMicrousd: actual ? price.actualCostMicrousd : estimated ? price.estimatedCostMicrousd : null,
      costSource: actual ? "reported" : estimated ? "estimated" : "unknown",
    };
  }), item => item.slot);
}

interface Decision {
  kind: MingleDecision["kind"];
  actorId: string;
  action: number;
  slot: string;
  channelId?: string;
  recipient?: string | null;
  opened?: "breakaway" | "whisper" | "group";
}

function summarize(state: MingleState, decisions: Decision[], attempts: Awaited<ReturnType<typeof modelAttempts>>) {
  const ordinary = decisions.filter(d => d.kind !== "vote" && d.kind !== "reply");
  const speakers = new Map<string, Set<string>>();
  const replies = [];
  for (const line of ordinary) {
    if (line.kind !== "speech" || !line.channelId) continue;
    const cast = speakers.get(line.channelId) ?? new Set<string>();
    cast.add(line.actorId);
    speakers.set(line.channelId, cast);
    if (!line.recipient) continue;
    const next = ordinary.find(d => d.action > line.action && d.actorId === line.recipient);
    replies.push({
      action: line.action, interveningActions: next ? next.action - line.action - 1 : null,
      spokeInSameRoom: next ? next.kind === "speech" && next.channelId === line.channelId : null,
    });
  }
  return {
    phaseId: state.phase.phaseId, start: state.policy.start, endReason: state.endReason,
    actions: state.actions, remainingActions: state.policy.maxActions - state.actions,
    speechBytes: state.bytes, remainingBytes: state.policy.totalBytes - state.bytes,
    openings: state.phase.eligible.map(playerId => {
      const first = ordinary.find(d => d.actorId === playerId);
      return { playerId, interveningActions: first ? first.action - 1 : null };
    }),
    replies,
    passes: ordinary.filter(d => d.kind === "pass").length,
    breakawayAttempts: ordinary.filter(d => d.kind === "breakaway").length,
    whisperAttempts: ordinary.filter(d => d.kind === "whisper").length,
    invitationsAccepted: decisions.flatMap(d => d.opened ? [{
      kind: d.opened, action: d.action, distinctSpeakersAfterAcceptance: new Set(ordinary
        .filter(line => line.action > d.action && line.kind === "speech" && line.channelId === d.channelId)
        .map(line => line.actorId)).size,
    }] : []),
    roomsWithExchanges: [...speakers.values()].filter(cast => cast.size > 1).length,
    decisions: decisions.map(({ kind, action, slot }) => ({ kind, action, attempts: attempts.get(slot) ?? [] })),
  };
}

/** Opt-in operator projection. Do not read private event bodies on routine
 * diagnostics polls or include ballots, dialogue, tool content or reasoning. */
export async function readMingleReport(db: DrizzleDB, gameId: string) {
  const events = schema.puzzlerEvents;
  const records = await db.select().from(events).where(and(eq(events.gameId, gameId), eq(events.kind, "communication")))
    .orderBy(asc(events.sequence));
  const attempts = await modelAttempts(db, gameId);
  const phases = [];
  let state: MingleState | undefined;
  let decisions: Decision[] = [];
  for (const record of records) {
    const { body, checkpoint } = await readPackageEvent(record);
    if (body.kind !== "communication") continue;
    if (body.operation === "phase") {
      if (state) phases.push(summarize(state, decisions, attempts));
      state = body.phase.kind === "mingle" ? checkpoint.director.mingle : undefined;
      decisions = [];
    }
    if (body.operation !== "mingle") continue;
    const next = checkpoint.director.mingle;
    if (!state || !next || state.phase.phaseId !== next.phase.phaseId) throw new Error("Missing Mingle opening");
    const { decision, actorId, submissionId: slot } = body.input;
    const item: Decision = { actorId, kind: decision.kind, action: next.actions, slot };
    if (decision.kind === "speech") {
      item.channelId = checkpoint.director.contributions.at(-1)!.channelId!;
      item.recipient = decision.addressedPlayerId ?? decision.whisperTo;
    }
    if (decision.kind === "reply" && decision.accept && state.pending && !("voters" in state.pending)) {
      item.opened = state.pending.kind;
      item.channelId = body.movement?.groupId ?? next.whispers.at(-1)!.id;
    }
    decisions.push(item);
    state = next;
  }
  if (state) phases.push(summarize(state, decisions, attempts));
  return { gameId, phases };
}
