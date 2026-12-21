import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("purpose controls, disclosure, footer access, and advertising-only retention", async () => {
  if (process.env.TRACKING_PREFERENCES_TEST !== "1") {
    const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url), "--test-name-pattern", "purpose controls"], {
      env: { ...process.env, TRACKING_PREFERENCES_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, errors: code ? stdout + stderr : "" }).toEqual({ code: 0, errors: "" });
    return;
  }
  const { mock } = await import("bun:test");
  const { Window } = await import("happy-dom");
  const dom = new Window({ url: "https://thehouse.game/?utm_campaign=tagged" });
  for (const key of ["window", "document", "navigator", "location", "localStorage", "HTMLElement", "Element", "Node", "Event"] as const) {
    Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? dom : dom[key] });
  }
  globalThis.fetch = Object.assign(async () => Response.json({ country: "DE" }), { preconnect: fetch.preconnect });
  mock.module("next/navigation", () => ({ usePathname: () => "/" }));
  const consent = await import("../lib/analytics-consent");
  const attribution = await import("../lib/campaign-attribution");
  const { AnalyticsPreference } = await import("../components/analytics-preference");
  const { SiteFooter } = await import("../components/site-footer");
  const { render, fireEvent, act, cleanup, waitFor } = await import("@testing-library/react/pure");
  try {
    // Observe landing touch before opt-in region resolves; undecided consent must not wipe it.
    attribution.observeLandingCampaignTouch(location.search);
    await consent.loadAnalyticsConsent();
    expect(attribution.getStoredCampaignAttribution().firstTouch).toBeNull();
    const view = render(<><AnalyticsPreference banner /><SiteFooter /></>);
    expect(view.getByText(/essential cookies to run The House/i)).toBeTruthy();
    // Banner publishes its measured height on :root while visible so bottom-docked layouts push above it.
    expect(document.documentElement.style.getPropertyValue("--consent-banner-height")).toMatch(/^\d+px$/);
    // Customize panel reveals the two independent checkboxes on opt-in banners.
    expect(view.queryAllByRole("checkbox")).toHaveLength(0);
    const customize = view.getByRole("button", { name: "Customize" });
    expect(customize.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(customize);
    expect(customize.getAttribute("aria-expanded")).toBe("true");
    expect(view.getAllByRole("checkbox")).toHaveLength(2);
    const details = view.getByRole("button", { name: "Purpose details" });
    expect(details.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(details);
    expect(details.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(details.getAttribute("aria-controls")!)?.hidden).toBe(false);
    expect(view.getByText(/Meta, Google, TikTok, and X/)).toBeTruthy();
    fireEvent.click(details);
    fireEvent.click(view.getByRole("checkbox", { name: "Advertising measurement" }));
    fireEvent.click(view.getByRole("button", { name: "Save choices" }));
    expect(document.documentElement.style.getPropertyValue("--consent-banner-height")).toBe("");
    expect(consent.getAnalyticsConsent()).toMatchObject({ analytics: false, advertising: true, cookieless: false });
    // Even after navigating away to a clean URL, accepting promotes the buffered landing touch.
    attribution.retainCampaignTouch("");
    await act(async () => consent.setAccountAnalyticsAllowed(false, true));
    expect(attribution.getStoredCampaignAttribution().firstTouch?.campaign).toBe("tagged");
    expect(view.queryByRole("button", { name: "Tracking preferences" })).toBeNull();
    expect(view.queryByRole("region", { name: "Tracking preferences" })).toBeNull();
    expect(view.getByRole("link", { name: "Tracking preferences" }).getAttribute("href")).toBe("/privacy#analytics");
    // The footer opens the Privacy page, which renders the same controls inline.
    view.rerender(<AnalyticsPreference />);
    fireEvent.click(view.getByRole("checkbox", { name: "Advertising measurement" }));
    fireEvent.click(view.getByRole("button", { name: "Accept all" }));
    expect(consent.getAnalyticsConsent()).toMatchObject({ analytics: true, advertising: true });
    expect(view.getAllByRole("checkbox").every(input => (input as HTMLInputElement).checked)).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Reject optional" }));
    expect(consent.getAnalyticsConsent()).toMatchObject({ analytics: false, advertising: false });
    expect(view.getAllByRole("checkbox").every(input => !(input as HTMLInputElement).checked)).toBe(true);
    expect(attribution.getStoredCampaignAttribution().firstTouch).toBeNull();
    expect(JSON.parse(localStorage.getItem("house:analytics-consent")!)).toEqual({ version: 2, analytics: false, advertising: false });
    cleanup();
    let account: string | null = null;
    let pathname = "/";
    const writes: Array<{ account: string | null; analytics: boolean; advertising: boolean; campaign?: string }> = [];
    mock.module("next/navigation", () => ({ usePathname: () => pathname }));
    mock.module("@/hooks/use-auth", () => ({ useAuth: () => ({ ready: true, account: account ? { publicId: account, roles: [], isAdmin: false } : null }) }));
    mock.module("@/lib/runtime-config", () => ({ useRuntimeConfig: () => ({ ready: true, POSTHOG_PROJECT_TOKEN: "" }) }));
    mock.module("@/lib/api", () => ({ getAuthToken: () => account, recordCurrentShareLinkOpen: () => undefined, retainCampaignAttribution: async () => {
      const { analytics, advertising } = consent.getAnalyticsConsent();
      writes.push({ account, analytics, advertising, campaign: attribution.getStoredCampaignAttribution().firstTouch?.campaign });
      return { analytics, advertising, version: "v1" };
    } }));
    consent.saveAnalyticsChoice({ analytics: false, advertising: true });
    const { ProductAnalytics } = await import("../components/product-analytics");
    const tracking = render(<ProductAnalytics />);
    await waitFor(() => expect(attribution.getStoredCampaignAttribution().firstTouch?.campaign).toBe("tagged"));
    dom.history.replaceState(null, "", "/direct");
    pathname = "/direct";
    tracking.rerender(<ProductAnalytics />);
    expect(attribution.getStoredCampaignAttribution().firstTouch?.campaign).toBe("tagged");
    account = "account-a";
    tracking.rerender(<ProductAnalytics />);
    await waitFor(() => expect(writes.some(write => write.account === "account-a" && !write.analytics && write.advertising && write.campaign === "tagged")).toBe(true));
    account = "account-b";
    tracking.rerender(<ProductAnalytics />);
    await waitFor(() => expect(writes.some(write => write.account === "account-b")).toBe(true));
    expect(writes.filter(write => write.account === "account-b").every(write => write.campaign === undefined)).toBe(true);

  } finally { cleanup(); dom.close(); }
});

