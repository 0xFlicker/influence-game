import { expectedUserIdForToken } from "./session";

const inferencePaths = new Set([
  "/api/agent-profiles/anonymous",
  "/api/agent-profiles/generate",
  "/api/agent-profiles/creation-assistant",
  "/api/agent-profiles/creation-turn",
  "/api/agent-profiles/edit-assistant",
  "/api/agent-profiles/avatar/generate-draft",
]);

const releasedCodes = new Set([
  "generation_exhausted",
  "generation_paused",
  "generation_throttled",
  "generation_busy",
  "generation_failed",
  "invalid_request_id",
  "generation_unavailable",
  "anonymous_pool_busy",
]);

interface InferenceRequest {
  id: string;
  key: string;
}

/** A replacement Turnstile proof must replay the original anonymous generation after response loss. */
function identityBody(path: string, body?: BodyInit | null): string {
  const raw = String(body ?? "");
  if (path !== "/api/agent-profiles/anonymous" || !raw) return raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return raw;
  const { message, creationTraitIds } = parsed as Record<string, unknown>;
  return JSON.stringify({ message, creationTraitIds });
}

/** Allocate only for POSTs. Keep the stable request ID on transport errors or failed decoding. */
export function inferenceRequest(
  path: string,
  method: string,
  token: string | null,
  body?: BodyInit | null,
): Promise<InferenceRequest> | undefined {
  if (method !== "POST" || !inferencePaths.has(path)) return;
  // Server-side deduplication is per account. A JWT rotation must not change a pending request ID.
  const userId = expectedUserIdForToken(token);
  const scope = userId ? `account:${userId}` : token ? `bearer:${token}` : null;
  const input = new TextEncoder().encode(`${scope}:${path}:${identityBody(path, body)}`);
  return crypto.subtle.digest("SHA-256", input).then(digest => {
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    const key = `inference:${hash}`;
    const id = window.sessionStorage.getItem(key) ?? crypto.randomUUID();
    window.sessionStorage.setItem(key, id);
    return { key, id };
  });
}

/** An earlier overlapping call can finish after a new request has claimed the same input. */
export function releaseInferenceRequest({ key, id }: InferenceRequest): void {
  if (window.sessionStorage.getItem(key) === id) window.sessionStorage.removeItem(key);
}

export function handleGenerationFailure(code: string, request?: InferenceRequest): void {
  if (typeof window === "undefined") return;
  if (request && releasedCodes.has(code)) releaseInferenceRequest(request);
  if (code === "generation_exhausted" || code === "generation_paused") {
    window.dispatchEvent(new CustomEvent("generation:contact", { detail: code }));
  }
}
