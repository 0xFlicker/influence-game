import { errorDigest, releaseSha, safeErrorField, uuid } from "@influence/engine/operational-errors";

const origin = "https://thehouse.game";
const types = new Set(["Error", "TypeError", "ReferenceError", "SyntaxError", "RangeError", "URIError",
  "EvalError", "AggregateError", "DOMException", "ApiError", "AbortError", "SecurityError", "NetworkError", "QuotaExceededError"]);
export type ErrorSource = "window_error" | "unhandled_rejection" | "route_boundary" | "root_boundary" | "runtime_config" | "game_socket_closed" | "game_socket_message";
type Frame = { filename: string; lineno: number; colno: number; chunk_id?: string; platform: "web:javascript"; in_app: true };
export type ErrorLocation = { filename: string; lineno: number; colno: number };

export function diagnosticRoute(path: string): string {
  if (path === "/") return "/";
  if (/^\/season-\d+\/create\/?$/.test(path)) return "/season-:number/create";
  for (const route of ["/agents/create", "/dashboard", "/privacy", "/games", "/rules"]) {
    if (path === route || path === route + "/") return route;
  }
  for (const group of ["/games", "/agents", "/profile", "/embed", "/dashboard", "/seasons"]) {
    if (path.startsWith(group + "/")) return group + "/:page";
  }
  return "other";
}

