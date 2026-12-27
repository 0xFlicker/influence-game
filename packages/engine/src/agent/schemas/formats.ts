import type { FormatSurfaceId } from "../../format-vocabulary";
import { STRATEGIC_DECISION_REQUIRED, STRATEGIC_DECISION_TOOL_PROPERTIES } from "../../formats/agent-surface";
import type { DecisionSchema } from "../../model-invocation";

export function buildPickRoundFormatTool(offeredFormats: [FormatSurfaceId, FormatSurfaceId]): DecisionSchema {
  return {
    name: "pick_round_format",
    description: "As the empowered player, pick one of the two House-offered formats for this round.",
    schema: {
      type: "object",
      properties: {
        thinking: { type: "string", description: "Your hidden strategic reasoning for this format choice." },
        formatId: {
          type: "string",
          enum: [...offeredFormats],
          description: "Exactly one format id from the offered pair.",
        },
        ...STRATEGIC_DECISION_TOOL_PROPERTIES,
      },
      required: ["thinking", "formatId", ...STRATEGIC_DECISION_REQUIRED],
      additionalProperties: false,
    },
  };
}

export function buildSaveOrEliminateBallotTool(legalTargetNames: string[]): DecisionSchema {
  return {
    name: "save_or_exit_ballot",
    description:
      "Cast your single sealed Save-or-Exit ballot with exactly one polarity and one legal non-self target.",
    schema: {
      type: "object",
      properties: {
        thinking: { type: "string", description: "Your hidden strategic reasoning for this sealed ballot." },
        polarity: {
          type: "string",
          enum: ["save", "exit"],
          description: "Choose one effect on the target's net: save adds 1, exit subtracts 1.",
        },
        target: {
          type: "string",
          enum: [...legalTargetNames],
          description: "One legal non-self target name.",
        },
        ...STRATEGIC_DECISION_TOOL_PROPERTIES,
      },
      required: ["thinking", "polarity", "target", ...STRATEGIC_DECISION_REQUIRED],
      additionalProperties: false,
    },
  };
}

export interface FormatTargetTool {
  name: "bounce_pointer" | "safety_bounce_vote" | "format_tiebreak";
  description: string;
  targetDescription: string;
}

export function buildFormatTargetTool(
  input: FormatTargetTool,
  legalTargetNames: readonly string[],
): DecisionSchema {
  return {
    name: input.name,
    description: input.description,
    schema: {
      type: "object",
      properties: {
        thinking: { type: "string", description: "Your hidden strategic reasoning for this decision." },
        target: {
          type: "string",
          enum: [...legalTargetNames],
          description: input.targetDescription,
        },
        ...STRATEGIC_DECISION_TOOL_PROPERTIES,
      },
      required: ["thinking", "target", ...STRATEGIC_DECISION_REQUIRED],
      additionalProperties: false,
    },
  };
}
