import { parseProviderImageUri } from "./provider-images";
import { normalizeProviderSafetyId } from "./provider-safety-id";
import { providerDeadlineSignal, requestDeadlineError } from "./provider-deadline";
import { compactionOrientation, compactInvocation, contextSourceHash, contextComponentHashes, contextSummaryArtifact, ContextSourceConflictError, CONTEXT_SUMMARY_INSTRUCTIONS, CONTEXT_MAX_REVISIONS } from "./context-adaptation";
import { audioDeliveryGuidance } from "./audio-delivery";
import { THINKING_CONTENT_GUIDANCE } from "./thinking-guidance";
import type OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import { AnthropicProviderAdapter } from "./anthropic-provider-adapter";
import { claudeEnumSchema } from "./anthropic-output-schema";
import { GoogleProviderAdapter } from "./google-provider-adapter";
import { providerModelFacts } from "./provider-model-facts";
import { resolveProviderOutputTokenLimit } from "./reasoning-output-budget";
import { DEFAULT_LM_STUDIO_TIMEOUT_MS } from "./local-inference";
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import type {
  Response as OpenAIResponse,
  ResponseCreateParamsNonStreaming,
} from "openai/resources/responses/responses";
import type { LlmProviderRuntime } from "./llm-client";
import type {
  LlmProviderAdapter,
  ModelInvocation,
  ModelInvocationMessage,
  ModelToolExchangeRecord,
  ProviderModelOutcome,
  ProviderNativeRequest,
  ProviderNormalizedToolCall,
  ProviderReasoningEvidence,
  ProviderRuntimeDescriptor,
} from "./model-invocation";

import {
  exactStructuredOutputRegistry,
  formatLengthRepairAssistantMessage,
  formatLengthRepairFollowUp,
  type ExactStructuredOutputResult,
} from "./structured-output";
import {
  ProviderUnavailableError,
  classifyChatCompletionTerminalOutcome,
  classifyProviderError,
  classifyResponsesTerminalOutcome,
  mergeProviderAccounting,
  type ProviderAttemptAccountingFacts,
  type ProviderAttemptRecord,
  type LengthFeedback,
  type ProviderAttemptFailureOutcome,
  type ProviderCandidateValidation,
  type ProviderLogicalCallExecution,
  type ProviderManifestCallResult,
} from "./provider-execution";

interface AdapterBackedRuntime extends ProviderRuntimeDescriptor {
  adapter: LlmProviderAdapter;
  prepareAuth?: (signal?: AbortSignal) => Promise<void>;
}

/** A default for authored prose, not a language detector or an output rejection rule. */
export const OUTPUT_LANGUAGE_GUIDANCE = "Respond primarily in English, including speech, thinking, explanations and summaries. Brief phrases in other languages are fine when natural to the character or context. Preserve proper names, quoted source text, IDs and the required structured response format.";

export interface ExecuteModelInvocationOptions<TValue, TStructuredValue = unknown> {
  call: ProviderLogicalCallExecution;
  runtimes: readonly LlmProviderRuntime[];
  invocation:
    | ModelInvocation<TStructuredValue>
    | (() => ModelInvocation<TStructuredValue>);
  maxAttempts: number;
  /** Extra bounded turns granted when an attempt fails solely due to field length overage. Defaults to 1. */
  maxLengthRepairAttempts?: number;
  cancellationSignal?: AbortSignal;
  requestSignalFactory?: () => AbortSignal | undefined;
  beforeDispatch?(): Promise<void>;
  /** Current-attempt repairs only. Completed tool turns belong in invocation.messages for hashing and compaction. */
  attemptRepairs?(contextRevision: number): readonly ModelInvocationMessage[];
  validate(
    outcome: ProviderModelOutcome,
    structuredValue: TStructuredValue | undefined,
  ): ProviderCandidateValidation<TValue>;
  validateSemantic?(value: TValue): Promise<ProviderCandidateValidation<TValue>>;
  onRetry?(record: ProviderAttemptRecord): Promise<void> | void;
  onContextSummary?(outcome: ProviderModelOutcome, runtime: LlmProviderRuntime): void;
}

export interface ModelInvocationExecutionResult<TValue>
  extends ProviderManifestCallResult<TValue> {
  /** Present only for a newly dispatched accepted attempt, never durable replay. */
  liveOutcome?: ProviderModelOutcome;
}

/** Adapt optional scene attachments without changing frozen context authority. */
export function withModelImageContext<T>(invocation: ModelInvocation<T>, runtime: ProviderRuntimeDescriptor): ModelInvocation<T> {
  if (runtime.modelCapabilities.supportsImageInput) return invocation;
  return { ...invocation, messages: invocation.messages.map(message => {
    if (message.imageTextContext === undefined) return message;
    const { images: _images, imageTextContext, ...textMessage } = message;
    return { ...textMessage, content: imageTextContext };
  }) };
}

/**
 * Execute one semantic invocation through the sealed manifest. Every entry
 * compiles and dispatches through its own adapter; no native request is reused
 * or rewritten for another provider.
 */
