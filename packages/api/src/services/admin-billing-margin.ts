import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { CUSTOM_GAME_RECOVERY_GRACE_HOURS } from "@influence/engine/game-model-routing";
import { MILLICREDITS_PER_CREDIT } from "@influence/engine/credit-metering";
import { schema, type DrizzleDB } from "../db/index.js";
import type { StripeMode } from "../db/billing-schema.js";
import {
  CUSTOM_GAME_HOST_RESERVATION_REASON,
  FRONTIER_SEAT_RESERVATION_REASON,
} from "./frontier-seat-billing.js";
import { OWNER_LEARNING_REVIEW_RESERVATION_REASON } from "./owner-learning-models.js";

const ACTIVE_SUBSCRIPTION_STATUSES = ["active", "trialing"] as const;
const RETAIL_USD_PER_CREDIT = 0.01;
const PRODUCTION_OPERATION_KINDS = [
  "visual_scene",
  "audio_track",
  "audio_clip_retake",
  "render_export",
  "render_trailer",
  "house_cut",
  "episode_name",
  "studio_copilot",
] as const;

export type AdminBillingWindow = "24h" | "7d" | "30d" | "all";

export function parseAdminBillingWindow(raw: string | undefined): AdminBillingWindow | null {
  if (!raw || raw === "all") return "all";
  if (raw === "24h" || raw === "7d" || raw === "30d") return raw;
  return null;
}

function windowStartDate(window: AdminBillingWindow, now: Date): Date | null {
  if (window === "24h") return new Date(now.getTime() - 24 * 3_600_000);
  if (window === "7d") return new Date(now.getTime() - 7 * 24 * 3_600_000);
  if (window === "30d") return new Date(now.getTime() - 30 * 24 * 3_600_000);
  return null;
}

export interface AdminBillingReasonBreakdown {
  reason: string;
  reservedCredits: number;
  settledNetCredits: number;
  earlyExitRebatedCredits: number;
  refundedCredits: number;
  settledCount: number;
  refundedCount: number;
  reservedCount: number;
  settledNetRetailUsd: number;
}

export interface AdminBillingFrontierModelBreakdown {
  catalogId: string;
  settledCount: number;
  earlyExitCount: number;
  refundedCount: number;
  reservedCount: number;
  settledNetCredits: number;
  settledNetRetailUsd: number;
}

export interface AdminBillingProductionOperationBreakdown {
  operationKind: string;
  userPaidNetCredits: number;
  userPaidNetMillicredits: number;
  userPaidRetailUsd: number;
  userPaidProviderCostUsd: number;
  userPaidEntryCount: number;
  userPaidUnpricedCount: number;
  adminMeteredCredits: number;
  adminMeteredMillicredits: number;
  adminMeteredProviderCostUsd: number;
  adminMeteredEntryCount: number;
  adminMeteredUnpricedCount: number;
}

export interface AdminSuspendedCreditHold {
  gameId: string;
  slug: string;
  gameKind: string;
  lockedCredits: number;
  reservationCount: number;
  suspendedAt: string;
  hoursSuspended: number;
  hoursRemainingInGraceWindow: number;
  eligibleForAutoRefund: boolean;
}

export interface AdminBillingMarginTelemetry {
  generatedAt: string;
  window: AdminBillingWindow;
  windowSince: string | null;
  stripeMode: StripeMode;
  recoveryGraceHours: number;
  subscriptions: {
    activeCount: number;
    estimatedMrrCents: number;
  };
  checkouts: {
    fulfilledCount: number;
    grossRevenueCents: number;
    subscriptionRevenueCents: number;
    creditPackRevenueCents: number;
  };
  credits: {
    reservedCredits: number;
    settledNetCredits: number;
    earlyExitRebatedCredits: number;
    refundedCredits: number;
    settledNetRetailUsd: number;
    byReason: AdminBillingReasonBreakdown[];
  };
  production: {
    userPaidNetCredits: number;
    userPaidNetMillicredits: number;
    userPaidRetailUsd: number;
    userPaidProviderCostMicrousd: number;
    userPaidProviderCostUsd: number;
    userPaidGrossMarginUsd: number | null;
    userPaidGrossMarginPct: number | null;
    userPaidUnpricedCount: number;
    adminMeteredCredits: number;
    adminMeteredMillicredits: number;
    adminMeteredProviderCostMicrousd: number;
    adminMeteredProviderCostUsd: number;
    adminMeteredUnpricedCount: number;
    activeHeldCredits: number;
    byOperationKind: AdminBillingProductionOperationBreakdown[];
  };
  paidGamesMargin: {
    paidGameCount: number;
    pricedGameCount: number;
    incompleteCostGameCount: number;
    indeterminateCallCount: number;
    settledNetCredits: number;
    retailUsd: number;
    providerCostMicrousd: number;
    providerCostUsd: number;
    grossMarginUsd: number | null;
    grossMarginPct: number | null;
    byGameKind: Array<{
      gameKind: string;
      gameCount: number;
      pricedGameCount: number;
      incompleteCostGameCount: number;
      indeterminateCallCount: number;
      settledNetCredits: number;
      retailUsd: number;
      providerCostUsd: number;
      grossMarginUsd: number | null;
      grossMarginPct: number | null;
    }>;
  };
  frontierModels: AdminBillingFrontierModelBreakdown[];
  suspendedHolds: AdminSuspendedCreditHold[];
}

