import { describe, expect, it, mock } from "bun:test";
import OpenAI from "openai";
import { InfluenceAgent } from "../agent";
import { ContextBuilder } from "../context-builder";
import { DiaryRoom } from "../diary-room";
import { GameState, createUUID } from "../game-state";
import type {
  AgentResponse,
  CognitionTurnApplicationResult,
  CognitionTurnCandidate,
  GameStreamEvent,
  IAgent,
  PhaseContext,
  PlayerBeliefLedger,
  SceneTacticalNote,
} from "../game-runner.types";
import {
  TemplateHouseInterviewer,
  type DiaryRoomContext,
  type FollowUpResult,
} from "../house-interviewer";
import {
  applyCognitionTurnUpdate,
  cloneBeliefLedger,
  cloneSceneTacticalNotes,
} from "../player-belief-ledger";
import { TranscriptLogger } from "../transcript-logger";
import { DEFAULT_CONFIG, Phase, type UUID } from "../types";
import { ProviderUnavailableError } from "../provider-execution";
import { MockAgent } from "./mock-agent";

class ScriptedDiaryAgent extends MockAgent {
  private ledger: PlayerBeliefLedger;
  private tacticalNotes: SceneTacticalNote[];
  readonly answers: AgentResponse[] = [];
  readonly contexts: PhaseContext[] = [];
  readonly ledgersAtAnswer: PlayerBeliefLedger[] = [];
  readonly notesAtAnswer: SceneTacticalNote[][] = [];
  readonly committedActions: string[] = [];

  constructor(
    id: UUID,
    name: string,
    ledger: PlayerBeliefLedger,
    notes: readonly SceneTacticalNote[] = [],
  ) {
    super(id, name);
    this.ledger = cloneBeliefLedger(ledger);
    this.tacticalNotes = cloneSceneTacticalNotes(notes);
  }

  override getBeliefLedger(): PlayerBeliefLedger {
    return cloneBeliefLedger(this.ledger);
  }

  override getSceneTacticalNotes(): SceneTacticalNote[] {
    return cloneSceneTacticalNotes(this.tacticalNotes);
  }

  override getRecallContinuitySnapshot() {
    return {
      beliefLedger: this.getBeliefLedger(),
      sceneTacticalNotes: this.getSceneTacticalNotes(),
    };
  }

  override commitCognitionCandidate(
    candidate: CognitionTurnCandidate,
    context?: { round?: number; phase?: Phase; action?: string },
  ): CognitionTurnApplicationResult {
    const action = context?.action ?? "diary";
    this.committedActions.push(action);
    const result = applyCognitionTurnUpdate(this.ledger, this.tacticalNotes, {
      selfId: this.id,
      round: context?.round ?? 1,
      phase: context?.phase ?? Phase.DIARY_ROOM,
      action,
      roster: [
        { id: this.id, name: this.name },
        { id: "vera-id", name: "Vera" },
        { id: "mira-id", name: "Mira" },
        { id: "atlas-id", name: "Atlas" },
      ],
      candidate,
    });
    this.ledger = result.ledger;
    this.tacticalNotes = result.sceneTacticalNotes;
    return result;
  }

  override async getDiaryEntry(context: PhaseContext): Promise<AgentResponse> {
    this.contexts.push(context);
    this.ledgersAtAnswer.push(this.getBeliefLedger());
    this.notesAtAnswer.push(this.getSceneTacticalNotes());
    const answer = this.answers.shift();
    if (!answer) throw new Error("scripted diary answer missing");
    return answer;
  }
}

class ScriptedHouse extends TemplateHouseInterviewer {
  readonly followUps: FollowUpResult[] = [];
  readonly followUpContexts: DiaryRoomContext[] = [];
  readonly questionContexts: DiaryRoomContext[] = [];

  override async generateQuestion(context: DiaryRoomContext): Promise<string> {
    this.questionContexts.push(context);
    return "What changed after that eviction?";
  }

  override async generateFollowUpOrClose(
    context: DiaryRoomContext,
  ): Promise<FollowUpResult> {
    this.followUpContexts.push(context);
    return this.followUps.shift() ?? { type: "close", message: "The House closes." };
  }
}

