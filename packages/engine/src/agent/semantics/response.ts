import type { AgentResponse } from "../../game-runner.types";
import { optionalPerformanceCue } from "../../performance-cue";
import { validateRawCognitionFields } from "../../player-belief-ledger";
import { createExactStructuredOutputArtifact } from "../../structured-output";
import { hasCognitionBoundaryForCall, withStrategyCandidateSchema } from "../schemas/strategy";
import type { TurnRequestOptions } from "../turn";
import { canonicalJson } from "./decoder";
import { normalizeStrategicDecisionMetadata } from "./fields";

const responseSchema = {
  type: "object",
  properties: {
    thinking: {
      type: "string",
      description: "Your internal reasoning (hidden from other players, visible to viewers)",
    },
    message: { type: "string", description: "Your actual message" },
  },
  required: ["thinking", "message"],
  additionalProperties: false,
};

export function messageArtifact(options: TurnRequestOptions) {
  return createExactStructuredOutputArtifact<Record<string, unknown>, AgentResponse>({
    action: `agent-response.${options.action}.${options.visual ? "visual." : ""}v1`,
    name: "agent_response",
    schema: withStrategyCandidateSchema(responseSchema, options),
    optionalPerformanceCue: Boolean(options.visual),
    audioDelivery: { fields: ["message", "thinking"], nighttime: false },
    decodeProviderPayload: (value) => decodeExactAgentResponsePayload(value, options),
    decodeAcceptedValue: (value) => decodeAcceptedAgentResponse(value, options),
  });
}

function decodeExactAgentResponsePayload(
  value: unknown,
  options: TurnRequestOptions,
): { status: "valid"; value: AgentResponse } | { status: "invalid"; message: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { status: "invalid", message: "AgentResponse must be an object." };
  }

  const record = value as Record<string, unknown>;
  if (typeof record.thinking !== "string") {
    return { status: "invalid", message: "AgentResponse thinking must be a string." };
  }

  if (typeof record.message !== "string" || !record.message.trim()) {
    return { status: "invalid", message: "AgentResponse message must be non-empty." };
  }

  const hasCognition = hasCognitionBoundaryForCall(options);
  if (hasCognition) {
    const cognitionCheck = validateRawCognitionFields(record);
    if (cognitionCheck.status === "invalid") {
      return { status: "invalid", message: cognitionCheck.message };
    }
  }

  return {
    status: "valid",
    value: {
      thinking: record.thinking,
      message: record.message.trim(),
      ...(options.visual && { cue: optionalPerformanceCue(record.cue) }),
      ...(hasCognition && normalizeStrategicDecisionMetadata(record)),
    },
  };
}

function decodeAcceptedAgentResponse(
  value: unknown,
  options: TurnRequestOptions,
): { status: "valid"; value: AgentResponse } | { status: "invalid"; message: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { status: "invalid", message: "Accepted AgentResponse must be an object." };
  }

  const record = value as Record<string, unknown>;
  const hasCognition = hasCognitionBoundaryForCall(options);
  const allowed = new Set([
    "thinking",
    "message",
    ...(options.visual ? ["cue"] : []),
    ...(hasCognition ? ["posture", "tacticalNote", "beliefUpdates"] : []),
  ]);
  const unsupported = Object.keys(record).find((key) => !allowed.has(key));
  if (unsupported) {
    return { status: "invalid", message: `Accepted AgentResponse contains unsupported field ${unsupported}.` };
  }

  const replayed = decodeExactAgentResponsePayload(record, options);
  if (replayed.status === "invalid") return replayed;
  return canonicalJson(replayed.value) === canonicalJson(value)
    ? replayed
    : { status: "invalid", message: "Accepted AgentResponse is not the canonical domain value." };
}
