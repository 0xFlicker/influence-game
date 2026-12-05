import { and, eq, sql } from "drizzle-orm";
import type { DurableGameTurnSnapshotV1 } from "@influence/engine";
import {
  parseVisualFallbackImageModelId,
  parseVisualFallbackTrigger,
  resolveVisualFallbackConfig,
  resolveVisualImageModelId,
  type VisualFallbackConfig,
  type VisualFallbackImageModelId,
  type VisualFallbackTrigger,
  type VisualImageModelId,
} from "@influence/engine/visual-mode";
import { schema, type DrizzleDB } from "../db/index.js";
import { withCloudGameLaunch } from "./cloud-job-dispatcher.js";
import { recordVisualOperationEvent } from "./visual-diagnostics.js";
import { visualExecutionBoundaryGuard } from "./visual-execution-boundary.js";
import { readGameExecutionHeads, readGameExecutionState } from "./game-turn-commit.js";

export type VisualFailurePolicy = "best_effort" | "require_visuals";
export const visualFailurePolicy = (config: Record<string, unknown>): VisualFailurePolicy => config.visualFailurePolicy === "require_visuals" ? "require_visuals" : "best_effort";
export const visualImageModel = (config: Record<string, unknown>): VisualImageModelId => resolveVisualImageModelId(config.visualImageModel);
export const visualFallbackConfig = (config: Record<string, unknown>): VisualFallbackConfig => resolveVisualFallbackConfig(config);

export async function readGameVisualImageConfig(db: Pick<DrizzleDB, "select">, gameId: string): Promise<{ imageModel: VisualImageModelId; fallback: VisualFallbackConfig }> {
  const [game] = await db.select({ config: schema.games.config }).from(schema.games).where(eq(schema.games.id, gameId));
  if (!game) {
    const imageModel = resolveVisualImageModelId(undefined);
    return { imageModel, fallback: resolveVisualFallbackConfig({ visualImageModel: imageModel }) };
  }
  try {
    const config = JSON.parse(game.config) as Record<string, unknown>;
    return { imageModel: visualImageModel(config), fallback: visualFallbackConfig(config) };
  } catch {
    const imageModel = resolveVisualImageModelId(undefined);
    return { imageModel, fallback: resolveVisualFallbackConfig({ visualImageModel: imageModel }) };
  }
}

export async function readGameVisualImageModel(db: Pick<DrizzleDB, "select">, gameId: string): Promise<VisualImageModelId> {
  return (await readGameVisualImageConfig(db, gameId)).imageModel;
}

/** Discovery validates the saved Influence pause against its committed execution head. */
export async function readInfluenceVisualPause(db: Pick<DrizzleDB, "select">, gameId: string) {
  const [game] = await db.select({ kind: schema.games.gameKind, status: schema.games.status, config: schema.games.config })
    .from(schema.games).where(eq(schema.games.id, gameId));
  if (!game || game.kind !== "influence" || game.status !== "suspended") return null;
  const config = JSON.parse(game.config) as Record<string, unknown>;
  const pause = config.visualPause;
  if (config.visualMode !== true || !pause || typeof pause !== "object" || Array.isArray(pause)) return null;
  const value = pause as Record<string, unknown>;
  if (value.kind !== undefined || !Number.isSafeInteger(value.boundarySequence) || Number(value.boundarySequence) < 0
    || typeof value.reason !== "string" || !value.reason.trim()) return null;
  const heads = await readGameExecutionHeads(db, gameId);
  if (!heads || heads.turnSequence !== value.boundarySequence) return null;
  return { boundarySequence: Number(value.boundarySequence), reason: value.reason };
}

export class VisualPreparationBlocked extends Error {
  constructor(message: string, readonly snapshot: DurableGameTurnSnapshotV1) {
    super(message);
    this.name = "VisualPreparationBlocked";
  }
}

/** Only the explicit championship policy reaches this owner-fenced suspension. */
export async function pauseForVisualRepair(db: DrizzleDB, failure: VisualPreparationBlocked): Promise<void> {
  const { gameId, ownerEpoch, heads, cursor } = failure.snapshot.execution;
  const guard = visualExecutionBoundaryGuard(db, { gameId, ownerEpoch, heads, cursor });
  await db.transaction(async (tx) => {
    await guard(tx);
    const [game] = await tx.select().from(schema.games).where(eq(schema.games.id, gameId));
    if (!game) throw new Error("Game not found");
    const config = JSON.parse(game.config) as Record<string, unknown>;
    // An operator can change policy while an attempt is in flight.
    if (visualFailurePolicy(config) !== "require_visuals") return;
    await recordVisualOperationEvent(tx, gameId, `boundary:${heads.turnSequence}:paused:${ownerEpoch}`, {
      boundarySequence: heads.turnSequence, kind: "paused", outcome: "paused", message: failure.message,
    });
    await tx.update(schema.games).set({ status: "suspended", endedAt: null,
      config: JSON.stringify({ ...config, visualPause: { boundarySequence: heads.turnSequence, reason: failure.message } }),
    }).where(eq(schema.games.id, gameId));
    await tx.update(schema.gameRunOwners).set({ status: "expired", closedAt: new Date().toISOString(), kernelHealth: "suspended", failureReason: "visual_preparation", failureDetails: { boundarySequence: heads.turnSequence } })
      .where(and(eq(schema.gameRunOwners.gameId, gameId), eq(schema.gameRunOwners.ownerEpoch, ownerEpoch), eq(schema.gameRunOwners.status, "active")));
  });
}

