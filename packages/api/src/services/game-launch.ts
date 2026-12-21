import { isLocalGameRuntime } from "./local-game-runtime.js";
import type { DrizzleDB } from "../db/index.js";
import { and, desc, eq } from "drizzle-orm";
import { schema } from "../db/index.js";
import { ChampionshipError } from "./championships.js";
import { configuredGameLaunchQueueUrl, enqueueGameLaunchIfConfigured } from "./cloud-job-dispatcher.js";
import { providerRetryPending } from "./provider-game-retry.js";
import { adoptInProgressDurableGamesOnStartup } from "./startup-durable-games.js";

export type ExactLocalLaunchResult =
  | { outcome: "adopted"; ownerEpoch: string | null; adoptedExistingProgress: boolean }
  | { outcome: "already_running" }
  | { outcome: "already_completed" }
  | { outcome: "not_found" }
  | { outcome: "not_in_progress"; status: string }
  | { outcome: "adoption_conflict"; leaseExpiresAt: string; delaySeconds: number }
  | { outcome: "provider_retry_pending"; readyAt: string }
  | { outcome: "repair_required"; detail?: string };

export function computeLeaseConflictDelaySeconds(
  leaseExpiresAtMs: number,
  nowMs = Date.now(),
): number {
  return Math.min(900, Math.max(5, Math.ceil((leaseExpiresAtMs - nowMs) / 1000) + 2));
}

function readFutureProviderRetryReadyAt(config: string, nowMs = Date.now()): string | null {
  try {
    const parsed = JSON.parse(config) as { providerRetry?: { readyAt?: unknown } | null };
    const readyAt = parsed.providerRetry?.readyAt;
    if (typeof readyAt === "string") {
      const readyMs = Date.parse(readyAt);
      if (Number.isFinite(readyMs) && readyMs > nowMs) return readyAt;
    }
  } catch {
    return null;
  }
  return null;
}

