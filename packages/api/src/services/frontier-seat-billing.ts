import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import {
  CUSTOM_GAME_RECOVERY_GRACE_HOURS,
  computeEarlyExitRebateCredits,
  modelPricingTier,
  quoteFrontierSeatCredits,
  type GameModelRouting,
  type ModelPreference,
} from "@influence/engine/game-model-routing";
import { replayWerewolf } from "@influence/engine/werewolf";
import { schema, type DrizzleDB } from "../db/index.js";
import { userHasAnyRole } from "../db/rbac.js";
import { getPersistedGameEvents } from "./game-event-read-model.js";
import { purgeGameMemoryIndex } from "./game-memory-index.js";
import { getPersistedGameProjection } from "./game-projection-read-model.js";
import {
  HouseCreditsError,
  refundHouseCredits,
  reserveHouseCredits,
  settleHouseCredits,
} from "./house-credits.js";
import { hasActiveGameMasterSubscription } from "./stripe-billing.js";
import { readModelPolicy } from "./model-policy-settings.js";

type BillingTx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

export const FRONTIER_SEAT_RESERVATION_REASON = "frontier_seat" as const;
export const CUSTOM_GAME_HOST_RESERVATION_REASON = "custom_game_host" as const;

export function frontierSeatReservationId(gameId: string, seatId: string): string {
  return `frontier-seat:${gameId}:${seatId}`;
}

export function customGameHostReservationId(gameId: string): string {
  return `custom-host:${gameId}`;
}

export interface CustomHostBillingMetadata {
  version: 1;
  hostUserId: string;
  gameKind: "influence" | "werewolf";
  playerCount: number;
  quotedCredits: number;
  operatorExempt: boolean;
}

export function parseCustomHostBilling(
  config: Record<string, unknown>,
): CustomHostBillingMetadata | null {
  const raw = config.customHostBilling;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    record.version !== 1 ||
    typeof record.hostUserId !== "string" ||
    (record.gameKind !== "influence" && record.gameKind !== "werewolf") ||
    typeof record.playerCount !== "number" ||
    !Number.isSafeInteger(record.playerCount) ||
    typeof record.quotedCredits !== "number" ||
    !Number.isSafeInteger(record.quotedCredits) ||
    record.quotedCredits < 0 ||
    typeof record.operatorExempt !== "boolean"
  ) {
    return null;
  }
  return {
    version: 1,
    hostUserId: record.hostUserId,
    gameKind: record.gameKind,
    playerCount: record.playerCount,
    quotedCredits: record.quotedCredits,
    operatorExempt: record.operatorExempt,
  };
}

export interface FrontierSeatInput {
  id: string;
  agentProfileId?: string | null;
  modelPreference?: ModelPreference;
}

export interface ReservedFrontierSeat {
  reservationId: string;
  seatId: string;
  userId: string;
  catalogId: string;
  credits: number;
}

export interface DowngradedFrontierSeat {
  seatId: string;
  userId: string;
  requestedCatalogId: string;
  reason: "insufficient_credits" | "subscription_required" | "operator_only" | "excluded_by_lobby";
}

export interface FrontierSeatReservationResult {
  resolvedSeats: Array<FrontierSeatInput & { modelPreference: ModelPreference }>;
  reserved: ReservedFrontierSeat[];
  downgraded: DowngradedFrontierSeat[];
}

export class FrontierSeatBillingError extends Error {
  constructor(
    message: string,
    public readonly status: 402 | 403 = 402,
  ) {
    super(message);
    this.name = "FrontierSeatBillingError";
  }
}

/**
 * Reserves House Credits for a self-serve custom game host atomically at the
 * game-start boundary. Operators (`admin`/`sysop`) and zero-credit games are
 * exempt. Throws `FrontierSeatBillingError(..., 402)` if the host lacks credits.
 */
