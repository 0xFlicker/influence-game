import { and, asc, eq, gt, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import type { StripeMode } from "../db/billing-schema.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";
import {
  parseCustomHostBilling,
  prelockGameCreditWalletsInTransaction,
  refundFrontierSeatOnLeaveInTransaction,
  refundFrontierSeatsOnGameCancelled,
} from "./frontier-seat-billing.js";
import { stripSeatModelOverrideFromConfig } from "./game-model-routing.js";
import {
  expireMonthlyAllowanceOnCancellation,
  readAccountRefundShortfallStateInTransaction,
  refundHouseCredits,
} from "./house-credits.js";
import { ownerLearningReviewReservationId } from "./owner-learning-models.js";
import { ordinaryGameFilter } from "./game-visibility.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import { syncUserOwnerLearningBestEffort } from "./shell-state-sync.js";
import { tryRefreshGameWatchStateSummary } from "./game-watch-state-summary.js";

type Tx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

const TERMINAL_SUBSCRIPTION_STATUSES = ["canceled", "incomplete_expired"] as const;

export interface CancelledWaitingLobbyRef {
  id: string;
  slug: string;
  gameKind: string;
}

export interface WaitingGamesTeardownResult {
  cancelledWaitingGames: CancelledWaitingLobbyRef[];
  refundedGuestSeatsCount: number;
}

export interface AccountBillingTeardownResult extends WaitingGamesTeardownResult {
  enqueuedSubscriptionCancellations: string[];
  skippedMemoryJobsCount: number;
}

export function formatStripeSubscriptionTaskTarget(
  mode: StripeMode,
  stripeSubscriptionId: string,
): string {
  return `${mode}:${stripeSubscriptionId}`;
}

export function parseStripeSubscriptionTaskTarget(target: string): {
  mode: StripeMode | null;
  stripeSubscriptionId: string;
} {
  if (target.startsWith("test:") || target.startsWith("live:")) {
    const [mode, ...rest] = target.split(":");
    return {
      mode: mode as StripeMode,
      stripeSubscriptionId: rest.join(":"),
    };
  }
  return { mode: null, stripeSubscriptionId: target };
}

export function formatStripeCheckoutExpireTaskTarget(
  mode: StripeMode,
  stripeSessionId: string,
): string {
  return `checkout_expire:${mode}:${stripeSessionId}`;
}

export function parseStripeCheckoutExpireTaskTarget(target: string): {
  mode: StripeMode;
  stripeSessionId: string;
} | null {
  if (!target.startsWith("checkout_expire:")) return null;
  const rest = target.slice("checkout_expire:".length);
  if (!rest.startsWith("test:") && !rest.startsWith("live:")) return null;
  const colonIdx = rest.indexOf(":");
  const mode = rest.slice(0, colonIdx) as StripeMode;
  const stripeSessionId = rest.slice(colonIdx + 1);
  if (!stripeSessionId) return null;
  return { mode, stripeSessionId };
}

export async function enqueueStripeCheckoutExpirationInTransaction(
  tx: Tx,
  input: {
    userId: string;
    mode: StripeMode;
    stripeSessionId: string;
  },
): Promise<boolean> {
  const target = formatStripeCheckoutExpireTaskTarget(
    input.mode,
    input.stripeSessionId,
  );
  const [existing] = await tx
    .select({ id: schema.accountDeletionTasks.id })
    .from(schema.accountDeletionTasks)
    .where(
      and(
        eq(schema.accountDeletionTasks.userId, input.userId),
        eq(schema.accountDeletionTasks.provider, "stripe_subscription"),
        eq(schema.accountDeletionTasks.target, target),
        isNull(schema.accountDeletionTasks.completedAt),
      ),
    )
    .limit(1);
  if (existing) {
    return false;
  }
  await tx.insert(schema.accountDeletionTasks).values({
    userId: input.userId,
    provider: "stripe_subscription",
    target,
  });
  return true;
}

/**
 * Idempotently enqueues a durable Stripe subscription cancellation task in
 * `account_deletion_tasks` (deduplicated against any incomplete task for the
 * same subscription target).
 */
export async function enqueueStripeSubscriptionCancellationInTransaction(
  tx: Tx,
  input: {
    userId: string;
    mode: StripeMode;
    stripeSubscriptionId: string;
  },
): Promise<boolean> {
  const target = formatStripeSubscriptionTaskTarget(
    input.mode,
    input.stripeSubscriptionId,
  );
  const [existing] = await tx
    .select({ id: schema.accountDeletionTasks.id })
    .from(schema.accountDeletionTasks)
    .where(
      and(
        eq(schema.accountDeletionTasks.userId, input.userId),
        eq(schema.accountDeletionTasks.provider, "stripe_subscription"),
        eq(schema.accountDeletionTasks.target, target),
        isNull(schema.accountDeletionTasks.completedAt),
      ),
    )
    .limit(1);
  if (existing) {
    return false;
  }
  await tx.insert(schema.accountDeletionTasks).values({
    userId: input.userId,
    provider: "stripe_subscription",
    target,
  });
  return true;
}

function parseGameConfigRecord(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed legacy config
  }
  return {};
}

