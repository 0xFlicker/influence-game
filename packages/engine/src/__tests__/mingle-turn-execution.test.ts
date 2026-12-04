import { describe, expect, test } from "bun:test";
import { ContextBuilder } from "../context-builder";
import { GameState } from "../game-state";
import type {
  CognitionTurnApplicationResult,
  CognitionTurnCandidate,
  IAgent,
  MingleTurnAction,
  PhaseContext,
  PlayerBeliefLedger,
  RecallContinuitySnapshot,
  SceneTacticalNote,
} from "../game-runner.types";
import {
  commitMingleTurnMovements,
  executeMingleTurn,
  initializeMingleExecution,
} from "../mingle-turn-execution";
import type { PhaseRunnerContext } from "../phases/phase-runner-context";
import { TranscriptLogger } from "../transcript-logger";
import { DEFAULT_CONFIG, Phase, type UUID } from "../types";
import { TemplateHouseInterviewer } from "../house-interviewer";
import { MockAgent } from "./mock-agent";
import { beginMingleWindow, advanceMingleWindow, finishMingleWindow, type MingleWindowState } from "../phases/mingle";
import { emptyRecallContinuitySnapshot } from "../context-recall-plan";
import {
  applyCognitionTurnUpdate,
  cloneBeliefLedger,
  cloneSceneTacticalNotes,
  createOpeningBeliefLedger,
} from "../player-belief-ledger";

const PLAYERS = [
  { id: "a", name: "A" },
  { id: "b", name: "B" },
  { id: "c", name: "C" },
  { id: "d", name: "D" },
  { id: "e", name: "E" },
];

class TurnAgent {
  readonly histories: Array<Array<{ from: string; text: string }>> = [];
  readonly contexts: PhaseContext[] = [];
  private beliefLedger = createOpeningBeliefLedger();
  private tacticalNotes: SceneTacticalNote[] = [];

  constructor(
    readonly id: UUID,
    readonly name: string,
    readonly turns: MingleTurnAction[],
  ) {}

  onGameStart(): void {}
  async onPhaseStart(): Promise<void> {}
  getRecallContinuitySnapshot(): RecallContinuitySnapshot {
    return emptyRecallContinuitySnapshot();
  }
  getBeliefLedger(): PlayerBeliefLedger {
    return cloneBeliefLedger(this.beliefLedger);
  }
  getSceneTacticalNotes(): SceneTacticalNote[] {
    return cloneSceneTacticalNotes(this.tacticalNotes);
  }
  commitCognitionCandidate(
    candidate: CognitionTurnCandidate,
  ): CognitionTurnApplicationResult {
    const result = applyCognitionTurnUpdate(this.beliefLedger, this.tacticalNotes, {
      selfId: this.id,
      round: 1,
      phase: Phase.MINGLE_I,
      action: "mingle-turn",
      roster: PLAYERS,
      candidate,
    });
    this.beliefLedger = result.ledger;
    this.tacticalNotes = result.sceneTacticalNotes;
    return result;
  }
  async takeMingleTurn(
    context: PhaseContext,
    _roomMates: string[],
    conversationHistory: Array<{ from: string; text: string }> = [],
  ): Promise<MingleTurnAction> {
    this.contexts.push(context);
    this.histories.push(conversationHistory.map((entry) => ({ ...entry })));
    const turn = this.turns.shift();
    if (!turn) throw new Error(`No scripted turn for ${this.name}`);
    return turn;
  }
}

