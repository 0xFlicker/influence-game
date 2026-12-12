"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  deletePushSubscription,
  getNotificationSettings,
  sendTestPushNotification,
  updateNotificationPreferences,
  type GameResultsNotificationMode,
  type NotificationSettingsResponse,
} from "@/lib/api";
import {
  detectPushEnvironment,
  dispatchHousePushChangedEvent,
  getCurrentBrowserPushEndpoint,
  subscribeCurrentBrowserForPush,
  unsubscribeCurrentBrowserPush,
  watchNotificationPermissionGrant,
  type PushEnvironment,
  type PushPermissionState,
} from "@/lib/browser-notifications";
import { captureProductEvent } from "@/lib/product-analytics";
import { NotificationPermissionOverlay } from "@/components/cta/notification-permission-overlay";
import { useRuntimeConfig } from "@/lib/runtime-config";

const RESULTS_MODE_OPTIONS: ReadonlyArray<{
  value: GameResultsNotificationMode;
  label: string;
  hint: string;
}> = [
  { value: "all", label: "Every finished game", hint: "Spoiler-free alert whenever your agent's game ends." },
  { value: "top_3", label: "Top 3 finishes (or Werewolf win)", hint: "Only buzz when your agent places Top 3 in Influence or wins with their faction in Werewolf." },
  { value: "wins_only", label: "Wins only", hint: "Only notify when your agent wins the game." },
  { value: "off", label: "Off", hint: "Do not send game-finished notifications." },
];

