import Ajv from "ajv";

export interface CommunicationAllocationPolicy {
  id: string;
  maxTurns: number;
  maxBytes: number;
  perSeatTurns: number;
  perSeatBytes: number;
  messageBytes: number;
}

export interface CommunicationChannelPolicy {
  id: string;
  kind: "lobby" | "group" | "whisper";
  members: string[];
}

export interface CommunicationWindowPolicy {
  id: string;
  allocationId: string;
  phase: string;
  order: string[];
  channels: CommunicationChannelPolicy[];
  laps: number;
  messageBytes: number;
  perSeatBytes: number;
  totalBytes: number;
}

export interface TurnMessageGrant {
  id: string;
  opportunityId: string;
  actorId: string;
  allocationId: string;
  allowedRecipientIds: string[];
  defaultAudience: string[] | null;
  defaultIsPublic: boolean;
}

export type CommunicationDecision =
  | { kind: "speech"; text: string; addressedPlayerId: string | null; replyTo: string | null }
  | { kind: "pass" };
export interface TurnMessage { recipientId: string | null; text: string }

export class CommunicationError extends Error {
  constructor(public readonly code: "invalid_policy" | "invalid_state" | "invalid_action" | "conflict", message: string) {
    super(message);
    this.name = "CommunicationError";
  }
}

export const idSchema = { type: "string", minLength: 1 };
export const countSchema = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
export const positiveCountSchema = { ...countSchema, minimum: 1 };
export const idsSchema = { type: "array", items: idSchema, uniqueItems: true };
export const nullableIdSchema = { anyOf: [idSchema, { type: "null" }] };
export function exactObject(properties: Record<string, object>) {
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}

export const allocationPolicySchema = exactObject({
  id: idSchema, maxTurns: positiveCountSchema, maxBytes: positiveCountSchema,
  perSeatTurns: positiveCountSchema, perSeatBytes: positiveCountSchema, messageBytes: positiveCountSchema,
});
export const channelPolicySchema = exactObject({
  id: idSchema, kind: { enum: ["lobby", "group", "whisper"] }, members: { ...idsSchema, minItems: 1 },
});
export const windowPolicySchema = exactObject({
  id: idSchema, allocationId: idSchema, phase: idSchema,
  order: { ...idsSchema, minItems: 1 }, channels: { type: "array", minItems: 1, items: channelPolicySchema },
  laps: positiveCountSchema, messageBytes: positiveCountSchema,
  perSeatBytes: positiveCountSchema, totalBytes: positiveCountSchema,
});
export const turnGrantSchema = exactObject({
  id: idSchema, opportunityId: idSchema, actorId: idSchema, allocationId: idSchema,
  allowedRecipientIds: idsSchema, defaultAudience: { anyOf: [{ ...idsSchema, minItems: 1 }, { type: "null" }] },
  defaultIsPublic: { type: "boolean" },
});
export const communicationDecisionSchema = { oneOf: [
  exactObject({ kind: { const: "speech" }, text: idSchema, addressedPlayerId: nullableIdSchema, replyTo: nullableIdSchema }),
  exactObject({ kind: { const: "pass" } }),
] };
export const turnMessageSchema = { anyOf: [
  exactObject({ recipientId: nullableIdSchema, text: idSchema }), { type: "null" },
] };

const ajv = new Ajv({ strict: true, allErrors: true });

export function assertAllocationPolicy(value: unknown): asserts value is CommunicationAllocationPolicy {
  if (!ajv.validate<CommunicationAllocationPolicy>(allocationPolicySchema, value)) throw new CommunicationError("invalid_policy", "Invalid communication allocation schema");
}
export function assertWindowPolicy(value: unknown, roster: readonly string[]): asserts value is CommunicationWindowPolicy {
  if (!ajv.validate<CommunicationWindowPolicy>(windowPolicySchema, value)) throw new CommunicationError("invalid_policy", "Invalid communication window schema");
  const members = value.channels.flatMap((channel) => channel.members);
  if (new Set(value.channels.map((channel) => channel.id)).size !== value.channels.length
    || new Set(members).size !== members.length
    || members.length !== value.order.length
    || members.some((id) => !roster.includes(id) || !value.order.includes(id))
    || !Number.isSafeInteger(value.order.length * value.laps)
    || value.channels.some((channel) => channel.kind === "lobby" && channel.members.length !== roster.length)
    || value.channels.some((channel) => channel.kind === "whisper" && channel.members.length !== 2)) {
    throw new CommunicationError("invalid_policy", "Channels must partition the ordered eligible seats with distinct identities");
  }
}
export function assertTurnGrant(value: unknown, roster: readonly string[]): asserts value is TurnMessageGrant {
  if (!ajv.validate<TurnMessageGrant>(turnGrantSchema, value)) throw new CommunicationError("invalid_policy", "Invalid turn-message grant schema");
  if (!roster.includes(value.actorId)
    || value.allowedRecipientIds.some((id) => id === value.actorId || !roster.includes(id))
    || (value.defaultAudience !== null && (!value.defaultAudience.includes(value.actorId) || value.defaultAudience.some((id) => !roster.includes(id))))
    || (value.defaultIsPublic && (value.defaultAudience === null || value.defaultAudience.length !== roster.length))) {
    throw new CommunicationError("invalid_policy", "Invalid turn-message audience");
  }
}
export function assertCommunicationDecision(value: unknown): asserts value is CommunicationDecision {
  if (!ajv.validate<CommunicationDecision>(communicationDecisionSchema, value)) throw new CommunicationError("invalid_action", "Expected exact speech or pass decision");
}
export function assertTurnMessage(value: unknown): asserts value is TurnMessage | null {
  if (!ajv.validate<TurnMessage | null>(turnMessageSchema, value)) throw new CommunicationError("invalid_action", "Expected exact optional turn message");
}
