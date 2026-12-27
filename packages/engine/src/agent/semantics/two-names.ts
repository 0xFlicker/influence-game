import type { StructuredDomainDecodeResult } from "../../structured-output";
import type { UUID } from "../../types";
import { mappedAgentToolSemanticDecoder } from "./decoder";
import { findByName, requireExactPlayerName } from "./fields";
import {
  type AgentToolPlayerRef,
  type AgentToolStrategyFields,
  renameStructuredSchemaProperty,
  schemaWithPlayerIdField,
} from "./players";

type TwoNamesInitialProviderValue = AgentToolStrategyFields & {
  first: string;
  second: string;
};
type TwoNamesInitialDomainValue = AgentToolStrategyFields & {
  firstNomineeId: UUID;
  secondNomineeId: UUID;
};
type TwoNamesOverrideProviderValue = AgentToolStrategyFields & {
  useOverride: boolean;
  removed: string | null;
};
type TwoNamesOverrideDomainValue = AgentToolStrategyFields &
  ({ action: "decline"; removedNomineeId: null } | { action: "use"; removedNomineeId: UUID });

export function initialNamesDecoder(action: string, legalNominees: readonly AgentToolPlayerRef[]) {
  const decodeProvider = (
    value: TwoNamesInitialProviderValue,
  ): StructuredDomainDecodeResult<TwoNamesInitialDomainValue> => {
    const firstIssue = requireExactPlayerName(value.first, legalNominees, "first");
    if (firstIssue) return { status: "invalid", message: firstIssue };
    const secondIssue = requireExactPlayerName(value.second, legalNominees, "second");
    if (secondIssue) return { status: "invalid", message: secondIssue };
    const first = findByName(legalNominees, value.first)!;
    const second = findByName(legalNominees, value.second)!;
    if (first.id === second.id) {
      return { status: "invalid", message: "first and second must name distinct legal players." };
    }
    const { first: _first, second: _second, ...rest } = value;
    return {
      status: "valid",
      value: {
        ...rest,
        firstNomineeId: first.id,
        secondNomineeId: second.id,
      },
    };
  };

  return mappedAgentToolSemanticDecoder(action, decodeProvider, {
    schema(providerSchema) {
      const domainSchema = schemaWithPlayerIdField(providerSchema, "first", legalNominees);
      renameStructuredSchemaProperty(domainSchema, "first", "firstNomineeId");
      const secondSchema = schemaWithPlayerIdField(domainSchema, "second", legalNominees);
      renameStructuredSchemaProperty(secondSchema, "second", "secondNomineeId");
      return secondSchema;
    },
    project(domain) {
      const first = legalNominees.find((player) => player.id === domain.firstNomineeId);
      const second = legalNominees.find((player) => player.id === domain.secondNomineeId);
      if (!first || !second || first.id === second.id) {
        return { status: "invalid", message: "Accepted Two Names nominees must be distinct legal player IDs." };
      }

      const { firstNomineeId: _firstNomineeId, secondNomineeId: _secondNomineeId, ...rest } = domain;
      return { status: "valid", value: { ...rest, first: first.name, second: second.name } };
    },
  });
}

export function overrideDecoder(action: string, nominees: readonly AgentToolPlayerRef[]) {
  const decodeProvider = (
    value: TwoNamesOverrideProviderValue,
  ): StructuredDomainDecodeResult<TwoNamesOverrideDomainValue> => {
    if (!value.useOverride) {
      if (value.removed !== null) {
        return { status: "invalid", message: "removed must be null when Override is declined." };
      }
      const { useOverride: _useOverride, removed: _removed, ...rest } = value;
      return { status: "valid", value: { ...rest, action: "decline", removedNomineeId: null } };
    }
    const issue = requireExactPlayerName(value.removed, nominees, "removed");
    if (issue) return { status: "invalid", message: issue };
    const removed = findByName(nominees, value.removed)!;
    const { useOverride: _useOverride, removed: _removed, ...rest } = value;
    return { status: "valid", value: { ...rest, action: "use", removedNomineeId: removed.id } };
  };

  return mappedAgentToolSemanticDecoder(action, decodeProvider, {
    schema(providerSchema) {
      const domainSchema = structuredClone(providerSchema) as Record<string, unknown>;
      const properties = domainSchema.properties as Record<string, unknown>;
      delete properties.useOverride;
      delete properties.removed;
      properties.action = { type: "string", enum: ["decline", "use"] };
      properties.removedNomineeId = {
        type: ["string", "null"],
        enum: [nominees[0]!.id, nominees[1]!.id, null],
      };
      domainSchema.required = (domainSchema.required as string[])
        .filter((field) => field !== "useOverride" && field !== "removed")
        .concat("action", "removedNomineeId");
      return domainSchema;
    },
    project(domain) {
      const consistent =
        domain.action === "decline"
          ? domain.removedNomineeId === null
          : nominees.some((player) => player.id === domain.removedNomineeId);
      if (!consistent) {
        return { status: "invalid", message: "Accepted Override action and removed nominee are inconsistent." };
      }

      const { action: _action, removedNomineeId: _removedNomineeId, ...rest } = domain;
      const removed =
        domain.action === "use" ? nominees.find((player) => player.id === domain.removedNomineeId)!.name : null;
      return {
        status: "valid",
        value: { ...rest, useOverride: domain.action === "use", removed },
      };
    },
  });
}
