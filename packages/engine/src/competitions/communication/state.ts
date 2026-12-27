import Ajv from "ajv";
import { hashCanonicalJson } from "@influence/prompt-lab-protocol";
import { assertMingleState, mingleStateSchema, type MingleState } from "./mingle-state";
import {
  CommunicationError, allocationPolicySchema, assertAllocationPolicy, assertTurnGrant, assertWindowPolicy,
  countSchema, exactObject, idSchema, idsSchema, nullableIdSchema, turnGrantSchema, windowPolicySchema,
  type CommunicationAllocationPolicy, type CommunicationWindowPolicy, type TurnMessageGrant,
} from "./policy";

export interface SeatUsage { playerId: string; turns: number; bytes: number }
export interface CommunicationAllocation { policy: CommunicationAllocationPolicy; turns: number; bytes: number; seats: SeatUsage[] }
export interface ChannelState { channelId: string; turns: number; bytes: number; passedSinceSpeech: string[]; closed: boolean }
export interface CommunicationWindow {
  policy: CommunicationWindowPolicy;
  policyDigest: string;
  cursor: number;
  turns: number;
  bytes: number;
  seats: SeatUsage[];
  channels: ChannelState[];
  closed: boolean;
}
/** Private journal record. Project before giving it to a contestant or browser. */
export interface CommunicationContribution {
  id: string;
  kind: "speech" | "turn_message";
  opportunityId: string;
  windowId: string | null;
  channelId: string | null;
  /** Dynamic channels retain their send-time cast in audience. */
  mingleKind?: "group" | "whisper";
  grantId: string | null;
  actorId: string;
  audience: string[];
  isPublic: boolean;
  text: string;
  addressedPlayerId: string | null;
  replyToContributionId: string | null;
  bytes: number;
}
export interface CommunicationReceipt { submissionId: string; fingerprint: string; opportunityId: string }
export interface CommunicationDirectorState {
  version: 1;
  roster: string[];
  revision: number;
  allocations: CommunicationAllocation[];
  windows: CommunicationWindow[];
  mingle?: MingleState;
  turnGrants: Array<{ grant: TurnMessageGrant; consumed: boolean }>;
  contributions: CommunicationContribution[];
  receipts: CommunicationReceipt[];
}

const seatSchema = exactObject({ playerId: idSchema, turns: countSchema, bytes: countSchema });
const contribution = exactObject({
  id: idSchema, kind: { enum: ["speech", "turn_message"] }, opportunityId: idSchema,
  windowId: nullableIdSchema, channelId: nullableIdSchema, grantId: nullableIdSchema,
  actorId: idSchema, audience: { ...idsSchema, minItems: 1 }, isPublic: { type: "boolean" }, text: idSchema,
  addressedPlayerId: nullableIdSchema, replyToContributionId: nullableIdSchema, bytes: countSchema,
});
export const contributionSchema = {
  ...contribution, properties: { ...contribution.properties, mingleKind: { enum: ["group", "whisper"] } },
};
const director = exactObject({
  version: { const: 1 }, roster: { ...idsSchema, minItems: 1 }, revision: countSchema,
  allocations: { type: "array", items: exactObject({
    policy: allocationPolicySchema, turns: countSchema, bytes: countSchema, seats: { type: "array", items: seatSchema },
  }) },
  windows: { type: "array", items: exactObject({
    policy: windowPolicySchema, policyDigest: idSchema, cursor: countSchema, turns: countSchema, bytes: countSchema,
    seats: { type: "array", items: seatSchema }, closed: { type: "boolean" },
    channels: { type: "array", items: exactObject({ channelId: idSchema, turns: countSchema, bytes: countSchema,
      passedSinceSpeech: idsSchema, closed: { type: "boolean" } }) },
  }) },
  turnGrants: { type: "array", items: exactObject({ grant: turnGrantSchema, consumed: { type: "boolean" } }) },
  contributions: { type: "array", items: contributionSchema },
  receipts: { type: "array", items: exactObject({ submissionId: idSchema, fingerprint: idSchema, opportunityId: idSchema }) },
});
export const communicationDirectorStateSchema = {
  ...director, properties: { ...director.properties, mingle: mingleStateSchema },
};
const ajv = new Ajv({ strict: true, allErrors: true });

export function createDirector(roster: readonly string[]): CommunicationDirectorState {
  if (roster.length === 0 || roster.some((id) => typeof id !== "string" || id.length === 0) || new Set(roster).size !== roster.length) {
    throw new CommunicationError("invalid_policy", "A director needs distinct nonempty entrant identities");
  }
  return { version: 1, roster: [...roster], revision: 0, allocations: [], windows: [], turnGrants: [], contributions: [], receipts: [] };
}

