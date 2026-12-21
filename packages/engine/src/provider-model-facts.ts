import openai from "./openai-catalog-snapshot.json";
import katana from "./katana-catalog-snapshot.json";
import anthropic from "./anthropic-catalog-snapshot.json";
import google from "./google-catalog-snapshot.json";
import { XAI_MODEL_FACTS } from "./xai-model-facts";
import type { ModelRequestCapabilities, ModelReasoningEffort } from "./model-catalog";
import type { ModelPricing } from "./token-tracker";

/** Audited provider facts, shared by catalog resolution and cost accounting. */
export interface ProviderModelFacts {
  source: string;
  checkedAt: string;
  capabilities: ModelRequestCapabilities;
  allowedReasoningEfforts: readonly ModelReasoningEffort[];
  contextTokens: number | null;
  outputTokens: number | null;
  parameters: readonly string[];
  pricing: ModelPricing | null;
  flexPricing?: ModelPricing;
  retired?: boolean;
  deprecation?: {
    retirementDate: string;
    replacementModelId: string;
    replacementRequirement?: string;
  };
  minimumUsd?: number;
  roundingUsd?: number;
}

interface OpenAIModelRow extends Omit<ProviderModelFacts, "checkedAt" | "parameters"> {
  aliases: string[];
  checkedAt?: string;
}

const openaiRows = openai.models as Record<string, OpenAIModelRow>;
export const OPENAI_MODEL_FACTS: Readonly<Record<string, ProviderModelFacts>> = Object.fromEntries(
  Object.entries(openaiRows).flatMap(([id, row]) => [id, ...row.aliases].map(alias => [alias, {
    ...row, capabilities: { ...row.capabilities, supportsFlexProcessing: Boolean(row.flexPricing) },
    checkedAt: row.checkedAt ?? openai.checkedAt, parameters: [],
  }])),
);

export const KATANA_MODEL_FACTS: Readonly<Record<string, ProviderModelFacts>> = Object.fromEntries(
  Object.entries(katana.models).map(([id, row]) => {
    const parameters: readonly string[] = row.parameters;
    const reasoning = parameters.includes("reasoning_effort");
    return [id, {
      source: katana.source, checkedAt: "checkedAt" in row ? row.checkedAt : katana.checkedAt,
      contextTokens: row.contextTokens, outputTokens: row.outputTokens,
      parameters, pricing: row.pricing, minimumUsd: row.minimumUsd, roundingUsd: row.roundingUsd,
      allowedReasoningEfforts: reasoning ? ["low", "medium", "high"] : [],
      capabilities: {
        supportsImageInput: row.supportsImages, supportsStructuredOutput: row.supportsStructuredOutput,
        supportsTools: row.supportsTools, supportsReasoningEffort: reasoning,
        supportsToolReasoningEffort: reasoning && row.supportsTools,
        usesMaxCompletionTokens: parameters.includes("max_completion_tokens"),
        supportsTemperature: parameters.includes("temperature"),
        supportsOpenAIResponses: false, supportsPromptCacheRetention: false,
      },
    }];
  }),
);

export const ANTHROPIC_MODEL_FACTS: Readonly<Record<string, ProviderModelFacts>> = Object.fromEntries(
  Object.entries(anthropic.models).map(([id, row]) => [id, {
    source: anthropic.source, checkedAt: "checkedAt" in row ? row.checkedAt : anthropic.checkedAt,
    ...("deprecation" in row && { deprecation: row.deprecation }),
    contextTokens: row.contextTokens, outputTokens: row.outputTokens,
    pricing: row.pricing, allowedReasoningEfforts: row.adaptive ? ["low", "medium", "high"] : [],
    parameters: ["max_tokens", "output_config", "thinking", "cache_control", "tools", "tool_choice"],
    capabilities: { supportsImageInput: true, supportsStructuredOutput: true, supportsTools: true,
      supportsReasoningEffort: row.adaptive, supportsToolReasoningEffort: false,
      usesMaxCompletionTokens: false, supportsTemperature: false, supportsOpenAIResponses: false,
      supportsPromptCacheRetention: false,
      anthropic: { apiVersion: "2026-10-21", thinking: row.adaptive ? "adaptive" : "disabled" } },
  }]),
);

