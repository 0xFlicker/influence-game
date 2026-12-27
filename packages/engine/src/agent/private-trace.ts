import { toStructuralRecallPlanReceipt } from "../context-recall-plan";
import type {
  PrivateDecisionTrace,
  PrivateDecisionTraceMessage,
  PrivateTraceSink,
  ProviderReasoningSummary,
} from "../game-runner.types";
import type { LlmProviderRuntime } from "../llm-client";
import type { ProviderModelOutcome } from "../model-invocation";
import type { CognitionTurnCandidate } from "../player-belief-ledger";
import { PromptReuseCollector } from "../prompt-reuse";
import { providerAcceptedDecisionId } from "../provider-execution";
import { parseOpenAIServiceTier, type TokenTracker } from "../token-tracker";
import { normalizeRequiredString } from "./semantics/fields";
import type { TurnRequest } from "./turn";
import { randomUUID } from "node:crypto";

function copyTraceMessages(
  messages: readonly { role: string; content: unknown; name?: string }[],
): PrivateDecisionTraceMessage[] {
  return messages.map((message) => ({
    role: message.role,
    content: message.content,
    ...(message.name && { name: message.name }),
  }));
}

function providerUsageMetadata(response: ProviderModelOutcome): PrivateDecisionTrace["usage"] | undefined {
  const usage = response.accounting?.usage;
  if (!usage) return undefined;
  const metadata: NonNullable<PrivateDecisionTrace["usage"]> = {
    ...(usage.promptTokens !== undefined && { promptTokens: usage.promptTokens }),
    ...(usage.completionTokens !== undefined && { completionTokens: usage.completionTokens }),
    ...(usage.cachedTokens !== undefined && { cachedTokens: usage.cachedTokens }),
    ...(usage.cacheWriteTokens !== undefined && { cacheWriteTokens: usage.cacheWriteTokens }),
    ...(usage.reasoningTokens !== undefined && { reasoningTokens: usage.reasoningTokens }),
    ...(usage.totalTokens !== undefined && { totalTokens: usage.totalTokens }),
  };
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

export function extractProviderReasoningSummary(
  response: ProviderModelOutcome,
): ProviderReasoningSummary | undefined {
  const summary = response.reasoning?.summary;
  if (!summary) return undefined;
  return {
    provider: "openai_responses",
    mode: summary.mode,
    text: summary.text,
    parts: [...summary.parts],
    ...(summary.outputItemIds?.length && {
      outputItemIds: [...summary.outputItemIds],
    }),
  };
}

export function providerReasoningSummaryDisplay(summary: ProviderReasoningSummary): string {
  return `OpenAI reasoning summary (${summary.mode}): ${summary.text}`;
}

function isProviderReasoningSummaryDisplay(value: string, summary: ProviderReasoningSummary | undefined): boolean {
  if (!summary) return false;
  return value === providerReasoningSummaryDisplay(summary);
}

export function withProviderReasoningSummaryDisplay<T extends object>(
  output: T,
  summary: ProviderReasoningSummary | undefined,
): T & { reasoningContext?: string } {
  const record = output as T & { reasoningContext?: string };
  if (!summary || normalizeRequiredString(record.reasoningContext)) return record;
  return {
    ...record,
    reasoningContext: providerReasoningSummaryDisplay(summary),
  };
}

/** Live provider evidence. Recovered values have no fresh usage or trace. */
export class AgentTrace {
  private readonly promptReuseCollector = new PromptReuseCollector();
  private lastPrivateDecisionId: string | undefined;
  private tokenTracker: TokenTracker | null = null;
  constructor(
    private readonly name: string,
    private readonly privateTraceSink?: PrivateTraceSink,
  ) {}
  getLastPrivateDecisionId(): string | undefined {
    return this.lastPrivateDecisionId;
  }
  /** Attach a token tracker to record LLM usage. */
  setTokenTracker(tracker: TokenTracker): void {
    this.tokenTracker = tracker;
  }
  recordTokenUsage(response: ProviderModelOutcome, sourceKey: string): void {
    if (!this.tokenTracker) return;
    const usage = providerUsageMetadata(response);
    if (!usage || usage.promptTokens === undefined || usage.completionTokens === undefined) return;
    this.tokenTracker.record(
      sourceKey,
      usage.promptTokens,
      usage.completionTokens,
      usage.cachedTokens ?? 0,
      usage.reasoningTokens ?? 0,
      parseOpenAIServiceTier(response.serviceTier),
      usage.cacheWriteTokens ?? 0,
    );
  }
  recordEmptyResponse(sourceKey: string) {
    this.tokenTracker?.recordEmptyResponse(sourceKey);
  }

  async emit(params: {
    options: TurnRequest;
    runtime: LlmProviderRuntime;
    acceptedAttemptId?: string;
    response: ProviderModelOutcome;
    output?: unknown;
    toolName?: string;
    toolArguments?: unknown;
    providerReasoningSummary?: ProviderReasoningSummary;
  }): Promise<string | undefined> {
    const { acceptedAttemptId, runtime } = params;
    const decisionId = acceptedAttemptId ? providerAcceptedDecisionId(acceptedAttemptId) : randomUUID();
    if (!this.privateTraceSink) {
      return acceptedAttemptId ? decisionId : undefined;
    }

    this.lastPrivateDecisionId = decisionId;

    const response = params.response;
    const responseFinishReason = response.stopReason ?? response.status ?? null;
    const responseContent = response.text ?? null;
    const responseToolCalls =
      response.toolCalls.length > 0
        ? response.toolCalls.map((toolCall) => ({
            ...(toolCall.id && { id: toolCall.id }),
            type: "function_call",
            name: toolCall.name,
            arguments: toolCall.arguments,
          }))
        : undefined;
    const outputRecord =
      params.output && typeof params.output === "object" && !Array.isArray(params.output)
        ? (params.output as Record<string, unknown>)
        : {};
    const emittedThinking = normalizeRequiredString(outputRecord.thinking);
    const outputReasoningContext = normalizeRequiredString(outputRecord.reasoningContext);
    const reasoningContext =
      (isProviderReasoningSummaryDisplay(outputReasoningContext, params.providerReasoningSummary)
        ? ""
        : outputReasoningContext) || response.reasoning?.content;
    const cognitionCandidate: CognitionTurnCandidate | undefined =
      Object.prototype.hasOwnProperty.call(outputRecord, "posture") ||
      Object.prototype.hasOwnProperty.call(outputRecord, "tacticalNote") ||
      Object.prototype.hasOwnProperty.call(outputRecord, "beliefUpdates")
        ? {
            ...(Object.prototype.hasOwnProperty.call(outputRecord, "posture") && {
              posture: outputRecord.posture,
            }),
            ...(Object.prototype.hasOwnProperty.call(outputRecord, "tacticalNote") && {
              tacticalNote: outputRecord.tacticalNote,
            }),
            ...(Object.prototype.hasOwnProperty.call(outputRecord, "beliefUpdates") && {
              beliefUpdates: outputRecord.beliefUpdates,
            }),
          }
        : undefined;
    const traceContext = params.options.privateTrace;
    const requestedReasoningEffort = runtime.modelCapabilities.supportsReasoningEffort
      ? runtime.reasoningPolicy === "action-policy"
        ? params.options.policy.effort
        : runtime.reasoningPolicy
      : undefined;
    const privateTraceMessages = copyTraceMessages(response.invocationMessages ?? params.options.messages);
    const usage = providerUsageMetadata(response);
    const promptReuse = this.promptReuseCollector.observe(privateTraceMessages, {
      lane: traceContext.actor.id ?? traceContext.actor.role,
      requestShape: response.transport,
      usage,
    });
    const trace: PrivateDecisionTrace = {
      version: 2,
      ...(traceContext.gameId && { gameId: traceContext.gameId }),
      ...(traceContext.ownerEpoch && { ownerEpoch: traceContext.ownerEpoch }),
      decisionId,
      action: traceContext.action,
      actor: traceContext.actor,
      ...(traceContext.phase && { phase: traceContext.phase }),
      ...(traceContext.round !== undefined && { round: traceContext.round }),
      createdAt: new Date().toISOString(),
      model: {
        provider: runtime.providerProfileId,
        providerProfileId: runtime.providerProfileId,
        catalogId: runtime.catalogId,
        name: runtime.modelId,
      },
      ...(requestedReasoningEffort && { requestedReasoningEffort }),
      reasoningPolicy: runtime.reasoningPolicy,
      prompt: {
        messages: privateTraceMessages,
      },
      request: {
        providerProfileId: runtime.providerProfileId,
        catalogId: runtime.catalogId,
        model: runtime.modelId,
        messages: privateTraceMessages,
        ...(requestedReasoningEffort && { reasoning_effort: requestedReasoningEffort }),
        reasoningPolicy: runtime.reasoningPolicy,
      },
      response: {
        transport: response.transport,
        raw: response.nativeResponse,
        ...(response.nativeExchangeResponses?.length && {
          rawExchanges: response.nativeExchangeResponses,
        }),
        finishReason: responseFinishReason,
        content: responseContent,
        ...(responseToolCalls && { toolCalls: responseToolCalls }),
      },
      ...(params.output !== undefined && { output: params.output }),
      ...(usage && { usage }),
      promptReuse,
      ...(traceContext.recallPlanReceipt && {
        recallPlanReceipt: toStructuralRecallPlanReceipt(traceContext.recallPlanReceipt),
      }),
      ...(emittedThinking && { emittedThinking }),
      ...(reasoningContext && { reasoningContext }),
      ...(params.providerReasoningSummary && { providerReasoningSummary: params.providerReasoningSummary }),
      ...(params.toolName && { toolName: params.toolName }),
      ...(params.toolArguments !== undefined && { toolArguments: params.toolArguments }),
      ...(cognitionCandidate && { cognitionCandidate }),
      ...(response.toolExchangeHistory?.length && {
        toolExchangeHistory: response.toolExchangeHistory,
      }),
      ...(traceContext.boundary && { boundary: traceContext.boundary }),
    };

    try {
      await this.privateTraceSink(trace);
    } catch (error) {
      console.warn(`[trace-sink] agent="${this.name}" action=${trace.action} failed:`, error);
    }
    return decisionId;
  }
}
