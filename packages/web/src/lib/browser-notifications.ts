"use client";

import {
  getAuthToken,
  registerPushSubscription,
  unsubscribeCurrentPushEndpoint,
  type PushSubscriptionSummary,
} from "./api";
import { captureProductEvent } from "./product-analytics";

export const NOTIFICATION_INVITE_SNOOZE_KEY = "house_notification_invite_snoozed_until_v1";
export const NOTIFICATION_INVITE_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;
export const HOUSE_PUSH_CHANGED_EVENT = "house:push-changed";
export const HOUSE_ENROLLED_EVENT = "house:enrolled";
export const SERVICE_WORKER_PATH = "/sw.js";

export type PushPermissionState = NotificationPermission | "unsupported";

export interface PushEnvironment {
  supported: boolean;
  isIos: boolean;
  isStandalone: boolean;
  requiresIosHomeScreen: boolean;
  permission: PushPermissionState;
}

export function detectPushEnvironment(): PushEnvironment {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return {
      supported: false,
      isIos: false,
      isStandalone: false,
      requiresIosHomeScreen: false,
      permission: "unsupported",
    };
  }

  const ua = navigator.userAgent ?? "";
  const isIos = /iPhone|iPad|iPod/i.test(ua)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const navigatorStandalone = Boolean(
    (navigator as Navigator & { standalone?: boolean }).standalone,
  );
  const mediaStandalone = typeof window.matchMedia === "function"
    && window.matchMedia("(display-mode: standalone)").matches;
  const isStandalone = navigatorStandalone || mediaStandalone;

  const hasApis = "serviceWorker" in navigator
    && "PushManager" in window
    && "Notification" in window;

  const requiresIosHomeScreen = isIos && !isStandalone && !hasApis;
  const permission: PushPermissionState = "Notification" in window
    ? window.Notification.permission
    : "unsupported";

  return {
    supported: hasApis,
    isIos,
    isStandalone,
    requiresIosHomeScreen,
    permission,
  };
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

export function readNotificationInviteSnoozeUntil(): number | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(NOTIFICATION_INVITE_SNOOZE_KEY);
    if (!raw) return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isNotificationInviteSnoozed(nowMs = Date.now()): boolean {
  const until = readNotificationInviteSnoozeUntil();
  return until !== null && until > nowMs;
}

export function snoozeNotificationInvite(nowMs = Date.now()): number {
  const until = nowMs + NOTIFICATION_INVITE_SNOOZE_MS;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(NOTIFICATION_INVITE_SNOOZE_KEY, String(until));
    } catch {
      // Storage disabled
    }
  }
  return until;
}

export function clearNotificationInviteSnooze(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(NOTIFICATION_INVITE_SNOOZE_KEY);
  } catch {
    // Ignore
  }
}

export function dispatchHouseEnrolledEvent(detail: { source: "join_game" | "season_queue" }): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  try {
    const EventCtor = window.CustomEvent ?? window.Event;
    if (EventCtor) {
      window.dispatchEvent(new EventCtor(HOUSE_ENROLLED_EVENT, { detail }));
    }
  } catch {
    // Ignore synthetic DOM EventTarget mismatches
  }
}

export function dispatchHousePushChangedEvent(): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  try {
    const EventCtor = window.CustomEvent ?? window.Event;
    if (EventCtor) {
      window.dispatchEvent(new EventCtor(HOUSE_PUSH_CHANGED_EVENT));
    }
  } catch {
    // Ignore synthetic DOM EventTarget mismatches
  }
}

export async function getCurrentBrowserPushEndpoint(): Promise<string | null> {
  if (typeof window === "undefined" || !("serviceWorker" in navigator) || !("PushManager" in window)) {
    return null;
  }
  try {
    const registration = await navigator.serviceWorker.getRegistration(SERVICE_WORKER_PATH);
    if (!registration) return null;
    const subscription = await registration.pushManager.getSubscription();
    return subscription?.endpoint ?? null;
  } catch {
    return null;
  }
}

export type SubscribeBrowserPushResult =
  | { status: "subscribed"; subscription: PushSubscriptionSummary; endpoint: string }
  | { status: "denied"; quietPromptLikely: boolean }
  | { status: "dismissed"; quietPromptLikely: boolean }
  | { status: "unsupported"; error: string }
  | { status: "error"; error: string };

// Chrome's quiet notification chip animation can auto-resolve as "default" or
// "denied" after ~1.5-3s without user interaction.
const QUIET_PROMPT_THRESHOLD_MS = 4000;

/**
 * Watches the Permissions API for a browser-level transition to "granted"
 * (e.g. when the user clicks "Allow for this site" inside Chrome's quiet
 * address-bar notification chip). Returns an unsubscribe cleanup function.
 */
