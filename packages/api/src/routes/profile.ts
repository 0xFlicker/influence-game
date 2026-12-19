/**
 * Player Profile & Leaderboard REST API routes.
 *
 *   GET    /api/profile             — get current user's profile (with ELO)
 *   PATCH  /api/profile             — update public display name and handle
 *   GET    /api/leaderboard         — top 100 accounts by ELO
 */

import { publicAccountAwards } from "../services/awards.js";
import { Hono } from "hono";
import { eq, sql } from "drizzle-orm";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import {
  requireAuth,
  type AuthEnv,
} from "../middleware/auth.js";
import { authStateUnavailableResponse, databaseWakingResponse } from "../middleware/database-wake.js";
import { isDynamoAuthUnavailableError } from "../lib/aws-dynamodb-auth-state.js";
import { markApiFailure } from "../middleware/request-diagnostics.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import { isInviteRequired } from "../lib/invite-codes.js";
import {
  hasSafePublicDisplayName,
  isEmailLike,
} from "../lib/display-name.js";
import {
  isDefaultGuestIdentity,
  isPublicPlayerHandleConflict,
  normalizePublicPlayerHandle,
  suggestPublicPlayerHandle,
  validatePublicPlayerHandle,
} from "../lib/public-player-identity.js";
import { projectAuthenticatedPublicIdentity } from "../services/authenticated-public-identity.js";
import { syncUserAuthSnapshotToCloud } from "../services/auth-state-sync.js";
import {
  readPublicLeaderboardProjection,
  refreshPublicProjectionsBestEffort,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import {
  MUTABLE_PUBLIC_CACHE_CONTROL,
  respondWithPublicProjection,
} from "../lib/public-projection-http.js";
import {
  ACCOUNT_CREATION_MODERATION_UNAVAILABLE_MESSAGE,
  DEFAULT_IDENTITY_MODERATION_RATE_LIMIT,
  moderatePublicIdentity,
  PROFILE_UPDATE_MODERATION_UNAVAILABLE_MESSAGE,
  PUBLIC_IDENTITY_MODERATION_REJECTED_MESSAGE,
  PublicIdentityModerationRateLimiter,
  recordPublicIdentityModerationEvent,
  type PublicIdentityModerator,
} from "../services/public-identity-moderation.js";

export interface ProfileRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  store?: PublicProjectionStore;
  moderatePublicIdentity?: PublicIdentityModerator;
  moderationRateLimit?: { limit: number; windowMs: number };
}

// ---------------------------------------------------------------------------
// Factory — creates a Hono sub-app with injected DB
// ---------------------------------------------------------------------------

