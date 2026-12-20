#!/usr/bin/env bun
/**
 * Opt-in live verification script for AWS OIDC Workload Identity Federation
 * across OpenAI, Anthropic, and Google Gemini (`generativelanguage.googleapis.com`).
 *
 * Usage (inside an AWS ECS task / Lambda, or locally with AWS_PROFILE set —
 * e.g. from Doppler dev after `aws sso login --profile <profile>`):
 *   bun run packages/engine/src/scripts/verify-aws-oidc-auth.ts
 *   bun run packages/engine/src/scripts/verify-aws-oidc-auth.ts --provider=gemini
 *   bun run packages/engine/src/scripts/verify-aws-oidc-auth.ts --provider=openai --provider=anthropic
 *
 * Never prints minted JWTs, access tokens, or raw provider error bodies to stdout/stderr.
 */
import {
  AwsOidcAuthError,
  createGeminiOidcFetch,
  createOpenAIOidcFetch,
  fetchWithOpenAIAuth,
  mintAnthropicOidcToken,
  mintGeminiOidcToken,
  mintOpenAIOidcToken,
  resolveAnthropicOidcConfig,
  resolveGeminiOidcConfig,
  resolveOpenAIOidcConfig,
} from "../aws-oidc-auth";
import { createLlmClientFromEnv } from "../llm-client";

export type VerifyProviderName = "openai" | "anthropic" | "gemini";
const VALID_PROVIDERS: ReadonlySet<VerifyProviderName> = new Set(["openai", "anthropic", "gemini"]);
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export function parseVerifyArgs(argv: readonly string[]): {
  providers: VerifyProviderName[];
} {
  const selected = new Set<VerifyProviderName>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    let rawValue: string | undefined;
    if (arg.startsWith("--provider=")) {
      rawValue = arg.slice("--provider=".length);
    } else if (arg === "--provider") {
      rawValue = argv[i + 1];
      if (rawValue === undefined || rawValue.startsWith("-")) {
        throw new Error("Missing value after --provider (expected: openai, anthropic, or gemini)");
      }
      i += 1;
    } else {
      throw new Error(`Unsupported argument "${arg}". Use --provider=openai|anthropic|gemini`);
    }

    const normalized = rawValue.trim().toLowerCase() as VerifyProviderName;
    if (!VALID_PROVIDERS.has(normalized)) {
      throw new Error(`Unknown provider "${rawValue}". Expected one of: openai, anthropic, gemini`);
    }
    selected.add(normalized);
  }

  return {
    providers: selected.size > 0
      ? (["openai", "anthropic", "gemini"] as VerifyProviderName[]).filter((p) => selected.has(p))
      : ["openai", "anthropic", "gemini"],
  };
}

export function extractSafeProviderErrorCode(bodyText: string): string | null {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const topCode = typeof parsed.error === "string" ? parsed.error.trim() : "";
    if (topCode && SAFE_ERROR_CODE_RE.test(topCode)) return topCode;
    const nestedErr = parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
      ? parsed.error as Record<string, unknown>
      : null;
    for (const candidate of [nestedErr?.code, nestedErr?.status, nestedErr?.type]) {
      const value = typeof candidate === "string"
        ? candidate.trim()
        : typeof candidate === "number"
          ? String(candidate)
          : "";
      if (value && SAFE_ERROR_CODE_RE.test(value)) return value;
    }
  } catch {
    // Non-JSON body; never reflect raw provider text.
  }
  return null;
}

class SanitizedVerifyProbeError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "SanitizedVerifyProbeError";
    if (status !== undefined) this.status = status;
  }
}

function buildSanitizedHttpError(status: number, bodyText: string): SanitizedVerifyProbeError {
  const code = extractSafeProviderErrorCode(bodyText);
  return new SanitizedVerifyProbeError(code ? `HTTP ${status} (${code})` : `HTTP ${status}`, status);
}

export function sanitizeVerifyError(error: unknown): { status?: number; detail: string } {
  if (error instanceof SanitizedVerifyProbeError) {
    return { ...(error.status !== undefined ? { status: error.status } : {}), detail: error.message };
  }
  if (error instanceof AwsOidcAuthError) {
    return { ...(error.status !== undefined ? { status: error.status } : {}), detail: error.message };
  }
  const errObj = (error && typeof error === "object" ? error : {}) as {
    status?: unknown;
    code?: unknown;
    type?: unknown;
    name?: unknown;
  };
  const status = typeof errObj.status === "number" && Number.isFinite(errObj.status) ? errObj.status : undefined;
  const rawCode = typeof errObj.code === "string"
    ? errObj.code.trim()
    : typeof errObj.type === "string"
      ? errObj.type.trim()
      : "";
  const safeCode = rawCode && SAFE_ERROR_CODE_RE.test(rawCode) ? rawCode : "";
  const safeName = typeof errObj.name === "string" && SAFE_ERROR_CODE_RE.test(errObj.name)
    ? errObj.name
    : "Error";
  const detail = [
    status !== undefined ? `HTTP ${status}` : null,
    safeCode || safeName,
  ].filter(Boolean).join(" ");
  return {
    ...(status !== undefined ? { status } : {}),
    detail: detail || "Probe failed",
  };
}

