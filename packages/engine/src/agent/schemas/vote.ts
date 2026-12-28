import { STRATEGIC_DECISION_REQUIRED, STRATEGIC_DECISION_TOOL_PROPERTIES } from "../../formats/agent-surface";
import type { DecisionSchema } from "../../model-invocation";

export function buildCastVotesTool(legalEmpowerNames: readonly string[]): DecisionSchema {
  return {
    name: "cast_votes",
    description:
      "Cast the empower vote for this round (chooses who picks the round format and breaks format ties). Must be exactly one other remaining contestant from the legal list — not yourself.",
    schema: {
      type: "object",
      properties: {
        thinking: {
          type: "string",
          description: "Your internal reasoning for this vote (hidden from other players)",
        },
        empower: {
          type: "string",
          enum: [...legalEmpowerNames],
          description:
            "Exact remaining contestant name to empower. Must be someone else on the legal list — never yourself.",
        },
        ...STRATEGIC_DECISION_TOOL_PROPERTIES,
      },
      required: ["thinking", "empower", ...STRATEGIC_DECISION_REQUIRED],
      additionalProperties: false,
    },
  };
}

export const TOOL_EMPOWER_REVOTE: DecisionSchema = {
  name: "cast_empower_revote",
  description: "Resolve an empower tie by choosing only one of the tied empower candidates",
  schema: {
    type: "object",
    properties: {
      thinking: {
        type: "string",
        description: "Your internal reasoning for this empower revote (hidden from other players)",
      },
      empower: { type: "string", description: "One tied candidate name to empower" },
      ...STRATEGIC_DECISION_TOOL_PROPERTIES,
    },
    required: ["thinking", "empower", ...STRATEGIC_DECISION_REQUIRED],
    additionalProperties: false,
  },
};

export const TOOL_CANDIDATE_SELECTION: DecisionSchema = {
  name: "select_council_candidates",
  description: "Privately resolve unresolved initial Council candidate slots after Vote",
  schema: {
    type: "object",
    properties: {
      thinking: {
        type: "string",
        description: "Your internal reasoning for the candidate selection (hidden from other players)",
      },
      candidates: {
        type: "array",
        items: { type: "string" },
        description: "Player names selected from the eligible candidate list, in order",
      },
      ...STRATEGIC_DECISION_TOOL_PROPERTIES,
    },
    required: ["thinking", "candidates", ...STRATEGIC_DECISION_REQUIRED],
    additionalProperties: false,
  },
};

export const TOOL_POWER_ACTION: DecisionSchema = {
  name: "use_power",
  description: "Use your Empowered ability: send out a candidate, protect a contestant, or pass",
  schema: {
    type: "object",
    properties: {
      thinking: {
        type: "string",
        description: "Your internal reasoning for this decision (hidden from other players)",
      },
      action: {
        type: "string",
        enum: ["exit", "protect", "pass"],
        description: "The power action to take",
      },
      target: { type: "string", description: "Player name to target" },
      shieldPullUpCandidates: {
        type: "array",
        items: { type: "string" },
        description:
          "Replacement candidate names to pull up if protecting a current Council candidate creates an unresolved replacement slot; otherwise use an empty array",
      },
      ...STRATEGIC_DECISION_TOOL_PROPERTIES,
    },
    required: ["thinking", "action", "target", "shieldPullUpCandidates", ...STRATEGIC_DECISION_REQUIRED],
    additionalProperties: false,
  },
};

export const TOOL_COUNCIL_VOTE: DecisionSchema = {
  name: "council_vote",
  description: "Vote for one Council candidate to exit the game",
  schema: {
    type: "object",
    properties: {
      thinking: {
        type: "string",
        description: "Your internal reasoning for this vote (hidden from other players)",
      },
      target: { type: "string", description: "Council candidate selected to exit" },
      ...STRATEGIC_DECISION_TOOL_PROPERTIES,
    },
    required: ["thinking", "target", ...STRATEGIC_DECISION_REQUIRED],
    additionalProperties: false,
  },
};
