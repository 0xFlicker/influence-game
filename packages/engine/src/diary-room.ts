/**
 * Influence Game - Diary Room
 *
 * Handles diary room interviews and revealable thinking.
 */

import type { GameState } from "./game-state";
import type { TranscriptLogger } from "./transcript-logger";
import type { ContextBuilder } from "./context-builder";
import type { IHouseInterviewer, DiaryRoomContext } from "./house-interviewer";
import type { UUID, GameConfig } from "./types";
import { Phase } from "./types";
import type {
  IAgent,
  PhaseContext,
  RecallPromptClass,
  StrategicDecisionMetadata,
} from "./game-runner.types";
import type { CognitionTurnApplicationResult } from "./player-belief-ledger";
import { emptyRecallContinuitySnapshot } from "./context-recall-plan";
import { transcriptThinkingFor } from "./phases/phase-runner-context";
import { isProviderFallbackEligible, withProviderAdmissionGuard } from "./provider-execution";
import { drainProviderCalls } from "./provider-batch";
import {
  buildDiaryHighlightId,
  buildDiaryHighlightSelectionContext,
  diaryHighlightsArtifact,
  type DiaryHighlightCandidate,
} from "./diary-highlights";
import type { PhaseRunnerContext } from "./phases/phase-runner-context";

type DiaryDispatch = <T>(call: () => Promise<T>) => Promise<T>;

export class DiaryRoom {
  /** Diary room entries: question/answer pairs per agent per phase */
  readonly diaryEntries: Array<{ round: number; precedingPhase: Phase; agentId: UUID; agentName: string; question: string; answer: string }> = [];
  /** @deprecated Thinking is now stored on transcript entries via the `thinking` field. */
  readonly thinkingEntries: Array<{ round: number; phase: Phase; agentId: UUID; agentName: string; text: string }> = [];
  /** Name of the most recently eliminated player (for diary room context) */
  lastEliminatedName: string | null = null;

  constructor(
    private readonly gameState: GameState,
    private readonly logger: TranscriptLogger,
    private readonly contextBuilder: ContextBuilder,
    private readonly agents: Map<UUID, IAgent>,
    private readonly config: GameConfig,
    private readonly houseInterviewer: IHouseInterviewer,
    private readonly beforeAcceptedCommit?: () => Promise<void> | void,
  ) {
    this.hydrateAcceptedDiaryHistory();
  }

  /**
   * Restore accepted Q&A from typed transcript coordinates. Questions carry an
   * engine-written recipient ID; answers carry the speaker player ID. The text
   * remains opaque presentation and is never inspected for game facts.
   */
  private hydrateAcceptedDiaryHistory(): void {
    const pendingQuestions = new Map<UUID, {
      round: number;
      precedingPhase: Phase;
      question: string;
    }>();
    let precedingPhase = Phase.INIT;
    for (const entry of this.logger.transcript) {
      if (entry.phase !== Phase.DIARY_ROOM) {
        precedingPhase = entry.phase;
        continue;
      }
      if (entry.scope !== "diary") continue;
      const recipientId = entry.speakerPlayerId == null && entry.to?.length === 1
        ? entry.to[0]
        : undefined;
      if (recipientId && this.agents.has(recipientId)) {
        pendingQuestions.set(recipientId, {
          round: entry.round,
          precedingPhase,
          question: entry.text,
        });
        continue;
      }
      const playerId = entry.speakerPlayerId;
      if (!playerId) continue;
      const question = pendingQuestions.get(playerId);
      const agent = this.agents.get(playerId);
      if (!question || !agent) continue;
      this.diaryEntries.push({
        round: question.round,
        precedingPhase: question.precedingPhase,
        agentId: playerId,
        agentName: agent.name,
        question: question.question,
        answer: entry.text,
      });
      pendingQuestions.delete(playerId);
    }
  }

