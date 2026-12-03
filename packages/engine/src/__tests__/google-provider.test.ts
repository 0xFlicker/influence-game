import { describe, expect, test } from "bun:test";
import { ApiError, GoogleGenAI } from "@google/genai";
import { GoogleProviderAdapter, googleAccounting } from "../google-provider-adapter";
import { createExactStructuredOutputArtifact } from "../structured-output";
import { createLlmClientFromEnv, createLlmProviderRuntimesFromEnv, listLlmClientModelIds } from "../llm-client";
import { modelCatalogEntryById, resolveProviderManifest } from "../model-catalog";
import { assertModelEntitlement } from "../game-model-routing";
import { estimateRouteCost, modelRateCard } from "../model-route-metadata";
import { executeModelInvocation } from "../provider-adapters";
import { providerDeadlineSignal } from "../provider-deadline";
import {
  ProviderExecutionCoordinator,
  ProviderDeferredError,
  isProviderAvailabilityFailure,
  type ProviderAttemptRecord,
} from "../provider-execution";
import type { ModelInvocation, ProviderRuntimeDescriptor } from "../model-invocation";
import { Phase } from "../types";
import { completedCurrentWerewolfFixture } from "../fixtures/werewolf-results";
import { werewolfDecisionArtifact } from "../werewolf/agent";
import { retrospectiveSpeechArtifact } from "../retrospective";
import { contextSummaryArtifact } from "../context-adaptation";

const schema = {
  type: "object",
  properties: {
    target: { type: "string", enum: ["a", "b"] },
    priority: { type: "integer", minimum: 1, maximum: 100 },
    text: { type: ["string", "null"], minLength: 1 },
  },
  required: ["target", "priority", "text"],
  additionalProperties: false,
};
const artifact = createExactStructuredOutputArtifact({
  action: "google-test",
  name: "choice",
  schema,
  decodeProviderPayload: (value) => ({ status: "valid", value }),
  decodeAcceptedValue: (value) => ({ status: "valid", value }),
});
const model = modelCatalogEntryById("google:gemini-3.5-flash-lite")!;
const runtime: ProviderRuntimeDescriptor = {
  catalogId: model.id,
  providerProfileId: "google",
  modelId: model.modelId,
  modelCapabilities: model.capabilities,
  reasoningPolicy: "low",
};
const invocation: ModelInvocation = {
  messages: [
    { role: "system", content: "Rules" },
    { role: "user", content: "Choose" },
  ],
  result: { kind: "structured", artifact },
  outputTokenLimit: 2048,
  temperature: 0.7,
};

const interactionResponse = (overrides: Record<string, unknown> = {}) => ({
  id: "int_test",
  model: model.modelId,
  status: "completed",
  service_tier: "standard",
  steps: [
    {
      type: "thought",
      signature: "opaque-google-signature",
      summary: [{ type: "text", text: "A short Gemini thought summary" }],
    },
    {
      type: "model_output",
      content: [{ type: "text", text: '{"target":"a","priority":50,"text":null}' }],
    },
  ],
  usage: {
    total_input_tokens: 1000,
    total_cached_tokens: 400,
    total_output_tokens: 20,
    total_thought_tokens: 50,
    total_tokens: 1070,
  },
  ...overrides,
});

function mockGoogleClient(
  handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
) {
  return new GoogleGenAI({
    apiKey: "fixture-gemini-key",
    vertexai: false,
    apiVersion: "v1",
    httpOptions: {
      baseUrl: "https://generativelanguage.googleapis.com",
      apiVersion: "v1",
      retryOptions: { attempts: 1 },
      fetch: handler as typeof fetch,
    },
  });
}

