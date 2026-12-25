import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import {
  computeRenderCostMicrousd,
  emptyStudioSessionSpendSummary,
  isCreditOperationKind,
  isValidStudioSessionId,
  microusdToMillicredits,
  MILLICREDITS_PER_CREDIT,
  PRO_VIEWER_MIN_BILLABLE_MILLICREDITS,
  STUDIO_SESSION_ID_HEADER,
  type CreditLedgerEntryType,
  type CreditOperationKind,
  type CreditQuote,
  type StudioSessionSpendByKindItem,
  type StudioSessionSpendSummary,
} from "@influence/engine/credit-metering";
import { DEFAULT_VISUAL_IMAGE_MODEL, type VisualImageModelId } from "@influence/engine/visual-mode";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  estimateAudioClipRetryBudgetUsd,
  estimateAudioClipUsd,
  type GeminiAudioDeliveryMode,
} from "./audio-provider.js";
import {
  syncUserOwnerLearningBestEffort,
  syncUserProductionTasksBestEffort,
} from "./shell-state-sync.js";
import { isCloudAuthStateActive } from "../lib/aws-dynamodb-auth-state.js";

const UUID_TARGET_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export { STUDIO_SESSION_ID_HEADER };

const HOLD_TRANSFER_TRANCHES_KEY_PREFIX = "credit-hold-transfer-tranches:v1:";

interface CreditHoldTransferTranche {
  createdAt: string;
  millicredits: number;
}

function holdTransferTranchesKey(holdId: string): string {
  return `${HOLD_TRANSFER_TRANCHES_KEY_PREFIX}${holdId}`;
}

function parseHoldTransferTranches(raw: unknown): CreditHoldTransferTranche[] {
  let decoded: unknown = raw;
  if (typeof raw === "string") {
    try {
      decoded = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(decoded)) return [];
  const parsed: CreditHoldTransferTranche[] = [];
  for (const item of decoded) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.createdAt === "string"
      && Number.isFinite(Date.parse(rec.createdAt))
      && typeof rec.millicredits === "number"
      && Number.isSafeInteger(rec.millicredits)
      && rec.millicredits > 0
    ) {
      parsed.push({ createdAt: rec.createdAt, millicredits: rec.millicredits });
    }
  }
  parsed.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return parsed;
}

function normalizeHoldTransferTranches(
  tranches: readonly CreditHoldTransferTranche[],
): CreditHoldTransferTranche[] {
  const byTs = new Map<string, number>();
  for (const tranche of tranches) {
    if (!Number.isSafeInteger(tranche.millicredits) || tranche.millicredits <= 0) continue;
    byTs.set(tranche.createdAt, (byTs.get(tranche.createdAt) ?? 0) + tranche.millicredits);
  }
  return Array.from(byTs.entries())
    .map(([createdAt, millicredits]) => ({ createdAt, millicredits }))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

async function readHoldTransferTranchesMap(
  tx: CreditMeteringTx,
  holdIds: readonly string[],
): Promise<Map<string, CreditHoldTransferTranche[]>> {
  const result = new Map<string, CreditHoldTransferTranche[]>();
  if (holdIds.length === 0) return result;
  const keyToHoldId = new Map(holdIds.map((id) => [holdTransferTranchesKey(id), id]));
  const rows = await tx
    .select({ key: schema.appSettings.key, value: schema.appSettings.value })
    .from(schema.appSettings)
    .where(inArray(schema.appSettings.key, Array.from(keyToHoldId.keys())));
  for (const row of rows) {
    const holdId = keyToHoldId.get(row.key);
    if (!holdId) continue;
    const tranches = parseHoldTransferTranches(row.value);
    if (tranches.length > 0) result.set(holdId, tranches);
  }
  return result;
}

async function writeHoldTransferTranches(
  tx: CreditMeteringTx,
  holdId: string,
  tranches: readonly CreditHoldTransferTranche[],
): Promise<void> {
  const key = holdTransferTranchesKey(holdId);
  const normalized = normalizeHoldTransferTranches(tranches);
  if (normalized.length === 0) {
    await tx.delete(schema.appSettings).where(eq(schema.appSettings.key, key));
    return;
  }
  const serialized = JSON.stringify(normalized);
  const updatedAt = new Date().toISOString();
  await tx
    .insert(schema.appSettings)
    .values({ key, value: serialized, updatedAt })
    .onConflictDoUpdate({
      target: schema.appSettings.key,
      set: { value: serialized, updatedAt },
    });
}

function computeHoldPreCutoffHeldMillicredits(
  hold: { heldMillicredits: number; createdAt: Date },
  tranches: readonly CreditHoldTransferTranche[],
  cutoff: Date | null,
): number {
  if (hold.heldMillicredits <= 0) return 0;
  if (cutoff === null) return hold.heldMillicredits;
  const cutoffMs = cutoff.getTime();
  let remaining = hold.heldMillicredits;
  let eligible = 0;
  for (const tranche of tranches) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, tranche.millicredits);
    remaining -= take;
    const ts = Date.parse(tranche.createdAt);
    if (Number.isFinite(ts) && ts <= cutoffMs) {
      eligible += take;
    }
  }
  if (remaining > 0 && hold.createdAt.getTime() <= cutoffMs) {
    eligible += remaining;
  }
  return eligible;
}

async function sumRemainingPreCutoffHeldMillicredits(
  tx: CreditMeteringTx,
  userId: string,
  excludeHoldId: string,
  cutoff: Date,
): Promise<number> {
  const otherOpenHolds = await tx
    .select({
      id: schema.creditHolds.id,
      heldMillicredits: schema.creditHolds.heldMillicredits,
      createdAt: schema.creditHolds.createdAt,
    })
    .from(schema.creditHolds)
    .where(
      and(
        eq(schema.creditHolds.userId, userId),
        ne(schema.creditHolds.id, excludeHoldId),
        inArray(schema.creditHolds.state, ["held", "uncertain"]),
      ),
    );
  if (otherOpenHolds.length === 0) return 0;
  const tranchesByHoldId = await readHoldTransferTranchesMap(
    tx,
    otherOpenHolds.map((h) => h.id),
  );
  let total = 0;
  for (const openHold of otherOpenHolds) {
    total += computeHoldPreCutoffHeldMillicredits(
      openHold,
      tranchesByHoldId.get(openHold.id) ?? [],
      cutoff,
    );
  }
  return total;
}

export type CreditMeteringTx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];
export type CreditMeteringDb = DrizzleDB | CreditMeteringTx;

export type CreditAccountRow = typeof schema.creditAccounts.$inferSelect;
export type CreditHoldRow = typeof schema.creditHolds.$inferSelect;
export type CreditLedgerEntryRow = typeof schema.creditLedgerEntries.$inferSelect;

export class InsufficientCreditsError extends Error {
  readonly status = 402 as const;
  readonly availableMillicredits: number;
  readonly requiredMillicredits: number;

  constructor(
    message: string,
    details: { availableMillicredits: number; requiredMillicredits: number },
  ) {
    super(message);
    this.name = "InsufficientCreditsError";
    this.availableMillicredits = details.availableMillicredits;
    this.requiredMillicredits = details.requiredMillicredits;
  }
}

export class CreditAccountPausedError extends Error {
  readonly status = 403 as const;

  constructor(message = "Credit account is paused") {
    super(message);
    this.name = "CreditAccountPausedError";
  }
}

export class CreditMeteringInputError extends Error {
  readonly status = 400 as const;

  constructor(message: string) {
    super(message);
    this.name = "CreditMeteringInputError";
  }
}