  /**
   * Run a diary room session after a game phase completes.
   */
  async runDiaryRoom(precedingPhase: Phase): Promise<void> {
    const allowedPhases = this.config.diaryRoomAfterPhases;
    if (allowedPhases && !allowedPhases.includes(precedingPhase)) {
      return;
    }

    this.logger.logSystem(`--- Diary Room (after ${precedingPhase}) ---`, Phase.DIARY_ROOM);
    const alivePlayers = this.gameState.getAlivePlayers();
    // Fence new calls after a fatal error without cancelling peers whose
    // dispatched responses still need to settle and save their evidence.
    let fatalFailure: { error: unknown } | undefined;
    const stopDispatch = (error: unknown) => { fatalFailure ??= { error }; };
    const assertCanDispatch = () => { if (fatalFailure) throw fatalFailure.error; };
    const dispatch: DiaryDispatch = async call => {
      assertCanDispatch();
      try {
        return await withProviderAdmissionGuard(assertCanDispatch, call);
      } catch (error) {
        if (!isProviderFallbackEligible(error)) stopDispatch(error);
        throw error;
      }
    };
    const drainInterviews = async (calls: Promise<void>[]) => {
      try {
        await drainProviderCalls(calls);
      } catch (error) {
        throw fatalFailure ? fatalFailure.error : error;
      }
    };

    await drainInterviews(
      alivePlayers.map(async (player) => {
        const agent = this.agents.get(player.id);
        if (!agent) return;
        try {
          await this.runDiaryInterview(precedingPhase, player.id, player.name, false, dispatch);
        } catch (error) {
          if (!isProviderFallbackEligible(error)) {
            stopDispatch(error);
            throw error;
          }
          console.error(`[DiaryRoom] Interview failed for ${player.name}, skipping:`, error);
        }
      }),
    );

    // During Judgment, also interview active jury members
    if (this.gameState.endgameStage === "judgment") {
      const activeJury = this.contextBuilder.getActiveJury();
      await drainInterviews(
        activeJury.map(async (juror) => {
          const agent = this.agents.get(juror.playerId);
          if (!agent) return;
          try {
            await this.runDiaryInterview(precedingPhase, juror.playerId, juror.playerName, true, dispatch);
          } catch (error) {
            if (!isProviderFallbackEligible(error)) {
              stopDispatch(error);
              throw error;
            }
            console.error(`[DiaryRoom] Juror interview failed for ${juror.playerName}, skipping:`, error);
          }
        }),
      );
    }
  }

