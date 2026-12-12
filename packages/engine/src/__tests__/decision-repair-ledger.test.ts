import { describe, expect, test } from "bun:test";
import { createActor } from "xstate";
import {
  ContextBuilder,
  GameState,
  Phase,
  TranscriptLogger,
  type DecisionRepairRecord,
  type IAgent,
  type IHouseInterviewer,
} from "../index";
import { DiaryRoom } from "../diary-room";
import { TemplateHouseInterviewer } from "../house-interviewer";
import { createPhaseMachine } from "../phase-machine";
import { runFormatResolvePhase } from "../phases/format-kernel";
import { collectEmpowerVoteBatch, applyEmpowerVoteBatch } from "../phases/vote";
import type { PhaseRunnerContext } from "../phases/phase-runner-context";
import { DEFAULT_CONFIG, type GameConfig } from "../types";
import { MockAgent } from "./mock-agent";

const TEST_CONFIG: GameConfig = {
  maxRounds: 6,
  minPlayers: 3,
  maxPlayers: 6,
};

function makeStubAgent(id: string, name: string, empowerTarget: string, model = "katana:test-model"): IAgent & { model: string } {
  const base = new MockAgent(id, name);
  return Object.assign(base, {
    model,
    getVotes: async () => ({ empowerTarget }),
  });
}

