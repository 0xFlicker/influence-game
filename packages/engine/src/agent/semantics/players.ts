import type { StructuredDomainDecodeResult } from "../../structured-output";
import type { UUID } from "../../types";
import { type AgentToolSemanticDecoder, mappedAgentToolSemanticDecoder } from "./decoder";
import { findByName, requireExactPlayerName } from "./fields";

export type AgentToolPlayerRef = { id: UUID; name: string };

export interface AgentToolStrategyFields {
  message?: string;
  thinking?: string;
  posture?: unknown;
  tacticalNote?: unknown;
  beliefUpdates?: unknown;
  reasoningContext?: string;
}

export type PlayerNameDecision<TField extends string, TExtra extends object = object> = AgentToolStrategyFields &
  TExtra &
  Record<TField, string>;
export type PlayerIdDecision<TField extends string, TExtra extends object = object> = AgentToolStrategyFields &
  TExtra &
  Record<TField, UUID>;
export type PlayerNamesDecision<TField extends string, TExtra extends object = object> = AgentToolStrategyFields &
  TExtra &
  Record<TField, string[]>;
export type PlayerIdsDecision<TField extends string, TExtra extends object = object> = AgentToolStrategyFields &
  TExtra &
  Record<TField, UUID[]>;

export function schemaWithPlayerIdField(
  schema: Readonly<Record<string, unknown>>,
  field: string,
  players: readonly AgentToolPlayerRef[],
): Record<string, unknown> {
  const cloned = structuredClone(schema);
  const properties = cloned.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
    throw new Error(`Agent tool domain schema has no properties for ${field}.`);
  }
  const property = (properties as Record<string, unknown>)[field];
  if (!property || typeof property !== "object" || Array.isArray(property)) {
    throw new Error(`Agent tool domain schema has no ${field} property.`);
  }
  (properties as Record<string, unknown>)[field] = {
    ...(property as Record<string, unknown>),
    type: "string",
    enum: players.map((player) => player.id),
  };
  return cloned;
}

export function renameStructuredSchemaProperty(schema: Record<string, unknown>, from: string, to: string): void {
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
    throw new Error(`Agent tool domain schema has no properties for ${from}.`);
  }
  const propertyMap = properties as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(propertyMap, from)) {
    throw new Error(`Agent tool domain schema has no ${from} property.`);
  }
  propertyMap[to] = propertyMap[from];
  delete propertyMap[from];

  if (!Array.isArray(schema.required)) {
    throw new Error(`Agent tool domain schema has no required fields for ${from}.`);
  }
  schema.required = schema.required.map((field) => (field === from ? to : field));
}

export function playerIdFieldDecoder<TProviderValue extends object, TField extends keyof TProviderValue & string>(
  action: string,
  field: TField,
  players: readonly AgentToolPlayerRef[],
  validate: (value: TProviderValue) => string | null,
): AgentToolSemanticDecoder<TProviderValue, Omit<TProviderValue, TField> & Record<TField, UUID>> {
  type TDomainValue = Omit<TProviderValue, TField> & Record<TField, UUID>;
  const decodeProvider = (value: TProviderValue): StructuredDomainDecodeResult<TDomainValue> => {
    const message = validate(value);
    if (message) return { status: "invalid", message };
    const player = findByName(players, value[field]);
    if (!player) return { status: "invalid", message: `${field} must resolve to one eligible player.` };
    return {
      status: "valid",
      value: { ...value, [field]: player.id } as TDomainValue,
    };
  };
  return mappedAgentToolSemanticDecoder(action, decodeProvider, {
    schema(providerSchema) {
      return schemaWithPlayerIdField(providerSchema, field, players);
    },
    project(domain) {
      const player = players.find((candidate) => candidate.id === domain[field]);
      if (!player) return { status: "invalid", message: `${field} references an ineligible player ID.` };
      return {
        status: "valid",
        value: { ...domain, [field]: player.name } as TProviderValue,
      };
    },
  });
}

/** The provider names a target. Canonical format ballots store targetId, while classic votes store eliminate. */
export function targetDecoder<Field extends "targetId" | "eliminate">(
  action: string,
  players: readonly AgentToolPlayerRef[],
  field: Field,
): AgentToolSemanticDecoder<PlayerNameDecision<"target">, PlayerIdDecision<Field>> {
  const decodeProvider = (
    value: PlayerNameDecision<"target">,
  ): StructuredDomainDecodeResult<PlayerIdDecision<Field>> => {
    const issue = requireExactPlayerName(value.target, players, "target");
    if (issue) return { status: "invalid", message: issue };
    const player = findByName(players, value.target)!;
    const { target: _target, ...rest } = value;
    return { status: "valid", value: { ...rest, [field]: player.id } as PlayerIdDecision<Field> };
  };
  return mappedAgentToolSemanticDecoder(action, decodeProvider, {
    schema(providerSchema) {
      const domainSchema = schemaWithPlayerIdField(providerSchema, "target", players);
      renameStructuredSchemaProperty(domainSchema, "target", field);
      return domainSchema;
    },
    project(domain) {
      const player = players.find((candidate) => candidate.id === domain[field]);
      if (!player) return { status: "invalid", message: `${field} references an ineligible player ID.` };

      const { [field]: _id, ...rest } = domain;
      return { status: "valid", value: { ...rest, target: player.name } };
    },
  });
}

export function playerIdsFieldDecoder<TProviderValue extends object, TField extends keyof TProviderValue & string>(
  action: string,
  field: TField,
  players: readonly AgentToolPlayerRef[],
  requiredCount: number,
  validate: (value: TProviderValue) => string | null,
): AgentToolSemanticDecoder<TProviderValue, Omit<TProviderValue, TField> & Record<TField, UUID[]>> {
  type TDomainValue = Omit<TProviderValue, TField> & Record<TField, UUID[]>;
  const decodeProvider = (value: TProviderValue): StructuredDomainDecodeResult<TDomainValue> => {
    const message = validate(value);
    if (message) return { status: "invalid", message };
    const names = value[field];
    if (!Array.isArray(names)) return { status: "invalid", message: `${field} must be an array.` };
    const ids = names.map((name) => findByName(players, name)?.id);
    if (ids.some((id) => id === undefined)) {
      return { status: "invalid", message: `${field} must resolve to eligible player IDs.` };
    }
    return {
      status: "valid",
      value: { ...value, [field]: ids as UUID[] } as TDomainValue,
    };
  };
  return mappedAgentToolSemanticDecoder(action, decodeProvider, {
    schema(providerSchema) {
      const domainSchema = structuredClone(providerSchema);
      const properties = domainSchema.properties as Record<string, Record<string, unknown>>;
      properties[field] = {
        ...properties[field],
        minItems: requiredCount,
        maxItems: requiredCount,
        uniqueItems: true,
        items: { type: "string", enum: players.map((player) => player.id) },
      };
      return domainSchema;
    },
    project(domain) {
      const ids = domain[field];
      const names = ids.map((id) => players.find((player) => player.id === id)?.name);
      if (names.some((name) => name === undefined)) {
        return { status: "invalid", message: `${field} references an ineligible player ID.` };
      }
      return {
        status: "valid",
        value: { ...domain, [field]: names as string[] } as TProviderValue,
      };
    },
  });
}