export type LockedWaitingGameRow = typeof schema.games.$inferSelect;

/**
 * Discovers candidate waiting game IDs hosted by (or seated by, when `includeGuestSeats` is true)
 * `input.userId`, without taking locks on unrelated waiting lobbies.
 */
export async function discoverAccountWaitingGameIds(
  tx: Tx,
  input: {
    userId: string;
    includeGuestSeats: boolean;
  },
): Promise<string[]> {
  const hostedCandidateRows = await tx
    .select({ id: schema.games.id })
    .from(schema.games)
    .where(
      and(
        ordinaryGameFilter(),
        eq(schema.games.status, "waiting"),
        eq(schema.games.trackType, "custom"),
        sql`(${schema.games.config}::jsonb -> 'customHostBilling' ->> 'hostUserId') = ${input.userId}`,
      ),
    );

  const candidateIds = new Set<string>(hostedCandidateRows.map((row) => row.id));

  if (input.includeGuestSeats) {
    const [influenceGuestRows, werewolfGuestRows] = await Promise.all([
      tx
        .select({ gameId: schema.gamePlayers.gameId })
        .from(schema.gamePlayers)
        .innerJoin(schema.games, eq(schema.games.id, schema.gamePlayers.gameId))
        .where(
          and(
            eq(schema.gamePlayers.userId, input.userId),
            eq(schema.games.status, "waiting"),
          ),
        ),
      tx
        .select({ gameId: schema.werewolfLobbySeats.gameId })
        .from(schema.werewolfLobbySeats)
        .innerJoin(schema.games, eq(schema.games.id, schema.werewolfLobbySeats.gameId))
        .innerJoin(
          schema.agentProfiles,
          eq(schema.agentProfiles.id, schema.werewolfLobbySeats.agentProfileId),
        )
        .where(
          and(
            eq(schema.agentProfiles.userId, input.userId),
            eq(schema.games.status, "waiting"),
          ),
        ),
    ]);

    for (const row of influenceGuestRows) candidateIds.add(row.gameId);
    for (const row of werewolfGuestRows) candidateIds.add(row.gameId);
  }

  return [...candidateIds].sort();
}

/**
 * Locks the specified candidate games in deterministic ascending ID order (`FOR UPDATE`)
 * without acquiring any profile or credit-wallet locks. Call before locking `agent_profiles`
 * to match roster admission's `games -> agent_profiles -> credit_accounts` lock order.
 */
export async function lockAccountWaitingGamesInTransaction(
  tx: Tx,
  candidateGameIds: readonly string[],
): Promise<LockedWaitingGameRow[]> {
  if (candidateGameIds.length === 0) return [];
  const sortedIds = [...new Set(candidateGameIds)].sort();
  return tx
    .select()
    .from(schema.games)
    .where(and(ordinaryGameFilter(), inArray(schema.games.id, sortedIds)))
    .orderBy(asc(schema.games.id))
    .for("update");
}

/**
 * Applies waiting-game cancellations, guest seat removals, model-override stripping, and
 * Frontier credit refunds on already-locked waiting games. Call AFTER both candidate `games`
 * and owned `agent_profiles` are locked so `credit_accounts` locks are strictly acquired last.
 */
