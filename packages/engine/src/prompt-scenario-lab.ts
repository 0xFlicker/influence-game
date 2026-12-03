import { beginConversation, conversationPrompt } from "./open-conversation";
/**
 * Producer-only prompt scenario replay.
 *
 * A scenario freezes one real decision point (context, continuity, and the
 * actor-visible transcript) so context changes can be compared without
 * running another full game. The runner returns structural diagnostics only;
 * captured prompt text and model output stay inside the caller's private pack.
 * "Private" is an Influence visibility boundary, not repository secrecy: a
 * source pack may be committed when a maintainer explicitly accepts it.
 */

import type OpenAI from "openai";
import { InfluenceAgent, type Personality } from "./agent";
import { GameState } from "./game-state";
import {
  compileRecallPlan,
  estimateTokensFromChars,
  toStructuralRecallPlanReceipt,
} from "./context-recall-plan";
import {
  PLAYER_CONTINUITY_CAPSULE_VERSION,
  type PhaseContext,
  type PrivateDecisionTrace,
  type PromptReuseReceipt,
  type RecallContinuitySnapshot,
  type RecallPlanReceipt,
  type RecallPromptClass,
  type TranscriptEntry,
} from "./game-runner.types";
import type {
  CognitionTurnApplicationResult,
  PlayerBeliefLedger,
  SceneTacticalNote,
} from "./player-belief-ledger";
import { Phase, type UUID } from "./types";

export type PromptScenarioAction =
  | {
      readonly kind: "plea";
      readonly response: {
        readonly message: string;
        readonly thinking?: string;
        readonly posture?: unknown;
        readonly tacticalNote?: unknown;
        readonly beliefUpdates?: unknown;
      };
    }
  | {
      readonly kind: "vote";
      readonly response: {
        readonly empower: string;
        readonly thinking?: string;
        readonly posture?: unknown;
        readonly tacticalNote?: unknown;
        readonly beliefUpdates?: unknown;
      };
    };

/**
 * Producer-visible input pack. It may contain real game data and must never be
 * copied into the content-free structural report. Explicitly accepted source
 * packs may be committed as deterministic fixtures.
 */
export interface PromptScenario {
  /** Random, opaque key minted by the private scenario-pack producer. */
  readonly reportKey: string;
  /** Stable opaque key shared by baseline/candidate variants of the same snapshot. */
  readonly comparisonKey: string;
  readonly actor: {
    readonly id: UUID;
    readonly name: string;
    readonly personality: Personality;
  };
  readonly model: string;
  /** Full game roster, including eliminated players, for faithful hydration. */
  readonly fullRoster: readonly PhaseContext["alivePlayers"][number][];
  readonly promptClass: RecallPromptClass;
  readonly phaseContext: PhaseContext;
  readonly continuity: RecallContinuitySnapshot;
  readonly transcript: readonly TranscriptEntry[];
  readonly action: PromptScenarioAction;
}

export interface PromptScenarioStructuralReport {
  readonly version: 1;
  /** Opaque producer-minted key; never a real game, player, trace, or scenario ID. */
  readonly scenarioKey: string;
  readonly comparisonKey: string;
  readonly action: PromptScenarioAction["kind"];
  readonly model: string;
  readonly renderedPrompt: {
    readonly characters: number;
    readonly tokenEstimate: number;
    /** Recall Plan lane characters only; useful for exposing renderer drift. */
    readonly planLaneCharacters: number;
    /**
     * Difference between rendered prompt characters and the structured Recall
     * Plan lanes. This is a renderer-drift signal, not an exact section sum.
     */
    readonly rendererOverheadCharacters: number;
  };
  readonly recallPlanReceipt: RecallPlanReceipt;
  /** Prompt-content fingerprints only; actor lane and all raw text are removed. */
  readonly requestFingerprint?: Omit<PromptReuseReceipt, "lane" | "comparable" | "reusableCharacters" | "reusableTokenEstimate" | "firstBreak">;
}

export interface PromptScenarioComparison {
  readonly baselineScenarioKey: string;
  readonly candidateScenarioKey: string;
  readonly action: PromptScenarioAction["kind"];
  readonly renderedPrompt: {
    readonly tokenEstimateDelta: number;
    readonly rendererOverheadCharactersDelta: number;
  };
  readonly recall: {
    readonly historySelectionDelta: number;
    readonly protectedOverflowChanged: boolean;
  };
}