export function assertDirectorState(value: unknown): asserts value is CommunicationDirectorState {
  if (!ajv.validate<CommunicationDirectorState>(communicationDirectorStateSchema, value)) throw new CommunicationError("invalid_state", "Invalid communication checkpoint schema");
  const unique = (ids: string[]) => new Set(ids).size === ids.length;
  if (!unique(value.allocations.map((a) => a.policy.id)) || !unique(value.windows.map((w) => w.policy.id))
    || !unique(value.turnGrants.map((g) => g.grant.id)) || !unique(value.turnGrants.map((g) => g.grant.opportunityId))
    || !unique(value.contributions.map((c) => c.id)) || !unique(value.receipts.map((r) => r.submissionId))
    || !unique(value.receipts.map((r) => r.opportunityId)) || value.windows.filter((w) => !w.closed).length > 1) {
    throw new CommunicationError("invalid_state", "Duplicate identities or overlapping communication windows");
  }
  if (value.mingle) assertMingleState(value, value.mingle);
  for (const allocation of value.allocations) {
    assertAllocationPolicy(allocation.policy);
    assertSeats(allocation.seats, value.roster, allocation.turns, allocation.bytes);
    if (allocation.turns > allocation.policy.maxTurns || allocation.bytes > allocation.policy.maxBytes
      || allocation.seats.some((seat) => seat.turns > allocation.policy.perSeatTurns || seat.bytes > allocation.policy.perSeatBytes)) {
      throw new CommunicationError("invalid_state", "Communication allocation exceeded");
    }
  }
  for (const window of value.windows) {
    assertWindowPolicy(window.policy, value.roster);
    assertSeats(window.seats, window.policy.order, window.turns, window.bytes);
    if (window.policyDigest !== hashCanonicalJson(window.policy)
      || !value.allocations.some((a) => a.policy.id === window.policy.allocationId)
      || window.cursor > window.policy.order.length * window.policy.laps
      || window.turns > window.cursor || window.bytes > window.policy.totalBytes
      || window.seats.some((seat) => seat.turns > window.policy.laps || seat.bytes > window.policy.perSeatBytes)
      || window.channels.length !== window.policy.channels.length || !unique(window.channels.map((c) => c.channelId))
      || window.channels.reduce((sum, channel) => sum + channel.turns, 0) !== window.turns
      || window.channels.reduce((sum, channel) => sum + channel.bytes, 0) !== window.bytes
      || window.channels.some((channel) => {
        const policy = window.policy.channels.find((c) => c.id === channel.channelId);
        return !policy || channel.passedSinceSpeech.some((id) => !policy.members.includes(id))
          || channel.turns !== window.seats.filter((s) => policy.members.includes(s.playerId)).reduce((sum, s) => sum + s.turns, 0)
          || channel.bytes !== window.seats.filter((s) => policy.members.includes(s.playerId)).reduce((sum, s) => sum + s.bytes, 0);
      })) throw new CommunicationError("invalid_state", "Invalid communication window checkpoint");
  }
  for (const { grant } of value.turnGrants) {
    assertTurnGrant(grant, value.roster);
    if (!value.allocations.some((a) => a.policy.id === grant.allocationId)) throw new CommunicationError("invalid_state", "Missing turn-message allocation");
  }
  for (const contribution of value.contributions) {
    if (contribution.mingleKind && (contribution.kind !== "speech" || !contribution.windowId || !contribution.channelId
      || contribution.grantId !== null || contribution.audience.length < 2
      || (contribution.mingleKind === "whisper" && contribution.audience.length !== 2)
      || contribution.isPublic !== (contribution.mingleKind === "group" && contribution.audience.length === value.roster.length))) {
      throw new CommunicationError("invalid_state", "Invalid frozen Mingle audience");
    }
    if (!value.roster.includes(contribution.actorId) || !contribution.audience.includes(contribution.actorId)
      || contribution.audience.some((id) => !value.roster.includes(id))
      || new TextEncoder().encode(contribution.text).length !== contribution.bytes
      || contribution.text.trim().length === 0) throw new CommunicationError("invalid_state", "Invalid accepted communication");
  }
}

function assertSeats(seats: SeatUsage[], ids: string[], turns: number, bytes: number): void {
  if (seats.length !== ids.length || new Set(seats.map((s) => s.playerId)).size !== seats.length
    || seats.some((seat) => !ids.includes(seat.playerId))
    || seats.reduce((sum, seat) => sum + seat.turns, 0) !== turns
    || seats.reduce((sum, seat) => sum + seat.bytes, 0) !== bytes) {
    throw new CommunicationError("invalid_state", "Inconsistent communication accounting");
  }
}