export async function applyLockedWaitingGamesTeardownInTransaction(
  tx: Tx,
  lockedGames: readonly LockedWaitingGameRow[],
  input: {
    userId: string;
    reason: "account_deleted" | "account_banned";
    removeWaitingGuestSeats: boolean;
  },
): Promise<WaitingGamesTeardownResult> {
  if (lockedGames.length === 0) {
    return { cancelledWaitingGames: [], refundedGuestSeatsCount: 0 };
  }
  const now = new Date().toISOString();
  const cancelledWaitingGames: CancelledWaitingLobbyRef[] = [];
  let refundedGuestSeatsCount = 0;

  // Pre-lock all involved credit wallets (every guest with an open reservation in the
  // locked waiting games plus the target user) in globally sorted ascending userId order
  // BEFORE any per-game refund or wallet expiration so multi-wallet lock order can never
  // invert against concurrent game starts/settlements (G-SEC-002).
  const lockedGameIds = lockedGames.map((g) => g.id);
  const openReservationOwners = await tx
    .select({ userId: schema.creditReservations.userId })
    .from(schema.creditReservations)
    .where(
      and(
        eq(schema.creditReservations.state, "reserved"),
        inArray(
          sql<string>`coalesce(${schema.creditReservations.metadata}->>'activeGameId', ${schema.creditReservations.metadata}->>'gameId')`,
          lockedGameIds,
        ),
      ),
    );
  await prelockGameCreditWalletsInTransaction(tx, {
    userIds: [input.userId, ...openReservationOwners.map((row) => row.userId)],
  });

  for (const game of lockedGames) {
    // Re-verify under lock: never mutate a game that crossed its start boundary concurrently.
    if (game.status !== "waiting" || game.startedAt !== null) {
      continue;
    }

    const hostBilling =
      game.trackType === "custom"
        ? parseCustomHostBilling(parseGameConfigRecord(game.config))
        : null;
    if (hostBilling?.hostUserId === input.userId) {
      await tx
        .update(schema.games)
        .set({ status: "cancelled", endedAt: now })
        .where(eq(schema.games.id, game.id));
      await refundFrontierSeatsOnGameCancelled(tx, {
        gameId: game.id,
        reason:
          input.reason === "account_banned"
            ? "host_account_banned"
            : "host_account_deleted",
      });
      cancelledWaitingGames.push({
        id: game.id,
        slug: game.slug,
        gameKind: game.gameKind,
      });
      continue;
    }

    if (!input.removeWaitingGuestSeats) {
      continue;
    }

    let updatedConfig = game.config;

    if (game.gameKind === "werewolf") {
      const seats = await tx
        .select({ seatId: schema.werewolfLobbySeats.id })
        .from(schema.werewolfLobbySeats)
        .innerJoin(
          schema.agentProfiles,
          eq(schema.agentProfiles.id, schema.werewolfLobbySeats.agentProfileId),
        )
        .where(
          and(
            eq(schema.werewolfLobbySeats.gameId, game.id),
            eq(schema.agentProfiles.userId, input.userId),
          ),
        )
        .orderBy(asc(schema.werewolfLobbySeats.id));

      for (const seat of seats) {
        const refund = await refundFrontierSeatOnLeaveInTransaction(tx, {
          gameId: game.id,
          seatId: seat.seatId,
          reason: input.reason,
        });
        if (refund.refunded) refundedGuestSeatsCount += 1;
        await tx
          .delete(schema.werewolfLobbySeats)
          .where(eq(schema.werewolfLobbySeats.id, seat.seatId));
        const stripped = stripSeatModelOverrideFromConfig(updatedConfig, seat.seatId);
        if (stripped !== null) updatedConfig = stripped;
      }
    } else {
      const seats = await tx
        .select({ seatId: schema.gamePlayers.id })
        .from(schema.gamePlayers)
        .where(
          and(
            eq(schema.gamePlayers.gameId, game.id),
            eq(schema.gamePlayers.userId, input.userId),
          ),
        )
        .orderBy(asc(schema.gamePlayers.id));

      for (const seat of seats) {
        const refund = await refundFrontierSeatOnLeaveInTransaction(tx, {
          gameId: game.id,
          seatId: seat.seatId,
          reason: input.reason,
        });
        if (refund.refunded) refundedGuestSeatsCount += 1;
        await tx
          .delete(schema.gamePlayers)
          .where(eq(schema.gamePlayers.id, seat.seatId));
        const stripped = stripSeatModelOverrideFromConfig(updatedConfig, seat.seatId);
        if (stripped !== null) updatedConfig = stripped;
      }
    }

    if (updatedConfig !== game.config) {
      await tx
        .update(schema.games)
        .set({ config: updatedConfig })
        .where(eq(schema.games.id, game.id));
    }
  }

  return { cancelledWaitingGames, refundedGuestSeatsCount };
}

