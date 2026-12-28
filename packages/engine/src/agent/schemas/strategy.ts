import { PERFORMANCE_CUE_SCHEMA } from "../../performance-cue";
import { COGNITION_TURN_REQUIRED, COGNITION_TURN_TOOL_PROPERTIES } from "../../player-belief-ledger";
import type { TurnRequestOptions } from "../turn";

type SchemaOptions = Pick<TurnRequestOptions, "visual" | "policy" | "privateTrace">;

export function hasCognitionBoundaryForCall(options: SchemaOptions) {
  return options.privateTrace.actor.role === "player" && options.policy.cognition;
}

/** The schema and both semantic decoding paths use the same cognition boundary. */
export function cognitionSchemaFragment(options: SchemaOptions) {
  if (!hasCognitionBoundaryForCall(options)) return null;
  return { properties: COGNITION_TURN_TOOL_PROPERTIES, required: COGNITION_TURN_REQUIRED };
}

export function withStrategyCandidateSchema(
  schema: Record<string, unknown>,
  options: SchemaOptions,
): Record<string, unknown> {
  const fragment = cognitionSchemaFragment(options);
  const strippedKeys = new Set([
    "posture",
    "tacticalNote",
    "beliefUpdates",
    "strategy",
    "strategyDelta",
    "decisionLog",
  ]);
  if (
    !schema.properties ||
    typeof schema.properties !== "object" ||
    Array.isArray(schema.properties) ||
    !Array.isArray(schema.required)
  ) {
    throw new Error("An agent decision schema must declare its properties and required fields.");
  }
  const properties = Object.fromEntries(
    Object.entries(schema.properties).filter(([key]) => !strippedKeys.has(key)),
  );
  const required = schema.required.filter((key) => !strippedKeys.has(key));
  return {
    ...schema,
    properties: {
      ...properties,
      ...(fragment?.properties ?? {}),
      ...(options.visual && { cue: PERFORMANCE_CUE_SCHEMA }),
    },
    required: [...required, ...(fragment?.required ?? []), ...(options.visual ? ["cue"] : [])],
  };
}
