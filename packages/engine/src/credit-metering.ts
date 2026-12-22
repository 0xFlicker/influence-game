/**
 * Shared Phase 2 credit metering, pricing math, and Studio session spend contracts.
 *
 * Pricing unit invariant ($0.01 provider cost = 2 credits at 50% gross margin):
 * - 1 credit (`1,000 mCr`) covers `$0.005` (`5,000 micro-USD`) of provider cost
 *   and retails at `$0.01` USD.
 * - `$0.01` (`10,000 micro-USD`) of provider cost = `2,000 mCr` (`2 cr`) = `$0.02` retail USD.
 */

export const MICROUSD_PER_CREDIT = 5_000;
export const MILLICREDITS_PER_CREDIT = 1_000;
export const MICROUSD_PER_MILLICREDIT = 5;
export const RETAIL_USD_PER_CREDIT = 0.01;
export const PRO_VIEWER_MIN_BILLABLE_MILLICREDITS = 1_000;

/** AWS Fargate render worker (`2 vCPU / 4 GiB / 50 GiB`) compute rate in USD/hour. */
export const FARGATE_RENDER_USD_PER_HOUR = 0.1174;
/** AWS S3 public egress rate in USD per decimal GB (`1,000,000,000` bytes). */
export const S3_EGRESS_USD_PER_GB = 0.085;

const FARGATE_RENDER_MICROUSD_PER_HOUR = 117_400;
const S3_EGRESS_MICROUSD_PER_GB = 85_000;
const SECONDS_PER_HOUR = 3_600;
const BYTES_PER_GB = 1_000_000_000;
const MILLICREDITS_PER_RETAIL_USD = 100_000;

export const STUDIO_SESSION_ID_HEADER = "x-studio-session-id";

const STRICT_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const CREDIT_TIERS = ["free", "pro_viewer", "producer"] as const;
export type CreditTier = typeof CREDIT_TIERS[number];

export const CREDIT_BILLING_MODES = ["credit_enforced", "admin_metered", "exempt"] as const;
export type CreditBillingMode = typeof CREDIT_BILLING_MODES[number];

export const CREDIT_OPERATION_KINDS = [
  "visual_scene",
  "audio_track",
  "audio_clip_retake",
  "render_export",
  "render_trailer",
  "house_cut",
  "episode_name",
  "studio_copilot",
] as const;
export type CreditOperationKind = typeof CREDIT_OPERATION_KINDS[number];

export const HOUSE_BILLING_OPERATION_KINDS = [
  "subscription_grant",
  "credit_pack",
  "subscription_expiration",
  "frontier_seat",
  "custom_game_host",
  "owner_learning_review",
  "early_exit_rebate",
  "admin_grant",
] as const;
export type HouseBillingOperationKind = typeof HOUSE_BILLING_OPERATION_KINDS[number];

export const CREDIT_LEDGER_OPERATION_KINDS = [
  ...CREDIT_OPERATION_KINDS,
  ...HOUSE_BILLING_OPERATION_KINDS,
] as const;
export type CreditLedgerOperationKind = typeof CREDIT_LEDGER_OPERATION_KINDS[number];

export const CREDIT_HOLD_STATES = ["held", "captured", "released", "uncertain"] as const;
export type CreditHoldState = typeof CREDIT_HOLD_STATES[number];

export const CREDIT_LEDGER_ENTRY_TYPES = [
  "purchase",
  "grant",
  "debit",
  "refund",
  "adjustment",
  "admin_telemetry",
] as const;
export type CreditLedgerEntryType = typeof CREDIT_LEDGER_ENTRY_TYPES[number];

export interface CreditQuote {
  minMillicredits: number;
  maxHoldMillicredits: number;
  estimatedProviderCostMicrousd: number;
  unpriced: boolean;
  pricingSource: string;
  itemCount: number;
}

export interface StudioSessionSpendByKindItem {
  heldMillicredits: number;
  settledMillicredits: number;
  providerCostMicrousd: number;
  count: number;
  unpricedCount: number;
  uncertainCount: number;
}

export interface StudioSessionSpendSummary {
  sessionId: string;
  heldMillicredits: number;
  settledMillicredits: number;
  providerCostMicrousd: number;
  activeHolds: number;
  unpricedCount: number;
  uncertainCount: number;
  byKind: Partial<Record<CreditOperationKind, StudioSessionSpendByKindItem>>;
}