/**
 * Convenience wrapper for callers that do not lock `agent_profiles` (e.g., account deletion):
 * discovers, locks in ascending game ID order, and tears down waiting hosted custom games.
 */
export async function teardownAccountWaitingGamesInTransaction(
  tx: Tx,
  input: {
    userId: string;
    reason: "account_deleted" | "account_banned";
    removeWaitingGuestSeats: boolean;
  },
): Promise<WaitingGamesTeardownResult> {
  const candidateIds = await discoverAccountWaitingGameIds(tx, {
    userId: input.userId,
    includeGuestSeats: input.removeWaitingGuestSeats,
  });
  const lockedGames = await lockAccountWaitingGamesInTransaction(tx, candidateIds);
  // Acquire owned `agent_profiles` locks in ascending id order BEFORE any `credit_accounts`
  // locks to preserve the global `games -> agent_profiles -> credit_accounts` lock order (G-SEC-001).
  if (input.reason === "account_deleted") {
    const ownedProfiles = await tx
      .select({ id: schema.agentProfiles.id })
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.userId, input.userId))
      .orderBy(asc(schema.agentProfiles.id))
      .for("update");
    if (ownedProfiles.length > 0) {
      await tx
        .update(schema.agentProfiles)
        .set({ publicImpressionsEnabled: false })
        .where(inArray(schema.agentProfiles.id, ownedProfiles.map((p) => p.id)));
    }
  }
  return applyLockedWaitingGamesTeardownInTransaction(tx, lockedGames, input);
}

/**
 * Cancels active Stripe subscriptions (enqueuing durable remote cancellation),
 * pauses the user's House Credits wallet (expiring monthly allowance while
 * preserving purchased credits for potential unban), skips queued memory
 * compaction jobs, and disables public cast impressions on deletion.
 *
 * Call `teardownAccountWaitingGamesInTransaction` first (before locking `agent_profiles`)
 * so any refunded monthly credits from waiting lobbies are also expired here.
 */
