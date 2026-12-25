import { and, desc, eq, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import {
  allocateRoundedSplitCredits,
  MILLICREDITS_PER_CREDIT,
  type CreditBillingMode,
  type CreditLedgerOperationKind,
  type CreditTier,
  type HouseBillingOperationKind,
} from "@influence/engine/credit-metering";
import { schema, type DrizzleDB } from "../db/index.js";
import type { CreditLedgerEntryType as HouseCreditEntryHint } from "../db/billing-schema.js";
import { ensureCreditAccount, type CreditAccountRow } from "./credit-metering.js";
import { isViewerGame } from "./game-visibility.js";
import { syncUserOwnerLearningBestEffort } from "./shell-state-sync.js";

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
const WALLET_LEDGER_CHUNK_SIZE = 100;

type LedgerRowWithContext = typeof schema.creditLedgerEntries.$inferSelect & {
  holdIdempotencyKey?: string | null;
  gameTitle?: string | null;
  batchedCount?: number;
  ambiguousTie?: boolean;
};

function isPlayerProductionRow(row: LedgerRowWithContext): boolean {
  const key = row.holdIdempotencyKey ?? "";
  return key.startsWith("fixed:") || key.startsWith("enforced:");
}

function formatWholeCreditEquiv(millicredits: number): string {
  const abs = Math.abs(millicredits);
  const whole = abs === 0 ? 0 : Math.max(1, Math.round(abs / MILLICREDITS_PER_CREDIT));
  return `${whole.toLocaleString()} cr`;
}

function describeUnifiedLedgerEntry(row: LedgerRowWithContext): string {
  // Never expose stored operator/internal audit notes on admin support grants to recipients,
  // including historical ledger rows written before descriptions were standardized.
  if (row.operationKind === "admin_grant" || row.pricingSource === "admin_grant") {
    return row.idempotencyKey?.startsWith("comp-pass-credits:")
      ? "Complimentary Game Master Pass credits"
      : "House Credits support grant";
  }
  if (row.description && row.description.trim().length > 0) {
    return row.description;
  }
  const titleSuffix = row.gameTitle?.trim() ? ` · ${row.gameTitle.trim()}` : "";
  const isTelemetry = row.entryType === "admin_telemetry";
  const isLegacyNullBucketDebit =
    row.entryType === "debit"
    && row.monthlyDeltaMillicredits === null
    && row.purchasedDeltaMillicredits === null;
  const amountSuffix = isTelemetry
    ? ` (Admin metered · ${formatWholeCreditEquiv(row.billedMillicredits)} equiv.)`
    : isLegacyNullBucketDebit
      ? ` (${formatWholeCreditEquiv(row.billedMillicredits)})`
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
    return `${label}${titleSuffix}${amountSuffix}`;
  }

  if (row.operationKind === "audio_track") {
    const playerFunded = row.entryType === "debit" && isPlayerProductionRow(row);
    const label = playerFunded ? "Voice audio" : "Studio · Audio track";
    return `${label}${titleSuffix}${amountSuffix}`;
  }

  const studioLabel = STUDIO_OPERATION_LABELS[row.operationKind];
  if (studioLabel) {
    return `${studioLabel}${titleSuffix}${amountSuffix}`;
  }
  return `${row.operationKind}${titleSuffix}${amountSuffix}`;
}

function balanceAfterKey(row: LedgerRowWithContext): string | null {
  if (
    row.grantBalanceAfterMillicredits === null
    || row.purchasedBalanceAfterMillicredits === null
  ) {
    return null;
  }
  return `${row.grantBalanceAfterMillicredits}:${row.purchasedBalanceAfterMillicredits}`;
}

function balanceBeforeKey(row: LedgerRowWithContext): string | null {
  if (
    row.grantBalanceAfterMillicredits === null
    || row.purchasedBalanceAfterMillicredits === null
    || row.monthlyDeltaMillicredits === null
    || row.purchasedDeltaMillicredits === null
  ) {
    return null;
  }
  return `${row.grantBalanceAfterMillicredits - row.monthlyDeltaMillicredits}:${row.purchasedBalanceAfterMillicredits - row.purchasedDeltaMillicredits}`;
}

function isBalanceMutatingRow(row: LedgerRowWithContext): boolean {
  return (
    row.grantBalanceAfterMillicredits !== null
    && row.purchasedBalanceAfterMillicredits !== null
    && row.monthlyDeltaMillicredits !== null
    && row.purchasedDeltaMillicredits !== null
    && (row.monthlyDeltaMillicredits !== 0 || row.purchasedDeltaMillicredits !== 0)
  );
}

/**
 * Reconstructs exact chronological order (oldest -> newest) for rows sharing an identical
 * `createdAt` timestamp using balance continuity (`after(e_i) === before(e_{i+1})`).
 * Resolves arbitrarily large unambiguous linear chains in O(n), and uses bounded search
 * only for branching cases (treating exhausted searches as ambiguous `null`).
 */
