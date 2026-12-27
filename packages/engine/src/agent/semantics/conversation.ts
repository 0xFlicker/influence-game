import type { ConversationPrompt } from "../../open-conversation";
import { measureLengthFeedback, type StructuredDomainDecodeResult } from "../../structured-output";
import { mappedAgentToolSemanticDecoder } from "./decoder";
import { requireTalkOrPass } from "./fields";

export type ConversationAction = "lobby" | "mingle-turn" | "alliance-huddle-turn";

export function conversationDecoder({
  action,
  conversation: c,
  names,
  rooms,
  shortIdFor,
  toCanonicalId,
  legalRecipientShortIds,
}: {
  action: ConversationAction;
  conversation: ConversationPrompt;
  names: readonly string[];
  rooms: readonly number[];
  shortIdFor: (id: string) => string;
  toCanonicalId: ReadonlyMap<string, string>;
  legalRecipientShortIds: readonly string[];
}) {
  const moving = c.movement !== "none";
  type Value = {
    thinking: string;
    message: string | null;
    noReply: boolean;
    recipientId: string | null;
    replyToContributionId: number | null;
    gotoRoomId?: number | null;
    gotoPlayerName?: string | null;
    reasoningContext?: string;
  };
  const legalRecipientSet = new Set(c.legalRecipientIds);
  const legalContributionIds = new Set(c.messages.map((m) => m.id));
  const resolveRecipientId = (rawRecipientId: string | null): { ok: true; id: string | null } | { ok: false } => {
    if (rawRecipientId === null) return { ok: true, id: null };
    const normalized = rawRecipientId.trim().toLowerCase();
    const mappedCanonical = toCanonicalId.get(normalized);
    if (mappedCanonical !== undefined) {
      return legalRecipientSet.has(mappedCanonical) ? { ok: true, id: mappedCanonical } : { ok: false };
    }
    if (legalRecipientSet.has(rawRecipientId)) {
      return { ok: true, id: rawRecipientId };
    }
    return { ok: false };
  };
  const decode = (v: Value): StructuredDomainDecodeResult<Value> => {
    const issue = requireTalkOrPass(v.message, v.noReply, "noReply");
    if (issue) return { status: "invalid", message: issue };
    if (v.message !== null) {
      const feedback = measureLengthFeedback(v.message, "message", c.messageBytes, "utf8_bytes");
      if (feedback)
        return {
          status: "invalid",
          message: "Speech exceeds its UTF-8 byte allowance",
          feedback: { ...feedback, rejectedDecision: v },
        };
    }
    if (v.noReply && (v.recipientId !== null || v.replyToContributionId !== null))
      return { status: "invalid", message: "Pass requires null recipient and reply reference" };
    const resolvedRecipient = resolveRecipientId(v.recipientId);
    if (!resolvedRecipient.ok) {
      return {
        status: "invalid",
        message: `recipientId must be null or one of the legal short recipient IDs (${legalRecipientShortIds.join(", ") || "none"}).`,
      };
    }
    if (v.replyToContributionId !== null && !legalContributionIds.has(v.replyToContributionId)) {
      return {
        status: "invalid",
        message: `replyToContributionId must be null or an existing contribution id (${c.messages.map((m) => m.id).join(", ") || "none"}).`,
      };
    }
    if (c.movement === "only" && !v.noReply)
      return { status: "invalid", message: "Movement-only opportunity cannot speak" };
    if (moving) {
      if (v.gotoRoomId !== null && v.gotoRoomId !== undefined && !rooms.includes(v.gotoRoomId)) {
        return {
          status: "invalid",
          message: `gotoRoomId must be null or a valid room number (${rooms.join(", ") || "none"}).`,
        };
      }
      if (v.gotoPlayerName !== null && v.gotoPlayerName !== undefined && !names.includes(v.gotoPlayerName)) {
        return {
          status: "invalid",
          message: `gotoPlayerName must be null or a living peer name (${names.join(", ") || "none"}).`,
        };
      }
    }
    if (v.gotoRoomId != null && v.gotoPlayerName != null)
      return { status: "invalid", message: "Choose at most one movement destination" };
    return { status: "valid", value: { ...v, recipientId: resolvedRecipient.id } };
  };

  return mappedAgentToolSemanticDecoder(action, decode, {
    label: `Accepted conversation ${action}`,
    schema(schema) {
      return schema;
    },
    project(domain) {
      if (domain.recipientId !== null && !legalRecipientSet.has(domain.recipientId)) {
        return {
          status: "invalid",
          message: `Accepted conversation ${action} recipientId references an ineligible player ID.`,
        };
      }
      return {
        status: "valid",
        value: {
          ...domain,
          recipientId: domain.recipientId === null ? null : shortIdFor(domain.recipientId),
        },
      };
    },
  });
}