function assertNonEmptyString(value: string, label: string, maxLength = 256): string {
  if (typeof value !== "string") {
    throw new CreditMeteringInputError(`${label} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > maxLength) {
    throw new CreditMeteringInputError(`Invalid ${label}`);
  }
  return trimmed;
}

function assertNonNegativeSafeInt(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new CreditMeteringInputError(`${label} must be a non-negative integer`);
  }
  return value === 0 ? 0 : value;
}

function assertSafeInt(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new CreditMeteringInputError(`${label} must be an integer`);
  }
  return value === 0 ? 0 : value;
}

function normalizeOptionalSessionId(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (!isValidStudioSessionId(value)) {
    throw new CreditMeteringInputError("Invalid Studio session ID");
  }
  return value.toLowerCase();
}

function toSafeNonNegativeInt(raw: string | number | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.trunc(parsed);
}

/**
 * Strictly validate an incoming `X-Studio-Session-Id` header value.
 * Returns `undefined` when omitted or empty; throws `CreditMeteringInputError` (400) if malformed.
 */
export function extractStudioSessionId(headerValue: string | undefined): string | undefined {
  if (headerValue === undefined || headerValue === "") return undefined;
  if (!isValidStudioSessionId(headerValue)) {
    throw new CreditMeteringInputError("Invalid X-Studio-Session-Id header");
  }
  return headerValue.toLowerCase();
}

// ---------------------------------------------------------------------------
// Deterministic Hold Idempotency Keys (shared by Wave 2 & Wave 3)
// ---------------------------------------------------------------------------

export function renderJobHoldKey(jobId: string, executionId?: string): string {
  return executionId ? `render_job:${jobId}:${executionId}` : `render_job:${jobId}`;
}

export function visualRepairHoldKey(jobId: string): string {
  return `visual_repair:${jobId}`;
}

export function houseCutHoldKey(jobId: string, attemptKey?: string): string {
  return attemptKey ? `house_cut:${jobId}:${attemptKey}` : `house_cut:${jobId}`;
}

export function audioTrackHoldKey(trackId: string): string {
  return `audio_track:${trackId}`;
}

export function audioRetakeHoldKey(jobId: string): string {
  return `audio_retake:${jobId}`;
}

// ---------------------------------------------------------------------------
// Account Provisioning & Locking
// ---------------------------------------------------------------------------

export interface EnsureCreditAccountOptions {
  isProducer?: boolean;
  /** Lock the account row `FOR UPDATE` (requires active transaction). */
  lockForUpdate?: boolean;
  /**
   * When true, `isProducer` applies only to initial row creation (when no account exists yet)
   * and NEVER automatically upgrades an existing `credit_enforced` account under the row lock.
   */
  preserveExistingBillingMode?: boolean;
}

/**
 * Ensure a `credit_accounts` row exists for `userId`.
 * Auto-provisions `tier: "producer", billing_mode: "admin_metered"` when `isProducer` is true,
 * otherwise `tier: "free", billing_mode: "credit_enforced"`.
 * Safely upgrades a `free` / `credit_enforced` account to `producer` / `admin_metered`
 * when `isProducer` is true without clobbering any existing balances or manual `exempt` mode.
 */
export async function ensureCreditAccount(
  dbOrTx: CreditMeteringDb,
  userId: string,
  options: EnsureCreditAccountOptions = {},
): Promise<CreditAccountRow> {
  const normalizedUserId = assertNonEmptyString(userId, "userId", 200);
  const initialTier = options.isProducer ? "producer" : "free";
  const initialMode = options.isProducer ? "admin_metered" : "credit_enforced";

  await dbOrTx
    .insert(schema.creditAccounts)
    .values({
      userId: normalizedUserId,
      tier: initialTier,
      billingMode: initialMode,
    })
    .onConflictDoNothing({ target: schema.creditAccounts.userId });

  const selectBase = dbOrTx
    .select()
    .from(schema.creditAccounts)
    .where(eq(schema.creditAccounts.userId, normalizedUserId));
  const [account] = options.lockForUpdate ? await selectBase.for("update") : await selectBase;
  if (!account) {
    throw new Error(`Failed to provision credit account for user ${normalizedUserId}`);
  }

  if (
    options.isProducer
    && account.billingMode === "credit_enforced"
    && !options.preserveExistingBillingMode
  ) {
    const [upgraded] = await dbOrTx
      .update(schema.creditAccounts)
      .set({
        tier: "producer",
        billingMode: "admin_metered",
        version: sql`${schema.creditAccounts.version} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(schema.creditAccounts.userId, normalizedUserId))
      .returning();
    if (upgraded) return upgraded;
  } else if (
    options.isProducer
    && account.tier !== "producer"
    && !options.preserveExistingBillingMode
  ) {
    const [upgraded] = await dbOrTx
      .update(schema.creditAccounts)
      .set({
        tier: "producer",
        version: sql`${schema.creditAccounts.version} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(schema.creditAccounts.userId, normalizedUserId))
      .returning();
    if (upgraded) return upgraded;
  }

  return account;
}

// ---------------------------------------------------------------------------
// Two-Phase Reserve -> Settle / Release / Uncertain Lifecycle
// ---------------------------------------------------------------------------

export interface ReserveCreditHoldInput {
  idempotencyKey: string;
  userId: string;
  studioSessionId?: string | null;
  gameId?: string | null;
  operationKind: CreditOperationKind;
  targetId: string;
  holdMillicredits: number;
  isProducer?: boolean;
  /**
   * When true, `isProducer` applies only to initial row creation and never upgrades an
   * existing `credit_enforced` account (evaluated atomically under the account row lock).
   */
  preserveExistingBillingMode?: boolean;
  /**
   * When true, bypasses credit balance/pause enforcement and settles as `admin_telemetry`
   * with 0 billed millicredits without mutating the account's `billingMode`.
   */
  bypassCreditEnforcement?: boolean;
  /**
   * When true (and not bypassing), enforces credit balance/pause checks and debits on settlement
   * even if the account's `billingMode` was previously auto-provisioned as `admin_metered` by
   * Studio, while still preserving intentionally configured `exempt` accounts.
   */
  forceCreditEnforcement?: boolean;
  /**
   * When true (and not bypassing), treats `holdMillicredits` as a fixed upfront player price:
   * prefixes the hold key with `fixed:`, enforces credit balance/pause checks (including on
   * demoted `admin_metered` accounts), settles for the exact fixed hold on success while
   * preserving actual `providerCostMicrousd` for COGS, and releases 100% on terminal failure.
   */
  fixedPrice?: boolean;
  /** Default true: enforces `PRO_VIEWER_MIN_BILLABLE_MILLICREDITS` on billable `credit_enforced` holds. */
  enforceMinBillable?: boolean;
}

export interface ReserveCreditHoldResult {
  hold: CreditHoldRow;
  account: CreditAccountRow;
  created: boolean;
}

/**
 * Read-only credit headroom preflight matching `reserveCreditHold`'s provisioning and enforcement
 * semantics without inserting or mutating `credit_accounts` on rejection.
 */
export async function assertOperatorCreditHeadroom(
  db: Pick<DrizzleDB, "select">,
  userId: string,
  requiredMillicredits: number,
  options: {
    isProducer?: boolean;
    enforceMinBillable?: boolean;
    bypassCreditEnforcement?: boolean;
    forceCreditEnforcement?: boolean;
  } = {},
): Promise<void> {
  if (options.bypassCreditEnforcement) return;
  const requested = assertNonNegativeSafeInt(requiredMillicredits, "requiredMillicredits");
  if (requested <= 0) return;
  const effectiveRequired = options.enforceMinBillable === false
    ? requested
    : Math.max(requested, PRO_VIEWER_MIN_BILLABLE_MILLICREDITS);
  const normalizedUserId = assertNonEmptyString(userId, "userId", 200);
  const [account] = await db
    .select()
    .from(schema.creditAccounts)
    .where(eq(schema.creditAccounts.userId, normalizedUserId))
    .limit(1);
  if (!account) {
    if (options.isProducer === false || options.forceCreditEnforcement) {
      throw new InsufficientCreditsError(
        `Insufficient credits: 0 mCr available, ${effectiveRequired} mCr required`,
        { availableMillicredits: 0, requiredMillicredits: effectiveRequired },
      );
    }
    return;
  }
  const enforceCredits =
    account.billingMode === "credit_enforced"
    || (Boolean(options.forceCreditEnforcement) && account.billingMode === "admin_metered");
  if (!enforceCredits) return;
  if (account.paused) {
    throw new CreditAccountPausedError();
  }
  const protectedExpired = Math.min(
    account.grantMillicredits,
    Math.max(0, account.protectedExpiredGrantMillicredits),
  );
  const spendableGrant = Math.max(0, account.grantMillicredits - protectedExpired);
  const available = Math.max(
    0,
    Math.min(
      account.purchasedMillicredits + account.grantMillicredits - account.heldMillicredits,
      account.purchasedMillicredits + spendableGrant,
    ),
  );
  if (available < effectiveRequired) {
    throw new InsufficientCreditsError(
      `Insufficient credits: ${available} mCr available, ${effectiveRequired} mCr required`,
      { availableMillicredits: available, requiredMillicredits: effectiveRequired },
    );
  }
}

/**
 * Reserve a credit hold atomically (idempotent on `idempotencyKey`).
 * Global lock order across all metering primitives is ALWAYS `credit_accounts` -> `credit_holds`.
 */
export async function reserveCreditHold(
  dbOrTx: CreditMeteringDb,
  input: ReserveCreditHoldInput,
): Promise<ReserveCreditHoldResult> {
  const rawIdempotencyKey = assertNonEmptyString(input.idempotencyKey, "idempotencyKey", 256);
  const bypassCreditEnforcement = Boolean(input.bypassCreditEnforcement);
  const fixedPrice = !bypassCreditEnforcement && Boolean(input.fixedPrice);
  const forceCreditEnforcement =
    !bypassCreditEnforcement && (fixedPrice || Boolean(input.forceCreditEnforcement));
  const idempotencyKey =
    bypassCreditEnforcement && !rawIdempotencyKey.startsWith("opexempt:")
      ? `opexempt:${rawIdempotencyKey}`
      : fixedPrice && !rawIdempotencyKey.startsWith("fixed:")
        ? `fixed:${rawIdempotencyKey}`
        : forceCreditEnforcement && !rawIdempotencyKey.startsWith("enforced:") && !rawIdempotencyKey.startsWith("fixed:")
          ? `enforced:${rawIdempotencyKey}`
          : rawIdempotencyKey;
  const userId = assertNonEmptyString(input.userId, "userId", 200);
  const targetId = assertNonEmptyString(input.targetId, "targetId", 256);
  const requestedHold = assertNonNegativeSafeInt(input.holdMillicredits, "holdMillicredits");
  const studioSessionId = normalizeOptionalSessionId(input.studioSessionId);
  const gameId = input.gameId ? assertNonEmptyString(input.gameId, "gameId", 200) : null;
  if (!isCreditOperationKind(input.operationKind)) {
    throw new CreditMeteringInputError(`Invalid credit operation kind: ${String(input.operationKind)}`);
  }

  return dbOrTx.transaction(async (tx) => {
    // When `bypassCreditEnforcement` is used for a role-authorized post-game upgrade,
    // keep the exemption scoped strictly to this `opexempt:` hold and never auto-provision
    // `admin_metered` on `credit_accounts` (so a demoted operator does not retain free billing).
    const account = await ensureCreditAccount(tx, userId, {
      isProducer: bypassCreditEnforcement ? false : input.isProducer,
      lockForUpdate: true,
      preserveExistingBillingMode: bypassCreditEnforcement || input.preserveExistingBillingMode,
    });

    const [existing] = await tx
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.idempotencyKey, idempotencyKey))
      .for("update");
    if (existing) {
      if (
        existing.userId !== userId
        || existing.operationKind !== input.operationKind
        || existing.targetId !== targetId
      ) {
        throw new CreditMeteringInputError("Credit hold idempotency key already used for a different operation");
      }
      return { hold: existing, account, created: false };
    }

    let effectiveHold = bypassCreditEnforcement ? 0 : requestedHold;
    const enforceBalance =
      !bypassCreditEnforcement
      && (account.billingMode === "credit_enforced"
        || (forceCreditEnforcement && account.billingMode === "admin_metered"));
    if (enforceBalance) {
      if (account.paused) {
        throw new CreditAccountPausedError();
      }
      if (requestedHold > 0 && input.enforceMinBillable !== false) {
        effectiveHold = Math.max(requestedHold, PRO_VIEWER_MIN_BILLABLE_MILLICREDITS);
      }
      const protectedExpired = Math.min(
        account.grantMillicredits,
        Math.max(0, account.protectedExpiredGrantMillicredits),
      );
      const spendableGrant = Math.max(0, account.grantMillicredits - protectedExpired);
      const available = Math.max(
        0,
        Math.min(
          account.purchasedMillicredits + account.grantMillicredits - account.heldMillicredits,
          account.purchasedMillicredits + spendableGrant,
        ),
      );
      if (available < effectiveHold) {
        throw new InsufficientCreditsError(
          `Insufficient credits: ${available} mCr available, ${effectiveHold} mCr required`,
          { availableMillicredits: available, requiredMillicredits: effectiveHold },
        );
      }
    }

    let previousAudioOwnerId: string | null = null;
    if (input.operationKind === "audio_track" && isCloudAuthStateActive()) {
      const [priorHold] = await tx
        .select({ userId: schema.creditHolds.userId })
        .from(schema.creditHolds)
        .where(and(
          eq(schema.creditHolds.operationKind, "audio_track"),
          eq(schema.creditHolds.targetId, targetId),
        ))
        .orderBy(desc(schema.creditHolds.createdAt), desc(schema.creditHolds.id))
        .limit(1);
      if (priorHold?.userId) {
        previousAudioOwnerId = priorHold.userId;
      } else if (UUID_TARGET_RE.test(targetId)) {
        const [trackRow] = await tx
          .select({ createdById: schema.gameAudioTracks.createdById })
          .from(schema.gameAudioTracks)
          .where(eq(schema.gameAudioTracks.id, targetId))
          .limit(1);
        previousAudioOwnerId = trackRow?.createdById ?? null;
      }
    }

    const nowMs = Date.now();
    const cutoffMs = account.protectedExpiredGrantCutoffAt?.getTime() ?? null;
    const now = cutoffMs !== null && nowMs <= cutoffMs ? new Date(cutoffMs + 1) : new Date(nowMs);
    const [hold] = await tx
      .insert(schema.creditHolds)
      .values({
        idempotencyKey,
        userId,
        studioSessionId,
        gameId,
        operationKind: input.operationKind,
        targetId,
        heldMillicredits: effectiveHold,
        state: "held",
        createdAt: now,
      })
      .returning();

    const [updatedAccount] = await tx
      .update(schema.creditAccounts)
      .set({
        heldMillicredits: account.heldMillicredits + effectiveHold,
        version: account.version + 1,
        updatedAt: now,
      })
      .where(eq(schema.creditAccounts.userId, userId))
      .returning();

    await syncUserOwnerLearningBestEffort(tx, userId);
    if (input.operationKind === "visual_scene" || input.operationKind === "audio_track") {
      await syncUserProductionTasksBestEffort(tx, userId);
      if (previousAudioOwnerId && previousAudioOwnerId !== userId) {
        await syncUserProductionTasksBestEffort(tx, previousAudioOwnerId);
      }
    }

    return {
      hold: hold!,
      account: updatedAccount!,
      created: true,
    };
  });
}

type HoldLookup = { holdId: string; idempotencyKey?: undefined } | { holdId?: undefined; idempotencyKey: string };

function holdWhere(lookup: HoldLookup) {
  if (lookup.holdId !== undefined) {
    return eq(schema.creditHolds.id, assertNonEmptyString(lookup.holdId, "holdId", 64));
  }
  return eq(schema.creditHolds.idempotencyKey, assertNonEmptyString(lookup.idempotencyKey, "idempotencyKey", 256));
}

export type SettleCreditHoldInput = HoldLookup & {
  /** True provider COGS in integer micro-USD, or `null` when provider pricing is unknown (`unpriced: true`). */
  providerCostMicrousd: number | null;
  /** Explicit pricing-incompleteness flag (true whenever any attempt lacked a known cost, even if known subtotal >= 0). */
  unpriced?: boolean;
  pricingSource: string;
  /**
   * Optional billable cap in millicredits for `credit_enforced` preemption/retry 1x billing protection.
   * True `providerCostMicrousd` COGS is ALWAYS recorded in full regardless of this cap.
   */
  maxBilledMillicredits?: number;
  /** Default true: enforces `PRO_VIEWER_MIN_BILLABLE_MILLICREDITS` on non-zero `credit_enforced` debits. */
  enforceMinBillable?: boolean;
};

export interface SettleCreditHoldResult {
  hold: CreditHoldRow;
  ledgerEntry: CreditLedgerEntryRow;
  account: CreditAccountRow;
  alreadySettled: boolean;
}

/**
 * Atomically settle a `held` or `uncertain` credit hold to `captured` (idempotent if already `captured`).
 * Releases the hold from `held_millicredits`, computes `billedMillicredits` via `microusdToMillicredits`,
 * deducts `grant_millicredits` first then `purchased_millicredits` for `credit_enforced`, and inserts an
 * append-only row into `credit_ledger_entries`.
 */
export async function settleCreditHold(
  dbOrTx: CreditMeteringDb,
  input: SettleCreditHoldInput,
): Promise<SettleCreditHoldResult> {
  const pricingSource = assertNonEmptyString(input.pricingSource, "pricingSource", 128);
  const providerCostMicrousd = input.providerCostMicrousd === null
    ? null
    : assertNonNegativeSafeInt(input.providerCostMicrousd, "providerCostMicrousd");
  const maxBilledMillicredits = input.maxBilledMillicredits === undefined
    ? undefined
    : assertNonNegativeSafeInt(input.maxBilledMillicredits, "maxBilledMillicredits");
  const predicate = holdWhere(input);

  return dbOrTx.transaction(async (tx) => {
    const [peek] = await tx
      .select({ userId: schema.creditHolds.userId })
      .from(schema.creditHolds)
      .where(predicate);
    if (!peek) {
      throw new CreditMeteringInputError("Credit hold not found");
    }

    // Lock credit_accounts BEFORE credit_holds to preserve a single deadlock-free lock order.
    const account = await ensureCreditAccount(tx, peek.userId, { lockForUpdate: true });
    const [hold] = await tx
      .select()
      .from(schema.creditHolds)
      .where(predicate)
      .for("update");
    if (!hold) {
      throw new CreditMeteringInputError("Credit hold not found");
    }

    if (hold.state === "captured") {
      const [existingEntry] = await tx
        .select()
        .from(schema.creditLedgerEntries)
        .where(
          and(
            eq(schema.creditLedgerEntries.holdId, hold.id),
            inArray(schema.creditLedgerEntries.entryType, ["debit", "admin_telemetry"]),
          ),
        )
        .limit(1);
      if (!existingEntry) {
        throw new Error(`Captured credit hold ${hold.id} is missing its settlement ledger entry`);
      }
      return { hold, ledgerEntry: existingEntry, account, alreadySettled: true };
    }

    if (hold.state === "released") {
      throw new CreditMeteringInputError("Cannot settle a released credit hold");
    }

    const hasKnownCost = providerCostMicrousd !== null;
    const unpriced = input.unpriced ?? !hasKnownCost;
    const rawBilled = !hasKnownCost ? 0 : microusdToMillicredits(providerCostMicrousd);

    const now = new Date();
    const otherHeldMc = Math.max(0, account.heldMillicredits - hold.heldMillicredits);

    let billedMillicredits: number;
    let entryType: "debit" | "admin_telemetry";
    let nextGrant = account.grantMillicredits;
    let nextPurchased = account.purchasedMillicredits;
    let fromGrant = 0;
    let fromPurchased = 0;
    const initialProtectedExpiredMc = Math.min(
      account.grantMillicredits,
      Math.max(0, account.protectedExpiredGrantMillicredits),
    );
    let remainingProtectedExpiredMc = initialProtectedExpiredMc;

    const holdTranchesMap =
      remainingProtectedExpiredMc > 0 && account.protectedExpiredGrantCutoffAt !== null
        ? await readHoldTransferTranchesMap(tx, [hold.id])
        : new Map<string, CreditHoldTransferTranche[]>();
    const holdTranches = holdTranchesMap.get(hold.id) ?? [];
    const holdOwnPreCutoff =
      account.protectedExpiredGrantCutoffAt === null
      || hold.createdAt.getTime() <= account.protectedExpiredGrantCutoffAt.getTime();
    const holdTransferredPreCutoffMc =
      remainingProtectedExpiredMc > 0 && !holdOwnPreCutoff
        ? computeHoldPreCutoffHeldMillicredits(
            hold,
            holdTranches,
            account.protectedExpiredGrantCutoffAt,
          )
        : 0;
    // Normal pre-cutoff holds retain full protected-expired eligibility (including metered
    // overruns bounded by other active holds). Post-cutoff holds that received a transferred
    // pre-cutoff portion can consume protected expired grant ONLY up to that transferred amount,
    // keeping their own post-cutoff base strictly subject to the cutoff.
    const maxProtectedForHoldMc =
      remainingProtectedExpiredMc <= 0
        ? 0
        : holdOwnPreCutoff
          ? remainingProtectedExpiredMc
          : Math.min(remainingProtectedExpiredMc, holdTransferredPreCutoffMc);

    const operatorExemptHold = hold.idempotencyKey.startsWith("opexempt:");
    const fixedHold = hold.idempotencyKey.startsWith("fixed:");
    const enforcedHold = fixedHold || hold.idempotencyKey.startsWith("enforced:");
    if (
      !operatorExemptHold
      && (account.billingMode === "credit_enforced"
        || (enforcedHold && account.billingMode === "admin_metered"))
    ) {
      entryType = "debit";
      const minApplied = fixedHold
        ? roundMillicreditsToWholeCredit(hold.heldMillicredits, {
            enforceMinOne: hold.heldMillicredits > 0,
          })
        : rawBilled > 0
          ? roundMillicreditsToWholeCredit(rawBilled, {
              enforceMinOne: input.enforceMinBillable !== false,
            })
          : 0;
      const wholeMaxBilled = maxBilledMillicredits !== undefined
        ? Math.floor(maxBilledMillicredits / MILLICREDITS_PER_CREDIT) * MILLICREDITS_PER_CREDIT
        : undefined;
      const requestedBilled = wholeMaxBilled !== undefined
        ? Math.min(minApplied, wholeMaxBilled)
        : minApplied;

      // Never raid funds backing sibling active holds (`otherHeldMc`), and never let a
      // post-cancellation hold consume expired grant credits beyond any transferred pre-cutoff
      // tranche. Full `providerCostMicrousd` is still preserved on the ledger row for COGS accounting.
      const spendableActiveGrantMc = Math.max(0, nextGrant - remainingProtectedExpiredMc);
      const rawMaxCollectibleMc = Math.max(
        0,
        Math.min(
          nextGrant + nextPurchased - otherHeldMc,
          spendableActiveGrantMc + maxProtectedForHoldMc + nextPurchased,
        ),
      );
      const maxCollectibleMc =
        Math.floor(rawMaxCollectibleMc / MILLICREDITS_PER_CREDIT) * MILLICREDITS_PER_CREDIT;
      billedMillicredits = Math.min(requestedBilled, maxCollectibleMc);

      // Consume protected expired grant first ONLY up to `maxProtectedForHoldMc`, then active
      // monthly grant, then purchased credits.
      const fromProtectedExpired = Math.min(maxProtectedForHoldMc, billedMillicredits);
      remainingProtectedExpiredMc -= fromProtectedExpired;
      nextGrant -= fromProtectedExpired;

      const remainingAfterProtected = billedMillicredits - fromProtectedExpired;
      const availableActiveGrantAfterProtected = Math.max(
        0,
        nextGrant - remainingProtectedExpiredMc,
      );
      const fromActiveGrant = Math.min(
        availableActiveGrantAfterProtected,
        remainingAfterProtected,
      );
      nextGrant -= fromActiveGrant;
      fromGrant = fromProtectedExpired + fromActiveGrant;

      const remaining = billedMillicredits - fromGrant;
      fromPurchased = Math.min(nextPurchased, remaining);
      nextPurchased -= fromPurchased;
      billedMillicredits = fromGrant + fromPurchased;
    } else if (account.billingMode === "exempt") {
      entryType = "admin_telemetry";
      billedMillicredits = 0;
    } else {
      // admin_metered: track full billed credit equivalent without mutating credit balances.
      entryType = "admin_telemetry";
      billedMillicredits = rawBilled;
    }

    const nextHeld = otherHeldMc;

    // Sweep any protected expired grant millicredits no longer needed to back remaining
    // pre-cancellation holds. Because `protectedExpiredGrantMillicredits` is tracked separately
    // with a cancellation cutoff, resubscription and post-cancel holds can neither revive
    // expired funds nor strip backing from open pre-cancellation holds.
    let sweptExpiredGrantMc = 0;
    let nextProtectedExpiredMc = remainingProtectedExpiredMc;
    if (remainingProtectedExpiredMc > 0) {
      let remainingPreCutoffHeldMc = nextHeld;
      if (account.protectedExpiredGrantCutoffAt !== null) {
        remainingPreCutoffHeldMc = await sumRemainingPreCutoffHeldMillicredits(
          tx,
          hold.userId,
          hold.id,
          account.protectedExpiredGrantCutoffAt,
        );
      }
      nextProtectedExpiredMc = Math.min(
        remainingProtectedExpiredMc,
        remainingPreCutoffHeldMc,
      );
      sweptExpiredGrantMc = remainingProtectedExpiredMc - nextProtectedExpiredMc;
      nextGrant -= sweptExpiredGrantMc;
    }
    const nextProtectedCutoffAt =
      nextProtectedExpiredMc > 0 ? account.protectedExpiredGrantCutoffAt : null;

    const [updatedHold] = await tx
      .update(schema.creditHolds)
      .set({
        state: "captured",
        settledAt: now,
      })
      .where(eq(schema.creditHolds.id, hold.id))
      .returning();
    await writeHoldTransferTranches(tx, hold.id, []);

    const [updatedAccount] = await tx
      .update(schema.creditAccounts)
      .set({
        grantMillicredits: nextGrant,
        purchasedMillicredits: nextPurchased,
        heldMillicredits: nextHeld,
        protectedExpiredGrantMillicredits: nextProtectedExpiredMc,
        protectedExpiredGrantCutoffAt: nextProtectedCutoffAt,
        version: account.version + 1,
        updatedAt: now,
      })
      .where(eq(schema.creditAccounts.userId, account.userId))
      .returning();

    const [ledgerEntry] = await tx
      .insert(schema.creditLedgerEntries)
      .values({
        userId: hold.userId,
        studioSessionId: hold.studioSessionId,
        holdId: hold.id,
        gameId: hold.gameId,
        operationKind: hold.operationKind,
        targetId: hold.targetId,
        entryType,
        providerCostMicrousd,
        billedMillicredits,
        unpriced,
        pricingSource,
        monthlyDeltaMillicredits: -fromGrant,
        purchasedDeltaMillicredits: -fromPurchased,
        grantBalanceAfterMillicredits: nextGrant + sweptExpiredGrantMc,
        purchasedBalanceAfterMillicredits: nextPurchased,
        createdAt: now,
      })
      .returning();

    if (sweptExpiredGrantMc > 0) {
      await tx.insert(schema.creditLedgerEntries).values({
        userId: hold.userId,
        operationKind: "subscription_expiration",
        targetId: hold.id,
        entryType: "adjustment",
        billedMillicredits: -sweptExpiredGrantMc,
        unpriced: false,
        pricingSource: "stripe_subscription",
        idempotencyKey: `hold-expire:${hold.id}`,
        description: "Expired remaining monthly allowance after Studio hold settled",
        monthlyDeltaMillicredits: -sweptExpiredGrantMc,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: nextGrant,
        purchasedBalanceAfterMillicredits: nextPurchased,
        createdAt: now,
      });
    }

    await syncUserOwnerLearningBestEffort(tx, hold.userId);
    if (hold.operationKind === "visual_scene" || hold.operationKind === "audio_track") {
      await syncUserProductionTasksBestEffort(tx, hold.userId);
    }

    return {
      hold: updatedHold!,
      ledgerEntry: ledgerEntry!,
      account: updatedAccount!,
      alreadySettled: false,
    };
  });
}

export type ReleaseCreditHoldInput = HoldLookup & {
  /**
   * Optional internal COGS telemetry to record atomically when releasing a failed fixed-price
   * hold (0 mCr charged to the player while preserving incurred provider costs in ledger COGS).
   */
  cogsRecord?: {
    providerCostMicrousd: number | null;
    /** Explicit pricing incompleteness flag (true whenever any attempt lacked a known cost). */
    unpriced?: boolean;
    pricingSource: string;
  };
};

export interface ReleaseCreditHoldResult {
  hold: CreditHoldRow;
  account: CreditAccountRow;
  released: boolean;
}

/**
 * Idempotently transition a `held` or `uncertain` credit hold to `released` with zero debit.
 * Returns `null` if no matching hold exists.
 */
export async function releaseCreditHold(
  dbOrTx: CreditMeteringDb,
  input: ReleaseCreditHoldInput,
): Promise<ReleaseCreditHoldResult | null> {
  const predicate = holdWhere(input);

  return dbOrTx.transaction(async (tx) => {
    const [peek] = await tx
      .select({ userId: schema.creditHolds.userId })
      .from(schema.creditHolds)
      .where(predicate);
    if (!peek) return null;

    const account = await ensureCreditAccount(tx, peek.userId, { lockForUpdate: true });
    const [hold] = await tx
      .select()
      .from(schema.creditHolds)
      .where(predicate)
      .for("update");
    if (!hold) return null;

    if (hold.state === "released") {
      return { hold, account, released: false };
    }
    if (hold.state === "captured") {
      throw new CreditMeteringInputError("Cannot release an already-captured credit hold");
    }

    const now = new Date();
    const nextHeld = Math.max(0, account.heldMillicredits - hold.heldMillicredits);

    let nextGrant = account.grantMillicredits;
    let sweptExpiredGrantMc = 0;
    const initialProtectedExpiredMc = Math.min(
      account.grantMillicredits,
      Math.max(0, account.protectedExpiredGrantMillicredits),
    );
    let nextProtectedExpiredMc = initialProtectedExpiredMc;
    if (initialProtectedExpiredMc > 0) {
      let remainingPreCutoffHeldMc = nextHeld;
      if (account.protectedExpiredGrantCutoffAt !== null) {
        remainingPreCutoffHeldMc = await sumRemainingPreCutoffHeldMillicredits(
          tx,
          hold.userId,
          hold.id,
          account.protectedExpiredGrantCutoffAt,
        );
      }
      nextProtectedExpiredMc = Math.min(
        initialProtectedExpiredMc,
        remainingPreCutoffHeldMc,
      );
      sweptExpiredGrantMc = initialProtectedExpiredMc - nextProtectedExpiredMc;
      nextGrant -= sweptExpiredGrantMc;
    }
    const nextProtectedCutoffAt =
      nextProtectedExpiredMc > 0 ? account.protectedExpiredGrantCutoffAt : null;

    const [updatedHold] = await tx
      .update(schema.creditHolds)
      .set({
        state: "released",
        settledAt: now,
      })
      .where(eq(schema.creditHolds.id, hold.id))
      .returning();
    await writeHoldTransferTranches(tx, hold.id, []);

    const [updatedAccount] = await tx
      .update(schema.creditAccounts)
      .set({
        grantMillicredits: nextGrant,
        heldMillicredits: nextHeld,
        protectedExpiredGrantMillicredits: nextProtectedExpiredMc,
        protectedExpiredGrantCutoffAt: nextProtectedCutoffAt,
        version: account.version + 1,
        updatedAt: now,
      })
      .where(eq(schema.creditAccounts.userId, account.userId))
      .returning();

    await syncUserOwnerLearningBestEffort(tx, hold.userId);
    if (hold.operationKind === "visual_scene" || hold.operationKind === "audio_track") {
      await syncUserProductionTasksBestEffort(tx, hold.userId);
    }

    if (sweptExpiredGrantMc > 0) {
      await tx.insert(schema.creditLedgerEntries).values({
        userId: hold.userId,
        operationKind: "subscription_expiration",
        targetId: hold.id,
        entryType: "adjustment",
        billedMillicredits: -sweptExpiredGrantMc,
        unpriced: false,
        pricingSource: "stripe_subscription",
        idempotencyKey: `hold-release-expire:${hold.id}`,
        description: "Expired remaining monthly allowance after Studio hold released",
        monthlyDeltaMillicredits: -sweptExpiredGrantMc,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: nextGrant,
        purchasedBalanceAfterMillicredits: account.purchasedMillicredits,
        createdAt: now,
      });
    }

    if (input.cogsRecord) {
      const cogsMicrousd = input.cogsRecord.providerCostMicrousd === null
        ? null
        : assertNonNegativeSafeInt(input.cogsRecord.providerCostMicrousd, "providerCostMicrousd");
      const isUnpriced = input.cogsRecord.unpriced ?? (cogsMicrousd === null);
      if (isUnpriced || cogsMicrousd === null || cogsMicrousd > 0) {
        await tx.insert(schema.creditLedgerEntries).values({
          userId: hold.userId,
          studioSessionId: hold.studioSessionId,
          holdId: hold.id,
          gameId: hold.gameId,
          operationKind: hold.operationKind,
          targetId: hold.targetId,
          entryType: "admin_telemetry",
          providerCostMicrousd: cogsMicrousd,
          billedMillicredits: 0,
          unpriced: isUnpriced,
          pricingSource: assertNonEmptyString(input.cogsRecord.pricingSource, "pricingSource", 128),
          idempotencyKey: `hold-release-cogs:${hold.id}`,
          description: "Refunded failed fixed-price upgrade (provider COGS recorded)",
          monthlyDeltaMillicredits: 0,
          purchasedDeltaMillicredits: 0,
          grantBalanceAfterMillicredits: nextGrant,
          purchasedBalanceAfterMillicredits: account.purchasedMillicredits,
          createdAt: now,
        });
      }
    }

    return {
      hold: updatedHold!,
      account: updatedAccount!,
      released: true,
    };
  });
}

export type MarkCreditHoldUncertainInput = HoldLookup;

export interface MarkCreditHoldUncertainResult {
  hold: CreditHoldRow;
  account: CreditAccountRow;
  transitioned: boolean;
}

/**
 * Transition a `held` credit hold to `uncertain`, retaining `held_millicredits`
 * until explicitly reconciled via `settleCreditHold` or `releaseCreditHold`.
 * Returns `null` if no matching hold exists.
 */
export async function markCreditHoldUncertain(
  dbOrTx: CreditMeteringDb,
  input: MarkCreditHoldUncertainInput,
): Promise<MarkCreditHoldUncertainResult | null> {
  const predicate = holdWhere(input);

  return dbOrTx.transaction(async (tx) => {
    const [peek] = await tx
      .select({ userId: schema.creditHolds.userId })
      .from(schema.creditHolds)
      .where(predicate);
    if (!peek) return null;

    const account = await ensureCreditAccount(tx, peek.userId, { lockForUpdate: true });
    const [hold] = await tx
      .select()
      .from(schema.creditHolds)
      .where(predicate)
      .for("update");
    if (!hold) return null;

    if (hold.state === "uncertain") {
      return { hold, account, transitioned: false };
    }
    if (hold.state !== "held") {
      throw new CreditMeteringInputError(`Cannot mark ${hold.state} credit hold as uncertain`);
    }

    const [updatedHold] = await tx
      .update(schema.creditHolds)
      .set({ state: "uncertain" })
      .where(eq(schema.creditHolds.id, hold.id))
      .returning();

    return {
      hold: updatedHold!,
      account,
      transitioned: true,
    };
  });
}

// ---------------------------------------------------------------------------
// Target-Scoped Hold Helpers (for background workers without extra FK columns)
// ---------------------------------------------------------------------------

/**
 * Locate the most recent open (`held` or `uncertain`) hold for `(operationKind, targetId)`.
 */
export async function findActiveCreditHoldForTarget(
  dbOrTx: CreditMeteringDb,
  operationKind: CreditOperationKind,
  targetId: string,
): Promise<CreditHoldRow | null> {
  const [hold] = await dbOrTx
    .select()
    .from(schema.creditHolds)
    .where(
      and(
        eq(schema.creditHolds.operationKind, operationKind),
        eq(schema.creditHolds.targetId, targetId),
        inArray(schema.creditHolds.state, ["held", "uncertain"]),
      ),
    )
    .orderBy(desc(schema.creditHolds.createdAt))
    .limit(1);
  return hold ?? null;
}

export async function settleActiveCreditHoldForTarget(
  dbOrTx: CreditMeteringDb,
  input: {
    operationKind: CreditOperationKind;
    targetId: string;
    providerCostMicrousd: number | null;
    unpriced?: boolean;
    pricingSource: string;
    maxBilledMillicredits?: number;
    enforceMinBillable?: boolean;
  },
): Promise<SettleCreditHoldResult | null> {
  const active = await findActiveCreditHoldForTarget(dbOrTx, input.operationKind, input.targetId);
  if (!active) return null;
  return settleCreditHold(dbOrTx, {
    holdId: active.id,
    providerCostMicrousd: input.providerCostMicrousd,
    ...(input.unpriced !== undefined ? { unpriced: input.unpriced } : {}),
    pricingSource: input.pricingSource,
    ...(input.maxBilledMillicredits !== undefined ? { maxBilledMillicredits: input.maxBilledMillicredits } : {}),
    ...(input.enforceMinBillable !== undefined ? { enforceMinBillable: input.enforceMinBillable } : {}),
  });
}

export async function releaseActiveCreditHoldForTarget(
  dbOrTx: CreditMeteringDb,
  operationKind: CreditOperationKind,
  targetId: string,
  options?: { cogsRecord?: ReleaseCreditHoldInput["cogsRecord"] },
): Promise<ReleaseCreditHoldResult | null> {
  const active = await findActiveCreditHoldForTarget(dbOrTx, operationKind, targetId);
  if (!active) return null;
  return releaseCreditHold(dbOrTx, {
    holdId: active.id,
    ...(options?.cogsRecord ? { cogsRecord: options.cogsRecord } : {}),
  });
}

/**
 * Atomically transfers a portion of `held_millicredits` from one open hold to another open hold
 * owned by the same user (leaving `credit_accounts.held_millicredits` invariant). Used when a
 * fixed-price visual scene holding shared wolf-form funding fails terminally while an active
 * sibling scene in the same batch still needs those wolf forms.
 */
export async function transferCreditHoldPortion(
  dbOrTx: CreditMeteringDb,
  input: {
    fromHoldId: string;
    toHoldId: string;
    transferMillicredits: number;
  },
): Promise<{ transferredMillicredits: number }> {
  const requested = assertNonNegativeSafeInt(input.transferMillicredits, "transferMillicredits");
  if (requested === 0 || input.fromHoldId === input.toHoldId) {
    return { transferredMillicredits: 0 };
  }
  return dbOrTx.transaction(async (tx) => {
    const [peekFrom] = await tx
      .select({ userId: schema.creditHolds.userId })
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.id, input.fromHoldId));
    if (!peekFrom) return { transferredMillicredits: 0 };

    // Strict global lock order: credit_accounts -> credit_holds (ordered by ascending id).
    await ensureCreditAccount(tx, peekFrom.userId, { lockForUpdate: true });
    const orderedIds = [input.fromHoldId, input.toHoldId].sort();
    const lockedHolds = await tx
      .select()
      .from(schema.creditHolds)
      .where(inArray(schema.creditHolds.id, orderedIds))
      .orderBy(asc(schema.creditHolds.id))
      .for("update");
    const fromHold = lockedHolds.find((h) => h.id === input.fromHoldId);
    const toHold = lockedHolds.find((h) => h.id === input.toHoldId);
    if (
      !fromHold
      || !toHold
      || fromHold.userId !== toHold.userId
      || (fromHold.state !== "held" && fromHold.state !== "uncertain")
      || toHold.state !== "held"
    ) {
      return { transferredMillicredits: 0 };
    }
    const transferMc = Math.min(requested, fromHold.heldMillicredits);
    if (transferMc <= 0) return { transferredMillicredits: 0 };

    const existingTranches = await readHoldTransferTranchesMap(tx, [fromHold.id, toHold.id]);
    const fromTranches = existingTranches.get(fromHold.id) ?? [];
    const toTranches = existingTranches.get(toHold.id) ?? [];
    const fromTrancheTotal = fromTranches.reduce((sum, t) => sum + t.millicredits, 0);
    const fromOwnMc = Math.max(0, fromHold.heldMillicredits - fromTrancheTotal);
    const fromBuckets: Array<{ createdAt: string; millicredits: number; isOwn: boolean }> = [
      ...fromTranches.map((t) => ({ ...t, isOwn: false })),
      ...(fromOwnMc > 0
        ? [{ createdAt: fromHold.createdAt.toISOString(), millicredits: fromOwnMc, isOwn: true }]
        : []),
    ].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

    let toTake = transferMc;
    const transferredTranches: CreditHoldTransferTranche[] = [];
    const remainingFromTranches: CreditHoldTransferTranche[] = [];
    for (const bucket of fromBuckets) {
      const taken = Math.min(toTake, bucket.millicredits);
      const leftover = bucket.millicredits - taken;
      if (taken > 0) {
        transferredTranches.push({ createdAt: bucket.createdAt, millicredits: taken });
        toTake -= taken;
      }
      if (leftover > 0 && !bucket.isOwn) {
        remainingFromTranches.push({ createdAt: bucket.createdAt, millicredits: leftover });
      }
    }

    const toCreatedAtIso = toHold.createdAt.toISOString();
    const nextToTranches = [
      ...toTranches,
      ...transferredTranches.filter((t) => t.createdAt !== toCreatedAtIso),
    ];

    await tx
      .update(schema.creditHolds)
      .set({ heldMillicredits: fromHold.heldMillicredits - transferMc })
      .where(eq(schema.creditHolds.id, fromHold.id));
    await tx
      .update(schema.creditHolds)
      .set({ heldMillicredits: toHold.heldMillicredits + transferMc })
      .where(eq(schema.creditHolds.id, toHold.id));
    await writeHoldTransferTranches(tx, fromHold.id, remainingFromTranches);
    await writeHoldTransferTranches(tx, toHold.id, nextToTranches);
    return { transferredMillicredits: transferMc };
  });
}

export async function markActiveCreditHoldUncertainForTarget(
  dbOrTx: CreditMeteringDb,
  operationKind: CreditOperationKind,
  targetId: string,
): Promise<MarkCreditHoldUncertainResult | null> {
  const active = await findActiveCreditHoldForTarget(dbOrTx, operationKind, targetId);
  if (!active) return null;
  return markCreditHoldUncertain(dbOrTx, { holdId: active.id });
}

// ---------------------------------------------------------------------------
// Direct Append-Only Ledger Entries (purchase / grant / refund / adjustment / unheld)
// ---------------------------------------------------------------------------

export interface RecordDirectLedgerEntryInput {
  userId: string;
  studioSessionId?: string | null;
  holdId?: string | null;
  gameId?: string | null;
  operationKind: CreditOperationKind;
  targetId: string;
  entryType: CreditLedgerEntryType;
  providerCostMicrousd?: number | null;
  billedMillicredits: number;
  unpriced?: boolean;
  pricingSource: string;
  isProducer?: boolean;
  preserveExistingBillingMode?: boolean;
  /** Which balance bucket `refund` or `adjustment` modifies (defaults to `"purchased"`). */
  bucket?: "purchased" | "grant";
}

export interface RecordDirectLedgerEntryResult {
  ledgerEntry: CreditLedgerEntryRow;
  account: CreditAccountRow;
}

/**
 * Insert an append-only ledger entry outside a hold settlement
 * (`purchase`, `grant`, `refund`, `adjustment`, or unheld legacy `debit` / `admin_telemetry`).
 */
export async function recordDirectLedgerEntry(
  dbOrTx: CreditMeteringDb,
  input: RecordDirectLedgerEntryInput,
): Promise<RecordDirectLedgerEntryResult> {
  const userId = assertNonEmptyString(input.userId, "userId", 200);
  const targetId = assertNonEmptyString(input.targetId, "targetId", 256);
  const pricingSource = assertNonEmptyString(input.pricingSource, "pricingSource", 128);
  const studioSessionId = normalizeOptionalSessionId(input.studioSessionId);
  const gameId = input.gameId ? assertNonEmptyString(input.gameId, "gameId", 200) : null;
  const holdId = input.holdId ? assertNonEmptyString(input.holdId, "holdId", 64) : null;
  const providerCostMicrousd = input.providerCostMicrousd === undefined || input.providerCostMicrousd === null
    ? null
    : assertNonNegativeSafeInt(input.providerCostMicrousd, "providerCostMicrousd");
  const billedMillicredits = input.entryType === "adjustment"
    ? assertSafeInt(input.billedMillicredits, "billedMillicredits")
    : assertNonNegativeSafeInt(input.billedMillicredits, "billedMillicredits");
  if (!isCreditOperationKind(input.operationKind)) {
    throw new CreditMeteringInputError(`Invalid credit operation kind: ${String(input.operationKind)}`);
  }

  return dbOrTx.transaction(async (tx) => {
    const account = await ensureCreditAccount(tx, userId, {
      isProducer: input.isProducer,
      lockForUpdate: true,
      preserveExistingBillingMode: input.preserveExistingBillingMode,
    });

    let nextPurchased = account.purchasedMillicredits;
    let nextGrant = account.grantMillicredits;
    let balanceChanged = false;
    const bucket = input.bucket ?? "purchased";

    switch (input.entryType) {
      case "purchase":
        nextPurchased += billedMillicredits;
        balanceChanged = billedMillicredits !== 0;
        break;
      case "grant":
        nextGrant += billedMillicredits;
        balanceChanged = billedMillicredits !== 0;
        break;
      case "refund":
        if (bucket === "grant") nextGrant += billedMillicredits;
        else nextPurchased += billedMillicredits;
        balanceChanged = billedMillicredits !== 0;
        break;
      case "adjustment":
        if (bucket === "grant") {
          if (nextGrant + billedMillicredits < 0) {
            throw new CreditMeteringInputError("Adjustment would reduce grant balance below zero");
          }
          nextGrant += billedMillicredits;
        } else {
          if (nextPurchased + billedMillicredits < 0) {
            throw new CreditMeteringInputError("Adjustment would reduce purchased balance below zero");
          }
          nextPurchased += billedMillicredits;
        }
        balanceChanged = billedMillicredits !== 0;
        break;
      case "debit":
        if (account.billingMode === "credit_enforced") {
          const fromGrant = Math.min(nextGrant, billedMillicredits);
          nextGrant -= fromGrant;
          const remaining = billedMillicredits - fromGrant;
          const fromPurchased = Math.min(nextPurchased, remaining);
          nextPurchased -= fromPurchased;
          balanceChanged = fromGrant > 0 || fromPurchased > 0;
        }
        break;
      case "admin_telemetry":
        break;
    }

    const now = new Date();
    let updatedAccount = account;
    if (balanceChanged) {
      const [row] = await tx
        .update(schema.creditAccounts)
        .set({
          purchasedMillicredits: nextPurchased,
          grantMillicredits: nextGrant,
          version: account.version + 1,
          updatedAt: now,
        })
        .where(eq(schema.creditAccounts.userId, userId))
        .returning();
      updatedAccount = row!;
      await syncUserOwnerLearningBestEffort(tx, userId);
    }

    const [ledgerEntry] = await tx
      .insert(schema.creditLedgerEntries)
      .values({
        userId,
        studioSessionId,
        holdId,
        gameId,
        operationKind: input.operationKind,
        targetId,
        entryType: input.entryType,
        providerCostMicrousd,
        billedMillicredits,
        unpriced: input.unpriced ?? (providerCostMicrousd === null && (input.entryType === "debit" || input.entryType === "admin_telemetry")),
        pricingSource,
        monthlyDeltaMillicredits: nextGrant - account.grantMillicredits,
        purchasedDeltaMillicredits: nextPurchased - account.purchasedMillicredits,
        grantBalanceAfterMillicredits: nextGrant,
        purchasedBalanceAfterMillicredits: nextPurchased,
        createdAt: now,
      })
      .returning();

    return {
      ledgerEntry: ledgerEntry!,
      account: updatedAccount,
    };
  });
}

// ---------------------------------------------------------------------------
// Pure Indexed SQL Session Spend Read Model (ZERO S3 / payloadColumn reads)
// ---------------------------------------------------------------------------

/**
 * Pure indexed SQL aggregate over `credit_holds` and `credit_ledger_entries` for a Studio session.
 * Never reads S3 / `payloadColumn` objects.
 */
export async function readStudioSessionSpend(
  db: Pick<DrizzleDB, "select">,
  userId: string,
  studioSessionId: string,
): Promise<StudioSessionSpendSummary> {
  const normalizedUserId = assertNonEmptyString(userId, "userId", 200);
  if (!isValidStudioSessionId(studioSessionId)) {
    throw new CreditMeteringInputError("Invalid Studio session ID");
  }
  const normalizedSessionId = studioSessionId.toLowerCase();

  const holds = schema.creditHolds;
  const ledger = schema.creditLedgerEntries;

  const [holdRows, ledgerRows] = await Promise.all([
    db
      .select({
        operationKind: holds.operationKind,
        heldMillicredits: sql<string>`COALESCE(SUM(${holds.heldMillicredits}), 0)::bigint`,
        activeCount: sql<number>`COUNT(*)::int`,
        uncertainCount: sql<number>`COUNT(*) FILTER (WHERE ${holds.state} = 'uncertain')::int`,
      })
      .from(holds)
      .where(
        and(
          eq(holds.userId, normalizedUserId),
          eq(holds.studioSessionId, normalizedSessionId),
          inArray(holds.state, ["held", "uncertain"]),
        ),
      )
      .groupBy(holds.operationKind),
    db
      .select({
        operationKind: ledger.operationKind,
        settledMillicredits: sql<string>`COALESCE(SUM(GREATEST(${ledger.billedMillicredits}, 0)), 0)::bigint`,
        providerCostMicrousd: sql<string>`COALESCE(SUM(COALESCE(${ledger.providerCostMicrousd}, 0)), 0)::bigint`,
        settledCount: sql<number>`COUNT(*)::int`,
        unpricedCount: sql<number>`COUNT(*) FILTER (WHERE ${ledger.unpriced})::int`,
      })
      .from(ledger)
      .where(
        and(
          eq(ledger.userId, normalizedUserId),
          eq(ledger.studioSessionId, normalizedSessionId),
          inArray(ledger.entryType, ["debit", "admin_telemetry"]),
        ),
      )
      .groupBy(ledger.operationKind),
  ]);

  const summary = emptyStudioSessionSpendSummary(normalizedSessionId);
  const ensureKind = (kind: CreditOperationKind): StudioSessionSpendByKindItem => {
    let entry = summary.byKind[kind];
    if (!entry) {
      entry = {
        heldMillicredits: 0,
        settledMillicredits: 0,
        providerCostMicrousd: 0,
        count: 0,
        unpricedCount: 0,
        uncertainCount: 0,
      };
      summary.byKind[kind] = entry;
    }
    return entry;
  };

  for (const row of holdRows) {
    if (!isCreditOperationKind(row.operationKind)) continue;
    const held = toSafeNonNegativeInt(row.heldMillicredits);
    const active = toSafeNonNegativeInt(row.activeCount);
    const uncertain = toSafeNonNegativeInt(row.uncertainCount);
    const bucket = ensureKind(row.operationKind);
    bucket.heldMillicredits += held;
    bucket.count += active;
    bucket.uncertainCount += uncertain;
    summary.heldMillicredits += held;
    summary.activeHolds += active;
    summary.uncertainCount += uncertain;
  }

  for (const row of ledgerRows) {
    if (!isCreditOperationKind(row.operationKind)) continue;
    const settled = toSafeNonNegativeInt(row.settledMillicredits);
    const cost = toSafeNonNegativeInt(row.providerCostMicrousd);
    const settledCount = toSafeNonNegativeInt(row.settledCount);
    const unpriced = toSafeNonNegativeInt(row.unpricedCount);
    const bucket = ensureKind(row.operationKind);
    bucket.settledMillicredits += settled;
    bucket.providerCostMicrousd += cost;
    bucket.count += settledCount;
    bucket.unpricedCount += unpriced;
    summary.settledMillicredits += settled;
    summary.providerCostMicrousd += cost;
    summary.unpricedCount += unpriced;
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Shared Pricing & Quote Estimation Helpers (Wave 2 + Wave 3 Single Pricing Table)
// ---------------------------------------------------------------------------

/**
 * Rounds a non-negative millicredit amount to the nearest whole credit (`1,000 mCr`).
 * When `enforceMinOne` is true (default), any positive non-zero amount rounds to at
 * least `PRO_VIEWER_MIN_BILLABLE_MILLICREDITS` (`1,000 mCr` = `1 cr`).
 */
export function roundMillicreditsToWholeCredit(
  millicredits: number,
  options: { enforceMinOne?: boolean } = {},
): number {
  const value = assertNonNegativeSafeInt(millicredits, "millicredits");
  if (value === 0) return 0;
  const rounded = Math.round(value / MILLICREDITS_PER_CREDIT) * MILLICREDITS_PER_CREDIT;
  if (options.enforceMinOne === false) return rounded;
  return Math.max(PRO_VIEWER_MIN_BILLABLE_MILLICREDITS, rounded);
}

/** Matches `visualRoomCropGroups(plan)` in `@influence/engine/visual-scene-plan`: up to 4 characters per panel. */
export function visualScenePanelCount(castSize: number): number {
  const normalized = Number.isFinite(castSize) ? Math.max(0, Math.floor(castSize)) : 0;
  return Math.max(1, Math.ceil(normalized / 4));
}

/**
 * Realistic 1-panel base image generation cost in micro-USD (calibrated from live receipts).
 * Multi-panel scenes (`panelCount >= 2`) render `panelCount` room crops plus 1 harmonized overview.
 */
const VISUAL_MODEL_BASE_SCENE_MICROUSD: Readonly<Record<VisualImageModelId, number>> = {
  "google:gemini-nano-banana-3": 68_000,
  "google:gemini-nano-banana-2.1": 68_000,
  "google:gemini-3-pro-image": 180_000,
  "openai:gpt-image-2.6": 120_000,
};

const VISUAL_MODEL_MULTIPANEL_IMAGE_MICROUSD: Readonly<Record<VisualImageModelId, number>> = {
  "google:gemini-nano-banana-3": 72_000,
  "google:gemini-nano-banana-2.1": 72_000,
  "google:gemini-3-pro-image": 180_000,
  "openai:gpt-image-2.6": 120_000,
};

/** 2-pass head + identity localization (`gpt-6.2-sol`) per single-panel scene. */
const VISUAL_SINGLE_PANEL_VERIFICATION_MICROUSD = 40_000;
/** 2-pass head + identity localization per panel crop / harmonized overview on multi-panel scenes. */
const VISUAL_MULTIPANEL_VERIFICATION_PER_PASS_MICROUSD = 60_000;
/** Uncached Werewolf character variant (`edit` + 2 verification passes). */
const VISUAL_WOLF_FORM_VARIANT_MICROUSD = 88_000;
const VISUAL_FALLBACK_UNPRICED_MICROUSD = 100_000;

export interface VisualSceneQuoteInput {
  imageModel?: VisualImageModelId | string | null;
  sceneCount?: number;
  /** Number of room crop panels (`visualScenePanelCount(cast.length)`). Defaults to 1. */
  panelCount?: number;
  /** Number of distinct uncached wolf-form variants required for this quote. Defaults to 0. */
  uncachedWolfForms?: number;
  /** Default true: includes head+identity localization verification pass. */
  includeVerification?: boolean;
  /** Repair mode (`verify` skips primary image synthesis; `review` is zero provider cost). */
  mode?: "regenerate" | "harmonize" | "verify" | "continue" | "review" | "forms";
}

export function estimateVisualSceneQuote(input: VisualSceneQuoteInput = {}): CreditQuote {
  const itemCount = assertNonNegativeSafeInt(input.sceneCount ?? 1, "sceneCount");
  const panelCount = Math.max(1, assertNonNegativeSafeInt(input.panelCount ?? 1, "panelCount"));
  const uncachedWolfForms = assertNonNegativeSafeInt(input.uncachedWolfForms ?? 0, "uncachedWolfForms");

  if (input.mode === "review" || (itemCount === 0 && uncachedWolfForms === 0)) {
    return {
      minMillicredits: 0,
      maxHoldMillicredits: 0,
      estimatedProviderCostMicrousd: 0,
      unpriced: false,
      pricingSource: "visual-catalog-2026-12",
      itemCount,
    };
  }

  if (input.mode === "verify") {
    // Saved-candidate verification performs a single localization pass on the candidate image
    // and derives any group crops locally (`visual-scene-renderer.ts`), never `panelCount + 1` passes.
    const perSceneVerifyMicrousd = panelCount > 1
      ? VISUAL_MULTIPANEL_VERIFICATION_PER_PASS_MICROUSD
      : VISUAL_SINGLE_PANEL_VERIFICATION_MICROUSD;
    const estimatedProviderCostMicrousd = perSceneVerifyMicrousd * itemCount;
    const minMillicredits = microusdToMillicredits(estimatedProviderCostMicrousd);
    return {
      minMillicredits,
      maxHoldMillicredits: microusdToMillicredits(estimatedProviderCostMicrousd * 2),
      estimatedProviderCostMicrousd,
      unpriced: false,
      pricingSource: "visual-verification-2026-12",
      itemCount,
    };
  }

  if (input.mode === "forms") {
    const formCount = input.uncachedWolfForms !== undefined ? uncachedWolfForms : itemCount;
    const estimatedProviderCostMicrousd = VISUAL_WOLF_FORM_VARIANT_MICROUSD * formCount;
    const minMillicredits = microusdToMillicredits(estimatedProviderCostMicrousd);
    return {
      minMillicredits,
      maxHoldMillicredits: Math.max(minMillicredits, microusdToMillicredits(estimatedProviderCostMicrousd * 2)),
      estimatedProviderCostMicrousd,
      unpriced: false,
      pricingSource: "visual-catalog-2026-12",
      itemCount: formCount,
    };
  }

  const modelKey = input.imageModel ?? DEFAULT_VISUAL_IMAGE_MODEL;
  const knownBase = modelKey in VISUAL_MODEL_BASE_SCENE_MICROUSD
    ? VISUAL_MODEL_BASE_SCENE_MICROUSD[modelKey as VisualImageModelId]
    : undefined;
  const knownMultipanel = modelKey in VISUAL_MODEL_MULTIPANEL_IMAGE_MICROUSD
    ? VISUAL_MODEL_MULTIPANEL_IMAGE_MICROUSD[modelKey as VisualImageModelId]
    : undefined;
  const unpriced = knownBase === undefined;
  const baseImageMicrousd = knownBase ?? VISUAL_FALLBACK_UNPRICED_MICROUSD;
  const multipanelImageMicrousd = knownMultipanel ?? VISUAL_FALLBACK_UNPRICED_MICROUSD;

  let perSceneMicrousd: number;
  if (input.mode === "harmonize") {
    const verificationMicrousd = input.includeVerification === false
      ? 0
      : VISUAL_MULTIPANEL_VERIFICATION_PER_PASS_MICROUSD;
    perSceneMicrousd = multipanelImageMicrousd + verificationMicrousd;
  } else if (panelCount >= 2) {
    // Multi-panel scenes render `panelCount` room crops + 1 harmonized overview, each verified.
    const imagePasses = panelCount + 1;
    const verificationPerPass = input.includeVerification === false
      ? 0
      : VISUAL_MULTIPANEL_VERIFICATION_PER_PASS_MICROUSD;
    perSceneMicrousd = (multipanelImageMicrousd + verificationPerPass) * imagePasses;
  } else {
    const verificationMicrousd = input.includeVerification === false
      ? 0
      : VISUAL_SINGLE_PANEL_VERIFICATION_MICROUSD;
    perSceneMicrousd = baseImageMicrousd + verificationMicrousd;
  }

  const wolfFormMicrousd = uncachedWolfForms * VISUAL_WOLF_FORM_VARIANT_MICROUSD;
  const estimatedProviderCostMicrousd = perSceneMicrousd * itemCount + wolfFormMicrousd;
  const minMillicredits = microusdToMillicredits(estimatedProviderCostMicrousd);
  // Reserve 2x ceiling to cover 1 primary + 1 fallback/retry provider attempt.
  const maxHoldMillicredits = Math.max(minMillicredits, microusdToMillicredits(estimatedProviderCostMicrousd * 2));

  return {
    minMillicredits,
    maxHoldMillicredits,
    estimatedProviderCostMicrousd,
    unpriced,
    pricingSource: unpriced ? "visual-catalog-unpriced-fallback" : "visual-catalog-2026-12",
    itemCount,
  };
}

export interface AudioClipQuoteItem {
  characters: number;
  provider: "google" | "gemini" | "xai";
  deliveryMode?: GeminiAudioDeliveryMode;
  serviceTier?: "standard" | "flex";
}

export type AudioClipsQuoteInput =
  | { clips: readonly AudioClipQuoteItem[] }
  | (AudioClipQuoteItem & { clipCount?: number });

function normalizeAudioDeliveryMode(item: AudioClipQuoteItem): GeminiAudioDeliveryMode {
  if (item.deliveryMode) return item.deliveryMode;
  return item.serviceTier === "standard" ? "standard" : "flex";
}

export function estimateAudioClipsQuote(input: AudioClipsQuoteInput): CreditQuote {
  const items: readonly AudioClipQuoteItem[] = "clips" in input
    ? input.clips
    : Array.from({ length: assertNonNegativeSafeInt(input.clipCount ?? 1, "clipCount") }, () => ({
        characters: input.characters,
        provider: input.provider,
        deliveryMode: input.deliveryMode,
        serviceTier: input.serviceTier,
      }));

  if (items.length === 0) {
    return {
      minMillicredits: 0,
      maxHoldMillicredits: 0,
      estimatedProviderCostMicrousd: 0,
      unpriced: false,
      pricingSource: "audio-provider-rates-2027-01",
      itemCount: 0,
    };
  }

  let estimatedUsd = 0;
  let retryBudgetUsd = 0;
  for (const item of items) {
    const chars = assertNonNegativeSafeInt(item.characters, "characters");
    const voiceProvider = item.provider === "xai" ? "xai" : "google";
    const deliveryMode = normalizeAudioDeliveryMode(item);
    estimatedUsd += estimateAudioClipUsd(chars, voiceProvider, deliveryMode);
    retryBudgetUsd += estimateAudioClipRetryBudgetUsd(chars, voiceProvider, deliveryMode);
  }

  const estimatedProviderCostMicrousd = Math.ceil(estimatedUsd * 1_000_000);
  const maxProviderCostMicrousd = Math.max(estimatedProviderCostMicrousd, Math.ceil(retryBudgetUsd * 1_000_000));
  const minMillicredits = microusdToMillicredits(estimatedProviderCostMicrousd);
  const maxHoldMillicredits = Math.max(minMillicredits, microusdToMillicredits(maxProviderCostMicrousd));

  return {
    minMillicredits,
    maxHoldMillicredits,
    estimatedProviderCostMicrousd,
    unpriced: false,
    pricingSource: "audio-provider-rates-2027-01",
    itemCount: items.length,
  };
}

/**
 * Player-funded post-game upgrades charge one flat upfront credit price with a 25% retry buffer
 * over 1-pass retail cost (always credit-positive across occasional internal retries, never
 * forcing players to over-hold 2x–3x worst-case retry ceilings).
 */
export const PLAYER_UPGRADE_BUFFER_MULTIPLIER = 1.25;

export function computeFixedPlayerUpgradeCredits(minMillicredits: number): number {
  if (!Number.isFinite(minMillicredits) || minMillicredits <= 0) return 0;
  return Math.max(
    1,
    Math.ceil((minMillicredits * PLAYER_UPGRADE_BUFFER_MULTIPLIER) / MILLICREDITS_PER_CREDIT),
  );
}

export function computeFixedAudioUpgradeMillicredits(minMillicredits: number): number {
  return computeFixedPlayerUpgradeCredits(minMillicredits) * MILLICREDITS_PER_CREDIT;
}

export function computeFixedVisualSceneMillicredits(
  input?:
    | VisualImageModelId
    | {
        imageModel?: VisualImageModelId;
        panelCount?: number;
        uncachedWolfForms?: number;
        mode?: VisualSceneQuoteInput["mode"];
      },
): number {
  const normalized = typeof input === "string" || input === undefined
    ? { imageModel: input }
    : input;
  const perScene = estimateVisualSceneQuote({
    imageModel: normalized.imageModel,
    sceneCount: 1,
    panelCount: normalized.panelCount,
    uncachedWolfForms: normalized.uncachedWolfForms,
    mode: normalized.mode ?? "regenerate",
  });
  return computeFixedPlayerUpgradeCredits(perScene.minMillicredits) * MILLICREDITS_PER_CREDIT;
}

export interface RenderOrderQuoteInput {
  momentCount?: number;
  estimatedDurationSeconds?: number;
  workload?: "studio-export" | "trailer";
}

export function estimateRenderOrderQuote(input: RenderOrderQuoteInput = {}): CreditQuote {
  const workload = input.workload ?? "studio-export";
  const defaultWallSeconds = workload === "trailer" ? 120 : 90;
  const wallSeconds = input.estimatedDurationSeconds !== undefined
    ? Math.max(60, Math.ceil(Math.max(0, input.estimatedDurationSeconds) * 1.5))
    : Math.max(defaultWallSeconds, assertNonNegativeSafeInt(input.momentCount ?? 30, "momentCount") * 3);
  const egressBytes = Math.max(15_000_000, Math.round(wallSeconds * 250_000));

  const estimatedProviderCostMicrousd = computeRenderCostMicrousd({ wallSeconds, egressBytes });
  const maxProviderCostMicrousd = computeRenderCostMicrousd({
    wallSeconds: wallSeconds * 2,
    egressBytes: egressBytes * 2,
  });
  const minMillicredits = microusdToMillicredits(estimatedProviderCostMicrousd);
  const maxHoldMillicredits = Math.max(minMillicredits, microusdToMillicredits(maxProviderCostMicrousd));

  return {
    minMillicredits,
    maxHoldMillicredits,
    estimatedProviderCostMicrousd,
    unpriced: false,
    pricingSource: "aws-fargate-s3-2026-12",
    itemCount: 1,
  };
}

export interface HouseCutQuoteInput {
  audienceCount?: number;
  budgetUsd?: number;
}

const HOUSE_CUT_TYPICAL_MICROUSD = 150_000;

export function estimateHouseCutQuote(input: HouseCutQuoteInput = {}): CreditQuote {
  const itemCount = assertNonNegativeSafeInt(input.audienceCount ?? 1, "audienceCount");
  if (itemCount === 0) {
    return {
      minMillicredits: 0,
      maxHoldMillicredits: 0,
      estimatedProviderCostMicrousd: 0,
      unpriced: false,
      pricingSource: "house-cut-budget-v1",
      itemCount: 0,
    };
  }
  const budgetUsd = typeof input.budgetUsd === "number" && Number.isFinite(input.budgetUsd) && input.budgetUsd >= 0
    ? input.budgetUsd
    : 1;
  const maxPerAudienceMicrousd = Math.ceil(budgetUsd * 1_000_000);
  const estimatedPerAudienceMicrousd = Math.min(HOUSE_CUT_TYPICAL_MICROUSD, maxPerAudienceMicrousd);
  const estimatedProviderCostMicrousd = estimatedPerAudienceMicrousd * itemCount;
  const minMillicredits = microusdToMillicredits(estimatedProviderCostMicrousd);
  const maxHoldMillicredits = Math.max(
    minMillicredits,
    microusdToMillicredits(maxPerAudienceMicrousd * itemCount),
  );

  return {
    minMillicredits,
    maxHoldMillicredits,
    estimatedProviderCostMicrousd,
    unpriced: false,
    pricingSource: "house-cut-budget-v1",
    itemCount,
  };
}

export function combineCreditQuotes(
  quotes: readonly CreditQuote[],
  pricingSource = "combined-studio-quote-v1",
): CreditQuote {
  let minMillicredits = 0;
  let maxHoldMillicredits = 0;
  let estimatedProviderCostMicrousd = 0;
  let unpriced = false;
  let itemCount = 0;
  for (const quote of quotes) {
    minMillicredits += quote.minMillicredits;
    maxHoldMillicredits += quote.maxHoldMillicredits;
    estimatedProviderCostMicrousd += quote.estimatedProviderCostMicrousd;
    unpriced = unpriced || quote.unpriced;
    itemCount += quote.itemCount;
  }
  return {
    minMillicredits,
    maxHoldMillicredits: Math.max(minMillicredits, maxHoldMillicredits),
    estimatedProviderCostMicrousd,
    unpriced,
    pricingSource: quotes.length === 1 ? quotes[0]!.pricingSource : pricingSource,
    itemCount,
  };
}
