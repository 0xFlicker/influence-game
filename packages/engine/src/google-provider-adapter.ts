import { ApiError, GoogleGenAI, type GoogleGenAIInteraction, type Interactions } from "@google/genai";
import type { LlmProviderAdapter, ModelInvocation, ProviderModelOutcome, ProviderNativeRequest, ProviderRuntimeDescriptor } from "./model-invocation";
import { resolveProviderOutputTokenLimit } from "./reasoning-output-budget";
import { classifyProviderError, type ProviderAttemptAccountingFacts, type ProviderAttemptFailureOutcome } from "./provider-execution";
import { parseProviderImageUri } from "./provider-images";
import { normalizeProviderSafetyId } from "./provider-safety-id";

type InteractionBody = Interactions.InteractionCreateParams.CreateModelInteractionParamsNonStreaming;
type InteractionNativeResponse = Omit<GoogleGenAIInteraction, "sdkHttpResponse">;

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
  "image/bmp",
  "image/tiff",
]);

class GoogleOutcomeError extends Error {
  constructor(
    readonly outcome: ProviderAttemptFailureOutcome,
    readonly nativeResponse: InteractionNativeResponse,
    readonly accounting: ProviderAttemptAccountingFacts,
    readonly requestId?: string,
  ) {
    super(outcome.message);
  }
}

function stripSdkHttpResponse(interaction: GoogleGenAIInteraction): {
  nativeResponse: InteractionNativeResponse;
  requestId?: string;
} {
  const { sdkHttpResponse, ...rest } = interaction;
  const headerId = sdkHttpResponse?.headers?.["x-request-id"]
    ?? sdkHttpResponse?.headers?.["request-id"];
  return {
    nativeResponse: rest,
    requestId: headerId || interaction.id || undefined,
  };
}

/**
 * Interactions API reports thought tokens separately from visible output tokens
 * while billing thoughts at the output token rate. Combine them into
 * `completionTokens` so shared rate-card accounting prices output + thinking once.
 */
export function googleAccounting(
  interaction: Pick<GoogleGenAIInteraction, "usage" | "service_tier">,
  requestedServiceTier?: string,
): ProviderAttemptAccountingFacts {
  const u = interaction.usage;
  if (!u) return {};
  const promptTokens = u.total_input_tokens ?? 0;
  const cachedTokens = u.total_cached_tokens ?? 0;
  const reasoningTokens = u.total_thought_tokens ?? 0;
  const visibleOutput = u.total_output_tokens ?? 0;
  const completionTokens = visibleOutput + reasoningTokens;
  const totalTokens = u.total_tokens ?? (promptTokens + completionTokens);
  const tier = interaction.service_tier ?? requestedServiceTier;
  const effectiveServiceTier = !tier || tier === "standard" ? "standard" : tier;
  return {
    usage: {
      promptTokens,
      cachedTokens,
      completionTokens,
      totalTokens,
      ...(u.total_thought_tokens !== undefined && { reasoningTokens }),
    },
    effectiveServiceTier,
  };
}

function imageContent(url: string): Interactions.ImageContent {
  const ref = parseProviderImageUri(url);
  if (ref) {
    return { type: "image", uri: url, mime_type: ref.mediaType };
  }
  if (!url.startsWith("data:")) {
    return { type: "image", uri: url };
  }
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(url);
  if (!match) throw new Error("Unsupported Google image data URL");
  const mimeType = match[1]!.toLowerCase();
  if (!SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) throw new Error("Unsupported image type");
  return { type: "image", data: match[2]!, mime_type: mimeType };
}

function interactionErrorMessage(interaction: GoogleGenAIInteraction): string {
  const messages = interaction.errors
    ?.map((entry) => entry.message?.trim() || entry.code?.trim())
    .filter((value): value is string => Boolean(value));
  return messages?.length ? messages.join("; ") : `Google interaction ${interaction.status}`;
}