function findUniqueChronologicalBalanceChain(
  mutating: readonly LedgerRowWithContext[],
  olderAnchorAfter: string | null,
): LedgerRowWithContext[] | null {
  const n = mutating.length;
  if (n <= 1) return [...mutating];

  const beforeKeys = mutating.map((row) => balanceBeforeKey(row)!);
  const afterKeys = mutating.map((row) => balanceAfterKey(row)!);
  const afterKeySet = new Set(afterKeys);

  const byBeforeKey = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const key = beforeKeys[i]!;
    const list = byBeforeKey.get(key) ?? [];
    list.push(i);
    byBeforeKey.set(key, list);
  }

  let startCandidates: number[] = [];
  if (olderAnchorAfter !== null) {
    startCandidates = byBeforeKey.get(olderAnchorAfter) ?? [];
  }
  if (startCandidates.length === 0) {
    for (let i = 0; i < n; i++) {
      if (!afterKeySet.has(beforeKeys[i]!)) {
        startCandidates.push(i);
      }
    }
  }
  if (startCandidates.length === 0) {
    startCandidates = Array.from({ length: n }, (_, i) => i);
  }

  // O(n) linear fast path for arbitrarily large unambiguous chains (e.g. 25+ same-ms scenes):
  // when there is a single start node and every step has exactly one unvisited successor,
  // the resulting Hamiltonian path is guaranteed unique without needing DFS.
  if (startCandidates.length === 1) {
    const seen = new Array<boolean>(n).fill(false);
    const linear: number[] = [startCandidates[0]!];
    seen[startCandidates[0]!] = true;
    let linearUnambiguous = true;
    while (linear.length < n) {
      const currentIdx = linear[linear.length - 1]!;
      const nextUnvisited = (byBeforeKey.get(afterKeys[currentIdx]!) ?? []).filter(
        (idx) => !seen[idx],
      );
      if (nextUnvisited.length !== 1) {
        linearUnambiguous = false;
        break;
      }
      const nextIdx = nextUnvisited[0]!;
      seen[nextIdx] = true;
      linear.push(nextIdx);
    }
    if (linearUnambiguous && linear.length === n) {
      return linear.map((idx) => mutating[idx]!);
    }
  }

  // Branching case: bounded DFS to prove uniqueness. Exhausted search is treated as ambiguous (`null`).
  if (n > 24) return null;

  const visited = new Array<boolean>(n).fill(false);
  const path: number[] = [];
  let foundPath: number[] | null = null;
  let pathCount = 0;
  let dfsSteps = 0;
  const MAX_DFS_STEPS = 2_000;

  const dfs = (currentIdx: number): void => {
    if (pathCount >= 2 || dfsSteps >= MAX_DFS_STEPS) return;
    dfsSteps++;
    if (path.length === n) {
      pathCount++;
      if (pathCount === 1) foundPath = [...path];
      return;
    }
    const nextCandidates = byBeforeKey.get(afterKeys[currentIdx]!) ?? [];
    for (const nextIdx of nextCandidates) {
      if (visited[nextIdx]) continue;
      visited[nextIdx] = true;
      path.push(nextIdx);
      dfs(nextIdx);
      path.pop();
      visited[nextIdx] = false;
      if (pathCount >= 2 || dfsSteps >= MAX_DFS_STEPS) return;
    }
  };

  for (const startIdx of startCandidates) {
    visited[startIdx] = true;
    path.push(startIdx);
    dfs(startIdx);
    path.pop();
    visited[startIdx] = false;
    if (pathCount >= 2 || dfsSteps >= MAX_DFS_STEPS) break;
  }

  if (dfsSteps >= MAX_DFS_STEPS || pathCount !== 1 || !foundPath) return null;
  return (foundPath as number[]).map((idx) => mutating[idx]!);
}

/**
 * Re-orders same-millisecond ledger ties by exact balance continuity (resolving
 * debit + subscription_expiration pairs — including zero-cost settlements and post-sweep
 * release telemetry — as well as interleaved same-millisecond game debits). Marks genuinely
 * ambiguous ties so visual coalescing never merges across them.
 */
