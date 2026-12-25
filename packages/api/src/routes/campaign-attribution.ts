/**
 * Campaign attribution routes.
 *
 * POST /api/attribution/retain — authenticated account linking for the
 * browser-retained first/last-non-direct touches. This is how attribution
 * survives signup, redirects and return visits, and how an account created
 * through a tagged landing keeps its acquisition source on the server.
 * MCP-created accounts have no landing touch; their channel is recorded as
 * mcp on conversion events instead of inventing a campaign touch.
 *
 * GET /api/admin/campaign-report — internal campaign/creative/landing-variant
 * reporting from authoritative conversion events. Spend is supplied by the
 * caller from the ad platform export (`?spend={"campaign":123.45}`); it is
 * never invented, stored as revenue, or blended with platform-reported
 * results. Generation/service costs are tracked outside advertising spend.
 */
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { uuid } from "@influence/engine/operational-errors";
import { isTransientDatabaseWakeError, schema } from "../db/index.js";
import type { DrizzleDB } from "../db/index.js";
import { requireAuth, requirePermission, type AuthEnv } from "../middleware/auth.js";
import {
  authStateUnavailableResponse,
  databaseWakingResponse,
} from "../middleware/database-wake.js";
import {
  isCloudAuthStateActive,
  isDynamoAuthUnavailableError,
} from "../lib/aws-dynamodb-auth-state.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import {
  hashAttributionTouch,
  hashWebUserAgent,
  syncUserAuthSnapshotToCloud,
} from "../services/auth-state-sync.js";
import { getShareAttributionReport } from "../services/share-attribution-report.js";
import {
  getCampaignReport,
  isNonDirectTouch,
  retainUserAttribution,
  retainBrowserUserAgent,
  syncAnalyticsPreference,
  validateCampaignTouch,
} from "../services/campaign-conversions.js";

export interface CampaignAttributionRouteOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
}

