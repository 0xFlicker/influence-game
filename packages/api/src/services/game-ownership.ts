import { withCloudGameLaunch } from "./cloud-job-dispatcher.js";
import { championshipGameRoster } from "./championship-game-roster.js";
import { providerRetryPending } from "./provider-game-retry.js";
import {freezeLiveVoices} from "./audio-voices.js";
import { sealRosterModelRouting, GameModelRoutingError } from "./game-model-routing.js";
import {
  FrontierSeatBillingError,
  parseCustomHostBilling,
  prelockGameCreditWalletsInTransaction,
  reserveCustomGameHostCreditsInTransaction,
} from "./frontier-seat-billing.js";
import { buildFrozenCrossGameMemoryBySeat } from "./agent-memory.js";
import { queueEpisodeCopy } from "./episode-presentation.js";
import { releaseWerewolfOwner } from "./werewolf-games.js";
import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import {
  OwnedSeatProjectionError,
  projectWaitingOwnedRosterInTransaction,
} from "./owned-seat-projection.js";
import {
  freezeWaitingRosterInTransaction,
  toRosterFreezeError,
  type RosterFreezeErrorCode,
  type RosterFreezeErrorReason,
} from "./roster-freeze.js";
import {
  FORMAL_SPEECH_CAPTURE_VERSION,
  initialGameTranscriptStateValues,
  TRANSCRIPT_CAPTURE_VERSION,
} from "./transcript-capture.js";
import {
  checkGameStartAdmissionInTransaction,
  checkRecoveryAdmissionInTransaction,
} from "./deployment-admission.js";
import {
  LegacyEngineDrainedCutoverError,
  resolveProviderManifestFromGameConfig,
  type GameExecutionStateV1,
} from "@influence/engine";
import { checkDailyProviderAdmissionInTransaction } from "./provider-health.js";
import { gameExecutionStateFromRow } from "./game-execution-state.js";

type DrizzleTransaction = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

export interface GameOwnerClaim {
  ownerEpoch: string;
}

export interface AdoptedDurableGameOwner extends GameOwnerClaim {
  executionState: GameExecutionStateV1;
}

export interface AdoptedUninitializedDurableGameOwner extends GameOwnerClaim {
  executionState: null;
}

type AdoptionAdmissionFailure = {
  ok: false;
  error: string;
  statusCode: 409 | 503;
  code: "deployment_admission_closed" | "deployment_admission_unavailable";
  retryable: boolean;
};

export type AdoptDurableGameOwnerResult =
  | { ok: true; claim: AdoptedDurableGameOwner }
  | {
      ok: false;
      error: string;
      statusCode: 404 | 409;
      code:
        | "game_not_running"
        | "missing_execution_state"
        | "invalid_execution_state"
        | "legacy_engine_drained_cutover"
        | "game_owned";
    }
  | AdoptionAdmissionFailure;

export type AdoptUninitializedDurableGameOwnerResult =
  | { ok: true; claim: AdoptedUninitializedDurableGameOwner }
  | {
      ok: false;
      error: string;
      statusCode: 404 | 409;
      code:
        | "game_not_running"
        | "execution_state_exists"
        | "nonempty_frontier"
        | "game_owned";
    }
  | AdoptionAdmissionFailure;

export type AdoptPreDurableGameOwnerResult =
  | { ok: true; claim: AdoptedUninitializedDurableGameOwner }
  | {
      ok: false;
      error: string;
      statusCode: 404 | 409;
      code: "game_not_running" | "execution_state_exists" | "frontier_changed" | "game_owned";
    }
  | AdoptionAdmissionFailure;

export type GameOwnerClaimResult =
  | { ok: true; claim: GameOwnerClaim }
  | {
    ok: false;
    error: string;
    statusCode: 400 | 402 | 403 | 404 | 409 | 503;
    code?:
      | RosterFreezeErrorCode
      | "stale_owner"
      | "insufficient_credits"
      | "credit_account_paused"
      | "operator_exemption_revoked"
      | "deployment_admission_closed"
      | "deployment_admission_unavailable"
      | "provider_admission_closed"
      | "provider_admission_unavailable";
    reason?: RosterFreezeErrorReason;
    retryable?: boolean;
  };

export type GameStartRequestResult =
  | { ok: true }
  | Extract<GameOwnerClaimResult, { ok: false }>;

export const DEFAULT_OWNER_LEASE_MS = 10 * 60 * 1000;
export const FARGATE_OWNER_LEASE_MS = 2 * 60 * 1000;

export function resolveDefaultGameOwnerLeaseMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return env.HOUSE_EXECUTION_PLATFORM?.trim() === "aws-fargate"
    ? FARGATE_OWNER_LEASE_MS
    : DEFAULT_OWNER_LEASE_MS;
}

export class GameOwnerTransitionError extends Error {
  constructor(
    message: string,
    public readonly code: "stale_owner" | "invalid_state",
  ) {
    super(message);
    this.name = "GameOwnerTransitionError";
  }
}

export type OwnerStartupFailureResult =
  | { rosterDisposition: "reconciled" }
  | {
      rosterDisposition: "repair_required";
      reconciliationError: {
        message: string;
        code?: string;
        reason?: string;
      };
    };

function ownerExpiresAt(now: Date, leaseMs = resolveDefaultGameOwnerLeaseMs()): string {
  return new Date(now.getTime() + leaseMs).toISOString();
}

function ownerLeaseIsHealthy(
  owner: { expiresAt: string | null },
  now: Date,
): boolean {
  return owner.expiresAt === null || Date.parse(owner.expiresAt) > now.getTime();
}