function classifyInteractionFailure(interaction: GoogleGenAIInteraction): ProviderAttemptFailureOutcome {
  const message = interactionErrorMessage(interaction);
  const rawCodes = (interaction.errors ?? [])
    .map((entry) => entry.code?.trim().toLowerCase())
    .filter((code): code is string => Boolean(code));
  const errorCode = rawCodes[0];
  const combined = `${rawCodes.join(" ")} ${message}`.toLowerCase();
  if (/context|token.*exceed|exceeds.*maximum.*tokens|prompt.*too long/.test(combined)) {
    return { kind: "context_overflow", message, retryable: false, ...(errorCode && { errorCode }) };
  }
  if (/safety|policy|refus|prohibited|recitation|blocklist|spii|blocked/.test(combined)) {
    return { kind: "refusal", message, retryable: false, ...(errorCode && { errorCode }) };
  }
  if (/billing|payment required|credit balance|spend (?:limit|cap)/.test(combined)) {
    return { kind: "configuration", message: "Google billing or spend limit prevents dispatch", retryable: false, ...(errorCode && { errorCode }) };
  }
  if (/unauthenticated|permission_denied|api[_ ]key[_ ]invalid|api key not valid|unauthorized/.test(combined)) {
    return { kind: "authentication", message, retryable: false, ...(errorCode && { errorCode }) };
  }
  if (rawCodes.some((code) => /^(?:not_found|invalid_argument|unsupported|failed_precondition|out_of_range)$/.test(code))) {
    return { kind: "configuration", message, retryable: false, ...(errorCode && { errorCode }) };
  }
  if (/resource_exhausted|too_many_requests|rate[_ ]?limit|quota/.test(combined)) {
    return { kind: "rate_limit", message, retryable: true, errorCode: errorCode ?? "resource_exhausted" };
  }
  if (/deadline_exceeded|timed[_ ]?out|timeout/.test(combined)) {
    return { kind: "transport_timeout", message, retryable: true, timeoutSource: "provider", errorCode: errorCode ?? "deadline_exceeded" };
  }
  if (/unavailable|overloaded|capacity/.test(combined)) {
    return { kind: "service_error", message, retryable: true, errorCode: errorCode ?? "unavailable" };
  }
  if (/internal(?:_error)?|server_error|backend_error|aborted|cancelled/.test(combined) || interaction.status === "cancelled") {
    return { kind: "service_error", message, retryable: true, errorCode: errorCode ?? (interaction.status === "cancelled" ? "cancelled" : "internal") };
  }
  if (/not_found|invalid_argument|unsupported/.test(combined)) {
    return { kind: "configuration", message, retryable: false, ...(errorCode && { errorCode }) };
  }
  return { kind: "service_error", message, retryable: true, ...(errorCode && { errorCode }) };
}

function extractThoughtSummaries(steps: readonly Interactions.Step[]): string[] {
  const parts: string[] = [];
  for (const step of steps) {
    if (step.type !== "thought" || !Array.isArray(step.summary)) continue;
    for (const item of step.summary) {
      if (item.type === "text" && item.text?.trim()) parts.push(item.text.trim());
    }
  }
  return parts;
}

function safeGoogleArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

export class GoogleProviderAdapter implements LlmProviderAdapter {
  readonly id = "google";
  constructor(private readonly client: GoogleGenAI) {}

  validate(invocation: ModelInvocation, runtime: ProviderRuntimeDescriptor) {
    try { this.compile(invocation, runtime); return { compatible: true }; }
    catch (error) { return { compatible: false, reason: error instanceof Error ? error.message : String(error) }; }
  }

