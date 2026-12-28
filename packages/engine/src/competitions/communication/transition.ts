import Ajv from "ajv";
import { hashCanonicalJson } from "@influence/prompt-lab-protocol";
import {
  CommunicationError, assertAllocationPolicy, assertCommunicationDecision, assertTurnGrant, assertTurnMessage,
  assertWindowPolicy, communicationDecisionSchema, exactObject, idSchema, turnMessageSchema,
  type CommunicationAllocationPolicy, type CommunicationDecision, type CommunicationWindowPolicy,
  type TurnMessage, type TurnMessageGrant,
} from "./policy";
import { visibleContributions } from "./observation";
import type { CommunicationAllocation, CommunicationDirectorState, CommunicationWindow, SeatUsage } from "./state";

export interface CommunicationOpportunity {
  id: string;
  windowId: string;
  channelId: string;
  actorId: string;
  audience: string[];
  isPublic: boolean;
  maxBytes: number;
}
export interface ContributionSubmission {
  opportunityId: string;
  actorId: string;
  submissionId: string;
  decision: CommunicationDecision;
}
export interface TurnMessageSubmission {
  grantId: string;
  opportunityId: string;
  actorId: string;
  submissionId: string;
  actionDigest: string;
  message: TurnMessage | null;
}
export const contributionSubmissionSchema = exactObject({
  opportunityId: idSchema, actorId: idSchema, submissionId: idSchema, decision: communicationDecisionSchema,
});
export const turnMessageSubmissionSchema = exactObject({
  grantId: idSchema, opportunityId: idSchema, actorId: idSchema, submissionId: idSchema,
  actionDigest: idSchema, message: turnMessageSchema,
});
const ajv = new Ajv({ strict: true, allErrors: true });
const encoder = new TextEncoder();

export function registerAllocation(state: CommunicationDirectorState, policy: CommunicationAllocationPolicy): CommunicationDirectorState {
  assertAllocationPolicy(policy);
  const existing = state.allocations.find((allocation) => allocation.policy.id === policy.id);
  if (existing) {
    if (hashCanonicalJson(existing.policy) !== hashCanonicalJson(policy)) throw new CommunicationError("conflict", "Cannot redefine an allocation");
    return state;
  }
  const next = structuredClone(state);
  next.allocations.push({ policy: structuredClone(policy), turns: 0, bytes: 0, seats: emptySeats(state.roster) });
  next.revision++;
  return next;
}

export function openWindow(state: CommunicationDirectorState, policy: CommunicationWindowPolicy): CommunicationDirectorState {
  assertWindowPolicy(policy, state.roster);
  const existing = state.windows.find((window) => window.policy.id === policy.id);
  if (existing) {
    if (existing.policyDigest !== hashCanonicalJson(policy)) throw new CommunicationError("conflict", "Cannot redefine a communication window");
    return state;
  }
  allocationFor(state, policy.allocationId);
  if (state.mingle?.endReason === null || state.windows.some((window) => !window.closed)) throw new CommunicationError("conflict", "Another communication window remains open");
  const next = structuredClone(state);
  const window: CommunicationWindow = {
    policy: structuredClone(policy), policyDigest: hashCanonicalJson(policy), cursor: 0, turns: 0, bytes: 0,
    seats: emptySeats(policy.order), closed: false,
    channels: policy.channels.map((channel) => ({ channelId: channel.id, turns: 0, bytes: 0, passedSinceSpeech: [], closed: false })),
  };
  next.windows.push(window);
  closeExhausted(next, window);
  next.revision++;
  return next;
}

export function nextOpportunity(state: CommunicationDirectorState, windowId: string): CommunicationOpportunity | null {
  const window = state.windows.find((w) => w.policy.id === windowId);
  if (!window) throw new CommunicationError("invalid_policy", "Unknown communication window");
  if (window.closed) return null;
  const allocation = allocationFor(state, window.policy.allocationId);
  for (let cursor = window.cursor; cursor < window.policy.order.length * window.policy.laps; cursor++) {
    const actorId = window.policy.order[cursor % window.policy.order.length]!;
    const channel = window.policy.channels.find((c) => c.members.includes(actorId))!;
    if (window.channels.find((c) => c.channelId === channel.id)!.closed) continue;
    if (seatUsage(allocation.seats, actorId).turns >= allocation.policy.perSeatTurns) continue;
    const maxBytes = remainingBytes(window, allocation, actorId, channel.id);
    if (maxBytes === 0) continue;
    return {
      id: hashCanonicalJson({ windowId, policyDigest: window.policyDigest, cursor, actorId }),
      windowId, channelId: channel.id, actorId, audience: [...channel.members], isPublic: channel.kind === "lobby",
      maxBytes,
    };
  }
  return null;
}