export interface PromptScenarioDiaryResponse {
  readonly message: string;
  readonly thinking?: string;
  readonly posture?: unknown;
  readonly tacticalNote?: unknown;
  readonly beliefUpdates?: unknown;
}

export interface PromptScenarioSourceDecision {
  readonly decisionId: UUID;
  readonly evidenceManifestId: UUID;
  readonly transcriptIds: readonly number[];
  readonly totalTokens: number;
}

export interface PromptScenarioSourceProvenance {
  readonly acceptedAt: string;
  readonly label: string;
  readonly game: {
    readonly id: UUID;
    readonly slug: string;
    readonly status: "completed";
    readonly startedAt: string;
    readonly endedAt: string;
    readonly playerCount: number;
    readonly modelCatalogId: string;
    readonly serviceTier: string;
    readonly reasoningPolicy: string;
    readonly sourceRevision: string;
    readonly formatManifest: readonly string[];
  };
  readonly canonical: {
    readonly priorEliminationSequence: number;
    readonly eliminationSequence: number;
    readonly roundResultSequence: number;
    readonly eliminatedPlayerId: UUID;
  };
  readonly decisions: {
    readonly firstDiary: PromptScenarioSourceDecision;
    readonly followUpDiary: PromptScenarioSourceDecision;
    readonly nextLobby: PromptScenarioSourceDecision;
    readonly nextVote: PromptScenarioSourceDecision;
  };
}

export interface PromptScenarioChain {
  readonly reportKey: string;
  readonly comparisonKey: string;
  readonly source: PromptScenarioSourceProvenance;
  readonly actor: PromptScenario["actor"];
  readonly model: string;
  readonly fullRoster: PromptScenario["fullRoster"];
  /** Earlier eliminations needed to recreate the accepted round's living board. */
  readonly previouslyEliminatedPlayerIds: readonly UUID[];
  readonly phaseContext: PhaseContext;
  readonly continuity: RecallContinuitySnapshot;
  readonly transcript: readonly TranscriptEntry[];
  readonly eliminatedPlayerId: UUID;
  readonly diary: {
    readonly firstQuestion: string;
    readonly firstResponse: PromptScenarioDiaryResponse;
    readonly followUp?: {
      readonly question: string;
      readonly response: PromptScenarioDiaryResponse;
    };
  };
  /** The actual first paid strategic boundary after the accepted diary closes. */
  readonly nextLobby: {
    readonly response: PromptScenarioDiaryResponse;
  };
  /** The first structured choice after that lobby, retained for legal-choice scoring. */
  readonly nextVote: {
    readonly publicMessages: PhaseContext["publicMessages"];
    readonly transcriptAppend: readonly TranscriptEntry[];
    readonly response: {
      readonly empower: string;
      readonly thinking?: string;
      readonly posture?: unknown;
      readonly tacticalNote?: unknown;
      readonly beliefUpdates?: unknown;
    };
  };
}

export interface PromptScenarioChainStructuralReport {
  readonly version: 3;
  readonly scenarioKey: string;
  readonly comparisonKey: string;
  readonly model: string;
  readonly canonicalElimination: {
    readonly committed: true;
    readonly sequence: number;
    readonly survivorCount: number;
  };
  readonly diary: {
    readonly firstMessageAccepted: true;
    readonly firstCognitionStatus: CognitionTurnApplicationResult["status"];
    readonly followUpPresent: boolean;
    readonly followUpCognitionStatus?: CognitionTurnApplicationResult["status"];
  };
  readonly nextEligibleDecision: {
    readonly action: "lobby";
    readonly modelActionAccepted: true;
    readonly cognitionStatus: CognitionTurnApplicationResult["status"];
  };
  readonly choiceDecision: {
    readonly action: "vote";
    readonly legalChoiceCount: number;
    readonly modelActionAccepted: true;
    readonly selectedTargetWasLiving: true;
    readonly cognitionStatus: CognitionTurnApplicationResult["status"];
  };
  readonly finalCognition: {
    readonly revision: number;
    readonly hasPosture: boolean;
    readonly beliefEntryCount: number;
    readonly tacticalNoteCount: number;
  };
  readonly renderedPrompts: ReadonlyArray<{
    readonly action: "diary" | "lobby" | "vote";
    readonly characters: number;
    readonly tokenEstimate: number;
  }>;
  readonly requestFingerprints: ReadonlyArray<
    NonNullable<PromptScenarioStructuralReport["requestFingerprint"]>
  >;
}

