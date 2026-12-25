import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { requireAuth, type AuthEnv } from "../middleware/auth.js";
import {
  DATABASE_STATE_HEADER,
  databaseWakingResponse,
} from "../middleware/database-wake.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";
import {
  readPublicBillingCatalogProjection,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { requireAccountAdmin } from "../services/account-spending.js";
import { GenerationAdmissionError } from "../services/generation-admission-error.js";
import {
  grantPurchasedCredits,
  HouseCreditsError,
} from "../services/house-credits.js";
import { reclaimExpiredSuspendedGameCredits } from "../services/frontier-seat-billing.js";
import {
  parseAdminBillingWindow,
  readAdminBillingMarginTelemetry,
} from "../services/admin-billing-margin.js";
import {
  BillingError,
  createBillingCheckout,
  createBillingPortalSession,
  createStripeBillingClient,
  grantAdminCompPass,
  handleStripeWebhook,
  readUserBillingSummary,
  resolveStripeRuntimeConfig,
  revokeAdminCompPass,
  syncBillingCatalogFromStripe,
  type StripeBillingClient,
  type StripeRuntimeConfig,
} from "../services/stripe-billing.js";

export interface BillingRoutesOptions {
  stripeClient?: StripeBillingClient;
  resolveConfig?: () => StripeRuntimeConfig;
  resolveWebBaseUrl?: () => string;
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  store?: PublicProjectionStore;
}

function defaultResolveWebBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const configured = env.WEB_BASE_URL?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.origin;
      }
    } catch {
      // Fall through to CORS_ORIGINS / dev default.
    }
  }
  const firstCors = (env.CORS_ORIGINS ?? env.CORS_ORIGIN ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .find(Boolean);
  if (firstCors) {
    try {
      const parsed = new URL(firstCors);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.origin;
      }
    } catch {
      // Fall through.
    }
  }
  return "http://localhost:3001";
}

function readOptionalIdempotencyKey(
  body: Record<string, unknown>,
  headerValue: string | undefined,
): string | undefined {
  const fromBody =
    typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
  const fromHeader = headerValue?.trim() ?? "";
  const chosen = fromBody || fromHeader;
  if (!chosen) return undefined;
  if (chosen.length > 128) {
    throw new BillingError(
      "invalid_idempotency_key",
      "Idempotency key must be 128 characters or fewer.",
      400,
    );
  }
  return chosen;
}

