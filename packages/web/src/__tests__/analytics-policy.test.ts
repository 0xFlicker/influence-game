import { expect, test } from "bun:test";
import { analyticsMode, analyticsPermission, countryFromCloudFront, countryFromCloudflare, countryFromEdge, parseAnalyticsChoice, visitAnalyticsNotice } from "../lib/analytics-policy";
import { GET } from "../app/analytics-region/route";

test("US and Rest of World default on; EEA, UK, Switzerland, and unknown use opt-in with cookieless aggregate fallback", () => {
  for (const country of ["US", "AU", "CA", "NZ", "JP", "BR", "IN", "SG"]) {
    expect(analyticsMode(country)).toBe("opt-out");
    expect(analyticsPermission(country, null, false)).toEqual({ analytics: true, advertising: true, recordings: true, cookieless: false });
  }
  for (const country of [null, "XX", "T1", "GB", "DE", "FR", "CH", "NO", "IS", "LI", "NL", "us", "invalid"]) {
    expect(analyticsMode(country)).toBe("opt-in");
    expect(analyticsPermission(country, null, false)).toEqual({ analytics: false, advertising: false, recordings: false, cookieless: true });
  }
});

test("explicit rejection stops all capture including cookieless; GPC disables advertising only", () => {
  for (const country of [null, "US", "AU", "DE", "GB"]) {
    expect(analyticsPermission(country, { analytics: false, advertising: false }, false)).toEqual({
      analytics: false, advertising: false, recordings: false, cookieless: false,
    });
    expect(analyticsPermission(country, { analytics: true, advertising: true }, false)).toEqual({
      analytics: true, advertising: true, recordings: true, cookieless: false,
    });
    expect(analyticsPermission(country, { analytics: true, advertising: true }, true)).toEqual({
      analytics: true, advertising: false, recordings: true, cookieless: false,
    });
  }
  expect(analyticsPermission("US", null, true)).toEqual({
    analytics: true, advertising: false, recordings: true, cookieless: false,
  });
});

test("unrecognized consent never counts as acceptance", () => {
  for (const value of [null, "{}", "null", "broken", '{"version":2,"analytics":true}', '{"version":1,"analytics":"yes"}']) {
    expect(parseAnalyticsChoice(value)).toBeNull();
  }
  expect(parseAnalyticsChoice('{"version":1,"analytics":false}')).toEqual({ analytics: false, advertising: false });
});

test("country lookup fails closed and cannot be shared by caches", async () => {
  expect(countryFromCloudflare(new Headers({ "cf-ipcountry": "US" }))).toBeNull();
  for (const country of ["XX", "T1", "us", "US,DE", ""]) {
    expect(countryFromCloudflare(new Headers({ "cf-ray": "edge", "cf-ipcountry": country }))).toBeNull();
  }
  const response = GET(new Request("https://thehouse.game/analytics-region", { headers: { "cf-ray": "edge", "cf-ipcountry": "US" } }));
  expect(await response.json()).toEqual({ country: "US", mode: "opt-out" });
  expect(response.headers.get("cache-control")).toContain("private, no-store");
  expect(response.headers.get("cdn-cache-control")).toBe("no-store");
  const cfResponse = GET(new Request("https://thehouse.game/analytics-region", {
    headers: { "x-amz-cf-id": "cloudfront-req-1", "cloudfront-viewer-country": "US" },
  }));
  expect(await cfResponse.json()).toEqual({ country: "US", mode: "opt-out" });
  expect(countryFromCloudFront(new Headers({ "cloudfront-viewer-country": "US" }))).toBeNull();
  expect(countryFromEdge(new Headers({ "x-amz-cf-id": "cloudfront-req-2", "cloudfront-viewer-country": "DE" }))).toBe("DE");
  for (const country of ["XX", "T1", "us", "US,DE", ""]) {
    expect(countryFromCloudFront(new Headers({ "x-amz-cf-id": "edge", "cloudfront-viewer-country": country }))).toBeNull();
  }
  expect(await GET(new Request("https://thehouse.game/analytics-region?country=US")).json()).toEqual({ country: null, mode: "opt-in" });
});


test("US notice is shown once and navigation never creates an analytics choice", () => {
  const first = visitAnalyticsNotice({ seen: false, path: null }, "/");
  expect(first).toEqual({ seen: true, path: "/" });
  expect(visitAnalyticsNotice(first, "/")).toBe(first);
  const next = visitAnalyticsNotice(first, "/games");
  expect(next).toEqual({ seen: true, path: null });
  expect(visitAnalyticsNotice(next, "/")).toBe(next);
  expect(visitAnalyticsNotice({ seen: true, path: null }, "/")).toEqual({ seen: true, path: null });
  expect(analyticsPermission("DE", null, false).analytics).toBe(false);
});

test("independent purpose choices and legacy consent", () => {
  for (const country of ["US", "AU", "DE", null]) for (const analytics of [false, true]) for (const advertising of [false, true]) {
    const choice = parseAnalyticsChoice(JSON.stringify({ version: 2, analytics, advertising }));
    expect(analyticsPermission(country, choice, false)).toEqual({ analytics, advertising, recordings: analytics, cookieless: false });
    expect(analyticsPermission(country, choice, true)).toEqual({ analytics, advertising: false, recordings: analytics, cookieless: false });
  }
  const legacy = parseAnalyticsChoice('{"version":1,"analytics":true}');
  expect(analyticsPermission("DE", legacy, false)).toEqual({ analytics: true, advertising: false, recordings: true, cookieless: false });
  expect(analyticsPermission("US", legacy, false).advertising).toBe(true);
  expect(analyticsPermission("AU", legacy, false).advertising).toBe(true);
  expect(legacy?.advertising).toBeUndefined();
  expect(analyticsPermission("US", parseAnalyticsChoice('{"version":1,"analytics":false}'), false)).toEqual({
    analytics: false, advertising: false, recordings: false, cookieless: false,
  });
});
