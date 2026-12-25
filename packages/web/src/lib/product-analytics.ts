"use client";

import { sanitizeAnalyticsProperties } from "./analytics-privacy";
import {
  campaignAttributionProperties,
  campaignTouchProperties,
  getStoredCampaignAttribution,
  parseCampaignTouch,
  retainCampaignTouch,
} from "./campaign-attribution";
import { browserDiagnostic, browserDiagnosticFrames, diagnosticSdkContext, type ErrorSource } from "./analytics-errors";
import { uuid } from "@influence/engine/operational-errors";
import { getAnalyticsConsent, subscribeAnalyticsConsent } from "./analytics-consent";
import type { PostHog, PostHogConfig } from "posthog-js";
let posthog: PostHog;
let retryOnNamedInstance = false;
let initializing: Promise<boolean> | null = null;

type Properties = Record<string, string | number | boolean | null | Record<string, string>>;
type CaptureMode = "full" | "cookieless" | "off";
type BufferedException = {
  error: unknown;
  source: ErrorSource;
  pathname: string;
  locationHint?: { filename: string; lineno: number; colno: number };
};
const MAX_BUFFERED_EXCEPTIONS = 10;
let initialized = false;
let excluded = true;
let allowedRevision: number | undefined;
let identity: string | null = null;
const pendingExceptions: BufferedException[] = [];
const activityListeners = new Set<() => void>();

export function analyticsExcludedPath(pathname: string) {
  return /^\/(admin|oauth|callback)(\/|$)/.test(pathname);
}

/** Session replay covers product & discovery routes while excluding auth, settings, and private prompt editors. */
export function recordingAllowedPath(pathname: string) {
  if (analyticsExcludedPath(pathname)) return false;
  if (/^\/(auth|sign-in|sign-up|discord|privacy|embed)(\/|$)/.test(pathname)) return false;
  if (/^\/dashboard\/(profile|agents\/[^/]+\/(edit|review))(\/|$)/.test(pathname)) return false;
  return true;
}

export function analyticsCaptureMode(): CaptureMode {
  const consent = getAnalyticsConsent();
  if (!initialized || excluded || consent.choiceRevision !== allowedRevision) return "off";
  if (typeof location !== "undefined" && analyticsExcludedPath(location.pathname)) return "off";
  if (consent.analytics) return "full";
  if (consent.cookieless) return "cookieless";
  return "off";
}

/** Full persistent analytics (cookies/storage, session IDs, identify, recordings). */
export function analyticsActive() {
  return analyticsCaptureMode() === "full";
}

/** Active telemetry in either full or cookieless aggregate mode. */
export function analyticsTelemetryActive() {
  return analyticsCaptureMode() !== "off";
}

/** Use the SDK's current browser session under the full-analytics gate. */
export function getConversionSessionId(): string | undefined {
  if (!analyticsActive()) return undefined;
  try {
    return uuid(posthog.get_session_id());
  } catch {
    warnOnce("sdk_session_id_failed");
    return undefined;
  }
}

let sendingException: ReturnType<typeof browserDiagnostic> | undefined;
let sendingRequest: Properties | undefined;
const reported = new WeakSet<object>();
const operationalWarnings = new Set<string>();
function warnOnce(code: string) {
  if (operationalWarnings.has(code)) return;
  operationalWarnings.add(code);
  console.warn("[Analytics]", code);
}

function sdkOperation(code: string, work: () => void): boolean {
  try { work(); return true; }
  catch { warnOnce(code); return false; }
}
export function subscribeAnalyticsActivity(listener: () => void) {
  activityListeners.add(listener);
  return () => { activityListeners.delete(listener); };
}
function notifyActivity() {
  activityListeners.forEach(listener => sdkOperation("activity_listener_failed", listener));
}
export function suspendAnalytics(options?: { keepBufferedExceptions?: boolean }) {
  excluded = true;
  identity = null;
  if (!options?.keepBufferedExceptions) pendingExceptions.length = 0;
  if (initialized) {
    const consent = getAnalyticsConsent();
    // Route/staff exclusions are tab-local. Only an explicit privacy opt-out writes
    // the SDK's shared opt-out marker and clears its persistence.
    if (!consent.analytics && !consent.cookieless) sdkOperation("sdk_opt_out_failed", () => posthog.opt_out_capturing());
    sdkOperation("recording_stop_failed", () => posthog.stopSessionRecording());
  }
  notifyActivity();
}

/** Deletion must not attribute subsequent anonymous browsing to the old account. */
export function clearDeletedAccountAnalytics() {
  suspendAnalytics();
  if (initialized) sdkOperation("sdk_reset_failed", () => posthog.reset());
}

