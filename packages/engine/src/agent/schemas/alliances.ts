import { STRATEGIC_DECISION_REQUIRED, STRATEGIC_DECISION_TOOL_PROPERTIES } from "../../formats/agent-surface";
import type { AllianceAction, AllianceActionOpportunity } from "../../game-runner.types";
import type { DecisionSchema } from "../../model-invocation";
import { COGNITION_TURN_REQUIRED } from "../../player-belief-ledger";
import type { UUID } from "../../types";

export interface AllianceActionHandle {
  handle: string;
  allianceId: string;
  name: string;
}

export function allowedAllianceActions(
  opportunity: AllianceActionOpportunity,
  handles: readonly AllianceActionHandle[],
): AllianceAction["action"][] {
  if (opportunity.kind === "response") {
    const actions: AllianceAction["action"][] = ["accept", "decline", "defer", "trial"];
    if (opportunity.counterAllowed) actions.push("counter");
    actions.push("pass");
    return actions;
  }

  const actions: AllianceAction["action"][] = ["propose"];
  if (handles.length > 0) actions.push("amend");
  actions.push("pass");
  return actions;
}

export function isAllianceTermsAction(action: AllianceAction["action"]): action is "propose" | "counter" | "amend" {
  return action === "propose" || action === "counter" || action === "amend";
}

export function allianceActionTool(
  opportunity: AllianceActionOpportunity,
  handles: readonly AllianceActionHandle[],
  actions: readonly AllianceAction["action"][],
): DecisionSchema {
  const termProperties = {
    name: {
      type: "string",
      description: "The complete alliance name after this terms change.",
    },
    memberNames: {
      type: "array",
      items: { type: "string" },
      description: "All intended active members after this terms change, including yourself.",
    },
    purpose: {
      type: "string",
      description: "The complete concrete alliance purpose after this terms change.",
    },
    timebox: {
      type: ["string", "null"],
      description: "How long the alliance should last, or null if intentionally open-ended.",
    },
  };
  const termRequired = ["action", "name", "memberNames", "purpose", "timebox"];
  const termsDecisionVariant = (action: "propose" | "counter"): Record<string, unknown> => ({
    type: "object",
    properties: {
      action: { type: "string", enum: [action] },
      ...termProperties,
    },
    required: termRequired,
    additionalProperties: false,
  });
  const decisionVariants: Record<string, unknown>[] = [];
  const nonTermActions = actions.filter((action) => !isAllianceTermsAction(action));
  if (nonTermActions.length > 0) {
    decisionVariants.push({
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: nonTermActions,
          description: "The official non-terms alliance action to attempt.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    });
  }
  if (actions.includes("propose")) {
    decisionVariants.push(termsDecisionVariant("propose"));
  }
  if (actions.includes("counter")) {
    decisionVariants.push(termsDecisionVariant("counter"));
  }
  if (actions.includes("amend")) {
    decisionVariants.push({
      type: "object",
      properties: {
        action: { type: "string", enum: ["amend"] },
        ...termProperties,
        allianceHandle: {
          type: "string",
          enum: handles.map((entry) => entry.handle),
          description: "The request-local handle of the active alliance being amended.",
        },
      },
      required: [...termRequired, "allianceHandle"],
      additionalProperties: false,
    });
  }

  return {
    name: "take_alliance_action",
    description:
      opportunity.kind === "response"
        ? "Respond to the one active named-alliance proposal selected by the engine."
        : "Use the current named-alliance proposer opportunity.",
    schema: {
      type: "object",
      properties: {
        thinking: {
          type: "string",
          description: "Your internal reasoning for this alliance action (hidden from other players)",
        },
        decision: {
          anyOf: decisionVariants,
          description: "The exact legal alliance action and only the fields that action uses.",
        },
        ...STRATEGIC_DECISION_TOOL_PROPERTIES,
      },
      required: ["thinking", "decision", ...STRATEGIC_DECISION_REQUIRED],
      additionalProperties: false,
    },
  };
}

export function allianceActionAcceptedDomainSchema(
  input: {
    opportunity: AllianceActionOpportunity;
    actions: readonly AllianceAction["action"][];
    playerIds: readonly UUID[];
    allianceIds: readonly UUID[];
  },
  providerSchema: Record<string, unknown>,
): Record<string, unknown> {
  const providerProperties = providerSchema.properties;
  const providerRequired = providerSchema.required;
  if (
    !providerProperties ||
    typeof providerProperties !== "object" ||
    Array.isArray(providerProperties) ||
    !Array.isArray(providerRequired) ||
    providerRequired.some((key) => typeof key !== "string")
  ) {
    throw new Error("Alliance action provider schema is missing its exact strategy fragment.");
  }
  const properties = providerProperties as Record<string, unknown>;
  const required = providerRequired as string[];
  for (const key of COGNITION_TURN_REQUIRED) {
    if (!Object.prototype.hasOwnProperty.call(properties, key) || !required.includes(key)) {
      throw new Error(`Alliance action provider schema must require cognition field ${key}.`);
    }
  }
  return {
    type: "object",
    properties: {
      thinking: { type: "string" },
      action: { type: "string", enum: [...input.actions] },
      name: { type: ["string", "null"] },
      memberIds: {
        type: "array",
        items: { type: "string", enum: [...input.playerIds] },
      },
      purpose: { type: ["string", "null"] },
      timebox: { type: ["string", "null"] },
      ...(input.opportunity.kind === "proposer" && {
        allianceId: {
          type: ["string", "null"],
          enum: [null, ...input.allianceIds],
        },
      }),
      posture: properties.posture,
      tacticalNote: properties.tacticalNote,
      beliefUpdates: properties.beliefUpdates,
    },
    required: [
      "thinking",
      "action",
      "name",
      "memberIds",
      "purpose",
      "timebox",
      ...(input.opportunity.kind === "proposer" ? ["allianceId"] : []),
      ...COGNITION_TURN_REQUIRED,
    ],
    additionalProperties: false,
  };
}