export function isCreditTier(value: unknown): value is CreditTier {
  return typeof value === "string" && (CREDIT_TIERS as readonly string[]).includes(value);
}

export function isCreditBillingMode(value: unknown): value is CreditBillingMode {
  return typeof value === "string" && (CREDIT_BILLING_MODES as readonly string[]).includes(value);
}

export function isCreditOperationKind(value: unknown): value is CreditOperationKind {
  return typeof value === "string" && (CREDIT_OPERATION_KINDS as readonly string[]).includes(value);
}

export function isCreditLedgerOperationKind(value: unknown): value is CreditLedgerOperationKind {
  return typeof value === "string" && (CREDIT_LEDGER_OPERATION_KINDS as readonly string[]).includes(value);
}

export function isCreditHoldState(value: unknown): value is CreditHoldState {
  return typeof value === "string" && (CREDIT_HOLD_STATES as readonly string[]).includes(value);
}

export function isCreditLedgerEntryType(value: unknown): value is CreditLedgerEntryType {
  return typeof value === "string" && (CREDIT_LEDGER_ENTRY_TYPES as readonly string[]).includes(value);
}

export function isValidStudioSessionId(value: unknown): value is string {
  return typeof value === "string" && STRICT_UUID_PATTERN.test(value);
}

function assertFiniteNonNegative(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite non-negative number`);
  }
  return value === 0 ? 0 : value;
}

function assertFinite(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(`${label} must be a finite number`);
  }
  return value === 0 ? 0 : value;
}

/**
 * Convert provider cost in micro-USD to billable millicredits (`ceil(costMicrousd / 5)`).
 * Returns `0` for `0`; throws `RangeError` for negative or non-finite inputs.
 */
export function microusdToMillicredits(costMicrousd: number): number {
  const normalized = assertFiniteNonNegative(costMicrousd, "costMicrousd");
  if (normalized === 0) return 0;
  if (Number.isSafeInteger(normalized)) {
    const whole = Math.floor(normalized / MICROUSD_PER_MILLICREDIT);
    const remainder = normalized % MICROUSD_PER_MILLICREDIT;
    return remainder === 0 ? whole : whole + 1;
  }
  return Math.ceil(normalized / MICROUSD_PER_MILLICREDIT);
}

/**
 * Convert millicredits to retail USD (`(millicredits / 1000) * 0.01`).
 */
export function millicreditsToRetailUsd(millicredits: number): number {
  const normalized = assertFiniteNonNegative(millicredits, "millicredits");
  if (normalized === 0) return 0;
  return normalized / MILLICREDITS_PER_RETAIL_USD;
}

/**
 * Compute conservative AWS Fargate compute + S3 egress cost in integer micro-USD.
 * Uses decimal GB (`1,000,000,000` bytes) for S3 egress and rounds non-zero totals up.
 */
export function computeRenderCostMicrousd(input: {
  wallSeconds: number;
  egressBytes?: number;
}): number {
  const wallSeconds = assertFiniteNonNegative(input.wallSeconds, "wallSeconds");
  const egressBytes = assertFiniteNonNegative(input.egressBytes ?? 0, "egressBytes");
  if (wallSeconds === 0 && egressBytes === 0) return 0;
  const computeMicrousd = (wallSeconds * FARGATE_RENDER_MICROUSD_PER_HOUR) / SECONDS_PER_HOUR;
  const egressMicrousd = (egressBytes * S3_EGRESS_MICROUSD_PER_GB) / BYTES_PER_GB;
  return Math.ceil(computeMicrousd + egressMicrousd);
}

/**
 * Format millicredits cleanly for tabular credit badges (e.g. `0 cr`, `2 cr`, `42.4 cr`).
 */
export function formatCredits(millicredits: number): string {
  const normalized = assertFinite(millicredits, "millicredits");
  if (normalized === 0) return "0 cr";
  const credits = normalized / MILLICREDITS_PER_CREDIT;
  const absCredits = Math.abs(credits);
  const maxFractionDigits = absCredits < 0.01 ? 3 : 2;
  const formatted = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxFractionDigits,
  }).format(credits);
  return `${formatted} cr`;
}

/**
 * Format provider cost in micro-USD as USD (e.g. `$0.00`, `$0.21`, `$0.0050`).
 */
export function formatUsdFromMicrousd(microusd: number): string {
  const normalized = assertFinite(microusd, "microusd");
  if (normalized === 0) return "$0.00";
  const absMicrousd = Math.abs(normalized);
  const usd = normalized / 1_000_000;
  if (absMicrousd >= 10_000) {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(usd);
  }
  if (absMicrousd >= 100) {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 4,
      maximumFractionDigits: 4,
    }).format(usd);
  }
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 4,
    maximumFractionDigits: 6,
  }).format(usd);
}

export function emptyStudioSessionSpendSummary(sessionId: string): StudioSessionSpendSummary {
  if (!isValidStudioSessionId(sessionId)) {
    throw new Error("Invalid Studio session ID");
  }
  return {
    sessionId,
    heldMillicredits: 0,
    settledMillicredits: 0,
    providerCostMicrousd: 0,
    activeHolds: 0,
    unpricedCount: 0,
    uncertainCount: 0,
    byKind: {},
  };
}

function plainRecord(value: unknown, label: string): Record<string, unknown> {
  if (
    !value
    || typeof value !== "object"
    || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    throw new Error(`${label} must be a plain object`);
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  label: string,
): void {
  const keys = Object.keys(record);
  if (keys.some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(record, key))) {
    throw new Error(`Invalid ${label} fields`);
  }
}

function nonNegativeSafeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${label}`);
  }
  return value === 0 ? 0 : value;
}

