import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import path from "node:path";
import Stripe from "stripe";
import { Hono } from "hono";
import { and, eq, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { inspectReleaseMigrationFiles } from "../db/migrate.js";
import { createSessionToken } from "../middleware/auth.js";
import { createDatabaseWakeController } from "../middleware/database-wake.js";
import { createBillingRoutes } from "../routes/billing.js";
import { createAgentProfileRoutes } from "../routes/agent-profiles.js";
import { createCustomGameRoutes } from "../routes/custom-games.js";
import { createGameRoutes } from "../routes/games.js";
import { createLambdaSqsEventRoutes } from "../routes/lambda-sqs-events.js";
import { createOwnerLearningRoutes } from "../routes/owner-learning.js";
import { readWerewolfLobby } from "../services/werewolf-lobbies.js";
import { seedRBAC } from "../db/rbac-seed.js";
import {
  refundOwnerLearningReviewCredits,
  settleOwnerLearningReviewCredits,
} from "../services/owner-learning-review.js";
import {
  failFixtureOwnerLearningReview,
  fakeOwnerLearningProjection,
  insertPlayedOwnerLearningAgent,
} from "./owner-learning-test-utils.js";
import {
  createOwnedAgentProfile,
  updateOwnedAgentProfile,
} from "../services/agent-profile-management.js";
import { archiveOwnedAgentProfile } from "../services/agent-profile-lifecycle.js";
import { recordCurrentLegalAcceptance } from "../services/legal-acceptance.js";
import {
  expireMonthlyAllowanceOnCancellation,
  grantPurchasedCredits,
  grantSubscriptionMonthlyCredits,
  HouseCreditsError,
  readHouseCreditWallet,
  refundHouseCredits,
  reserveHouseCredits,
  settleHouseCredits,
} from "../services/house-credits.js";
import {
  ensureCreditAccount,
  reserveCreditHold,
  settleCreditHold,
} from "../services/credit-metering.js";
import {
  addCalendarMonthsUtc,
  hasActiveGameMasterSubscription,
  resolveStripeRuntimeConfig,
  resolveUserAgentRosterQuota,
  STRIPE_INTEGRATION_IDENTIFIER,
  syncBillingCatalogFromStripe,
  type StripeBillingClient,
} from "../services/stripe-billing.js";
import {
  saveModelPreference,
  sealRosterModelRouting,
} from "../services/game-model-routing.js";
import {
  reclaimExpiredSuspendedGameCredits,
  refundFrontierSeatsOnGameCancelled,
  reserveCustomGameHostCreditsInTransaction,
  reserveFrontierSeatOnJoinInTransaction,
  settleFrontierSeatsOnGameCompleted,
  transferGameCreditReservationsOnRetry,
} from "../services/frontier-seat-billing.js";
import { deleteAccount } from "../services/account-deletion.js";
import {
  restoreAccountBillingOnUnbanInTransaction,
  teardownAccountBillingInTransaction,
} from "../services/account-billing-lifecycle.js";
import {
  banAccountInTransaction,
  unbanAccountInTransaction,
} from "../services/account-bans.js";
import { processAccountDeletionTask } from "../services/account-deletion-worker.js";
import { gameModelPolicy } from "@influence/engine/game-model-routing";
import { setupTestDB } from "./test-utils.js";

const TEST_WEBHOOK_SECRET = "whsec_test_phase0_billing_secret_1234567890";
const TEST_JWT_SECRET = "phase0-billing-test-jwt-secret-at-least-32-chars";

function createMockStripeClient() {
  const realStripe = new Stripe("sk_test_mock_only_never_network", {
    apiVersion: "2026-11-18.endive",
  });

  let customerSeq = 0;
  let sessionSeq = 0;
  const createdCheckoutCalls: Array<{
    params: Stripe.Checkout.SessionCreateParams;
    options?: Stripe.RequestOptions;
  }> = [];
  const portalCalls: Stripe.BillingPortal.SessionCreateParams[] = [];
  const sessionsById = new Map<string, Stripe.Checkout.Session>();
  const subscriptionsById = new Map<string, Stripe.Subscription>();
  const invoicesById = new Map<string, Stripe.Invoice>();
  const chargesById = new Map<string, Stripe.Charge>();
  let activeProducts: Stripe.Product[] = [];

  const client: StripeBillingClient = {
    async createCustomer(params) {
      customerSeq += 1;
      const id = `cus_test_${customerSeq}`;
      return {
        id,
        object: "customer",
        email: params.email ?? null,
        name: params.name ?? null,
        metadata: (params.metadata ?? {}) as Stripe.Metadata,
      } as Stripe.Customer;
    },

    async createCheckoutSession(params, options) {
      createdCheckoutCalls.push({ params, options });
      sessionSeq += 1;
      const id = `cs_test_${sessionSeq}`;
      const priceId = params.line_items?.[0]?.price ?? "";
      const unitAmount =
        priceId === "price_1UlxCX2QlHmoCOWyE7gexo0W"
          ? 1900
          : priceId === "price_1UlxCZ2QlHmoCOWyATYMSGR6"
            ? 500
            : priceId === "price_1UlxCa2QlHmoCOWy3bs3GW01"
              ? 1000
              : priceId === "price_1UlxCb2QlHmoCOWy2AeNkIgh"
                ? 2500
                : 5000;
      const session = {
        id,
        object: "checkout.session",
        mode: params.mode ?? "payment",
        status: "open",
        payment_status: "unpaid",
        url: `https://checkout.stripe.com/c/pay/${id}`,
        customer: typeof params.customer === "string" ? params.customer : null,
        client_reference_id: params.client_reference_id ?? null,
        amount_subtotal: unitAmount,
        amount_total: unitAmount,
        currency: "usd",
        payment_intent: params.mode === "payment" ? `pi_test_${sessionSeq}` : null,
        subscription: null,
        metadata: (params.metadata ?? {}) as Stripe.Metadata,
        expires_at: Math.floor(Date.now() / 1000) + 24 * 3600,
        livemode: false,
      } as unknown as Stripe.Checkout.Session;
      sessionsById.set(id, session);
      return session;
    },

    async retrieveCheckoutSession(sessionId) {
      const session = sessionsById.get(sessionId);
      if (!session) throw new Error(`Mock Checkout Session ${sessionId} not found`);
      return session;
    },

    async expireCheckoutSession(sessionId) {
      const session = sessionsById.get(sessionId);
      if (!session) throw new Error(`Mock Checkout Session ${sessionId} not found`);
      if (session.status !== "open") {
        const err = new Error(`Checkout Session is in status of \`${session.status}\``) as Error & {
          statusCode?: number;
        };
        err.statusCode = 400;
        throw err;
      }
      const expired = { ...session, status: "expired" as const } as Stripe.Checkout.Session;
      sessionsById.set(sessionId, expired);
      return expired;
    },

    async createPortalSession(params) {
      portalCalls.push(params);
      return {
        id: `bps_test_${portalCalls.length}`,
        object: "billing_portal.session",
        url: `https://billing.stripe.com/p/session/test_${portalCalls.length}`,
      } as Stripe.BillingPortal.Session;
    },

    async retrieveSubscription(subscriptionId) {
      const sub = subscriptionsById.get(subscriptionId);
      if (!sub) throw new Error(`Mock Subscription ${subscriptionId} not found`);
      return sub;
    },

    async cancelSubscription(subscriptionId) {
      const sub = subscriptionsById.get(subscriptionId);
      if (!sub) {
        const err = new Error(`No such subscription: ${subscriptionId}`) as Error & {
          statusCode?: number;
          code?: string;
        };
        err.statusCode = 404;
        err.code = "resource_missing";
        throw err;
      }
      const canceled = {
        ...sub,
        status: "canceled" as const,
        canceled_at: Math.floor(Date.now() / 1000),
      } as Stripe.Subscription;
      subscriptionsById.set(subscriptionId, canceled);
      return canceled;
    },

    async retrieveInvoice(invoiceId) {
      const inv = invoicesById.get(invoiceId);
      if (!inv) throw new Error(`Mock Invoice ${invoiceId} not found`);
      return inv;
    },

    async retrieveCharge(chargeId) {
      const ch = chargesById.get(chargeId);
      if (!ch) throw new Error(`Mock Charge ${chargeId} not found`);
      return ch;
    },

    async listCheckoutSessionsByPaymentIntent(paymentIntentId) {
      return [...sessionsById.values()].filter((s) => {
        const pi =
          typeof s.payment_intent === "string"
            ? s.payment_intent
            : s.payment_intent?.id ?? null;
        return pi === paymentIntentId;
      });
    },

    async listActiveProductsWithPrices() {
      return activeProducts;
    },

    async constructWebhookEvent(rawBody, signature, webhookSecret) {
      return realStripe.webhooks.constructEventAsync(
        rawBody,
        signature,
        webhookSecret,
      );
    },
  };

  async function signWebhook(event: Record<string, unknown>) {
    const payload = JSON.stringify(event);
    const signature = await realStripe.webhooks.generateTestHeaderStringAsync({
      payload,
      secret: TEST_WEBHOOK_SECRET,
    });
    return { payload, signature };
  }

  return {
    client,
    createdCheckoutCalls,
    portalCalls,
    sessionsById,
    subscriptionsById,
    invoicesById,
    chargesById,
    setActiveProducts(products: Stripe.Product[]) {
      activeProducts = products;
    },
    signWebhook,
  };
}

describe("Phase 0 billing migration policy", () => {
  test("0221 through 0228 migrations pass additive release migration checks", () => {
    const migrations = [
      path.resolve(import.meta.dir, "../../drizzle/0221_stripe_billing_and_credits.sql"),
      path.resolve(import.meta.dir, "../../drizzle/0222_agent_memory_notebooks.sql"),
      path.resolve(import.meta.dir, "../../drizzle/0223_agent_memory_v2_and_public_quotes.sql"),
      path.resolve(import.meta.dir, "../../drizzle/0224_agent_memory_public_quote_opponents.sql"),
      path.resolve(import.meta.dir, "../../drizzle/0225_agent_memory_v2_writer_fence.sql"),
      path.resolve(import.meta.dir, "../../drizzle/0226_account_deletion_stripe_tasks.sql"),
      path.resolve(import.meta.dir, "../../drizzle/0227_billing_and_memory_indexes.sql"),
      path.resolve(import.meta.dir, "../../drizzle/0228_admin_comp_passes.sql"),
    ];
    expect(inspectReleaseMigrationFiles(migrations)).toEqual([]);
  });
});

describe("Unified House Credits ledger & Stripe Managed Payments billing", () => {
  let db: DrizzleDB;
  let mock: ReturnType<typeof createMockStripeClient>;
  let app: ReturnType<typeof createBillingRoutes>;
  let previousJwtSecret: string | undefined;

  beforeEach(async () => {
    previousJwtSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    db = await setupTestDB();
    mock = createMockStripeClient();
    app = createBillingRoutes(db, {
      stripeClient: mock.client,
      resolveConfig: () => ({
        configured: true,
        webhookConfigured: true,
        secretKey: "sk_test_mock",
        webhookSecret: TEST_WEBHOOK_SECRET,
        mode: "test",
      }),
      resolveWebBaseUrl: () => "http://localhost:3001",
    });
  });

  afterEach(() => {
    if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwtSecret;
  });

  async function seedUser(label: string) {
    const id = `${label}-${randomUUID()}`;
    await db.insert(schema.users).values({
      id,
      displayName: `Player ${label}`,
      publicId: randomUUID(),
    });
    await recordCurrentLegalAcceptance(
      db,
      id,
      "account_creation",
      "a".repeat(40),
    );
    const token = await createSessionToken(id);
    return { id, token };
  }

  test("burns monthly allowance first, applies 2x rollover cap, handles Early-Exit Rebate, 100% refunds, and preserves purchased credits on cancel", async () => {
    const user = await seedUser("ledger");

    // 1. First monthly grant: 1,900 cr (cap 3,800)
    await db.transaction((tx) =>
      grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "inv_1",
        userId: user.id,
        monthlyGrant: 1900,
        rolloverCapMultiplier: 2,
        description: "Month 1 grant",
      }),
    );
    // Duplicate invoice grant is idempotent
    await db.transaction((tx) =>
      grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "inv_1",
        userId: user.id,
        monthlyGrant: 1900,
        rolloverCapMultiplier: 2,
        description: "Month 1 grant duplicate",
      }),
    );

    // 2. Second & third renewals hit the 2x rollover cap (3,800)
    await db.transaction((tx) =>
      grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "inv_2",
        userId: user.id,
        monthlyGrant: 1900,
        rolloverCapMultiplier: 2,
        description: "Month 2 grant",
      }),
    );
    await db.transaction((tx) =>
      grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "inv_3",
        userId: user.id,
        monthlyGrant: 1900,
        rolloverCapMultiplier: 2,
        description: "Month 3 grant (capped)",
      }),
    );

    // 3. Add 500 non-expiring purchased credits
    await db.transaction((tx) =>
      grantPurchasedCredits(tx, {
        ledgerId: "pack_1",
        userId: user.id,
        credits: 500,
        description: "Starter pack",
      }),
    );

    let wallet = await readHouseCreditWallet(db, user.id);
    expect(wallet.monthlyBalance).toBe(3800);
    expect(wallet.purchasedGrant).toBe(500);
    expect(wallet.totalCredits).toBe(4300);

    // 4. Reserve 4,000 credits -> drains all 3,800 monthly first, then 200 purchased
    const res1 = await db.transaction((tx) =>
      reserveHouseCredits(tx, {
        reservationId: "game-host:big-episode",
        userId: user.id,
        amount: 4000,
        reason: "custom_game_host",
      }),
    );
    expect(res1.reservation.monthlyDebited).toBe(3800);
    expect(res1.reservation.purchasedDebited).toBe(200);

    // Same reservationId is idempotent; different amount throws 409 conflict
    const res1Again = await db.transaction((tx) =>
      reserveHouseCredits(tx, {
        reservationId: "game-host:big-episode",
        userId: user.id,
        amount: 4000,
        reason: "custom_game_host",
      }),
    );
    expect(res1Again.created).toBe(false);
    await expect(
      db.transaction((tx) =>
        reserveHouseCredits(tx, {
          reservationId: "game-host:big-episode",
          userId: user.id,
          amount: 100,
          reason: "custom_game_host",
        }),
      ),
    ).rejects.toThrow(HouseCreditsError);

    // 5. Failed game -> 100% refund back to exact buckets
    await db.transaction((tx) =>
      refundHouseCredits(tx, {
        reservationId: "game-host:big-episode",
        userId: user.id,
        description: "Game failed mid-run",
      }),
    );
    wallet = await readHouseCreditWallet(db, user.id);
    expect(wallet.monthlyBalance).toBe(3800);
    expect(wallet.purchasedGrant).toBe(500);

    // 6. Frontier seat (220 cr) + 50% Round-1 Early-Exit Rebate (110 cr)
    await db.transaction((tx) =>
      reserveHouseCredits(tx, {
        reservationId: "frontier-seat:g1",
        userId: user.id,
        amount: 220,
        reason: "frontier_seat",
      }),
    );
    await db.transaction((tx) =>
      settleHouseCredits(tx, {
        reservationId: "frontier-seat:g1",
        userId: user.id,
        rebateCredits: 110,
      }),
    );
    wallet = await readHouseCreditWallet(db, user.id);
    expect(wallet.monthlyBalance).toBe(3800 - 220 + 110);
    expect(wallet.purchasedGrant).toBe(500);

    // 7. Subscription cancellation expires monthlyBalance to 0 but keeps purchasedGrant spendable!
    await db.transaction((tx) =>
      expireMonthlyAllowanceOnCancellation(tx, {
        ledgerId: "cancel_sub_1",
        userId: user.id,
        description: "Sub ended",
      }),
    );
    wallet = await readHouseCreditWallet(db, user.id);
    expect(wallet.monthlyBalance).toBe(0);
    expect(wallet.monthlyAllowanceCap).toBe(0);
    expect(wallet.purchasedGrant).toBe(500);

    // Can still reserve purchased credits with no active subscription
    const postCancelReserve = await db.transaction((tx) =>
      reserveHouseCredits(tx, {
        reservationId: "custom-game:after-cancel",
        userId: user.id,
        amount: 150,
        reason: "custom_game_host",
      }),
    );
    expect(postCancelReserve.reservation.monthlyDebited).toBe(0);
    expect(postCancelReserve.reservation.purchasedDebited).toBe(150);
  });

  test("creates Managed Payments Credit Pack checkout with idempotency, fulfills on paid webhook, ignores duplicates & stale webhooks, and handles async payments", async () => {
    const user = await seedUser("packs");

    // 1. Create credit pack checkout session
    const res1 = await app.request("/api/billing/checkout/credit-pack", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${user.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        catalogKey: "credit_pack_1000",
        idempotencyKey: "client-key-pack-1",
      }),
    });
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      operationId: string;
      sessionId: string;
      url: string;
      reused: boolean;
    };
    expect(body1.reused).toBe(false);
    expect(mock.createdCheckoutCalls).toHaveLength(1);

    // Verify Stripe Managed Payments & blueprint parameters (no payment_method_types!)
    const stripeCall = mock.createdCheckoutCalls[0]!;
    expect(stripeCall.params.mode).toBe("payment");
    expect(stripeCall.params.ui_mode).toBe("hosted_page");
    expect(stripeCall.params.origin_context).toBe("web");
    expect(stripeCall.params.integration_identifier).toBe(
      STRIPE_INTEGRATION_IDENTIFIER,
    );
    expect(stripeCall.params.managed_payments).toEqual({ enabled: true });
    expect("payment_method_types" in stripeCall.params).toBe(false);
    expect(stripeCall.options?.idempotencyKey).toBe(
      `the-house:checkout:${body1.operationId}`,
    );

    // 2. Retry with identical idempotency key returns original session without calling Stripe again
    const resRetry = await app.request("/api/billing/checkout/credit-pack", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${user.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        catalogKey: "credit_pack_1000",
        idempotencyKey: "client-key-pack-1",
      }),
    });
    expect(resRetry.status).toBe(200);
    const bodyRetry = (await resRetry.json()) as {
      sessionId: string;
      reused: boolean;
    };
    expect(bodyRetry.reused).toBe(true);
    expect(bodyRetry.sessionId).toBe(body1.sessionId);
    expect(mock.createdCheckoutCalls).toHaveLength(1);

    // Reusing idempotencyKey for a different pack -> 409 conflict
    const resConflict = await app.request("/api/billing/checkout/credit-pack", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${user.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        catalogKey: "credit_pack_500",
        idempotencyKey: "client-key-pack-1",
      }),
    });
    expect(resConflict.status).toBe(409);

    // 3. Delayed payment: checkout.session.completed arrives while payment_status is still "unpaid"
    const storedSession = mock.sessionsById.get(body1.sessionId)!;
    mock.sessionsById.set(body1.sessionId, {
      ...storedSession,
      status: "complete",
      payment_status: "unpaid",
    });

    const unpaidSigned = await mock.signWebhook({
      id: "evt_pack_unpaid",
      object: "event",
      type: "checkout.session.completed",
      livemode: false,
      data: { object: { id: body1.sessionId, object: "checkout.session" } },
    });
    const unpaidRes = await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": unpaidSigned.signature },
      body: unpaidSigned.payload,
    });
    expect(unpaidRes.status).toBe(200);

    // Still 0 credits while unpaid (processing)!
    let wallet = await readHouseCreditWallet(db, user.id);
    expect(wallet.purchasedGrant).toBe(0);

    // 4. Async payment fails -> marks failed, still 0 credits
    const failedSigned = await mock.signWebhook({
      id: "evt_pack_failed",
      object: "event",
      type: "checkout.session.async_payment_failed",
      livemode: false,
      data: { object: { id: body1.sessionId, object: "checkout.session" } },
    });
    expect(
      (
        await app.request("/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": failedSigned.signature },
          body: failedSigned.payload,
        })
      ).status,
    ).toBe(200);
    wallet = await readHouseCreditWallet(db, user.id);
    expect(wallet.purchasedGrant).toBe(0);

    // 5. Async payment succeeds (confirmed paid on fresh retrieve) -> recovers failed -> completed and grants 1,000 cr
    mock.sessionsById.set(body1.sessionId, {
      ...storedSession,
      status: "complete",
      payment_status: "paid",
    });
    const paidSigned = await mock.signWebhook({
      id: "evt_pack_paid",
      object: "event",
      type: "checkout.session.async_payment_succeeded",
      livemode: false,
      data: { object: { id: body1.sessionId, object: "checkout.session" } },
    });
    const paidRes = await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": paidSigned.signature },
      body: paidSigned.payload,
    });
    expect(paidRes.status).toBe(200);

    wallet = await readHouseCreditWallet(db, user.id);
    expect(wallet.purchasedGrant).toBe(1000);

    // 6. Duplicate webhook does not double-grant
    const dupRes = await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": paidSigned.signature },
      body: paidSigned.payload,
    });
    expect(dupRes.status).toBe(200);
    const dupJson = (await dupRes.json()) as { duplicate: boolean };
    expect(dupJson.duplicate).toBe(true);
    wallet = await readHouseCreditWallet(db, user.id);
    expect(wallet.purchasedGrant).toBe(1000);

    // 7. Older/stale non-final webhook after completion cannot downgrade completed operation
    const staleSigned = await mock.signWebhook({
      id: "evt_pack_stale_expired",
      object: "event",
      type: "checkout.session.expired",
      livemode: false,
      data: { object: { id: body1.sessionId, object: "checkout.session" } },
    });
    mock.sessionsById.set(body1.sessionId, {
      ...storedSession,
      status: "expired",
      payment_status: "unpaid",
    });
    expect(
      (
        await app.request("/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": staleSigned.signature },
          body: staleSigned.payload,
        })
      ).status,
    ).toBe(200);
    const [opRow] = await db
      .select()
      .from(schema.billingCheckoutOperations)
      .where(eq(schema.billingCheckoutOperations.id, body1.operationId));
    expect(opRow?.status).toBe("completed");
  });

  test("returns 503 when a House webhook arrives before the local checkout save completes, and rejects bad signatures / mode mismatches", async () => {
    // Unknown operation belonging to The House -> 503 so Stripe retries
    const orphanSessionId = "cs_test_raced_ahead";
    mock.sessionsById.set(orphanSessionId, {
      id: orphanSessionId,
      object: "checkout.session",
      mode: "payment",
      status: "complete",
      payment_status: "paid",
      metadata: { app: "the-house", operationId: "op-not-yet-saved" },
      livemode: false,
    } as unknown as Stripe.Checkout.Session);

    const racedSigned = await mock.signWebhook({
      id: "evt_raced_ahead",
      object: "event",
      type: "checkout.session.completed",
      livemode: false,
      data: { object: { id: orphanSessionId, object: "checkout.session" } },
    });
    const racedRes = await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": racedSigned.signature },
      body: racedSigned.payload,
    });
    expect(racedRes.status).toBe(503);

    // Event was NOT recorded processed so retry will succeed once committed
    const [evtRow] = await db
      .select()
      .from(schema.billingWebhookEvents)
      .where(eq(schema.billingWebhookEvents.stripeEventId, "evt_raced_ahead"));
    expect(evtRow).toBeUndefined();

    // Bad signature -> 400
    const badSigRes = await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": "t=123,v1=invalid" },
      body: racedSigned.payload,
    });
    expect(badSigRes.status).toBe(400);

    // Livemode event hitting test-mode server -> 400
    const liveEventSigned = await mock.signWebhook({
      id: "evt_live_mismatch",
      object: "event",
      type: "checkout.session.completed",
      livemode: true,
      data: { object: { id: orphanSessionId, object: "checkout.session" } },
    });
    const mismatchRes = await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": liveEventSigned.signature },
      body: liveEventSigned.payload,
    });
    expect(mismatchRes.status).toBe(400);
  });

  test("manages Game Master subscription lifecycle, invoice.paid 2x rollover, cancel_at detection, Customer Portal, and expiration", async () => {
    const user = await seedUser("sub");

    // 1. Start subscription checkout
    const subCheckout = await app.request(
      "/api/billing/checkout/subscription",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${user.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ idempotencyKey: "sub-start-1" }),
      },
    );
    expect(subCheckout.status).toBe(200);
    const { sessionId } = (await subCheckout.json()) as { sessionId: string };
    const createdSession = mock.sessionsById.get(sessionId)!;
    const stripeCustomerId = createdSession.customer as string;
    const subId = "sub_test_gm_1";

    const baseSubscription = {
      id: subId,
      object: "subscription",
      customer: stripeCustomerId,
      status: "active",
      cancel_at: null,
      cancel_at_period_end: false,
      canceled_at: null,
      metadata: { userId: user.id, planId: "game_master" },
      items: {
        data: [
          {
            current_period_start: 1_797_100_000,
            current_period_end: 1_799_700_000,
            price: {
              id: "price_1UlxCX2QlHmoCOWyE7gexo0W",
              product: "prod_VnYJVwKOeCdaJN",
            },
          },
        ],
      },
    } as unknown as Stripe.Subscription;

    mock.subscriptionsById.set(subId, baseSubscription);
    mock.sessionsById.set(sessionId, {
      ...createdSession,
      status: "complete",
      payment_status: "paid",
      subscription: subId,
    });

    // 2. Initial invoice.paid grants 1,900 monthly credits
    mock.invoicesById.set("in_test_1", {
      id: "in_test_1",
      object: "invoice",
      status: "paid",
      billing_reason: "subscription_create",
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: subId },
      },
      lines: {
        data: [
          {
            proration: false,
            period: { start: 1_797_100_000, end: 1_799_700_000 },
            pricing: {
              price_details: { price: "price_1UlxCX2QlHmoCOWyE7gexo0W" },
            },
          },
        ],
      },
    } as unknown as Stripe.Invoice);

    const inv1Signed = await mock.signWebhook({
      id: "evt_inv_1",
      object: "event",
      type: "invoice.paid",
      livemode: false,
      data: { object: { id: "in_test_1", object: "invoice" } },
    });
    expect(
      (
        await app.request("/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": inv1Signed.signature },
          body: inv1Signed.payload,
        })
      ).status,
    ).toBe(200);

    // Duplicate subscription checkout now blocked with 409 while active
    const dupSubRes = await app.request("/api/billing/checkout/subscription", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${user.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ idempotencyKey: "sub-start-2" }),
    });
    expect(dupSubRes.status).toBe(409);

    // 3. Customer Portal opens cleanly
    const portalRes = await app.request("/api/billing/portal", {
      method: "POST",
      headers: { Authorization: `Bearer ${user.token}` },
    });
    expect(portalRes.status).toBe(200);
    const portalJson = (await portalRes.json()) as { url: string };
    expect(portalJson.url).toContain("billing.stripe.com");

    // 4. Flexible billing mode scheduled cancel (`cancel_at !== null`)
    mock.subscriptionsById.set(subId, {
      ...baseSubscription,
      cancel_at: 1_799_700_000,
      cancel_at_period_end: false,
    } as unknown as Stripe.Subscription);
    const updSigned = await mock.signWebhook({
      id: "evt_sub_cancel_scheduled",
      object: "event",
      type: "customer.subscription.updated",
      livemode: false,
      data: { object: { id: subId, object: "subscription" } },
    });
    expect(
      (
        await app.request("/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": updSigned.signature },
          body: updSigned.payload,
        })
      ).status,
    ).toBe(200);

    const walletRes1 = await app.request("/api/billing/wallet", {
      headers: { Authorization: `Bearer ${user.token}` },
    });
    expect(walletRes1.status).toBe(200);
    const summary1 = (await walletRes1.json()) as {
      entitlements: { gameMasterActive: boolean };
      subscription: { cancelAtPeriodEnd: boolean; cancelAt: string | null };
      wallet: { monthlyBalance: number; monthlyAllowanceCap: number };
    };
    expect(summary1.entitlements.gameMasterActive).toBe(true);
    expect(summary1.subscription.cancelAtPeriodEnd).toBe(true);
    expect(summary1.subscription.cancelAt).not.toBeNull();
    expect(summary1.wallet.monthlyBalance).toBe(1900);
    expect(summary1.wallet.monthlyAllowanceCap).toBe(3800);

    // 5. Add purchased credits, then subscription terminates -> monthly expires, purchased stays!
    await db.transaction((tx) =>
      grantPurchasedCredits(tx, {
        ledgerId: "pack_before_cancel",
        userId: user.id,
        credits: 500,
        description: "Bought before cancel",
      }),
    );

    mock.subscriptionsById.set(subId, {
      ...baseSubscription,
      status: "canceled",
      canceled_at: 1_799_700_001,
    } as unknown as Stripe.Subscription);
    const delSigned = await mock.signWebhook({
      id: "evt_sub_deleted",
      object: "event",
      type: "customer.subscription.deleted",
      livemode: false,
      data: { object: { id: subId, object: "subscription" } },
    });
    expect(
      (
        await app.request("/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": delSigned.signature },
          body: delSigned.payload,
        })
      ).status,
    ).toBe(200);

    const walletRes2 = await app.request("/api/billing/wallet", {
      headers: { Authorization: `Bearer ${user.token}` },
    });
    const summary2 = (await walletRes2.json()) as {
      entitlements: { gameMasterActive: boolean };
      wallet: { monthlyBalance: number; purchasedGrant: number };
    };
    expect(summary2.entitlements.gameMasterActive).toBe(false);
    expect(summary2.wallet.monthlyBalance).toBe(0);
    expect(summary2.wallet.purchasedGrant).toBe(500);
  });

  test("syncs environment-specific Stripe products per stripe_mode, grandfathers rotated prices, and isolates test vs live rows", async () => {
    // 1. Sync a live-mode catalog without touching seeded test-mode rows
    mock.setActiveProducts([
      {
        id: "prod_live_gm",
        object: "product",
        active: true,
        livemode: true,
        name: "The House — Game Master Pass",
        description: "Live monthly pass",
        metadata: {
          app: "the-house",
          catalog_key: "game_master_monthly",
          kind: "subscription",
          plan_id: "game_master",
          credits: "1900",
          rollover_cap_multiplier: "2",
          sort_order: "10",
        },
        default_price: {
          id: "price_live_gm_v1",
          object: "price",
          active: true,
          unit_amount: 1900,
          currency: "usd",
          recurring: { interval: "month" },
        },
      } as unknown as Stripe.Product,
      {
        id: "prod_unrelated_app",
        object: "product",
        active: true,
        livemode: true,
        name: "Unrelated Product",
        description: "Ignored",
        metadata: { app: "other-app" },
        default_price: {
          id: "price_other",
          object: "price",
          active: true,
          unit_amount: 9900,
          currency: "usd",
          recurring: null,
        },
      } as unknown as Stripe.Product,
    ]);

    const firstLiveSync = await syncBillingCatalogFromStripe(db, mock.client, "live");
    expect(firstLiveSync.syncedCount).toBe(1);
    expect(firstLiveSync.items).toHaveLength(1);
    expect(firstLiveSync.items[0]?.stripePriceId).toBe("price_live_gm_v1");

    // Seeded test-mode rows remain completely untouched
    const testRows = await db
      .select()
      .from(schema.billingCatalogItems)
      .where(eq(schema.billingCatalogItems.stripeMode, "test"));
    expect(testRows.length).toBe(5);
    expect(testRows.every((row) => row.activeForCheckout)).toBe(true);

    // 2. Rotate live price ($19 -> $24): old price stays in DB as inactive (grandfathered), new price becomes active
    mock.setActiveProducts([
      {
        id: "prod_live_gm",
        object: "product",
        active: true,
        livemode: true,
        name: "The House — Game Master Pass",
        description: "Live monthly pass v2",
        metadata: {
          app: "the-house",
          catalog_key: "game_master_monthly",
          kind: "subscription",
          plan_id: "game_master",
          credits: "2400",
          rollover_cap_multiplier: "2",
          sort_order: "10",
        },
        default_price: {
          id: "price_live_gm_v2",
          object: "price",
          active: true,
          unit_amount: 2400,
          currency: "usd",
          recurring: { interval: "month" },
        },
      } as unknown as Stripe.Product,
    ]);

    const secondLiveSync = await syncBillingCatalogFromStripe(db, mock.client, "live");
    expect(secondLiveSync.syncedCount).toBe(1);
    expect(secondLiveSync.deactivatedCount).toBe(1);
    expect(secondLiveSync.items).toHaveLength(1);
    expect(secondLiveSync.items[0]?.stripePriceId).toBe("price_live_gm_v2");

    // Old grandfathered price row still exists for renewal webhooks with activeForCheckout = false
    const allLiveRows = await db
      .select()
      .from(schema.billingCatalogItems)
      .where(eq(schema.billingCatalogItems.stripeMode, "live"));
    expect(allLiveRows).toHaveLength(2);
    const oldRow = allLiveRows.find((r) => r.stripePriceId === "price_live_gm_v1");
    expect(oldRow?.activeForCheckout).toBe(false);
    expect(oldRow?.creditsGranted).toBe(1900);
  });

  test("enforces 2 Free / 10 Game Master agent cap, supports idempotent replay, archiving, grandfathering on cancel, and operator exemption", async () => {
    await seedRBAC(db);
    const agentApp = createAgentProfileRoutes(db);
    const freeUser = await seedUser("roster-free");

    const makeBody = (name: string, creationRequestId = randomUUID()) => ({
      name,
      personality: "Observant strategist",
      gender: "non-binary",
      personaKey: "observer",
      creationRequestId,
    });

    // 1. Free user creates 2 agents cleanly
    const req1Id = randomUUID();
    const res1 = await agentApp.request("/api/agent-profiles", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(makeBody("Roster One", req1Id)),
    });
    expect(res1.status).toBe(201);
    const created1 = (await res1.json()) as { id: string };

    const req2Id = randomUUID();
    const res2 = await agentApp.request("/api/agent-profiles", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(makeBody("Roster Two", req2Id)),
    });
    expect(res2.status).toBe(201);

    // 2. Idempotent replay of 2nd creationRequestId still succeeds even at cap
    const replay2 = await agentApp.request("/api/agent-profiles", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(makeBody("Roster Two", req2Id)),
    });
    expect(replay2.status).toBe(201);

    // 3. 3rd agent blocked with 403 account_limit_reached
    const res3 = await agentApp.request("/api/agent-profiles", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(makeBody("Roster Three")),
    });
    expect(res3.status).toBe(403);
    const err3 = (await res3.json()) as {
      code: string;
      details: { activeCount: number; limit: number; planId: string };
    };
    expect(err3.code).toBe("account_limit_reached");
    expect(err3.details).toEqual(
      expect.objectContaining({ activeCount: 2, limit: 2, planId: "free" }),
    );

    // 4. Archiving 1 agent frees a slot
    await archiveOwnedAgentProfile(db, freeUser.id, created1.id);
    const resReplacement = await agentApp.request("/api/agent-profiles", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(makeBody("Roster Replacement")),
    });
    expect(resReplacement.status).toBe(201);

    // 5. Upgrade to Game Master Pass -> can create up to 10 agents
    await db.insert(schema.billingSubscriptions).values({
      stripeSubscriptionId: "sub_roster_gm_1",
      userId: freeUser.id,
      stripeMode: "test",
      stripeCustomerId: "cus_roster_gm_1",
      stripeProductId: "prod_VnYJVwKOeCdaJN",
      stripePriceId: "price_1UlxCX2QlHmoCOWyE7gexo0W",
      planId: "game_master",
      status: "active",
    });

    const proAgent3 = await createOwnedAgentProfile(
      db,
      { userId: freeUser.id },
      makeBody("Roster Pro Three"),
    );
    expect(proAgent3.profile.name).toBe("Roster Pro Three");

    const proAgent4 = await createOwnedAgentProfile(
      db,
      { userId: freeUser.id },
      makeBody("Roster Pro Four"),
    );
    expect(proAgent4.profile.name).toBe("Roster Pro Four");

    // 6. Cancel subscription while holding 4 active agents -> grandfathered!
    await db
      .update(schema.billingSubscriptions)
      .set({ status: "canceled" })
      .where(eq(schema.billingSubscriptions.stripeSubscriptionId, "sub_roster_gm_1"));

    const quotaRes = await agentApp.request("/api/agent-profiles/quota", {
      headers: { Authorization: `Bearer ${freeUser.token}` },
    });
    expect(quotaRes.status).toBe(200);
    const quota = (await quotaRes.json()) as {
      activeCount: number;
      limit: number;
      canCreate: boolean;
      grandfatheredOverLimit: boolean;
      planId: string;
    };
    expect(quota).toEqual(
      expect.objectContaining({
        activeCount: 4,
        limit: 2,
        canCreate: false,
        grandfatheredOverLimit: true,
        planId: "free",
      }),
    );

    // Existing grandfathered agent remains editable (queued for moderation, never blocked by roster cap)
    const edited = await updateOwnedAgentProfile(
      db,
      { userId: freeUser.id },
      proAgent4.profile.id,
      { personality: "Updated while grandfathered" },
    );
    expect(edited.receipt.agent.agentProfileId).toBe(proAgent4.profile.id);
    expect(edited.profile.id).toBe(proAgent4.profile.id);

    // Creating a 5th agent is blocked
    const blocked5 = await agentApp.request("/api/agent-profiles", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(makeBody("Roster Five Blocked")),
    });
    expect(blocked5.status).toBe(403);

    // 7. Operator (admin/sysop) accounts are exempt from the roster cap
    const adminUser = await seedUser("roster-admin");
    const [sysopRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, "sysop"));
    await db.insert(schema.userRoles).values({
      userId: adminUser.id,
      roleId: sysopRole!.id,
      grantedBy: "test",
    });
    for (let i = 1; i <= 3; i++) {
      const created = await createOwnedAgentProfile(
        db,
        { userId: adminUser.id },
        makeBody(`Operator Bot ${i}`),
      );
      expect(created.profile.name).toBe(`Operator Bot ${i}`);
    }
    const adminQuotaRes = await agentApp.request("/api/agent-profiles/quota", {
      headers: { Authorization: `Bearer ${adminUser.token}` },
    });
    expect(adminQuotaRes.status).toBe(200);
    const adminQuota = (await adminQuotaRes.json()) as {
      unlimited: boolean;
      canCreate: boolean;
      planId: string;
    };
    expect(adminQuota).toEqual(
      expect.objectContaining({
        unlimited: true,
        canCreate: true,
        planId: "operator",
      }),
    );
  });

  test("enforces 3-tier model access, player-count Frontier reservations, graceful unfunded fallback, Round-1/Night-1 50% Early-Exit Rebates, and 100% cancellation refunds", async () => {
    await seedRBAC(db);
    const freeUser = await seedUser("tier-free");
    const proUser = await seedUser("tier-pro");
    const brokeUser = await seedUser("tier-broke");
    const adminUser = await seedUser("tier-admin");

    const [sysopRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, "sysop"));
    await db.insert(schema.userRoles).values({
      userId: adminUser.id,
      roleId: sysopRole!.id,
      grantedBy: "test",
    });

    await db.insert(schema.billingSubscriptions).values({
      stripeSubscriptionId: "sub_tier_pro_active",
      userId: proUser.id,
      stripeCustomerId: "cus_tier_pro",
      stripeMode: "test",
      stripeProductId: "prod_VnYJVwKOeCdaJN",
      stripePriceId: "price_1UlxCX2QlHmoCOWyE7gexo0W",
      planId: "game_master",
      status: "active",
    });

    const freeAgent = await createOwnedAgentProfile(db, { userId: freeUser.id }, {
      name: "Free Frontier Agent",
      personality: "Ambitious",
    });
    const proAgent = await createOwnedAgentProfile(db, { userId: proUser.id }, {
      name: "Pro Tier Agent",
      personality: "Calculated",
    });
    const brokeAgent = await createOwnedAgentProfile(db, { userId: brokeUser.id }, {
      name: "Unfunded Frontier Agent",
      personality: "Hopeful",
    });
    const adminAgent = await createOwnedAgentProfile(db, { userId: adminUser.id }, {
      name: "Operator Agent",
      personality: "Testing",
    });

    // 1. 3-tier model preference entitlement
    // Free user: allowed Free + Frontier; blocked on Pro Included and Operator
    await expect(
      saveModelPreference(db, freeUser.id, freeAgent.profile.id, { catalogId: "openai:gpt-6.1-terra" }),
    ).rejects.toThrow("Game Master Pass");
    await expect(
      saveModelPreference(db, freeUser.id, freeAgent.profile.id, { catalogId: "meta-muse:muse-ember-1.0" }),
    ).rejects.toThrow("admins and sysops only");
    await saveModelPreference(
      db,
      freeUser.id,
      freeAgent.profile.id,
      { catalogId: "anthropic:claude-opus-5-5" },
      { acceptedMaxFrontierAnchor: 75 },
    );

    // Pro user: allowed Pro Included (curated + Katana eval) + Frontier; blocked on Operator
    await saveModelPreference(db, proUser.id, proAgent.profile.id, { catalogId: "openai:gpt-6.1-terra" });
    await saveModelPreference(db, proUser.id, proAgent.profile.id, { catalogId: "katana:glm-5-3" });
    await expect(
      saveModelPreference(db, proUser.id, proAgent.profile.id, { catalogId: "meta-muse:muse-ember-1.0" }),
    ).rejects.toThrow("admins and sysops only");
    await saveModelPreference(
      db,
      proUser.id,
      proAgent.profile.id,
      { catalogId: "anthropic:claude-opus-5-5" },
      { acceptedMaxFrontierAnchor: 75 },
    );

    // Broke user can save a Frontier preference (credits are checked at game start)
    await saveModelPreference(
      db,
      brokeUser.id,
      brokeAgent.profile.id,
      { catalogId: "anthropic:claude-opus-5-5" },
      { acceptedMaxFrontierAnchor: 75 },
    );

    // Fund Free user (200 purchased cr) and Pro user (100 monthly + 100 purchased cr)
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        ledgerId: "seed-free-frontier",
        userId: freeUser.id,
        credits: 200,
        description: "Test pack",
      });
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "seed-pro-monthly",
        userId: proUser.id,
        monthlyGrant: 100,
        rolloverCapMultiplier: 2,
        description: "Monthly pass",
      });
      await grantPurchasedCredits(tx, {
        ledgerId: "seed-pro-purchased",
        userId: proUser.id,
        credits: 100,
        description: "Bonus pack",
      });
    });

    // 2. Influence 10p game start: reserves 75 cr for Opus 5.5 on funded seats,
    // gracefully downgrades unfunded seat to default, charges 0 for operator seat.
    const influenceGameId = randomUUID();
    await db.insert(schema.games).values({
      id: influenceGameId,
      slug: `frontier-inf-${influenceGameId.slice(0, 8)}`,
      gameKind: "influence",
      status: "waiting",
      minPlayers: 6,
      maxPlayers: 10,
      config: JSON.stringify({}),
    });

    const downgradedSeats: string[] = [];
    const sealed = await db.transaction(async (tx) =>
      sealRosterModelRouting(
        tx,
        { modelRouting: gameModelPolicy({}) },
        [
          { id: "seat-free", agentProfileId: freeAgent.profile.id, modelPreference: { catalogId: "anthropic:claude-opus-5-5" } },
          { id: "seat-pro", agentProfileId: proAgent.profile.id, modelPreference: { catalogId: "anthropic:claude-opus-5-5" } },
          { id: "seat-broke", agentProfileId: brokeAgent.profile.id, modelPreference: { catalogId: "anthropic:claude-opus-5-5" } },
          { id: "seat-admin", agentProfileId: adminAgent.profile.id, modelPreference: { catalogId: "anthropic:claude-opus-5-5" } },
          { id: "seat-bot-5", agentProfileId: null, modelPreference: "default" },
          { id: "seat-bot-6", agentProfileId: null, modelPreference: "default" },
          { id: "seat-bot-7", agentProfileId: null, modelPreference: "default" },
          { id: "seat-bot-8", agentProfileId: null, modelPreference: "default" },
          { id: "seat-bot-9", agentProfileId: null, modelPreference: "default" },
          { id: "seat-bot-10", agentProfileId: null, modelPreference: "default" },
        ],
        false,
        {
          gameId: influenceGameId,
          gameKind: "influence",
          playerCount: 10,
          fallbackUnfundedSeats: true,
          onSeatDowngraded: async (downgraded) => {
            downgradedSeats.push(...downgraded.map((d) => d.seatId));
          },
        },
      ),
    );

    expect(downgradedSeats).toEqual(["seat-broke"]);
    expect(sealed.modelRouting.contestants?.["seat-free"]?.[0]?.catalogId).toBe("anthropic:claude-opus-5-5");
    expect(sealed.modelRouting.contestants?.["seat-pro"]?.[0]?.catalogId).toBe("anthropic:claude-opus-5-5");
    expect(sealed.modelRouting.contestants?.["seat-broke"]?.[0]?.catalogId).toBe("openai:gpt-6-luna");
    expect(sealed.modelRouting.contestants?.["seat-admin"]?.[0]?.catalogId).toBe("anthropic:claude-opus-5-5");

    // Verify wallets after start: Free paid 75 purchased, Pro burned 75 monthly first, Admin paid 0
    expect((await readHouseCreditWallet(db, freeUser.id)).totalCredits).toBe(125);
    const proAfterStart = await readHouseCreditWallet(db, proUser.id);
    expect(proAfterStart.monthlyBalance).toBe(25);
    expect(proAfterStart.purchasedGrant).toBe(100);
    expect((await readHouseCreditWallet(db, adminUser.id)).totalCredits).toBe(0);

    // 3. Influence completion: seat-free eliminated in Round 1 -> 50% Early-Exit Rebate (37 cr),
    // seat-pro eliminated in Round 4 -> full settlement (0 cr rebate).
    const ownerEpoch = `epoch-${influenceGameId}`;
    await db.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId: influenceGameId,
      ownerEpoch,
      processId: "test-worker",
      status: "active",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await db.insert(schema.gameEvents).values([
      {
        gameId: influenceGameId,
        sequence: 1,
        eventType: "player.eliminated",
        eventHash: `hash-${influenceGameId}-1`,
        ownerEpoch,
        visibility: "public",
        envelope: {
          gameId: influenceGameId,
          sequence: 1,
          payloadVersion: 1,
          type: "player.eliminated",
          round: 1,
          phase: "VOTE",
          timestamp: Date.now(),
          payload: { playerId: "seat-free", eliminatedRound: 1 },
        },
      },
      {
        gameId: influenceGameId,
        sequence: 2,
        eventType: "player.eliminated",
        eventHash: `hash-${influenceGameId}-2`,
        ownerEpoch,
        visibility: "public",
        envelope: {
          gameId: influenceGameId,
          sequence: 2,
          payloadVersion: 1,
          type: "player.eliminated",
          round: 4,
          phase: "VOTE",
          timestamp: Date.now(),
          payload: { playerId: "seat-pro", eliminatedRound: 4 },
        },
      },
    ]);

    const settledInf = await db.transaction(async (tx) =>
      settleFrontierSeatsOnGameCompleted(tx, {
        gameId: influenceGameId,
        gameKind: "influence",
      }),
    );
    expect(settledInf).toEqual({
      settledCount: 2,
      rebatedCount: 1,
      totalRebatedCredits: 37,
    });
    expect((await readHouseCreditWallet(db, freeUser.id)).totalCredits).toBe(162);
    expect((await readHouseCreditWallet(db, proUser.id)).totalCredits).toBe(125);

    // Idempotent second settlement call changes nothing
    const settledAgain = await db.transaction(async (tx) =>
      settleFrontierSeatsOnGameCompleted(tx, {
        gameId: influenceGameId,
        gameKind: "influence",
      }),
    );
    expect(settledAgain.settledCount).toBe(0);

    // 4. Werewolf 8p game: scaled quote for Claude Sonnet 5.5 (35 * 0.8 * 0.65 = 18.2 -> 20 cr)
    // Night-1 kill gets 50% Early-Exit Rebate (10 cr)
    const wwGameId = randomUUID();
    await db.insert(schema.games).values({
      id: wwGameId,
      slug: `frontier-ww-${wwGameId.slice(0, 8)}`,
      gameKind: "werewolf",
      status: "waiting",
      minPlayers: 8,
      maxPlayers: 8,
      config: JSON.stringify({}),
    });

    await db.transaction(async (tx) =>
      sealRosterModelRouting(
        tx,
        { modelRouting: gameModelPolicy({}) },
        [
          {
            id: "ww-seat-free",
            agentProfileId: freeAgent.profile.id,
            modelPreference: { catalogId: "anthropic:claude-sonnet-5-5" },
            authorizedFrontierCredits: 20,
          },
          ...Array.from({ length: 7 }, (_, i) => ({ id: `ww-bot-${i}`, agentProfileId: null, modelPreference: "default" as const })),
        ],
        false,
        {
          gameId: wwGameId,
          gameKind: "werewolf",
          playerCount: 8,
          fallbackUnfundedSeats: false,
        },
      ),
    );
    expect((await readHouseCreditWallet(db, freeUser.id)).totalCredits).toBe(142);

    await db.insert(schema.werewolfEvents).values([
      {
        gameId: wwGameId,
        sequence: 1,
        event: {
          gameId: wwGameId,
          sequence: 1,
          type: "werewolf.phase_started",
          payload: { phase: "night", day: 1 },
        },
      },
      {
        gameId: wwGameId,
        sequence: 2,
        event: {
          gameId: wwGameId,
          sequence: 2,
          type: "werewolf.night_resolved",
          payload: {
            attackTargetId: "ww-seat-free",
            protectedId: null,
            killedId: "ww-seat-free",
            investigation: null,
          },
        },
      },
    ]);

    const settledWw = await db.transaction(async (tx) =>
      settleFrontierSeatsOnGameCompleted(tx, {
        gameId: wwGameId,
        gameKind: "werewolf",
      }),
    );
    expect(settledWw).toEqual({
      settledCount: 1,
      rebatedCount: 1,
      totalRebatedCredits: 10,
    });
    expect((await readHouseCreditWallet(db, freeUser.id)).totalCredits).toBe(152);

    // 5. Cancelled / failed game -> 100% automatic refund
    const cancelledGameId = randomUUID();
    await db.insert(schema.games).values({
      id: cancelledGameId,
      slug: `frontier-cancel-${cancelledGameId.slice(0, 8)}`,
      gameKind: "influence",
      status: "waiting",
      minPlayers: 6,
      maxPlayers: 6,
      config: JSON.stringify({}),
    });

    await db.transaction(async (tx) =>
      sealRosterModelRouting(
        tx,
        { modelRouting: gameModelPolicy({}) },
        [
          { id: "cancel-seat", agentProfileId: freeAgent.profile.id, modelPreference: { catalogId: "anthropic:claude-opus-5-5" } },
          ...Array.from({ length: 5 }, (_, i) => ({ id: `cancel-bot-${i}`, agentProfileId: null, modelPreference: "default" as const })),
        ],
        false,
        {
          gameId: cancelledGameId,
          gameKind: "influence",
          playerCount: 6,
          fallbackUnfundedSeats: false,
        },
      ),
    );
    // 6p Opus = 45 cr
    expect((await readHouseCreditWallet(db, freeUser.id)).totalCredits).toBe(107);

    const refunded = await db.transaction(async (tx) =>
      refundFrontierSeatsOnGameCancelled(tx, {
        gameId: cancelledGameId,
        reason: "admin_stop",
      }),
    );
    expect(refunded).toEqual({
      refundedCount: 1,
      totalRefundedCredits: 45,
    });
    expect((await readHouseCreditWallet(db, freeUser.id)).totalCredits).toBe(152);
  });

  test("supports self-serve custom game hosting, reserves at start, enforces 24h suspended recovery lock, transfers reservations on retry, and refunds after expiry or operator release", async () => {
    await seedRBAC(db);
    const hostUser = await seedUser("custom-host");
    const otherUser = await seedUser("custom-other");
    const adminUser = await seedUser("custom-admin");

    const [sysopRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, "sysop"));
    await db.insert(schema.userRoles).values({
      userId: adminUser.id,
      roleId: sysopRole!.id,
      grantedBy: "test",
    });

    const customApp = createCustomGameRoutes(db);

    // 1. Quote works for ordinary user and reports insufficient credits when broke
    const quoteRes = await customApp.request(
      "/api/custom-games/quote?gameKind=influence&playerCount=6",
      { headers: { Authorization: `Bearer ${hostUser.token}` } },
    );
    expect(quoteRes.status).toBe(200);
    expect(await quoteRes.json()).toMatchObject({
      gameKind: "influence",
      playerCount: 6,
      quotedCredits: 150,
      operatorExempt: false,
      recoveryGraceHours: 24,
      canAfford: false,
    });

    // Broke user cannot create a custom lobby (402)
    const brokeCreate = await customApp.request("/api/custom-games", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hostUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        gameKind: "influence",
        playerCount: 6,
        visibility: "unlisted",
      }),
    });
    expect(brokeCreate.status).toBe(402);

    // Fund hostUser with standalone purchased credits (no subscription required!)
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        ledgerId: "custom-host-seed-pack",
        userId: hostUser.id,
        credits: 500,
        description: "Starter pack",
      });
    });

    // Visual/Audio modes are rejected for self-serve custom games in Slice 1C
    const visualCreate = await customApp.request("/api/custom-games", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hostUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        gameKind: "influence",
        playerCount: 6,
        visibility: "unlisted",
        visualMode: true,
      }),
    });
    expect(visualCreate.status).toBe(403);

    // 2. Create waiting 6p Influence custom lobby (0 credits debited until start!)
    const createdRes = await customApp.request("/api/custom-games", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hostUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        gameKind: "influence",
        playerCount: 6,
        visibility: "unlisted",
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as {
      id: string;
      slug: string;
      quotedCredits: number;
      status: string;
    };
    expect(created.quotedCredits).toBe(150);
    expect(created.status).toBe("waiting");
    const gameRoutesApp = new Hono();
    gameRoutesApp.route("/", createGameRoutes(db));
    const detailRes = await gameRoutesApp.request(`/api/games/${created.id}`);
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as { trackType?: string; hasCustomHost?: boolean };
    expect(detailJson.trackType).toBe("custom");
    expect(detailJson.hasCustomHost).toBe(true);
    expect(JSON.stringify(detailJson)).not.toContain(hostUser.id);
    // Balance untouched while waiting
    expect((await readHouseCreditWallet(db, hostUser.id)).totalCredits).toBe(500);

    // Other user is NOT host and gets 403 on fill/cancel
    const otherStatus = await customApp.request(
      `/api/custom-games/${created.id}/host-status`,
      { headers: { Authorization: `Bearer ${otherUser.token}` } },
    );
    expect(await otherStatus.json()).toMatchObject({ isHost: false, canFill: false, canStart: false });
    expect(
      (
        await customApp.request(`/api/custom-games/${created.id}/fill`, {
          method: "POST",
          headers: { Authorization: `Bearer ${otherUser.token}` },
        })
      ).status,
    ).toBe(403);

    // Host fills waiting lobby with House Cast, then cancels while waiting -> 0 cr spent
    const fillRes = await customApp.request(`/api/custom-games/${created.id}/fill`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hostUser.token}` },
    });
    expect(fillRes.status).toBe(200);
    expect(await fillRes.json()).toMatchObject({ filled: 6, totalPlayers: 6 });

    const cancelWaitingRes = await customApp.request(
      `/api/custom-games/${created.id}/cancel`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${hostUser.token}` },
      },
    );
    expect(cancelWaitingRes.status).toBe(200);
    expect((await readHouseCreditWallet(db, hostUser.id)).totalCredits).toBe(500);

    // 3. Create Werewolf 8p custom lobby (130 cr), fill, and start -> reserves 130 cr!
    const wwCreateRes = await customApp.request("/api/custom-games", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hostUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        gameKind: "werewolf",
        preset: "two_wolves",
        visibility: "unlisted",
        setup: { playerCount: 8, wolves: 2, seer: true, doctor: true, hunter: false },
      }),
    });
    expect(wwCreateRes.status).toBe(201);
    const wwCreated = (await wwCreateRes.json()) as { id: string; quotedCredits: number };
    expect(wwCreated.quotedCredits).toBe(130);
    const wwLobby = await readWerewolfLobby(db, wwCreated.id);
    expect(wwLobby).toMatchObject({ trackType: "custom", hasCustomHost: true });
    expect(JSON.stringify(wwLobby)).not.toContain(hostUser.id);

    expect(
      (
        await customApp.request(`/api/custom-games/${wwCreated.id}/fill`, {
          method: "POST",
          headers: { Authorization: `Bearer ${hostUser.token}` },
        })
      ).status,
    ).toBe(200);

    const wwStartRes = await customApp.request(`/api/custom-games/${wwCreated.id}/start`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hostUser.token}` },
    });
    expect(wwStartRes.status).toBe(200);
    expect((await readHouseCreditWallet(db, hostUser.id)).totalCredits).toBe(370);

    // Host cannot self-cancel a started game (409)
    expect(
      (
        await customApp.request(`/api/custom-games/${wwCreated.id}/cancel`, {
          method: "POST",
          headers: { Authorization: `Bearer ${hostUser.token}` },
        })
      ).status,
    ).toBe(409);

    // 4. 24-hour Operator Recovery Window on suspended game:
    // Suspend wwCreated at T0; sweep at T0+23h keeps credits locked; sweep at T0+25h refunds 100%!
    const suspendedAt = new Date("2026-12-14T10:00:00.000Z");
    await db
      .update(schema.games)
      .set({ status: "suspended" })
      .where(eq(schema.games.id, wwCreated.id));
    await db.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId: wwCreated.id,
      ownerEpoch: `epoch-${wwCreated.id}`,
      processId: "test-worker",
      status: "revoked",
      revokedAt: suspendedAt.toISOString(),
      expiresAt: suspendedAt.toISOString(),
    });

    const beforeGrace = await reclaimExpiredSuspendedGameCredits(db, {
      gracePeriodHours: 24,
      now: new Date("2026-12-15T09:00:00.000Z"), // 23h later
    });
    expect(beforeGrace.reclaimedGames).toHaveLength(0);
    expect(beforeGrace.skippedWithinGraceCount).toBe(1);
    expect((await readHouseCreditWallet(db, hostUser.id)).totalCredits).toBe(370);

    const afterGrace = await reclaimExpiredSuspendedGameCredits(db, {
      gracePeriodHours: 24,
      now: new Date("2026-12-15T11:00:00.000Z"), // 25h later
    });
    expect(afterGrace.reclaimedGames).toHaveLength(1);
    expect(afterGrace.totalRefundedCredits).toBe(130);
    expect((await readHouseCreditWallet(db, hostUser.id)).totalCredits).toBe(500);

    // 5. Operator retry transfers open host + Frontier reservations to replacement game
    // without refunding early; completing the replacement settles both cleanly!
    const failedGameId = randomUUID();
    const retryGameId = randomUUID();
    await db.insert(schema.games).values([
      {
        id: failedGameId,
        slug: `retry-orig-${failedGameId.slice(0, 8)}`,
        gameKind: "influence",
        trackType: "custom",
        status: "suspended",
        minPlayers: 6,
        maxPlayers: 6,
        createdById: hostUser.id,
        config: JSON.stringify({}),
      },
      {
        id: retryGameId,
        slug: `retry-next-${retryGameId.slice(0, 8)}`,
        gameKind: "influence",
        trackType: "custom",
        status: "in_progress",
        minPlayers: 6,
        maxPlayers: 6,
        createdById: hostUser.id,
        config: JSON.stringify({}),
      },
    ]);

    const hostAgent = await createOwnedAgentProfile(db, { userId: hostUser.id }, {
      name: "Retry Frontier Agent",
      personality: "Persistent",
    });
    await db.transaction(async (tx) => {
      await reserveCustomGameHostCreditsInTransaction(tx, {
        gameId: failedGameId,
        billing: {
          version: 1,
          hostUserId: hostUser.id,
          gameKind: "influence",
          playerCount: 6,
          quotedCredits: 150,
          operatorExempt: false,
        },
      });
      await sealRosterModelRouting(
        tx,
        { modelRouting: gameModelPolicy({}) },
        [
          {
            id: "orig-seat-1",
            agentProfileId: hostAgent.profile.id,
            modelPreference: { catalogId: "anthropic:claude-opus-5-5" },
            authorizedFrontierCredits: 45,
          },
          ...Array.from({ length: 5 }, (_, i) => ({ id: `orig-bot-${i}`, agentProfileId: null, modelPreference: "default" as const })),
        ],
        false,
        {
          gameId: failedGameId,
          gameKind: "influence",
          playerCount: 6,
          fallbackUnfundedSeats: false,
        },
      );
    });
    // 500 - 150 (host) - 45 (6p Opus seat) = 305
    expect((await readHouseCreditWallet(db, hostUser.id)).totalCredits).toBe(305);

    const seatMap = new Map<string, string>([["orig-seat-1", `${retryGameId}:orig-seat-1`]]);
    const transferred = await db.transaction(async (tx) =>
      transferGameCreditReservationsOnRetry(tx, {
        originalGameId: failedGameId,
        replacementGameId: retryGameId,
        seatIdMap: seatMap,
      }),
    );
    expect(transferred.transferredCount).toBe(2);
    // Still 305 (no premature refund!)
    expect((await readHouseCreditWallet(db, hostUser.id)).totalCredits).toBe(305);

    // Replacement game completes with Round-1 elimination on remapped seat ->
    // host settles 150 cr full, Frontier seat gets 50% Early-Exit Rebate (22 cr)!
    const retryEpoch = `epoch-${retryGameId}`;
    await db.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId: retryGameId,
      ownerEpoch: retryEpoch,
      processId: "test-worker",
      status: "active",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await db.insert(schema.gameEvents).values({
      gameId: retryGameId,
      sequence: 1,
      eventType: "player.eliminated",
      eventHash: `hash-${retryGameId}-1`,
      ownerEpoch: retryEpoch,
      visibility: "public",
      envelope: {
        gameId: retryGameId,
        sequence: 1,
        payloadVersion: 1,
        type: "player.eliminated",
        round: 1,
        phase: "VOTE",
        timestamp: Date.now(),
        payload: { playerId: `${retryGameId}:orig-seat-1`, eliminatedRound: 1 },
      },
    });

    const settledRetry = await db.transaction(async (tx) =>
      settleFrontierSeatsOnGameCompleted(tx, {
        gameId: retryGameId,
        gameKind: "influence",
      }),
    );
    expect(settledRetry).toEqual({
      settledCount: 2,
      rebatedCount: 1,
      totalRebatedCredits: 22,
    });
    expect((await readHouseCreditWallet(db, hostUser.id)).totalCredits).toBe(327);

    // 6. Operator explicit immediate credit release endpoint works without waiting 24h
    const releaseGameId = randomUUID();
    await db.insert(schema.games).values({
      id: releaseGameId,
      slug: `release-${releaseGameId.slice(0, 8)}`,
      gameKind: "influence",
      trackType: "custom",
      status: "suspended",
      minPlayers: 6,
      maxPlayers: 6,
      createdById: hostUser.id,
      config: JSON.stringify({}),
    });
    await db.transaction(async (tx) => {
      await reserveCustomGameHostCreditsInTransaction(tx, {
        gameId: releaseGameId,
        billing: {
          version: 1,
          hostUserId: hostUser.id,
          gameKind: "influence",
          playerCount: 6,
          quotedCredits: 150,
          operatorExempt: false,
        },
      });
    });
    expect((await readHouseCreditWallet(db, hostUser.id)).totalCredits).toBe(177);

    // Non-admin blocked (403)
    expect(
      (
        await customApp.request(`/api/admin/games/${releaseGameId}/release-credits`, {
          method: "POST",
          headers: { Authorization: `Bearer ${hostUser.token}` },
        })
      ).status,
    ).toBe(403);

    // Admin releases immediately -> 100% refund
    const releaseRes = await customApp.request(
      `/api/admin/games/${releaseGameId}/release-credits`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminUser.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ reason: "provider_outage_refund" }),
      },
    );
    expect(releaseRes.status).toBe(200);
    expect(await releaseRes.json()).toMatchObject({
      gameId: releaseGameId,
      status: "cancelled",
      refundedCount: 1,
      totalRefundedCredits: 150,
    });
    expect((await readHouseCreditWallet(db, hostUser.id)).totalCredits).toBe(327);

    // 7. Serverless EventBridge trigger (/api/internal/lambda-sqs-events with house.suspended-credit-reclaim)
    // reclaims expired (>= 24h) suspended games while keeping recent (< 24h) suspended games locked!
    const oldSuspendedId = randomUUID();
    const recentSuspendedId = randomUUID();
    const expiredAt = new Date(Date.now() - 25 * 3_600_000).toISOString();
    const recentAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    await db.insert(schema.games).values([
      {
        id: oldSuspendedId,
        slug: `lambda-exp-${oldSuspendedId.slice(0, 8)}`,
        gameKind: "influence",
        trackType: "custom",
        status: "suspended",
        minPlayers: 6,
        maxPlayers: 6,
        createdById: hostUser.id,
        config: JSON.stringify({}),
      },
      {
        id: recentSuspendedId,
        slug: `lambda-rec-${recentSuspendedId.slice(0, 8)}`,
        gameKind: "influence",
        trackType: "custom",
        status: "suspended",
        minPlayers: 6,
        maxPlayers: 6,
        createdById: hostUser.id,
        config: JSON.stringify({}),
      },
    ]);
    await db.insert(schema.gameRunOwners).values([
      {
        id: randomUUID(),
        gameId: oldSuspendedId,
        ownerEpoch: `epoch-${oldSuspendedId}`,
        processId: "test-worker",
        status: "revoked",
        revokedAt: expiredAt,
        expiresAt: expiredAt,
      },
      {
        id: randomUUID(),
        gameId: recentSuspendedId,
        ownerEpoch: `epoch-${recentSuspendedId}`,
        processId: "test-worker",
        status: "revoked",
        revokedAt: recentAt,
        expiresAt: recentAt,
      },
    ]);
    await db.transaction(async (tx) => {
      await reserveCustomGameHostCreditsInTransaction(tx, {
        gameId: oldSuspendedId,
        billing: {
          version: 1,
          hostUserId: hostUser.id,
          gameKind: "influence",
          playerCount: 6,
          quotedCredits: 150,
          operatorExempt: false,
        },
      });
      await reserveCustomGameHostCreditsInTransaction(tx, {
        gameId: recentSuspendedId,
        billing: {
          version: 1,
          hostUserId: hostUser.id,
          gameKind: "influence",
          playerCount: 6,
          quotedCredits: 150,
          operatorExempt: false,
        },
      });
    });
    // 327 - 300 = 27
    expect((await readHouseCreditWallet(db, hostUser.id)).totalCredits).toBe(27);

    const prevPlatform = process.env.HOUSE_RUNTIME_PLATFORM;
    process.env.HOUSE_RUNTIME_PLATFORM = "aws-lambda";
    try {
      const lambdaApp = createLambdaSqsEventRoutes(db, { apiRuntimeRole: "job-worker" });
      // Piggybacks on the single daily 09:05 UTC `house.watch-state-flush` maintenance window
      const lambdaRes = await lambdaApp.request("/api/internal/lambda-sqs-events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "house.watch-state-flush" }),
      });
      expect(lambdaRes.status).toBe(200);
      expect(await lambdaRes.json()).toMatchObject({
        ok: true,
        dbTouched: true,
        watchStateDbTouched: false,
        reclaimedSuspendedCredits: {
          skippedWithinGraceCount: 1,
          totalRefundedCredits: 150,
        },
      });
    } finally {
      if (prevPlatform === undefined) delete process.env.HOUSE_RUNTIME_PLATFORM;
      else process.env.HOUSE_RUNTIME_PLATFORM = prevPlatform;
    }
    // Expired 150 cr refunded -> 177; recent 150 cr still locked!
    expect((await readHouseCreditWallet(db, hostUser.id)).totalCredits).toBe(177);
  });

  test("Slice 1D: Owner Learning Review tiers, unlimited Game Master Pass reviews, credit-funded extras, and refunds", async () => {
    const now = new Date("2026-08-04T12:00:00.000Z");
    const freeFixture = await insertPlayedOwnerLearningAgent(db, {
      completedAt: "2026-08-04T01:00:00.000Z",
    });
    const passFixture = await insertPlayedOwnerLearningAgent(db, {
      completedAt: "2026-08-04T01:00:00.000Z",
    });

    await db.insert(schema.billingSubscriptions).values({
      stripeSubscriptionId: `sub_olr_${randomUUID()}`,
      userId: passFixture.ownerUserId,
      stripeCustomerId: `cus_olr_${randomUUID()}`,
      stripeMode: "test",
      stripeProductId: "prod_gm_pass",
      stripePriceId: "price_gm_pass",
      planId: "game_master_monthly",
      status: "active",
      currentPeriodStart: now.toISOString(),
      currentPeriodEnd: new Date(now.getTime() + 30 * 86_400_000).toISOString(),
    });

    const freeToken = await createSessionToken(freeFixture.ownerUserId);
    const passToken = await createSessionToken(passFixture.ownerUserId);
    const evidenceByGameId = new Map<string, string>([
      [freeFixture.gameId, freeFixture.gameEvidenceId],
      [passFixture.gameId, passFixture.gameEvidenceId],
    ]);
    const app = createOwnerLearningRoutes(db, {
      generationEnabled: true,
      now: () => now,
      projector: async (_db, selection) =>
        fakeOwnerLearningProjection(selection, evidenceByGameId),
    });

    // 1. Eligible inputs reflect Pass vs Free entitlements and pricing
    const freeEligibleRes = await app.request("/api/agent-learning/eligible-inputs", {
      headers: { Authorization: `Bearer ${freeToken}` },
    });
    expect(freeEligibleRes.status).toBe(200);
    const freeEligible = (await freeEligibleRes.json()) as {
      canSelectModelTier: boolean;
      reviewPricing: {
        hasGameMasterPass: boolean;
        rollingCooldownHours: number;
        houseCreditBalance: number;
        tiers: {
          balanced: { includedWithEarned: boolean; extraReviewCredits: number };
          high_craft: { includedWithEarned: boolean; creditCost: number };
          flagship: { includedWithEarned: boolean; creditCost: number };
        };
      };
    };
    expect(freeEligible.canSelectModelTier).toBe(false);
    expect(freeEligible.reviewPricing.hasGameMasterPass).toBe(false);
    expect(freeEligible.reviewPricing.rollingCooldownHours).toBe(24);
    expect(freeEligible.reviewPricing.tiers.high_craft).toEqual({
      includedWithEarned: false,
      creditCost: 35,
    });
    expect(freeEligible.reviewPricing.tiers.flagship).toEqual({
      includedWithEarned: false,
      creditCost: 75,
    });

    const passEligibleRes = await app.request("/api/agent-learning/eligible-inputs", {
      headers: { Authorization: `Bearer ${passToken}` },
    });
    expect(passEligibleRes.status).toBe(200);
    const passEligible = (await passEligibleRes.json()) as typeof freeEligible;
    expect(passEligible.canSelectModelTier).toBe(true);
    expect(passEligible.reviewPricing.hasGameMasterPass).toBe(true);
    expect(passEligible.reviewPricing.rollingCooldownHours).toBe(0);
    expect(passEligible.reviewPricing.tiers.high_craft.includedWithEarned).toBe(true);

    // 2. Free user requesting high_craft without explicit useHouseCredits -> 403
    const forbiddenRes = await app.request("/api/agent-learning/reviews", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        agentProfileId: freeFixture.agentProfileId,
        gameIds: [freeFixture.gameId],
        idempotencyKey: "free-hc-no-opt-in",
        modelTier: "high_craft",
      }),
    });
    expect(forbiddenRes.status).toBe(403);
    expect(await forbiddenRes.json()).toMatchObject({ code: "model_tier_forbidden" });

    // 3. Free user requesting high_craft with useHouseCredits: true and 0 cr -> 402
    const brokeRes = await app.request("/api/agent-learning/reviews", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        agentProfileId: freeFixture.agentProfileId,
        gameIds: [freeFixture.gameId],
        idempotencyKey: "free-hc-broke",
        modelTier: "high_craft",
        useHouseCredits: true,
      }),
    });
    expect(brokeRes.status).toBe(402);
    expect(await brokeRes.json()).toMatchObject({ code: "insufficient_credits" });

    // 4. Grant 100 purchased cr to Free user -> start high_craft (35 cr), then refund on terminal failure
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        ledgerId: `olr-free-grant-${randomUUID()}`,
        userId: freeFixture.ownerUserId,
        credits: 100,
        description: "Test review credit grant",
      });
    });

    const freeHcRes = await app.request("/api/agent-learning/reviews", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        agentProfileId: freeFixture.agentProfileId,
        gameIds: [freeFixture.gameId],
        idempotencyKey: "free-hc-funded",
        modelTier: "high_craft",
        useHouseCredits: true,
      }),
    });
    expect(freeHcRes.status).toBe(200);
    const freeHcBody = (await freeHcRes.json()) as { status: string; reviewId: string };
    expect(freeHcBody.status).toBe("started");
    expect((await readHouseCreditWallet(db, freeFixture.ownerUserId)).totalCredits).toBe(65);

    // Earned watermark was NOT consumed by the credit-funded review
    const [entitlementAfterCreditReview] = await db
      .select()
      .from(schema.agentLearningReviewEntitlements)
      .where(eq(schema.agentLearningReviewEntitlements.ownerUserId, freeFixture.ownerUserId));
    expect(entitlementAfterCreditReview?.consumedCompletionAt).toBeNull();

    // Terminal failure refunds 100% of the reserved 35 cr
    const refunded = await db.transaction(async (tx) =>
      refundOwnerLearningReviewCredits(tx, {
        reviewId: freeHcBody.reviewId,
        ownerUserId: freeFixture.ownerUserId,
        reason: "test_terminal_failure",
      }),
    );
    expect(refunded).toBe(true);
    expect((await readHouseCreditWallet(db, freeFixture.ownerUserId)).totalCredits).toBe(100);

    // Close the failed review via canonical diagnostic helper so Free user can start a Flagship review (75 cr) and settle it
    await failFixtureOwnerLearningReview(db, {
      reviewId: freeHcBody.reviewId,
      failureCode: "provider_error",
      retryable: false,
      now,
      reviewUpdates: {
        resolution: "failed",
        resolvedAt: now.toISOString(),
      },
    });

    const freeFlagshipRes = await app.request("/api/agent-learning/reviews", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${freeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        agentProfileId: freeFixture.agentProfileId,
        gameIds: [freeFixture.gameId],
        idempotencyKey: "free-flagship-funded",
        modelTier: "flagship",
        useHouseCredits: true,
      }),
    });
    expect(freeFlagshipRes.status).toBe(200);
    const freeFlagshipBody = (await freeFlagshipRes.json()) as { status: string; reviewId: string };
    expect(freeFlagshipBody.status).toBe("started");
    expect((await readHouseCreditWallet(db, freeFixture.ownerUserId)).totalCredits).toBe(25);

    const settled = await db.transaction(async (tx) =>
      settleOwnerLearningReviewCredits(tx, {
        reviewId: freeFlagshipBody.reviewId,
        ownerUserId: freeFixture.ownerUserId,
      }),
    );
    expect(settled).toBe(true);
    expect((await readHouseCreditWallet(db, freeFixture.ownerUserId)).totalCredits).toBe(25);

    // 5. Game Master Pass user gets High-Craft at 0 cr with unlimited reviews (0h rolling cooldown)
    const passHcRes = await app.request("/api/agent-learning/reviews", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${passToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        agentProfileId: passFixture.agentProfileId,
        gameIds: [passFixture.gameId],
        idempotencyKey: "pass-hc-earned",
        modelTier: "high_craft",
      }),
    });
    expect(passHcRes.status).toBe(200);
    const passHcBody = (await passHcRes.json()) as { status: string; reviewId: string };
    expect(passHcBody.status).toBe("started");

    const [passReviewRow] = await db
      .select()
      .from(schema.agentLearningReviews)
      .where(eq(schema.agentLearningReviews.id, passHcBody.reviewId));
    expect(passReviewRow?.selectedModel).toBe("openai:gpt-6.2-sol");

    // Close Pass review cleanly and verify Pass user can immediately start another Balanced/High-Craft review at 0 cr
    await failFixtureOwnerLearningReview(db, {
      reviewId: passHcBody.reviewId,
      failureCode: "provider_error",
      retryable: false,
      now,
      reviewUpdates: {
        resolution: "failed",
        resolvedAt: now.toISOString(),
      },
    });

    const secondGameId = randomUUID();
    const secondCompletedAt = "2026-08-04T02:00:00.000Z";
    await db.insert(schema.games).values({
      id: secondGameId,
      slug: `pass-game-2-${secondGameId.slice(0, 8)}`,
      gameKind: "influence",
      trackType: "free",
      status: "completed",
      minPlayers: 6,
      maxPlayers: 6,
      endedAt: secondCompletedAt,
      config: JSON.stringify({}),
    });
    await db.insert(schema.gamePlayers).values({
      id: randomUUID(),
      gameId: secondGameId,
      userId: passFixture.ownerUserId,
      agentProfileId: passFixture.agentProfileId,
      agentRevisionId: passFixture.revisionId,
      persona: JSON.stringify({ name: "Pass Agent", personality: "Observant" }),
      agentConfig: "{}",
    });
    await db.insert(schema.gameResults).values({
      id: randomUUID(),
      gameId: secondGameId,
      roundsPlayed: 4,
      tokenUsage: "{}",
      finishedAt: secondCompletedAt,
    });

    const passAfterRes = await app.request("/api/agent-learning/eligible-inputs", {
      headers: { Authorization: `Bearer ${passToken}` },
    });
    const passAfter = (await passAfterRes.json()) as {
      credit: { mode: string; balance: number; nextAvailableAt: string | null };
    };
    expect(passAfter.credit.mode).toBe("unlimited");
    expect(passAfter.credit.nextAvailableAt).toBeNull();

    // Pass user can immediately start another Balanced review at 0 cr (no cooldown, no credit charge)
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        ledgerId: `olr-pass-grant-${randomUUID()}`,
        userId: passFixture.ownerUserId,
        credits: 50,
        description: "Test extra review credits",
      });
    });
    const extraRes = await app.request("/api/agent-learning/reviews", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${passToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        agentProfileId: passFixture.agentProfileId,
        gameIds: [passFixture.gameId],
        idempotencyKey: "pass-extra-balanced",
        modelTier: "balanced",
      }),
    });
    expect(extraRes.status).toBe(200);
    expect((await extraRes.json()) as { status: string }).toMatchObject({ status: "started" });
    expect((await readHouseCreditWallet(db, passFixture.ownerUserId)).totalCredits).toBe(50);
  });

  test("Slice 1D: GET /api/admin/billing/margin reports MRR, revenue, paid-game gross margin, Frontier breakdown, and suspended holds", async () => {
    await seedRBAC(db);
    const adminUser = await seedUser("margin-admin");
    const regularUser = await seedUser("margin-regular");
    const [adminRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, "admin"));
    expect(adminRole).toBeDefined();
    await db.insert(schema.userRoles).values({
      userId: adminUser.id,
      roleId: adminRole!.id,
      grantedBy: adminUser.id,
    });

    const now = new Date();
    const expiredAt = new Date(now.getTime() - 26 * 3_600_000).toISOString();
    const recentAt = new Date(now.getTime() - 4 * 3_600_000).toISOString();

    const packCatalogId = `cat_pack_${randomUUID()}`;
    await db.insert(schema.billingCatalogItems).values({
      id: packCatalogId,
      catalogKey: "pack_1000",
      stripeMode: "test",
      kind: "credit_pack",
      name: "Game Night Pack",
      description: "1,000 credits",
      stripeProductId: `prod_pack_${randomUUID()}`,
      stripePriceId: `price_pack_${randomUUID()}`,
      unitAmountCents: 1000,
      currency: "usd",
      creditsGranted: 1000,
      rolloverCapMultiplier: 1,
      activeForCheckout: true,
      sortOrder: 1,
    });

    // Seed an active Game Master Pass subscription + completed checkout operation
    await db.insert(schema.billingSubscriptions).values({
      stripeSubscriptionId: `sub_margin_${randomUUID()}`,
      userId: regularUser.id,
      stripeCustomerId: `cus_margin_${randomUUID()}`,
      stripeMode: "test",
      stripeProductId: "prod_gm_pass",
      stripePriceId: "price_gm_pass",
      planId: "game_master_monthly",
      status: "active",
      currentPeriodStart: now.toISOString(),
      currentPeriodEnd: new Date(now.getTime() + 30 * 86_400_000).toISOString(),
    });
    await db.insert(schema.billingCheckoutOperations).values({
      id: `op_margin_${randomUUID()}`,
      userId: regularUser.id,
      stripeMode: "test",
      idempotencyKey: `idem_margin_${randomUUID()}`,
      catalogItemId: packCatalogId,
      kind: "credit_pack",
      expectedAmountCents: 1000,
      expectedCurrency: "usd",
      creditsGranted: 1000,
      requestParams: {
        catalogItemId: packCatalogId,
        catalogKey: "pack_1000",
        kind: "credit_pack",
        stripePriceId: "price_pack_1000",
        stripeCustomerId: "cus_margin",
        successUrl: "https://thehouse.game/billing",
        cancelUrl: "https://thehouse.game/billing",
        integrationIdentifier: STRIPE_INTEGRATION_IDENTIFIER,
        managedPaymentsEnabled: true,
      },
      stripeSessionId: `cs_margin_${randomUUID()}`,
      status: "completed",
      fulfilledAt: now.toISOString(),
    });

    // Grant credits and create:
    // - 1 completed custom Influence game (200 cr host settled + 75 cr frontier Opus settled with 37 cr rebate = 238 cr net)
    //   with $1.25 actual provider spend (1,250,000 microusd)
    // - 1 suspended game within 24h grace (150 cr open)
    // - 1 suspended game >24h grace (100 cr open)
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        ledgerId: `margin-grant-${randomUUID()}`,
        userId: regularUser.id,
        credits: 1000,
        description: "Margin test pack",
      });
    });

    const completedGameId = randomUUID();
    const suspendedRecentId = randomUUID();
    const suspendedExpiredId = randomUUID();

    await db.insert(schema.games).values([
      {
        id: completedGameId,
        slug: `margin-done-${completedGameId.slice(0, 8)}`,
        gameKind: "influence",
        trackType: "custom",
        status: "completed",
        minPlayers: 8,
        maxPlayers: 8,
        createdById: regularUser.id,
        config: JSON.stringify({}),
      },
      {
        id: suspendedRecentId,
        slug: `margin-susp-rec-${suspendedRecentId.slice(0, 8)}`,
        gameKind: "influence",
        trackType: "custom",
        status: "suspended",
        minPlayers: 6,
        maxPlayers: 6,
        createdById: regularUser.id,
        config: JSON.stringify({}),
      },
      {
        id: suspendedExpiredId,
        slug: `margin-susp-exp-${suspendedExpiredId.slice(0, 8)}`,
        gameKind: "werewolf",
        trackType: "custom",
        status: "suspended",
        minPlayers: 6,
        maxPlayers: 6,
        createdById: regularUser.id,
        config: JSON.stringify({}),
      },
    ]);

    await db.insert(schema.gameRunOwners).values([
      {
        id: randomUUID(),
        gameId: suspendedRecentId,
        ownerEpoch: `epoch-${suspendedRecentId}`,
        processId: "test-worker",
        status: "revoked",
        revokedAt: recentAt,
        expiresAt: recentAt,
      },
      {
        id: randomUUID(),
        gameId: suspendedExpiredId,
        ownerEpoch: `epoch-${suspendedExpiredId}`,
        processId: "test-worker",
        status: "revoked",
        revokedAt: expiredAt,
        expiresAt: expiredAt,
      },
    ]);

    await db.transaction(async (tx) => {
      await reserveHouseCredits(tx, {
        reservationId: `custom-host:${completedGameId}`,
        userId: regularUser.id,
        amount: 200,
        reason: "custom_game_host",
        description: "Host 8p Influence",
        metadata: { activeGameId: completedGameId, gameKind: "influence" },
      });
      await settleHouseCredits(tx, {
        reservationId: `custom-host:${completedGameId}`,
        userId: regularUser.id,
      });

      await reserveHouseCredits(tx, {
        reservationId: `frontier-seat:${completedGameId}:seat-1`,
        userId: regularUser.id,
        amount: 75,
        reason: "frontier_seat",
        description: "Frontier Opus seat",
        metadata: {
          activeGameId: completedGameId,
          gameKind: "influence",
          catalogId: "anthropic:claude-opus-5-5",
        },
      });
      await settleHouseCredits(tx, {
        reservationId: `frontier-seat:${completedGameId}:seat-1`,
        userId: regularUser.id,
        rebateCredits: 37,
        rebateDescription: "Round-1 early exit rebate",
      });

      await reserveHouseCredits(tx, {
        reservationId: `custom-host:${suspendedRecentId}`,
        userId: regularUser.id,
        amount: 150,
        reason: "custom_game_host",
        description: "Suspended recent",
        metadata: { activeGameId: suspendedRecentId, gameKind: "influence" },
      });
      await reserveHouseCredits(tx, {
        reservationId: `custom-host:${suspendedExpiredId}`,
        userId: regularUser.id,
        amount: 100,
        reason: "custom_game_host",
        description: "Suspended expired",
        metadata: { activeGameId: suspendedExpiredId, gameKind: "werewolf" },
      });
    });

    await db.insert(schema.gameProviderSpendEntries).values({
      id: randomUUID(),
      gameId: completedGameId,
      sourceKey: `turn-${randomUUID()}`,
      captureSource: "live_trace",
      costSource: "provider_actual",
      callStatus: "succeeded",
      provider: "anthropic",
      catalogId: "anthropic:claude-opus-5-5",
      modelName: "claude-opus-5-5",
      estimatedCostMicrousd: 1_200_000,
      actualCostMicrousd: 1_250_000,
    });

    const billingApp = createBillingRoutes(db);
    const regularToken = await createSessionToken(regularUser.id);
    const adminToken = await createSessionToken(adminUser.id);

    const forbiddenRes = await billingApp.request("/api/admin/billing/margin", {
      headers: { Authorization: `Bearer ${regularToken}` },
    });
    expect(forbiddenRes.status).toBe(403);

    const adminRes = await billingApp.request("/api/admin/billing/margin", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminRes.status).toBe(200);
    const telemetry = (await adminRes.json()) as {
      subscriptions: { activeCount: number; estimatedMrrCents: number };
      checkouts: {
        fulfilledCount: number;
        grossRevenueCents: number;
        creditPackRevenueCents: number;
      };
      credits: {
        reservedCredits: number;
        settledNetCredits: number;
        earlyExitRebatedCredits: number;
      };
      paidGamesMargin: {
        paidGameCount: number;
        settledNetCredits: number;
        retailUsd: number;
        providerCostUsd: number;
        grossMarginUsd: number;
        byGameKind: Array<{ gameKind: string; gameCount: number; settledNetCredits: number }>;
      };
      frontierModels: Array<{
        catalogId: string;
        settledCount: number;
        earlyExitCount: number;
        settledNetCredits: number;
      }>;
      suspendedHolds: Array<{
        gameId: string;
        lockedCredits: number;
        eligibleForAutoRefund: boolean;
      }>;
    };

    expect(telemetry.subscriptions.activeCount).toBe(1);
    expect(telemetry.subscriptions.estimatedMrrCents).toBe(1900);
    expect(telemetry.checkouts.fulfilledCount).toBe(1);
    expect(telemetry.checkouts.grossRevenueCents).toBe(1000);
    expect(telemetry.checkouts.creditPackRevenueCents).toBe(1000);

    expect(telemetry.credits.reservedCredits).toBe(250);
    expect(telemetry.credits.settledNetCredits).toBe(238);
    expect(telemetry.credits.earlyExitRebatedCredits).toBe(37);

    expect(telemetry.paidGamesMargin.paidGameCount).toBe(1);
    expect(telemetry.paidGamesMargin.settledNetCredits).toBe(238);
    expect(telemetry.paidGamesMargin.retailUsd).toBeCloseTo(2.38, 4);
    expect(telemetry.paidGamesMargin.providerCostUsd).toBeCloseTo(1.25, 4);
    expect(telemetry.paidGamesMargin.grossMarginUsd).toBeCloseTo(1.13, 4);
    expect(telemetry.paidGamesMargin.byGameKind).toEqual([
      expect.objectContaining({ gameKind: "influence", gameCount: 1, settledNetCredits: 238 }),
    ]);

    expect(telemetry.frontierModels).toEqual([
      expect.objectContaining({
        catalogId: "anthropic:claude-opus-5-5",
        settledCount: 1,
        earlyExitCount: 1,
        settledNetCredits: 38,
      }),
    ]);

    expect(telemetry.suspendedHolds).toHaveLength(2);
    const expiredHold = telemetry.suspendedHolds.find((h) => h.gameId === suspendedExpiredId);
    const recentHold = telemetry.suspendedHolds.find((h) => h.gameId === suspendedRecentId);
    expect(expiredHold).toMatchObject({ lockedCredits: 100, eligibleForAutoRefund: true });
    expect(recentHold).toMatchObject({ lockedCredits: 150, eligibleForAutoRefund: false });
  });

  test("unifies Stripe/House Credits and Studio metering on a single credit_accounts wallet and append-only credit_ledger_entries ledger", async () => {
    const player = await seedUser("unified-player");
    const admin = await seedUser("unified-admin");
    const sessionId = randomUUID();

    // 1. Grant 1,900 monthly Pass cr + 500 purchased pack cr into the single credit_accounts row
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "unified-sub-1",
        userId: player.id,
        monthlyGrant: 1900,
        rolloverCapMultiplier: 2,
        description: "Game Master Pass monthly credits",
      });
      await grantPurchasedCredits(tx, {
        ledgerId: "unified-pack-1",
        userId: player.id,
        credits: 500,
        description: "Starter Credit Pack",
      });
    });

    const [acctAfterGrant] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, player.id));
    expect(acctAfterGrant).toMatchObject({
      tier: "pro_viewer",
      billingMode: "credit_enforced",
      grantMillicredits: 1_900_000,
      purchasedMillicredits: 500_000,
      heldMillicredits: 0,
      monthlyAllowanceMillicredits: 3_800_000,
    });

    // 2. Studio places a 2,200 cr (2,200,000 mCr) hold on the EXACT same credit_accounts row
    const studioHold = await reserveCreditHold(db, {
      idempotencyKey: `studio-hold-${sessionId}`,
      userId: player.id,
      studioSessionId: sessionId,
      operationKind: "visual_scene",
      targetId: "scene-unified-1",
      holdMillicredits: 2_200_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });
    expect(studioHold.created).toBe(true);

    // Wallet immediately reflects heldCredits = 2,200 and available totalCredits = 200
    const walletDuringHold = await readHouseCreditWallet(db, player.id);
    expect(walletDuringHold.heldCredits).toBe(2200);
    expect(walletDuringHold.totalCredits).toBe(200);

    // Attempting to spend 250 cr on a custom game MUST fail closed (preventing double-spend across Studio & gameplay)
    await expect(
      db.transaction((tx) =>
        reserveHouseCredits(tx, {
          reservationId: "double-spend-attempt",
          userId: player.id,
          amount: 250,
          reason: "custom_game_host",
        }),
      ),
    ).rejects.toThrow(HouseCreditsError);

    // 3. Settling the Studio hold for $0.10 provider COGS (= 20 cr = 20,000 mCr) burns grant_millicredits first & releases hold
    const settled = await settleCreditHold(db, {
      holdId: studioHold.hold.id,
      providerCostMicrousd: 100_000,
      pricingSource: "visual_scene_test",
    });
    expect(settled.ledgerEntry.entryType).toBe("debit");
    expect(settled.ledgerEntry.billedMillicredits).toBe(20_000);
    expect(settled.account.grantMillicredits).toBe(1_880_000);
    expect(settled.account.purchasedMillicredits).toBe(500_000);
    expect(settled.account.heldMillicredits).toBe(0);

    // Unified wallet & ledger shows BOTH Stripe/House entries AND the Studio visual_scene debit
    const walletAfterStudio = await readHouseCreditWallet(db, player.id);
    expect(walletAfterStudio.monthlyBalance).toBe(1880);
    expect(walletAfterStudio.purchasedGrant).toBe(500);
    expect(walletAfterStudio.totalCredits).toBe(2380);
    expect(walletAfterStudio.heldCredits).toBe(0);
    expect(walletAfterStudio.recentEntries.some((e) => e.operationKind === "visual_scene")).toBe(true);
    expect(walletAfterStudio.recentEntries.some((e) => e.operationKind === "credit_pack")).toBe(true);
    expect(walletAfterStudio.recentEntries.some((e) => e.operationKind === "subscription_grant")).toBe(true);

    // 4. Append-only trigger protects House Credits rows in credit_ledger_entries too
    const [packRow] = await db
      .select()
      .from(schema.creditLedgerEntries)
      .where(eq(schema.creditLedgerEntries.idempotencyKey, "unified-pack-1"));
    expect(packRow).toBeDefined();
    let mutationError: unknown;
    try {
      await db
        .update(schema.creditLedgerEntries)
        .set({ billedMillicredits: 999_999 })
        .where(eq(schema.creditLedgerEntries.id, packRow!.id));
    } catch (err) {
      mutationError = err;
    }
    expect(mutationError).toBeDefined();
    expect(
      `${String(mutationError)} ${String((mutationError as { cause?: unknown }).cause ?? "")}`,
    ).toContain("credit_ledger_entries is append-only");

    // 5. Producer/Admin stays admin_metered (sees full credit equivalents, spends freely) even after House Credits operations
    await ensureCreditAccount(db, admin.id, { isProducer: true });
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        ledgerId: "admin-test-pack",
        userId: admin.id,
        credits: 500,
        description: "Admin test pack",
      });
    });
    const adminHold = await reserveCreditHold(db, {
      idempotencyKey: `admin-hold-${sessionId}`,
      userId: admin.id,
      studioSessionId: sessionId,
      operationKind: "audio_track",
      targetId: "track-admin-1",
      holdMillicredits: 1_500_000,
      isProducer: true,
    });
    const adminSettled = await settleCreditHold(db, {
      holdId: adminHold.hold.id,
      providerCostMicrousd: 250_000, // $0.25 COGS = 50 cr equiv
      pricingSource: "audio_track_test",
    });
    expect(adminSettled.account.billingMode).toBe("admin_metered");
    expect(adminSettled.account.tier).toBe("producer");
    expect(adminSettled.account.purchasedMillicredits).toBe(500_000); // untouched!
    expect(adminSettled.ledgerEntry.entryType).toBe("admin_telemetry");
    expect(adminSettled.ledgerEntry.billedMillicredits).toBe(50_000); // full 50 cr cost still visible!
  });

  test("G-LED-001: monthly refunds and rebates never launder into purchased credits, open reservations count toward 2x rollover cap, and purchased refunds always return 100%", async () => {
    const expiredUser = await seedUser("f001-expired");
    const cappedUser = await seedUser("f001-capped");

    // Case A: Split reservation (80 cr monthly + 40 cr purchased); subscription expires before cancellation.
    // Purchased 40 cr MUST return 100%; expired monthly 80 cr MUST NOT revive or convert to purchased.
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "f001-exp-grant",
        userId: expiredUser.id,
        monthlyGrant: 80,
        rolloverCapMultiplier: 2,
        description: "Monthly pass",
      });
      await grantPurchasedCredits(tx, {
        ledgerId: "f001-exp-pack",
        userId: expiredUser.id,
        credits: 40,
        description: "Purchased pack",
      });
      await reserveHouseCredits(tx, {
        reservationId: "f001-exp-res",
        userId: expiredUser.id,
        amount: 120,
        reason: "frontier_seat",
      });
      await expireMonthlyAllowanceOnCancellation(tx, {
        ledgerId: "f001-exp-cancel",
        userId: expiredUser.id,
        description: "Sub canceled",
      });
    });

    const beforeRefund = await readHouseCreditWallet(db, expiredUser.id);
    expect(beforeRefund.monthlyBalance).toBe(0);
    expect(beforeRefund.purchasedGrant).toBe(0);

    await db.transaction(async (tx) => {
      await refundHouseCredits(tx, {
        reservationId: "f001-exp-res",
        userId: expiredUser.id,
        description: "Full refund after sub expiry",
      });
    });

    const afterRefund = await readHouseCreditWallet(db, expiredUser.id);
    expect(afterRefund.monthlyBalance).toBe(0);
    expect(afterRefund.purchasedGrant).toBe(40);
    expect(afterRefund.totalCredits).toBe(40);

    // Case B: Parked monthly reservation counts against the 2x rollover cap (3,800 cr) on renewal,
    // so parking monthly credits in waiting lobbies cannot bypass the cap or launder into purchased.
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "f001-cap-grant-1",
        userId: cappedUser.id,
        monthlyGrant: 1900,
        rolloverCapMultiplier: 2,
        description: "Month 1",
      });
      await reserveHouseCredits(tx, {
        reservationId: "f001-cap-res",
        userId: cappedUser.id,
        amount: 100,
        reason: "frontier_seat",
      });
      // Renew twice: active (1,800) + reserved (100) = 1,900 -> Month 2 grants 1,900 (active=3,700, total w/ reserved=3,800)
      // Month 3 sees active (3,700) + reserved (100) = 3,800 cap -> grants 0!
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "f001-cap-grant-2",
        userId: cappedUser.id,
        monthlyGrant: 1900,
        rolloverCapMultiplier: 2,
        description: "Month 2",
      });
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "f001-cap-grant-3",
        userId: cappedUser.id,
        monthlyGrant: 1900,
        rolloverCapMultiplier: 2,
        description: "Month 3",
      });
    });
    expect((await readHouseCreditWallet(db, cappedUser.id)).monthlyBalance).toBe(3700);

    await db.transaction(async (tx) => {
      await settleHouseCredits(tx, {
        reservationId: "f001-cap-res",
        userId: cappedUser.id,
        rebateCredits: 50,
        rebateDescription: "Round-1 early exit rebate",
      });
    });
    const afterRebate = await readHouseCreditWallet(db, cappedUser.id);
    expect(afterRebate.monthlyBalance).toBe(3750);
    expect(afterRebate.purchasedGrant).toBe(0);
    expect(afterRebate.totalCredits).toBe(3750);
  });

  test("F-002: subscription expiration preserves grant funds backing active Studio holds and sweeps leftovers when holds close", async () => {
    const settleUser = await seedUser("f002-settle");
    const releaseUser = await seedUser("f002-release");
    const sessionId = randomUUID();

    // Case A: 100 cr grant + 20 cr purchased + 80 cr Studio hold -> expire -> 60 cr grant preserved -> capture 70 cr
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "f002-s-grant",
        userId: settleUser.id,
        monthlyGrant: 100,
        rolloverCapMultiplier: 2,
        description: "Monthly pass",
      });
      await grantPurchasedCredits(tx, {
        ledgerId: "f002-s-pack",
        userId: settleUser.id,
        credits: 20,
        description: "Purchased pack",
      });
    });

    const holdA = await reserveCreditHold(db, {
      idempotencyKey: `f002-hold-a-${sessionId}`,
      userId: settleUser.id,
      studioSessionId: sessionId,
      operationKind: "visual_scene",
      targetId: "scene-f002-a",
      holdMillicredits: 80_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });

    await db.transaction(async (tx) => {
      await expireMonthlyAllowanceOnCancellation(tx, {
        ledgerId: "f002-s-expire",
        userId: settleUser.id,
        description: "Sub canceled during hold",
      });
    });

    const [acctDuringHold] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, settleUser.id));
    expect(acctDuringHold?.grantMillicredits).toBe(60_000);
    expect(acctDuringHold?.purchasedMillicredits).toBe(20_000);
    expect(acctDuringHold?.heldMillicredits).toBe(80_000);
    expect(acctDuringHold?.protectedExpiredGrantMillicredits).toBe(60_000);

    // Settle for $0.35 COGS = 70 cr = 70,000 mCr (takes all 60 cr grant + 10 cr purchased)
    const settledA = await settleCreditHold(db, {
      holdId: holdA.hold.id,
      providerCostMicrousd: 350_000,
      pricingSource: "f002_test",
    });
    expect(settledA.ledgerEntry.billedMillicredits).toBe(70_000);
    expect(settledA.account.grantMillicredits).toBe(0);
    expect(settledA.account.purchasedMillicredits).toBe(10_000);
    expect(settledA.account.heldMillicredits).toBe(0);
    expect(settledA.account.protectedExpiredGrantMillicredits).toBe(0);

    // Case B: Release hold after expiration -> protected 60 cr grant immediately expires
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "f002-r-grant",
        userId: releaseUser.id,
        monthlyGrant: 100,
        rolloverCapMultiplier: 2,
        description: "Monthly pass",
      });
      await grantPurchasedCredits(tx, {
        ledgerId: "f002-r-pack",
        userId: releaseUser.id,
        credits: 20,
        description: "Purchased pack",
      });
    });
    const holdB = await reserveCreditHold(db, {
      idempotencyKey: `f002-hold-b-${sessionId}`,
      userId: releaseUser.id,
      studioSessionId: sessionId,
      operationKind: "audio_track",
      targetId: "track-f002-b",
      holdMillicredits: 80_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });
    await db.transaction(async (tx) => {
      await expireMonthlyAllowanceOnCancellation(tx, {
        ledgerId: "f002-r-expire",
        userId: releaseUser.id,
        description: "Sub canceled during hold",
      });
    });
    const { releaseCreditHold } = await import("../services/credit-metering.js");
    const releasedB = await releaseCreditHold(db, {
      holdId: holdB.hold.id,
    });
    expect(releasedB).not.toBeNull();
    expect(releasedB!.account.grantMillicredits).toBe(0);
    expect(releasedB!.account.purchasedMillicredits).toBe(20_000);
    expect(releasedB!.account.heldMillicredits).toBe(0);
    expect(releasedB!.account.protectedExpiredGrantMillicredits).toBe(0);

    // Case C (F-002 reopened): Two 50-credit holds with 100 protected credits; uncapped 80-credit settlement
    // on Hold 1 collects at most 50 cr (preserving full COGS) and leaves 50 cr intact for Hold 2.
    const twoHoldUser = await seedUser("f002-two-holds");
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "f002-two-grant",
        userId: twoHoldUser.id,
        monthlyGrant: 100,
        rolloverCapMultiplier: 2,
        description: "Monthly pass",
      });
    });
    const hold1 = await reserveCreditHold(db, {
      idempotencyKey: `f002-two-1-${sessionId}`,
      userId: twoHoldUser.id,
      studioSessionId: sessionId,
      operationKind: "audio_track",
      targetId: "track-two-1",
      holdMillicredits: 50_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });
    const hold2 = await reserveCreditHold(db, {
      idempotencyKey: `f002-two-2-${sessionId}`,
      userId: twoHoldUser.id,
      studioSessionId: sessionId,
      operationKind: "audio_track",
      targetId: "track-two-2",
      holdMillicredits: 50_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });
    await db.transaction(async (tx) => {
      await expireMonthlyAllowanceOnCancellation(tx, {
        ledgerId: "f002-two-expire",
        userId: twoHoldUser.id,
        description: "Sub canceled during two holds",
      });
    });
    const overrunSettled = await settleCreditHold(db, {
      holdId: hold1.hold.id,
      providerCostMicrousd: 400_000, // 80 cr uncapped overrun!
      pricingSource: "f002_overrun_test",
    });
    expect(overrunSettled.ledgerEntry.providerCostMicrousd).toBe(400_000);
    expect(overrunSettled.ledgerEntry.billedMillicredits).toBe(50_000); // capped so Hold 2 stays 100% funded!
    expect(overrunSettled.account.grantMillicredits).toBe(50_000);
    expect(overrunSettled.account.heldMillicredits).toBe(50_000);
    expect(overrunSettled.account.protectedExpiredGrantMillicredits).toBe(50_000);
    const hold2Settled = await settleCreditHold(db, {
      holdId: hold2.hold.id,
      providerCostMicrousd: 250_000, // 50 cr
      pricingSource: "f002_hold2_test",
    });
    expect(hold2Settled.ledgerEntry.billedMillicredits).toBe(50_000);
    expect(hold2Settled.account.grantMillicredits).toBe(0);
    expect(hold2Settled.account.protectedExpiredGrantMillicredits).toBe(0);

    // Case D (F-019): Cancel with 60 cr protected expired grant + 20 cr purchased + 80 cr hold ->
    // resubscribe for +100 cr under 200 cap -> release hold -> 60 expired credits sweep, leaving ONLY 100 grant + 20 purchased!
    const resubUser = await seedUser("f019-resub");
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "f019-grant-1",
        userId: resubUser.id,
        monthlyGrant: 100,
        rolloverCapMultiplier: 2,
        description: "Initial pass",
      });
      await grantPurchasedCredits(tx, {
        ledgerId: "f019-pack",
        userId: resubUser.id,
        credits: 20,
        description: "Purchased pack",
      });
    });
    const resubHold = await reserveCreditHold(db, {
      idempotencyKey: `f019-hold-${sessionId}`,
      userId: resubUser.id,
      studioSessionId: sessionId,
      operationKind: "visual_scene",
      targetId: "scene-f019",
      holdMillicredits: 80_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });
    await db.transaction(async (tx) => {
      await expireMonthlyAllowanceOnCancellation(tx, {
        ledgerId: "f019-expire",
        userId: resubUser.id,
        description: "Canceled while hold active",
      });
      // Resubscribe before hold closes!
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "f019-grant-2",
        userId: resubUser.id,
        monthlyGrant: 100,
        rolloverCapMultiplier: 2,
        description: "Resubscribed pass",
      });
    });
    const walletAfterResub = await readHouseCreditWallet(db, resubUser.id);
    expect(walletAfterResub.monthlyBalance).toBe(100); // protected expired 60 cr NEVER counted as spendable monthly!
    expect(walletAfterResub.totalCredits).toBe(100); // 160 grant + 20 purchased - 80 held = 100

    // Open & settle a NEW post-cancel hold (50 cr) before releasing the pre-cancel hold:
    // the post-cancel hold MUST spend from the new 100 cr active grant, NEVER the 60 cr expired grant!
    const postResubHold = await reserveCreditHold(db, {
      idempotencyKey: `f019-post-resub-hold-${sessionId}`,
      userId: resubUser.id,
      studioSessionId: sessionId,
      operationKind: "visual_scene",
      targetId: "scene-f019-post",
      holdMillicredits: 50_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });
    const settledPostResub = await settleCreditHold(db, {
      holdId: postResubHold.hold.id,
      providerCostMicrousd: 250_000, // 50 cr
      pricingSource: "f019_post_resub_test",
    });
    expect(settledPostResub.account.protectedExpiredGrantMillicredits).toBe(60_000); // untouched!
    expect(settledPostResub.account.grantMillicredits).toBe(110_000); // 60 protected + 50 remaining active

    const releasedResub = await releaseCreditHold(db, { holdId: resubHold.hold.id });
    expect(releasedResub!.account.grantMillicredits).toBe(50_000); // 60 cr expired swept, leaving ONLY 50 active grant!
    expect(releasedResub!.account.protectedExpiredGrantMillicredits).toBe(0);
    expect(releasedResub!.account.purchasedMillicredits).toBe(20_000);

    // Case E (F-023): Multi-worker clock skew — two 50-credit holds backed by 100 grant credits,
    // where Hold 2 has a skewed future createdAt (+60s ahead of local worker clock). Cancellation
    // anchors protectedExpiredGrantCutoffAt >= MAX(active hold createdAt) so releasing Hold 1
    // preserves Hold 2's 50 protected credits instead of sweeping them.
    const skewUser = await seedUser("f023-clock-skew");
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "f023-skew-grant",
        userId: skewUser.id,
        monthlyGrant: 100,
        rolloverCapMultiplier: 2,
        description: "Monthly pass for clock skew test",
      });
    });
    const skewHold1 = await reserveCreditHold(db, {
      idempotencyKey: `f023-skew-1-${sessionId}`,
      userId: skewUser.id,
      studioSessionId: sessionId,
      operationKind: "audio_track",
      targetId: "track-skew-1",
      holdMillicredits: 50_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });
    const skewHold2 = await reserveCreditHold(db, {
      idempotencyKey: `f023-skew-2-${sessionId}`,
      userId: skewUser.id,
      studioSessionId: sessionId,
      operationKind: "audio_track",
      targetId: "track-skew-2",
      holdMillicredits: 50_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });
    // Simulate another worker with a +60s skewed clock having timestamped Hold 2 in the future
    const skewedFuture = new Date(Date.now() + 60_000);
    await db
      .update(schema.creditHolds)
      .set({ createdAt: skewedFuture })
      .where(eq(schema.creditHolds.id, skewHold2.hold.id));

    await db.transaction(async (tx) => {
      await expireMonthlyAllowanceOnCancellation(tx, {
        ledgerId: "f023-skew-expire",
        userId: skewUser.id,
        description: "Sub canceled on worker with lagging clock",
      });
    });

    const [skewAcctAfterCancel] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, skewUser.id));
    expect(skewAcctAfterCancel?.protectedExpiredGrantCutoffAt).not.toBeNull();
    expect(
      skewAcctAfterCancel!.protectedExpiredGrantCutoffAt!.getTime(),
    ).toBeGreaterThanOrEqual(skewedFuture.getTime());

    // Releasing Hold 1 must keep Hold 2's 50 cr protected (never sweep Hold 2's backing)
    const releasedSkew1 = await releaseCreditHold(db, { holdId: skewHold1.hold.id });
    expect(releasedSkew1!.account.grantMillicredits).toBe(50_000);
    expect(releasedSkew1!.account.protectedExpiredGrantMillicredits).toBe(50_000);
    expect(releasedSkew1!.account.heldMillicredits).toBe(50_000);

    // Resubscribing and opening a new post-cancel hold must get createdAt > cutoff and NOT eat Hold 2's protection
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "f023-skew-resub",
        userId: skewUser.id,
        monthlyGrant: 100,
        rolloverCapMultiplier: 2,
        description: "Resubscribed while skewed hold open",
      });
    });
    const postCancelSkewHold = await reserveCreditHold(db, {
      idempotencyKey: `f023-skew-post-${sessionId}`,
      userId: skewUser.id,
      studioSessionId: sessionId,
      operationKind: "audio_track",
      targetId: "track-skew-post",
      holdMillicredits: 30_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });
    expect(postCancelSkewHold.hold.createdAt.getTime()).toBeGreaterThan(
      skewAcctAfterCancel!.protectedExpiredGrantCutoffAt!.getTime(),
    );
    const settledPostSkew = await settleCreditHold(db, {
      holdId: postCancelSkewHold.hold.id,
      providerCostMicrousd: 150_000, // 30 cr
      pricingSource: "f023_post_skew",
    });
    expect(settledPostSkew.account.protectedExpiredGrantMillicredits).toBe(50_000);
    expect(settledPostSkew.account.grantMillicredits).toBe(120_000); // 50 protected + 70 remaining new active

    // Settling Hold 2 consumes its 50 cr protected expired grant cleanly
    const settledSkew2 = await settleCreditHold(db, {
      holdId: skewHold2.hold.id,
      providerCostMicrousd: 250_000, // 50 cr
      pricingSource: "f023_hold2_skew",
    });
    expect(settledSkew2.ledgerEntry.billedMillicredits).toBe(50_000);
    expect(settledSkew2.account.protectedExpiredGrantMillicredits).toBe(0);
    expect(settledSkew2.account.grantMillicredits).toBe(70_000);
  });

  test("F-003/F-004/F-005: serializes concurrent subscription checkouts, guards delayed/proration/duplicate-period invoices, and prevents stale webhook overwrite", async () => {
    // F-003: Two concurrent subscription checkout requests with distinct idempotency keys produce only ONE Stripe session
    const raceUser = await seedUser("f003-race");
    const [resA, resB] = await Promise.all([
      app.request("/api/billing/checkout/subscription", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${raceUser.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ idempotencyKey: "race-sub-key-1" }),
      }),
      app.request("/api/billing/checkout/subscription", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${raceUser.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ idempotencyKey: "race-sub-key-2" }),
      }),
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const bodyA = (await resA.json()) as { sessionId: string };
    const bodyB = (await resB.json()) as { sessionId: string };
    expect(bodyA.sessionId).toBe(bodyB.sessionId);

    // F-003 (reopened): Retrying a previously failed key A while session B is open reuses B (never creates 2nd session)
    const retryUser = await seedUser("f003-failed-retry");
    const failedOpId = randomUUID();
    const [subCatalog] = await db
      .select()
      .from(schema.billingCatalogItems)
      .where(
        and(
          eq(schema.billingCatalogItems.stripeMode, "test"),
          eq(schema.billingCatalogItems.catalogKey, "game_master_monthly"),
        ),
      );
    await db.insert(schema.billingCustomers).values({
      userId: retryUser.id,
      stripeMode: "test",
      stripeCustomerId: "cus_f003_retry",
    });
    await db.insert(schema.billingCheckoutOperations).values({
      id: failedOpId,
      userId: retryUser.id,
      stripeMode: "test",
      idempotencyKey: "failed-key-a",
      catalogItemId: subCatalog!.id,
      kind: "subscription",
      expectedAmountCents: subCatalog!.unitAmountCents,
      expectedCurrency: subCatalog!.currency,
      creditsGranted: subCatalog!.creditsGranted,
      requestParams: {
        catalogItemId: subCatalog!.id,
        catalogKey: subCatalog!.catalogKey,
        kind: "subscription",
        stripePriceId: subCatalog!.stripePriceId,
        stripeCustomerId: "cus_f003_retry",
        successUrl: `http://localhost:3001/billing?checkout=success&operation=${failedOpId}`,
        cancelUrl: "http://localhost:3001/billing?checkout=canceled",
        integrationIdentifier: "hosted_web_0001",
        managedPaymentsEnabled: true,
      },
      status: "failed",
    });
    // F-003: Retrying a terminal (`failed`) subscription key is rejected cleanly with 409
    // BEFORE redirect reuse or reset (even if aged > 24h) and never creates a 2nd session.
    const agedTime = new Date(Date.now() - 26 * 3_600_000).toISOString();
    await db
      .update(schema.billingCheckoutOperations)
      .set({ createdAt: agedTime, updatedAt: agedTime })
      .where(eq(schema.billingCheckoutOperations.id, failedOpId));

    const openBRes = await app.request("/api/billing/checkout/subscription", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${retryUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ idempotencyKey: "open-key-b" }),
    });
    expect(openBRes.status).toBe(200);
    const openB = (await openBRes.json()) as { sessionId: string; operationId: string };

    const callsBeforeFailedRetry = mock.createdCheckoutCalls.length;
    const retriedARes = await app.request("/api/billing/checkout/subscription", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${retryUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ idempotencyKey: "failed-key-a" }),
    });
    expect(retriedARes.status).toBe(409);
    const retriedABody = (await retriedARes.json()) as { code: string };
    expect(retriedABody.code).toBe("checkout_operation_terminal");
    expect(mock.createdCheckoutCalls.length).toBe(callsBeforeFailedRetry);
    const [failedARow] = await db
      .select()
      .from(schema.billingCheckoutOperations)
      .where(eq(schema.billingCheckoutOperations.id, failedOpId));
    expect(failedARow?.status).toBe("failed");
    expect(openB.sessionId).toBeTruthy();

    // F-003 (post-dispatch CAS guard): If a concurrent actor expires a pending operation while
    // Stripe session creation is in flight, post-dispatch update MUST NOT overwrite `expired`
    // or return a second payable URL.
    const casUser = await seedUser("f003-post-dispatch-cas");
    const casClient = createMockStripeClient();
    const origCreateSession = casClient.client.createCheckoutSession;
    const guardedClient = {
      ...casClient.client,
      createCheckoutSession: async (
        params: Stripe.Checkout.SessionCreateParams,
        options?: Stripe.RequestOptions,
      ) => {
        const opId = params.client_reference_id!;
        await db
          .update(schema.billingCheckoutOperations)
          .set({ status: "expired", updatedAt: new Date().toISOString() })
          .where(eq(schema.billingCheckoutOperations.id, opId));
        return origCreateSession(params, options);
      },
    };
    const { createBillingCheckout } = await import("../services/stripe-billing.js");
    await expect(
      createBillingCheckout(db, guardedClient, {
        userId: casUser.id,
        catalogKey: "game_master_monthly",
        expectedKind: "subscription",
        idempotencyKey: "cas-raced-sub-key",
        successUrl: "http://localhost:3001/billing?checkout=success",
        cancelUrl: "http://localhost:3001/billing?checkout=canceled",
        mode: "test",
      }),
    ).rejects.toThrow("expired or failed");
    const [casRow] = await db
      .select()
      .from(schema.billingCheckoutOperations)
      .where(
        and(
          eq(schema.billingCheckoutOperations.userId, casUser.id),
          eq(schema.billingCheckoutOperations.idempotencyKey, "cas-raced-sub-key"),
        ),
      );
    expect(casRow?.status).toBe("expired");
    expect(casRow?.stripeSessionId).toBeNull();

    // F-021: Same-key retry on a stale (>24h since last dispatch) `pending` subscription op
    // marks it `expired` and immediately returns 409 checkout_operation_terminal (never resets it).
    const staleUser = await seedUser("f021-stale-same-key");
    const staleOpId = randomUUID();
    const staleTime = new Date(Date.now() - 25 * 3_600_000).toISOString();
    await db.insert(schema.billingCustomers).values({
      userId: staleUser.id,
      stripeMode: "test",
      stripeCustomerId: "cus_f021_stale",
    });
    await db.insert(schema.billingCheckoutOperations).values({
      id: staleOpId,
      userId: staleUser.id,
      stripeMode: "test",
      idempotencyKey: "stale-pending-key",
      catalogItemId: subCatalog!.id,
      kind: "subscription",
      expectedAmountCents: subCatalog!.unitAmountCents,
      expectedCurrency: subCatalog!.currency,
      creditsGranted: subCatalog!.creditsGranted,
      requestParams: {
        catalogItemId: subCatalog!.id,
        catalogKey: subCatalog!.catalogKey,
        kind: "subscription",
        stripePriceId: subCatalog!.stripePriceId,
        stripeCustomerId: "cus_f021_stale",
        successUrl: `http://localhost:3001/billing?checkout=success&operation=${staleOpId}`,
        cancelUrl: "http://localhost:3001/billing?checkout=canceled",
        integrationIdentifier: "hosted_web_0001",
        managedPaymentsEnabled: true,
      },
      status: "pending",
      createdAt: staleTime,
      updatedAt: staleTime,
    });
    const callsBeforeStaleRetry = mock.createdCheckoutCalls.length;
    const staleRetryRes = await app.request("/api/billing/checkout/subscription", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${staleUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ idempotencyKey: "stale-pending-key" }),
    });
    expect(staleRetryRes.status).toBe(409);
    const staleRetryBody = (await staleRetryRes.json()) as { code: string };
    expect(staleRetryBody.code).toBe("checkout_operation_terminal");
    expect(mock.createdCheckoutCalls.length).toBe(callsBeforeStaleRetry);
    const [staleAfterRow] = await db
      .select()
      .from(schema.billingCheckoutOperations)
      .where(eq(schema.billingCheckoutOperations.id, staleOpId));
    expect(staleAfterRow?.status).toBe("expired");

    // F-024: Retrying a failed/expired credit-pack checkout with an already-issued stripeSessionId
    // returns 409 and preserves the original stripeSessionId so a delayed paid webhook still fulfills!
    const packImmutUser = await seedUser("f024-pack-immutable");
    const packRes = await app.request("/api/billing/checkout/credit-pack", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${packImmutUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        catalogKey: "credit_pack_500",
        idempotencyKey: "f024-pack-key",
      }),
    });
    expect(packRes.status).toBe(200);
    const packCreated = (await packRes.json()) as {
      operationId: string;
      sessionId: string;
    };
    await db
      .update(schema.billingCheckoutOperations)
      .set({ status: "expired", updatedAt: agedTime })
      .where(eq(schema.billingCheckoutOperations.id, packCreated.operationId));

    const callsBeforePackRetry = mock.createdCheckoutCalls.length;
    const packRetryRes = await app.request("/api/billing/checkout/credit-pack", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${packImmutUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        catalogKey: "credit_pack_500",
        idempotencyKey: "f024-pack-key",
      }),
    });
    expect(packRetryRes.status).toBe(409);
    expect(mock.createdCheckoutCalls.length).toBe(callsBeforePackRetry);
    const [packRowAfterRetry] = await db
      .select()
      .from(schema.billingCheckoutOperations)
      .where(eq(schema.billingCheckoutOperations.id, packCreated.operationId));
    expect(packRowAfterRetry?.stripeSessionId).toBe(packCreated.sessionId);

    // Delayed paid webhook carrying the original session ID still fulfills the 500 purchased credits!
    const origPackSession = mock.sessionsById.get(packCreated.sessionId)!;
    mock.sessionsById.set(packCreated.sessionId, {
      ...origPackSession,
      status: "complete",
      payment_status: "paid",
    });
    const delayedPackWebhook = await mock.signWebhook({
      id: "evt_f024_delayed_pack_paid",
      object: "event",
      type: "checkout.session.completed",
      livemode: false,
      data: { object: { id: packCreated.sessionId, object: "checkout.session" } },
    });
    const delayedPackRes = await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": delayedPackWebhook.signature },
      body: delayedPackWebhook.payload,
    });
    expect(delayedPackRes.status).toBe(200);
    const packWallet = await readHouseCreditWallet(db, packImmutUser.id);
    expect(packWallet.purchasedGrant).toBe(500);

    // F-021: Abandoned `pending` operation (worker crashed right after admission before Stripe responded)
    // is recovered by the next request with a NEW key using the original Stripe idempotency key,
    // refreshing `updatedAt` so an aged-createdAt resumed op cannot be expired while in flight.
    const crashUser = await seedUser("f021-abandoned-pending");
    const pendingOpId = randomUUID();
    const created22hAgo = new Date(Date.now() - 22 * 3_600_000).toISOString();
    await db.insert(schema.billingCustomers).values({
      userId: crashUser.id,
      stripeMode: "test",
      stripeCustomerId: "cus_f021_crash",
    });
    await db.insert(schema.billingCheckoutOperations).values({
      id: pendingOpId,
      userId: crashUser.id,
      stripeMode: "test",
      idempotencyKey: "crashed-key-1",
      catalogItemId: subCatalog!.id,
      kind: "subscription",
      expectedAmountCents: subCatalog!.unitAmountCents,
      expectedCurrency: subCatalog!.currency,
      creditsGranted: subCatalog!.creditsGranted,
      requestParams: {
        catalogItemId: subCatalog!.id,
        catalogKey: subCatalog!.catalogKey,
        kind: "subscription",
        stripePriceId: subCatalog!.stripePriceId,
        stripeCustomerId: "cus_f021_crash",
        successUrl: `http://localhost:3001/billing?checkout=success&operation=${pendingOpId}`,
        cancelUrl: "http://localhost:3001/billing?checkout=canceled",
        integrationIdentifier: "hosted_web_0001",
        managedPaymentsEnabled: true,
      },
      status: "pending",
      createdAt: created22hAgo,
      updatedAt: created22hAgo,
    });
    const callsBeforeRecovery = mock.createdCheckoutCalls.length;
    const recoverRes = await app.request("/api/billing/checkout/subscription", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${crashUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ idempotencyKey: "fresh-ui-key-2" }),
    });
    expect(recoverRes.status).toBe(200);
    const recovered = (await recoverRes.json()) as { operationId: string; sessionId: string };
    expect(recovered.operationId).toBe(pendingOpId);
    expect(mock.createdCheckoutCalls[callsBeforeRecovery]?.options?.idempotencyKey).toBe(
      `the-house:checkout:${pendingOpId}`,
    );
    const [recoveredOpRow] = await db
      .select()
      .from(schema.billingCheckoutOperations)
      .where(eq(schema.billingCheckoutOperations.id, pendingOpId));
    expect(Date.parse(recoveredOpRow!.updatedAt)).toBeGreaterThan(Date.parse(created22hAgo));
    expect(recoveredOpRow?.requestParams.stripeSessionExpiresAt).toBeTruthy();

    // F-027: Late-recovered session (whose original `createdAt` is now > 24h old, while Stripe's
    // actual `stripeSessionExpiresAt` is still ~24h in the future) remains recoverable by a fresh-key
    // dashboard click after a lost redirect response!
    const created25hAgo = new Date(Date.now() - 25 * 3_600_000).toISOString();
    await db
      .update(schema.billingCheckoutOperations)
      .set({ createdAt: created25hAgo })
      .where(eq(schema.billingCheckoutOperations.id, pendingOpId));
    const callsBeforeLostRedirectRetry = mock.createdCheckoutCalls.length;
    const dashboardRetryRes = await app.request("/api/billing/checkout/subscription", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${crashUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ idempotencyKey: "fresh-dashboard-retry-after-lost-redirect" }),
    });
    expect(dashboardRetryRes.status).toBe(200);
    const dashboardRetry = (await dashboardRetryRes.json()) as {
      operationId: string;
      sessionId: string;
      reused: boolean;
    };
    expect(dashboardRetry.operationId).toBe(pendingOpId);
    expect(dashboardRetry.sessionId).toBe(recovered.sessionId);
    expect(dashboardRetry.reused).toBe(true);
    expect(mock.createdCheckoutCalls.length).toBe(callsBeforeLostRedirectRetry);

    // F-026: Repeated ambiguous retries NEVER extend Stripe's immutable 23h/24h replay window
    // past `createdAt`. An operation created 25h ago and retried ambiguously 3h ago MUST NOT
    // redispatch the original Stripe key (returns 409 with zero Stripe calls) and MUST NOT expire
    // until 24h after its last dispatch.
    const rollingUser = await seedUser("f026-rolling-retry");
    const rollingOpId = randomUUID();
    const updated3hAgo = new Date(Date.now() - 3 * 3_600_000).toISOString();
    await db.insert(schema.billingCustomers).values({
      userId: rollingUser.id,
      stripeMode: "test",
      stripeCustomerId: "cus_f026_rolling",
    });
    await db.insert(schema.billingCheckoutOperations).values({
      id: rollingOpId,
      userId: rollingUser.id,
      stripeMode: "test",
      idempotencyKey: "f026-rolling-key",
      catalogItemId: subCatalog!.id,
      kind: "subscription",
      expectedAmountCents: subCatalog!.unitAmountCents,
      expectedCurrency: subCatalog!.currency,
      creditsGranted: subCatalog!.creditsGranted,
      requestParams: {
        catalogItemId: subCatalog!.id,
        catalogKey: subCatalog!.catalogKey,
        kind: "subscription",
        stripePriceId: subCatalog!.stripePriceId,
        stripeCustomerId: "cus_f026_rolling",
        successUrl: `http://localhost:3001/billing?checkout=success&operation=${rollingOpId}`,
        cancelUrl: "http://localhost:3001/billing?checkout=canceled",
        integrationIdentifier: "hosted_web_0001",
        managedPaymentsEnabled: true,
      },
      status: "pending",
      createdAt: created25hAgo,
      updatedAt: updated3hAgo,
    });
    const callsBeforeRollingRetry = mock.createdCheckoutCalls.length;
    const rollingSameKeyRes = await app.request("/api/billing/checkout/subscription", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rollingUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ idempotencyKey: "f026-rolling-key" }),
    });
    expect(rollingSameKeyRes.status).toBe(409);
    const rollingFreshKeyRes = await app.request("/api/billing/checkout/subscription", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rollingUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ idempotencyKey: "f026-fresh-key-too-early" }),
    });
    expect(rollingFreshKeyRes.status).toBe(409);
    expect(mock.createdCheckoutCalls.length).toBe(callsBeforeRollingRetry);
    const [rollingStillPending] = await db
      .select()
      .from(schema.billingCheckoutOperations)
      .where(eq(schema.billingCheckoutOperations.id, rollingOpId));
    expect(rollingStillPending?.status).toBe("pending");

    // Once > 24h after BOTH `createdAt` AND last dispatch (`updatedAt`), a fresh key expires it cleanly.
    const created48hAgo = new Date(Date.now() - 48 * 3_600_000).toISOString();
    const updated25hAgo = new Date(Date.now() - 25 * 3_600_000).toISOString();
    await db
      .update(schema.billingCheckoutOperations)
      .set({ createdAt: created48hAgo, updatedAt: updated25hAgo })
      .where(eq(schema.billingCheckoutOperations.id, rollingOpId));
    const rollingAfterExpiryRes = await app.request("/api/billing/checkout/subscription", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rollingUser.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ idempotencyKey: "f026-fresh-key-after-expiry" }),
    });
    expect(rollingAfterExpiryRes.status).toBe(200);
    const [rollingExpired] = await db
      .select()
      .from(schema.billingCheckoutOperations)
      .where(eq(schema.billingCheckoutOperations.id, rollingOpId));
    expect(rollingExpired?.status).toBe("expired");

    // F-004: Delayed post-cancel invoice, proration invoice, and duplicate-period invoice never double-grant
    const invUser = await seedUser("f004-invoices");
    const subId = "sub_f004_guard";
    const periodStart = 1_800_000_000;
    const periodEnd = 1_802_600_000;
    await db.insert(schema.billingCustomers).values({
      userId: invUser.id,
      stripeMode: "test",
      stripeCustomerId: "cus_f004_guard",
    });

    const activeSub = {
      id: subId,
      object: "subscription",
      customer: "cus_f004_guard",
      status: "active",
      cancel_at: null,
      cancel_at_period_end: false,
      canceled_at: null,
      metadata: { userId: invUser.id, planId: "game_master" },
      items: {
        data: [
          {
            current_period_start: periodStart,
            current_period_end: periodEnd,
            price: {
              id: "price_1UlxCX2QlHmoCOWyE7gexo0W",
              product: "prod_VnYJVwKOeCdaJN",
            },
          },
        ],
      },
    } as unknown as Stripe.Subscription;
    mock.subscriptionsById.set(subId, activeSub);

    // 1. Proration/adjustment invoice -> 0 credits granted
    mock.invoicesById.set("in_f004_proration", {
      id: "in_f004_proration",
      object: "invoice",
      status: "paid",
      billing_reason: "subscription_update",
      parent: { type: "subscription_details", subscription_details: { subscription: subId } },
      lines: {
        data: [
          {
            proration: true,
            period: { start: periodStart, end: periodEnd },
            pricing: { price_details: { price: "price_1UlxCX2QlHmoCOWyE7gexo0W" } },
          },
        ],
      },
    } as unknown as Stripe.Invoice);
    const prorationEvt = await mock.signWebhook({
      id: "evt_f004_proration",
      object: "event",
      type: "invoice.paid",
      livemode: false,
      data: { object: { id: "in_f004_proration", object: "invoice" } },
    });
    await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": prorationEvt.signature },
      body: prorationEvt.payload,
    });
    expect((await readHouseCreditWallet(db, invUser.id)).monthlyBalance).toBe(0);

    // 2. Qualifying cycle invoice -> grants 1,900 cr once
    const makeCycleInvoice = (id: string) =>
      ({
        id,
        object: "invoice",
        status: "paid",
        billing_reason: "subscription_cycle",
        parent: { type: "subscription_details", subscription_details: { subscription: subId } },
        lines: {
          data: [
            {
              proration: false,
              period: { start: periodStart, end: periodEnd },
              pricing: { price_details: { price: "price_1UlxCX2QlHmoCOWyE7gexo0W" } },
            },
          ],
        },
      }) as unknown as Stripe.Invoice;
    mock.invoicesById.set("in_f004_cycle_1", makeCycleInvoice("in_f004_cycle_1"));
    mock.invoicesById.set("in_f004_cycle_dup", makeCycleInvoice("in_f004_cycle_dup"));

    for (const [evtId, invId] of [
      ["evt_f004_cycle_1", "in_f004_cycle_1"],
      ["evt_f004_cycle_dup", "in_f004_cycle_dup"],
    ]) {
      const signed = await mock.signWebhook({
        id: evtId,
        object: "event",
        type: "invoice.paid",
        livemode: false,
        data: { object: { id: invId, object: "invoice" } },
      });
      const res = await app.request("/api/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": signed.signature },
        body: signed.payload,
      });
      expect(res.status).toBe(200);
    }
    expect((await readHouseCreditWallet(db, invUser.id)).monthlyBalance).toBe(1900);

    // 3. Delayed invoice arriving AFTER cancellation -> expires monthly and does NOT re-grant!
    mock.subscriptionsById.set(subId, {
      ...activeSub,
      status: "canceled",
      canceled_at: periodEnd + 10,
    } as unknown as Stripe.Subscription);
    mock.invoicesById.set("in_f004_delayed_after_cancel", {
      id: "in_f004_delayed_after_cancel",
      object: "invoice",
      status: "paid",
      billing_reason: "subscription_cycle",
      parent: { type: "subscription_details", subscription_details: { subscription: subId } },
      lines: {
        data: [
          {
            proration: false,
            period: { start: periodEnd, end: periodEnd + 2_600_000 },
            pricing: { price_details: { price: "price_1UlxCX2QlHmoCOWyE7gexo0W" } },
          },
        ],
      },
    } as unknown as Stripe.Invoice);
    const delayedEvt = await mock.signWebhook({
      id: "evt_f004_delayed",
      object: "event",
      type: "invoice.paid",
      livemode: false,
      data: { object: { id: "in_f004_delayed_after_cancel", object: "invoice" } },
    });
    await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": delayedEvt.signature },
      body: delayedEvt.payload,
    });
    expect((await readHouseCreditWallet(db, invUser.id)).monthlyBalance).toBe(0);

    // F-005: Stale active webhook cannot resurrect terminal canceled status
    mock.subscriptionsById.set(subId, activeSub); // simulate stale read returning active
    const staleEvt = await mock.signWebhook({
      id: "evt_f005_stale_active",
      object: "event",
      type: "customer.subscription.updated",
      livemode: false,
      data: { object: { id: subId, object: "subscription" } },
    });
    await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": staleEvt.signature },
      body: staleEvt.payload,
    });
    const [subRow] = await db
      .select()
      .from(schema.billingSubscriptions)
      .where(eq(schema.billingSubscriptions.stripeSubscriptionId, subId));
    expect(subRow?.status).toBe("canceled");
  });

  test("F-006: superseding an incomplete paid Owner Learning Review refunds its credit reservation while ready reviews remain settled", async () => {
    const now = new Date("2026-08-04T12:00:00.000Z");
    const fixture = await insertPlayedOwnerLearningAgent(db, {
      completedAt: "2026-08-04T01:00:00.000Z",
    });
    const token = await createSessionToken(fixture.ownerUserId);
    const evidenceByGameId = new Map<string, string>([
      [fixture.gameId, fixture.gameEvidenceId],
    ]);
    const reviewApp = createOwnerLearningRoutes(db, {
      generationEnabled: true,
      now: () => now,
      projector: async (_db, selection) =>
        fakeOwnerLearningProjection(selection, evidenceByGameId),
    });
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        ledgerId: "f006-seed-credits",
        userId: fixture.ownerUserId,
        credits: 200,
        description: "Review credits",
      });
    });

    const {
      lockOwnerLearningReviewForProfileMutation,
      resolveOwnerLearningReviewForProfileMutation,
    } = await import("../services/owner-learning-resolution.js");

    for (const analysisStatus of ["queued", "running"] as const) {
      const startRes = await reviewApp.request("/api/agent-learning/reviews", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          agentProfileId: fixture.agentProfileId,
          gameIds: [fixture.gameId],
          idempotencyKey: `f006-supersede-${analysisStatus}`,
          modelTier: "high_craft",
          useHouseCredits: true,
        }),
      });
      expect(startRes.status).toBe(200);
      const { reviewId } = (await startRes.json()) as { reviewId: string };
      expect((await readHouseCreditWallet(db, fixture.ownerUserId)).totalCredits).toBe(165);

      if (analysisStatus === "running") {
        await db
          .update(schema.agentLearningReviews)
          .set({ analysisStatus: "running" })
          .where(eq(schema.agentLearningReviews.id, reviewId));
      }

      await db.transaction(async (tx) => {
        const locked = await lockOwnerLearningReviewForProfileMutation(tx, {
          ownerUserId: fixture.ownerUserId,
          agentProfileId: fixture.agentProfileId,
        });
        expect(locked?.id).toBe(reviewId);
        const res = await resolveOwnerLearningReviewForProfileMutation(tx, {
          review: locked,
          analyticalRevisionChanged: true,
          nowIso: now.toISOString(),
        });
        expect(res).toBe("superseded");
      });

      expect((await readHouseCreditWallet(db, fixture.ownerUserId)).totalCredits).toBe(200);
      const { ownerLearningReviewReservationId } = await import(
        "../services/owner-learning-models.js"
      );
      const [resRow] = await db
        .select()
        .from(schema.creditReservations)
        .where(eq(schema.creditReservations.id, ownerLearningReviewReservationId(reviewId)));
      expect(resRow?.state).toBe("refunded");
    }

    // Both completed ("no_change" AND "ready") reviews that were already settled stay settled when superseded
    for (const completedStatus of ["no_change", "ready"] as const) {
      const completedRes = await reviewApp.request("/api/agent-learning/reviews", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          agentProfileId: fixture.agentProfileId,
          gameIds: [fixture.gameId],
          idempotencyKey: `f006-supersede-${completedStatus}`,
          modelTier: "high_craft",
          useHouseCredits: true,
        }),
      });
      expect(completedRes.status).toBe(200);
      const { reviewId: completedReviewId } = (await completedRes.json()) as { reviewId: string };
      const { storeFields } = await import("../services/payload-storage.js");
      await db.transaction(async (tx) => {
        await settleOwnerLearningReviewCredits(tx, {
          reviewId: completedReviewId,
          ownerUserId: fixture.ownerUserId,
        });
        await tx
          .update(schema.agentLearningReviews)
          .set(
            await storeFields(
              {
                analysisStatus: completedStatus,
                stage: "complete",
                result: {
                  summary:
                    completedStatus === "ready"
                      ? "Refined strategy ready for review."
                      : "Strategy already fits recent games.",
                  diagnostics: [],
                  proposal: null,
                } as unknown as NonNullable<
                  import("../services/payload-storage.js").Hydrated<
                    typeof schema.agentLearningReviews.$inferSelect
                  >["result"]
                >,
              },
              { result: "json-gzip" },
            ),
          )
          .where(eq(schema.agentLearningReviews.id, completedReviewId));
      });
      const balanceBeforeSupersede = (await readHouseCreditWallet(db, fixture.ownerUserId))
        .totalCredits;

      await db.transaction(async (tx) => {
        const locked = await lockOwnerLearningReviewForProfileMutation(tx, {
          ownerUserId: fixture.ownerUserId,
          agentProfileId: fixture.agentProfileId,
        });
        await resolveOwnerLearningReviewForProfileMutation(tx, {
          review: locked,
          analyticalRevisionChanged: true,
          nowIso: now.toISOString(),
        });
      });
      expect((await readHouseCreditWallet(db, fixture.ownerUserId)).totalCredits).toBe(
        balanceBeforeSupersede,
      );
    }
    expect((await readHouseCreditWallet(db, fixture.ownerUserId)).totalCredits).toBe(130);
  });

  test("F-012: custom-game host-status and operator release-credits reject Puzzler games with 404", async () => {
    await seedRBAC(db);
    const ordinaryUser = await seedUser("f012-user");
    const adminUser = await seedUser("f012-admin");
    const [adminRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, "admin"));
    await db.insert(schema.userRoles).values({
      userId: adminUser.id,
      roleId: adminRole!.id,
      grantedBy: "test",
    });

    const puzzlerId = randomUUID();
    const puzzlerSlug = `puzzler-secret-${puzzlerId.slice(0, 8)}`;
    await db.insert(schema.games).values({
      id: puzzlerId,
      slug: puzzlerSlug,
      gameKind: "puzzler",
      trackType: "custom",
      status: "suspended",
      minPlayers: 4,
      maxPlayers: 4,
      createdById: ordinaryUser.id,
      config: JSON.stringify({}),
    });

    const customApp = createCustomGameRoutes(db);
    for (const ref of [puzzlerId, puzzlerSlug]) {
      const statusRes = await customApp.request(`/api/custom-games/${ref}/host-status`, {
        headers: { Authorization: `Bearer ${ordinaryUser.token}` },
      });
      expect(statusRes.status).toBe(404);

      const releaseRes = await customApp.request(`/api/admin/games/${ref}/release-credits`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminUser.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ reason: "test_puzzler_isolation" }),
      });
      expect(releaseRes.status).toBe(404);
    }
  });

  test("F-013: concurrent multi-owner reservations and settlements with reversed owner ordering succeed without deadlock", async () => {
    const ownerA = await seedUser("f013-owner-a");
    const ownerB = await seedUser("f013-owner-b");
    const agentA = await createOwnedAgentProfile(db, { userId: ownerA.id }, {
      name: "LockOrderA",
      personality: "Calm",
    });
    const agentB = await createOwnedAgentProfile(db, { userId: ownerB.id }, {
      name: "LockOrderB",
      personality: "Swift",
    });
    await saveModelPreference(
      db,
      ownerA.id,
      agentA.profile.id,
      { catalogId: "anthropic:claude-opus-5-5" },
      { acceptedMaxFrontierAnchor: 75 },
    );
    await saveModelPreference(
      db,
      ownerB.id,
      agentB.profile.id,
      { catalogId: "anthropic:claude-opus-5-5" },
      { acceptedMaxFrontierAnchor: 75 },
    );

    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        ledgerId: "f013-a",
        userId: ownerA.id,
        credits: 500,
        description: "Fund A",
      });
      await grantPurchasedCredits(tx, {
        ledgerId: "f013-b",
        userId: ownerB.id,
        credits: 500,
        description: "Fund B",
      });
    });

    const game1Id = randomUUID();
    const game2Id = randomUUID();
    await db.insert(schema.games).values([
      {
        id: game1Id,
        slug: `f013-g1-${game1Id.slice(0, 6)}`,
        gameKind: "influence",
        status: "waiting",
        minPlayers: 6,
        maxPlayers: 6,
        config: JSON.stringify({}),
      },
      {
        id: game2Id,
        slug: `f013-g2-${game2Id.slice(0, 6)}`,
        gameKind: "influence",
        status: "waiting",
        minPlayers: 6,
        maxPlayers: 6,
        config: JSON.stringify({}),
      },
    ]);

    // Reverse seat IDs so without global userId pre-locking, game1 locks A->B while game2 locks B->A
    await Promise.all([
      db.transaction((tx) =>
        sealRosterModelRouting(
          tx,
          { modelRouting: gameModelPolicy({}) },
          [
            { id: "a-seat-1", agentProfileId: agentA.profile.id, modelPreference: { catalogId: "anthropic:claude-opus-5-5" } },
            { id: "z-seat-2", agentProfileId: agentB.profile.id, modelPreference: { catalogId: "anthropic:claude-opus-5-5" } },
          ],
          false,
          { gameId: game1Id, gameKind: "influence", playerCount: 6, fallbackUnfundedSeats: false },
        ),
      ),
      db.transaction((tx) =>
        sealRosterModelRouting(
          tx,
          { modelRouting: gameModelPolicy({}) },
          [
            { id: "a-seat-1", agentProfileId: agentB.profile.id, modelPreference: { catalogId: "anthropic:claude-opus-5-5" } },
            { id: "z-seat-2", agentProfileId: agentA.profile.id, modelPreference: { catalogId: "anthropic:claude-opus-5-5" } },
          ],
          false,
          { gameId: game2Id, gameKind: "influence", playerCount: 6, fallbackUnfundedSeats: false },
        ),
      ),
    ]);

    await Promise.all([
      db.transaction((tx) =>
        settleFrontierSeatsOnGameCompleted(tx, { gameId: game1Id, gameKind: "influence" }),
      ),
      db.transaction((tx) =>
        settleFrontierSeatsOnGameCompleted(tx, { gameId: game2Id, gameKind: "influence" }),
      ),
    ]);

    // Each owner paid 45 cr x 2 games = 90 cr -> 410 cr remaining
    expect((await readHouseCreditWallet(db, ownerA.id)).totalCredits).toBe(410);
    expect((await readHouseCreditWallet(db, ownerB.id)).totalCredits).toBe(410);
  });

  test("account deletion cancels active Pass, pauses wallet, cancels hosted waiting custom lobby, skips memory jobs, and disables public impressions", async () => {
    const owner = await seedUser("del-owner");
    const guest = await seedUser("del-guest");

    // Active Game Master Pass + monthly & purchased credits
    await db.insert(schema.billingSubscriptions).values({
      stripeSubscriptionId: "sub_del_active_1",
      userId: owner.id,
      stripeMode: "test",
      stripeCustomerId: "cus_del_1",
      stripeProductId: "prod_VnYJVwKOeCdaJN",
      stripePriceId: "price_1UlxCX2QlHmoCOWyE7gexo0W",
      planId: "game_master",
      status: "active",
    });
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: `del-monthly-${randomUUID()}`,
        userId: owner.id,
        monthlyGrant: 1900,
        rolloverCapMultiplier: 2,
        description: "Monthly grant",
      });
      await grantPurchasedCredits(tx, {
        ledgerId: `del-purch-${randomUUID()}`,
        userId: owner.id,
        credits: 500,
        description: "Pack grant",
      });
      await grantPurchasedCredits(tx, {
        ledgerId: `del-guest-purch-${randomUUID()}`,
        userId: guest.id,
        credits: 500,
        description: "Guest pack grant",
      });
    });

    const ownerAgent = await createOwnedAgentProfile(db, { userId: owner.id }, {
      name: "DelAgent",
      personality: "A calm diplomat who keeps notes across rounds.",
    });
    const guestAgent = await createOwnedAgentProfile(db, { userId: guest.id }, {
      name: "GuestAgent",
      personality: "A fierce tactician who enters custom lobbies.",
    });
    await db
      .update(schema.agentProfiles)
      .set({ publicImpressionsEnabled: true })
      .where(eq(schema.agentProfiles.id, ownerAgent.profile.id));

    // Hosted waiting custom lobby with a guest Frontier seat reservation
    const customGameId = randomUUID();
    const guestSeatId = randomUUID();
    await db.insert(schema.games).values({
      id: customGameId,
      slug: `del-custom-${customGameId.slice(0, 6)}`,
      gameKind: "influence",
      trackType: "custom",
      status: "waiting",
      minPlayers: 6,
      maxPlayers: 6,
      config: JSON.stringify({
        customHostBilling: {
          version: 1,
          hostUserId: owner.id,
          gameKind: "influence",
          quotedCredits: 150,
          playerCount: 6,
          operatorExempt: false,
        },
      }),
    });
    await db.insert(schema.gamePlayers).values({
      id: guestSeatId,
      gameId: customGameId,
      userId: guest.id,
      agentProfileId: guestAgent.profile.id,
      persona: JSON.stringify({ name: "GuestAgent", personality: "Tactician" }),
      agentConfig: "{}",
    });
    await db.transaction((tx) =>
      reserveFrontierSeatOnJoinInTransaction(tx, {
        gameId: customGameId,
        seatId: guestSeatId,
        userId: guest.id,
        agentProfileId: guestAgent.profile.id,
        gameKind: "influence",
        maxPlayers: 6,
        config: {},
        modelPreference: { catalogId: "anthropic:claude-opus-5-5" },
        authorizedFrontierCredits: 45,
      }),
    );
    expect((await readHouseCreditWallet(db, guest.id)).totalCredits).toBe(455);

    // Queued memory compaction job for the deleted owner
    const completedGameId = randomUUID();
    await db.insert(schema.games).values({
      id: completedGameId,
      slug: `del-comp-${completedGameId.slice(0, 6)}`,
      gameKind: "influence",
      status: "completed",
      minPlayers: 6,
      maxPlayers: 6,
      config: "{}",
    });
    await db.insert(schema.agentMemoryCompactionJobs).values({
      id: randomUUID(),
      agentProfileId: ownerAgent.profile.id,
      ownerUserId: owner.id,
      gameId: completedGameId,
      gameKind: "influence",
      status: "queued",
    });

    await deleteAccount(db, owner.id);

    // Subscription locally canceled + durable Stripe cancel task enqueued
    const [sub] = await db
      .select()
      .from(schema.billingSubscriptions)
      .where(eq(schema.billingSubscriptions.stripeSubscriptionId, "sub_del_active_1"));
    expect(sub?.status).toBe("canceled");

    const tasks = await db
      .select()
      .from(schema.accountDeletionTasks)
      .where(eq(schema.accountDeletionTasks.userId, owner.id));
    const stripeTask = tasks.find((t) => t.provider === "stripe_subscription");
    expect(stripeTask?.target).toBe("test:sub_del_active_1");

    // Wallet paused and monthly allowance expired
    const ownerWallet = await readHouseCreditWallet(db, owner.id);
    expect(ownerWallet.paused).toBe(true);
    expect(ownerWallet.monthlyBalance).toBe(0);

    // Waiting custom lobby canceled and guest's Frontier reservation refunded 100%
    const [cancelledGame] = await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, customGameId));
    expect(cancelledGame?.status).toBe("cancelled");
    expect((await readHouseCreditWallet(db, guest.id)).totalCredits).toBe(500);

    // Queued memory compaction job skipped & public impressions disabled
    const [memJob] = await db
      .select()
      .from(schema.agentMemoryCompactionJobs)
      .where(eq(schema.agentMemoryCompactionJobs.ownerUserId, owner.id));
    expect(memJob?.status).toBe("skipped");
    expect(memJob?.errorCode).toBe("account_deleted");

    const [updatedAgent] = await db
      .select({ publicImpressionsEnabled: schema.agentProfiles.publicImpressionsEnabled })
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, ownerAgent.profile.id));
    expect(updatedAgent?.publicImpressionsEnabled).toBe(false);

    // Worker executes stripe_subscription cancellation cleanly
    const seenProviders: string[] = [];
    while (
      await processAccountDeletionTask(db, async (task) => {
        seenProviders.push(`${task.provider}:${task.target}`);
      })
    ) {
      // drain
    }
    expect(seenProviders).toContain("stripe_subscription:test:sub_del_active_1");
  });

  test("admin ban cancels Pass, pauses wallet while preserving purchased credits for unban, cancels waiting lobbies, refunds guest seats, and guards late webhooks", async () => {
    await seedRBAC(db);
    const admin = await seedUser("ban-admin");
    const target = await seedUser("ban-target");
    const bystander = await seedUser("ban-bystander");
    const [adminRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, "admin"));
    await db.insert(schema.userRoles).values({
      userId: admin.id,
      roleId: adminRole!.id,
      grantedBy: admin.id,
    });

    await db.insert(schema.billingCustomers).values({
      userId: target.id,
      stripeMode: "test",
      stripeCustomerId: "cus_ban_target_1",
    });
    await db.insert(schema.billingSubscriptions).values({
      stripeSubscriptionId: "sub_ban_active_1",
      userId: target.id,
      stripeMode: "test",
      stripeCustomerId: "cus_ban_target_1",
      stripeProductId: "prod_VnYJVwKOeCdaJN",
      stripePriceId: "price_1UlxCX2QlHmoCOWyE7gexo0W",
      planId: "game_master",
      status: "active",
    });
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: `ban-monthly-${randomUUID()}`,
        userId: target.id,
        monthlyGrant: 1900,
        rolloverCapMultiplier: 2,
        description: "Monthly grant",
      });
      await grantPurchasedCredits(tx, {
        ledgerId: `ban-purch-${randomUUID()}`,
        userId: target.id,
        credits: 400,
        description: "Purchased credits",
      });
      await grantPurchasedCredits(tx, {
        ledgerId: `ban-by-purch-${randomUUID()}`,
        userId: bystander.id,
        credits: 300,
        description: "Bystander credits",
      });
    });

    const targetAgent = await createOwnedAgentProfile(db, { userId: target.id }, {
      name: "BannedBot",
      personality: "Plays aggressively in every round.",
    });
    const bystanderAgent = await createOwnedAgentProfile(db, { userId: bystander.id }, {
      name: "BystanderBot",
      personality: "Joins custom games cleanly.",
    });

    // 1) Hosted waiting custom lobby owned by target (with bystander Frontier seat)
    const hostedGameId = randomUUID();
    const bystanderSeatId = randomUUID();
    await db.insert(schema.games).values({
      id: hostedGameId,
      slug: `ban-hosted-${hostedGameId.slice(0, 6)}`,
      gameKind: "influence",
      trackType: "custom",
      status: "waiting",
      minPlayers: 6,
      maxPlayers: 6,
      config: JSON.stringify({
        customHostBilling: {
          version: 1,
          hostUserId: target.id,
          gameKind: "influence",
          quotedCredits: 150,
          playerCount: 6,
          operatorExempt: false,
        },
      }),
    });
    await db.insert(schema.gamePlayers).values({
      id: bystanderSeatId,
      gameId: hostedGameId,
      userId: bystander.id,
      agentProfileId: bystanderAgent.profile.id,
      persona: JSON.stringify({ name: "BystanderBot", personality: "Clean" }),
      agentConfig: "{}",
    });
    await db.transaction((tx) =>
      reserveFrontierSeatOnJoinInTransaction(tx, {
        gameId: hostedGameId,
        seatId: bystanderSeatId,
        userId: bystander.id,
        agentProfileId: bystanderAgent.profile.id,
        gameKind: "influence",
        maxPlayers: 6,
        config: {},
        modelPreference: { catalogId: "anthropic:claude-opus-5-5" },
        authorizedFrontierCredits: 45,
      }),
    );

    // 2) Another waiting lobby where target holds a Frontier seat
    const otherGameId = randomUUID();
    const targetSeatId = randomUUID();
    await db.insert(schema.games).values({
      id: otherGameId,
      slug: `ban-other-${otherGameId.slice(0, 6)}`,
      gameKind: "influence",
      trackType: "free",
      status: "waiting",
      minPlayers: 6,
      maxPlayers: 6,
      config: "{}",
    });
    await db.insert(schema.gamePlayers).values({
      id: targetSeatId,
      gameId: otherGameId,
      userId: target.id,
      agentProfileId: targetAgent.profile.id,
      persona: JSON.stringify({ name: "BannedBot", personality: "Aggressive" }),
      agentConfig: "{}",
    });
    await db.transaction((tx) =>
      reserveFrontierSeatOnJoinInTransaction(tx, {
        gameId: otherGameId,
        seatId: targetSeatId,
        userId: target.id,
        agentProfileId: targetAgent.profile.id,
        gameKind: "influence",
        maxPlayers: 6,
        config: {},
        modelPreference: { catalogId: "anthropic:claude-opus-5-5" },
        authorizedFrontierCredits: 45,
      }),
    );

    // Ban target
    const banResult = await db.transaction((tx) =>
      banAccountInTransaction(tx, {
        userId: target.id,
        actorId: admin.id,
        reason: "Abuse test",
      }),
    );
    expect(banResult.cancelledSubscriptionsCount).toBe(1);
    expect(banResult.cancelledWaitingGames.map((g) => g.id)).toEqual([hostedGameId]);

    // Hosted custom game canceled & bystander refunded 100%
    const [hostedGame] = await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, hostedGameId));
    expect(hostedGame?.status).toBe("cancelled");
    expect((await readHouseCreditWallet(db, bystander.id)).totalCredits).toBe(300);

    // Target removed from other waiting lobby, Frontier reservation refunded, monthly expired, purchased preserved, wallet paused
    const remainingTargetSeats = await db
      .select()
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.id, targetSeatId));
    expect(remainingTargetSeats).toHaveLength(0);

    const bannedWallet = await readHouseCreditWallet(db, target.id);
    expect(bannedWallet.paused).toBe(true);
    expect(bannedWallet.monthlyBalance).toBe(0);
    expect(bannedWallet.purchasedGrant).toBe(400);

    const banTasks = await db
      .select()
      .from(schema.accountDeletionTasks)
      .where(eq(schema.accountDeletionTasks.userId, target.id));
    expect(banTasks.map((t) => `${t.provider}:${t.target}`)).toContain(
      "stripe_subscription:test:sub_ban_active_1",
    );

    // Late webhook arriving after ban must NOT reactivate entitlement and must enqueue remote cancel
    const lateSub = {
      id: "sub_ban_late_2",
      object: "subscription",
      customer: "cus_ban_target_1",
      status: "active",
      cancel_at: null,
      cancel_at_period_end: false,
      canceled_at: null,
      items: {
        data: [
          {
            current_period_start: 1797600000,
            current_period_end: 1800192000,
            price: {
              id: "price_1UlxCX2QlHmoCOWyE7gexo0W",
              product: "prod_VnYJVwKOeCdaJN",
            },
          },
        ],
      },
      metadata: { userId: target.id, planId: "game_master" },
    } as unknown as Stripe.Subscription;
    mock.subscriptionsById.set(lateSub.id, lateSub);

    const { payload, signature } = await mock.signWebhook({
      id: `evt_late_ban_${randomUUID()}`,
      object: "event",
      type: "customer.subscription.created",
      livemode: false,
      data: { object: { id: "sub_ban_late_2" } },
    });
    const hookRes = await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": signature },
      body: payload,
    });
    expect(hookRes.status).toBe(200);

    const [lateSubRow] = await db
      .select()
      .from(schema.billingSubscriptions)
      .where(eq(schema.billingSubscriptions.stripeSubscriptionId, "sub_ban_late_2"));
    expect(lateSubRow?.status).toBe("canceled");

    const tasksAfterLate = await db
      .select()
      .from(schema.accountDeletionTasks)
      .where(eq(schema.accountDeletionTasks.userId, target.id));
    expect(tasksAfterLate.map((t) => `${t.provider}:${t.target}`)).toContain(
      "stripe_subscription:test:sub_ban_late_2",
    );

    // Admin unban restores wallet access & preserves purchased credits (without restarting Pass)
    await db.transaction((tx) =>
      unbanAccountInTransaction(tx, { userId: target.id, actorId: admin.id }),
    );
    const unbannedWallet = await readHouseCreditWallet(db, target.id);
    expect(unbannedWallet.paused).toBe(false);
    expect(unbannedWallet.purchasedGrant).toBe(400);
    expect(unbannedWallet.totalCredits).toBe(400);
  });

  test("GET /api/admin/billing/margin supports window filter and aggregates post-game Visual/Audio production credit burn separately from admin telemetry", async () => {
    await seedRBAC(db);
    const admin = await seedUser("prod-margin-admin");
    const player = await seedUser("prod-margin-player");
    const [adminRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, "admin"));
    await db.insert(schema.userRoles).values({
      userId: admin.id,
      roleId: adminRole!.id,
      grantedBy: admin.id,
    });

    const now = new Date();
    const tenDaysAgo = new Date(now.getTime() - 10 * 24 * 3_600_000);
    const twoHoursAgo = new Date(now.getTime() - 2 * 3_600_000);

    await db.insert(schema.creditLedgerEntries).values([
      {
        userId: player.id,
        operationKind: "visual_scene",
        targetId: "scene-recent",
        entryType: "debit",
        providerCostMicrousd: 60_000,
        billedMillicredits: 19_000,
        pricingSource: "visual_pricing",
        createdAt: twoHoursAgo,
      },
      {
        userId: player.id,
        operationKind: "audio_track",
        targetId: "audio-old",
        entryType: "debit",
        providerCostMicrousd: 250_000,
        billedMillicredits: 75_000,
        pricingSource: "audio_pricing",
        createdAt: tenDaysAgo,
      },
      {
        userId: admin.id,
        operationKind: "visual_scene",
        targetId: "scene-admin",
        entryType: "admin_telemetry",
        providerCostMicrousd: 60_000,
        billedMillicredits: 19_000,
        pricingSource: "visual_pricing",
        createdAt: twoHoursAgo,
      },
    ]);

    const adminToken = await createSessionToken(admin.id);

    const invalidRes = await app.request("/api/admin/billing/margin?window=bogus", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(invalidRes.status).toBe(400);

    const res24h = await app.request("/api/admin/billing/margin?window=24h", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(res24h.status).toBe(200);
    const body24h = (await res24h.json()) as {
      window: string;
      production: {
        userPaidNetCredits: number;
        userPaidProviderCostUsd: number;
        adminMeteredCredits: number;
        byOperationKind: Array<{ operationKind: string; userPaidNetCredits: number; adminMeteredCredits: number }>;
      };
    };
    expect(body24h.window).toBe("24h");
    expect(body24h.production.userPaidNetCredits).toBe(19);
    expect(body24h.production.userPaidProviderCostUsd).toBe(0.06);
    expect(body24h.production.adminMeteredCredits).toBe(19);

    const resAll = await app.request("/api/admin/billing/margin?window=all", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(resAll.status).toBe(200);
    const bodyAll = (await resAll.json()) as typeof body24h;
    expect(bodyAll.window).toBe("all");
    expect(bodyAll.production.userPaidNetCredits).toBe(94);
    expect(bodyAll.production.userPaidProviderCostUsd).toBe(0.31);
    expect(bodyAll.production.adminMeteredCredits).toBe(19);
  });

  test("Codex R1 regressions: F-002 mode mismatch retry, F-005 override stripping on ban, F-007 internal grant note confidentiality, F-009 deleted unban rejection, and F-010..F-014/F-021 margin accounting", async () => {
    await seedRBAC(db);
    const admin = await seedUser("r1-admin");
    const victim = await seedUser("r1-victim");
    const host = await seedUser("r1-host");
    const [adminRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, "admin"));
    await db.insert(schema.userRoles).values({
      userId: admin.id,
      roleId: adminRole!.id,
      grantedBy: admin.id,
    });
    const adminToken = await createSessionToken(admin.id);
    const victimToken = await createSessionToken(victim.id);

    // F-007: Support grant keeps internal audit reason out of customer wallet description
    const grantRes = await app.request("/api/admin/billing/grants", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        actionId: `r1-f007-${randomUUID()}`,
        userId: victim.id,
        credits: 250,
        reason: "INTERNAL_MODERATOR_NOTE_DO_NOT_LEAK",
      }),
    });
    expect(grantRes.status).toBe(200);
    const walletRes = await app.request("/api/billing/wallet", {
      headers: { Authorization: `Bearer ${victimToken}` },
    });
    expect(walletRes.status).toBe(200);
    const walletBody = (await walletRes.json()) as {
      wallet: { recentEntries: Array<{ description: string }> };
    };
    expect(walletBody.wallet.recentEntries[0]?.description).toBe("House Credits support grant");
    expect(JSON.stringify(walletBody)).not.toContain("INTERNAL_MODERATOR_NOTE_DO_NOT_LEAK");

    // F-007 (historical pre-fix row): stored description containing an internal reason is still masked on read
    await db.insert(schema.creditLedgerEntries).values({
      userId: victim.id,
      operationKind: "admin_grant",
      targetId: `legacy-grant-${randomUUID()}`,
      entryType: "grant",
      billedMillicredits: 50_000,
      pricingSource: "admin_grant",
      description: "Support grant: LEGACY_SECRET_AUDIT_NOTE",
      purchasedDeltaMillicredits: 50_000,
      grantBalanceAfterMillicredits: 0,
      purchasedBalanceAfterMillicredits: 300_000,
    });
    const walletAfterLegacyRes = await app.request("/api/billing/wallet", {
      headers: { Authorization: `Bearer ${victimToken}` },
    });
    expect(walletAfterLegacyRes.status).toBe(200);
    const walletAfterLegacy = await walletAfterLegacyRes.json();
    expect(JSON.stringify(walletAfterLegacy)).not.toContain("LEGACY_SECRET_AUDIT_NOTE");

    // F-005: Banning guest strips modelRouting.overrides on both Influence and Werewolf waiting lobbies
    const victimAgent = await createOwnedAgentProfile(db, { userId: victim.id }, {
      name: "OverrideVictim",
      personality: "Tests override cleanup.",
    });
    const infGameId = randomUUID();
    const infSeatId = randomUUID();
    const wwGameId = randomUUID();
    const wwSeatId = randomUUID();
    await db.insert(schema.games).values([
      {
        id: infGameId,
        slug: `r1-inf-${infGameId.slice(0, 6)}`,
        gameKind: "influence",
        status: "waiting",
        minPlayers: 6,
        maxPlayers: 6,
        config: JSON.stringify({
          modelRouting: {
            overrides: {
              [infSeatId]: { catalogId: "anthropic:claude-opus-5-5" },
              "other-seat": { catalogId: "openai:gpt-6.2-sol" },
            },
          },
        }),
      },
      {
        id: wwGameId,
        slug: `r1-ww-${wwGameId.slice(0, 6)}`,
        gameKind: "werewolf",
        status: "waiting",
        minPlayers: 6,
        maxPlayers: 6,
        config: JSON.stringify({
          modelRouting: {
            overrides: {
              [wwSeatId]: { catalogId: "anthropic:claude-opus-5-5" },
            },
          },
        }),
      },
    ]);
    await db.insert(schema.gamePlayers).values({
      id: infSeatId,
      gameId: infGameId,
      userId: victim.id,
      agentProfileId: victimAgent.profile.id,
      persona: JSON.stringify({ name: "OverrideVictim", personality: "Test" }),
      agentConfig: "{}",
    });
    await db.insert(schema.werewolfLobbySeats).values({
      id: wwSeatId,
      gameId: wwGameId,
      agentProfileId: victimAgent.profile.id,
    });

    await db.transaction((tx) =>
      banAccountInTransaction(tx, {
        userId: victim.id,
        actorId: admin.id,
        reason: "Testing override strip",
      }),
    );

    const [infAfter] = await db.select().from(schema.games).where(eq(schema.games.id, infGameId));
    const [wwAfter] = await db.select().from(schema.games).where(eq(schema.games.id, wwGameId));
    expect(JSON.parse(infAfter!.config).modelRouting.overrides).toEqual({
      "other-seat": { catalogId: "openai:gpt-6.2-sol" },
    });
    expect(JSON.parse(wwAfter!.config).modelRouting?.overrides?.[wwSeatId]).toBeUndefined();

    // F-009: Ban then delete -> unban must reject with 409 and keep wallet paused
    await deleteAccount(db, victim.id);
    await expect(
      db.transaction((tx) =>
        unbanAccountInTransaction(tx, { userId: victim.id, actorId: admin.id }),
      ),
    ).rejects.toThrow("Deleted accounts cannot be unbanned");
    expect((await readHouseCreditWallet(db, victim.id)).paused).toBe(true);

    // F-002: Stripe mode mismatch keeps stripe_subscription task pending with target intact
    await db.delete(schema.accountDeletionTasks);
    await db.insert(schema.accountDeletionTasks).values({
      userId: victim.id,
      provider: "stripe_subscription",
      target: "live:sub_live_mismatch_1",
    });
    const prevStripeKey = process.env.STRIPE_SECRET_KEY;
    process.env.STRIPE_SECRET_KEY = "sk_test_mismatch_check";
    try {
      expect(await processAccountDeletionTask(db)).toBe(true);
    } finally {
      if (prevStripeKey === undefined) delete process.env.STRIPE_SECRET_KEY;
      else process.env.STRIPE_SECRET_KEY = prevStripeKey;
    }
    const [mismatchTask] = await db
      .select()
      .from(schema.accountDeletionTasks)
      .where(eq(schema.accountDeletionTasks.provider, "stripe_subscription"));
    expect(mismatchTask?.completedAt).toBeNull();
    expect(mismatchTask?.target).toBe("live:sub_live_mismatch_1");
    expect(mismatchTask?.attempts).toBe(1);

    // F-010, F-011, F-012, F-013, F-014, F-021: Windowing by fulfillment/settlement, live holds,
    // failed customer hold-release-cogs attribution, unpriced suppression, order-invariant refunds,
    // and millicredit precision
    const now = new Date();
    const fiveDaysAgo = new Date(now.getTime() - 5 * 24 * 3_600_000);
    const oneHourAgo = new Date(now.getTime() - 3_600_000);

    const [packItem] = await db
      .select({ id: schema.billingCatalogItems.id })
      .from(schema.billingCatalogItems)
      .where(eq(schema.billingCatalogItems.catalogKey, "credit_pack_500"))
      .limit(1);

    // Checkout created 5d ago, fulfilled 1h ago -> MUST appear in 24h window
    await db.insert(schema.billingCheckoutOperations).values({
      id: `chk_f010_${randomUUID()}`,
      userId: host.id,
      stripeMode: "test",
      idempotencyKey: `idem_f010_${randomUUID()}`,
      catalogItemId: packItem!.id,
      kind: "credit_pack",
      expectedAmountCents: 500,
      expectedCurrency: "usd",
      creditsGranted: 500,
      requestParams: {
        catalogItemId: packItem!.id,
        catalogKey: "credit_pack_500",
        kind: "credit_pack",
        stripePriceId: "price_1UlxCZ2QlHmoCOWyATYMSGR6",
        stripeCustomerId: "cus_f010_test",
        successUrl: "http://localhost:3001/billing?checkout=success",
        cancelUrl: "http://localhost:3001/billing?checkout=canceled",
        managedPaymentsEnabled: true,
        integrationIdentifier: STRIPE_INTEGRATION_IDENTIFIER,
      },
      status: "completed",
      createdAt: fiveDaysAgo.toISOString(),
      fulfilledAt: oneHourAgo.toISOString(),
      updatedAt: oneHourAgo.toISOString(),
    });

    // Live gameplay reservation created 5d ago -> MUST remain in credits.reservedCredits under 24h
    await db.insert(schema.creditReservations).values({
      id: `res_f011_${randomUUID()}`,
      userId: host.id,
      reason: "custom_game_host",
      totalCredits: 150,
      monthlyDebited: 0,
      purchasedDebited: 150,
      monthlyDebitedMillicredits: 0,
      purchasedDebitedMillicredits: 150_000,
      state: "reserved",
      createdAt: fiveDaysAgo.toISOString(),
    });

    // Refund-before-debit (F-014), failed customer hold-release-cogs (F-012), unpriced entry (F-013),
    // and two 400mc admin entries (F-021)
    await db.insert(schema.creditLedgerEntries).values([
      {
        userId: host.id,
        operationKind: "visual_scene",
        targetId: "f014-refund-first",
        entryType: "refund",
        providerCostMicrousd: null,
        billedMillicredits: 10_000,
        pricingSource: "visual_pricing",
        createdAt: oneHourAgo,
      },
      {
        userId: host.id,
        operationKind: "visual_scene",
        targetId: "f014-debit-second",
        entryType: "debit",
        providerCostMicrousd: 50_000,
        billedMillicredits: 20_000,
        pricingSource: "visual_pricing",
        createdAt: oneHourAgo,
      },
      {
        userId: host.id,
        operationKind: "audio_track",
        targetId: "f012-failed-upgrade",
        entryType: "admin_telemetry",
        idempotencyKey: `hold-release-cogs:${randomUUID()}`,
        providerCostMicrousd: 120_000,
        billedMillicredits: 0,
        pricingSource: "audio_pricing",
        createdAt: oneHourAgo,
      },
      {
        userId: host.id,
        operationKind: "visual_scene",
        targetId: "f013-unpriced-partial",
        entryType: "debit",
        // F-024: partially priced rollup retains a known $0.12 subtotal alongside unpriced=true
        providerCostMicrousd: 120_000,
        billedMillicredits: 15_000,
        unpriced: true,
        pricingSource: "visual_pricing",
        createdAt: oneHourAgo,
      },
      {
        userId: admin.id,
        operationKind: "episode_name",
        targetId: "f021-frac-1",
        entryType: "admin_telemetry",
        providerCostMicrousd: 1_000,
        billedMillicredits: 400,
        pricingSource: "episode_pricing",
        createdAt: oneHourAgo,
      },
      {
        userId: admin.id,
        operationKind: "house_cut",
        targetId: "f021-frac-2",
        entryType: "admin_telemetry",
        providerCostMicrousd: 1_000,
        billedMillicredits: 400,
        pricingSource: "cut_pricing",
        createdAt: oneHourAgo,
      },
    ]);

    const mRes = await app.request("/api/admin/billing/margin?window=24h", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(mRes.status).toBe(200);
    const mBody = (await mRes.json()) as {
      checkouts: { grossRevenueCents: number };
      credits: { reservedCredits: number };
      production: {
        userPaidNetCredits: number;
        userPaidNetMillicredits: number;
        userPaidProviderCostUsd: number;
        userPaidGrossMarginUsd: number | null;
        userPaidGrossMarginPct: number | null;
        userPaidUnpricedCount: number;
        adminMeteredMillicredits: number;
        adminMeteredProviderCostUsd: number;
      };
    };
    expect(mBody.checkouts.grossRevenueCents).toBe(500);
    expect(mBody.credits.reservedCredits).toBe(150);
    // 20k debit - 10k refund + 15k unpriced debit = 25k mc = 25 cr (order-invariant!)
    expect(mBody.production.userPaidNetMillicredits).toBe(25_000);
    expect(mBody.production.userPaidNetCredits).toBe(25);
    // $0.05 debit COGS + $0.12 failed customer hold-release-cogs + $0.12 partial unpriced subtotal = $0.29 (F-024)
    expect(mBody.production.userPaidProviderCostUsd).toBe(0.29);
    expect(mBody.production.userPaidUnpricedCount).toBe(1);
    expect(mBody.production.userPaidGrossMarginUsd).toBeNull();
    expect(mBody.production.userPaidGrossMarginPct).toBeNull();
    expect(mBody.production.adminMeteredMillicredits).toBe(800);
    expect(mBody.production.adminMeteredProviderCostUsd).toBe(0.002);
  });

  test("Codex R2 concurrency (F-003 & F-023): ban retries inside savepoint when a concurrent paid join admits a new waiting lobby and completes without deadlock", async () => {
    await seedRBAC(db);
    const admin = await seedUser("r2-conc-admin");
    const target = await seedUser("r2-conc-target");
    const [adminRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, "admin"));
    await db.insert(schema.userRoles).values({
      userId: admin.id,
      roleId: adminRole!.id,
      grantedBy: admin.id,
    });

    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        ledgerId: `r2-conc-grant-${randomUUID()}`,
        userId: target.id,
        credits: 500,
        description: "Fund concurrent ban target",
      });
    });

    const targetAgent = await createOwnedAgentProfile(db, { userId: target.id }, {
      name: "ConcurrentTarget",
      personality: "Tests concurrent paid join vs ban.",
    });

    const gameAId = `0000-r2-game-a-${randomUUID().slice(0, 8)}`;
    const gameBId = `ffff-r2-game-b-${randomUUID().slice(0, 8)}`;
    const seatAId = randomUUID();
    const seatBId = randomUUID();

    await db.insert(schema.games).values([
      {
        id: gameAId,
        slug: `r2-a-${gameAId.slice(-6)}`,
        gameKind: "influence",
        status: "waiting",
        minPlayers: 6,
        maxPlayers: 6,
        config: "{}",
      },
      {
        id: gameBId,
        slug: `r2-b-${gameBId.slice(-6)}`,
        gameKind: "werewolf",
        status: "waiting",
        minPlayers: 6,
        maxPlayers: 6,
        config: "{}",
      },
    ]);

    // Existing paid seat in game A before the race starts
    await db.insert(schema.gamePlayers).values({
      id: seatAId,
      gameId: gameAId,
      userId: target.id,
      agentProfileId: targetAgent.profile.id,
      persona: JSON.stringify({ name: "ConcurrentTarget", personality: "Test" }),
      agentConfig: "{}",
    });
    await db.transaction((tx) =>
      reserveFrontierSeatOnJoinInTransaction(tx, {
        gameId: gameAId,
        seatId: seatAId,
        userId: target.id,
        agentProfileId: targetAgent.profile.id,
        gameKind: "influence",
        maxPlayers: 6,
        config: {},
        modelPreference: { catalogId: "anthropic:claude-opus-5-5" },
        authorizedFrontierCredits: 45,
      }),
    );

    // Coordinate tx1 (concurrent paid join into game B holding game B -> agent_profile -> wallet)
    // with tx2 (ban discovering game A, blocking on agent_profile, then retrying via savepoint to catch game B).
    let signalJoinLockedProfile!: () => void;
    const joinLockedProfile = new Promise<void>((resolve) => {
      signalJoinLockedProfile = resolve;
    });
    let allowJoinToCommit!: () => void;
    const waitForBanToBlock = new Promise<void>((resolve) => {
      allowJoinToCommit = resolve;
    });

    let joinBackendPid = 0;
    const joinPromise = db.transaction(async (tx) => {
      const [pidRow] = await tx.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid()::int AS pid`,
      );
      joinBackendPid = pidRow!.pid;
      // Exact roster-admission lock order: game B -> agent_profile -> credit_account
      await tx
        .select()
        .from(schema.games)
        .where(eq(schema.games.id, gameBId))
        .for("update");
      await tx
        .select()
        .from(schema.agentProfiles)
        .where(eq(schema.agentProfiles.id, targetAgent.profile.id))
        .for("update");
      signalJoinLockedProfile();
      await waitForBanToBlock;

      await tx.insert(schema.werewolfLobbySeats).values({
        id: seatBId,
        gameId: gameBId,
        agentProfileId: targetAgent.profile.id,
        modelPreference: { catalogId: "anthropic:claude-opus-5-5" },
        authorizedFrontierCredits: 45,
      });
      await reserveFrontierSeatOnJoinInTransaction(tx, {
        gameId: gameBId,
        seatId: seatBId,
        userId: target.id,
        agentProfileId: targetAgent.profile.id,
        gameKind: "werewolf",
        maxPlayers: 6,
        config: {},
        modelPreference: { catalogId: "anthropic:claude-opus-5-5" },
        authorizedFrontierCredits: 45,
      });
    });

    await joinLockedProfile;
    expect(joinBackendPid).toBeGreaterThan(0);

    const banPromise = db.transaction((tx) =>
      banAccountInTransaction(tx, {
        userId: target.id,
        actorId: admin.id,
        reason: "Concurrent ban test",
      }),
    );

    // Deterministically observe that the ban transaction has completed initial discovery,
    // locked game A, and is actively blocked waiting on the join transaction's profile lock
    // before releasing the join so the savepoint rediscovery & retry path is guaranteed to run.
    let banObservedBlocked = false;
    try {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const blockedRows = await db.execute<{ pid: number }>(sql`
          SELECT pid::int AS pid
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND pid <> ${joinBackendPid}
            AND ${joinBackendPid} = ANY(pg_blocking_pids(pid))
        `);
        if (blockedRows.length > 0) {
          banObservedBlocked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    } finally {
      allowJoinToCommit();
    }
    await Promise.all([joinPromise, banPromise]);
    expect(banObservedBlocked).toBe(true);

    // Both game A and the concurrently admitted game B seats must be removed and both reservations refunded
    expect(
      await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.id, seatAId)),
    ).toHaveLength(0);
    expect(
      await db.select().from(schema.werewolfLobbySeats).where(eq(schema.werewolfLobbySeats.id, seatBId)),
    ).toHaveLength(0);
    const openReservations = await db
      .select()
      .from(schema.creditReservations)
      .where(
        and(
          eq(schema.creditReservations.userId, target.id),
          eq(schema.creditReservations.state, "reserved"),
        ),
      );
    expect(openReservations).toHaveLength(0);
    const finalWallet = await readHouseCreditWallet(db, target.id);
    expect(finalWallet.paused).toBe(true);
    expect(finalWallet.purchasedGrant).toBe(500);
  });

  test("POST /api/webhooks/stripe verifies signature and livemode before waking serverless Aurora and returns 503 on transient wake errors", async () => {
    let wakeProbeCalls = 0;
    let directDbAccessCalls = 0;
    let shouldFailWake = false;

    const instrumentedWakeDb = {
      execute: async () => {
        wakeProbeCalls += 1;
        if (shouldFailWake) {
          const err = new Error("connect ECONNREFUSED 127.0.0.1:5432") as Error & { code?: string };
          err.code = "ECONNREFUSED";
          throw err;
        }
        return [{ "?column?": 1 }];
      },
    } as unknown as DrizzleDB;

    const wakeController = createDatabaseWakeController(instrumentedWakeDb, {
      enabled: true,
      maxWaitMs: 10,
      initialDelayMs: 1,
      maxDelayMs: 2,
      sleep: async () => undefined,
      onWakeEvent: () => undefined,
    });

    const instrumentedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select" || prop === "insert" || prop === "update" || prop === "delete" || prop === "transaction" || prop === "execute") {
          directDbAccessCalls += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const fullApp = new Hono();
    fullApp.use("*", wakeController.middleware);
    fullApp.route(
      "/",
      createBillingRoutes(instrumentedDb, {
        stripeClient: mock.client,
        resolveConfig: () => ({
          configured: true,
          webhookConfigured: true,
          secretKey: "sk_test_mock",
          webhookSecret: TEST_WEBHOOK_SECRET,
          mode: "test",
        }),
        resolveWebBaseUrl: () => "http://localhost:3001",
        ensureDatabaseReady: wakeController.ensureReady,
        onDatabaseWakeFailure: wakeController.invalidate,
      }),
    );

    // 1. Missing signature -> 400 with zero middleware probes and zero DB queries
    const missingSigRes = await fullApp.request("http://localhost/api/webhooks/stripe", {
      method: "POST",
      body: JSON.stringify({ id: "evt_missing_sig" }),
    });
    expect(missingSigRes.status).toBe(400);
    expect(wakeProbeCalls).toBe(0);
    expect(directDbAccessCalls).toBe(0);

    // 2. Forged signature -> 400 with zero middleware probes and zero DB queries
    const forgedSigRes = await fullApp.request("http://localhost/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": "t=1700000000,v1=deadbeef" },
      body: JSON.stringify({ id: "evt_forged_sig" }),
    });
    expect(forgedSigRes.status).toBe(400);
    expect(wakeProbeCalls).toBe(0);
    expect(directDbAccessCalls).toBe(0);

    // 3. Valid signature but wrong livemode -> 400 with zero middleware probes and zero DB queries
    const wrongMode = await mock.signWebhook({
      id: `evt_wrong_mode_${randomUUID()}`,
      type: "customer.created",
      livemode: true,
      data: { object: { id: "cus_live_123" } },
    });
    const wrongModeRes = await fullApp.request("http://localhost/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": wrongMode.signature },
      body: wrongMode.payload,
    });
    expect(wrongModeRes.status).toBe(400);
    expect(wakeProbeCalls).toBe(0);
    expect(directDbAccessCalls).toBe(0);

    // 4. Valid signature + matching mode during Aurora cold-start -> 503 database_waking (with retry headers) and no event persisted
    shouldFailWake = true;
    const validEventId = `evt_valid_wake_${randomUUID()}`;
    const validEvent = await mock.signWebhook({
      id: validEventId,
      type: "customer.created",
      livemode: false,
      data: { object: { id: "cus_test_123" } },
    });
    const wakingRes = await fullApp.request("http://localhost/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": validEvent.signature },
      body: validEvent.payload,
    });
    expect(wakingRes.status).toBe(503);
    expect(wakeProbeCalls).toBeGreaterThanOrEqual(1);
    expect(directDbAccessCalls).toBe(0);
    expect(wakingRes.headers.get("X-House-Db-State")).toBe("waking");
    expect(Number(wakingRes.headers.get("Retry-After"))).toBeGreaterThan(0);
    const wakingBody = (await wakingRes.json()) as { code?: string; retryable?: boolean };
    expect(wakingBody.code).toBe("database_waking");
    expect(wakingBody.retryable).toBe(true);
    expect(
      await db
        .select()
        .from(schema.billingWebhookEvents)
        .where(eq(schema.billingWebhookEvents.stripeEventId, validEventId)),
    ).toHaveLength(0);

    // 5. Retry once Aurora wakes -> 200 processed=true, duplicate=false, X-House-Db-State=woken, event persisted
    shouldFailWake = false;
    const probesBeforeRetry = wakeProbeCalls;
    const okRes = await fullApp.request("http://localhost/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": validEvent.signature },
      body: validEvent.payload,
    });
    expect(okRes.status).toBe(200);
    expect(wakeProbeCalls).toBe(probesBeforeRetry + 1);
    expect(directDbAccessCalls).toBeGreaterThan(0);
    expect(okRes.headers.get("X-House-Db-State")).toBe("woken");
    const okBody = (await okRes.json()) as {
      received?: boolean;
      processed?: boolean;
      duplicate?: boolean;
      eventId?: string;
    };
    expect(okBody).toMatchObject({
      received: true,
      processed: true,
      duplicate: false,
      eventId: validEventId,
    });
    expect(
      await db
        .select()
        .from(schema.billingWebhookEvents)
        .where(eq(schema.billingWebhookEvents.stripeEventId, validEventId)),
    ).toHaveLength(1);

    // 6. Positive control: non-deferred neighboring billing route triggers proactive wake middleware when cold
    wakeController.invalidate();
    const probesBeforeCatalog = wakeProbeCalls;
    const catalogRes = await fullApp.request("http://localhost/api/billing/catalog", {
      method: "GET",
    });
    expect(catalogRes.status).toBe(200);
    expect(wakeProbeCalls).toBe(probesBeforeCatalog + 1);
  });

  test("resolveStripeRuntimeConfig detects live mode for both sk_live_ and rk_live_ keys", () => {
    expect(
      resolveStripeRuntimeConfig({
        STRIPE_SECRET_KEY: "sk_live_example",
        STRIPE_WEBHOOK_SECRET: "whsec_live",
      }),
    ).toMatchObject({ configured: true, webhookConfigured: true, mode: "live" });
    expect(
      resolveStripeRuntimeConfig({
        STRIPE_SECRET_KEY: "rk_live_example",
        STRIPE_WEBHOOK_SECRET: "whsec_live",
      }),
    ).toMatchObject({ configured: true, webhookConfigured: true, mode: "live" });
    expect(
      resolveStripeRuntimeConfig({
        STRIPE_SECRET_KEY: "rk_test_example",
        STRIPE_WEBHOOK_SECRET: "whsec_test",
      }),
    ).toMatchObject({ configured: true, webhookConfigured: true, mode: "test" });
    expect(
      resolveStripeRuntimeConfig({
        STRIPE_SECRET_KEY: "sk_test_example",
      }),
    ).toMatchObject({ configured: true, webhookConfigured: false, mode: "test" });
    expect(resolveStripeRuntimeConfig({})).toMatchObject({
      configured: false,
      webhookConfigured: false,
      mode: "test",
    });
  });

  test("PR Preflight regressions: F-001 past_due block, F-002 unrecognized sub ignored, F-003 webhookConfigured gate, F-008 interval/currency sync, F-014/F-015 wallet fields, G-SEC-003 stale open reconcile, G-SEC-007 grant conflict", async () => {
    const user = await seedUser("preflight-reg");
    const otherUser = await seedUser("preflight-other");
    const token = user.token;

    // Seed active + historical grandfathered subscription catalog rows (replacing default beforeEach seed)
    await db.delete(schema.billingCatalogItems);
    await db.insert(schema.billingCatalogItems).values([
      {
        id: "test:price_gm_old",
        catalogKey: "game_master_monthly",
        stripeMode: "test",
        kind: "subscription",
        planId: "game_master",
        name: "Game Master Pass (Grandfathered)",
        description: "Legacy $15/mo rate",
        stripeProductId: "prod_gm_house",
        stripePriceId: "price_gm_old",
        unitAmountCents: 1500,
        currency: "usd",
        creditsGranted: 1900,
        rolloverCapMultiplier: 2,
        activeForCheckout: false,
        sortOrder: 10,
      },
      {
        id: "test:price_gm_new",
        catalogKey: "game_master_monthly",
        stripeMode: "test",
        kind: "subscription",
        planId: "game_master",
        name: "Game Master Pass",
        description: "Current $19/mo rate",
        stripeProductId: "prod_gm_house",
        stripePriceId: "price_gm_new",
        unitAmountCents: 1900,
        currency: "usd",
        creditsGranted: 1900,
        rolloverCapMultiplier: 2,
        activeForCheckout: true,
        sortOrder: 10,
      },
    ]);

    // F-003: Checkout rejects with 503 when webhookSecret is missing, while portal remains accessible
    const noWebhookApp = createBillingRoutes(db, {
      stripeClient: mock.client,
      resolveConfig: () => ({
        configured: true,
        webhookConfigured: false,
        secretKey: "sk_test_mock",
        webhookSecret: null,
        mode: "test",
      }),
      resolveWebBaseUrl: () => "http://localhost:3001",
    });
    const catalogRes = await noWebhookApp.request("http://localhost/api/billing/catalog");
    expect(catalogRes.status).toBe(200);
    expect(await catalogRes.json()).toMatchObject({
      stripeConfigured: true,
      checkoutConfigured: false,
    });
    const blockedSubRes = await noWebhookApp.request(
      "http://localhost/api/billing/checkout/subscription",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ catalogKey: "game_master_monthly" }),
      },
    );
    expect(blockedSubRes.status).toBe(503);
    expect(mock.createdCheckoutCalls).toHaveLength(0);

    // F-008: Catalog sync rejects non-USD, yearly, and multi-month subscription prices
    mock.setActiveProducts([
      {
        id: "prod_eur",
        object: "product",
        active: true,
        livemode: false,
        name: "EUR Pack",
        description: "Non-USD",
        metadata: { app: "the-house", catalog_key: "credit_pack_eur", kind: "credit_pack", credits: "500" },
        default_price: {
          id: "price_eur",
          object: "price",
          active: true,
          currency: "eur",
          unit_amount: 500,
          recurring: null,
        },
      } as unknown as Stripe.Product,
      {
        id: "prod_yearly",
        object: "product",
        active: true,
        livemode: false,
        name: "Yearly Pass",
        description: "Wrong interval",
        metadata: { app: "the-house", catalog_key: "gm_yearly", kind: "subscription", credits: "1900" },
        default_price: {
          id: "price_yearly",
          object: "price",
          active: true,
          currency: "usd",
          unit_amount: 19000,
          recurring: { interval: "year", interval_count: 1 },
        },
      } as unknown as Stripe.Product,
      {
        id: "prod_gm_house",
        object: "product",
        active: true,
        livemode: false,
        name: "Game Master Pass",
        description: "Monthly USD",
        metadata: { app: "the-house", catalog_key: "game_master_monthly", kind: "subscription", credits: "1900" },
        default_price: {
          id: "price_gm_new",
          object: "price",
          active: true,
          currency: "usd",
          unit_amount: 1900,
          recurring: { interval: "month", interval_count: 1 },
        },
      } as unknown as Stripe.Product,
    ]);
    const syncRes = await syncBillingCatalogFromStripe(db, mock.client, "test");
    expect(syncRes.syncedCount).toBe(1);
    expect(syncRes.skippedProducts.length).toBe(2);

    // F-002: Unrecognized Stripe subscription product on a mapped customer does NOT grant entitlement
    await db.insert(schema.billingCustomers).values({
      userId: user.id,
      stripeMode: "test",
      stripeCustomerId: "cus_mapped_preflight",
    });
    const unrelatedSubId = "sub_unrelated_product";
    mock.subscriptionsById.set(unrelatedSubId, {
      id: unrelatedSubId,
      object: "subscription",
      customer: "cus_mapped_preflight",
      status: "active",
      cancel_at_period_end: false,
      cancel_at: null,
      canceled_at: null,
      metadata: { app: "other-product", userId: user.id },
      items: {
        object: "list",
        data: [
          {
            current_period_start: Math.floor(Date.now() / 1000),
            current_period_end: Math.floor(Date.now() / 1000) + 2_592_000,
            price: { id: "price_unrelated_999", product: "prod_unrelated_999" },
          },
        ],
      },
    } as unknown as Stripe.Subscription);
    const unrelatedEvent = await mock.signWebhook({
      id: `evt_unrelated_${randomUUID()}`,
      type: "customer.subscription.created",
      livemode: false,
      data: { object: { id: unrelatedSubId } },
    });
    const unrelatedRes = await app.request("http://localhost/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": unrelatedEvent.signature },
      body: unrelatedEvent.payload,
    });
    expect(unrelatedRes.status).toBe(200);
    const walletAfterUnrelated = await app.request("http://localhost/api/billing/wallet", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const walletJson = (await walletAfterUnrelated.json()) as {
      entitlements: { gameMasterActive: boolean };
      subscription: Record<string, unknown> | null;
    };
    expect(walletJson.entitlements.gameMasterActive).toBe(false);
    expect(walletJson.subscription).toBeNull();

    // F-015 & G-SEC-011: Grandfathered subscription exposes its actual historical rate ($15) and hides customerId/userId
    await db.insert(schema.billingSubscriptions).values({
      stripeSubscriptionId: "sub_grandfathered_15",
      userId: user.id,
      stripeMode: "test",
      stripeCustomerId: "cus_mapped_preflight",
      stripeProductId: "prod_gm_house",
      stripePriceId: "price_gm_old",
      planId: "game_master",
      status: "active",
      cancelAtPeriodEnd: false,
    });
    const gfWalletRes = await app.request("http://localhost/api/billing/wallet", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const gfWallet = (await gfWalletRes.json()) as {
      subscription: Record<string, unknown> | null;
    };
    expect(gfWallet.subscription?.unitAmountCents).toBe(1500);
    expect(gfWallet.subscription?.currency).toBe("usd");
    expect(gfWallet.subscription?.stripeCustomerId).toBeUndefined();
    expect(gfWallet.subscription?.userId).toBeUndefined();

    // F-001: past_due subscription blocks purchasing a second recurring subscription
    await db
      .update(schema.billingSubscriptions)
      .set({ status: "past_due" })
      .where(eq(schema.billingSubscriptions.stripeSubscriptionId, "sub_grandfathered_15"));
    const pastDueCheckoutRes = await app.request(
      "http://localhost/api/billing/checkout/subscription",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ catalogKey: "game_master_monthly" }),
      },
    );
    expect(pastDueCheckoutRes.status).toBe(409);

    // G-SEC-003: Stale past-TTL open subscription checkout reconciles against Stripe & unblocks user
    await db
      .update(schema.billingSubscriptions)
      .set({ status: "canceled" })
      .where(eq(schema.billingSubscriptions.stripeSubscriptionId, "sub_grandfathered_15"));
    const staleOpenSessionId = "cs_test_stale_open_1";
    const pastExpiryIso = new Date(Date.now() - 60_000).toISOString();
    mock.sessionsById.set(staleOpenSessionId, {
      id: staleOpenSessionId,
      object: "checkout.session",
      status: "expired",
      payment_status: "unpaid",
      customer: "cus_mapped_preflight",
    } as unknown as Stripe.Checkout.Session);
    await db.insert(schema.billingCheckoutOperations).values({
      id: randomUUID(),
      userId: user.id,
      stripeMode: "test",
      idempotencyKey: "stale-open-sub-key",
      catalogItemId: "test:price_gm_new",
      kind: "subscription",
      expectedAmountCents: 1900,
      expectedCurrency: "usd",
      creditsGranted: 1900,
      requestParams: {
        catalogItemId: "test:price_gm_new",
        catalogKey: "game_master_monthly",
        kind: "subscription",
        stripePriceId: "price_gm_new",
        stripeCustomerId: "cus_mapped_preflight",
        successUrl: "http://localhost:3001/billing?checkout=success",
        cancelUrl: "http://localhost:3001/billing?checkout=canceled",
        integrationIdentifier: STRIPE_INTEGRATION_IDENTIFIER,
        managedPaymentsEnabled: true,
        stripeSessionExpiresAt: pastExpiryIso,
      },
      status: "open",
      stripeSessionId: staleOpenSessionId,
      stripeSessionUrl: "https://checkout.stripe.com/stale",
      createdAt: new Date(Date.now() - 25 * 3_600_000).toISOString(),
      updatedAt: new Date(Date.now() - 25 * 3_600_000).toISOString(),
    });
    const recoveredCheckoutRes = await app.request(
      "http://localhost/api/billing/checkout/subscription",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          catalogKey: "game_master_monthly",
          idempotencyKey: "fresh-sub-after-stale",
        }),
      },
    );
    expect(recoveredCheckoutRes.status).toBe(200);

    // G-SEC-007: Reusing grant idempotency key for a different user or credit amount throws 409
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        ledgerId: "admin-grant:shared-ticket-1",
        userId: user.id,
        credits: 100,
        entryType: "admin_grant",
        description: "Support grant",
      });
    });
    await expect(
      db.transaction(async (tx) => {
        await grantPurchasedCredits(tx, {
          ledgerId: "admin-grant:shared-ticket-1",
          userId: otherUser.id,
          credits: 100,
          entryType: "admin_grant",
          description: "Support grant",
        });
      }),
    ).rejects.toThrow("idempotency key was reused");
    await expect(
      db.transaction(async (tx) => {
        await grantPurchasedCredits(tx, {
          ledgerId: "admin-grant:shared-ticket-1",
          userId: user.id,
          credits: 250,
          entryType: "admin_grant",
          description: "Support grant",
        });
      }),
    ).rejects.toThrow("idempotency key was reused");
  });

  test("Round 2 Codex regressions: F-002 tracked sub switched to unknown price revokes entitlement, F-016 ban/unban remotely expires open checkout, F-017/F-018 cancel+resubscribe never revives expired monthly reservations or overstates refunded credits", async () => {
    // 1. F-002 & F-027: Tracked active House sub switched to an unrecognized Stripe price revokes entitlement & expires allowance,
    //    preserves Stripe live status ("active") so duplicate checkout & remote deletion cancellation remain active,
    //    and reconciles cleanly if switched back to a recognized House price.
    const [gmCatalog] = await db
      .select()
      .from(schema.billingCatalogItems)
      .where(
        and(
          eq(schema.billingCatalogItems.stripeMode, "test"),
          eq(schema.billingCatalogItems.catalogKey, "game_master_monthly"),
          eq(schema.billingCatalogItems.activeForCheckout, true),
        ),
      );
    expect(gmCatalog).toBeDefined();
    const f002User = await seedUser("r2-f002");
    await db.insert(schema.billingCustomers).values({
      userId: f002User.id,
      stripeMode: "test",
      stripeCustomerId: "cus_r2_f002",
    });
    await db.insert(schema.billingSubscriptions).values({
      stripeSubscriptionId: "sub_r2_switched",
      userId: f002User.id,
      stripeMode: "test",
      stripeCustomerId: "cus_r2_f002",
      stripeProductId: gmCatalog!.stripeProductId,
      stripePriceId: gmCatalog!.stripePriceId,
      planId: "game_master",
      status: "active",
      cancelAtPeriodEnd: false,
    });
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "sub-period:sub_r2_switched:1",
        userId: f002User.id,
        monthlyGrant: 1900,
        rolloverCapMultiplier: 2,
        description: "Initial Pass allowance",
      });
    });
    mock.subscriptionsById.set("sub_r2_switched", {
      id: "sub_r2_switched",
      object: "subscription",
      customer: "cus_r2_f002",
      status: "active",
      cancel_at_period_end: false,
      cancel_at: null,
      canceled_at: null,
      metadata: { userId: f002User.id },
      items: {
        object: "list",
        data: [
          {
            current_period_start: Math.floor(Date.now() / 1000),
            current_period_end: Math.floor(Date.now() / 1000) + 2_592_000,
            price: { id: "price_unknown_other_app", product: "prod_unknown_other_app" },
          },
        ],
      },
    } as unknown as Stripe.Subscription);
    const switchedEvt = await mock.signWebhook({
      id: `evt_r2_switch_${randomUUID()}`,
      type: "customer.subscription.updated",
      livemode: false,
      data: { object: { id: "sub_r2_switched" } },
    });
    const switchedRes = await app.request("http://localhost/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": switchedEvt.signature },
      body: switchedEvt.payload,
    });
    expect(switchedRes.status).toBe(200);
    const f002WalletAfter = await readHouseCreditWallet(db, f002User.id);
    expect(f002WalletAfter.monthlyBalance).toBe(0);
    const [f002SubAfter] = await db
      .select({ status: schema.billingSubscriptions.status, planId: schema.billingSubscriptions.planId })
      .from(schema.billingSubscriptions)
      .where(eq(schema.billingSubscriptions.stripeSubscriptionId, "sub_r2_switched"));
    // F-027: Preserves Stripe's real live status ("active") while revoking local entitlement via planId="unrecognized"
    expect(f002SubAfter?.status).toBe("active");
    expect(f002SubAfter?.planId).toBe("unrecognized");
    const f002SummaryUnrec = await app.request("http://localhost/api/billing/wallet", {
      headers: { Authorization: `Bearer ${f002User.token}` },
    });
    expect(((await f002SummaryUnrec.json()) as { entitlements: { gameMasterActive: boolean } }).entitlements.gameMasterActive).toBe(false);
    // Duplicate subscription checkout remains blocked while Stripe still bills the live subscription
    const f002DupCheckout = await app.request("http://localhost/api/billing/checkout/subscription", {
      method: "POST",
      headers: { Authorization: `Bearer ${f002User.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ catalogKey: "game_master_monthly", idempotencyKey: "f027-dup-check" }),
    });
    expect(f002DupCheckout.status).toBe(409);
    // Switching back to a recognized House price restores entitlement cleanly (not blocked by monotonic canceled guard)
    mock.subscriptionsById.set("sub_r2_switched", {
      id: "sub_r2_switched",
      object: "subscription",
      customer: "cus_r2_f002",
      status: "active",
      cancel_at_period_end: false,
      cancel_at: null,
      canceled_at: null,
      metadata: { userId: f002User.id },
      items: {
        object: "list",
        data: [
          {
            current_period_start: Math.floor(Date.now() / 1000),
            current_period_end: Math.floor(Date.now() / 1000) + 2_592_000,
            price: { id: gmCatalog!.stripePriceId, product: gmCatalog!.stripeProductId },
          },
        ],
      },
    } as unknown as Stripe.Subscription);
    const restoredEvt = await mock.signWebhook({
      id: `evt_r2_restore_${randomUUID()}`,
      type: "customer.subscription.updated",
      livemode: false,
      data: { object: { id: "sub_r2_switched" } },
    });
    expect(
      (
        await app.request("http://localhost/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": restoredEvt.signature },
          body: restoredEvt.payload,
        })
      ).status,
    ).toBe(200);
    const f002SummaryRestored = await app.request("http://localhost/api/billing/wallet", {
      headers: { Authorization: `Bearer ${f002User.token}` },
    });
    expect(((await f002SummaryRestored.json()) as { entitlements: { gameMasterActive: boolean } }).entitlements.gameMasterActive).toBe(true);

    // F-029: After returning to recognized plan, receiving a new monthly grant, and switching back
    // to the SAME unknown price a second time, the newly granted monthly credits MUST expire again!
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "sub-period:sub_r2_switched:2",
        userId: f002User.id,
        monthlyGrant: 1900,
        rolloverCapMultiplier: 2,
        description: "Second Pass allowance after restoration",
      });
    });
    expect((await readHouseCreditWallet(db, f002User.id)).monthlyBalance).toBe(1900);
    mock.subscriptionsById.set("sub_r2_switched", {
      id: "sub_r2_switched",
      object: "subscription",
      customer: "cus_r2_f002",
      status: "active",
      cancel_at_period_end: false,
      cancel_at: null,
      canceled_at: null,
      metadata: { userId: f002User.id },
      items: {
        object: "list",
        data: [
          {
            current_period_start: Math.floor(Date.now() / 1000),
            current_period_end: Math.floor(Date.now() / 1000) + 2_592_000,
            price: { id: "price_unknown_other_app", product: "prod_unknown_other_app" },
          },
        ],
      },
    } as unknown as Stripe.Subscription);
    const secondSwitchEvt = await mock.signWebhook({
      id: `evt_r4_switch2_${randomUUID()}`,
      type: "customer.subscription.updated",
      livemode: false,
      data: { object: { id: "sub_r2_switched" } },
    });
    expect(
      (
        await app.request("http://localhost/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": secondSwitchEvt.signature },
          body: secondSwitchEvt.payload,
        })
      ).status,
    ).toBe(200);
    expect((await readHouseCreditWallet(db, f002User.id)).monthlyBalance).toBe(0);

    // 2. F-016: Ban expires open checkout locally with needsRemoteExpire; after unban, new subscription checkout remotely expires the old open Stripe session first
    const f016User = await seedUser("r2-f016");
    const subStartRes = await app.request("http://localhost/api/billing/checkout/subscription", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${f016User.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        catalogKey: "game_master_monthly",
        idempotencyKey: "r2-f016-before-ban",
      }),
    });
    expect(subStartRes.status).toBe(200);
    const subStartJson = (await subStartRes.json()) as { sessionId: string };
    expect(mock.sessionsById.get(subStartJson.sessionId)?.status).toBe("open");

    await db.transaction(async (tx) => {
      await teardownAccountBillingInTransaction(tx, {
        userId: f016User.id,
        reason: "account_banned",
        removeWaitingGuestSeats: true,
      });
    });
    // Simulate quick unban before background deletion worker ran
    await db.transaction(async (tx) => {
      await restoreAccountBillingOnUnbanInTransaction(tx, f016User.id);
    });
    const subRetryRes = await app.request("http://localhost/api/billing/checkout/subscription", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${f016User.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        catalogKey: "game_master_monthly",
        idempotencyKey: "r2-f016-after-unban",
      }),
    });
    expect(subRetryRes.status).toBe(200);
    // Original Stripe Checkout Session was remotely expired before issuing the replacement!
    expect(mock.sessionsById.get(subStartJson.sessionId)?.status).toBe("expired");

    // 3. F-017 & F-018: Reserve 150 of 200 rolled-over monthly credits, cancel, transfer across a game retry,
    //    resubscribe for 100 (2x cap=200), then refund old reservation ->
    //    new grant receives FULL 100 (if 150 expired reservation were counted, headroom would only be 50!),
    //    retry transfer preserves monthlyGrantExpiredAt, refund restores 0, and reservation records refunded=0.
    const f017User = await seedUser("r2-f017");
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "r2-f017-sub1-a",
        userId: f017User.id,
        monthlyGrant: 100,
        rolloverCapMultiplier: 2,
        description: "Sub 1 month 1",
      });
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "r2-f017-sub1-b",
        userId: f017User.id,
        monthlyGrant: 100,
        rolloverCapMultiplier: 2,
        description: "Sub 1 month 2 (200 rolled over)",
      });
      await reserveHouseCredits(tx, {
        reservationId: "r2-f017-res-full",
        userId: f017User.id,
        amount: 150,
        reason: "frontier_seat",
        description: "Pre-cancel Frontier seat",
        metadata: { gameId: "orig-game-f017", activeGameId: "orig-game-f017", seatId: "seat-1" },
      });
      await expireMonthlyAllowanceOnCancellation(tx, {
        ledgerId: "r2-f017-cancel-1",
        userId: f017User.id,
        description: "Sub 1 ended",
      });
      await transferGameCreditReservationsOnRetry(tx, {
        originalGameId: "orig-game-f017",
        replacementGameId: "retry-game-f017",
        seatIdMap: new Map([["seat-1", "seat-2"]]),
      });
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "r2-f017-sub2",
        userId: f017User.id,
        monthlyGrant: 100,
        rolloverCapMultiplier: 2,
        description: "Sub 2 monthly grant",
      });
    });
    const walletAfterResub = await readHouseCreditWallet(db, f017User.id);
    expect(walletAfterResub.monthlyBalance).toBe(100);

    // 4. F-028: First post-unban retry observes complete-but-unpaid session with `incomplete` sub (returns 409);
    //    then Stripe transitions sub to `incomplete_expired` WITHOUT delivering a webhook; second retry reconciles and succeeds!
    const f028User = await seedUser("r3-f028");
    const f028Start = await app.request("http://localhost/api/billing/checkout/subscription", {
      method: "POST",
      headers: { Authorization: `Bearer ${f028User.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ catalogKey: "game_master_monthly", idempotencyKey: "r3-f028-start" }),
    });
    expect(f028Start.status).toBe(200);
    const f028SessionId = ((await f028Start.json()) as { sessionId: string }).sessionId;
    await db.transaction(async (tx) => {
      await teardownAccountBillingInTransaction(tx, {
        userId: f028User.id,
        reason: "account_banned",
        removeWaitingGuestSeats: true,
      });
    });
    const origSession = mock.sessionsById.get(f028SessionId)!;
    mock.sessionsById.set(f028SessionId, {
      ...origSession,
      status: "complete",
      payment_status: "unpaid",
      subscription: "sub_r3_f028_failed",
    } as unknown as Stripe.Checkout.Session);
    const f028SubBase = {
      id: "sub_r3_f028_failed",
      object: "subscription",
      customer: origSession.customer,
      cancel_at_period_end: false,
      cancel_at: null,
      canceled_at: null,
      metadata: { userId: f028User.id },
      items: {
        object: "list",
        data: [
          {
            current_period_start: Math.floor(Date.now() / 1000),
            current_period_end: Math.floor(Date.now() / 1000) + 2_592_000,
            price: { id: gmCatalog!.stripePriceId, product: gmCatalog!.stripeProductId },
          },
        ],
      },
    };
    mock.subscriptionsById.set("sub_r3_f028_failed", {
      ...f028SubBase,
      status: "incomplete",
    } as unknown as Stripe.Subscription);
    await db.transaction(async (tx) => {
      await restoreAccountBillingOnUnbanInTransaction(tx, f028User.id);
    });
    // First retry while Stripe still reports `incomplete` -> 409 (persists local `incomplete` sub)
    const f028RetryWhileIncomplete = await app.request("http://localhost/api/billing/checkout/subscription", {
      method: "POST",
      headers: { Authorization: `Bearer ${f028User.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ catalogKey: "game_master_monthly", idempotencyKey: "r3-f028-while-incomplete" }),
    });
    expect(f028RetryWhileIncomplete.status).toBe(409);
    // Now Stripe transitions the sub to `incomplete_expired` with NO webhook delivered:
    mock.subscriptionsById.set("sub_r3_f028_failed", {
      ...f028SubBase,
      status: "incomplete_expired",
    } as unknown as Stripe.Subscription);
    const f028RetryAfterExpired = await app.request("http://localhost/api/billing/checkout/subscription", {
      method: "POST",
      headers: { Authorization: `Bearer ${f028User.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ catalogKey: "game_master_monthly", idempotencyKey: "r3-f028-after-unban" }),
    });
    expect(f028RetryAfterExpired.status).toBe(200);

    // 5. F-030: Delayed remote cancellation after ban keeps replacement checkout blocked across multiple
    //    post-unban retries while remote Stripe sub is still active, then admits once remote cancellation finishes.
    const f030User = await seedUser("r4-f030");
    const f030Start = await app.request("http://localhost/api/billing/checkout/subscription", {
      method: "POST",
      headers: { Authorization: `Bearer ${f030User.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ catalogKey: "game_master_monthly", idempotencyKey: "r4-f030-start" }),
    });
    expect(f030Start.status).toBe(200);
    const f030SessionId = ((await f030Start.json()) as { sessionId: string }).sessionId;
    const f030Session = mock.sessionsById.get(f030SessionId)!;
    // Subscription webhook arrived before checkout completion webhook
    await db.insert(schema.billingSubscriptions).values({
      stripeSubscriptionId: "sub_r4_f030_live",
      userId: f030User.id,
      stripeMode: "test",
      stripeCustomerId: String(f030Session.customer),
      stripeProductId: gmCatalog!.stripeProductId,
      stripePriceId: gmCatalog!.stripePriceId,
      planId: "game_master",
      status: "active",
      cancelAtPeriodEnd: false,
    });
    mock.sessionsById.set(f030SessionId, {
      ...f030Session,
      status: "complete",
      payment_status: "paid",
      amount_subtotal: gmCatalog!.unitAmountCents,
      currency: "usd",
      subscription: "sub_r4_f030_live",
    } as unknown as Stripe.Checkout.Session);
    mock.subscriptionsById.set("sub_r4_f030_live", {
      id: "sub_r4_f030_live",
      object: "subscription",
      customer: f030Session.customer,
      status: "active",
      cancel_at_period_end: false,
      cancel_at: null,
      canceled_at: null,
      metadata: { userId: f030User.id },
      items: {
        object: "list",
        data: [
          {
            current_period_start: Math.floor(Date.now() / 1000),
            current_period_end: Math.floor(Date.now() / 1000) + 2_592_000,
            price: { id: gmCatalog!.stripePriceId, product: gmCatalog!.stripeProductId },
          },
        ],
      },
    } as unknown as Stripe.Subscription);
    // Ban locally cancels sub, queues remote cancellation, and marks checkout expired with needsRemoteExpire
    await db.transaction(async (tx) => {
      await teardownAccountBillingInTransaction(tx, {
        userId: f030User.id,
        reason: "account_banned",
        removeWaitingGuestSeats: true,
      });
    });
    await db.transaction(async (tx) => {
      await restoreAccountBillingOnUnbanInTransaction(tx, f030User.id);
    });
    // Both first AND second post-unban attempts MUST stay blocked (409) while remote cancellation is pending
    const f030Attempt1 = await app.request("http://localhost/api/billing/checkout/subscription", {
      method: "POST",
      headers: { Authorization: `Bearer ${f030User.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ catalogKey: "game_master_monthly", idempotencyKey: "r4-f030-retry-1" }),
    });
    expect(f030Attempt1.status).toBe(409);
    const f030Attempt2 = await app.request("http://localhost/api/billing/checkout/subscription", {
      method: "POST",
      headers: { Authorization: `Bearer ${f030User.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ catalogKey: "game_master_monthly", idempotencyKey: "r4-f030-retry-2" }),
    });
    expect(f030Attempt2.status).toBe(409);
    // Simulate remote cancellation worker completing and Stripe marking subscription canceled
    await db
      .update(schema.accountDeletionTasks)
      .set({ completedAt: new Date() })
      .where(eq(schema.accountDeletionTasks.userId, f030User.id));
    mock.subscriptionsById.set("sub_r4_f030_live", {
      ...(mock.subscriptionsById.get("sub_r4_f030_live")!),
      status: "canceled",
    } as unknown as Stripe.Subscription);
    const f030AttemptAfterCancel = await app.request("http://localhost/api/billing/checkout/subscription", {
      method: "POST",
      headers: { Authorization: `Bearer ${f030User.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ catalogKey: "game_master_monthly", idempotencyKey: "r4-f030-after-cancel" }),
    });
    expect(f030AttemptAfterCancel.status).toBe(200);

    // 6. F-028 concurrent stale snapshot protection: a late `incomplete` webhook/reconcile CANNOT
    //    overwrite an already-persisted `incomplete_expired` row or enqueue unnecessary cancellation work.
    mock.subscriptionsById.set("sub_r3_f028_failed", {
      ...f028SubBase,
      status: "incomplete",
    } as unknown as Stripe.Subscription);
    const staleIncompleteEvt = await mock.signWebhook({
      id: `evt_r5_stale_inc_${randomUUID()}`,
      type: "customer.subscription.updated",
      livemode: false,
      data: { object: { id: "sub_r3_f028_failed" } },
    });
    expect(
      (
        await app.request("http://localhost/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": staleIncompleteEvt.signature },
          body: staleIncompleteEvt.payload,
        })
      ).status,
    ).toBe(200);
    const [f028SubStillTerminal] = await db
      .select({ status: schema.billingSubscriptions.status })
      .from(schema.billingSubscriptions)
      .where(eq(schema.billingSubscriptions.stripeSubscriptionId, "sub_r3_f028_failed"));
    expect(f028SubStillTerminal?.status).toBe("incomplete_expired");
    const spuriousCancelTasks = await db
      .select()
      .from(schema.accountDeletionTasks)
      .where(
        and(
          eq(schema.accountDeletionTasks.userId, f028User.id),
          eq(schema.accountDeletionTasks.target, "test:sub_r3_f028_failed"),
        ),
      );
    expect(spuriousCancelTasks).toHaveLength(0);

    // 7. F-031: Direct durable cancellation recovery when NO pending cancellation task exists
    //    (both paid+active and unpaid+incomplete cases): creates exactly one pending task for the
    //    live remote sub, leaves remoteExpiredAt unset, creates no replacement checkout, and unblocks
    //    once remote cancellation finishes and Stripe confirms terminal status.
    for (const variant of ["paid_active", "unpaid_incomplete"] as const) {
      const recUser = await seedUser(`r5-f031-${variant}`);
      const recStart = await app.request("http://localhost/api/billing/checkout/subscription", {
        method: "POST",
        headers: { Authorization: `Bearer ${recUser.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          catalogKey: "game_master_monthly",
          idempotencyKey: `r5-f031-start-${variant}`,
        }),
      });
      expect(recStart.status).toBe(200);
      const recSessionId = ((await recStart.json()) as { sessionId: string }).sessionId;
      const recSession = mock.sessionsById.get(recSessionId)!;
      const recSubId = `sub_r5_f031_${variant}`;
      await db.insert(schema.billingSubscriptions).values({
        stripeSubscriptionId: recSubId,
        userId: recUser.id,
        stripeMode: "test",
        stripeCustomerId: String(recSession.customer),
        stripeProductId: gmCatalog!.stripeProductId,
        stripePriceId: gmCatalog!.stripePriceId,
        planId: "game_master",
        status: "canceled",
        cancelAtPeriodEnd: false,
      });
      // Mark checkout locally expired with needsRemoteExpire=true and ZERO pending account_deletion_tasks
      await db
        .update(schema.billingCheckoutOperations)
        .set({
          status: "expired",
          requestParams: sql`jsonb_set(${schema.billingCheckoutOperations.requestParams}, '{needsRemoteExpire}', 'true'::jsonb, true)`,
        })
        .where(eq(schema.billingCheckoutOperations.stripeSessionId, recSessionId));
      mock.sessionsById.set(recSessionId, {
        ...recSession,
        status: "complete",
        payment_status: variant === "paid_active" ? "paid" : "unpaid",
        amount_subtotal: gmCatalog!.unitAmountCents,
        currency: "usd",
        subscription: recSubId,
      } as unknown as Stripe.Checkout.Session);
      mock.subscriptionsById.set(recSubId, {
        id: recSubId,
        object: "subscription",
        customer: recSession.customer,
        status: variant === "paid_active" ? "active" : "incomplete",
        cancel_at_period_end: false,
        cancel_at: null,
        canceled_at: null,
        metadata: { userId: recUser.id },
        items: {
          object: "list",
          data: [
            {
              current_period_start: Math.floor(Date.now() / 1000),
              current_period_end: Math.floor(Date.now() / 1000) + 2_592_000,
              price: { id: gmCatalog!.stripePriceId, product: gmCatalog!.stripeProductId },
            },
          ],
        },
      } as unknown as Stripe.Subscription);

      const callsBefore = mock.createdCheckoutCalls.length;
      const recoveryRes = await app.request("http://localhost/api/billing/checkout/subscription", {
        method: "POST",
        headers: { Authorization: `Bearer ${recUser.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          catalogKey: "game_master_monthly",
          idempotencyKey: `r5-f031-recover-${variant}`,
        }),
      });
      expect(recoveryRes.status).toBe(409);
      expect(mock.createdCheckoutCalls.length).toBe(callsBefore);
      // Verify recovery created exactly one pending cancellation task for `test:${recSubId}`
      const createdTasks = await db
        .select()
        .from(schema.accountDeletionTasks)
        .where(
          and(
            eq(schema.accountDeletionTasks.userId, recUser.id),
            eq(schema.accountDeletionTasks.provider, "stripe_subscription"),
            eq(schema.accountDeletionTasks.target, `test:${recSubId}`),
          ),
        );
      expect(createdTasks).toHaveLength(1);
      expect(createdTasks[0]?.completedAt).toBeNull();
      // Verify remoteExpiredAt remains unset while remote sub is still live
      const [opAfterRecover] = await db
        .select({ requestParams: schema.billingCheckoutOperations.requestParams })
        .from(schema.billingCheckoutOperations)
        .where(eq(schema.billingCheckoutOperations.stripeSessionId, recSessionId));
      expect(opAfterRecover?.requestParams.remoteExpiredAt).toBeUndefined();

      // Complete remote cancellation & confirm terminal status -> replacement checkout succeeds!
      await db
        .update(schema.accountDeletionTasks)
        .set({ completedAt: new Date() })
        .where(eq(schema.accountDeletionTasks.id, createdTasks[0]!.id));
      mock.subscriptionsById.set(recSubId, {
        ...(mock.subscriptionsById.get(recSubId)!),
        status: "canceled",
      } as unknown as Stripe.Subscription);
      const afterTermRes = await app.request("http://localhost/api/billing/checkout/subscription", {
        method: "POST",
        headers: { Authorization: `Bearer ${recUser.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          catalogKey: "game_master_monthly",
          idempotencyKey: `r5-f031-admit-${variant}`,
        }),
      });
      expect(afterTermRes.status).toBe(200);
    }

    const refundOutcome = await db.transaction(async (tx) =>
      refundHouseCredits(tx, {
        reservationId: "r2-f017-res-full",
        userId: f017User.id,
        description: "Old reservation cancelled after resubscribe",
      }),
    );
    expect(refundOutcome.actualRefundedCredits).toBe(0);
    expect(refundOutcome.reservation.refundedMonthly).toBe(0);
    expect(refundOutcome.reservation.refundedMonthlyMillicredits).toBe(0);
    expect((await readHouseCreditWallet(db, f017User.id)).monthlyBalance).toBe(100);

    // Same invariant for Early-Exit Rebate across cancel + resubscribe:
    const f017RebateUser = await seedUser("r2-f017-rebate");
    await db.transaction(async (tx) => {
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "r2-f017-reb-sub1",
        userId: f017RebateUser.id,
        monthlyGrant: 100,
        rolloverCapMultiplier: 2,
        description: "Sub 1 grant",
      });
      await reserveHouseCredits(tx, {
        reservationId: "r2-f017-res-rebate",
        userId: f017RebateUser.id,
        amount: 80,
        reason: "frontier_seat",
        description: "Pre-cancel Frontier seat for rebate",
      });
      await expireMonthlyAllowanceOnCancellation(tx, {
        ledgerId: "r2-f017-reb-cancel",
        userId: f017RebateUser.id,
        description: "Sub 1 ended",
      });
      await grantSubscriptionMonthlyCredits(tx, {
        ledgerId: "r2-f017-reb-sub2",
        userId: f017RebateUser.id,
        monthlyGrant: 100,
        rolloverCapMultiplier: 2,
        description: "Sub 2 grant",
      });
    });
    const rebateOutcome = await db.transaction(async (tx) =>
      settleHouseCredits(tx, {
        reservationId: "r2-f017-res-rebate",
        userId: f017RebateUser.id,
        rebateCredits: 40,
      }),
    );
    expect(rebateOutcome.reservation.refundedMonthly).toBe(0);
    expect(rebateOutcome.reservation.refundedMonthlyMillicredits).toBe(0);
    expect((await readHouseCreditWallet(db, f017RebateUser.id)).monthlyBalance).toBe(100);
  });

  test("Gameplay margin ignores zero-token failed retries, tracks zero-token indeterminate calls without hiding margin, and still flags unpriced token-bearing or zero-priced-row games", async () => {
    await seedRBAC(db);
    const admin = await seedUser("margin-retry-admin");
    const player = await seedUser("margin-retry-player");
    const [adminRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, "admin"));
    await db.insert(schema.userRoles).values({
      userId: admin.id,
      roleId: adminRole!.id,
      grantedBy: admin.id,
    });

    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        ledgerId: `margin-retry-grant-${randomUUID()}`,
        userId: player.id,
        credits: 1000,
        description: "Fund gameplay margin tests",
      });
    });

    const app = createBillingRoutes(db);
    const adminToken = await createSessionToken(admin.id);
    const fetchMargin = async () => {
      const res = await app.request("/api/admin/billing/margin", {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        paidGamesMargin: {
          paidGameCount: number;
          pricedGameCount: number;
          incompleteCostGameCount: number;
          indeterminateCallCount: number;
          retailUsd: number;
          providerCostUsd: number;
          grossMarginUsd: number | null;
          grossMarginPct: number | null;
          byGameKind: Array<{
            gameKind: string;
            gameCount: number;
            pricedGameCount: number;
            incompleteCostGameCount: number;
            indeterminateCallCount: number;
            grossMarginPct: number | null;
          }>;
        };
      };
    };

    // 1. Game with priced calls + benign zero-token failed retries (429/5xx) + started retry
    //    ancestor that crashed on a 0-token failed call -> complete margin, 0 indeterminate.
    const ancestorId = randomUUID();
    const gameAId = randomUUID();
    await db.insert(schema.games).values([
      {
        id: ancestorId,
        slug: `margin-ancestor-${ancestorId.slice(0, 8)}`,
        gameKind: "werewolf",
        status: "cancelled",
        minPlayers: 6,
        maxPlayers: 8,
        config: "{}",
        startedAt: new Date(Date.now() - 600_000).toISOString(),
      },
      {
        id: gameAId,
        slug: `margin-game-a-${gameAId.slice(0, 8)}`,
        gameKind: "werewolf",
        status: "completed",
        minPlayers: 6,
        maxPlayers: 8,
        config: "{}",
        startedAt: new Date(Date.now() - 300_000).toISOString(),
        endedAt: new Date().toISOString(),
      },
    ]);
    await db.insert(schema.gameRetries).values({
      originalGameId: ancestorId,
      replacementGameId: gameAId,
      actorId: admin.id,
      createdAt: new Date().toISOString(),
    });
    await db.transaction(async (tx) => {
      await reserveHouseCredits(tx, {
        reservationId: `custom-host:${gameAId}`,
        userId: player.id,
        amount: 200,
        reason: "custom_game_host",
        description: "Werewolf game A",
        metadata: { gameId: gameAId, gameKind: "werewolf" },
      });
      await settleHouseCredits(tx, {
        reservationId: `custom-host:${gameAId}`,
        userId: player.id,
      });
    });
    await db.insert(schema.gameProviderSpendEntries).values([
      {
        id: randomUUID(),
        gameId: gameAId,
        sourceKey: `a-ok-${randomUUID()}`,
        captureSource: "live_trace",
        costSource: "provider_actual",
        callStatus: "succeeded",
        provider: "google",
        catalogId: "google:gemini-4-neon",
        modelName: "gemini-4-neon",
        promptTokens: 1000,
        completionTokens: 200,
        totalTokens: 1200,
        actualCostMicrousd: 1_000_000,
      },
      {
        id: randomUUID(),
        gameId: gameAId,
        sourceKey: `a-429-${randomUUID()}`,
        captureSource: "live_trace",
        costSource: "unavailable",
        callStatus: "failed",
        provider: "openai",
        catalogId: "openai:gpt-6-luna",
        modelName: "gpt-6-luna",
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        providerNativeAmount: "0",
      },
    ]);

    // 1a. Before the started retry ancestor has ANY spend row, lineage completeness MUST fail closed.
    const mMissingAncestor = await fetchMargin();
    expect(mMissingAncestor.paidGamesMargin.paidGameCount).toBe(1);
    expect(mMissingAncestor.paidGamesMargin.pricedGameCount).toBe(0);
    expect(mMissingAncestor.paidGamesMargin.incompleteCostGameCount).toBe(1);
    expect(mMissingAncestor.paidGamesMargin.grossMarginUsd).toBeNull();
    expect(mMissingAncestor.paidGamesMargin.grossMarginPct).toBeNull();

    // 1b. Once the started retry ancestor logs its 0-token failed attempt, margin becomes complete.
    await db.insert(schema.gameProviderSpendEntries).values({
      id: randomUUID(),
      gameId: ancestorId,
      sourceKey: `anc-fail-${randomUUID()}`,
      captureSource: "live_trace",
      costSource: "unavailable",
      callStatus: "failed",
      provider: "google",
      catalogId: "google:gemini-4-neon",
      modelName: "gemini-4-neon",
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    });

    const m1 = await fetchMargin();
    expect(m1.paidGamesMargin.paidGameCount).toBe(1);
    expect(m1.paidGamesMargin.pricedGameCount).toBe(1);
    expect(m1.paidGamesMargin.incompleteCostGameCount).toBe(0);
    expect(m1.paidGamesMargin.indeterminateCallCount).toBe(0);
    expect(m1.paidGamesMargin.retailUsd).toBeCloseTo(2.0, 4);
    expect(m1.paidGamesMargin.providerCostUsd).toBeCloseTo(1.0, 4);
    expect(m1.paidGamesMargin.grossMarginUsd).toBeCloseTo(1.0, 4);
    expect(m1.paidGamesMargin.grossMarginPct).toBe(50);

    // 2. Adding zero-token `unknown` (indeterminate) rows keeps margin visible and surfaces
    //    `indeterminateCallCount` (top-level and per gameKind).
    await db.insert(schema.gameProviderSpendEntries).values([
      {
        id: randomUUID(),
        gameId: gameAId,
        sourceKey: `a-indet-1-${randomUUID()}`,
        captureSource: "live_trace",
        costSource: "unavailable",
        callStatus: "unknown",
        provider: "openai",
        catalogId: "openai:gpt-6-luna",
        modelName: "gpt-6-luna",
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
      {
        id: randomUUID(),
        gameId: gameAId,
        sourceKey: `a-indet-2-${randomUUID()}`,
        captureSource: "live_trace",
        costSource: "unavailable",
        callStatus: "unknown",
        provider: "openai",
        catalogId: "openai:gpt-6-luna",
        modelName: "gpt-6-luna",
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
    ]);

    const m2 = await fetchMargin();
    expect(m2.paidGamesMargin.incompleteCostGameCount).toBe(0);
    expect(m2.paidGamesMargin.indeterminateCallCount).toBe(2);
    expect(m2.paidGamesMargin.grossMarginPct).toBe(50);
    expect(m2.paidGamesMargin.byGameKind[0]).toMatchObject({
      gameKind: "werewolf",
      incompleteCostGameCount: 0,
      indeterminateCallCount: 2,
      grossMarginPct: 50,
    });

    // Helper to isolate individual unpriced material-evidence rows on gameA without polluting
    // subsequent assertions.
    const assertMaterialUnpricedRowMarksIncomplete = async (
      row: Omit<typeof schema.gameProviderSpendEntries.$inferInsert, "id" | "gameId" | "sourceKey" | "captureSource" | "costSource" | "provider" | "catalogId" | "modelName">,
    ) => {
      const rowId = randomUUID();
      await db.insert(schema.gameProviderSpendEntries).values({
        id: rowId,
        gameId: gameAId,
        sourceKey: `mat-${rowId}`,
        captureSource: "live_trace",
        costSource: "unavailable",
        provider: "openai",
        catalogId: "openai:gpt-6-luna",
        modelName: "gpt-6-luna",
        ...row,
      });
      try {
        const res = await fetchMargin();
        expect(res.paidGamesMargin.incompleteCostGameCount).toBe(1);
        expect(res.paidGamesMargin.indeterminateCallCount).toBe(2);
        expect(res.paidGamesMargin.grossMarginUsd).toBeNull();
        expect(res.paidGamesMargin.grossMarginPct).toBeNull();
      } finally {
        await db
          .delete(schema.gameProviderSpendEntries)
          .where(eq(schema.gameProviderSpendEntries.id, rowId));
      }
    };

    // 3a. Unpriced 0-token succeeded call MUST mark incomplete.
    await assertMaterialUnpricedRowMarksIncomplete({
      callStatus: "succeeded",
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    });

    // 3b. Unpriced failed call with an individual non-zero token bucket while totalTokens === 0 MUST mark incomplete.
    await assertMaterialUnpricedRowMarksIncomplete({
      callStatus: "failed",
      promptTokens: 0,
      cachedTokens: 0,
      completionTokens: 0,
      reasoningTokens: 75,
      totalTokens: 0,
    });

    // 3c. F-001: Unpriced failed or unknown call with ONLY safeMetadata.cacheWriteTokens > 0
    //     MUST mark incomplete (never benign 0-token or merely indeterminate).
    await assertMaterialUnpricedRowMarksIncomplete({
      callStatus: "failed",
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      safeMetadata: { cacheWriteTokens: 320 },
    });
    await assertMaterialUnpricedRowMarksIncomplete({
      callStatus: "unknown",
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      safeMetadata: { cacheWriteTokens: 320 },
    });

    // 3d. F-002: Unpriced failed or unknown call with positive providerNativeAmount (including scientific notation)
    //     MUST mark incomplete (never benign 0-token or merely indeterminate).
    await assertMaterialUnpricedRowMarksIncomplete({
      callStatus: "failed",
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      providerNativeUnit: "katana_credits",
      providerNativeAmount: "0.0042",
    });
    await assertMaterialUnpricedRowMarksIncomplete({
      callStatus: "unknown",
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      providerNativeUnit: "katana_credits",
      providerNativeAmount: "1e-5",
    });

    // 4. A settled game with ONLY zero-token failed rows (0 priced rows) MUST still be marked incomplete.
    const gameZeroPricedId = randomUUID();
    await db.insert(schema.games).values({
      id: gameZeroPricedId,
      slug: `margin-zero-${gameZeroPricedId.slice(0, 8)}`,
      gameKind: "influence",
      status: "completed",
      minPlayers: 6,
      maxPlayers: 6,
      config: "{}",
      startedAt: new Date(Date.now() - 200_000).toISOString(),
      endedAt: new Date().toISOString(),
    });
    await db.transaction(async (tx) => {
      await reserveHouseCredits(tx, {
        reservationId: `custom-host:${gameZeroPricedId}`,
        userId: player.id,
        amount: 100,
        reason: "custom_game_host",
        description: "Zero-priced game",
        metadata: { gameId: gameZeroPricedId, gameKind: "influence" },
      });
      await settleHouseCredits(tx, {
        reservationId: `custom-host:${gameZeroPricedId}`,
        userId: player.id,
      });
    });
    await db.insert(schema.gameProviderSpendEntries).values({
      id: randomUUID(),
      gameId: gameZeroPricedId,
      sourceKey: `zero-fail-${randomUUID()}`,
      captureSource: "live_trace",
      costSource: "unavailable",
      callStatus: "failed",
      provider: "openai",
      catalogId: "openai:gpt-6-luna",
      modelName: "gpt-6-luna",
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
    });

    const m3 = await fetchMargin();
    expect(m3.paidGamesMargin.paidGameCount).toBe(2);
    expect(m3.paidGamesMargin.pricedGameCount).toBe(1);
    expect(m3.paidGamesMargin.incompleteCostGameCount).toBe(1);
    expect(m3.paidGamesMargin.grossMarginUsd).toBeNull();
    expect(m3.paidGamesMargin.grossMarginPct).toBeNull();
    expect(
      m3.paidGamesMargin.byGameKind.find((k) => k.gameKind === "influence"),
    ).toMatchObject({
      gameCount: 1,
      pricedGameCount: 0,
      incompleteCostGameCount: 1,
      grossMarginPct: null,
    });
  });

  test("Admin Comp Pass: grants timed Game Master Pass with optional purchased credits, stacks months, enforces idempotency/confidentiality, revokes cleanly, and terminates on ban", async () => {
    // 0. Pure calendar-month UTC clamping (non-leap & leap year)
    expect(
      addCalendarMonthsUtc(new Date("2026-01-31T12:30:00.000Z"), 1).toISOString(),
    ).toBe("2026-02-28T12:30:00.000Z");
    expect(
      addCalendarMonthsUtc(new Date("2028-01-31T12:30:00.000Z"), 1).toISOString(),
    ).toBe("2028-02-29T12:30:00.000Z");
    expect(
      addCalendarMonthsUtc(new Date("2026-12-24T15:00:00.000Z"), 3).toISOString(),
    ).toBe("2027-03-24T15:00:00.000Z");

    await seedRBAC(db);
    const admin = await seedUser("comp-admin");
    const player = await seedUser("comp-player");
    const otherPlayer = await seedUser("comp-other");
    const [adminRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, "admin"));
    await db.insert(schema.userRoles).values({
      userId: admin.id,
      roleId: adminRole!.id,
      grantedBy: admin.id,
    });

    const adminToken = await createSessionToken(admin.id);
    const playerToken = await createSessionToken(player.id);

    // 1. Non-admin rejected with 403
    const forbiddenGrant = await app.request("/api/admin/billing/comp-passes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${playerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        actionId: "comp-unauth-1",
        userId: player.id,
        months: 1,
        credits: 0,
        reason: "self grant attempt",
      }),
    });
    expect(forbiddenGrant.status).toBe(403);

    const forbiddenRevoke = await app.request("/api/admin/billing/comp-passes/revoke", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${playerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ userId: player.id, reason: "self revoke" }),
    });
    expect(forbiddenRevoke.status).toBe(403);

    // 2. Input validation (months bounds, negative credits, missing reason, unknown user)
    for (const badBody of [
      { actionId: "bad-1", userId: player.id, months: 0, credits: 0, reason: "zero" },
      { actionId: "bad-2", userId: player.id, months: 37, credits: 0, reason: "too long" },
      { actionId: "bad-3", userId: player.id, months: 1.5, credits: 0, reason: "frac" },
      { actionId: "bad-4", userId: player.id, months: 1, credits: -10, reason: "neg" },
      { actionId: "bad-5", userId: player.id, months: 1, credits: 0, reason: "   " },
    ]) {
      const badRes = await app.request("/api/admin/billing/comp-passes", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(badBody),
      });
      expect(badRes.status).toBe(400);
    }

    const missingUserRes = await app.request("/api/admin/billing/comp-passes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        actionId: "missing-user-1",
        userId: "nonexistent-user-id",
        months: 1,
        credits: 0,
        reason: "ghost",
      }),
    });
    expect(missingUserRes.status).toBe(404);

    // 3. Grant 3-month Comp Pass + 5,700 upfront purchased credits (using a distinctive ticket-like actionId
    //    to verify F-008: caller-supplied actionId must NEVER leak into recipient wallet JSON)
    const secretAuditReason = "VIP creator promo code SECRET-INTERNAL-99";
    const secretActionId = "TICKET-SECRET-4488";
    const grantRes = await app.request("/api/admin/billing/comp-passes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        actionId: secretActionId,
        userId: player.id,
        months: 3,
        credits: 5700,
        reason: secretAuditReason,
      }),
    });
    expect(grantRes.status).toBe(200);
    const grantBody = (await grantRes.json()) as {
      applied: boolean;
      compPass: { planId: string; months: number; creditsGranted: number; startsAt: string; expiresAt: string };
      wallet: { purchasedGrant: number; totalCredits: number };
    };
    expect(grantBody.applied).toBe(true);
    expect(grantBody.compPass).toMatchObject({
      planId: "game_master",
      months: 3,
      creditsGranted: 5700,
    });
    expect(grantBody.wallet.purchasedGrant).toBe(5700);
    expect(grantBody.wallet.totalCredits).toBe(5700);

    // Entitlement & 10-agent roster quota immediately active without Stripe subscription
    expect(await hasActiveGameMasterSubscription(db, player.id, "test")).toBe(true);
    expect(await hasActiveGameMasterSubscription(db, player.id, "live")).toBe(true);
    const quota = await resolveUserAgentRosterQuota(db, player.id, "test");
    expect(quota).toMatchObject({ limit: 10, planId: "game_master", canCreate: true });

    // Recipient /api/billing/wallet sees Comp Pass WITHOUT internal audit reason, actionId (F-008), or adminCompPasses
    const walletRes = await app.request("/api/billing/wallet", {
      headers: { Authorization: `Bearer ${playerToken}` },
    });
    expect(walletRes.status).toBe(200);
    const walletText = await walletRes.text();
    expect(walletText).not.toContain(secretAuditReason);
    expect(walletText).not.toContain(secretActionId);
    expect(walletText).not.toContain("adminCompPasses");
    expect(walletText).not.toContain("activeCompPassId");
    const walletJson = JSON.parse(walletText) as {
      entitlements: { gameMasterActive: boolean; planId: string; source: string };
      compPass: { planId: string; months: number; expiresAt: string } | null;
      wallet: { purchasedGrant: number; recentEntries: Array<{ id: string; referenceId: string | null; description: string }> };
    };
    expect(walletJson.entitlements).toEqual({
      gameMasterActive: true,
      planId: "game_master",
      source: "comp",
    });
    expect(walletJson.compPass?.months).toBe(3);
    expect(walletJson.wallet.recentEntries[0]?.description).toBe(
      "Complimentary Game Master Pass credits",
    );
    expect(walletJson.wallet.recentEntries[0]?.referenceId).toBeNull();

    // Admin /api/admin/billing/accounts/:userId DOES see activeCompPassId and full audit history
    const adminAcctRes = await app.request(`/api/admin/billing/accounts/${player.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminAcctRes.status).toBe(200);
    const adminAcctJson = (await adminAcctRes.json()) as {
      activeCompPassId?: string | null;
      adminCompPasses?: Array<{ id: string; reason: string; grantedByUserId: string }>;
    };
    expect(adminAcctJson.activeCompPassId).toBe(`comp-pass:${secretActionId}`);
    expect(adminAcctJson.adminCompPasses).toHaveLength(1);
    expect(adminAcctJson.adminCompPasses?.[0]).toMatchObject({
      id: `comp-pass:${secretActionId}`,
      reason: secretAuditReason,
      grantedByUserId: admin.id,
    });

    // Comp Pass does NOT inflate Stripe MRR / active Pass subscriptions on /api/admin/billing/margin
    const marginRes = await app.request("/api/admin/billing/margin", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(marginRes.status).toBe(200);
    const marginJson = (await marginRes.json()) as {
      subscriptions: { activeCount: number; estimatedMrrCents: number };
    };
    expect(marginJson.subscriptions).toEqual({ activeCount: 0, estimatedMrrCents: 0 });

    // 4. Idempotent replay returns applied=false without double-crediting or extending;
    //    reusing actionId with different user/months/credits returns 409 idempotency_conflict
    const replayRes = await app.request("/api/admin/billing/comp-passes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        actionId: secretActionId,
        userId: player.id,
        months: 3,
        credits: 5700,
        reason: secretAuditReason,
      }),
    });
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as {
      applied: boolean;
      compPass: { expiresAt: string };
      wallet: { purchasedGrant: number };
    };
    expect(replayBody.applied).toBe(false);
    expect(replayBody.compPass.expiresAt).toBe(grantBody.compPass.expiresAt);
    expect(replayBody.wallet.purchasedGrant).toBe(5700);

    for (const conflictBody of [
      { actionId: secretActionId, userId: otherPlayer.id, months: 3, credits: 5700, reason: "other" },
      { actionId: secretActionId, userId: player.id, months: 6, credits: 5700, reason: "diff months" },
      { actionId: secretActionId, userId: player.id, months: 3, credits: 0, reason: "diff credits" },
    ]) {
      const conflictRes = await app.request("/api/admin/billing/comp-passes", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(conflictBody),
      });
      expect(conflictRes.status).toBe(409);
    }

    // 5. Stacking extension: granting +2 months (perks only, 0 credits) extends from previous expiresAt
    const extendRes = await app.request("/api/admin/billing/comp-passes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        actionId: "comp-extend-2mo",
        userId: player.id,
        months: 2,
        credits: 0,
        reason: "Extension bonus",
      }),
    });
    expect(extendRes.status).toBe(200);
    const extendBody = (await extendRes.json()) as {
      applied: boolean;
      compPass: { expiresAt: string };
      wallet: { purchasedGrant: number };
    };
    expect(extendBody.applied).toBe(true);
    expect(extendBody.wallet.purchasedGrant).toBe(5700);
    expect(extendBody.compPass.expiresAt).toBe(
      addCalendarMonthsUtc(new Date(grantBody.compPass.expiresAt), 2).toISOString(),
    );

    // 6. Revoking requires expectedCompPassId (F-001): stale expectedCompPassId returns 409;
    //    matching latest ID immediately removes Pass perks (revoking both stacked grants) while preserving credits
    const staleRevokeRes = await app.request("/api/admin/billing/comp-passes/revoke", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        userId: player.id,
        expectedCompPassId: `comp-pass:${secretActionId}`,
        reason: "Stale tab revoke before extension",
      }),
    });
    expect(staleRevokeRes.status).toBe(409);
    expect(await hasActiveGameMasterSubscription(db, player.id, "test")).toBe(true);

    const revokeRes = await app.request("/api/admin/billing/comp-passes/revoke", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        userId: player.id,
        expectedCompPassId: "comp-pass:comp-extend-2mo",
        reason: "Promo concluded early",
      }),
    });
    expect(revokeRes.status).toBe(200);
    const revokeBody = (await revokeRes.json()) as { revokedCount: number; revokedAt: string | null };
    expect(revokeBody.revokedCount).toBe(2);
    expect(revokeBody.revokedAt).not.toBeNull();
    expect(await hasActiveGameMasterSubscription(db, player.id, "test")).toBe(false);
    expect((await resolveUserAgentRosterQuota(db, player.id, "test")).limit).toBe(2);
    expect((await readHouseCreditWallet(db, player.id)).purchasedGrant).toBe(5700);

    // Second revoke of the already-revoked ID is an idempotent no-op when no replacement exists
    const revokeAgainRes = await app.request("/api/admin/billing/comp-passes/revoke", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        userId: player.id,
        expectedCompPassId: "comp-pass:comp-extend-2mo",
        reason: "already revoked",
      }),
    });
    expect(revokeAgainRes.status).toBe(200);
    expect(((await revokeAgainRes.json()) as { revokedCount: number }).revokedCount).toBe(0);

    // F-001 replacement protection: Grant B after Revoke A, then retry Revoke A -> MUST 409 and leave B active!
    const grantBRes = await app.request("/api/admin/billing/comp-passes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        actionId: "comp-replacement-b",
        userId: player.id,
        months: 1,
        credits: 0,
        reason: "Replacement pass B",
      }),
    });
    expect(grantBRes.status).toBe(200);
    const staleRetryAfterB = await app.request("/api/admin/billing/comp-passes/revoke", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        userId: player.id,
        expectedCompPassId: "comp-pass:comp-extend-2mo",
        reason: "Delayed retry of revoke A",
      }),
    });
    expect(staleRetryAfterB.status).toBe(409);
    expect(await hasActiveGameMasterSubscription(db, player.id, "test")).toBe(true);

    // F-006: Reciprocal concurrent admin grants (Admin A -> Admin B and Admin B -> Admin A) succeed without deadlock
    const adminB = await seedUser("comp-admin-b");
    await db.insert(schema.userRoles).values({
      userId: adminB.id,
      roleId: adminRole!.id,
      grantedBy: admin.id,
    });
    const adminBToken = await createSessionToken(adminB.id);
    const [recipA, recipB] = await Promise.all([
      app.request("/api/admin/billing/comp-passes", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          actionId: "comp-recip-a-to-b",
          userId: adminB.id,
          months: 1,
          credits: 0,
          reason: "Reciprocal A -> B",
        }),
      }),
      app.request("/api/admin/billing/comp-passes", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminBToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          actionId: "comp-recip-b-to-a",
          userId: admin.id,
          months: 1,
          credits: 0,
          reason: "Reciprocal B -> A",
        }),
      }),
    ]);
    expect(recipA.status).toBe(200);
    expect(recipB.status).toBe(200);

    // 7. Banning an account immediately revokes its active Comp Pass, and banned users cannot receive a new Comp Pass
    const grantForBanRes = await app.request("/api/admin/billing/comp-passes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        actionId: "comp-before-ban",
        userId: otherPlayer.id,
        months: 6,
        credits: 0,
        reason: "Active before ban",
      }),
    });
    expect(grantForBanRes.status).toBe(200);
    expect(await hasActiveGameMasterSubscription(db, otherPlayer.id, "test")).toBe(true);

    await db.transaction((tx) =>
      banAccountInTransaction(tx, {
        actorId: admin.id,
        userId: otherPlayer.id,
        reason: "Policy violation",
      }),
    );
    expect(await hasActiveGameMasterSubscription(db, otherPlayer.id, "test")).toBe(false);

    const grantWhileBannedRes = await app.request("/api/admin/billing/comp-passes", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        actionId: "comp-while-banned",
        userId: otherPlayer.id,
        months: 1,
        credits: 0,
        reason: "Should fail",
      }),
    });
    expect(grantWhileBannedRes.status).toBe(409);

    // 8. Expired Comp Pass grants no entitlement
    const expiredUser = await seedUser("comp-expired");
    const pastStart = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const pastEnd = new Date(Date.now() - 10 * 86_400_000).toISOString();
    await db.insert(schema.billingCompPasses).values({
      id: "comp-pass:already-expired",
      userId: expiredUser.id,
      planId: "game_master",
      months: 1,
      creditsGranted: 0,
      startsAt: pastStart,
      expiresAt: pastEnd,
      grantedByUserId: admin.id,
      reason: "Expired promo",
    });
    expect(await hasActiveGameMasterSubscription(db, expiredUser.id, "test")).toBe(false);
  });

  test("PR #609 Codex regressions: credit-pack idempotent replay across distinct webhook events and charge.refunded reconciliation (partial, full, spent-balance pause, and out-of-order 503)", async () => {
    const buyer = await seedUser("refund-pack-buyer");
    const buyerToken = await createSessionToken(buyer.id);

    // 1. Start a 500 cr credit-pack checkout
    const checkoutRes = await app.request("/api/billing/checkout/credit-pack", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${buyerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        catalogKey: "credit_pack_500",
        idempotencyKey: "pr609-pack-checkout-1",
      }),
    });
    expect(checkoutRes.status).toBe(200);
    const { sessionId } = (await checkoutRes.json()) as { sessionId: string };
    const paymentIntentId = "pi_pr609_pack_1";
    const chargeId = "ch_pr609_pack_1";

    // Update mock session to link payment_intent (still unpaid/open first to test out-of-order 503)
    const openSession = mock.sessionsById.get(sessionId)!;
    mock.sessionsById.set(sessionId, {
      ...openSession,
      payment_intent: paymentIntentId,
    } as Stripe.Checkout.Session);

    // 2. Out-of-order `charge.refunded` BEFORE `checkout.session.completed` fulfills MUST return 503 (never swallow)
    mock.chargesById.set(chargeId, {
      id: chargeId,
      object: "charge",
      amount: 500,
      amount_refunded: 250,
      refunded: false,
      payment_intent: paymentIntentId,
    } as Stripe.Charge);
    const earlyRefundSigned = await mock.signWebhook({
      id: "evt_pr609_early_refund",
      object: "event",
      type: "charge.refunded",
      livemode: false,
      data: { object: { id: chargeId, payment_intent: paymentIntentId } },
    });
    const earlyRefundRes = await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": earlyRefundSigned.signature },
      body: earlyRefundSigned.payload,
    });
    expect(earlyRefundRes.status).toBe(503);

    // 3. Fulfill via `checkout.session.completed`, then deliver a SECOND distinct event
    //    `checkout.session.async_payment_succeeded` for the same paid session (P2 regression:
    //    `grantPurchasedCredits` must check `operationKind === "credit_pack"`, not `"pack_purchase"`!)
    mock.sessionsById.set(sessionId, {
      ...openSession,
      status: "complete",
      payment_status: "paid",
      amount_subtotal: 500,
      currency: "usd",
      payment_intent: paymentIntentId,
    } as Stripe.Checkout.Session);

    const completedSigned = await mock.signWebhook({
      id: "evt_pr609_pack_completed",
      object: "event",
      type: "checkout.session.completed",
      livemode: false,
      data: { object: { id: sessionId } },
    });
    expect(
      (
        await app.request("/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": completedSigned.signature },
          body: completedSigned.payload,
        })
      ).status,
    ).toBe(200);
    expect((await readHouseCreditWallet(db, buyer.id)).purchasedGrant).toBe(500);

    const asyncPaidSigned = await mock.signWebhook({
      id: "evt_pr609_pack_async_succeeded",
      object: "event",
      type: "checkout.session.async_payment_succeeded",
      livemode: false,
      data: { object: { id: sessionId } },
    });
    const asyncPaidRes = await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": asyncPaidSigned.signature },
      body: asyncPaidSigned.payload,
    });
    expect(asyncPaidRes.status).toBe(200);
    expect((await readHouseCreditWallet(db, buyer.id)).purchasedGrant).toBe(500);

    // Direct `grantPurchasedCredits` idempotent replay also returns applied=false (never 409)
    const directReplay = await db.transaction((tx) =>
      grantPurchasedCredits(tx, {
        ledgerId: `checkout-pack:${sessionId}`,
        userId: buyer.id,
        credits: 500,
        entryType: "pack_purchase",
        description: "Duplicate pack grant replay",
      }),
    );
    expect(directReplay.applied).toBe(false);

    // 4. Retry the 50% partial refund (`amount_refunded = 250 / 500`) -> deducts 250 cr, wallet stays unpaused
    const partialRefundRes = await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": earlyRefundSigned.signature },
      body: earlyRefundSigned.payload,
    });
    expect(partialRefundRes.status).toBe(200);
    const walletAfterPartial = await readHouseCreditWallet(db, buyer.id);
    expect(walletAfterPartial.purchasedGrant).toBe(250);
    expect(walletAfterPartial.paused).toBe(false);

    // Duplicate distinct event at the same cumulative refund amount is an idempotent no-op
    const dupPartialSigned = await mock.signWebhook({
      id: "evt_pr609_partial_refund_dup",
      object: "event",
      type: "charge.refunded",
      livemode: false,
      data: { object: { id: chargeId, payment_intent: paymentIntentId } },
    });
    expect(
      (
        await app.request("/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": dupPartialSigned.signature },
          body: dupPartialSigned.payload,
        })
      ).status,
    ).toBe(200);
    expect((await readHouseCreditWallet(db, buyer.id)).purchasedGrant).toBe(250);

    // 5. Buyer spends 150 cr (leaving 100 cr), then Stripe refunds the remaining 50% (250 cr more -> total 500 cr):
    //    MUST deduct remaining 100 cr to 0 AND pause wallet due to the 150 cr shortfall!
    await db.transaction(async (tx) => {
      await reserveHouseCredits(tx, {
        reservationId: "pr609-spend-before-full-refund",
        userId: buyer.id,
        amount: 150,
        reason: "custom_game_host",
        description: "Spend before refund",
      });
      await settleHouseCredits(tx, {
        reservationId: "pr609-spend-before-full-refund",
        userId: buyer.id,
      });
    });
    expect((await readHouseCreditWallet(db, buyer.id)).purchasedGrant).toBe(100);

    mock.chargesById.set(chargeId, {
      id: chargeId,
      object: "charge",
      amount: 500,
      amount_refunded: 500,
      refunded: true,
      payment_intent: paymentIntentId,
    } as Stripe.Charge);
    const fullRefundSigned = await mock.signWebhook({
      id: "evt_pr609_full_refund",
      object: "event",
      type: "charge.refunded",
      livemode: false,
      data: { object: { id: chargeId, payment_intent: paymentIntentId } },
    });
    const fullRefundRes = await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": fullRefundSigned.signature },
      body: fullRefundSigned.payload,
    });
    expect(fullRefundRes.status).toBe(200);

    const walletAfterFull = await readHouseCreditWallet(db, buyer.id);
    expect(walletAfterFull.purchasedGrant).toBe(0);
    expect(walletAfterFull.paused).toBe(true);
    expect(walletAfterFull.recentEntries[0]?.entryType).toBe("admin_adjustment");
    expect(walletAfterFull.recentEntries[0]?.description).toContain("wallet paused");

    // 6. Unrelated non-credit-pack charge refund (e.g. subscription invoice charge) is acknowledged cleanly
    const unrelatedChargeId = "ch_pr609_unrelated";
    mock.chargesById.set(unrelatedChargeId, {
      id: unrelatedChargeId,
      object: "charge",
      amount: 1900,
      amount_refunded: 1900,
      refunded: true,
      payment_intent: "pi_pr609_unrelated_sub",
    } as Stripe.Charge);
    const unrelatedSigned = await mock.signWebhook({
      id: "evt_pr609_unrelated_refund",
      object: "event",
      type: "charge.refunded",
      livemode: false,
      data: { object: { id: unrelatedChargeId, payment_intent: "pi_pr609_unrelated_sub" } },
    });
    const unrelatedRes = await app.request("/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": unrelatedSigned.signature },
      body: unrelatedSigned.payload,
    });
    expect(unrelatedRes.status).toBe(200);

    // 7. F-003: Failed/canceled Stripe refund (`refund.updated`) restores credits deducted for
    //    that refund AND unpauses the shortfall-paused wallet once total shortfall drops to 0
    //    (duplicate reversal is an idempotent no-op).
    mock.chargesById.set(chargeId, {
      id: chargeId,
      object: "charge",
      amount: 500,
      amount_refunded: 250,
      refunded: false,
      payment_intent: paymentIntentId,
    } as Stripe.Charge);
    const refundFailedSigned = await mock.signWebhook({
      id: "evt_pr609_refund_failed",
      object: "event",
      type: "refund.updated",
      livemode: false,
      data: { object: { id: "re_pr609_2", charge: chargeId, payment_intent: paymentIntentId, status: "failed" } },
    });
    expect(
      (
        await app.request("/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": refundFailedSigned.signature },
          body: refundFailedSigned.payload,
        })
      ).status,
    ).toBe(200);
    const walletAfterReversal = await readHouseCreditWallet(db, buyer.id);
    // 250 cr reversed: first 150 cr forgives shortfall, remaining 100 cr restores previously deducted balance -> 100 cr & unpaused!
    expect(walletAfterReversal.purchasedGrant).toBe(100);
    expect(walletAfterReversal.paused).toBe(false);

    // Duplicate reversal event with new event ID is an idempotent no-op
    const dupReversalSigned = await mock.signWebhook({
      id: "evt_pr609_refund_failed_dup",
      object: "event",
      type: "charge.refund.updated",
      livemode: false,
      data: { object: { id: "re_pr609_2", charge: chargeId, payment_intent: paymentIntentId, status: "failed" } },
    });
    expect(
      (
        await app.request("/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": dupReversalSigned.signature },
          body: dupReversalSigned.payload,
        })
      ).status,
    ).toBe(200);
    expect((await readHouseCreditWallet(db, buyer.id)).purchasedGrant).toBe(100);

    // 8. F-002: Conflicting fallback session carrying buyer's operationId but different sessionId & PI
    //    MUST NOT claw back buyer's completed purchase!
    const [buyerOp] = await db
      .select()
      .from(schema.billingCheckoutOperations)
      .where(eq(schema.billingCheckoutOperations.stripeSessionId, sessionId));
    expect(buyerOp).toBeDefined();
    const roguePiId = "pi_pr609_rogue_conflict";
    const rogueChargeId = "ch_pr609_rogue_conflict";
    mock.sessionsById.set("cs_pr609_rogue", {
      id: "cs_pr609_rogue",
      object: "checkout.session",
      mode: "payment",
      status: "complete",
      payment_status: "paid",
      payment_intent: roguePiId,
      customer: "cus_rogue_other",
      client_reference_id: buyerOp!.id,
      metadata: { operationId: buyerOp!.id, userId: buyer.id },
    } as unknown as Stripe.Checkout.Session);
    mock.chargesById.set(rogueChargeId, {
      id: rogueChargeId,
      object: "charge",
      amount: 500,
      amount_refunded: 500,
      refunded: true,
      payment_intent: roguePiId,
      customer: "cus_rogue_other",
    } as Stripe.Charge);
    const rogueSigned = await mock.signWebhook({
      id: "evt_pr609_rogue_refund",
      object: "event",
      type: "charge.refunded",
      livemode: false,
      data: { object: { id: rogueChargeId, payment_intent: roguePiId } },
    });
    expect(
      (
        await app.request("/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": rogueSigned.signature },
          body: rogueSigned.payload,
        })
      ).status,
    ).toBe(200);
    // Buyer's 100 cr balance and unpaused state remain completely untouched!
    const walletAfterRogue = await readHouseCreditWallet(db, buyer.id);
    expect(walletAfterRogue.purchasedGrant).toBe(100);
    expect(walletAfterRogue.paused).toBe(false);

    // 9. F-001: Locally expired or failed credit-pack checkout that actually paid and refunded
    //    reconciles atomically (fulfills + claws back = 0 net credits), and later delayed
    //    `checkout.session.completed` never revives refunded credits!
    for (const staleStatus of ["expired", "failed"] as const) {
      const staleBuyer = await seedUser(`refund-stale-${staleStatus}`);
      const staleToken = await createSessionToken(staleBuyer.id);
      const staleCoRes = await app.request("/api/billing/checkout/credit-pack", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${staleToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          catalogKey: "credit_pack_500",
          idempotencyKey: `pr609-stale-${staleStatus}`,
        }),
      });
      expect(staleCoRes.status).toBe(200);
      const { sessionId: staleSessionId } = (await staleCoRes.json()) as { sessionId: string };
      await db
        .update(schema.billingCheckoutOperations)
        .set({ status: staleStatus })
        .where(eq(schema.billingCheckoutOperations.stripeSessionId, staleSessionId));

      const stalePi = `pi_pr609_${staleStatus}`;
      const staleCh = `ch_pr609_${staleStatus}`;
      const baseStaleSession = mock.sessionsById.get(staleSessionId)!;
      mock.sessionsById.set(staleSessionId, {
        ...baseStaleSession,
        status: "complete",
        payment_status: "paid",
        amount_subtotal: 500,
        currency: "usd",
        payment_intent: stalePi,
      } as Stripe.Checkout.Session);
      mock.chargesById.set(staleCh, {
        id: staleCh,
        object: "charge",
        amount: 500,
        amount_refunded: 500,
        refunded: true,
        payment_intent: stalePi,
        customer: baseStaleSession.customer,
      } as Stripe.Charge);

      const staleRefundSigned = await mock.signWebhook({
        id: `evt_pr609_stale_refund_${staleStatus}`,
        object: "event",
        type: "charge.refunded",
        livemode: false,
        data: { object: { id: staleCh, payment_intent: stalePi } },
      });
      expect(
        (
          await app.request("/api/webhooks/stripe", {
            method: "POST",
            headers: { "stripe-signature": staleRefundSigned.signature },
            body: staleRefundSigned.payload,
          })
        ).status,
      ).toBe(200);
      expect((await readHouseCreditWallet(db, staleBuyer.id)).purchasedGrant).toBe(0);

      // Delayed `checkout.session.completed` arriving afterward MUST NOT grant refunded credits!
      const lateCompletedSigned = await mock.signWebhook({
        id: `evt_pr609_stale_late_comp_${staleStatus}`,
        object: "event",
        type: "checkout.session.completed",
        livemode: false,
        data: { object: { id: staleSessionId } },
      });
      expect(
        (
          await app.request("/api/webhooks/stripe", {
            method: "POST",
            headers: { "stripe-signature": lateCompletedSigned.signature },
            body: lateCompletedSigned.payload,
          })
        ).status,
      ).toBe(200);
      expect((await readHouseCreditWallet(db, staleBuyer.id)).purchasedGrant).toBe(0);
    }

    // 10. F-003 (standalone `refund.failed`) & F-004 (ban/unban MUST preserve refund-shortfall wallet pause,
    //     both when shortfall occurred before ban and during ban, and `refund.failed` unpauses once shortfall clears!)
    await seedRBAC(db);
    const banAdmin = await seedUser("pr609-ban-admin");
    const [banAdminRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, "admin"));
    await db.insert(schema.userRoles).values({
      userId: banAdmin.id,
      roleId: banAdminRole!.id,
      grantedBy: banAdmin.id,
    });

    // 10a. Shortfall BEFORE ban -> ban -> unban MUST keep wallet paused; standalone `refund.failed` restores & unpauses!
    const preBanUser = await seedUser("pr609-shortfall-preban");
    const preBanToken = await createSessionToken(preBanUser.id);
    const preBanCo = await app.request("/api/billing/checkout/credit-pack", {
      method: "POST",
      headers: { Authorization: `Bearer ${preBanToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ catalogKey: "credit_pack_500", idempotencyKey: "pr609-preban-1" }),
    });
    const { sessionId: preBanSid } = (await preBanCo.json()) as { sessionId: string };
    const preBanPi = "pi_pr609_preban";
    const preBanCh = "ch_pr609_preban";
    const preBanSess = mock.sessionsById.get(preBanSid)!;
    mock.sessionsById.set(preBanSid, {
      ...preBanSess,
      status: "complete",
      payment_status: "paid",
      amount_subtotal: 500,
      currency: "usd",
      payment_intent: preBanPi,
    } as Stripe.Checkout.Session);
    const preBanComp = await mock.signWebhook({
      id: "evt_pr609_preban_comp",
      object: "event",
      type: "checkout.session.completed",
      livemode: false,
      data: { object: { id: preBanSid } },
    });
    expect(
      (await app.request("/api/webhooks/stripe", { method: "POST", headers: { "stripe-signature": preBanComp.signature }, body: preBanComp.payload })).status,
    ).toBe(200);
    // Spend 200 cr so full refund leaves a 200 cr shortfall and pauses wallet
    await db.transaction(async (tx) => {
      await reserveHouseCredits(tx, { reservationId: "pr609-preban-spend", userId: preBanUser.id, amount: 200, reason: "custom_game_host", description: "Spend" });
      await settleHouseCredits(tx, { reservationId: "pr609-preban-spend", userId: preBanUser.id });
    });
    mock.chargesById.set(preBanCh, {
      id: preBanCh,
      object: "charge",
      amount: 500,
      amount_refunded: 500,
      refunded: true,
      payment_intent: preBanPi,
      customer: preBanSess.customer,
    } as Stripe.Charge);
    const preBanRef = await mock.signWebhook({
      id: "evt_pr609_preban_ref",
      object: "event",
      type: "charge.refunded",
      livemode: false,
      data: { object: { id: preBanCh, payment_intent: preBanPi } },
    });
    expect(
      (await app.request("/api/webhooks/stripe", { method: "POST", headers: { "stripe-signature": preBanRef.signature }, body: preBanRef.payload })).status,
    ).toBe(200);
    expect((await readHouseCreditWallet(db, preBanUser.id)).paused).toBe(true);

    // Ban then unban -> wallet MUST stay paused while 200 cr shortfall remains!
    await db.transaction((tx) =>
      banAccountInTransaction(tx, { actorId: banAdmin.id, userId: preBanUser.id, reason: "Temp ban" }),
    );
    await db.transaction((tx) =>
      unbanAccountInTransaction(tx, { actorId: banAdmin.id, userId: preBanUser.id }),
    );
    expect((await readHouseCreditWallet(db, preBanUser.id)).paused).toBe(true);

    // Standalone `refund.failed` (with amount_refunded back to 0) restores 300 deducted cr AND unpauses wallet!
    mock.chargesById.set(preBanCh, {
      id: preBanCh,
      object: "charge",
      amount: 500,
      amount_refunded: 0,
      refunded: false,
      payment_intent: preBanPi,
      customer: preBanSess.customer,
    } as Stripe.Charge);
    const standaloneRefundFailed = await mock.signWebhook({
      id: "evt_pr609_preban_ref_failed",
      object: "event",
      type: "refund.failed",
      livemode: false,
      data: { object: { id: "re_pr609_preban", charge: preBanCh, payment_intent: preBanPi, status: "failed" } },
    });
    expect(
      (await app.request("/api/webhooks/stripe", { method: "POST", headers: { "stripe-signature": standaloneRefundFailed.signature }, body: standaloneRefundFailed.payload })).status,
    ).toBe(200);
    const preBanAfterFailed = await readHouseCreditWallet(db, preBanUser.id);
    expect(preBanAfterFailed.purchasedGrant).toBe(300);
    expect(preBanAfterFailed.paused).toBe(false);

    // 10b. Shortfall incurred DURING ban -> unban MUST keep wallet paused, and later `refund.failed` unpauses cleanly!
    const midBanUser = await seedUser("pr609-shortfall-midban");
    const midBanToken = await createSessionToken(midBanUser.id);
    const midBanCo = await app.request("/api/billing/checkout/credit-pack", {
      method: "POST",
      headers: { Authorization: `Bearer ${midBanToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ catalogKey: "credit_pack_500", idempotencyKey: "pr609-midban-1" }),
    });
    const { sessionId: midBanSid } = (await midBanCo.json()) as { sessionId: string };
    const midBanPi = "pi_pr609_midban";
    const midBanCh = "ch_pr609_midban";
    const midBanSess = mock.sessionsById.get(midBanSid)!;
    mock.sessionsById.set(midBanSid, {
      ...midBanSess,
      status: "complete",
      payment_status: "paid",
      amount_subtotal: 500,
      currency: "usd",
      payment_intent: midBanPi,
    } as Stripe.Checkout.Session);
    const midBanComp = await mock.signWebhook({
      id: "evt_pr609_midban_comp",
      object: "event",
      type: "checkout.session.completed",
      livemode: false,
      data: { object: { id: midBanSid } },
    });
    expect(
      (await app.request("/api/webhooks/stripe", { method: "POST", headers: { "stripe-signature": midBanComp.signature }, body: midBanComp.payload })).status,
    ).toBe(200);
    await db.transaction(async (tx) => {
      await reserveHouseCredits(tx, { reservationId: "pr609-midban-spend", userId: midBanUser.id, amount: 250, reason: "custom_game_host", description: "Spend" });
      await settleHouseCredits(tx, { reservationId: "pr609-midban-spend", userId: midBanUser.id });
    });
    // Ban BEFORE the refund arrives
    await db.transaction((tx) =>
      banAccountInTransaction(tx, { actorId: banAdmin.id, userId: midBanUser.id, reason: "Mid ban" }),
    );
    mock.chargesById.set(midBanCh, {
      id: midBanCh,
      object: "charge",
      amount: 500,
      amount_refunded: 500,
      refunded: true,
      payment_intent: midBanPi,
      customer: midBanSess.customer,
    } as Stripe.Charge);
    const midBanRef = await mock.signWebhook({
      id: "evt_pr609_midban_ref",
      object: "event",
      type: "charge.refunded",
      livemode: false,
      data: { object: { id: midBanCh, payment_intent: midBanPi } },
    });
    expect(
      (await app.request("/api/webhooks/stripe", { method: "POST", headers: { "stripe-signature": midBanRef.signature }, body: midBanRef.payload })).status,
    ).toBe(200);
    // Unban while 250 cr shortfall is still unpaid -> wallet MUST remain paused!
    await db.transaction((tx) =>
      unbanAccountInTransaction(tx, { actorId: banAdmin.id, userId: midBanUser.id }),
    );
    expect((await readHouseCreditWallet(db, midBanUser.id)).paused).toBe(true);

    // Refund then fails -> restores 250 deducted cr AND unpauses cleanly!
    mock.chargesById.set(midBanCh, {
      id: midBanCh,
      object: "charge",
      amount: 500,
      amount_refunded: 0,
      refunded: false,
      payment_intent: midBanPi,
      customer: midBanSess.customer,
    } as Stripe.Charge);
    const midBanRefFailed = await mock.signWebhook({
      id: "evt_pr609_midban_ref_failed",
      object: "event",
      type: "refund.failed",
      livemode: false,
      data: { object: { id: "re_pr609_midban", charge: midBanCh, payment_intent: midBanPi, status: "failed" } },
    });
    expect(
      (await app.request("/api/webhooks/stripe", { method: "POST", headers: { "stripe-signature": midBanRefFailed.signature }, body: midBanRefFailed.payload })).status,
    ).toBe(200);
    const midBanAfterFailed = await readHouseCreditWallet(db, midBanUser.id);
    expect(midBanAfterFailed.purchasedGrant).toBe(250);
    expect(midBanAfterFailed.paused).toBe(false);
  });
});