function orderLedgerRowsByAccountingContinuity(
  rowsDesc: readonly LedgerRowWithContext[],
): LedgerRowWithContext[] {
  if (rowsDesc.length <= 1) return [...rowsDesc];

  // Group into same-timestamp buckets (newest -> oldest).
  const bucketsDesc: LedgerRowWithContext[][] = [];
  for (const row of rowsDesc) {
    const lastBucket = bucketsDesc[bucketsDesc.length - 1];
    if (lastBucket && lastBucket[0]!.createdAt.getTime() === row.createdAt.getTime()) {
      lastBucket.push(row);
    } else {
      bucketsDesc.push([row]);
    }
  }

  // Process oldest bucket -> newest bucket so each bucket knows the exact `olderAnchorAfter` below it.
  const orderedAsc: LedgerRowWithContext[] = [];
  let olderAnchorAfter: string | null = null;

  for (let b = bucketsDesc.length - 1; b >= 0; b--) {
    const bucket = bucketsDesc[b]!;
    if (bucket.length === 1) {
      const only = bucket[0]!;
      orderedAsc.push(only);
      const after = balanceAfterKey(only);
      if (after !== null && isBalanceMutatingRow(only)) {
        olderAnchorAfter = after;
      }
      continue;
    }

    const mutating: LedgerRowWithContext[] = [];
    const nonMutating: LedgerRowWithContext[] = [];
    for (const row of bucket) {
      if (isBalanceMutatingRow(row)) mutating.push(row);
      else nonMutating.push(row);
    }

    const uniqueChainAsc = findUniqueChronologicalBalanceChain(mutating, olderAnchorAfter);
    const hasMixedGamesOrKinds =
      new Set(bucket.map((r) => `${r.operationKind}:${r.gameId ?? ""}:${r.entryType}`)).size > 1;

    let mutatingAsc: LedgerRowWithContext[];
    if (uniqueChainAsc) {
      mutatingAsc = uniqueChainAsc;
    } else {
      // Deterministic fallback (oldest -> newest): put debits BEFORE subscription_expiration adjustments
      // so newest-first display always places post-expiration adjustments above their triggering debit.
      mutatingAsc = [...mutating]
        .sort((a, bRow) => {
          const aExp = a.operationKind === "subscription_expiration" ? 1 : 0;
          const bExp = bRow.operationKind === "subscription_expiration" ? 1 : 0;
          if (aExp !== bExp) return aExp - bExp;
          return a.id.localeCompare(bRow.id);
        })
        .map((row) => ({ ...row, ambiguousTie: true }));
    }

    // Position zero-delta entries along the mutation timeline using explicit hold/expiration
    // pairing first (`hold-expire:<holdId>` places settlement BEFORE sweep; `hold-release-expire:<holdId>`
    // places release COGS telemetry AFTER sweep), then unique balance-slot matching.
    if (nonMutating.length === 0) {
      orderedAsc.push(...mutatingAsc);
    } else if (mutatingAsc.length === 0) {
      const sortedNonMutating = [...nonMutating]
        .sort((a, bRow) => a.id.localeCompare(bRow.id))
        .map((row) =>
          hasMixedGamesOrKinds || nonMutating.length > 1 ? { ...row, ambiguousTie: true } : row,
        );
      orderedAsc.push(...sortedNonMutating);
    } else {
      // `mutatingAsc` has `k` rows -> `k + 1` timeline slots:
      // slot 0 = balance before mutatingAsc[0], slot (i + 1) = balance after mutatingAsc[i].
      const slotBalances: (string | null)[] = [
        balanceBeforeKey(mutatingAsc[0]!),
        ...mutatingAsc.map((row) => balanceAfterKey(row)),
      ];
      const slots: LedgerRowWithContext[][] = Array.from(
        { length: mutatingAsc.length + 1 },
        () => [],
      );

      for (const row of [...nonMutating].sort((a, bRow) => a.id.localeCompare(bRow.id))) {
        let targetSlot: number | null = null;
        if (row.holdId) {
          const settleExpireIdx = mutatingAsc.findIndex(
            (m) =>
              m.operationKind === "subscription_expiration"
              && (m.idempotencyKey === `hold-expire:${row.holdId}`
                || (m.targetId === row.holdId
                  && m.idempotencyKey !== `hold-release-expire:${row.holdId}`
                  && row.entryType === "debit")),
          );
          if (settleExpireIdx >= 0) {
            targetSlot = settleExpireIdx; // Immediately BEFORE the settlement expiration sweep
          } else {
            const releaseExpireIdx = mutatingAsc.findIndex(
              (m) =>
                m.operationKind === "subscription_expiration"
                && m.idempotencyKey === `hold-release-expire:${row.holdId}`,
            );
            if (releaseExpireIdx >= 0) {
              targetSlot = releaseExpireIdx + 1; // Immediately AFTER the release expiration sweep
            }
          }
        }
        if (targetSlot === null) {
          const rowBal = balanceAfterKey(row);
          if (rowBal !== null) {
            const matchingSlots: number[] = [];
            for (let s = 0; s < slotBalances.length; s++) {
              if (slotBalances[s] === rowBal) matchingSlots.push(s);
            }
            if (matchingSlots.length === 1) {
              targetSlot = matchingSlots[0]!;
            }
          }
        }
        if (targetSlot !== null) {
          slots[targetSlot]!.push(row);
        } else {
          // Ambiguous zero-delta placement: mark ambiguous so visual coalescing never merges across it.
          slots[mutatingAsc.length]!.push({ ...row, ambiguousTie: true });
        }
      }

      for (let i = 0; i < mutatingAsc.length; i++) {
        const slotRows = slots[i]!;
        if (slotRows.length > 1) {
          orderedAsc.push(...slotRows.map((r) => ({ ...r, ambiguousTie: true })));
        } else {
          orderedAsc.push(...slotRows);
        }
        orderedAsc.push(mutatingAsc[i]!);
      }
      const tailRows = slots[mutatingAsc.length]!;
      if (tailRows.length > 1) {
        orderedAsc.push(...tailRows.map((r) => ({ ...r, ambiguousTie: true })));
      } else {
        orderedAsc.push(...tailRows);
      }
    }

    const newestMutating = mutatingAsc[mutatingAsc.length - 1];
    if (newestMutating) {
      const after = balanceAfterKey(newestMutating);
      if (after !== null) olderAnchorAfter = after;
    }
  }

  return orderedAsc.reverse();
}