export async function reserveCustomGameHostCreditsInTransaction(
  tx: BillingTx,
  input: {
    gameId: string;
    billing: CustomHostBillingMetadata;
  },
): Promise<{ reserved: boolean; reservationId: string | null; credits: number }> {
  if (input.billing.operatorExempt || input.billing.quotedCredits <= 0) {
    return { reserved: false, reservationId: null, credits: 0 };
  }
  const privileged = await userHasAnyRole(tx, input.billing.hostUserId, [
    "admin",
    "sysop",
  ]);
  if (privileged) {
    return { reserved: false, reservationId: null, credits: 0 };
  }

  const reservationId = customGameHostReservationId(input.gameId);
  try {
    await reserveHouseCredits(tx, {
      reservationId,
      userId: input.billing.hostUserId,
      amount: input.billing.quotedCredits,
      reason: CUSTOM_GAME_HOST_RESERVATION_REASON,
      description: `Custom ${input.billing.gameKind} game hosting (${input.billing.playerCount} players)`,
      metadata: {
        gameId: input.gameId,
        activeGameId: input.gameId,
        gameKind: input.billing.gameKind,
        playerCount: input.billing.playerCount,
      },
    });
    return {
      reserved: true,
      reservationId,
      credits: input.billing.quotedCredits,
    };
  } catch (error) {
    if (error instanceof HouseCreditsError && error.code === "insufficient_credits") {
      throw new FrontierSeatBillingError(error.message, 402);
    }
    throw error;
  }
}

/**
 * Resolves model entitlements and reserves House Credits for Frontier model seats
 * atomically at the game-start boundary.
 *
 * - Game-level operator `policy.overrides` are never charged to seat owners.
 * - House bots (no `agentProfileId`) and `admin`/`sysop` accounts are never charged.
 * - When `fallbackUnfundedSeats` is true (e.g. shared lobbies & Daily Free draws),
 *   a seat whose owner lacks credits or an active Game Master Pass falls back to
 *   `"default"` instead of blocking the game for every other player.
 */
export async function reserveFrontierSeatsInTransaction(
  tx: BillingTx,
  input: {
    gameId: string;
    gameKind: "influence" | "werewolf";
    playerCount: number;
    policy: GameModelRouting;
    seats: readonly FrontierSeatInput[];
    fallbackUnfundedSeats?: boolean;
  },
): Promise<FrontierSeatReservationResult> {
  const fallback = input.fallbackUnfundedSeats ?? false;
  const resolvedSeats: Array<FrontierSeatInput & { modelPreference: ModelPreference }> = [];
  const reserved: ReservedFrontierSeat[] = [];
  const downgraded: DowngradedFrontierSeat[] = [];
  const { tierOverrides } = await readModelPolicy(tx);

  // Process seats in deterministic ID order so credit wallet locks never deadlock.
  const orderedSeats = [...input.seats].sort((a, b) => a.id.localeCompare(b.id));
  const resolvedById = new Map<string, ModelPreference>();

  for (const seat of orderedSeats) {
    const preference: ModelPreference = seat.modelPreference ?? "default";
    if (
      Object.hasOwn(input.policy.overrides, seat.id) ||
      !seat.agentProfileId ||
      preference === "default"
    ) {
      resolvedById.set(seat.id, preference);
      continue;
    }

    const [profile] = await tx
      .select({ userId: schema.agentProfiles.userId })
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, seat.agentProfileId));
    if (!profile) {
      throw new FrontierSeatBillingError("A contestant profile is no longer available", 403);
    }

    if (input.policy.excludedCatalogIds.includes(preference.catalogId)) {
      if (fallback) {
        resolvedById.set(seat.id, "default");
        downgraded.push({
          seatId: seat.id,
          userId: profile.userId,
          requestedCatalogId: preference.catalogId,
          reason: "excluded_by_lobby",
        });
        continue;
      }
      throw new FrontierSeatBillingError(`Model ${preference.catalogId} is excluded from this game`, 403);
    }

    const privileged = await userHasAnyRole(tx, profile.userId, ["admin", "sysop"]);
    if (privileged) {
      resolvedById.set(seat.id, preference);
      continue;
    }

    const tier = modelPricingTier(preference.catalogId, tierOverrides);
    if (tier === "free") {
      resolvedById.set(seat.id, preference);
      continue;
    }

    if (tier === "operator") {
      if (fallback) {
        resolvedById.set(seat.id, "default");
        downgraded.push({
          seatId: seat.id,
          userId: profile.userId,
          requestedCatalogId: preference.catalogId,
          reason: "operator_only",
        });
        continue;
      }
      throw new FrontierSeatBillingError("This model is available to admins and sysops only", 403);
    }

    if (tier === "pro_included") {
      const hasPass = await hasActiveGameMasterSubscription(tx, profile.userId);
      if (hasPass) {
        resolvedById.set(seat.id, preference);
        continue;
      }
      if (fallback) {
        resolvedById.set(seat.id, "default");
        downgraded.push({
          seatId: seat.id,
          userId: profile.userId,
          requestedCatalogId: preference.catalogId,
          reason: "subscription_required",
        });
        continue;
      }
      throw new FrontierSeatBillingError("This model requires Game Master Pass", 403);
    }

    // tier === "frontier"
    const credits = quoteFrontierSeatCredits({
      catalogId: preference.catalogId,
      gameKind: input.gameKind,
      playerCount: input.playerCount,
      overrides: tierOverrides,
    });
    if (credits <= 0) {
      resolvedById.set(seat.id, preference);
      continue;
    }

    const reservationId = frontierSeatReservationId(input.gameId, seat.id);
    try {
      await reserveHouseCredits(tx, {
        reservationId,
        userId: profile.userId,
        amount: credits,
        reason: FRONTIER_SEAT_RESERVATION_REASON,
        description: `Frontier model seat (${preference.catalogId}, ${input.playerCount}p ${input.gameKind})`,
        metadata: {
          gameId: input.gameId,
          activeGameId: input.gameId,
          gameKind: input.gameKind,
          seatId: seat.id,
          agentProfileId: seat.agentProfileId,
          catalogId: preference.catalogId,
          playerCount: input.playerCount,
        },
      });
      resolvedById.set(seat.id, preference);
      reserved.push({
        reservationId,
        seatId: seat.id,
        userId: profile.userId,
        catalogId: preference.catalogId,
        credits,
      });
    } catch (error) {
      if (error instanceof HouseCreditsError && error.code === "insufficient_credits") {
        if (fallback) {
          resolvedById.set(seat.id, "default");
          downgraded.push({
            seatId: seat.id,
            userId: profile.userId,
            requestedCatalogId: preference.catalogId,
            reason: "insufficient_credits",
          });
          continue;
        }
        throw new FrontierSeatBillingError(error.message, 402);
      }
      throw error;
    }
  }

  for (const seat of input.seats) {
    resolvedSeats.push({
      ...seat,
      modelPreference: resolvedById.get(seat.id) ?? seat.modelPreference ?? "default",
    });
  }

  return { resolvedSeats, reserved, downgraded };
}

