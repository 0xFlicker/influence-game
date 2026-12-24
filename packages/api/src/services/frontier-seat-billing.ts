import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import {
  CUSTOM_GAME_RECOVERY_GRACE_HOURS,
  computeEarlyExitRebateCredits,
  frontierAnchorCredits,
  modelPricingTier,
  quoteFrontierSeatCredits,
  type GameModelRouting,
  type ModelPreference,
} from "@influence/engine/game-model-routing";
import { MILLICREDITS_PER_CREDIT } from "@influence/engine/credit-metering";
import { replayWerewolf } from "@influence/engine/werewolf";
import { schema, type DrizzleDB } from "../db/index.js";
import { userHasAnyRole } from "../db/rbac.js";
import { getPersistedGameEvents } from "./game-event-read-model.js";
import { purgeGameMemoryIndex } from "./game-memory-index.js";
import { getPersistedGameProjection } from "./game-projection-read-model.js";
import { tryRefreshGameWatchStateSummary } from "./game-watch-state-summary.js";
import {
  HouseCreditsError,
  lockCreditWallet,
  refundHouseCredits,
  reserveHouseCredits,
  settleHouseCredits,
} from "./house-credits.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import { hasActiveGameMasterSubscription } from "./stripe-billing.js";
import { readModelPolicy } from "./model-policy-settings.js";

type BillingTx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

export const FRONTIER_SEAT_RESERVATION_REASON = "frontier_seat" as const;
export const CUSTOM_GAME_HOST_RESERVATION_REASON = "custom_game_host" as const;
/** Upper bound compatible with PostgreSQL `integer` and well above max Frontier pricing. */
export const MAX_AUTHORIZED_FRONTIER_CREDITS = 10_000;

export function isValidAuthorizedFrontierCredits(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_AUTHORIZED_FRONTIER_CREDITS
  );
}

export function frontierSeatReservationId(gameId: string, seatId: string): string {
  return `frontier-seat:${gameId}:${seatId}`;
}

export function frontierSeatStartReservationId(gameId: string, seatId: string): string {
  return `frontier-seat:${gameId}:${seatId}:start`;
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

export type CustomModelRule = "all" | "standard_only";

export function parseCustomModelRule(
  config: Record<string, unknown>,
): CustomModelRule {
  return config.customModelRule === "standard_only" ? "standard_only" : "all";
}

/**
 * Computes the Frontier anchor credits authorized when a user explicitly saves
 * an agent profile's `modelPreference`.
 *
 * Fail-closed (F-008): NEVER auto-derive paid authorization from the server's
 * current live anchor! A model displayed as Free can be reclassified to Frontier
 * before the request hits the server; unless the owner explicitly supplied
 * `acceptedMaxFrontierAnchor`, the stored authorization is `0`.
 */
export async function resolveProfileAuthorizedFrontierAnchor(
  db: Pick<DrizzleDB, "select">,
  modelPreference: ModelPreference,
  acceptedMaxFrontierAnchor?: number | null,
): Promise<number> {
  if (modelPreference === "default") return 0;
  const { tierOverrides } = await readModelPolicy(db);
  const tier = modelPricingTier(modelPreference.catalogId, tierOverrides);
  if (tier !== "frontier") return 0;
  if (isValidAuthorizedFrontierCredits(acceptedMaxFrontierAnchor)) {
    return acceptedMaxFrontierAnchor;
  }
  return 0;
}

/**
 * Computes the maximum Frontier seat credits authorized when an agent joins a
 * specific waiting lobby.
 *
 * - Non-Frontier models always authorize `0` so a later reclassification never
 *   incurs surprise charges.
 * - If the caller explicitly accepted a maximum charge (`acceptedMaxFrontierCredits`),
 *   that bounded non-negative integer cap is stored on the seat.
 * - Otherwise, if the owner explicitly accepted a paid anchor on their profile
 *   (`profileAuthorizedAnchor > 0 && profileAuthorizedAnchor >= liveAnchor`),
 *   the seat authorizes up to the lobby's `maxPlayers` quote at that live anchor.
 * - Otherwise (saved while Free, unconfirmed, or price increased), the seat
 *   authorizes `0` (fail-closed).
 */
export async function resolveSeatAuthorizedFrontierCredits(
  db: Pick<DrizzleDB, "select">,
  input: {
    modelPreference: ModelPreference;
    profileAuthorizedAnchor: number | null | undefined;
    gameKind: "influence" | "werewolf";
    maxPlayers: number;
    acceptedMaxFrontierCredits?: number | null;
  },
): Promise<number> {
  if (input.modelPreference === "default") return 0;
  const { tierOverrides } = await readModelPolicy(db);
  const tier = modelPricingTier(input.modelPreference.catalogId, tierOverrides);
  if (tier !== "frontier") return 0;

  if (isValidAuthorizedFrontierCredits(input.acceptedMaxFrontierCredits)) {
    return input.acceptedMaxFrontierCredits;
  }

  const liveAnchor = frontierAnchorCredits(input.modelPreference.catalogId, tierOverrides);
  if (
    typeof input.profileAuthorizedAnchor === "number" &&
    input.profileAuthorizedAnchor > 0 &&
    liveAnchor !== null &&
    input.profileAuthorizedAnchor >= liveAnchor
  ) {
    return quoteFrontierSeatCredits({
      catalogId: input.modelPreference.catalogId,
      gameKind: input.gameKind,
      playerCount: input.maxPlayers,
      overrides: tierOverrides,
    });
  }

  return 0;
}

export interface FrontierSeatInput {
  id: string;
  agentProfileId?: string | null;
  modelPreference?: ModelPreference;
  authorizedFrontierCredits?: number | null;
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
  reason:
    | "insufficient_credits"
    | "credit_account_paused"
    | "subscription_required"
    | "operator_only"
    | "excluded_by_lobby"
    | "price_not_authorized";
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
    public readonly code?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "FrontierSeatBillingError";
  }
}