export interface PromptScenarioChainPrivatePack {
  readonly scenario: PromptScenarioChain;
  readonly canonicalEvents: ReturnType<GameState["getCanonicalEvents"]>;
  readonly providerRequests: ReadonlyArray<Record<string, unknown>>;
  readonly decisionTraces: readonly PrivateDecisionTrace[];
  readonly firstDiaryResponse: Awaited<ReturnType<InfluenceAgent["getDiaryEntry"]>>;
  readonly firstCognitionResult: CognitionTurnApplicationResult;
  readonly followUpDiaryResponse?: Awaited<ReturnType<InfluenceAgent["getDiaryEntry"]>>;
  readonly followUpCognitionResult?: CognitionTurnApplicationResult;
  readonly nextLobbyResponse: Awaited<ReturnType<InfluenceAgent["getLobbyMessage"]>>;
  readonly nextLobbyCognitionResult: CognitionTurnApplicationResult;
  readonly nextVoteResponse: Awaited<ReturnType<InfluenceAgent["getVotes"]>>;
  readonly nextVoteCognitionResult: CognitionTurnApplicationResult;
  readonly finalBeliefLedger: PlayerBeliefLedger;
  readonly finalTacticalNotes: readonly SceneTacticalNote[];
}

export interface PromptScenarioChainRun {
  readonly report: PromptScenarioChainStructuralReport;
  readonly privatePack: PromptScenarioChainPrivatePack;
}

function requireOpaqueKey(label: string, value: string): void {
  if (!/^[a-f0-9]{24}$/i.test(value)) {
    throw new Error(`${label} must be a 24-character opaque hexadecimal key.`);
  }
}

function toRequestFingerprint(receipt: PromptReuseReceipt | undefined): PromptScenarioStructuralReport["requestFingerprint"] {
  if (!receipt) return undefined;
  const { lane: _lane, comparable: _comparable, reusableCharacters: _reusableCharacters, reusableTokenEstimate: _reusableTokenEstimate, firstBreak: _firstBreak, ...fingerprint } = receipt;
  return fingerprint;
}

function seedContinuity(
  agent: InfluenceAgent,
  scenario: Pick<PromptScenario, "continuity" | "actor" | "phaseContext">,
): void {
  const continuity = scenario.continuity;
  agent.restoreContinuityCapsule(
    {
      version: PLAYER_CONTINUITY_CAPSULE_VERSION,
      playerId: scenario.actor.id,
      playerName: scenario.actor.name,
      beliefLedger: continuity.beliefLedger,
      sceneTacticalNotes: [...continuity.sceneTacticalNotes],
    },
    {
      livingPlayerNames: scenario.phaseContext.alivePlayers.map((player) => player.name),
    },
  );
}

function defaultCognitionFields(step: {
  readonly posture?: unknown;
  readonly tacticalNote?: unknown;
  readonly beliefUpdates?: unknown;
}): {
  posture: unknown;
  tacticalNote: unknown;
  beliefUpdates: unknown;
} {
  return {
    posture: step.posture !== undefined ? step.posture : null,
    tacticalNote: step.tacticalNote !== undefined ? step.tacticalNote : null,
    beliefUpdates: step.beliefUpdates !== undefined ? step.beliefUpdates : [],
  };
}

function schemaPropertiesFromRequest(
  params: Record<string, unknown>,
): Record<string, unknown> | null {
  const text = params.text;
  if (!text || typeof text !== "object") return null;
  const format = (text as Record<string, unknown>).format;
  if (!format || typeof format !== "object") return null;
  const schema = (format as Record<string, unknown>).schema;
  if (!schema || typeof schema !== "object") return null;
  const properties = (schema as Record<string, unknown>).properties;
  return properties && typeof properties === "object" && !Array.isArray(properties)
    ? (properties as Record<string, unknown>)
    : null;
}

