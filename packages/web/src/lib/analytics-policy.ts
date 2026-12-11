/**
 * Regional product policy; see docs/product-analytics.md for scope and limitations.
 * Strict opt-in applies to EEA + UK + Switzerland (and unknown/unclassified regions).
 * All other regions (US and Rest of World) default to opt-out with GPC honoring
 * opt-out of advertising measurement / sharing.
 */
export const OPT_IN_COUNTRIES = new Set([
  // EU-27
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU",
  "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  // Non-EU EEA
  "IS", "LI", "NO",
  // UK & Switzerland
  "GB", "CH",
]);

export function analyticsMode(country: string | null): "opt-out" | "opt-in" {
  if (!country || !/^[A-Z]{2}$/.test(country) || country === "XX") return "opt-in";
  return OPT_IN_COUNTRIES.has(country) ? "opt-in" : "opt-out";
}

export type AnalyticsChoice = { analytics: boolean; advertising?: boolean };

export function parseAnalyticsChoice(raw: string | null): AnalyticsChoice | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (![1, 2].includes(value?.version) || typeof value.analytics !== "boolean") return null;
    if (value.version === 2 && typeof value.advertising !== "boolean") return null;
    return { analytics: value.analytics, advertising: value.version === 2 ? value.advertising : value.analytics ? undefined : false };
  } catch { return null; }
}

/**
 * Evaluate effective tracking permissions.
 * - `gpc` (Global Privacy Control) disables advertising measurement / ad sharing,
 *   without blocking first-party product analytics or site-reliability diagnostics.
 * - `cookieless` enables zero-cookie aggregate measurement in opt-in regions prior
 *   to an explicit choice; explicit rejection stops all optional measurement.
 */
export function analyticsPermission(country: string | null, choice: AnalyticsChoice | null, gpc: boolean) {
  const optOutRegion = analyticsMode(country) === "opt-out";
  const analytics = choice?.analytics ?? optOutRegion;
  const advertising = !gpc && (choice?.advertising ?? optOutRegion);
  const cookieless = !analytics && choice?.analytics !== false;
  return { analytics, advertising, recordings: analytics, cookieless };
}

export type AnalyticsNotice = { seen: boolean; path: string | null };
export function visitAnalyticsNotice(notice: AnalyticsNotice, pathname: string): AnalyticsNotice {
  if (!notice.seen) return { seen: true, path: pathname };
  if (notice.path !== null && notice.path !== pathname) return { seen: true, path: null };
  return notice;
}

export function countryFromCloudflare(headers: Headers): string | null {
  // Cloudflare overwrites these on proxied requests. Never infer country from
  // Accept-Language, timezone, or a client-supplied query parameter.
  const country = headers.get("cf-ipcountry");
  if (!headers.get("cf-ray") || !country || !/^[A-Z]{2}$/.test(country) || country === "XX") return null;
  return country;
}

export function countryFromCloudFront(headers: Headers): string | null {
  // CloudFront overwrites CloudFront-Viewer-Country and sets X-Amz-Cf-Id on
  // viewer requests when country forwarding is enabled on the behavior.
  const country = headers.get("cloudfront-viewer-country");
  if (!headers.get("x-amz-cf-id") || !country || !/^[A-Z]{2}$/.test(country) || country === "XX") return null;
  return country;
}

export function countryFromEdge(headers: Headers): string | null {
  return countryFromCloudflare(headers) ?? countryFromCloudFront(headers);
}