async function listOpenGameCreditReservations(tx: BillingTx, gameId: string) {
  const frontierPrefix = `frontier-seat:${gameId}:`;
  const hostReservationId = customGameHostReservationId(gameId);
  return tx
    .select()
    .from(schema.creditReservations)
    .where(
      and(
        eq(schema.creditReservations.state, "reserved"),
        inArray(schema.creditReservations.reason, [
          FRONTIER_SEAT_RESERVATION_REASON,
          CUSTOM_GAME_HOST_RESERVATION_REASON,
        ]),
        or(
          sql`${schema.creditReservations.metadata}->>'activeGameId' = ${gameId}`,
          and(
            sql`NOT (${schema.creditReservations.metadata} ? 'activeGameId')`,
            or(
              sql`starts_with(${schema.creditReservations.id}, ${frontierPrefix})`,
              eq(schema.creditReservations.id, hostReservationId),
            ),
          ),
        ),
      ),
    )
    .orderBy(asc(schema.creditReservations.id));
}

async function extractInfluenceRoundOneEliminatedIds(
  tx: BillingTx,
  gameId: string,
): Promise<Set<string>> {
  const rows = await tx
    .select({
      envelope: schema.gameEvents.envelope,
    })
    .from(schema.gameEvents)
    .where(
      and(
        eq(schema.gameEvents.gameId, gameId),
        eq(schema.gameEvents.eventType, "player.eliminated"),
      ),
    )
    .orderBy(asc(schema.gameEvents.sequence));

  const earlyExits = new Set<string>();
  for (const row of rows) {
    const payload =
      row.envelope.payload && typeof row.envelope.payload === "object"
        ? (row.envelope.payload as Record<string, unknown>)
        : null;
    if (!payload || typeof payload.playerId !== "string") continue;
    const eliminatedRound =
      typeof payload.eliminatedRound === "number"
        ? payload.eliminatedRound
        : typeof row.envelope.round === "number"
          ? row.envelope.round
          : null;
    if (eliminatedRound === 1) {
      earlyExits.add(payload.playerId);
    }
  }
  return earlyExits;
}

