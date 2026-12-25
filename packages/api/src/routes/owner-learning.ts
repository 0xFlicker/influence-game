import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { and, eq, gt, sql } from "drizzle-orm";
import { isTransientDatabaseWakeError, type DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import {
  getCloudAuthStateTransport,
  isDynamoAuthUnavailableError,
  lookupAcrossSeedBoundary,
} from "../lib/aws-dynamodb-auth-state.js";
import {
  isSnapshotActiveUser,
  isTokenIssuedAfterUserRevocation,
} from "../services/auth-state-sync.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import { requireAuth, type AuthEnv } from "../middleware/auth.js";
import {
  authStateUnavailableResponse,
  databaseWakingResponse,
} from "../middleware/database-wake.js";
import {
  dismissOwnerLearningPrompt,
  OwnerLearningAnalyticsError,
  recordOwnerLearningManualEditorOpened,
  recordOwnerLearningMcpOfferViewed,
  recordOwnerLearningPromptImpression,
  recordOwnerLearningRecommendationsViewed,
} from "../services/owner-learning-analytics.js";
import {
  applyOwnedOwnerLearningReview,
  OwnerLearningApplyError,
} from "../services/owner-learning-apply.js";
import {
  parseOwnerLearningGameIds,
  parseOwnerLearningStartIdempotencyKey,
} from "../services/owner-learning-contracts.js";
import {
  OwnerLearningEligibilityError,
} from "../services/owner-learning-eligibility.js";
import { readOwnerLearningEligibleInputsZeroWake } from "../services/shell-state-sync.js";
import {
  getOwnedOwnerLearningReview,
  getOwnedOwnerLearningReviewStatus,
  listOpenOwnedOwnerLearningReviews,
  listOwnedAgentLearningHistory,
  OwnerLearningReadError,
} from "../services/owner-learning-read.js";
import {
  OwnerLearningRetryError,
  retryOwnedOwnerLearningReview,
} from "../services/owner-learning-retry.js";
import {
  OwnerLearningStartError,
  preflightOwnerLearningReview,
  startOwnerLearningReview,
  type OwnerLearningEvidenceProjector,
} from "../services/owner-learning-review.js";
import {
  ownerLearningGenerationEnabled,
  publicOwnerLearningPreflight,
  publicOwnerLearningStart,
} from "../services/owner-learning-public.js";
import {
  OwnerLearningResolutionError,
  resolveOwnedOwnerLearningReview,
} from "../services/owner-learning-resolution.js";
import { parseMcpOAuthScopeSet } from "../services/mcp-scope-policy.js";
import {
  OWNER_LEARNING_MCP_READ_SCOPES,
  OWNER_LEARNING_MCP_REQUIRED_SCOPES_VERSION,
} from "../services/owner-learning-mcp-policy.js";

export function createOwnerLearningRoutes(
  db: DrizzleDB,
  dependencies: {
    generationEnabled?: boolean;
    projector?: OwnerLearningEvidenceProjector;
    now?: () => Date;
    ensureDatabaseReady?: () => Promise<"warm" | "woken">;
    onDatabaseWakeFailure?: () => void;
  } = {},
) {
  const app = new Hono<AuthEnv>();
  const generationEnabled = dependencies.generationEnabled
    ?? ownerLearningGenerationEnabled();
  const now = dependencies.now ?? (() => new Date());

  app.onError((error, c) => {
    if (isTransientDatabaseWakeError(error)) {
      dependencies.onDatabaseWakeFailure?.();
      return databaseWakingResponse(c, error);
    }
    if (isDynamoAuthUnavailableError(error)) {
      return authStateUnavailableResponse(c, error);
    }
    throw error;
  });

  app.get("/api/agent-learning/eligible-inputs", requireAuth(db, {
    ensureDatabaseReady: dependencies.ensureDatabaseReady,
  }), async (c) => {
    const ownerUserId = c.get("user").id;
    const currentNow = now();
    const [eligible, connectionState] = await Promise.all([
      readOwnerLearningEligibleInputsZeroWake(db, ownerUserId, {
        now: currentNow,
        ensureDatabaseReady: dependencies.ensureDatabaseReady,
      }),
      ownerMcpConnectionState(db, ownerUserId, currentNow, {
        ensureDatabaseReady: dependencies.ensureDatabaseReady,
      }),
    ]);
    return c.json({
      ...eligible,
      mcp: {
        connectionState,
        requiredScopesVersion: OWNER_LEARNING_MCP_REQUIRED_SCOPES_VERSION,
      },
    });
  });

  app.post("/api/agent-learning/prompts/impression", requireAuth(db), async (c) => {
    const body = await strictJsonBody(c, ["threshold"]);
    if (!body.ok) return c.json(body.error, 400);
    if (body.value.threshold !== 1 && body.value.threshold !== 3) {
      return errorResponse(c, 400, "invalid_input", "threshold must be 1 or 3");
    }
    try {
      return c.json(await recordOwnerLearningPromptImpression(db, {
        ownerUserId: c.get("user").id,
        threshold: body.value.threshold,
        now: now(),
      }));
    } catch (error) {
      return mapOwnerLearningError(c, error);
    }
  });

  app.post("/api/agent-learning/prompts/dismiss", requireAuth(db), async (c) => {
    let agentProfileId: string | undefined;
    let gameKind: "influence" | "werewolf" | undefined;
    const contentType = c.req.header("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const body = await strictJsonBody(c, ["agentProfileId", "gameKind"]);
      if (!body.ok) return c.json(body.error, 400);
      if (body.value.agentProfileId !== undefined) {
        agentProfileId = requiredIdentifier(body.value.agentProfileId, "agentProfileId");
      }
      if (body.value.gameKind !== undefined) {
        if (body.value.gameKind !== "influence" && body.value.gameKind !== "werewolf") {
          return errorResponse(c, 400, "invalid_input", "gameKind must be influence or werewolf");
        }
        gameKind = body.value.gameKind;
      }
    }
    try {
      return c.json(await dismissOwnerLearningPrompt(db, {
        ownerUserId: c.get("user").id,
        ...(agentProfileId ? { agentProfileId } : {}),
        ...(gameKind ? { gameKind } : {}),
        now: now(),
      }));
    } catch (error) {
      return mapOwnerLearningError(c, error);
    }
  });

  app.get("/api/agent-learning/agents/:agentProfileId/history", requireAuth(db), async (c) => {
    const rawLimit = c.req.query("limit");
    const parsedLimit = rawLimit != null ? Number.parseInt(rawLimit, 10) : undefined;
    try {
      return c.json({
        reviews: await listOwnedAgentLearningHistory(db, {
          ownerUserId: c.get("user").id,
          agentProfileId: requiredIdentifier(c.req.param("agentProfileId"), "agentProfileId"),
          ...(parsedLimit != null && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
        }),
      });
    } catch (error) {
      return mapOwnerLearningError(c, error);
    }
  });

  app.post("/api/agent-learning/reviews/preflight", requireAuth(db), async (c) => {
    const body = await strictJsonBody(c, ["agentProfileId", "gameIds"]);
    if (!body.ok) return c.json(body.error, 400);
    try {
      const preflight = await preflightOwnerLearningReview(db, {
        ownerUserId: c.get("user").id,
        agentProfileId: requiredIdentifier(body.value.agentProfileId, "agentProfileId"),
        gameIds: requiredGameIds(body.value.gameIds),
      }, { projector: dependencies.projector });
      return c.json(publicOwnerLearningPreflight(preflight, generationEnabled));
    } catch (error) {
      return mapOwnerLearningError(c, error);
    }
  });

  app.get("/api/agent-learning/reviews/open", requireAuth(db), async (c) => {
    return c.json(await listOpenOwnedOwnerLearningReviews(db, {
      ownerUserId: c.get("user").id,
    }));
  });

  app.post("/api/agent-learning/reviews", requireAuth(db), async (c) => {
    const body = await strictJsonBody(c, [
      "agentProfileId",
      "gameIds",
      "idempotencyKey",
      "reviewScope",
      "modelTier",
      "useHouseCredits",
      "includePendingMemory",
    ]);
    if (!body.ok) return c.json(body.error, 400);
    if (body.value.useHouseCredits !== undefined && typeof body.value.useHouseCredits !== "boolean") {
      return errorResponse(c, 400, "invalid_input", "useHouseCredits must be a boolean");
    }
    if (
      body.value.includePendingMemory !== undefined
      && typeof body.value.includePendingMemory !== "boolean"
    ) {
      return errorResponse(c, 400, "invalid_input", "includePendingMemory must be a boolean");
    }
    let idempotencyKey: string;
    try {
      idempotencyKey = parseOwnerLearningStartIdempotencyKey(body.value.idempotencyKey);
    } catch (error) {
      return errorResponse(c, 400, "invalid_idempotency_key", message(error));
    }
    try {
      const result = await startOwnerLearningReview(db, {
        ownerUserId: c.get("user").id,
        agentProfileId: requiredIdentifier(body.value.agentProfileId, "agentProfileId"),
        gameIds: requiredGameIds(body.value.gameIds),
        idempotencyKey,
        ...(body.value.reviewScope !== undefined ? { reviewScope: body.value.reviewScope } : {}),
        ...(body.value.modelTier !== undefined ? { modelTier: body.value.modelTier } : {}),
        ...(body.value.useHouseCredits !== undefined ? { useHouseCredits: body.value.useHouseCredits } : {}),
        ...(body.value.includePendingMemory !== undefined
          ? { includePendingMemory: body.value.includePendingMemory }
          : {}),
      }, {
        projector: dependencies.projector,
        generationEnabled,
        now: now(),
      });
      return c.json(publicOwnerLearningStart(result));
    } catch (error) {
      return mapOwnerLearningError(c, error);
    }
  });

  app.get("/api/agent-learning/reviews/:reviewId", requireAuth(db), async (c) => {
    try {
      return c.json(await getOwnedOwnerLearningReview(db, {
        ownerUserId: c.get("user").id,
        reviewId: c.req.param("reviewId"),
        ...(c.req.query("agentProfileId")
          ? { agentProfileId: c.req.query("agentProfileId") }
          : {}),
      }));
    } catch (error) {
      return mapOwnerLearningError(c, error);
    }
  });

  app.get("/api/agent-learning/reviews/:reviewId/status", requireAuth(db), async (c) => {
    try {
      return c.json(await getOwnedOwnerLearningReviewStatus(db, {
        ownerUserId: c.get("user").id,
        reviewId: c.req.param("reviewId"),
        ...(c.req.query("agentProfileId")
          ? { agentProfileId: c.req.query("agentProfileId") }
          : {}),
      }));
    } catch (error) {
      return mapOwnerLearningError(c, error);
    }
  });

  app.post("/api/agent-learning/reviews/:reviewId/retry", requireAuth(db), async (c) => {
    const ownerUserId = c.get("user").id;
    try {
      return c.json(await retryOwnedOwnerLearningReview(db, {
        ownerUserId,
        reviewId: c.req.param("reviewId"),
        now: now(),
      }));
    } catch (error) {
      return mapOwnerLearningError(c, error);
    }
  });

  app.post("/api/agent-learning/reviews/:reviewId/viewed", requireAuth(db), async (c) => {
    try {
      return c.json(await recordOwnerLearningRecommendationsViewed(db, {
        ownerUserId: c.get("user").id,
        reviewId: c.req.param("reviewId"),
        now: now(),
      }));
    } catch (error) {
      return mapOwnerLearningError(c, error);
    }
  });

  app.post("/api/agent-learning/reviews/:reviewId/manual-editor-opened", requireAuth(db), async (c) => {
    try {
      return c.json(await recordOwnerLearningManualEditorOpened(db, {
        ownerUserId: c.get("user").id,
        reviewId: c.req.param("reviewId"),
        now: now(),
      }));
    } catch (error) {
      return mapOwnerLearningError(c, error);
    }
  });

  app.post("/api/agent-learning/reviews/:reviewId/mcp-offer-viewed", requireAuth(db), async (c) => {
    try {
      return c.json(await recordOwnerLearningMcpOfferViewed(db, {
        ownerUserId: c.get("user").id,
        reviewId: c.req.param("reviewId"),
        connectionState: await ownerMcpConnectionState(
          db,
          c.get("user").id,
          now(),
        ),
        now: now(),
      }));
    } catch (error) {
      return mapOwnerLearningError(c, error);
    }
  });

  app.post("/api/agent-learning/reviews/:reviewId/apply", requireAuth(db), async (c) => {
    const body = await strictJsonBody(c, ["proposalFingerprint", "selectedFields", "overrides"]);
    if (!body.ok) return c.json(body.error, 400);
    try {
      return c.json(await applyOwnedOwnerLearningReview(db, {
        ownerUserId: c.get("user").id,
        reviewId: c.req.param("reviewId"),
        proposalFingerprint: body.value.proposalFingerprint,
        ...(body.value.selectedFields !== undefined ? { selectedFields: body.value.selectedFields } : {}),
        ...(body.value.overrides !== undefined ? { overrides: body.value.overrides } : {}),
        now: now(),
      }));
    } catch (error) {
      return mapOwnerLearningError(c, error);
    }
  });

  app.post("/api/agent-learning/reviews/:reviewId/resolve", requireAuth(db), async (c) => {
    const body = await strictJsonBody(c, ["resolution"]);
    if (!body.ok) return c.json(body.error, 400);
    if (body.value.resolution !== "declined" && body.value.resolution !== "failed") {
      return errorResponse(c, 400, "invalid_resolution", "resolution must be declined or failed");
    }
    try {
      await resolveOwnedOwnerLearningReview(db, {
        ownerUserId: c.get("user").id,
        reviewId: c.req.param("reviewId"),
        resolution: body.value.resolution,
        now: now(),
      });
      return c.json(await getOwnedOwnerLearningReview(db, {
        ownerUserId: c.get("user").id,
        reviewId: c.req.param("reviewId"),
      }));
    } catch (error) {
      return mapOwnerLearningError(c, error);
    }
  });

  return app;
}

async function ownerMcpConnectionState(
  db: DrizzleDB,
  ownerUserId: string,
  now: Date,
  options: { ensureDatabaseReady?: () => Promise<unknown> } = {},
): Promise<"connected" | "not_connected"> {
  const nowMs = now.getTime();
  const transport = getCloudAuthStateTransport();
  if (transport) {
    const lookup = await lookupAcrossSeedBoundary(transport, async () => {
      const marker = await transport.getOwnerLearningActiveMcp(ownerUserId);
      if (
        marker
        && Object.values(marker.grants ?? {}).some(
          (grant) => grant && typeof grant.expiresAtMs === "number" && grant.expiresAtMs > nowMs,
        )
      ) {
        return "connected" as const;
      }
      return null;
    });
    if (lookup.hit) return lookup.value;
    if (lookup.authoritativeMiss) return "not_connected";
  }

  await options.ensureDatabaseReady?.();
  const tokens = await db
    .select({
      tokenHash: schema.mcpOauthAccessTokens.tokenHash,
      refreshTokenFamilyId: schema.mcpOauthAccessTokens.refreshTokenFamilyId,
      createdAt: schema.mcpOauthAccessTokens.createdAt,
      expiresAt: schema.mcpOauthAccessTokens.expiresAt,
      scope: schema.mcpOauthAccessTokens.scope,
    })
    .from(schema.mcpOauthAccessTokens)
    .where(and(
      eq(schema.mcpOauthAccessTokens.userId, ownerUserId),
      sql`${schema.mcpOauthAccessTokens.revokedAt} IS NULL`,
      gt(schema.mcpOauthAccessTokens.expiresAt, now.toISOString()),
    ));

  const qualifying = tokens.filter((token) => {
    const scopes = parseMcpOAuthScopeSet(token.scope);
    return scopes != null
      && OWNER_LEARNING_MCP_READ_SCOPES.every((scope) => scopes.has(scope));
  });
  if (qualifying.length === 0) return "not_connected";
  if (!transport) return "connected";

  // Pre-seed cutover consistency (SEC-12, RUN-23): validate PG candidates against
  // effective live DynamoDB token, family, and user revocation state so a credential
  // already revoked in DynamoDB before markSeeded never reports connected.
  const cloudUser = await transport.getUserSnapshot(ownerUserId);
  if (cloudUser && !isSnapshotActiveUser(cloudUser)) {
    return "not_connected";
  }
  const familyStatusCache = new Map<string, boolean>();
  for (const token of qualifying) {
    const createdAtMs = Date.parse(token.createdAt) || 0;
    if (cloudUser && !isTokenIssuedAfterUserRevocation(cloudUser, createdAtMs)) {
      continue;
    }
    const bundle = await transport.getMcpAccessTokenBundle({ tokenHash: token.tokenHash });
    if (bundle.token) {
      const liveExpMs = Date.parse(bundle.token.expiresAt);
      const liveFamActive = !bundle.token.refreshTokenFamilyId
        || Boolean(bundle.family && !bundle.family.revokedAt);
      if (
        !bundle.token.revokedAt
        && Number.isFinite(liveExpMs)
        && liveExpMs > nowMs
        && liveFamActive
      ) {
        return "connected";
      }
      continue;
    }
    if (token.refreshTokenFamilyId) {
      let famActive = familyStatusCache.get(token.refreshTokenFamilyId);
      if (famActive === undefined) {
        const [pgRevokedSibling] = await db
          .select({ revokedAt: schema.mcpOauthRefreshTokens.revokedAt })
          .from(schema.mcpOauthRefreshTokens)
          .where(and(
            eq(schema.mcpOauthRefreshTokens.tokenFamilyId, token.refreshTokenFamilyId),
            sql`${schema.mcpOauthRefreshTokens.revokedAt} IS NOT NULL`,
          ))
          .limit(1);
        const effectiveFamily = await transport.putFamilyMonotonic(
          "mcp",
          {
            familyId: token.refreshTokenFamilyId,
            userId: ownerUserId,
            revokedAt: pgRevokedSibling?.revokedAt ?? null,
            createdAtMs: createdAtMs || nowMs,
          },
          Math.ceil(Math.max(Date.parse(token.expiresAt) || nowMs, nowMs) / 1000) + 3600,
        );
        famActive = !effectiveFamily.revokedAt;
        familyStatusCache.set(token.refreshTokenFamilyId, famActive);
      }
      if (!famActive) continue;
    }
    return "connected";
  }
  return "not_connected";
}

async function strictJsonBody(
  c: Parameters<typeof parseJsonBody>[0],
  allowedKeys: readonly string[],
): Promise<
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: { error: string; code: string } }
> {
  const value = await parseJsonBody(c, "owner-learning");
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: { error: "Invalid JSON body", code: "invalid_input" } };
  }
  const unsupported = Object.keys(value).filter((key) => !allowedKeys.includes(key));
  if (unsupported.length > 0) {
    return {
      ok: false,
      error: { error: `Unsupported field: ${unsupported[0]}`, code: "invalid_input" },
    };
  }
  return { ok: true, value: value as Record<string, unknown> };
}

function requiredIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > 200) {
    throw new OwnerLearningEligibilityError("profile_unavailable", `${label} is unavailable`);
  }
  return value.trim();
}

function requiredGameIds(value: unknown): string[] {
  try {
    return parseOwnerLearningGameIds(value);
  } catch (error) {
    throw new OwnerLearningRequestError(message(error));
  }
}

class OwnerLearningRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerLearningRequestError";
  }
}

function mapOwnerLearningError(c: Context<AuthEnv>, error: unknown): Response {
  if (error instanceof OwnerLearningRequestError) {
    return errorResponse(c, 400, "invalid_input", error.message);
  }
  if (error instanceof OwnerLearningStartError) {
    return errorResponse(c, error.statusCode, error.code, error.message);
  }
  if (error instanceof OwnerLearningEligibilityError || error instanceof OwnerLearningReadError) {
    return errorResponse(c, 404, "unavailable", "Review unavailable");
  }
  if (error instanceof OwnerLearningAnalyticsError) {
    return errorResponse(
      c,
      error.code === "review_unavailable" ? 404 : 409,
      error.code === "review_unavailable" ? "unavailable" : error.code,
      error.code === "review_unavailable"
        ? "Review unavailable"
        : error.code === "prompt_unavailable"
          ? "Prompt unavailable"
          : "Recommendations unavailable",
    );
  }
  if (error instanceof OwnerLearningApplyError) {
    return errorResponse(c, error.statusCode, error.code, "Review could not be applied", error.retryable);
  }
  if (error instanceof OwnerLearningResolutionError) {
    return errorResponse(
      c,
      error.statusCode,
      error.code === "review_not_found" ? "unavailable" : "invalid_resolution",
      error.code === "review_not_found" ? "Review unavailable" : "Review cannot be resolved",
    );
  }
  if (error instanceof OwnerLearningRetryError) {
    const unavailable = error.code === "review_unavailable";
    return errorResponse(
      c,
      unavailable ? 404 : 409,
      error.code,
      unavailable ? "Review unavailable" : "Review cannot be retried",
    );
  }
  console.error("[owner-learning] Unexpected route failure", error);
  return errorResponse(c, 500, "internal_error", "Owner learning request failed");
}

function errorResponse(
  c: Context<AuthEnv>,
  status: ContentfulStatusCode,
  code: string,
  error: string,
  retryable?: boolean,
): Response {
  return c.json({ error, code, ...(retryable !== undefined ? { retryable } : {}) }, status);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
