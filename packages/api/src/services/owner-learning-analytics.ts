import { Hydrated, loadPayloads } from "./payload-storage.js";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { getOwnerLearningEligibleInputs } from "./owner-learning-eligibility.js";
import { createOwnerLearningEvent } from "./owner-learning-events.js";
import type { OwnerLearningEvent } from "./owner-learning-events.js";
import { recordOwnerLearningPendingOfferInCloud } from "./auth-state-sync.js";
import { syncUserOwnerLearningBestEffort } from "./shell-state-sync.js";

type AnalyticsTransaction = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

export class OwnerLearningAnalyticsError extends Error {
  constructor(readonly code: "prompt_unavailable" | "review_unavailable" | "recommendations_unavailable") {
    super(code);
    this.name = "OwnerLearningAnalyticsError";
  }
}

export async function recordOwnerLearningPromptImpression(
  db: DrizzleDB,
  input: { ownerUserId: string; threshold: 1 | 3; now?: Date },
): Promise<{ recorded: boolean }> {
  return db.transaction(async (tx) => {
    await lockEntitlement(tx, input.ownerUserId);
    const eligible = await getOwnerLearningEligibleInputs(tx, {
      ownerUserId: input.ownerUserId,
      now: input.now,
    });
    const completion = eligible.credit.latestEligibleCompletion;
    if (
      (eligible.credit.mode !== "unlimited" && eligible.credit.balance !== 1)
      || eligible.prompt.threshold !== input.threshold
      || !completion
    ) {
      throw new OwnerLearningAnalyticsError("prompt_unavailable");
    }
    const completionWatermark = watermark(completion);
    const exists = await hasPromptEvent(tx, {
      ownerUserId: input.ownerUserId,
      kind: "prompt_impression",
      completionWatermark,
      threshold: input.threshold,
    });
    if (exists) return { recorded: false };
    const nowIso = (input.now ?? new Date()).toISOString();
    await tx.update(schema.agentLearningReviewEntitlements).set({
      lastSurfacedThreshold: input.threshold,
      updatedAt: nowIso,
    }).where(eq(schema.agentLearningReviewEntitlements.ownerUserId, input.ownerUserId));
    const event = createOwnerLearningEvent("prompt_impression", {
      ownerUserId: input.ownerUserId,
      occurredAt: nowIso,
    }, { threshold: input.threshold, completionWatermark });
    await insertEvent(tx, event);
    return { recorded: true };
  });
}