describe("native Google (Gemini Interactions)", () => {
  test("binds native credentials independently of OpenAI endpoints, enforces audited catalog, and permits free Flash-Lite", async () => {
    const config = createLlmClientFromEnv(
      { GEMINI_API_KEY: "fixture-gemini-key", OPENAI_BASE_URL: "http://wrong.invalid", INFLUENCE_LLM_BASE_URL: "http://also-wrong.invalid" },
      { providerProfileId: "google" },
    )!;
    expect(config.client).toBeInstanceOf(GoogleGenAI);
    expect(config.providerProfileId).toBe("google");
    expect(config.apiKeySource).toBe("GEMINI_API_KEY");
    expect(config.flexProcessingEnabled).toBe(true);
    expect(config.googleServiceTier).toBe("flex");
    expect(config.openAIServiceTier).toBeUndefined();
    const standardConfig = createLlmClientFromEnv(
      { GEMINI_API_KEY: "fixture-gemini-key" },
      { providerProfileId: "google", flexProcessing: false },
    )!;
    expect(standardConfig.flexProcessingEnabled).toBe(false);
    expect(standardConfig.googleServiceTier).toBe("standard");
    expect(createLlmClientFromEnv(
      { GEMINI_API_KEY: "fixture-gemini-key" },
      { providerProfileId: "google", openAIServiceTier: "auto" },
    )?.googleServiceTier).toBe("standard");
    expect(createLlmClientFromEnv({ OPENAI_API_KEY: "other" }, { providerProfileId: "google" })).toBeNull();

    // Free accounts may select Flash-Lite evaluation candidates; Gemini 4 stays admin/sysop only.
    expect(() => assertModelEntitlement({ catalogId: "google:gemini-3.5-flash-lite" }, false)).not.toThrow();
    expect(() => assertModelEntitlement({ catalogId: "google:gemini-3.1-flash-lite" }, false)).not.toThrow();
    expect(() => assertModelEntitlement({ catalogId: "google:gemini-4-hydrogen" }, false)).toThrow();
    expect(() => assertModelEntitlement({ catalogId: "google:gemini-4-carbon" }, false)).toThrow();
    expect(() => assertModelEntitlement({ catalogId: "google:gemini-4-carbon" }, true)).not.toThrow();

    // Discovery never enables un-audited Google IDs.
    expect(modelCatalogEntryById("google:gemini-unknown-preview")).toBeUndefined();
    expect(modelCatalogEntryById("google:imagen-4")).toBeUndefined();
    expect(modelCatalogEntryById("katana:gemini-4-hydrogen")?.providerProfileId).toBe("katana");

    for (const id of [
      "google:gemini-4-carbon",
      "google:gemini-4-neon",
      "google:gemini-4-argon",
      "google:gemini-4-hydrogen",
      "google:gemini-3.5-flash-lite",
      "google:gemini-3.1-flash-lite",
    ]) {
      const entry = modelCatalogEntryById(id)!;
      expect(entry.evaluationStatus).toBe("evaluation-candidate");
      expect(entry.capabilityEvidence).toBe("documented");
      expect(entry.capabilities.supportsFlexProcessing).toBe(true);
      expect(entry.capabilities.google).toEqual({ apiVersion: "v1", transport: "interactions", thinking: "level" });
    }

    const routes = createLlmProviderRuntimesFromEnv(
      resolveProviderManifest([{ catalogId: model.id }]),
      { GEMINI_API_KEY: "fixture-gemini-key" },
    );
    expect(routes?.[0]?.adapter.id).toBe("google");
    expect(routes?.[0]?.googleServiceTier).toBe("flex");
    expect(routes?.[0]?.openAIServiceTier).toBeUndefined();
    const standardRoutes = createLlmProviderRuntimesFromEnv(
      resolveProviderManifest([{ catalogId: model.id }]),
      { GEMINI_API_KEY: "fixture-gemini-key" },
      { flexProcessing: false },
    );
    expect(standardRoutes?.[0]?.googleServiceTier).toBe("standard");

    // Listing strips the "models/" resource prefix returned by Google's models.list endpoint.
    const listed = await listLlmClientModelIds(mockGoogleClient(async () => Response.json({
      models: [{ name: "models/gemini-4-hydrogen" }, { name: "models/gemini-3.5-flash-lite" }],
    })));
    expect(listed).toEqual(["gemini-4-hydrogen", "gemini-3.5-flash-lite"]);
  });

  test("compiles exact Interactions requests and normalizes usage and private thought summaries", async () => {
    const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const client = mockGoogleClient(async (input, init) => {
      const req = input instanceof Request ? input : new Request(input instanceof URL ? input.toString() : input, init);
      requests.push({
        url: req.url,
        headers: req.headers,
        body: JSON.parse(await req.text()) as Record<string, unknown>,
      });
      return new Response(JSON.stringify(interactionResponse()), {
        headers: { "content-type": "application/json", "x-request-id": "req_google_test" },
      });
    });
    const adapter = new GoogleProviderAdapter(client);
    const request = adapter.compile(invocation, runtime);
    const outcome = await adapter.dispatch(request, {
      maxRetries: 0,
      headers: { "x-influence-provider-attempt-id": "attempt-123" },
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toContain("https://generativelanguage.googleapis.com/v1/interactions");
    expect(requests[0]!.headers.get("x-influence-provider-attempt-id")).toBe("attempt-123");
    expect(requests[0]!.body).toMatchObject({
      model: model.modelId,
      store: false,
      stream: false,
      background: false,
      service_tier: "standard",
      system_instruction: "Rules",
      input: [{ type: "user_input", content: [{ type: "text", text: "Choose" }] }],
      generation_config: {
        max_output_tokens: 16_384,
        thinking_level: "low",
        thinking_summaries: "auto",
      },
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema,
      },
    });
    expect(requests[0]!.body).not.toHaveProperty("temperature");
    expect(requests[0]!.body).not.toHaveProperty("automatic_continuation");

    // Thoughts are billed at the output rate, so completionTokens = visible output (20) + thoughts (50).
    expect(outcome.accounting?.usage).toEqual({
      promptTokens: 1000,
      cachedTokens: 400,
      completionTokens: 70,
      totalTokens: 1070,
      reasoningTokens: 50,
    });
    expect(outcome.serviceTier).toBe("standard");
    expect(outcome.requestId).toBe("req_google_test");
    expect(outcome.reasoning?.summary?.text).toBe("A short Gemini thought summary");
    expect(JSON.stringify(outcome.nativeResponse)).toContain("opaque-google-signature");
    expect(outcome.nativeResponse).not.toHaveProperty("sdkHttpResponse");
    expect(JSON.parse(outcome.text!)).toEqual({ target: "a", priority: 50, text: null });
  });

  test("rejects tool history and assistant prefilling during compile/validate", () => {
    const adapter = new GoogleProviderAdapter(mockGoogleClient(async () => Response.json(interactionResponse())));
    expect(adapter.validate({
      ...invocation,
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "prefill" },
      ],
    }, runtime)).toMatchObject({ compatible: false });
    expect(adapter.validate({
      ...invocation,
      messages: [
        { role: "user", content: "hi" },
        { role: "tool", content: "result", toolCallId: "t1" },
        { role: "user", content: "next" },
      ],
    }, runtime)).toMatchObject({ compatible: false });
  });

  for (const [label, overrides, expectedKind] of [
    ["safety refusal", { status: "failed", errors: [{ code: "SAFETY", message: "Blocked by safety policy" }] }, "refusal"],
    ["context overflow status", { status: "failed", errors: [{ code: "INVALID_ARGUMENT", message: "The input token count exceeds the maximum number of tokens" }] }, "context_overflow"],
    ["incomplete output", { status: "incomplete" }, "undecodable_structured_output"],
    ["requires continuation", { status: "requires_continuation" }, "undecodable_structured_output"],
    ["unexpected function call step", { steps: [{ type: "function_call", id: "fc1", name: "x", arguments: {} }] }, "malformed_output"],
    ["empty model output", { steps: [{ type: "model_output", content: [{ type: "text", text: "   " }] }] }, "empty_output"],
  ] as const) {
    test(`rejects ${label} while retaining billable usage`, async () => {
      const adapter = new GoogleProviderAdapter(mockGoogleClient(async () => Response.json(interactionResponse(overrides))));
      try {
        await adapter.dispatch(adapter.compile(invocation, runtime), { maxRetries: 0, headers: {} });
        throw new Error("accepted invalid outcome");
      } catch (error) {
        expect(adapter.classifyError(error).kind).toBe(expectedKind);
        expect(error).toHaveProperty("accounting.usage.completionTokens", 70);
        expect(error).toHaveProperty("nativeResponse.id", "int_test");
      }
    });
  }

  test("classifies failed and cancelled Google interactions accurately even when steps are omitted", async () => {
    const cases: Array<{
      label: string;
      payload: Record<string, unknown>;
      expected: Record<string, unknown>;
      availability: boolean;
    }> = [
      {
        label: "UNAVAILABLE without steps",
        payload: { id: "int_unavail", status: "failed", errors: [{ code: "UNAVAILABLE", message: "Backend temporarily unavailable" }] },
        expected: { kind: "service_error", retryable: true, errorCode: "unavailable" },
        availability: true,
      },
      {
        label: "RESOURCE_EXHAUSTED without steps",
        payload: { id: "int_quota", status: "failed", errors: [{ code: "RESOURCE_EXHAUSTED", message: "Quota exhausted" }] },
        expected: { kind: "rate_limit", retryable: true, errorCode: "resource_exhausted" },
        availability: true,
      },
      {
        label: "INTERNAL without steps",
        payload: { id: "int_internal", status: "failed", errors: [{ code: "INTERNAL", message: "Internal error encountered" }] },
        expected: { kind: "service_error", retryable: true, errorCode: "internal" },
        availability: true,
      },
      {
        label: "DEADLINE_EXCEEDED without steps",
        payload: { id: "int_timeout", status: "failed", errors: [{ code: "DEADLINE_EXCEEDED", message: "Interaction timed out" }] },
        expected: { kind: "transport_timeout", retryable: true, timeoutSource: "provider", errorCode: "deadline_exceeded" },
        availability: true,
      },
      {
        label: "cancelled interaction without errors",
        payload: { id: "int_cancel", status: "cancelled" },
        expected: { kind: "service_error", retryable: true, errorCode: "cancelled" },
        availability: true,
      },
      {
        label: "UNAUTHENTICATED interaction",
        payload: { id: "int_auth", status: "failed", errors: [{ code: "UNAUTHENTICATED", message: "Invalid API key" }] },
        expected: { kind: "authentication", retryable: false, errorCode: "unauthenticated" },
        availability: true,
      },
      {
        label: "INVALID_ARGUMENT non-context error",
        payload: { id: "int_invalid", status: "failed", errors: [{ code: "INVALID_ARGUMENT", message: "Invalid timeout parameter" }] },
        expected: { kind: "configuration", retryable: false, errorCode: "invalid_argument" },
        availability: true,
      },
      {
        label: "SAFETY refusal mentioning internal policy",
        payload: { id: "int_safety", status: "failed", errors: [{ code: "SAFETY", message: "Blocked by internal safety policy" }] },
        expected: { kind: "refusal", retryable: false, errorCode: "safety" },
        availability: false,
      },
    ];

    for (const item of cases) {
      const adapter = new GoogleProviderAdapter(mockGoogleClient(async () => Response.json(item.payload)));
      try {
        await adapter.dispatch(adapter.compile(invocation, runtime), { maxRetries: 0, headers: {} });
        throw new Error(`accepted failed interaction for ${item.label}`);
      } catch (error) {
        const classified = adapter.classifyError(error);
        expect(classified).toMatchObject(item.expected);
        expect(isProviderAvailabilityFailure(classified.kind)).toBe(item.availability);
      }
    }
  });

  test("fails Google Flex over to Standard on HTTP 200 failed capacity interactions and defers on exhausted transient failures", async () => {
    for (const errorEntry of [
      { code: "UNAVAILABLE", message: "Flex capacity temporarily unavailable" },
      { code: "RESOURCE_EXHAUSTED", message: "Flex quota exhausted" },
      { code: "DEADLINE_EXCEEDED", message: "Flex interaction timed out" },
    ]) {
      const sentTiers: string[] = [];
      const records: ProviderAttemptRecord[] = [];
      let calls = 0;
      const client = mockGoogleClient(async (input, init) => {
        const req = input instanceof Request ? input : new Request(input instanceof URL ? input.toString() : input, init);
        const body = JSON.parse(await req.text()) as { service_tier?: string };
        sentTiers.push(body.service_tier ?? "missing");
        calls += 1;
        if (calls === 1) {
          return Response.json({ id: `int_flex_${errorEntry.code}`, status: "failed", errors: [errorEntry] });
        }
        return Response.json(interactionResponse({ service_tier: "standard" }));
      });
      const adapter = new GoogleProviderAdapter(client);
      const flexRuntime = { ...runtime, googleServiceTier: "flex" as const, adapter, position: 0, role: "primary" as const };
      const coordinator = new ProviderExecutionCoordinator({
        hooks: { onTerminal: (record) => { records.push(record); } },
      });
      const result = await executeModelInvocation({
        call: coordinator.startCall({
          gameId: `google-flex-failed-${errorEntry.code}`,
          actor: { id: "p1", name: "P1", role: "player" },
          action: "google-test",
          phase: Phase.LOBBY,
          semantic: { version: 1, kind: "phase_call", phase: Phase.LOBBY, round: 1, canonicalEventSequence: 1, callSlot: 1 },
        }),
        runtimes: [flexRuntime],
        invocation,
        maxAttempts: 1,
        validate: (_outcome, structuredValue) => ({ status: "usable", value: structuredValue }),
      });
      expect(result.value).toEqual({ target: "a", priority: 50, text: null });
      expect(sentTiers).toEqual(["flex", "standard"]);
      expect(records).toHaveLength(2);
      expect(records[0]?.outcome).toMatchObject({ errorCode: errorEntry.code.toLowerCase() });
    }

    // Exhausted HTTP 200 status="failed" INTERNAL stays retryable/deferrable without falsely tripping Flex failover.
    const internalTiers: string[] = [];
    const internalRecords: ProviderAttemptRecord[] = [];
    const internalAdapter = new GoogleProviderAdapter(mockGoogleClient(async (input, init) => {
      const req = input instanceof Request ? input : new Request(input instanceof URL ? input.toString() : input, init);
      const body = JSON.parse(await req.text()) as { service_tier?: string };
      internalTiers.push(body.service_tier ?? "missing");
      return Response.json({
        id: "int_internal_fail",
        status: "failed",
        errors: [{ code: "INTERNAL", message: "Internal backend failure" }],
      });
    }));
    const internalCoordinator = new ProviderExecutionCoordinator({
      wait: async () => {},
      hooks: { onTerminal: (record) => { internalRecords.push(record); } },
    });
    const internalErr = await executeModelInvocation({
      call: internalCoordinator.startCall({
        gameId: "google-internal-deferral",
        actor: { id: "p1", name: "P1", role: "player" },
        action: "google-test",
        phase: Phase.LOBBY,
        semantic: { version: 1, kind: "phase_call", phase: Phase.LOBBY, round: 1, canonicalEventSequence: 1, callSlot: 1 },
      }),
      runtimes: [{ ...runtime, googleServiceTier: "flex" as const, adapter: internalAdapter, position: 0, role: "primary" as const }],
      invocation,
      maxAttempts: 2,
      validate: (_outcome, structuredValue) => ({ status: "usable", value: structuredValue }),
    }).catch((error: unknown) => error);
    expect(internalErr).toBeInstanceOf(ProviderDeferredError);
    expect((internalErr as ProviderDeferredError).failure.outcome).toMatchObject({
      kind: "service_error",
      retryable: true,
      errorCode: "internal",
    });
    expect(internalTiers).toEqual(["flex", "flex"]);
    expect(internalRecords).toHaveLength(2);
  });

  test("classifies Google HTTP errors accurately", () => {
    const adapter = new GoogleProviderAdapter(mockGoogleClient(async () => Response.json(interactionResponse())));
    expect(adapter.classifyError(new ApiError({ status: 400, message: "The input token count (1100000) exceeds the maximum number of tokens allowed (1048576)." })).kind).toBe("context_overflow");
    expect(adapter.classifyError(new ApiError({ status: 400, message: "Invalid response_format schema" })).kind).toBe("configuration");
    expect(adapter.classifyError(new ApiError({ status: 401, message: "API key not valid" })).kind).toBe("authentication");
    expect(adapter.classifyError(new ApiError({ status: 404, message: "Model not found" })).kind).toBe("configuration");
    expect(adapter.classifyError(new ApiError({ status: 429, message: "RESOURCE_EXHAUSTED" })).kind).toBe("rate_limit");
    expect(adapter.classifyError(new ApiError({ status: 503, message: "UNAVAILABLE" }))).toMatchObject({
      kind: "service_error",
      httpStatus: 503,
      retryable: true,
    });
  });

  test("dispatches Flex requests, fails over to Standard on 503/429 without consuming retry budget, and respects Flex cooldown", async () => {
    const sentTiers: string[] = [];
    const records: ProviderAttemptRecord[] = [];
    let callCount = 0;
    const client = mockGoogleClient(async (input, init) => {
      const req = input instanceof Request ? input : new Request(input instanceof URL ? input.toString() : input, init);
      const body = JSON.parse(await req.text()) as { service_tier?: string };
      sentTiers.push(body.service_tier ?? "missing");
      callCount += 1;
      if (callCount === 1) {
        return new Response(JSON.stringify({ error: { code: 503, message: "Flex capacity unavailable", status: "UNAVAILABLE" } }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      // Omit service_tier on call 3 to verify fallback to requested Flex tier in googleAccounting.
      return Response.json(interactionResponse({
        service_tier: callCount === 2 ? "standard" : undefined,
      }));
    });
    const adapter = new GoogleProviderAdapter(client);
    const flexRuntime = { ...runtime, googleServiceTier: "flex" as const, adapter, position: 0, role: "primary" as const };
    let nowMs = 1_000_000;
    const coordinator = new ProviderExecutionCoordinator({
      now: () => nowMs,
      hooks: { onTerminal: (record) => { records.push(record); } },
    });

    const first = await executeModelInvocation({
      call: coordinator.startCall({
        gameId: "google-flex-failover",
        actor: { id: "p1", name: "P1", role: "player" },
        action: "google-test",
        phase: Phase.LOBBY,
        semantic: { version: 1, kind: "phase_call", phase: Phase.LOBBY, round: 1, canonicalEventSequence: 1, callSlot: 1 },
      }),
      runtimes: [flexRuntime],
      invocation,
      maxAttempts: 1,
      validate: (_outcome, structuredValue) => ({ status: "usable", value: structuredValue }),
    });
    expect(first.value).toEqual({ target: "a", priority: 50, text: null });
    expect(sentTiers).toEqual(["flex", "standard"]);
    expect(records).toHaveLength(2);
    expect(records[0]?.outcome).toMatchObject({ kind: "service_error", httpStatus: 503 });
    expect(records[1]?.accounting?.effectiveServiceTier).toBe("standard");

    // Next call inside the Flex cooldown skips Flex and dispatches directly on Standard.
    const second = await executeModelInvocation({
      call: coordinator.startCall({
        gameId: "google-flex-failover",
        actor: { id: "p1", name: "P1", role: "player" },
        action: "google-test",
        phase: Phase.LOBBY,
        semantic: { version: 1, kind: "phase_call", phase: Phase.LOBBY, round: 1, canonicalEventSequence: 2, callSlot: 1 },
      }),
      runtimes: [flexRuntime],
      invocation,
      maxAttempts: 1,
      validate: (_outcome, structuredValue) => ({ status: "usable", value: structuredValue }),
    });
    expect(second.value).toEqual({ target: "a", priority: 50, text: null });
    expect(sentTiers).toEqual(["flex", "standard", "standard"]);

    // After the 5-minute Flex cooldown expires, Flex resumes and preserves "flex" accounting even if omitted in response.
    nowMs += 300_001;
    await executeModelInvocation({
      call: coordinator.startCall({
        gameId: "google-flex-failover",
        actor: { id: "p1", name: "P1", role: "player" },
        action: "google-test",
        phase: Phase.LOBBY,
        semantic: { version: 1, kind: "phase_call", phase: Phase.LOBBY, round: 1, canonicalEventSequence: 3, callSlot: 1 },
      }),
      runtimes: [flexRuntime],
      invocation,
      maxAttempts: 1,
      validate: (_outcome, structuredValue) => ({ status: "usable", value: structuredValue }),
    });
    expect(sentTiers).toEqual(["flex", "standard", "standard", "flex"]);
    expect(records.at(-1)?.accounting?.effectiveServiceTier).toBe("flex");
  });

  test("fails Google Flex over to Standard on 429 and client-deadline timeouts without consuming retry budget", async () => {
    for (const mode of ["429", "timeout"] as const) {
      const sentTiers: string[] = [];
      const records: ProviderAttemptRecord[] = [];
      let callCount = 0;
      const client = mockGoogleClient(async (input, init) => {
        const req = input instanceof Request ? input : new Request(input instanceof URL ? input.toString() : input, init);
        const body = JSON.parse(await req.text()) as { service_tier?: string };
        sentTiers.push(body.service_tier ?? "missing");
        callCount += 1;
        if (callCount === 1 && mode === "429") {
          return new Response(JSON.stringify({ error: { code: 429, message: "RESOURCE_EXHAUSTED", status: "RESOURCE_EXHAUSTED" } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        if (callCount === 1 && mode === "timeout") {
          const signal = init?.signal ?? req.signal;
          return await new Promise<Response>((_resolve, reject) => {
            if (signal?.aborted) reject(signal.reason ?? new DOMException("Timed out", "TimeoutError"));
            else signal?.addEventListener("abort", () => reject(signal.reason ?? new DOMException("Timed out", "TimeoutError")), { once: true });
          });
        }
        return Response.json(interactionResponse({ service_tier: "standard" }));
      });
      const adapter = new GoogleProviderAdapter(client);
      const flexRuntime = { ...runtime, googleServiceTier: "flex" as const, adapter, position: 0, role: "primary" as const };
      const coordinator = new ProviderExecutionCoordinator({
        hooks: { onTerminal: (record) => { records.push(record); } },
      });
      const result = await executeModelInvocation({
        call: coordinator.startCall({
          gameId: `google-flex-${mode}`,
          actor: { id: "p1", name: "P1", role: "player" },
          action: "google-test",
          phase: Phase.LOBBY,
          semantic: { version: 1, kind: "phase_call", phase: Phase.LOBBY, round: 1, canonicalEventSequence: 1, callSlot: 1 },
        }),
        runtimes: [flexRuntime],
        invocation,
        maxAttempts: 1,
        ...(mode === "timeout" && {
          requestSignalFactory: () => providerDeadlineSignal(callCount === 0 ? 15 : 5_000),
        }),
        validate: (_outcome, structuredValue) => ({ status: "usable", value: structuredValue }),
      });
      expect(result.value).toEqual({ target: "a", priority: 50, text: null });
      expect(sentTiers).toEqual(["flex", "standard"]);
      expect(records).toHaveLength(2);
      expect(records[0]?.outcome.kind).toBe(mode === "429" ? "rate_limit" : "transport_timeout");
      expect(records[1]?.accounting?.effectiveServiceTier).toBe("standard");
    }
  });

  test("rejects malformed structured JSON inside the coordinator attempt boundary without accepting prose", async () => {
    for (const [badText, expectedKind] of [
      ["I choose target a!", "undecodable_structured_output"],
      ["{broken", "undecodable_structured_output"],
      ["{} {}", "undecodable_structured_output"],
      ["{}", "malformed_output"],
      ['{"target":"a","priority":101,"text":null}', "malformed_output"],
      ['{"target":"a","priority":1,"text":null,"extra":1}', "malformed_output"],
    ] as const) {
      const records: ProviderAttemptRecord[] = [];
      const adapter = new GoogleProviderAdapter(mockGoogleClient(async () => Response.json(interactionResponse({
        steps: [{ type: "model_output", content: [{ type: "text", text: badText }] }],
      }))));
      const call = new ProviderExecutionCoordinator({
        hooks: { onTerminal: (record) => { records.push(record); } },
      }).startCall({
        gameId: "google-malformed-test",
        actor: { id: "p1", name: "P1", role: "player" },
        action: "google-test",
        phase: Phase.LOBBY,
        semantic: { version: 1, kind: "phase_call", phase: Phase.LOBBY, round: 1, canonicalEventSequence: 1, callSlot: 1 },
      });
      await expect(executeModelInvocation({
        call,
        runtimes: [{ ...runtime, adapter, position: 0, role: "primary" }],
        invocation,
        maxAttempts: 1,
        validate: (_outcome, structuredValue) => ({ status: "usable", value: structuredValue }),
      })).rejects.toThrow();
      expect(records[0]?.outcome.kind).toBe(expectedKind);
    }

    // Valid fenced JSON unwraps and validates cleanly.
    const adapter = new GoogleProviderAdapter(mockGoogleClient(async () => Response.json(interactionResponse({
      steps: [{ type: "model_output", content: [{ type: "text", text: '```json\n{"target":"b","priority":25,"text":"ok"}\n```' }] }],
    }))));
    const call = new ProviderExecutionCoordinator().startCall({
      gameId: "google-valid-wrapped-test",
      actor: { id: "p1", name: "P1", role: "player" },
      action: "google-test",
      phase: Phase.LOBBY,
      semantic: { version: 1, kind: "phase_call", phase: Phase.LOBBY, round: 1, canonicalEventSequence: 1, callSlot: 1 },
    });
    const result = await executeModelInvocation({
      call,
      runtimes: [{ ...runtime, adapter, position: 0, role: "primary" }],
      invocation,
      maxAttempts: 1,
      validate: (_outcome, structuredValue) => ({ status: "usable", value: structuredValue }),
    });
    expect(result.value).toEqual({ target: "b", priority: 25, text: "ok" });
  });

  test("compiles real Werewolf, retrospective, and compaction decision schemas cleanly", async () => {
    const adapter = new GoogleProviderAdapter(mockGoogleClient(async () => Response.json(interactionResponse())));
    const events = await completedCurrentWerewolfFixture("google-contract-audit", 11, { playerCount: 6, wolves: 1, seer: true, doctor: true });
    const actions = new Set<string>();
    for (const event of events) {
      if (event.type !== "werewolf.action_accepted") continue;
      actions.add(event.payload.action);
      const contract = werewolfDecisionArtifact(event.payload);
      expect(() => adapter.compile({ ...invocation, result: { kind: "structured", artifact: contract } }, runtime)).not.toThrow();
    }
    for (const action of ["introduce", "speaking_priority", "conversation", "public_vote", "protect", "investigate", "pack_propose"]) {
      expect(actions.has(action)).toBe(true);
    }
    for (const contract of [retrospectiveSpeechArtifact, contextSummaryArtifact(500)]) {
      expect(() => adapter.compile({ ...invocation, result: { kind: "structured", artifact: contract } }, runtime)).not.toThrow();
    }
  });

  test("prices all six audited Google models accurately for Standard and Flex and rejects unexpected tiers", () => {
    const expected: Record<string, {
      standard: { inputPer1M: number; cachedInputPer1M: number; outputPer1M: number };
      flex: { inputPer1M: number; cachedInputPer1M: number; outputPer1M: number };
    }> = {
      "google:gemini-4-carbon": {
        standard: { inputPer1M: 4, cachedInputPer1M: 0.2, outputPer1M: 20 },
        flex: { inputPer1M: 2, cachedInputPer1M: 0.1, outputPer1M: 10 },
      },
      "google:gemini-4-neon": {
        standard: { inputPer1M: 3, cachedInputPer1M: 0.15, outputPer1M: 15 },
        flex: { inputPer1M: 1.5, cachedInputPer1M: 0.075, outputPer1M: 7.5 },
      },
      "google:gemini-4-argon": {
        standard: { inputPer1M: 4, cachedInputPer1M: 0.2, outputPer1M: 20 },
        flex: { inputPer1M: 2, cachedInputPer1M: 0.1, outputPer1M: 10 },
      },
      "google:gemini-4-hydrogen": {
        standard: { inputPer1M: 1.5, cachedInputPer1M: 0.075, outputPer1M: 7.5 },
        flex: { inputPer1M: 0.75, cachedInputPer1M: 0.0375, outputPer1M: 3.75 },
      },
      "google:gemini-3.5-flash-lite": {
        standard: { inputPer1M: 0.3, cachedInputPer1M: 0.03, outputPer1M: 2.5 },
        flex: { inputPer1M: 0.15, cachedInputPer1M: 0.02, outputPer1M: 1.25 },
      },
      "google:gemini-3.1-flash-lite": {
        standard: { inputPer1M: 0.25, cachedInputPer1M: 0.025, outputPer1M: 1.5 },
        flex: { inputPer1M: 0.125, cachedInputPer1M: 0.0125, outputPer1M: 0.75 },
      },
    };
    for (const [catalogId, rates] of Object.entries(expected)) {
      const card = modelRateCard(catalogId)!;
      expect(card.serviceTier).toBe("standard");
      expect(card.rates).toEqual(rates.standard);
      expect(modelRateCard(catalogId, "standard")?.rates).toEqual(rates.standard);
      const flexCard = modelRateCard(catalogId, "flex")!;
      expect(flexCard.serviceTier).toBe("flex");
      expect(flexCard.rates).toEqual(rates.flex);
      expect(modelRateCard(catalogId, "priority")).toBeNull();
      expect(modelRateCard(catalogId, "deferred")).toBeNull();
    }
    const hydrogen = modelRateCard("google:gemini-4-hydrogen")!;
    // 600K uncached * $1.50 + 400K cached * $0.075 + 200K output (incl thoughts) * $7.50 = 0.90 + 0.03 + 1.50 = $2.43
    expect(estimateRouteCost({ promptTokens: 1_000_000, cachedTokens: 400_000, completionTokens: 200_000, reasoningTokens: 150_000 }, hydrogen)).toBeCloseTo(2.43);
    const neonFlex = modelRateCard("google:gemini-4-neon", "flex")!;
    // 600K uncached * $1.50 + 400K cached * $0.075 + 200K output (incl thoughts) * $7.50 = $2.43
    expect(estimateRouteCost({ promptTokens: 1_000_000, cachedTokens: 400_000, completionTokens: 200_000, reasoningTokens: 150_000 }, neonFlex)).toBeCloseTo(2.43);
    expect(googleAccounting({ service_tier: "priority", usage: { total_input_tokens: 10, total_output_tokens: 5 } }).effectiveServiceTier).toBe("priority");
    expect(googleAccounting({ usage: { total_input_tokens: 10, total_output_tokens: 5 } }, "flex").effectiveServiceTier).toBe("flex");
  });
});