export async function executeModelInvocation<TValue, TStructuredValue = unknown>(
  options: ExecuteModelInvocationOptions<TValue, TStructuredValue>,
): Promise<ModelInvocationExecutionResult<TValue>> {
  const withOutputGuidance = (value: ModelInvocation<TStructuredValue>): ModelInvocation<TStructuredValue> => {
    const artifact = value.result.kind === "structured" ? value.result.artifact : undefined;
    const policy = artifact?.audioDelivery;
    const properties = artifact?.schema.properties;
    const hasThinking = properties !== null && typeof properties === "object" && Object.hasOwn(properties, "thinking");
    const messages = [...value.messages];
    const index = messages.findIndex(message => message.role === "system");
    const existingSystem = index >= 0 && typeof messages[index]!.content === "string" ? messages[index]!.content : "";
    const deliveryGuidance = policy ? audioDeliveryGuidance(policy.nighttime) : "";
    const guidance = [
      !existingSystem.includes(OUTPUT_LANGUAGE_GUIDANCE) ? OUTPUT_LANGUAGE_GUIDANCE : "",
      deliveryGuidance && !existingSystem.includes(deliveryGuidance) ? deliveryGuidance : "",
      hasThinking && !existingSystem.includes(THINKING_CONTENT_GUIDANCE) ? THINKING_CONTENT_GUIDANCE : "",
    ].filter(Boolean).join("\n\n");
    if (!guidance) return value;
    if (index < 0) messages.unshift({ role: "system", content: guidance });
    else messages[index] = { ...messages[index]!, content: [messages[index]!.content, guidance].filter(Boolean).join("\n\n") };
    return { ...value, messages };
  };
  // Capture renderer-owned spans before the first await; House/agents may prepare another call concurrently.
  const initialInvocation = typeof options.invocation === "function" ? options.invocation() : options.invocation;
  const contextSpans = initialInvocation.contextSpans?.map(span => ({ ...span }));
  const compactionCharacter = initialInvocation.compactionCharacter && { ...initialInvocation.compactionCharacter };
  const compiledByAttempt = new Map<string, {
    invocation: ModelInvocation<TStructuredValue>;
    request: ProviderNativeRequest;
  }>();
  const invocationByOutcome = new WeakMap<object, {
    invocation: ModelInvocation<TStructuredValue>;
  }>();
  let liveAcceptedOutcome: ProviderModelOutcome | undefined;
  let latestLengthFeedback: LengthFeedback | undefined = await options.call.readLengthFeedback();
  let replayInvocation: ModelInvocation<TStructuredValue> | undefined;
  const validateOutcome = (outcome: ProviderModelOutcome, semanticCall: ModelInvocation<TStructuredValue>, live: boolean): ProviderCandidateValidation<TValue> => {
    if (semanticCall.result.kind !== "structured") {
      const validation = options.validate(outcome, undefined);
      if (live && validation.status === "usable") liveAcceptedOutcome = outcome;
      return validation;
    }
    const terminalFailure = structuredTerminalFailure(outcome);
    if (terminalFailure) return terminalFailure;
    const decoded = exactStructuredOutputRegistry.decodeJsonDocument(semanticCall.result.artifact, outcome.text!);
    if (decoded.status === "invalid") {
      const validation = structuredValidationFailure(decoded);
      if ("feedback" in validation && validation.feedback) latestLengthFeedback = validation.feedback;
      return validation;
    }
    const validation = options.validate(outcome, decoded.value);
    if (validation.status === "unusable" && validation.feedback) latestLengthFeedback = validation.feedback;
    if (live && validation.status === "usable") liveAcceptedOutcome = outcome;
    return validation.status === "usable" && decoded.audioDelivery ? { ...validation, audioDelivery: decoded.audioDelivery } : validation;
  };
  const result = await options.call.executeManifest<ProviderModelOutcome, TValue>({
    ...(options.beforeDispatch && { beforeDispatch: options.beforeDispatch }),
    entries: options.runtimes.map((runtime) => {
      const adapterRuntime = runtime as AdapterBackedRuntime;
      const invocation = () => ({ ...(typeof options.invocation === "function" ? options.invocation() : options.invocation), contextSpans, compactionCharacter });
      // Repair turns append the prior assistant draft and a concise user follow-up
      // instead of mutating system/instructions so every provider keeps its prefix cache hot.
      const withRepair = (base: ModelInvocation<TStructuredValue>): ModelInvocation<TStructuredValue> => latestLengthFeedback
        ? {
            ...base,
            messages: [
              ...base.messages,
              { role: "assistant" as const, content: formatLengthRepairAssistantMessage(latestLengthFeedback) },
              { role: "user" as const, content: formatLengthRepairFollowUp(latestLengthFeedback) },
            ],
          }
        : base;
      let current: ModelInvocation<TStructuredValue> | undefined;
      let context: import("./provider-execution").ProviderContextIdentity | undefined;
      const withAttemptRepairs = (base: ModelInvocation<TStructuredValue>): ModelInvocation<TStructuredValue> => {
        const messages = options.attemptRepairs?.(context?.revision ?? 0);
        return messages?.length ? { ...base, messages: [...base.messages, ...messages] } : base;
      };
      const prepare = async () => {
        const original = invocation();
        current = original;
        if (options.call.coordinate.semantic.kind === "context_compaction") {
          const attempts = await options.call.readContextAttempts();
          if (attempts.some(attempt => attempt.catalogId === runtime.catalogId && attempt.outcome === "context_overflow")) {
            throw new ProviderUnavailableError("Summary chunk previously exceeded this model's context", "context_overflow");
          }
          return;
        }
        if (!original.contextSpans?.length) return;
        const sourceHash = contextSourceHash(original);
        const attempts = await options.call.readContextAttempts();
        if (attempts.some(attempt => attempt.sourceHash !== sourceHash)) {
          throw new ContextSourceConflictError([...new Set(attempts.map(attempt => attempt.sourceHash))], sourceHash, contextComponentHashes(original));
        }
        const revision = attempts.reduce((value, attempt) => Math.max(value, attempt.revision + (attempt.catalogId === runtime.catalogId && attempt.outcome === "context_overflow" ? 1 : 0)), 0);
        if (revision > CONTEXT_MAX_REVISIONS) throw new ProviderUnavailableError("Context adaptation exhausted", "context_overflow");
        context = {
          sourceHash,
          revision,
          maxAttempts: Math.max(1, Math.floor(options.maxAttempts)),
        };
        if (!revision) return;
        const orientation = compactionOrientation(original, options.call);
        current = await compactInvocation({ invocation: original, call: options.call, sourceHash, revision,
          summarize: async (call, text, maxCharacters) => {
            const artifact = contextSummaryArtifact(maxCharacters);
            const result = await executeModelInvocation({ call, runtimes: options.runtimes, maxAttempts: 2,
              cancellationSignal: options.cancellationSignal, requestSignalFactory: options.requestSignalFactory,
              invocation: { messages: [{ role: "system", content: CONTEXT_SUMMARY_INSTRUCTIONS },
                { role: "user", content: JSON.stringify({ orientation, source: text, maxCharacters }) }],
                result: { kind: "structured", artifact }, outputTokenLimit: 2048, reasoning: { effort: "low" } },
              validate: (_outcome, value) => value ? { status: "usable", value } : { status: "unusable", kind: "malformed_output", message: "Missing context summary" },
            });
            if (result.liveOutcome) options.onContextSummary?.(result.liveOutcome, options.runtimes[result.manifestPosition]!);
            return result.value.summary;
          },
        });
      };
      const canControlToolChoice = supportsRuntimeToolChoice(adapterRuntime);
      const withActiveTools = (
        base: ModelInvocation<TStructuredValue>,
      ): ModelInvocation<TStructuredValue> => {
        if (!adapterRuntime.modelCapabilities.supportsTools) {
          if (!base.tools && !base.toolChoice && !base.toolExecutor) return base;
          const { tools: _tools, toolChoice: _toolChoice, toolExecutor: _toolExecutor, ...withoutTools } = base;
          return withoutTools;
        }
        if (base.toolExecutor && base.toolExecutor.tools.length > 0 && !base.tools) {
          if (base.toolExecutor.maxToolRounds > 0) {
            return { ...base, tools: base.toolExecutor.tools };
          }
          return canControlToolChoice
            ? { ...base, tools: base.toolExecutor.tools, toolChoice: "none" }
            : base;
        }
        return base;
      };
      const compile = (attemptOrdinal: number): ProviderNativeRequest => {
        // Thinking style and delivery policy guide this attempt, like length repair.
        // It must not change the frozen gameplay context hash during recovery.
        const semanticCall = withActiveTools(
          withRepair(withAttemptRepairs(withOutputGuidance(withModelImageContext(current ?? invocation(), adapterRuntime)))),
        );
        const prepared = adapterRuntime.adapter.compile(
          semanticCall,
          adapterRuntime,
        );
        compiledByAttempt.set(`${runtime.catalogId}:${attemptOrdinal}`, {
          invocation: semanticCall,
          request: prepared,
        });
        return prepared;
      };
      return {
        catalogId: runtime.catalogId,
        beforeAttempt: async () => {
          await prepare();
          if (adapterRuntime.prepareAuth) {
            try {
              await adapterRuntime.prepareAuth(options.cancellationSignal);
            } catch (error) {
              if (options.cancellationSignal?.aborted) {
                options.cancellationSignal.throwIfAborted();
              }
              throw new ProviderUnavailableError(
                error instanceof Error ? error.message : "Provider authentication failed before dispatch",
                "authentication",
              );
            }
          }
        },
        contextIdentity: () => {
          if (!context) return undefined;
          const repairAllowance = Math.max(0, Math.floor(options.maxLengthRepairAttempts ?? 1));
          return latestLengthFeedback && repairAllowance > 0
            ? { ...context, maxLengthRepairAttempts: repairAllowance }
            : context;
        },
        adaptContext: options.call.coordinate.semantic.kind !== "context_compaction" && Boolean(invocation().contextSpans?.length),
        compatibility: () =>
          adapterRuntime.adapter.validate(
            withActiveTools(withModelImageContext(invocation(), adapterRuntime)),
            adapterRuntime,
          ),
        preparedRequest: (attemptOrdinal) => {
          const prepared = compile(attemptOrdinal);
          return {
            transport: prepared.transport,
            providerProfileId: runtime.providerProfileId,
            catalogId: runtime.catalogId,
            model: runtime.modelId,
            body: prepared.body,
          };
        },
        maxAttempts: options.maxAttempts,
        ...(options.maxLengthRepairAttempts !== undefined && {
          maxLengthRepairAttempts: options.maxLengthRepairAttempts,
        }),
        dispatch: async ({ attemptOrdinal, requestOptions, serviceTier, checkpoint, reserveContinuation }) => {
          const key = `${runtime.catalogId}:${attemptOrdinal}`;
          const compiled = compiledByAttempt.get(key);
          const initialSemanticCall =
            compiled?.invocation
            ?? withActiveTools(
              withRepair(withAttemptRepairs(withOutputGuidance(withModelImageContext(current ?? invocation(), adapterRuntime)))),
            );
          const initialPrepared = compiled?.request ?? adapterRuntime.adapter.compile(
            initialSemanticCall,
            adapterRuntime,
          );
          compiledByAttempt.delete(key);

          const dispatchOnce = async (prepared: ProviderNativeRequest): Promise<ProviderModelOutcome> => {
            const dispatched = serviceTier
              ? { ...prepared, body: { ...(prepared.body as Record<string, unknown>), service_tier: serviceTier } }
              : prepared;
            const isGoogleFlexDispatch = runtime.providerProfileId === "google"
              && (dispatched.body as Record<string, unknown> | null)?.service_tier === "flex";
            const requestSignal = runtime.providerProfileId === "lm-studio"
              ? providerDeadlineSignal(runtime.localRequestTimeoutMs ?? DEFAULT_LM_STUDIO_TIMEOUT_MS)
              : options.requestSignalFactory?.()
                ?? (isGoogleFlexDispatch ? providerDeadlineSignal(300_000) : undefined);
            return adapterRuntime.adapter.dispatch(dispatched, {
              ...requestOptions,
              ...((requestOptions.signal || requestSignal) && {
                signal: requestOptions.signal && requestSignal
                  ? AbortSignal.any([requestOptions.signal, requestSignal])
                  : requestOptions.signal ?? requestSignal,
              }),
            }).catch(error => {
              if (!options.cancellationSignal?.aborted) throw requestDeadlineError(requestSignal, error) ?? error;
              throw error;
            });
          };

          let outcome = await dispatchOnce(initialPrepared);
          let latestSemanticCall = initialSemanticCall;
          const toolExecutor = initialSemanticCall.toolExecutor;

          if (
            toolExecutor
            && toolExecutor.maxToolRounds > 0
            && toolExecutor.tools.length > 0
            && outcome.toolCalls.length > 0
          ) {
            const workingMessages: ModelInvocationMessage[] = [...initialSemanticCall.messages];
            const toolExchangeHistory: ModelToolExchangeRecord[] = [];
            const nativeExchangeResponses: unknown[] = [outcome.nativeResponse];
            const hasCompleteRoundUsage = (acct?: ProviderAttemptAccountingFacts): boolean =>
              Boolean(
                acct?.usage
                  && acct.usage.promptTokens !== undefined
                  && acct.usage.completionTokens !== undefined
                  && !acct.partialUsage,
              );
            let accumulatedAccounting = outcome.accounting;
            let allDispatchedRoundsHaveUsage = hasCompleteRoundUsage(outcome.accounting);
            let accumulatedReasoning = outcome.reasoning;
            let toolRound = 0;

            while (outcome.toolCalls.length > 0 && toolRound < toolExecutor.maxToolRounds) {
              toolRound += 1;
              await checkpoint({
                round: toolRound,
                ...(accumulatedAccounting && { accounting: accumulatedAccounting }),
                ...(outcome.requestId && { requestId: outcome.requestId }),
              });
              workingMessages.push({
                role: "assistant",
                content: outcome.text ?? null,
                toolCalls: outcome.toolCalls,
                ...(outcome.nativeAssistantTurn && {
                  nativeAssistantTurn: outcome.nativeAssistantTurn,
                }),
                ...(outcome.reasoning?.content && {
                  reasoningContent: outcome.reasoning.content,
                }),
              });

              let continuationDispatched = false;
              try {
                for (const [callIdx, callItem] of outcome.toolCalls.entries()) {
                  const callId = callItem.id ?? `call_${toolRound}_${callIdx}`;
                  const toolResult = await Promise.resolve(
                    toolExecutor.executeTool(callItem.name, callItem.arguments),
                  );
                  let parsedArgs: Record<string, unknown> = {};
                  try {
                    const raw = JSON.parse(callItem.arguments) as unknown;
                    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
                      parsedArgs = raw as Record<string, unknown>;
                    }
                  } catch {
                    parsedArgs = {};
                  }
                  toolExchangeHistory.push({
                    round: toolRound,
                    toolCallId: callId,
                    toolName: callItem.name,
                    arguments: parsedArgs,
                    result: toolResult,
                  });
                  workingMessages.push({
                    role: "tool",
                    content: toolResult,
                    name: callItem.name,
                    toolCallId: callId,
                  });
                }

                // On the final permitted tool round, keep `tools` attached with `toolChoice: "none"`
                // when the route supports `tool_choice` so the provider must emit the strict structured
                // JSON decision without invalidating the `[instructions + tools]` KV cache prefix.
                // Routes whose documented parameters omit `tool_choice` fall back to omitting `tools`.
                const allowMoreTools = toolRound < toolExecutor.maxToolRounds;
                const { tools: _prevTools, toolChoice: _prevChoice, ...withoutTools } = initialSemanticCall;
                latestSemanticCall = {
                  ...withoutTools,
                  messages: [...workingMessages],
                  ...(allowMoreTools
                    ? { tools: toolExecutor.tools }
                    : canControlToolChoice
                      ? { tools: toolExecutor.tools, toolChoice: "none" as const }
                      : {}),
                };
                const nextPrepared = adapterRuntime.adapter.compile(
                  latestSemanticCall,
                  adapterRuntime,
                );
                await reserveContinuation?.({
                  round: toolRound,
                  preparedRequest: {
                    transport: nextPrepared.transport,
                    providerProfileId: runtime.providerProfileId,
                    catalogId: runtime.catalogId,
                    model: runtime.modelId,
                    body: nextPrepared.body,
                  },
                });
                continuationDispatched = true;
                const nextOutcome = await dispatchOnce(nextPrepared);
                nativeExchangeResponses.push(nextOutcome.nativeResponse);
                allDispatchedRoundsHaveUsage =
                  allDispatchedRoundsHaveUsage && hasCompleteRoundUsage(nextOutcome.accounting);
                accumulatedAccounting = mergeProviderAccounting(
                  accumulatedAccounting,
                  nextOutcome.accounting,
                );
                if (accumulatedAccounting && !allDispatchedRoundsHaveUsage) {
                  accumulatedAccounting = { ...accumulatedAccounting, partialUsage: true };
                }
                accumulatedReasoning = mergeProviderReasoning(
                  accumulatedReasoning,
                  nextOutcome.reasoning,
                );
                outcome = nextOutcome;
              } catch (continuationError) {
                if (continuationError && typeof continuationError === "object") {
                  const errTarget = continuationError as {
                    priorAccounting?: ProviderAttemptAccountingFacts;
                    continuationNotDispatched?: boolean;
                    continuationDispatched?: boolean;
                    priorRoundsHadCompleteUsage?: boolean;
                  };
                  if (accumulatedAccounting) {
                    errTarget.priorAccounting = allDispatchedRoundsHaveUsage
                      ? accumulatedAccounting
                      : { ...accumulatedAccounting, partialUsage: true };
                  }
                  if (continuationDispatched) {
                    errTarget.continuationDispatched = true;
                    errTarget.priorRoundsHadCompleteUsage = allDispatchedRoundsHaveUsage;
                  } else {
                    errTarget.continuationNotDispatched = true;
                  }
                }
                throw continuationError;
              }
            }

            outcome = {
              ...outcome,
              ...(nativeExchangeResponses.length > 1 && { nativeExchangeResponses }),
              ...(accumulatedAccounting && { accounting: accumulatedAccounting }),
              ...(accumulatedReasoning && { reasoning: accumulatedReasoning }),
              ...(toolExchangeHistory.length > 0 && { toolExchangeHistory }),
            };
          }

          // Traces must reflect the actual guidance/repair/context/tools sent to the provider.
          outcome.invocationMessages = latestSemanticCall.messages;
          invocationByOutcome.set(outcome, {
            invocation: latestSemanticCall,
          });
          return outcome;
        },
        captureResponse: outcome => outcome,
        validateCapturedResponse: response => {
          const record = asRecord(response);
          if (typeof record.transport !== "string" || !Array.isArray(record.toolCalls)
            || (record.text !== undefined && typeof record.text !== "string")) throw new Error("Invalid retained normalized provider outcome");
          // A recovered capture retains the original normalized outcome, including private reasoning.
          return validateOutcome(record as unknown as ProviderModelOutcome, initialInvocation, true);
        },
        ...(options.validateSemantic && { validateSemantic: options.validateSemantic }),
        validate: (outcome) => {
          const compiledOutcome = invocationByOutcome.get(outcome);
          if (!compiledOutcome) throw new Error("Provider outcome is missing its compiled semantic invocation");
          return validateOutcome(outcome, compiledOutcome.invocation, true);
        },
        classifyError: (error, signal) =>
          adapterRuntime.adapter.classifyError(error, signal),
        accounting: (outcome) => outcome.accounting,
        requestId: (outcome) => outcome.requestId,
        nativeResponse: (outcome) => outcome.nativeResponse,
        ...(options.onRetry && { onRetry: options.onRetry }),
      };
    }),
    ...(options.cancellationSignal && {
      cancellationSignal: options.cancellationSignal,
    }),
    validateAcceptedValue: async (value) => {
      replayInvocation ??= typeof options.invocation === "function"
        ? options.invocation()
        : options.invocation;
      if (replayInvocation.result.kind !== "structured") {
        return { status: "valid", value: value as TValue };
      }
      const decoded = exactStructuredOutputRegistry.decodeAcceptedValue(
        replayInvocation.result.artifact,
        value,
      );
      if (decoded.status !== "valid") return { status: "invalid", message: decoded.message };
      const candidate = decoded.value as unknown as TValue;
      if (options.validateSemantic) {
        const validated = await options.validateSemantic(candidate);
        return validated.status === "usable" ? { status: "valid", value: validated.value } : { status: "invalid", message: validated.message };
      }
      return { status: "valid", value: candidate };
    },
  });
  return {
    ...result,
    ...(liveAcceptedOutcome && { liveOutcome: liveAcceptedOutcome }),
  };
}

