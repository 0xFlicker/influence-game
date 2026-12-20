import { and, eq } from "drizzle-orm";
import type { PrivateDecisionTrace, ProviderDeferredError } from "@influence/engine";
import {
  assertSoftBudgetAdmitted,
  type DurableGameKind,
  type SoftBudgetEvaluation,
} from "@influence/engine/durable-kernel";
import { schema, type DrizzleDB } from "../../db/index.js";
import {
  deferProviderGame,
  type DeferProviderGameResult,
} from "../provider-game-retry.js";
import {
  COGNITIVE_ARTIFACT_CAPTURE_VERSION,
  writeCognitiveArtifactsForTrace,
} from "../cognitive-artifact-writer.js";
import { writePrivateDecisionTrace } from "../private-trace-writer.js";
import { recordPromptReuseForTrace } from "../prompt-reuse-accounting.js";

export type DurableDeferralHandlingResult = DeferProviderGameResult | "skipped";

/**
 * Unified provider-deferral handler shared across Influence, Werewolf, and Puzzler.
 * Skips deferral if the run was already aborted or lost its lease so shutdown /
 * ownership-loss handling remains authoritative.
 */
export async function handleDurableProviderDeferral(
  db: DrizzleDB,
  input: {
    readonly gameId: string;
    readonly ownerEpoch: string | undefined;
    readonly error: ProviderDeferredError;
    readonly aborted: boolean;
    readonly leaseLost?: boolean;
  },
): Promise<DurableDeferralHandlingResult> {
  if (!input.ownerEpoch || input.aborted || input.leaseLost) {
    return "skipped";
  }
  return deferProviderGame(db, input.gameId, input.ownerEpoch, input.error);
}

/**
 * Unified pre-request soft provider budget fence backed by `game_cost_rollups`.
 * Compares actual + estimated charges against `maxProviderCostUsd` before
 * dispatching the next provider call while keeping `unpricedCallCount` separate.
 */
export async function assertDurableSoftProviderBudget(
  db: DrizzleDB,
  input: {
    readonly gameId: string;
    readonly maxProviderCostUsd: number;
    readonly pending?: {
      readonly actualCostMicrousd?: number;
      readonly estimatedCostMicrousd?: number;
      readonly missingCostEvidenceCount?: number;
    };
    readonly createError?: (evaluation: SoftBudgetEvaluation) => Error;
  },
): Promise<SoftBudgetEvaluation> {
  const [cost] = await db
    .select({
      actualCostMicrousd: schema.gameCostRollups.actualCostMicrousd,
      estimatedCostMicrousd: schema.gameCostRollups.estimatedCostMicrousd,
      unpricedCallCount: schema.gameCostRollups.unpricedCallCount,
    })
    .from(schema.gameCostRollups)
    .where(
      and(
        eq(schema.gameCostRollups.gameId, input.gameId),
        eq(schema.gameCostRollups.rollupScope, "game"),
      ),
    );

  return assertSoftBudgetAdmitted(
    {
      maxProviderCostUsd: input.maxProviderCostUsd,
      recordedActualMicrousd: (cost?.actualCostMicrousd ?? 0) + (input.pending?.actualCostMicrousd ?? 0),
      recordedEstimatedMicrousd: (cost?.estimatedCostMicrousd ?? 0) + (input.pending?.estimatedCostMicrousd ?? 0),
      missingCostEvidenceCount: (cost?.unpricedCallCount ?? 0) + (input.pending?.missingCostEvidenceCount ?? 0),
    },
    input.createError,
  );
}

/**
 * Shared private decision trace, cognitive artifact, and prompt-reuse sink
 * across durable House game kinds (Influence & Werewolf).
 */
export function createDurablePrivateTraceSink(
  db: DrizzleDB,
  options: {
    readonly gameId: string;
    readonly ownerEpoch: string;
    readonly gameKind: DurableGameKind;
    readonly cognitiveArtifactCaptureVersion?: number;
    readonly logPrefix?: string;
    readonly includeEventSequenceInCognitiveWrite?: boolean;
  },
): (trace: PrivateDecisionTrace) => Promise<void> {
  const prefix = options.logPrefix ?? `[${options.gameKind}]`;
  const captureVersion =
    options.cognitiveArtifactCaptureVersion ?? COGNITIVE_ARTIFACT_CAPTURE_VERSION;

  return async (trace: PrivateDecisionTrace) => {
    const enrichedTrace: PrivateDecisionTrace = {
      ...trace,
      gameId: options.gameId,
      ownerEpoch: options.ownerEpoch,
    };
    const eventSequence = trace.boundary?.finalEventSequence;

    try {
      const cognitiveResult = await writeCognitiveArtifactsForTrace(db, {
        gameId: options.gameId,
        trace: enrichedTrace,
        captureVersion,
        ...(options.includeEventSequenceInCognitiveWrite ? { eventSequence } : {}),
      });
      if (!cognitiveResult.ok) {
        console.warn(
          `${prefix} Cognitive artifact capture degraded for ${options.gameId}: ${cognitiveResult.error}`,
        );
      } else if (cognitiveResult.degradedArtifactIds.length > 0) {
        console.warn(
          `${prefix} Cognitive artifact capture degraded for ${options.gameId}: ${cognitiveResult.degradedArtifactIds.length} oversized artifact(s)`,
        );
      }
    } catch (error) {
      console.warn(`${prefix} Cognitive artifact capture failed for ${options.gameId}:`, error);
    }

    try {
      const traceResult = await writePrivateDecisionTrace(db, {
        gameId: options.gameId,
        ownerEpoch: options.ownerEpoch,
        trace: enrichedTrace,
        ...(options.includeEventSequenceInCognitiveWrite ? { eventSequence } : {}),
      });
      if (!traceResult.ok) {
        console.warn(
          `${prefix} Private trace degraded for ${options.gameId}: ${traceResult.error}`,
        );
      }
    } catch (error) {
      console.warn(`${prefix} Private trace sink failed for ${options.gameId}:`, error);
    }

    try {
      await recordPromptReuseForTrace(db, {
        gameId: options.gameId,
        ownerEpoch: options.ownerEpoch,
        trace: enrichedTrace,
        eventSequence,
      });
    } catch (error) {
      console.warn(`${prefix} Prompt reuse capture failed for ${options.gameId}:`, error);
    }
  };
}
