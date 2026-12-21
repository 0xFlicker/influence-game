import { and, desc, eq, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import type { CreditLedgerEntryType } from "../db/billing-schema.js";

export type CreditTx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

export class HouseCreditsError extends Error {
  readonly code: string;
  readonly status: 400 | 402 | 403 | 404 | 409 | 500;

  constructor(
    code: string,
    message: string,
    status: 400 | 402 | 403 | 404 | 409 | 500 = 400,
  ) {
    super(message);
    this.name = "HouseCreditsError";
    this.code = code;
    this.status = status;
  }
}

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new HouseCreditsError(
      "invalid_credit_amount",
      `${label} must be a positive whole number of credits.`,
      400,
    );
  }
}

function assertNonNegativeInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new HouseCreditsError(
      "invalid_credit_amount",
      `${label} must be a non-negative whole number of credits.`,
      400,
    );
  }
}

export async function lockCreditWallet(tx: CreditTx, userId: string) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('house_credits:' || ${userId}))`,
  );
  const [user] = await tx
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  if (!user) {
    throw new HouseCreditsError("account_not_found", "Account not found.", 404);
  }
  await tx
    .insert(schema.creditWallets)
    .values({ userId })
    .onConflictDoNothing();
  const [wallet] = await tx
    .select()
    .from(schema.creditWallets)
    .where(eq(schema.creditWallets.userId, userId))
    .for("update");
  if (!wallet) {
    throw new HouseCreditsError("wallet_unavailable", "Credit wallet unavailable.", 500);
  }
  return wallet;
}

export interface GrantSubscriptionMonthlyCreditsInput {
  ledgerId: string;
  userId: string;
  monthlyGrant: number;
  rolloverCapMultiplier: number;
  referenceId?: string | null;
  description: string;
  metadata?: Record<string, unknown>;
}

/**
 * Credits a subscriber's monthly allowance with capped rollover (e.g. 2x monthly grant).
 * Idempotent on `ledgerId`.
 */
export async function grantSubscriptionMonthlyCredits(
  tx: CreditTx,
  input: GrantSubscriptionMonthlyCreditsInput,
) {
  assertPositiveInt(input.monthlyGrant, "Monthly grant");
  assertPositiveInt(input.rolloverCapMultiplier, "Rollover cap multiplier");

  const wallet = await lockCreditWallet(tx, input.userId);
  const [existing] = await tx
    .select()
    .from(schema.houseCreditLedgerEntries)
    .where(eq(schema.houseCreditLedgerEntries.id, input.ledgerId));
  if (existing) {
    return { wallet, entry: existing, applied: false };
  }

  const cap = input.monthlyGrant * input.rolloverCapMultiplier;
  const nextMonthly = Math.min(wallet.monthlyBalance + input.monthlyGrant, cap);
  const monthlyDelta = nextMonthly - wallet.monthlyBalance;
  const now = new Date().toISOString();

  const [updated] = await tx
    .update(schema.creditWallets)
    .set({
      monthlyBalance: nextMonthly,
      monthlyAllowanceCap: cap,
      version: wallet.version + 1,
      updatedAt: now,
    })
    .where(eq(schema.creditWallets.userId, input.userId))
    .returning();

  const [entry] = await tx
    .insert(schema.houseCreditLedgerEntries)
    .values({
      id: input.ledgerId,
      userId: input.userId,
      entryType: "subscription_grant",
      monthlyDelta,
      purchasedDelta: 0,
      monthlyBalanceAfter: updated!.monthlyBalance,
      purchasedGrantAfter: updated!.purchasedGrant,
      referenceId: input.referenceId ?? null,
      description: input.description,
      metadata: {
        monthlyGrant: input.monthlyGrant,
        rolloverCap: cap,
        cappedOut: input.monthlyGrant - monthlyDelta,
        ...(input.metadata ?? {}),
      },
      createdAt: now,
    })
    .returning();

  return { wallet: updated!, entry: entry!, applied: true };
}

export interface GrantPurchasedCreditsInput {
  ledgerId: string;
  userId: string;
  credits: number;
  entryType?: Extract<CreditLedgerEntryType, "pack_purchase" | "admin_grant">;
  referenceId?: string | null;
  description: string;
  metadata?: Record<string, unknown>;
}

/**
 * Adds non-expiring purchased/support credits to `purchasedGrant`.
 * Never gated behind a subscription. Idempotent on `ledgerId`.
 */
export async function grantPurchasedCredits(
  tx: CreditTx,
  input: GrantPurchasedCreditsInput,
) {
  assertPositiveInt(input.credits, "Credit grant");
  const wallet = await lockCreditWallet(tx, input.userId);
  const [existing] = await tx
    .select()
    .from(schema.houseCreditLedgerEntries)
    .where(eq(schema.houseCreditLedgerEntries.id, input.ledgerId));
  if (existing) {
    return { wallet, entry: existing, applied: false };
  }

  const nextPurchased = wallet.purchasedGrant + input.credits;
  const now = new Date().toISOString();

  const [updated] = await tx
    .update(schema.creditWallets)
    .set({
      purchasedGrant: nextPurchased,
      version: wallet.version + 1,
      updatedAt: now,
    })
    .where(eq(schema.creditWallets.userId, input.userId))
    .returning();

  const [entry] = await tx
    .insert(schema.houseCreditLedgerEntries)
    .values({
      id: input.ledgerId,
      userId: input.userId,
      entryType: input.entryType ?? "pack_purchase",
      monthlyDelta: 0,
      purchasedDelta: input.credits,
      monthlyBalanceAfter: updated!.monthlyBalance,
      purchasedGrantAfter: updated!.purchasedGrant,
      referenceId: input.referenceId ?? null,
      description: input.description,
      metadata: input.metadata ?? {},
      createdAt: now,
    })
    .returning();

  return { wallet: updated!, entry: entry!, applied: true };
}

export interface ExpireMonthlyAllowanceInput {
  ledgerId: string;
  userId: string;
  referenceId?: string | null;
  description: string;
  metadata?: Record<string, unknown>;
}

/**
 * Expires unused monthly subscription allowance on subscription termination.
 * Leaves `purchasedGrant` completely untouched. Idempotent on `ledgerId`.
 */
export async function expireMonthlyAllowanceOnCancellation(
  tx: CreditTx,
  input: ExpireMonthlyAllowanceInput,
) {
  const wallet = await lockCreditWallet(tx, input.userId);
  const [existing] = await tx
    .select()
    .from(schema.houseCreditLedgerEntries)
    .where(eq(schema.houseCreditLedgerEntries.id, input.ledgerId));
  if (existing) {
    return { wallet, entry: existing, applied: false };
  }

  const expiredAmount = wallet.monthlyBalance;
  const now = new Date().toISOString();

  const [updated] = await tx
    .update(schema.creditWallets)
    .set({
      monthlyBalance: 0,
      monthlyAllowanceCap: 0,
      version: wallet.version + 1,
      updatedAt: now,
    })
    .where(eq(schema.creditWallets.userId, input.userId))
    .returning();

  const [entry] = await tx
    .insert(schema.houseCreditLedgerEntries)
    .values({
      id: input.ledgerId,
      userId: input.userId,
      entryType: "subscription_expired",
      monthlyDelta: -expiredAmount,
      purchasedDelta: 0,
      monthlyBalanceAfter: 0,
      purchasedGrantAfter: updated!.purchasedGrant,
      referenceId: input.referenceId ?? null,
      description: input.description,
      metadata: input.metadata ?? {},
      createdAt: now,
    })
    .returning();

  return { wallet: updated!, entry: entry!, applied: true };
}

export interface ReserveHouseCreditsInput {
  reservationId: string;
  userId: string;
  amount: number;
  reason: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Atomically reserves House Credits, ALWAYS burning expiring `monthlyBalance` first
 * before touching non-expiring `purchasedGrant`. Idempotent on `reservationId`.
 */
export async function reserveHouseCredits(
  tx: CreditTx,
  input: ReserveHouseCreditsInput,
) {
  assertPositiveInt(input.amount, "Reservation amount");
  const wallet = await lockCreditWallet(tx, input.userId);

  const [prior] = await tx
    .select()
    .from(schema.creditReservations)
    .where(eq(schema.creditReservations.id, input.reservationId));
  if (prior) {
    if (
      prior.userId !== input.userId ||
      prior.totalCredits !== input.amount ||
      prior.reason !== input.reason
    ) {
      throw new HouseCreditsError(
        "reservation_conflict",
        "Credit reservation ID reused with different parameters.",
        409,
      );
    }
    return { wallet, reservation: prior, created: false };
  }

  const totalAvailable = wallet.monthlyBalance + wallet.purchasedGrant;
  if (totalAvailable < input.amount) {
    throw new HouseCreditsError(
      "insufficient_credits",
      `Insufficient House Credits (need ${input.amount}, have ${totalAvailable}).`,
      402,
    );
  }

  const fromMonthly = Math.min(wallet.monthlyBalance, input.amount);
  const fromPurchased = input.amount - fromMonthly;
  const now = new Date().toISOString();

  const [updated] = await tx
    .update(schema.creditWallets)
    .set({
      monthlyBalance: wallet.monthlyBalance - fromMonthly,
      purchasedGrant: wallet.purchasedGrant - fromPurchased,
      version: wallet.version + 1,
      updatedAt: now,
    })
    .where(eq(schema.creditWallets.userId, input.userId))
    .returning();

  const [reservation] = await tx
    .insert(schema.creditReservations)
    .values({
      id: input.reservationId,
      userId: input.userId,
      reason: input.reason,
      totalCredits: input.amount,
      monthlyDebited: fromMonthly,
      purchasedDebited: fromPurchased,
      state: "reserved",
      metadata: input.metadata ?? {},
      createdAt: now,
    })
    .returning();

  await tx.insert(schema.houseCreditLedgerEntries).values({
    id: `reserve:${input.reservationId}`,
    userId: input.userId,
    entryType: "reservation_debit",
    monthlyDelta: -fromMonthly,
    purchasedDelta: -fromPurchased,
    monthlyBalanceAfter: updated!.monthlyBalance,
    purchasedGrantAfter: updated!.purchasedGrant,
    referenceId: input.reservationId,
    description: input.description ?? `Reserved credits for ${input.reason}`,
    metadata: input.metadata ?? {},
    createdAt: now,
  });

  return { wallet: updated!, reservation: reservation!, created: true };
}

export interface SettleHouseCreditsInput {
  reservationId: string;
  userId: string;
  rebateCredits?: number;
  rebateDescription?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Settles a reserved House Credits debit, optionally applying a partial rebate
 * (e.g. 50% Round-1 / Night-1 Early-Exit Rebate on Frontier seats).
 * Partial rebates restore `purchasedGrant` first (up to `purchasedDebited`), then
 * `monthlyBalance` (up to `monthlyDebited` while an allowance cap is active).
 */
export async function settleHouseCredits(
  tx: CreditTx,
  input: SettleHouseCreditsInput,
) {
  const rebate = input.rebateCredits ?? 0;
  assertNonNegativeInt(rebate, "Rebate credits");

  const wallet = await lockCreditWallet(tx, input.userId);
  const [reservation] = await tx
    .select()
    .from(schema.creditReservations)
    .where(
      and(
        eq(schema.creditReservations.id, input.reservationId),
        eq(schema.creditReservations.userId, input.userId),
      ),
    )
    .for("update");
  if (!reservation) {
    throw new HouseCreditsError(
      "reservation_not_found",
      "Credit reservation not found.",
      404,
    );
  }
  if (reservation.state !== "reserved") {
    return { wallet, reservation, changed: false };
  }
  if (rebate > reservation.totalCredits) {
    throw new HouseCreditsError(
      "invalid_rebate",
      "Rebate cannot exceed reserved credits.",
      400,
    );
  }

  const now = new Date().toISOString();
  if (rebate === 0) {
    const [settled] = await tx
      .update(schema.creditReservations)
      .set({ state: "settled", settledAt: now })
      .where(eq(schema.creditReservations.id, reservation.id))
      .returning();
    return { wallet, reservation: settled!, changed: true };
  }

  const restorePurchased = Math.min(reservation.purchasedDebited, rebate);
  const remainingRebate = rebate - restorePurchased;
  const canRestoreMonthly = wallet.monthlyAllowanceCap > 0;
  const restoreMonthly = canRestoreMonthly
    ? Math.min(reservation.monthlyDebited, remainingRebate)
    : 0;
  // Never lose a player's Early-Exit Rebate if their subscription ended mid-game.
  const overflowToPurchased = remainingRebate - restoreMonthly;
  const totalPurchasedCredit = restorePurchased + overflowToPurchased;
  const nextMonthly =
    canRestoreMonthly
      ? Math.min(wallet.monthlyBalance + restoreMonthly, wallet.monthlyAllowanceCap)
      : wallet.monthlyBalance;
  const actualMonthlyDelta = nextMonthly - wallet.monthlyBalance;

  const [updatedWallet] = await tx
    .update(schema.creditWallets)
    .set({
      monthlyBalance: nextMonthly,
      purchasedGrant: wallet.purchasedGrant + totalPurchasedCredit,
      version: wallet.version + 1,
      updatedAt: now,
    })
    .where(eq(schema.creditWallets.userId, input.userId))
    .returning();

  const isFull = rebate === reservation.totalCredits;
  const [settled] = await tx
    .update(schema.creditReservations)
    .set({
      state: isFull ? "refunded" : "partially_refunded",
      refundedMonthly: Math.min(reservation.monthlyDebited, restoreMonthly),
      refundedPurchased: Math.min(reservation.purchasedDebited, restorePurchased),
      settledAt: now,
    })
    .where(eq(schema.creditReservations.id, reservation.id))
    .returning();

  await tx.insert(schema.houseCreditLedgerEntries).values({
    id: `rebate:${reservation.id}`,
    userId: input.userId,
    entryType: "early_exit_rebate",
    monthlyDelta: actualMonthlyDelta,
    purchasedDelta: totalPurchasedCredit,
    monthlyBalanceAfter: updatedWallet!.monthlyBalance,
    purchasedGrantAfter: updatedWallet!.purchasedGrant,
    referenceId: reservation.id,
    description:
      input.rebateDescription ??
      `Early-exit rebate (${rebate} credits refunded)`,
    metadata: {
      requestedRebate: rebate,
      ...(input.metadata ?? {}),
    },
    createdAt: now,
  });

  return { wallet: updatedWallet!, reservation: settled!, changed: true };
}

export interface RefundHouseCreditsInput {
  reservationId: string;
  userId: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Performs a 100% refund of an unrefunded reservation (e.g. cancelled lobby or failed game).
 * Restores exact `purchasedDebited` to `purchasedGrant`, and restores `monthlyDebited` to
 * `monthlyBalance` while the user's monthly allowance cap is active.
 */
export async function refundHouseCredits(
  tx: CreditTx,
  input: RefundHouseCreditsInput,
) {
  const wallet = await lockCreditWallet(tx, input.userId);
  const [reservation] = await tx
    .select()
    .from(schema.creditReservations)
    .where(
      and(
        eq(schema.creditReservations.id, input.reservationId),
        eq(schema.creditReservations.userId, input.userId),
      ),
    )
    .for("update");
  if (!reservation) {
    throw new HouseCreditsError(
      "reservation_not_found",
      "Credit reservation not found.",
      404,
    );
  }
  if (reservation.state === "refunded") {
    return { wallet, reservation, refunded: false };
  }

  const remainingPurchased =
    reservation.purchasedDebited - reservation.refundedPurchased;
  const remainingMonthly =
    reservation.monthlyDebited - reservation.refundedMonthly;
  const canRestoreMonthly = wallet.monthlyAllowanceCap > 0;
  const nextMonthly = canRestoreMonthly
    ? Math.min(
        wallet.monthlyBalance + remainingMonthly,
        wallet.monthlyAllowanceCap,
      )
    : wallet.monthlyBalance;
  const monthlyDelta = nextMonthly - wallet.monthlyBalance;
  const now = new Date().toISOString();

  const [updatedWallet] = await tx
    .update(schema.creditWallets)
    .set({
      monthlyBalance: nextMonthly,
      purchasedGrant: wallet.purchasedGrant + remainingPurchased,
      version: wallet.version + 1,
      updatedAt: now,
    })
    .where(eq(schema.creditWallets.userId, input.userId))
    .returning();

  const [refundedReservation] = await tx
    .update(schema.creditReservations)
    .set({
      state: "refunded",
      refundedMonthly: reservation.monthlyDebited,
      refundedPurchased: reservation.purchasedDebited,
      settledAt: now,
    })
    .where(eq(schema.creditReservations.id, reservation.id))
    .returning();

  await tx.insert(schema.houseCreditLedgerEntries).values({
    id: `refund:${reservation.id}`,
    userId: input.userId,
    entryType: "reservation_refund",
    monthlyDelta,
    purchasedDelta: remainingPurchased,
    monthlyBalanceAfter: updatedWallet!.monthlyBalance,
    purchasedGrantAfter: updatedWallet!.purchasedGrant,
    referenceId: reservation.id,
    description:
      input.description ?? `Refunded credits for ${reservation.reason}`,
    metadata: input.metadata ?? {},
    createdAt: now,
  });

  return {
    wallet: updatedWallet!,
    reservation: refundedReservation!,
    refunded: true,
  };
}

export async function readHouseCreditWallet(
  db: Pick<DrizzleDB, "select">,
  userId: string,
  options?: { ledgerLimit?: number },
) {
  const requestedLimit = options?.ledgerLimit ?? 30;
  const [wallet] = await db
    .select()
    .from(schema.creditWallets)
    .where(eq(schema.creditWallets.userId, userId));
  const entries = requestedLimit <= 0
    ? []
    : await db
        .select()
        .from(schema.houseCreditLedgerEntries)
        .where(eq(schema.houseCreditLedgerEntries.userId, userId))
        .orderBy(desc(schema.houseCreditLedgerEntries.createdAt))
        .limit(Math.min(100, requestedLimit));

  const monthlyBalance = wallet?.monthlyBalance ?? 0;
  const purchasedGrant = wallet?.purchasedGrant ?? 0;
  const monthlyAllowanceCap = wallet?.monthlyAllowanceCap ?? 0;

  return {
    monthlyBalance,
    purchasedGrant,
    totalCredits: monthlyBalance + purchasedGrant,
    monthlyAllowanceCap,
    updatedAt: wallet?.updatedAt ?? null,
    recentEntries: entries,
  };
}
