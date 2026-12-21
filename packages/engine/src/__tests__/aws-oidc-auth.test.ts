import { afterEach, describe, expect, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import {
  AwsOidcAuthError,
  DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
  DEFAULT_GEMINI_OIDC_AUDIENCE,
  DEFAULT_OPENAI_API_BASE_URL,
  DEFAULT_OPENAI_OIDC_AUDIENCE,
  GEMINI_WIF_SENTINEL_API_KEY,
  OPENAI_WIF_SENTINEL_API_KEY,
  checkLocalAwsOidcProfileOnStartup,
  createAnthropicOidcAccessTokenProvider,
  createAnthropicOidcFetch,
  createGeminiOidcFetch,
  createOpenAIOidcFetch,
  fetchAwsWebIdentityToken,
  fetchWithGeminiAuth,
  fetchWithOpenAIAuth,
  getAnthropicAuthSource,
  getGeminiAuthSource,
  getOpenAIAuthSource,
  isAnthropicAuthConfigured,
  isGeminiAuthConfigured,
  isOpenAIAuthConfigured,
  mintAnthropicOidcToken,
  mintGeminiOidcToken,
  mintOpenAIOidcToken,
  resetAwsOidcTokenCacheForTests,
  resolveAnthropicOidcConfig,
  resolveDefaultAwsRuntimeCredentials,
  resolveGeminiOidcConfig,
  resolveOpenAIOidcConfig,
} from "../aws-oidc-auth";
import { createLlmClientFromEnv, createLlmProviderRuntimesFromEnv } from "../llm-client";
import { MODEL_CATALOG, resolveProviderManifest } from "../model-catalog";
import { executeModelInvocation } from "../provider-adapters";
import { GeminiMemoryEmbedder } from "../seat-memory-index";
import {
  classifyPreDispatchAuthError,
  ProviderDeferredError,
  ProviderExecutionCoordinator,
  type ProviderAttemptRecord,
} from "../provider-execution";
import { Phase } from "../types";
import {
  extractSafeProviderErrorCode,
  parseVerifyArgs,
  sanitizeVerifyError,
} from "../scripts/verify-aws-oidc-auth";

const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhcm46YXdzOmlhbTo6OTc4MzU1NjA3NjU4OnJvbGUvdGVzdCJ9.c2ln";

const FAKE_AWS_ENV: NodeJS.ProcessEnv = {
  AWS_REGION: "us-west-1",
  AWS_ACCESS_KEY_ID: "ASIATESTACCESSKEY",
  AWS_SECRET_ACCESS_KEY: "test-secret-access-key-never-leak",
  AWS_SESSION_TOKEN: "test-session-token-never-leak",
};

function stsSuccessXml(token = FAKE_JWT, expiration = "2027-01-01T00:05:00.000Z"): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<GetWebIdentityTokenResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <GetWebIdentityTokenResult>
    <WebIdentityToken>${token}</WebIdentityToken>
    <Expiration>${expiration}</Expiration>
  </GetWebIdentityTokenResult>
</GetWebIdentityTokenResponse>`;
}

afterEach(() => {
  resetAwsOidcTokenCacheForTests();
});

describe("aws-oidc-auth", () => {
  test("mints signed regional STS GetWebIdentityToken with SigV4 headers and never leaks secrets on failure", async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      calls.push({ url, method: init?.method ?? "GET", headers, body: String(init?.body ?? "") });
      return new Response(stsSuccessXml(), { status: 200 });
    }) as typeof fetch;

    const result = await fetchAwsWebIdentityToken({
      audience: DEFAULT_OPENAI_OIDC_AUDIENCE,
      region: "us-west-1",
      signingAlgorithm: "RS256",
      durationSeconds: 300,
      env: FAKE_AWS_ENV,
      fetchFn: mockFetch,
      nowMs: () => Date.parse("2027-01-01T00:00:00.000Z"),
    });

    expect(result.webIdentityToken).toBe(FAKE_JWT);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://sts.us-west-1.amazonaws.com/");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.headers.authorization).toContain(
      "AWS4-HMAC-SHA256 Credential=ASIATESTACCESSKEY/20270101/us-west-1/sts/aws4_request",
    );
    expect(calls[0]!.headers["x-amz-security-token"]).toBe("test-session-token-never-leak");

    const params = new URLSearchParams(calls[0]!.body);
    expect(params.get("Action")).toBe("GetWebIdentityToken");
    expect(params.get("Version")).toBe("2011-06-15");
    expect(params.get("Audience.member.1")).toBe("https://api.openai.com/v1");
    expect(params.get("DurationSeconds")).toBe("300");
    expect(params.get("SigningAlgorithm")).toBe("RS256");

    // Error path must include safe STS code/message without leaking credentials
    const failingFetch = (async () =>
      new Response(
        `<ErrorResponse><Error><Code>AccessDenied</Code><Message>Not authorized to call sts:GetWebIdentityToken</Message></Error></ErrorResponse>`,
        { status: 403 },
      )) as unknown as typeof fetch;

    let caughtError: unknown;
    try {
      await fetchAwsWebIdentityToken({
        audience: DEFAULT_OPENAI_OIDC_AUDIENCE,
        region: "us-west-1",
        signingAlgorithm: "RS256",
        durationSeconds: 300,
        env: FAKE_AWS_ENV,
        fetchFn: failingFetch,
      });
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(Error);
    const errMsg = (caughtError as Error).message;
    expect(errMsg).toContain("AccessDenied");
    expect(errMsg).not.toContain("test-secret-access-key");
    expect(errMsg).not.toContain("test-session-token");
  });

  test("resolves ECS container task credentials and caches until refresh window", async () => {
    let now = Date.parse("2027-01-01T00:00:00.000Z");
    let fetchCount = 0;
    const mockFetch = (async (input: string | URL | Request) => {
      fetchCount += 1;
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe("http://169.254.170.2/v2/credentials/task-uuid");
      return new Response(
        JSON.stringify({
          AccessKeyId: `ASIAECS${fetchCount}`,
          SecretAccessKey: `ecs-secret-${fetchCount}`,
          Token: `ecs-token-${fetchCount}`,
          Expiration: new Date(now + 300_000).toISOString(),
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const ecsEnv: NodeJS.ProcessEnv = {
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task-uuid",
    };

    const first = await resolveDefaultAwsRuntimeCredentials("us-west-1", ecsEnv, mockFetch, () => now);
    const second = await resolveDefaultAwsRuntimeCredentials("us-west-1", ecsEnv, mockFetch, () => now);
    expect(first.accessKeyId).toBe("ASIAECS1");
    expect(second.accessKeyId).toBe("ASIAECS1");
    expect(fetchCount).toBe(1);

    // Advance into refresh margin (< 60s before expiry)
    now += 250_000;
    const third = await resolveDefaultAwsRuntimeCredentials("us-west-1", ecsEnv, mockFetch, () => now);
    expect(third.accessKeyId).toBe("ASIAECS2");
    expect(fetchCount).toBe(2);
  });

  test("OpenAI WIF exchanges AWS OIDC JWT, deduplicates concurrent mints, caches, and retries once on 401", async () => {
    let now = Date.parse("2027-01-01T00:00:00.000Z");
    let stsCalls = 0;
    let tokenCalls = 0;

    const exchangeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://sts.us-west-1.amazonaws.com/") {
        stsCalls += 1;
        return new Response(stsSuccessXml(), { status: 200 });
      }
      if (url === "https://auth.openai.com/oauth/token") {
        tokenCalls += 1;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body).toEqual({
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
          subject_token: FAKE_JWT,
          identity_provider_id: "idp_staging_123",
          service_account_id: "sa_staging_456",
        });
        return new Response(
          JSON.stringify({
            access_token: `openai-access-token-${tokenCalls}`,
            token_type: "Bearer",
            expires_in: 1800,
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const env: NodeJS.ProcessEnv = {
      ...FAKE_AWS_ENV,
      OPENAI_IDENTITY_PROVIDER_ID: "idp_staging_123",
      OPENAI_SERVICE_ACCOUNT_ID: "sa_staging_456",
    };
    const config = resolveOpenAIOidcConfig(env)!;
    expect(config.audience).toBe(DEFAULT_OPENAI_OIDC_AUDIENCE);

    // Concurrent calls share a single in-flight STS + OAuth exchange
    const [t1, t2] = await Promise.all([
      mintOpenAIOidcToken(config, { env, fetchFn: exchangeFetch, nowMs: () => now }),
      mintOpenAIOidcToken(config, { env, fetchFn: exchangeFetch, nowMs: () => now }),
    ]);
    expect(t1.token).toBe("openai-access-token-1");
    expect(t2.token).toBe("openai-access-token-1");
    expect(stsCalls).toBe(1);
    expect(tokenCalls).toBe(1);

    // 401 on API call invalidates token and retries once with a fresh token
    const seenAuthHeaders: string[] = [];
    const apiFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      seenAuthHeaders.push(headers.get("authorization") ?? "");
      if (seenAuthHeaders.length === 1) {
        return new Response(JSON.stringify({ error: { message: "Token expired" } }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const authedFetch = createOpenAIOidcFetch(config, apiFetch, {
      env,
      fetchFn: exchangeFetch,
      nowMs: () => now,
    });
    const res = await authedFetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { Authorization: `Bearer ${OPENAI_WIF_SENTINEL_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6-luna", input: "hi" }),
    });
    expect(res.status).toBe(200);
    expect(seenAuthHeaders).toEqual([
      "Bearer openai-access-token-1",
      "Bearer openai-access-token-2",
    ]);
    expect(tokenCalls).toBe(2);

    // Proactive refresh triggers when inside 90s margin
    now += 1720 * 1_000;
    const t3 = await mintOpenAIOidcToken(config, { env, fetchFn: exchangeFetch, nowMs: () => now });
    expect(t3.token).toBe("openai-access-token-3");
    expect(tokenCalls).toBe(3);
  });

  test("Anthropic WIF exchanges JWT with beta headers and integrates cleanly with Anthropic SDK credentials", async () => {
    const now = Date.parse("2027-01-01T00:00:00.000Z");
    const exchangeRequests: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];

    const exchangeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://sts.us-west-1.amazonaws.com/") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        expect(params.get("Audience.member.1")).toBe(DEFAULT_ANTHROPIC_OIDC_AUDIENCE);
        return new Response(stsSuccessXml(), { status: 200 });
      }
      if (url === "https://api.anthropic.com/v1/oauth/token") {
        exchangeRequests.push({
          url,
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(
          JSON.stringify({
            access_token: "sk-ant-oat01-federated-token",
            token_type: "Bearer",
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const env: NodeJS.ProcessEnv = {
      ...FAKE_AWS_ENV,
      ANTHROPIC_FEDERATION_RULE_ID: "fdrl_staging_01",
      ANTHROPIC_ORGANIZATION_ID: "00000000-0000-0000-0000-000000000001",
      ANTHROPIC_SERVICE_ACCOUNT_ID: "svac_staging_01",
      ANTHROPIC_WORKSPACE_ID: "wrkspc_staging_01",
    };
    const config = resolveAnthropicOidcConfig(env)!;
    const token = await mintAnthropicOidcToken(config, { env, fetchFn: exchangeFetch, nowMs: () => now });
    expect(token.token).toBe("sk-ant-oat01-federated-token");
    expect(exchangeRequests).toHaveLength(1);
    expect(exchangeRequests[0]!.headers["anthropic-beta"]).toBe("oauth-2025-04-20,oidc-federation-2026-04-01");
    expect(exchangeRequests[0]!.body).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: FAKE_JWT,
      federation_rule_id: "fdrl_staging_01",
      organization_id: "00000000-0000-0000-0000-000000000001",
      service_account_id: "svac_staging_01",
      workspace_id: "wrkspc_staging_01",
    });

    // Verify official Anthropic SDK sends Bearer token + oauth-2025-04-20 beta header and NO x-api-key
    let capturedHeaders: Headers | null = null;
    const sdkFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      capturedHeaders = new Headers(init?.headers);
      return new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-haiku-5-5",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const credentials = createAnthropicOidcAccessTokenProvider(config, {
      env,
      fetchFn: exchangeFetch,
      nowMs: () => now,
    });
    const client = new Anthropic({
      apiKey: null,
      credentials,
      baseURL: config.baseUrl,
      defaultHeaders: { "anthropic-version": "2026-10-21" },
      fetch: sdkFetch,
      maxRetries: 0,
      logLevel: "off",
    });
    await client.messages.create({
      model: "claude-haiku-5-5",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(capturedHeaders).not.toBeNull();
    expect(capturedHeaders!.get("authorization")).toBe("Bearer sk-ant-oat01-federated-token");
    expect(capturedHeaders!.get("anthropic-beta")).toContain("oauth-2025-04-20");
    expect(capturedHeaders!.get("x-api-key")).toBeNull();
    expect(capturedHeaders!.get("anthropic-workspace-id")).toBeNull();
  });

  test("Gemini WIF exchanges AWS OIDC JWT via GCP STS + SA impersonation, strips sentinel API key, and injects x-goog-user-project", async () => {
    const now = Date.parse("2027-01-01T00:00:00.000Z");
    let stsExchangeCount = 0;
    let impersonationCount = 0;

    const exchangeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://sts.us-west-1.amazonaws.com/") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        expect(params.get("Audience.member.1")).toBe(DEFAULT_GEMINI_OIDC_AUDIENCE);
        return new Response(stsSuccessXml(), { status: 200 });
      }
      if (url === "https://sts.googleapis.com/v1/token") {
        stsExchangeCount += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        expect(body).toEqual({
          grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
          audience: "//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/house-aws/providers/aws-oidc",
          scope: "https://www.googleapis.com/auth/cloud-platform",
          requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
          subjectToken: FAKE_JWT,
          subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
        });
        return new Response(
          JSON.stringify({ access_token: `gcp-sts-token-${stsExchangeCount}`, expires_in: 3600 }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/")) {
        impersonationCount += 1;
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe(`Bearer gcp-sts-token-${stsExchangeCount}`);
        return new Response(
          JSON.stringify({
            accessToken: `ya29.gcp-sa-token-${impersonationCount}`,
            expireTime: "2027-01-01T01:00:00Z",
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const env: NodeJS.ProcessEnv = {
      ...FAKE_AWS_ENV,
      GEMINI_WIF_AUDIENCE: "//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/house-aws/providers/aws-oidc",
      GEMINI_WIF_PROJECT_ID: "house-gemini-staging",
      GEMINI_WIF_SERVICE_ACCOUNT_EMAIL: "house-staging@house-gemini-staging.iam.gserviceaccount.com",
    };
    const config = resolveGeminiOidcConfig(env)!;
    const minted = await mintGeminiOidcToken(config, { env, fetchFn: exchangeFetch, nowMs: () => now });
    expect(minted.token).toBe("ya29.gcp-sa-token-1");

    const seenRequests: Array<{ url: string; auth: string | null; project: string | null; apiKey: string | null }> = [];
    const apiFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      seenRequests.push({
        url,
        auth: headers.get("authorization"),
        project: headers.get("x-goog-user-project"),
        apiKey: headers.get("x-goog-api-key"),
      });
      if (seenRequests.length === 1) {
        return new Response(JSON.stringify({ error: { code: 401, message: "UNAUTHENTICATED" } }), { status: 401 });
      }
      return new Response(JSON.stringify({ id: "int_1" }), { status: 200 });
    }) as typeof fetch;

    const geminiFetch = createGeminiOidcFetch(config, apiFetch, {
      env,
      fetchFn: exchangeFetch,
      nowMs: () => now,
    });
    const res = await geminiFetch(
      `https://generativelanguage.googleapis.com/v1beta/interactions?key=${GEMINI_WIF_SENTINEL_API_KEY}`,
      {
        method: "POST",
        headers: {
          "x-goog-api-key": GEMINI_WIF_SENTINEL_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "gemini-3.5-flash", input: "hello" }),
      },
    );
    expect(res.status).toBe(200);
    expect(seenRequests).toEqual([
      {
        url: "https://generativelanguage.googleapis.com/v1beta/interactions",
        auth: "Bearer ya29.gcp-sa-token-1",
        project: "house-gemini-staging",
        apiKey: null,
      },
      {
        url: "https://generativelanguage.googleapis.com/v1beta/interactions",
        auth: "Bearer ya29.gcp-sa-token-2",
        project: "house-gemini-staging",
        apiKey: null,
      },
    ]);
  });

  test("precedence: WIF wins over static API keys, static keys remain fallback, and custom baseURL never uses OpenAI WIF", () => {
    const wifAndKeysEnv: NodeJS.ProcessEnv = {
      OPENAI_API_KEY: "sk-static-fallback",
      OPENAI_IDENTITY_PROVIDER_ID: "idp_1",
      OPENAI_SERVICE_ACCOUNT_ID: "sa_1",
      ANTHROPIC_API_KEY: "sk-ant-static-fallback",
      ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1",
      ANTHROPIC_ORGANIZATION_ID: "org-uuid-1",
      GEMINI_API_KEY: "AIza-static-fallback",
      GEMINI_WIF_AUDIENCE: "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/a",
      GEMINI_WIF_PROJECT_ID: "proj-1",
    };

    expect(isOpenAIAuthConfigured(wifAndKeysEnv)).toBe(true);
    expect(isAnthropicAuthConfigured(wifAndKeysEnv)).toBe(true);
    expect(isGeminiAuthConfigured(wifAndKeysEnv)).toBe(true);
    expect(getOpenAIAuthSource(wifAndKeysEnv)).toBe("aws-oidc-wif");
    expect(getAnthropicAuthSource(wifAndKeysEnv)).toBe("aws-oidc-wif");
    expect(getGeminiAuthSource(wifAndKeysEnv)).toBe("aws-oidc-wif");

    expect(createLlmClientFromEnv(wifAndKeysEnv, { providerProfileId: "openai" })?.apiKeySource).toBe("aws-oidc-wif");
    expect(createLlmClientFromEnv(wifAndKeysEnv, { providerProfileId: "anthropic" })?.apiKeySource).toBe("aws-oidc-wif");
    expect(createLlmClientFromEnv(wifAndKeysEnv, { providerProfileId: "google" })?.apiKeySource).toBe("aws-oidc-wif");

    // Keyless AWS runtime (no static API keys at all)
    const keylessEnv: NodeJS.ProcessEnv = {
      OPENAI_IDENTITY_PROVIDER_ID: "idp_1",
      OPENAI_SERVICE_ACCOUNT_ID: "sa_1",
      ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1",
      ANTHROPIC_ORGANIZATION_ID: "org-uuid-1",
      GEMINI_WIF_AUDIENCE: "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/a",
      GEMINI_WIF_PROJECT_ID: "proj-1",
    };
    expect(createLlmClientFromEnv(keylessEnv, { providerProfileId: "openai" })?.apiKeySource).toBe("aws-oidc-wif");
    expect(createLlmClientFromEnv(keylessEnv, { providerProfileId: "anthropic" })?.apiKeySource).toBe("aws-oidc-wif");
    expect(createLlmClientFromEnv(keylessEnv, { providerProfileId: "google" })?.apiKeySource).toBe("aws-oidc-wif");

    // Local LM Studio must NOT use OpenAI WIF
    const lmStudioEnv: NodeJS.ProcessEnv = {
      ...keylessEnv,
      INFLUENCE_LLM_BASE_URL: "http://127.0.0.1:1234/v1",
    };
    const lmClient = createLlmClientFromEnv(lmStudioEnv);
    expect(lmClient?.providerProfileId).toBe("lm-studio");
    expect(lmClient?.apiKeySource).toBe("local-default");

    // Local dev static-key fallback without WIF env vars
    const staticOnlyEnv: NodeJS.ProcessEnv = {
      OPENAI_API_KEY: "sk-local",
      ANTHROPIC_API_KEY: "sk-ant-local",
      GEMINI_API_KEY: "AIza-local",
    };
    expect(createLlmClientFromEnv(staticOnlyEnv, { providerProfileId: "openai" })?.apiKeySource).toBe("OPENAI_API_KEY");
    expect(createLlmClientFromEnv(staticOnlyEnv, { providerProfileId: "anthropic" })?.apiKeySource).toBe("ANTHROPIC_API_KEY");
    expect(createLlmClientFromEnv(staticOnlyEnv, { providerProfileId: "google" })?.apiKeySource).toBe("GEMINI_API_KEY");
  });

  test("rejects insecure non-HTTPS token endpoints and supports fetchWithOpenAIAuth / fetchWithGeminiAuth static fallback", async () => {
    expect(() =>
      resolveOpenAIOidcConfig({
        OPENAI_IDENTITY_PROVIDER_ID: "idp_1",
        OPENAI_SERVICE_ACCOUNT_ID: "sa_1",
        OPENAI_OAUTH_TOKEN_URL: "http://evil.example.com/oauth/token",
      }),
    ).toThrow(/non-HTTPS/i);

    let capturedOpenAIAuth = "";
    await fetchWithOpenAIAuth(
      "https://api.openai.com/v1/moderations",
      { method: "POST", body: "{}" },
      {
        env: { OPENAI_API_KEY: "sk-local-test" },
        baseFetch: (async (_input: string | URL | Request, init?: RequestInit) => {
          capturedOpenAIAuth = new Headers(init?.headers).get("authorization") ?? "";
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    expect(capturedOpenAIAuth).toBe("Bearer sk-local-test");

    let capturedGeminiKey = "";
    await fetchWithGeminiAuth(
      "https://generativelanguage.googleapis.com/v1beta/interactions",
      { method: "POST", body: "{}" },
      {
        env: { GEMINI_API_KEY: "AIza-local-test" },
        baseFetch: (async (_input: string | URL | Request, init?: RequestInit) => {
          capturedGeminiKey = new Headers(init?.headers).get("x-goog-api-key") ?? "";
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    expect(capturedGeminiKey).toBe("AIza-local-test");
  });

  test("resolves local AWS_PROFILE credentials with single-flight caching and crisp SSO login errors without IMDSv2 fallback", async () => {
    let now = Date.parse("2027-01-01T00:00:00.000Z");
    let exportCalls = 0;
    let imdsCalls = 0;
    const mockFetch = (async () => {
      imdsCalls += 1;
      return new Response("unexpected imds", { status: 500 });
    }) as unknown as typeof fetch;

    const exporter = async (profile: string) => {
      exportCalls += 1;
      expect(profile).toBe("falsefloor-agents");
      return JSON.stringify({
        Version: 1,
        AccessKeyId: "ASIAPROFILEKEY",
        SecretAccessKey: "profile-secret",
        SessionToken: "profile-session-token",
        Expiration: "2027-01-01T01:00:00+00:00",
      });
    };

    const profileEnv: NodeJS.ProcessEnv = { AWS_PROFILE: "falsefloor-agents" };

    // Concurrent calls should share one single-flight export
    const [first, second] = await Promise.all([
      resolveDefaultAwsRuntimeCredentials("us-west-1", profileEnv, mockFetch, () => now, {
        exportProfileCredentials: exporter,
      }),
      resolveDefaultAwsRuntimeCredentials("us-west-1", profileEnv, mockFetch, () => now, {
        exportProfileCredentials: exporter,
      }),
    ]);
    expect(first).toEqual({
      accessKeyId: "ASIAPROFILEKEY",
      secretAccessKey: "profile-secret",
      sessionToken: "profile-session-token",
    });
    expect(second).toEqual(first);
    expect(exportCalls).toBe(1);
    expect(imdsCalls).toBe(0);

    // Cached until 60s refresh window
    now = Date.parse("2027-01-01T00:58:00.000Z");
    await resolveDefaultAwsRuntimeCredentials("us-west-1", profileEnv, mockFetch, () => now, {
      exportProfileCredentials: exporter,
    });
    expect(exportCalls).toBe(1);

    // Inside refresh window -> re-exports
    now = Date.parse("2027-01-01T00:59:30.000Z");
    await resolveDefaultAwsRuntimeCredentials("us-west-1", profileEnv, mockFetch, () => now, {
      exportProfileCredentials: exporter,
    });
    expect(exportCalls).toBe(2);

    // Expired SSO session -> crisp login prompt and NO fallthrough to IMDSv2
    resetAwsOidcTokenCacheForTests();
    await expect(
      resolveDefaultAwsRuntimeCredentials("us-west-1", profileEnv, mockFetch, () => now, {
        exportProfileCredentials: async () => {
          throw Object.assign(new Error("Command failed"), {
            stderr: "Error loading SSO Token: Token for falsefloor has expired",
          });
        },
      }),
    ).rejects.toThrow("aws sso login --profile falsefloor-agents");
    expect(imdsCalls).toBe(0);

    // Missing aws CLI -> clear ENOENT guidance
    await expect(
      resolveDefaultAwsRuntimeCredentials("us-west-1", profileEnv, mockFetch, () => now, {
        exportProfileCredentials: async () => {
          throw Object.assign(new Error("spawn aws ENOENT"), { code: "ENOENT" });
        },
      }),
    ).rejects.toThrow(/was not found in PATH/);

    // Invalid profile name (flag injection) -> rejected before invoking exporter
    let calledForBadProfile = false;
    await expect(
      resolveDefaultAwsRuntimeCredentials("us-west-1", { AWS_PROFILE: "--malicious" }, mockFetch, () => now, {
        exportProfileCredentials: async () => {
          calledForBadProfile = true;
          return "{}";
        },
      }),
    ).rejects.toThrow(/Invalid AWS_PROFILE/);
    expect(calledForBadProfile).toBe(false);
  });

  test("refreshes cached AWS_PROFILE credentials once when STS rejects an expired token", async () => {
    const now = Date.parse("2027-01-01T00:00:00.000Z");
    let exportCalls = 0;
    let stsCalls = 0;

    const exporter = async () => {
      exportCalls += 1;
      return JSON.stringify({
        Version: 1,
        AccessKeyId: exportCalls === 1 ? "ASIASTALEKEY" : "ASIAFRESHKEY",
        SecretAccessKey: "profile-secret",
        SessionToken: exportCalls === 1 ? "stale-token" : "fresh-token",
        Expiration: "2027-01-01T02:00:00+00:00",
      });
    };

    const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      stsCalls += 1;
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (auth.includes("ASIASTALEKEY")) {
        return new Response(
          "<ErrorResponse><Error><Code>ExpiredToken</Code><Message>The security token included in the request is expired</Message></Error></ErrorResponse>",
          { status: 400 },
        );
      }
      return new Response(stsSuccessXml(), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await fetchAwsWebIdentityToken({
      audience: DEFAULT_OPENAI_OIDC_AUDIENCE,
      region: "us-west-1",
      signingAlgorithm: "RS256",
      durationSeconds: 300,
      env: { AWS_PROFILE: "falsefloor-agents" },
      fetchFn: mockFetch,
      exportProfileCredentials: exporter,
      nowMs: () => now,
    });

    expect(result.webIdentityToken).toBe(FAKE_JWT);
    expect(exportCalls).toBe(2);
    expect(stsCalls).toBe(2);
  });

  test("checkLocalAwsOidcProfileOnStartup logs clean ready/relogin prompts and stays silent on AWS runtimes", async () => {
    const now = Date.parse("2027-01-01T00:00:00.000Z");
    const infoLogs: string[] = [];
    const warnLogs: string[] = [];
    const logger = {
      info: (msg?: unknown) => infoLogs.push(String(msg)),
      warn: (msg?: unknown) => warnLogs.push(String(msg)),
    };

    // 1. No WIF configured -> no-op
    const noWif = await checkLocalAwsOidcProfileOnStartup({ AWS_PROFILE: "falsefloor-agents" }, { logger });
    expect(noWif.checked).toBe(false);
    expect(infoLogs).toHaveLength(0);
    expect(warnLogs).toHaveLength(0);

    // 2. ECS/Lambda runtime -> no-op even if AWS_PROFILE is set
    const ecsStatus = await checkLocalAwsOidcProfileOnStartup(
      {
        OPENAI_IDENTITY_PROVIDER_ID: "idp_1",
        OPENAI_SERVICE_ACCOUNT_ID: "sa_1",
        AWS_PROFILE: "falsefloor-agents",
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc",
      },
      { logger },
    );
    expect(ecsStatus.checked).toBe(false);
    expect(infoLogs).toHaveLength(0);
    expect(warnLogs).toHaveLength(0);

    // 3. Active local AWS_PROFILE -> logs concise ready message with remaining session time
    const readyStatus = await checkLocalAwsOidcProfileOnStartup(
      {
        OPENAI_IDENTITY_PROVIDER_ID: "idp_1",
        OPENAI_SERVICE_ACCOUNT_ID: "sa_1",
        AWS_PROFILE: "falsefloor-agents",
      },
      {
        logger,
        nowMs: () => now,
        exportProfileCredentials: async () =>
          JSON.stringify({
            Version: 1,
            AccessKeyId: "ASIAPROFILEKEY",
            SecretAccessKey: "profile-secret",
            SessionToken: "profile-session-token",
            Expiration: "2027-01-01T02:30:00+00:00",
          }),
      },
    );
    expect(readyStatus.checked).toBe(true);
    expect(readyStatus.ok).toBe(true);
    expect(infoLogs[0]).toContain('Local AWS_PROFILE="falsefloor-agents" ready for WIF (openai; session expires in 2h 30m)');

    // 4. Expired local AWS_PROFILE -> non-fatal warning with exact login command
    resetAwsOidcTokenCacheForTests();
    const expiredStatus = await checkLocalAwsOidcProfileOnStartup(
      {
        OPENAI_IDENTITY_PROVIDER_ID: "idp_1",
        OPENAI_SERVICE_ACCOUNT_ID: "sa_1",
        AWS_PROFILE: "falsefloor-agents",
      },
      {
        logger,
        nowMs: () => now,
        exportProfileCredentials: async () => {
          throw Object.assign(new Error("expired"), { stderr: "Token has expired" });
        },
      },
    );
    expect(expiredStatus.checked).toBe(true);
    expect(expiredStatus.ok).toBe(false);
    expect(warnLogs[0]).toContain("aws sso login --profile falsefloor-agents");
    expect(warnLogs[0]).toContain("no server restart needed after login");
  });

  test("F-001: pins canonical OpenAI baseURL even when OPENAI_BASE_URL is set and refuses non-canonical destinations", async () => {
    const prevBaseUrl = process.env.OPENAI_BASE_URL;
    process.env.OPENAI_BASE_URL = "http://localhost:1234/v1";
    try {
      const llm = createLlmClientFromEnv(
        {
          ...FAKE_AWS_ENV,
          OPENAI_BASE_URL: "http://localhost:1234/v1",
          OPENAI_IDENTITY_PROVIDER_ID: "idp_test",
          OPENAI_SERVICE_ACCOUNT_ID: "sa_test",
        },
        { providerProfileId: "openai" },
      );
      expect(llm?.apiKeySource).toBe("aws-oidc-wif");
      expect(llm?.client.baseURL).toBe(DEFAULT_OPENAI_API_BASE_URL);
    } finally {
      if (prevBaseUrl === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = prevBaseUrl;
    }

    const config = resolveOpenAIOidcConfig({
      ...FAKE_AWS_ENV,
      OPENAI_IDENTITY_PROVIDER_ID: "idp_test",
      OPENAI_SERVICE_ACCOUNT_ID: "sa_test",
    })!;
    let fetchCalled = false;
    const authFetch = createOpenAIOidcFetch(
      config,
      (async () => {
        fetchCalled = true;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
      { env: FAKE_AWS_ENV },
    );
    await expect(authFetch("http://localhost:1234/v1/responses", { method: "POST" })).rejects.toThrow(
      /non-canonical OpenAI endpoint/i,
    );
    await expect(authFetch("https://evil.example.com/v1/responses", { method: "POST" })).rejects.toThrow(
      /non-canonical OpenAI endpoint/i,
    );
    expect(fetchCalled).toBe(false);
  });

  test("F-002: GeminiMemoryEmbedder preserves explicit blank apiKey as disabled even when ambient WIF/key exists", () => {
    const prevAud = process.env.GEMINI_WIF_AUDIENCE;
    const prevProj = process.env.GEMINI_WIF_PROJECT_ID;
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_WIF_AUDIENCE = "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/a";
    process.env.GEMINI_WIF_PROJECT_ID = "proj-test";
    process.env.GEMINI_API_KEY = "AIza-ambient";
    try {
      expect(new GeminiMemoryEmbedder({ apiKey: "" }).isConfigured).toBe(false);
      expect(new GeminiMemoryEmbedder({ apiKey: "   " }).isConfigured).toBe(false);
      expect(new GeminiMemoryEmbedder().isConfigured).toBe(true);
    } finally {
      if (prevAud === undefined) delete process.env.GEMINI_WIF_AUDIENCE;
      else process.env.GEMINI_WIF_AUDIENCE = prevAud;
      if (prevProj === undefined) delete process.env.GEMINI_WIF_PROJECT_ID;
      else process.env.GEMINI_WIF_PROJECT_ID = prevProj;
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });

  test("F-003: scrubs reflected credentials and provider messages from STS and OAuth token exchange errors", async () => {
    const reflectedSecret = "REFLECTED_ASSERTION_OR_TOKEN_SECRET_VALUE";
    const stsFailFetch = (async () =>
      new Response(
        `<ErrorResponse><Error><Code>AccessDenied</Code><Message>Rejected ${reflectedSecret}</Message></Error></ErrorResponse>`,
        { status: 403 },
      )) as unknown as typeof fetch;
    let stsErr = "";
    try {
      await fetchAwsWebIdentityToken({
        audience: DEFAULT_OPENAI_OIDC_AUDIENCE,
        region: "us-west-1",
        signingAlgorithm: "RS256",
        durationSeconds: 300,
        env: FAKE_AWS_ENV,
        fetchFn: stsFailFetch,
      });
    } catch (error) {
      stsErr = (error as Error).message;
    }
    expect(stsErr).toContain("AccessDenied");
    expect(stsErr).not.toContain(reflectedSecret);

    const oauthFailFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
        return new Response(stsSuccessXml(), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          error: "invalid_grant",
          error_description: `Bad token ${reflectedSecret}`,
        }),
        { status: 400 },
      );
    }) as unknown as typeof fetch;

    const config = resolveOpenAIOidcConfig({
      ...FAKE_AWS_ENV,
      OPENAI_IDENTITY_PROVIDER_ID: "idp_test",
      OPENAI_SERVICE_ACCOUNT_ID: "sa_test",
    })!;
    let oauthErr = "";
    try {
      await mintOpenAIOidcToken(config, { env: FAKE_AWS_ENV, fetchFn: oauthFailFetch });
    } catch (error) {
      oauthErr = (error as Error).message;
    }
    expect(oauthErr).toContain("invalid_grant");
    expect(oauthErr).not.toContain(reflectedSecret);
  });

  test("F-004 & F-011: Direct Gemini WIF (no SA email) via GoogleGenAI sends both scopes, strips sentinel, redacts reflected Bearer token in evidence, and replays once on 401", async () => {
    const env: NodeJS.ProcessEnv = {
      ...FAKE_AWS_ENV,
      GEMINI_WIF_AUDIENCE: "//iam.googleapis.com/projects/1012563076893/locations/global/workloadIdentityPools/house-aws-oidc/providers/aws-sts-oidc",
      GEMINI_WIF_PROJECT_ID: "gen-lang-client-0745085802",
    };
    const originalFetch = globalThis.fetch;
    let stsExchanges = 0;
    let iamImpersonationCalls = 0;
    let geminiCalls = 0;
    const seenAuthHeaders: string[] = [];
    const seenUrls: string[] = [];
    const seenApiKeyHeaders: Array<string | null> = [];
    const seenProjectHeaders: Array<string | null> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
        return new Response(stsSuccessXml(), { status: 200 });
      }
      if (url === "https://sts.googleapis.com/v1/token") {
        stsExchanges += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        expect(body.scope).toBe("https://www.googleapis.com/auth/generative-language https://www.googleapis.com/auth/cloud-platform");
        return new Response(
          JSON.stringify({ access_token: `ya29.direct-wif-secret-${stsExchanges}`, expires_in: 3600 }),
          { status: 200 },
        );
      }
      if (url.includes("iamcredentials.googleapis.com")) {
        iamImpersonationCalls += 1;
        return new Response("unexpected", { status: 500 });
      }
      geminiCalls += 1;
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      seenUrls.push(url);
      seenAuthHeaders.push(headers.get("authorization") ?? "");
      seenApiKeyHeaders.push(headers.get("x-goog-api-key"));
      seenProjectHeaders.push(headers.get("x-goog-user-project"));
      if (geminiCalls === 1) {
        return new Response(JSON.stringify({ error: { message: "rejected ya29.direct-wif-secret-1" } }), { status: 401 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: "echo ya29.direct-wif-secret-2" }] } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      const llm = createLlmClientFromEnv(env, { providerProfileId: "google" })!;
      expect(llm.apiKeySource).toBe("aws-oidc-wif");

      const records: ProviderAttemptRecord[] = [];
      const call = new ProviderExecutionCoordinator({
        hooks: { onTerminal: (record) => { records.push(record); } },
      }).startCall({
        gameId: "game-wif-test",
        actor: { id: "p1", name: "Player 1", role: "player" },
        action: "lobby",
        phase: Phase.LOBBY,
        semantic: {
          version: 1,
          kind: "phase_call",
          phase: Phase.LOBBY,
          round: 1,
          canonicalEventSequence: 1,
          callSlot: 1,
        },
      });

      await call.execute({
        preparedRequest: {
          transport: "google.interactions",
          providerProfileId: "google",
          model: "gemini-3.5-flash-lite",
          body: { contents: "hi" },
        },
        maxAttempts: 1,
        dispatch: ({ requestOptions }) =>
          llm.client.models.generateContent({
            model: "gemini-3.5-flash-lite",
            contents: "hi",
            config: {
              httpOptions: {
                headers: requestOptions.headers as Record<string, string>,
              },
            },
          }),
        validate: () => ({ status: "usable", value: "ok" }),
      });

      expect(iamImpersonationCalls).toBe(0);
      expect(stsExchanges).toBe(2);
      expect(geminiCalls).toBe(2);
      expect(seenAuthHeaders).toEqual([
        "Bearer ya29.direct-wif-secret-1",
        "Bearer ya29.direct-wif-secret-2",
      ]);
      expect(seenApiKeyHeaders).toEqual([null, null]);
      expect(seenProjectHeaders).toEqual([
        "gen-lang-client-0745085802",
        "gen-lang-client-0745085802",
      ]);
      expect(seenUrls.every((u) => !u.includes(GEMINI_WIF_SENTINEL_API_KEY))).toBe(true);

      // Evidence capture runs inside auth wrapper: records both exchanges and redacts minted Bearer tokens
      expect(records).toHaveLength(1);
      expect(records[0]?.rawExchanges).toHaveLength(2);
      const evidenceJson = JSON.stringify(records);
      expect(evidenceJson).not.toContain("ya29.direct-wif-secret-1");
      expect(evidenceJson).not.toContain("ya29.direct-wif-secret-2");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("F-005: concurrent and delayed 401 responses share a single refresh exchange and never overwrite newer tokens", async () => {
    const config = resolveOpenAIOidcConfig({
      ...FAKE_AWS_ENV,
      OPENAI_IDENTITY_PROVIDER_ID: "idp_test",
      OPENAI_SERVICE_ACCOUNT_ID: "sa_test",
    })!;

    let tokenCounter = 0;
    const exchangeFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
        return new Response(stsSuccessXml(), { status: 200 });
      }
      tokenCounter += 1;
      await Bun.sleep(10);
      return new Response(
        JSON.stringify({ access_token: `oa-token-${tokenCounter}`, expires_in: 300 }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const apiFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization");
      if (auth === "Bearer oa-token-1") {
        return new Response("unauthorized", { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const authFetch = createOpenAIOidcFetch(config, apiFetch, {
      env: FAKE_AWS_ENV,
      fetchFn: exchangeFetch,
    });

    // Two concurrent requests both receive 401 with oa-token-1 -> only ONE refresh exchange (tokenCounter === 2)
    const [r1, r2] = await Promise.all([
      authFetch("https://api.openai.com/v1/responses", { method: "POST", body: "{}" }),
      authFetch("https://api.openai.com/v1/responses", { method: "POST", body: "{}" }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(tokenCounter).toBe(2);
  });

  test("F-006: Anthropic SDK WIF client with maxRetries=0 replays once on 401 and does not retry 500 or double-401", async () => {
    const config = resolveAnthropicOidcConfig({
      ...FAKE_AWS_ENV,
      ANTHROPIC_FEDERATION_RULE_ID: "fdrl_test",
      ANTHROPIC_ORGANIZATION_ID: "org_test",
    })!;

    let mintCount = 0;
    const exchangeFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
        return new Response(stsSuccessXml(), { status: 200 });
      }
      mintCount += 1;
      return new Response(
        JSON.stringify({ access_token: `sk-ant-oat01-replay-${mintCount}`, expires_in: 600 }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const seenAuths: string[] = [];
    let apiCalls = 0;
    const mode = { value: "recover-on-second" as "recover-on-second" | "always-401" | "http-500" };
    const apiFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      apiCalls += 1;
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      seenAuths.push(headers.get("authorization") ?? "");
      if (mode.value === "http-500") {
        return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "boom" } }), { status: 500 });
      }
      if (mode.value === "always-401" || apiCalls === 1) {
        return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "expired" } }), { status: 401 });
      }
      return new Response(JSON.stringify({ data: [], has_more: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const client = new Anthropic({
      apiKey: null,
      credentials: createAnthropicOidcAccessTokenProvider(config, { env: FAKE_AWS_ENV, fetchFn: exchangeFetch }),
      maxRetries: 0,
      fetch: createAnthropicOidcFetch(config, apiFetch, { env: FAKE_AWS_ENV, fetchFn: exchangeFetch }),
      logLevel: "off",
    });

    // 401 -> refreshes token and replays once -> 200
    await client.models.list({ limit: 1 });
    expect(apiCalls).toBe(2);
    expect(mintCount).toBe(2);
    expect(seenAuths).toEqual([
      "Bearer sk-ant-oat01-replay-1",
      "Bearer sk-ant-oat01-replay-2",
    ]);

    // F-006: Subsequent call immediately sends the refreshed token (mock-2) on the first try
    await client.models.list({ limit: 1 });
    expect(apiCalls).toBe(3);
    expect(mintCount).toBe(2);
    expect(seenAuths).toEqual([
      "Bearer sk-ant-oat01-replay-1",
      "Bearer sk-ant-oat01-replay-2",
      "Bearer sk-ant-oat01-replay-2",
    ]);

    // Two consecutive 401s -> bounded to 1 replay (2 calls total), then throws 401
    apiCalls = 0;
    mode.value = "always-401";
    await expect(Promise.resolve().then(() => client.models.list({ limit: 1 }))).rejects.toThrow();
    expect(apiCalls).toBe(2);

    // HTTP 500 -> zero retries (maxRetries: 0 preserved for durable attempts)
    apiCalls = 0;
    mode.value = "http-500";
    await expect(Promise.resolve().then(() => client.models.list({ limit: 1 }))).rejects.toThrow();
    expect(apiCalls).toBe(1);
  });

  test("F-008: EC2 IMDSv2 cached credentials rotate and recover on STS ExpiredToken", async () => {
    let imdsCredFetchCount = 0;
    let stsCalls = 0;
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "http://169.254.169.254/latest/api/token") {
        return new Response("imds-tok", { status: 200 });
      }
      if (url === "http://169.254.169.254/latest/meta-data/iam/security-credentials/") {
        return new Response("house-ec2-role", { status: 200 });
      }
      if (url === "http://169.254.169.254/latest/meta-data/iam/security-credentials/house-ec2-role") {
        imdsCredFetchCount += 1;
        return new Response(
          JSON.stringify({
            AccessKeyId: imdsCredFetchCount === 1 ? "ASIAIMDSSTALE" : "ASIAIMDSFRESH",
            SecretAccessKey: "imds-secret",
            Token: `imds-session-${imdsCredFetchCount}`,
            Expiration: "2027-01-01T02:00:00Z",
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
        stsCalls += 1;
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        if (auth.includes("ASIAIMDSSTALE")) {
          return new Response("<ErrorResponse><Error><Code>ExpiredToken</Code></Error></ErrorResponse>", { status: 400 });
        }
        return new Response(stsSuccessXml(), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    const result = await fetchAwsWebIdentityToken({
      audience: DEFAULT_OPENAI_OIDC_AUDIENCE,
      region: "us-west-1",
      signingAlgorithm: "RS256",
      durationSeconds: 300,
      env: {},
      fetchFn: mockFetch,
      nowMs: () => Date.parse("2027-01-01T00:00:00.000Z"),
    });
    expect(result.webIdentityToken).toBe(FAKE_JWT);
    expect(imdsCredFetchCount).toBe(2);
    expect(stsCalls).toBe(2);
  });

  test("F-009: provider token caches are isolated across distinct AWS_PROFILE sources", async () => {
    const config = resolveOpenAIOidcConfig({
      OPENAI_IDENTITY_PROVIDER_ID: "idp_shared",
      OPENAI_SERVICE_ACCOUNT_ID: "sa_shared",
    })!;

    let mintedCount = 0;
    const exchangeFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
        return new Response(stsSuccessXml(), { status: 200 });
      }
      mintedCount += 1;
      return new Response(
        JSON.stringify({ access_token: `token-for-profile-${mintedCount}`, expires_in: 300 }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const exporter = async (profile: string) =>
      JSON.stringify({
        Version: 1,
        AccessKeyId: `ASIA${profile.toUpperCase()}`,
        SecretAccessKey: "secret",
        SessionToken: `sess-${profile}`,
        Expiration: "2027-01-01T02:00:00Z",
      });

    const tokA = await mintOpenAIOidcToken(config, {
      env: { AWS_PROFILE: "profile-a" },
      fetchFn: exchangeFetch,
      exportProfileCredentials: exporter,
      nowMs: () => Date.parse("2027-01-01T00:00:00.000Z"),
    });
    const tokB = await mintOpenAIOidcToken(config, {
      env: { AWS_PROFILE: "profile-b" },
      fetchFn: exchangeFetch,
      exportProfileCredentials: exporter,
      nowMs: () => Date.parse("2027-01-01T00:00:00.000Z"),
    });
    expect(tokA.token).toBe("token-for-profile-1");
    expect(tokB.token).toBe("token-for-profile-2");
    expect(mintedCount).toBe(2);

    // Same profile name with two distinct exporters must not share underlying AWS credential cache
    const exporterA = async () =>
      JSON.stringify({
        Version: 1,
        AccessKeyId: "ASIAMOCKA",
        SecretAccessKey: "secret-a",
        SessionToken: "sess-a",
        Expiration: "2027-01-01T02:00:00Z",
      });
    const exporterB = async () =>
      JSON.stringify({
        Version: 1,
        AccessKeyId: "ASIAMOCKB",
        SecretAccessKey: "secret-b",
        SessionToken: "sess-b",
        Expiration: "2027-01-01T02:00:00Z",
      });
    const credsA = await resolveDefaultAwsRuntimeCredentials(
      "us-west-1",
      { AWS_PROFILE: "same-profile" },
      exchangeFetch,
      () => Date.parse("2027-01-01T00:00:00.000Z"),
      { exportProfileCredentials: exporterA },
    );
    const credsB = await resolveDefaultAwsRuntimeCredentials(
      "us-west-1",
      { AWS_PROFILE: "same-profile" },
      exchangeFetch,
      () => Date.parse("2027-01-01T00:00:00.000Z"),
      { exportProfileCredentials: exporterB },
    );
    expect(credsA.accessKeyId).toBe("ASIAMOCKA");
    expect(credsB.accessKeyId).toBe("ASIAMOCKB");

    // Same exporter and profile across distinct HOME directories must not share cached credentials
    let homeExporterCalls = 0;
    const homeScopedExporter = async (_profile: string, targetEnv: NodeJS.ProcessEnv) => {
      homeExporterCalls += 1;
      return JSON.stringify({
        Version: 1,
        AccessKeyId: targetEnv.HOME === "/mock/a" ? "ASIAHOMEA" : "ASIAHOMEB",
        SecretAccessKey: "secret-home",
        SessionToken: `sess-${homeExporterCalls}`,
        Expiration: "2027-01-01T02:00:00Z",
      });
    };
    const homeA = await resolveDefaultAwsRuntimeCredentials(
      "us-west-1",
      { AWS_PROFILE: "same-home-profile", HOME: "/mock/a" },
      exchangeFetch,
      () => Date.parse("2027-01-01T00:00:00.000Z"),
      { exportProfileCredentials: homeScopedExporter },
    );
    const homeB = await resolveDefaultAwsRuntimeCredentials(
      "us-west-1",
      { AWS_PROFILE: "same-home-profile", HOME: "/mock/b" },
      exchangeFetch,
      () => Date.parse("2027-01-01T00:00:00.000Z"),
      { exportProfileCredentials: homeScopedExporter },
    );
    expect(homeA.accessKeyId).toBe("ASIAHOMEA");
    expect(homeB.accessKeyId).toBe("ASIAHOMEB");
    expect(homeExporterCalls).toBe(2);
  });

  test("F-016: auth wrappers invalidate the active credential-source cache key after mutable env switches profiles", async () => {
    const mutableEnv: NodeJS.ProcessEnv = {
      AWS_PROFILE: "profile-a",
      OPENAI_IDENTITY_PROVIDER_ID: "idp_switch",
      OPENAI_SERVICE_ACCOUNT_ID: "sa_switch",
    };
    const config = resolveOpenAIOidcConfig(mutableEnv)!;
    const exporter = async (profile: string) =>
      JSON.stringify({
        Version: 1,
        AccessKeyId: `ASIA${profile.toUpperCase().replace(/[^A-Z0-9]/g, "")}`,
        SecretAccessKey: "secret",
        SessionToken: `sess-${profile}`,
        Expiration: "2027-01-01T02:00:00Z",
      });

    let counter = 0;
    const exchangeFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
        return new Response(stsSuccessXml(), { status: 200 });
      }
      counter += 1;
      return new Response(
        JSON.stringify({ access_token: `tok-${mutableEnv.AWS_PROFILE}-${counter}`, expires_in: 300 }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const seenHeaders: string[] = [];
    const apiFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      seenHeaders.push(auth);
      if (auth === "Bearer tok-profile-b-2") {
        return new Response("unauthorized", { status: 401 });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const authFetch = createOpenAIOidcFetch(config, apiFetch, {
      env: mutableEnv,
      fetchFn: exchangeFetch,
      exportProfileCredentials: exporter,
      nowMs: () => Date.parse("2027-01-01T00:00:00.000Z"),
    });

    const first = await authFetch("https://api.openai.com/v1/responses", { method: "POST", body: "{}" });
    expect(first.status).toBe(200);

    // Switch mutable env from profile-a to profile-b; a 401 on profile-b must invalidate profile-b's key and mint a fresh token
    mutableEnv.AWS_PROFILE = "profile-b";
    const second = await authFetch("https://api.openai.com/v1/responses", { method: "POST", body: "{}" });
    expect(second.status).toBe(200);
    expect(seenHeaders).toEqual([
      "Bearer tok-profile-a-1",
      "Bearer tok-profile-b-2",
      "Bearer tok-profile-b-3",
    ]);
  });

  test("F-012 & F-013: verify-aws-oidc-auth validates provider arguments strictly and sanitizes errors", () => {
    expect(parseVerifyArgs([])).toEqual({ providers: ["openai", "anthropic", "gemini"] });
    expect(parseVerifyArgs(["--provider=openai"])).toEqual({ providers: ["openai"] });
    expect(parseVerifyArgs(["--provider", "anthropic", "--provider=gemini"])).toEqual({
      providers: ["anthropic", "gemini"],
    });
    expect(() => parseVerifyArgs(["--provider=unknown"])).toThrow(/Unknown provider/i);
    expect(() => parseVerifyArgs(["--provider"])).toThrow(/Missing value/i);
    expect(() => parseVerifyArgs(["--unexpected"])).toThrow(/Unsupported argument/i);

    expect(
      extractSafeProviderErrorCode(JSON.stringify({ error: { code: "PERMISSION_DENIED", message: "secret token ya29.abc" } })),
    ).toBe("PERMISSION_DENIED");
    expect(extractSafeProviderErrorCode("raw html containing Bearer sk-secret-123")).toBeNull();

    const sanitized = sanitizeVerifyError(
      Object.assign(new Error("Request failed with Bearer ya29.secret-token-value"), {
        status: 401,
        code: "invalid_api_key",
      }),
    );
    expect(sanitized).toEqual({ status: 401, detail: "HTTP 401 invalid_api_key" });
    expect(sanitized.detail).not.toContain("ya29.secret-token-value");
  });

  test("PR #593: coordinated WIF calls pre-authenticate before onReserve and release undispatched reservations if token expires after onReserve", async () => {
    const prevFetch = globalThis.fetch;
    const googleCatalogId = MODEL_CATALOG.find((m) => m.providerProfileId === "google")!.id;
    const anthropicCatalogId = MODEL_CATALOG.find((m) => m.providerProfileId === "anthropic")!.id;
    const openaiCatalogId = MODEL_CATALOG.find((m) => m.providerProfileId === "openai")!.id;

    const providerCases = [
      {
        name: "openai",
        catalogId: openaiCatalogId,
        env: {
          ...FAKE_AWS_ENV,
          OPENAI_IDENTITY_PROVIDER_ID: "idp_coord",
          OPENAI_SERVICE_ACCOUNT_ID: "sa_coord",
        },
        exchangeHost: "auth.openai.com",
        exchangeResponse: () => Response.json({ access_token: "oa-coord-token", expires_in: 300 }),
        providerHost: "api.openai.com",
      },
      {
        name: "google",
        catalogId: googleCatalogId,
        env: {
          ...FAKE_AWS_ENV,
          GEMINI_WIF_AUDIENCE: "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/a",
          GEMINI_WIF_PROJECT_ID: "proj-coord",
        },
        exchangeHost: "sts.googleapis.com",
        exchangeResponse: () => Response.json({ access_token: "ya29.coord-token", expires_in: 3600, token_type: "Bearer" }),
        providerHost: "generativelanguage.googleapis.com",
      },
      {
        name: "anthropic",
        catalogId: anthropicCatalogId,
        env: {
          ...FAKE_AWS_ENV,
          ANTHROPIC_FEDERATION_RULE_ID: "rule_coord",
          ANTHROPIC_ORGANIZATION_ID: "org_coord",
        },
        exchangeHost: "api.anthropic.com",
        exchangePath: "/v1/oauth/token",
        exchangeResponse: () => Response.json({ access_token: "sk-ant-oat01-coord", expires_in: 300 }),
        providerHost: "api.anthropic.com",
        providerPath: "/v1/messages",
      },
    ] as const;

    const isProviderRequest = (
      url: string,
      entry: (typeof providerCases)[number],
    ): boolean => {
      if ("providerPath" in entry) {
        return url.includes(entry.providerHost) && url.includes(entry.providerPath);
      }
      return url.includes(entry.providerHost);
    };

    const isExchangeRequest = (
      url: string,
      entry: (typeof providerCases)[number],
    ): boolean => {
      if ("exchangePath" in entry) {
        return url.includes(entry.exchangeHost) && url.includes(entry.exchangePath);
      }
      return url.includes(entry.exchangeHost);
    };

    try {
      for (const entry of providerCases) {
        const scenarioEnv = (suffix: string): NodeJS.ProcessEnv => ({
          ...entry.env,
          ...(entry.name === "openai" ? { OPENAI_IDENTITY_PROVIDER_ID: `idp_coord_${suffix}` } : {}),
          ...(entry.name === "google" ? { GEMINI_WIF_PROJECT_ID: `proj-coord-${suffix}` } : {}),
          ...(entry.name === "anthropic" ? { ANTHROPIC_ORGANIZATION_ID: `org_coord_${suffix}` } : {}),
        });
        const makeRuntimes = (suffix: string) =>
          createLlmProviderRuntimesFromEnv(
            resolveProviderManifest([{ catalogId: entry.catalogId, reasoningPolicy: "low" }]),
            scenarioEnv(suffix),
          )!;

        // 1) Cancellation during pre-reservation WIF token exchange -> 0 onReserve, 0 onReleaseUndispatched, 0 onTerminal, 0 provider HTTP calls
        resetAwsOidcTokenCacheForTests();
        let stsEntered!: () => void;
        const stsEnteredPromise = new Promise<void>((resolve) => { stsEntered = resolve; });
        let releaseSts!: () => void;
        const stsGate = new Promise<void>((resolve) => { releaseSts = resolve; });
        let markExchangeDone!: () => void;
        const exchangeDone = new Promise<void>((resolve) => { markExchangeDone = resolve; });
        let providerCalls = 0;

        globalThis.fetch = Object.assign(
          async (input: string | URL | Request) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
              stsEntered();
              await stsGate;
              return new Response(stsSuccessXml(), { status: 200 });
            }
            if (isExchangeRequest(url, entry)) {
              markExchangeDone();
              return entry.exchangeResponse();
            }
            if (isProviderRequest(url, entry)) {
              providerCalls += 1;
              return new Response("{}", { status: 200 });
            }
            throw new Error(`Unexpected URL for ${entry.name}: ${url}`);
          },
          { preconnect: prevFetch.preconnect },
        );

        const runtimes1 = makeRuntimes("cancel");
        expect(runtimes1).toHaveLength(1);

        let reserveCount = 0;
        let releaseCount = 0;
        let terminalCount = 0;
        const abortCtrl = new AbortController();
        const abortReason = new Error(`SIGTERM during ${entry.name} WIF`);
        const call = new ProviderExecutionCoordinator({
          hooks: {
            onReserve: () => { reserveCount += 1; },
            onReleaseUndispatched: () => { releaseCount += 1; },
            onTerminal: () => { terminalCount += 1; },
          },
        }).startCall({
          gameId: `coord-wif-cancel-${entry.name}`,
          actor: { name: "Builder", role: "system" },
          action: "puzzler.build.design",
          semantic: { version: 1, kind: "puzzler_build", buildId: `b-${entry.name}`, attempt: 1 },
        });

        const execPromise = executeModelInvocation({
          call,
          runtimes: runtimes1,
          maxAttempts: 1,
          cancellationSignal: abortCtrl.signal,
          invocation: {
            messages: [{ role: "user", content: "Ping" }],
            result: { kind: "text" },
            outputTokenLimit: 64,
          },
          validate: (outcome) => ({ status: "usable", value: outcome.text ?? "" }),
        });

        await Promise.race([
          stsEnteredPromise,
          execPromise.then(
            () => { throw new Error(`${entry.name}: resolved before STS`); },
            (err) => { throw new Error(`${entry.name}: rejected before STS: ${String(err)}`); },
          ),
        ]);
        abortCtrl.abort(abortReason);
        let cancelErr: unknown;
        try {
          await execPromise;
        } catch (err) {
          cancelErr = err;
        }
        releaseSts();
        await exchangeDone;
        expect(cancelErr).toBe(abortReason);
        expect(reserveCount).toBe(0);
        expect(releaseCount).toBe(0);
        expect(terminalCount).toBe(0);
        expect(providerCalls).toBe(0);

        // 2) Pre-reservation WIF 403 -> 0 onReserve, throws ProviderDeferredError(authentication);
        //    Pre-reservation WIF 503 -> 0 onReserve, throws ProviderDeferredError(service_error);
        //    Pre-reservation WIF 400 ThrottlingException -> 0 onReserve, throws ProviderDeferredError(rate_limit) (F-003!)
        for (const [status, code, expectedKind] of [
          [403, "AccessDenied", "authentication"],
          [503, "ServiceUnavailable", "service_error"],
          [400, "ThrottlingException", "rate_limit"],
        ] as const) {
          resetAwsOidcTokenCacheForTests();
          globalThis.fetch = Object.assign(
            async (input: string | URL | Request) => {
              const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
              if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
                return new Response(`<ErrorResponse><Error><Code>${code}</Code></Error></ErrorResponse>`, { status });
              }
              if (isProviderRequest(url, entry)) {
                providerCalls += 1;
                return new Response("{}", { status: 200 });
              }
              throw new Error(`Unexpected URL for ${entry.name} failure: ${url}`);
            },
            { preconnect: prevFetch.preconnect },
          );
          const failCall = new ProviderExecutionCoordinator({
            hooks: {
              onReserve: () => { reserveCount += 1; },
              onReleaseUndispatched: () => { releaseCount += 1; },
              onTerminal: () => { terminalCount += 1; },
            },
          }).startCall({
            gameId: `coord-wif-fail-${entry.name}-${status}-${code}`,
            actor: { name: "Builder", role: "system" },
            action: "puzzler.build.design",
            semantic: { version: 1, kind: "puzzler_build", buildId: `b-fail-${entry.name}-${status}-${code}`, attempt: 1 },
          });
          let authFailErr: unknown;
          try {
            await executeModelInvocation({
              call: failCall,
              runtimes: makeRuntimes(`fail-${status}-${code}`),
              maxAttempts: 1,
              invocation: {
                messages: [{ role: "user", content: "Ping" }],
                result: { kind: "text" },
                outputTokenLimit: 64,
              },
              validate: (outcome) => ({ status: "usable", value: outcome.text ?? "" }),
            });
          } catch (err) {
            authFailErr = err;
          }
          expect(authFailErr).toBeInstanceOf(ProviderDeferredError);
          expect((authFailErr as ProviderDeferredError).failure.outcome.kind).toBe(expectedKind);
          expect(reserveCount).toBe(0);
          expect(releaseCount).toBe(0);
          expect(terminalCount).toBe(0);
          expect(providerCalls).toBe(0);
        }

        // 3) Token expires AFTER onReserve -> STS 503 or HTTP 400 ThrottlingException fails before transmission:
        //    onReleaseUndispatched=1, onTerminal=0, ProviderDeferredError(service_error | rate_limit), 0 provider HTTP calls
        for (const [status, code, expectedKind] of [
          [503, "ServiceUnavailable", "service_error"],
          [400, "ThrottlingException", "rate_limit"],
        ] as const) {
          resetAwsOidcTokenCacheForTests();
          reserveCount = 0;
          releaseCount = 0;
          terminalCount = 0;
          let postReserveStsCount = 0;
          globalThis.fetch = Object.assign(
            async (input: string | URL | Request) => {
              const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
              if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
                postReserveStsCount += 1;
                if (postReserveStsCount === 1) {
                  return new Response(stsSuccessXml(), { status: 200 });
                }
                return new Response(`<ErrorResponse><Error><Code>${code}</Code></Error></ErrorResponse>`, { status });
              }
              if (isExchangeRequest(url, entry)) {
                return entry.exchangeResponse();
              }
              if (isProviderRequest(url, entry)) {
                providerCalls += 1;
                return new Response("{}", { status: 200 });
              }
              throw new Error(`Unexpected URL for ${entry.name} post-reserve: ${url}`);
            },
            { preconnect: prevFetch.preconnect },
          );

          const postReserveCall = new ProviderExecutionCoordinator({
            hooks: {
              onReserve: () => {
                reserveCount += 1;
                resetAwsOidcTokenCacheForTests();
              },
              onReleaseUndispatched: () => { releaseCount += 1; },
              onTerminal: () => { terminalCount += 1; },
            },
          }).startCall({
            gameId: `coord-wif-post-reserve-${entry.name}-${status}-${code}`,
            actor: { name: "Builder", role: "system" },
            action: "puzzler.build.design",
            semantic: { version: 1, kind: "puzzler_build", buildId: `b-post-${entry.name}-${status}-${code}`, attempt: 1 },
          });
          let postReserveErr: unknown;
          try {
            await executeModelInvocation({
              call: postReserveCall,
              runtimes: makeRuntimes(`post-reserve-${status}-${code}`),
              maxAttempts: 1,
              invocation: {
                messages: [{ role: "user", content: "Ping" }],
                result: { kind: "text" },
                outputTokenLimit: 64,
              },
              validate: (outcome) => ({ status: "usable", value: outcome.text ?? "" }),
            });
          } catch (err) {
            postReserveErr = err;
          }
          expect(postReserveErr).toBeInstanceOf(ProviderDeferredError);
          expect((postReserveErr as ProviderDeferredError).failure.outcome.kind).toBe(expectedKind);
          expect(reserveCount).toBe(1);
          expect(releaseCount).toBe(1);
          expect(terminalCount).toBe(0);
          expect(providerCalls).toBe(0);
        }

        // 4) F-001: Token expires AFTER onReserve -> cancellation during second token mint (even when OpenAI/Anthropic SDK translates to APIUserAbortError!)
        //    -> onReleaseUndispatched=1, onTerminal=0, preserves original abort reason, 0 provider HTTP calls!
        resetAwsOidcTokenCacheForTests();
        reserveCount = 0;
        releaseCount = 0;
        terminalCount = 0;
        let secondMintStsCount = 0;
        let markSecondMintEntered!: () => void;
        const secondMintEntered = new Promise<void>((resolve) => { markSecondMintEntered = resolve; });
        let releaseSecondMint!: () => void;
        const secondMintGate = new Promise<void>((resolve) => { releaseSecondMint = resolve; });
        let markSecondExchangeDone!: () => void;
        const secondExchangeDone = new Promise<void>((resolve) => { markSecondExchangeDone = resolve; });
        globalThis.fetch = Object.assign(
          async (input: string | URL | Request) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
              secondMintStsCount += 1;
              if (secondMintStsCount === 2) {
                markSecondMintEntered();
                await secondMintGate;
              }
              return new Response(stsSuccessXml(), { status: 200 });
            }
            if (isExchangeRequest(url, entry)) {
              if (secondMintStsCount >= 2) markSecondExchangeDone();
              return entry.exchangeResponse();
            }
            if (isProviderRequest(url, entry)) {
              providerCalls += 1;
              return new Response("{}", { status: 200 });
            }
            throw new Error(`Unexpected URL for ${entry.name} second-mint-cancel: ${url}`);
          },
          { preconnect: prevFetch.preconnect },
        );

        const secondAbortCtrl = new AbortController();
        const secondAbortReason = new Error(`SIGTERM during ${entry.name} post-reserve second mint`);
        const secondMintCall = new ProviderExecutionCoordinator({
          hooks: {
            onReserve: () => {
              reserveCount += 1;
              resetAwsOidcTokenCacheForTests();
            },
            onReleaseUndispatched: () => { releaseCount += 1; },
            onTerminal: () => { terminalCount += 1; },
          },
        }).startCall({
          gameId: `coord-wif-second-cancel-${entry.name}`,
          actor: { name: "Builder", role: "system" },
          action: "puzzler.build.design",
          semantic: { version: 1, kind: "puzzler_build", buildId: `b-second-${entry.name}`, attempt: 1 },
        });
        const secondExecPromise = executeModelInvocation({
          call: secondMintCall,
          runtimes: makeRuntimes("second-mint-cancel"),
          maxAttempts: 1,
          cancellationSignal: secondAbortCtrl.signal,
          invocation: {
            messages: [{ role: "user", content: "Ping" }],
            result: { kind: "text" },
            outputTokenLimit: 64,
          },
          validate: (outcome) => ({ status: "usable", value: outcome.text ?? "" }),
        });
        await Promise.race([
          secondMintEntered,
          secondExecPromise.then(
            () => { throw new Error(`${entry.name}: resolved before second mint`); },
            (err) => { throw new Error(`${entry.name}: rejected before second mint: ${String(err)}`); },
          ),
        ]);
        secondAbortCtrl.abort(secondAbortReason);
        let secondCancelErr: unknown;
        try {
          await secondExecPromise;
        } catch (err) {
          secondCancelErr = err;
        }
        releaseSecondMint();
        await secondExchangeDone;
        expect(secondCancelErr).toBe(secondAbortReason);
        expect(reserveCount).toBe(1);
        expect(releaseCount).toBe(1);
        expect(terminalCount).toBe(0);
        expect(providerCalls).toBe(0);

        // 5) F-005: Transmitted HTTP 401 followed by failed refresh MUST retain dispatched attempt (onReleaseUndispatched=0, onTerminal=1, providerCalls=1)
        resetAwsOidcTokenCacheForTests();
        reserveCount = 0;
        releaseCount = 0;
        terminalCount = 0;
        providerCalls = 0;
        let refreshStsCalls = 0;
        globalThis.fetch = Object.assign(
          async (input: string | URL | Request) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
              refreshStsCalls += 1;
              if (refreshStsCalls === 1) return new Response(stsSuccessXml(), { status: 200 });
              return new Response("<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>", { status: 403 });
            }
            if (isExchangeRequest(url, entry)) {
              return entry.exchangeResponse();
            }
            if (isProviderRequest(url, entry)) {
              providerCalls += 1;
              return new Response(JSON.stringify({ error: { message: "unauthorized" } }), { status: 401 });
            }
            throw new Error(`Unexpected URL for ${entry.name} 401-refresh: ${url}`);
          },
          { preconnect: prevFetch.preconnect },
        );
        const refresh401Call = new ProviderExecutionCoordinator({
          hooks: {
            onReserve: () => { reserveCount += 1; },
            onReleaseUndispatched: () => { releaseCount += 1; },
            onTerminal: () => { terminalCount += 1; },
          },
        }).startCall({
          gameId: `coord-wif-401-refresh-${entry.name}`,
          actor: { name: "Builder", role: "system" },
          action: "puzzler.build.design",
          semantic: { version: 1, kind: "puzzler_build", buildId: `b-401-${entry.name}`, attempt: 1 },
        });
        await expect(
          executeModelInvocation({
            call: refresh401Call,
            runtimes: makeRuntimes("401-refresh-fail"),
            maxAttempts: 1,
            invocation: {
              messages: [{ role: "user", content: "Ping" }],
              result: { kind: "text" },
              outputTokenLimit: 64,
            },
            validate: (outcome) => ({ status: "usable", value: outcome.text ?? "" }),
          }),
        ).rejects.toThrow();
        expect(refreshStsCalls).toBe(2);
        expect(providerCalls).toBe(1);
        expect(reserveCount).toBe(1);
        expect(releaseCount).toBe(0);
        expect(terminalCount).toBe(1);
      }
    } finally {
      globalThis.fetch = prevFetch;
      resetAwsOidcTokenCacheForTests();
    }
  });

  test("classifyPreDispatchAuthError distinguishes permanent config errors from throttling and transport failures", async () => {
    // 1) Invalid AWS_PROFILE -> permanent configuration (not transient service_error)
    let invalidProfileErr: unknown;
    try {
      await fetchAwsWebIdentityToken({
        audience: DEFAULT_OPENAI_OIDC_AUDIENCE,
        region: "us-west-1",
        signingAlgorithm: "RS256",
        durationSeconds: 300,
        env: { AWS_PROFILE: "bad profile!" },
      });
    } catch (err) {
      invalidProfileErr = err;
    }
    expect(invalidProfileErr).toBeInstanceOf(AwsOidcAuthError);
    expect(classifyPreDispatchAuthError(invalidProfileErr).outcome.kind).toBe("configuration");

    // 2) Invalid AWS_CONTAINER_CREDENTIALS_RELATIVE_URI -> permanent configuration
    let invalidContainerErr: unknown;
    try {
      await fetchAwsWebIdentityToken({
        audience: DEFAULT_OPENAI_OIDC_AUDIENCE,
        region: "us-west-1",
        signingAlgorithm: "RS256",
        durationSeconds: 300,
        env: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "no-leading-slash" },
      });
    } catch (err) {
      invalidContainerErr = err;
    }
    expect(invalidContainerErr).toBeInstanceOf(AwsOidcAuthError);
    expect(classifyPreDispatchAuthError(invalidContainerErr).outcome.kind).toBe("configuration");

    // 3) Missing aws CLI (ENOENT) -> configuration; expired SSO session -> authentication
    let enoentErr: unknown;
    try {
      await resolveDefaultAwsRuntimeCredentials(
        "us-west-1",
        { AWS_PROFILE: "dev-sso" },
        fetch,
        Date.now,
        {
          exportProfileCredentials: async () => {
            throw Object.assign(new Error("spawn aws ENOENT"), { code: "ENOENT" });
          },
          quiet: true,
        },
      );
    } catch (err) {
      enoentErr = err;
    }
    expect(classifyPreDispatchAuthError(enoentErr).outcome.kind).toBe("configuration");

    let expiredSsoErr: unknown;
    try {
      await resolveDefaultAwsRuntimeCredentials(
        "us-west-1",
        { AWS_PROFILE: "dev-sso" },
        fetch,
        Date.now,
        {
          exportProfileCredentials: async () => {
            throw Object.assign(new Error("Error loading SSO Token"), {
              stderr: "The SSO session associated with this profile has expired",
            });
          },
          quiet: true,
        },
      );
    } catch (err) {
      expiredSsoErr = err;
    }
    expect(classifyPreDispatchAuthError(expiredSsoErr).outcome.kind).toBe("authentication");

    // 3b) AWS_PROFILE exporter timeout (ETIMEDOUT and killed=true) -> transient transport_timeout (never permanent authentication)
    for (const timeoutFault of [
      Object.assign(new Error("spawn aws ETIMEDOUT"), { code: "ETIMEDOUT" }),
      Object.assign(new Error("Command failed: aws configure export-credentials"), { killed: true }),
    ]) {
      resetAwsOidcTokenCacheForTests();
      let profileTimeoutErr: unknown;
      try {
        await resolveDefaultAwsRuntimeCredentials(
          "us-west-1",
          { AWS_PROFILE: "dev-sso" },
          fetch,
          Date.now,
          {
            exportProfileCredentials: async () => {
              throw timeoutFault;
            },
            quiet: true,
          },
        );
      } catch (err) {
        profileTimeoutErr = err;
      }
      expect(profileTimeoutErr).toBeInstanceOf(AwsOidcAuthError);
      expect((profileTimeoutErr as AwsOidcAuthError).message).not.toContain("aws sso login");
      expect(classifyPreDispatchAuthError(profileTimeoutErr).outcome.kind).toBe("transport_timeout");
    }

    // 4) AWS STS HTTP 400 ThrottlingException -> rate_limit (preserves structured code)
    let stsThrottleErr: unknown;
    try {
      await fetchAwsWebIdentityToken({
        audience: DEFAULT_OPENAI_OIDC_AUDIENCE,
        region: "us-west-1",
        signingAlgorithm: "RS256",
        durationSeconds: 300,
        env: { AWS_ACCESS_KEY_ID: "AKIA_TEST", AWS_SECRET_ACCESS_KEY: "secret" },
        fetchFn: (async () =>
          new Response("<ErrorResponse><Error><Code>ThrottlingException</Code></Error></ErrorResponse>", {
            status: 400,
          })) as unknown as typeof fetch,
      });
    } catch (err) {
      stsThrottleErr = err;
    }
    expect(stsThrottleErr).toBeInstanceOf(AwsOidcAuthError);
    expect((stsThrottleErr as AwsOidcAuthError).status).toBe(400);
    expect((stsThrottleErr as AwsOidcAuthError).code).toBe("ThrottlingException");
    expect(classifyPreDispatchAuthError(stsThrottleErr).outcome.kind).toBe("rate_limit");

    // 5) Wrapped and raw network / timeout errors -> transport_error / transport_timeout
    const wrappedNetErr = new AwsOidcAuthError("fetch failed", {
      cause: new TypeError("fetch failed"),
      beforeProviderDispatch: true,
    });
    expect(classifyPreDispatchAuthError(wrappedNetErr).outcome.kind).toBe("transport_error");
    expect(classifyPreDispatchAuthError(new TypeError("fetch failed")).outcome.kind).toBe("transport_error");

    const wrappedSocketErr = new AwsOidcAuthError("socket reset", {
      cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      beforeProviderDispatch: true,
    });
    expect(classifyPreDispatchAuthError(wrappedSocketErr).outcome.kind).toBe("transport_error");

    const wrappedTimeoutErr = new AwsOidcAuthError("request timed out", {
      cause: new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      beforeProviderDispatch: true,
    });
    expect(classifyPreDispatchAuthError(wrappedTimeoutErr).outcome.kind).toBe("transport_timeout");

    // 6) Generic statusless AwsOidcAuthError without transport cause -> authentication (never transient service_error)
    const statuslessAuthErr = new AwsOidcAuthError("Unexpected credential payload");
    expect(classifyPreDispatchAuthError(statuslessAuthErr).outcome.kind).toBe("authentication");
  });
});