  /**
   * Run a single diary room interview session with one player.
   */
  private async runDiaryInterview(
    precedingPhase: Phase,
    playerId: UUID,
    playerName: string,
    isJuror: boolean,
    dispatch: DiaryDispatch,
  ): Promise<void> {
    const maxFollowUps = this.config.maxDiaryFollowUps ?? 1;
    const MAX_QUESTIONS = 1 + maxFollowUps;
    const agent = this.agents.get(playerId)!;
    const label = isJuror ? `${playerName} (juror)` : playerName;
    const houseLabel = isJuror ? `House -> ${playerName} (juror)` : `House -> ${playerName}`;
    const sessionEventSequence = this.sessionEventSequence();
    const phaseContext = this.contextBuilder.buildPhaseContext(
      playerId,
      Phase.DIARY_ROOM,
      undefined,
      isJuror || undefined,
    );
    const previousDiaryEntries = this.diaryEntries
      .filter((entry) => entry.agentId === playerId)
      .map((entry) => ({ round: entry.round, question: entry.question, answer: entry.answer }));

    const diaryContext = this.buildDiaryRoomContext(
      precedingPhase,
      playerId,
      playerName,
      sessionEventSequence,
      agent,
      isJuror,
      phaseContext,
      previousDiaryEntries,
    );
    const sessionExchanges: Array<{ question: string; answer: string }> = [];

    // First question
    const firstQuestion = await dispatch(() => this.houseInterviewer.generateQuestion(diaryContext));
    this.logger.logDiary(houseLabel, firstQuestion, undefined, undefined, playerId, null);

    const ctx = this.buildAgentDiaryContext(agent, playerId, isJuror, phaseContext);
    ctx.providerSemanticCoordinate = {
      version: 1,
      kind: "diary_exchange",
      sessionEventSequence,
      playerId,
      exchangeOrdinal: 1,
    };
    const firstResponse = await dispatch(() => agent.getDiaryEntry(ctx, firstQuestion, sessionExchanges));
    if (firstResponse.providerAbsence) return;
    await this.beforeAcceptedCommit?.();
    const firstTranscriptThinking = transcriptThinkingFor(
      agent,
      firstResponse.thinking,
      firstResponse.reasoningContext,
      firstResponse,
    );
    this.logger.logDiary(label, firstResponse.message, firstTranscriptThinking.thinking, firstTranscriptThinking.reasoningContext, undefined, playerId);
    const firstCognitionResult = this.commitDiaryCognition(agent, firstResponse, isJuror);
    this.logger.emitAgentTurn({
      phase: Phase.DIARY_ROOM,
      action: "diary-answer",
      actor: { id: playerId, name: playerName, role: isJuror ? "juror" : "player" },
      visibility: "diary",
      response: {
        question: firstQuestion,
        message: firstResponse.message,
        precedingPhase,
        followUpIndex: 0,
      },
      ...(firstTranscriptThinking.decisionId && { decisionId: firstTranscriptThinking.decisionId }),
      ...(firstCognitionResult && { cognitionResult: firstCognitionResult }),
      thinking: firstResponse.thinking,
      reasoningContext: firstResponse.reasoningContext,
      scope: "diary",
      text: firstResponse.message,
    });

    sessionExchanges.push({ question: firstQuestion, answer: firstResponse.message });
    this.diaryEntries.push({
      round: this.gameState.round,
      precedingPhase,
      agentId: playerId,
      agentName: playerName,
      question: firstQuestion,
      answer: firstResponse.message,
    });

    // Follow-up loop
    for (let i = 1; i < MAX_QUESTIONS; i++) {
      const result = await dispatch(() => this.houseInterviewer.generateFollowUpOrClose(diaryContext, sessionExchanges));

      if (result.type === "close") {
        break;
      }

      this.logger.logDiary(houseLabel, result.question, undefined, undefined, playerId, null);

      const followUpContext = this.buildAgentDiaryContext(agent, playerId, isJuror, phaseContext);
      followUpContext.providerSemanticCoordinate = {
        version: 1,
        kind: "diary_exchange",
        sessionEventSequence,
        playerId,
        exchangeOrdinal: i + 1,
      };
      const followUpResponse = await dispatch(() => agent.getDiaryEntry(followUpContext, result.question, sessionExchanges));
      if (followUpResponse.providerAbsence) break;
      await this.beforeAcceptedCommit?.();
      const followUpTranscriptThinking = transcriptThinkingFor(
        agent,
        followUpResponse.thinking,
        followUpResponse.reasoningContext,
        followUpResponse,
      );
      this.logger.logDiary(label, followUpResponse.message, followUpTranscriptThinking.thinking, followUpTranscriptThinking.reasoningContext, undefined, playerId);
      const followUpCognitionResult = this.commitDiaryCognition(agent, followUpResponse, isJuror);
      this.logger.emitAgentTurn({
        phase: Phase.DIARY_ROOM,
        action: "diary-answer",
        actor: { id: playerId, name: playerName, role: isJuror ? "juror" : "player" },
        visibility: "diary",
        response: {
          question: result.question,
          message: followUpResponse.message,
          precedingPhase,
          followUpIndex: i,
        },
        ...(followUpTranscriptThinking.decisionId && { decisionId: followUpTranscriptThinking.decisionId }),
        ...(followUpCognitionResult && { cognitionResult: followUpCognitionResult }),
        thinking: followUpResponse.thinking,
        reasoningContext: followUpResponse.reasoningContext,
        scope: "diary",
        text: followUpResponse.message,
      });

      sessionExchanges.push({ question: result.question, answer: followUpResponse.message });
      this.diaryEntries.push({
        round: this.gameState.round,
        precedingPhase,
        agentId: playerId,
        agentName: playerName,
        question: result.question,
        answer: followUpResponse.message,
      });
    }
  }

  private buildAgentDiaryContext(
    agent: IAgent,
    playerId: UUID,
    isJuror: boolean,
    phaseContext: PhaseContext,
  ) {
    return this.buildDiaryPhaseContext(
      agent,
      playerId,
      isJuror ? "ordinary_speech" : "strategic_decision",
      isJuror,
      phaseContext,
    );
  }

