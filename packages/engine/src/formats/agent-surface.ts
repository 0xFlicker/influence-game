import type { DecisionSchema } from "../model-invocation";

import type {
  FormatDecisionFallbackReason,
  FormatDecisionProvenance,
  StrategicDecisionMetadata,
} from "../game-runner.types";
import { displayNameForFormat } from "../format-presentation-metadata";
import { formatSurfaceId } from "../format-vocabulary";
import {
  COGNITION_GUIDANCE,
  COGNITION_TURN_REQUIRED,
  COGNITION_TURN_TOOL_PROPERTIES,
} from "../player-belief-ledger";
import type { UUID } from "../types";
import {
  requireSealedElimRegistration,
  type SealedElimFormatId,
} from "./catalog";

export const STRATEGIC_THINKING_TOOL_PROPERTIES = {
  thinking: {
    type: "string",
    description: "Your concise private reasoning for this decision.",
  },
};

export const STRATEGY_DELTA_GUIDANCE = COGNITION_GUIDANCE;
export const STRATEGIC_DECISION_TOOL_PROPERTIES = COGNITION_TURN_TOOL_PROPERTIES;
export const STRATEGIC_DECISION_REQUIRED = COGNITION_TURN_REQUIRED;

export interface SealedElimTargetPlayer {
  id: UUID;
  name: string;
}

export interface SealedElimModelOutput {
  message?: string;
  thinking?: string;
  targetId: UUID;
  posture?: unknown;
  tacticalNote?: unknown;
  beliefUpdates?: unknown;
  decisionId?: UUID;
  reasoningContext?: string;
}

export type SealedElimTargetDecision = FormatDecisionProvenance &
  StrategicDecisionMetadata & {
    targetId: UUID;
    thinking?: string;
    reasoningContext?: string;
  };

export interface SealedElimToolCallRequest {
  prompt: string;
  tool: DecisionSchema;
  traceAction: string;
}

export type TwoNamesTargetAction = "replacement" | "ballot" | "tiebreak";

function exactTool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: readonly string[],
): DecisionSchema {
  return {
    name,
    description,
    schema: {
      type: "object",
      properties: {
        ...STRATEGIC_THINKING_TOOL_PROPERTIES,
        ...properties,
        ...STRATEGIC_DECISION_TOOL_PROPERTIES,
      },
      required: ["thinking", ...required, ...STRATEGIC_DECISION_REQUIRED],
      additionalProperties: false,
    },
  };
}

export function buildTwoNamesInitialNamesTool(
  legalNomineeNames: readonly string[],
): DecisionSchema {
  return exactTool(
    "two_names_initial_names",
    "Name two distinct legal contestants for the Two Names round.",
    {
      first: {
        type: "string",
        enum: [...legalNomineeNames],
        description: "The first nominee revealed to the room.",
      },
      second: {
        type: "string",
        enum: [...legalNomineeNames],
        description: "The second, distinct nominee revealed to the room.",
      },
    },
    ["first", "second"],
  );
}

export function buildTwoNamesOverrideTool(
  initialNomineeNames: readonly [string, string],
): DecisionSchema {
  return exactTool(
    "two_names_override",
    "Decline Override or remove exactly one current nominee.",
    {
      useOverride: {
        type: "boolean",
        description: "True to remove one nominee; false to leave both names unchanged.",
      },
      removed: {
        type: ["string", "null"],
        enum: [...initialNomineeNames, null],
        description: "The removed nominee when useOverride is true; otherwise null.",
      },
    },
    ["useOverride", "removed"],
  );
}

export function buildTwoNamesTargetTool(
  action: TwoNamesTargetAction,
  legalTargetNames: readonly string[],
): DecisionSchema {
  const config = {
    replacement: {
      name: "two_names_replacement",
      description: "Choose one legal replacement nominee.",
    },
    ballot: {
      name: "two_names_ballot",
      description: "Cast one sealed exit ballot for a final nominee.",
    },
    tiebreak: {
      name: "two_names_tiebreak",
      description: "Break the tied vote by eliminating one final nominee.",
    },
  } as const;
  return exactTool(
    config[action].name,
    config[action].description,
    {
      target: {
        type: "string",
        enum: [...legalTargetNames],
        description: "One player from the exact legal choice list.",
      },
    },
    ["target"],
  );
}