/**
 * Adopt a normally interrupted durable game without changing product status.
 * The committed execution row is the restart authority; phase checkpoints and
 * coordinate allowlists are deliberately not consulted.
 */
export async function adoptDurableGameRunOwner(
  db: DrizzleDB,
  gameId: string,
  options: { processId?: string; leaseMs?: number } = {},
): Promise<AdoptDurableGameOwnerResult> {
  const now = new Date();
  const ownerEpoch = randomUUID();
  const ownerId = randomUUID();

  return db.transaction(async (tx) => {
    const admission = await checkRecoveryAdmissionInTransaction(tx);
    if (!admission.ok) {
      return {
        ...admission,
        statusCode: admission.code === "deployment_admission_unavailable" ? 503 as const : 409 as const,
      };
    }
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtext('influence.game-turn'),
        hashtext(${gameId})
      )
    `);

    const game = (await tx
      .select({ status: schema.games.status, config: schema.games.config })
      .from(schema.games)
      .where(eq(schema.games.id, gameId))
      .for("no key update"))[0];
    if (!game) {
      return {
        ok: false,
        error: "Game not found",
        statusCode: 404,
        code: "game_not_running",
      };
    }
    if (game.status !== "in_progress" || providerRetryPending(game.config)) {
      return {
        ok: false,
        error: game.status === "in_progress" ? "Provider retry is not ready yet" : "Only an in-progress game can be adopted",
        statusCode: 409,
        code: "game_not_running",
      };
    }

    const executionRow = (await tx
      .select()
      .from(schema.gameExecutionStates)
      .where(eq(schema.gameExecutionStates.gameId, gameId))
      .for("update"))[0];
    if (!executionRow) {
      return {
        ok: false,
        error: "Game has no durable execution state",
        statusCode: 409,
        code: "missing_execution_state",
      };
    }

    let priorState: GameExecutionStateV1;
    try {
      priorState = gameExecutionStateFromRow(executionRow);
    } catch (error) {
      if (error instanceof LegacyEngineDrainedCutoverError) {
        await tx.update(schema.gameExecutionStates)
          .set({ status: "repair_required", updatedAt: now.toISOString() })
          .where(eq(schema.gameExecutionStates.gameId, gameId));
        await tx.update(schema.games)
          .set({ status: "suspended" })
          .where(and(eq(schema.games.id, gameId), eq(schema.games.status, "in_progress")));
        return {
          ok: false,
          error: error.message,
          statusCode: 409,
          code: "legacy_engine_drained_cutover",
        };
      }
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Game execution state is invalid",
        statusCode: 409,
        code: "invalid_execution_state",
      };
    }

    const activeOwner = (await tx
      .select({
        ownerEpoch: schema.gameRunOwners.ownerEpoch,
        expiresAt: schema.gameRunOwners.expiresAt,
      })
      .from(schema.gameRunOwners)
      .where(and(
        eq(schema.gameRunOwners.gameId, gameId),
        eq(schema.gameRunOwners.status, "active"),
      ))
      .for("no key update"))[0];
    if (activeOwner && ownerLeaseIsHealthy(activeOwner, now)) {
      return {
        ok: false,
        error: "A healthy execution worker already owns this game",
        statusCode: 409,
        code: "game_owned",
      };
    }
    if (activeOwner) {
      await tx.update(schema.gameRunOwners)
        .set({
          status: "expired",
          closedAt: now.toISOString(),
          failureReason: "worker_lease_expired",
        })
        .where(eq(schema.gameRunOwners.ownerEpoch, activeOwner.ownerEpoch));
    }

    await tx.insert(schema.gameRunOwners).values({
      id: ownerId,
      gameId,
      ownerEpoch,
      processId: options.processId ?? process.pid.toString(),
      expiresAt: ownerExpiresAt(now, options.leaseMs),
      lastPersistedEventSequence: priorState.heads.eventSequence,
    });

    const updated = (await tx.update(schema.gameExecutionStates)
      .set({ ownerEpoch, updatedAt: now.toISOString() })
      .where(and(
        eq(schema.gameExecutionStates.gameId, gameId),
        eq(schema.gameExecutionStates.ownerEpoch, priorState.ownerEpoch),
        eq(schema.gameExecutionStates.committedTurnSequence, priorState.heads.turnSequence),
      ))
      .returning())[0];
    if (!updated) {
      throw new GameOwnerTransitionError(
        "Game execution state changed during adoption",
        "stale_owner",
      );
    }

    return {
      ok: true,
      claim: {
        ownerEpoch,
        executionState: gameExecutionStateFromRow(updated),
      },
    };
  });
}

/**
 * Close the owner-claim -> execution-initialization crash window. This is not a
 * compatibility recovery path: adoption is legal only while every durable
 * authority is still at genesis, so the replacement runner can perform the
 * normal initialization and roster-bootstrap turns.
 */
export async function adoptUninitializedDurableGameRunOwner(
  db: DrizzleDB,
  gameId: string,
  options: { processId?: string; leaseMs?: number } = {},
): Promise<AdoptUninitializedDurableGameOwnerResult> {
  const now = new Date();
  const ownerEpoch = randomUUID();

  return db.transaction(async (tx) => {
    const admission = await checkRecoveryAdmissionInTransaction(tx);
    if (!admission.ok) {
      return {
        ...admission,
        statusCode: admission.code === "deployment_admission_unavailable" ? 503 as const : 409 as const,
      };
    }
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtext('influence.game-turn'),
        hashtext(${gameId})
      )
    `);

    const game = (await tx.select({ status: schema.games.status, config: schema.games.config })
      .from(schema.games)
      .where(eq(schema.games.id, gameId))
      .for("no key update"))[0];
    if (!game) {
      return {
        ok: false,
        error: "Game not found",
        statusCode: 404,
        code: "game_not_running",
      };
    }
    if (game.status !== "in_progress" || providerRetryPending(game.config)) {
      return {
        ok: false,
        error: game.status === "in_progress" ? "Provider retry is not ready yet" : "Only an in-progress game can be adopted",
        statusCode: 409,
        code: "game_not_running",
      };
    }

    const execution = (await tx.select({ gameId: schema.gameExecutionStates.gameId })
      .from(schema.gameExecutionStates)
      .where(eq(schema.gameExecutionStates.gameId, gameId))
      .for("update"))[0];
    if (execution) {
      return {
        ok: false,
        error: "Game execution authority already exists",
        statusCode: 409,
        code: "execution_state_exists",
      };
    }

    const [event, transcriptState, completion] = await Promise.all([
      tx.select({ sequence: schema.gameEvents.sequence })
        .from(schema.gameEvents)
        .where(eq(schema.gameEvents.gameId, gameId))
        .limit(1),
      tx.select({
        durableEventSequence: schema.gameTranscriptStates.durableEventSequence,
        durableSequence: schema.gameTranscriptStates.durableSequence,
        terminalState: schema.gameTranscriptStates.terminalState,
      }).from(schema.gameTranscriptStates)
        .where(eq(schema.gameTranscriptStates.gameId, gameId))
        .for("update")
        .limit(1),
      tx.select({ gameId: schema.gameCompletionSettlements.gameId })
        .from(schema.gameCompletionSettlements)
        .where(eq(schema.gameCompletionSettlements.gameId, gameId))
        .limit(1),
    ]);
    const transcript = transcriptState[0];
    if (
      event.length > 0
      || !transcript
      || transcript.durableEventSequence !== 0
      || transcript.durableSequence !== 0
      || transcript.terminalState !== "unset"
      || completion.length > 0
    ) {
      return {
        ok: false,
        error: "Game has durable facts but no execution authority",
        statusCode: 409,
        code: "nonempty_frontier",
      };
    }

    const activeOwner = (await tx.select({
      ownerEpoch: schema.gameRunOwners.ownerEpoch,
      expiresAt: schema.gameRunOwners.expiresAt,
    })
      .from(schema.gameRunOwners)
      .where(and(
        eq(schema.gameRunOwners.gameId, gameId),
        eq(schema.gameRunOwners.status, "active"),
      ))
      .for("no key update"))[0];
    if (activeOwner && ownerLeaseIsHealthy(activeOwner, now)) {
      return {
        ok: false,
        error: "A healthy execution worker already owns this game",
        statusCode: 409,
        code: "game_owned",
      };
    }
    if (activeOwner) {
      await tx.update(schema.gameRunOwners).set({
        status: "expired",
        closedAt: now.toISOString(),
        failureReason: "worker_lease_expired_before_initialization",
      }).where(eq(schema.gameRunOwners.ownerEpoch, activeOwner.ownerEpoch));
    }
    await tx.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId,
      ownerEpoch,
      processId: options.processId ?? process.pid.toString(),
      expiresAt: ownerExpiresAt(now, options.leaseMs),
      lastPersistedEventSequence: 0,
    });

    return {
      ok: true,
      claim: { ownerEpoch, executionState: null },
    };
  });
}

