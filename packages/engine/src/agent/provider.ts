import type {
  AgentCallOptions,
  AgentResponse,
  DurableProviderTurnBinding,
  PhaseContext,
  PrivateDecisionTraceContext,
} from "../game-runner.types";
import {
  CURRENT_INFLUENCE_DECISION_CONTRACT_VERSION,
  type InfluenceDecisionContractVersion,
} from "../influence-decision-speech";
import type { LlmProviderRuntime } from "../llm-client";
import { inferModelCapabilities, type ModelReasoningPolicy, type ModelRequestCapabilities } from "../model-catalog";
import type { DecisionSchema, ModelInvocation, ModelToolExecutor } from "../model-invocation";
import { createProviderAdapter, executeModelInvocation, isLlmProviderAdapter } from "../provider-adapters";
import { providerDeadlineSignal } from "../provider-deadline";
import {
  providerAcceptedDecisionId,
  ProviderExecutionCoordinator,
  type ProviderLogicalCallExecution,
  ProviderUnavailableError,
} from "../provider-execution";
import { REASONING_OUTPUT_TOKEN_FLOORS, reasoningOutputTokenFloor } from "../reasoning-output-budget";
import { RetrospectiveContractError, type RetrospectiveSpeechV1 } from "../retrospective";
import { retrospectiveAttemptsPerModel } from "../retrospective-budget";
import type { RetrospectiveSpeakerContext } from "../retrospective-context";
import { prepareRetrospectiveCapacityPolicy, prepareRetrospectiveInvocation } from "../retrospective-invocation";
import { createSeatToolBridge, SEAT_TOOL_DEFINITIONS } from "../seat-tool-bridge";
import type { ExactStructuredOutputArtifact } from "../structured-output";
import { Phase, type UUID } from "../types";
import type { AgentSeat } from "./continuity";
import { isAbortError, logProviderFailureOrError, providerAbsentResponse } from "./failures";
import type { AgentProviderClient, InfluenceAgentOptions } from "./options";
import {
  AgentTrace,
  extractProviderReasoningSummary,
  providerReasoningSummaryDisplay,
  withProviderReasoningSummaryDisplay,
} from "./private-trace";
import { PERSONALITY_PROMPTS } from "./prompts/personalities";
import { decisionArtifact } from "./semantics/decision";
import type { AgentToolSemanticDecoder } from "./semantics/decoder";
import { messageArtifact } from "./semantics/response";
import type { TurnRequest } from "./turn";
import { createHash } from "node:crypto";

/** One coordinator per seat. Retry, recovery, provider ordering and accounting stay outside phase code. */
export class AgentProvider {
  private readonly execution: ProviderExecutionCoordinator;
  private readonly providerManifest: readonly LlmProviderRuntime[];
  private readonly decisionContractVersion: InfluenceDecisionContractVersion;
  private readonly modelCapabilities: ModelRequestCapabilities;
  private readonly reasoningPolicy: ModelReasoningPolicy;
  private readonly options: InfluenceAgentOptions;
  private durableProviderTurnBinding: DurableProviderTurnBinding | null = null;
  readonly trace: AgentTrace;

  constructor(
    private readonly seat: AgentSeat,
    provider: AgentProviderClient,
    model: string,
    options: InfluenceAgentOptions,
  ) {
    const providerProfileId = options.providerProfileId ?? "openai";
    this.trace = new AgentTrace(seat.name, options.privateTraceSink);
    this.options = { ...options };
    this.modelCapabilities = options.modelCapabilities ?? inferModelCapabilities(model, providerProfileId);
    this.reasoningPolicy = options.reasoningPolicy ?? "action-policy";
    this.decisionContractVersion = options.decisionContractVersion ?? CURRENT_INFLUENCE_DECISION_CONTRACT_VERSION;
    this.execution = new ProviderExecutionCoordinator({ hooks: options.providerExecutionHooks });
    this.providerManifest = options.providerManifest?.length
      ? options.providerManifest.map((entry) => ({ ...entry }))
      : [
          {
            adapter: isLlmProviderAdapter(provider) ? provider : createProviderAdapter(providerProfileId, provider),
            catalogId: options.catalogId ?? `${providerProfileId}:${model}`,
            providerProfileId: providerProfileId,
            modelId: model,
            modelCapabilities: this.modelCapabilities,
            reasoningPolicy: this.reasoningPolicy,
            ...(options.openAIReasoningSummary && {
              openAIReasoningSummary: options.openAIReasoningSummary,
            }),
            position: 0,
            role: "primary",
          },
        ];
  }