export async function teardownAccountSubscriptionsAndWalletInTransaction(
  tx: Tx,
  input: {
    userId: string;
    reason: "account_deleted" | "account_banned";
  },
): Promise<{
  enqueuedSubscriptionCancellations: string[];
  skippedMemoryJobsCount: number;
}> {
  const now = new Date().toISOString();
  const nowDate = new Date(now);
  const enqueuedSubscriptionCancellations: string[] = [];

  // 1. Lock and locally cancel all non-terminal Stripe subscriptions,
  //    enqueuing durable remote cancellation in `account_deletion_tasks`.
  const openSubscriptions = await tx
    .select()
    .from(schema.billingSubscriptions)
    .where(
      and(
        eq(schema.billingSubscriptions.userId, input.userId),
        notInArray(schema.billingSubscriptions.status, [...TERMINAL_SUBSCRIPTION_STATUSES]),
      ),
    )
    .for("update");

  for (const sub of openSubscriptions) {
    await tx
      .update(schema.billingSubscriptions)
      .set({
        status: "canceled",
        cancelAt: null,
        cancelAtPeriodEnd: false,
        canceledAt: sub.canceledAt ?? now,
        lastSyncedAt: now,
        updatedAt: now,
      })
      .where(eq(schema.billingSubscriptions.stripeSubscriptionId, sub.stripeSubscriptionId));

    await enqueueStripeSubscriptionCancellationInTransaction(tx, {
      userId: input.userId,
      mode: sub.stripeMode,
      stripeSubscriptionId: sub.stripeSubscriptionId,
    });
    enqueuedSubscriptionCancellations.push(sub.stripeSubscriptionId);
  }

  // 1a. Revoke any active complimentary Game Master Passes immediately.
  await tx
    .update(schema.billingCompPasses)
    .set({
      revokedAt: now,
      revokedByUserId: null,
      revokedReason: input.reason,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.billingCompPasses.userId, input.userId),
        isNull(schema.billingCompPasses.revokedAt),
        gt(schema.billingCompPasses.expiresAt, now),
      ),
    );

  // 1b. Expire any pending/open checkout operations locally AND enqueue durable remote
  //     Stripe Checkout Session expiration for any operation with a Stripe session ID so
  //     an unbanned user cannot pay an old open subscription URL alongside a new checkout (F-016).
  const expiredCheckouts = await tx
    .update(schema.billingCheckoutOperations)
    .set({
      status: "expired",
      updatedAt: now,
      requestParams: sql`CASE WHEN ${schema.billingCheckoutOperations.stripeSessionId} IS NOT NULL THEN jsonb_set(${schema.billingCheckoutOperations.requestParams}, '{needsRemoteExpire}', 'true'::jsonb, true) ELSE ${schema.billingCheckoutOperations.requestParams} END`,
    })
    .where(
      and(
        eq(schema.billingCheckoutOperations.userId, input.userId),
        inArray(schema.billingCheckoutOperations.status, ["pending", "open"]),
      ),
    )
    .returning({
      id: schema.billingCheckoutOperations.id,
      stripeMode: schema.billingCheckoutOperations.stripeMode,
      stripeSessionId: schema.billingCheckoutOperations.stripeSessionId,
    });

  let enqueuedCheckoutExpirationsCount = 0;
  for (const op of expiredCheckouts) {
    if (!op.stripeSessionId) continue;
    const queued = await enqueueStripeCheckoutExpirationInTransaction(tx, {
      userId: input.userId,
      mode: op.stripeMode,
      stripeSessionId: op.stripeSessionId,
    });
    if (queued) enqueuedCheckoutExpirationsCount += 1;
  }

  // 1c. Supersede any unresolved Owner Learning Reviews (queued/retry_queued/running/failed)
  //     so workers stop burning LLM tokens and refund any open review reservations BEFORE
  //     expiring monthly credits and pausing the wallet (G-MEM-006).
  const openLearningReviews = await tx
    .update(schema.agentLearningReviews)
    .set({
      resolution: "superseded",
      resolvedAt: now,
      retryable: false,
      leaseTokenHash: null,
      leaseExpiresAt: null,
      capacitySubstatus: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.agentLearningReviews.ownerUserId, input.userId),
        isNull(schema.agentLearningReviews.resolvedAt),
        inArray(schema.agentLearningReviews.analysisStatus, [
          "queued",
          "retry_queued",
          "running",
          "failed",
        ]),
      ),
    )
    .returning({ id: schema.agentLearningReviews.id });

  await syncUserOwnerLearningBestEffort(tx, input.userId);

  for (const review of openLearningReviews) {
    const reservationId = ownerLearningReviewReservationId(review.id);
    const [reservation] = await tx
      .select({ id: schema.creditReservations.id, state: schema.creditReservations.state })
      .from(schema.creditReservations)
      .where(
        and(
          eq(schema.creditReservations.id, reservationId),
          eq(schema.creditReservations.userId, input.userId),
        ),
      )
      .limit(1);
    if (reservation?.state === "reserved") {
      await refundHouseCredits(tx, {
        reservationId,
        userId: input.userId,
        description: `100% refund for Owner Learning Review canceled by ${input.reason}`,
        metadata: { reviewId: review.id, reason: input.reason },
      });
    }
  }

  // 2. Expire monthly allowance (preserving purchased credits for unban) and pause wallet.
  const [existingWallet] = await tx
    .select({
      userId: schema.creditAccounts.userId,
      grantMillicredits: schema.creditAccounts.grantMillicredits,
    })
    .from(schema.creditAccounts)
    .where(eq(schema.creditAccounts.userId, input.userId))
    .for("update");

  if (existingWallet) {
    if (existingWallet.grantMillicredits > 0 || openSubscriptions.length > 0) {
      await expireMonthlyAllowanceOnCancellation(tx, {
        ledgerId: `${input.reason}-expire:${input.userId}:${now}`,
        userId: input.userId,
        referenceId: input.userId,
        description:
          input.reason === "account_banned"
            ? "Monthly Game Master credit allowance expired after account ban."
            : "Monthly Game Master credit allowance expired after account closure.",
        metadata: {
          reason: input.reason,
          cancelledSubscriptions: enqueuedSubscriptionCancellations,
        },
      });
    }
    await tx
      .update(schema.creditAccounts)
      .set({
        paused: true,
        version: sql`${schema.creditAccounts.version} + 1`,
        updatedAt: nowDate,
      })
      .where(eq(schema.creditAccounts.userId, input.userId));
  }

  // 3. Skip any queued agent memory compaction jobs so no LLM tokens are burned.
  const skippedJobs = await tx
    .update(schema.agentMemoryCompactionJobs)
    .set({
      status: "skipped",
      errorCode: input.reason,
      errorMessage:
        input.reason === "account_banned"
          ? "Skipped because owner account was banned."
          : "Skipped because owner account was deleted.",
      updatedAt: now,
      completedAt: now,
    })
    .where(
      and(
        eq(schema.agentMemoryCompactionJobs.ownerUserId, input.userId),
        eq(schema.agentMemoryCompactionJobs.status, "queued"),
      ),
    )
    .returning({ id: schema.agentMemoryCompactionJobs.id });

  if (enqueuedSubscriptionCancellations.length > 0 || enqueuedCheckoutExpirationsCount > 0) {
    fireAndForgetAsyncJob("account_deletion", input.userId, { delaySeconds: 2 });
  }

  return {
    enqueuedSubscriptionCancellations,
    skippedMemoryJobsCount: skippedJobs.length,
  };
}