/**
 * Claim an exact validated phase-boundary frontier for its one-time conversion
 * into logical-turn authority. This function does not interpret checkpoints;
 * the caller supplies the already validated canonical head and the transaction
 * only proves that durable rows have not changed before ownership is replaced.
 */
export async function adoptPreDurableGameRunOwner(
  db: DrizzleDB,
  gameId: string,
  expectedEventSequence: number,
  options: { processId?: string; leaseMs?: number } = {},
): Promise<AdoptPreDurableGameOwnerResult> {
  const now = new Date();
  const ownerEpoch = randomUUID();
  return db.transaction(async (tx) => {
    const admission = await checkRecoveryAdmissionInTransaction(tx);
    if (!admission.ok) {
      return {
        ...admission,
        statusCode: admission.code === "deployment_admission_unavailable" ? 503 as const : 409 as const,
      };
    }
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtext('influence.game-turn'),
        hashtext(${gameId})
      )
    `);
    const game = (await tx.select({ status: schema.games.status, config: schema.games.config })
      .from(schema.games)
      .where(eq(schema.games.id, gameId))
      .for("no key update"))[0];
    if (!game) {
      return { ok: false, error: "Game not found", statusCode: 404, code: "game_not_running" };
    }
    if (game.status !== "in_progress" || providerRetryPending(game.config)) {
      return {
        ok: false,
        error: game.status === "in_progress" ? "Provider retry is not ready yet" : "Only an in-progress game can be upgraded",
        statusCode: 409,
        code: "game_not_running",
      };
    }
    const execution = (await tx.select({ gameId: schema.gameExecutionStates.gameId })
      .from(schema.gameExecutionStates)
      .where(eq(schema.gameExecutionStates.gameId, gameId))
      .for("update"))[0];
    if (execution) {
      return {
        ok: false,
        error: "Game execution authority already exists",
        statusCode: 409,
        code: "execution_state_exists",
      };
    }
    const [eventHead, transcriptState, settlement] = await Promise.all([
      tx.select({ sequence: schema.gameEvents.sequence })
        .from(schema.gameEvents)
        .where(eq(schema.gameEvents.gameId, gameId))
        .orderBy(sql`${schema.gameEvents.sequence} DESC`)
        .limit(1),
      tx.select({
        durableEventSequence: schema.gameTranscriptStates.durableEventSequence,
        terminalState: schema.gameTranscriptStates.terminalState,
      }).from(schema.gameTranscriptStates)
        .where(eq(schema.gameTranscriptStates.gameId, gameId))
        .for("update")
        .limit(1),
      tx.select({ gameId: schema.gameCompletionSettlements.gameId })
        .from(schema.gameCompletionSettlements)
        .where(eq(schema.gameCompletionSettlements.gameId, gameId))
        .limit(1),
    ]);
    if (
      expectedEventSequence < 1
      || eventHead[0]?.sequence !== expectedEventSequence
      || transcriptState[0]?.durableEventSequence !== expectedEventSequence
      || transcriptState[0]?.terminalState !== "unset"
      || settlement.length > 0
    ) {
      return {
        ok: false,
        error: "Validated active-game frontier changed before upgrade",
        statusCode: 409,
        code: "frontier_changed",
      };
    }
    const activeOwner = (await tx.select({
      ownerEpoch: schema.gameRunOwners.ownerEpoch,
      expiresAt: schema.gameRunOwners.expiresAt,
    })
      .from(schema.gameRunOwners)
      .where(and(
        eq(schema.gameRunOwners.gameId, gameId),
        eq(schema.gameRunOwners.status, "active"),
      ))
      .for("no key update"))[0];
    if (activeOwner && ownerLeaseIsHealthy(activeOwner, now)) {
      return {
        ok: false,
        error: "A healthy execution worker already owns this game",
        statusCode: 409,
        code: "game_owned",
      };
    }
    if (activeOwner) {
      await tx.update(schema.gameRunOwners).set({
        status: "expired",
        closedAt: now.toISOString(),
        failureReason: "worker_lease_expired_before_upgrade",
      }).where(eq(schema.gameRunOwners.ownerEpoch, activeOwner.ownerEpoch));
    }
    await tx.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId,
      ownerEpoch,
      processId: options.processId ?? process.pid.toString(),
      expiresAt: ownerExpiresAt(now, options.leaseMs),
      lastPersistedEventSequence: expectedEventSequence,
    });
    return { ok: true, claim: { ownerEpoch, executionState: null } };
  });
}

/**
 * Graceful process shutdown relinquishes ownership after the current turn. The
 * game remains in progress so the next runtime can adopt its committed cursor.
 */
export async function relinquishDurableGameRunOwner(
  db: DrizzleDB,
  gameId: string,
  ownerEpoch: string,
  reason = "process_shutdown",
): Promise<boolean> {
  const [catalog] = await db.select({ gameKind: schema.games.gameKind }).from(schema.games).where(eq(schema.games.id, gameId));
  if (catalog?.gameKind === "werewolf") {
    await releaseWerewolfOwner(db, gameId, ownerEpoch);
    return true;
  }
  const now = new Date().toISOString();
  if (catalog?.gameKind === "puzzler") {
    return db.transaction(async (tx) => {
      const [game] = await tx
        .select({ status: schema.games.status })
        .from(schema.games)
        .where(eq(schema.games.id, gameId))
        .for("update");
      if (!game || game.status !== "in_progress") return false;
      const closed = await tx
        .update(schema.gameRunOwners)
        .set({
          status: "expired",
          closedAt: now,
          expiresAt: now,
          failureReason: reason,
        })
        .where(
          and(
            eq(schema.gameRunOwners.gameId, gameId),
            eq(schema.gameRunOwners.ownerEpoch, ownerEpoch),
            eq(schema.gameRunOwners.status, "active"),
          ),
        )
        .returning({ ownerEpoch: schema.gameRunOwners.ownerEpoch });
      return closed.length === 1;
    });
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtext('influence.game-turn'),
        hashtext(${gameId})
      )
    `);
    const game = (await tx
      .select({ status: schema.games.status })
      .from(schema.games)
      .where(eq(schema.games.id, gameId))
      .for("no key update"))[0];
    if (!game || game.status !== "in_progress") return false;

    const execution = (await tx
      .select({ ownerEpoch: schema.gameExecutionStates.ownerEpoch })
      .from(schema.gameExecutionStates)
      .where(eq(schema.gameExecutionStates.gameId, gameId))
      .for("update"))[0];
    if (!execution || execution.ownerEpoch !== ownerEpoch) return false;

    const closed = await tx.update(schema.gameRunOwners)
      .set({
        status: "expired",
        closedAt: now,
        failureReason: reason,
      })
      .where(and(
        eq(schema.gameRunOwners.gameId, gameId),
        eq(schema.gameRunOwners.ownerEpoch, ownerEpoch),
        eq(schema.gameRunOwners.status, "active"),
      ))
      .returning({ ownerEpoch: schema.gameRunOwners.ownerEpoch });
    return closed.length === 1;
  });
}