async function extractWerewolfNightOneKilledIds(
  tx: BillingTx,
  gameId: string,
): Promise<Set<string>> {
  const rows = await tx
    .select({
      event: schema.werewolfEvents.event,
    })
    .from(schema.werewolfEvents)
    .where(eq(schema.werewolfEvents.gameId, gameId))
    .orderBy(asc(schema.werewolfEvents.sequence));

  let currentDay = 1;
  const earlyExits = new Set<string>();
  for (const row of rows) {
    const ev = row.event;
    if (ev.type === "werewolf.phase_started") {
      currentDay = ev.payload.day;
    } else if (ev.type === "werewolf.night_resolved" && currentDay === 1) {
      if (ev.payload.killedId) earlyExits.add(ev.payload.killedId);
      const snipeKilledId = ev.payload.snipe?.killedId ?? null;
      if (snipeKilledId) earlyExits.add(snipeKilledId);
    }
  }
  return earlyExits;
}

/**
 * Settles all open House Credit reservations (`custom_game_host` and `frontier_seat`)
 * for a completed game inside the canonical completion transaction.
 *
 * - Custom game hosting reservations settle in full (`rebateCredits = 0`).
 * - Frontier seat reservations apply the 50% Early-Exit Rebate strictly from
 *   canonical Round-1 Influence / Night-1 Werewolf elimination events.
 */
export async function settleFrontierSeatsOnGameCompleted(
  tx: BillingTx,
  input: {
    gameId: string;
    gameKind: "influence" | "werewolf";
  },
): Promise<{
  settledCount: number;
  rebatedCount: number;
  totalRebatedCredits: number;
}> {
  const reservations = await listOpenGameCreditReservations(tx, input.gameId);
  if (reservations.length === 0) {
    return { settledCount: 0, rebatedCount: 0, totalRebatedCredits: 0 };
  }

  const hasFrontierSeats = reservations.some(
    (r) => r.reason === FRONTIER_SEAT_RESERVATION_REASON,
  );
  const earlyExitSeatIds = hasFrontierSeats
    ? input.gameKind === "werewolf"
      ? await extractWerewolfNightOneKilledIds(tx, input.gameId)
      : await extractInfluenceRoundOneEliminatedIds(tx, input.gameId)
    : new Set<string>();

  const prefix = `frontier-seat:${input.gameId}:`;
  let settledCount = 0;
  let rebatedCount = 0;
  let totalRebatedCredits = 0;

  for (const reservation of reservations) {
    const metadata =
      reservation.metadata && typeof reservation.metadata === "object"
        ? (reservation.metadata as Record<string, unknown>)
        : {};

    if (reservation.reason === CUSTOM_GAME_HOST_RESERVATION_REASON) {
      const result = await settleHouseCredits(tx, {
        reservationId: reservation.id,
        userId: reservation.userId,
        rebateCredits: 0,
        metadata: {
          gameId: input.gameId,
          gameKind: input.gameKind,
        },
      });
      if (result.changed) {
        settledCount += 1;
      }
      continue;
    }

    const seatId =
      typeof metadata.seatId === "string"
        ? metadata.seatId
        : reservation.id.startsWith(prefix)
          ? reservation.id.slice(prefix.length)
          : "";
    const earlyExit = seatId.length > 0 && earlyExitSeatIds.has(seatId);
    const rebateCredits = earlyExit
      ? computeEarlyExitRebateCredits(reservation.totalCredits)
      : 0;

    const result = await settleHouseCredits(tx, {
      reservationId: reservation.id,
      userId: reservation.userId,
      rebateCredits,
      rebateDescription: earlyExit
        ? input.gameKind === "werewolf"
          ? `Night-1 Early-Exit Rebate (50% of ${reservation.totalCredits} cr)`
          : `Round-1 Early-Exit Rebate (50% of ${reservation.totalCredits} cr)`
        : undefined,
      metadata: {
        gameId: input.gameId,
        gameKind: input.gameKind,
        seatId,
        earlyExit,
      },
    });
    if (result.changed) {
      settledCount += 1;
      if (rebateCredits > 0) {
        rebatedCount += 1;
        totalRebatedCredits += rebateCredits;
      }
    }
  }

  return { settledCount, rebatedCount, totalRebatedCredits };
}

/**
 * Transfers open game credit reservations (`custom_game_host` and `frontier_seat`)
 * from a failed game to its operator-initiated replacement retry without refunding
 * prematurely — so the operator can fix & restart the game, and credits settle when
 * the retried game completes (or refund 100% if the retried game is later cancelled).
 */
