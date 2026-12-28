import { getAnalyticsConsent, loadAnalyticsConsent } from "../analytics-consent";
import { getStoredCampaignAttribution } from "../campaign-attribution";
import {
  getFirstShareOpen,
  hasShareOpenTicket,
  removeShareOpenTicket,
  retainFirstShareOpen,
} from "../share-attribution";
import { getAuthToken } from "./session";
import { apiFetch } from "./transport";

export async function prepareSignupAttribution(): Promise<void> {
  // Farcaster can start signup automatically before the page analytics effect.
  if (typeof location !== "undefined" && location.hostname === "thehouse.game" && hasShareOpenTicket()) {
    await loadAnalyticsConsent();
    await recordCurrentShareLinkOpen();
  } else if (getAnalyticsConsent().analytics) await pendingShareOpen;
}

export function authenticationTrackingPreferences() {
  const { ready, analytics, advertising, choice } = getAnalyticsConsent();
  return ready
    ? {
        analytics,
        advertising,
        analyticsExplicit: choice?.analytics === true,
        advertisingExplicit: choice?.advertising === true,
      }
    : {};
}

function permittedCampaignAttribution() {
  const consent = getAnalyticsConsent();
  return consent.ready && (consent.analytics || consent.advertising)
    ? getStoredCampaignAttribution()
    : { firstTouch: null, lastNonDirectTouch: null };
}

export function signupAttribution() {
  const { firstTouch } = permittedCampaignAttribution();
  const shareOpenId = getAnalyticsConsent().analytics ? getFirstShareOpen() : undefined;
  return firstTouch || shareOpenId ? { ...firstTouch, shareOpenId } : undefined;
}

type ShareOpen = { openId: string; share_link_id: string; sharing_account_id: string; openedAt: string | null };
let pendingShareOpen: Promise<void> | undefined;
let shareOpenEvent:
  | {
      properties: Pick<ShareOpen, "share_link_id" | "sharing_account_id">;
      timestamp: Date;
      token: string | null;
      revision: number;
    }
  | undefined;

export function takeShareLinkOpenEvent() {
  const event = shareOpenEvent;
  shareOpenEvent = undefined;
  const consent = getAnalyticsConsent();
  if (
    event &&
    consent.analytics &&
    event.revision === consent.choiceRevision &&
    (!event.token || event.token === getAuthToken())
  )
    return event;
}

export function recordCurrentShareLinkOpen() {
  const ticket = removeShareOpenTicket();
  if (!ticket) return pendingShareOpen;
  const consent = getAnalyticsConsent();
  if (!consent.analytics || location.hostname !== "thehouse.game") return;
  const token = getAuthToken();
  const eligibleForSignup = !token && !getStoredCampaignAttribution().firstTouch;
  const request = apiFetch<ShareOpen | null>("/api/share-links/open", {
    method: "POST",
    body: JSON.stringify({ ticket, analytics: true }),
    keepalive: true,
    signal: AbortSignal.timeout(2500),
  })
    .then(result => {
      const current = getAnalyticsConsent();
      if (
        !result ||
        !current.analytics ||
        current.choiceRevision !== consent.choiceRevision ||
        getAuthToken() !== token
      )
        return;
      if (eligibleForSignup && !getStoredCampaignAttribution().firstTouch) retainFirstShareOpen(result.openId);
      if (result.openedAt) {
        shareOpenEvent = {
          properties: { share_link_id: result.share_link_id, sharing_account_id: result.sharing_account_id },
          timestamp: new Date(result.openedAt),
          token,
          revision: consent.choiceRevision,
        };
      }
    })
    .catch(() => {
      console.warn("[Analytics] Share link open could not be recorded");
    })
    .finally(() => {
      if (pendingShareOpen === request) pendingShareOpen = undefined;
    });
  pendingShareOpen = request;
  return request;
}

/** Sync even denials and empty attribution. Capture the session before starting the request. */
export async function retainCampaignAttribution(
  explicitChoice = false,
  expectedVersion?: string,
): Promise<{ analytics: boolean; advertising: boolean; version: string; webUserAgentSynced?: boolean }> {
  const consent = getAnalyticsConsent();
  const stored = permittedCampaignAttribution();
  return apiFetch("/api/attribution/retain", {
    method: "POST",
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({
      advertising: consent.ready && consent.advertising,
      advertisingExplicit: consent.choice?.advertising === true,
      analytics: consent.ready && consent.analytics,
      analyticsExplicit: consent.choice?.analytics === true,
      explicitChoice,
      expectedVersion,
      firstTouch: stored.firstTouch,
      lastTouch: stored.lastNonDirectTouch,
    }),
  });
}