interface CheckResult {
  provider: string;
  check: string;
  ok: boolean;
  status?: number;
  detail: string;
}

async function runVerification(providers: readonly VerifyProviderName[]): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const shouldCheck = (name: VerifyProviderName) => providers.includes(name);

  async function runCheck(
    provider: VerifyProviderName,
    check: string,
    fn: () => Promise<{ status?: number; detail: string }>,
  ) {
    try {
      const out = await fn();
      results.push({ provider, check, ok: true, ...out });
    } catch (error) {
      const sanitized = sanitizeVerifyError(error);
      results.push({
        provider,
        check,
        ok: false,
        ...sanitized,
      });
    }
  }

  async function verifyOpenAI() {
    const config = resolveOpenAIOidcConfig(process.env);
    if (!config) {
      results.push({
        provider: "openai",
        check: "config",
        ok: false,
        detail: "Skipped: set OPENAI_IDENTITY_PROVIDER_ID and OPENAI_SERVICE_ACCOUNT_ID",
      });
      return;
    }

    await runCheck("openai", "token-exchange", async () => {
      const minted = await mintOpenAIOidcToken(config);
      return { detail: `Minted OpenAI Bearer token (expires in ${Math.round((minted.expiresAtMs - Date.now()) / 1000)}s)` };
    });

    await runCheck("openai", "models.list", async () => {
      const authFetch = createOpenAIOidcFetch(config);
      const res = await authFetch("https://api.openai.com/v1/models?limit=1", { method: "GET" });
      if (!res.ok) throw buildSanitizedHttpError(res.status, await res.text());
      return { status: res.status, detail: "GET /v1/models succeeded with WIF Bearer token" };
    });

    await runCheck("openai", "responses", async () => {
      const llm = createLlmClientFromEnv(process.env, { providerProfileId: "openai" });
      if (!llm || llm.apiKeySource !== "aws-oidc-wif") {
        throw new SanitizedVerifyProbeError("createLlmClientFromEnv did not resolve aws-oidc-wif for OpenAI");
      }
      const resp = await llm.client.responses.create({
        model: "gpt-5.4-nano",
        input: "Reply with the single word OK.",
        max_output_tokens: 16,
      });
      return { status: 200, detail: `POST /v1/responses (${resp.model}) succeeded via SDK WIF` };
    });

    await runCheck("openai", "moderations", async () => {
      const res = await fetchWithOpenAIAuth("https://api.openai.com/v1/moderations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "omni-moderation-latest", input: "House OIDC auth check" }),
      });
      if (!res.ok) throw buildSanitizedHttpError(res.status, await res.text());
      return { status: res.status, detail: "POST /v1/moderations succeeded with WIF Bearer token" };
    });
  }

  async function verifyAnthropic() {
    const config = resolveAnthropicOidcConfig(process.env);
    if (!config) {
      results.push({
        provider: "anthropic",
        check: "config",
        ok: false,
        detail: "Skipped: set ANTHROPIC_FEDERATION_RULE_ID and ANTHROPIC_ORGANIZATION_ID",
      });
      return;
    }

    await runCheck("anthropic", "token-exchange", async () => {
      const minted = await mintAnthropicOidcToken(config);
      return { detail: `Minted Anthropic Bearer token (expires in ${Math.round((minted.expiresAtMs - Date.now()) / 1000)}s)` };
    });

    await runCheck("anthropic", "models.list", async () => {
      const llm = createLlmClientFromEnv(process.env, { providerProfileId: "anthropic" });
      if (!llm || llm.apiKeySource !== "aws-oidc-wif") {
        throw new SanitizedVerifyProbeError("createLlmClientFromEnv did not resolve aws-oidc-wif for Anthropic");
      }
      const page = await llm.client.models.list({ limit: 1 });
      return { status: 200, detail: `Listed ${page.data.length} Anthropic model(s) via SDK WIF` };
    });

    await runCheck("anthropic", "messages", async () => {
      const llm = createLlmClientFromEnv(process.env, { providerProfileId: "anthropic" });
      if (!llm || llm.apiKeySource !== "aws-oidc-wif") {
        throw new SanitizedVerifyProbeError("createLlmClientFromEnv did not resolve aws-oidc-wif for Anthropic");
      }
      const msg = await llm.client.messages.create({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 16,
        messages: [{ role: "user", content: "Reply with the single word OK." }],
      });
      return { status: 200, detail: `POST /v1/messages (${msg.model}) succeeded via SDK WIF` };
    });
  }

  async function verifyGemini() {
    const config = resolveGeminiOidcConfig(process.env);
    if (!config) {
      results.push({
        provider: "gemini",
        check: "config",
        ok: false,
        detail: "Skipped: set GEMINI_WIF_AUDIENCE and GEMINI_WIF_PROJECT_ID (plus optional GEMINI_WIF_SERVICE_ACCOUNT_EMAIL)",
      });
      return;
    }

    await runCheck("gemini", "token-exchange", async () => {
      const minted = await mintGeminiOidcToken(config);
      return { detail: `Minted GCP OAuth token (expires in ${Math.round((minted.expiresAtMs - Date.now()) / 1000)}s)` };
    });

    const authFetch = createGeminiOidcFetch(config);

    await runCheck("gemini", "models.list", async () => {
      const res = await authFetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
        method: "GET",
      });
      if (!res.ok) throw buildSanitizedHttpError(res.status, await res.text());
      return { status: res.status, detail: "GET /v1beta/models accepted OAuth Bearer + x-goog-user-project" };
    });

    await runCheck("gemini", "interactions.text", async () => {
      const res = await authFetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-3.5-flash-lite",
          input: "Reply with the single word OK.",
          store: false,
        }),
      });
      if (!res.ok) throw buildSanitizedHttpError(res.status, await res.text());
      return { status: res.status, detail: "POST /v1beta/interactions (text) succeeded" };
    });

    await runCheck("gemini", "embeddings", async () => {
      const res = await authFetch(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            content: { parts: [{ text: "House OIDC auth check" }] },
            outputDimensionality: 256,
          }),
        },
      );
      if (!res.ok) throw buildSanitizedHttpError(res.status, await res.text());
      return { status: res.status, detail: "POST :embedContent succeeded" };
    });

    await runCheck("gemini", "interactions.tts", async () => {
      const res = await authFetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Api-Revision": "2026-05-20",
        },
        body: JSON.stringify({
          model: "gemini-3.8-flash-tts",
          input: [{ type: "user_input", content: [{ type: "text", text: "Check." }] }],
          response_format: { type: "audio", mime_type: "audio/wav", sample_rate: 24000 },
          generation_config: { speech_config: [{ voice: "Puck" }] },
        }),
      });
      if (!res.ok) throw buildSanitizedHttpError(res.status, await res.text());
      return { status: res.status, detail: "POST /v1beta/interactions (TTS) succeeded" };
    });

    await runCheck("gemini", "interactions.image", async () => {
      const res = await authFetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Api-Revision": "2026-05-20",
        },
        body: JSON.stringify({
          model: "gemini-nano-banana-3",
          input: [{ type: "user_input", content: [{ type: "text", text: "Minimal white square icon on solid black background." }] }],
          store: false,
          stream: false,
          background: false,
          response_format: { type: "image", mime_type: "image/png" },
        }),
      });
      if (!res.ok) throw buildSanitizedHttpError(res.status, await res.text());
      return { status: res.status, detail: "POST /v1beta/interactions (Nano Banana 3) succeeded" };
    });

    await runCheck("gemini", "batch.upload-init", async () => {
      const sample = JSON.stringify({ key: "ping", request: { contents: [{ parts: [{ text: "ok" }] }] } });
      const bytes = Buffer.from(sample, "utf8");
      const res = await authFetch("https://generativelanguage.googleapis.com/upload/v1beta/files", {
        method: "POST",
        headers: {
          "X-Goog-Upload-Protocol": "resumable",
          "X-Goog-Upload-Command": "start",
          "X-Goog-Upload-Header-Content-Length": String(bytes.byteLength),
          "X-Goog-Upload-Header-Content-Type": "application/jsonl",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ file: { display_name: "oidc-probe.jsonl" } }),
      });
      const uploadUrl = res.headers.get("x-goog-upload-url");
      if (!res.ok || !uploadUrl) {
        throw buildSanitizedHttpError(res.status, await res.text());
      }
      return { status: res.status, detail: "POST /upload/v1beta/files (resumable init) succeeded" };
    });
  }

  if (shouldCheck("openai")) await verifyOpenAI();
  if (shouldCheck("anthropic")) await verifyAnthropic();
  if (shouldCheck("gemini")) await verifyGemini();
  return results;
}

if (import.meta.main) {
  let parsed: { providers: VerifyProviderName[] };
  try {
    parsed = parseVerifyArgs(process.argv.slice(2));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : "Invalid arguments" }));
    process.exit(2);
  }

  const results = await runVerification(parsed.providers);
  const ok = results.length > 0 && results.every((r) => r.ok);
  console.log(JSON.stringify({ ok, results }, null, 2));
  if (!ok) {
    process.exit(1);
  }
}
