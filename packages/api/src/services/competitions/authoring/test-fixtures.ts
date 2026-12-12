import type { FixtureStep } from "../qualification/fixtures";
import type { CompetitionDesign, CompetitionDesignAudit } from "./types";

export const fixtureDesign: CompetitionDesign = {
  version: 2, title: "Token ridge", criteriaId: "tokens", tiePolicyId: "roster-order", configJson: '{"tokenValue":2}', communication: [],
  interfaceNotes: "One Take action gives two tokens. The next actor begins with the first seat. Draws follow roster order.", rationale: "A test of a non-spatial package",
  rules: [{ id: "token-value", text: "Take two tokens on your turn." }, { id: "turn-order", text: "Take turns in roster order." },
    { id: "private-value", text: "Only the holder can see their secret." }, { id: "ranking", text: "Most tokens wins. Resolve ties by roster order." }], issues: [],
};

const get = (kind: FixtureStep["operation"], id: string, path: string[], value: unknown, body: object = {}, bindings: FixtureStep["bindings"] = []): FixtureStep => ({
  id, operation: kind, inputJson: JSON.stringify(body), bindings, expect: { kind: "output", assertions: [{ kind: "equals", path, valueJson: JSON.stringify(value) }] },
});
const state = [{ targetPath: ["state"], sources: [{ step: "setup", path: ["state"] }], combine: "value" as const }];
const setup = get("initialize", "setup", ["state", "tokens"], 0, { seed: "test-seed" });
const command = { kind: "action", actorId: "seat-1", opportunityId: "opening", action: { kind: "take" } };
const active = get("next", "pending", ["actorId"], "seat-1", {}, state);
const move = get("propose", "take", ["state", "tokens"], 2, { command: { kind: command.kind, actorId: command.actorId, action: command.action } }, [
  ...state, { targetPath: ["command", "opportunityId"], sources: [{ step: active.id, path: ["opportunityId"] }], combine: "value" },
]);
const compare = get("replay", "history", ["state", "tokens"], 2, {}, [{ targetPath: ["events"], combine: "concat", sources: [{ step: "setup", path: ["events"] }, { step: "take", path: ["events"] }] }]);
export const fixtureAudit: CompetitionDesignAudit = {
  verdict: "supported", ruleIds: fixtureDesign.rules.map(rule => rule.id), findings: [],
  examples: [{ id: "score-example", description: "Take two tokens", expected: "A player with two tokens beats one with zero." }],
  fixtures: [
    { id: "opening", ruleIds: ["turn-order"], steps: [setup, active] },
    { id: "legal-move", ruleIds: ["token-value"], steps: [setup, active, move, compare] },
    { id: "cannot-steal-turn", ruleIds: ["turn-order"], steps: [setup, { id: "foreign-turn", operation: "propose", inputJson: JSON.stringify({ command: { ...command, actorId: "seat-2" } }), bindings: state,
      expect: { kind: "error", code: "invalid_action" } }] },
    { id: "view-and-ranking", ruleIds: ["private-value", "ranking"], steps: [setup, { id: "observe", operation: "observe", inputJson: '{"audience":{"kind":"combined"},"events":[]}', bindings: state,
      expect: { kind: "output", assertions: [{ kind: "absent", path: ["observation", "secret"] }] } }, get("result", "rank", ["orderedPlayerIds"], ["seat-1", "seat-2", "seat-3", "seat-4"], { state: { tokens: 2 } })] },
  ],
};