function mergeProviderReasoning(
  first?: ProviderReasoningEvidence,
  second?: ProviderReasoningEvidence,
): ProviderReasoningEvidence | undefined {
  if (!first) return second;
  if (!second) return first;
  const contentParts = [first.content, second.content].filter(
    (item): item is string => Boolean(item?.trim()),
  );
  const summaryParts = [
    ...(first.summary?.parts ?? []),
    ...(second.summary?.parts ?? []),
  ];
  const outputItemIds = [
    ...(first.summary?.outputItemIds ?? []),
    ...(second.summary?.outputItemIds ?? []),
  ];
  return {
    ...(contentParts.length > 0 && { content: contentParts.join("\n\n") }),
    ...(summaryParts.length > 0 && {
      summary: {
        mode: second.summary?.mode ?? first.summary?.mode ?? "auto",
        text: summaryParts.join("\n\n"),
        parts: summaryParts,
        ...(outputItemIds.length > 0 && { outputItemIds }),
      },
    }),
  };
}

function structuredTerminalFailure(
  outcome: ProviderModelOutcome,
): ProviderCandidateValidation<never> | undefined {
  if (outcome.refusal || outcome.stopReason === "content_filter") {
    return {
      status: "unusable",
      kind: "refusal",
      message: outcome.refusal ? "model_refusal" : "content_filter",
      retryable: false,
    };
  }
  if (outcome.stopReason === "length" || outcome.status === "incomplete") {
    return {
      status: "unusable",
      kind: "undecodable_structured_output",
      message: "length",
    };
  }
  if (outcome.toolCalls.length > 0) {
    return { status: "unusable", kind: "malformed_output", message: "Expected a JSON response, received a tool call." };
  }
  if (!outcome.text?.trim()) {
    return {
      status: "unusable",
      kind: "empty_output",
      message: "invalid_json",
    };
  }
  return undefined;
}

