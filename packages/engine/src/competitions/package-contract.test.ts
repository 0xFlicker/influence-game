import { expect, test } from "bun:test";
import { assertCommunicationPhaseMatchesPolicy, assertMinglePhaseMatchesPolicy, profiledWindow, type MinglePhase, type MinglePolicy } from "./communication";
import { packageOperations } from "./package-contract";
import { validateValue } from "./schemas";

test("Mingle has a closed SDK request and cannot replace a fixed policy or supply room state", () => {
  const roster = ["p1", "p2", "p3"];
  const phase: MinglePhase = { kind: "mingle", phaseId: "meet1", policyId: "talk", eligible: ["p1", "p3"] };
  const policy: MinglePolicy = { kind: "mingle", id: "talk", start: "solo", maxOccurrences: 2, maxActions: 2, totalBytes: 640, messageBytes: 320 };
  const fixed = { kind: "communication" as const, phaseId: "meeting", policyId: "talk", windows: [profiledWindow("w", "group", "short", roster)] };
  assertMinglePhaseMatchesPolicy(phase, policy, roster);
  expect(() => assertCommunicationPhaseMatchesPolicy(fixed, policy, roster)).toThrow();
  expect(() => assertMinglePhaseMatchesPolicy(phase, { id: "talk", maxOccurrences: 2, windows: [{ kind: "group", profile: "short" }] }, roster)).toThrow();
  for (const eligible of [[], ["p1"], ["p1", "p1"], ["p1", "p4"], roster]) {
    expect(() => assertMinglePhaseMatchesPolicy({ ...phase, eligible }, policy, roster)).toThrow();
  }
  for (const change of [{ windows: fixed.windows }, { groups: [] }, { tools: [] }, { phaseId: "" }, { policyId: "other" }]) {
    expect(() => assertMinglePhaseMatchesPolicy({ ...phase, ...change }, policy, roster)).toThrow();
  }
});

test("the context operation accepts actor-scoped prompts and rejects scripted moves and speech", () => {
  const none = { type: "null" };
  const compose = packageOperations({
    configSchema: none, stateSchema: none, eventSchema: none, actionSchema: none, automaticSchema: none, observationSchema: { type: "string" },
    implement: {
      next: () => ({ kind: "terminal" }), initialize: () => ({state: null, events: [null]}),
      propose: () => ({state: null, events: [null]}), replay: () => ({state: null}), observe: () => ({observation: "own clue"}),
      context: ({observation, dialogue}) => ({system: "Decide", user: observation + " " + dialogue[0]!.text, compactableHistory: []}),
      present: () => [], result: () => ({orderedPlayerIds: ["a"]}),
    },
  }).context.operations.compose_context!;
  const turn = {kind: "context", actorId: "a", opportunity: {id: "turn", instructions: "Meet.", kind: "speech"},
    observation: "own clue", dialogue: [{id: "m1", actorId: "b", text: "Deal?"}]};
  const input = validateValue(compose.inputSchema, turn);
  const output = validateValue(compose.outputSchema, compose.run(input));
  expect(output).toEqual({kind: "context", value: {system: "Decide", user: "own clue Deal?", compactableHistory: []}});
  expect(() => validateValue(compose.inputSchema, {...turn, referee: {anotherHand:"secret"}})).toThrow();
  expect(() => validateValue(compose.inputSchema, {...turn, kind: "script", opportunity: {...turn.opportunity, kind: "action"}})).toThrow();
  expect(() => validateValue(compose.inputSchema, {...turn, kind: "script_speech", replyIds: ["m1"]})).toThrow();
  expect(() => validateValue(compose.outputSchema, {kind: "script", value: null})).toThrow();
  expect(() => validateValue(compose.outputSchema, {kind: "script_speech", value: "Deal!"})).toThrow();
});