function boundedString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string" || value.length < 1 || value.length > maxLength) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

export function decodeCreditQuote(raw: unknown): CreditQuote {
  const record = plainRecord(raw, "CreditQuote");
  assertAllowedKeys(
    record,
    [
      "minMillicredits",
      "maxHoldMillicredits",
      "estimatedProviderCostMicrousd",
      "unpriced",
      "pricingSource",
      "itemCount",
    ],
    [
      "minMillicredits",
      "maxHoldMillicredits",
      "estimatedProviderCostMicrousd",
      "unpriced",
      "pricingSource",
      "itemCount",
    ],
    "CreditQuote",
  );
  const minMillicredits = nonNegativeSafeInt(record.minMillicredits, "quote minMillicredits");
  const maxHoldMillicredits = nonNegativeSafeInt(record.maxHoldMillicredits, "quote maxHoldMillicredits");
  if (maxHoldMillicredits < minMillicredits) {
    throw new Error("CreditQuote maxHoldMillicredits cannot be less than minMillicredits");
  }
  const estimatedProviderCostMicrousd = nonNegativeSafeInt(
    record.estimatedProviderCostMicrousd,
    "quote estimatedProviderCostMicrousd",
  );
  if (typeof record.unpriced !== "boolean") {
    throw new Error("Invalid quote unpriced flag");
  }
  const pricingSource = boundedString(record.pricingSource, "quote pricingSource", 128);
  const itemCount = nonNegativeSafeInt(record.itemCount, "quote itemCount");
  return {
    minMillicredits,
    maxHoldMillicredits,
    estimatedProviderCostMicrousd,
    unpriced: record.unpriced,
    pricingSource,
    itemCount,
  };
}

function decodeStudioSessionSpendByKindItem(raw: unknown): StudioSessionSpendByKindItem {
  const record = plainRecord(raw, "StudioSessionSpendByKindItem");
  assertAllowedKeys(
    record,
    [
      "heldMillicredits",
      "settledMillicredits",
      "providerCostMicrousd",
      "count",
      "unpricedCount",
      "uncertainCount",
    ],
    [
      "heldMillicredits",
      "settledMillicredits",
      "providerCostMicrousd",
      "count",
      "unpricedCount",
      "uncertainCount",
    ],
    "StudioSessionSpendByKindItem",
  );
  return {
    heldMillicredits: nonNegativeSafeInt(record.heldMillicredits, "byKind heldMillicredits"),
    settledMillicredits: nonNegativeSafeInt(record.settledMillicredits, "byKind settledMillicredits"),
    providerCostMicrousd: nonNegativeSafeInt(record.providerCostMicrousd, "byKind providerCostMicrousd"),
    count: nonNegativeSafeInt(record.count, "byKind count"),
    unpricedCount: nonNegativeSafeInt(record.unpricedCount, "byKind unpricedCount"),
    uncertainCount: nonNegativeSafeInt(record.uncertainCount, "byKind uncertainCount"),
  };
}