function structuredValidationFailure(
  result: Extract<ExactStructuredOutputResult<unknown>, { status: "invalid" }>,
): ProviderCandidateValidation<never> {
  return {
    status: "unusable",
    kind: result.kind === "undecodable_document"
      ? "undecodable_structured_output"
      : "malformed_output",
    message: result.message,
    ...(result.feedback && { feedback: result.feedback }),
  };
}

abstract class OpenAICompatibleAdapter implements LlmProviderAdapter {
  abstract readonly id: string;

  constructor(protected readonly client: OpenAI) {}

  validate(
    invocation: ModelInvocation,
    runtime: ProviderRuntimeDescriptor,
  ) {
    const imageError = imageInvocationError(invocation, runtime);
    if (imageError) return { compatible: false, reason: imageError };
    const toolSeqError = toolMessageSequenceError(invocation.messages);
    if (toolSeqError) return { compatible: false, reason: toolSeqError };
    if (
      invocation.result.kind === "structured" &&
      !runtime.modelCapabilities.supportsStructuredOutput
    ) {
      return { compatible: false, reason: "strict structured output is unsupported" };
    }
    return { compatible: true };
  }

  abstract compile(
    invocation: ModelInvocation,
    runtime: ProviderRuntimeDescriptor,
  ): ProviderNativeRequest;

  abstract dispatch(
    request: ProviderNativeRequest,
    options: Parameters<LlmProviderAdapter["dispatch"]>[1],
  ): Promise<ProviderModelOutcome>;

  classifyError(
    error: unknown,
    signal?: AbortSignal,
  ): ProviderAttemptFailureOutcome {
    if (
      error instanceof ProviderNativeOutcomeError ||
      error instanceof ProviderNativeDecodeError
    ) return error.outcome;
    return classifyProviderError(error, signal);
  }
}

export class OpenAIProviderAdapter extends OpenAICompatibleAdapter {
  readonly id = "openai";

  compile(
    invocation: ModelInvocation,
    runtime: ProviderRuntimeDescriptor,
  ): ProviderNativeRequest {
    return runtime.modelCapabilities.supportsOpenAIResponses
      ? {
          transport: "openai.responses",
          body: compileOpenAIResponsesRequest(invocation, runtime),
        }
      : {
          transport: "openai.chat_completions",
          body: compileChatCompletionsRequest(invocation, runtime),
        };
  }

  async dispatch(
    request: ProviderNativeRequest,
    options: Parameters<LlmProviderAdapter["dispatch"]>[1],
  ): Promise<ProviderModelOutcome> {
    if (request.transport === "openai.responses") {
      const response = await this.client.responses.create(
        request.body as ResponseCreateParamsNonStreaming,
        options,
      );
      const terminal = classifyResponsesTerminalOutcome(response);
      if (terminal) throw new ProviderNativeOutcomeError(terminal, response);
      const reasoning = asRecord(asRecord(request.body).reasoning);
      const requestedSummary = readString(reasoning.summary);
      try {
        return normalizeOpenAIResponse(
          response,
          requestedSummary === "auto" || requestedSummary === "concise" || requestedSummary === "detailed"
            ? requestedSummary
            : undefined,
        );
      } catch {
        throw new ProviderNativeDecodeError(response);
      }
    }
    const response = await this.client.chat.completions.create(
      request.body as ChatCompletionCreateParamsNonStreaming,
      options,
    );
    const terminal = classifyChatCompletionTerminalOutcome(response);
    if (terminal) throw new ProviderNativeOutcomeError(terminal, response);
    try {
      return normalizeChatCompletion(response, request.transport);
    } catch {
      throw new ProviderNativeDecodeError(response);
    }
  }

