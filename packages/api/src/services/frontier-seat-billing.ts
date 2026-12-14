import { and, asc, eq, sql } from "drizzle-orm";
import {
  computeEarlyExitRebateCredits,
  modelPricingTier,
  quoteFrontierSeatCredits,
  type GameModelRouting,
  type ModelPreference,
} from "@influence/engine/game-model-routing";
import { schema, type DrizzleDB } from "../db/index.js";
import { userHasAnyRole } from "../db/rbac.js";
import {
  HouseCreditsError,
  refundHouseCredits,
  reserveHouseCredits,
  settleHouseCredits,
} from "./house-credits.js";
import { hasActiveGameMasterSubscription } from "./stripe-billing.js";

type BillingTx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

export const FRONTIER_SEAT_RESERVATION_REASON = "frontier_seat" as const;

export function frontierSeatReservationId(gameId: string, seatId: string): string {
  return `frontier-seat:${gameId}:${seatId}`;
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
  reason: "insufficient_credits" | "subscription_required" | "operator_only";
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

    const privileged = await userHasAnyRole(tx, profile.userId, ["admin", "sysop"]);
    if (privileged) {
      resolvedById.set(seat.id, preference);
      continue;
    }

    const tier = modelPricingTier(preference.catalogId);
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

async function listOpenFrontierSeatReservations(tx: BillingTx, gameId: string) {
  const prefix = `frontier-seat:${gameId}:`;
  return tx
    .select()
    .from(schema.creditReservations)
    .where(
      and(
        sql`starts_with(${schema.creditReservations.id}, ${prefix})`,
        eq(schema.creditReservations.reason, FRONTIER_SEAT_RESERVATION_REASON),
        eq(schema.creditReservations.state, "reserved"),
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
 * Settles all reserved Frontier model seats for a completed game inside the
 * canonical completion transaction. Applies the 50% Early-Exit Rebate strictly
 * from canonical Round-1 Influence / Night-1 Werewolf elimination events.
 */
export async function settleFrontierSeatsOnGameCompleted(
  tx: BillingTx,
  input: {
    gameId: string;
    gameKind: "influence" | "werewolf";
  },
): Promise<{ settledCount: number; rebatedCount: number; totalRebatedCredits: number }> {
  const reservations = await listOpenFrontierSeatReservations(tx, input.gameId);
  if (reservations.length === 0) {
    return { settledCount: 0, rebatedCount: 0, totalRebatedCredits: 0 };
  }

  const earlyExitSeatIds =
    input.gameKind === "werewolf"
      ? await extractWerewolfNightOneKilledIds(tx, input.gameId)
      : await extractInfluenceRoundOneEliminatedIds(tx, input.gameId);

  const prefix = `frontier-seat:${input.gameId}:`;
  let settledCount = 0;
  let rebatedCount = 0;
  let totalRebatedCredits = 0;

  for (const reservation of reservations) {
    const metadata =
      reservation.metadata && typeof reservation.metadata === "object"
        ? (reservation.metadata as Record<string, unknown>)
        : {};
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
 * Refunds 100% of reserved Frontier model seats when a game is cancelled, voided,
 * or replaced by a retry before completion.
 */
export async function refundFrontierSeatsOnGameCancelled(
  tx: BillingTx,
  input: {
    gameId: string;
    reason: string;
  },
): Promise<{ refundedCount: number; totalRefundedCredits: number }> {
  const reservations = await listOpenFrontierSeatReservations(tx, input.gameId);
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
