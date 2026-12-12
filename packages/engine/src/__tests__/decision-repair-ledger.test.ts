import { describe, expect, test } from "bun:test";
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
import { collectEmpowerVoteBatch, applyEmpowerVoteBatch } from "../phases/vote";
import type { PhaseRunnerContext } from "../phases/phase-runner-context";
import type { GameConfig } from "../types";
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
});