const ACTIVE_LEDGER: PlayerBeliefLedger = {
  version: 1,
  posture: "Keep Vera close while watching Atlas.",
  entries: [
    {
      targetPlayerId: "mira-id",
      targetPlayerName: "Mira",
      stance: "suspect",
      trust: -1,
      commitment: null,
      threatRead: "Test whether Mira repeats the same voting story.",
      updatedRound: 1,
    },
  ],
  revision: 2,
};

function createDiaryHarness(options: {
  ledger?: PlayerBeliefLedger;
  maxFollowUps?: number;
  house?: ScriptedHouse;
  beforeAcceptedCommit?: () => Promise<void> | void;
} = {}) {
  const playerId = createUUID();
  const agent = new ScriptedDiaryAgent(playerId, "Sage", options.ledger ?? ACTIVE_LEDGER);
  const gameState = new GameState([{ id: playerId, name: agent.name }]);
  gameState.startRound();
  const logger = new TranscriptLogger(gameState);
  const contextBuilder = new ContextBuilder(gameState, logger, new Map(), 1);
  const house = options.house ?? new ScriptedHouse();
  const diary = new DiaryRoom(
    gameState,
    logger,
    contextBuilder,
    new Map([[playerId, agent]]),
    {
      ...DEFAULT_CONFIG,
      diaryRoomAfterPhases: [Phase.FORMAT_RESOLVE, Phase.INTRODUCTION],
      maxDiaryFollowUps: options.maxFollowUps ?? 1,
    },
    house,
    options.beforeAcceptedCommit,
  );
  diary.lastEliminatedName = "Nova";
  return { agent, diary, house, logger, playerId, gameState };
}