function shapeVoteResponse(
  params: Record<string, unknown>,
  response: { readonly empower: string; readonly thinking?: string; readonly posture?: unknown; readonly tacticalNote?: unknown; readonly beliefUpdates?: unknown },
): Record<string, unknown> {
  const props = schemaPropertiesFromRequest(params);
  return {
    ...(!props || "thinking" in props
      ? { thinking: response.thinking ?? "Fixture vote reasoning." }
      : {}),
    ...(!props || "message" in props ? { message: response.empower } : {}),
    empower: response.empower,
    ...defaultCognitionFields(response),
  };
}

function makeReplayOpenAIStub(
  requests: Array<Record<string, unknown>>,
  action: PromptScenarioAction,
): OpenAI {
  return {
    responses: {
      create: async (params: Record<string, unknown>) => {
        requests.push(params);
        return action.kind === "vote"
          ? fakeResponsesText(shapeVoteResponse(params, action.response))
          : fakeResponsesText({
              thinking: action.response.thinking ?? "Fixture plea reasoning.",
              message: action.response.message,
              ...defaultCognitionFields(action.response),
            });
      },
    },
  } as unknown as OpenAI;
}

type PromptScenarioChainProviderStep =
  | { readonly kind: "diary"; readonly response: PromptScenarioDiaryResponse }
  | { readonly kind: "lobby"; readonly response: PromptScenarioChain["nextLobby"]["response"] }
  | { readonly kind: "vote"; readonly response: PromptScenarioChain["nextVote"]["response"] };

function makeChainReplayOpenAIStub(
  requests: Array<Record<string, unknown>>,
  steps: readonly PromptScenarioChainProviderStep[],
): OpenAI {
  let stepIndex = 0;
  return {
    responses: {
      create: async (params: Record<string, unknown>) => {
        requests.push(params);
        const step = steps[stepIndex];
        stepIndex += 1;
        if (!step) throw new Error("Prompt scenario chain received an unexpected provider retry or extra call.");
        if (step.kind === "lobby") return fakeResponsesText({
          ...step.response,
          thinking: step.response.thinking ?? "Fixture lobby reasoning.",
          noReply: false,
          recipientId: null,
          replyToContributionId: null,
          ...defaultCognitionFields(step.response),
        });
        if (step.kind === "diary") {
          return fakeResponsesText({
            thinking: step.response.thinking ?? "Fixture diary reasoning.",
            message: step.response.message,
            ...defaultCognitionFields(step.response),
          });
        }
        return fakeResponsesText(shapeVoteResponse(params, step.response));
      },
    },
  } as unknown as OpenAI;
}

function lastUserPrompt(request: Record<string, unknown>): string {
  const input = request.input;
  if (typeof input === "string") return input;
  if (!Array.isArray(input)) throw new Error("Prompt scenario replay expected an OpenAI Responses request.");
  for (let index = input.length - 1; index >= 0; index -= 1) {
    const message = input[index];
    if (
      typeof message === "object"
      && message !== null
      && "role" in message
      && "content" in message
      && message.role === "user"
      && typeof message.content === "string"
    ) {
      return message.content;
    }
  }
  throw new Error("Prompt scenario replay did not capture a user prompt.");
}

function fakeResponsesText(value: Record<string, unknown>) {
  return {
    id: "resp_scenario_text",
    object: "response",
    status: "completed",
    output: [{
      id: "msg_scenario_text",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{
        type: "output_text",
        text: JSON.stringify(value),
        annotations: [],
      }],
    }],
  };
}


/**
 * Runs one public agent action against a deterministic fake provider.
 * This intentionally exercises the production prompt path, not a private
 * prompt-builder shortcut.
 */