/** Local explicit launch with structured outcome for Fargate single-game supervision. */
export async function launchExactGameWithOutcome(
  db: DrizzleDB,
  gameId: string,
  options: {
    start?: typeof import("./game-lifecycle.js").startGame;
    signal?: AbortSignal;
    allowInactiveNoop?: boolean;
  } = {},
): Promise<ExactLocalLaunchResult> {
  options.signal?.throwIfAborted();
  const { startGame, isGameRunning } = await import("./game-lifecycle.js");
  const [game] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
  if (!game || (game.gameKind !== "influence" && game.gameKind !== "werewolf" && game.gameKind !== "puzzler")) {
    if (options.allowInactiveNoop) return { outcome: "not_found" };
    throw new ChampionshipError("Game not found", 404);
  }
  if (game.status === "completed") return { outcome: "already_completed" };
  if (game.status !== "in_progress") {
    if (options.allowInactiveNoop) return { outcome: "not_in_progress", status: game.status };
    throw new ChampionshipError("Game is not ready for execution", 409);
  }

  let hadPriorProgressBeforeClaim = false;
  if (game.gameKind === "werewolf" || game.gameKind === "puzzler") {
    const events = game.gameKind === "werewolf" ? schema.werewolfEvents : schema.puzzlerEvents;
    const [[latestEvent], [priorOwner]] = await Promise.all([
      db
        .select({ sequence: events.sequence })
        .from(events)
        .where(eq(events.gameId, gameId))
        .orderBy(desc(events.sequence))
        .limit(1),
      db
        .select({ id: schema.gameRunOwners.id })
        .from(schema.gameRunOwners)
        .where(eq(schema.gameRunOwners.gameId, gameId))
        .limit(1),
    ]);
    hadPriorProgressBeforeClaim = (latestEvent?.sequence ?? 0) > 1 || Boolean(priorOwner);
  }

  let claimedOwnerEpoch: string | null = null;
  let adoptedExistingProgress = hadPriorProgressBeforeClaim;

  const result = await adoptInProgressDurableGamesOnStartup(db, {
    gameId,
    ...(options.signal ? { signal: options.signal } : {}),
    isAlreadyRunning: isGameRunning,
    start: async ({ gameId, ownerEpoch, executionState, upgradeFrom }) => {
      claimedOwnerEpoch = ownerEpoch;
      if (executionState !== null) {
        adoptedExistingProgress =
          adoptedExistingProgress
          || executionState.heads.turnSequence > 0
          || executionState.heads.eventSequence > 0
          || executionState.heads.publicationSequence > 0;
      } else if (upgradeFrom && upgradeFrom.lastEventSequence > 0) {
        adoptedExistingProgress = true;
      }
      try {
        const started = await (options.start ?? startGame)(
          db,
          gameId,
          ownerEpoch,
          {
            ...(upgradeFrom ? { durableUpgradeFrom: upgradeFrom } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          },
        );
        if (started.error) throw new Error(started.error);
      } catch (error) {
        if (!isGameRunning(gameId)) {
          await db.transaction(async (tx) => {
            await tx.select({ id: schema.games.id }).from(schema.games).where(eq(schema.games.id, gameId)).for("update");
            await tx
              .update(schema.gameRunOwners)
              .set({
                status: "expired",
                closedAt: new Date().toISOString(),
                failureReason: "explicit_launch_failed",
              })
              .where(
                and(
                  eq(schema.gameRunOwners.gameId, gameId),
                  eq(schema.gameRunOwners.ownerEpoch, ownerEpoch),
                  eq(schema.gameRunOwners.status, "active"),
                ),
              );
          });
        }
        throw error;
      }
    },
  });

  if (result.adopted.includes(gameId)) {
    return {
      outcome: "adopted",
      ownerEpoch: claimedOwnerEpoch,
      adoptedExistingProgress,
    };
  }
  if (result.skipped.some((row) => row.reason === "already_running")) {
    return { outcome: "already_running" };
  }

  // Another worker can claim or complete between acceptance and this request. Verify actual state.
  const [currentGame] = await db
    .select({ status: schema.games.status, config: schema.games.config })
    .from(schema.games)
    .where(eq(schema.games.id, gameId));
  if (!currentGame) {
    if (options.allowInactiveNoop) return { outcome: "not_found" };
    throw new ChampionshipError("Game not found", 404);
  }
  if (currentGame.status === "completed") return { outcome: "already_completed" };
  if (currentGame.status !== "in_progress") {
    if (options.allowInactiveNoop) return { outcome: "not_in_progress", status: currentGame.status };
    throw new ChampionshipError("Game is not ready for execution", 409);
  }

  const nowMs = Date.now();
  if (providerRetryPending(currentGame.config, nowMs)) {
    const readyAt = readFutureProviderRetryReadyAt(currentGame.config, nowMs);
    if (readyAt && options.allowInactiveNoop) {
      return { outcome: "provider_retry_pending", readyAt };
    }
  }

  const [owner] = await db
    .select()
    .from(schema.gameRunOwners)
    .where(and(eq(schema.gameRunOwners.gameId, gameId), eq(schema.gameRunOwners.status, "active")));
  if (
    result.skipped.some((row) => row.reason === "adoption_conflict")
    && owner
    && (owner.expiresAt === null || Date.parse(owner.expiresAt) > nowMs)
  ) {
    const leaseExpiresAt = owner.expiresAt ?? new Date(nowMs + 120_000).toISOString();
    const delaySeconds = computeLeaseConflictDelaySeconds(Date.parse(leaseExpiresAt), nowMs);
    await enqueueGameLaunchIfConfigured(gameId, "exact_launch", { delaySeconds });
    return { outcome: "adoption_conflict", leaseExpiresAt, delaySeconds };
  }

  if (
    options.allowInactiveNoop
    && result.skipped.some(
      (row) => row.reason === "repair_required" || row.reason === "legacy_engine_drained_cutover",
    )
  ) {
    return { outcome: "repair_required", detail: result.skipped[0]?.detail };
  }

  throw new ChampionshipError(
    result.skipped[0]?.detail ?? "Exact game launch was not accepted; retry this request",
    503,
  );
}

/** Local explicit launch; no discovery loop, unrelated game adoption, or server startup. */
export async function launchExactGameLocally(
  db: DrizzleDB,
  gameId: string,
  options: {
    start?: typeof import("./game-lifecycle.js").startGame;
    signal?: AbortSignal;
    allowInactiveNoop?: boolean;
  } = {},
): Promise<void> {
  await launchExactGameWithOutcome(db, gameId, options);
}

export function assertGameLaunchConfigured() {
  if (configuredGameLaunchQueueUrl()) return;
  if (process.env.INFLUENCE_GAME_LAUNCH_URL || process.env.INFLUENCE_GAME_LAUNCH_TOKEN) {
    if (!process.env.INFLUENCE_GAME_LAUNCH_URL || !process.env.INFLUENCE_GAME_LAUNCH_TOKEN) throw new ChampionshipError("Configure both game launcher URL and token", 503);
    const url = new URL(process.env.INFLUENCE_GAME_LAUNCH_URL);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) throw new ChampionshipError("Game launcher must use HTTPS or localhost", 503);
    return;
  }
  if (isLocalGameRuntime()) return;
  throw new ChampionshipError("An explicit game launcher must be configured before retrying games", 503);
}

/** The external receiver must durably accept this game ID before acknowledging it. */
export async function launchExactGame(db: DrizzleDB, gameId: string): Promise<void> {
  assertGameLaunchConfigured();
  if (await enqueueGameLaunchIfConfigured(gameId, "exact_launch")) return;
  const endpoint = process.env.INFLUENCE_GAME_LAUNCH_URL;
  if (!endpoint) {
    await launchExactGameLocally(db, gameId);
    return;
  }
  const url = new URL(endpoint);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) throw new ChampionshipError("Game launcher must use HTTPS or localhost", 503);
  const response = await fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.INFLUENCE_GAME_LAUNCH_TOKEN}`, "Idempotency-Key": `game:${gameId}` },
    body: JSON.stringify({ gameId }) });
  if (!response.ok) throw new ChampionshipError("Game launch is pending; retry delivery to the same game", 503);
  const receipt = await response.json() as { accepted?: boolean; gameId?: string };
  if (receipt.accepted !== true || receipt.gameId !== gameId) throw new ChampionshipError("Game launcher did not acknowledge this exact game", 503);
}