describe("diary V2 belief ledger and tactical notes", () => {
  it("rehydrates accepted prior Q&A from typed transcript coordinates", () => {
    const playerId = createUUID();
    const agent = new ScriptedDiaryAgent(playerId, "Sage", ACTIVE_LEDGER);
    const gameState = new GameState([{ id: playerId, name: agent.name }]);
    const logger = new TranscriptLogger(gameState);
    logger.logSystem("Lobby complete", Phase.LOBBY);
    logger.logDiary("House -> Sage", "What shifted?", undefined, undefined, playerId);
    logger.logDiary("Sage", "I stopped trusting Atlas.");
    const contextBuilder = new ContextBuilder(gameState, logger, new Map(), 1);

    const diary = new DiaryRoom(
      gameState,
      logger,
      contextBuilder,
      new Map([[playerId, agent]]),
      { ...DEFAULT_CONFIG, diaryRoomAfterPhases: [Phase.LOBBY] },
      new ScriptedHouse(),
    );

    expect(diary.diaryEntries).toEqual([{
      round: 0,
      precedingPhase: Phase.LOBBY,
      agentId: playerId,
      agentName: "Sage",
      question: "What shifted?",
      answer: "I stopped trusting Atlas.",
    }]);
  });

  it("limits House questions to the subject player's knowledge projection and prior diary", async () => {
    const sageId = createUUID();
    const atlasId = createUUID();
    const nyxId = createUUID();
    const rexId = createUUID();
    const gameState = new GameState([
      { id: sageId, name: "Sage" },
      { id: atlasId, name: "Atlas" },
      { id: nyxId, name: "Nyx" },
      { id: rexId, name: "Rex" },
    ]);
    gameState.startRound();
    gameState.recordVote(sageId, atlasId, nyxId);
    gameState.recordRoomAllocations(
      [
        { roomId: 1, round: 1, beat: 1, playerIds: [sageId, atlasId] },
        { roomId: 2, round: 1, beat: 1, playerIds: [nyxId, rexId] },
        { roomId: 1, round: 1, beat: 2, playerIds: [sageId] },
        { roomId: 2, round: 1, beat: 2, playerIds: [atlasId, nyxId, rexId] },
      ],
      [],
      [],
      Phase.MINGLE,
    );

    const logger = new TranscriptLogger(gameState);
    logger.logPublic(atlasId, "PUBLIC_CANARY", Phase.LOBBY);
    logger.logMingleMessage(atlasId, [sageId], "SUBJECT_HEARD_PRIVATE_CANARY");
    logger.logMingleMessage(atlasId, [nyxId], "FOREIGN_PRIVATE_CANARY");
    logger.logSystem("HOUSE_SUMMARY_CANARY", Phase.VOTE, undefined, undefined, "house_summary");
    logger.logDiary("Nyx", "OTHER_DIARY_CANARY");
    logger.logThinking(nyxId, "OPERATOR_TRACE_CANARY", Phase.VOTE);

    const mingleInbox = new Map<UUID, Array<{ from: string; text: string }>>([
      [sageId, [{ from: "Atlas", text: "SUBJECT_HEARD_PRIVATE_CANARY" }]],
      [atlasId, [{ from: "Nyx", text: "FOREIGN_PRIVATE_CANARY" }]],
    ]);
    const contextBuilder = new ContextBuilder(gameState, logger, mingleInbox, 4);
    const sage = new ScriptedDiaryAgent(sageId, "Sage", ACTIVE_LEDGER);
    sage.answers.push({
      message: "I still trust Atlas.",
      thinking: "Keep the relationship warm.",
      posture: null,
      tacticalNote: null,
      beliefUpdates: [],
    });
    const house = new ScriptedHouse();
    const diary = new DiaryRoom(
      gameState,
      logger,
      contextBuilder,
      new Map([[sageId, sage]]),
      {
        ...DEFAULT_CONFIG,
        diaryRoomAfterPhases: [Phase.VOTE],
        maxDiaryFollowUps: 0,
      },
      house,
    );
    diary.diaryEntries.push(
      {
        round: 1,
        precedingPhase: Phase.LOBBY,
        agentId: sageId,
        agentName: "Sage",
        question: "OWN_PRIOR_QUESTION_CANARY",
        answer: "OWN_PRIOR_ANSWER_CANARY",
      },
      {
        round: 1,
        precedingPhase: Phase.LOBBY,
        agentId: nyxId,
        agentName: "Nyx",
        question: "OTHER_PRIOR_QUESTION_CANARY",
        answer: "OTHER_PRIOR_ANSWER_CANARY",
      },
    );

    await diary.runDiaryRoom(Phase.VOTE);

    expect(house.questionContexts).toHaveLength(1);
    const questionContext = house.questionContexts[0]!;
    expect(questionContext.playerKnowledge).toMatchObject({
      selfId: sageId,
      selfName: "Sage",
      phase: Phase.DIARY_ROOM,
      recallPromptClass: "strategic_decision",
    });
    const visibleContext = JSON.stringify(questionContext);
    expect(visibleContext).toContain("PUBLIC_CANARY");
    expect(visibleContext).toContain("SUBJECT_HEARD_PRIVATE_CANARY");
    expect(visibleContext).toContain("Your standard Vote");
    expect(visibleContext).toContain("OWN_PRIOR_QUESTION_CANARY");
    expect(visibleContext).toContain("OWN_PRIOR_ANSWER_CANARY");
    expect(visibleContext).not.toContain("FOREIGN_PRIVATE_CANARY");
    expect(visibleContext).not.toContain("HOUSE_SUMMARY_CANARY");
    expect(visibleContext).not.toContain("OTHER_DIARY_CANARY");
    expect(visibleContext).not.toContain("OTHER_PRIOR_QUESTION_CANARY");
    expect(visibleContext).not.toContain("OTHER_PRIOR_ANSWER_CANARY");
    expect(visibleContext).not.toContain("OPERATOR_TRACE_CANARY");
    // Subject's own Mingle room occupancy + foreign room headcounts are visible; foreign pairings are never exposed
    expect(visibleContext).toContain("Beat 1 Room 1: you, Atlas (other room counts: Room 2=2)");
    expect(visibleContext).toContain("Beat 2 Room 1: you (solo) (other room counts: Room 2=3)");
    expect(visibleContext).not.toContain("Mingle rooms allocated:");
    expect(visibleContext).not.toContain("Room 2: Nyx");
    expect(visibleContext).not.toContain("Room 2: Atlas");
    const roomEvents = (questionContext.playerKnowledge.canonicalEventsSnapshot ?? []).filter(
      (ev) => ev.type === "mingle.rooms_allocated",
    );
    expect(roomEvents).toHaveLength(1);
    if (roomEvents[0]?.type === "mingle.rooms_allocated") {
      expect(roomEvents[0].payload.rooms.every((r) => r.playerIds.includes(sageId))).toBe(true);
    }
  });

  it("assigns stable distinct interview ordinals across concurrent reconstruction", async () => {
    const players = [
      { id: createUUID(), name: "Atlas" },
      { id: createUUID(), name: "Nyx" },
    ];
    const runInterviews = async (gameState: GameState) => {
      const agents = new Map<UUID, IAgent>();
      for (const player of players) {
        const agent = new ScriptedDiaryAgent(player.id, player.name, ACTIVE_LEDGER);
        agent.answers.push({
          message: `${player.name} is recalibrating.`,
          thinking: "Reassessing the board.",
          posture: null,
          tacticalNote: null,
          beliefUpdates: [],
        });
        agents.set(player.id, agent);
      }
      const logger = new TranscriptLogger(gameState);
      const contextBuilder = new ContextBuilder(gameState, logger, new Map(), players.length);
      const house = new ScriptedHouse();
      const diary = new DiaryRoom(
        gameState,
        logger,
        contextBuilder,
        agents,
        {
          ...DEFAULT_CONFIG,
          diaryRoomAfterPhases: [Phase.FORMAT_RESOLVE],
          maxDiaryFollowUps: 0,
        },
        house,
      );

      await diary.runDiaryRoom(Phase.FORMAT_RESOLVE);

      return Object.fromEntries(
        house.questionContexts.map((context) => [
          context.agentName,
          {
            sessionEventSequence: context.sessionEventSequence,
            playerId: context.agentId,
          },
        ]),
      );
    };

    const gameState = new GameState(players, { gameId: "diary-coordinate-game" });
    const beforeReconstruction = await runInterviews(gameState);
    const reconstructedState = GameState.fromCanonicalEvents(
      gameState.getCanonicalEvents(),
    );
    const afterReconstruction = await runInterviews(reconstructedState);

    expect(new Set(Object.values(beforeReconstruction).map((value) => JSON.stringify(value)))).toHaveLength(2);
    expect(afterReconstruction).toEqual(beforeReconstruction);
  });

  it("uses V2 cognition schema for living player diary calls and omits it for jurors", () => {
    const agent = new InfluenceAgent(createUUID(), "Sage", "strategic", {} as OpenAI);
    const schemaProbe = agent as unknown as {
      cognitionSchemaFragment(options: {
        privateTrace: {
          action: string;
          actor: { id: UUID; name: string; role: "player" | "juror" };
        };
      }): { properties: Record<string, unknown>; required: readonly string[] } | null;
    };
    const playerTrace = {
      privateTrace: {
        action: "diary",
        actor: { id: agent.id, name: agent.name, role: "player" as const },
      },
    };

    const livingFragment = schemaProbe.cognitionSchemaFragment(playerTrace);
    expect(livingFragment?.properties).toHaveProperty("posture");
    expect(livingFragment?.properties).toHaveProperty("tacticalNote");
    expect(livingFragment?.properties).toHaveProperty("beliefUpdates");
    expect(livingFragment?.required).toEqual(["posture", "tacticalNote", "beliefUpdates"]);

    expect(schemaProbe.cognitionSchemaFragment({
      privateTrace: {
        action: "diary",
        actor: { id: agent.id, name: agent.name, role: "juror" },
      },
    })).toBeNull();
  });

  it("commits a diary cognition update only after the accepted-commit guard", async () => {
    let readLedger: (() => PlayerBeliefLedger) | undefined;
    const ledgersAtGuard: PlayerBeliefLedger[] = [];
    const { agent, diary } = createDiaryHarness({
      maxFollowUps: 0,
      beforeAcceptedCommit: () => {
        if (readLedger) ledgersAtGuard.push(readLedger());
      },
    });
    readLedger = () => agent.getBeliefLedger();
    agent.answers.push({
      message: "I have a new plan.",
      thinking: "Reset.",
      posture: "Keep Vera close and pressure Atlas only after comparing notes.",
      tacticalNote: null,
      beliefUpdates: [],
    });

    await diary.runDiaryRoom(Phase.FORMAT_RESOLVE);

    expect(ledgersAtGuard).toHaveLength(1);
    expect(ledgersAtGuard[0]!.posture).toBe(ACTIVE_LEDGER.posture);
    expect(agent.getBeliefLedger().posture).toBe(
      "Keep Vera close and pressure Atlas only after comparing notes.",
    );
  });

  it("updates posture and tactical notes across follow-ups with fresh context without leaking to House", async () => {
    const { agent, diary, house } = createDiaryHarness({ maxFollowUps: 2 });
    agent.answers.push(
      {
        message: "Nova leaving changes the middle.",
        thinking: "Rebuild.",
        posture: "Work with Vera, test Mira, and keep Atlas as the visible shield.",
        tacticalNote: null,
        beliefUpdates: [
          {
            player: "Vera",
            stance: "trusted_ally",
            trust: 2,
            commitment: "Mutual midgame cover",
            threatRead: null,
          },
        ],
      },
      {
        message: "I will test Mira first.",
        thinking: "Refine.",
        posture: null,
        tacticalNote: "Ask Mira to name her preferred final four before the next vote.",
        beliefUpdates: [],
      },
      {
        message: "Then I will compare stories.",
        thinking: "Refine again.",
        posture: null,
        tacticalNote: "Compare Mira's answer with Vera before committing power.",
        beliefUpdates: [],
      },
    );
    house.followUps.push(
      { type: "question", question: "What is your first test?" },
      { type: "question", question: "And after that?" },
    );

    await diary.runDiaryRoom(Phase.FORMAT_RESOLVE);

    expect(agent.committedActions).toEqual(["diary", "diary", "diary"]);
    expect(agent.getBeliefLedger().posture).toBe(
      "Work with Vera, test Mira, and keep Atlas as the visible shield.",
    );
    expect(agent.getBeliefLedger().entries).toContainEqual(
      expect.objectContaining({
        targetPlayerName: "Vera",
        stance: "trusted_ally",
        trust: 2,
      }),
    );
    expect(agent.getSceneTacticalNotes().map((n) => n.note)).toEqual([
      "Ask Mira to name her preferred final four before the next vote.",
      "Compare Mira's answer with Vera before committing power.",
    ]);
    expect(agent.contexts).toHaveLength(3);
    expect(agent.contexts[1]).not.toBe(agent.contexts[0]);
    expect(agent.contexts[2]).not.toBe(agent.contexts[1]);
    expect(agent.ledgersAtAnswer[1]?.posture).toBe(
      "Work with Vera, test Mira, and keep Atlas as the visible shield.",
    );
    expect(agent.notesAtAnswer[2]?.map((n) => n.note)).toEqual([
      "Ask Mira to name her preferred final four before the next vote.",
    ]);
    expect(JSON.stringify(house.followUpContexts)).not.toContain("Work with Vera");
    expect(JSON.stringify(house.followUpContexts)).not.toContain("Ask Mira to name");
  });

  it("allows a no-change follow-up without changing posture and strips cognition fields from response", async () => {
    const { agent, diary, house, logger } = createDiaryHarness();
    const events: GameStreamEvent[] = [];
    logger.setStreamListener((event) => events.push(event));
    agent.answers.push(
      {
        message: "I have reset my board.",
        thinking: "Reset.",
        posture: "Keep Vera close and observe Atlas.",
        tacticalNote: null,
        beliefUpdates: [],
      },
      {
        message: "Nothing else yet.",
        thinking: "No refinement.",
        posture: null,
        tacticalNote: null,
        beliefUpdates: [],
      },
    );
    house.followUps.push({ type: "question", question: "Anything else?" });

    await diary.runDiaryRoom(Phase.FORMAT_RESOLVE);

    expect(agent.getBeliefLedger()).toMatchObject({
      posture: "Keep Vera close and observe Atlas.",
      revision: 3,
    });
    const diaryTurns = events.filter(
      (event): event is Extract<GameStreamEvent, { type: "agent_turn" }> =>
        event.type === "agent_turn" && event.action === "diary-answer",
    );
    expect(diaryTurns[0]?.cognitionResult).toMatchObject({ status: "updated" });
    expect(diaryTurns[1]?.cognitionResult).toMatchObject({ status: "no_change" });
    expect(diaryTurns[1]?.response).not.toHaveProperty("posture");
    expect(diaryTurns[1]?.response).not.toHaveProperty("tacticalNote");
    expect(diaryTurns[1]?.response).not.toHaveProperty("beliefUpdates");
  });

  it("does not require a follow-up and does not buy an answer after House close", async () => {
    const { agent, diary, house } = createDiaryHarness();
    agent.answers.push({
      message: "My reset is clear.",
      thinking: "Reset.",
      posture: "Build quietly with Vera and watch Atlas.",
      tacticalNote: null,
      beliefUpdates: [],
    });

    await diary.runDiaryRoom(Phase.FORMAT_RESOLVE);

    expect(house.followUpContexts).toHaveLength(1);
    expect(agent.contexts).toHaveLength(1);
    expect(agent.answers).toHaveLength(0);
  });

  it("accepts tactical notes in a non-post-eviction diary", async () => {
    const { agent, diary } = createDiaryHarness({ maxFollowUps: 0 });
    agent.answers.push({
      message: "The opening confirmed my read.",
      thinking: "Refine.",
      posture: null,
      tacticalNote: "Approach Mira before Atlas does.",
      beliefUpdates: [],
    });

    await diary.runDiaryRoom(Phase.INTRODUCTION);

    expect(agent.committedActions).toEqual(["diary"]);
    expect(agent.getSceneTacticalNotes().map((n) => n.note)).toEqual([
      "Approach Mira before Atlas does.",
    ]);
  });

  it("omits an exhausted diary answer without writing transcript, cognition, or turn", async () => {
    const { agent, diary, logger } = createDiaryHarness({ maxFollowUps: 0 });
    const turns: GameStreamEvent[] = [];
    logger.setStreamListener((event) => {
      if (event.type === "agent_turn" && event.action === "diary-answer") turns.push(event);
    });
    agent.answers.push({
      message: "",
      thinking: "",
      providerAbsence: { kind: "provider_exhausted", outcome: "refusal" },
    });

    await diary.runDiaryRoom(Phase.INTRODUCTION);

    expect(diary.diaryEntries).toEqual([]);
    expect(agent.committedActions).toEqual([]);
    expect(turns).toEqual([]);
    expect(logger.transcript.some((entry) => entry.from === agent.name)).toBe(false);
  });

  it("does not mutate survivor cognition during a juror interview", async () => {
    const { agent, diary, playerId, gameState } = createDiaryHarness({ maxFollowUps: 0 });
    agent.answers.push({
      message: "From jury, Vera has the best case.",
      thinking: "Jury read.",
      posture: "This must be ignored.",
      tacticalNote: "Ignored juror note.",
      beliefUpdates: [],
    });
    gameState.eliminatePlayer(playerId);
    gameState.setEndgameStage("judgment");

    await diary.runDiaryRoom(Phase.FORMAT_RESOLVE);

    expect(agent.committedActions).toEqual([]);
    expect(agent.getBeliefLedger()).toEqual(ACTIVE_LEDGER);
    expect(agent.contexts[0]?.isEliminated).toBe(true);
  });

  it("preserves prior beliefLedger when House question or first answer fails due to provider unavailability", async () => {
    class FailingHouse extends ScriptedHouse {
      override async generateQuestion(): Promise<string> {
        throw new ProviderUnavailableError("question unavailable", "service_error");
      }
    }
    const house = new FailingHouse();
    const { agent, diary } = createDiaryHarness({ house });
    const originalError = console.error;
    console.error = mock(() => undefined);
    try {
      await diary.runDiaryRoom(Phase.FORMAT_RESOLVE);
    } finally {
      console.error = originalError;
    }

    expect(agent.committedActions).toEqual([]);
    expect(agent.getBeliefLedger()).toEqual(ACTIVE_LEDGER);
  });

  it("propagates non-provider diary defects instead of disguising them as absence", async () => {
    const { agent, diary } = createDiaryHarness();
    agent.getDiaryEntry = async () => {
      throw new TypeError("diary invariant failed");
    };

    await expect(diary.runDiaryRoom(Phase.FORMAT_RESOLVE))
      .rejects.toThrow("diary invariant failed");
    expect(agent.committedActions).toEqual([]);
  });
});