export function createCampaignAttributionRoutes(
  db: DrizzleDB,
  options: CampaignAttributionRouteOptions = {},
) {
  const app = new Hono<AuthEnv>();

  app.onError((error, c) => {
    if (isTransientDatabaseWakeError(error)) {
      options.onDatabaseWakeFailure?.();
      return databaseWakingResponse(c, error);
    }
    if (isDynamoAuthUnavailableError(error)) {
      return authStateUnavailableResponse(c, error);
    }
    throw error;
  });

  app.post("/api/attribution/retain", requireAuth(db, {
    ensureDatabaseReady: options.ensureDatabaseReady,
  }), async (c) => {
    const user = c.get("user");
    const body = await parseJsonBody(c, "POST /api/attribution/retain");
    if (typeof body?.analytics !== "boolean" || typeof body?.advertising !== "boolean" || (body.advertisingExplicit !== undefined && typeof body.advertisingExplicit !== "boolean") || (body.analyticsExplicit !== undefined && typeof body.analyticsExplicit !== "boolean") || (body.explicitChoice !== undefined && typeof body.explicitChoice !== "boolean") || (body.expectedVersion !== undefined && typeof body.expectedVersion !== "string")) {
      return c.json({ error: "analytics and advertising must be booleans; preference metadata must have valid types" }, 400);
    }

    const reqAnalytics = body.analytics === true;
    const reqExplicitChoice = body.explicitChoice === true;
    const reqExpectedVersion = typeof body.expectedVersion === "string" ? body.expectedVersion : undefined;
    const reqAnalyticsExplicit = body.analyticsExplicit === true;
    const reqAdvertising = body.advertising === true && c.req.header("Sec-GPC") !== "1";
    const reqAdvertisingExplicit = body.advertisingExplicit === true;

    const requestUa = c.req.header("User-Agent");
    const requestUaHash = hashWebUserAgent(requestUa);
    const snapshot = c.get("authSnapshot");
    const prev = snapshot?.analyticsPreference ?? null;
    if (isCloudAuthStateActive() && prev && !reqExplicitChoice) {
      const allowed = reqAnalytics && prev.analytics !== false;
      const adsAllowed = reqAdvertising && prev.advertising !== false;
      const versionMatches = reqExpectedVersion === prev.version;
      const affirmative = allowed && (prev.analyticsExplicit === true || (reqAnalyticsExplicit && versionMatches));
      const adsAffirmative = adsAllowed && (prev.advertisingExplicit === true || (reqAdvertisingExplicit && versionMatches));
      const permissionChanged = prev.analytics !== allowed || prev.advertising !== adsAllowed;
      const explicitFlagsChanged =
        (prev.analyticsExplicit === true) !== affirmative
        || (prev.advertisingExplicit === true) !== adsAffirmative;
      const validFirstTouch = validateCampaignTouch(body.firstTouch);
      const validLastTouch = validateCampaignTouch(body.lastTouch);
      const hasNonDirectFirst = isNonDirectTouch(validFirstTouch);
      const hasNonDirectLast = isNonDirectTouch(validLastTouch);
      const hasNonDirectTouch = hasNonDirectFirst || hasNonDirectLast;
      const effectiveLastTouch = hasNonDirectLast ? validLastTouch : (hasNonDirectFirst ? validFirstTouch : null);
      const incomingLastTouchHash = effectiveLastTouch ? hashAttributionTouch(effectiveLastTouch) : null;
      const touchAlreadyPersisted = Boolean(
        incomingLastTouchHash
        && prev.lastAttributionTouchHash
        && prev.lastAttributionTouchHash === incomingLastTouchHash,
      );
      const needsAttributionWrite =
        (allowed || adsAllowed)
        && versionMatches
        && hasNonDirectTouch
        && !touchAlreadyPersisted;
      const uaMatchesSnapshot = prev.webUserAgentHash !== undefined && requestUaHash === prev.webUserAgentHash;
      const needsUaWrite =
        adsAllowed
        && versionMatches
        && prev.webUserAgentHash !== undefined
        && !uaMatchesSnapshot;
      const needsInitialUaCheck = adsAllowed && versionMatches && prev.webUserAgentHash === undefined;

      if (
        !permissionChanged
        && !explicitFlagsChanged
        && !needsAttributionWrite
        && !needsUaWrite
        && !needsInitialUaCheck
      ) {
        return c.json({
          analytics: prev.analytics,
          advertising: prev.advertising,
          version: prev.version,
          webUserAgentSynced: !prev.advertising || uaMatchesSnapshot,
        });
      }
    }

    await options.ensureDatabaseReady?.();
    const preference = await db.transaction(async tx => {
      // GPC applies to advertising measurement / sharing, not first-party product analytics.
      const allowed = await syncAnalyticsPreference(tx, user.id, reqAnalytics, reqExplicitChoice, reqExpectedVersion, reqAnalyticsExplicit, reqAdvertising, reqAdvertisingExplicit);
      const [saved] = await tx.select().from(schema.userAnalyticsPreferences).where(eq(schema.userAnalyticsPreferences.userId, user.id));
      let effectiveWebUserAgent = saved!.webUserAgent;
      // A delayed touch from before withdrawal cannot reappear after re-enabling.
      // Initial sync returns the version; the next browser write supplies it.
      if ((allowed || saved!.advertising) && reqExpectedVersion === saved!.updatedAt) {
        await retainBrowserUserAgent(tx, user.id, requestUa);
        if (saved!.advertising) {
          effectiveWebUserAgent = typeof requestUa === "string" && requestUa.length > 0 && requestUa.length <= 1024 && !/[\x00-\x1f\x7f]/.test(requestUa)
            ? requestUa
            : null;
        }
        await retainUserAttribution(tx, {
          userId: user.id, channel: "web", firstTouch: body.firstTouch, lastTouch: body.lastTouch,
        });
      }
      const adsSaved = saved!.advertising === true;
      return {
        analytics: allowed,
        advertising: adsSaved,
        version: saved!.updatedAt,
        webUserAgentSynced: !adsSaved || hashWebUserAgent(effectiveWebUserAgent) === requestUaHash,
      };
    });
    if (isCloudAuthStateActive()) {
      await syncUserAuthSnapshotToCloud(db, user.id);
    }
    return c.json(preference);
  });

  app.get("/api/admin/campaign-report", requireAuth(db), requirePermission("view_admin"), async (c) => {
    let spendByCampaign: Record<string, number> | undefined;
    const spendParam = c.req.query("spend");
    if (spendParam) {
      try {
        const parsed: unknown = JSON.parse(spendParam);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
          Object.values(parsed).some(value => typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
          return c.json({ error: "spend must contain nonnegative finite campaign amounts" }, 400);
        }
        spendByCampaign = Object.fromEntries(
          Object.entries(parsed).filter(
            (entry): entry is [string, number] =>
              typeof entry[1] === "number" && Number.isFinite(entry[1]),
          ),
        );
      } catch {
        return c.json({ error: "spend must be a JSON object of campaign to amount" }, 400);
      }
    }
    return c.json({ rows: await getCampaignReport(db, { spendByCampaign }) });
  });

  app.get("/api/admin/share-attribution", requireAuth(db), requirePermission("view_admin"), async (c) => {
    c.header("Cache-Control", "private, no-store");
    const rawOwner = c.req.query("account");
    const owner = uuid(rawOwner);
    const page = Number(c.req.query("page") ?? 1);
    if ((rawOwner !== undefined && !owner) || !Number.isSafeInteger(page) || page < 1 || page > 1_000_000) {
      return c.json({ error: "Invalid sharing account or page" }, 400);
    }
    const report = await getShareAttributionReport(db, owner, page);
    if (report.level === "link" && !report.account) return c.json({ error: "Sharing account not found" }, 404);
    return c.json(report);
  });

  return app;
}
