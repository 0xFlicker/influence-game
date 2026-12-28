import type { AllianceActionKind, AllianceActionOpportunity } from "../../game-runner.types";
import { type StructuredDomainDecodeResult, validateExactStructuredValue } from "../../structured-output";
import type { UUID } from "../../types";
import {
  allianceActionAcceptedDomainSchema,
  type AllianceActionHandle,
  isAllianceTermsAction,
} from "../schemas/alliances";
import { mappedAgentToolSemanticDecoder } from "./decoder";
import {
  findByName,
  firstSemanticIssue,
  normalizeName,
  normalizeNullableString,
  normalizeStringArray,
  requireExactUniquePlayerNames,
  requireNonEmptyString,
  requireNullableNonEmptyString,
} from "./fields";
import type { AgentToolPlayerRef, AgentToolStrategyFields } from "./players";

interface AllianceWindow {
  alivePlayers: readonly AgentToolPlayerRef[];
  selfName: string;
  opportunity: AllianceActionOpportunity;
  allianceHandles: readonly AllianceActionHandle[];
  allowedActions: readonly AllianceActionKind[];
}

// The provider schema selects the exact nested variant allowed in this window.
type ProviderChoice = AgentToolStrategyFields & {
  decision: {
    action: AllianceActionKind;
    name?: string | null;
    memberNames?: string[];
    purpose?: string | null;
    timebox?: string | null;
    allianceHandle?: string;
  };
};

// The journal stores flat terms, canonical member IDs and, only for proposers, the active alliance ID.
type AcceptedChoice = AgentToolStrategyFields & {
  action: AllianceActionKind;
  name: string | null;
  memberIds: UUID[];
  purpose: string | null;
  timebox: string | null;
  allianceId?: UUID | null;
};

export function allianceActionDecoder(window: AllianceWindow) {
  const { alivePlayers, selfName, opportunity, allianceHandles, allowedActions } = window;

  function decodeProvider({
    thinking,
    decision,
    ...cognition
  }: ProviderChoice): StructuredDomainDecodeResult<AcceptedChoice> {
    if (!decision || !allowedActions.includes(decision.action)) {
      return { status: "invalid", message: "decision.action must be legal for this alliance opportunity." };
    }
    const { action } = decision;
    const terms = isAllianceTermsAction(action) ? decision : null;
    const memberNames = normalizeStringArray(terms?.memberNames);
    if (terms) {
      const issue = firstSemanticIssue(
        requireNonEmptyString(terms.name, "name"),
        requireNonEmptyString(terms.purpose, "purpose"),
        requireNullableNonEmptyString(terms.timebox, "timebox"),
        memberNames.length >= 2 ? null : "memberNames must contain at least two remaining contestants.",
        requireExactUniquePlayerNames(terms.memberNames, alivePlayers, memberNames.length, "memberNames"),
        memberNames.some((name) => normalizeName(name) === normalizeName(selfName))
          ? null
          : "memberNames must include the current player.",
      );
      if (issue) return { status: "invalid", message: issue };
    }
    const handle =
      action === "amend"
        ? allianceHandles.find((entry) => entry.handle === normalizeNullableString(decision.allianceHandle))
        : undefined;
    if (action === "amend" && !handle) {
      return { status: "invalid", message: "amend requires one legal request-local allianceHandle." };
    }
    return {
      status: "valid",
      value: {
        thinking,
        action,
        name: terms?.name ?? null,
        purpose: terms?.purpose ?? null,
        timebox: terms?.timebox ?? null,
        ...cognition,
        memberIds: memberNames.map((name) => findByName(alivePlayers, name)!.id),
        ...(opportunity.kind === "proposer" && { allianceId: handle?.allianceId ?? null }),
      },
    };
  }

  return mappedAgentToolSemanticDecoder("alliance-action", decodeProvider, {
    schema(providerSchema) {
      return allianceActionAcceptedDomainSchema(
        {
          opportunity,
          actions: allowedActions,
          playerIds: alivePlayers.map((player) => player.id),
          allianceIds: allianceHandles.map((entry) => entry.allianceId),
        },
        providerSchema,
      );
    },
    project(domain, providerSchema) {
      const { thinking, action, name, purpose, timebox, memberIds, allianceId, ...cognition } = domain;
      const handle =
        action === "amend" ? allianceHandles.find((entry) => entry.allianceId === allianceId) : undefined;
      if (action === "amend" && !handle) {
        return {
          status: "invalid",
          message: "Accepted alliance amendment must reference one legal active alliance.",
        };
      }
      const decision = isAllianceTermsAction(action)
        ? {
            action,
            name,
            memberNames: memberIds.map((id) => alivePlayers.find((player) => player.id === id)!.name),
            purpose,
            timebox,
            ...(handle && { allianceHandle: handle.handle }),
          }
        : { action };
      const value = { thinking, decision, ...cognition };
      const exact = validateExactStructuredValue(
        providerSchema,
        value,
        "Accepted agent tool alliance-action provider projection",
      );
      return exact.status === "invalid" ? exact : { status: "valid", value };
    },
  });
}