function extractExcludedCatalogIds(config: Record<string, unknown>): string[] {
  const routing = config.modelRouting;
  if (!routing || typeof routing !== "object" || Array.isArray(routing)) {
    return [];
  }
  const excluded = (routing as Record<string, unknown>).excludedCatalogIds;
  return Array.isArray(excluded)
    ? excluded.filter((id): id is string => typeof id === "string")
    : [];
}

/**
 * Reserves House Credits immediately when an owner joins a waiting lobby with
 * an authorized Frontier model seat.
 *
 * - Lock order is always `games` (held by caller) -> `credit_accounts` (locked here),
 *   matching start, leave, and cancel paths so concurrent actions can never deadlock.
 * - Throws `FrontierSeatBillingError(..., 402, "insufficient_credits", { requiredCredits, availableCredits, catalogId })`
 *   when the owner lacks credits so the UI can warn immediately with zero surprises.
 * - Fail-closed: if `authorizedFrontierCredits < liveQuote` (e.g. saved while Free and
 *   later reclassified without owner confirmation), reserves `0` so start-time
 *   `price_not_authorized` downgrades safely without silent billing.
 */
export async function reserveFrontierSeatOnJoinInTransaction(
  tx: BillingTx,
  input: {
    gameId: string;
    seatId: string;
    userId: string;
    agentProfileId?: string | null;
    gameKind: "influence" | "werewolf";
    maxPlayers: number;
    config: Record<string, unknown>;
    modelPreference: ModelPreference;
    authorizedFrontierCredits: number;
    useDefaultModel?: boolean;
  },
): Promise<{
  modelPreference: ModelPreference;
  authorizedFrontierCredits: number;
  reservedCredits: number;
  reservationId: string | null;
}> {
  if (input.useDefaultModel || input.modelPreference === "default") {
    return {
      modelPreference: "default",
      authorizedFrontierCredits: 0,
      reservedCredits: 0,
      reservationId: null,
    };
  }

  const { tierOverrides } = await readModelPolicy(tx);
  const tier = modelPricingTier(input.modelPreference.catalogId, tierOverrides);
  const modelRule = parseCustomModelRule(input.config);
  const excludedCatalogIds = extractExcludedCatalogIds(input.config);

  if (
    (modelRule === "standard_only" && tier !== "free") ||
    excludedCatalogIds.includes(input.modelPreference.catalogId)
  ) {
    return {
      modelPreference: input.modelPreference,
      authorizedFrontierCredits: 0,
      reservedCredits: 0,
      reservationId: null,
    };
  }

  if (tier !== "frontier") {
    return {
      modelPreference: input.modelPreference,
      authorizedFrontierCredits: 0,
      reservedCredits: 0,
      reservationId: null,
    };
  }

  const privileged = await userHasAnyRole(tx, input.userId, ["admin", "sysop"]);
  if (privileged) {
    return {
      modelPreference: input.modelPreference,
      authorizedFrontierCredits: input.authorizedFrontierCredits,
      reservedCredits: 0,
      reservationId: null,
    };
  }

  const liveAnchor = frontierAnchorCredits(input.modelPreference.catalogId, tierOverrides);
  const credits = quoteFrontierSeatCredits({
    catalogId: input.modelPreference.catalogId,
    gameKind: input.gameKind,
    playerCount: input.maxPlayers,
    overrides: tierOverrides,
  });
  if (credits <= 0) {
    return {
      modelPreference: input.modelPreference,
      authorizedFrontierCredits: input.authorizedFrontierCredits,
      reservedCredits: 0,
      reservationId: null,
    };
  }

  // Fail-closed price authorization: never charge without owner consent.
  if (input.authorizedFrontierCredits < credits) {
    return {
      modelPreference: input.modelPreference,
      authorizedFrontierCredits: input.authorizedFrontierCredits,
      reservedCredits: 0,
      reservationId: null,
    };
  }

  const wallet = await lockCreditWallet(tx, input.userId);
  if (wallet.paused) {
    throw new FrontierSeatBillingError(
      "Your credit account is currently paused.",
      403,
      "credit_account_paused",
    );
  }
  if (wallet.totalCredits < credits) {
    throw new FrontierSeatBillingError(
      `Insufficient House Credits for this Frontier seat (need ${credits} cr, have ${wallet.totalCredits} cr).`,
      402,
      "insufficient_credits",
      {
        requiredCredits: credits,
        availableCredits: wallet.totalCredits,
        catalogId: input.modelPreference.catalogId,
      },
    );
  }

  const reservationId = frontierSeatReservationId(input.gameId, input.seatId);
  try {
    await reserveHouseCredits(tx, {
      reservationId,
      userId: input.userId,
      amount: credits,
      reason: FRONTIER_SEAT_RESERVATION_REASON,
      description: `Frontier model seat (${input.modelPreference.catalogId}, ${input.maxPlayers}p ${input.gameKind})`,
      metadata: {
        gameId: input.gameId,
        activeGameId: input.gameId,
        gameKind: input.gameKind,
        seatId: input.seatId,
        ...(input.agentProfileId ? { agentProfileId: input.agentProfileId } : {}),
        catalogId: input.modelPreference.catalogId,
        playerCount: input.maxPlayers,
        ...(liveAnchor !== null ? { anchorCredits: liveAnchor } : {}),
        reservedAt: "join",
      },
    });
  } catch (error) {
    if (error instanceof HouseCreditsError && error.code === "insufficient_credits") {
      throw new FrontierSeatBillingError(
        error.message,
        402,
        "insufficient_credits",
        {
          requiredCredits: credits,
          availableCredits: wallet.totalCredits,
          catalogId: input.modelPreference.catalogId,
        },
      );
    }
    throw error;
  }

  return {
    modelPreference: input.modelPreference,
    authorizedFrontierCredits: input.authorizedFrontierCredits,
    reservedCredits: credits,
    reservationId,
  };
}

