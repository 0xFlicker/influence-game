import { allocateRoundedSplitCredits } from "@influence/engine/credit-metering";
import { apiFetch } from "./api";

export type StripeMode = "test" | "live";
export type BillingCatalogKind = "subscription" | "credit_pack";
export type BillingCheckoutStatus =
  | "pending"
  | "open"
  | "processing"
  | "completed"
  | "expired"
  | "failed";

export interface BillingCatalogItem {
  id: string;
  catalogKey: string;
  stripeMode: StripeMode;
  kind: BillingCatalogKind;
  planId: string | null;
  name: string;
  description: string;
  stripeProductId: string;
  stripePriceId: string;
  unitAmountCents: number;
  currency: string;
  creditsGranted: number;
  rolloverCapMultiplier: number;
  activeForCheckout: boolean;
  sortOrder: number;
}

export interface BillingSubscriptionSummary {
  stripeSubscriptionId: string;
  planId: string;
  status: string;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAt: string | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: string | null;
  lastSyncedAt: string;
  unitAmountCents?: number | null;
  currency?: string | null;
}

export interface CreditLedgerEntry {
  id: string;
  entryType: string;
  operationKind?: string;
  monthlyDelta: number;
  purchasedDelta: number;
  monthlyDeltaMillicredits?: number | null;
  purchasedDeltaMillicredits?: number | null;
  billedMillicredits?: number;
  monthlyBalanceAfter: number;
  purchasedGrantAfter: number;
  grantBalanceAfterMillicredits?: number | null;
  purchasedBalanceAfterMillicredits?: number | null;
  referenceId: string | null;
  description: string;
  createdAt: string;
}

export interface BillingCheckoutSummary {
  id: string;
  kind: BillingCatalogKind;
  catalogItemId: string;
  expectedAmountCents: number;
  expectedCurrency: string;
  creditsGranted: number;
  status: BillingCheckoutStatus;
  fulfilledAt: string | null;
  allowanceFulfilled?: boolean;
  createdAt: string;
}

export interface AgentRosterQuota {
  activeCount: number;
  limit: number | null;
  remaining: number | null;
  canCreate: boolean;
  unlimited: boolean;
  planId: "free" | "game_master" | "operator";
  grandfatheredOverLimit: boolean;
}

export interface BillingCompPassSummary {
  planId: string;
  months: number;
  creditsGranted: number;
  startsAt: string;
  expiresAt: string;
}

export interface AdminCompPassRecord extends BillingCompPassSummary {
  id: string;
  userId: string;
  grantedByUserId: string;
  reason: string;
  revokedAt: string | null;
  revokedByUserId: string | null;
  revokedReason: string | null;
  createdAt: string;
}

export interface UserBillingSummary {
  stripeConfigured: boolean;
  checkoutConfigured?: boolean;
  stripeMode: StripeMode;
  hasBillingCustomer: boolean;
  entitlements: {
    gameMasterActive: boolean;
    planId: string;
    source?: "stripe" | "comp" | "none";
  };
  rosterQuota: AgentRosterQuota;
  subscription: BillingSubscriptionSummary | null;
  compPass?: BillingCompPassSummary | null;
  activeCompPassId?: string | null;
  adminCompPasses?: AdminCompPassRecord[];
  wallet: {
    monthlyBalance: number;
    purchasedGrant: number;
    totalCredits: number;
    heldCredits?: number;
    monthlyAllowanceCap: number;
    grantMillicredits?: number;
    purchasedMillicredits?: number;
    heldMillicredits?: number;
    protectedExpiredGrantMillicredits?: number;
    availableMillicredits?: number;
    billingMode?: "credit_enforced" | "admin_metered" | "exempt";
    paused?: boolean;
    updatedAt: string | null;
    recentEntries: CreditLedgerEntry[];
  };
  catalog: BillingCatalogItem[];
  recentCheckouts: BillingCheckoutSummary[];
}

/**
 * Computes nearest-whole-credit display balances for customer-facing wallet UI surfaces
 * (Billing, Dashboard, Pricing) from exact millicredit fields while preserving conservative
 * spendable integers on the API payload for admission and eligibility checks.
 */