function roundUsd(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function roundPct(marginUsd: number, retailUsd: number): number | null {
  if (retailUsd <= 0) return null;
  return Math.round((marginUsd / retailUsd) * 1000) / 10;
}

function isFailedCustomerHoldReleaseCogs(row: {
  entryType: string;
  idempotencyKey: string | null;
  pricingSource: string;
}): boolean {
  return (
    row.entryType === "admin_telemetry" &&
    (Boolean(row.idempotencyKey?.startsWith("hold-release-cogs:")) ||
      row.pricingSource === "hold_release_cogs")
  );
}

export async function readAdminBillingMarginTelemetry(
  db: DrizzleDB,
  options: {
    stripeMode: StripeMode;
    window?: AdminBillingWindow;
    now?: Date;
  },
): Promise<AdminBillingMarginTelemetry> {
  const now = options.now ?? new Date();
  const window: AdminBillingWindow = options.window ?? "all";
  const sinceDate = windowStartDate(window, now);
  const sinceIso = sinceDate?.toISOString() ?? null;
  const graceHours = CUSTOM_GAME_RECOVERY_GRACE_HOURS;

  const [
    activeSubs,
    fulfilledCheckouts,
    closedReservations,
    openReservedAllTime,
    productionLedgerRows,
    enforcedHeldRow,
  ] = await Promise.all([
    db
      .select({
        stripeSubscriptionId: schema.billingSubscriptions.stripeSubscriptionId,
        stripePriceId: schema.billingSubscriptions.stripePriceId,
      })
      .from(schema.billingSubscriptions)
      .where(
        and(
          eq(schema.billingSubscriptions.stripeMode, options.stripeMode),
          sql`${schema.billingSubscriptions.planId} <> 'unrecognized'`,
          inArray(schema.billingSubscriptions.status, [...ACTIVE_SUBSCRIPTION_STATUSES]),
        ),
      ),
    // Filter completed checkouts by fulfillment timestamp (falling back to createdAt).
    db
      .select({
        kind: schema.billingCheckoutOperations.kind,
        expectedAmountCents: schema.billingCheckoutOperations.expectedAmountCents,
      })
      .from(schema.billingCheckoutOperations)
      .where(
        and(
          eq(schema.billingCheckoutOperations.stripeMode, options.stripeMode),
          eq(schema.billingCheckoutOperations.status, "completed"),
          sinceIso
            ? sql`coalesce(${schema.billingCheckoutOperations.fulfilledAt}, ${schema.billingCheckoutOperations.createdAt}) >= ${sinceIso}`
            : undefined,
        ),
      ),
    // Filter closed (settled/refunded) reservations by settlement timestamp (falling back to createdAt).
    db
      .select({
        id: schema.creditReservations.id,
        userId: schema.creditReservations.userId,
        reason: schema.creditReservations.reason,
        totalCredits: schema.creditReservations.totalCredits,
        refundedMonthly: schema.creditReservations.refundedMonthly,
        refundedPurchased: schema.creditReservations.refundedPurchased,
        refundedMonthlyMillicredits: schema.creditReservations.refundedMonthlyMillicredits,
        refundedPurchasedMillicredits: schema.creditReservations.refundedPurchasedMillicredits,
        state: schema.creditReservations.state,
        metadata: schema.creditReservations.metadata,
        createdAt: schema.creditReservations.createdAt,
      })
      .from(schema.creditReservations)
      .where(
        and(
          inArray(schema.creditReservations.state, ["settled", "partially_refunded", "refunded"]),
          sinceIso
            ? sql`coalesce(${schema.creditReservations.settledAt}, ${schema.creditReservations.createdAt}) >= ${sinceIso}`
            : undefined,
        ),
      ),
    // Live open reservations are current-state snapshots across all time regardless of window.
    db
      .select({
        reason: schema.creditReservations.reason,
        totalCredits: schema.creditReservations.totalCredits,
        metadata: schema.creditReservations.metadata,
        createdAt: schema.creditReservations.createdAt,
      })
      .from(schema.creditReservations)
      .where(eq(schema.creditReservations.state, "reserved")),
    db
      .select({
        operationKind: schema.creditLedgerEntries.operationKind,
        entryType: schema.creditLedgerEntries.entryType,
        billedMillicredits: schema.creditLedgerEntries.billedMillicredits,
        providerCostMicrousd: schema.creditLedgerEntries.providerCostMicrousd,
        unpriced: schema.creditLedgerEntries.unpriced,
        idempotencyKey: schema.creditLedgerEntries.idempotencyKey,
        pricingSource: schema.creditLedgerEntries.pricingSource,
      })
      .from(schema.creditLedgerEntries)
      .where(
        and(
          inArray(schema.creditLedgerEntries.operationKind, [...PRODUCTION_OPERATION_KINDS]),
          inArray(schema.creditLedgerEntries.entryType, ["debit", "refund", "admin_telemetry"]),
          sinceDate ? gte(schema.creditLedgerEntries.createdAt, sinceDate) : undefined,
        ),
      ),
    db
      .select({
        heldMillicredits: sql<number>`coalesce(sum(${schema.creditHolds.heldMillicredits}), 0)::bigint`,
      })
      .from(schema.creditHolds)
      .innerJoin(
        schema.creditAccounts,
        eq(schema.creditAccounts.userId, schema.creditHolds.userId),
      )
      .where(
        and(
          inArray(schema.creditHolds.state, ["held", "uncertain"]),
          sql`${schema.creditHolds.idempotencyKey} NOT LIKE 'opexempt:%'`,
          sql`(${schema.creditAccounts.billingMode} = 'credit_enforced' OR (${schema.creditAccounts.billingMode} = 'admin_metered' AND (${schema.creditHolds.idempotencyKey} LIKE 'fixed:%' OR ${schema.creditHolds.idempotencyKey} LIKE 'enforced:%')))`,
        ),
      ),
  ]);

  // Subscription MRR from catalog prices (fallback $19/mo = 1900 cents).
  const catalogItems = await db
    .select({
      stripePriceId: schema.billingCatalogItems.stripePriceId,
      unitAmountCents: schema.billingCatalogItems.unitAmountCents,
    })
    .from(schema.billingCatalogItems)
    .where(eq(schema.billingCatalogItems.stripeMode, options.stripeMode));
  const priceByStripeId = new Map(
    catalogItems.map((item) => [item.stripePriceId, item.unitAmountCents]),
  );
  const estimatedMrrCents = activeSubs.reduce(
    (sum, sub) => sum + (priceByStripeId.get(sub.stripePriceId) ?? 1900),
    0,
  );

  let grossRevenueCents = 0;
  let subscriptionRevenueCents = 0;
  let creditPackRevenueCents = 0;
  for (const checkout of fulfilledCheckouts) {
    grossRevenueCents += checkout.expectedAmountCents;
    if (checkout.kind === "subscription") {
      subscriptionRevenueCents += checkout.expectedAmountCents;
    } else {
      creditPackRevenueCents += checkout.expectedAmountCents;
    }
  }

  const byReasonMap = new Map<string, AdminBillingReasonBreakdown>();
  const ensureReason = (reason: string): AdminBillingReasonBreakdown => {
    let row = byReasonMap.get(reason);
    if (!row) {
      row = {
        reason,
        reservedCredits: 0,
        settledNetCredits: 0,
        earlyExitRebatedCredits: 0,
        refundedCredits: 0,
        settledCount: 0,
        refundedCount: 0,
        reservedCount: 0,
        settledNetRetailUsd: 0,
      };
      byReasonMap.set(reason, row);
    }
    return row;
  };
  for (const known of [
    CUSTOM_GAME_HOST_RESERVATION_REASON,
    FRONTIER_SEAT_RESERVATION_REASON,
    OWNER_LEARNING_REVIEW_RESERVATION_REASON,
  ]) {
    ensureReason(known);
  }

  const frontierModelMap = new Map<string, AdminBillingFrontierModelBreakdown>();
  const ensureFrontierModel = (catalogId: string): AdminBillingFrontierModelBreakdown => {
    let modelRow = frontierModelMap.get(catalogId);
    if (!modelRow) {
      modelRow = {
        catalogId,
        settledCount: 0,
        earlyExitCount: 0,
        refundedCount: 0,
        reservedCount: 0,
        settledNetCredits: 0,
        settledNetRetailUsd: 0,
      };
      frontierModelMap.set(catalogId, modelRow);
    }
    return modelRow;
  };

  const settledCreditsByGameId = new Map<string, number>();
  const openReservationsByGameId = new Map<
    string,
    { lockedCredits: number; reservationCount: number; earliestCreatedAt: string }
  >();

  let reservedCredits = 0;
  let settledNetCredits = 0;
  let earlyExitRebatedCredits = 0;
  let refundedCredits = 0;

  // 1. Live open reservations (always current-state across all time).
  for (const res of openReservedAllTime) {
    const bucket = ensureReason(res.reason);
    reservedCredits += res.totalCredits;
    bucket.reservedCredits += res.totalCredits;
    bucket.reservedCount += 1;

    const meta =
      res.metadata && typeof res.metadata === "object"
        ? (res.metadata as Record<string, unknown>)
        : {};
    if (res.reason === FRONTIER_SEAT_RESERVATION_REASON && typeof meta.catalogId === "string") {
      ensureFrontierModel(meta.catalogId).reservedCount += 1;
    }

    const isGameReason =
      res.reason === CUSTOM_GAME_HOST_RESERVATION_REASON ||
      res.reason === FRONTIER_SEAT_RESERVATION_REASON;
    if (!isGameReason) continue;
    const gameId =
      typeof meta.activeGameId === "string"
        ? meta.activeGameId
        : typeof meta.gameId === "string"
          ? meta.gameId
          : null;
    if (!gameId) continue;
    const entry = openReservationsByGameId.get(gameId) ?? {
      lockedCredits: 0,
      reservationCount: 0,
      earliestCreatedAt: res.createdAt,
    };
    entry.lockedCredits += res.totalCredits;
    entry.reservationCount += 1;
    if (res.createdAt < entry.earliestCreatedAt) {
      entry.earliestCreatedAt = res.createdAt;
    }
    openReservationsByGameId.set(gameId, entry);
  }

  // 2. Windowed closed (settled / partially_refunded / refunded) reservations.
  for (const res of closedReservations) {
    const bucket = ensureReason(res.reason);
    const meta =
      res.metadata && typeof res.metadata === "object"
        ? (res.metadata as Record<string, unknown>)
        : {};
    const gameId =
      typeof meta.activeGameId === "string"
        ? meta.activeGameId
        : typeof meta.gameId === "string"
          ? meta.gameId
          : null;
    const isGameReason =
      res.reason === CUSTOM_GAME_HOST_RESERVATION_REASON ||
      res.reason === FRONTIER_SEAT_RESERVATION_REASON;

    if (res.state === "refunded") {
      // F-018: Report actual restored credits (excluding expired/unrevived monthly portions).
      const actualRefundedMc =
        Number(res.refundedMonthlyMillicredits ?? 0) +
        Number(res.refundedPurchasedMillicredits ?? 0);
      const actualRefunded =
        actualRefundedMc > 0
          ? Math.round((actualRefundedMc / MILLICREDITS_PER_CREDIT) * 1000) / 1000
          : res.refundedMonthly + res.refundedPurchased;
      refundedCredits += actualRefunded;
      bucket.refundedCredits += actualRefunded;
      bucket.refundedCount += 1;
      if (res.reason === FRONTIER_SEAT_RESERVATION_REASON && typeof meta.catalogId === "string") {
        ensureFrontierModel(meta.catalogId).refundedCount += 1;
      }
    } else if (res.state === "settled" || res.state === "partially_refunded") {
      const rebatedMc =
        Number(res.refundedMonthlyMillicredits ?? 0) +
        Number(res.refundedPurchasedMillicredits ?? 0);
      const rebated =
        rebatedMc > 0
          ? Math.round((rebatedMc / MILLICREDITS_PER_CREDIT) * 1000) / 1000
          : res.refundedMonthly + res.refundedPurchased;
      const net = Math.max(0, Math.round((res.totalCredits - rebated) * 1000) / 1000);
      settledNetCredits += net;
      earlyExitRebatedCredits += rebated;
      bucket.settledNetCredits += net;
      bucket.earlyExitRebatedCredits += rebated;
      bucket.settledCount += 1;
      if (isGameReason && gameId) {
        settledCreditsByGameId.set(
          gameId,
          (settledCreditsByGameId.get(gameId) ?? 0) + net,
        );
      }
      if (res.reason === FRONTIER_SEAT_RESERVATION_REASON && typeof meta.catalogId === "string") {
        const modelRow = ensureFrontierModel(meta.catalogId);
        modelRow.settledCount += 1;
        if (rebated > 0) modelRow.earlyExitCount += 1;
        modelRow.settledNetCredits += net;
        modelRow.settledNetRetailUsd = roundUsd(
          modelRow.settledNetCredits * RETAIL_USD_PER_CREDIT,
        );
      }
    }
  }

  for (const row of byReasonMap.values()) {
    row.settledNetRetailUsd = roundUsd(row.settledNetCredits * RETAIL_USD_PER_CREDIT);
  }

  // 3. Aggregate post-game Visual/Audio & Studio credit burn from `credit_ledger_entries`.
  // Accumulate debits and refunds independently (order-invariant), attribute failed customer
  // hold-release COGS to customer costs (not admin telemetry), and preserve unpriced flags.
  const prodByKind = new Map<
    string,
    {
      userPaidDebitMc: number;
      userPaidRefundMc: number;
      userPaidProviderCostMicrousd: number;
      userPaidEntryCount: number;
      userPaidUnpricedCount: number;
      adminMeteredMc: number;
      adminMeteredProviderCostMicrousd: number;
      adminMeteredEntryCount: number;
      adminMeteredUnpricedCount: number;
    }
  >();
  let prodUserPaidDebitMc = 0;
  let prodUserPaidRefundMc = 0;
  let prodUserPaidCostMicrousd = 0;
  let prodUserPaidUnpricedCount = 0;
  let prodAdminMeteredMc = 0;
  let prodAdminMeteredCostMicrousd = 0;
  let prodAdminMeteredUnpricedCount = 0;

  for (const row of productionLedgerRows) {
    const bucket = prodByKind.get(row.operationKind) ?? {
      userPaidDebitMc: 0,
      userPaidRefundMc: 0,
      userPaidProviderCostMicrousd: 0,
      userPaidEntryCount: 0,
      userPaidUnpricedCount: 0,
      adminMeteredMc: 0,
      adminMeteredProviderCostMicrousd: 0,
      adminMeteredEntryCount: 0,
      adminMeteredUnpricedCount: 0,
    };
    const mc = Math.abs(Number(row.billedMillicredits ?? 0));
    const missingCost = row.unpriced || row.providerCostMicrousd === null;
    // Always preserve known provider cost subtotals even when `unpriced` is true
    // (e.g. a partially priced rollup with one priced attempt and one unpriced retry).
    const cost =
      row.providerCostMicrousd !== null
        ? Math.max(0, Number(row.providerCostMicrousd))
        : 0;

    if (row.entryType === "debit") {
      bucket.userPaidDebitMc += mc;
      bucket.userPaidProviderCostMicrousd += cost;
      bucket.userPaidEntryCount += 1;
      prodUserPaidDebitMc += mc;
      prodUserPaidCostMicrousd += cost;
      if (missingCost) {
        bucket.userPaidUnpricedCount += 1;
        prodUserPaidUnpricedCount += 1;
      }
    } else if (row.entryType === "refund") {
      bucket.userPaidRefundMc += mc;
      prodUserPaidRefundMc += mc;
    } else if (isFailedCustomerHoldReleaseCogs(row)) {
      // Failed fixed-price customer upgrade: zero revenue, real provider COGS attributed to customer margin.
      bucket.userPaidProviderCostMicrousd += cost;
      prodUserPaidCostMicrousd += cost;
      if (missingCost) {
        bucket.userPaidUnpricedCount += 1;
        prodUserPaidUnpricedCount += 1;
      }
    } else if (row.entryType === "admin_telemetry") {
      bucket.adminMeteredMc += mc;
      bucket.adminMeteredProviderCostMicrousd += cost;
      bucket.adminMeteredEntryCount += 1;
      prodAdminMeteredMc += mc;
      prodAdminMeteredCostMicrousd += cost;
      if (missingCost) {
        bucket.adminMeteredUnpricedCount += 1;
        prodAdminMeteredUnpricedCount += 1;
      }
    }
    prodByKind.set(row.operationKind, bucket);
  }

  const prodUserPaidNetMc = prodUserPaidDebitMc - prodUserPaidRefundMc;
  const prodUserPaidNetCredits = Math.round(prodUserPaidNetMc / MILLICREDITS_PER_CREDIT);
  const prodUserPaidRetailUsd = roundUsd((prodUserPaidNetMc / MILLICREDITS_PER_CREDIT) * RETAIL_USD_PER_CREDIT);
  const prodUserPaidProviderCostUsd = roundUsd(prodUserPaidCostMicrousd / 1_000_000);
  const prodUserPaidGrossMarginUsd =
    prodUserPaidUnpricedCount > 0
      ? null
      : roundUsd(prodUserPaidRetailUsd - prodUserPaidProviderCostUsd);
  const prodUserPaidGrossMarginPct =
    prodUserPaidGrossMarginUsd === null
      ? null
      : roundPct(prodUserPaidGrossMarginUsd, prodUserPaidRetailUsd);
  const prodAdminMeteredCredits = Math.round(prodAdminMeteredMc / MILLICREDITS_PER_CREDIT);
  const prodAdminMeteredProviderCostUsd = roundUsd(prodAdminMeteredCostMicrousd / 1_000_000);
  const activeProductionHeldCredits = Math.ceil(
    Math.max(0, Number(enforcedHeldRow[0]?.heldMillicredits ?? 0)) / MILLICREDITS_PER_CREDIT,
  );
  const productionByOperationKind: AdminBillingProductionOperationBreakdown[] = [
    ...prodByKind.entries(),
  ]
    .map(([operationKind, b]) => {
      const userPaidNetMillicredits = b.userPaidDebitMc - b.userPaidRefundMc;
      const userPaidNetCredits = Math.round(userPaidNetMillicredits / MILLICREDITS_PER_CREDIT);
      const adminMeteredCredits = Math.round(b.adminMeteredMc / MILLICREDITS_PER_CREDIT);
      return {
        operationKind,
        userPaidNetCredits,
        userPaidNetMillicredits,
        userPaidRetailUsd: roundUsd((userPaidNetMillicredits / MILLICREDITS_PER_CREDIT) * RETAIL_USD_PER_CREDIT),
        userPaidProviderCostUsd: roundUsd(b.userPaidProviderCostMicrousd / 1_000_000),
        userPaidEntryCount: b.userPaidEntryCount,
        userPaidUnpricedCount: b.userPaidUnpricedCount,
        adminMeteredCredits,
        adminMeteredMillicredits: b.adminMeteredMc,
        adminMeteredProviderCostUsd: roundUsd(b.adminMeteredProviderCostMicrousd / 1_000_000),
        adminMeteredEntryCount: b.adminMeteredEntryCount,
        adminMeteredUnpricedCount: b.adminMeteredUnpricedCount,
      };
    })
    .sort(
      (a, b) =>
        Math.abs(b.userPaidNetMillicredits) + b.adminMeteredMillicredits
        - (Math.abs(a.userPaidNetMillicredits) + a.adminMeteredMillicredits),
    );

  // Join settled paid games with provider spend entries for actual gross margin.
  const paidGameIds = [...settledCreditsByGameId.keys()];
  const byGameKindMap = new Map<
    string,
    {
      gameCount: number;
      pricedGameCount: number;
      incompleteCostGameCount: number;
      indeterminateCallCount: number;
      settledNetCredits: number;
      providerCostMicrousd: number;
    }
  >();
  let paidGamesProviderCostMicrousd = 0;
  let paidGamesSettledCreditsTotal = 0;
  let paidGamesPricedCount = 0;
  let paidGamesIncompleteCostCount = 0;
  let paidGamesIndeterminateCallCount = 0;

  if (paidGameIds.length > 0) {
    // Walk `game_retries` lineage until all unseen ancestors are traversed (F-026) so sunk
    // LLM spend on retried attempts is attributed to the settled replacement game without
    // silently truncating long retry chains.
    const lineageByFinalGame = new Map<string, Set<string>>();
    const truncatedFinalGames = new Set<string>();
    const allSpendGameIds = new Set<string>(paidGameIds);
    for (const id of paidGameIds) {
      lineageByFinalGame.set(id, new Set([id]));
    }
    let frontier = [...paidGameIds];
    const MAX_LINEAGE_HOPS = 1000;
    let hops = 0;
    while (frontier.length > 0) {
      if (hops >= MAX_LINEAGE_HOPS) {
        const frontierSet = new Set(frontier);
        for (const [finalId, set] of lineageByFinalGame) {
          for (const node of frontierSet) {
            if (set.has(node)) {
              truncatedFinalGames.add(finalId);
              break;
            }
          }
        }
        break;
      }
      hops += 1;
      const retryLinks = await db
        .select({
          originalGameId: schema.gameRetries.originalGameId,
          replacementGameId: schema.gameRetries.replacementGameId,
        })
        .from(schema.gameRetries)
        .where(inArray(schema.gameRetries.replacementGameId, frontier));
      const nextFrontier: string[] = [];
      for (const link of retryLinks) {
        for (const [, set] of lineageByFinalGame) {
          if (set.has(link.replacementGameId) && !set.has(link.originalGameId)) {
            set.add(link.originalGameId);
            if (!allSpendGameIds.has(link.originalGameId)) {
              allSpendGameIds.add(link.originalGameId);
              nextFrontier.push(link.originalGameId);
            }
          }
        }
      }
      frontier = nextFrontier;
    }

    const hasMaterialUsageEvidence = sql`(
      ${schema.gameProviderSpendEntries.promptTokens} > 0
      or ${schema.gameProviderSpendEntries.cachedTokens} > 0
      or ${schema.gameProviderSpendEntries.completionTokens} > 0
      or ${schema.gameProviderSpendEntries.reasoningTokens} > 0
      or ${schema.gameProviderSpendEntries.totalTokens} > 0
      or (
        case
          when btrim(coalesce(${schema.gameProviderSpendEntries.safeMetadata}->>'cacheWriteTokens', '')) ~ '^[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$'
            then (btrim(${schema.gameProviderSpendEntries.safeMetadata}->>'cacheWriteTokens'))::numeric > 0
          else false
        end
      )
      or (
        case
          when btrim(coalesce(${schema.gameProviderSpendEntries.providerNativeAmount}, '')) = ''
            then false
          when btrim(${schema.gameProviderSpendEntries.providerNativeAmount}) ~ '^[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$'
            then (btrim(${schema.gameProviderSpendEntries.providerNativeAmount}))::numeric > 0
          else true
        end
      )
    )`;

    const [lineageGameRows, spendRows] = await Promise.all([
      db
        .select({
          id: schema.games.id,
          gameKind: schema.games.gameKind,
          startedAt: schema.games.startedAt,
        })
        .from(schema.games)
        .where(inArray(schema.games.id, [...allSpendGameIds])),
      db
        .select({
          gameId: schema.gameProviderSpendEntries.gameId,
          costMicrousd: sql<number>`coalesce(sum(coalesce(${schema.gameProviderSpendEntries.actualCostMicrousd}, ${schema.gameProviderSpendEntries.estimatedCostMicrousd})), 0)::bigint`,
          totalRowCount: sql<number>`count(*)::int`,
          pricedRowCount: sql<number>`count(*) filter (where ${schema.gameProviderSpendEntries.actualCostMicrousd} is not null or ${schema.gameProviderSpendEntries.estimatedCostMicrousd} is not null)::int`,
          // Materially unpriced calls: any unpriced succeeded call or any unpriced call with
          // recorded token/cache-write usage or a positive provider-native charge. Zero-usage
          // failed retries (429/5xx/transport) are non-billed and do not invalidate margin;
          // zero-usage unknown calls are tracked separately as indeterminate.
          unpricedRowCount: sql<number>`count(*) filter (where ${schema.gameProviderSpendEntries.actualCostMicrousd} is null and ${schema.gameProviderSpendEntries.estimatedCostMicrousd} is null and (${schema.gameProviderSpendEntries.callStatus} = 'succeeded' or ${hasMaterialUsageEvidence}))::int`,
          indeterminateRowCount: sql<number>`count(*) filter (where ${schema.gameProviderSpendEntries.actualCostMicrousd} is null and ${schema.gameProviderSpendEntries.estimatedCostMicrousd} is null and ${schema.gameProviderSpendEntries.callStatus} = 'unknown' and not (${hasMaterialUsageEvidence}))::int`,
        })
        .from(schema.gameProviderSpendEntries)
        .where(inArray(schema.gameProviderSpendEntries.gameId, [...allSpendGameIds]))
        .groupBy(schema.gameProviderSpendEntries.gameId),
    ]);

    const spendByGameId = new Map(
      spendRows.map((row) => [
        row.gameId,
        {
          costMicrousd: Number(row.costMicrousd ?? 0),
          totalRowCount: Number(row.totalRowCount ?? 0),
          pricedRowCount: Number(row.pricedRowCount ?? 0),
          unpricedRowCount: Number(row.unpricedRowCount ?? 0),
          indeterminateRowCount: Number(row.indeterminateRowCount ?? 0),
        },
      ]),
    );
    const gameMetaById = new Map(
      lineageGameRows.map((row) => [row.id, { gameKind: row.gameKind, startedAt: row.startedAt }]),
    );

    for (const gameId of paidGameIds) {
      const credits = settledCreditsByGameId.get(gameId) ?? 0;
      const lineageIds = lineageByFinalGame.get(gameId) ?? new Set([gameId]);
      let costMicrousd = 0;
      let missingRequiredSpendEvidence = truncatedFinalGames.has(gameId);
      let unpricedSpendRows = 0;
      let indeterminateSpendRows = 0;
      for (const lineageId of lineageIds) {
        const entry = spendByGameId.get(lineageId);
        const isSettledFinal = lineageId === gameId;
        const attemptMeta = gameMetaById.get(lineageId);
        const attemptStarted = Boolean(attemptMeta?.startedAt);
        if (!entry || entry.totalRowCount === 0) {
          // F-009: A priced retry ancestor can NEVER mask missing cost evidence on the settled
          // replacement game (or on any started retry attempt whose spend rows are missing).
          if (isSettledFinal || attemptStarted) {
            missingRequiredSpendEvidence = true;
          }
          continue;
        }
        // A completed settled game must have at least one priced spend row (avoid treating
        // a game with only 0-token failed/unknown rows as $0 COGS / 100% margin).
        if (isSettledFinal && entry.pricedRowCount === 0) {
          missingRequiredSpendEvidence = true;
        }
        costMicrousd += entry.costMicrousd;
        unpricedSpendRows += entry.unpricedRowCount;
        indeterminateSpendRows += entry.indeterminateRowCount;
      }
      const costComplete = !missingRequiredSpendEvidence && unpricedSpendRows === 0;
      const gameKind = gameMetaById.get(gameId)?.gameKind ?? "influence";
      paidGamesSettledCreditsTotal += credits;
      paidGamesProviderCostMicrousd += costMicrousd;
      paidGamesIndeterminateCallCount += indeterminateSpendRows;
      if (costComplete) {
        paidGamesPricedCount += 1;
      } else {
        paidGamesIncompleteCostCount += 1;
      }

      const kindBucket = byGameKindMap.get(gameKind) ?? {
        gameCount: 0,
        pricedGameCount: 0,
        incompleteCostGameCount: 0,
        indeterminateCallCount: 0,
        settledNetCredits: 0,
        providerCostMicrousd: 0,
      };
      kindBucket.gameCount += 1;
      kindBucket.indeterminateCallCount += indeterminateSpendRows;
      if (costComplete) {
        kindBucket.pricedGameCount += 1;
      } else {
        kindBucket.incompleteCostGameCount += 1;
      }
      kindBucket.settledNetCredits += credits;
      kindBucket.providerCostMicrousd += costMicrousd;
      byGameKindMap.set(gameKind, kindBucket);
    }
  }

  const paidGamesRetailUsd = roundUsd(
    paidGamesSettledCreditsTotal * RETAIL_USD_PER_CREDIT,
  );
  const paidGamesProviderCostUsd = roundUsd(
    paidGamesProviderCostMicrousd / 1_000_000,
  );
  const grossMarginUsd =
    paidGamesIncompleteCostCount > 0
      ? null
      : roundUsd(paidGamesRetailUsd - paidGamesProviderCostUsd);
  const grossMarginPct =
    grossMarginUsd === null ? null : roundPct(grossMarginUsd, paidGamesRetailUsd);

  // Live suspended games holding locked credits + 24h recovery window countdown.
  const suspendedHolds: AdminSuspendedCreditHold[] = [];
  const openGameIds = [...openReservationsByGameId.keys()];
  if (openGameIds.length > 0) {
    const suspendedGames = await db
      .select({
        id: schema.games.id,
        slug: schema.games.slug,
        gameKind: schema.games.gameKind,
        startedAt: schema.games.startedAt,
        endedAt: schema.games.endedAt,
      })
      .from(schema.games)
      .where(
        and(
          inArray(schema.games.id, openGameIds),
          eq(schema.games.status, "suspended"),
        ),
      );

    if (suspendedGames.length > 0) {
      const suspendedIds = suspendedGames.map((g) => g.id);
      const owners = await db
        .select({
          gameId: schema.gameRunOwners.gameId,
          revokedAt: schema.gameRunOwners.revokedAt,
          closedAt: schema.gameRunOwners.closedAt,
          expiresAt: schema.gameRunOwners.expiresAt,
          createdAt: schema.gameRunOwners.createdAt,
        })
        .from(schema.gameRunOwners)
        .where(inArray(schema.gameRunOwners.gameId, suspendedIds))
        .orderBy(desc(schema.gameRunOwners.createdAt));

      const latestOwnerByGame = new Map<
        string,
        { revokedAt: string | null; closedAt: string | null; expiresAt: string | null }
      >();
      for (const owner of owners) {
        if (!latestOwnerByGame.has(owner.gameId)) {
          latestOwnerByGame.set(owner.gameId, {
            revokedAt: owner.revokedAt,
            closedAt: owner.closedAt,
            expiresAt: owner.expiresAt,
          });
        }
      }

      for (const game of suspendedGames) {
        const hold = openReservationsByGameId.get(game.id)!;
        const latestOwner = latestOwnerByGame.get(game.id);
        const suspendedAt =
          latestOwner?.revokedAt ??
          latestOwner?.closedAt ??
          game.endedAt ??
          latestOwner?.expiresAt ??
          game.startedAt ??
          hold.earliestCreatedAt;
        const suspendedMs = Date.parse(suspendedAt);
        const elapsedHours = Number.isFinite(suspendedMs)
          ? Math.max(0, (now.getTime() - suspendedMs) / 3_600_000)
          : 0;
        const hoursSuspended = Math.round(elapsedHours * 10) / 10;
        const hoursRemainingInGraceWindow = Math.max(
          0,
          Math.round((graceHours - elapsedHours) * 10) / 10,
        );
        suspendedHolds.push({
          gameId: game.id,
          slug: game.slug,
          gameKind: game.gameKind,
          lockedCredits: hold.lockedCredits,
          reservationCount: hold.reservationCount,
          suspendedAt,
          hoursSuspended,
          hoursRemainingInGraceWindow,
          eligibleForAutoRefund: elapsedHours >= graceHours,
        });
      }
      suspendedHolds.sort((a, b) => b.hoursSuspended - a.hoursSuspended);
    }
  }

  return {
    generatedAt: now.toISOString(),
    window,
    windowSince: sinceIso,
    stripeMode: options.stripeMode,
    recoveryGraceHours: graceHours,
    subscriptions: {
      activeCount: activeSubs.length,
      estimatedMrrCents,
    },
    checkouts: {
      fulfilledCount: fulfilledCheckouts.length,
      grossRevenueCents,
      subscriptionRevenueCents,
      creditPackRevenueCents,
    },
    credits: {
      reservedCredits,
      settledNetCredits,
      earlyExitRebatedCredits,
      refundedCredits,
      settledNetRetailUsd: roundUsd(settledNetCredits * RETAIL_USD_PER_CREDIT),
      byReason: [...byReasonMap.values()],
    },
    production: {
      userPaidNetCredits: prodUserPaidNetCredits,
      userPaidNetMillicredits: prodUserPaidNetMc,
      userPaidRetailUsd: prodUserPaidRetailUsd,
      userPaidProviderCostMicrousd: prodUserPaidCostMicrousd,
      userPaidProviderCostUsd: prodUserPaidProviderCostUsd,
      userPaidGrossMarginUsd: prodUserPaidGrossMarginUsd,
      userPaidGrossMarginPct: prodUserPaidGrossMarginPct,
      userPaidUnpricedCount: prodUserPaidUnpricedCount,
      adminMeteredCredits: prodAdminMeteredCredits,
      adminMeteredMillicredits: prodAdminMeteredMc,
      adminMeteredProviderCostMicrousd: prodAdminMeteredCostMicrousd,
      adminMeteredProviderCostUsd: prodAdminMeteredProviderCostUsd,
      adminMeteredUnpricedCount: prodAdminMeteredUnpricedCount,
      activeHeldCredits: activeProductionHeldCredits,
      byOperationKind: productionByOperationKind,
    },
    paidGamesMargin: {
      paidGameCount: paidGameIds.length,
      pricedGameCount: paidGamesPricedCount,
      incompleteCostGameCount: paidGamesIncompleteCostCount,
      indeterminateCallCount: paidGamesIndeterminateCallCount,
      settledNetCredits: paidGamesSettledCreditsTotal,
      retailUsd: paidGamesRetailUsd,
      providerCostMicrousd: paidGamesProviderCostMicrousd,
      providerCostUsd: paidGamesProviderCostUsd,
      grossMarginUsd,
      grossMarginPct,
      byGameKind: [...byGameKindMap.entries()]
        .map(([gameKind, row]) => {
          const retailUsd = roundUsd(row.settledNetCredits * RETAIL_USD_PER_CREDIT);
          const providerCostUsd = roundUsd(row.providerCostMicrousd / 1_000_000);
          const marginUsd =
            row.incompleteCostGameCount > 0
              ? null
              : roundUsd(retailUsd - providerCostUsd);
          return {
            gameKind,
            gameCount: row.gameCount,
            pricedGameCount: row.pricedGameCount,
            incompleteCostGameCount: row.incompleteCostGameCount,
            indeterminateCallCount: row.indeterminateCallCount,
            settledNetCredits: row.settledNetCredits,
            retailUsd,
            providerCostUsd,
            grossMarginUsd: marginUsd,
            grossMarginPct: marginUsd === null ? null : roundPct(marginUsd, retailUsd),
          };
        })
        .sort((a, b) => b.settledNetCredits - a.settledNetCredits),
    },
    frontierModels: [...frontierModelMap.values()].sort(
      (a, b) => b.settledNetCredits - a.settledNetCredits,
    ),
    suspendedHolds,
  };
}