/**
 * Refunds an individual seat's join-time Frontier reservation when the seat leaves
 * a waiting lobby, is removed by an operator, or is migrated off a retiring model.
 * Idempotent: returns `{ refunded: false, credits: 0 }` if no active reservation exists.
 */
export async function refundFrontierSeatOnLeaveInTransaction(
  tx: BillingTx,
  input: {
    gameId: string;
    seatId: string;
    reason?: string;
  },
): Promise<{ refunded: boolean; credits: number }> {
  const candidateIds = [
    frontierSeatReservationId(input.gameId, input.seatId),
    frontierSeatStartReservationId(input.gameId, input.seatId),
  ];
  const reservations = await tx
    .select()
    .from(schema.creditReservations)
    .where(
      and(
        inArray(schema.creditReservations.id, candidateIds),
        eq(schema.creditReservations.state, "reserved"),
      ),
    )
    .orderBy(asc(schema.creditReservations.id));
  if (reservations.length === 0) {
    return { refunded: false, credits: 0 };
  }
  let refundedAny = false;
  let totalRefundedMillicredits = 0;
  for (const reservation of reservations) {
    const result = await refundHouseCredits(tx, {
      reservationId: reservation.id,
      userId: reservation.userId,
      description:
        input.reason === "model_retired"
          ? "Refunded Frontier model seat after model retirement"
          : "Refunded Frontier model seat after leaving waiting lobby",
      metadata: {
        gameId: input.gameId,
        seatId: input.seatId,
        reason: input.reason ?? "left_waiting_lobby",
      },
    });
    if (result.refunded) {
      refundedAny = true;
      totalRefundedMillicredits += result.actualRefundedMillicredits;
    }
  }
  return {
    refunded: refundedAny,
    credits: Math.round(totalRefundedMillicredits / MILLICREDITS_PER_CREDIT),
  };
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
  const privileged = await userHasAnyRole(tx, input.billing.hostUserId, [
    "admin",
    "sysop",
  ]);
  if (privileged) {
    return { reserved: false, reservationId: null, credits: 0 };
  }
  if (input.billing.operatorExempt) {
    // Fail closed if an operator created an exempt waiting lobby and later lost privileges.
    throw new FrontierSeatBillingError(
      "Operator hosting exemption is no longer active for this account; create a new custom lobby.",
      403,
      "operator_exemption_revoked",
    );
  }
  if (input.billing.quotedCredits <= 0) {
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
      throw new FrontierSeatBillingError(error.message, 402, "insufficient_credits");
    }
    if (error instanceof HouseCreditsError && error.code === "credit_account_paused") {
      throw new FrontierSeatBillingError(error.message, 403, "credit_account_paused");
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
/**
 * Pre-locks all affected `credit_accounts` rows in globally sorted `userId` order
 * before any multi-owner reservation, settlement, or refund so concurrent games
 * sharing overlapping players/hosts can never deadlock.
 */
export async function prelockGameCreditWalletsInTransaction(
  tx: BillingTx,
  input: {
    userIds?: ReadonlyArray<string | null | undefined>;
    agentProfileIds?: ReadonlyArray<string | null | undefined>;
  },
): Promise<void> {
  const userIds = new Set<string>();
  for (const uid of input.userIds ?? []) {
    if (typeof uid === "string" && uid.length > 0) userIds.add(uid);
  }
  const profileIds = [
    ...new Set(
      (input.agentProfileIds ?? []).filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  ];
  if (profileIds.length > 0) {
    const rows = await tx
      .select({ userId: schema.agentProfiles.userId })
      .from(schema.agentProfiles)
      .where(inArray(schema.agentProfiles.id, profileIds));
    for (const row of rows) {
      if (row.userId) userIds.add(row.userId);
    }
  }
  const sortedUserIds = [...userIds].sort((a, b) => a.localeCompare(b));
  for (const userId of sortedUserIds) {
    await lockCreditWallet(tx, userId);
  }
}

export async function reserveFrontierSeatsInTransaction(
  tx: BillingTx,
  input: {
    gameId: string;
    gameKind: "influence" | "werewolf";
    playerCount: number;
    policy: GameModelRouting;
    modelRule?: CustomModelRule;
    seats: readonly FrontierSeatInput[];
    fallbackUnfundedSeats?: boolean;
  },
): Promise<FrontierSeatReservationResult> {
  const fallback = input.fallbackUnfundedSeats ?? false;
  const resolvedSeats: Array<FrontierSeatInput & { modelPreference: ModelPreference }> = [];
  const reserved: ReservedFrontierSeat[] = [];
  const downgraded: DowngradedFrontierSeat[] = [];
  const { tierOverrides } = await readModelPolicy(tx);

  const allCandidateReservationIds = input.seats.flatMap((seat) => [
    frontierSeatReservationId(input.gameId, seat.id),
    frontierSeatStartReservationId(input.gameId, seat.id),
  ]);
  const existingOpenReservations =
    allCandidateReservationIds.length > 0
      ? await tx
          .select()
          .from(schema.creditReservations)
          .where(
            and(
              inArray(schema.creditReservations.id, allCandidateReservationIds),
              eq(schema.creditReservations.state, "reserved"),
            ),
          )
      : [];

  // Acquire all affected credit_accounts locks in global sorted userId order first (deadlock-free).
  await prelockGameCreditWalletsInTransaction(tx, {
    userIds: existingOpenReservations.map((r) => r.userId),
    agentProfileIds: input.seats.map((seat) => seat.agentProfileId),
  });

  // Process seats in deterministic ID order after all wallets are locked.
  const orderedSeats = [...input.seats].sort((a, b) => a.id.localeCompare(b.id));
  const resolvedById = new Map<string, ModelPreference>();

  for (const seat of orderedSeats) {
    const preference: ModelPreference = seat.modelPreference ?? "default";
    const joinReservationId = frontierSeatReservationId(input.gameId, seat.id);
    const startReservationId = frontierSeatStartReservationId(input.gameId, seat.id);
    const seatOpenReservations = existingOpenReservations.filter(
      (r) => r.id === joinReservationId || r.id === startReservationId,
    );
    const existingReservation = seatOpenReservations[0] ?? null;

    const refundExistingIfPresent = async (reason: string) => {
      for (const openRes of seatOpenReservations) {
        await refundHouseCredits(tx, {
          reservationId: openRes.id,
          userId: openRes.userId,
          description: `Refunded Frontier seat reservation (${reason})`,
          metadata: {
            gameId: input.gameId,
            seatId: seat.id,
            reason,
          },
        });
      }
    };

    if (
      Object.hasOwn(input.policy.overrides, seat.id) ||
      !seat.agentProfileId ||
      preference === "default"
    ) {
      await refundExistingIfPresent("seat_uses_override_or_default");
      resolvedById.set(seat.id, preference);
      continue;
    }

    const [profile] = await tx
      .select({
        userId: schema.agentProfiles.userId,
        modelPreference: schema.agentProfiles.modelPreference,
        modelPreferenceMaxFrontierAnchor:
          schema.agentProfiles.modelPreferenceMaxFrontierAnchor,
      })
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, seat.agentProfileId));
    if (!profile) {
      throw new FrontierSeatBillingError("A contestant profile is no longer available", 403);
    }

    const tier = modelPricingTier(preference.catalogId, tierOverrides);

    // Enforce both explicit lobby exclusions and the live `standard_only` room rule
    // BEFORE any paid reservation path, even if the preferred model appears in
    // `defaultManifest`/`houseManifest` or was reclassified after lobby creation.
    const blockedByStandardOnly = input.modelRule === "standard_only" && tier !== "free";
    if (blockedByStandardOnly || input.policy.excludedCatalogIds.includes(preference.catalogId)) {
      await refundExistingIfPresent("excluded_by_lobby");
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
      throw new FrontierSeatBillingError(
        blockedByStandardOnly
          ? `Model ${preference.catalogId} is not allowed in a standard-models-only game`
          : `Model ${preference.catalogId} is excluded from this game`,
        403,
      );
    }

    const privileged = await userHasAnyRole(tx, profile.userId, ["admin", "sysop"]);
    if (privileged) {
      await refundExistingIfPresent("operator_exempt");
      resolvedById.set(seat.id, preference);
      continue;
    }

    if (tier === "free") {
      await refundExistingIfPresent("reclassified_to_free");
      resolvedById.set(seat.id, preference);
      continue;
    }

    if (tier === "operator") {
      await refundExistingIfPresent("operator_only");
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
      await refundExistingIfPresent("reclassified_to_pro");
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
    // If this seat was already reserved at lobby join for this exact catalogId, honor the
    // locked-in join-time anchor without double-charging or surprising the owner on price hikes,
    // AND reconcile downward if the game starts with fewer players than lobby maxPlayers (F-001).
    const existingCatalogId =
      existingReservation?.metadata &&
      typeof existingReservation.metadata.catalogId === "string"
        ? existingReservation.metadata.catalogId
        : null;
    if (
      existingReservation &&
      existingReservation.userId === profile.userId &&
      existingCatalogId === preference.catalogId
    ) {
      const lockedAnchor =
        existingReservation.metadata &&
        typeof existingReservation.metadata.anchorCredits === "number" &&
        existingReservation.metadata.anchorCredits > 0
          ? existingReservation.metadata.anchorCredits
          : null;
      const lockedQuote =
        lockedAnchor !== null
          ? quoteFrontierSeatCredits({
              catalogId: preference.catalogId,
              gameKind: input.gameKind,
              playerCount: input.playerCount,
              overrides: {
                [preference.catalogId]: {
                  tier: "frontier",
                  frontierAnchorCredits: lockedAnchor,
                },
              },
            })
          : typeof existingReservation.metadata?.playerCount === "number" &&
              input.playerCount < existingReservation.metadata.playerCount
            ? quoteFrontierSeatCredits({
                catalogId: preference.catalogId,
                gameKind: input.gameKind,
                playerCount: input.playerCount,
                overrides: tierOverrides,
              })
            : existingReservation.totalCredits;
      const reconciledCredits = Math.min(existingReservation.totalCredits, lockedQuote);

      if (reconciledCredits >= existingReservation.totalCredits) {
        resolvedById.set(seat.id, preference);
        reserved.push({
          reservationId: existingReservation.id,
          seatId: seat.id,
          userId: profile.userId,
          catalogId: preference.catalogId,
          credits: existingReservation.totalCredits,
        });
        continue;
      }

      // Underfilled lobby started with fewer players than maxPlayers: release excess immediately
      // by refunding the join-time hold and creating an exact start-time hold for the frozen cast size.
      await refundExistingIfPresent("underfilled_lobby_reconciliation");
      if (reconciledCredits > 0) {
        try {
          await reserveHouseCredits(tx, {
            reservationId: startReservationId,
            userId: profile.userId,
            amount: reconciledCredits,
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
              ...(lockedAnchor !== null ? { anchorCredits: lockedAnchor } : {}),
              reconciledFromReservationId: existingReservation.id,
            },
          });
          reserved.push({
            reservationId: startReservationId,
            seatId: seat.id,
            userId: profile.userId,
            catalogId: preference.catalogId,
            credits: reconciledCredits,
          });
        } catch (error) {
          if (
            error instanceof HouseCreditsError &&
            (error.code === "credit_account_paused" || error.code === "insufficient_credits")
          ) {
            if (fallback) {
              resolvedById.set(seat.id, "default");
              downgraded.push({
                seatId: seat.id,
                userId: profile.userId,
                requestedCatalogId: preference.catalogId,
                reason: error.code,
              });
              continue;
            }
            throw new FrontierSeatBillingError(
              error.message,
              error.code === "credit_account_paused" ? 403 : 402,
              error.code,
            );
          }
          throw error;
        }
      }
      resolvedById.set(seat.id, preference);
      continue;
    }

    const hadDifferentPriorReservation = Boolean(existingReservation);
    if (hadDifferentPriorReservation) {
      await refundExistingIfPresent("seat_model_changed");
    }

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

    // Fail-closed price authorization: never silently charge an owner whose
    // selection was saved while Free, never authorized, priced lower than live policy,
    // or changed away from the originally reserved catalogId without model-specific authorization.
    const liveAnchor = frontierAnchorCredits(preference.catalogId, tierOverrides);
    const profileMatchesPreference =
      profile.modelPreference !== "default" &&
      profile.modelPreference.catalogId === preference.catalogId;
    const profileAuthorizedForLive =
      typeof profile.modelPreferenceMaxFrontierAnchor === "number" &&
      liveAnchor !== null &&
      profile.modelPreferenceMaxFrontierAnchor >= liveAnchor;

    const maxAuthorizedCredits = hadDifferentPriorReservation
      ? profileMatchesPreference && profileAuthorizedForLive
        ? credits
        : 0
      : typeof seat.authorizedFrontierCredits === "number"
        ? seat.authorizedFrontierCredits
        : profileMatchesPreference && profileAuthorizedForLive
          ? credits
          : 0;

    if (credits > maxAuthorizedCredits) {
      if (fallback) {
        resolvedById.set(seat.id, "default");
        downgraded.push({
          seatId: seat.id,
          userId: profile.userId,
          requestedCatalogId: preference.catalogId,
          reason: "price_not_authorized",
        });
        continue;
      }
      throw new FrontierSeatBillingError(
        `Frontier seat price (${credits} cr) exceeds the owner's authorized limit (${maxAuthorizedCredits} cr).`,
        402,
      );
    }

    // Never reuse a previously refunded join reservation ID (F-004).
    const [priorJoinRow] = await tx
      .select({ id: schema.creditReservations.id })
      .from(schema.creditReservations)
      .where(eq(schema.creditReservations.id, joinReservationId));
    const targetReservationId =
      hadDifferentPriorReservation || priorJoinRow
        ? startReservationId
        : joinReservationId;

    try {
      await reserveHouseCredits(tx, {
        reservationId: targetReservationId,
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
          ...(liveAnchor !== null ? { anchorCredits: liveAnchor } : {}),
        },
      });
      resolvedById.set(seat.id, preference);
      reserved.push({
        reservationId: targetReservationId,
        seatId: seat.id,
        userId: profile.userId,
        catalogId: preference.catalogId,
        credits,
      });
    } catch (error) {
      if (
        error instanceof HouseCreditsError &&
        (error.code === "insufficient_credits" || error.code === "credit_account_paused")
      ) {
        if (fallback) {
          resolvedById.set(seat.id, "default");
          downgraded.push({
            seatId: seat.id,
            userId: profile.userId,
            requestedCatalogId: preference.catalogId,
            reason: error.code,
          });
          continue;
        }
        throw new FrontierSeatBillingError(
          error.message,
          error.code === "credit_account_paused" ? 403 : 402,
          error.code,
        );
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

  await prelockGameCreditWalletsInTransaction(tx, {
    userIds: reservations.map((r) => r.userId),
  });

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
  let totalRebatedMillicredits = 0;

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
      if (result.actualRebatedMillicredits > 0) {
        rebatedCount += 1;
        totalRebatedMillicredits += result.actualRebatedMillicredits;
      }
    }
  }

  return {
    settledCount,
    rebatedCount,
    totalRebatedCredits: Math.round(totalRebatedMillicredits / MILLICREDITS_PER_CREDIT),
  };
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
  // F-017: Lock candidate reservations `FOR UPDATE` and merge ONLY retry-specific keys
  // via PostgreSQL JSONB `||` so concurrent `expireMonthlyAllowanceOnCancellation`
  // writes to `metadata.monthlyGrantExpiredAt` can NEVER be overwritten.
  const reservations = await tx
    .select()
    .from(schema.creditReservations)
    .where(
      and(
        eq(schema.creditReservations.state, "reserved"),
        inArray(schema.creditReservations.reason, [
          FRONTIER_SEAT_RESERVATION_REASON,
          CUSTOM_GAME_HOST_RESERVATION_REASON,
        ]),
        sql`coalesce(${schema.creditReservations.metadata}->>'activeGameId', ${schema.creditReservations.metadata}->>'gameId') = ${input.originalGameId}`,
      ),
    )
    .orderBy(asc(schema.creditReservations.id))
    .for("update");
  if (reservations.length === 0) {
    return { transferredCount: 0 };
  }

  let transferredCount = 0;
  for (const reservation of reservations) {
    const currentMetadata =
      reservation.metadata && typeof reservation.metadata === "object"
        ? (reservation.metadata as Record<string, unknown>)
        : {};
    const patch: Record<string, unknown> = {
      activeGameId: input.replacementGameId,
      retriedFromGameId: input.originalGameId,
    };
    if (
      reservation.reason === FRONTIER_SEAT_RESERVATION_REASON &&
      typeof currentMetadata.seatId === "string"
    ) {
      const remapped = input.seatIdMap.get(currentMetadata.seatId);
      if (remapped) {
        patch.seatId = remapped;
      }
    }

    await tx
      .update(schema.creditReservations)
      .set({
        metadata: sql`coalesce(${schema.creditReservations.metadata}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`,
      })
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

  await prelockGameCreditWalletsInTransaction(tx, {
    userIds: reservations.map((r) => r.userId),
  });

  let refundedCount = 0;
  let totalRefundedMillicredits = 0;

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
      totalRefundedMillicredits += result.actualRefundedMillicredits;
    }
  }

  return {
    refundedCount,
    totalRefundedCredits: Math.round(totalRefundedMillicredits / MILLICREDITS_PER_CREDIT),
  };
}