export async function dismissOwnerLearningPrompt(
  db: DrizzleDB,
  input: {
    ownerUserId: string;
    agentProfileId?: string;
    gameKind?: "influence" | "werewolf";
    now?: Date;
  },
): Promise<{ recorded: boolean }> {
  return db.transaction(async (tx) => {
    const entitlement = await lockEntitlement(tx, input.ownerUserId);
    const eligible = await getOwnerLearningEligibleInputs(tx, {
      ownerUserId: input.ownerUserId,
      now: input.now,
    });
    const nowIso = (input.now ?? new Date()).toISOString();

    // Per-profile dismissal when agentProfileId (and optionally gameKind) is specified.
    if (input.agentProfileId) {
      const targetProfile = eligible.profiles.find((profile) =>
        profile.agentProfileId === input.agentProfileId
        && (input.gameKind == null || profile.gameKind === input.gameKind)
      );
      const latestGame = targetProfile?.games[0] ?? null;
      if (
        !targetProfile
        || !latestGame
        || (eligible.credit.mode !== "unlimited" && eligible.credit.balance !== 1)
      ) {
        throw new OwnerLearningAnalyticsError("prompt_unavailable");
      }
      const existing = (await tx.select()
        .from(schema.agentLearningPromptDismissals)
        .where(and(
          eq(schema.agentLearningPromptDismissals.ownerUserId, input.ownerUserId),
          eq(schema.agentLearningPromptDismissals.agentProfileId, targetProfile.agentProfileId),
          eq(schema.agentLearningPromptDismissals.gameKind, targetProfile.gameKind),
        ))
        .limit(1))[0];
      if (
        existing
        && existing.dismissedCompletionAt === latestGame.completionAt
        && existing.dismissedGameId === latestGame.gameId
      ) {
        return { recorded: false };
      }
      await tx.insert(schema.agentLearningPromptDismissals).values({
        ownerUserId: input.ownerUserId,
        agentProfileId: targetProfile.agentProfileId,
        gameKind: targetProfile.gameKind,
        dismissedCompletionAt: latestGame.completionAt,
        dismissedGameId: latestGame.gameId,
        updatedAt: nowIso,
      }).onConflictDoUpdate({
        target: [
          schema.agentLearningPromptDismissals.ownerUserId,
          schema.agentLearningPromptDismissals.agentProfileId,
          schema.agentLearningPromptDismissals.gameKind,
        ],
        set: {
          dismissedCompletionAt: latestGame.completionAt,
          dismissedGameId: latestGame.gameId,
          updatedAt: nowIso,
        },
      });
      const event = createOwnerLearningEvent("prompt_dismissed", {
        ownerUserId: input.ownerUserId,
        agentProfileId: targetProfile.agentProfileId,
        occurredAt: nowIso,
      }, { completionWatermark: watermark(latestGame) });
      await insertEvent(tx, event);
      await syncUserOwnerLearningBestEffort(tx, input.ownerUserId);
      return { recorded: true };
    }

    const completion = eligible.credit.latestEligibleCompletion;
    if (
      (eligible.credit.mode !== "unlimited" && eligible.credit.balance !== 1)
      || eligible.prompt.threshold == null
      || !completion
    ) {
      throw new OwnerLearningAnalyticsError("prompt_unavailable");
    }
    if (
      entitlement.dismissedCompletionAt === completion.completionAt
      && entitlement.dismissedGameId === completion.gameId
    ) return { recorded: false };
    await tx.update(schema.agentLearningReviewEntitlements).set({
      dismissedCompletionAt: completion.completionAt,
      dismissedGameId: completion.gameId,
      updatedAt: nowIso,
    }).where(eq(schema.agentLearningReviewEntitlements.ownerUserId, input.ownerUserId));
    // Also persist per-profile dismissal for the active banner profile so subpages stay aligned.
    const activeProfile = eligible.profiles.find((profile) => profile.prompt.shouldSurfaceBanner);
    const activeGame = activeProfile?.games[0];
    if (activeProfile && activeGame) {
      await tx.insert(schema.agentLearningPromptDismissals).values({
        ownerUserId: input.ownerUserId,
        agentProfileId: activeProfile.agentProfileId,
        gameKind: activeProfile.gameKind,
        dismissedCompletionAt: activeGame.completionAt,
        dismissedGameId: activeGame.gameId,
        updatedAt: nowIso,
      }).onConflictDoUpdate({
        target: [
          schema.agentLearningPromptDismissals.ownerUserId,
          schema.agentLearningPromptDismissals.agentProfileId,
          schema.agentLearningPromptDismissals.gameKind,
        ],
        set: {
          dismissedCompletionAt: activeGame.completionAt,
          dismissedGameId: activeGame.gameId,
          updatedAt: nowIso,
        },
      });
    }
    const event = createOwnerLearningEvent("prompt_dismissed", {
      ownerUserId: input.ownerUserId,
      occurredAt: nowIso,
    }, { completionWatermark: watermark(completion) });
    await insertEvent(tx, event);
    await syncUserOwnerLearningBestEffort(tx, input.ownerUserId);
    return { recorded: true };
  });
}

export async function recordOwnerLearningRecommendationsViewed(
  db: DrizzleDB,
  input: { ownerUserId: string; reviewId: string; now?: Date },
): Promise<{ recorded: boolean }> {
  return recordOwnedReviewEvent(
    db,
    input,
    (identity) => createOwnerLearningEvent("recommendations_viewed", identity, {}),
    (review) => {
      if (review.analysisStatus !== "ready") {
        throw new OwnerLearningAnalyticsError("recommendations_unavailable");
      }
    },
  );
}