function harness() {
  const gameState = new GameState(PLAYERS, {
    gameId: "mingle-turn-seam",
    now: () => 1_700_000_000_000,
  });
  gameState.startRound();
  const logger = new TranscriptLogger(gameState);
  const mingleInbox = new Map<UUID, Array<{ from: string; text: string }>>([
    ["a", [{ from: "old", text: "stale" }]],
  ]);
  const contextBuilder = new ContextBuilder(
    gameState,
    logger,
    mingleInbox,
    PLAYERS.length,
  );
  contextBuilder.currentRoomAllocations = [{
    roomId: 9,
    round: 1,
    beat: 9,
    playerIds: ["a"],
  }];
  const a = new TurnAgent("a", "A", [{
    message: "A opens",
    noReply: false,
    gotoRoomId: 3,
    gotoPlayerName: null,
    thinking: "move later",
    tacticalNote: "Use movement to test whether B follows.",
  }]);
  const b = new TurnAgent("b", "B", [{
    message: "B answers",
    noReply: false,
    gotoRoomId: null,
    gotoPlayerName: null,
    thinking: "stay",
    tacticalNote: "Hold the room and make A reveal the plan.",
  }]);
  const agents = new Map<UUID, IAgent>([
    ["a", a as unknown as IAgent],
    ["b", b as unknown as IAgent],
  ]);
  const ctx = {
    gameState,
    agents,
    config: DEFAULT_CONFIG,
    logger,
    contextBuilder,
    mingleInbox,
    eliminationOrder: [],
    formatKernelState: {
      offeredFormats: null,
      selectedFormat: null,
      pressure: null,
      lastSelectedFormat: null,
    },
    diaryRoom: {},
    houseInterviewer: {},
  } as unknown as PhaseRunnerContext;
  return { ctx, a, b, logger, mingleInbox, contextBuilder };
}