/**
 * Shared canonical-outcome & history readability guard for destructive suspended-game
 * cleanup (automatic reclaim, operator release, and Daily Free supersession, F-007).
 * Returns `"no_outcome"` ONLY when there is no completion settlement row and canonical
 * history validates cleanly with no recorded outcome.
 */
export async function checkGameCanonicalOutcomeForDestructiveCleanup(
  tx: BillingTx,
  gameId: string,
  gameKind: string,
): Promise<"no_outcome" | "has_outcome" | "unreadable"> {
  const [settlementRow] = await tx
    .select({ gameId: schema.gameCompletionSettlements.gameId })
    .from(schema.gameCompletionSettlements)
    .where(eq(schema.gameCompletionSettlements.gameId, gameId))
    .limit(1);
  if (settlementRow) {
    return "has_outcome";
  }

  if (gameKind === "werewolf") {
    const rows = await tx
      .select({ event: schema.werewolfEvents.event })
      .from(schema.werewolfEvents)
      .where(eq(schema.werewolfEvents.gameId, gameId))
      .orderBy(asc(schema.werewolfEvents.sequence));
    if (rows.length > 0) {
      try {
        if (replayWerewolf(rows.map((r) => r.event)).outcome) {
          return "has_outcome";
        }
      } catch (error) {
        console.error(
          "[frontier-seat-billing] Skipping destructive cleanup for Werewolf game with unreadable history",
          {
            gameId,
            error: error instanceof Error ? error.message : String(error),
          },
        );
        return "unreadable";
      }
    }
    return "no_outcome";
  }

  const persisted = await getPersistedGameEvents(tx, gameId);
  if (persisted.status === "invalid") {
    console.error(
      "[frontier-seat-billing] Skipping destructive cleanup for Influence game with invalid history",
      { gameId },
    );
    return "unreadable";
  }
  const projection = getPersistedGameProjection(persisted);
  if (projection.status === "failed") {
    console.error(
      "[frontier-seat-billing] Skipping destructive cleanup for Influence game with failed projection",
      { gameId },
    );
    return "unreadable";
  }
  if (projection.summary?.retrospective.outcome) {
    return "has_outcome";
  }
  return "no_outcome";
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
          closedAt: schema.gameRunOwners.closedAt,
          expiresAt: schema.gameRunOwners.expiresAt,
        })
        .from(schema.gameRunOwners)
        .where(eq(schema.gameRunOwners.gameId, gameId))
        .orderBy(desc(schema.gameRunOwners.createdAt))
        .limit(1);

      const suspendedAtRaw =
        latestOwner?.revokedAt ??
        latestOwner?.closedAt ??
        game.endedAt ??
        latestOwner?.expiresAt ??
        game.startedAt ??
        earliestReservationByGame.get(gameId) ??
        now.toISOString();
      const suspendedMs = Date.parse(suspendedAtRaw);
      if (!Number.isFinite(suspendedMs) || now.getTime() - suspendedMs < graceMs) {
        return { action: "within_grace" as const };
      }

      // Never cancel a game that already has a sealed completion settlement or canonical outcome,
      // and NEVER destructively cancel/refund/purge memory when canonical history is unreadable (F-007).
      const outcomeCheck = await checkGameCanonicalOutcomeForDestructiveCleanup(
        tx,
        gameId,
        game.gameKind,
      );
      if (outcomeCheck === "has_outcome") {
        return { action: "has_outcome" as const };
      }
      if (outcomeCheck === "unreadable") {
        return { action: "unreadable_history" as const };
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
        slug: game.slug,
        suspendedAt: suspendedAtRaw,
        ...refunded,
      };
    });

    if (outcome.action === "within_grace") {
      skippedWithinGraceCount += 1;
    } else if (outcome.action === "has_outcome" || outcome.action === "unreadable_history") {
      skippedWithOutcomeCount += 1;
    } else if (outcome.action === "reclaimed") {
      await tryRefreshGameWatchStateSummary(db, gameId, "game_cancelled");
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId,
        gameSlug: outcome.slug,
      });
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
