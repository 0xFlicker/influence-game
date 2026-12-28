import type { CandidateChoiceRequest } from "../../game-runner.types";
import type { StructuredDomainDecodeResult } from "../../structured-output";
import type { PowerAction, UUID } from "../../types";
import { mappedAgentToolSemanticDecoder } from "./decoder";
import { findByName, normalizeStringArray, requireExactUniquePlayerNames } from "./fields";
import {
  type AgentToolPlayerRef,
  type AgentToolStrategyFields,
  renameStructuredSchemaProperty,
  schemaWithPlayerIdField,
} from "./players";

export function powerDecoder(
  alivePlayers: readonly AgentToolPlayerRef[],
  candidates: readonly UUID[],
  shieldReplacementRequests: readonly CandidateChoiceRequest[],
) {
  const shieldReplacementByProtectedId = new Map<UUID, CandidateChoiceRequest>();
  for (const request of shieldReplacementRequests) {
    if (request.protectedCandidateId) {
      shieldReplacementByProtectedId.set(request.protectedCandidateId, request);
    }
  }
  type PowerProviderValue = AgentToolStrategyFields & {
    action: "exit" | "protect" | "pass";
    target: string;
    shieldPullUpCandidates?: unknown;
  };
  type PowerDomainValue = AgentToolStrategyFields & {
    action: PowerAction["action"];
    targetId: UUID;
    shieldPullUpCandidateIds: UUID[];
  };
  const decodePower = (value: PowerProviderValue): StructuredDomainDecodeResult<PowerDomainValue> => {
    const action =
      value.action === "exit"
        ? "eliminate"
        : value.action === "protect" || value.action === "pass"
          ? value.action
          : null;
    if (!action) return { status: "invalid", message: "action must be exit, protect, or pass." };
    const targetPlayer = findByName(alivePlayers, value.target);
    if (!targetPlayer) return { status: "invalid", message: "target must name one remaining contestant." };
    if ((action === "pass" || action === "eliminate") && !candidates.includes(targetPlayer.id)) {
      return { status: "invalid", message: `${action} target must be one current Council candidate.` };
    }
    const replacementRequest =
      action === "protect" ? shieldReplacementByProtectedId.get(targetPlayer.id) : undefined;
    const requestedNames = normalizeStringArray(value.shieldPullUpCandidates);
    if (!replacementRequest || replacementRequest.requiredCount === 0) {
      if (requestedNames.length !== 0) {
        return {
          status: "invalid",
          message: "shieldPullUpCandidates must be empty when no replacement choice is required.",
        };
      }
    } else {
      const eligiblePlayers = replacementRequest.eligibleCandidateIds
        .map((id) => alivePlayers.find((player) => player.id === id))
        .filter((player): player is { id: UUID; name: string } => player !== undefined);
      const issue = requireExactUniquePlayerNames(
        value.shieldPullUpCandidates,
        eligiblePlayers,
        replacementRequest.requiredCount,
        "shieldPullUpCandidates",
      );
      if (issue) return { status: "invalid", message: issue };
    }
    const { target: _target, shieldPullUpCandidates: _shieldPullUpCandidates, ...rest } = value;
    return {
      status: "valid",
      value: {
        ...rest,
        action,
        targetId: targetPlayer.id,
        shieldPullUpCandidateIds: requestedNames.map((name) => findByName(alivePlayers, name)!.id),
      },
    };
  };

  return mappedAgentToolSemanticDecoder("power", decodePower, {
    schema(providerSchema) {
      const domainSchema = schemaWithPlayerIdField(providerSchema, "target", alivePlayers);
      const properties = domainSchema.properties as Record<string, Record<string, unknown>>;
      properties.action = {
        ...properties.action,
        enum: ["eliminate", "protect", "pass"],
      };
      renameStructuredSchemaProperty(domainSchema, "target", "targetId");
      renameStructuredSchemaProperty(domainSchema, "shieldPullUpCandidates", "shieldPullUpCandidateIds");
      properties.shieldPullUpCandidateIds = {
        ...properties.shieldPullUpCandidateIds,
        items: { type: "string", enum: alivePlayers.map((player) => player.id) },
      };
      return domainSchema;
    },
    project(domain) {
      const targetPlayer = alivePlayers.find((player) => player.id === domain.targetId);
      if (!targetPlayer) return { status: "invalid", message: "targetId references an ineligible player." };

      const { targetId: _targetId, shieldPullUpCandidateIds: _ids, ...rest } = domain;
      const providerAction: PowerProviderValue["action"] = domain.action === "eliminate" ? "exit" : domain.action;
      return {
        status: "valid",
        value: {
          ...rest,
          action: providerAction,
          target: targetPlayer.name,
          shieldPullUpCandidates: domain.shieldPullUpCandidateIds.map(
            (id) => alivePlayers.find((player) => player.id === id)!.name,
          ),
        },
      };
    },
  });
}
