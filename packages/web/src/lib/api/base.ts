// Keep browser requests on the current origin until RuntimeConfigProvider runs.
let apiBase = (process.env.NEXT_PUBLIC_API_URL ?? "").replace(/\/$/, "");

export function setApiBase(url: string): void {
  apiBase = url.replace(/\/$/, "");
}

/** Public media may be absolute. Bundled avatars belong to the web origin. */
export function resolveApiUrl(pathOrUrl: string): string {
  if (!pathOrUrl.startsWith("/") || pathOrUrl.startsWith("/avatars/")) return pathOrUrl;
  return `${apiBase}${pathOrUrl}`;
}

/** Only the configured API may receive House or provider credentials. */
export function credentialedApiUrl(path: string): string {
  const url = resolveApiUrl(path);
  const origin = typeof window !== "undefined" && window.location?.origin;
  if (origin) {
    const configured = new URL(apiBase || "/", origin);
    const target = new URL(url, origin);
    if (target.origin !== configured.origin || (target.protocol !== "https:" && target.protocol !== "http:")) {
      throw new Error("Refusing to send credentials outside the configured API origin");
    }
  }
  return url;
}

/** The deployment gate is only valid on the same-origin staging proxy. */
export function applyStagingGate(headers: Headers, url: string): void {
  headers.delete("x-house-staging-gate");
  if (typeof document === "undefined" || typeof window === "undefined") return;
  if (window.location?.hostname !== "staging.thehouse.game") return;
  if (new URL(url, window.location.origin).origin !== window.location.origin) return;
  const cookie = document.cookie
    ?.split(";")
    .map(value => value.trim())
    .find(value => value.startsWith("house_staging_gate="));
  const value = cookie?.slice("house_staging_gate=".length);
  if (value) headers.set("x-house-staging-gate", decodeURIComponent(value));
}