// Stop immediately on local or cross-tab rejection, before React's next effect.
subscribeAnalyticsConsent(() => {
  const consent = getAnalyticsConsent();
  if (!consent.analytics && !consent.cookieless) suspendAnalytics();
  else if (!consent.recordings && initialized) recordBrowserSession(false);
});

export async function initializeAnalytics(key: string, host: string): Promise<boolean> {
  const projectToken = key.trim();
  const consent = getAnalyticsConsent();
  if (!projectToken || (!consent.analytics && !consent.cookieless)) return false;
  if (initialized) return true;
  if (initializing) return initializing;
  initializing = import("posthog-js").then(module => {
    const current = getAnalyticsConsent();
    if (!current.analytics && !current.cookieless) return false;
    const sdk = module.default;
    const config: Partial<PostHogConfig> = {
      api_host: host,
      ui_host: "https://us.posthog.com",
      defaults: "2026-05-30",
      autocapture: {
        css_selector_ignorelist: ["[data-analytics-private]", "[data-analytics-mask]"],
      },
      capture_dead_clicks: true,
      enable_heatmaps: true,
      on_request_error: () => warnOnce("sdk_delivery_failed"),
      capture_pageview: false,
      // SPA pageviews already carry previous-page duration; capture the final
      // page on browser exit through the SDK's pagehide/beacon handling.
      capture_pageleave: true,
      // Next's early browser entry point captures with House-controlled data.
      capture_exceptions: false,
      // Categorize injected script failures ourselves instead of losing those events
      // before the sanitized before_send callback runs.
      error_tracking: { captureExtensionExceptions: true },
      // Leave capture_performance unset so Web Vitals follows project settings.
      disable_surveys: false,
      // GPC is scoped to advertising measurement (sale/sharing); deprecated DNT is ignored.
      respect_dnt: false,
      cookieless_mode: "on_reject",
      opt_out_capturing_by_default: true,
      opt_out_persistence_by_default: true,
      disable_session_recording: true,
      enable_recording_console_log: true,
      person_profiles: "identified_only",
      session_recording: {
        maskAllInputs: true,
        maskTextSelector: "[data-analytics-mask]",
        blockSelector: '[data-analytics-private], iframe',
        recordHeaders: false,
        recordBody: false,
        maskCapturedNetworkRequestFn: request => {
          // The recorder also uses this hook for rrweb Meta.href and SPA URLs;
          // these aren't ordinary analytics properties passed to our sanitizer.
          try {
            const url = new URL(request.name);
            if (!["https:", "http:"].includes(url.protocol)) return undefined;
            return { ...request, name: `${url.origin}${url.pathname}` };
          } catch { return undefined; }
        },
      },
      before_send: event => {
        const mode = analyticsCaptureMode();
        if (!event || mode === "off") return null;
        if (mode === "cookieless" && event.event === "$snapshot") return null;
        if (["$autocapture", "$dead_click", "$rageclick"].includes(event.event)) {
          const chain = typeof event.properties.$elements_chain === "string" ? event.properties.$elements_chain : "";
          const elements = Array.isArray(event.properties.$elements) ? event.properties.$elements : [];
          const touchesPrivate = chain.includes("data-analytics-private") || chain.includes("data-analytics-mask")
            || elements.some(el => el && typeof el === "object" && (
              "attr__data-analytics-private" in el || "attr__data-analytics-mask" in el
            ));
          if (touchesPrivate) return null;
        }
        if (event.event === "$exception") {
          const diagnostic = sendingException;
          if (!diagnostic) return null;
          const list = event.properties.$exception_list;
          const { frames, properties: stackProperties } = browserDiagnosticFrames(
            diagnostic, Array.isArray(list) ? list[0]?.stacktrace?.frames : undefined,
          );
          const releaseId = uuid(event.properties.$release_id);
          const summary = stackProperties.script_source === "in_app_browser_script" ? "An in-app browser script failed."
            : stackProperties.script_source === "browser_extension" ? "A browser extension script failed."
            : diagnostic.properties.error_code === "browser_error" && !frames.length ? "Browser exception without a usable application stack."
            : diagnostic.summary;
          return { event: event.event, uuid: event.uuid, timestamp: event.timestamp, properties: {
            ...diagnosticSdkContext(event.properties), ...diagnostic.properties, ...stackProperties, error_summary: summary, token: projectToken,
            channel: "web", environment: "production",
            ...(releaseId ? { $release_id: releaseId } : {}),
            $exception_level: "error",
            ...(!frames.length ? { $exception_fingerprint: [diagnostic.properties.error_code,
              diagnostic.properties.diagnostic_route, diagnostic.properties.error_source,
              diagnostic.properties.error_digest ?? stackProperties.script_source ?? diagnostic.type].join(":") } : {}),
            $exception_list: [{
              type: diagnostic.type, value: summary,
              mechanism: { type: "generic", handled: !["window_error", "unhandled_rejection"].includes(diagnostic.properties.error_source) },
              stacktrace: { type: "raw", frames },
            }],
          } };
        }
        if (event.event === "api_request_failed") {
          if (!sendingRequest) return null;
          return { event: event.event, uuid: event.uuid, timestamp: event.timestamp, properties: {
            ...diagnosticSdkContext(event.properties), ...sendingRequest, token: projectToken, channel: "web", environment: "production",
          } };
        }
        // SDK-generated events must use the same dashboard filters as ours.
        event.properties.channel = "web";
        event.properties.environment = "production";
        if (mode === "cookieless") {
          delete event.properties.$set;
          delete event.properties.$set_once;
          delete event.properties.$user_id;
        }
        // SDK defaults can contain full URLs; never send query strings, fragments,
        // OAuth codes, private editor text or request bodies.
        sanitizeAnalyticsProperties(event.properties);
        return event;
      },
    };
    if (retryOnNamedInstance) {
      // The SDK marks a primary instance loaded before initialization finishes.
      // A failed primary init cannot be retried on that same instance.
      posthog = sdk.init(projectToken, config, "houseAnalyticsRecovery");
    } else {
      try {
        sdk.init(projectToken, config);
        posthog = sdk;
      } catch (error) {
        retryOnNamedInstance = true;
        throw error;
      }
    }
    initialized = true;
    return true;
  }).catch(() => { warnOnce("sdk_initialization_failed"); return false; }).finally(() => { initializing = null; });
  return initializing;
}