  override classifyError(
    error: unknown,
    signal?: AbortSignal,
  ): ProviderAttemptFailureOutcome {
    return super.classifyError(error, signal);
  }
}

/** Native xAI Responses. The coordinator owns validation, retries and recovery. */
export class XaiProviderAdapter extends OpenAICompatibleAdapter {
  readonly id = "xai";

  override validate(invocation: ModelInvocation, runtime: ProviderRuntimeDescriptor) {
    return super.validate(invocation, runtime);
  }

  compile(invocation: ModelInvocation, runtime: ProviderRuntimeDescriptor): ProviderNativeRequest {
    const compatibility = this.validate(invocation, runtime);
    if (!compatibility.compatible) throw new Error(compatibility.reason);
    const effort = requestedReasoningEffort(invocation, runtime);
    const safetyIdentifier = normalizeProviderSafetyId(invocation.safetyIdentifier ?? runtime.safetyIdentifier);
    return { transport: "xai.responses", body: {
      model: runtime.modelId,
      input: invocation.messages.flatMap(message => continuationResponseItems(message, "xai.responses", runtime.modelId)),
      max_output_tokens: invocation.outputTokenLimit,
      store: false,
      include: ["reasoning.encrypted_content"],
      ...(safetyIdentifier && { safety_identifier: safetyIdentifier }),
      ...(effort && { reasoning: { effort } }),
      ...(invocation.tools?.length && {
        tools: invocation.tools.map((tool) => ({
          type: "function",
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          strict: true,
        })),
        ...(invocation.toolChoice && { tool_choice: invocation.toolChoice }),
      }),
      ...(invocation.result.kind === "structured" && { text: { format: {
        type: "json_schema", name: invocation.result.artifact.name, strict: true,
        schema: invocation.result.artifact.providerSchema,
      } } }),
    } };
  }

  async dispatch(request: ProviderNativeRequest, options: Parameters<LlmProviderAdapter["dispatch"]>[1]): Promise<ProviderModelOutcome> {
    const response = await this.client.responses.create(request.body as ResponseCreateParamsNonStreaming, options);
    const accounting = xaiAccountingFromResponse(response);
    const terminal = classifyResponsesTerminalOutcome(response);
    if (terminal) throw new XaiNativeOutcomeError(terminal, response, accounting);
    try {
      if (response.status !== "completed" || !Array.isArray(response.output)
        || response.output.some(item => item.type !== "message" && item.type !== "reasoning" && item.type !== "function_call")) {
        throw new Error("Unexpected xAI response envelope");
      }
      const outcome = normalizeOpenAIResponse(response, undefined, "xai.responses");
      const toolsConfigured = Array.isArray(asRecord(request.body).tools) && (asRecord(request.body).tools as unknown[]).length > 0;
      if (outcome.toolCalls.length && !toolsConfigured) throw new Error("Unexpected xAI tool call");
      return { ...outcome, accounting };
    } catch {
      throw new XaiNativeOutcomeError({ kind: "malformed_output", message: "xai_response_decode_failed", retryable: false }, response, accounting);
    }
  }
}

/** Output tokens already include reasoning; retain raw ticks as exact evidence. */
function xaiAccountingFromResponse(response: unknown): ProviderAttemptAccountingFacts | undefined {
  const accounting = accountingFromResponse(response);
  if (!accounting) return undefined;
  const ticks = asRecord(asRecord(response).usage).cost_in_usd_ticks;
  return { ...accounting,
    ...(typeof ticks === "number" && Number.isSafeInteger(ticks) && ticks >= 0 && {
      actualCostMicrousd: Math.round(ticks / 10_000), actualCostSource: "provider_actual" as const,
      providerNativeUnit: "xai_usd_ticks", providerNativeAmount: String(ticks),
    }),
  };
}

export class KatanaProviderAdapter extends OpenAICompatibleAdapter {
  readonly id = "katana";

  compile(
    invocation: ModelInvocation,
    runtime: ProviderRuntimeDescriptor,
  ): ProviderNativeRequest {
    // Claude's gateway rejects nullable enums expressed as type arrays. Keep
    // the semantic artifact intact; only translate the native wire schema.
    const nativeInvocation = runtime.modelId.startsWith("claude-") && invocation.result.kind === "structured"
      ? { ...invocation, result: { ...invocation.result, artifact: { ...invocation.result.artifact,
          providerSchema: claudeEnumSchema(invocation.result.artifact.providerSchema),
        } } }
      : invocation;
    return {
      transport: "katana.chat_completions",
      body: compileChatCompletionsRequest(nativeInvocation, runtime),
    };
  }

  async dispatch(
    request: ProviderNativeRequest,
    options: Parameters<LlmProviderAdapter["dispatch"]>[1],
  ): Promise<ProviderModelOutcome> {
    const response = await this.client.chat.completions.create(
      request.body as ChatCompletionCreateParamsNonStreaming,
      options,
    );
    const terminal = classifyChatCompletionTerminalOutcome(response);
    if (terminal) throw new ProviderNativeOutcomeError(terminal, response);
    try {
      return normalizeChatCompletion(response, request.transport);
    } catch {
      throw new ProviderNativeDecodeError(response);
    }
  }
}

/**
 * Meta Model API (Muse Spark / Wonder) via its Responses endpoint.
 * Decisions use native JSON-schema responses, just like the other adapters.
 */
export class MetaMuseProviderAdapter extends OpenAICompatibleAdapter {
  readonly id = "meta-muse";

  compile(
    invocation: ModelInvocation,
    runtime: ProviderRuntimeDescriptor,
  ): ProviderNativeRequest {
    return {
      transport: "meta-muse.responses",
      body: compileMetaMuseResponsesRequest(invocation, runtime),
    };
  }

  async dispatch(
    request: ProviderNativeRequest,
    options: Parameters<LlmProviderAdapter["dispatch"]>[1],
  ): Promise<ProviderModelOutcome> {
    const response = await this.client.responses.create(
      request.body as ResponseCreateParamsNonStreaming,
      options,
    );
    const terminal = classifyResponsesTerminalOutcome(response);
    if (terminal) throw new ProviderNativeOutcomeError(terminal, response);
    const reasoning = asRecord(asRecord(request.body).reasoning);
    const requestedSummary = readString(reasoning.summary);
    try {
      return normalizeOpenAIResponse(
        response,
        requestedSummary === "auto" || requestedSummary === "concise" || requestedSummary === "detailed"
          ? requestedSummary
          : undefined,
        "meta-muse.responses",
      );
    } catch {
      throw new ProviderNativeDecodeError(response);
    }
  }
}

/** Meta reasoning tokens count against max_output_tokens and routinely
 * exceed small House caps (512-token summaries length-failed 28/28 in the
 * first live game), so Meta requests carry a minimum output budget. */
export const META_MUSE_MIN_OUTPUT_TOKENS = 2_048;

export function compileMetaMuseResponsesRequest(
  invocation: ModelInvocation,
  runtime: ProviderRuntimeDescriptor,
): ResponseCreateParamsNonStreaming {
  const body = compileOpenAIResponsesRequest(invocation, runtime) as unknown as Record<string, unknown>;
  const effort = requestedReasoningEffort(invocation, runtime);
  body.max_output_tokens = resolveProviderOutputTokenLimit(invocation, runtime, effort, {
    minFloor: META_MUSE_MIN_OUTPUT_TOKENS,
    reasoningActive: runtime.modelCapabilities.supportsReasoningEffort,
  });
  return body as unknown as ResponseCreateParamsNonStreaming;
}

export class OpenAICompatibleChatAdapter extends OpenAICompatibleAdapter {
  readonly id = "openai-compatible-chat";

  compile(
    invocation: ModelInvocation,
    runtime: ProviderRuntimeDescriptor,
  ): ProviderNativeRequest {
    return {
      transport: `${runtime.providerProfileId}.chat_completions`,
      body: compileChatCompletionsRequest(invocation, runtime),
    };
  }

