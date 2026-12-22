import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  MILLICREDITS_PER_CREDIT,
  type CreditBillingMode,
  type CreditLedgerOperationKind,
  type CreditTier,
  type HouseBillingOperationKind,
} from "@influence/engine/credit-metering";
import { schema, type DrizzleDB } from "../db/index.js";
import type { CreditLedgerEntryType as HouseCreditEntryHint } from "../db/billing-schema.js";
import { ensureCreditAccount, type CreditAccountRow } from "./credit-metering.js";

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

export interface UnifiedHouseCreditWalletSnapshot {
  userId: string;
  monthlyBalance: number;
  purchasedGrant: number;
  monthlyAllowanceCap: number;
  heldCredits: number;
  totalCredits: number;
  grantMillicredits: number;
  purchasedMillicredits: number;
  heldMillicredits: number;
  monthlyAllowanceMillicredits: number;
  protectedExpiredGrantMillicredits: number;
  availableMillicredits: number;
  tier: CreditTier;
  billingMode: CreditBillingMode;
  paused: boolean;
  version: number;
  updatedAt: string;
}

function toWalletSnapshot(account: CreditAccountRow): UnifiedHouseCreditWalletSnapshot {
  const protectedExpiredMc = Math.min(
    account.grantMillicredits,
    Math.max(0, account.protectedExpiredGrantMillicredits),
  );
  const spendableGrantMc = Math.max(0, account.grantMillicredits - protectedExpiredMc);
  const availableMillicredits = Math.max(
    0,
    Math.min(
      account.grantMillicredits + account.purchasedMillicredits - account.heldMillicredits,
      spendableGrantMc + account.purchasedMillicredits,
    ),
  );
  return {
    userId: account.userId,
    monthlyBalance: Math.floor(spendableGrantMc / MILLICREDITS_PER_CREDIT),
    purchasedGrant: Math.floor(account.purchasedMillicredits / MILLICREDITS_PER_CREDIT),
    monthlyAllowanceCap: Math.floor(
      account.monthlyAllowanceMillicredits / MILLICREDITS_PER_CREDIT,
    ),
    heldCredits: Math.ceil(account.heldMillicredits / MILLICREDITS_PER_CREDIT),
    totalCredits: Math.floor(availableMillicredits / MILLICREDITS_PER_CREDIT),
    grantMillicredits: account.grantMillicredits,
    purchasedMillicredits: account.purchasedMillicredits,
    heldMillicredits: account.heldMillicredits,
    monthlyAllowanceMillicredits: account.monthlyAllowanceMillicredits,
    protectedExpiredGrantMillicredits: protectedExpiredMc,
    availableMillicredits,
    tier: account.tier,
    billingMode: account.billingMode,
    paused: account.paused,
    version: account.version,
    updatedAt: account.updatedAt.toISOString(),
  };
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

function reasonToOperationKind(reason: string): HouseBillingOperationKind {
  if (reason === "frontier_seat" || reason.startsWith("frontier")) return "frontier_seat";
  if (reason === "custom_game_host" || reason.startsWith("custom_game")) {
    return "custom_game_host";
  }
  if (reason === "owner_learning_review" || reason.includes("learning_review")) {
    return "owner_learning_review";
  }
  return "frontier_seat";
}

function extractOptionalGameId(metadata?: Record<string, unknown>): string | null {
  if (!metadata) return null;
  const candidate =
    typeof metadata.activeGameId === "string"
      ? metadata.activeGameId
      : typeof metadata.gameId === "string"
        ? metadata.gameId
        : null;
  return candidate && candidate.trim().length > 0 ? candidate.trim() : null;
}

const STUDIO_OPERATION_LABELS: Record<string, string> = {
  visual_scene: "Studio · Visual scene",
  audio_track: "Studio · Audio track",
  audio_clip_retake: "Studio · Audio retake",
  render_export: "Studio · Video export",
  render_trailer: "Studio · Trailer render",
  house_cut: "Studio · House cut",
  episode_name: "Studio · Episode copy",
  studio_copilot: "Studio · Copilot",
};

const VISUAL_HISTORY_BATCH_MAX_GAP_MS = 2 * 60 * 60 * 1_000;

type LedgerRowWithContext = typeof schema.creditLedgerEntries.$inferSelect & {
  holdIdempotencyKey?: string | null;
  gameTitle?: string | null;
  batchedCount?: number;
};

function isPlayerProductionRow(row: LedgerRowWithContext): boolean {
  const key = row.holdIdempotencyKey ?? "";
  return key.startsWith("fixed:") || key.startsWith("enforced:");
}

function roundSignedMillicreditsToWholeCredits(millicredits: number | null): number {
  if (millicredits === null || millicredits === 0) return 0;
  const sign = millicredits < 0 ? -1 : 1;
  return sign * Math.max(1, Math.round(Math.abs(millicredits) / MILLICREDITS_PER_CREDIT));
}

function formatWholeCreditEquiv(millicredits: number): string {
  const abs = Math.abs(millicredits);
  const whole = abs === 0 ? 0 : Math.max(1, Math.round(abs / MILLICREDITS_PER_CREDIT));
  return `${whole.toLocaleString()} cr`;
}

function describeUnifiedLedgerEntry(row: LedgerRowWithContext): string {
  if (row.description && row.description.trim().length > 0) {
    return row.description;
  }
  const titleSuffix = row.gameTitle?.trim() ? ` · ${row.gameTitle.trim()}` : "";
  const isTelemetry = row.entryType === "admin_telemetry";
  const telemetrySuffix = isTelemetry
    ? ` (Admin metered · ${formatWholeCreditEquiv(row.billedMillicredits)} equiv.)`
    : "";

  if (row.operationKind === "visual_scene") {
    const count = row.batchedCount ?? 1;
    const playerFunded = row.entryType === "debit" && isPlayerProductionRow(row);
    const label = count > 1
      ? playerFunded
        ? `Visual scenes (${count} scenes)`
        : `Studio · Visual scenes (${count} scenes)`
      : playerFunded
        ? "Visual scene"
        : "Studio · Visual scene";
    return `${label}${titleSuffix}${telemetrySuffix}`;
  }

  if (row.operationKind === "audio_track") {
    const playerFunded = row.entryType === "debit" && isPlayerProductionRow(row);
    const label = playerFunded ? "Voice audio" : "Studio · Audio track";
    return `${label}${titleSuffix}${telemetrySuffix}`;
  }

  const studioLabel = STUDIO_OPERATION_LABELS[row.operationKind];
  if (studioLabel) {
    return `${studioLabel}${titleSuffix}${telemetrySuffix}`;
  }
  return `${row.operationKind}${titleSuffix}`;
}

function coalesceVisualLedgerRows(rows: readonly LedgerRowWithContext[]): LedgerRowWithContext[] {
  const result: LedgerRowWithContext[] = [];
  let current: LedgerRowWithContext | null = null;
  let currentOldestCreatedAtMs = 0;

  const canCoalesce = (
    group: LedgerRowWithContext,
    next: LedgerRowWithContext,
    oldestCreatedAtMs: number,
  ): boolean => {
    if (group.operationKind !== "visual_scene" || next.operationKind !== "visual_scene") {
      return false;
    }
    if (
      (group.entryType !== "debit" && group.entryType !== "admin_telemetry")
      || group.entryType !== next.entryType
    ) {
      return false;
    }
    if (!group.gameId || group.gameId !== next.gameId) return false;
    if (isPlayerProductionRow(group) !== isPlayerProductionRow(next)) return false;
    if (group.description?.trim() || next.description?.trim()) return false;
    if (
      (group.monthlyDeltaMillicredits === null) !== (next.monthlyDeltaMillicredits === null)
      || (group.purchasedDeltaMillicredits === null) !== (next.purchasedDeltaMillicredits === null)
    ) {
      return false;
    }
    if (Math.abs(oldestCreatedAtMs - next.createdAt.getTime()) > VISUAL_HISTORY_BATCH_MAX_GAP_MS) {
      return false;
    }
    return true;
  };

  for (const row of rows) {
    if (current && canCoalesce(current, row, currentOldestCreatedAtMs)) {
      const group: LedgerRowWithContext = current;
      const sameTimestamp = group.createdAt.getTime() === row.createdAt.getTime();
      const rowHasLowerPostBalance =
        sameTimestamp
        && group.entryType === "debit"
        && group.grantBalanceAfterMillicredits !== null
        && group.purchasedBalanceAfterMillicredits !== null
        && row.grantBalanceAfterMillicredits !== null
        && row.purchasedBalanceAfterMillicredits !== null
        && row.grantBalanceAfterMillicredits + row.purchasedBalanceAfterMillicredits <
          group.grantBalanceAfterMillicredits + group.purchasedBalanceAfterMillicredits;
      current = {
        ...group,
        ...(rowHasLowerPostBalance
          ? {
              grantBalanceAfterMillicredits: row.grantBalanceAfterMillicredits,
              purchasedBalanceAfterMillicredits: row.purchasedBalanceAfterMillicredits,
            }
          : {}),
        billedMillicredits: group.billedMillicredits + row.billedMillicredits,
        monthlyDeltaMillicredits:
          group.monthlyDeltaMillicredits !== null && row.monthlyDeltaMillicredits !== null
            ? group.monthlyDeltaMillicredits + row.monthlyDeltaMillicredits
            : null,
        purchasedDeltaMillicredits:
          group.purchasedDeltaMillicredits !== null && row.purchasedDeltaMillicredits !== null
            ? group.purchasedDeltaMillicredits + row.purchasedDeltaMillicredits
            : null,
        batchedCount: (group.batchedCount ?? 1) + 1,
      };
      currentOldestCreatedAtMs = Math.min(currentOldestCreatedAtMs, row.createdAt.getTime());
    } else {
      if (current) result.push(current);
      current = { ...row, batchedCount: 1 };
      currentOldestCreatedAtMs = row.createdAt.getTime();
    }
  }
  if (current) result.push(current);
  return result;
}

function mapLedgerRowForWallet(row: LedgerRowWithContext) {
  const monthlyDeltaMillicredits = row.monthlyDeltaMillicredits ?? null;
  const purchasedDeltaMillicredits = row.purchasedDeltaMillicredits ?? null;
  const grantBalanceAfterMillicredits = row.grantBalanceAfterMillicredits ?? null;
  const purchasedBalanceAfterMillicredits = row.purchasedBalanceAfterMillicredits ?? null;

  return {
    id: row.idempotencyKey ?? row.id,
    entryType: row.operationKind === "early_exit_rebate"
      ? "early_exit_rebate"
      : row.operationKind === "subscription_grant"
        ? "subscription_grant"
        : row.operationKind === "subscription_expiration"
          ? "subscription_expired"
          : row.operationKind === "credit_pack"
            ? "pack_purchase"
            : row.operationKind === "admin_grant"
              ? "admin_grant"
              : row.entryType === "debit" && !STUDIO_OPERATION_LABELS[row.operationKind]
                ? "reservation_debit"
                : row.entryType === "refund"
                  ? "reservation_refund"
                  : row.entryType,
    operationKind: row.operationKind as CreditLedgerOperationKind,
    monthlyDelta: roundSignedMillicreditsToWholeCredits(monthlyDeltaMillicredits),
    purchasedDelta: roundSignedMillicreditsToWholeCredits(purchasedDeltaMillicredits),
    monthlyDeltaMillicredits,
    purchasedDeltaMillicredits,
    billedMillicredits: row.billedMillicredits,
    monthlyBalanceAfter:
      grantBalanceAfterMillicredits !== null
        ? Math.round(grantBalanceAfterMillicredits / MILLICREDITS_PER_CREDIT)
        : 0,
    purchasedGrantAfter:
      purchasedBalanceAfterMillicredits !== null
        ? Math.round(purchasedBalanceAfterMillicredits / MILLICREDITS_PER_CREDIT)
        : 0,
    grantBalanceAfterMillicredits,
    purchasedBalanceAfterMillicredits,
    referenceId: row.targetId,
    description: describeUnifiedLedgerEntry(row),
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Locks the user's unified `credit_accounts` row (`FOR UPDATE`) using the exact
 * same lock order as `credit-metering.ts` (`credit_accounts` first) so Studio holds
 * and gameplay/Stripe operations can never deadlock or double-spend.
 */
export async function lockCreditWallet(
  tx: CreditTx,
  userId: string,
): Promise<UnifiedHouseCreditWalletSnapshot> {
  const [user] = await tx
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  if (!user) {
    throw new HouseCreditsError("account_not_found", "Account not found.", 404);
  }
  const account = await ensureCreditAccount(tx, userId, {
    lockForUpdate: true,
    preserveExistingBillingMode: true,
  });
  return toWalletSnapshot(account);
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
 * Credits a subscriber's monthly allowance with capped rollover (e.g. 2x monthly grant)
 * in the unified `credit_accounts.grant_millicredits` bucket. Idempotent on `ledgerId`.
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
    .from(schema.creditLedgerEntries)
    .where(eq(schema.creditLedgerEntries.idempotencyKey, input.ledgerId));
  if (existing) {
    return { wallet, entry: mapLedgerRowForWallet(existing), applied: false };
  }

  const grantMc = input.monthlyGrant * MILLICREDITS_PER_CREDIT;
  const capMc = grantMc * input.rolloverCapMultiplier;
  // Keep any previously-expired grant millicredits that are solely backing active Studio holds
  // strictly separated from the new subscription rollover allowance so resubscription can never
  // revive expired credits into spendable balance.
  const protectedExpiredMc = Math.min(
    wallet.grantMillicredits,
    Math.max(0, wallet.protectedExpiredGrantMillicredits),
  );
  const activeGrantMc = wallet.grantMillicredits - protectedExpiredMc;
  const nextActiveGrantMc = Math.min(activeGrantMc + grantMc, capMc);
  const deltaMc = nextActiveGrantMc - activeGrantMc;
  const nextGrantMc = protectedExpiredMc + nextActiveGrantMc;
  const now = new Date();
  const nextTier: CreditTier = wallet.tier === "free" ? "pro_viewer" : wallet.tier;

  const [updated] = await tx
    .update(schema.creditAccounts)
    .set({
      tier: nextTier,
      grantMillicredits: nextGrantMc,
      monthlyAllowanceMillicredits: capMc,
      protectedExpiredGrantMillicredits: protectedExpiredMc,
      periodStart: now,
      version: wallet.version + 1,
      updatedAt: now,
    })
    .where(eq(schema.creditAccounts.userId, input.userId))
    .returning();

  const [entry] = await tx
    .insert(schema.creditLedgerEntries)
    .values({
      userId: input.userId,
      operationKind: "subscription_grant",
      targetId: input.referenceId ?? input.ledgerId,
      entryType: "grant",
      billedMillicredits: deltaMc,
      unpriced: false,
      pricingSource: "stripe_subscription",
      idempotencyKey: input.ledgerId,
      description: input.description,
      metadata: {
        monthlyGrant: input.monthlyGrant,
        rolloverCap: input.monthlyGrant * input.rolloverCapMultiplier,
        cappedOut: Math.round((grantMc - deltaMc) / MILLICREDITS_PER_CREDIT),
        ...(input.metadata ?? {}),
      },
      monthlyDeltaMillicredits: deltaMc,
      purchasedDeltaMillicredits: 0,
      grantBalanceAfterMillicredits: updated!.grantMillicredits,
      purchasedBalanceAfterMillicredits: updated!.purchasedMillicredits,
      createdAt: now,
    })
    .returning();

  return {
    wallet: toWalletSnapshot(updated!),
    entry: mapLedgerRowForWallet(entry!),
    applied: true,
  };
}

export interface GrantPurchasedCreditsInput {
  ledgerId: string;
  userId: string;
  credits: number;
  entryType?: Extract<HouseCreditEntryHint, "pack_purchase" | "admin_grant">;
  referenceId?: string | null;
  description: string;
  metadata?: Record<string, unknown>;
}

/**
 * Adds non-expiring purchased/support credits to `credit_accounts.purchased_millicredits`.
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
    .from(schema.creditLedgerEntries)
    .where(eq(schema.creditLedgerEntries.idempotencyKey, input.ledgerId));
  if (existing) {
    return { wallet, entry: mapLedgerRowForWallet(existing), applied: false };
  }

  const creditsMc = input.credits * MILLICREDITS_PER_CREDIT;
  const nextPurchasedMc = wallet.purchasedMillicredits + creditsMc;
  const now = new Date();
  const isAdminGrant = input.entryType === "admin_grant";

  const [updated] = await tx
    .update(schema.creditAccounts)
    .set({
      purchasedMillicredits: nextPurchasedMc,
      version: wallet.version + 1,
      updatedAt: now,
    })
    .where(eq(schema.creditAccounts.userId, input.userId))
    .returning();

  const [entry] = await tx
    .insert(schema.creditLedgerEntries)
    .values({
      userId: input.userId,
      operationKind: isAdminGrant ? "admin_grant" : "credit_pack",
      targetId: input.referenceId ?? input.ledgerId,
      entryType: isAdminGrant ? "grant" : "purchase",
      billedMillicredits: creditsMc,
      unpriced: false,
      pricingSource: isAdminGrant ? "admin_grant" : "stripe_pack",
      idempotencyKey: input.ledgerId,
      description: input.description,
      metadata: input.metadata ?? {},
      monthlyDeltaMillicredits: 0,
      purchasedDeltaMillicredits: creditsMc,
      grantBalanceAfterMillicredits: updated!.grantMillicredits,
      purchasedBalanceAfterMillicredits: updated!.purchasedMillicredits,
      createdAt: now,
    })
    .returning();

  return {
    wallet: toWalletSnapshot(updated!),
    entry: mapLedgerRowForWallet(entry!),
    applied: true,
  };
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
 * Leaves `purchased_millicredits` completely untouched. Idempotent on `ledgerId`.
 */
export async function expireMonthlyAllowanceOnCancellation(
  tx: CreditTx,
  input: ExpireMonthlyAllowanceInput,
) {
  const wallet = await lockCreditWallet(tx, input.userId);
  const [existing] = await tx
    .select()
    .from(schema.creditLedgerEntries)
    .where(eq(schema.creditLedgerEntries.idempotencyKey, input.ledgerId));
  if (existing) {
    return { wallet, entry: mapLedgerRowForWallet(existing), applied: false };
  }

  // Preserve only the grant funds actively backing open Studio holds so holds remain
  // 100% funded until settled/released; track the exact protected expired amount so
  // resubscription can never revive it and hold close sweeps any unused portion.
  const minGrantNeededForHoldsMc = Math.max(
    0,
    wallet.heldMillicredits - wallet.purchasedMillicredits,
  );
  const protectedGrantMc = Math.min(wallet.grantMillicredits, minGrantNeededForHoldsMc);
  const expiredMc = wallet.grantMillicredits - protectedGrantMc;
  const now = new Date();
  let protectedExpiredGrantCutoffAt: Date | null = null;
  if (protectedGrantMc > 0) {
    // Anchor the protected-grant cutoff to at least MAX(created_at) of committed open holds
    // (+1ms to absorb Postgres microsecond truncation) under the wallet row lock so multi-worker
    // clock skew can never exclude a pre-cancellation hold from its protected backing (F-023).
    const [activeHoldBounds] = await tx
      .select({
        maxCreatedAt: sql<Date | string | null>`MAX(${schema.creditHolds.createdAt})`,
      })
      .from(schema.creditHolds)
      .where(
        and(
          eq(schema.creditHolds.userId, input.userId),
          inArray(schema.creditHolds.state, ["held", "uncertain"]),
        ),
      );
    const rawMaxCreatedAt = activeHoldBounds?.maxCreatedAt ?? null;
    const maxHoldCreatedAtMs =
      rawMaxCreatedAt instanceof Date
        ? rawMaxCreatedAt.getTime()
        : typeof rawMaxCreatedAt === "string"
          ? Date.parse(rawMaxCreatedAt)
          : Number.NaN;
    const cutoffMs = Number.isFinite(maxHoldCreatedAtMs)
      ? Math.max(now.getTime(), maxHoldCreatedAtMs + 1)
      : now.getTime();
    protectedExpiredGrantCutoffAt = new Date(cutoffMs);
  }
  const nextTier: CreditTier = wallet.tier === "pro_viewer" ? "free" : wallet.tier;

  const [updated] = await tx
    .update(schema.creditAccounts)
    .set({
      tier: nextTier,
      grantMillicredits: protectedGrantMc,
      monthlyAllowanceMillicredits: 0,
      protectedExpiredGrantMillicredits: protectedGrantMc,
      protectedExpiredGrantCutoffAt,
      version: wallet.version + 1,
      updatedAt: now,
    })
    .where(eq(schema.creditAccounts.userId, input.userId))
    .returning();

  const [entry] = await tx
    .insert(schema.creditLedgerEntries)
    .values({
      userId: input.userId,
      operationKind: "subscription_expiration",
      targetId: input.referenceId ?? input.ledgerId,
      entryType: "adjustment",
      billedMillicredits: -expiredMc,
      unpriced: false,
      pricingSource: "stripe_subscription",
      idempotencyKey: input.ledgerId,
      description: input.description,
      metadata: {
        ...(input.metadata ?? {}),
        ...(protectedGrantMc > 0
          ? { protectedForActiveHoldsMillicredits: protectedGrantMc }
          : {}),
      },
      monthlyDeltaMillicredits: -expiredMc,
      purchasedDeltaMillicredits: 0,
      grantBalanceAfterMillicredits: updated!.grantMillicredits,
      purchasedBalanceAfterMillicredits: updated!.purchasedMillicredits,
      createdAt: now,
    })
    .returning();

  return {
    wallet: toWalletSnapshot(updated!),
    entry: mapLedgerRowForWallet(entry!),
    applied: true,
  };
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
 * Atomically reserves House Credits from the unified `credit_accounts` wallet,
 * respecting active Studio `held_millicredits` and ALWAYS burning expiring
 * `grant_millicredits` first before touching non-expiring `purchased_millicredits`.
 * Idempotent on `reservationId`.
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

  if (wallet.paused) {
    throw new HouseCreditsError(
      "credit_account_paused",
      "Your credit account is currently paused.",
      403,
    );
  }

  const amountMc = input.amount * MILLICREDITS_PER_CREDIT;
  if (wallet.availableMillicredits < amountMc) {
    throw new HouseCreditsError(
      "insufficient_credits",
      `Insufficient House Credits (need ${input.amount}, have ${wallet.totalCredits}).`,
      402,
    );
  }

  const spendableGrantMc = Math.max(
    0,
    wallet.grantMillicredits - wallet.protectedExpiredGrantMillicredits,
  );
  const fromGrantMc = Math.min(spendableGrantMc, amountMc);
  const fromPurchasedMc = amountMc - fromGrantMc;
  const fromMonthlyWhole = Math.floor(fromGrantMc / MILLICREDITS_PER_CREDIT);
  const fromPurchasedWhole = input.amount - fromMonthlyWhole;
  const now = new Date();
  const nowIso = now.toISOString();

  const [updated] = await tx
    .update(schema.creditAccounts)
    .set({
      grantMillicredits: wallet.grantMillicredits - fromGrantMc,
      purchasedMillicredits: wallet.purchasedMillicredits - fromPurchasedMc,
      version: wallet.version + 1,
      updatedAt: now,
    })
    .where(eq(schema.creditAccounts.userId, input.userId))
    .returning();

  const [reservation] = await tx
    .insert(schema.creditReservations)
    .values({
      id: input.reservationId,
      userId: input.userId,
      reason: input.reason,
      totalCredits: input.amount,
      monthlyDebited: fromMonthlyWhole,
      purchasedDebited: fromPurchasedWhole,
      monthlyDebitedMillicredits: fromGrantMc,
      purchasedDebitedMillicredits: fromPurchasedMc,
      state: "reserved",
      metadata: input.metadata ?? {},
      createdAt: nowIso,
    })
    .returning();

  await tx.insert(schema.creditLedgerEntries).values({
    userId: input.userId,
    gameId: extractOptionalGameId(input.metadata),
    operationKind: reasonToOperationKind(input.reason),
    targetId: input.reservationId,
    entryType: "debit",
    billedMillicredits: amountMc,
    unpriced: false,
    pricingSource: `house_${input.reason}`,
    idempotencyKey: `reserve:${input.reservationId}`,
    description: input.description ?? `Reserved credits for ${input.reason}`,
    metadata: input.metadata ?? {},
    monthlyDeltaMillicredits: -fromGrantMc,
    purchasedDeltaMillicredits: -fromPurchasedMc,
    grantBalanceAfterMillicredits: updated!.grantMillicredits,
    purchasedBalanceAfterMillicredits: updated!.purchasedMillicredits,
    createdAt: now,
  });

  return {
    wallet: toWalletSnapshot(updated!),
    reservation: reservation!,
    created: true,
  };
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
 * Partial rebates restore `purchased_millicredits` first, then `grant_millicredits`
 * while an allowance cap is active (overflowing to purchased if sub ended mid-game).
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

  const now = new Date();
  const nowIso = now.toISOString();
  if (rebate === 0) {
    const [settled] = await tx
      .update(schema.creditReservations)
      .set({ state: "settled", settledAt: nowIso })
      .where(eq(schema.creditReservations.id, reservation.id))
      .returning();
    return { wallet, reservation: settled!, changed: true };
  }

  const rebateMc = rebate * MILLICREDITS_PER_CREDIT;
  const restorePurchasedMc = Math.min(reservation.purchasedDebitedMillicredits, rebateMc);
  const remainingRebateMc = rebateMc - restorePurchasedMc;
  const canRestoreGrant = wallet.monthlyAllowanceMillicredits > 0;
  const activeGrantForCapMc = Math.max(
    0,
    wallet.grantMillicredits - wallet.protectedExpiredGrantMillicredits,
  );
  const grantHeadroomMc = canRestoreGrant
    ? Math.max(0, wallet.monthlyAllowanceMillicredits - activeGrantForCapMc)
    : 0;
  const actualGrantDeltaMc = Math.min(
    reservation.monthlyDebitedMillicredits,
    remainingRebateMc,
    grantHeadroomMc,
  );
  // Never underpay a player's Early-Exit Rebate if their subscription ended or rollover cap is full.
  const overflowToPurchasedMc = remainingRebateMc - actualGrantDeltaMc;
  const totalPurchasedCreditMc = restorePurchasedMc + overflowToPurchasedMc;
  const nextGrantMc = wallet.grantMillicredits + actualGrantDeltaMc;

  const [updatedAccount] = await tx
    .update(schema.creditAccounts)
    .set({
      grantMillicredits: nextGrantMc,
      purchasedMillicredits: wallet.purchasedMillicredits + totalPurchasedCreditMc,
      version: wallet.version + 1,
      updatedAt: now,
    })
    .where(eq(schema.creditAccounts.userId, input.userId))
    .returning();

  const isFull = rebate === reservation.totalCredits;
  const restorePurchasedWhole = Math.min(
    reservation.purchasedDebited,
    Math.floor(restorePurchasedMc / MILLICREDITS_PER_CREDIT),
  );
  const restoreMonthlyWhole = Math.min(
    reservation.monthlyDebited,
    Math.floor(remainingRebateMc / MILLICREDITS_PER_CREDIT),
  );

  const [settled] = await tx
    .update(schema.creditReservations)
    .set({
      state: isFull ? "refunded" : "partially_refunded",
      refundedMonthly: restoreMonthlyWhole,
      refundedPurchased: restorePurchasedWhole,
      refundedMonthlyMillicredits: Math.min(
        reservation.monthlyDebitedMillicredits,
        remainingRebateMc,
      ),
      refundedPurchasedMillicredits: restorePurchasedMc,
      settledAt: nowIso,
    })
    .where(eq(schema.creditReservations.id, reservation.id))
    .returning();

  await tx.insert(schema.creditLedgerEntries).values({
    userId: input.userId,
    gameId: extractOptionalGameId(input.metadata ?? reservation.metadata),
    operationKind: "early_exit_rebate",
    targetId: reservation.id,
    entryType: "refund",
    billedMillicredits: actualGrantDeltaMc + totalPurchasedCreditMc,
    unpriced: false,
    pricingSource: "house_early_exit_rebate",
    idempotencyKey: `rebate:${reservation.id}`,
    description:
      input.rebateDescription ??
      `Early-exit rebate (${rebate} credits refunded)`,
    metadata: {
      requestedRebate: rebate,
      ...(input.metadata ?? {}),
    },
    monthlyDeltaMillicredits: actualGrantDeltaMc,
    purchasedDeltaMillicredits: totalPurchasedCreditMc,
    grantBalanceAfterMillicredits: updatedAccount!.grantMillicredits,
    purchasedBalanceAfterMillicredits: updatedAccount!.purchasedMillicredits,
    createdAt: now,
  });

  return {
    wallet: toWalletSnapshot(updatedAccount!),
    reservation: settled!,
    changed: true,
  };
}

export interface RefundHouseCreditsInput {
  reservationId: string;
  userId: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Performs a 100% refund of an unrefunded reservation (e.g. cancelled lobby or failed game).
 * Restores exact `purchasedDebitedMillicredits` to `purchased_millicredits`, and restores
 * `monthlyDebitedMillicredits` to `grant_millicredits` while an allowance cap is active.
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

  const remainingPurchasedMc =
    reservation.purchasedDebitedMillicredits - reservation.refundedPurchasedMillicredits;
  const remainingGrantMc =
    reservation.monthlyDebitedMillicredits - reservation.refundedMonthlyMillicredits;
  const canRestoreGrant = wallet.monthlyAllowanceMillicredits > 0;
  const activeGrantForCapMc = Math.max(
    0,
    wallet.grantMillicredits - wallet.protectedExpiredGrantMillicredits,
  );
  const grantHeadroomMc = canRestoreGrant
    ? Math.max(0, wallet.monthlyAllowanceMillicredits - activeGrantForCapMc)
    : 0;
  const grantDeltaMc = Math.min(remainingGrantMc, grantHeadroomMc);
  // Never underpay a full cancellation/failure refund if the subscription expired or rollover cap is full.
  const overflowGrantToPurchasedMc = remainingGrantMc - grantDeltaMc;
  const totalPurchasedRefundMc = remainingPurchasedMc + overflowGrantToPurchasedMc;
  const nextGrantMc = wallet.grantMillicredits + grantDeltaMc;
  const now = new Date();
  const nowIso = now.toISOString();

  const [updatedAccount] = await tx
    .update(schema.creditAccounts)
    .set({
      grantMillicredits: nextGrantMc,
      purchasedMillicredits: wallet.purchasedMillicredits + totalPurchasedRefundMc,
      version: wallet.version + 1,
      updatedAt: now,
    })
    .where(eq(schema.creditAccounts.userId, input.userId))
    .returning();

  const [refundedReservation] = await tx
    .update(schema.creditReservations)
    .set({
      state: "refunded",
      refundedMonthly: reservation.monthlyDebited,
      refundedPurchased: reservation.purchasedDebited,
      refundedMonthlyMillicredits: reservation.monthlyDebitedMillicredits,
      refundedPurchasedMillicredits: reservation.purchasedDebitedMillicredits,
      settledAt: nowIso,
    })
    .where(eq(schema.creditReservations.id, reservation.id))
    .returning();

  await tx.insert(schema.creditLedgerEntries).values({
    userId: input.userId,
    gameId: extractOptionalGameId(input.metadata ?? reservation.metadata),
    operationKind: reasonToOperationKind(reservation.reason),
    targetId: reservation.id,
    entryType: "refund",
    billedMillicredits: grantDeltaMc + totalPurchasedRefundMc,
    unpriced: false,
    pricingSource: `house_${reservation.reason}_refund`,
    idempotencyKey: `refund:${reservation.id}`,
    description:
      input.description ?? `Refunded credits for ${reservation.reason}`,
    metadata: {
      ...(input.metadata ?? {}),
      ...(overflowGrantToPurchasedMc > 0
        ? { overflowGrantToPurchasedMillicredits: overflowGrantToPurchasedMc }
        : {}),
    },
    monthlyDeltaMillicredits: grantDeltaMc,
    purchasedDeltaMillicredits: totalPurchasedRefundMc,
    grantBalanceAfterMillicredits: updatedAccount!.grantMillicredits,
    purchasedBalanceAfterMillicredits: updatedAccount!.purchasedMillicredits,
    createdAt: now,
  });

  return {
    wallet: toWalletSnapshot(updatedAccount!),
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
  const [account] = await db
    .select()
    .from(schema.creditAccounts)
    .where(eq(schema.creditAccounts.userId, userId));
  const maxReturnCount = Math.min(100, Math.max(0, requestedLimit));
  const rawFetchLimit = maxReturnCount <= 0 ? 0 : Math.min(250, Math.max(maxReturnCount * 10, 50));
  const rawJoinedEntries =
    rawFetchLimit <= 0
      ? []
      : await db
          .select({
            entry: schema.creditLedgerEntries,
            holdIdempotencyKey: schema.creditHolds.idempotencyKey,
            episodeTitle: schema.gameEpisodePresentations.title,
            gameSlug: schema.games.slug,
          })
          .from(schema.creditLedgerEntries)
          .leftJoin(
            schema.creditHolds,
            eq(schema.creditLedgerEntries.holdId, schema.creditHolds.id),
          )
          .leftJoin(
            schema.games,
            eq(schema.creditLedgerEntries.gameId, schema.games.id),
          )
          .leftJoin(
            schema.gameEpisodePresentations,
            eq(schema.creditLedgerEntries.gameId, schema.gameEpisodePresentations.gameId),
          )
          .where(eq(schema.creditLedgerEntries.userId, userId))
          .orderBy(desc(schema.creditLedgerEntries.createdAt), desc(schema.creditLedgerEntries.id))
          .limit(rawFetchLimit);
  const rawEntries: LedgerRowWithContext[] = coalesceVisualLedgerRows(
    rawJoinedEntries.map((row) => ({
      ...row.entry,
      holdIdempotencyKey: row.holdIdempotencyKey ?? null,
      gameTitle: row.episodeTitle?.trim() || row.gameSlug?.trim() || null,
    })),
  ).slice(0, maxReturnCount);

  const grantMillicredits = account?.grantMillicredits ?? 0;
  const purchasedMillicredits = account?.purchasedMillicredits ?? 0;
  const heldMillicredits = account?.heldMillicredits ?? 0;
  const monthlyAllowanceMillicredits = account?.monthlyAllowanceMillicredits ?? 0;
  const protectedExpiredGrantMillicredits = Math.min(
    grantMillicredits,
    Math.max(0, account?.protectedExpiredGrantMillicredits ?? 0),
  );
  const spendableGrantMillicredits = Math.max(
    0,
    grantMillicredits - protectedExpiredGrantMillicredits,
  );
  const availableMillicredits = Math.max(
    0,
    Math.min(
      grantMillicredits + purchasedMillicredits - heldMillicredits,
      spendableGrantMillicredits + purchasedMillicredits,
    ),
  );

  return {
    monthlyBalance: Math.floor(spendableGrantMillicredits / MILLICREDITS_PER_CREDIT),
    purchasedGrant: Math.floor(purchasedMillicredits / MILLICREDITS_PER_CREDIT),
    totalCredits: Math.floor(availableMillicredits / MILLICREDITS_PER_CREDIT),
    heldCredits: Math.ceil(heldMillicredits / MILLICREDITS_PER_CREDIT),
    monthlyAllowanceCap: Math.floor(
      monthlyAllowanceMillicredits / MILLICREDITS_PER_CREDIT,
    ),
    grantMillicredits,
    purchasedMillicredits,
    heldMillicredits,
    protectedExpiredGrantMillicredits,
    availableMillicredits,
    billingMode: account?.billingMode ?? ("credit_enforced" as CreditBillingMode),
    paused: Boolean(account?.paused),
    updatedAt: account?.updatedAt.toISOString() ?? null,
    recentEntries: rawEntries.map(mapLedgerRowForWallet),
  };
}
