import type {
  ModelReasoningEffort,
  ModelRequestCapabilities,
  ProviderProfileId,
} from "./model-catalog";
import type {
  GoogleRequestServiceTier,
  OpenAIRequestServiceTier,
} from "./llm-client";
import type { ProviderAttemptAccountingFacts } from "./provider-execution";
import type { ExactStructuredOutputArtifact } from "./structured-output";

/**
 * Provider-native assistant turn items captured during an intra-turn tool step
 * so native reasoning blocks (OpenAI/xAI/Meta-Muse encrypted reasoning, Anthropic
 * signed thinking/redacted_thinking, Google Interactions thought steps, Chat Completions
 * reasoning_content) replay losslessly into the next tool-result step of the same adapter.
 */
export interface ProviderNativeAssistantTurn {
  readonly transport: string;
  readonly payload: unknown;
}

export interface ModelToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface ModelToolExchangeRecord {
  readonly round: number;
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly arguments: Record<string, unknown>;
  readonly result: string;
}

export interface ModelToolExecutor {
  readonly maxToolRounds: number;
  readonly tools: readonly ModelToolDefinition[];
  executeTool(toolName: string, rawArguments: string): Promise<string> | string;
}

/** Provider-independent message passed from gameplay to a model adapter. */
export interface ModelInvocationMessage {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  content: string | null;
  /** Image attachments are accepted only on user messages and by vision-capable models. */
  images?: readonly ModelInvocationImage[];
  /** Equivalent canonical text for optional game scene images on text-only routes. */
  imageTextContext?: string;
  name?: string;
  toolCallId?: string;
  toolCalls?: readonly ModelInvocationToolCall[];
  /** Validated assistant items from this same model route's immutable response capture. */
  continuation?: ModelAssistantContinuation;
  /** Preserved native assistant payload for lossless intra-turn tool continuation. */
  nativeAssistantTurn?: ProviderNativeAssistantTurn;
  /** Preserved reasoning text for OpenAI-compatible chat_completions tool continuation. */
  reasoningContent?: string;
}

type ResponsesAssistantItem =
  | { type: "reasoning"; id?: string; summary: unknown[]; encrypted_content: string }
  | { type: "message"; role: "assistant"; content: { type: "output_text"; text: string }[] };
type MessagesAssistantBlock = { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "text"; text: string };

export type ModelAssistantContinuation =
  | { transport: "openai.responses" | "xai.responses" | "meta-muse.responses"; model: string; items: ResponsesAssistantItem[] }
  | { transport: "anthropic.messages"; model: string; blocks: MessagesAssistantBlock[] };

export interface ModelInvocationImage {
  /** Trusted asset URL or an inline image data URL; never model-authored. */
  url: string;
  detail: "low" | "high" | "auto";
}

export interface ModelInvocationToolCall {
  id?: string;
  name: string;
  arguments: string;
}

/** Definition of the single response a decision turn must return. */
export interface DecisionSchema {
  name: string;
  description?: string;
  schema: Record<string, unknown>;
}

export type ModelInvocationResult<TStructuredValue = unknown> =
  | { kind: "text" }
  | {
      kind: "structured";
      artifact: ExactStructuredOutputArtifact<TStructuredValue>;
      /** Permit provider grammar adaptations that keep full host validation. */
      fieldBounds?: "host-validated";
    };

/** Provider-neutral request for exposing a bounded reasoning summary. */
export type ModelReasoningSummaryMode = "auto" | "concise" | "detailed";

/**
 * The semantic request owned by Agent and House code. It deliberately contains
 * no SDK request types, endpoint choice, or untyped provider-options escape
 * hatch. Adapters compile this contract independently for each manifest entry.
 */