  setDurableProviderTurnBinding(binding: DurableProviderTurnBinding | null): void {
    this.durableProviderTurnBinding = binding ? structuredClone(binding) : null;
  }

  private startProviderCall(trace: PrivateDecisionTraceContext): ProviderLogicalCallExecution {
    return this.execution.startCall({
      ...(trace.gameId && { gameId: trace.gameId }),
      ...(trace.ownerEpoch && { ownerEpoch: trace.ownerEpoch }),
      actor: trace.actor,
      action: trace.action,
      ...(trace.phase && { phase: trace.phase }),
      ...(trace.round !== undefined && { round: trace.round }),
      semantic: this.durableProviderTurnBinding?.semanticCoordinate ??
        trace.semanticCoordinate ?? {
          version: 1,
          kind: "phase_call",
          phase: trace.phase ?? Phase.INIT,
          round: trace.round ?? 0,
          canonicalEventSequence: trace.boundary?.currentEventSequence ?? 0,
          callSlot: 1,
        },
      ...(this.durableProviderTurnBinding
        ? {
            durableTurn: {
              turnId: this.durableProviderTurnBinding.turnId,
              subcallSlot: this.durableProviderTurnBinding.subcallSlot,
            },
          }
        : {}),
    });
  }

  private buildSeatToolExecutor(request: TurnRequest): ModelToolExecutor | undefined {
    if (this.options.seatToolsEnabled === false) return undefined;
    const ctx = request.phaseContext;
    const maxToolRounds = request.policy.toolRounds;
    if (maxToolRounds <= 0) {
      return {
        maxToolRounds: 0,
        tools: SEAT_TOOL_DEFINITIONS,
        executeTool: () => JSON.stringify({ ok: false, error: "Seat tools are disabled on single-shot turns." }),
      };
    }
    const bridge = createSeatToolBridge({
      selfId: this.seat.id,
      selfName: this.seat.name,
      allPlayers: this.seat.allPlayers,
      phaseContext: ctx,
      beliefLedger: this.seat.getBeliefLedger(),
      ...(this.options.externalMemorySearch && { externalMemorySearch: this.options.externalMemorySearch }),
      ...(request.signal && { signal: request.signal }),
    });
    return {
      maxToolRounds,
      tools: bridge.tools,
      executeTool: (toolName, rawArguments) => bridge.execute(toolName, rawArguments),
    };
  }

  private outputLimit(request: TurnRequest, kind: "message" | "decision") {
    const minimum = kind === "message" ? 4096 : REASONING_OUTPUT_TOKEN_FLOORS.low;
    if (!this.modelCapabilities.supportsReasoningEffort && !this.modelCapabilities.usesMaxCompletionTokens)
      return minimum;
    const effort = this.modelCapabilities.supportsReasoningEffort
      ? this.reasoningPolicy === "action-policy"
        ? request.policy.effort
        : this.reasoningPolicy
      : undefined;
    return Math.max(minimum, request.policy.outputFloor ?? 0, reasoningOutputTokenFloor(effort));
  }