async function transitionWaitingGameToInProgress(
  db: DrizzleDB,
  gameId: string,
  options: {
    owner?: { processId?: string; leaseMs?: number; ownerEpoch: string; ownerId: string };
  } = {},
): Promise<GameOwnerClaimResult | GameStartRequestResult> {
  const now = new Date();

  try {
    const claim = await db.transaction(async (tx) => {
      const admission = await checkGameStartAdmissionInTransaction(tx);
      if (!admission.ok) {
        return {
          ...admission,
          statusCode: admission.code === "deployment_admission_unavailable"
            ? 503 as const
            : 409 as const,
        };
      }

      const game = (await tx
        .select({
          status: schema.games.status,
          transcriptCaptureVersion: schema.games.transcriptCaptureVersion,
          formalSpeechCaptureVersion: schema.games.formalSpeechCaptureVersion,
          trackType: schema.games.trackType,
          config: schema.games.config,
        })
        .from(schema.games)
        .where(eq(schema.games.id, gameId))
        .for("no key update"))[0];
      if (!game) {
        return { ok: false as const, error: "Game not found", statusCode: 404 as const };
      }
      if (game.status !== "waiting") {
        return {
          ok: false as const,
          error: game.status === "in_progress"
            ? "Game is already running"
            : "Game can only be started from waiting status",
          statusCode: game.status === "in_progress" ? 409 as const : 400 as const,
        };
      }
      if (game.trackType === "free") {
        let manifest;
        try {
          manifest = resolveProviderManifestFromGameConfig(
            JSON.parse(game.config) as Record<string, unknown>,
          );
        } catch {
          return {
            ok: false as const,
            error: "Daily game provider configuration is unavailable",
            statusCode: 503 as const,
            code: "provider_admission_unavailable" as const,
            retryable: true,
          };
        }
        const providerAdmission = await checkDailyProviderAdmissionInTransaction(tx, manifest);
        if (!providerAdmission.ok) {
          return {
            ...providerAdmission,
            statusCode: providerAdmission.code === "provider_admission_unavailable"
              ? 503 as const
              : 409 as const,
          };
        }
      }

      const captureUpgrade = await bootstrapTranscriptCaptureAtFirstStart(tx, gameId, game);
      if (!captureUpgrade.ok) {
        return {
          ok: false as const,
          error: captureUpgrade.error,
          statusCode: 400 as const,
        };
      }

      await freezeWaitingRosterInTransaction(tx, {
        gameId,
        frozenAt: now.toISOString(),
      });
      const seats = await tx.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, gameId));
      const competitionRoster = await championshipGameRoster(tx, gameId);
      const parsedGameConfig = JSON.parse(game.config) as Record<string, unknown>;
      const customHostBilling = parseCustomHostBilling(parsedGameConfig);
      if (customHostBilling || (!competitionRoster && seats.some((s) => s.agentProfileId))) {
        await prelockGameCreditWalletsInTransaction(tx, {
          userIds: customHostBilling ? [customHostBilling.hostUserId] : [],
          agentProfileIds: competitionRoster ? [] : seats.map((s) => s.agentProfileId),
        });
      }
      if (customHostBilling) {
        await reserveCustomGameHostCreditsInTransaction(tx, {
          gameId,
          billing: customHostBilling,
        });
      }
      const sealedConfig = competitionRoster
        ? { ...competitionRoster.execution.influence, modelRouting: competitionRoster.modelRouting }
        : await sealRosterModelRouting(tx, parsedGameConfig, seats, undefined, {
            gameId,
            gameKind: "influence",
            playerCount: seats.length,
            fallbackUnfundedSeats: true,
            onSeatDowngraded: async (downgraded) => {
              for (const item of downgraded) {
                await tx
                  .update(schema.gamePlayers)
                  .set({ modelPreference: "default" })
                  .where(eq(schema.gamePlayers.id, item.seatId));
              }
            },
          });
      const frozenCrossGameMemoryBySeat = competitionRoster
        ? new Map<string, string>()
        : await buildFrozenCrossGameMemoryBySeat(tx, {
            gameKind: "influence",
            seats,
          });
      for (const seat of seats) {
        const { model: _oldModel, crossGameMemory: _oldMemory, ...settings } = JSON.parse(seat.agentConfig);
        const crossGameMemory = frozenCrossGameMemoryBySeat.get(seat.id);
        await tx
          .update(schema.gamePlayers)
          .set({
            agentConfig: JSON.stringify(
              crossGameMemory ? { ...settings, crossGameMemory } : settings,
            ),
          })
          .where(eq(schema.gamePlayers.id, seat.id));
      }
      const updated = await tx.update(schema.games)
        .set({
          status: "in_progress",
          config: JSON.stringify(sealedConfig),
          startedAt: now.toISOString(),
        })
        .where(and(eq(schema.games.id, gameId), eq(schema.games.status, "waiting")))
        .returning({ id: schema.games.id });

      if (updated.length === 0) throw new GameOwnerTransitionError(
        "Game start state changed while the roster was freezing.",
        "invalid_state",
      );

      if (JSON.parse(game.config).audioMode === true) await freezeLiveVoices(tx,gameId);
      await queueEpisodeCopy(tx, gameId);

      if (options.owner) {
        await tx.insert(schema.gameRunOwners)
          .values({
            id: options.owner.ownerId,
            gameId,
            ownerEpoch: options.owner.ownerEpoch,
            processId: options.owner.processId ?? process.pid.toString(),
            expiresAt: ownerExpiresAt(now, options.owner.leaseMs),
          });
        return { ok: true as const, claim: { ownerEpoch: options.owner.ownerEpoch } };
      }
      return { ok: true as const };
    });
    return claim;
  } catch (error) {
    if (error instanceof FrontierSeatBillingError) {
      const mappedCode =
        error.code === "credit_account_paused"
        || error.code === "operator_exemption_revoked"
        || error.code === "insufficient_credits"
          ? error.code
          : error.status === 402
            ? "insufficient_credits"
            : undefined;
      return {
        ok: false,
        error: error.message,
        statusCode: error.status,
        code: mappedCode,
        retryable: false,
      };
    }
    if (error instanceof GameModelRoutingError) return { ok: false, error: error.message, statusCode: 400, code: "rated_roster_invalid", retryable: false };
    const freezeError = toRosterFreezeError(error);
    if (error instanceof GameOwnerTransitionError) {
      return {
        ok: false,
        error: error.message,
        statusCode: 409,
        code: error.code,
        retryable: false,
      };
    }
    if (!freezeError) {
      return {
        ok: false,
        error: "New game starts are temporarily unavailable",
        statusCode: 503,
        code: "deployment_admission_unavailable",
        retryable: true,
      };
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Failed to acquire game owner",
      statusCode: freezeError.code === "rated_roster_invalid"
        ? 400
        : 409,
      code: freezeError.code,
      reason: freezeError.reason,
      retryable: false,
    };
  }
}