export interface RunSealedElimTargetDecisionInput {
  formatId: SealedElimFormatId;
  selfId: UUID;
  aliveIds: readonly UUID[];
  alivePlayers: readonly SealedElimTargetPlayer[];
  basePrompt: string;
  ruleSheet: string;
  callTool: (
    request: SealedElimToolCallRequest,
  ) => Promise<SealedElimModelOutput>;
}

function legalTargetsFor(
  input: RunSealedElimTargetDecisionInput,
): SealedElimTargetPlayer[] {
  return input.aliveIds
    .filter((id) => id !== input.selfId)
    .map((id) => input.alivePlayers.find((player) => player.id === id))
    .filter((player): player is SealedElimTargetPlayer => player !== undefined);
}

function acceptedActionMetadata(
  metadata: StrategicDecisionMetadata,
  directModelChoice: boolean,
): StrategicDecisionMetadata {
  if (!directModelChoice) {
    const { decisionId: _decisionId, ...candidate } = metadata;
    return {
      ...candidate,
      strategyGameplayAccepted: false,
    };
  }
  return metadata;
}

function strategicDecisionMetadata(output: SealedElimModelOutput): StrategicDecisionMetadata {
  const decisionId = typeof output.decisionId === "string"
    ? output.decisionId.trim()
    : "";
  return {
    ...(Object.prototype.hasOwnProperty.call(output, "posture")
      ? { posture: output.posture }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(output, "tacticalNote")
      ? { tacticalNote: output.tacticalNote }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(output, "beliefUpdates")
      ? { beliefUpdates: output.beliefUpdates }
      : {}),
    ...(decisionId ? { decisionId } : {}),
    ...(output.message ? { decisionMessage: output.message } : {}),
  };
}

function decisionProvenance(
  accepted: boolean,
  fallbackReason: FormatDecisionFallbackReason,
): FormatDecisionProvenance {
  return accepted
    ? { decisionSource: "llm", fallbackReason: null }
    : { decisionSource: "fallback", fallbackReason };
}

export function buildSealedElimBallotTool(
  formatId: SealedElimFormatId,
  legalTargetNames: readonly string[],
): DecisionSchema {
  const surface = requireSealedElimRegistration(formatId).decision;
  return {
    name: surface.toolName,
    description: surface.toolDescription,
    schema: {
      type: "object",
      properties: {
        ...STRATEGIC_THINKING_TOOL_PROPERTIES,
        target: {
          type: "string",
          enum: [...legalTargetNames],
          description: "One remaining non-self contestant from the legal target list.",
        },
        ...STRATEGIC_DECISION_TOOL_PROPERTIES,
      },
      required: ["thinking", "target", ...STRATEGIC_DECISION_REQUIRED],
      additionalProperties: false,
    },
  };
}

/** Shared validate -> exact JSON response -> accepted typed decision path. */
export async function runSealedElimTargetDecision(
  input: RunSealedElimTargetDecisionInput,
): Promise<SealedElimTargetDecision> {
  const surface = requireSealedElimRegistration(input.formatId).decision;
  const publicName = displayNameForFormat(input.formatId);
  const legalTargets = legalTargetsFor(input);
  const fallbackTarget = legalTargets[0];
  if (!fallbackTarget) {
    throw new Error(
      `${publicName} requires at least one remaining non-self target`,
    );
  }

  const prompt = `${input.basePrompt}
## ${publicName} Ballot
Fixed rule sheet: ${input.ruleSheet}

Your ballot is sealed until the House reveal. Cast one sealed vote for exactly one remaining non-self contestant.
Legal targets: ${legalTargets.map((player) => player.name).join(", ")}

${surface.strategyGuidance}
If vote splits, parity, or tie consequences are uncertain, call \`simulate_tally\` with \`format: "${formatSurfaceId(input.formatId)}"\` and hypothetical ballots before locking your choice.

Return the ${surface.toolName} JSON response.`;

  const output = await input.callTool({
    prompt,
    tool: buildSealedElimBallotTool(
      input.formatId,
      legalTargets.map((player) => player.name),
    ),
    traceAction: surface.traceAction,
  });
  const metadata = strategicDecisionMetadata(output);
  return {
    targetId: output.targetId,
    thinking: output.thinking,
    reasoningContext: output.reasoningContext,
    ...acceptedActionMetadata(metadata, true),
    ...decisionProvenance(true, surface.invalidTargetReason),
  };
}
