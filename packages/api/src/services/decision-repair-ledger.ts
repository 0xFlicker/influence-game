import { randomUUID } from "crypto";
import { asc, eq, sql } from "drizzle-orm";
import {
  sanitizeRepairValue,
  type DecisionRepairRecord,
} from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";

export const MAX_GAME_DECISION_REPAIRS = 200;

export interface ProducerDecisionRepairEntry {
  id: string;
  provenance: "ledger" | "canonical_fallback_only";
  round: number;
  phase: string;
  actorId: string;
  actorName: string | null;
  action: string;
  reason: string;
  repairedFields: string[];
  originalInvalidValue: unknown;
  chosenRepair: unknown;
  model: string | null;
  seed: string | null;
  eventSequence: number | null;
  recordedAt: string | null;
}

export interface ProducerDecisionRepairLedger {
  gameId: string;
  fallbackCount: number;
  ledgerEntryCount: number;
  canonicalOnlyCount: number;
  byReason: Record<string, number>;
  byAction: Record<string, number>;
  byActor: Array<{
    actorId: string;
    actorName: string | null;
    count: number;
  }>;
  entries: ProducerDecisionRepairEntry[];
  truncated: boolean;
}

export async function recordGameDecisionRepair(
  db: Pick<DrizzleDB, "select" | "insert">,
  input: {
    gameId: string;
    ownerEpoch?: string;
    repair: DecisionRepairRecord;
  },
): Promise<{ recorded: boolean; reason?: "cap_reached" }> {
  const existing = (await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.gameDecisionRepairs)
    .where(eq(schema.gameDecisionRepairs.gameId, input.gameId)))[0];

  if ((existing?.count ?? 0) >= MAX_GAME_DECISION_REPAIRS) {
    return { recorded: false, reason: "cap_reached" };
  }

  const sanitizedChosen = sanitizeRepairValue(input.repair.chosenRepair);
  await db
    .insert(schema.gameDecisionRepairs)
    .values({
      id: randomUUID(),
      gameId: input.gameId,
      ownerEpoch: input.ownerEpoch ?? null,
      round: input.repair.round,
      phase: input.repair.phase,
      actorId: input.repair.actorId,
      actorName: input.repair.actorName ?? null,
      action: input.repair.action,
      reason: input.repair.reason,
      repairedFields: input.repair.repairedFields.slice(0, 16),
      originalInvalidValue: sanitizeRepairValue(input.repair.originalInvalidValue),
      chosenRepair: sanitizedChosen === null ? { value: null } : sanitizedChosen,
      model: input.repair.model ?? null,
      seed: input.repair.seed,
      recordedAt: input.repair.recordedAt || new Date().toISOString(),
    })
    .onConflictDoNothing({
      target: [schema.gameDecisionRepairs.gameId, schema.gameDecisionRepairs.seed],
    });

  return { recorded: true };
}

function resolveActorNameMap(
  players: ReadonlyArray<{ id: string; persona: string }>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const player of players) {
    try {
      const parsed = JSON.parse(player.persona) as { name?: unknown };
      if (typeof parsed.name === "string" && parsed.name.trim()) {
        map.set(player.id, parsed.name.trim());
      }
    } catch {
      // ignore unparseable persona JSON
    }
  }
  return map;
}

