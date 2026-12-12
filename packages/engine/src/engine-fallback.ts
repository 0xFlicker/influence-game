import type {
  EngineFallbackProvenance,
  EngineFallbackReason,
  IAgent,
  PhaseContext,
  StrategicDecisionMetadata,
} from "./game-runner.types";
import type { Phase, UUID } from "./types";

const MAX_REPAIR_VALUE_CHARS = 256;

export interface DecisionRepairRecord {
  actorId: UUID;
  actorName?: string;
  action: string;
  round: number;
  phase: Phase;
  reason: string;
  repairedFields: string[];
  originalInvalidValue: unknown;
  chosenRepair: unknown;
  model?: string;
  seed: string;
  recordedAt: string;
}

export type DecisionRepairSink = (record: DecisionRepairRecord) => Promise<void> | void;

export interface DecisionRepairContext {
  gameState: {
    gameId: string;
    round: number;
    getPlayerName(playerId: UUID): string;
  };
  agents: Map<UUID, IAgent>;
  onDecisionRepair?: DecisionRepairSink;
}

function fallbackSeed(
  context: Pick<PhaseContext, "gameId" | "round" | "phase">,
  actorId: string,
  action: string,
): string {
  return `${context.gameId}:${context.round}:${context.phase}:${actorId}:${action}`;
}

function stableHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function sanitizeRepairValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    return value.length <= MAX_REPAIR_VALUE_CHARS
      ? value
      : `${value.slice(0, MAX_REPAIR_VALUE_CHARS - 3)}...`;
  }
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return null;
    if (serialized.length <= MAX_REPAIR_VALUE_CHARS) {
      return JSON.parse(serialized) as unknown;
    }
    return `${serialized.slice(0, MAX_REPAIR_VALUE_CHARS - 3)}...`;
  } catch {
    return "[unserializable]";
  }
}

export function engineFallbackMetadata(
  context: Pick<PhaseContext, "gameId" | "round" | "phase">,
  actorId: string,
  action: string,
  reason: EngineFallbackReason,
): StrategicDecisionMetadata & { engineFallback: EngineFallbackProvenance } {
  return {
    strategyGameplayAccepted: false,
    engineFallback: {
      source: "engine",
      reason,
      seed: fallbackSeed(context, actorId, action),
    },
  };
}

export function deterministicEngineFallback<T>(
  legalValues: readonly T[],
  context: Pick<PhaseContext, "gameId" | "round" | "phase">,
  actorId: string,
  action: string,
): T {
  if (legalValues.length === 0) {
    throw new Error(`No legal values available for engine fallback ${action}`);
  }
  const index = stableHash(fallbackSeed(context, actorId, action)) % legalValues.length;
  return legalValues[index]!;
}

export async function recordDecisionRepair(
  ctx: DecisionRepairContext,
  input: {
    actorId: UUID;
    action: string;
    round?: number;
    phase: Phase;
    reason: string;
    repairedFields: readonly string[];
    originalInvalidValue?: unknown;
    chosenRepair: unknown;
    model?: string;
    seed?: string;
  },
): Promise<void> {
  if (!ctx.onDecisionRepair) return;
  const round = input.round ?? ctx.gameState.round;
  const agent = ctx.agents.get(input.actorId) as (IAgent & { model?: string }) | undefined;
  const actorName = agent?.name ?? ctx.gameState.getPlayerName(input.actorId);
  const model = input.model ?? (typeof agent?.model === "string" ? agent.model : undefined);
  const seed = input.seed ?? fallbackSeed(
    { gameId: ctx.gameState.gameId, round, phase: input.phase },
    input.actorId,
    input.action,
  );
  const record: DecisionRepairRecord = {
    actorId: input.actorId,
    ...(actorName ? { actorName } : {}),
    action: input.action,
    round,
    phase: input.phase,
    reason: input.reason,
    repairedFields: [...input.repairedFields],
    originalInvalidValue: sanitizeRepairValue(input.originalInvalidValue),
    chosenRepair: sanitizeRepairValue(input.chosenRepair),
    ...(model ? { model } : {}),
    seed,
    recordedAt: new Date().toISOString(),
  };
  try {
    await ctx.onDecisionRepair(record);
  } catch (error) {
    console.warn(
      `[decision-repair-sink] actor="${actorName ?? input.actorId}" action=${input.action} failed:`,
      error,
    );
  }
}
