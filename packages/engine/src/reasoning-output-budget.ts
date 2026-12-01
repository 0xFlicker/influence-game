import type { ModelReasoningEffort } from "./model-catalog";
import type { ModelInvocation, ProviderRuntimeDescriptor } from "./model-invocation";
import { providerModelFacts } from "./provider-model-facts";

/**
 * Standardized output token floors by reasoning effort for providers whose
 * internal reasoning/thinking tokens count against the output token cap
 * (`max_output_tokens`, `max_tokens`, or `max_completion_tokens`).
 *
 * Providers only bill for tokens actually generated. Conservative per-call
 * limits (2K-8K) repeatedly caused thinking models at medium/high effort to
 * exhaust their output cap before emitting structured JSON. Always clamped to
 * each model's documented maximum `outputTokens` when known.
 */
export const REASONING_OUTPUT_TOKEN_FLOORS: Readonly<Record<ModelReasoningEffort, number>> = {
  low: 16_384,
  medium: 32_768,
  high: 65_536,
};

/** Default reasoning floor for structured calls when a reasoning model uses its provider default effort. */
export const DEFAULT_REASONING_OUTPUT_TOKEN_FLOOR = REASONING_OUTPUT_TOKEN_FLOORS.medium;

export function reasoningOutputTokenFloor(effort: ModelReasoningEffort | undefined): number {
  return effort ? REASONING_OUTPUT_TOKEN_FLOORS[effort] : REASONING_OUTPUT_TOKEN_FLOORS.low;
}

/**
 * Resolves the effective output token cap for a compiled provider request:
 * - For structured calls on reasoning-enabled routes, raises conservative caps
 *   to the standardized low/medium/high effort floor (or medium when the model
 *   reasons by default without an explicit effort override).
 * - Preserves larger caller-requested limits (for example retry escalation).
 * - Clamps to the model's documented `outputTokens` ceiling when known.
 */
export function resolveProviderOutputTokenLimit(
  invocation: Pick<ModelInvocation, "outputTokenLimit" | "result">,
  runtime: Pick<ProviderRuntimeDescriptor, "providerProfileId" | "modelId" | "modelCapabilities">,
  effort: ModelReasoningEffort | undefined,
  options: {
    /** Minimum output limit even for non-structured text calls (e.g. Meta Muse health probes). */
    minFloor?: number;
    /** Whether reasoning is active on this native request even if `effort` was omitted. */
    reasoningActive?: boolean;
  } = {},
): number {
  const documentedMax = providerModelFacts(runtime.providerProfileId, runtime.modelId)?.outputTokens;
  const maxOutput = typeof documentedMax === "number" && Number.isSafeInteger(documentedMax) && documentedMax > 0
    ? documentedMax
    : null;
  let limit = invocation.outputTokenLimit;
  if (invocation.result.kind === "structured") {
    if (effort) {
      limit = Math.max(limit, REASONING_OUTPUT_TOKEN_FLOORS[effort]);
    } else if (options.reasoningActive) {
      limit = Math.max(limit, DEFAULT_REASONING_OUTPUT_TOKEN_FLOOR);
    }
  }
  if (options.minFloor !== undefined) {
    limit = Math.max(limit, options.minFloor);
  }
  return maxOutput !== null ? Math.min(limit, maxOutput) : limit;
}