export function createProfileRoutes(db: DrizzleDB, options: ProfileRoutesOptions = {}) {
  const app = new Hono<AuthEnv>();
  const moderateIdentity = options.moderatePublicIdentity ?? moderatePublicIdentity;
  const moderationRateLimiter = new PublicIdentityModerationRateLimiter(
    options.moderationRateLimit ?? DEFAULT_IDENTITY_MODERATION_RATE_LIMIT,
  );

  app.get("/api/profile/handle-suggestion", requireAuth(db), async (c) => {
    const displayName = c.req.query("displayName")?.trim() ?? "";
    if (!isValidDisplayName(displayName)) {
      return c.json({ error: "A valid displayName is required" }, 400);
    }

    try {
      const suggestion = await suggestAvailableHandle(db, displayName, c.get("user").id);
      if (!suggestion) {
        return c.json({ error: "Could not find an available handle" }, 409);
      }
      return c.json({ suggestion });
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/profile — get current user's profile with ELO stats
  // -------------------------------------------------------------------------

  app.get("/api/profile", requireAuth(db), async (c) => {
    const user = c.get("user");

    try {
      const [profile, awards] = await Promise.all([
        loadPrivateProfile(db, user.id),
        publicAccountAwards(db, user.id),
      ]);

      if (!profile) {
        return c.json({ error: "User not found" }, 404);
      }

      return c.json({ ...toPrivateProfileResponse(profile), awards });
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // PATCH /api/profile — update public display name and handle
  // -------------------------------------------------------------------------

  app.patch("/api/profile", requireAuth(db), async (c) => {
    const user = c.get("user");
    const body = await parseJsonBody(c, "PATCH /api/profile");
    if (!body) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const { displayName, handle } = body as { displayName?: string; handle?: string };

    if (displayName === undefined || displayName === null) {
      return c.json({ error: "displayName is required" }, 400);
    }

    const trimmed = String(displayName).trim();
    if (trimmed.length === 0 || trimmed.length > 50) {
      return c.json({ error: "displayName must be 1-50 characters" }, 400);
    }
    if (isEmailLike(trimmed)) {
      return c.json({ error: "displayName cannot be an email address" }, 400);
    }

    try {
      const current = await loadPrivateProfile(db, user.id);
      if (!current) {
        return c.json({ error: "User not found" }, 404);
      }
      if (!hasSafePublicDisplayName({
        displayName: trimmed,
        walletAddress: current.walletAddress,
      })) {
        return c.json({ error: "displayName must not be an account placeholder" }, 400);
      }

      if (handle === undefined && current.handle === null) {
        return c.json({ error: "handle is required" }, 400);
      }
      const normalizedHandle = handle === undefined
        ? current.handle!
        : normalizePublicPlayerHandle(String(handle));
      const handleValidation = validatePublicPlayerHandle(normalizedHandle);
      if (!handleValidation.ok) {
        return c.json({
          error: `handle is invalid: ${handleValidation.reason}`,
          code: "INVALID_HANDLE",
        }, 400);
      }

      const identityChanged =
        trimmed !== current.displayName || handleValidation.handle !== current.handle;
      if (identityChanged) {
        const retryAfterSeconds = await moderationRateLimiter.take(user.id);
        if (retryAfterSeconds !== null) {
          c.header("Retry-After", String(retryAfterSeconds));
          return c.json({
            error: "Too many name changes. Wait a moment and try again.",
            code: "PROFILE_UPDATE_RATE_LIMITED",
          }, 429);
        }
        const isOnboardingSurface = current.handle === null || isDefaultGuestIdentity(current);
        const moderationStartedAt = Date.now();
        const surface = isOnboardingSurface ? "onboarding" : "profile_edit";
        const verdict = await moderateIdentity({
          displayName: trimmed,
          handle: handleValidation.handle,
          safetyIdentifier: current.providerSafetyId,
        });
        const durationMs = Date.now() - moderationStartedAt;
        if (verdict.status === "rejected") {
          await recordPublicIdentityModerationEvent(db, {
            userId: user.id,
            userPublicId: current.publicId,
            surface,
            outcome: "rejected",
            attemptedDisplayName: trimmed,
            attemptedHandle: handleValidation.handle,
            flaggedCategories: verdict.flaggedCategories,
            maxCategoryScore: verdict.maxCategoryScore,
            failureReason: verdict.failureReason,
            durationMs,
          });
          return c.json({
            error: PUBLIC_IDENTITY_MODERATION_REJECTED_MESSAGE,
            code: "IDENTITY_MODERATION_REJECTED",
          }, 422);
        }
        if (verdict.status === "unavailable") {
          markApiFailure(c, "app_unavailable");
          await recordPublicIdentityModerationEvent(db, {
            userId: user.id,
            userPublicId: current.publicId,
            surface,
            outcome: "unavailable",
            attemptedDisplayName: trimmed,
            attemptedHandle: handleValidation.handle,
            failureReason: verdict.failureReason ?? "moderation_unavailable",
            httpStatus: verdict.httpStatus,
            durationMs,
          });
          return c.json({
            error: isOnboardingSurface
              ? ACCOUNT_CREATION_MODERATION_UNAVAILABLE_MESSAGE
              : PROFILE_UPDATE_MODERATION_UNAVAILABLE_MESSAGE,
            code: "MODERATION_UNAVAILABLE",
            retryable: true,
          }, 503);
        }
      }

      const updated = (await db.update(schema.users)
        .set({
          displayName: trimmed,
          handle: handleValidation.handle,
        })
        .where(eq(schema.users.id, user.id))
        .returning())[0];
      if (!updated) {
        return c.json({ error: "User not found" }, 404);
      }
      await syncUserAuthSnapshotToCloud(db, user.id);
      await refreshPublicProjectionsBestEffort(db, {
        kind: "player_profile_updated",
        userId: user.id,
        userPublicId: updated.publicId,
        previousHandle: current.handle,
      });
      return c.json({ ...toPrivateProfileResponse(updated), awards: await publicAccountAwards(db, user.id) });
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      if (isDynamoAuthUnavailableError(error)) {
        return authStateUnavailableResponse(c, error);
      }
      if (!isPublicPlayerHandleConflict(error)) {
        throw error;
      }
      const suggestion = await suggestAvailableHandle(db, trimmed, user.id);
      return c.json({
        error: "That handle is already taken",
        code: "HANDLE_TAKEN",
        suggestion,
      }, 409);
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/leaderboard — top 100 accounts by ELO
  // -------------------------------------------------------------------------

  app.get("/api/leaderboard", async (c) => {
    try {
      const result = await readPublicLeaderboardProjection(db, {
        ...(options.ensureDatabaseReady ? { ensureDatabaseReady: options.ensureDatabaseReady } : {}),
        ...(options.store ? { store: options.store } : {}),
      });
      return respondWithPublicProjection(c, result, MUTABLE_PUBLIC_CACHE_CONTROL);
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/profile/invite-codes — get current user's invite codes
  // -------------------------------------------------------------------------

  app.get("/api/profile/invite-codes", requireAuth(db), async (c) => {
    const user = c.get("user");

    const codes = await db
      .select({
        id: schema.inviteCodes.id,
        code: schema.inviteCodes.code,
        usedById: schema.inviteCodes.usedById,
        usedAt: schema.inviteCodes.usedAt,
        createdAt: schema.inviteCodes.createdAt,
      })
      .from(schema.inviteCodes)
      .where(eq(schema.inviteCodes.ownerId, user.id));

    const available = codes.filter((c) => !c.usedById);
    const used = codes.filter((c) => c.usedById);

    return c.json({
      enabled: await isInviteRequired(db),
      available: available.map((c) => ({ code: c.code, createdAt: c.createdAt })),
      used: used.map((c) => ({ code: c.code, usedAt: c.usedAt })),
      totalAvailable: available.length,
      totalUsed: used.length,
    });
  });

  return app;
}

async function loadPrivateProfile(db: DrizzleDB, userId: string) {
  return (await db
    .select({
      id: schema.users.id,
      publicId: schema.users.publicId,
      handle: schema.users.handle,
      displayName: schema.users.displayName,
      walletAddress: schema.users.walletAddress,
      providerSafetyId: schema.users.providerSafetyId,
      rating: schema.users.rating,
      gamesPlayed: schema.users.gamesPlayed,
      gamesWon: schema.users.gamesWon,
      peakRating: schema.users.peakRating,
      lastGameAt: schema.users.lastGameAt,
      createdAt: schema.users.createdAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId)))[0];
}

function toPrivateProfileResponse(profile: NonNullable<Awaited<ReturnType<typeof loadPrivateProfile>>>) {
  const { providerSafetyId: _providerSafetyId, ...publicFields } = profile;
  void _providerSafetyId;
  return {
    ...publicFields,
    ...projectAuthenticatedPublicIdentity(profile),
  };
}

function isValidDisplayName(displayName: string): boolean {
  return displayName.length > 0 && displayName.length <= 50 && !isEmailLike(displayName);
}

async function suggestAvailableHandle(
  db: DrizzleDB,
  displayName: string,
  currentUserId: string,
): Promise<string | null> {
  return suggestPublicPlayerHandle(displayName, async (candidate) => {
    const owner = (await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(sql`lower(${schema.users.handle}) = ${candidate}`)
      .limit(1))[0];
    return !owner || owner.id === currentUserId;
  });
}
