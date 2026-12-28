import { expect, test } from "bun:test";
import { InfluenceAgent } from "../agent";
import { messagePolicy } from "../agent/policy";
import { withStrategyCandidateSchema } from "../agent/schemas/strategy";
import { targetDecoder } from "../agent/semantics/players";
import { recordDecisionRepair, type DecisionRepairContext, type DecisionRepairRecord } from "../engine-fallback";
import type { PhaseContext } from "../game-runner.types";
import type { LlmProviderAdapter, ModelInvocation } from "../model-invocation";
import { classifyProviderError } from "../provider-execution";
import { Phase } from "../types";

function fixture(model?: string) {
  const ctx: PhaseContext = {
    gameId: "agent-turn",
    selfId: "p1",
    selfName: "Atlas",
    round: 2,
    phase: Phase.VOTE,
    alivePlayers: [
      { id: "p1", name: "Atlas" },
      { id: "p2", name: "Mira" },
      { id: "p3", name: "Vera" },
    ],
    publicMessages: [],
    mingleMessages: [],
  };
  const requests: ModelInvocation[] = [];
  const outputs = new Map<string, object>([
    [
      "cast_votes",
      { message: "Mira.", empower: "Mira", posture: null, tacticalNote: "Mira leads.", beliefUpdates: [] },
    ],
    [
      "agent_response",
      { thinking: "Reflect.", message: "We can win.", posture: null, tacticalNote: "Hold on.", beliefUpdates: [] },
    ],
    ["farewell_message", { thinking: "Exit.", message: "Goodbye." }],
  ]);
  const adapter: LlmProviderAdapter = {
    id: "fixture",
    validate: () => ({ compatible: true }),
    classifyError: classifyProviderError,
    compile: (invocation) => ({ transport: "fixture.responses", body: invocation }),
    dispatch: async (request) => {
      const invocation = request.body as ModelInvocation;
      requests.push(invocation);
      const result = invocation.result;
      if (result.kind !== "structured") throw new Error("Expected a structured agent turn");
      const output = outputs.get(result.artifact.name);
      if (!output) throw new Error(`Unexpected decision ${result.artifact.name}`);
      return { transport: request.transport, nativeResponse: {}, toolCalls: [], text: JSON.stringify(output) };
    },
  };
  const agent = new InfluenceAgent("p1", "Atlas", "strategic", adapter, model, undefined, {
    structuredCallMaxAttempts: 1,
  });
  const roster = structuredClone(ctx.alivePlayers);
  agent.onGameStart(ctx.gameId!, roster);
  return { agent, ctx, requests, roster };
}

test("decision repairs record the configured model unless the caller supplies the actual model", async () => {
  const { agent, ctx } = fixture("fixture-primary");
  const repairs: DecisionRepairRecord[] = [];
  const context: DecisionRepairContext = {
    gameState: { gameId: ctx.gameId!, round: ctx.round, getPlayerName: () => agent.name },
    agents: new Map([[agent.id, agent]]),
    onDecisionRepair: (repair) => {
      repairs.push(repair);
    },
  };
  const input = {
    actorId: agent.id,
    action: "vote",
    phase: ctx.phase,
    reason: "ineligible_target",
    repairedFields: ["empower"],
    chosenRepair: "p2",
  };
  await recordDecisionRepair(context, input);
  await recordDecisionRepair(context, { ...input, model: "fixture-fallback" });
  expect(repairs.map((repair) => repair.model)).toEqual(["fixture-primary", "fixture-fallback"]);
});

test("a deferred cognition commit retains the round, phase and action of its own decision", async () => {
  const { agent, ctx } = fixture();
  const vote = await agent.getVotes(ctx);
  const diary = await agent.getDiaryEntry({ ...ctx, round: 3, phase: Phase.DIARY_ROOM }, "How do you feel?");
  expect(agent.getBeliefLedger().revision).toBe(0);
  expect(agent.commitCognitionCandidate(vote).addedTacticalNote).toEqual({
    round: 2,
    phase: Phase.VOTE,
    action: "vote",
    note: "Mira leads.",
  });
  expect(agent.commitCognitionCandidate(diary).addedTacticalNote).toEqual({
    round: 3,
    phase: Phase.DIARY_ROOM,
    action: "diary",
    note: "Hold on.",
  });
});