export async function recordOwnerLearningManualEditorOpened(
  db: DrizzleDB,
  input: { ownerUserId: string; reviewId: string; now?: Date },
): Promise<{ recorded: boolean }> {
  return recordOwnedReviewEvent(
    db,
    input,
    (identity) => createOwnerLearningEvent("manual_editor_opened", identity, {}),
    (review) => {
      if (review.analysisStatus !== "ready" || review.result?.proposal == null || review.resolvedAt != null) {
        throw new OwnerLearningAnalyticsError("recommendations_unavailable");
      }
    },
  );
}

export async function recordOwnerLearningMcpOfferViewed(
  db: DrizzleDB,
  input: {
    ownerUserId: string;
    reviewId: string;
    connectionState: "connected" | "not_connected";
    now?: Date;
  },
): Promise<{ recorded: boolean }> {
  const result = await recordOwnedReviewEvent(
    db,
    input,
    (identity) => createOwnerLearningEvent("mcp_offer_viewed", identity, {
      connectionState: input.connectionState,
    }),
    (review) => {
      if (
        review.resolvedAt != null
        || !["queued", "retry_queued", "running", "ready"].includes(review.analysisStatus)
      ) {
        throw new OwnerLearningAnalyticsError("recommendations_unavailable");
      }
    },
  );
  if (result.recorded && input.connectionState === "not_connected") {
    await recordOwnerLearningPendingOfferInCloud(input.ownerUserId, (input.now ?? new Date()).getTime());
  }
  return result;
}

export async function recordOwnerLearningMcpConnected(
  db: DrizzleDB,
  input: {
    ownerUserId: string;
    requiredScopesVersion: string;
    now?: Date;
  },
): Promise<{ recorded: boolean; reviewId: string | null; hasRemainingPending: boolean }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtextextended(${`owner-learning-mcp:${input.ownerUserId}`}, 0))
    `);
    const offered = (await tx.select({
      reviewId: schema.agentLearningEvents.reviewId,
    }).from(schema.agentLearningEvents).where(and(
      eq(schema.agentLearningEvents.ownerUserId, input.ownerUserId),
      eq(schema.agentLearningEvents.kind, "mcp_offer_viewed"),
      sql`${schema.agentLearningEvents.payload}->>'connectionState' = 'not_connected'`,
      sql`NOT EXISTS (
        SELECT 1
        FROM agent_learning_events connected
        WHERE connected.owner_user_id = ${input.ownerUserId}
          AND connected.review_id = ${schema.agentLearningEvents.reviewId}
          AND connected.kind = 'mcp_connected'
      )`,
    )).orderBy(sql`${schema.agentLearningEvents.occurredAt} DESC`).limit(1))[0];
    if (!offered?.reviewId) return { recorded: false, reviewId: null, hasRemainingPending: false };

    const review = (await tx.select({
      agentProfileId: schema.agentLearningReviews.agentProfileId,
    }).from(schema.agentLearningReviews).where(and(
      eq(schema.agentLearningReviews.id, offered.reviewId),
      eq(schema.agentLearningReviews.ownerUserId, input.ownerUserId),
    )).limit(1))[0];
    if (!review) return { recorded: false, reviewId: null, hasRemainingPending: false };

    await insertEvent(tx, createOwnerLearningEvent("mcp_connected", {
      ownerUserId: input.ownerUserId,
      reviewId: offered.reviewId,
      agentProfileId: review.agentProfileId,
      occurredAt: (input.now ?? new Date()).toISOString(),
    }, { requiredScopesVersion: input.requiredScopesVersion }));

    const [remaining] = await tx.select({
      reviewId: schema.agentLearningEvents.reviewId,
    }).from(schema.agentLearningEvents).where(and(
      eq(schema.agentLearningEvents.ownerUserId, input.ownerUserId),
      eq(schema.agentLearningEvents.kind, "mcp_offer_viewed"),
      sql`${schema.agentLearningEvents.payload}->>'connectionState' = 'not_connected'`,
      sql`NOT EXISTS (
        SELECT 1
        FROM agent_learning_events connected
        WHERE connected.owner_user_id = ${input.ownerUserId}
          AND connected.review_id = ${schema.agentLearningEvents.reviewId}
          AND connected.kind = 'mcp_connected'
      )`,
    )).limit(1);

    return {
      recorded: true,
      reviewId: offered.reviewId,
      hasRemainingPending: Boolean(remaining?.reviewId),
    };
  });
}

async function recordOwnedReviewEvent(
  db: DrizzleDB,
  input: { ownerUserId: string; reviewId: string; now?: Date },
  createEvent: (identity: {
    ownerUserId: string;
    reviewId: string;
    agentProfileId: string;
    occurredAt: string;
  }) => OwnerLearningEvent<"recommendations_viewed" | "manual_editor_opened" | "mcp_offer_viewed">,
  assertAvailable: (review: Hydrated<typeof schema.agentLearningReviews.$inferSelect>) => void,
): Promise<{ recorded: boolean }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT id
      FROM agent_learning_reviews
      WHERE id = ${input.reviewId}
      FOR UPDATE
    `);
    const review = (await loadPayloads(tx.select().from(schema.agentLearningReviews).where(and(
      eq(schema.agentLearningReviews.id, input.reviewId),
      eq(schema.agentLearningReviews.ownerUserId, input.ownerUserId),
    )).limit(1)))[0];
    if (!review) throw new OwnerLearningAnalyticsError("review_unavailable");
    assertAvailable(review);
    const event = createEvent({
      ownerUserId: input.ownerUserId,
      reviewId: input.reviewId,
      agentProfileId: review.agentProfileId,
      occurredAt: (input.now ?? new Date()).toISOString(),
    });
    const existing = await tx.select({ id: schema.agentLearningEvents.id })
      .from(schema.agentLearningEvents).where(and(
        eq(schema.agentLearningEvents.ownerUserId, input.ownerUserId),
        eq(schema.agentLearningEvents.reviewId, input.reviewId),
        eq(schema.agentLearningEvents.kind, event.kind),
      )).limit(1);
    if (existing.length > 0) return { recorded: false };
    await insertEvent(tx, event);
    return { recorded: true };
  });
}