export function acceptContribution(state: CommunicationDirectorState, input: unknown): CommunicationDirectorState {
  if (!ajv.validate<ContributionSubmission>(contributionSubmissionSchema, input)) throw new CommunicationError("invalid_action", "Invalid contribution envelope");
  assertCommunicationDecision(input.decision);
  if (wasAccepted(state, input.submissionId, input)) return state;
  const window = state.windows.find((w) => !w.closed);
  const pending = window && nextOpportunity(state, window.policy.id);
  if (!pending || pending.id !== input.opportunityId || pending.actorId !== input.actorId) {
    throw new CommunicationError("invalid_action", "No matching speaking opportunity");
  }
  const decision = input.decision;
  let bytes = 0;
  let replyToContributionId: string | null = null;
  if (decision.kind === "speech") {
    bytes = validateText(decision.text, pending.maxBytes);
    if (decision.addressedPlayerId !== null && !pending.audience.includes(decision.addressedPlayerId)) {
      throw new CommunicationError("invalid_action", "Addressed participant is outside this channel");
    }
    if (decision.replyTo !== null) {
      const visible = visibleContributions(state, { kind: "seat", playerId: input.actorId });
      const reply = visible.find((_, index) => `m${index + 1}` === decision.replyTo);
      if (!reply || reply.mingleKind || reply.windowId !== pending.windowId || reply.channelId !== pending.channelId) {
        throw new CommunicationError("invalid_action", "Reply reference is outside this conversation");
      }
      replyToContributionId = reply.id;
    }
  }
  const next = structuredClone(state);
  const nextWindow = next.windows.find((w) => w.policy.id === pending.windowId)!;
  const allocation = allocationFor(next, nextWindow.policy.allocationId);
  const channel = nextWindow.channels.find((c) => c.channelId === pending.channelId)!;
  // Find the actual slot after any closed channels skipped by nextOpportunity.
  while (nextWindow.policy.order[nextWindow.cursor % nextWindow.policy.order.length] !== input.actorId) nextWindow.cursor++;
  nextWindow.cursor++;
  debit(allocation, input.actorId, bytes);
  nextWindow.turns++;
  nextWindow.bytes += bytes;
  const seat = seatUsage(nextWindow.seats, input.actorId);
  seat.turns++;
  seat.bytes += bytes;
  channel.turns++;
  channel.bytes += bytes;
  if (decision.kind === "pass") {
    if (!channel.passedSinceSpeech.includes(input.actorId)) channel.passedSinceSpeech.push(input.actorId);
  } else {
    channel.passedSinceSpeech = [];
    next.contributions.push({
      id: hashCanonicalJson({ submissionId: input.submissionId, opportunityId: input.opportunityId }), kind: "speech",
      opportunityId: input.opportunityId, windowId: pending.windowId, channelId: pending.channelId, grantId: null,
      actorId: input.actorId, audience: [...pending.audience], isPublic: pending.isPublic, text: decision.text,
      addressedPlayerId: decision.addressedPlayerId, replyToContributionId, bytes,
    });
  }
  next.receipts.push({ submissionId: input.submissionId, opportunityId: input.opportunityId, fingerprint: hashCanonicalJson(input) });
  closeExhausted(next, nextWindow);
  next.revision++;
  return next;
}

export function grantTurnMessage(state: CommunicationDirectorState, grant: TurnMessageGrant): CommunicationDirectorState {
  assertTurnGrant(grant, state.roster);
  allocationFor(state, grant.allocationId);
  const existing = state.turnGrants.find((entry) => entry.grant.id === grant.id || entry.grant.opportunityId === grant.opportunityId);
  if (existing) {
    if (hashCanonicalJson(existing.grant) !== hashCanonicalJson(grant)) throw new CommunicationError("conflict", "Cannot redefine a turn-message grant");
    return state;
  }
  if (state.receipts.some((receipt) => receipt.opportunityId === grant.opportunityId)) throw new CommunicationError("conflict", "Opportunity was already consumed");
  const next = structuredClone(state);
  next.turnGrants.push({ grant: structuredClone(grant), consumed: false });
  next.revision++;
  return next;
}