/**
 * Persist a valid start command without acquiring a durable game owner. The
 * execution worker will observe this in-progress game and claim its own
 * fenced per-game lease.
 */
export async function requestGameStart(
  db: DrizzleDB,
  gameId: string,
): Promise<GameStartRequestResult> {
  return withCloudGameLaunch(
    gameId,
    "game_start",
    () => transitionWaitingGameToInProgress(db, gameId),
    (res) => res.ok,
  );
}

/** Internal worker-only transition used by deterministic tests and simulations. */
export async function acquireGameRunOwner(
  db: DrizzleDB,
  gameId: string,
  options: { processId?: string; leaseMs?: number } = {},
): Promise<GameOwnerClaimResult> {
  const result = await transitionWaitingGameToInProgress(db, gameId, {
    owner: {
      ownerEpoch: randomUUID(),
      ownerId: randomUUID(),
      processId: options.processId,
      leaseMs: options.leaseMs,
    },
  });
  if (!result.ok) return result;
  if (!("claim" in result)) throw new Error("Game owner transition completed without an owner claim");
  return result;
}

type FirstStartCaptureGame = {
  transcriptCaptureVersion: number;
  formalSpeechCaptureVersion: number;
};

/**
 * Locked first-start only: upgrade a pre-deployment waiting game to current
 * transcript/formal-speech capture versions when absence checks prove no
 * gameplay, transcript, checkpoint, run owner, settlement, or result exists.
 * Ambiguous waiting records fail start rather than becoming live version-0 games.
 */