export function normalizeWholeZero(value: number): number {
  return value === 0 ? 0 : value;
}

/**
 * Rounds a signed `(monthlyMillicredits, purchasedMillicredits)` pair to whole credits
 * such that same-sign splits ALWAYS sum to the rounded total (preventing a 1 cr split
 * like `-500 mCr` monthly / `-500 mCr` purchased from displaying as `-2 cr`).
 */
export function allocateRoundedSplitCredits(
  monthlyMillicredits: number | null | undefined,
  purchasedMillicredits: number | null | undefined,
): { monthly: number; purchased: number } {
  const m = typeof monthlyMillicredits === "number" && Number.isFinite(monthlyMillicredits)
    ? monthlyMillicredits
    : 0;
  const p = typeof purchasedMillicredits === "number" && Number.isFinite(purchasedMillicredits)
    ? purchasedMillicredits
    : 0;

  if (m === 0 && p === 0) return { monthly: 0, purchased: 0 };
  if (p === 0) {
    const sign = m < 0 ? -1 : 1;
    return {
      monthly: sign * Math.max(1, Math.round(Math.abs(m) / MILLICREDITS_PER_CREDIT)),
      purchased: 0,
    };
  }
  if (m === 0) {
    const sign = p < 0 ? -1 : 1;
    return {
      monthly: 0,
      purchased: sign * Math.max(1, Math.round(Math.abs(p) / MILLICREDITS_PER_CREDIT)),
    };
  }

  if ((m > 0 && p > 0) || (m < 0 && p < 0)) {
    const sign = m < 0 ? -1 : 1;
    const totalAbs = Math.max(1, Math.round(Math.abs(m + p) / MILLICREDITS_PER_CREDIT));
    const monthlyAbs = Math.min(totalAbs, Math.round(Math.abs(m) / MILLICREDITS_PER_CREDIT));
    const purchasedAbs = totalAbs - monthlyAbs;
    return {
      monthly: normalizeWholeZero(sign * monthlyAbs),
      purchased: normalizeWholeZero(sign * purchasedAbs),
    };
  }

  return {
    monthly: normalizeWholeZero(Math.round(m / MILLICREDITS_PER_CREDIT)),
    purchased: normalizeWholeZero(Math.round(p / MILLICREDITS_PER_CREDIT)),
  };
}

export function decodeStudioSessionSpendSummary(raw: unknown): StudioSessionSpendSummary {
  const record = plainRecord(raw, "StudioSessionSpendSummary");
  assertAllowedKeys(
    record,
    [
      "sessionId",
      "heldMillicredits",
      "settledMillicredits",
      "providerCostMicrousd",
      "activeHolds",
      "unpricedCount",
      "uncertainCount",
      "byKind",
    ],
    [
      "sessionId",
      "heldMillicredits",
      "settledMillicredits",
      "providerCostMicrousd",
      "activeHolds",
      "unpricedCount",
      "uncertainCount",
      "byKind",
    ],
    "StudioSessionSpendSummary",
  );
  if (!isValidStudioSessionId(record.sessionId)) {
    throw new Error("Invalid StudioSessionSpendSummary sessionId");
  }
  const rawByKind = plainRecord(record.byKind, "StudioSessionSpendSummary byKind");
  const byKind: Partial<Record<CreditOperationKind, StudioSessionSpendByKindItem>> = {};
  for (const [key, value] of Object.entries(rawByKind)) {
    if (!isCreditOperationKind(key)) {
      throw new Error(`Invalid StudioSessionSpendSummary byKind key ${key}`);
    }
    byKind[key] = decodeStudioSessionSpendByKindItem(value);
  }
  return {
    sessionId: record.sessionId,
    heldMillicredits: nonNegativeSafeInt(record.heldMillicredits, "session heldMillicredits"),
    settledMillicredits: nonNegativeSafeInt(record.settledMillicredits, "session settledMillicredits"),
    providerCostMicrousd: nonNegativeSafeInt(record.providerCostMicrousd, "session providerCostMicrousd"),
    activeHolds: nonNegativeSafeInt(record.activeHolds, "session activeHolds"),
    unpricedCount: nonNegativeSafeInt(record.unpricedCount, "session unpricedCount"),
    uncertainCount: nonNegativeSafeInt(record.uncertainCount, "session uncertainCount"),
    byKind,
  };
}
