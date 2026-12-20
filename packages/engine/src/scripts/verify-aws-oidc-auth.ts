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
 * Never prints minted JWTs or access tokens to stdout/stderr.
 */
import {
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

const args = process.argv.slice(2);
const requestedProviders = new Set(
  args
    .filter((arg) => arg.startsWith("--provider="))
    .map((arg) => arg.slice("--provider=".length).trim().toLowerCase()),
);
const includeAll = requestedProviders.size === 0;
const shouldCheck = (name: "openai" | "anthropic" | "gemini") => includeAll || requestedProviders.has(name);

interface CheckResult {
  provider: string;
  check: string;
  ok: boolean;
  status?: number;
  detail: string;
}

const results: CheckResult[] = [];

async function runCheck(provider: string, check: string, fn: () => Promise<{ status?: number; detail: string }>) {
  try {
    const out = await fn();
    results.push({ provider, check, ok: true, ...out });
  } catch (error) {
    results.push({
      provider,
      check,
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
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
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { status: res.status, detail: "GET /v1/models succeeded with WIF Bearer token" };
  });

  await runCheck("openai", "responses", async () => {
    const llm = createLlmClientFromEnv(process.env, { providerProfileId: "openai" });
    if (!llm || llm.apiKeySource !== "aws-oidc-wif") {
      throw new Error("createLlmClientFromEnv did not resolve aws-oidc-wif for OpenAI");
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
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);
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
      throw new Error("createLlmClientFromEnv did not resolve aws-oidc-wif for Anthropic");
    }
    const page = await llm.client.models.list({ limit: 1 });
    return { status: 200, detail: `Listed ${page.data.length} Anthropic model(s) via SDK WIF` };
  });

  await runCheck("anthropic", "messages", async () => {
    const llm = createLlmClientFromEnv(process.env, { providerProfileId: "anthropic" });
    if (!llm || llm.apiKeySource !== "aws-oidc-wif") {
      throw new Error("createLlmClientFromEnv did not resolve aws-oidc-wif for Anthropic");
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
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);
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
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);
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
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);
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
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);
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
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);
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
      const text = await res.text();
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);
    }
    return { status: res.status, detail: "POST /upload/v1beta/files (resumable init) succeeded" };
  });
}

if (shouldCheck("openai")) await verifyOpenAI();
if (shouldCheck("anthropic")) await verifyAnthropic();
if (shouldCheck("gemini")) await verifyGemini();

console.log(JSON.stringify({ ok: results.every((r) => r.ok), results }, null, 2));
if (results.some((r) => !r.ok)) {
  process.exit(1);
}
