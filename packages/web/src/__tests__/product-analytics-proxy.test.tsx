import { expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("production analytics initializes the SDK through the proxy only when allowed", async () => {
  // Keep SDK and React hook mocks isolated from the rest of the web suite.
  if (process.env.ANALYTICS_PROXY_TEST !== "1") {
    const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
      env: { ...process.env, ANALYTICS_PROXY_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect({ code, errors: code ? stdout + stderr : "" }).toEqual({ code: 0, errors: "" });
    return;
  }

  const { Window } = await import("happy-dom");
  const dom = new Window({ url: "https://thehouse.game/" });
  const keys = ["window", "document", "navigator", "location", "HTMLElement", "Element", "Node", "Event"] as const;
  const original = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? dom : dom[key] });
  let allowed = false;
  let consentReady = false;
  let pathname = "/";
  let internal = false;
  let authReady = true;
  let refreshHint = false;
  const calls: Array<{ key: string; host: string; uiHost: string }> = [];
  const events: Array<{ name: string; properties: unknown; timestamp?: Date }> = [];
  const exceptions: unknown[] = [];
  const shareOpen = {
    properties: { share_link_id: "link-analytics-id", sharing_account_id: "sharing-account-id" },
    timestamp: new Date("2026-11-27T08:00:00.000Z"),
  };
  let pendingShareOpen: typeof shareOpen | undefined;
  mock.module("next/navigation", () => ({ usePathname: () => pathname }));
  mock.module("@/hooks/use-auth", () => ({ useAuth: () => ({ ready: authReady, account: internal ? { isAdmin: true, roles: [] } : null }) }));
  mock.module("@/lib/runtime-config", () => ({ useRuntimeConfig: () => ({ ready: true, POSTHOG_PROJECT_TOKEN: "project-token" }) }));
  mock.module("@/lib/analytics-consent", () => ({
    useAnalyticsConsent: () => ({ ready: consentReady, analytics: allowed, recordings: false, cookieless: false, choiceRevision: 0, notice: { path: null } }),
    getAnalyticsConsent: () => ({ ready: consentReady, analytics: allowed, recordings: false, cookieless: false, choiceRevision: 0, choice: { analytics: true } }),
    subscribeAnalyticsConsent: () => () => {},
    loadAnalyticsConsent: async () => {},
    dismissAnalyticsNotice: () => {},
    setAccountAnalyticsAllowed: () => {},
  }));
  mock.module("@/lib/api", () => ({
    getAuthToken: () => null,
    hasAuthRefreshHint: () => refreshHint,
    recordCurrentShareLinkOpen: () => undefined,
    takeShareLinkOpenEvent: () => {
      const event = pendingShareOpen;
      pendingShareOpen = undefined;
      return event;
    },
  }));
  mock.module("../components/analytics-preference", () => ({ AnalyticsPreference: () => null }));
  mock.module("posthog-js", () => ({ default: {
    init: (key: string, config: { api_host: string; ui_host: string }) => calls.push({ key, host: config.api_host, uiHost: config.ui_host }),
    stopSessionRecording: () => {}, startSessionRecording: () => {}, opt_out_capturing: () => {},
    opt_in_capturing: () => {}, clear_opt_in_out_capturing: () => {}, get_property: () => null,
    capture: (name: string, properties: unknown, options?: { timestamp?: Date }) => events.push({ name, properties, timestamp: options?.timestamp }),
    captureException: (error: unknown) => exceptions.push(error),
    identify: () => {}, reset: () => {},
  } }));
  const { render, cleanup, waitFor } = await import("@testing-library/react/pure");
  const { captureProductException } = await import("../lib/product-analytics");
  const { ProductAnalytics } = await import("../components/product-analytics");
  try {
    // Startup exception buffered before consent resolves must survive mount suspension.
    captureProductException(new Error("cold start boot error"), "window_error");
    const view = render(<ProductAnalytics />);
    expect(calls).toEqual([]);
    expect(exceptions).toEqual([]);
    consentReady = true;
    allowed = true;
    pathname = "/games";
    view.rerender(<ProductAnalytics />);
    await waitFor(() => expect(exceptions).toHaveLength(1));
    allowed = false;
    pathname = "/";
    view.rerender(<ProductAnalytics />);
    allowed = true;
    pathname = "/admin";
    view.rerender(<ProductAnalytics />);
    expect(calls).toHaveLength(1);
    pathname = "/";
    internal = true;
    view.rerender(<ProductAnalytics />);
    expect(calls).toHaveLength(1);
    internal = false;
    dom.location.href = "https://staging.thehouse.game/";
    view.rerender(<ProductAnalytics />);
    expect(calls).toHaveLength(1);
    dom.location.href = "https://thehouse.game/";
    // Refresh-backed returning accounts wait for auth hydration before capturing on a new route.
    authReady = false;
    refreshHint = true;
    pathname = "/rules";
    view.rerender(<ProductAnalytics />);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(events.some(event => event.name === "$pageview" && JSON.stringify(event.properties).includes("/rules"))).toBe(false);
    // Once auth finishes hydrating as non-staff, PostHog captures the share open and pageview.
    authReady = true;
    refreshHint = false;
    pendingShareOpen = shareOpen;
    pathname = "/seasons";
    view.rerender(<ProductAnalytics />);
    await waitFor(() => expect(calls).toEqual([{ key: "project-token", host: "https://k.thehouse.game", uiHost: "https://us.posthog.com" }]));
    await waitFor(() => expect(events.filter(event => event.name === "share_link_opened")).toEqual([{
      name: "share_link_opened", timestamp: shareOpen.timestamp,
      properties: { ...shareOpen.properties, channel: "web", environment: "production" },
    }]));
  } finally {
    cleanup();
    dom.close();
    for (const key of keys) {
      const descriptor = original.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
