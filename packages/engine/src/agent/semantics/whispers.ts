import type { StructuredDomainDecodeResult } from "../../structured-output";
import type { UUID } from "../../types";
import { mappedAgentToolSemanticDecoder } from "./decoder";
import { findByName, requireExactUniquePlayerNames, requireNonEmptyString } from "./fields";
import type { AgentToolPlayerRef } from "./players";

export function whisperDecoder(otherPlayers: readonly AgentToolPlayerRef[]) {
  type WhisperProviderValue = { whispers: Array<{ to: string[]; text: string }> };
  type WhisperDomainValue = { whispers: Array<{ to: UUID[]; text: string }> };
  const validateWhispers = (value: WhisperProviderValue): string | null => {
    if (value.whispers.length < 1 || value.whispers.length > 3) {
      return "whispers must contain between one and three messages.";
    }
    for (const whisper of value.whispers) {
      if (whisper.to.length < 1 || whisper.to.length > 3) {
        return "whispers[].to must contain between one and three recipients.";
      }
      const recipientIssue = requireExactUniquePlayerNames(
        whisper.to,
        otherPlayers,
        whisper.to.length,
        "whispers[].to",
      );
      if (recipientIssue) return recipientIssue;
      const textIssue = requireNonEmptyString(whisper.text, "whispers[].text");
      if (textIssue) return textIssue;
    }
    return null;
  };
  const decodeWhispers = (value: WhisperProviderValue): StructuredDomainDecodeResult<WhisperDomainValue> => {
    const issue = validateWhispers(value);
    if (issue) return { status: "invalid", message: issue };
    return {
      status: "valid",
      value: {
        whispers: value.whispers.map((whisper) => ({
          to: whisper.to.map((name) => findByName(otherPlayers, name)!.id),
          text: whisper.text,
        })),
      },
    };
  };

  return mappedAgentToolSemanticDecoder("whispers", decodeWhispers, {
    schema(providerSchema) {
      const domainSchema = structuredClone(providerSchema) as Record<string, unknown>;
      const properties = domainSchema.properties as Record<string, Record<string, unknown>>;
      const whisperItems = properties.whispers!.items as Record<string, unknown>;
      const whisperProperties = whisperItems.properties as Record<string, Record<string, unknown>>;
      whisperProperties.to = {
        ...whisperProperties.to,
        items: { type: "string", enum: otherPlayers.map((player) => player.id) },
      };
      return domainSchema;
    },
    project(domain) {
      return {
        status: "valid",
        value: {
          whispers: domain.whispers.map((whisper) => ({
            to: whisper.to.map((id) => otherPlayers.find((player) => player.id === id)!.name),
            text: whisper.text,
          })),
        },
      };
    },
  });
}