async function bootstrapTranscriptCaptureAtFirstStart(
  tx: DrizzleTransaction,
  gameId: string,
  game: FirstStartCaptureGame,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const currentTranscript = game.transcriptCaptureVersion === TRANSCRIPT_CAPTURE_VERSION;
  const currentFormal = game.formalSpeechCaptureVersion === FORMAL_SPEECH_CAPTURE_VERSION;

  if (currentTranscript && currentFormal) {
    // Ensure state row exists for current-capture games created before state stamping.
    const existingState = (await tx
      .select({ gameId: schema.gameTranscriptStates.gameId })
      .from(schema.gameTranscriptStates)
      .where(eq(schema.gameTranscriptStates.gameId, gameId))
      .limit(1))[0];
    if (!existingState) {
      await tx.insert(schema.gameTranscriptStates).values(
        initialGameTranscriptStateValues(gameId, TRANSCRIPT_CAPTURE_VERSION),
      );
    }
    return { ok: true };
  }

  // Partial / non-zero non-current versions are ambiguous — fail closed.
  if (
    game.transcriptCaptureVersion !== 0
    || game.formalSpeechCaptureVersion !== 0
  ) {
    return {
      ok: false,
      error:
        "Game capture versions are incomplete or unsupported for start; refuse to upgrade ambiguous waiting game",
    };
  }

  const evidence = await loadPreStartCaptureEvidence(tx, gameId);
  if (evidence.hasAny) {
    return {
      ok: false,
      error:
        "Pre-deployment waiting game has prior gameplay, transcript, checkpoint, run, settlement, or result evidence; refuse capture upgrade",
    };
  }

  await tx.update(schema.games)
    .set({
      transcriptCaptureVersion: TRANSCRIPT_CAPTURE_VERSION,
      formalSpeechCaptureVersion: FORMAL_SPEECH_CAPTURE_VERSION,
    })
    .where(eq(schema.games.id, gameId));

  await tx.insert(schema.gameTranscriptStates).values(
    initialGameTranscriptStateValues(gameId, TRANSCRIPT_CAPTURE_VERSION),
  );

  return { ok: true };
}

async function loadPreStartCaptureEvidence(
  tx: DrizzleTransaction,
  gameId: string,
): Promise<{ hasAny: boolean }> {
  const [eventRow] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.gameEvents)
    .where(eq(schema.gameEvents.gameId, gameId));
  const [transcriptRow] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.transcripts)
    .where(eq(schema.transcripts.gameId, gameId));
  const [checkpointRow] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.gameCheckpoints)
    .where(eq(schema.gameCheckpoints.gameId, gameId));
  const [ownerRow] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.gameRunOwners)
    .where(eq(schema.gameRunOwners.gameId, gameId));
  const [settlementRow] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.gameCompletionSettlements)
    .where(eq(schema.gameCompletionSettlements.gameId, gameId));
  const [resultRow] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.gameResults)
    .where(eq(schema.gameResults.gameId, gameId));
  const [stateRow] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.gameTranscriptStates)
    .where(eq(schema.gameTranscriptStates.gameId, gameId));

  const counts = [
    eventRow?.n ?? 0,
    transcriptRow?.n ?? 0,
    checkpointRow?.n ?? 0,
    ownerRow?.n ?? 0,
    settlementRow?.n ?? 0,
    resultRow?.n ?? 0,
    stateRow?.n ?? 0,
  ];
  return { hasAny: counts.some((n) => n > 0) };
}