function frame(value: ErrorLocation): Frame | undefined {
  const { filename, lineno, colno } = value;
  if (!Number.isSafeInteger(lineno) || lineno < 1 || !Number.isSafeInteger(colno) || colno < 0) return;
  // Restrict output to public compiled JS, not a list of bundle names. Never send
  // raw URLs, function names, local files, or data from cross-origin scripts.
  const path = filename.split(/[?#]/, 1)[0] ?? "";
  if (path.length > 512 || !/^(?:https?:\/\/[^/]+\/|\/?|\.\/)_next\/static\/[a-zA-Z0-9_./~-]+\.[cm]?js$/.test(path) ||
    path.includes("/../") || path.includes("/./")) return;
  const pageOrigin = globalThis.location?.origin ?? origin;
  let url: URL;
  try { url = new URL(path, pageOrigin + "/"); } catch { return; }
  if (url.origin !== pageOrigin || url.username || url.password) return;
  return { filename: url.origin + url.pathname, lineno, colno, platform: "web:javascript", in_app: true };
}

function scriptCategory(filename: unknown) {
  if (typeof filename !== "string") return undefined;
  if (/^iabjs:/i.test(filename)) return "in_app_browser_script";
  if (/^(?:chrome-extension|moz-extension|safari-extension|safari-web-extension|webkit-masked-url):/i.test(filename)) return "browser_extension";
  return undefined;
}

function classify(type: string, message: string, source: ErrorSource, digest?: string): [string, string] {
  if (digest) return ["server_render", "A server-rendered page failed."];
  if (source === "runtime_config") return ["runtime_config_failed", "Browser runtime configuration could not load."];
  if (source === "game_socket_closed") return ["game_socket_disconnected", "The live game connection closed unexpectedly."];
  if (source === "game_socket_message") return ["game_socket_message_failed", "The browser could not process a live game message."];
  const reactCode = message.match(/Minified React error #(\d{1,5})\b/i)?.[1];
  if (reactCode) return [`react_error_${reactCode}`, `React runtime error #${reactCode}.`];
  if (/hydrat(?:e|ion)/i.test(message)) return ["hydration_mismatch", "React hydration did not match server-rendered markup."];
  if (/^(?:ResizeObserver loop limit exceeded|ResizeObserver loop completed with undelivered notifications)\.?$/.test(message)) {
    return ["resize_observer_loop", "ResizeObserver could not deliver all notifications."];
  }
  if (/^(?:ChunkLoadError\b|Loading chunk\b|Loading CSS chunk\b|Failed to load chunk\b|Failed to fetch dynamically imported module\b|Importing a module script failed\b|error loading dynamically imported module\b|Load failed for module\b)/i.test(message)) {
    return ["chunk_load_failed", "A web application bundle could not load."];
  }
  if (type === "TypeError" && /^(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource)\.?$/i.test(message)) {
    return ["network_fetch_failed", "A browser network request failed before receiving a response."];
  }
  if (type === "AbortError" || /\bAbortError\b/i.test(message)) return ["request_aborted", "A browser operation was aborted."];
  if (type === "DOMException" && /NotAllowedError|play\(\) failed because the user didn't interact/i.test(message)) {
    return ["media_autoplay_blocked", "The browser blocked media playback before user interaction."];
  }
  if (type === "TypeError" && /^(?:Cannot read propert(?:y|ies) of (?:null|undefined)|(?:null|undefined) is not an object|can't access property)/i.test(message)) {
    return ["nullish_property_access", "Code tried to read a property from a missing value."];
  }
  if (type === "SecurityError" || type === "QuotaExceededError") return ["browser_access_failed", "The browser rejected access to a capability or storage."];
  if (/^Script error\.?$/.test(message)) return ["opaque_script_error", "The browser withheld script error details."];
  if (type === "SyntaxError") return ["syntax_error", "JavaScript or JSON could not be parsed."];
  if (type === "ReferenceError") return ["reference_error", "JavaScript referenced a value that was unavailable."];
  if (type === "TypeError") return ["type_error", "JavaScript received a value of an unexpected type."];
  if (source === "unhandled_rejection") return ["unhandled_rejection", "A browser promise was rejected without a handler."];
  return ["browser_error", "An unexpected error interrupted the web application."];
}

/** A local-only Error wrapper: PostHog parses the original stack, never the original message. */
export function browserDiagnostic(error: unknown, source: ErrorSource, pathname: string, location?: ErrorLocation) {
  const digest = errorDigest(error);
  const name = safeErrorField(error, "name");
  const type = !digest && name && types.has(name) ? name : "Error";
  const message = digest ? "" : typeof error === "string" ? error : safeErrorField(error, "message") ?? "";
  const [code, summary] = classify(type, message.slice(0, 300), source, digest);
  const stack = digest ? undefined : safeErrorField(error, "stack")?.slice(0, 24_000);
  const fallback = location && !digest ? frame(location) : undefined;
  const localError = new Error(summary);
  localError.name = type;
  // A nonempty heading with no coordinates prevents the SDK from inventing a
  // synthetic stack at the reporting call site when the original had no stack.
  localError.stack = stack || `${type}: ${summary}${fallback
    ? `\n    at ${fallback.filename}:${fallback.lineno}:${fallback.colno}` : ""}`;
  return { type, summary, localError, fallback, stack, location, properties: {
    error_source: source, error_code: code, error_summary: summary, diagnostic_route: diagnosticRoute(pathname),
    release_sha: releaseSha(process.env.NEXT_PUBLIC_GIT_SHA) ?? "unknown",
    ...(digest ? { error_digest: digest } : {}),
  } };
}

/** SDK frames are ordered oldest to newest. Retain coordinates, not arbitrary text. */
export function browserDiagnosticFrames(diagnostic: ReturnType<typeof browserDiagnostic>, input: unknown) {
  const parsed = Array.isArray(input) ? input.slice(-30) : [];
  const frames = (diagnostic.properties.error_digest ? [] : parsed).flatMap(value => {
    if (!value || typeof value.filename !== "string") return [];
    const clean = frame(value);
    const chunk = uuid(value.chunk_id);
    return clean ? [{ ...clean, ...(chunk ? { chunk_id: chunk } : {}) }] : [];
  });
  if (!frames.length && diagnostic.fallback) frames.push(diagnostic.fallback);
  const category = !frames.length && !diagnostic.properties.error_digest
    ? scriptCategory(parsed.at(-1)?.filename) ?? scriptCategory(diagnostic.location?.filename)
    : undefined;
  const noFramesReason = diagnostic.properties.error_digest ? "server_render"
    : diagnostic.properties.error_code === "opaque_script_error" ? "browser_withheld_details"
    : diagnostic.stack || diagnostic.location?.filename ? "no_first_party_coordinates" : "stack_unavailable";
  return { frames, properties: {
    ...(frames.length ? {} : { no_frames_reason: noFramesReason }),
    ...(category ? { script_source: category } : {}),
  } };
}

const sdkFields = ["distinct_id", "$device_id", "$user_id", "$session_id", "$window_id", "$browser", "$browser_version",
  "$os", "$os_version", "$device_type", "$lib", "$lib_version", "$insert_id", "$is_identified", "$process_person_profile"];

/** Keep SDK session and device identifiers while dropping implicit URLs and arbitrary SDK properties. */
export function diagnosticSdkContext(properties: Record<string, unknown>) {
  return Object.fromEntries(sdkFields.flatMap(key => {
    const value = properties[key];
    return typeof value === "boolean" || typeof value === "number" ||
      (typeof value === "string" && /^[\w. ()+-]{1,100}$/.test(value)) ? [[key, value]] : [];
  }));
}