export async function transferGameCreditReservationsOnRetry(
  tx: BillingTx,
  input: {
    originalGameId: string;
    replacementGameId: string;
    seatIdMap: ReadonlyMap<string, string>;
  },
): Promise<{ transferredCount: number }> {
  const reservations = await listOpenGameCreditReservations(tx, input.originalGameId);
  if (reservations.length === 0) {
    return { transferredCount: 0 };
  }

  let transferredCount = 0;
  for (const reservation of reservations) {
    const currentMetadata =
      reservation.metadata && typeof reservation.metadata === "object"
        ? (reservation.metadata as Record<string, unknown>)
        : {};
    const nextMetadata: Record<string, unknown> = {
      ...currentMetadata,
      activeGameId: input.replacementGameId,
      retriedFromGameId: input.originalGameId,
    };
    if (
      reservation.reason === FRONTIER_SEAT_RESERVATION_REASON &&
      typeof currentMetadata.seatId === "string"
    ) {
      const remapped = input.seatIdMap.get(currentMetadata.seatId);
      if (remapped) {
        nextMetadata.seatId = remapped;
      }
    }

    await tx
      .update(schema.creditReservations)
      .set({ metadata: nextMetadata })
      .where(eq(schema.creditReservations.id, reservation.id));
    transferredCount += 1;
  }

  return { transferredCount };
}

/**
 * Refunds 100% of all open game credit reservations (`custom_game_host` and
 * `frontier_seat`) when a game is explicitly voided/cancelled or exceeds the
 * 24-hour suspended operator recovery window.
 */
export async function refundFrontierSeatsOnGameCancelled(
  tx: BillingTx,
  input: {
    gameId: string;
    reason: string;
  },
): Promise<{ refundedCount: number; totalRefundedCredits: number }> {
  const reservations = await listOpenGameCreditReservations(tx, input.gameId);
  if (reservations.length === 0) {
    return { refundedCount: 0, totalRefundedCredits: 0 };
  }

  let refundedCount = 0;
  let totalRefundedCredits = 0;

  for (const reservation of reservations) {
    const result = await refundHouseCredits(tx, {
      reservationId: reservation.id,
      userId: reservation.userId,
      description: `100% refund for incomplete game (${input.reason})`,
      metadata: {
        gameId: input.gameId,
        reason: input.reason,
      },
    });
    if (result.refunded) {
      refundedCount += 1;
      totalRefundedCredits += reservation.totalCredits;
    }
  }

  return { refundedCount, totalRefundedCredits };
}

export interface ReclaimSuspendedGameCreditsResult {
  reclaimedGames: Array<{
    gameId: string;
    refundedCount: number;
    totalRefundedCredits: number;
    suspendedAt: string;
  }>;
  skippedWithinGraceCount: number;
  skippedWithOutcomeCount: number;
  totalRefundedCredits: number;
}

/**
 * Enforces the 24-hour operator recovery window on suspended games.
 *
 * - Games suspended for less than `gracePeriodHours` (default 24h) stay locked
 *   in `"suspended"` so operators can diagnose, fix, and resume or retry them.
 * - Games suspended for `>= gracePeriodHours` with NO canonical outcome are
 *   atomically cancelled and all open `custom_game_host` + `frontier_seat`
 *   reservations are refunded 100%.
 */