  async dispatch(
    request: ProviderNativeRequest,
    options: Parameters<LlmProviderAdapter["dispatch"]>[1],
  ): Promise<ProviderModelOutcome> {
    const response = await this.client.chat.completions.create(
      request.body as ChatCompletionCreateParamsNonStreaming,
      options,
    );
    const terminal = classifyChatCompletionTerminalOutcome(response);
    if (terminal) throw new ProviderNativeOutcomeError(terminal, response);
    try {
      return normalizeChatCompletion(response, request.transport);
    } catch {
      throw new ProviderNativeDecodeError(response);
    }
  }
}

class ProviderNativeOutcomeError extends Error {
  constructor(
    readonly outcome: ProviderAttemptFailureOutcome,
    readonly nativeResponse: unknown,
  ) {
    super(outcome.message);
    this.name = "ProviderNativeOutcomeError";
  }
}

class XaiNativeOutcomeError extends ProviderNativeOutcomeError {
  constructor(outcome: ProviderAttemptFailureOutcome, nativeResponse: unknown,
    readonly accounting: ProviderAttemptAccountingFacts | undefined) {
    super(outcome, nativeResponse);
  }
}

class ProviderNativeDecodeError extends Error {
  readonly outcome: ProviderAttemptFailureOutcome = {
    kind: "undecodable_structured_output",
    message: "provider_native_response_decode_failed",
    retryable: false,
  };
  readonly accounting: ProviderAttemptAccountingFacts | undefined;
  readonly requestId: string | undefined;

  constructor(readonly nativeResponse: unknown) {
    super("provider_native_response_decode_failed");
    this.name = "ProviderNativeDecodeError";
    this.accounting = accountingFromResponse(nativeResponse);
    const record = asRecord(nativeResponse);
    this.requestId = readString(record._request_id) || readString(record.id);
  }
}

export function createProviderAdapter(
  providerProfileId: ProviderRuntimeDescriptor["providerProfileId"],
  client: OpenAI | Anthropic | GoogleGenAI,
): LlmProviderAdapter {
  if (client instanceof Anthropic) {
    if (providerProfileId !== "anthropic") throw new Error("Native Anthropic client requires the Anthropic profile");
    return new AnthropicProviderAdapter(client);
  }
  if (client instanceof GoogleGenAI) {
    if (providerProfileId !== "google") throw new Error("Native Google client requires the Google profile");
    return new GoogleProviderAdapter(client);
  }
  if (providerProfileId === "anthropic") throw new Error("Anthropic requires its native SDK client");
  if (providerProfileId === "google") throw new Error("Google requires its native SDK client");
  if (providerProfileId === "openai") return new OpenAIProviderAdapter(client);
  if (providerProfileId === "katana") return new KatanaProviderAdapter(client);
  if (providerProfileId === "meta-muse") return new MetaMuseProviderAdapter(client);
  if (providerProfileId === "xai") return new XaiProviderAdapter(client);
  return new OpenAICompatibleChatAdapter(client);
}

export function isLlmProviderAdapter(
  value: OpenAI | Anthropic | GoogleGenAI | LlmProviderAdapter,
): value is LlmProviderAdapter {
  const candidate = value as Partial<LlmProviderAdapter>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.validate === "function" &&
    typeof candidate.compile === "function" &&
    typeof candidate.dispatch === "function" &&
    typeof candidate.classifyError === "function"
  );
}

export function compileOpenAIResponsesRequest(
  invocation: ModelInvocation,
  runtime: ProviderRuntimeDescriptor,
): ResponseCreateParamsNonStreaming {
  assertImageInvocation(invocation, runtime);
  assertToolMessageSequence(invocation.messages);
  const instructions = invocation.messages
    .filter((message) => message.role === "system")
    .map((message) => message.content ?? "")
    .filter(Boolean)
    .join("\n\n");
  const inputMessages = invocation.messages
    .filter((message) => message.role !== "system");
  const transport = runtime.providerProfileId === "meta-muse" ? "meta-muse.responses" : "openai.responses";
  const input = !invocation.appendOnly && inputMessages.length === 1
      && inputMessages[0]?.role === "user"
      && !inputMessages[0].images?.length
      && typeof inputMessages[0].content === "string"
      && inputMessages[0].content.length > 0
    ? inputMessages[0].content
    : inputMessages.flatMap(message => continuationResponseItems(message, transport, runtime.modelId));
  const reasoningEffort = requestedReasoningEffort(invocation, runtime);
  const summary = runtime.modelCapabilities.supportsReasoningEffort
    ? invocation.reasoning?.summary ?? runtime.openAIReasoningSummary : undefined;
  const maxOutputTokens = resolveProviderOutputTokenLimit(invocation, runtime, reasoningEffort, {
    reasoningActive: runtime.modelCapabilities.supportsReasoningEffort,
  });
  const hasResponsesToolContinuity = invocation.appendOnly || Boolean(invocation.tools?.length)
    || inputMessages.some(
      (message) =>
        message.nativeAssistantTurn?.transport === "openai.responses"
        || message.nativeAssistantTurn?.transport === "meta-muse.responses"
        || message.nativeAssistantTurn?.transport === "xai.responses",
    );
  const safetyIdentifier = normalizeProviderSafetyId(invocation.safetyIdentifier ?? runtime.safetyIdentifier);
  const body: Record<string, unknown> = {
    model: runtime.modelId,
    input,
    ...(instructions && { instructions }),
    max_output_tokens: maxOutputTokens,
    store: false,
    ...(safetyIdentifier && (runtime.providerProfileId === "openai" || runtime.providerProfileId === "meta-muse") && {
      safety_identifier: safetyIdentifier,
    }),
    ...(hasResponsesToolContinuity && runtime.modelCapabilities.supportsReasoningEffort && {
      include: ["reasoning.encrypted_content"],
    }),
    ...(invocation.tools?.length && {
      tools: invocation.tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        strict: true,
      })),
      ...(invocation.toolChoice
        && (invocation.toolChoice === "auto" || supportsRuntimeToolChoice(runtime))
        && { tool_choice: invocation.toolChoice }),
    }),
    ...(runtime.openAIServiceTier && { service_tier: runtime.openAIServiceTier }),
    ...(invocation.promptCache && {
      prompt_cache_key: invocation.promptCache.key,
      ...(invocation.promptCache.ttl && runtime.modelCapabilities.supportsPromptCacheRetention && {
        prompt_cache_options: { ttl: invocation.promptCache.ttl },
      }),
    }),
    ...((reasoningEffort || summary) && {
      reasoning: {
        ...(reasoningEffort && { effort: reasoningEffort }),
        ...(summary && { summary }),
      },
    }),
  };

  if (
    invocation.temperature !== undefined &&
    runtime.modelCapabilities.supportsTemperature
  ) {
    body.temperature = invocation.temperature;
  }
  if (invocation.result.kind === "structured") {
    const artifact = invocation.result.artifact;
    body.text = {
      format: {
        type: "json_schema",
        name: artifact.name,
        strict: true,
        schema: artifact.providerSchema,
      },
    };
  }
  return body as unknown as ResponseCreateParamsNonStreaming;
}

