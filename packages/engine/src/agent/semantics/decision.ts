import {
  decisionSpeechPolicy,
  type InfluenceDecisionContractVersion,
  validateDecisionSpeech,
  withDecisionSpeech,
} from "../../influence-decision-speech";
import type { DecisionSchema } from "../../model-invocation";
import { optionalPerformanceCue } from "../../performance-cue";
import { validateRawCognitionFields } from "../../player-belief-ledger";
import {
  createExactStructuredOutputArtifact,
  type ExactStructuredOutputArtifact,
  measureLengthFeedback,
  type StructuredDomainDecodeResult,
} from "../../structured-output";
import { hasCognitionBoundaryForCall, withStrategyCandidateSchema } from "../schemas/strategy";
import type { TurnRequestOptions } from "../turn";
import type { AgentToolSemanticDecoder } from "./decoder";

/** Live attempts decode provider vocabulary. Recovery validates the canonical domain value without dispatch. */
export function decisionArtifact<TProviderValue, TDomainValue>(
  tool: DecisionSchema,
  semanticDecoder: AgentToolSemanticDecoder<TProviderValue, TDomainValue>,
  options: TurnRequestOptions,
  decisionContractVersion: InfluenceDecisionContractVersion,
): ExactStructuredOutputArtifact<TDomainValue> {
  const { action } = options;
  const spoken = withDecisionSpeech(tool, action, decisionContractVersion);
  const requestTool = { ...spoken, schema: withStrategyCandidateSchema(spoken.schema, options) };
  if (semanticDecoder.action !== action) {
    throw new Error(
      `Agent tool semantic decoder ${semanticDecoder.action} does not match invocation action ${action}.`,
    );
  }
  const validateStrategyBoundary = (
    value: unknown,
    requireSpeech = true,
  ): StructuredDomainDecodeResult<unknown> => {
    const speechIssue = requireSpeech ? validateDecisionSpeech(action, value, decisionContractVersion) : null;
    if (speechIssue) {
      const policy = decisionSpeechPolicy(action, decisionContractVersion);
      const message = value && typeof value === "object" && "message" in value ? value.message : undefined;
      const feedback =
        policy && typeof message === "string"
          ? measureLengthFeedback(message, "message", policy.maxBytes, "utf8_bytes")
          : undefined;
      return { status: "invalid", message: speechIssue, ...(feedback && { feedback }) };
    }
    if (hasCognitionBoundaryForCall(options)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return { status: "invalid", message: "Agent tool strategy value must be an object." };
      }
      const cognitionCheck = validateRawCognitionFields(value as Record<string, unknown>);
      if (cognitionCheck.status === "invalid") {
        return { status: "invalid", message: cognitionCheck.message };
      }
    }
    return { status: "valid", value };
  };
  const historicalDomainSchema = withStrategyCandidateSchema(tool.schema, options);
  const domainSchema = structuredClone(requestTool.schema);
  if (options.visual) {
    for (const schema of [domainSchema, historicalDomainSchema]) {
      const properties = schema.properties as Record<string, unknown>;
      delete properties.cue;
      schema.required = (schema.required as string[]).filter((key) => key !== "cue");
    }
  }
  const decodeWithCue = <T>(
    value: unknown,
    decode: (value: unknown) => StructuredDomainDecodeResult<T>,
  ): StructuredDomainDecodeResult<T> => {
    if (!options.visual) return decode(value);
    if (!value || typeof value !== "object" || Array.isArray(value))
      return { status: "invalid", message: "Visual turn must be an object" };
    const { cue: rawCue, ...domain } = value as Record<string, unknown>;
    const cue = optionalPerformanceCue(rawCue);
    const decoded = decode(domain);
    if (decoded.status === "invalid") return decoded;
    return { status: "valid", value: Object.assign({}, decoded.value, { cue }) };
  };
  return createExactStructuredOutputArtifact<TProviderValue, TDomainValue>({
    action: `agent-tool.${action}.${options.visual ? "visual." : ""}v${decisionSpeechPolicy(action) ? Math.max(2, decisionContractVersion) : 1}`,
    name: requestTool.name,
    schema: {
      ...(requestTool.description && { description: requestTool.description }),
      ...requestTool.schema,
    },
    acceptedValueUsesProviderSchema: false,
    optionalPerformanceCue: Boolean(options.visual),
    audioDelivery: {
      fields: ["message", "thinking", "question", "accusation", "whispers.*.text"],
      nighttime: false,
    },
    decodeProviderPayload: (value) => {
      const strategy = validateStrategyBoundary(value);
      if (strategy.status === "invalid") return strategy;
      return decodeWithCue(value, (payload) => semanticDecoder.decodeProvider(payload as TProviderValue));
    },
    decodeAcceptedValue: (value) => {
      // Unversioned games contain both pre-speech and speech-era accepted values.
      // Only recovery may select the exact pre-speech schema; live output never does.
      const historical =
        decisionContractVersion === 1 &&
        decisionSpeechPolicy(action) &&
        value !== null &&
        typeof value === "object" &&
        !Object.hasOwn(value, "message");
      const strategy = validateStrategyBoundary(value, !historical);
      if (strategy.status === "invalid") return strategy;
      return decodeWithCue(value, (payload) =>
        semanticDecoder.decodeAccepted(payload, historical ? historicalDomainSchema : domainSchema),
      );
    },
  });
}