  compile(invocation: ModelInvocation, runtime: ProviderRuntimeDescriptor): ProviderNativeRequest {
    const native = runtime.modelCapabilities.google;
    if (!native || (native.apiVersion !== "v1" && native.apiVersion !== "v1beta") || native.transport !== "interactions") {
      throw new Error("Google route lacks audited native capabilities");
    }
    const steps: Interactions.Step[] = [];
    const system: string[] = [];
    for (const message of invocation.messages) {
      if (message.images?.length && (message.role !== "user" || !runtime.modelCapabilities.supportsImageInput)) {
        throw new Error("Images require a vision-capable user message");
      }
      if (message.role === "system" || message.role === "developer") {
        if (message.content) system.push(message.content);
        continue;
      }
      if (message.role === "tool") {
        const prevStepType = steps.at(-1)?.type;
        if (
          typeof message.toolCallId !== "string"
          || message.toolCallId.trim().length === 0
          || (prevStepType !== "function_call" && prevStepType !== "function_result")
        ) {
          throw new Error("Google function_result requires a preceding function_call step and call_id");
        }
        steps.push({
          type: "function_result",
          name: message.name ?? "tool",
          call_id: message.toolCallId,
          result: message.content ?? "",
        } as Interactions.Step);
        continue;
      }
      if (message.role === "user") {
        const content: Interactions.Content[] = [
          ...(message.content ? [{ type: "text" as const, text: message.content }] : []),
          ...(message.images?.map((image) => imageContent(image.url)) ?? []),
        ];
        steps.push({ type: "user_input", content });
        continue;
      }
      if (
        message.nativeAssistantTurn?.transport === "google.interactions"
        && Array.isArray(message.nativeAssistantTurn.payload)
      ) {
        steps.push(...(message.nativeAssistantTurn.payload as Interactions.Step[]));
        continue;
      }
      if (message.toolCalls?.length) {
        if (message.content) {
          steps.push({
            type: "model_output",
            content: [{ type: "text", text: message.content }],
          });
        }
        for (const [idx, call] of message.toolCalls.entries()) {
          steps.push({
            type: "function_call",
            id: call.id ?? `fc_${idx}`,
            name: call.name,
            arguments: safeGoogleArgs(call.arguments),
          } as Interactions.Step);
        }
        continue;
      }
      steps.push({
        type: "model_output",
        content: message.content ? [{ type: "text", text: message.content }] : [],
      });
    }
    const lastType = steps.at(-1)?.type;
    if (!steps.length || (lastType !== "user_input" && lastType !== "function_result")) {
      throw new Error("Google requires a final user or function_result turn; assistant prefilling is unsupported");
    }
    const effort = runtime.reasoningPolicy === "action-policy"
      ? invocation.reasoning?.effort ?? "low"
      : runtime.reasoningPolicy;
    const outputTokenLimit = resolveProviderOutputTokenLimit(
      invocation,
      runtime,
      native.thinking === "level" ? effort : undefined,
    );
    const safetyIdentifier = normalizeProviderSafetyId(invocation.safetyIdentifier ?? runtime.safetyIdentifier);
    const body: InteractionBody = {
      model: runtime.modelId,
      input: steps,
      store: false,
      stream: false,
      background: false,
      service_tier: runtime.googleServiceTier ?? "standard",
      ...(safetyIdentifier && { labels: { safety_identifier: safetyIdentifier } }),
      ...(system.length && { system_instruction: system.join("\n\n") }),
      ...(invocation.tools?.length && {
        tools: invocation.tools.map((tool) => ({
          type: "function" as const,
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        })),
      }),
      generation_config: {
        max_output_tokens: outputTokenLimit,
        ...(native.thinking === "level" && {
          thinking_level: effort,
          thinking_summaries: "auto",
        }),
        ...(invocation.tools?.length && invocation.toolChoice && {
          tool_choice: invocation.toolChoice,
        }),
      },
      ...(invocation.result.kind === "structured" && {
        response_format: {
          type: "text",
          mime_type: "application/json",
          schema: invocation.result.artifact.providerSchema,
        },
      }),
    };
    return { transport: "google.interactions", body };
  }