function sendProductException(
  error: unknown,
  source: ErrorSource,
  pathname: string,
  locationHint?: { filename: string; lineno: number; colno: number },
): void {
  if (!analyticsTelemetryActive() || sendingException) return;
  if (error && typeof error === "object" && reported.has(error)) return;
  sdkOperation("exception_capture_failed", () => {
    const diagnostic = browserDiagnostic(error, source, pathname, locationHint);
    sendingException = diagnostic;
    try {
      posthog.captureException(diagnostic.localError);
      if (error && typeof error === "object") reported.add(error);
    } finally { sendingException = undefined; }
  });
}

function flushBufferedExceptions(): void {
  if (!analyticsTelemetryActive() || !pendingExceptions.length) return;
  const queued = pendingExceptions.splice(0, pendingExceptions.length);
  for (const item of queued) {
    sendProductException(item.error, item.source, item.pathname, item.locationHint);
  }
}

export function setAnalyticsIdentity(publicId: string | null, internal: boolean): boolean {
  const consent = getAnalyticsConsent();
  if (!initialized || internal || (!consent.analytics && !consent.cookieless)) { suspendAnalytics(); return false; }
  const ready = sdkOperation("sdk_identity_failed", () => {
    if (consent.analytics) {
      const previousId = identity ?? posthog.get_property("$user_id");
      if (previousId && previousId !== publicId) posthog.reset();
      // With opt_out_capturing_by_default + cookieless_mode: "on_reject",
      // opt_in_capturing must run (including after reset) to activate full mode.
      posthog.opt_in_capturing({ captureEventName: false });
      allowedRevision = consent.choiceRevision;
      excluded = false;
      if (publicId && identity !== publicId) {
        const firstTouch = campaignTouchProperties(getStoredCampaignAttribution().firstTouch, "initial_");
        posthog.identify(publicId, undefined, firstTouch);
      }
      identity = publicId;
    } else {
      // Cookieless aggregate mode (opt-in region prior to explicit choice):
      // never write consent storage, never identify, never record sessions.
      posthog.stopSessionRecording();
      allowedRevision = consent.choiceRevision;
      excluded = false;
      identity = null;
    }
  });
  if (ready) {
    flushBufferedExceptions();
    notifyActivity();
  } else {
    suspendAnalytics();
  }
  return ready;
}

export function captureProductEvent(event: string, properties: Properties = {}, timestamp?: Date): void {
  const mode = analyticsCaptureMode();
  if (mode === "off") return;
  try {
    const attribution = mode === "full"
      ? campaignAttributionProperties()
      : (typeof location !== "undefined" ? campaignTouchProperties(parseCampaignTouch(location.search)) : {});
    posthog.capture(event, {
      ...attribution,
      ...properties,
      channel: "web",
      environment: "production",
    }, timestamp ? { timestamp } : undefined);
  } catch { console.warn("[Analytics] Event capture unavailable"); }
}