export async function acquireRecoveryGameRunOwner(
  db: DrizzleDB,
  gameId: string,
  checkpointEventSequence: number,
  options: {
    processId?: string;
    leaseMs?: number;
  } = {},
): Promise<GameOwnerClaimResult> {
  const now = new Date();
  const ownerEpoch = randomUUID();
  const ownerId = randomUUID();

  try {
    const claim = await db.transaction(async (tx) => {
      const admission = await checkRecoveryAdmissionInTransaction(tx);
      if (!admission.ok) {
        return {
          ...admission,
          statusCode: admission.code === "deployment_admission_unavailable"
            ? 503 as const
            : 409 as const,
        };
      }

      const game = (await tx
        .select({ status: schema.games.status })
        .from(schema.games)
        .where(eq(schema.games.id, gameId))
        .for("no key update"))[0];

      if (!game) {
        return { ok: false as const, error: "Game not found", statusCode: 404 as const };
      }
      if (game.status !== "suspended") {
        return {
          ok: false as const,
          error: "Game can only be recovered from suspended status",
          statusCode: game.status === "in_progress" ? 409 as const : 400 as const,
        };
      }

      const activeOwner = (await tx
        .select({ ownerEpoch: schema.gameRunOwners.ownerEpoch })
        .from(schema.gameRunOwners)
        .where(and(
          eq(schema.gameRunOwners.gameId, gameId),
          eq(schema.gameRunOwners.status, "active"),
        ))
        .limit(1))[0];
      if (activeOwner) {
        return { ok: false as const, error: "Game already has an active owner", statusCode: 409 as const };
      }

      const updated = await tx.update(schema.games)
        .set({
          status: "in_progress",
          startedAt: now.toISOString(),
          endedAt: null,
        })
        .where(and(eq(schema.games.id, gameId), eq(schema.games.status, "suspended")))
        .returning({ id: schema.games.id });

      if (updated.length === 0) {
        return { ok: false as const, error: "Game recovery state changed", statusCode: 409 as const };
      }

      await tx.insert(schema.gameRunOwners)
        .values({
          id: ownerId,
          gameId,
          ownerEpoch,
          processId: options.processId ?? process.pid.toString(),
          expiresAt: ownerExpiresAt(now, options.leaseMs),
          lastPersistedEventSequence: checkpointEventSequence,
        });

      return { ok: true as const, claim: { ownerEpoch } };
    });
    return claim;
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Failed to acquire recovery owner",
      statusCode: 409,
    };
  }
}

export async function markOwnerStartupFailed(
  db: DrizzleDB,
  gameId: string,
  ownerEpoch: string,
  errorMessage: string,
): Promise<OwnerStartupFailureResult> {
  const now = new Date().toISOString();
  await db.transaction(async (tx) => {
    const game = (await tx.select({ status: schema.games.status, config: schema.games.config }).from(schema.games)
      .where(eq(schema.games.id, gameId)).for("no key update"))[0];
    if (!game || game.status !== "in_progress") {
      throw new GameOwnerTransitionError(
        "The game is no longer in an owned startup state.",
        "invalid_state",
      );
    }

    const owner = (await tx.select({
      status: schema.gameRunOwners.status,
      lastPersistedEventSequence: schema.gameRunOwners.lastPersistedEventSequence,
    }).from(schema.gameRunOwners).where(and(
      eq(schema.gameRunOwners.gameId, gameId),
      eq(schema.gameRunOwners.ownerEpoch, ownerEpoch),
    )).for("no key update"))[0];
    if (owner?.status !== "active" || owner.lastPersistedEventSequence !== 0) {
      throw new GameOwnerTransitionError(
        `Owner epoch ${ownerEpoch} is no longer the active pre-play startup owner.`,
        "stale_owner",
      );
    }

    const firstEvent = (await tx.select({ sequence: schema.gameEvents.sequence })
      .from(schema.gameEvents)
      .where(eq(schema.gameEvents.gameId, gameId))
      .limit(1))[0];
    const settlement = (await tx.select({ id: schema.gameCompletionSettlements.id })
      .from(schema.gameCompletionSettlements)
      .where(eq(schema.gameCompletionSettlements.gameId, gameId))
      .limit(1))[0];
    const execution = (await tx.select({ gameId: schema.gameExecutionStates.gameId })
      .from(schema.gameExecutionStates)
      .where(eq(schema.gameExecutionStates.gameId, gameId))
      .limit(1))[0];
    if (firstEvent || settlement || execution) {
      throw new GameOwnerTransitionError(
        `Owner epoch ${ownerEpoch} has durable game authority and cannot return to waiting.`,
        "stale_owner",
      );
    }

    const closed = await tx.update(schema.gameRunOwners)
      .set({
        status: "closed",
        closedAt: now,
        kernelHealth: "degraded",
        failureReason: errorMessage,
      })
      .where(and(
        eq(schema.gameRunOwners.gameId, gameId),
        eq(schema.gameRunOwners.ownerEpoch, ownerEpoch),
        eq(schema.gameRunOwners.status, "active"),
        eq(schema.gameRunOwners.lastPersistedEventSequence, 0),
      ))
      .returning({ ownerEpoch: schema.gameRunOwners.ownerEpoch });
    if (closed.length !== 1) {
      throw new GameOwnerTransitionError(
        `Owner epoch ${ownerEpoch} is no longer the active pre-play startup owner.`,
        "stale_owner",
      );
    }

    const config = JSON.parse(game.config) as Record<string, unknown>;
    if (config.modelRouting) {
      const routing = { ...(config.modelRouting as Record<string, unknown>) };
      delete routing.contestants;
      delete routing.frozenRoutes;
      config.modelRouting = routing;
    }
    const returned = await tx.update(schema.games)
      .set({ status: "waiting", startedAt: null, config: JSON.stringify(config) })
      .where(and(eq(schema.games.id, gameId), eq(schema.games.status, "in_progress")))
      .returning({ id: schema.games.id });
    if (returned.length !== 1) {
      throw new GameOwnerTransitionError(
        "The game is no longer in the startup state owned by this epoch.",
        "invalid_state",
      );
    }
    await tx.delete(schema.competitionRatingSnapshots)
      .where(eq(schema.competitionRatingSnapshots.gameId, gameId));
  });

  try {
    await db.transaction((tx) => projectWaitingOwnedRosterInTransaction(tx, gameId, {
      allowHouseNameCollisions: true,
    }));
    return { rosterDisposition: "reconciled" };
  } catch (error) {
    return {
      rosterDisposition: "repair_required",
      reconciliationError: {
        message: error instanceof Error ? error.message : String(error),
        ...(error instanceof OwnedSeatProjectionError && {
          code: error.code,
          reason: error.reason,
        }),
      },
    };
  }
}