export async function runPromptScenario(scenario: PromptScenario): Promise<PromptScenarioStructuralReport> {
  requireOpaqueKey("reportKey", scenario.reportKey);
  requireOpaqueKey("comparisonKey", scenario.comparisonKey);
  const requests: Array<Record<string, unknown>> = [];
  const traces: PrivateDecisionTrace[] = [];
  const plan = compileRecallPlan({
    actorId: scenario.actor.id,
    promptClass: scenario.promptClass,
    continuity: scenario.continuity,
    phaseContext: scenario.phaseContext,
    transcript: scenario.transcript,
  });
  const agent = new InfluenceAgent(
    scenario.actor.id,
    scenario.actor.name,
    scenario.actor.personality,
    makeReplayOpenAIStub(requests, scenario.action),
    scenario.model,
    undefined,
    undefined,
    { privateTraceSink: (trace) => { traces.push(trace); } },
  );
  agent.onGameStart(scenario.phaseContext.gameId, scenario.fullRoster.map((player) => ({ ...player })));
  seedContinuity(agent, scenario);

  const context: PhaseContext = {
    ...scenario.phaseContext,
    recallPromptClass: scenario.promptClass,
    recallPlan: plan,
  };
  if (scenario.action.kind === "vote") await agent.getVotes(context);
  else await agent.getPlea(context);

  const prompt = lastUserPrompt(requests[0] ?? {});
  const planLaneCharacters = plan.budget.protectedChars + plan.budget.hotChars + plan.budget.historyChars;
  const trace = traces.at(0);
  const requestFingerprint = toRequestFingerprint(trace?.promptReuse);

  return {
    version: 1,
    scenarioKey: scenario.reportKey,
    comparisonKey: scenario.comparisonKey,
    action: scenario.action.kind,
    model: scenario.model,
    renderedPrompt: {
      characters: prompt.length,
      tokenEstimate: estimateTokensFromChars(prompt.length),
      planLaneCharacters,
      rendererOverheadCharacters: Math.max(0, prompt.length - planLaneCharacters),
    },
    recallPlanReceipt: toStructuralRecallPlanReceipt(plan.receipt),
    ...(requestFingerprint && { requestFingerprint }),
  };
}

function buildChainPhaseContext(
  scenario: PromptScenarioChain,
  agent: InfluenceAgent,
  gameState: GameState,
  phase: Phase,
  options: {
    readonly transcript?: readonly TranscriptEntry[];
    readonly publicMessages?: PhaseContext["publicMessages"];
  } = {},
): PhaseContext {
  const continuity = agent.getRecallContinuitySnapshot();
  const alivePlayers = gameState.getAlivePlayers().map((player) => ({
    id: player.id,
    name: player.name,
    shielded: player.shielded,
  }));
  const latestEliminatedPlayerName = gameState.getAllPlayers()
    .filter((player) => player.status === "eliminated")
    .at(-1)?.name;
  const base: PhaseContext = {
    ...scenario.phaseContext,
    round: gameState.round,
    phase,
    alivePlayers,
    publicMessages: options.publicMessages ?? scenario.phaseContext.publicMessages,
    ...(phase === Phase.DIARY_ROOM
      ? {}
      : { empoweredId: undefined }),
    ...(latestEliminatedPlayerName && { latestEliminatedPlayerName }),
    recallPromptClass: "strategic_decision",
  };
  const recallPlan = compileRecallPlan({
    actorId: scenario.actor.id,
    promptClass: "strategic_decision",
    continuity,
    phaseContext: base,
    transcript: options.transcript ?? scenario.transcript,
  });
  return { ...base, recallPlan };
}

/**
 * Runs the provider-free multi-step contract used by the replacement gate.
 * The structural report is safe to share; the separate private pack deliberately
 * retains complete prompts, model proposals, belief updates, and provenance.
 */
