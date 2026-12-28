import type { StructuredDomainDecodeResult } from "../../structured-output";
import type { UUID } from "../../types";
import { mappedAgentToolSemanticDecoder } from "./decoder";
import {
  findByName,
  firstSemanticIssue,
  normalizeName,
  normalizeStringArray,
  requireExactPlayerName,
  requireExactUniquePlayerNames,
  requireNonEmptyString,
} from "./fields";
import type { AgentToolPlayerRef } from "./players";

export function mingleIntentDecoder(eligibleIntentPlayers: readonly AgentToolPlayerRef[]) {
  type MingleIntentProviderValue = {
    thinking?: string;
    seekPlayers?: unknown;
    avoidPlayers?: unknown;
    preferredRoomSize?: unknown;
    purpose?: unknown;
    provisionalTarget?: unknown;
    noTargetReason?: unknown;
    openingAsk?: unknown;
    strategicLens?: unknown;
    strategicLensRationale?: unknown;
    posture?: unknown;
    tacticalNote?: unknown;
    beliefUpdates?: unknown;
    reasoningContext?: string;
  };
  type MingleIntentDomainValue = Omit<
    MingleIntentProviderValue,
    "seekPlayers" | "avoidPlayers" | "provisionalTarget"
  > & {
    seekPlayers: UUID[];
    avoidPlayers: UUID[];
    provisionalTarget: UUID | null;
  };
  const decodeMingleIntent = (
    value: MingleIntentProviderValue,
  ): StructuredDomainDecodeResult<MingleIntentDomainValue> => {
    const seekPlayers = normalizeStringArray(value.seekPlayers);
    const avoidPlayers = normalizeStringArray(value.avoidPlayers);
    const seekIssue = requireExactUniquePlayerNames(
      value.seekPlayers,
      eligibleIntentPlayers,
      seekPlayers.length,
      "seekPlayers",
    );
    if (seekIssue) return { status: "invalid", message: seekIssue };
    const avoidIssue = requireExactUniquePlayerNames(
      value.avoidPlayers,
      eligibleIntentPlayers,
      avoidPlayers.length,
      "avoidPlayers",
    );
    if (avoidIssue) return { status: "invalid", message: avoidIssue };
    const seekSet = new Set(seekPlayers.map(normalizeName));
    if (avoidPlayers.some((name) => seekSet.has(normalizeName(name)))) {
      return { status: "invalid", message: "seekPlayers and avoidPlayers must be disjoint." };
    }
    const target = value.provisionalTarget;
    if (target === null) {
      const reasonIssue = requireNonEmptyString(value.noTargetReason, "noTargetReason");
      if (reasonIssue) return { status: "invalid", message: reasonIssue };
    } else if (typeof target === "string") {
      const targetIssue = requireExactPlayerName(target, eligibleIntentPlayers, "provisionalTarget");
      if (targetIssue) return { status: "invalid", message: targetIssue };
      if (value.noTargetReason !== null) {
        return { status: "invalid", message: "A provisionalTarget requires noTargetReason=null." };
      }
    } else {
      return { status: "invalid", message: "provisionalTarget must be null or one remaining contestant name." };
    }
    const issue = firstSemanticIssue(
      requireNonEmptyString(value.purpose, "purpose"),
      requireNonEmptyString(value.openingAsk, "openingAsk"),
      requireNonEmptyString(value.strategicLensRationale, "strategicLensRationale"),
    );
    if (issue) return { status: "invalid", message: issue };
    return {
      status: "valid",
      value: {
        ...value,
        seekPlayers: seekPlayers.map((name) => findByName(eligibleIntentPlayers, name)!.id),
        avoidPlayers: avoidPlayers.map((name) => findByName(eligibleIntentPlayers, name)!.id),
        provisionalTarget: target === null ? null : findByName(eligibleIntentPlayers, target)!.id,
      },
    };
  };

  return mappedAgentToolSemanticDecoder("mingle-intent", decodeMingleIntent, {
    schema(providerSchema) {
      const domainSchema = structuredClone(providerSchema) as Record<string, unknown>;
      const properties = domainSchema.properties as Record<string, Record<string, unknown>>;
      for (const field of ["seekPlayers", "avoidPlayers"] as const) {
        properties[field] = {
          ...properties[field],
          items: { type: "string", enum: eligibleIntentPlayers.map((player) => player.id) },
        };
      }
      properties.provisionalTarget = {
        ...properties.provisionalTarget,
        enum: [null, ...eligibleIntentPlayers.map((player) => player.id)],
      };
      return domainSchema;
    },
    project(domain) {
      return {
        status: "valid",
        value: {
          ...domain,
          seekPlayers: domain.seekPlayers.map(
            (id) => eligibleIntentPlayers.find((player) => player.id === id)!.name,
          ),
          avoidPlayers: domain.avoidPlayers.map(
            (id) => eligibleIntentPlayers.find((player) => player.id === id)!.name,
          ),
          provisionalTarget:
            domain.provisionalTarget === null
              ? null
              : eligibleIntentPlayers.find((player) => player.id === domain.provisionalTarget)!.name,
        },
      };
    },
  });
}