const museCapabilities: ModelRequestCapabilities = {
  supportsImageInput: true, supportsReasoningEffort: true, supportsToolReasoningEffort: true,
  usesMaxCompletionTokens: true, supportsTemperature: true, supportsOpenAIResponses: false,
  supportsPromptCacheRetention: false, supportsStructuredOutput: true, supportsTools: true,
};
// Meta Muse Responses accepts `tools` under implicit/explicit `"auto"` tool choice only;
// `"none"`, `"required"`, and named function choices return HTTP 400 (`invalid_request_error`),
// so `"tool_choice"` is intentionally omitted from `parameters`.
const museFacts = (id: string): ProviderModelFacts => ({
  source: id === "muse-wonder-1.0" ? "https://dev.meta.ai/docs/muse-wonder" : "https://dev.meta.ai/docs/muse-spark",
  checkedAt: "2026-11-24", capabilities: museCapabilities,
  allowedReasoningEfforts: ["low", "medium", "high"], contextTokens: 1_048_576, outputTokens: null,
  parameters: ["reasoning_effort", "temperature", "tools", "response_format"],
  pricing: id.includes("contributor") ? { inputPer1M: 0.10, cachedInputPer1M: 0.002, outputPer1M: 0.20 }
    : id.startsWith("muse-wonder") ? { inputPer1M: 4, cachedInputPer1M: 0.20, outputPer1M: 20 }
    : { inputPer1M: 1.25, cachedInputPer1M: 0.15, outputPer1M: 4.25 },
});
const museContributorFacts = (id: string, replacementModelId: string): ProviderModelFacts => ({
  ...museFacts(id),
  checkedAt: "2026-12-15",
  retired: true,
  deprecation: {
    retirementDate: "2026-12-16",
    replacementModelId,
  },
});
export const META_MODEL_FACTS: Readonly<Record<string, ProviderModelFacts>> = {
  ...Object.fromEntries(
    ["muse-spark-1.1", "muse-spark-1.2", "muse-spark-1.3", "muse-wonder-1.0"].map(id => [id, museFacts(id)]),
  ),
  // Meta announced Contributor mode ends 2026-12-16 (8:00 AM PT); standard
  // rate cards stay documented here for historical cost accounting and replays.
  "muse-spark-1.2-contributor": museContributorFacts("muse-spark-1.2-contributor", "muse-spark-1.2"),
  "muse-spark-1.3-contributor": museContributorFacts("muse-spark-1.3-contributor", "muse-spark-1.3"),
  // https://dev.meta.ai/docs/muse-ember and /docs/pricing-rate-limits#muse-ember-pricing, checked 2026-11-09.
  // Standard mode only (no Contributor variant). Requests over 200K input
  // tokens are billed in full at the long-context tier, not only past 200K.
  "muse-ember-1.0": {
    source: "https://dev.meta.ai/docs/muse-ember", checkedAt: "2026-11-09", capabilities: museCapabilities,
    allowedReasoningEfforts: ["low", "medium", "high"], contextTokens: 1_048_576, outputTokens: 524_288,
    parameters: ["reasoning_effort", "temperature", "tools", "response_format"],
    pricing: {
      inputPer1M: 0.10, cachedInputPer1M: 0.004, outputPer1M: 0.50,
      tiers: [{ minPromptTokens: 200_001, inputPer1M: 0.30, cachedInputPer1M: 0.012, outputPer1M: 1.50 }],
    },
  },
  // https://dev.meta.ai/docs/muse-ember and /docs/pricing-rate-limits, checked 2026-12-09.
  // Standard mode only (no Contributor variant). Flat pay-as-you-go pricing
  // across the full 1M context window with no long-context surcharge.
  "muse-ember-1.1": {
    source: "https://dev.meta.ai/docs/muse-ember", checkedAt: "2026-12-09", capabilities: museCapabilities,
    allowedReasoningEfforts: ["low", "medium", "high"], contextTokens: 1_048_576, outputTokens: 524_288,
    parameters: ["reasoning_effort", "temperature", "tools", "response_format"],
    pricing: {
      inputPer1M: 0.07, cachedInputPer1M: 0.002, outputPer1M: 0.35,
    },
  },
};

export const GOOGLE_MODEL_FACTS: Readonly<Record<string, ProviderModelFacts>> = Object.fromEntries(
  Object.entries(google.models).map(([id, row]) => [id, {
    source: google.source, checkedAt: "checkedAt" in row ? String(row.checkedAt) : google.checkedAt,
    contextTokens: row.contextTokens, outputTokens: row.outputTokens,
    pricing: row.pricing, ...("flexPricing" in row && row.flexPricing && { flexPricing: row.flexPricing }),
    allowedReasoningEfforts: ["low", "medium", "high"],
    parameters: ["generation_config.max_output_tokens", "generation_config.thinking_level", "generation_config.thinking_summaries", "generation_config.tool_choice", "response_format", "service_tier", "store", "system_instruction", "tools"],
    capabilities: { supportsImageInput: true, supportsStructuredOutput: true, supportsTools: true,
      supportsReasoningEffort: true, supportsToolReasoningEffort: false,
      usesMaxCompletionTokens: false, supportsTemperature: false, supportsOpenAIResponses: false,
      supportsPromptCacheRetention: false,
      supportsFlexProcessing: "flexPricing" in row && Boolean(row.flexPricing),
      google: { apiVersion: "v1", transport: "interactions", thinking: "level" } },
  }]),
);

export function providerModelFacts(provider: string, model: string): ProviderModelFacts | undefined {
  return (provider === "openai" ? OPENAI_MODEL_FACTS : provider === "katana" ? KATANA_MODEL_FACTS
    : provider === "anthropic" ? ANTHROPIC_MODEL_FACTS
    : provider === "google" ? GOOGLE_MODEL_FACTS
    : provider === "xai" ? XAI_MODEL_FACTS
    : provider === "meta-muse" ? META_MODEL_FACTS : {})[model];
}