  private invoke<T>(
    request: TurnRequest,
    artifact: ExactStructuredOutputArtifact<T>,
    kind: "message" | "decision",
  ) {
    const { seat, options } = this;
    let outputTokenLimit = this.outputLimit(request, kind);
    const lineage = options.promptCacheLineage ?? seat.gameId;
    const cacheKey = `influence:${createHash("sha256").update(`${lineage}:${seat.id}`).digest("hex").slice(0, 24)}`;
    const summary = options.openAIReasoningSummary;
    const toolExecutor = this.buildSeatToolExecutor(request);
    const invocation: ModelInvocation<T> = {
      messages: request.messages,
      contextSpans: request.contextSpans,
      compactionCharacter: {
        personality: seat.personalityPrompt ?? PERSONALITY_PROMPTS[seat.personality],
        backstory: seat.backstory,
        strategy: seat.strategyInstructions ?? "",
        currentStrategy: JSON.stringify(seat.getBeliefLedger()),
      },
      result: { kind: "structured", artifact },
      outputTokenLimit,
      reasoning: { effort: request.policy.effort, ...(summary && { summary }) },
      temperature: options.temperature ?? 0.7,
      promptCache: { key: cacheKey, ttl: "30m" },
      ...(toolExecutor && { toolExecutor }),
    };
    return executeModelInvocation<T, T>({
      call: this.startProviderCall(request.privateTrace),
      runtimes: this.providerManifest,
      invocation: () => ({ ...invocation, outputTokenLimit }),
      maxAttempts: options.structuredCallMaxAttempts ?? 2,
      cancellationSignal: request.signal,
      onContextSummary: (outcome) => this.trace.recordTokenUsage(outcome, `${seat.name}/context-summary`),
      validate: (_outcome, value) =>
        value
          ? { status: "usable", value }
          : {
              status: "unusable",
              kind: "malformed_output",
              message:
                kind === "message"
                  ? "Structured AgentResponse was not decoded."
                  : `JSON response was not decoded for ${artifact.name}`,
            },
      onRetry: (record) => {
        if (kind === "message") {
          if (record.outcome.kind === "empty_output" || record.outcome.kind === "undecodable_structured_output")
            outputTokenLimit *= 2;
          return;
        }
        if (record.outcome.kind === "undecodable_structured_output")
          outputTokenLimit = Math.ceil(outputTokenLimit * 1.5);
        console.warn(
          `[${seat.name}] callDecision(${artifact.name}) attempt ${record.attemptOrdinal} failed, retrying: ${record.outcome.kind}`,
        );
      },
    });
  }

  async speak(request: TurnRequest): Promise<AgentResponse> {
    const sourceKey = `${this.seat.name}/${request.action}`;
    try {
      const result = await this.invoke(request, messageArtifact(request), "message");
      const { value: output, liveOutcome: response } = result;
      if (!response) return output;
      this.trace.recordTokenUsage(response, sourceKey);
      const providerReasoningSummary = extractProviderReasoningSummary(response);
      const visible = withProviderReasoningSummaryDisplay(output, providerReasoningSummary);
      await this.trace.emit({
        options: request,
        response,
        output,
        providerReasoningSummary,
        runtime: this.providerManifest[result.manifestPosition]!,
        acceptedAttemptId: result.acceptedAttemptId,
      });
      return response.reasoning?.content && !visible.reasoningContext
        ? { ...visible, reasoningContext: response.reasoning.content }
        : visible;
    } catch (error) {
      if (request.signal?.aborted || isAbortError(error)) throw error;
      logProviderFailureOrError(
        `[${this.seat.name}] callLLMWithThinking failed after ${this.options.structuredCallMaxAttempts ?? 2} attempts:`,
        error,
      );
      this.trace.recordEmptyResponse(sourceKey);
      if (error instanceof ProviderUnavailableError) return providerAbsentResponse(error);
      throw error;
    }
  }

