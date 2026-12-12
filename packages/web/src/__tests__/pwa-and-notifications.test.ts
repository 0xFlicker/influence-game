import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../app/manifest";
import nextConfig from "../../next.config";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getPublicRuntimeConfig } from "../lib/server-runtime-config";
import {
  subscribeCurrentBrowserForPush,
  watchNotificationPermissionGrant,
} from "../lib/browser-notifications";
import {
  NOTIFICATION_PERMISSION_OVERLAY_TEST_ID,
  NotificationPermissionOverlayView,
  hasActiveNotificationPermissionOverlay,
} from "../components/cta/notification-permission-overlay";

const WEB_ROOT = join(import.meta.dir, "../..");

describe("PWA manifest, Service Worker, runtime config, and privacy disclosure", () => {
  test("manifest exposes standalone Home Screen config and valid icons on disk", () => {
    const data = manifest();
    expect(data.display).toBe("standalone");
    expect(data.start_url).toBe("/dashboard");
    expect(data.icons?.length).toBeGreaterThanOrEqual(3);
    for (const icon of data.icons ?? []) {
      const iconPath = join(WEB_ROOT, "public", icon.src.replace(/^\/+/, ""));
      expect(existsSync(iconPath)).toBe(true);
    }
    expect(data.icons?.some((icon) => icon.purpose === "maskable")).toBe(true);
  });

  test("public/sw.js handles push and notificationclick without intercepting fetch", () => {
    const swPath = join(WEB_ROOT, "public/sw.js");
    expect(existsSync(swPath)).toBe(true);
    const source = readFileSync(swPath, "utf8");
    expect(source).toContain('addEventListener("push"');
    expect(source).toContain('addEventListener("notificationclick"');
    expect(source).toContain("suppressIfFocusedPath");
    expect(source).toContain("normalizeDestinationKey");
    expect(source).toContain("client.navigate(targetUrl)");
    expect(source).not.toContain('addEventListener("fetch"');
  });

  test("next.config.ts serves /sw.js with no-cache headers", async () => {
    const config = typeof nextConfig === "function"
      ? await nextConfig("phase-production-build", { defaultConfig: {} })
      : nextConfig;
    const headers = await config.headers?.();
    const swRule = headers?.find((entry) => entry.source === "/sw.js");
    expect(swRule).toBeDefined();
    expect(swRule?.headers).toContainEqual({
      key: "Cache-Control",
      value: "no-cache, no-store, must-revalidate",
    });
  });

  test("server runtime config exposes WEB_PUSH_VAPID_PUBLIC_KEY without leaking private keys", () => {
    const prevPub = process.env.WEB_PUSH_VAPID_PUBLIC_KEY;
    const prevPriv = process.env.WEB_PUSH_VAPID_PRIVATE_KEY;
    process.env.WEB_PUSH_VAPID_PUBLIC_KEY = "test-public-vapid-key";
    process.env.WEB_PUSH_VAPID_PRIVATE_KEY = "super-secret-private-key";
    try {
      const config = getPublicRuntimeConfig();
      expect(config.VAPID_PUBLIC_KEY).toBe("test-public-vapid-key");
      expect(JSON.stringify(config)).not.toContain("super-secret-private-key");
    } finally {
      if (prevPub === undefined) delete process.env.WEB_PUSH_VAPID_PUBLIC_KEY;
      else process.env.WEB_PUSH_VAPID_PUBLIC_KEY = prevPub;
      if (prevPriv === undefined) delete process.env.WEB_PUSH_VAPID_PRIVATE_KEY;
      else process.env.WEB_PUSH_VAPID_PRIVATE_KEY = prevPriv;
    }
  });

  test("privacy policy discloses browser push notification data", () => {
    const privacySource = readFileSync(join(WEB_ROOT, "src/app/(site)/privacy/page.tsx"), "utf8");
    expect(privacySource).toContain("Browser Push Notifications");
    expect(privacySource).toContain("push subscription endpoint");
  });

  test("flags immediate default permission resolution as a likely Chrome quiet prompt", async () => {
    const prevWindow = globalThis.window;
    const prevNavigator = globalThis.navigator;
    const fakeWindow = {
      PushManager: function PushManager() {},
      Notification: {
        permission: "default" as NotificationPermission,
        requestPermission: async () => "default" as NotificationPermission,
      },
      matchMedia: () => ({ matches: false }),
    };
    const fakeNavigator = {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/131.0",
      platform: "MacIntel",
      maxTouchPoints: 0,
      serviceWorker: {},
    };
    Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true });
    Object.defineProperty(globalThis, "navigator", { value: fakeNavigator, configurable: true });
    try {
      const result = await subscribeCurrentBrowserForPush("test-vapid-public-key");
      expect(result).toEqual({ status: "dismissed", quietPromptLikely: true });
    } finally {
      Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true });
      Object.defineProperty(globalThis, "navigator", { value: prevNavigator, configurable: true });
    }
  });

  test("watchNotificationPermissionGrant fires once when browser permission changes to granted and cleans up", async () => {
    const prevWindow = globalThis.window;
    const prevNavigator = globalThis.navigator;
    let listener: (() => void) | null = null;
    let removed = false;
    const fakeStatus = {
      state: "prompt" as PermissionState,
      addEventListener: (_type: string, cb: () => void) => {
        listener = cb;
      },
      removeEventListener: (_type: string, cb: () => void) => {
        if (listener === cb) removed = true;
      },
    };
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
    Object.defineProperty(globalThis, "navigator", {
      value: { permissions: { query: async () => fakeStatus } },
      configurable: true,
    });
    try {
      let grantedCount = 0;
      const stop = watchNotificationPermissionGrant(() => {
        grantedCount += 1;
      });
      await Promise.resolve();
      expect(listener).not.toBeNull();
      fakeStatus.state = "granted";
      listener!();
      listener!();
      expect(grantedCount).toBe(1);
      stop();
      expect(removed).toBe(true);
    } finally {
      Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true });
      Object.defineProperty(globalThis, "navigator", { value: prevNavigator, configurable: true });
    }
  });

  test("watchNotificationPermissionGrant fires for pre-existing grants by default and skips them when fireIfAlreadyGranted is false", async () => {
    const prevWindow = globalThis.window;
    const prevNavigator = globalThis.navigator;
    let listenerAttached = false;
    const fakeStatus = {
      state: "granted" as PermissionState,
      addEventListener: () => {
        listenerAttached = true;
      },
      removeEventListener: () => {},
    };
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
    Object.defineProperty(globalThis, "navigator", {
      value: { permissions: { query: async () => fakeStatus } },
      configurable: true,
    });
    try {
      let defaultCount = 0;
      const stopDefault = watchNotificationPermissionGrant(() => {
        defaultCount += 1;
      });
      await Promise.resolve();
      expect(defaultCount).toBe(1);
      stopDefault();

      let skippedCount = 0;
      const stopSkipped = watchNotificationPermissionGrant(
        () => {
          skippedCount += 1;
        },
        { fireIfAlreadyGranted: false },
      );
      await Promise.resolve();
      expect(skippedCount).toBe(0);
      expect(listenerAttached).toBe(false);
      stopSkipped();
    } finally {
      Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true });
      Object.defineProperty(globalThis, "navigator", { value: prevNavigator, configurable: true });
    }
  });

  test("NotificationPermissionOverlayView renders animated arrow guidance for both priming and quiet-blocked states", () => {
    const primingHtml = renderToStaticMarkup(
      createElement(NotificationPermissionOverlayView, { mode: "priming", onDismiss: () => {} }),
    );
    expect(primingHtml).toContain(`data-testid="${NOTIFICATION_PERMISSION_OVERLAY_TEST_ID}"`);
    expect(primingHtml).toContain("Choose “Allow” in the browser prompt");
    expect(primingHtml).toContain("<svg");

    const quietHtml = renderToStaticMarkup(
      createElement(NotificationPermissionOverlayView, { mode: "quiet_blocked", onDismiss: () => {} }),
    );
    expect(quietHtml).toContain("Click the bell icon in your address bar");
    expect(quietHtml).toContain("Allow for this site");

    expect(
      hasActiveNotificationPermissionOverlay({
        querySelector: (selector: string) =>
          selector === `[data-testid="${NOTIFICATION_PERMISSION_OVERLAY_TEST_ID}"]`
            ? ({} as Element)
            : null,
      } as unknown as ParentNode),
    ).toBe(true);
    expect(
      hasActiveNotificationPermissionOverlay({
        querySelector: () => null,
      } as unknown as ParentNode),
    ).toBe(false);
  });
});
