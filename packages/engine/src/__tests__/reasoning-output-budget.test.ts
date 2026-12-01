import { describe, expect, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import { AnthropicProviderAdapter } from "../anthropic-provider-adapter";
import { GoogleProviderAdapter } from "../google-provider-adapter";
import { modelCatalogEntryById } from "../model-catalog";
import type { ModelInvocation, ProviderRuntimeDescriptor } from "../model-invocation";
import {
  compileChatCompletionsRequest,
  compileOpenAIResponsesRequest,
} from "../provider-adapters";
import {
  REASONING_OUTPUT_TOKEN_FLOORS,
  resolveProviderOutputTokenLimit,
} from "../reasoning-output-budget";
import { createExactStructuredOutputArtifact } from "../structured-output";

const artifact = createExactStructuredOutputArtifact<{ ok: boolean }, { ok: boolean }>({
  action: "reasoning-budget.fixture.v1",
  name: "fixture",
  schema: {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  },
  decodeProviderPayload: (v) => ({ status: "valid", value: v as { ok: boolean } }),
  decodeAcceptedValue: (v) => ({ status: "valid", value: v as { ok: boolean } }),
});

const structured = (outputTokenLimit = 4_096, effort?: "low" | "medium" | "high"): ModelInvocation => ({
  messages: [{ role: "user", content: "Decide." }],
  result: { kind: "structured", artifact },
  outputTokenLimit,
  ...(effort && { reasoning: { effort } }),
});

function descriptor(catalogId: string, reasoningPolicy: ProviderRuntimeDescriptor["reasoningPolicy"]): ProviderRuntimeDescriptor {
  const entry = modelCatalogEntryById(catalogId);
  if (!entry) throw new Error(`Missing ${catalogId}`);
  return {
    catalogId: entry.id,
    providerProfileId: entry.providerProfileId,
    modelId: entry.modelId,
    modelCapabilities: entry.capabilities,
    reasoningPolicy,
    allowedReasoningEfforts: entry.allowedReasoningEfforts,
  };
}

describe("standardized reasoning output token floors", () => {
  test("Google Interactions applies low/medium/high floors and clamps to model max outputTokens", () => {
    const adapter = new GoogleProviderAdapter(new GoogleGenAI({ apiKey: "fixture" }));
    const neonLow = adapter.compile(structured(8_192), descriptor("google:gemini-4-neon", "low")).body as {
      generation_config: { max_output_tokens: number; thinking_level: string };
    };
    const neonMedium = adapter.compile(structured(8_192), descriptor("google:gemini-4-neon", "medium")).body as {
      generation_config: { max_output_tokens: number; thinking_level: string };
    };
    const neonHigh = adapter.compile(structured(8_192), descriptor("google:gemini-4-neon", "high")).body as {
      generation_config: { max_output_tokens: number; thinking_level: string };
    };
    const carbonHigh = adapter.compile(structured(8_192), descriptor("google:gemini-4-carbon", "high")).body as {
      generation_config: { max_output_tokens: number; thinking_level: string };
    };

    expect(neonLow.generation_config.max_output_tokens).toBe(REASONING_OUTPUT_TOKEN_FLOORS.low);
    expect(neonMedium.generation_config.max_output_tokens).toBe(REASONING_OUTPUT_TOKEN_FLOORS.medium);
    expect(neonHigh.generation_config.max_output_tokens).toBe(REASONING_OUTPUT_TOKEN_FLOORS.high);
    // gemini-4-carbon documented outputTokens is 32,768; never exceed the provider ceiling.
    expect(carbonHigh.generation_config.max_output_tokens).toBe(32_768);
  });

  test("Anthropic adaptive thinking applies low/medium/high floors and clamps to model max", () => {
    const adapter = new AnthropicProviderAdapter(new Anthropic({ apiKey: "fixture" }));
    const opusHigh = adapter.compile(structured(4_096), descriptor("anthropic:claude-opus-4-6", "high")).body as { max_tokens: number };
    const haikuHigh = adapter.compile(structured(4_096), descriptor("anthropic:claude-haiku-5-5", "high")).body as { max_tokens: number };
    const haikuMedium = adapter.compile(structured(4_096), descriptor("anthropic:claude-haiku-5-5", "medium")).body as { max_tokens: number };
    const opusClamped = adapter.compile(structured(200_000), descriptor("anthropic:claude-opus-4-6", "high")).body as { max_tokens: number };

    expect(opusHigh.max_tokens).toBe(65_536);
    expect(haikuHigh.max_tokens).toBe(65_536);
    expect(haikuMedium.max_tokens).toBe(32_768);
    expect(opusClamped.max_tokens).toBe(128_000);
  });

  test("OpenAI Responses applies low/medium/high floors and preserves retry escalation up to 128K ceiling", () => {
    const low = compileOpenAIResponsesRequest(structured(4_096), descriptor("openai:gpt-6-luna", "low"));
    const medium = compileOpenAIResponsesRequest(structured(4_096), descriptor("openai:gpt-6-luna", "medium"));
    const high = compileOpenAIResponsesRequest(structured(4_096), descriptor("openai:gpt-6-luna", "high"));
    const escalated = compileOpenAIResponsesRequest(structured(98_304), descriptor("openai:gpt-6-luna", "high"));
    const clamped = compileOpenAIResponsesRequest(structured(200_000), descriptor("openai:gpt-6-luna", "high"));

    expect(low.max_output_tokens).toBe(16_384);
    expect(medium.max_output_tokens).toBe(32_768);
    expect(high.max_output_tokens).toBe(65_536);
    expect(escalated.max_output_tokens).toBe(98_304);
    expect(clamped.max_output_tokens).toBe(128_000);
  });

  test("text health probes keep their explicit small outputTokenLimit without bloating budgets", () => {
    const probe: ModelInvocation = {
      messages: [{ role: "user", content: "Reply with OK." }],
      result: { kind: "text" },
      outputTokenLimit: 2_048,
    };
    const googleAdapter = new GoogleProviderAdapter(new GoogleGenAI({ apiKey: "fixture" }));
    const googleProbe = googleAdapter.compile(probe, descriptor("google:gemini-4-neon", "low")).body as {
      generation_config: { max_output_tokens: number };
    };
    const openaiProbe = compileOpenAIResponsesRequest(
      { ...probe, outputTokenLimit: 16 },
      descriptor("openai:gpt-6-luna", "low"),
    );
    const nonReasoningChat = compileChatCompletionsRequest(structured(1_024), {
      catalogId: "lm-studio:test-local",
      providerProfileId: "lm-studio",
      modelId: "test-local",
      modelCapabilities: {
        supportsImageInput: false,
        supportsReasoningEffort: false,
        supportsToolReasoningEffort: false,
        usesMaxCompletionTokens: false,
        supportsTemperature: true,
        supportsOpenAIResponses: false,
        supportsPromptCacheRetention: false,
        supportsStructuredOutput: true,
        supportsTools: true,
      },
      reasoningPolicy: "action-policy",
    });

    expect(googleProbe.generation_config.max_output_tokens).toBe(2_048);
    expect(openaiProbe.max_output_tokens).toBe(16);
    expect(nonReasoningChat.max_tokens).toBe(1_024);
    expect(resolveProviderOutputTokenLimit(probe, descriptor("google:gemini-4-neon", "high"), "high")).toBe(2_048);
  });
});