  private buildDiaryPhaseContext(
    agent: IAgent,
    playerId: UUID,
    promptClass: RecallPromptClass,
    isJuror: boolean,
    phaseContext: PhaseContext,
  ): PhaseContext {
    const continuity = agent.getRecallContinuitySnapshot?.() ?? emptyRecallContinuitySnapshot();
    return this.contextBuilder.buildPhaseContextForAgentCall({
      agentId: playerId,
      phase: Phase.DIARY_ROOM,
      promptClass,
      continuity,
      isEliminated: isJuror || undefined,
      phaseContext,
    });
  }

  private commitDiaryCognition(
    agent: IAgent,
    response: StrategicDecisionMetadata,
    isJuror: boolean,
  ): CognitionTurnApplicationResult | undefined {
    if (isJuror) return undefined;
    return agent.commitCognitionCandidate?.(response, {
      round: this.gameState.round,
      phase: Phase.DIARY_ROOM,
      action: "diary",
      roster: this.gameState.getAllPlayers().map((p) => ({ id: p.id, name: p.name })),
    });
  }

  /**
   * Build the context object passed to the House interviewer.
   */
  private buildDiaryRoomContext(
    precedingPhase: Phase,
    agentId: UUID,
    agentName: string,
    sessionEventSequence: number,
    agent: IAgent,
    isJuror: boolean,
    phaseContext: PhaseContext,
    previousDiaryEntries: DiaryRoomContext["previousDiaryEntries"],
  ): DiaryRoomContext {
    const playerKnowledge = this.buildDiaryPhaseContext(
      agent,
      agentId,
      "strategic_decision",
      isJuror,
      phaseContext,
    );

    return {
      precedingPhase,
      round: this.gameState.round,
      sessionEventSequence,
      agentId,
      agentName,
      playerKnowledge,
      previousDiaryEntries,
    };
  }

  /**
   * Reconstruct completed Q&A candidates for a round's diary session directly from
   * committed transcript entries so durable resume never relies on in-memory state.
   */
  getSessionCandidates(precedingPhase: Phase, round: number): DiaryHighlightCandidate[] {
    const marker = `--- Diary Room (after ${precedingPhase}) ---`;
    let startIndex = -1;
    for (let i = this.logger.transcript.length - 1; i >= 0; i--) {
      const entry = this.logger.transcript[i]!;
      if (entry.round === round && entry.phase === Phase.DIARY_ROOM && entry.scope === "system" && entry.text === marker) {
        startIndex = i + 1;
        break;
      }
    }
    if (startIndex < 0) return [];

    const pendingByPlayer = new Map<UUID, Array<{ question: string; isJuror: boolean }>>();
    const exchangeCounts = new Map<UUID, number>();
    const candidates: DiaryHighlightCandidate[] = [];

    for (let i = startIndex; i < this.logger.transcript.length; i++) {
      const entry = this.logger.transcript[i]!;
      if (entry.round !== round) break;
      if (entry.phase !== Phase.DIARY_ROOM && entry.scope !== "thinking") break;
      if (entry.scope !== "diary") continue;

      const isQuestion = entry.speakerPlayerId == null && entry.to?.length === 1;
      if (isQuestion) {
        const recipientId = entry.to![0]!;
        if (!this.agents.has(recipientId)) continue;
        const queue = pendingByPlayer.get(recipientId) ?? [];
        queue.push({ question: entry.text, isJuror: entry.from.includes("(juror)") });
        pendingByPlayer.set(recipientId, queue);
        continue;
      }

      const playerId = entry.speakerPlayerId
        ?? this.gameState.getAllPlayers().find((p) => p.name === entry.from.replace(/ \(juror\)$/, ""))?.id
        ?? null;
      if (!playerId) continue;
      const queue = pendingByPlayer.get(playerId);
      const pending = queue?.shift();
      if (!pending) continue;
      const exchangeIndex = (exchangeCounts.get(playerId) ?? 0) + 1;
      exchangeCounts.set(playerId, exchangeIndex);
      const playerName = this.gameState.getPlayerName(playerId);
      candidates.push({
        exchangeId: `${playerId}:${exchangeIndex}`,
        playerId,
        playerName,
        isJuror: pending.isJuror || entry.from.includes("(juror)"),
        exchangeIndex,
        question: pending.question,
        answer: entry.text,
        ...(entry.thinking ? { thinking: entry.thinking } : {}),
        ...(entry.reasoningContext ? { reasoningContext: entry.reasoningContext } : {}),
      });
    }

    return candidates;
  }