export async function readProducerDecisionRepairLedger(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
  options: { limit?: number } = {},
): Promise<ProducerDecisionRepairLedger> {
  const limit = Math.max(1, Math.min(MAX_GAME_DECISION_REPAIRS, Math.floor(options.limit ?? MAX_GAME_DECISION_REPAIRS)));

  const [gameRow, ledgerRows, playerRows] = await Promise.all([
    db
      .select({ id: schema.games.id, gameKind: schema.games.gameKind })
      .from(schema.games)
      .where(eq(schema.games.id, gameId))
      .then((rows) => rows[0]),
    db
      .select()
      .from(schema.gameDecisionRepairs)
      .where(eq(schema.gameDecisionRepairs.gameId, gameId))
      .orderBy(
        asc(schema.gameDecisionRepairs.round),
        asc(schema.gameDecisionRepairs.recordedAt),
        asc(schema.gameDecisionRepairs.id),
      ),
    db
      .select({ id: schema.gamePlayers.id, persona: schema.gamePlayers.persona })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, gameId)),
  ]);

  const actorNames = resolveActorNameMap(playerRows);
  const seedToSequence = new Map<string, number>();
  const ledgerSeeds = new Set<string>(ledgerRows.map((row) => row.seed));
  const canonicalOnly: ProducerDecisionRepairEntry[] = [];

  if (gameRow?.gameKind === "werewolf") {
    const events = await db
      .select({
        sequence: schema.werewolfEvents.sequence,
        event: schema.werewolfEvents.event,
      })
      .from(schema.werewolfEvents)
      .where(eq(schema.werewolfEvents.gameId, gameId))
      .orderBy(asc(schema.werewolfEvents.sequence));

    let currentDay = 1;
    let currentPhase = "werewolf";
    for (const row of events) {
      if (row.event.type === "werewolf.phase_started") {
        currentDay = row.event.payload.day;
        currentPhase = row.event.payload.phase;
        continue;
      }
      if (row.event.type !== "werewolf.action_accepted") continue;
      const payload = row.event.payload;
      const fallbackReason = payload.fallback;
      if (!fallbackReason) continue;
      const syntheticSeed = `${gameId}:werewolf:${row.sequence}:${payload.actorId}:${payload.action}`;
      if (ledgerSeeds.has(syntheticSeed)) {
        seedToSequence.set(syntheticSeed, row.sequence);
        continue;
      }
      canonicalOnly.push({
        id: `canonical:${row.sequence}`,
        provenance: "canonical_fallback_only",
        round: currentDay,
        phase: currentPhase,
        actorId: payload.actorId,
        actorName: actorNames.get(payload.actorId) ?? null,
        action: payload.action,
        reason: fallbackReason,
        repairedFields: [],
        originalInvalidValue: null,
        chosenRepair: sanitizeRepairValue(payload.decision),
        model: null,
        seed: syntheticSeed,
        eventSequence: row.sequence,
        recordedAt: null,
      });
    }
  } else {
    const events = await db
      .select({
        sequence: schema.gameEvents.sequence,
        envelope: schema.gameEvents.envelope,
        sourcePointers: schema.gameEvents.sourcePointers,
        createdAt: schema.gameEvents.createdAt,
      })
      .from(schema.gameEvents)
      .where(eq(schema.gameEvents.gameId, gameId))
      .orderBy(asc(schema.gameEvents.sequence));

    for (const event of events) {
      const envelopeRound = typeof event.envelope?.round === "number" ? event.envelope.round : 0;
      const envelopePhase = typeof event.envelope?.phase === "string" ? event.envelope.phase : "unknown";
      for (const pointer of event.sourcePointers ?? []) {
        const fallback = pointer.engineFallback as { source?: string; reason?: string; seed?: string } | undefined;
        if (
          fallback?.source !== "engine" ||
          typeof fallback.reason !== "string" ||
          typeof pointer.actorId !== "string" ||
          typeof pointer.action !== "string"
        ) {
          continue;
        }
        const seed = typeof fallback.seed === "string" ? fallback.seed : null;
        if (seed && ledgerSeeds.has(seed)) {
          if (!seedToSequence.has(seed)) seedToSequence.set(seed, event.sequence);
          continue;
        }
        canonicalOnly.push({
          id: `canonical:${event.sequence}:${pointer.actorId}:${pointer.action}`,
          provenance: "canonical_fallback_only",
          round: typeof pointer.round === "number" ? pointer.round : envelopeRound,
          phase: typeof pointer.phase === "string" ? pointer.phase : envelopePhase,
          actorId: pointer.actorId,
          actorName: actorNames.get(pointer.actorId) ?? null,
          action: pointer.action,
          reason: fallback.reason,
          repairedFields: [],
          originalInvalidValue: null,
          chosenRepair: null,
          model: null,
          seed,
          eventSequence: event.sequence,
          recordedAt: event.createdAt ?? null,
        });
      }
    }
  }

  const ledgerEntries: ProducerDecisionRepairEntry[] = ledgerRows.map((row) => ({
    id: row.id,
    provenance: "ledger",
    round: row.round,
    phase: row.phase,
    actorId: row.actorId,
    actorName: row.actorName ?? actorNames.get(row.actorId) ?? null,
    action: row.action,
    reason: row.reason,
    repairedFields: Array.isArray(row.repairedFields) ? row.repairedFields : [],
    originalInvalidValue: row.originalInvalidValue ?? null,
    chosenRepair: row.chosenRepair,
    model: row.model ?? null,
    seed: row.seed,
    eventSequence: seedToSequence.get(row.seed) ?? null,
    recordedAt: row.recordedAt ?? null,
  }));

  const combined = [...ledgerEntries, ...canonicalOnly].sort((a, b) => {
    if (a.round !== b.round) return a.round - b.round;
    if (a.eventSequence !== null && b.eventSequence !== null && a.eventSequence !== b.eventSequence) {
      return a.eventSequence - b.eventSequence;
    }
    return (a.recordedAt ?? "").localeCompare(b.recordedAt ?? "") || a.id.localeCompare(b.id);
  });

  const byReason: Record<string, number> = {};
  const byAction: Record<string, number> = {};
  const byActorMap = new Map<string, { actorId: string; actorName: string | null; count: number }>();

  for (const entry of combined) {
    byReason[entry.reason] = (byReason[entry.reason] ?? 0) + 1;
    byAction[entry.action] = (byAction[entry.action] ?? 0) + 1;
    const existingActor = byActorMap.get(entry.actorId);
    if (existingActor) {
      existingActor.count += 1;
      if (!existingActor.actorName && entry.actorName) existingActor.actorName = entry.actorName;
    } else {
      byActorMap.set(entry.actorId, {
        actorId: entry.actorId,
        actorName: entry.actorName,
        count: 1,
      });
    }
  }

  const truncated = combined.length > limit;
  return {
    gameId,
    fallbackCount: combined.length,
    ledgerEntryCount: ledgerEntries.length,
    canonicalOnlyCount: canonicalOnly.length,
    byReason,
    byAction,
    byActor: [...byActorMap.values()].sort((a, b) => b.count - a.count || a.actorId.localeCompare(b.actorId)),
    entries: combined.slice(0, limit),
    truncated,
  };
}