export function resolveWalletDisplayBalances(wallet: UserBillingSummary["wallet"]): {
  totalCredits: number;
  monthlyBalance: number;
  purchasedGrant: number;
  heldCredits: number;
} {
  const heldMc = wallet.heldMillicredits;
  const heldCredits = typeof heldMc === "number"
    ? (heldMc > 0 ? Math.max(1, Math.round(heldMc / 1_000)) : 0)
    : (wallet.heldCredits ?? 0);

  if (
    typeof wallet.availableMillicredits === "number"
    && typeof wallet.grantMillicredits === "number"
    && typeof wallet.purchasedMillicredits === "number"
  ) {
    const protectedExpiredMc = Math.min(
      wallet.grantMillicredits,
      Math.max(0, wallet.protectedExpiredGrantMillicredits ?? 0),
    );
    const spendableGrantMc = Math.max(0, wallet.grantMillicredits - protectedExpiredMc);
    const totalCredits = Math.round(wallet.availableMillicredits / 1_000);
    if ((heldMc ?? 0) === 0) {
      if (totalCredits === 0) {
        return {
          totalCredits: 0,
          monthlyBalance: 0,
          purchasedGrant: 0,
          heldCredits,
        };
      }
      const monthlyBalance = Math.min(totalCredits, Math.round(spendableGrantMc / 1_000));
      const purchasedGrant = totalCredits - monthlyBalance;
      return {
        totalCredits,
        monthlyBalance,
        purchasedGrant,
        heldCredits,
      };
    }
    return {
      totalCredits,
      monthlyBalance: Math.round(spendableGrantMc / 1_000),
      purchasedGrant: Math.round(wallet.purchasedMillicredits / 1_000),
      heldCredits,
    };
  }

  return {
    totalCredits: wallet.totalCredits,
    monthlyBalance: wallet.monthlyBalance,
    purchasedGrant: wallet.purchasedGrant,
    heldCredits,
  };
}

export function formatExactMillicredits(millicredits: number): string {
  const whole = Math.round(Math.abs(millicredits) / 1_000);
  return `${whole.toLocaleString()} cr`;
}

export function formatLedgerSignedDelta(
  millicredits: number | null | undefined,
  fallbackWholeCredits: number,
): string {
  if (millicredits === null) return "—";
  if (typeof millicredits === "number") {
    if (millicredits === 0) return "—";
    const sign = millicredits > 0 ? "+" : "-";
    const whole = Math.max(1, Math.round(Math.abs(millicredits) / 1_000));
    return `${sign}${whole.toLocaleString()} cr`;
  }
  if (fallbackWholeCredits === 0) return "—";
  return `${fallbackWholeCredits > 0 ? "+" : ""}${fallbackWholeCredits.toLocaleString()} cr`;
}

function formatWholeSignedCredits(wholeCredits: number): string {
  if (wholeCredits === 0) return "—";
  return `${wholeCredits > 0 ? "+" : "-"}${Math.abs(wholeCredits).toLocaleString()} cr`;
}

export function formatLedgerSplitDeltas(entry: CreditLedgerEntry): {
  monthly: string;
  purchased: string;
} {
  if (
    entry.monthlyDeltaMillicredits === null
    && entry.purchasedDeltaMillicredits === null
  ) {
    return { monthly: "—", purchased: "—" };
  }
  if (
    typeof entry.monthlyDeltaMillicredits === "number"
    && typeof entry.purchasedDeltaMillicredits === "number"
  ) {
    const split = allocateRoundedSplitCredits(
      entry.monthlyDeltaMillicredits,
      entry.purchasedDeltaMillicredits,
    );
    return {
      monthly: formatWholeSignedCredits(split.monthly),
      purchased: formatWholeSignedCredits(split.purchased),
    };
  }
  return {
    monthly: formatLedgerSignedDelta(entry.monthlyDeltaMillicredits, entry.monthlyDelta),
    purchased: formatLedgerSignedDelta(entry.purchasedDeltaMillicredits, entry.purchasedDelta),
  };
}

export function formatLedgerBalanceAfter(entry: CreditLedgerEntry): string {
  if (entry.entryType === "admin_telemetry") {
    return "Admin metered";
  }
  if (
    entry.grantBalanceAfterMillicredits === null ||
    entry.purchasedBalanceAfterMillicredits === null
  ) {
    return "—";
  }
  if (
    typeof entry.grantBalanceAfterMillicredits === "number" &&
    typeof entry.purchasedBalanceAfterMillicredits === "number"
  ) {
    return formatExactMillicredits(
      entry.grantBalanceAfterMillicredits + entry.purchasedBalanceAfterMillicredits,
    );
  }
  return `${(entry.monthlyBalanceAfter + entry.purchasedGrantAfter).toLocaleString()} cr`;
}

export interface BillingCheckoutRedirect {
  operationId: string;
  sessionId: string;
  url: string;
  status: BillingCheckoutStatus;
  reused: boolean;
}

export interface PublicBillingCatalogResponse {
  stripeConfigured: boolean;
  checkoutConfigured?: boolean;
  stripeMode: StripeMode;
  items: BillingCatalogItem[];
}

export async function getPublicBillingCatalog(): Promise<PublicBillingCatalogResponse> {
  return apiFetch<PublicBillingCatalogResponse>("/api/billing/catalog", {
    credentials: "omit",
  });
}

