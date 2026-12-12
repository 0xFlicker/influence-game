import { expect, test } from "bun:test";
import { packageOperations } from "./package-contract";
import { validateValue } from "./schemas";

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