export function createBillingRoutes(
  db: DrizzleDB,
  options: BillingRoutesOptions = {},
) {
  const app = new Hono<AuthEnv>();
  let cachedClient: { secretKey: string; client: StripeBillingClient } | null =
    null;

  function getConfig(): StripeRuntimeConfig {
    return options.resolveConfig
      ? options.resolveConfig()
      : resolveStripeRuntimeConfig();
  }

  function getStripeClient(config: StripeRuntimeConfig): StripeBillingClient {
    if (options.stripeClient) return options.stripeClient;
    if (!config.secretKey) {
      throw new BillingError(
        "stripe_not_configured",
        "Stripe billing is not configured in this environment.",
        503,
      );
    }
    if (!cachedClient || cachedClient.secretKey !== config.secretKey) {
      cachedClient = {
        secretKey: config.secretKey,
        client: createStripeBillingClient(config.secretKey),
      };
    }
    return cachedClient.client;
  }

  function getWebBaseUrl(): string {
    return (
      options.resolveWebBaseUrl
        ? options.resolveWebBaseUrl()
        : defaultResolveWebBaseUrl()
    ).replace(/\/+$/, "");
  }

  app.onError((error, c) => {
    if (error instanceof BillingError) {
      return c.json({ error: error.message, code: error.code }, error.status);
    }
    if (error instanceof HouseCreditsError) {
      return c.json({ error: error.message, code: error.code }, error.status);
    }
    if (error instanceof GenerationAdmissionError) {
      return c.json({ error: error.message, code: error.code }, error.status);
    }
    if (isTransientDatabaseWakeError(error)) {
      options.onDatabaseWakeFailure?.();
      return databaseWakingResponse(c, error);
    }
    console.error("[billing]", error);
    return c.json({ error: "Billing request failed." }, 500);
  });

  // Public catalog read (safe metadata only — zero secrets).
  // Reads from S3 public projection first (0 DB queries on hit) and combines
  // with live runtime Stripe config flags.
  app.get("/api/billing/catalog", async (c) => {
    c.header("Cache-Control", "public, max-age=60");
    const config = getConfig();
    const result = await readPublicBillingCatalogProjection(db, config.mode, {
      ...(options.ensureDatabaseReady ? { ensureDatabaseReady: options.ensureDatabaseReady } : {}),
      ...(options.store ? { store: options.store } : {}),
    });
    c.header(PROJECTION_HEADER, result.source);
    c.header(DATABASE_STATE_HEADER, result.dbState);
    return c.json({
      stripeConfigured: config.configured,
      checkoutConfigured: config.webhookConfigured,
      stripeMode: config.mode,
      items: result.data,
    });
  });

  // Authenticated billing wallet & checkout routes.
  app.use("/api/billing/wallet", requireAuth(db));
  app.use("/api/billing/checkout/*", requireAuth(db));
  app.use("/api/billing/portal", requireAuth(db));
  app.use("/api/admin/billing/*", requireAuth(db));

  app.use("/api/billing/*", async (c, next) => {
    if (c.req.path !== "/api/billing/catalog") {
      c.header("Cache-Control", "private, no-store");
    }
    await next();
  });
  app.use("/api/admin/billing/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });

  app.get("/api/billing/wallet", async (c) => {
    const config = getConfig();
    const user = c.get("user");
    await reclaimExpiredSuspendedGameCredits(db, { userId: user.id });
    const summary = await readUserBillingSummary(db, user.id, config);
    return c.json(summary);
  });

  async function parseJsonObject(
    c: { req: { json: () => Promise<unknown> } },
  ): Promise<Record<string, unknown>> {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return {};
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new BillingError("invalid_body", "Expected a JSON object.", 400);
    }
    return body as Record<string, unknown>;
  }

  app.post("/api/billing/checkout/subscription", async (c) => {
    const config = getConfig();
    if (!config.webhookConfigured) {
      throw new BillingError(
        "stripe_webhook_not_configured",
        "Stripe checkout is temporarily unavailable until webhook fulfillment is configured.",
        503,
      );
    }
    const client = getStripeClient(config);
    const user = c.get("user");
    const body = await parseJsonObject(c);
    const catalogKey =
      typeof body.catalogKey === "string" && body.catalogKey.trim()
        ? body.catalogKey.trim()
        : "game_master_monthly";
    const idempotencyKey = readOptionalIdempotencyKey(
      body,
      c.req.header("idempotency-key"),
    );

    const [userRow] = await db
      .select({ displayName: schema.users.displayName })
      .from(schema.users)
      .where(eq(schema.users.id, user.id));

    const webBase = getWebBaseUrl();
    const result = await createBillingCheckout(db, client, {
      userId: user.id,
      userDisplayName: userRow?.displayName ?? user.displayName,
      catalogKey,
      expectedKind: "subscription",
      idempotencyKey,
      successUrl: `${webBase}/billing?checkout=success`,
      cancelUrl: `${webBase}/billing?checkout=canceled`,
      mode: config.mode,
    });

    if (c.req.header("accept")?.includes("text/html")) {
      return c.redirect(result.url, 303);
    }
    return c.json(result);
  });

  app.post("/api/billing/checkout/credit-pack", async (c) => {
    const config = getConfig();
    if (!config.webhookConfigured) {
      throw new BillingError(
        "stripe_webhook_not_configured",
        "Stripe checkout is temporarily unavailable until webhook fulfillment is configured.",
        503,
      );
    }
    const client = getStripeClient(config);
    const user = c.get("user");
    const body = await parseJsonObject(c);
    const catalogKey =
      typeof body.catalogKey === "string" ? body.catalogKey.trim() : "";
    if (!catalogKey) {
      throw new BillingError(
        "catalog_key_required",
        "Select a credit pack to purchase.",
        400,
      );
    }
    const idempotencyKey = readOptionalIdempotencyKey(
      body,
      c.req.header("idempotency-key"),
    );

    const [userRow] = await db
      .select({ displayName: schema.users.displayName })
      .from(schema.users)
      .where(eq(schema.users.id, user.id));

    const webBase = getWebBaseUrl();
    const result = await createBillingCheckout(db, client, {
      userId: user.id,
      userDisplayName: userRow?.displayName ?? user.displayName,
      catalogKey,
      expectedKind: "credit_pack",
      idempotencyKey,
      successUrl: `${webBase}/billing?checkout=success`,
      cancelUrl: `${webBase}/billing?checkout=canceled`,
      mode: config.mode,
    });

    if (c.req.header("accept")?.includes("text/html")) {
      return c.redirect(result.url, 303);
    }
    return c.json(result);
  });

  app.post("/api/billing/portal", async (c) => {
    const config = getConfig();
    const client = getStripeClient(config);
    const user = c.get("user");
    const webBase = getWebBaseUrl();
    const result = await createBillingPortalSession(db, client, {
      userId: user.id,
      returnUrl: `${webBase}/billing`,
      mode: config.mode,
    });

    if (c.req.header("accept")?.includes("text/html")) {
      return c.redirect(result.url, 303);
    }
    return c.json(result);
  });

  // Unauthenticated raw-body Stripe webhook endpoint verified strictly via Stripe-Signature.
  app.post("/api/webhooks/stripe", async (c) => {
    const config = getConfig();
    if (!config.webhookSecret) {
      throw new BillingError(
        "stripe_webhook_not_configured",
        "Stripe webhook signing secret is not configured.",
        503,
      );
    }
    const client = getStripeClient(config);
    const rawBody = await c.req.text();
    const signature = c.req.header("stripe-signature");

    const result = await handleStripeWebhook(db, client, {
      rawBody,
      signature,
      webhookSecret: config.webhookSecret,
      mode: config.mode,
      beforeDatabaseAccess: options.ensureDatabaseReady
        ? async () => {
            const dbState = await options.ensureDatabaseReady!();
            c.header(DATABASE_STATE_HEADER, dbState);
          }
        : undefined,
    });
    return c.json({ received: true, ...result });
  });

  // Admin billing inspection, catalog sync, & idempotent support grants.
  app.post("/api/admin/billing/sync-catalog", async (c) => {
    await requireAccountAdmin(db, c.get("user").id);
    const config = getConfig();
    const client = getStripeClient(config);
    const result = await syncBillingCatalogFromStripe(
      db,
      client,
      config.mode,
      options.store ? { projectionStore: options.store } : {},
    );
    return c.json(result);
  });

  app.get("/api/admin/billing/accounts/:userId", async (c) => {
    await requireAccountAdmin(db, c.get("user").id);
    const config = getConfig();
    const targetUserId = c.req.param("userId");
    const summary = await readUserBillingSummary(db, targetUserId, config, {
      includeAdminDetails: true,
    });
    return c.json(summary);
  });

  app.get("/api/admin/billing/margin", async (c) => {
    const actorId = c.get("user").id;
    await requireAccountAdmin(db, actorId);
    const window = parseAdminBillingWindow(c.req.query("window"));
    if (!window) {
      throw new BillingError(
        "invalid_window",
        "Window must be one of 24h, 7d, 30d, or all.",
        400,
      );
    }
    const config = getConfig();
    const telemetry = await readAdminBillingMarginTelemetry(db, {
      stripeMode: config.mode,
      window,
    });
    return c.json(telemetry);
  });

  app.post("/api/admin/billing/grants", async (c) => {
    const actorId = c.get("user").id;
    await requireAccountAdmin(db, actorId);
    const body = await parseJsonObject(c);
    const actionId =
      typeof body.actionId === "string" ? body.actionId.trim() : "";
    const targetUserId =
      typeof body.userId === "string" ? body.userId.trim() : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    const credits = typeof body.credits === "number" ? body.credits : NaN;

    if (!actionId || actionId.length > 128) {
      throw new BillingError(
        "invalid_action_id",
        "A unique actionId is required for idempotent credit grants.",
        400,
      );
    }
    if (!targetUserId) {
      throw new BillingError("invalid_user_id", "Target userId is required.", 400);
    }
    if (!reason || reason.length > 500) {
      throw new BillingError(
        "invalid_reason",
        "A grant reason (1-500 chars) is required.",
        400,
      );
    }

    const result = await db.transaction((tx) =>
      grantPurchasedCredits(tx, {
        ledgerId: `admin-grant:${actionId}`,
        userId: targetUserId,
        credits,
        entryType: "admin_grant",
        referenceId: actionId,
        // Keep internal operator audit reasons restricted to metadata; never expose them to recipients.
        description: "House Credits support grant",
        metadata: { actorId, reason },
      }),
    );

    return c.json({
      applied: result.applied,
      wallet: {
        monthlyBalance: result.wallet.monthlyBalance,
        purchasedGrant: result.wallet.purchasedGrant,
        totalCredits: result.wallet.monthlyBalance + result.wallet.purchasedGrant,
        monthlyAllowanceCap: result.wallet.monthlyAllowanceCap,
      },
      entry: result.entry,
    });
  });

  app.post("/api/admin/billing/comp-passes", async (c) => {
    const actorId = c.get("user").id;
    await requireAccountAdmin(db, actorId);
    const body = await parseJsonObject(c);
    const actionId =
      typeof body.actionId === "string" ? body.actionId.trim() : "";
    const targetUserId =
      typeof body.userId === "string" ? body.userId.trim() : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    const months = typeof body.months === "number" ? body.months : NaN;
    const credits =
      body.credits === undefined
        ? 0
        : typeof body.credits === "number"
          ? body.credits
          : NaN;

    const result = await grantAdminCompPass(db, {
      actionId,
      userId: targetUserId,
      actorId,
      months,
      credits,
      reason,
    });

    return c.json(result);
  });

  app.post("/api/admin/billing/comp-passes/revoke", async (c) => {
    const actorId = c.get("user").id;
    await requireAccountAdmin(db, actorId);
    const body = await parseJsonObject(c);
    const targetUserId =
      typeof body.userId === "string" ? body.userId.trim() : "";
    const expectedCompPassId =
      typeof body.expectedCompPassId === "string"
        ? body.expectedCompPassId.trim()
        : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";

    const result = await revokeAdminCompPass(db, {
      userId: targetUserId,
      actorId,
      expectedCompPassId,
      reason,
    });

    return c.json(result);
  });

  return app;
}
