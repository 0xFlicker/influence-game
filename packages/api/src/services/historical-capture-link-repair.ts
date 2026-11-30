import { eq, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { getPersistedGameEvents } from "./game-event-read-model.js";
import { HistoricalCaptureProofError, previewHistoricalCaptureLinks, reconcileAcceptedActionCorrelations } from "./accepted-action-correlation.js";
import { sha256StableJson } from "./stable-hash.js";

export class HistoricalCaptureLinkRepairError extends Error {}

/** Preview by default; apply only the exact reviewed plan, without changing game history. */
export async function repairHistoricalCaptureLinks(db: DrizzleDB, input: {
  gameId: string; throughSequence: number; throughHash: string; eventSequences: number[];
  apply?: boolean; expectedPlanHash?: string; reason?: string;
}) {
  if (!input.gameId || !Number.isSafeInteger(input.throughSequence) || input.throughSequence < 1
    || !/^sha256:[a-f0-9]{64}$/.test(input.throughHash) || input.eventSequences.length === 0
    || input.eventSequences.some(sequence => !Number.isSafeInteger(sequence) || sequence < 1 || sequence > input.throughSequence)
    || new Set(input.eventSequences).size !== input.eventSequences.length) {
    throw new HistoricalCaptureLinkRepairError("Explicit game, canonical prefix and distinct event sequences are required");
  }
  if (input.apply && (!input.reason?.trim() || !input.expectedPlanHash || !/^sha256:[a-f0-9]{64}$/.test(input.expectedPlanHash))) {
    throw new HistoricalCaptureLinkRepairError("Apply requires a reviewed plan hash and reason");
  }
  return db.transaction(async tx => {
    if (!input.apply) await tx.execute(sql`SET TRANSACTION READ ONLY`);
    else {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('influence.game-turn'), hashtext(${input.gameId}))`);
      const [game] = await tx.select({ id: schema.games.id }).from(schema.games).where(eq(schema.games.id, input.gameId)).for("update");
      if (!game) throw new HistoricalCaptureLinkRepairError("Game not found");
    }
    const persisted = await getPersistedGameEvents(tx, input.gameId);
    const head = persisted.events.find(event => event.sequence === input.throughSequence);
    if (persisted.status !== "complete" || !head || head.eventHash !== input.throughHash) {
      throw new HistoricalCaptureLinkRepairError("Canonical event prefix changed or failed integrity validation");
    }
    const selected = persisted.events.filter(event => input.eventSequences.includes(event.sequence));
    if (selected.length !== input.eventSequences.length) throw new HistoricalCaptureLinkRepairError("Selected event is missing");
    let links: Awaited<ReturnType<typeof previewHistoricalCaptureLinks>>;
    try {
      links = await previewHistoricalCaptureLinks(tx, selected);
    } catch (error) {
      if (!(error instanceof HistoricalCaptureProofError)) throw error;
      throw new HistoricalCaptureLinkRepairError("Selected events do not have complete, conflict-free inactive-owner capture proof");
    }
    const plan = { version: 1, gameId: input.gameId, throughSequence: input.throughSequence, throughHash: input.throughHash, links };
    const planHash = sha256StableJson(plan);
    if (!input.apply) return { plan, planHash, applied: false as const };
    if (planHash !== input.expectedPlanHash) throw new HistoricalCaptureLinkRepairError("Capture repair plan changed; review a fresh preview");
    const results = [];
    for (const ownerEpoch of [...new Set(selected.map(event => event.ownerEpoch))]) {
      const events = selected.filter(event => event.ownerEpoch === ownerEpoch).map(event => event.envelope);
      const result = await reconcileAcceptedActionCorrelations(tx as unknown as DrizzleDB, { gameId: input.gameId, ownerEpoch, events });
      if (result.missingCaptureDecisionCount || result.conflictDecisionCount) throw new HistoricalCaptureLinkRepairError("Capture proof changed during repair");
      results.push({ ownerEpoch, updatedManifestCount: result.updatedManifestCount,
        updatedCognitiveArtifactCount: result.updatedCognitiveArtifactCount, updatedPromptReuseSourceCount: result.updatedPromptReuseSourceCount });
    }
    const [operator] = await tx.execute<{ role: string }>(sql`SELECT current_user AS role`);
    return { plan, planHash, applied: true as const, reason: input.reason!.trim(), databaseRole: operator?.role, results };
  }, { isolationLevel: "repeatable read" });
}