async function lockEntitlement(
  tx: AnalyticsTransaction,
  ownerUserId: string,
): Promise<typeof schema.agentLearningReviewEntitlements.$inferSelect> {
  await tx.insert(schema.agentLearningReviewEntitlements).values({ ownerUserId })
    .onConflictDoNothing();
  await tx.execute(sql`
    SELECT owner_user_id
    FROM agent_learning_review_entitlements
    WHERE owner_user_id = ${ownerUserId}
    FOR UPDATE
  `);
  return (await tx.select().from(schema.agentLearningReviewEntitlements)
    .where(eq(schema.agentLearningReviewEntitlements.ownerUserId, ownerUserId)).limit(1))[0]!;
}

async function hasPromptEvent(
  tx: AnalyticsTransaction,
  input: {
    ownerUserId: string;
    kind: "prompt_impression";
    completionWatermark: string;
    threshold: 1 | 3;
  },
): Promise<boolean> {
  const rows = await tx.select({ id: schema.agentLearningEvents.id })
    .from(schema.agentLearningEvents).where(and(
      eq(schema.agentLearningEvents.ownerUserId, input.ownerUserId),
      eq(schema.agentLearningEvents.kind, input.kind),
      sql`${schema.agentLearningEvents.payload}->>'completionWatermark' = ${input.completionWatermark}`,
      sql`${schema.agentLearningEvents.payload}->>'threshold' = ${String(input.threshold)}`,
    )).limit(1);
  return rows.length > 0;
}

async function insertEvent(
  tx: AnalyticsTransaction,
  event: ReturnType<typeof createOwnerLearningEvent>,
): Promise<void> {
  await tx.insert(schema.agentLearningEvents).values({
    id: randomUUID(),
    ownerUserId: event.ownerUserId,
    reviewId: event.reviewId,
    agentProfileId: event.agentProfileId,
    kind: event.kind,
    payload: event.payload,
    occurredAt: event.occurredAt,
  });
}

function watermark(input: { completionAt: string; gameId: string }): string {
  return `${input.completionAt}|${input.gameId}`;
}