export async function runPromptScenarioChain(
  scenario: PromptScenarioChain,
): Promise<PromptScenarioChainRun> {
  requireOpaqueKey("reportKey", scenario.reportKey);
  requireOpaqueKey("comparisonKey", scenario.comparisonKey);
  if (scenario.eliminatedPlayerId === scenario.actor.id) {
    throw new Error("Prompt scenario chain actor must survive the canonical elimination.");
  }

  const providerRequests: Array<Record<string, unknown>> = [];
  const decisionTraces: PrivateDecisionTrace[] = [];
  const providerSteps: PromptScenarioChainProviderStep[] = [
    { kind: "diary", response: scenario.diary.firstResponse },
    ...(scenario.diary.followUp
      ? [{ kind: "diary" as const, response: scenario.diary.followUp.response }]
      : []),
    { kind: "lobby", response: scenario.nextLobby.response },
    { kind: "vote", response: scenario.nextVote.response },
  ];
  const agent = new InfluenceAgent(
    scenario.actor.id,
    scenario.actor.name,
    scenario.actor.personality,
    makeChainReplayOpenAIStub(providerRequests, providerSteps),
    scenario.model,
    undefined,
    undefined,
    { privateTraceSink: (trace) => { decisionTraces.push(trace); } },
  );
  agent.onGameStart(
    scenario.phaseContext.gameId,
    scenario.fullRoster.map((player) => ({ id: player.id, name: player.name })),
  );
  seedContinuity(agent, scenario);

  const gameState = new GameState(
    scenario.fullRoster.map((player) => ({ id: player.id, name: player.name })),
    { gameId: scenario.phaseContext.gameId, now: () => 1_700_000_000_000 },
  );
  for (const previouslyEliminatedPlayerId of scenario.previouslyEliminatedPlayerIds) {
    gameState.startRound();
    if (!gameState.getPlayer(previouslyEliminatedPlayerId)) {
      throw new Error("Prompt scenario chain prior eliminated player is not in the frozen roster.");
    }
    gameState.eliminatePlayer(previouslyEliminatedPlayerId);
  }
  gameState.startRound();
  if (gameState.round !== scenario.phaseContext.round) {
    throw new Error("Prompt scenario chain prior eliminations must recreate the accepted source round.");
  }
  if (!gameState.getPlayer(scenario.eliminatedPlayerId)) {
    throw new Error("Prompt scenario chain eliminated player is not in the frozen roster.");
  }
  gameState.eliminatePlayer(scenario.eliminatedPlayerId);

  const canonicalEvents = gameState.getCanonicalEvents();
  const eliminationEvent = [...canonicalEvents]
    .reverse()
    .find((event) => event.type === "player.eliminated");
  if (!eliminationEvent) throw new Error("Prompt scenario chain failed to commit canonical elimination.");

  const firstDiaryContext = buildChainPhaseContext(scenario, agent, gameState, Phase.DIARY_ROOM);
  const firstDiaryResponse = await agent.getDiaryEntry(
    firstDiaryContext,
    scenario.diary.firstQuestion,
    [],
  );
  const firstCognitionResult = agent.commitCognitionCandidate(firstDiaryResponse, {
    round: gameState.round,
    phase: Phase.DIARY_ROOM,
    action: "diary",
  });

  let followUpDiaryResponse: Awaited<ReturnType<InfluenceAgent["getDiaryEntry"]>> | undefined;
  let followUpCognitionResult: CognitionTurnApplicationResult | undefined;
  if (scenario.diary.followUp) {
    const followUpContext = buildChainPhaseContext(scenario, agent, gameState, Phase.DIARY_ROOM);
    followUpDiaryResponse = await agent.getDiaryEntry(
      followUpContext,
      scenario.diary.followUp.question,
      [{ question: scenario.diary.firstQuestion, answer: firstDiaryResponse.message }],
    );
    followUpCognitionResult = agent.commitCognitionCandidate(followUpDiaryResponse, {
      round: gameState.round,
      phase: Phase.DIARY_ROOM,
      action: "diary-followup",
    });
  }

  gameState.startRound();
  const nextLobbyContext = buildChainPhaseContext(
    scenario,
    agent,
    gameState,
    Phase.LOBBY,
    { publicMessages: [] },
  );
  nextLobbyContext.conversation = conversationPrompt({ ...beginConversation(nextLobbyContext.alivePlayers.map(p => p.id), "scenario"), nextActorId: agent.id }, nextLobbyContext.alivePlayers, []);
  const nextLobbyResponse = await agent.getLobbyMessage(nextLobbyContext);
  if (!nextLobbyResponse.message.trim()) {
    throw new Error("Prompt scenario chain requires a model-authored next-lobby message.");
  }
  const nextLobbyCognitionResult = agent.commitCognitionCandidate(nextLobbyResponse, {
    round: gameState.round,
    phase: Phase.LOBBY,
    action: "lobby",
  });

  const nextVoteContext = buildChainPhaseContext(
    scenario,
    agent,
    gameState,
    Phase.VOTE,
    {
      transcript: [...scenario.transcript, ...scenario.nextVote.transcriptAppend],
      publicMessages: scenario.nextVote.publicMessages,
    },
  );
  const legalChoiceCount = nextVoteContext.alivePlayers.filter(
    (player) => player.id !== scenario.actor.id,
  ).length;
  if (legalChoiceCount < 2) {
    throw new Error("Prompt scenario chain requires at least two materially different legal next-vote choices.");
  }
  const nextVoteResponse = await agent.getVotes(nextVoteContext);
  if (nextVoteResponse.strategyGameplayAccepted === false) {
    throw new Error("Prompt scenario chain requires a non-fallback accepted next action.");
  }
  const selectedTargetWasLiving = nextVoteContext.alivePlayers.some(
    (player) => player.id === nextVoteResponse.empowerTarget && player.id !== scenario.actor.id,
  );
  if (!selectedTargetWasLiving) {
    throw new Error("Prompt scenario chain next action selected a non-living or self target.");
  }
  const nextVoteCognitionResult = agent.commitCognitionCandidate(nextVoteResponse, {
    round: gameState.round,
    phase: Phase.VOTE,
    action: "vote",
  });
  const finalBeliefLedger = agent.getBeliefLedger();
  const finalTacticalNotes = agent.getSceneTacticalNotes();

  const actionByRequest = providerSteps.map((step) => step.kind);
  const renderedPrompts = providerRequests.map((request, index) => {
    const prompt = lastUserPrompt(request);
    return {
      action: actionByRequest[index] ?? "diary",
      characters: prompt.length,
      tokenEstimate: estimateTokensFromChars(prompt.length),
    };
  });
  const requestFingerprints = decisionTraces
    .map((trace) => toRequestFingerprint(trace.promptReuse))
    .filter((receipt): receipt is NonNullable<typeof receipt> => receipt !== undefined);

  const report: PromptScenarioChainStructuralReport = {
    version: 3,
    scenarioKey: scenario.reportKey,
    comparisonKey: scenario.comparisonKey,
    model: scenario.model,
    canonicalElimination: {
      committed: true,
      sequence: eliminationEvent.sequence,
      survivorCount: gameState.getAlivePlayers().length,
    },
    diary: {
      firstMessageAccepted: true,
      firstCognitionStatus: firstCognitionResult.status,
      followUpPresent: scenario.diary.followUp !== undefined,
      ...(followUpCognitionResult && { followUpCognitionStatus: followUpCognitionResult.status }),
    },
    nextEligibleDecision: {
      action: "lobby",
      modelActionAccepted: true,
      cognitionStatus: nextLobbyCognitionResult.status,
    },
    choiceDecision: {
      action: "vote",
      legalChoiceCount,
      modelActionAccepted: true,
      selectedTargetWasLiving: true,
      cognitionStatus: nextVoteCognitionResult.status,
    },
    finalCognition: {
      revision: finalBeliefLedger.revision,
      hasPosture: finalBeliefLedger.posture !== null,
      beliefEntryCount: finalBeliefLedger.entries.length,
      tacticalNoteCount: finalTacticalNotes.length,
    },
    renderedPrompts,
    requestFingerprints,
  };

  return {
    report,
    privatePack: {
      scenario,
      canonicalEvents,
      providerRequests,
      decisionTraces,
      firstDiaryResponse,
      firstCognitionResult,
      ...(followUpDiaryResponse && { followUpDiaryResponse }),
      ...(followUpCognitionResult && { followUpCognitionResult }),
      nextLobbyResponse,
      nextLobbyCognitionResult,
      nextVoteResponse,
      nextVoteCognitionResult,
      finalBeliefLedger,
      finalTacticalNotes,
    },
  };
}

/** Compare private baseline/candidate runs without returning either prompt. */
export function comparePromptScenarioReports(
  baseline: PromptScenarioStructuralReport,
  candidate: PromptScenarioStructuralReport,
): PromptScenarioComparison {
  if (baseline.action !== candidate.action || baseline.comparisonKey !== candidate.comparisonKey) {
    throw new Error("Prompt scenario comparison requires variants of the same action and opaque snapshot key.");
  }
  return {
    baselineScenarioKey: baseline.scenarioKey,
    candidateScenarioKey: candidate.scenarioKey,
    action: baseline.action,
    renderedPrompt: {
      tokenEstimateDelta: candidate.renderedPrompt.tokenEstimate - baseline.renderedPrompt.tokenEstimate,
      rendererOverheadCharactersDelta:
        candidate.renderedPrompt.rendererOverheadCharacters - baseline.renderedPrompt.rendererOverheadCharacters,
    },
    recall: {
      historySelectionDelta:
        candidate.recallPlanReceipt.selectedLaneCounts.history - baseline.recallPlanReceipt.selectedLaneCounts.history,
      protectedOverflowChanged:
        candidate.recallPlanReceipt.protectedOverflow !== baseline.recallPlanReceipt.protectedOverflow,
    },
  };
}