test("a farewell cannot inherit compaction spans from the previous request", async () => {
  const { agent, ctx, requests } = fixture();
  const marker = "Previous turn transcript. ".repeat(10);
  await agent.getVotes({
    ...ctx,
    publicMessages: [{ from: "Mira", text: marker, round: 2, phase: Phase.MINGLE_I }],
  });
  await agent.getEliminationMessage({
    ...ctx,
    phase: Phase.COUNCIL,
    isEliminated: true,
    eliminationContext: {
      mode: "council",
      voteDisclosure: { visibility: "public", votesReceived: 1, voterNames: ["Mira"] },
    },
  });
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[0]!.contextSpans)).toContain(marker.trim());
  expect(JSON.stringify(requests[1]!.contextSpans ?? [])).not.toContain(marker.trim());
  expect(JSON.stringify(requests[1]!.messages)).not.toContain(marker.trim());
});

test("the stable cast is independent of the mutable game-start input", async () => {
  const { agent, ctx, roster, requests } = fixture();
  roster[1]!.name = "Changed externally";
  await agent.getVotes(ctx);
  const prefix = requests[0]!.messages[0]!.content;
  expect(prefix).toContain("Mira");
  expect(prefix).not.toContain("Changed externally");
});

test("an unknown decision action fails before dispatch", async () => {
  const { agent, ctx, requests } = fixture();
  await expect(agent.getEndgameEliminationVote(ctx, { traceAction: "unknown" })).rejects.toThrow(
    "no registered semantic decoder family",
  );
  expect(requests).toHaveLength(0);
});

test("cognition fields cannot turn a malformed tool definition into a usable schema", () => {
  const options = {
    policy: messagePolicy("diary"),
    privateTrace: { action: "diary", actor: { id: "p1", name: "Atlas", role: "player" as const } },
  };
  for (const malformed of [{ required: [] }, { properties: {} }, { properties: [], required: [] }]) {
    expect(() => withStrategyCandidateSchema(malformed, options)).toThrow("properties and required fields");
  }
});

test("target decoders accept canonical IDs only on recovery and keep the provider schema intact", () => {
  const schema = {
    type: "object",
    additionalProperties: false,
    properties: { target: { type: "string", enum: ["Mira"] } },
    required: ["target"],
  };
  const original = structuredClone(schema);
  for (const field of ["targetId", "eliminate"] as const) {
    const decoder = targetDecoder("test", [{ id: "p2", name: "Mira" }], field);
    const domain = { [field]: "p2" };
    expect(decoder.decodeProvider({ target: "Mira" })).toMatchObject({ status: "valid", value: domain });
    expect(decoder.decodeProvider({ target: "p2" }).status).toBe("invalid");
    expect(decoder.decodeAccepted(domain, schema)).toMatchObject({ status: "valid", value: domain });
    expect(decoder.decodeAccepted({ [field]: "Mira" }, schema).status).toBe("invalid");
    expect(decoder.decodeAccepted({ [field]: "p3" }, schema).status).toBe("invalid");
    expect(decoder.decodeAccepted({ ...domain, target: "Mira" }, schema).status).toBe("invalid");
    expect(schema).toEqual(original);
  }

  // Even a valid ID is unsafe if translating through provider names would select someone else.
  const ambiguous = targetDecoder(
    "test",
    [
      { id: "p2", name: "Mira" },
      { id: "p3", name: "MIRA" },
    ],
    "targetId",
  );
  expect(ambiguous.decodeAccepted({ targetId: "p3" }, schema)).toMatchObject({
    status: "invalid",
    message: "Accepted agent tool test is not the canonical accepted domain value.",
  });
});