/** Pure proposal. The host commits this state only atomically with the validated action. */
export function proposeTurnMessage(state: CommunicationDirectorState, input: unknown): CommunicationDirectorState {
  if (!ajv.validate<TurnMessageSubmission>(turnMessageSubmissionSchema, input)) throw new CommunicationError("invalid_action", "Invalid action/message envelope");
  assertTurnMessage(input.message);
  if (wasAccepted(state, input.submissionId, input)) return state;
  const entry = state.turnGrants.find((g) => g.grant.id === input.grantId);
  if (!entry || entry.consumed || entry.grant.actorId !== input.actorId || entry.grant.opportunityId !== input.opportunityId) {
    throw new CommunicationError("invalid_action", "No matching turn-message grant");
  }
  const grant = entry.grant;
  const allocation = allocationFor(state, grant.allocationId);
  let audience: string[] = [];
  let isPublic = false;
  let bytes = 0;
  if (input.message !== null) {
    const seat = seatUsage(allocation.seats, input.actorId);
    if (allocation.turns >= allocation.policy.maxTurns || seat.turns >= allocation.policy.perSeatTurns) {
      throw new CommunicationError("invalid_action", "No remaining message allowance");
    }
    bytes = validateText(input.message.text, Math.min(allocation.policy.messageBytes,
      allocation.policy.maxBytes - allocation.bytes, allocation.policy.perSeatBytes - seat.bytes));
    if (input.message.recipientId === null) {
      if (grant.defaultAudience === null) throw new CommunicationError("invalid_action", "This message needs a recipient");
      audience = [...grant.defaultAudience];
      isPublic = grant.defaultIsPublic;
    } else {
      if (!grant.allowedRecipientIds.includes(input.message.recipientId)) throw new CommunicationError("invalid_action", "Recipient is not permitted");
      audience = state.roster.filter((id) => id === input.actorId || id === input.message!.recipientId);
    }
  }
  const next = structuredClone(state);
  next.turnGrants.find((g) => g.grant.id === input.grantId)!.consumed = true;
  if (input.message !== null) {
    debit(allocationFor(next, grant.allocationId), input.actorId, bytes);
    next.contributions.push({
      id: hashCanonicalJson({ submissionId: input.submissionId, opportunityId: input.opportunityId }), kind: "turn_message",
      opportunityId: input.opportunityId, windowId: null, channelId: null, grantId: grant.id,
      actorId: input.actorId, audience, isPublic, text: input.message.text,
      addressedPlayerId: input.message.recipientId, replyToContributionId: null, bytes,
    });
    for (const window of next.windows.filter((w) => !w.closed && w.policy.allocationId === grant.allocationId)) closeExhausted(next, window);
  }
  next.receipts.push({ submissionId: input.submissionId, opportunityId: input.opportunityId, fingerprint: hashCanonicalJson(input) });
  next.revision++;
  return next;
}

function emptySeats(ids: readonly string[]): SeatUsage[] { return ids.map((playerId) => ({ playerId, turns: 0, bytes: 0 })); }
function seatUsage(seats: SeatUsage[], id: string): SeatUsage {
  const seat = seats.find((s) => s.playerId === id);
  if (!seat) throw new CommunicationError("invalid_state", "Missing communication seat accounting");
  return seat;
}
function allocationFor(state: CommunicationDirectorState, id: string): CommunicationAllocation {
  const allocation = state.allocations.find((a) => a.policy.id === id);
  if (!allocation) throw new CommunicationError("invalid_policy", "Missing frozen communication allocation");
  return allocation;
}
export function validateText(text: string, maxBytes: number): number {
  const bytes = encoder.encode(text).length;
  if (text.trim().length === 0) throw new CommunicationError("invalid_action", "Speech must be nonblank; choose pass for silence");
  if (bytes > maxBytes) throw new CommunicationError("invalid_action", `Speech must fit ${maxBytes} UTF-8 bytes; draft uses ${bytes} (${bytes - maxBytes} over). Regenerate shorter speech`);
  return bytes;
}
export function wasAccepted(state: CommunicationDirectorState, submissionId: string, input: unknown): boolean {
  const receipt = state.receipts.find((r) => r.submissionId === submissionId);
  if (!receipt) return false;
  if (receipt.fingerprint !== hashCanonicalJson(input)) throw new CommunicationError("conflict", "Submission identity was reused with different content");
  return true;
}
function debit(allocation: CommunicationAllocation, actorId: string, bytes: number): void {
  allocation.turns++;
  allocation.bytes += bytes;
  const seat = seatUsage(allocation.seats, actorId);
  seat.turns++;
  seat.bytes += bytes;
}
function remainingBytes(window: CommunicationWindow, allocation: CommunicationAllocation, actorId: string, channelId: string): number {
  const policy = window.policy;
  const channel = window.channels.find((c) => c.channelId === channelId)!;
  const members = policy.channels.find((c) => c.id === channelId)!.members;
  return Math.max(0, Math.min(policy.messageBytes, allocation.policy.messageBytes,
    policy.totalBytes - window.bytes, allocation.policy.maxBytes - allocation.bytes,
    policy.perSeatBytes - seatUsage(window.seats, actorId).bytes,
    allocation.policy.perSeatBytes - seatUsage(allocation.seats, actorId).bytes,
    policy.perSeatBytes * members.length - channel.bytes));
}
function closeExhausted(state: CommunicationDirectorState, window: CommunicationWindow): void {
  const allocation = allocationFor(state, window.policy.allocationId);
  for (const channel of window.channels) {
    const members = window.policy.channels.find((c) => c.id === channel.channelId)!.members;
    const anyRemaining = members.some((id) => seatUsage(window.seats, id).turns < window.policy.laps
      && seatUsage(allocation.seats, id).turns < allocation.policy.perSeatTurns
      && remainingBytes(window, allocation, id, channel.channelId) > 0);
    channel.closed ||= channel.passedSinceSpeech.length === members.length || !anyRemaining
      || channel.turns >= members.length * window.policy.laps
      || allocation.turns >= allocation.policy.maxTurns || allocation.bytes >= allocation.policy.maxBytes;
  }
  window.closed ||= window.cursor >= window.policy.order.length * window.policy.laps || window.channels.every((c) => c.closed);
}
