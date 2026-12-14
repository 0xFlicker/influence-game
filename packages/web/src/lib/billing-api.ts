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
}

export interface CreditLedgerEntry {
  id: string;
  entryType: string;
  monthlyDelta: number;
  purchasedDelta: number;
  monthlyBalanceAfter: number;
  purchasedGrantAfter: number;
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

export interface UserBillingSummary {
  stripeConfigured: boolean;
  stripeMode: StripeMode;
  hasBillingCustomer: boolean;
  entitlements: {
    gameMasterActive: boolean;
    planId: string;
  };
  rosterQuota: AgentRosterQuota;
  subscription: BillingSubscriptionSummary | null;
  wallet: {
    monthlyBalance: number;
    purchasedGrant: number;
    totalCredits: number;
    monthlyAllowanceCap: number;
    updatedAt: string | null;
    recentEntries: CreditLedgerEntry[];
  };
  catalog: BillingCatalogItem[];
  recentCheckouts: BillingCheckoutSummary[];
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

export async function getUserBillingWallet(): Promise<UserBillingSummary> {
  return apiFetch<UserBillingSummary>("/api/billing/wallet");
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