export function compileChatCompletionsRequest(
  invocation: ModelInvocation,
  runtime: ProviderRuntimeDescriptor,
): ChatCompletionCreateParamsNonStreaming {
  assertImageInvocation(invocation, runtime);
  assertToolMessageSequence(invocation.messages);
  const safetyIdentifier = normalizeProviderSafetyId(invocation.safetyIdentifier ?? runtime.safetyIdentifier);
  const body: Record<string, unknown> = {
    model: runtime.modelId,
    messages: invocation.messages.map(chatMessage),
    ...(safetyIdentifier && runtime.providerProfileId === "openai" && {
      safety_identifier: safetyIdentifier,
    }),
  };
  const reasoningEffort = requestedReasoningEffort(
    invocation,
    runtime,
  );
  body[runtime.modelCapabilities.usesMaxCompletionTokens
    ? "max_completion_tokens"
    : "max_tokens"] = resolveProviderOutputTokenLimit(invocation, runtime, reasoningEffort, {
    reasoningActive: runtime.modelCapabilities.supportsReasoningEffort,
  });
  if (
    invocation.temperature !== undefined &&
    runtime.modelCapabilities.supportsTemperature
  ) {
    body.temperature = invocation.temperature;
  }
  if (reasoningEffort) body.reasoning_effort = reasoningEffort;
  if (invocation.tools?.length) {
    const normalizeToolSchema = runtime.providerProfileId === "katana" && runtime.modelId.startsWith("claude-");
    body.tools = invocation.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: normalizeToolSchema ? claudeEnumSchema(tool.parameters) : tool.parameters,
        strict: true,
      },
    }));
    if (
      invocation.toolChoice
      && (invocation.toolChoice === "auto" || supportsRuntimeToolChoice(runtime))
    ) {
      body.tool_choice = invocation.toolChoice;
    }
  }

  if (invocation.result.kind === "structured") {
    const artifact = invocation.result.artifact;
    body.response_format = chatJsonSchemaFormat(artifact.name, artifact.providerSchema);
  }
  return body as unknown as ChatCompletionCreateParamsNonStreaming;
}

function chatJsonSchemaFormat(
  name: string,
  schema: Record<string, unknown>,
  strict = true,
): Record<string, unknown> {
  return {
    type: "json_schema",
    json_schema: { name, strict, schema },
  };
}

function supportsRuntimeToolChoice(runtime: ProviderRuntimeDescriptor): boolean {
  if (!runtime.modelCapabilities.supportsTools) return false;
  if (runtime.providerProfileId === "meta-muse") return false;
  const facts = providerModelFacts(runtime.providerProfileId, runtime.modelId);
  if (facts && facts.parameters.length > 0) {
    return (
      facts.parameters.includes("tool_choice")
      || facts.parameters.includes("generation_config.tool_choice")
    );
  }
  return true;
}

function requestedReasoningEffort(
  invocation: ModelInvocation,
  runtime: ProviderRuntimeDescriptor,
) {
  if (!runtime.modelCapabilities.supportsReasoningEffort) {
    return undefined;
  }
  if (
    runtime.reasoningPolicy === "low" ||
    runtime.reasoningPolicy === "medium" ||
    runtime.reasoningPolicy === "high"
  ) {
    return runtime.reasoningPolicy;
  }
  const requested = invocation.reasoning?.effort;
  const allowed = runtime.allowedReasoningEfforts;
  if (!requested || !allowed || allowed.includes(requested)) return requested;
  // Adaptive actions can request low on a model whose minimum is medium/high.
  // Use the least supported effort; do not dispatch a known-invalid parameter.
  return allowed[0];
}

function chatMessage(message: ModelInvocationMessage): ChatCompletionMessageParam {
  if (message.role === "user" && message.images?.length) {
    return {
      role: "user",
      content: [
        { type: "text", text: message.content ?? "" },
        ...message.images.map((image) => ({
          type: "image_url" as const,
          image_url: { url: image.url, detail: image.detail },
        })),
      ],
      ...(message.name && { name: message.name }),
    };
  }
  if (message.role === "tool") {
    return {
      role: "tool",
      tool_call_id: message.toolCallId ?? "missing-tool-call-id",
      content: message.content ?? "",
    };
  }
  if (message.role === "assistant") {
    if (
      message.nativeAssistantTurn?.transport.endsWith(".chat_completions")
      && message.nativeAssistantTurn.payload
      && typeof message.nativeAssistantTurn.payload === "object"
    ) {
      return message.nativeAssistantTurn.payload as ChatCompletionMessageParam;
    }
    return {
      role: "assistant",
      content: message.content,
      ...(message.reasoningContent && { reasoning_content: message.reasoningContent }),
      ...(message.toolCalls?.length && {
        tool_calls: message.toolCalls.map((call, index) => ({
          id: call.id ?? `call_${index}`,
          type: "function" as const,
          function: { name: call.name, arguments: call.arguments },
        })),
      }),
    } as ChatCompletionMessageParam;
  }
  return {
    role: message.role,
    content: message.content ?? "",
    ...(message.name && { name: message.name }),
  };
}

function continuationResponseItems(message: ModelInvocationMessage, transport: string, model: string): unknown[] {
  const continuation = message.continuation;
  if (message.role === "assistant" && continuation && continuation.transport !== "anthropic.messages"
    && continuation.transport === transport && continuation.model === model) return continuation.items;
  return responseInputItems(message);
}

function responseInputItems(message: ModelInvocationMessage): unknown[] {
  if (message.role === "user" && message.images?.length) {
    return [{ role: "user", content: [
      { type: "input_text", text: message.content ?? "" },
      ...message.images.map((image) => ({ type: "input_image", image_url: image.url, detail: image.detail })),
    ] }];
  }
  if (message.role === "tool") {
    return [{
      type: "function_call_output",
      call_id: message.toolCallId ?? "missing-tool-call-id",
      output: message.content ?? "",
    }];
  }
  if (
    message.role === "assistant"
    && message.nativeAssistantTurn
    && Array.isArray(message.nativeAssistantTurn.payload)
    && (
      message.nativeAssistantTurn.transport === "openai.responses"
      || message.nativeAssistantTurn.transport === "meta-muse.responses"
      || message.nativeAssistantTurn.transport === "xai.responses"
    )
  ) {
    return message.nativeAssistantTurn.payload as unknown[];
  }
  if (message.role === "assistant" && message.toolCalls?.length) {
    return [
      ...(message.content
        ? [{ role: "assistant", content: message.content }]
        : []),
      ...message.toolCalls.map((call, index) => ({
        type: "function_call",
        call_id: call.id ?? `call_${index}`,
        name: call.name,
        arguments: call.arguments,
      })),
    ];
  }
  return [{ role: message.role, content: message.content ?? "" }];
}

function imageInvocationError(invocation: ModelInvocation, runtime: ProviderRuntimeDescriptor): string | undefined {
  const messages = invocation.messages.filter((message) => message.images?.length);
  if (!messages.length) return undefined;
  if (!runtime.modelCapabilities.supportsImageInput) return "image inputs are unsupported";
  if (messages.some((message) => message.role !== "user")) return "image inputs require a user message";
  if (messages.some((message) => message.images?.some((image) =>
    !["low", "high", "auto"].includes(image.detail)
    || (!parseProviderImageUri(image.url) && !/^(https:\/\/[^\s]+|data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*)$/.test(image.url))
  ))) return "invalid image input";
  return undefined;
}

function assertImageInvocation(invocation: ModelInvocation, runtime: ProviderRuntimeDescriptor): void {
  const error = imageInvocationError(invocation, runtime);
  if (error) throw new Error(error);
}

function toolMessageSequenceError(messages: readonly ModelInvocationMessage[]): string | undefined {
  let prevNonTool: ModelInvocationMessage | undefined;
  for (const message of messages) {
    if (message.role === "tool") {
      if (typeof message.toolCallId !== "string" || message.toolCallId.trim().length === 0) {
        return "tool messages require a non-empty toolCallId";
      }
      if (
        !prevNonTool
        || prevNonTool.role !== "assistant"
        || (!prevNonTool.toolCalls?.length && !prevNonTool.nativeAssistantTurn)
      ) {
        return "tool messages require an immediately preceding assistant tool-call turn";
      }
      continue;
    }
    prevNonTool = message;
  }
  return undefined;
}

function assertToolMessageSequence(messages: readonly ModelInvocationMessage[]): void {
  const error = toolMessageSequenceError(messages);
  if (error) throw new Error(error);
}

