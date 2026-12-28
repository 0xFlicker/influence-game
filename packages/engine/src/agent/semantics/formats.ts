import { canonicalFormatIdForSurface, formatSurfaceId, type FormatSurfaceId } from "../../format-vocabulary";
import { type LaunchFormatId, pickFormatFromMenu } from "../../formats";
import type { StructuredDomainDecodeResult } from "../../structured-output";
import { mappedAgentToolSemanticDecoder } from "./decoder";
import { findByName, requireExactPlayerName } from "./fields";
import {
  type AgentToolPlayerRef,
  type AgentToolStrategyFields,
  type PlayerIdDecision,
  type PlayerNameDecision,
  schemaWithPlayerIdField,
} from "./players";

export function formatPickDecoder(offeredFormats: [LaunchFormatId, LaunchFormatId]) {
  type FormatPickProviderValue = AgentToolStrategyFields & {
    formatId: FormatSurfaceId;
  };
  type FormatPickDomainValue = Omit<FormatPickProviderValue, "formatId"> & {
    formatId: LaunchFormatId;
  };
  const decodeProvider = (value: FormatPickProviderValue): StructuredDomainDecodeResult<FormatPickDomainValue> => {
    const canonical = canonicalFormatIdForSurface(value.formatId);
    if (!canonical || !pickFormatFromMenu(offeredFormats, canonical)) {
      return { status: "invalid", message: "formatId must be one currently offered format." };
    }
    return { status: "valid", value: { ...value, formatId: canonical } };
  };

  return mappedAgentToolSemanticDecoder("format-pick", decodeProvider, {
    schema(providerSchema) {
      const domainSchema = structuredClone(providerSchema);
      const properties = domainSchema.properties as Record<string, Record<string, unknown>>;
      properties.formatId = { ...properties.formatId, enum: [...offeredFormats] };
      return domainSchema;
    },
    project(domain) {
      if (!pickFormatFromMenu(offeredFormats, domain.formatId)) {
        return { status: "invalid", message: "formatId must be one currently offered canonical format." };
      }
      return {
        status: "valid",
        value: { ...domain, formatId: formatSurfaceId(domain.formatId) },
      };
    },
  });
}

export function saveOrExitDecoder(legalTargets: readonly AgentToolPlayerRef[]) {
  type SaveOrExitProviderValue = PlayerNameDecision<"target", { polarity: "save" | "exit" }>;
  type SaveOrExitDomainValue = PlayerIdDecision<"target", { polarity: "save" | "eliminate" }>;
  const decodeProvider = (value: SaveOrExitProviderValue): StructuredDomainDecodeResult<SaveOrExitDomainValue> => {
    const issue = requireExactPlayerName(value.target, legalTargets, "target");
    if (issue) return { status: "invalid", message: issue };
    const player = findByName(legalTargets, value.target)!;
    return {
      status: "valid",
      value: {
        ...value,
        polarity: value.polarity === "exit" ? "eliminate" : "save",
        target: player.id,
      },
    };
  };

  return mappedAgentToolSemanticDecoder("format-save-or-eliminate-ballot", decodeProvider, {
    schema(providerSchema) {
      const domainSchema = schemaWithPlayerIdField(providerSchema, "target", legalTargets);
      const properties = domainSchema.properties as Record<string, Record<string, unknown>>;
      properties.polarity = { ...properties.polarity, enum: ["save", "eliminate"] };
      return domainSchema;
    },
    project(domain) {
      const player = legalTargets.find((candidate) => candidate.id === domain.target);
      if (!player) return { status: "invalid", message: "target references an ineligible player ID." };

      const providerPolarity: "save" | "exit" = domain.polarity === "eliminate" ? "exit" : "save";
      return {
        status: "valid",
        value: {
          ...domain,
          polarity: providerPolarity,
          target: player.name,
        },
      };
    },
  });
}
