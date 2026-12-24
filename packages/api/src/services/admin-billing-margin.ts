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

export interface AdminBillingProductionOperationBreakdown {
  operationKind: string;
  userPaidNetCredits: number;
  userPaidRetailUsd: number;
  userPaidProviderCostUsd: number;
  userPaidEntryCount: number;
  adminMeteredCredits: number;
  adminMeteredProviderCostUsd: number;
  adminMeteredEntryCount: number;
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
    userPaidRetailUsd: number;
    userPaidProviderCostMicrousd: number;
    userPaidProviderCostUsd: number;
    userPaidGrossMarginUsd: number;
    userPaidGrossMarginPct: number | null;
    adminMeteredCredits: number;
    adminMeteredProviderCostMicrousd: number;
    adminMeteredProviderCostUsd: number;
    activeHeldCredits: number;
    byOperationKind: AdminBillingProductionOperationBreakdown[];
  };
  paidGamesMargin: {
    paidGameCount: number;
    settledNetCredits: number;
    retailUsd: number;
    providerCostMicrousd: number;
    providerCostUsd: number;
    grossMarginUsd: number;
    grossMarginPct: number | null;
    byGameKind: Array<{
      gameKind: string;
      gameCount: number;
      settledNetCredits: number;
      retailUsd: number;
      providerCostUsd: number;
      grossMarginUsd: number;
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
    reservations,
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
          inArray(schema.billingSubscriptions.status, [...ACTIVE_SUBSCRIPTION_STATUSES]),
        ),
      ),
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
          sinceIso ? gte(schema.billingCheckoutOperations.createdAt, sinceIso) : undefined,
        ),
      ),
    db
      .select({
        id: schema.creditReservations.id,
        userId: schema.creditReservations.userId,
        reason: schema.creditReservations.reason,
        totalCredits: schema.creditReservations.totalCredits,
        refundedMonthly: schema.creditReservations.refundedMonthly,
        refundedPurchased: schema.creditReservations.refundedPurchased,
        state: schema.creditReservations.state,
        metadata: schema.creditReservations.metadata,
        createdAt: schema.creditReservations.createdAt,
      })
      .from(schema.creditReservations)
      .where(sinceIso ? gte(schema.creditReservations.createdAt, sinceIso) : undefined),
    // Suspended holds are always current-state across all time regardless of window.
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
        heldMillicredits: sql<number>`coalesce(sum(${schema.creditAccounts.heldMillicredits}), 0)::bigint`,
      })
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.billingMode, "credit_enforced")),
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
  const settledCreditsByGameId = new Map<string, number>();
  const openReservationsByGameId = new Map<
    string,
    { lockedCredits: number; reservationCount: number; earliestCreatedAt: string }
  >();

  let reservedCredits = 0;
  let settledNetCredits = 0;
  let earlyExitRebatedCredits = 0;
  let refundedCredits = 0;

  for (const res of reservations) {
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

    if (res.state === "reserved") {
      reservedCredits += res.totalCredits;
      bucket.reservedCredits += res.totalCredits;
      bucket.reservedCount += 1;
    } else if (res.state === "refunded") {
      refundedCredits += res.totalCredits;
      bucket.refundedCredits += res.totalCredits;
      bucket.refundedCount += 1;
    } else if (res.state === "settled" || res.state === "partially_refunded") {
      const rebated = res.refundedMonthly + res.refundedPurchased;
      const net = Math.max(0, res.totalCredits - rebated);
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
    }

    if (res.reason === FRONTIER_SEAT_RESERVATION_REASON && typeof meta.catalogId === "string") {
      let modelRow = frontierModelMap.get(meta.catalogId);
      if (!modelRow) {
        modelRow = {
          catalogId: meta.catalogId,
          settledCount: 0,
          earlyExitCount: 0,
          refundedCount: 0,
          reservedCount: 0,
          settledNetCredits: 0,
          settledNetRetailUsd: 0,
        };
        frontierModelMap.set(meta.catalogId, modelRow);
      }
      if (res.state === "reserved") {
        modelRow.reservedCount += 1;
      } else if (res.state === "refunded") {
        modelRow.refundedCount += 1;
      } else {
        const rebated = res.refundedMonthly + res.refundedPurchased;
        const net = Math.max(0, res.totalCredits - rebated);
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

  for (const res of openReservedAllTime) {
    const isGameReason =
      res.reason === CUSTOM_GAME_HOST_RESERVATION_REASON ||
      res.reason === FRONTIER_SEAT_RESERVATION_REASON;
    if (!isGameReason) continue;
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

  // Aggregate post-game Visual/Audio & Studio credit burn from `credit_ledger_entries`.
  const prodByKind = new Map<
    string,
    {
      userPaidNetMillicredits: number;
      userPaidProviderCostMicrousd: number;
      userPaidEntryCount: number;
      adminMeteredMillicredits: number;
      adminMeteredProviderCostMicrousd: number;
      adminMeteredEntryCount: number;
    }
  >();
  let prodUserPaidNetMc = 0;
  let prodUserPaidCostMicrousd = 0;
  let prodAdminMeteredMc = 0;
  let prodAdminMeteredCostMicrousd = 0;

  for (const row of productionLedgerRows) {
    const bucket = prodByKind.get(row.operationKind) ?? {
      userPaidNetMillicredits: 0,
      userPaidProviderCostMicrousd: 0,
      userPaidEntryCount: 0,
      adminMeteredMillicredits: 0,
      adminMeteredProviderCostMicrousd: 0,
      adminMeteredEntryCount: 0,
    };
    const mc = Math.abs(Number(row.billedMillicredits ?? 0));
    const cost = Math.max(0, Number(row.providerCostMicrousd ?? 0));
    if (row.entryType === "debit") {
      bucket.userPaidNetMillicredits += mc;
      bucket.userPaidProviderCostMicrousd += cost;
      bucket.userPaidEntryCount += 1;
      prodUserPaidNetMc += mc;
      prodUserPaidCostMicrousd += cost;
    } else if (row.entryType === "refund") {
      bucket.userPaidNetMillicredits = Math.max(0, bucket.userPaidNetMillicredits - mc);
      prodUserPaidNetMc = Math.max(0, prodUserPaidNetMc - mc);
    } else if (row.entryType === "admin_telemetry") {
      bucket.adminMeteredMillicredits += mc;
      bucket.adminMeteredProviderCostMicrousd += cost;
      bucket.adminMeteredEntryCount += 1;
      prodAdminMeteredMc += mc;
      prodAdminMeteredCostMicrousd += cost;
    }
    prodByKind.set(row.operationKind, bucket);
  }

  const prodUserPaidNetCredits = Math.round(prodUserPaidNetMc / MILLICREDITS_PER_CREDIT);
  const prodUserPaidRetailUsd = roundUsd(prodUserPaidNetCredits * RETAIL_USD_PER_CREDIT);
  const prodUserPaidProviderCostUsd = roundUsd(prodUserPaidCostMicrousd / 1_000_000);
  const prodUserPaidGrossMarginUsd = roundUsd(prodUserPaidRetailUsd - prodUserPaidProviderCostUsd);
  const prodAdminMeteredCredits = Math.round(prodAdminMeteredMc / MILLICREDITS_PER_CREDIT);
  const prodAdminMeteredProviderCostUsd = roundUsd(prodAdminMeteredCostMicrousd / 1_000_000);
  const activeProductionHeldCredits = Math.ceil(
    Math.max(0, Number(enforcedHeldRow[0]?.heldMillicredits ?? 0)) / MILLICREDITS_PER_CREDIT,
  );
  const productionByOperationKind: AdminBillingProductionOperationBreakdown[] = [
    ...prodByKind.entries(),
  ]
    .map(([operationKind, b]) => {
      const userPaidNetCredits = Math.round(b.userPaidNetMillicredits / MILLICREDITS_PER_CREDIT);
      const adminMeteredCredits = Math.round(b.adminMeteredMillicredits / MILLICREDITS_PER_CREDIT);
      return {
        operationKind,
        userPaidNetCredits,
        userPaidRetailUsd: roundUsd(userPaidNetCredits * RETAIL_USD_PER_CREDIT),
        userPaidProviderCostUsd: roundUsd(b.userPaidProviderCostMicrousd / 1_000_000),
        userPaidEntryCount: b.userPaidEntryCount,
        adminMeteredCredits,
        adminMeteredProviderCostUsd: roundUsd(b.adminMeteredProviderCostMicrousd / 1_000_000),
        adminMeteredEntryCount: b.adminMeteredEntryCount,
      };
    })
    .sort(
      (a, b) =>
        b.userPaidNetCredits + b.adminMeteredCredits - (a.userPaidNetCredits + a.adminMeteredCredits),
    );

  // Join settled paid games with provider spend entries for actual gross margin.
  const paidGameIds = [...settledCreditsByGameId.keys()];
  const byGameKindMap = new Map<
    string,
    { gameCount: number; settledNetCredits: number; providerCostMicrousd: number }
  >();
  let paidGamesProviderCostMicrousd = 0;
  let paidGamesSettledCreditsTotal = 0;

  if (paidGameIds.length > 0) {
    const [paidGameRows, spendRows] = await Promise.all([
      db
        .select({
          id: schema.games.id,
          gameKind: schema.games.gameKind,
        })
        .from(schema.games)
        .where(inArray(schema.games.id, paidGameIds)),
      db
        .select({
          gameId: schema.gameProviderSpendEntries.gameId,
          costMicrousd: sql<number>`coalesce(sum(coalesce(${schema.gameProviderSpendEntries.actualCostMicrousd}, ${schema.gameProviderSpendEntries.estimatedCostMicrousd}, 0)), 0)::bigint`,
        })
        .from(schema.gameProviderSpendEntries)
        .where(inArray(schema.gameProviderSpendEntries.gameId, paidGameIds))
        .groupBy(schema.gameProviderSpendEntries.gameId),
    ]);

    const spendByGameId = new Map(
      spendRows.map((row) => [row.gameId, Number(row.costMicrousd ?? 0)]),
    );
    const kindByGameId = new Map(
      paidGameRows.map((row) => [row.id, row.gameKind]),
    );

    for (const gameId of paidGameIds) {
      const credits = settledCreditsByGameId.get(gameId) ?? 0;
      const costMicrousd = spendByGameId.get(gameId) ?? 0;
      const gameKind = kindByGameId.get(gameId) ?? "influence";
      paidGamesSettledCreditsTotal += credits;
      paidGamesProviderCostMicrousd += costMicrousd;

      const kindBucket = byGameKindMap.get(gameKind) ?? {
        gameCount: 0,
        settledNetCredits: 0,
        providerCostMicrousd: 0,
      };
      kindBucket.gameCount += 1;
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
  const grossMarginUsd = roundUsd(paidGamesRetailUsd - paidGamesProviderCostUsd);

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
          expiresAt: schema.gameRunOwners.expiresAt,
          createdAt: schema.gameRunOwners.createdAt,
        })
        .from(schema.gameRunOwners)
        .where(inArray(schema.gameRunOwners.gameId, suspendedIds))
        .orderBy(desc(schema.gameRunOwners.createdAt));

      const latestOwnerByGame = new Map<
        string,
        { revokedAt: string | null; expiresAt: string | null }
      >();
      for (const owner of owners) {
        if (!latestOwnerByGame.has(owner.gameId)) {
          latestOwnerByGame.set(owner.gameId, {
            revokedAt: owner.revokedAt,
            expiresAt: owner.expiresAt,
          });
        }
      }

      for (const game of suspendedGames) {
        const hold = openReservationsByGameId.get(game.id)!;
        const latestOwner = latestOwnerByGame.get(game.id);
        const suspendedAt =
          latestOwner?.revokedAt ??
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
      userPaidRetailUsd: prodUserPaidRetailUsd,
      userPaidProviderCostMicrousd: prodUserPaidCostMicrousd,
      userPaidProviderCostUsd: prodUserPaidProviderCostUsd,
      userPaidGrossMarginUsd: prodUserPaidGrossMarginUsd,
      userPaidGrossMarginPct: roundPct(prodUserPaidGrossMarginUsd, prodUserPaidRetailUsd),
      adminMeteredCredits: prodAdminMeteredCredits,
      adminMeteredProviderCostMicrousd: prodAdminMeteredCostMicrousd,
      adminMeteredProviderCostUsd: prodAdminMeteredProviderCostUsd,
      activeHeldCredits: activeProductionHeldCredits,
      byOperationKind: productionByOperationKind,
    },
    paidGamesMargin: {
      paidGameCount: paidGameIds.length,
      settledNetCredits: paidGamesSettledCreditsTotal,
      retailUsd: paidGamesRetailUsd,
      providerCostMicrousd: paidGamesProviderCostMicrousd,
      providerCostUsd: paidGamesProviderCostUsd,
      grossMarginUsd,
      grossMarginPct: roundPct(grossMarginUsd, paidGamesRetailUsd),
      byGameKind: [...byGameKindMap.entries()]
        .map(([gameKind, row]) => {
          const retailUsd = roundUsd(row.settledNetCredits * RETAIL_USD_PER_CREDIT);
          const providerCostUsd = roundUsd(row.providerCostMicrousd / 1_000_000);
          const marginUsd = roundUsd(retailUsd - providerCostUsd);
          return {
            gameKind,
            gameCount: row.gameCount,
            settledNetCredits: row.settledNetCredits,
            retailUsd,
            providerCostUsd,
            grossMarginUsd: marginUsd,
            grossMarginPct: roundPct(marginUsd, retailUsd),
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