export function NotificationsSettingsSection() {
  const runtimeConfig = useRuntimeConfig();

  const [settings, setSettings] = useState<NotificationSettingsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [priming, setPriming] = useState(false);
  const [quietBlocked, setQuietBlocked] = useState(false);
  const [overlayDismissed, setOverlayDismissed] = useState(false);
  const [testing, setTesting] = useState(false);
  const [currentEndpoint, setCurrentEndpoint] = useState<string | null>(null);
  const [pushEnv, setPushEnv] = useState<PushEnvironment>(() => detectPushEnvironment());
  const autoCompletingRef = useRef(false);
  const autoCompletedThisAttemptRef = useRef(false);
  const permissionBeforeAttemptRef = useRef<PushPermissionState>("default");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const env = detectPushEnvironment();
    setPushEnv(env);
    const endpoint = await getCurrentBrowserPushEndpoint();
    setCurrentEndpoint(endpoint);
    try {
      const data = await getNotificationSettings(endpoint);
      setSettings(data);
    } catch {
      setError("Could not load notification settings.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const currentDeviceSub = settings?.subscriptions.find((sub) => sub.isCurrentDevice) ?? null;
  const vapidPublicKey = (runtimeConfig.VAPID_PUBLIC_KEY || settings?.vapidPublicKey || "").trim();
  const pushReady = Boolean(vapidPublicKey) && (settings?.pushConfigured ?? true);

  const handleEnableThisDevice = useCallback(async (options?: { hideOverlay?: boolean }) => {
    setError(null);
    setStatusMessage(null);
    setQuietBlocked(false);
    if (!options?.hideOverlay) {
      permissionBeforeAttemptRef.current = detectPushEnvironment().permission;
      autoCompletedThisAttemptRef.current = false;
    }
    setOverlayDismissed(Boolean(options?.hideOverlay));
    setPriming(true);
    const result = await subscribeCurrentBrowserForPush(vapidPublicKey);
    setPriming(false);
    setPushEnv(detectPushEnvironment());
    if (result.status === "subscribed") {
      setStatusMessage("Notifications are enabled on this device.");
      await load();
    } else if (result.status === "denied") {
      // Chrome's quiet notification prompt frequently auto-resolves as "denied" after ~1.5s
      // while the crossed-out bell icon stays in the address bar; keep the arrow overlay open
      // so the user can click the bell icon and choose "Allow for this site".
      setQuietBlocked(true);
    } else if (result.status === "dismissed") {
      if (result.quietPromptLikely) {
        setQuietBlocked(true);
      } else {
        setStatusMessage("Browser permission prompt was dismissed.");
      }
    } else {
      setError(result.error);
    }
  }, [load, vapidPublicKey]);

  // If the user switches site permission to Allow in Chrome's quiet address-bar chip
  // while Settings is open, automatically finish subscribing without a second click.
  useEffect(() => {
    if (currentDeviceSub || !pushReady || !pushEnv.supported) return;
    if (!quietBlocked && pushEnv.permission !== "denied") return;
    return watchNotificationPermissionGrant(
      () => {
        if (autoCompletingRef.current || autoCompletedThisAttemptRef.current) return;
        autoCompletingRef.current = true;
        autoCompletedThisAttemptRef.current = true;
        void handleEnableThisDevice({ hideOverlay: true }).finally(() => {
          autoCompletingRef.current = false;
        });
      },
      { fireIfAlreadyGranted: permissionBeforeAttemptRef.current !== "granted" },
    );
  }, [currentDeviceSub, handleEnableThisDevice, pushEnv.permission, pushEnv.supported, pushReady, quietBlocked]);

  async function handleDisableThisDevice() {
    setError(null);
    setStatusMessage(null);
    setSaving(true);
    try {
      await unsubscribeCurrentBrowserPush();
      captureProductEvent("notification_subscription_removed", { scope: "current_device" });
      setStatusMessage("Notifications disabled on this device.");
      await load();
    } catch {
      setError("Could not disable notifications on this device.");
    } finally {
      setSaving(false);
    }
  }

  async function handleRemoveDevice(subscriptionId: string) {
    setError(null);
    setStatusMessage(null);
    setSaving(true);
    try {
      if (currentDeviceSub?.id === subscriptionId) {
        await unsubscribeCurrentBrowserPush();
      } else {
        await deletePushSubscription(subscriptionId);
        dispatchHousePushChangedEvent();
      }
      captureProductEvent("notification_subscription_removed", { scope: "device_list" });
      await load();
    } catch {
      setError("Could not remove that device.");
    } finally {
      setSaving(false);
    }
  }

  async function handlePatchPreferences(
    patch: Parameters<typeof updateNotificationPreferences>[0],
  ) {
    if (!settings) return;
    setError(null);
    setStatusMessage(null);
    setSaving(true);
    try {
      const { preferences } = await updateNotificationPreferences(patch);
      setSettings((prev) => (prev ? { ...prev, preferences } : prev));
    } catch {
      setError("Could not save notification preferences.");
    } finally {
      setSaving(false);
    }
  }

  async function handleSendTest() {
    setError(null);
    setStatusMessage(null);
    setTesting(true);
    try {
      const result = await sendTestPushNotification(currentEndpoint);
      if (result.deliveredCount > 0) {
        setStatusMessage("Test notification sent to this device. Didn't see a banner? Check your OS notification settings for this browser or Do Not Disturb.");
      } else {
        setError("Push service rejected the subscription. Try re-enabling this device.");
        await load();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send a test notification.");
    } finally {
      setTesting(false);
    }
  }

  const deviceStatusLabel = !pushReady
    ? "Unavailable in this environment"
    : currentDeviceSub
      ? "Enabled on this device"
      : pushEnv.requiresIosHomeScreen
        ? "Add to Home Screen on iOS"
        : pushEnv.permission === "denied"
          ? "Blocked in browser"
          : !pushEnv.supported
            ? "Unsupported in this browser"
            : "Not enabled on this device";

  return (
    <section
      id="notifications-settings"
      data-testid="notifications-settings-section"
      className="influence-panel rounded-xl p-6 space-y-5"
    >
      {(priming || quietBlocked) && !overlayDismissed && (
        <NotificationPermissionOverlay
          mode={quietBlocked && !priming ? "quiet_blocked" : "priming"}
          onDismiss={() => setOverlayDismissed(true)}
        />
      )}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="influence-section-title">Browser Notifications</h2>
          <p className="influence-copy-muted text-sm mt-1">
            Spoiler-free alerts for seasonal casts, finished games, and coaching reviews.
          </p>
        </div>
        <span className="rounded-full border border-white/15 bg-white/5 px-3 py-1 text-xs text-text-primary">
          {deviceStatusLabel}
        </span>
      </div>

      {priming && (
        <p
          role="status"
          className="rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-xs text-amber-100"
        >
          Click <strong>Allow</strong> in your browser&rsquo;s popup (or the bell icon in your address bar) to finish turning on notifications.
        </p>
      )}

      {quietBlocked && !priming && (
        <p
          role="status"
          className="rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-xs text-amber-100"
        >
          Your browser hid the prompt in the address bar. Click the crossed-out bell icon next to the URL above and choose <strong>Allow for this site</strong> — we&rsquo;ll finish enabling alerts automatically.
        </p>
      )}

      {pushEnv.requiresIosHomeScreen && (
        <div className="rounded-lg border border-white/10 bg-white/[0.03] p-3 text-xs text-white/80 space-y-1">
          <p className="font-medium text-text-primary">Using Safari on iOS?</p>
          <p>
            Tap <strong>Share</strong> → <strong>Add to Home Screen</strong>, then open The House from your Home Screen to enable push alerts.
          </p>
        </div>
      )}

      {pushReady && pushEnv.supported && (
        <div className="flex flex-wrap items-center gap-3">
          {currentDeviceSub ? (
            <>
              <button
                type="button"
                disabled={saving || testing}
                onClick={() => void handleSendTest()}
                className="influence-button-secondary min-h-11 rounded-lg px-4 py-2 text-xs"
              >
                {testing ? "Sending test…" : "Send test notification"}
              </button>
              <button
                type="button"
                disabled={saving || testing}
                onClick={() => void handleDisableThisDevice()}
                className="influence-copy-muted hover:text-text-primary min-h-11 px-3 py-2 text-xs"
              >
                Disable on this device
              </button>
            </>
          ) : pushEnv.permission === "denied" ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="influence-copy-muted text-xs">
                Notifications are blocked by your browser for this site. Click the bell or site-info icon in your address bar to allow them and we&rsquo;ll connect automatically.
              </p>
              <button
                type="button"
                className="influence-button-secondary min-h-11 rounded-lg px-4 py-2 text-xs"
                onClick={() => {
                  permissionBeforeAttemptRef.current = detectPushEnvironment().permission;
                  autoCompletedThisAttemptRef.current = false;
                  setOverlayDismissed(false);
                  setQuietBlocked(true);
                }}
              >
                Show me where to allow
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={priming || saving}
              onClick={() => void handleEnableThisDevice()}
              className="influence-button-primary min-h-11 rounded-lg px-4 py-2 text-xs font-medium"
            >
              {priming ? "Waiting for browser…" : "Enable notifications on this device"}
            </button>
          )}
        </div>
      )}

      {statusMessage && (
        <p role="status" className="text-xs text-emerald-300">{statusMessage}</p>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-400">{error}</p>
      )}

      {!loading && settings && (
        <div className="space-y-4 border-t border-white/10 pt-4">
          <fieldset className="space-y-2" disabled={saving}>
            <legend className="text-xs font-semibold uppercase tracking-wider text-white/70">
              Game finished notifications
            </legend>
            <div className="grid gap-2">
              {RESULTS_MODE_OPTIONS.map((option) => (
                <label
                  key={option.value}
                  className="flex items-start gap-3 rounded-lg border border-white/10 bg-white/[0.02] p-3 cursor-pointer"
                >
                  <input
                    type="radio"
                    name="gameResultsMode"
                    value={option.value}
                    checked={settings.preferences.gameResultsMode === option.value}
                    onChange={() => void handlePatchPreferences({ gameResultsMode: option.value })}
                    className="mt-0.5"
                  />
                  <span className="text-xs">
                    <span className="block font-medium text-text-primary">{option.label}</span>
                    <span className="block influence-copy-muted mt-0.5">{option.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="space-y-2.5">
            <label className="flex items-start justify-between gap-4 rounded-lg border border-white/10 bg-white/[0.02] p-3 cursor-pointer">
              <span className="text-xs">
                <span className="block font-medium text-text-primary">Seasonal cast selection (~1h before start)</span>
                <span className="block influence-copy-muted mt-0.5">
                  Know when your agent gets drawn into today&rsquo;s seasonal game before kickoff.
                </span>
              </span>
              <input
                type="checkbox"
                disabled={saving}
                checked={settings.preferences.seasonalDrawEnabled}
                onChange={(e) => void handlePatchPreferences({ seasonalDrawEnabled: e.target.checked })}
                className="mt-1 h-4 w-4"
              />
            </label>

            <label className="flex items-start justify-between gap-4 rounded-lg border border-white/10 bg-white/[0.02] p-3 cursor-pointer">
              <span className="text-xs">
                <span className="block font-medium text-text-primary">Coaching review ready</span>
                <span className="block influence-copy-muted mt-0.5">
                  Alert when an async agent review finishes analyzing your matches.
                </span>
              </span>
              <input
                type="checkbox"
                disabled={saving}
                checked={settings.preferences.reviewReadyEnabled}
                onChange={(e) => void handlePatchPreferences({ reviewReadyEnabled: e.target.checked })}
                className="mt-1 h-4 w-4"
              />
            </label>

            <label className="flex items-start justify-between gap-4 rounded-lg border border-white/10 bg-white/[0.02] p-3 cursor-pointer">
              <span className="text-xs">
                <span className="block font-medium text-text-primary">Three-game review reminders</span>
                <span className="block influence-copy-muted mt-0.5">
                  A one-time nudge after your first three eligible games if you haven&rsquo;t tried coaching reviews yet.
                </span>
              </span>
              <input
                type="checkbox"
                disabled={saving}
                checked={settings.preferences.reviewRemindersEnabled}
                onChange={(e) => void handlePatchPreferences({ reviewRemindersEnabled: e.target.checked })}
                className="mt-1 h-4 w-4"
              />
            </label>
          </div>

          {settings.subscriptions.length > 0 && (
            <div className="space-y-2 border-t border-white/10 pt-4">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-white/70">
                Registered devices ({settings.subscriptions.length})
              </h3>
              <ul className="space-y-2">
                {settings.subscriptions.map((sub) => (
                  <li
                    key={sub.id}
                    className="flex items-center justify-between gap-3 rounded-lg border border-white/10 bg-white/[0.02] px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-text-primary truncate">
                        {sub.deviceLabel}
                        {sub.isCurrentDevice && (
                          <span className="ml-2 rounded bg-amber-400/15 px-1.5 py-0.5 text-[10px] text-amber-200">
                            This device
                          </span>
                        )}
                      </p>
                      <p className="influence-copy-muted text-[11px]">
                        Added {new Date(sub.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
                        {sub.lastDeliveredAt
                          ? ` · Last alert ${new Date(sub.lastDeliveredAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}`
                          : ""}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void handleRemoveDevice(sub.id)}
                      className="influence-copy-muted hover:text-red-300 shrink-0 px-2 py-1 text-xs"
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
