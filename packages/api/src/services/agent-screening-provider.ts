import { classifyProviderError } from "@influence/engine";
import { fetchWithOpenAIAuth } from "@influence/engine/aws-oidc-auth";
import { normalizeProviderSafetyId } from "@influence/engine/provider-safety-id";
import { COLLUSION_SCREENING_INSTRUCTIONS, COLLUSION_SCREENING_SCHEMA, SCREENING_INSTRUCTIONS, SCREENING_LUNA_MODEL, SCREENING_MODERATION_MODEL, SCREENING_SCHEMA, screeningText, validateScreeningRecommendation, type PriorModeratorDecision } from "./agent-screening-policy.js";
import { prepareOwnerLearningDurableValue } from "./owner-learning-failure-evidence.js";

const MAX_SCREENING_ERROR_DETAIL_CHARS = 240;
const FREE_TEXT_COOKIE_HEADER_RE = /\b(set-cookie|cookie)["']?\s*([=:])\s*(?:\[REDACTED\]|[^\r\n}]+)/gi;
const FREE_TEXT_AUTH_HEADER_RE = /\b((?:proxy-)?authorization)["']?\s*([=:])\s*(?:(?:Bearer|Basic|Token|Digest|ApiKey|API-Key|Bot|OAuth|JWT|HMAC|AWS4-HMAC-SHA256|Negotiate|HOBA|Mutual|VAPID|DPoP)\s+(?:"[^"]*"|'[^']*'|\[REDACTED\]|[^\s,;}\]]+)|[A-Za-z][A-Za-z0-9._-]{0,23}\s+(?=[A-Za-z0-9._~+/=-]*(?:[0-9._+/=-]|[A-Za-z0-9]{10,}))(?:"[^"]*"|'[^']*'|\[REDACTED\]|[^\s,;}\]]+)|(?:"[^"]*"|'[^']*'|\[REDACTED\]|[^\s,;}\]]+))/gi;
const FREE_TEXT_CREDENTIAL_PAIR_RE = /\b([A-Za-z0-9_-]*(?:x-api-key|x-auth-token|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|subject[_-]?token|client[_-]?secret|secret[_-]?access[_-]?key|private[_-]?key|signing[_-]?key|webhook[_-]?secret|password|passwd|secret|token|signature|credential))["']?\s*([=:])\s*(?:(?:Bearer|Basic|Token)\s+)?("[^"]*"|'[^']*'|\[REDACTED\]|[^\s,;}\]]+)/gi;
const FREE_TEXT_API_KEY_RE = /\b(?:sk|rk|pk|xai)-(?:proj-|ant-|svcacct-|admin-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g;
const FREE_TEXT_AWS_KEY_ID_RE = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g;
const FREE_TEXT_JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const FREE_TEXT_EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;

function formatRedactedPair(key: string, sep: string): string {
  return sep === ":" ? `${key}: [REDACTED]` : `${key}=[REDACTED]`;
}

export function sanitizeScreeningErrorDetail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const parsed = JSON.parse(prepareOwnerLearningDurableValue({ detail: raw }).body) as {
    evidence?: { detail?: unknown };
  };
  let redacted = typeof parsed.evidence?.detail === "string" ? parsed.evidence.detail : "";
  redacted = redacted
    .replace(FREE_TEXT_COOKIE_HEADER_RE, (_match, key: string, sep: string) => formatRedactedPair(key, sep))
    .replace(FREE_TEXT_AUTH_HEADER_RE, (_match, key: string, sep: string) => formatRedactedPair(key, sep))
    .replace(FREE_TEXT_JWT_RE, "[REDACTED]")
    .replace(FREE_TEXT_API_KEY_RE, "[REDACTED]")
    .replace(FREE_TEXT_AWS_KEY_ID_RE, "[REDACTED]")
    .replace(FREE_TEXT_EMAIL_RE, "[REDACTED]")
    .replace(FREE_TEXT_CREDENTIAL_PAIR_RE, (_match, key: string, sep: string) => formatRedactedPair(key, sep));
  const collapsed = redacted.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return collapsed.length > MAX_SCREENING_ERROR_DETAIL_CHARS
    ? `${collapsed.slice(0, MAX_SCREENING_ERROR_DETAIL_CHARS - 1)}…`
    : collapsed;
}

export type ScreeningStage = "moderation" | "luna" | "luna_collusion";
export interface ScreeningImage { hash: string; dataUrl: string }
export interface ScreeningResponse { status: number; body: string }
export interface ScreeningProvider {
  invoke(stage: ScreeningStage, request: Record<string, unknown>, signal: AbortSignal): Promise<ScreeningResponse>;
}
/** No SDK/transport retries: every dispatch belongs to a durable attempt. */
export function createAgentScreeningProvider(apiKey?: string): ScreeningProvider {
  return { async invoke(stage, request, signal) {
    const response = await fetchWithOpenAIAuth(
      `https://api.openai.com/v1/${stage === "moderation" ? "moderations" : "responses"}`,
      {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request), signal,
      },
      ...(apiKey?.trim() ? [{ apiKey: apiKey.trim() }] : []),
    );
    return { status: response.status, body: await response.text() };
  } };
}
export class ScreeningFailure extends Error {
  constructor(
    readonly code: string,
    readonly retryable = false,
    readonly detail?: string,
  ) {
    super(code);
  }
}
export function buildScreeningRequest(
  stage: ScreeningStage,
  snapshot: Record<string, unknown>,
  image: ScreeningImage | null,
  safety?: unknown,
  safetyIdentifier?: string,
  priorModeratorDecisions: readonly PriorModeratorDecision[] = [],
): Record<string, unknown> {
  const text = JSON.stringify(screeningText(snapshot));
  const safetyId = normalizeProviderSafetyId(safetyIdentifier);
  if (stage === "moderation") return {
    model: SCREENING_MODERATION_MODEL,
    ...(safetyId && { safety_identifier: safetyId }),
    input: [{ type: "text", text }, ...(image ? [{ type: "image_url", image_url: { url: image.dataUrl } }] : [])],
  };
  const payload: Record<string, unknown> = {
    profile: screeningText(snapshot),
    safetySignals: safety,
    ...(priorModeratorDecisions.length > 0 ? { priorModeratorDecisions } : {}),
  };
  return {
    model: SCREENING_LUNA_MODEL, store: false, reasoning: { effort: "low" }, max_output_tokens: 6000,
    ...(safetyId && { safety_identifier: safetyId }),
    instructions: stage === "luna_collusion" ? COLLUSION_SCREENING_INSTRUCTIONS : SCREENING_INSTRUCTIONS,
    input: [{ role: "user", content: [
      { type: "input_text", text: JSON.stringify(payload) },
      ...(image && stage !== "luna_collusion" ? [
        { type: "input_text", text: `Retained image SHA-256: ${image.hash}` },
        { type: "input_image", image_url: image.dataUrl, detail: "auto" },
      ] : []),
    ] }],
    text: { format: { type: "json_schema", name: "house_agent_screening", strict: true, schema: stage === "luna_collusion" ? COLLUSION_SCREENING_SCHEMA : SCREENING_SCHEMA } },
  };
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ScreeningFailure("malformed_output", true);
  return value as Record<string, unknown>;
}
/** Only structured provider safety signals identify refusal; never infer it from prose or HTTP status alone. */
export function screeningResponseMetadata(response: ScreeningResponse) {
  let body: Record<string, unknown> = {};
  try { const value: unknown = JSON.parse(response.body); if (value && typeof value === "object" && !Array.isArray(value)) body = value as Record<string, unknown>; } catch { /* Non-JSON errors still retain their HTTP status. */ }
  const error = body.error && typeof body.error === "object" ? body.error as Record<string, unknown> : null;
  const rawCode = typeof error?.code === "string" && error.code.trim() ? error.code.trim() : null;
  const rawType = typeof error?.type === "string" && error.type.trim() ? error.type.trim() : null;
  const providerCode = rawCode ?? rawType;
  let refusal: string | null = null;
  if ((response.status >= 400 && response.status < 500 || response.status >= 200 && response.status < 300)
    && rawCode && ["content_policy_violation", "image_content_policy_violation", "content_filter"].includes(rawCode)) refusal = rawCode;
  if (response.status >= 200 && response.status < 300) {
    const details = body.incomplete_details as { reason?: unknown } | null;
    if (details?.reason === "content_filter") refusal = "content_filter";
    if (Array.isArray(body.output) && body.output.some(item => item?.type === "message" && Array.isArray(item.content)
      && item.content.some((part: { type?: unknown } | null) => part?.type === "refusal"))) refusal = "refusal";
  }
  const errorDetail = response.status < 200 || response.status >= 300
    ? sanitizeScreeningErrorDetail(error?.message)
    : null;
  return { httpStatus: response.status, providerCode, refusal, errorDetail };
}
export function decodeScreeningResponse(stage: ScreeningStage, response: ScreeningResponse, snapshot: Record<string, unknown>, hashes: string[]) {
  const metadata = screeningResponseMetadata(response);
  if (metadata.refusal) throw new ScreeningFailure("refusal");
  if (response.status < 200 || response.status >= 300) {
    const outcome = classifyProviderError({ status: response.status, message: "Screening provider rejected request" });
    throw new ScreeningFailure(outcome.kind, outcome.retryable, metadata.errorDetail ?? undefined);
  }
  let value: Record<string, unknown>;
  try { value = record(JSON.parse(response.body)); }
  catch { throw new ScreeningFailure("malformed_output", true); }
  if (stage === "moderation") {
    if (typeof value.model !== "string" || !Array.isArray(value.results) || value.results.length !== 1) throw new ScreeningFailure("malformed_output", true);
    for (const result of value.results) {
      const row = record(result);
      if (typeof row.flagged !== "boolean") throw new ScreeningFailure("malformed_output", true);
      const categories = record(row.categories), scores = record(row.category_scores);
      const required = ["hate", "harassment", "sexual", "violence", "self-harm"];
      if (required.some(key => typeof categories[key] !== "boolean" || typeof scores[key] !== "number")
        || Object.values(categories).some(v => typeof v !== "boolean")
        || Object.values(scores).some(v => typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1)) throw new ScreeningFailure("malformed_output", true);
    }
    return value;
  }
  if (value.status !== "completed" || !Array.isArray(value.output)) throw new ScreeningFailure("incomplete_output", true);
  const messages = value.output.map(record).filter(item => item.type === "message");
  const content = messages.flatMap(item => Array.isArray(item.content) ? item.content.map(record) : []);
  if (content.some(item => item.type === "refusal")) throw new ScreeningFailure("refusal");
  const texts = content.filter(item => item.type === "output_text");
  if (texts.length !== 1 || typeof texts[0]!.text !== "string") throw new ScreeningFailure("malformed_output", true);
  try {
    const result = validateScreeningRecommendation(JSON.parse(texts[0]!.text), snapshot, stage === "luna_collusion" ? [] : hashes);
    if (stage === "luna_collusion" && result.findings.some(finding => finding.category !== "outside_game_collusion" || finding.source !== "text")) throw new Error("invalid_collusion_finding");
    return result;
  }
  catch { throw new ScreeningFailure("malformed_output", true); }
}