export async function reclaimExpiredSuspendedGameCredits(
  db: DrizzleDB,
  options: {
    userId?: string;
    gracePeriodHours?: number;
    now?: Date;
  } = {},
): Promise<ReclaimSuspendedGameCreditsResult> {
  const gracePeriodHours =
    options.gracePeriodHours ?? CUSTOM_GAME_RECOVERY_GRACE_HOURS;
  const now = options.now ?? new Date();
  const graceMs = gracePeriodHours * 3_600_000;

  const openRows = await db
    .select({
      id: schema.creditReservations.id,
      metadata: schema.creditReservations.metadata,
      createdAt: schema.creditReservations.createdAt,
    })
    .from(schema.creditReservations)
    .where(
      and(
        eq(schema.creditReservations.state, "reserved"),
        inArray(schema.creditReservations.reason, [
          FRONTIER_SEAT_RESERVATION_REASON,
          CUSTOM_GAME_HOST_RESERVATION_REASON,
        ]),
        ...(options.userId
          ? [eq(schema.creditReservations.userId, options.userId)]
          : []),
      ),
    );

  const candidateGameIds = new Set<string>();
  const earliestReservationByGame = new Map<string, string>();
  for (const row of openRows) {
    const metadata =
      row.metadata && typeof row.metadata === "object"
        ? (row.metadata as Record<string, unknown>)
        : {};
    const activeGameId =
      typeof metadata.activeGameId === "string"
        ? metadata.activeGameId
        : typeof metadata.gameId === "string"
          ? metadata.gameId
          : null;
    if (!activeGameId) continue;
    candidateGameIds.add(activeGameId);
    const prior = earliestReservationByGame.get(activeGameId);
    if (!prior || row.createdAt < prior) {
      earliestReservationByGame.set(activeGameId, row.createdAt);
    }
  }

  const reclaimedGames: ReclaimSuspendedGameCreditsResult["reclaimedGames"] = [];
  let skippedWithinGraceCount = 0;
  let skippedWithOutcomeCount = 0;
  let totalRefundedCredits = 0;

  for (const gameId of [...candidateGameIds].sort()) {
    const outcome = await db.transaction(async (tx) => {
      const [game] = await tx
        .select()
        .from(schema.games)
        .where(eq(schema.games.id, gameId))
        .for("update");
      if (!game || game.status !== "suspended") {
        return { action: "ignore" as const };
      }

      const [latestOwner] = await tx
        .select({
          revokedAt: schema.gameRunOwners.revokedAt,
          expiresAt: schema.gameRunOwners.expiresAt,
        })
        .from(schema.gameRunOwners)
        .where(eq(schema.gameRunOwners.gameId, gameId))
        .orderBy(desc(schema.gameRunOwners.createdAt))
        .limit(1);

      const suspendedAtRaw =
        latestOwner?.revokedAt ??
        latestOwner?.expiresAt ??
        game.startedAt ??
        earliestReservationByGame.get(gameId) ??
        now.toISOString();
      const suspendedMs = Date.parse(suspendedAtRaw);
      if (!Number.isFinite(suspendedMs) || now.getTime() - suspendedMs < graceMs) {
        return { action: "within_grace" as const };
      }

      // Never cancel a game that already reached a canonical outcome (waiting only on retrospective/media).
      if (game.gameKind === "werewolf") {
        const rows = await tx
          .select({ event: schema.werewolfEvents.event })
          .from(schema.werewolfEvents)
          .where(eq(schema.werewolfEvents.gameId, gameId))
          .orderBy(asc(schema.werewolfEvents.sequence));
        if (rows.length > 0) {
          try {
            if (replayWerewolf(rows.map((r) => r.event)).outcome) {
              return { action: "has_outcome" as const };
            }
          } catch {
            // Corrupt history without outcome still falls through to cancel & refund.
          }
        }
      } else {
        const persisted = await getPersistedGameEvents(tx, gameId);
        if (persisted.status !== "invalid") {
          const projection = getPersistedGameProjection(persisted);
          if (projection.status !== "failed" && projection.summary?.retrospective.outcome) {
            return { action: "has_outcome" as const };
          }
        }
      }

      const endedAt = now.toISOString();
      await tx
        .update(schema.gameRunOwners)
        .set({
          status: "revoked",
          revokedAt: endedAt,
          kernelHealth: "suspended",
          failureReason: "suspended_recovery_window_expired",
        })
        .where(
          and(
            eq(schema.gameRunOwners.gameId, gameId),
            eq(schema.gameRunOwners.status, "active"),
          ),
        );
      await tx
        .update(schema.games)
        .set({ status: "cancelled", endedAt })
        .where(eq(schema.games.id, gameId));

      const refunded = await refundFrontierSeatsOnGameCancelled(tx, {
        gameId,
        reason: "suspended_recovery_window_expired",
      });
      await purgeGameMemoryIndex(tx, gameId);

      return {
        action: "reclaimed" as const,
        suspendedAt: suspendedAtRaw,
        ...refunded,
      };
    });

    if (outcome.action === "within_grace") {
      skippedWithinGraceCount += 1;
    } else if (outcome.action === "has_outcome") {
      skippedWithOutcomeCount += 1;
    } else if (outcome.action === "reclaimed") {
      reclaimedGames.push({
        gameId,
        refundedCount: outcome.refundedCount,
        totalRefundedCredits: outcome.totalRefundedCredits,
        suspendedAt: outcome.suspendedAt,
      });
      totalRefundedCredits += outcome.totalRefundedCredits;
    }
  }

  return {
    reclaimedGames,
    skippedWithinGraceCount,
    skippedWithOutcomeCount,
    totalRefundedCredits,
  };
}