export async function assertOwnerActive(
  db: DrizzleDB,
  gameId: string,
  ownerEpoch: string,
): Promise<void> {
  const owner = (await db
    .select({
      status: schema.gameRunOwners.status,
      expiresAt: schema.gameRunOwners.expiresAt,
    })
    .from(schema.gameRunOwners)
    .where(and(
      eq(schema.gameRunOwners.gameId, gameId),
      eq(schema.gameRunOwners.ownerEpoch, ownerEpoch),
    )))[0];

  if (!owner) {
    throw new Error(`No durable owner for game ${gameId}`);
  }
  if (owner.status !== "active") {
    throw new Error(`Owner epoch ${ownerEpoch} is ${owner.status}`);
  }
  if (owner.expiresAt && new Date(owner.expiresAt).getTime() <= Date.now()) {
    throw new Error(`Owner epoch ${ownerEpoch} expired`);
  }
}

export async function renewGameRunOwner(
  db: DrizzleDB,
  gameId: string,
  ownerEpoch: string,
  options: { leaseMs?: number } = {},
): Promise<void> {
  await assertOwnerActive(db, gameId, ownerEpoch);
  const now = new Date();
  const updated = await db.update(schema.gameRunOwners)
    .set({
      heartbeatAt: now.toISOString(),
      expiresAt: ownerExpiresAt(now, options.leaseMs),
    })
    .where(and(
      eq(schema.gameRunOwners.gameId, gameId),
      eq(schema.gameRunOwners.ownerEpoch, ownerEpoch),
      eq(schema.gameRunOwners.status, "active"),
    ))
    .returning({ ownerEpoch: schema.gameRunOwners.ownerEpoch });
  if (updated.length === 0) {
    throw new Error(`Owner epoch ${ownerEpoch} could not be renewed`);
  }
}

export async function revokeActiveGameRunOwner(
  db: DrizzleDB,
  gameId: string,
  reason: string,
): Promise<void> {
  const now = new Date().toISOString();
  await db.update(schema.gameRunOwners)
    .set({
      status: "revoked",
      revokedAt: now,
      kernelHealth: "suspended",
      failureReason: reason,
    })
    .where(and(eq(schema.gameRunOwners.gameId, gameId), eq(schema.gameRunOwners.status, "active")));
}

export async function closeGameRunOwner(
  db: DrizzleDB,
  gameId: string,
  ownerEpoch: string,
): Promise<void> {
  const now = new Date().toISOString();
  const updated = await db.update(schema.gameRunOwners)
    .set({
      status: "closed",
      closedAt: now,
    })
    .where(and(
      eq(schema.gameRunOwners.gameId, gameId),
      eq(schema.gameRunOwners.ownerEpoch, ownerEpoch),
      eq(schema.gameRunOwners.status, "active"),
    ))
    .returning({ ownerEpoch: schema.gameRunOwners.ownerEpoch });
  if (updated.length === 0) {
    throw new Error(`Owner epoch ${ownerEpoch} could not be closed`);
  }
}

export async function markGameSuspended(
  db: DrizzleDB,
  gameId: string,
  reason: string,
  details?: Record<string, unknown>,
): Promise<void> {
  const now = new Date().toISOString();
  await db.transaction(async (tx) => {
    await tx.update(schema.gameRunOwners)
      .set({
        status: "expired",
        closedAt: now,
        kernelHealth: "suspended",
        failureReason: reason,
        failureDetails: details,
      })
      .where(and(eq(schema.gameRunOwners.gameId, gameId), eq(schema.gameRunOwners.status, "active")));

    await tx.update(schema.games)
      .set({
        status: "suspended",
        endedAt: now,
      })
      .where(and(eq(schema.games.id, gameId), eq(schema.games.status, "in_progress")));
  });
}

export async function suspendClaimedRecoveryOwner(
  db: DrizzleDB,
  gameId: string,
  ownerEpoch: string,
  reason: string,
): Promise<boolean> {
  const now = new Date().toISOString();
  return db.transaction(async (tx) => {
    const closed = await tx.update(schema.gameRunOwners)
      .set({
        status: "expired",
        closedAt: now,
        kernelHealth: "suspended",
        failureReason: reason,
      })
      .where(and(
        eq(schema.gameRunOwners.gameId, gameId),
        eq(schema.gameRunOwners.ownerEpoch, ownerEpoch),
        eq(schema.gameRunOwners.status, "active"),
      ))
      .returning({ ownerEpoch: schema.gameRunOwners.ownerEpoch });
    if (closed.length === 0) return false;

    await tx.update(schema.games)
      .set({ status: "suspended", endedAt: now })
      .where(and(
        eq(schema.games.id, gameId),
        eq(schema.games.status, "in_progress"),
      ));
    return true;
  });
}
