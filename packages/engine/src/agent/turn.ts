import { ContextSpans } from "../context-adaptation";
import { toStructuralRecallPlanReceipt } from "../context-recall-plan";
import type {
  AgentResponse,
  PhaseContext,
  PrivateDecisionTraceContext,
  StrategicDecisionMetadata,
} from "../game-runner.types";
import { decisionSpeechPolicy } from "../influence-decision-speech";
import type { DecisionSchema, ModelInvocation, ModelInvocationMessage } from "../model-invocation";
import type { UUID } from "../types";
import type { AgentSeat } from "./continuity";
import { type ActionPolicy, decisionPolicy, type MessageAction, messagePolicy } from "./policy";
import { buildSystemPrompt } from "./prompts/identity";
import { buildInvocationMessages, buildPlayerShortIdMaps, visiblePerformance } from "./prompts/messages";
import { buildUserPrompt } from "./prompts/user";
import type { AgentProvider } from "./provider";
import type { AgentToolSemanticDecoder } from "./semantics/decoder";
import { normalizeStrategicDecisionMetadata } from "./semantics/fields";

export interface TurnRequestOptions {
  readonly action: string;
  readonly policy: ActionPolicy;
  readonly phaseContext: PhaseContext;
  readonly privateTrace: PrivateDecisionTraceContext;
  readonly visual?: PhaseContext["visual"];
  readonly signal?: AbortSignal;
}

export interface TurnRequest extends TurnRequestOptions {
  readonly messages: readonly ModelInvocationMessage[];
  readonly contextSpans: ModelInvocation["contextSpans"];
}

/** A fresh instance per phase call isolates rendered context, action identity and the candidate returned to the runner. */
export class DecisionTurn {
  private readonly spans = new ContextSpans();
  private action?: string;
  private bind?: (result: unknown) => void;

  constructor(
    private readonly seat: AgentSeat,
    private readonly provider: Pick<AgentProvider, "decide" | "speak">,
    readonly ctx: PhaseContext,
  ) {}

  get id() {
    return this.seat.id;
  }

  get name() {
    return this.seat.name;
  }

  get personality() {
    return this.seat.personality;
  }

  get allPlayers() {
    return this.seat.allPlayers;
  }

  playerIds() {
    return buildPlayerShortIdMaps(this.seat, this.ctx);
  }

  userPrompt(context = this.ctx) {
    return buildUserPrompt(this.seat, context, this.spans);
  }

  async run<T, Args extends unknown[]>(
    action: (turn: DecisionTurn, ...args: Args) => Promise<T>,
    ...args: Args
  ): Promise<T> {
    const result = await action(this, ...args);
    this.bind?.(result);
    return result;
  }

  decide<TProviderValue, TDomainValue = TProviderValue>(
    prompt: string,
    tool: DecisionSchema,
    decoder: AgentToolSemanticDecoder<TProviderValue, TDomainValue>,
    signal?: AbortSignal,
  ): Promise<TDomainValue & { decisionId?: UUID }> {
    const request = this.request(prompt, decoder.action, decisionPolicy(decoder.action), signal);
    return this.provider.decide(request, tool, decoder);
  }

  speak(prompt: string, action: MessageAction, signal?: AbortSignal): Promise<AgentResponse> {
    return this.provider.speak(this.request(prompt, action, messagePolicy(action), signal));
  }

  metadata(value: object): StrategicDecisionMetadata {
    if (!this.action) throw new Error("Decision metadata requires a dispatched turn");
    const record = value as Record<string, unknown>;
    const metadata = normalizeStrategicDecisionMetadata(record);
    if (decisionSpeechPolicy(this.action) && typeof record.message === "string")
      metadata.decisionMessage = record.message;
    return metadata;
  }

  private request(prompt: string, action: string, policy: ActionPolicy, signal?: AbortSignal): TurnRequest {
    if (this.action) throw new Error("A phase decision may start only one logical provider call");
    const visual = visiblePerformance(this.ctx, action, policy);
    const options: TurnRequestOptions = {
      action,
      policy,
      signal,
      phaseContext: this.ctx,
      ...(visual && { visual }),
      privateTrace: this.privateTraceContext(this.ctx, action),
    };
    const system = buildSystemPrompt(this.seat, action !== "elimination-message");
    for (const text of [
      this.seat.backstory,
      this.seat.personalityPrompt,
      this.seat.strategyInstructions,
      this.seat.crossGameMemory,
    ])
      if (text) this.spans.add(text);
    const messages = buildInvocationMessages(
      this.seat,
      [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
      options,
    );
    this.action = action;
    this.bind = this.seat.beginTurn(this.ctx, action);
    return { ...options, contextSpans: this.spans.snapshot(), messages };
  }

  private privateTraceContext(ctx: PhaseContext, action: string): PrivateDecisionTraceContext {
    // Structural receipt only — never dialogue/names. Attached beside prompt-reuse at the sink.
    const recallPlanReceipt = toStructuralRecallPlanReceipt(this.seat.resolveRecallPlan(ctx).receipt);
    return {
      gameId: ctx.gameId || this.seat.gameId || undefined,
      action,
      actor: {
        id: this.id,
        name: this.name,
        role: ctx.isEliminated ? "juror" : "player",
      },
      phase: ctx.phase,
      round: ctx.round,
      semanticCoordinate: ctx.providerSemanticCoordinate ?? {
        version: 1,
        kind: "phase_call",
        phase: ctx.phase,
        round: ctx.round,
        canonicalEventSequence: ctx.providerCallBoundaryEventSequence ?? 0,
        callSlot: (ctx.lobbySubRound !== undefined ? ctx.lobbySubRound + 1 : undefined) ?? ctx.mingleBeat ?? 1,
      },
      recallPlanReceipt,
    };
  }
}