test("opt-out regions hide the bottom banner and GPC disables advertising only", async () => {
  if (process.env.TRACKING_OPTOUT_TEST !== "1") {
    const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url), "--test-name-pattern", "opt-out regions hide"], {
      env: { ...process.env, TRACKING_OPTOUT_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, errors: code ? stdout + stderr : "" }).toEqual({ code: 0, errors: "" });
    return;
  }
  const { Window } = await import("happy-dom");
  const dom = new Window({ url: "https://thehouse.game/" });
  for (const key of ["window", "document", "navigator", "location", "localStorage", "HTMLElement", "Element", "Node", "Event"] as const) {
    Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? dom : dom[key] });
  }
  Object.defineProperty(dom.navigator, "globalPrivacyControl", { configurable: true, value: true });
  globalThis.fetch = Object.assign(async () => Response.json({ country: "AU" }), { preconnect: fetch.preconnect });
  const consent = await import("../lib/analytics-consent");
  const { AnalyticsPreference } = await import("../components/analytics-preference");
  const { render, cleanup } = await import("@testing-library/react/pure");
  try {
    await consent.loadAnalyticsConsent();
    expect(consent.getAnalyticsConsent()).toMatchObject({ analytics: true, advertising: false, gpc: true, cookieless: false });
    const bannerView = render(<AnalyticsPreference banner />);
    expect(bannerView.queryByRole("region", { name: "Tracking preferences" })).toBeNull();
    cleanup();
    const inlineView = render(<AnalyticsPreference />);
    const analyticsBox = inlineView.getByRole("checkbox", { name: "Product analytics and diagnostics" }) as HTMLInputElement;
    const adsBox = inlineView.getByRole("checkbox", { name: "Advertising measurement" }) as HTMLInputElement;
    expect(analyticsBox.checked).toBe(true);
    expect(analyticsBox.disabled).toBe(false);
    expect(adsBox.checked).toBe(false);
    expect(adsBox.disabled).toBe(true);
    expect(inlineView.getByText(/Global Privacy Control signal disables advertising measurement/)).toBeTruthy();
  } finally { cleanup(); dom.close(); }
});