  /**
   * Ask The House showrunner to select 0..maxSelections highlights from a completed
   * diary room session. Returns ordered selected exchangeIds (may be empty).
   */
  async selectSessionHighlights(
    ctx: PhaseRunnerContext,
    precedingPhase: Phase,
    round: number,
  ): Promise<string[]> {
    if (ctx.config.enableHouseRoundSummaries === false) return [];
    if (!ctx.houseInterviewer.selectDiaryHighlights) return [];
    const candidates = this.getSessionCandidates(precedingPhase, round);
    if (candidates.length === 0) return [];
    const selectionContext = buildDiaryHighlightSelectionContext(ctx, precedingPhase, round, candidates);
    if (selectionContext.maxSelections <= 0) return [];

    const result = await ctx.houseInterviewer.selectDiaryHighlights(selectionContext);
    ctx.logger.emitAgentTurn({
      phase: Phase.DIARY_ROOM,
      action: "house-diary-highlights",
      actor: { id: "house", name: "House", role: "house" },
      visibility: "private",
      response: {
        status: result ? "curated" : "provider_exhausted",
        precedingPhase,
        round,
        candidateCount: candidates.length,
        maxSelections: selectionContext.maxSelections,
        ...(result ? { selected: result.selected } : {}),
      },
    });
    if (!result || result.selected.length === 0) return [];

    const validated = diaryHighlightsArtifact(
      candidates.map((c) => c.exchangeId),
      selectionContext.maxSelections,
    ).decodeAcceptedValue(result);
    if (validated.status !== "valid") {
      throw new Error(`House returned invalid diary highlight selection: ${validated.message}`);
    }
    return validated.value.selected.map((item) => item.exchangeId);
  }

  /** Emit one selected diary Q&A highlight (House question + contestant answer) into viewer dialogue. */
  async emitSelectedHighlight(
    precedingPhase: Phase,
    round: number,
    exchangeId: string,
  ): Promise<boolean> {
    const candidates = this.getSessionCandidates(precedingPhase, round);
    const candidate = candidates.find((item) => item.exchangeId === exchangeId);
    if (!candidate) return false;
    await this.beforeAcceptedCommit?.();
    const highlightId = buildDiaryHighlightId(round, precedingPhase, candidate.exchangeId);
    this.logger.logDiaryHighlight({
      round,
      highlight: {
        highlightId,
        role: "question",
        playerId: candidate.playerId,
        ...(candidate.isJuror ? { isJuror: true } : {}),
        precedingPhase,
        exchangeIndex: candidate.exchangeIndex,
      },
      text: candidate.question,
    });
    this.logger.logDiaryHighlight({
      round,
      highlight: {
        highlightId,
        role: "answer",
        playerId: candidate.playerId,
        ...(candidate.isJuror ? { isJuror: true } : {}),
        precedingPhase,
        exchangeIndex: candidate.exchangeIndex,
      },
      text: candidate.answer,
      ...(candidate.thinking ? { thinking: candidate.thinking } : {}),
      ...(candidate.reasoningContext ? { reasoningContext: candidate.reasoningContext } : {}),
    });
    return true;
  }

  /** Convenience for non-durable / classic games: curate and emit highlights in one call. */
  async curateAndEmitHighlights(
    ctx: PhaseRunnerContext,
    precedingPhase: Phase,
    round: number = this.gameState.round,
  ): Promise<string[]> {
    const selectedIds = await this.selectSessionHighlights(ctx, precedingPhase, round);
    for (const exchangeId of selectedIds) {
      await this.emitSelectedHighlight(precedingPhase, round, exchangeId);
    }
    return selectedIds;
  }

  private sessionEventSequence(): number {
    return (this.gameState.getCanonicalEvents().at(-1)?.sequence ?? 0) + 1;
  }

}