describe("shared Mingle turn execution", () => {
  test("resumes a serialized beat boundary without mutating the prior window", async () => {
    const { ctx } = harness();
    ctx.config = { ...DEFAULT_CONFIG, mingleSessionsPerRound: 2 };
    ctx.agents = new Map(PLAYERS.map((player) => [player.id, new MockAgent(player.id, player.name)]));
    ctx.houseInterviewer = new TemplateHouseInterviewer();
    const initial = await beginMingleWindow(ctx, Phase.FORMAT_MINGLE);
    expect(initial).not.toBeNull();
    const stale = structuredClone(initial!);
    stale.initialAllocation.diagnostics.round += 1;
    await expect(advanceMingleWindow(ctx, stale)).rejects.toThrow("canonical round and roster");
    const serialized = JSON.stringify(initial);
    let first = await advanceMingleWindow(ctx, initial!);
    while(first.nextBeat === 1) first = await advanceMingleWindow(ctx, first);
    expect(JSON.stringify(initial)).toBe(serialized);
    expect(first.nextBeat).toBe(2);
    await expect(finishMingleWindow(ctx, first)).rejects.toThrow("every beat");
    const restored: MingleWindowState = JSON.parse(JSON.stringify(first));
    let second = await advanceMingleWindow(ctx, restored);
    while(second.nextBeat === 2) second = await advanceMingleWindow(ctx, second);
    expect(second.nextBeat).toBe(3);
    expect(restored.nextBeat).toBe(2);
    await finishMingleWindow(ctx, second);
    expect(ctx.gameState.getRoomAllocations(ctx.gameState.round)?.rooms).toEqual(second.allRooms);
    await expect(advanceMingleWindow(ctx, second)).rejects.toThrow("no pending beat");
  });
  test("initializes the live/evaluation boundary and preserves inbox/current-beat semantics", async () => {
    const { ctx, a, b, logger, mingleInbox, contextBuilder } = harness();
    const initialized = initializeMingleExecution(ctx, Phase.MINGLE_I);

    expect(initialized.roomCount).toBe(3);
    expect(initialized.initialRoomCounts).toEqual([
      { roomId: 1, count: 0 },
      { roomId: 2, count: 0 },
      { roomId: 3, count: 0 },
    ]);
    expect(mingleInbox.get("a")).toEqual([]);
    expect(contextBuilder.currentRoomAllocations).toEqual([]);
    expect(logger.transcript.at(-1)?.text).toBe("=== MINGLE I: PRIVATE ROOMS ===");

    const room = {
      roomId: 2,
      round: 1,
      beat: 1,
      playerIds: ["a", "b"],
    };
    const roomCounts = [
      { roomId: 1, count: 0 },
      { roomId: 2, count: 2 },
      { roomId: 3, count: 3 },
    ];
    const conversationHistory: Array<{ from: string; text: string }> = [];
    const first = await executeMingleTurn({
      ctx,
      phase: Phase.MINGLE_I,
      room,
      playerId: "a",
      roomCount: 3,
      roomCounts,
      mingleIntent: null,
      totalBeats: 2,
      conversationHistory,
    });
    const second = await executeMingleTurn({
      ctx,
      phase: Phase.MINGLE_I,
      room,
      playerId: "b",
      roomCount: 3,
      roomCounts,
      mingleIntent: null,
      totalBeats: 2,
      conversationHistory,
    });

    expect(a.histories).toEqual([[]]);
    expect(b.histories).toEqual([[{ from: "A", text: "A opens" }]]);
    expect(mingleInbox.get("a")).toEqual([{ from: "B", text: "B answers" }]);
    expect(mingleInbox.get("b")).toEqual([{ from: "A", text: "A opens" }]);
    expect(logger.transcript.filter((entry) => entry.scope === "mingle").map((entry) => entry.text))
      .toEqual(["A opens", "B answers"]);
    expect(a.getBeliefLedger().revision).toBe(1);
    expect(a.getSceneTacticalNotes().map((n) => n.note)).toEqual([
      "Use movement to test whether B follows.",
    ]);
    expect(b.getBeliefLedger().revision).toBe(1);
    expect(b.getSceneTacticalNotes().map((n) => n.note)).toEqual([
      "Hold the room and make A reveal the plan.",
    ]);

    const frozenRooms = new Map<UUID, number>([["a", 2], ["b", 2]]);
    const frozen = commitMingleTurnMovements({
      ctx,
      turns: [first, second],
      roomByPlayerId: frozenRooms,
      roomCount: 3,
      phase: Phase.MINGLE_I,
      mode: "evaluation_frozen_schedule",
    });
    expect(frozenRooms.get("a")).toBe(2);
    expect(frozen[0]).toMatchObject({
      fromRoomId: 2,
      toRoomId: 2,
      moved: false,
      requestedToRoomId: 3,
      movementApplied: false,
    });
  });

  test("keeps live movement application unchanged", async () => {
    const { ctx } = harness();
    initializeMingleExecution(ctx, Phase.MINGLE);
    const room = {
      roomId: 2,
      round: 1,
      beat: 1,
      playerIds: ["a", "b"],
    };
    const conversationHistory: Array<{ from: string; text: string }> = [];
    const turns = [];
    for (const playerId of room.playerIds) {
      turns.push(await executeMingleTurn({
        ctx,
        phase: Phase.MINGLE,
        room,
        playerId,
        roomCount: 3,
        roomCounts: [
          { roomId: 1, count: 0 },
          { roomId: 2, count: 2 },
          { roomId: 3, count: 3 },
        ],
        mingleIntent: null,
        totalBeats: 2,
        conversationHistory,
      }));
    }
    const roomByPlayerId = new Map<UUID, number>([["a", 2], ["b", 2]]);
    const records = commitMingleTurnMovements({
      ctx,
      turns,
      roomByPlayerId,
      roomCount: 3,
      phase: Phase.MINGLE,
      mode: "live",
    });

    expect(roomByPlayerId.get("a")).toBe(3);
    expect(records[0]).toMatchObject({
      fromRoomId: 2,
      toRoomId: 3,
      moved: true,
      gotoRoomId: 3,
    });
    expect("requestedToRoomId" in records[0]!).toBe(false);
  });

  test("does not mutate strategy when ownership becomes stale before acceptance", async () => {
    const { ctx, a } = harness();
    initializeMingleExecution(ctx, Phase.MINGLE);
    ctx.beforeAcceptedCommit = () => {
      throw new Error("stale execution owner");
    };

    await expect(executeMingleTurn({
      ctx,
      phase: Phase.MINGLE,
      room: {
        roomId: 2,
        round: 1,
        beat: 1,
        playerIds: ["a", "b"],
      },
      playerId: "a",
      roomCount: 3,
      roomCounts: [
        { roomId: 1, count: 0 },
        { roomId: 2, count: 2 },
        { roomId: 3, count: 3 },
      ],
      mingleIntent: null,
      totalBeats: 2,
      conversationHistory: [],
    })).rejects.toThrow("stale execution owner");

    expect(a.getBeliefLedger()).toEqual(createOpeningBeliefLedger());
    expect(a.getSceneTacticalNotes()).toEqual([]);
  });

  test("uses 3 Mingle beats with 7+ alive players, tapers to 2 beats at 5-6, and latches movement intents across turns in a beat", async () => {
    const sevenPlayers = [
      { id: "p1", name: "Atlas" },
      { id: "p2", name: "Mira" },
      { id: "p3", name: "Vera" },
      { id: "p4", name: "Sage" },
      { id: "p5", name: "Kael" },
      { id: "p6", name: "Lyra" },
      { id: "p7", name: "Wren" },
    ];
    const { ctx } = harness();
    ctx.gameState = new GameState(sevenPlayers);
    ctx.gameState.startRound();
    ctx.logger = new TranscriptLogger(ctx.gameState);
    ctx.contextBuilder = new ContextBuilder(ctx.gameState, ctx.logger, ctx.mingleInbox, sevenPlayers.length);
    ctx.houseInterviewer = new TemplateHouseInterviewer();

    let callsForP1 = 0;
    const p1Agent = new MockAgent("p1", "Atlas");
    p1Agent.takeMingleTurn = async () => {
      callsForP1 += 1;
      if (callsForP1 === 1) {
        // Queue move to Room 2 on first turn in Beat 1
        return { message: "Let's check Room 2 next.", noReply: false, recipientId: null, replyToContributionId: null, gotoRoomId: 2, gotoPlayerName: null, thinking: "queue move" };
      }
      // Subsequent pass in same beat leaves goto fields null -> must NOT erase queued Room 2 move!
      return { message: null, noReply: true, recipientId: null, replyToContributionId: null, gotoRoomId: null, gotoPlayerName: null, thinking: "keep queued move" };
    };
    ctx.agents = new Map(sevenPlayers.map((p) => [p.id, p.id === "p1" ? p1Agent : new MockAgent(p.id, p.name)]));

    let win = await beginMingleWindow(ctx, Phase.FORMAT_MINGLE);
    expect(win?.beats).toBe(3);
    while (win && win.nextBeat === 1) {
      win = await advanceMingleWindow(ctx, win);
    }
    expect(win?.nextBeat).toBe(2);
    expect(win?.roomByPlayerId["p1"]).toBe(2);
  });

  test("preserves strict room privacy across Mingle beats and tags inbox messages with beat, room, and occupants", async () => {
    const fivePlayers = [
      { id: "nyx", name: "Nyx" },
      { id: "kael", name: "Kael" },
      { id: "vera", name: "Vera" },
      { id: "vex", name: "Vex" },
      { id: "rune", name: "Rune" },
    ];
    const { ctx } = harness();
    ctx.gameState = new GameState(fivePlayers);
    ctx.gameState.startRound();
    ctx.logger = new TranscriptLogger(ctx.gameState);
    ctx.mingleInbox.clear();
    ctx.contextBuilder = new ContextBuilder(ctx.gameState, ctx.logger, ctx.mingleInbox, fivePlayers.length);
    ctx.houseInterviewer = new (class extends TemplateHouseInterviewer {
      override async assignMingleRooms() {
        return {
          rooms: [
            { roomId: 1, playerIds: ["nyx", "kael"] },
            { roomId: 2, playerIds: ["vera", "vex"] },
            { roomId: 3, playerIds: ["rune"] },
          ],
        };
      }
    })();

    const pass = (gotoRoomId: number | null = null): MingleTurnAction => ({
      thinking: "pass",
      message: null,
      noReply: true,
      recipientId: null,
      replyToContributionId: null,
      gotoRoomId,
      gotoPlayerName: null,
    });
    const say = (message: string, gotoRoomId: number | null = null): MingleTurnAction => ({
      thinking: "speak",
      message,
      noReply: false,
      recipientId: null,
      replyToContributionId: null,
      gotoRoomId,
      gotoPlayerName: null,
    });

    const nyx = new TurnAgent("nyx", "Nyx", [
      pass(), // Beat 1 Room 1
      pass(), // Beat 1 Room 1 reply pass
      say("ROOM1_BEAT2_GREETING"), // Beat 2 Room 1
      pass(),
      pass(),
    ]);
    const kael = new TurnAgent("kael", "Kael", [
      say("ROOM1_BEAT1_ATLAS_PLAN"), // Beat 1 Room 1 (Vera not present!)
      pass(),
      pass(),
      pass(),
    ]);
    const vera = new TurnAgent("vera", "Vera", [
      say("Let's check Room 1 next.", 1), // Beat 1 Room 2 -> queues move to Room 1
      pass(), // Beat 1 pass keeps queued move to Room 1
      pass(), // Beat 2 Room 1
      pass(),
    ]);
    const vex = new TurnAgent("vex", "Vex", [
      say("ROOM2_BEAT1_MIRA_PLAN"), // Beat 1 Room 2 (Nyx & Kael not present!)
      pass(),
      pass(),
      pass(),
    ]);
    const rune = new TurnAgent("rune", "Rune", [pass(), pass(), pass()]);

    ctx.agents = new Map<UUID, IAgent>([
      ["nyx", nyx as unknown as IAgent],
      ["kael", kael as unknown as IAgent],
      ["vera", vera as unknown as IAgent],
      ["vex", vex as unknown as IAgent],
      ["rune", rune as unknown as IAgent],
    ]);

    let win = await beginMingleWindow(ctx, Phase.FORMAT_MINGLE);
    expect(win?.beats).toBe(2);
    while (win && win.nextBeat <= win.beats) {
      win = await advanceMingleWindow(ctx, win);
    }
    if (win) await finishMingleWindow(ctx, win);

    // Vera moved to Room 1 in Beat 2
    const veraBeat2Contexts = vera.contexts.filter((c) => c.mingleBeat === 2);
    expect(veraBeat2Contexts.length).toBeGreaterThan(0);
    const veraLatestBeat2 = veraBeat2Contexts.at(-1)!;
    expect(veraLatestBeat2.currentRoomId).toBe(1);

    // Vera retains Vex's Beat 1 Room 2 message with exact beat/room/occupant provenance,
    // and NEVER receives Kael's Beat 1 Room 1 message before she entered Room 1.
    expect(veraLatestBeat2.mingleMessages).toContainEqual({
      from: "Vex",
      text: "ROOM2_BEAT1_MIRA_PLAN",
      beat: 1,
      roomId: 2,
      roomParticipants: ["Vera", "Vex"],
    });
    expect(JSON.stringify(veraLatestBeat2)).not.toContain("ROOM1_BEAT1_ATLAS_PLAN");

    // Nyx and Kael NEVER receive Vex's Room 2 message even after Vera joins Room 1 in Beat 2.
    for (const outsiderCtx of [...nyx.contexts, ...kael.contexts, ...rune.contexts]) {
      expect(JSON.stringify(outsiderCtx)).not.toContain("ROOM2_BEAT1_MIRA_PLAN");
    }
  });
});