export async function setVisualFailurePolicy(db: DrizzleDB, gameId: string, policy: VisualFailurePolicy, operatorId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('influence.game-turn'), hashtext(${gameId}))`);
    const [game] = await tx.select().from(schema.games).where(eq(schema.games.id, gameId)).for("update");
    if (!game || JSON.parse(game.config).visualMode !== true) throw new Error("Visual game not found");
    if (!["waiting", "in_progress", "suspended"].includes(game.status)) throw new Error("Game has ended");
    const config = JSON.parse(game.config) as Record<string, unknown>;
    if (visualFailurePolicy(config) === policy) return;
    await tx.update(schema.games).set({ config: JSON.stringify({ ...config, visualFailurePolicy: policy }) }).where(eq(schema.games.id, gameId));
    await recordVisualOperationEvent(tx, gameId, `policy:${crypto.randomUUID()}`, { kind: "policy", outcome: "success", message: `${operatorId} selected ${policy}` });
  });
}

export async function setVisualFallbackConfig(
  db: DrizzleDB,
  gameId: string,
  input: { model?: VisualFallbackImageModelId; trigger?: VisualFallbackTrigger },
  operatorId: string,
): Promise<VisualFallbackConfig> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('influence.game-turn'), hashtext(${gameId}))`);
    const [game] = await tx.select().from(schema.games).where(eq(schema.games.id, gameId)).for("update");
    if (!game || JSON.parse(game.config).visualMode !== true) throw new Error("Visual game not found");
    if (!["waiting", "in_progress", "suspended"].includes(game.status)) throw new Error("Game has ended");
    const config = JSON.parse(game.config) as Record<string, unknown>;
    const primary = visualImageModel(config);
    const current = visualFallbackConfig(config);
    const nextModel = input.model !== undefined ? parseVisualFallbackImageModelId(input.model, primary)! : current.model;
    const nextTrigger = input.trigger !== undefined ? parseVisualFallbackTrigger(input.trigger)! : current.trigger;
    const next: VisualFallbackConfig = { model: nextModel, trigger: nextTrigger };
    if (current.model === next.model && current.trigger === next.trigger) return current;
    await tx.update(schema.games).set({
      config: JSON.stringify({
        ...config,
        visualFallbackImageModel: next.model,
        visualFallbackTrigger: next.trigger,
      }),
    }).where(eq(schema.games.id, gameId));
    await recordVisualOperationEvent(tx, gameId, `fallback:${crypto.randomUUID()}`, {
      kind: "policy",
      outcome: "success",
      message: `${operatorId} set visual fallback to ${next.model} (${next.trigger})`,
    });
    return next;
  });
}

function canExecuteGamesLocally(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.HOUSE_RUNTIME_PLATFORM !== "aws-lambda"
    && env.INFLUENCE_API_ROLE === "game-worker"
    && !env.GAME_TASKS_TABLE_NAME?.trim()
  );
}

/** Returns the unchanged committed cursor to the existing worker adoption path. */
export async function resumeVisualGame(db: DrizzleDB, gameId: string, operatorId: string): Promise<void> {
  const [game] = await db.select({ kind: schema.games.gameKind }).from(schema.games).where(eq(schema.games.id, gameId));
  if (game?.kind === "werewolf") {
    const { resumeWerewolfVisualGame } = await import("./werewolf-visual-policy.js");
    return resumeWerewolfVisualGame(db, gameId, operatorId);
  }

  const runResume = () =>
    db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('influence.game-turn'), hashtext(${gameId}))`);
      const [game] = await tx.select().from(schema.games).where(eq(schema.games.id, gameId)).for("update");
      if (!game || game.status !== "suspended") throw new Error("Game is not paused for visual repair");
      const config = JSON.parse(game.config) as Record<string, unknown>;
      if (!config.visualPause) throw new Error("This pause is not owned by visual preparation");
      // Validate live V2 execution continuity before clearing visualPause so pre-cutover
      // historical pauses fail with 409 without losing Studio replay access.
      await readGameExecutionState(tx, gameId);
      const { visualPause: _pause, ...next } = config;
      await tx.update(schema.games).set({ status: "in_progress", endedAt: null, config: JSON.stringify(next) }).where(eq(schema.games.id, gameId));
      await recordVisualOperationEvent(tx, gameId, `resume:${crypto.randomUUID()}`, { kind: "resumed", outcome: "pending", message: `${operatorId} requested resume from the committed visual boundary` });
    });

  if (canExecuteGamesLocally()) {
    await runResume();
    return;
  }
  await withCloudGameLaunch(gameId, "exact_launch", runResume);
}
