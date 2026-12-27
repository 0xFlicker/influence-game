import { STRATEGIC_DECISION_REQUIRED, STRATEGIC_DECISION_TOOL_PROPERTIES } from "../../formats/agent-surface";
import type { DecisionSchema } from "../../model-invocation";

export const TOOL_ELIMINATION_VOTE: DecisionSchema = {
  name: "exit_vote",
  description: "Vote for one contestant to exit during the endgame",
  schema: {
    type: "object",
    properties: {
      thinking: {
        type: "string",
        description: "Your internal reasoning for this vote (hidden from other players)",
      },
      target: { type: "string", description: "Contestant selected to exit" },
      ...STRATEGIC_DECISION_TOOL_PROPERTIES,
    },
    required: ["thinking", "target", ...STRATEGIC_DECISION_REQUIRED],
    additionalProperties: false,
  },
};

export const TOOL_ELIMINATION_MESSAGE: DecisionSchema = {
  name: "farewell_message",
  description: "Deliver a contestant's final public message after their exit is official.",
  schema: {
    type: "object",
    properties: {
      thinking: {
        type: "string",
        description: "Your private reaction to the confirmed exit and disclosed result.",
      },
      message: {
        type: "string",
        description: "Your final public message in 1-2 sentences.",
      },
    },
    required: ["thinking", "message"],
    additionalProperties: false,
  },
};

export const TOOL_MAKE_ACCUSATION: DecisionSchema = {
  name: "make_accusation",
  description: "Publicly accuse a contestant and state why they should exit",
  schema: {
    type: "object",
    properties: {
      thinking: {
        type: "string",
        description: "Your internal reasoning for this accusation (hidden from other players)",
      },
      target: { type: "string", description: "Player name to accuse" },
      accusation: {
        type: "string",
        description:
          "Your spoken accusation. Name the contestant selected in target near the start and address them as “you.”",
      },
    },
    required: ["thinking", "target", "accusation"],
    additionalProperties: false,
  },
};

export const TOOL_ASK_JURY_QUESTION: DecisionSchema = {
  name: "ask_jury_question",
  description: "As a juror, ask one question to one finalist",
  schema: {
    type: "object",
    properties: {
      thinking: {
        type: "string",
        description: "Your internal reasoning for this question (hidden from other players)",
      },
      target: { type: "string", description: "Finalist name to ask" },
      question: {
        type: "string",
        description:
          "Your spoken question. Name the finalist selected in target near the start and address them as “you.”",
      },
    },
    required: ["thinking", "target", "question"],
    additionalProperties: false,
  },
};

export const TOOL_JURY_VOTE: DecisionSchema = {
  name: "jury_vote",
  description: "As a juror, vote for the winner of the game",
  schema: {
    type: "object",
    properties: {
      thinking: {
        type: "string",
        description: "Your internal reasoning for this vote (hidden from other players)",
      },
      winner: { type: "string", description: "Finalist name who should win" },
      ...STRATEGIC_DECISION_TOOL_PROPERTIES,
    },
    required: ["thinking", "winner", ...STRATEGIC_DECISION_REQUIRED],
    additionalProperties: false,
  },
};
