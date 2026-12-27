import { STRATEGIC_DECISION_REQUIRED, STRATEGIC_DECISION_TOOL_PROPERTIES } from "../../formats/agent-surface";
import type { StrategicLens } from "../../game-runner.types";
import type { DecisionSchema } from "../../model-invocation";
import { speechDraftingGuidance } from "../../speech-budget";

export const TOOL_SEND_WHISPERS: DecisionSchema = {
  name: "send_whispers",
  description: "Send private whisper messages to other players",
  schema: {
    type: "object",
    properties: {
      whispers: {
        type: "array",
        items: {
          type: "object",
          properties: {
            to: {
              type: "array",
              items: { type: "string" },
              description: "Player name(s) to whisper to",
            },
            text: { type: "string", description: "The whisper message" },
          },
          required: ["to", "text"],
          additionalProperties: false,
        },
        description: "List of whisper messages to send",
      },
    },
    required: ["whispers"],
    additionalProperties: false,
  },
};

const STRATEGIC_LENSES: readonly StrategicLens[] = [
  "vote_math",
  "room_traffic",
  "promise_debt",
  "power_position",
  "private_inconsistency",
  "coalition_geometry",
  "information_control",
  "jury_threat",
  "loyalty_stress",
  "retaliation_risk",
  "social_cover",
  "relationship_repair",
  "broad_read",
];

const STRATEGIC_LENS_TOOL_PROPERTIES = {
  strategicLens: {
    type: "string",
    enum: [...STRATEGIC_LENSES],
    description:
      "Primary evidence frame for this decision. Prefer concrete game lenses over presentation_read when evidence supports them.",
  },
  strategicLensRationale: {
    type: "string",
    description: "One compact sentence explaining why this lens fits the current evidence.",
  },
};

const STRATEGIC_LENS_REQUIRED = ["strategicLens", "strategicLensRationale"];

export const STRATEGIC_LENS_GUIDANCE = `## Strategic Lens
Choose the main evidence frame for this decision:
- vote_math: empower totals, active-format ballot math, incentives, or tie consequences
- room_traffic: who seeks, avoids, follows, leaves, or repeats rooms
- promise_debt: promises, favors, debts, and broken commitments
- power_position: empowerment, format choice, public safety state, tiebreak leverage, or downstream pressure
- private_inconsistency: mismatch between private and public statements
- coalition_geometry: blocs, bridges, swing positions, and isolation
- information_control: who knows, withholds, leaks, or times information
- jury_threat: endgame credibility, jury danger, and finalist threat level
- loyalty_stress: loyalty under pressure or trust being tested
- retaliation_risk: who may strike back if pressured
- social_cover: using others as shields or staying hidden
- relationship_repair: calming, rebuilding, or preserving a useful tie
- broad_read: intentionally broad scan because evidence is thin

Prefer a non-presentation lens when current evidence supports it. Do not let every decision become a style or authenticity audit.`;