export function normalizeOpenAIResponse(
  response: OpenAIResponse,
  requestedSummaryMode?: "auto" | "concise" | "detailed",
  transport = "openai.responses",
): ProviderModelOutcome {
  const output = Array.isArray(response.output) ? response.output : [];
  const textParts: string[] = [];
  const refusalParts: string[] = [];
  const toolCalls: ProviderNormalizedToolCall[] = [];
  const reasoningParts: string[] = [];
  const reasoningIds: string[] = [];
  for (const item of output) {
    const record = asRecord(item);
    if (record.type === "function_call") {
      const callId = readString(record.call_id) || readString(record.id);
      toolCalls.push({
        ...(callId && { id: callId }),
        name: readString(record.name),
        arguments: readString(record.arguments),
      });
      continue;
    }
    if (record.type === "reasoning") {
      if (readString(record.id)) reasoningIds.push(readString(record.id));
      for (const part of Array.isArray(record.summary) ? record.summary : []) {
        const text = readString(asRecord(part).text);
        if (text) reasoningParts.push(text);
      }
      continue;
    }
    if (record.type !== "message") continue;
    for (const part of Array.isArray(record.content) ? record.content : []) {
      const partRecord = asRecord(part);
      const text = readString(partRecord.text);
      if (partRecord.type === "refusal") {
        const refusal = readString(partRecord.refusal) || text;
        if (refusal) refusalParts.push(refusal);
      } else if (text) {
        textParts.push(text);
      }
    }
  }
  const outputText = readString((response as unknown as Record<string, unknown>).output_text);
  if (outputText && textParts.length === 0) textParts.push(outputText);
  const summaryMode = reasoningParts.length > 0
    ? readReasoningSummaryMode(response) ?? requestedSummaryMode ?? "auto"
    : undefined;
  const accounting = accountingFromResponse(response);
  const requestId = readString((response as unknown as Record<string, unknown>)._request_id);
  return {
    transport,
    nativeResponse: response,
    ...(readString(response.id) && { responseId: readString(response.id) }),
    ...(requestId && { requestId }),
    ...(textParts.length > 0 && { text: textParts.join("\n").trim() }),
    toolCalls,
    ...(refusalParts.length > 0 && { refusal: refusalParts.join("\n") }),
    ...(readString(response.status) && { status: readString(response.status) }),
    ...(readString(response.status) && { stopReason: readString(response.status) }),
    ...(reasoningParts.length > 0 && summaryMode && {
      reasoning: {
        summary: {
          mode: summaryMode,
          text: reasoningParts.join("\n\n"),
          parts: reasoningParts,
          ...(reasoningIds.length > 0 && { outputItemIds: reasoningIds }),
        },
      },
    }),
    ...(accounting && { accounting }),
    ...(readString((response as unknown as Record<string, unknown>).service_tier) && {
      serviceTier: readString((response as unknown as Record<string, unknown>).service_tier),
    }),
    ...(toolCalls.length > 0 && {
      nativeAssistantTurn: {
        transport,
        payload: output,
      },
    }),
  };
}

export function normalizeChatCompletion(
  response: ChatCompletion,
  transport: string,
): ProviderModelOutcome {
  const choice = response.choices[0];
  const message = choice?.message;
  const messageRecord = asRecord(message);
  const toolCalls = Array.isArray(message?.tool_calls)
    ? message.tool_calls.map((call) => {
        const id = readString(call.id);
        const name = readString(call.function?.name);
        const args = readString(call.function?.arguments);
        const validEnvelope = call.type === "function" && id && name && args;
        return validEnvelope
          ? { id, name, arguments: args }
          : {
              ...(id && { id }),
              name: "",
              arguments: "",
            };
      })
    : [];
  const reasoningContent = readString(messageRecord.reasoning_content) ||
    readString(messageRecord.reasoning);
  const accounting = accountingFromResponse(response);
  const requestId = readString((response as unknown as Record<string, unknown>)._request_id);
  return {
    transport,
    nativeResponse: response,
    ...(readString(response.id) && { responseId: readString(response.id) }),
    ...(requestId && { requestId }),
    ...(typeof message?.content === "string" && message.content.trim() && {
      text: message.content.trim(),
    }),
    toolCalls,
    ...(readString(message?.refusal) && { refusal: readString(message?.refusal) }),
    ...(choice?.finish_reason && { stopReason: choice.finish_reason }),
    ...(reasoningContent && { reasoning: { content: reasoningContent } }),
    ...(accounting && { accounting }),
    ...(readString((response as unknown as Record<string, unknown>).service_tier) && {
      serviceTier: readString((response as unknown as Record<string, unknown>).service_tier),
    }),
    ...(toolCalls.length > 0 && message && {
      nativeAssistantTurn: {
        transport,
        payload: message,
      },
    }),
  };
}

function accountingFromResponse(
  response: unknown,
): ProviderAttemptAccountingFacts | undefined {
  const record = asRecord(response);
  const usage = asRecord(record.usage);
  if (Object.keys(usage).length === 0) return undefined;
  const promptDetails = asRecord(
    usage.prompt_tokens_details ?? usage.input_tokens_details,
  );
  const completionDetails = asRecord(
    usage.completion_tokens_details ?? usage.output_tokens_details,
  );
  const promptTokens = numberField(usage.prompt_tokens ?? usage.input_tokens);
  const completionTokens = numberField(
    usage.completion_tokens ?? usage.output_tokens,
  );
  const cachedTokens = numberField(promptDetails.cached_tokens);
  const cacheWriteTokens = numberField(promptDetails.cache_write_tokens);
  const reasoningTokens = numberField(completionDetails.reasoning_tokens);
  const totalTokens = numberField(usage.total_tokens);
  const router = asRecord(usage.imgnai ?? usage.routerBilling);
  const costMicrousd = numberField(router.cost_microusd ?? router.costMicrousd);
  const costUsd = finiteField(
    router.providerCostUsd ??
      router.provider_cost_usd ??
      router.cost_usd ??
      router.costUsd ??
      router.total_usd ??
      router.totalUsd,
  );
  const actualCostMicrousd = costMicrousd ??
    (costUsd !== undefined ? Math.round(costUsd * 1_000_000) : undefined);
  const nativeCredits = finiteField(
    router.credits_charged ?? router.creditsCharged ?? router.credits,
  );
  const nativeAmount = finiteField(router.amount);
  const nativeUnit = readString(router.unit);
  return {
    usage: {
      ...(promptTokens !== undefined && { promptTokens }),
      ...(cachedTokens !== undefined && { cachedTokens }),
      ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
      ...(completionTokens !== undefined && { completionTokens }),
      ...(reasoningTokens !== undefined && { reasoningTokens }),
      ...(totalTokens !== undefined && { totalTokens }),
    },
    ...(actualCostMicrousd !== undefined && {
      actualCostMicrousd,
      actualCostSource: "router_actual" as const,
    }),
    ...(nativeCredits !== undefined && {
      providerNativeUnit: "katana_credit",
      providerNativeAmount: String(nativeCredits),
    }),
    ...(nativeCredits === undefined && nativeAmount !== undefined && nativeUnit && {
      providerNativeUnit: nativeUnit,
      providerNativeAmount: String(nativeAmount),
    }),
    ...(readString(record.service_tier) && {
      effectiveServiceTier: readString(record.service_tier),
    }),
  };
}

function readReasoningSummaryMode(response: OpenAIResponse) {
  const record = asRecord(response);
  const effort = asRecord(record.reasoning).summary;
  return effort === "auto" || effort === "concise" || effort === "detailed"
    ? effort
    : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function readString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberField(value: unknown): number | undefined {
  const number = finiteField(value);
  if (number === undefined || number < 0) return undefined;
  const rounded = Math.round(number);
  return Number.isSafeInteger(rounded) ? rounded : undefined;
}

function finiteField(value: unknown): number | undefined {
  const number = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim()
      ? Number(value)
      : Number.NaN;
  return Number.isFinite(number) ? number : undefined;
}