export async function getAgentRosterQuota(
  signal?: AbortSignal,
): Promise<AgentRosterQuota> {
  return apiFetch<AgentRosterQuota>("/api/agent-profiles/quota", { signal });
}

export async function getUserBillingWallet(
  signal?: AbortSignal,
): Promise<UserBillingSummary> {
  return apiFetch<UserBillingSummary>("/api/billing/wallet", { signal });
}

export async function startSubscriptionCheckout(
  catalogKey = "game_master_monthly",
  idempotencyKey?: string,
): Promise<BillingCheckoutRedirect> {
  return apiFetch<BillingCheckoutRedirect>("/api/billing/checkout/subscription", {
    method: "POST",
    body: JSON.stringify({
      catalogKey,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }),
  });
}

export async function startCreditPackCheckout(
  catalogKey: string,
  idempotencyKey?: string,
): Promise<BillingCheckoutRedirect> {
  return apiFetch<BillingCheckoutRedirect>("/api/billing/checkout/credit-pack", {
    method: "POST",
    body: JSON.stringify({
      catalogKey,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }),
  });
}

export async function openBillingPortal(): Promise<{ url: string }> {
  return apiFetch<{ url: string }>("/api/billing/portal", {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export interface CustomGameQuote {
  gameKind: "influence" | "werewolf";
  playerCount: number;
  quotedCredits: number;
  standardPlayerCredits: number;
  operatorExempt: boolean;
  recoveryGraceHours: number;
  roomDefaultModel: {
    catalogId: string;
    displayName: string;
    isCustomOverride: boolean;
  };
  wallet: {
    totalCredits: number;
    monthlyBalance: number;
    purchasedGrant: number;
  };
  canAfford: boolean;
}

export interface CustomGameHostStatus {
  isHost: boolean;
  gameId: string;
  gameKind: string;
  status: string;
  quotedCredits: number;
  operatorExempt: boolean;
  canFill: boolean;
  canStart: boolean;
  canCancel: boolean;
  availableCredits: number;
  canAfford: boolean;
  playerCount: number;
  currentPlayers: number;
  recoveryGraceHours: number;
}

export type CustomGameModelRule = "all" | "standard_only";

export interface CreateCustomGameParams {
  gameKind: "influence" | "werewolf";
  visibility: "public" | "unlisted";
  modelRule?: CustomGameModelRule;
  playerCount?: number;
  formatManifest?: string[];
  preset?: "one_wolf" | "two_wolves";
  setup?: {
    playerCount: 6 | 7 | 8;
    wolves: 1 | 2;
    seer: boolean;
    doctor: boolean;
    hunter?: boolean;
  };
}

export interface CreatedCustomGame {
  id: string;
  slug: string;
  gameKind: "influence" | "werewolf";
  playerCount: number;
  quotedCredits: number;
  operatorExempt: boolean;
  recoveryGraceHours: number;
  status: "waiting";
}

export async function getCustomGameQuote(
  gameKind: "influence" | "werewolf",
  playerCount: number,
  signal?: AbortSignal,
): Promise<CustomGameQuote> {
  return apiFetch<CustomGameQuote>(
    `/api/custom-games/quote?gameKind=${encodeURIComponent(gameKind)}&playerCount=${encodeURIComponent(String(playerCount))}`,
    { signal },
  );
}

export async function createCustomGame(
  params: CreateCustomGameParams,
): Promise<CreatedCustomGame> {
  return apiFetch<CreatedCustomGame>("/api/custom-games", {
    method: "POST",
    body: JSON.stringify(params),
  });
}

export async function getCustomGameHostStatus(
  gameIdOrSlug: string,
  signal?: AbortSignal,
): Promise<CustomGameHostStatus> {
  return apiFetch<CustomGameHostStatus>(
    `/api/custom-games/${encodeURIComponent(gameIdOrSlug)}/host-status`,
    { signal },
  );
}

export async function fillCustomGame(gameIdOrSlug: string): Promise<unknown> {
  return apiFetch(
    `/api/custom-games/${encodeURIComponent(gameIdOrSlug)}/fill`,
    { method: "POST" },
  );
}

export async function startCustomGame(gameIdOrSlug: string): Promise<unknown> {
  return apiFetch(
    `/api/custom-games/${encodeURIComponent(gameIdOrSlug)}/start`,
    { method: "POST" },
  );
}

export async function cancelCustomGame(gameIdOrSlug: string): Promise<unknown> {
  return apiFetch(
    `/api/custom-games/${encodeURIComponent(gameIdOrSlug)}/cancel`,
    { method: "POST" },
  );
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

export type AdminBillingWindow = "24h" | "7d" | "30d" | "all";

export interface AdminBillingProductionOperationBreakdown {
  operationKind: string;
  userPaidNetCredits: number;
  userPaidNetMillicredits?: number;
  userPaidRetailUsd: number;
  userPaidProviderCostUsd: number;
  userPaidEntryCount: number;
  userPaidUnpricedCount?: number;
  adminMeteredCredits: number;
  adminMeteredMillicredits?: number;
  adminMeteredProviderCostUsd: number;
  adminMeteredEntryCount: number;
  adminMeteredUnpricedCount?: number;
}

export interface AdminBillingMarginTelemetry {
  generatedAt: string;
  window: AdminBillingWindow;
  windowSince: string | null;
  stripeMode: "test" | "live";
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
  production?: {
    userPaidNetCredits: number;
    userPaidNetMillicredits?: number;
    userPaidRetailUsd: number;
    userPaidProviderCostMicrousd: number;
    userPaidProviderCostUsd: number;
    userPaidGrossMarginUsd: number | null;
    userPaidGrossMarginPct: number | null;
    userPaidUnpricedCount?: number;
    adminMeteredCredits: number;
    adminMeteredMillicredits?: number;
    adminMeteredProviderCostMicrousd: number;
    adminMeteredProviderCostUsd: number;
    adminMeteredUnpricedCount?: number;
    activeHeldCredits: number;
    byOperationKind: AdminBillingProductionOperationBreakdown[];
  };
  paidGamesMargin: {
    paidGameCount: number;
    pricedGameCount?: number;
    incompleteCostGameCount?: number;
    indeterminateCallCount?: number;
    settledNetCredits: number;
    retailUsd: number;
    providerCostMicrousd: number;
    providerCostUsd: number;
    grossMarginUsd: number | null;
    grossMarginPct: number | null;
    byGameKind: Array<{
      gameKind: string;
      gameCount: number;
      pricedGameCount?: number;
      incompleteCostGameCount?: number;
      indeterminateCallCount?: number;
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

export async function getAdminBillingMargin(
  window: AdminBillingWindow = "all",
  signal?: AbortSignal,
): Promise<AdminBillingMarginTelemetry> {
  const qs = window === "all" ? "" : `?window=${encodeURIComponent(window)}`;
  return apiFetch<AdminBillingMarginTelemetry>(`/api/admin/billing/margin${qs}`, {
    signal,
  });
}

export async function syncAdminBillingCatalog(): Promise<{
  stripeMode: "test" | "live";
  syncedCount: number;
  deactivatedCount: number;
  skippedProducts: Array<{ productId: string; reason: string }>;
}> {
  return apiFetch("/api/admin/billing/sync-catalog", {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export async function getAdminAccountBilling(
  userId: string,
  signal?: AbortSignal,
): Promise<UserBillingSummary> {
  return apiFetch<UserBillingSummary>(
    `/api/admin/billing/accounts/${encodeURIComponent(userId)}`,
    { signal },
  );
}

export async function grantAdminAccountCredits(input: {
  actionId: string;
  userId: string;
  credits: number;
  reason: string;
}): Promise<{
  applied: boolean;
  wallet: {
    monthlyBalance: number;
    purchasedGrant: number;
    totalCredits: number;
    monthlyAllowanceCap: number;
  };
}> {
  return apiFetch("/api/admin/billing/grants", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function grantAdminCompPass(input: {
  actionId: string;
  userId: string;
  months: number;
  credits: number;
  reason: string;
}): Promise<{
  applied: boolean;
  compPass: BillingCompPassSummary;
  adminCompPass: AdminCompPassRecord;
  wallet: {
    monthlyBalance: number;
    purchasedGrant: number;
    totalCredits: number;
    monthlyAllowanceCap: number;
  };
}> {
  return apiFetch("/api/admin/billing/comp-passes", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function revokeAdminCompPass(input: {
  userId: string;
  expectedCompPassId: string;
  reason: string;
}): Promise<{
  revokedCount: number;
  revokedAt: string | null;
}> {
  return apiFetch("/api/admin/billing/comp-passes/revoke", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function releaseAdminGameCredits(
  gameId: string,
  reason = "operator_credit_release",
): Promise<{ gameId: string; status: string; refundedCount: number; totalRefundedCredits: number }> {
  return apiFetch(`/api/admin/games/${encodeURIComponent(gameId)}/release-credits`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  });
}

export async function reclaimExpiredSuspendedCredits(): Promise<{
  reclaimedGames: Array<{ gameId: string; refundedCount: number; totalRefundedCredits: number }>;
  skippedWithinGraceCount: number;
  totalRefundedCredits: number;
}> {
  return apiFetch("/api/admin/billing/reclaim-suspended-credits", {
    method: "POST",
    body: JSON.stringify({}),
  });
}