export function watchNotificationPermissionGrant(
  onGranted: () => void,
  options?: { fireIfAlreadyGranted?: boolean },
): () => void {
  if (
    typeof window === "undefined"
    || typeof navigator === "undefined"
    || !("permissions" in navigator)
    || typeof navigator.permissions?.query !== "function"
  ) {
    return () => {};
  }

  const fireIfAlreadyGranted = options?.fireIfAlreadyGranted ?? true;
  let active = true;
  let fired = false;
  let permissionStatus: PermissionStatus | null = null;

  const notifyIfGranted = () => {
    if (!active || fired) return;
    if (permissionStatus?.state === "granted") {
      fired = true;
      onGranted();
    }
  };

  void navigator.permissions
    .query({ name: "notifications" as PermissionName })
    .then((status) => {
      if (!active) return;
      permissionStatus = status;
      if (status.state === "granted") {
        // Handle grants that completed in the async window before permissions.query()
        // resolved (e.g. while awaiting refreshBrowserPushState), unless the caller
        // explicitly observed "granted" prior to the prompt attempt.
        if (fireIfAlreadyGranted) {
          notifyIfGranted();
        }
        return;
      }
      status.addEventListener("change", notifyIfGranted);
    })
    .catch(() => {
      // Safari / browsers without Permissions API support for notifications
    });

  return () => {
    active = false;
    permissionStatus?.removeEventListener("change", notifyIfGranted);
  };
}

/**
 * Invokes Notification.requestPermission() synchronously inside the caller's click gesture
 * before performing async Service Worker registration and backend subscription persistence.
 */
export async function subscribeCurrentBrowserForPush(
  vapidPublicKey: string,
): Promise<SubscribeBrowserPushResult> {
  const env = detectPushEnvironment();
  if (!env.supported) {
    return {
      status: "unsupported",
      error: env.requiresIosHomeScreen
        ? "Add The House to your Home Screen to enable notifications on iOS."
        : "Browser push notifications are not supported in this browser.",
    };
  }
  const trimmedKey = vapidPublicKey.trim();
  if (!trimmedKey) {
    return {
      status: "unsupported",
      error: "Notifications are not configured in this environment.",
    };
  }

  captureProductEvent("notification_permission_requested", {
    is_pwa_standalone: env.isStandalone,
    is_ios: env.isIos,
  });

  // Must remain synchronous with the click gesture for Safari and Firefox.
  const startedAt = Date.now();
  const permissionPromise = window.Notification.requestPermission();
  let permission: NotificationPermission;
  try {
    permission = await permissionPromise;
  } catch {
    return { status: "error", error: "Could not request browser notification permission." };
  }
  const elapsedMs = Date.now() - startedAt;

  const quietPromptLikely = permission !== "granted" && elapsedMs < QUIET_PROMPT_THRESHOLD_MS;

  captureProductEvent("notification_permission_result", {
    result: permission,
    is_pwa_standalone: env.isStandalone,
    is_ios: env.isIos,
    quiet_prompt_likely: quietPromptLikely,
  });

  if (permission === "denied") {
    return { status: "denied", quietPromptLikely };
  }
  if (permission !== "granted") {
    return { status: "dismissed", quietPromptLikely };
  }

  try {
    const registration = await navigator.serviceWorker.register(SERVICE_WORKER_PATH, {
      scope: "/",
      updateViaCache: "none",
    });
    await navigator.serviceWorker.ready;

    let pushSub = await registration.pushManager.getSubscription();
    if (!pushSub) {
      pushSub = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(trimmedKey),
      });
    }

    const json = pushSub.toJSON();
    const p256dh = json.keys?.p256dh ?? "";
    const auth = json.keys?.auth ?? "";
    if (!pushSub.endpoint || !p256dh || !auth) {
      return {
        status: "error",
        error: "Browser did not return valid push encryption keys.",
      };
    }

    const { subscription } = await registerPushSubscription({
      endpoint: pushSub.endpoint,
      keys: { p256dh, auth },
      isStandalone: env.isStandalone,
    });
    clearNotificationInviteSnooze();
    dispatchHousePushChangedEvent();
    captureProductEvent("notification_subscription_registered", {
      is_pwa_standalone: env.isStandalone,
    });
    return { status: "subscribed", subscription, endpoint: pushSub.endpoint };
  } catch (error) {
    return {
      status: "error",
      error: error instanceof Error ? error.message : "Could not enable notifications on this device.",
    };
  }
}

/**
 * Best-effort disassociate and unsubscribe the current browser's push subscription.
 * Safe to invoke on logout before clearing the auth token.
 */
export async function unsubscribeCurrentBrowserPush(): Promise<boolean> {
  if (typeof window === "undefined" || !("serviceWorker" in navigator) || !("PushManager" in window)) {
    return false;
  }
  try {
    const registration = await navigator.serviceWorker.getRegistration(SERVICE_WORKER_PATH);
    if (!registration) return false;
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription) return false;
    const endpoint = subscription.endpoint;
    if (getAuthToken() && endpoint) {
      await unsubscribeCurrentPushEndpoint(endpoint).catch(() => {});
    }
    await subscription.unsubscribe().catch(() => {});
    dispatchHousePushChangedEvent();
    return true;
  } catch {
    return false;
  }
}

const ALLOWED_NOTIF_SOURCES = new Set([
  "game_finished",
  "seasonal_draw",
  "review_ready",
  "review_reminder",
]);

/**
 * Reads ?notif_src=<category> appended by sw.js on notificationclick, captures a
 * non-PII click-through event, and removes the parameter from the address bar.
 */
export function captureNotificationClickAttribution(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const url = new URL(window.location.href);
    const source = url.searchParams.get("notif_src");
    if (!source || !ALLOWED_NOTIF_SOURCES.has(source)) return null;
    captureProductEvent("notification_clicked", { category: source });
    url.searchParams.delete("notif_src");
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(window.history.state, "", nextUrl);
    return source;
  } catch {
    return null;
  }
}