export const TOOL_MINGLE_INTENT: DecisionSchema = {
  name: "form_mingle_intent",
  description:
    "Form a hidden private Mingle intent to the house to choose a room. This is producer/debug strategy, not player-visible speech.",
  schema: {
    type: "object",
    properties: {
      thinking: {
        type: "string",
        description: "Your internal reasoning for this Mingle intent (hidden from other players)",
      },
      seekPlayers: {
        type: "array",
        items: { type: "string" },
        description: "Player names you want to seek out or compare notes with during Mingle",
      },
      avoidPlayers: {
        type: "array",
        items: { type: "string" },
        description: "Player names you prefer to avoid during Mingle",
      },
      preferredRoomSize: {
        type: "string",
        enum: ["solo", "pair", "small_group", "large_group", "any"],
        description: "Preferred room size for this Mingle phase",
      },
      purpose: {
        type: "string",
        description: "Your private purpose for this Mingle phase",
      },
      provisionalTarget: {
        type: ["string", "null"],
        description:
          "One remaining provisional target or threat to test, or null if you are intentionally not naming one yet. Never name yourself or a contestant who has exited.",
      },
      noTargetReason: {
        type: ["string", "null"],
        description:
          "Why you are not naming a remaining provisional target, or null if you named one. Explain what evidence is missing, not just that it is early.",
      },
      openingAsk: {
        type: "string",
        description: "An opening ask, probe, or information trade you want to try when room context allows",
      },
      ...STRATEGIC_LENS_TOOL_PROPERTIES,
      ...STRATEGIC_DECISION_TOOL_PROPERTIES,
    },
    required: [
      "thinking",
      "seekPlayers",
      "avoidPlayers",
      "preferredRoomSize",
      "purpose",
      "provisionalTarget",
      "noTargetReason",
      "openingAsk",
      ...STRATEGIC_LENS_REQUIRED,
      ...STRATEGIC_DECISION_REQUIRED,
    ],
    additionalProperties: false,
  },
};

export const TOOL_RUMOR: DecisionSchema = {
  name: "spread_rumor",
  description: "Write an anonymous rumor with private producer/debug strategic-lens metadata.",
  schema: {
    type: "object",
    properties: {
      thinking: {
        type: "string",
        description: "Your internal reasoning for this anonymous rumor (hidden from other players)",
      },
      message: {
        type: "string",
        description: "The anonymous rumor text shown publicly",
      },
      ...STRATEGIC_LENS_TOOL_PROPERTIES,
      ...STRATEGIC_DECISION_TOOL_PROPERTIES,
    },
    required: ["thinking", "message", ...STRATEGIC_LENS_REQUIRED, ...STRATEGIC_DECISION_REQUIRED],
    additionalProperties: false,
  },
};

export const TOOL_SEND_ROOM_MESSAGE: DecisionSchema = {
  name: "send_room_message",
  description: "Send your private message to everyone else in your room, or pass",
  schema: {
    type: "object",
    properties: {
      thinking: {
        type: "string",
        description: "Your internal reasoning for this message (hidden from other players)",
      },
      message: {
        type: ["string", "null"],
        description: "Your private message to your room partner, or null when passing",
      },
      pass: {
        type: "boolean",
        description: "Set to true to pass (end your side of the conversation)",
      },
    },
    required: ["thinking", "message", "pass"],
    additionalProperties: false,
  },
};

export function normalizeStrategicLens(value: unknown): StrategicLens {
  return STRATEGIC_LENSES.includes(value as StrategicLens) ? (value as StrategicLens) : "broad_read";
}

export function buildConversationTool(messageBytes: number, moving: boolean): DecisionSchema {
  const properties = {
    thinking: { type: "string" },
    message: {
      type: ["string", "null"],
      description: `At most ${messageBytes} UTF-8 bytes, or null to pass. ${speechDraftingGuidance(messageBytes)}`,
    },
    noReply: { type: "boolean" },
    recipientId: {
      type: ["string", "null"],
      description: 'Legal short participant ID (for example "p2") to offer the next reply opportunity, or null.',
    },
    replyToContributionId: {
      type: ["integer", "null"],
      description: "Integer id of an earlier spoken contribution in this conversation, or null.",
    },
    ...(moving
      ? {
          gotoRoomId: {
            type: ["integer", "null"],
            description: "Destination room number for the upcoming movement boundary, or null.",
          },
          gotoPlayerName: {
            type: ["string", "null"],
            description: "Living peer character name to follow at the upcoming movement boundary, or null.",
          },
        }
      : {}),
    ...STRATEGIC_DECISION_TOOL_PROPERTIES,
  };
  return {
    name: "conversation_turn",
    description:
      "Speak or pass in this conversation; private strategy is optional unless reconciliation is required.",
    schema: { type: "object", additionalProperties: false, properties, required: Object.keys(properties) },
  };
}
