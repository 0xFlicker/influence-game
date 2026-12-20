import { describe, expect, test } from "bun:test";
import OpenAI from "openai";
import type { FlexProcessingObserver } from "@influence/engine";
import { resetAwsOidcTokenCacheForTests } from "@influence/engine/aws-oidc-auth";
import {
  createOwnerLearningOpenAIProvider,
  decodeOwnerLearningProviderOutput,
  OwnerLearningAttemptPersistenceError,
  OwnerLearningProviderError,
  recoverOwnerLearningProviderResponse,
} from "../services/owner-learning-provider.js";
import {
  OWNER_LEARNING_INPUT_TOKEN_LIMIT,
} from "../services/owner-learning-evidence.js";
import { estimateOwnerLearningProviderCallTokens } from "../services/owner-learning-provider-context.js";

const observer: FlexProcessingObserver = {
  async onDispatchIntent() {},
  async onTerminalOutcome() {},
};

describe("owner learning provider", () => {
  test("retains response-body read failure classification across durable recovery", () => {
    const recovered = recoverOwnerLearningProviderResponse({
      responseObservedAt: "2026-08-04T03:01:00.000Z",
      responseSha256: `sha256:${"b".repeat(64)}`,
      responseEvidence: {
        status: 429,
        headers: { "retry-after": "1" },
        bodyReadError: {
          name: "Error",
          message: "BODY_READ_FAILURE_SENTINEL",
          stack: "Error: BODY_READ_FAILURE_SENTINEL\n    at provider.test.ts:1:1",
        },
      },
      providerResponseId: null,
    }, { input: "BODY_READ_REQUEST_SENTINEL" }, { attemptedTier: "flex" });

    expect(recovered).toMatchObject({
      kind: "error",
      error: {
        code: "provider_error",
        internalCode: "response_body_read_failed",
        retryable: true,
      },
    });
    expect(JSON.stringify(recovered)).toContain("BODY_READ_FAILURE_SENTINEL");
  });

  test("preserves retryability for standard-tier 429s while keeping exhausted Flex fallback 429s terminal", () => {
    const observation = {
      responseObservedAt: "2026-08-04T03:01:00.000Z",
      responseSha256: `sha256:${"d".repeat(64)}`,
      responseEvidence: {
        status: 429,
        headers: { "retry-after": "2" },
        body: JSON.stringify({ error: { message: "rate limited" } }),
      },
      providerResponseId: null,
    };

    const standard429 = recoverOwnerLearningProviderResponse(
      observation,
      { model: "gpt-6.1-terra", service_tier: "auto" },
      { attemptedTier: "auto", requestedTier: "auto" },
    );
    expect(standard429).toMatchObject({
      kind: "error",
      error: {
        code: "provider_capacity_exhausted",
        retryable: true,
      },
    });

    const exhaustedFlexFallback429 = recoverOwnerLearningProviderResponse(
      observation,
      { model: "gpt-6-luna", service_tier: "flex" },
      { attemptedTier: "auto", requestedTier: "flex" },
    );
    expect(exhaustedFlexFallback429).toMatchObject({
      kind: "error",
      error: {
        code: "provider_capacity_exhausted",
        retryable: false,
      },
    });
  });

  test("preserves the selected model from requestEvidence when pricing recovered responses", () => {
    const usage = {
      input_tokens: 100_000,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 10_000,
      output_tokens_details: { reasoning_tokens: 2_000 },
    };
    const responseBody = JSON.stringify({
      id: "resp_high_craft_recovery",
      status: "completed",
      service_tier: "default",
      output_text: "{\"ok\":true}",
      usage,
    });
    const observation = {
      responseObservedAt: "2026-08-04T03:01:00.000Z",
      responseSha256: `sha256:${"c".repeat(64)}`,
      responseEvidence: {
        status: 200,
        headers: { "content-type": "application/json" },
        body: responseBody,
      },
      providerResponseId: "resp_high_craft_recovery",
    };

    const balanced = recoverOwnerLearningProviderResponse(
      observation,
      { model: "gpt-6.1-terra" },
      { attemptedTier: "auto" },
    );
    const highCraft = recoverOwnerLearningProviderResponse(
      observation,
      { model: "gpt-6.2-sol" },
      { attemptedTier: "auto" },
    );

    expect(balanced?.kind).toBe("response");
    expect(highCraft?.kind).toBe("response");
    if (balanced?.kind === "response" && highCraft?.kind === "response") {
      expect(balanced.response.costReceipt.costSource).toBe("estimated");
      expect(highCraft.response.costReceipt.costSource).toBe("estimated");
      expect(highCraft.response.costReceipt.estimatedCostMicrousd).toBeGreaterThan(
        balanced.response.costReceipt.estimatedCostMicrousd ?? 0,
      );
    }
  });

  test("logs only local OpenAI rejection diagnostics without provider-controlled strings", async () => {
    const diagnostics: unknown[] = [];
    const provider = createOwnerLearningOpenAIProvider({
      apiKey: "sk-test",
      onProviderError: (diagnostic) => diagnostics.push(diagnostic),
      fetch: async () => new Response(JSON.stringify({
        error: {
          message: "PRIVATE_PROVIDER_MESSAGE_SENTINEL",
          type: "invalid_request_error",
          code: "invalid_json_schema",
          param: "PRIVATE_PROVIDER_PARAM_SENTINEL",
        },
      }), {
        status: 400,
        headers: {
          "content-type": "application/json",
          "x-request-id": "req-safe-diagnostic",
        },
      }),
      wait: async () => undefined,
    });

    let failure: OwnerLearningProviderError | null = null;
    try {
      await provider.invoke({
        input: { privateEvidence: "PRIVATE_EVIDENCE_SENTINEL" },
        responseSchema: { type: "object" },
        diagnosticContext: { reviewId: "review-1", callOrdinal: 2 },
        observer,
        resumeTransport: {
          flex429Count: 0,
          nextTransportOrdinal: 1,
          nextTier: "flex",
          initialBackoffMs: 0,
        },
      });
    } catch (error) {
      failure = error as OwnerLearningProviderError;
    }
    expect(failure).toMatchObject({ code: "provider_error", retryable: false });
    expect(failure?.cause).toBeInstanceOf(Error);
    expect(JSON.stringify(failure?.capture?.responseEvidence)).toContain(
      "PRIVATE_PROVIDER_MESSAGE_SENTINEL",
    );
    expect(JSON.stringify(failure?.capture?.responseEvidence)).toContain(
      "PRIVATE_PROVIDER_PARAM_SENTINEL",
    );

    expect(diagnostics).toEqual([{
      reviewId: "review-1",
      callOrdinal: 2,
      model: "gpt-6.1-terra",
      requestedTier: "auto",
      status: 400,
    }]);
    const serializedDiagnostics = JSON.stringify(diagnostics);
    expect(serializedDiagnostics).not.toContain("PRIVATE_EVIDENCE_SENTINEL");
    expect(serializedDiagnostics).not.toContain("PRIVATE_PROVIDER_MESSAGE_SENTINEL");
    expect(serializedDiagnostics).not.toContain("PRIVATE_PROVIDER_PARAM_SENTINEL");
    expect(serializedDiagnostics).not.toContain("req-safe-diagnostic");
    expect(serializedDiagnostics).not.toContain("invalid_request_error");
    expect(serializedDiagnostics).not.toContain("invalid_json_schema");
  });

  test("omits provider free text from the default console diagnostic", async () => {
    const logs: unknown[][] = [];
    const originalError = console.error;
    console.error = (...values: unknown[]) => {
      logs.push(values);
    };
    try {
      const provider = createOwnerLearningOpenAIProvider({
        apiKey: "sk-test",
        fetch: async () => new Response(JSON.stringify({
          error: {
            message: "PRIVATE_DEFAULT_LOG_MESSAGE_SENTINEL",
            type: "invalid_request_error",
            code: "invalid_json_schema",
            param: "PRIVATE_DEFAULT_LOG_PARAM_SENTINEL",
          },
        }), {
          status: 400,
          headers: {
            "content-type": "application/json",
            "x-request-id": "req-default-log",
          },
        }),
        wait: async () => undefined,
      });

      await expect(provider.invoke({
        input: { privateEvidence: "PRIVATE_DEFAULT_LOG_EVIDENCE_SENTINEL" },
        responseSchema: { type: "object" },
        diagnosticContext: { reviewId: "review-default-log", callOrdinal: 3 },
        observer,
        resumeTransport: {
          flex429Count: 0,
          nextTransportOrdinal: 1,
          nextTier: "flex",
          initialBackoffMs: 0,
        },
      })).rejects.toMatchObject({ code: "provider_error", retryable: false });
    } finally {
      console.error = originalError;
    }

    expect(logs).toEqual([[
      "[owner-learning] provider request rejected",
      JSON.stringify({
        reviewId: "review-default-log",
        callOrdinal: 3,
        model: "gpt-6.1-terra",
        requestedTier: "auto",
        status: 400,
      }),
    ]]);
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain("PRIVATE_DEFAULT_LOG_EVIDENCE_SENTINEL");
    expect(serializedLogs).not.toContain("PRIVATE_DEFAULT_LOG_MESSAGE_SENTINEL");
    expect(serializedLogs).not.toContain("PRIVATE_DEFAULT_LOG_PARAM_SENTINEL");
    expect(serializedLogs).not.toContain("req-default-log");
    expect(serializedLogs).not.toContain("invalid_request_error");
    expect(serializedLogs).not.toContain("invalid_json_schema");
  });

  test("drops structurally safe-shaped private provider identifiers", async () => {
    const diagnostics: unknown[] = [];
    const provider = createOwnerLearningOpenAIProvider({
      apiKey: "sk-test",
      onProviderError: (diagnostic) => diagnostics.push(diagnostic),
      fetch: async () => new Response(JSON.stringify({
        error: {
          message: "PRIVATE_SAFE_SHAPED_MESSAGE_SENTINEL",
          type: "PRIVATE_SAFE_SHAPED_TYPE_SENTINEL",
          code: "PRIVATE_SAFE_SHAPED_CODE_SENTINEL",
          param: "PRIVATE_SAFE_SHAPED_PARAM_SENTINEL",
        },
      }), {
        status: 400,
        headers: {
          "content-type": "application/json",
          "x-request-id": "PRIVATE_SAFE_SHAPED_REQUEST_ID_SENTINEL",
        },
      }),
      wait: async () => undefined,
    });

    await expect(provider.invoke({
      input: { privateEvidence: "PRIVATE_SAFE_SHAPED_EVIDENCE_SENTINEL" },
      responseSchema: { type: "object" },
      diagnosticContext: { reviewId: "review-safe", callOrdinal: 4 },
      observer,
      resumeTransport: {
        flex429Count: 0,
        nextTransportOrdinal: 1,
        nextTier: "flex",
        initialBackoffMs: 0,
      },
    })).rejects.toMatchObject({ code: "provider_error", retryable: false });

    expect(diagnostics).toEqual([{
      reviewId: "review-safe",
      callOrdinal: 4,
      model: "gpt-6.1-terra",
      requestedTier: "auto",
      status: 400,
    }]);
    expect(JSON.stringify(diagnostics)).not.toContain("PRIVATE_SAFE_SHAPED_");
  });

  test("reports the raw transport envelope before provider error parsing", async () => {
    const observed: unknown[] = [];
    const provider = createOwnerLearningOpenAIProvider({
      apiKey: "sk-response-observer-sentinel",
      onProviderError: () => undefined,
      fetch: async () => new Response(JSON.stringify({
        error: { message: "RAW_PROVIDER_ERROR_SENTINEL" },
      }), {
        status: 500,
        headers: { "content-type": "application/json", "x-request-id": "req-observed" },
      }),
      wait: async () => undefined,
    });

    await expect(provider.invoke({
      input: { privateEvidence: "REQUEST_INPUT_SENTINEL" },
      responseSchema: { type: "object" },
      observer,
      resumeTransport: {
        flex429Count: 0,
        nextTransportOrdinal: 1,
        nextTier: "flex",
        initialBackoffMs: 0,
      },
      async onResponseObserved(observation) {
        observed.push(observation);
      },
    })).rejects.toMatchObject({ code: "provider_error", retryable: true });

    expect(observed).toHaveLength(1);
    expect(JSON.stringify(observed[0])).toContain("RAW_PROVIDER_ERROR_SENTINEL");
    expect(observed[0]).toMatchObject({
      responseObservedAt: expect.any(String),
      responseSha256: expect.stringMatching(/^sha256:/),
      providerResponseId: null,
      redactionCredentialValues: ["sk-response-observer-sentinel"],
    });
  });

  test("retains response metadata and the cause chain when the body stream cannot be read", async () => {
    const observed: unknown[] = [];
    const bodyReadFailure = new Error("response stream failed after headers");
    const response = new Response("unused", {
      status: 502,
      headers: {
        "content-type": "application/json",
        "x-request-id": "req-body-read-failure",
      },
    });
    Object.defineProperty(response, "clone", {
      value: () => ({ text: async () => { throw bodyReadFailure; } }),
    });
    const provider = createOwnerLearningOpenAIProvider({
      apiKey: "sk-body-read-sentinel",
      fetch: async () => response,
      wait: async () => undefined,
      onProviderError: () => undefined,
    });

    let caught: unknown;
    try {
      await provider.invoke({
        input: { evidence: "BODY_READ_REQUEST_SENTINEL" },
        responseSchema: { type: "object" },
        observer,
        resumeTransport: {
          flex429Count: 0,
          nextTransportOrdinal: 1,
          nextTier: "flex",
          initialBackoffMs: 0,
        },
        async onResponseObserved(observation) {
          observed.push(observation);
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(OwnerLearningProviderError);
    expect(caught).toMatchObject({
      code: "provider_error",
      retryable: true,
      internalCode: "response_body_read_failed",
      cause: bodyReadFailure,
    });
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({
      responseObservedAt: expect.any(String),
      responseSha256: expect.stringMatching(/^sha256:/),
      responseEvidence: {
        status: 502,
        headers: expect.objectContaining({ "x-request-id": "req-body-read-failure" }),
        bodyReadError: expect.objectContaining({
          name: "Error",
          message: "response stream failed after headers",
        }),
      },
      providerResponseId: null,
    });
  });

  test("attaches the raw response capture when pre-parse persistence fails", async () => {
    const persistenceFailure = new Error("response staging database unavailable");
    const provider = createOwnerLearningOpenAIProvider({
      apiKey: "sk-persistence-capture-sentinel",
      fetch: async () => new Response(JSON.stringify({
        id: "resp-persistence-capture",
        status: "completed",
        output: [],
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      wait: async () => undefined,
    });

    let caught: unknown;
    try {
      await provider.invoke({
        input: { privateEvidence: "REQUEST_PERSISTENCE_SENTINEL" },
        responseSchema: { type: "object" },
        observer,
        resumeTransport: {
          flex429Count: 0,
          nextTransportOrdinal: 1,
          nextTier: "flex",
          initialBackoffMs: 0,
        },
        async onResponseObserved() {
          throw persistenceFailure;
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(OwnerLearningAttemptPersistenceError);
    const persistenceError = caught as OwnerLearningAttemptPersistenceError;
    expect(persistenceError.cause).toBe(persistenceFailure);
    expect(persistenceError.capture).toMatchObject({
      providerResponseId: "resp-persistence-capture",
      responseObservedAt: expect.any(String),
      responseSha256: expect.stringMatching(/^sha256:/),
      redactionCredentialValues: ["sk-persistence-capture-sentinel"],
    });
    expect(JSON.stringify(persistenceError.capture.responseEvidence))
      .toContain("resp-persistence-capture");
  });

  test("captures each raw response before Flex handling and preserves terminal receipt failures", async () => {
    let fetchCount = 0;
    const observations: unknown[] = [];
    const terminalPersistenceFailure = new Error("terminal receipt database unavailable");
    const provider = createOwnerLearningOpenAIProvider({
      apiKey: "sk-flex-capture-sentinel",
      fetch: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return new Response(JSON.stringify({ error: { message: "capacity" } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({
          id: "resp-terminal-persistence",
          status: "completed",
          service_tier: "flex",
          output: [{
            type: "message",
            content: [{ type: "output_text", text: "{}" }],
          }],
          usage: { input_tokens: 1, output_tokens: 1 },
        }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      wait: async () => undefined,
    });

    let caught: unknown;
    try {
      await provider.invoke({
        input: { evidence: "FLEX_CAPTURE_SENTINEL" },
        responseSchema: { type: "object" },
        serviceTier: "flex",
        observer: {
          async onDispatchIntent() {},
          async onTerminalOutcome(event) {
            if (event.httpStatus === 200) throw terminalPersistenceFailure;
          },
        },
        resumeTransport: {
          flex429Count: 0,
          nextTransportOrdinal: 1,
          nextTier: "flex",
          initialBackoffMs: 0,
        },
        async onResponseObserved(observation) {
          observations.push(observation);
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(observations).toHaveLength(2);
    expect(JSON.stringify(observations[0])).toContain('"status":429');
    expect(JSON.stringify(observations[1])).toContain("resp-terminal-persistence");
    expect(caught).toBeInstanceOf(OwnerLearningAttemptPersistenceError);
    const persistenceError = caught as OwnerLearningAttemptPersistenceError;
    expect(persistenceError.cause).toBe(terminalPersistenceFailure);
    expect(persistenceError.capture.providerResponseId).toBe("resp-terminal-persistence");
    expect(persistenceError.terminalOutcome).toMatchObject({
      transportOrdinal: 2,
      attemptedTier: "flex",
      httpStatus: 200,
    });
  });

  test("pins Balanced gpt-6.1-terra, medium reasoning, standard tier, no storage, strict output, and the inclusive output ceiling", async () => {
    let requestBody: Record<string, unknown> | null = null;
    const provider = createOwnerLearningOpenAIProvider({
      apiKey: "sk-test",
      fetch: async (request) => {
        requestBody = await (request as Request).json() as Record<string, unknown>;
        return new Response(JSON.stringify({
          id: "resp-test",
          object: "response",
          created_at: 1,
          model: "gpt-6.1-terra",
          status: "completed",
          service_tier: "auto",
          output: [{
            id: "msg-test",
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{
              type: "output_text",
              annotations: [],
              text: JSON.stringify({ provisionalThemes: [], selectedMomentHandles: [] }),
            }],
          }],
          usage: {
            input_tokens: 1_000,
            input_tokens_details: { cached_tokens: 200 },
            output_tokens: 500,
            output_tokens_details: { reasoning_tokens: 100 },
            total_tokens: 1_500,
          },
        }), {
          status: 200,
          headers: { "content-type": "application/json", "x-request-id": "req-test" },
        });
      },
      wait: async () => undefined,
    });

    const response = await provider.invoke({
      input: { instructions: "Review.", games: [{ gameId: "game-1" }] },
      responseSchema: { type: "object", additionalProperties: false },
      observer,
      resumeTransport: {
        flex429Count: 0,
        nextTransportOrdinal: 1,
        nextTier: "auto",
        initialBackoffMs: 0,
      },
    });

    expect(requestBody).toMatchObject({
      model: "gpt-6.1-terra",
      store: false,
      service_tier: "auto",
      max_output_tokens: 12_000,
      reasoning: { effort: "medium" },
      text: { format: { type: "json_schema", strict: true } },
    });
    expect(decodeOwnerLearningProviderOutput(response)).toEqual({
      provisionalThemes: [],
      selectedMomentHandles: [],
    });
    expect(response.effectiveTier).toBe("auto");
    expect(response.tokenReceipt).toEqual({
      inputTokens: 1_000,
      cachedInputTokens: 200,
      totalOutputTokens: 500,
      reasoningTokens: 100,
    });
    expect(response.costReceipt.costSource).toBe("estimated");
  });

  test("maps max-output incompletion to a retryable typed failure with its usage receipt", async () => {
    const provider = createOwnerLearningOpenAIProvider({
      apiKey: "sk-test",
      fetch: async () => new Response(JSON.stringify({
        id: "resp-incomplete",
        object: "response",
        created_at: 1,
        model: "gpt-6-luna",
        status: "incomplete",
        service_tier: "flex",
        incomplete_details: { reason: "max_output_tokens" },
        output: [],
        usage: { input_tokens: 100, output_tokens: 8_000, total_tokens: 8_100 },
      }), { status: 200, headers: { "content-type": "application/json" } }),
      wait: async () => undefined,
    });

    try {
      await provider.invoke({
        input: { instructions: "Review.", games: [{ gameId: "game-1" }] },
        responseSchema: { type: "object" },
        observer,
        resumeTransport: {
          flex429Count: 0,
          nextTransportOrdinal: 1,
          nextTier: "flex",
          initialBackoffMs: 0,
        },
      });
      throw new Error("expected provider failure");
    } catch (error) {
      expect(error).toBeInstanceOf(OwnerLearningProviderError);
      expect(error).toMatchObject({
        code: "output_budget_exhausted",
        retryable: true,
        tokenReceipt: { inputTokens: 100, totalOutputTokens: 8_000 },
      });
    }
  });

  test("maps the OpenAI SDK timeout to provider_timeout", async () => {
    const provider = createOwnerLearningOpenAIProvider({
      apiKey: "sk-test",
      onProviderError: () => undefined,
      fetch: async () => {
        throw new OpenAI.APIConnectionTimeoutError();
      },
      wait: async () => undefined,
    });

    await expect(provider.invoke({
      input: { instructions: "Review.", games: [{ gameId: "game-1" }] },
      responseSchema: { type: "object" },
      observer,
      resumeTransport: {
        flex429Count: 0,
        nextTransportOrdinal: 1,
        nextTier: "flex",
        initialBackoffMs: 0,
      },
    })).rejects.toMatchObject({ code: "provider_timeout", retryable: true });
  });

  test("admits the exact complete-request ceiling and guards one token above it before transmission", async () => {
    let transmissionCount = 0;
    const provider = createOwnerLearningOpenAIProvider({
      apiKey: "sk-test",
      fetch: async () => {
        transmissionCount += 1;
        return new Response(JSON.stringify({
          id: "resp-boundary",
          object: "response",
          created_at: 1,
          model: "gpt-6-luna",
          status: "completed",
          service_tier: "flex",
          output: [{
            id: "msg-boundary",
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{
              type: "output_text",
              annotations: [],
              text: "{}",
            }],
          }],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
      wait: async () => undefined,
    });
    const responseSchema = { type: "object", additionalProperties: false };
    const emptyEstimate = estimateOwnerLearningProviderCallTokens({ padding: "" }, responseSchema);
    let paddingLength = (OWNER_LEARNING_INPUT_TOKEN_LIMIT - emptyEstimate) * 4;
    let atCeiling = { padding: "x".repeat(paddingLength) };
    while (estimateOwnerLearningProviderCallTokens(atCeiling, responseSchema) < OWNER_LEARNING_INPUT_TOKEN_LIMIT) {
      paddingLength += 1;
      atCeiling = { padding: "x".repeat(paddingLength) };
    }
    while (estimateOwnerLearningProviderCallTokens(atCeiling, responseSchema) > OWNER_LEARNING_INPUT_TOKEN_LIMIT) {
      paddingLength -= 1;
      atCeiling = { padding: "x".repeat(paddingLength) };
    }
    expect(estimateOwnerLearningProviderCallTokens(atCeiling, responseSchema))
      .toBe(OWNER_LEARNING_INPUT_TOKEN_LIMIT);

    await provider.invoke({
      input: atCeiling,
      responseSchema,
      observer,
      resumeTransport: {
        flex429Count: 0,
        nextTransportOrdinal: 1,
        nextTier: "flex",
        initialBackoffMs: 0,
      },
    });
    expect(transmissionCount).toBe(1);

    let aboveCeiling = { padding: `${atCeiling.padding}x` };
    while (estimateOwnerLearningProviderCallTokens(aboveCeiling, responseSchema) <= OWNER_LEARNING_INPUT_TOKEN_LIMIT) {
      aboveCeiling = { padding: `${aboveCeiling.padding}x` };
    }
    expect(estimateOwnerLearningProviderCallTokens(aboveCeiling, responseSchema))
      .toBeGreaterThan(OWNER_LEARNING_INPUT_TOKEN_LIMIT);
    await expect(provider.invoke({
      input: aboveCeiling,
      responseSchema,
      observer,
      resumeTransport: {
        flex429Count: 0,
        nextTransportOrdinal: 1,
        nextTier: "flex",
        initialBackoffMs: 0,
      },
    })).rejects.toThrow("internal input budget invariant");
    expect(transmissionCount).toBe(1);
  });

  test("authenticates via WIF before persisting onDispatchIntent so pre-dispatch auth failures never record ambiguous dispatches", async () => {
    const prevIdp = process.env.OPENAI_IDENTITY_PROVIDER_ID;
    const prevSa = process.env.OPENAI_SERVICE_ACCOUNT_ID;
    const prevAccess = process.env.AWS_ACCESS_KEY_ID;
    const prevSecret = process.env.AWS_SECRET_ACCESS_KEY;
    const prevFetch = globalThis.fetch;
    process.env.OPENAI_IDENTITY_PROVIDER_ID = "idp_ol_test";
    process.env.OPENAI_SERVICE_ACCOUNT_ID = "sa_ol_test";
    process.env.AWS_ACCESS_KEY_ID = "ASIATEST";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    resetAwsOidcTokenCacheForTests();
    try {
      globalThis.fetch = Object.assign(
        async () => new Response("<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>", { status: 403 }),
        { preconnect: prevFetch.preconnect },
      );
      for (const tier of ["auto", "flex"] as const) {
        let dispatchIntents = 0;
        let rawCalls = 0;
        const provider = createOwnerLearningOpenAIProvider({
          fetch: async () => {
            rawCalls += 1;
            return new Response("{}", { status: 200 });
          },
          wait: async () => undefined,
        });
        await expect(provider.invoke({
          input: { instructions: "Review.", games: [{ gameId: "game-1" }] },
          responseSchema: { type: "object", additionalProperties: false },
          serviceTier: tier,
          observer: {
            async onDispatchIntent() { dispatchIntents += 1; },
            async onTerminalOutcome() {},
          },
          resumeTransport: {
            flex429Count: 0,
            nextTransportOrdinal: 1,
            nextTier: tier,
            initialBackoffMs: 0,
          },
        })).rejects.toThrow();
        expect(dispatchIntents).toBe(0);
        expect(rawCalls).toBe(0);
      }
    } finally {
      globalThis.fetch = prevFetch;
      resetAwsOidcTokenCacheForTests();
      if (prevIdp === undefined) delete process.env.OPENAI_IDENTITY_PROVIDER_ID; else process.env.OPENAI_IDENTITY_PROVIDER_ID = prevIdp;
      if (prevSa === undefined) delete process.env.OPENAI_SERVICE_ACCOUNT_ID; else process.env.OPENAI_SERVICE_ACCOUNT_ID = prevSa;
      if (prevAccess === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = prevAccess;
      if (prevSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = prevSecret;
    }
  });

  test("reconciles an unsent dispatch intent if cancellation arrives while onDispatchIntent is persisting", async () => {
    const controller = new AbortController();
    let markDispatchEntered!: () => void;
    const dispatchEntered = new Promise<void>((resolve) => { markDispatchEntered = resolve; });
    let releaseDispatchWrite!: () => void;
    const dispatchWriteGate = new Promise<void>((resolve) => { releaseDispatchWrite = resolve; });
    let rawCalls = 0;
    const terminalOutcomes: Array<{ transportOrdinal: number; httpStatus: number }> = [];

    const provider = createOwnerLearningOpenAIProvider({
      apiKey: "sk-test-cancel-during-intent",
      fetch: async () => {
        rawCalls += 1;
        return new Response("{}", { status: 200 });
      },
      wait: async () => undefined,
    });

    const invokePromise = provider.invoke({
      input: { instructions: "Review.", games: [{ gameId: "game-1" }] },
      responseSchema: { type: "object", additionalProperties: false },
      serviceTier: "auto",
      signal: controller.signal,
      observer: {
        async onDispatchIntent() {
          markDispatchEntered();
          await dispatchWriteGate;
        },
        async onTerminalOutcome(event) {
          terminalOutcomes.push({ transportOrdinal: event.transportOrdinal, httpStatus: event.httpStatus });
        },
      },
      resumeTransport: {
        flex429Count: 0,
        nextTransportOrdinal: 1,
        nextTier: "auto",
        initialBackoffMs: 0,
      },
    });

    const abortReason = new Error("SIGTERM");
    await Promise.race([
      dispatchEntered,
      invokePromise.then(
        () => { throw new Error("invokePromise resolved before onDispatchIntent"); },
        (err) => { throw new Error(`invokePromise rejected before onDispatchIntent: ${String(err)}`); },
      ),
    ]);
    controller.abort(abortReason);
    releaseDispatchWrite();

    let caught: unknown;
    try {
      await invokePromise;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(caught).not.toBeInstanceOf(OwnerLearningProviderError);
    expect(caught instanceof Error && (caught.name === "AbortError" || caught === abortReason || caught.message.includes("aborted"))).toBe(true);
    expect(rawCalls).toBe(0);
    expect(terminalOutcomes).toEqual([{ transportOrdinal: 1, httpStatus: 0 }]);
  });
});