  async dispatch(
    request: ProviderNativeRequest,
    options: Parameters<LlmProviderAdapter["dispatch"]>[1],
  ): Promise<ProviderModelOutcome> {
    const requestBody = request.body as InteractionBody;
    const response = await this.client.interactions.create(
      { ...requestBody, automatic_continuation: false },
      {
        retries: { strategy: "none" },
        ...(options?.signal && { signal: options.signal }),
        ...(options?.headers && { headers: options.headers }),
      },
    );
    if (!response || typeof response !== "object") {
      throw new GoogleOutcomeError(
        { kind: "malformed_output", message: "Google interaction response is empty", retryable: false },
        {} as InteractionNativeResponse,
        {},
      );
    }
    const { nativeResponse, requestId } = stripSdkHttpResponse(response);
    const accounting = response.usage ? googleAccounting(response, requestBody.service_tier) : {};
    const fail = (kind: ProviderAttemptFailureOutcome["kind"], message: string, retryable = false): never => {
      throw new GoogleOutcomeError({ kind, message, retryable }, nativeResponse, accounting, requestId);
    };
    if (response.status === "failed" || response.status === "cancelled") {
      throw new GoogleOutcomeError(classifyInteractionFailure(response), nativeResponse, accounting, requestId);
    }
    if (
      response.status === "incomplete"
      || response.status === "requires_continuation"
      || response.status === "budget_exceeded"
    ) {
      fail("undecodable_structured_output", `Google interaction stopped with status ${response.status}`, true);
    }
    if (response.status !== "completed" && response.status !== "requires_action") {
      fail("malformed_output", `Unexpected Google interaction status: ${response.status}`);
    }
    if (!Array.isArray(response.steps)) {
      fail("malformed_output", "Google interaction response is missing steps");
    }
    if (!response.usage) {
      fail("malformed_output", "Google interaction response is missing usage");
    }
    if (
      response.steps.some(
        (step) =>
          step.type !== "thought"
          && step.type !== "model_output"
          && step.type !== "function_call",
      )
    ) {
      fail("malformed_output", "Unexpected Google interaction step");
    }
    const thoughtParts = extractThoughtSummaries(response.steps);
    const functionCallSteps = response.steps.filter(
      (step): step is Extract<Interactions.Step, { type: "function_call" }> =>
        step.type === "function_call",
    );
    const toolsConfigured = Array.isArray(requestBody.tools) && requestBody.tools.length > 0;
    if (functionCallSteps.length > 0) {
      if (!toolsConfigured) {
        fail("malformed_output", "Unexpected Google function_call step when no tools were configured");
      }
      const toolCalls = functionCallSteps.map((step, idx) => ({
        id: step.id ?? `fc_${idx}`,
        name: step.name ?? "",
        arguments: JSON.stringify(step.arguments ?? {}),
      }));
      return {
        transport: request.transport,
        nativeResponse,
        responseId: response.id,
        ...(requestId && { requestId }),
        toolCalls,
        stopReason: response.status,
        accounting,
        serviceTier: accounting.effectiveServiceTier,
        nativeAssistantTurn: {
          transport: request.transport,
          payload: response.steps,
        },
        ...(thoughtParts.length && {
          reasoning: {
            summary: {
              mode: "auto",
              text: thoughtParts.join("\n\n"),
              parts: thoughtParts,
            },
          },
        }),
      };
    }
    const texts: string[] = [];
    for (const step of response.steps) {
      if (step.type !== "model_output") continue;
      for (const part of step.content ?? []) {
        if (part.type !== "text") return fail("malformed_output", "Unexpected Google non-text response block");
        if (part.text) texts.push(part.text);
      }
    }
    const text = texts.join("").trim();
    if (!text) {
      fail("empty_output", "Expected a complete Google text response");
    }
    return {
      transport: request.transport,
      nativeResponse,
      responseId: response.id,
      ...(requestId && { requestId }),
      text,
      toolCalls: [],
      stopReason: response.status,
      accounting,
      serviceTier: accounting.effectiveServiceTier,
      ...(thoughtParts.length && {
        reasoning: {
          summary: {
            mode: "auto",
            text: thoughtParts.join("\n\n"),
            parts: thoughtParts,
          },
        },
      }),
    };
  }

  classifyError(error: unknown, signal?: AbortSignal): ProviderAttemptFailureOutcome {
    if (error instanceof GoogleOutcomeError) return error.outcome;
    if (!signal?.aborted) {
      const status = error instanceof ApiError
        ? error.status
        : typeof (error as { status?: unknown })?.status === "number"
          ? (error as { status: number }).status
          : typeof (error as { statusCode?: unknown })?.statusCode === "number"
            ? (error as { statusCode: number }).statusCode
            : undefined;
      const message = error instanceof Error ? error.message : String(error);
      if (
        (status === 400 || status === 413)
        && /input token count.*exceeds|exceeds (?:the )?maximum number of tokens|maximum context length|context window/i.test(message)
      ) {
        return { kind: "context_overflow", message, retryable: false, ...(status !== undefined && { httpStatus: status }) };
      }
      if (status === 401 || status === 403 || /api[_ ]key[_ ]invalid|api key not valid/i.test(message)) {
        return { kind: "authentication", message, retryable: false, ...(status !== undefined && { httpStatus: status }) };
      }
      if (status === 402 || /billing|payment required|credit balance|spend (?:limit|cap)/i.test(message)) {
        return { kind: "configuration", message: "Google billing or spend limit prevents dispatch", retryable: false, ...(status !== undefined && { httpStatus: status }) };
      }
      if (status === 404) {
        return { kind: "configuration", message: "Google model is unavailable", retryable: false, httpStatus: status };
      }
      if (status === 400 && /response_format|schema|thinking_level|thinking_summaries|service_tier|generation_config/i.test(message)) {
        return { kind: "configuration", message, retryable: false, httpStatus: status };
      }
      if (status === 429) {
        return { kind: "rate_limit", message, retryable: true, httpStatus: status };
      }
      if (status === 503) {
        return { kind: "service_error", message, retryable: true, httpStatus: status };
      }
    }
    return classifyProviderError(error, signal);
  }
}