export interface ModelInvocation<TStructuredValue = unknown> {
  messages: readonly ModelInvocationMessage[];
  /** Exact renderer-owned spans. An index scopes repeated content to one message. */
  contextSpans?: readonly { text: string; format: "text" | "json"; messageIndex?: number }[];
  /** The acting character only; House identity/instructions stay in its messages. */
  compactionCharacter?: { personality: string; backstory: string; strategy: string; currentStrategy?: string };
  result: ModelInvocationResult<TStructuredValue>;
  outputTokenLimit: number;
  /** Use itemized native input on the first call of an append-only decision. */
  appendOnly?: boolean;
  reasoning?: {
    effort?: ModelReasoningEffort;
    summary?: ModelReasoningSummaryMode;
  };
  temperature?: number;
  promptCache?: {
    key: string;
    ttl?: "30m";
  };
  /** Active function tools exposed on the current step. */
  tools?: readonly ModelToolDefinition[];
  /** Explicit tool-calling mode when `tools` is present (`"none"` preserves tool-schema KV cache on synthesis/single-shot turns). */
  toolChoice?: "auto" | "none";
  /** Bounded in-process tool executor owned by `executeModelInvocation`. */
  toolExecutor?: ModelToolExecutor;
  /** Opaque non-PII abuse-attribution ID for providers that support it (overrides runtime default). */
  safetyIdentifier?: string;
}

export interface ProviderRuntimeDescriptor {
  catalogId: string;
  providerProfileId: ProviderProfileId;
  modelId: string;
  modelCapabilities: ModelRequestCapabilities;
  reasoningPolicy: "action-policy" | ModelReasoningEffort;
  /** Copied from the frozen model record, so adaptive effort stays provider-compatible. */
  allowedReasoningEfforts?: readonly ModelReasoningEffort[];
  openAIReasoningSummary?: ModelReasoningSummaryMode;
  openAIServiceTier?: OpenAIRequestServiceTier;
  googleServiceTier?: GoogleRequestServiceTier;
  /** Default opaque non-PII abuse-attribution ID (e.g. `g_<gameId>` or `u_<hex>`). */
  safetyIdentifier?: string;
}

export interface ProviderNativeRequest {
  transport: string;
  body: unknown;
}

export interface ProviderNormalizedToolCall {
  id?: string;
  name: string;
  arguments: string;
}

export interface ProviderReasoningEvidence {
  content?: string;
  summary?: {
    mode: ModelReasoningSummaryMode;
    text: string;
    parts: readonly string[];
    outputItemIds?: readonly string[];
  };
}

/** Provider-neutral result consumed by gameplay validation and tracing. */
export interface ProviderModelOutcome {
  /** Actual adapted messages for private tracing; never contestant state. */
  invocationMessages?: readonly ModelInvocationMessage[];
  transport: string;
  nativeResponse: unknown;
  /** Ordered raw provider responses across all intra-turn tool rounds when > 1 dispatch ran. */
  nativeExchangeResponses?: readonly unknown[];
  responseId?: string;
  requestId?: string;
  text?: string;
  toolCalls: readonly ProviderNormalizedToolCall[];
  refusal?: string;
  stopReason?: string;
  status?: string;
  reasoning?: ProviderReasoningEvidence;
  accounting?: ProviderAttemptAccountingFacts;
  serviceTier?: string;
  /** Raw provider-native assistant turn for intra-turn tool continuation. */
  nativeAssistantTurn?: ProviderNativeAssistantTurn;
  /** Executed intra-turn tool calls and results for producer/owner observability. */
  toolExchangeHistory?: readonly ModelToolExchangeRecord[];
}

export interface ProviderAdapterCompatibility {
  compatible: boolean;
  reason?: string;
}

export interface ProviderAdapterDispatchOptions {
  signal?: AbortSignal;
  maxRetries: 0;
  headers: Record<string, string>;
}

export interface LlmProviderAdapter {
  readonly id: string;
  validate(
    invocation: ModelInvocation,
    runtime: ProviderRuntimeDescriptor,
  ): ProviderAdapterCompatibility;
  compile(
    invocation: ModelInvocation,
    runtime: ProviderRuntimeDescriptor,
  ): ProviderNativeRequest;
  dispatch(
    request: ProviderNativeRequest,
    options: ProviderAdapterDispatchOptions,
  ): Promise<ProviderModelOutcome>;
  classifyError(error: unknown, signal?: AbortSignal): import("./provider-execution").ProviderAttemptFailureOutcome;
}