  async decide<TProviderValue, TDomainValue>(
    request: TurnRequest,
    tool: DecisionSchema,
    decoder: AgentToolSemanticDecoder<TProviderValue, TDomainValue>,
  ): Promise<TDomainValue & { decisionId?: UUID }> {
    const artifact = decisionArtifact(tool, decoder, request, this.decisionContractVersion);
    const { value, liveOutcome, acceptedAttemptId, manifestPosition } = await this.invoke(
      request,
      artifact,
      "decision",
    );
    if (!liveOutcome)
      return { ...value, ...(acceptedAttemptId && { decisionId: providerAcceptedDecisionId(acceptedAttemptId) }) };
    this.trace.recordTokenUsage(liveOutcome, `${this.seat.name}/${request.action}`);
    const providerReasoningSummary = extractProviderReasoningSummary(liveOutcome);
    const reasoningContext =
      liveOutcome.reasoning?.content ||
      (providerReasoningSummary ? providerReasoningSummaryDisplay(providerReasoningSummary) : undefined);
    const args = reasoningContext ? { ...value, reasoningContext } : value;
    const decisionId = await this.trace.emit({
      options: request,
      response: liveOutcome,
      output: args,
      toolName: artifact.name,
      toolArguments: args,
      providerReasoningSummary,
      runtime: this.providerManifest[manifestPosition]!,
      acceptedAttemptId,
    });
    return { ...args, ...(decisionId ? { decisionId } : {}) };
  }

  getRetrospectiveSpeaker() {
    return {
      id: this.seat.id,
      name: this.seat.name,
      personality: this.seat.personalityPrompt ?? PERSONALITY_PROMPTS[this.seat.personality],
      backstory: this.seat.backstory,
      strategy: this.seat.strategyInstructions ?? "",
    };
  }

  async prepareRetrospectiveSetup(signal?: AbortSignal) {
    return {
      speaker: this.getRetrospectiveSpeaker(),
      capacities: await prepareRetrospectiveCapacityPolicy(this.providerManifest, signal),
    };
  }

  async getRetrospectiveStatement(
    ctx: PhaseContext,
    retrospective: RetrospectiveSpeakerContext,
    options?: AgentCallOptions,
  ): Promise<RetrospectiveSpeechV1> {
    options?.signal?.throwIfAborted();
    if (
      ctx.phase !== Phase.RETROSPECTIVE ||
      ctx.gameId !== retrospective.request.gameId ||
      ctx.selfId !== this.seat.id ||
      retrospective.self.id !== this.seat.id ||
      retrospective.self.name !== this.seat.name ||
      retrospective.game.outcome.gameKind !== "influence"
    ) {
      throw new RetrospectiveContractError(
        "Retrospective does not match this Influence agent's execution boundary",
      );
    }
    const prepared = prepareRetrospectiveInvocation(retrospective, this.providerManifest, options?.signal);
    const call = this.startProviderCall({
      gameId: ctx.gameId,
      action: "retrospective-statement",
      actor: { id: this.seat.id, name: this.seat.name, role: "player" },
      phase: ctx.phase,
      round: ctx.round,
      semanticCoordinate: ctx.providerSemanticCoordinate ?? {
        version: 1,
        kind: "phase_call",
        phase: ctx.phase,
        round: ctx.round,
        canonicalEventSequence: ctx.providerCallBoundaryEventSequence ?? 0,
        callSlot: retrospective.request.ordinal + 1,
      },
    });
    const result = await executeModelInvocation({
      onContextSummary: (outcome) => {
        this.trace.recordTokenUsage(outcome, `${this.seat.name}/context-summary`);
      },
      call,
      runtimes: prepared.runtimes,
      invocation: prepared.invocation,
      beforeDispatch: prepared.beforeDispatch,
      maxAttempts: this.options.structuredCallMaxAttempts ?? retrospectiveAttemptsPerModel("influence"),
      cancellationSignal: options?.signal,
      requestSignalFactory: () => providerDeadlineSignal(300_000),
      validate: (_outcome, value) =>
        value
          ? { status: "usable", value }
          : {
              status: "unusable",
              kind: "undecodable_structured_output",
              message: "Missing retrospective statement",
            },
    });

    if (result.liveOutcome)
      this.trace.recordTokenUsage(result.liveOutcome, `${this.seat.name}/retrospective-statement`);
    return result.value;
  }
}