export function captureProductException(
  error: unknown, source: ErrorSource = "route_boundary",
  locationHint?: { filename: string; lineno: number; colno: number },
): void {
  const pathname = globalThis.location?.pathname ?? "/";
  if (analyticsTelemetryActive()) {
    sendProductException(error, source, pathname, locationHint);
    return;
  }
  // Buffer cold-start errors briefly until consent and SDK initialize;
  // discarded immediately if the visitor opts out or is excluded.
  const consent = getAnalyticsConsent();
  if (!initialized && (!consent.ready || consent.analytics || consent.cookieless) && !analyticsExcludedPath(pathname)) {
    if (pendingExceptions.length < MAX_BUFFERED_EXCEPTIONS) {
      pendingExceptions.push({ error, source, pathname, locationHint });
    }
  }
}

export function markReportedRequest(error: unknown): void {
  if (error && typeof error === "object") reported.add(error);
}

export function captureRequestFailure(properties: Properties): void {
  if (!analyticsTelemetryActive() || sendingRequest) return;
  sdkOperation("request_capture_failed", () => {
    sendingRequest = properties;
    try { posthog.capture("api_request_failed", properties); }
    finally { sendingRequest = undefined; }
  });
}

export function capturePage(pathname: string, options?: { retainTouch?: boolean }): void {
  const mode = analyticsCaptureMode();
  if (mode === "off") return;
  const params = new URLSearchParams(location.search);
  if (mode === "full" && options?.retainTouch !== false) retainCampaignTouch(location.search);
  const firstTouchOnce = mode === "full"
    ? campaignTouchProperties(getStoredCampaignAttribution().firstTouch, "initial_")
    : {};
  captureProductEvent("$pageview", {
    $current_url: `${location.origin}${pathname}`,
    ...(Object.keys(firstTouchOnce).length ? { $set_once: firstTouchOnce } : {}),
  });
  if (pathname === "/agents/create") captureProductEvent("agent_creation_opened", {
    flow: ["manage", "join_game", "daily_free"].includes(params.get("flow") ?? "") ? params.get("flow")! : "manage",
  });
}

export function recordBrowserSession(enabled: boolean): void {
  if (!initialized) return;
  if (enabled && analyticsActive() && getAnalyticsConsent().recordings) sdkOperation("recording_start_failed", () => posthog.startSessionRecording());
  else sdkOperation("recording_stop_failed", () => posthog.stopSessionRecording());
}

/** Explicit route allowlist. Never capture request/response bodies or raw errors. */
export function analyticsOperation(path: string, method: string): string | null {
  if (method !== "POST") return null;
  if (path === "/api/agent-profiles") return "agent_save";
  if (["/api/agent-profiles/generate", "/api/agent-profiles/anonymous"].includes(path)) return "agent_generation";
  if (path === "/api/agent-profiles/creation-assistant" || path === "/api/agent-profiles/creation-turn") return "agent_creation_turn";
  if (path === "/api/agent-profiles/avatar/generate-draft") return "agent_portrait";
  if (path === "/api/free-queue/join") return "daily_entry";
  if (/^\/api\/games\/[^/]+\/join$/.test(path)) return "influence_join";
  if (/^\/api\/werewolf\/[^/]+\/join$/.test(path)) return "werewolf_join";
  return null;
}

export async function measureProductRequest<T>(operation: string | null, request: (attemptId?: string) => Promise<T>, endpoint?: string): Promise<T> {
  if (!operation) return request();
  let attemptId: string | undefined;
  try { attemptId = globalThis.crypto?.randomUUID?.(); }
  catch { warnOnce("attempt_id_unavailable"); }
  const started = performance.now();
  const attempt: Properties = {
    ...(attemptId ? { attempt_id: attemptId } : {}),
    ...(endpoint ? { api_endpoint: endpoint } : {}),
  };
  captureProductEvent(`${operation}_requested`, attempt);
  try {
    const result = await request(attemptId);
    captureProductEvent(`${operation}_succeeded`, { ...attempt, duration_ms: Math.round(performance.now() - started) });
    return result;
  } catch (error) {
    let status = 0;
    try {
      if (error && typeof error === "object" && "status" in error && typeof error.status === "number") status = error.status;
    } catch { /* Preserve the original request failure. */ }
    captureProductEvent(`${operation}_failed`, { ...attempt, duration_ms: Math.round(performance.now() - started), status });
    throw error;
  }
}