/**
 * Convenience wrapper for callers that have not locked `agent_profiles` yet
 * (e.g., account deletion): runs waiting-game teardown first, then subscription/wallet teardown.
 */
export async function teardownAccountBillingInTransaction(
  tx: Tx,
  input: {
    userId: string;
    reason: "account_deleted" | "account_banned";
    removeWaitingGuestSeats: boolean;
  },
): Promise<AccountBillingTeardownResult> {
  const gamesResult = await teardownAccountWaitingGamesInTransaction(tx, input);
  const subWalletResult = await teardownAccountSubscriptionsAndWalletInTransaction(tx, {
    userId: input.userId,
    reason: input.reason,
  });
  return {
    ...gamesResult,
    ...subWalletResult,
  };
}

/**
 * Unpauses the user's House Credits wallet on admin unban, restoring access to
 * any non-expiring purchased credits. Preserves the wallet pause whenever an
 * outstanding credit-pack refund shortfall remains unpaid (F-004). Never
 * auto-restarts canceled Stripe subscriptions.
 */
export async function restoreAccountBillingOnUnbanInTransaction(
  tx: Tx,
  userId: string,
): Promise<boolean> {
  const [account] = await tx
    .select({
      userId: schema.creditAccounts.userId,
      paused: schema.creditAccounts.paused,
    })
    .from(schema.creditAccounts)
    .where(eq(schema.creditAccounts.userId, userId))
    .for("update")
    .limit(1);

  if (!account || !account.paused) {
    return false;
  }

  const { totalNetShortfallMc } = await readAccountRefundShortfallStateInTransaction(
    tx,
    userId,
  );
  if (totalNetShortfallMc > 0) {
    return false;
  }

  const updated = await tx
    .update(schema.creditAccounts)
    .set({
      paused: false,
      version: sql`${schema.creditAccounts.version} + 1`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.creditAccounts.userId, userId),
        eq(schema.creditAccounts.paused, true),
      ),
    )
    .returning({ userId: schema.creditAccounts.userId });
  return updated.length > 0;
}

/**
 * Refreshes watch-state summaries and public projections for any waiting custom
 * lobbies cancelled during account deletion or ban.
 */
export async function refreshCancelledWaitingLobbiesPostCommit(
  db: DrizzleDB,
  cancelledWaitingGames: readonly CancelledWaitingLobbyRef[],
): Promise<void> {
  if (cancelledWaitingGames.length === 0) return;
  await Promise.all(
    cancelledWaitingGames.map(async (game) => {
      await tryRefreshGameWatchStateSummary(db, game.id, "game_cancelled");
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId: game.id,
        gameSlug: game.slug,
      });
    }),
  );
}