function coalesceVisualLedgerRows(rows: readonly LedgerRowWithContext[]): LedgerRowWithContext[] {
  const result: LedgerRowWithContext[] = [];
  let current: LedgerRowWithContext | null = null;

  const canCoalesce = (
    group: LedgerRowWithContext,
    next: LedgerRowWithContext,
  ): boolean => {
    if (group.ambiguousTie || next.ambiguousTie) return false;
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
    // Anchor the 2-hour batch window to the newest row in the group so a sliding chain
    // cannot merge distinct production sessions across arbitrary time spans.
    if (Math.abs(group.createdAt.getTime() - next.createdAt.getTime()) > VISUAL_HISTORY_BATCH_MAX_GAP_MS) {
      return false;
    }
    return true;
  };

  for (const row of rows) {
    if (current && canCoalesce(current, row)) {
      const group: LedgerRowWithContext = current;
      current = {
        ...group,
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
    } else {
      if (current) result.push(current);
      current = { ...row, batchedCount: 1 };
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
  const roundedSplit = allocateRoundedSplitCredits(
    monthlyDeltaMillicredits,
    purchasedDeltaMillicredits,
  );

  const batchedCount = row.batchedCount ?? 1;
  const isCoalescedBatch = batchedCount > 1;
  const isAdminGrant =
    row.operationKind === "admin_grant" || row.pricingSource === "admin_grant";
  // F-008: Never expose operator-supplied actionIds / internal comp-pass IDs in recipient-facing
  // ledger entry IDs or referenceId; use the opaque row UUID instead.
  const baseId = isAdminGrant ? row.id : (row.idempotencyKey ?? row.id);

  return {
    id: isCoalescedBatch ? `batch:${baseId}:${batchedCount}` : baseId,
    entryType: row.operationKind === "early_exit_rebate"
      ? "early_exit_rebate"
      : row.operationKind === "subscription_grant"
        ? "subscription_grant"
        : row.operationKind === "subscription_expiration"
          ? "subscription_expired"
          : row.operationKind === "credit_pack"
            ? row.entryType === "adjustment"
              ? "admin_adjustment"
              : "pack_purchase"
            : row.operationKind === "admin_grant"
              ? "admin_grant"
              : row.entryType === "debit" && !STUDIO_OPERATION_LABELS[row.operationKind]
                ? "reservation_debit"
                : row.entryType === "refund"
                  ? "reservation_refund"
                  : row.entryType,
    operationKind: row.operationKind as CreditLedgerOperationKind,
    monthlyDelta: roundedSplit.monthly,
    purchasedDelta: roundedSplit.purchased,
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
    referenceId: isCoalescedBatch || isAdminGrant ? null : row.targetId,
    ...(isCoalescedBatch ? { batchedCount } : {}),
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
  // revive expired credits into spendable balance. Also count open monthly credit reservations
  // against the 2x rollover cap so parking monthly credits in waiting lobbies can never bypass it.
  const protectedExpiredMc = Math.min(
    wallet.grantMillicredits,
    Math.max(0, wallet.protectedExpiredGrantMillicredits),
  );
  const activeGrantMc = wallet.grantMillicredits - protectedExpiredMc;
  const [reservedMonthlyRow] = await tx
    .select({
      reservedMonthlyMc: sql<number>`coalesce(sum(${schema.creditReservations.monthlyDebitedMillicredits}), 0)::bigint`,
    })
    .from(schema.creditReservations)
    .where(
      and(
        eq(schema.creditReservations.userId, input.userId),
        eq(schema.creditReservations.state, "reserved"),
        sql`(${schema.creditReservations.metadata}->>'monthlyGrantExpiredAt') IS NULL`,
      ),
    );
  const reservedMonthlyMc = Math.max(0, Number(reservedMonthlyRow?.reservedMonthlyMc ?? 0));
  const headroomForCapMc = Math.max(0, capMc - (activeGrantMc + reservedMonthlyMc));
  const deltaMc = Math.min(grantMc, headroomForCapMc);
  const nextActiveGrantMc = activeGrantMc + deltaMc;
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

  await syncUserOwnerLearningBestEffort(tx, input.userId);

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
  const creditsMc = input.credits * MILLICREDITS_PER_CREDIT;
  const isAdminGrant = input.entryType === "admin_grant";
  const expectedOperationKind = isAdminGrant ? "admin_grant" : "credit_pack";
  const [existing] = await tx
    .select()
    .from(schema.creditLedgerEntries)
    .where(eq(schema.creditLedgerEntries.idempotencyKey, input.ledgerId));
  if (existing) {
    if (
      existing.userId !== input.userId ||
      existing.billedMillicredits !== creditsMc ||
      existing.operationKind !== expectedOperationKind
    ) {
      throw new HouseCreditsError(
        "idempotency_conflict",
        "Grant idempotency key was reused with different recipient, amount, or grant type.",
        409,
      );
    }
    return { wallet, entry: mapLedgerRowForWallet(existing), applied: false };
  }

  const nextPurchasedMc = wallet.purchasedMillicredits + creditsMc;
  const now = new Date();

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

  await syncUserOwnerLearningBestEffort(tx, input.userId);

  return {
    wallet: toWalletSnapshot(updated!),
    entry: mapLedgerRowForWallet(entry!),
    applied: true,
  };
}

export async function readAccountRefundShortfallStateInTransaction(
  tx: CreditTx,
  userId: string,
): Promise<{ totalNetShortfallMc: number; hadRefundPause: boolean }> {
  const [totals] = await tx
    .select({
      totalNetShortfallMc: sql<number>`coalesce(sum(coalesce((${schema.creditLedgerEntries.metadata}->>'shortfallMillicredits')::bigint, 0)), 0)::bigint`,
      hadRefundPause: sql<boolean>`coalesce(bool_or((${schema.creditLedgerEntries.metadata}->>'pausedWalletByRefund') = 'true'), false)`,
    })
    .from(schema.creditLedgerEntries)
    .where(
      and(
        eq(schema.creditLedgerEntries.userId, userId),
        eq(schema.creditLedgerEntries.operationKind, "credit_pack"),
        eq(schema.creditLedgerEntries.entryType, "adjustment"),
        eq(schema.creditLedgerEntries.pricingSource, "stripe_charge_refund"),
      ),
    );
  return {
    totalNetShortfallMc: Math.max(0, Number(totals?.totalNetShortfallMc ?? 0)),
    hadRefundPause: Boolean(totals?.hadRefundPause),
  };
}

export interface ReconcileRefundedPackCreditsInput {
  ledgerId: string;
  userId: string;
  operationId: string;
  targetClawbackCredits: number;
  chargeId: string;
  paymentIntentId: string;
  amountRefundedCents: number;
  chargeAmountCents: number;
}

/**
 * Idempotently reconciles the cumulative refunded credit-pack amount for a Stripe
 * charge against the buyer's unified House Credits wallet (supports both forward
 * partial/full refund clawbacks AND failed/canceled refund reversals via `refund.updated`
 * / `charge.refund.updated`).
 *
 * - Positive delta (new refund): deducts up to free `purchased_millicredits` (preserving
 *   funds actively backing open Studio holds). If a shortfall occurs, pauses the wallet
 *   (`paused = true`) and records `pausedWalletByRefund` in metadata.
 * - Negative delta (refund failed/canceled): first forgives outstanding shortfall for
 *   this operation, then restores up to previously deducted purchased credits; unpauses
 *   ONLY if the user is active (not banned/deleted), the pause originated from a refund
 *   shortfall, and total remaining shortfall across all refund operations is 0.
 */
export async function reconcileRefundedPackCredits(
  tx: CreditTx,
  input: ReconcileRefundedPackCreditsInput,
) {
  if (
    !Number.isSafeInteger(input.targetClawbackCredits) ||
    input.targetClawbackCredits < 0
  ) {
    throw new HouseCreditsError(
      "invalid_amount",
      "Refund clawback target credits must be a non-negative integer.",
      400,
    );
  }
  const wallet = await lockCreditWallet(tx, input.userId);
  const [existing] = await tx
    .select()
    .from(schema.creditLedgerEntries)
    .where(eq(schema.creditLedgerEntries.idempotencyKey, input.ledgerId));
  if (existing) {
    const meta = (existing.metadata ?? {}) as Record<string, unknown>;
    return {
      wallet,
      entry: mapLedgerRowForWallet(existing),
      applied: false,
      deductedCredits: Math.round(Number(meta.deductedMillicredits ?? 0) / MILLICREDITS_PER_CREDIT),
      shortfallCredits: Math.round(Number(meta.shortfallMillicredits ?? 0) / MILLICREDITS_PER_CREDIT),
      walletPaused: wallet.paused,
    };
  }

  const [prior] = await tx
    .select({
      reconciledCredits: sql<number>`coalesce(sum(coalesce((${schema.creditLedgerEntries.metadata}->>'requestedDeltaCredits')::int, 0)), 0)::int`,
      netDeductedMc: sql<number>`coalesce(sum(coalesce((${schema.creditLedgerEntries.metadata}->>'deductedMillicredits')::bigint, 0)), 0)::bigint`,
      netShortfallMc: sql<number>`coalesce(sum(coalesce((${schema.creditLedgerEntries.metadata}->>'shortfallMillicredits')::bigint, 0)), 0)::bigint`,
    })
    .from(schema.creditLedgerEntries)
    .where(
      and(
        eq(schema.creditLedgerEntries.userId, input.userId),
        eq(schema.creditLedgerEntries.operationKind, "credit_pack"),
        eq(schema.creditLedgerEntries.entryType, "adjustment"),
        eq(schema.creditLedgerEntries.pricingSource, "stripe_charge_refund"),
        eq(schema.creditLedgerEntries.targetId, input.operationId),
      ),
    );

  const alreadyReconciledCredits = Math.max(0, Number(prior?.reconciledCredits ?? 0));
  const netDeductedMc = Math.max(0, Number(prior?.netDeductedMc ?? 0));
  const netShortfallMc = Math.max(0, Number(prior?.netShortfallMc ?? 0));
  const requestedDeltaCredits = input.targetClawbackCredits - alreadyReconciledCredits;
  if (requestedDeltaCredits === 0) {
    return {
      wallet,
      entry: null,
      applied: false,
      deductedCredits: 0,
      shortfallCredits: 0,
      walletPaused: wallet.paused,
    };
  }

  const now = new Date();

  if (requestedDeltaCredits > 0) {
    const requestedDeltaMc = requestedDeltaCredits * MILLICREDITS_PER_CREDIT;
    const minPurchasedNeededForHoldsMc = Math.max(
      0,
      wallet.heldMillicredits - wallet.grantMillicredits,
    );
    const freePurchasedMc = Math.max(
      0,
      wallet.purchasedMillicredits - minPurchasedNeededForHoldsMc,
    );
    const deductedMc = Math.min(freePurchasedMc, requestedDeltaMc);
    const shortfallMc = requestedDeltaMc - deductedMc;
    const nextPurchasedMc = wallet.purchasedMillicredits - deductedMc;
    let pausedWalletByRefund = !wallet.paused && shortfallMc > 0;
    if (!pausedWalletByRefund && shortfallMc > 0 && wallet.paused) {
      // If the wallet is currently paused only because the user is banned, mark
      // `pausedWalletByRefund = true` so that if they are later unbanned (remaining
      // paused due to shortfall) and the refund subsequently fails, reversal unpauses cleanly.
      const [userRow] = await tx
        .select({
          bannedAt: schema.users.bannedAt,
          deletedAt: schema.users.deletedAt,
        })
        .from(schema.users)
        .where(eq(schema.users.id, input.userId))
        .limit(1);
      if (userRow?.bannedAt && !userRow.deletedAt) {
        pausedWalletByRefund = true;
      }
    }
    const nextPaused = wallet.paused || shortfallMc > 0;

    const [updated] = await tx
      .update(schema.creditAccounts)
      .set({
        purchasedMillicredits: nextPurchasedMc,
        paused: nextPaused,
        version: wallet.version + 1,
        updatedAt: now,
      })
      .where(eq(schema.creditAccounts.userId, input.userId))
      .returning();

    const description =
      shortfallMc > 0
        ? "Credit pack payment refunded (wallet paused due to spent balance)"
        : "Credit pack payment refunded";

    const [entry] = await tx
      .insert(schema.creditLedgerEntries)
      .values({
        userId: input.userId,
        operationKind: "credit_pack",
        targetId: input.operationId,
        entryType: "adjustment",
        billedMillicredits: -deductedMc,
        unpriced: false,
        pricingSource: "stripe_charge_refund",
        idempotencyKey: input.ledgerId,
        description,
        metadata: {
          stripeChargeId: input.chargeId,
          stripePaymentIntentId: input.paymentIntentId,
          targetClawbackCredits: input.targetClawbackCredits,
          requestedDeltaCredits,
          deductedMillicredits: deductedMc,
          shortfallMillicredits: shortfallMc,
          pausedWalletByRefund,
          amountRefundedCents: input.amountRefundedCents,
          chargeAmountCents: input.chargeAmountCents,
        },
        monthlyDeltaMillicredits: 0,
        purchasedDeltaMillicredits: -deductedMc,
        grantBalanceAfterMillicredits: updated!.grantMillicredits,
        purchasedBalanceAfterMillicredits: updated!.purchasedMillicredits,
        createdAt: now,
      })
      .returning();

    await syncUserOwnerLearningBestEffort(tx, input.userId);

    return {
      wallet: toWalletSnapshot(updated!),
      entry: mapLedgerRowForWallet(entry!),
      applied: true,
      deductedCredits: Math.round(deductedMc / MILLICREDITS_PER_CREDIT),
      shortfallCredits: Math.round(shortfallMc / MILLICREDITS_PER_CREDIT),
      walletPaused: nextPaused,
    };
  }

  // Negative delta: Stripe refund failed or was canceled (F-003).
  // Forgive shortfall first, then restore up to credits previously deducted for this pack.
  const reversalMc = Math.abs(requestedDeltaCredits) * MILLICREDITS_PER_CREDIT;
  const shortfallForgivenMc = Math.min(netShortfallMc, reversalMc);
  const restoredMc = Math.min(netDeductedMc, reversalMc - shortfallForgivenMc);
  const nextPurchasedMc = wallet.purchasedMillicredits + restoredMc;

  let nextPaused = wallet.paused;
  if (wallet.paused && shortfallForgivenMc > 0) {
    const [userRow] = await tx
      .select({
        bannedAt: schema.users.bannedAt,
        deletedAt: schema.users.deletedAt,
      })
      .from(schema.users)
      .where(eq(schema.users.id, input.userId))
      .limit(1);
    const accountRefundTotals = await readAccountRefundShortfallStateInTransaction(
      tx,
      input.userId,
    );
    const remainingAccountShortfallMc =
      accountRefundTotals.totalNetShortfallMc - shortfallForgivenMc;
    if (
      userRow &&
      !userRow.bannedAt &&
      !userRow.deletedAt &&
      accountRefundTotals.hadRefundPause &&
      remainingAccountShortfallMc <= 0
    ) {
      nextPaused = false;
    }
  }

  const [updated] = await tx
    .update(schema.creditAccounts)
    .set({
      purchasedMillicredits: nextPurchasedMc,
      paused: nextPaused,
      version: wallet.version + 1,
      updatedAt: now,
    })
    .where(eq(schema.creditAccounts.userId, input.userId))
    .returning();

  const [entry] = await tx
    .insert(schema.creditLedgerEntries)
    .values({
      userId: input.userId,
      operationKind: "credit_pack",
      targetId: input.operationId,
      entryType: "adjustment",
      billedMillicredits: restoredMc,
      unpriced: false,
      pricingSource: "stripe_charge_refund",
      idempotencyKey: input.ledgerId,
      description: "Credit pack refund reversed (credits restored)",
      metadata: {
        stripeChargeId: input.chargeId,
        stripePaymentIntentId: input.paymentIntentId,
        targetClawbackCredits: input.targetClawbackCredits,
        requestedDeltaCredits,
        deductedMillicredits: -restoredMc,
        shortfallMillicredits: -shortfallForgivenMc,
        pausedWalletByRefund: false,
        amountRefundedCents: input.amountRefundedCents,
        chargeAmountCents: input.chargeAmountCents,
      },
      monthlyDeltaMillicredits: 0,
      purchasedDeltaMillicredits: restoredMc,
      grantBalanceAfterMillicredits: updated!.grantMillicredits,
      purchasedBalanceAfterMillicredits: updated!.purchasedMillicredits,
      createdAt: now,
    })
    .returning();

  await syncUserOwnerLearningBestEffort(tx, input.userId);

  return {
    wallet: toWalletSnapshot(updated!),
    entry: mapLedgerRowForWallet(entry!),
    applied: true,
    deductedCredits: -Math.round(restoredMc / MILLICREDITS_PER_CREDIT),
    shortfallCredits: -Math.round(shortfallForgivenMc / MILLICREDITS_PER_CREDIT),
    walletPaused: nextPaused,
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
  const nowIso = now.toISOString();

  // F-017: Mark the monthly portion of all currently open reservations as expired so a
  // later resubscription can neither lose new grant headroom to pre-cancellation reservations
  // nor revive expired monthly credits when those old reservations refund or rebate.
  const expiredReservedRows = await tx
    .update(schema.creditReservations)
    .set({
      metadata: sql`jsonb_set(coalesce(${schema.creditReservations.metadata}, '{}'::jsonb), '{monthlyGrantExpiredAt}', to_jsonb(${nowIso}::text), true)`,
    })
    .where(
      and(
        eq(schema.creditReservations.userId, input.userId),
        eq(schema.creditReservations.state, "reserved"),
        sql`${schema.creditReservations.monthlyDebitedMillicredits} > 0`,
        sql`(${schema.creditReservations.metadata}->>'monthlyGrantExpiredAt') IS NULL`,
      ),
    )
    .returning({
      monthlyDebitedMillicredits: schema.creditReservations.monthlyDebitedMillicredits,
    });
  const expiredReservedMonthlyMc = expiredReservedRows.reduce(
    (sum, row) => sum + Math.max(0, Number(row.monthlyDebitedMillicredits ?? 0)),
    0,
  );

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
        ...(expiredReservedMonthlyMc > 0
          ? { expiredReservedMonthlyMillicredits: expiredReservedMonthlyMc }
          : {}),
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

  await syncUserOwnerLearningBestEffort(tx, input.userId);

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

  await syncUserOwnerLearningBestEffort(tx, input.userId);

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
 * up to active subscription rollover headroom (never reviving expired monthly credits
 * or overflowing monthly credits into purchased credits).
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
    return {
      wallet,
      reservation,
      changed: false,
      actualRebatedMillicredits: 0,
      actualRebatedCredits: 0,
    };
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
    return {
      wallet,
      reservation: settled!,
      changed: true,
      actualRebatedMillicredits: 0,
      actualRebatedCredits: 0,
    };
  }

  const rebateMc = rebate * MILLICREDITS_PER_CREDIT;
  const restorePurchasedMc = Math.min(reservation.purchasedDebitedMillicredits, rebateMc);
  const remainingRebateMc = rebateMc - restorePurchasedMc;
  const reservationMeta =
    reservation.metadata && typeof reservation.metadata === "object"
      ? (reservation.metadata as Record<string, unknown>)
      : {};
  const monthlyGrantExpired = typeof reservationMeta.monthlyGrantExpiredAt === "string";
  const canRestoreGrant = !monthlyGrantExpired && wallet.monthlyAllowanceMillicredits > 0;
  const activeGrantForCapMc = Math.max(
    0,
    wallet.grantMillicredits - wallet.protectedExpiredGrantMillicredits,
  );
  const grantHeadroomMc = canRestoreGrant
    ? Math.max(0, wallet.monthlyAllowanceMillicredits - activeGrantForCapMc)
    : 0;
  const eligibleMonthlyRebateMc = Math.min(
    reservation.monthlyDebitedMillicredits,
    remainingRebateMc,
  );
  const actualGrantDeltaMc = Math.min(eligibleMonthlyRebateMc, grantHeadroomMc);
  const unrevivedMonthlyMc = Math.max(0, eligibleMonthlyRebateMc - actualGrantDeltaMc);
  // Purchased credits always return 100% to `purchased_millicredits`. Monthly grant credits
  // restore only into `grant_millicredits` up to the active subscription's rollover headroom
  // (and never across a prior subscription cancellation, F-017) and NEVER convert into
  // permanent purchased credits.
  const totalPurchasedCreditMc = restorePurchasedMc;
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
  // F-018: Record ACTUAL restored monthly and purchased amounts (not nominal pre-expiry amounts)
  // while preserving any unrevived expired/capped monthly portion separately in metadata.
  const actualRestoredMc = actualGrantDeltaMc + totalPurchasedCreditMc;
  const actualRestoredWhole = Math.round(actualRestoredMc / MILLICREDITS_PER_CREDIT);
  const restorePurchasedWhole = Math.min(
    reservation.purchasedDebited,
    Math.ceil(totalPurchasedCreditMc / MILLICREDITS_PER_CREDIT),
    actualRestoredWhole,
  );
  const restoreMonthlyWhole = Math.min(
    reservation.monthlyDebited,
    Math.max(0, actualRestoredWhole - restorePurchasedWhole),
  );
  const adjustedPurchasedWhole = Math.min(
    reservation.purchasedDebited,
    Math.max(restorePurchasedWhole, actualRestoredWhole - restoreMonthlyWhole),
  );

  const [settled] = await tx
    .update(schema.creditReservations)
    .set({
      state: isFull ? "refunded" : "partially_refunded",
      refundedMonthly: restoreMonthlyWhole,
      refundedPurchased: adjustedPurchasedWhole,
      refundedMonthlyMillicredits: actualGrantDeltaMc,
      refundedPurchasedMillicredits: totalPurchasedCreditMc,
      ...(unrevivedMonthlyMc > 0
        ? {
            metadata: {
              ...reservationMeta,
              unrevivedExpiredOrCappedGrantMillicredits: unrevivedMonthlyMc,
            },
          }
        : {}),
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
    billedMillicredits: actualRestoredMc,
    unpriced: false,
    pricingSource: "house_early_exit_rebate",
    idempotencyKey: `rebate:${reservation.id}`,
    description:
      input.rebateDescription ??
      `Early-exit rebate (${actualRestoredWhole} credits refunded)`,
    metadata: {
      requestedRebate: rebate,
      actualRestoredMillicredits: actualRestoredMc,
      ...(unrevivedMonthlyMc > 0
        ? { unrevivedExpiredOrCappedGrantMillicredits: unrevivedMonthlyMc }
        : {}),
      ...(input.metadata ?? {}),
    },
    monthlyDeltaMillicredits: actualGrantDeltaMc,
    purchasedDeltaMillicredits: totalPurchasedCreditMc,
    grantBalanceAfterMillicredits: updatedAccount!.grantMillicredits,
    purchasedBalanceAfterMillicredits: updatedAccount!.purchasedMillicredits,
    createdAt: now,
  });

  await syncUserOwnerLearningBestEffort(tx, input.userId);

  return {
    wallet: toWalletSnapshot(updatedAccount!),
    reservation: settled!,
    changed: true,
    actualRebatedMillicredits: actualRestoredMc,
    actualRebatedCredits: actualRestoredWhole,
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
 * `monthlyDebitedMillicredits` to `grant_millicredits` while an allowance cap is active
 * and the reservation's monthly credits have not expired across a prior cancellation.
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
    return {
      wallet,
      reservation,
      refunded: false,
      actualRefundedMillicredits: 0,
      actualRefundedCredits: 0,
    };
  }

  const remainingPurchasedMc = Math.max(
    0,
    reservation.purchasedDebitedMillicredits - reservation.refundedPurchasedMillicredits,
  );
  const remainingGrantMc = Math.max(
    0,
    reservation.monthlyDebitedMillicredits - reservation.refundedMonthlyMillicredits,
  );
  const reservationMeta =
    reservation.metadata && typeof reservation.metadata === "object"
      ? (reservation.metadata as Record<string, unknown>)
      : {};
  const monthlyGrantExpired = typeof reservationMeta.monthlyGrantExpiredAt === "string";
  const canRestoreGrant = !monthlyGrantExpired && wallet.monthlyAllowanceMillicredits > 0;
  const activeGrantForCapMc = Math.max(
    0,
    wallet.grantMillicredits - wallet.protectedExpiredGrantMillicredits,
  );
  const grantHeadroomMc = canRestoreGrant
    ? Math.max(0, wallet.monthlyAllowanceMillicredits - activeGrantForCapMc)
    : 0;
  const grantDeltaMc = Math.min(remainingGrantMc, grantHeadroomMc);
  const unrevivedGrantMc = Math.max(0, remainingGrantMc - grantDeltaMc);
  // Purchased credits always return 100% to `purchased_millicredits`. Monthly grant credits
  // restore only into `grant_millicredits` up to active subscription rollover headroom (and
  // never across a prior subscription cancellation, F-017) and NEVER overflow into permanent
  // `purchased_millicredits`.
  const totalPurchasedRefundMc = remainingPurchasedMc;
  const actualRefundedMc = grantDeltaMc + totalPurchasedRefundMc;
  const actualRefundedCredits = Math.round(actualRefundedMc / MILLICREDITS_PER_CREDIT);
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

  // F-018: Record ACTUAL restored monthly and purchased totals on the reservation row.
  const nextRefundedMonthlyMc = reservation.refundedMonthlyMillicredits + grantDeltaMc;
  const nextRefundedPurchasedMc =
    reservation.refundedPurchasedMillicredits + totalPurchasedRefundMc;
  const nextRefundedTotalWhole = Math.round(
    (nextRefundedMonthlyMc + nextRefundedPurchasedMc) / MILLICREDITS_PER_CREDIT,
  );
  const nextRefundedPurchasedWhole = Math.min(
    reservation.purchasedDebited,
    Math.ceil(nextRefundedPurchasedMc / MILLICREDITS_PER_CREDIT),
    nextRefundedTotalWhole,
  );
  const nextRefundedMonthlyWhole = Math.min(
    reservation.monthlyDebited,
    Math.max(0, nextRefundedTotalWhole - nextRefundedPurchasedWhole),
  );
  const adjustedRefundedPurchasedWhole = Math.min(
    reservation.purchasedDebited,
    Math.max(nextRefundedPurchasedWhole, nextRefundedTotalWhole - nextRefundedMonthlyWhole),
  );

  const priorUnrevivedMc =
    typeof reservationMeta.unrevivedExpiredOrCappedGrantMillicredits === "number"
      ? reservationMeta.unrevivedExpiredOrCappedGrantMillicredits
      : 0;
  const totalUnrevivedMc = priorUnrevivedMc + unrevivedGrantMc;

  const [refundedReservation] = await tx
    .update(schema.creditReservations)
    .set({
      state: "refunded",
      refundedMonthly: nextRefundedMonthlyWhole,
      refundedPurchased: adjustedRefundedPurchasedWhole,
      refundedMonthlyMillicredits: nextRefundedMonthlyMc,
      refundedPurchasedMillicredits: nextRefundedPurchasedMc,
      ...(totalUnrevivedMc > 0
        ? {
            metadata: {
              ...reservationMeta,
              unrevivedExpiredOrCappedGrantMillicredits: totalUnrevivedMc,
            },
          }
        : {}),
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
    billedMillicredits: actualRefundedMc,
    unpriced: false,
    pricingSource: `house_${reservation.reason}_refund`,
    idempotencyKey: `refund:${reservation.id}`,
    description:
      input.description ?? `Refunded credits for ${reservation.reason}`,
    metadata: {
      ...(input.metadata ?? {}),
      actualRefundedMillicredits: actualRefundedMc,
      ...(unrevivedGrantMc > 0
        ? { unrevivedExpiredOrCappedGrantMillicredits: unrevivedGrantMc }
        : {}),
    },
    monthlyDeltaMillicredits: grantDeltaMc,
    purchasedDeltaMillicredits: totalPurchasedRefundMc,
    grantBalanceAfterMillicredits: updatedAccount!.grantMillicredits,
    purchasedBalanceAfterMillicredits: updatedAccount!.purchasedMillicredits,
    createdAt: now,
  });

  await syncUserOwnerLearningBestEffort(tx, input.userId);

  return {
    wallet: toWalletSnapshot(updatedAccount!),
    reservation: refundedReservation!,
    refunded: true,
    actualRefundedMillicredits: actualRefundedMc,
    actualRefundedCredits,
  };
}

async function fetchWalletLedgerChunk(
  db: Pick<DrizzleDB, "select">,
  userId: string,
  cursor: { createdAt: Date; id: string } | null,
  limit: number,
) {
  const whereClause: SQL | undefined = cursor
    ? and(
        eq(schema.creditLedgerEntries.userId, userId),
        or(
          lt(schema.creditLedgerEntries.createdAt, cursor.createdAt),
          and(
            eq(schema.creditLedgerEntries.createdAt, cursor.createdAt),
            lt(schema.creditLedgerEntries.id, cursor.id),
          ),
        ),
      )
    : eq(schema.creditLedgerEntries.userId, userId);

  return db
    .select({
      entry: schema.creditLedgerEntries,
      holdIdempotencyKey: schema.creditHolds.idempotencyKey,
      episodeTitle: schema.gameEpisodePresentations.title,
      gameRowId: schema.games.id,
      gameKind: schema.games.gameKind,
      gameConfig: schema.games.config,
      gameHiddenAt: schema.games.hiddenAt,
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
    .where(whereClause)
    .orderBy(desc(schema.creditLedgerEntries.createdAt), desc(schema.creditLedgerEntries.id))
    .limit(limit);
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
  let rawEntries: LedgerRowWithContext[] = [];
  if (maxReturnCount > 0) {
    const fetchedRows: LedgerRowWithContext[] = [];
    let cursor: { createdAt: Date; id: string } | null = null;
    let exhausted = false;
    while (!exhausted) {
      const chunk = await fetchWalletLedgerChunk(db, userId, cursor, WALLET_LEDGER_CHUNK_SIZE);

      for (const row of chunk) {
        // Apply viewer visibility & ordinary-game filtering before exposing game titles or slugs
        // so hidden games and Puzzler competitions never leak restricted metadata into wallet rows.
        const gameVisible =
          row.gameRowId !== null
          && row.gameKind !== null
          && row.gameConfig !== null
          && isViewerGame({
            id: row.gameRowId,
            gameKind: row.gameKind,
            config: row.gameConfig,
            hiddenAt: row.gameHiddenAt,
          });
        fetchedRows.push({
          ...row.entry,
          holdIdempotencyKey: row.holdIdempotencyKey ?? null,
          gameTitle: gameVisible
            ? (row.episodeTitle?.trim() || row.gameSlug?.trim() || null)
            : null,
        });
      }

      if (chunk.length < WALLET_LEDGER_CHUNK_SIZE) {
        exhausted = true;
      } else {
        const last = chunk[chunk.length - 1]!.entry;
        cursor = { createdAt: last.createdAt, id: last.id };
      }

      // Only finalize groups strictly newer than the boundary timestamp when more chunks may exist,
      // and stop only once we have > maxReturnCount groups so the last returned group is never truncated.
      if (exhausted) {
        rawEntries = coalesceVisualLedgerRows(
          orderLedgerRowsByAccountingContinuity(fetchedRows),
        ).slice(0, maxReturnCount);
      } else {
        const boundaryTs = fetchedRows[fetchedRows.length - 1]!.createdAt.getTime();
        const safePrefix = fetchedRows.filter((r) => r.createdAt.getTime() > boundaryTs);
        if (safePrefix.length > 0) {
          const prefixGroups = coalesceVisualLedgerRows(
            orderLedgerRowsByAccountingContinuity(safePrefix),
          );
          if (prefixGroups.length > maxReturnCount) {
            rawEntries = prefixGroups.slice(0, maxReturnCount);
            break;
          }
        }
      }
    }
  }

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