describe("engine decision fallback and repair ledger emission (R5)", () => {
  test("invalid/empty vote target advances legally while emitting a bounded producer repair record without polluting canonical vote payload", async () => {
    const gameState = new GameState([
      { id: "p1", name: "Atlas" },
      { id: "p2", name: "Mira" },
      { id: "p3", name: "Nyx" },
    ], { gameId: "repair-game-1" });
    gameState.startRound();

    const agents = new Map<string, IAgent>([
      ["p1", makeStubAgent("p1", "Atlas", "")], // invalid empty target
      ["p2", makeStubAgent("p2", "Mira", "p3")], // valid target
      ["p3", makeStubAgent("p3", "Nyx", "p3")], // invalid self-vote
    ]);

    const repairs: DecisionRepairRecord[] = [];
    const logger = new TranscriptLogger(gameState);
    const mingleInbox = new Map<string, Array<{ from: string; text: string }>>();
    const ctx: PhaseRunnerContext = {
      gameState,
      agents,
      config: TEST_CONFIG,
      logger,
      contextBuilder: new ContextBuilder(gameState, logger, mingleInbox, 3),
      diaryRoom: {} as DiaryRoom,
      houseInterviewer: {} as IHouseInterviewer,
      mingleInbox,
      formatKernelState: {
        offeredFormats: null,
        selectedFormat: null,
        pressure: null,
        lastSelectedFormat: null,
      },
      eliminationOrder: [],
      onDecisionRepair: (record) => {
        repairs.push(record);
      },
    };

    const batch = await collectEmpowerVoteBatch(ctx);
    await applyEmpowerVoteBatch(ctx, batch);

    // Canonical game advances with valid non-self targets for all 3 voters
    const voteEvents = gameState.getCanonicalEvents().filter((event) => event.type === "vote.cast");
    expect(voteEvents).toHaveLength(3);
    for (const event of voteEvents) {
      if (event.type !== "vote.cast") continue;
      expect(event.payload.empowerTarget).not.toBe("");
      expect(event.payload.empowerTarget).not.toBe(event.payload.voterId);
      // Canonical event payload stays clean — no raw invalid values embedded
      expect(Object.keys(event.payload)).not.toContain("originalInvalidValue");
    }

    // Producer repair sink received exact provenance for both repaired votes (Atlas empty, Nyx self-vote)
    expect(repairs).toHaveLength(2);
    const atlasRepair = repairs.find((r) => r.actorId === "p1");
    expect(atlasRepair).toMatchObject({
      actorId: "p1",
      actorName: "Atlas",
      action: "vote",
      round: 1,
      phase: Phase.VOTE,
      reason: "invalid_model_output",
      repairedFields: ["empowerTarget"],
      originalInvalidValue: "",
      model: "katana:test-model",
    });
    expect(["p2", "p3"]).toContain(atlasRepair!.chosenRepair as string);

    const nyxRepair = repairs.find((r) => r.actorId === "p3");
    expect(nyxRepair).toMatchObject({
      actorId: "p3",
      actorName: "Nyx",
      action: "vote",
      round: 1,
      phase: Phase.VOTE,
      reason: "invalid_model_output",
      repairedFields: ["empowerTarget"],
      originalInvalidValue: "p3",
      model: "katana:test-model",
    });
    expect(["p1", "p2"]).toContain(nyxRepair!.chosenRepair as string);
  });

  test("sealed-elimination ballot repair preserves original invalid targetId and uses null when no model value was returned", async () => {
    const gameState = new GameState([
      { id: "p1", name: "Atlas" },
      { id: "p2", name: "Mira" },
      { id: "p3", name: "Nyx" },
      { id: "p4", name: "Sable" },
    ], { gameId: "repair-game-sealed-elim" });
    gameState.startRound();
    gameState.setEmpowered("p1");

    const atlas = Object.assign(new MockAgent("p1", "Atlas"), {
      model: "katana:test-model",
      getVoteBombBallot: async () => ({
        targetId: "p1", // illegal self-target
        decisionSource: "llm" as const,
      }),
    });
    const mira = Object.assign(new MockAgent("p2", "Mira"), {
      model: "katana:test-model",
      getVoteBombBallot: async () => ({
        targetId: "not-a-player", // illegal unknown target
        decisionSource: "llm" as const,
      }),
    });
    const nyx = Object.assign(new MockAgent("p3", "Nyx"), {
      model: "katana:test-model",
      getVoteBombBallot: async () => ({
        targetId: "p1",
        decisionSource: "fallback" as const,
        fallbackReason: "tool_call_failed" as const,
        engineFallback: {
          reason: "tool_call_failed",
          seed: "test-timeout-seed",
        },
      }),
    });
    const sable = Object.assign(new MockAgent("p4", "Sable"), {
      model: "katana:test-model",
      getVoteBombBallot: async () => ({
        targetId: "p3", // legal target
        decisionSource: "llm" as const,
      }),
    });

    const agents = new Map<string, IAgent>([
      ["p1", atlas],
      ["p2", mira],
      ["p3", nyx],
      ["p4", sable],
    ]);

    const repairs: DecisionRepairRecord[] = [];
    const logger = new TranscriptLogger(gameState);
    const mingleInbox = new Map<string, Array<{ from: string; text: string }>>();
    const contextBuilder = new ContextBuilder(gameState, logger, mingleInbox, 4);
    const houseInterviewer = new TemplateHouseInterviewer();
    const ctx: PhaseRunnerContext = {
      gameState,
      agents,
      config: DEFAULT_CONFIG,
      logger,
      contextBuilder,
      diaryRoom: new DiaryRoom(gameState, logger, contextBuilder, agents, DEFAULT_CONFIG, houseInterviewer),
      houseInterviewer,
      mingleInbox,
      formatKernelState: {
        offeredFormats: ["vote_bomb", "majority_elimination"],
        selectedFormat: "vote_bomb",
        pressure: null,
        lastSelectedFormat: null,
      },
      eliminationOrder: [],
      onDecisionRepair: (record) => {
        repairs.push(record);
      },
    };
    const actor = createActor(createPhaseMachine(), {
      input: {
        gameId: gameState.gameId,
        playerIds: ["p1", "p2", "p3", "p4"],
        maxRounds: 5,
      },
    });
    actor.start();

    await runFormatResolvePhase(ctx, actor);

    expect(repairs).toHaveLength(3);

    const atlasRepair = repairs.find((r) => r.actorId === "p1");
    expect(atlasRepair).toMatchObject({
      actorId: "p1",
      action: "format-vote-bomb-ballot",
      phase: Phase.FORMAT_RESOLVE,
      repairedFields: ["targetId"],
      originalInvalidValue: "p1",
      model: "katana:test-model",
    });
    expect(["p2", "p3", "p4"]).toContain(atlasRepair!.chosenRepair as string);

    const miraRepair = repairs.find((r) => r.actorId === "p2");
    expect(miraRepair).toMatchObject({
      actorId: "p2",
      action: "format-vote-bomb-ballot",
      phase: Phase.FORMAT_RESOLVE,
      repairedFields: ["targetId"],
      originalInvalidValue: "not-a-player",
      model: "katana:test-model",
    });
    expect(["p1", "p3", "p4"]).toContain(miraRepair!.chosenRepair as string);

    const nyxRepair = repairs.find((r) => r.actorId === "p3");
    expect(nyxRepair).toMatchObject({
      actorId: "p3",
      action: "format-vote-bomb-ballot",
      phase: Phase.FORMAT_RESOLVE,
      reason: "tool_call_failed",
      repairedFields: ["targetId"],
      originalInvalidValue: null,
      model: "katana:test-model",
    });

    expect(repairs.find((r) => r.actorId === "p4")).toBeUndefined();
  });
});
