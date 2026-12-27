import Ajv from "ajv";
import { hashCanonicalJson } from "@influence/prompt-lab-protocol";
import { parsePackageSchema } from "../schemas";
import {
  allocationPolicySchema, assertAllocationPolicy, assertWindowPolicy, CommunicationError,
  exactObject, idSchema, idsSchema, positiveCountSchema, windowPolicySchema, type CommunicationAllocationPolicy, type CommunicationChannelPolicy, type CommunicationWindowPolicy,
} from "./policy";
import type { CommunicationDirectorState } from "./state";

export interface CommunicationPhaseWindow {
  window: CommunicationWindowPolicy;
  allocation: CommunicationAllocationPolicy;
  purpose?: string;
}

export interface CommunicationPhase {
  kind: "communication";
  phaseId: string;
  policyId: string;
  windows: CommunicationPhaseWindow[];
}

export interface CommunicationPhasePolicy {
  id: string;
  maxOccurrences: number;
  windows: { kind: CommunicationChannelPolicy["kind"]; profile: CommunicationProfile["id"] }[];
}

/** The package chooses when and with whom. Only the House can open or change rooms. */
export interface MinglePhase {
  kind: "mingle";
  phaseId: string;
  policyId: string;
  eligible: string[];
}

export interface MinglePolicy {
  kind: "mingle";
  id: string;
  maxOccurrences: number;
  start: "shared" | "solo";
  maxActions: number;
  totalBytes: number;
  messageBytes: number;
  tools?: { id: string; label: string; inputSchema: string }[];
}

export type CommunicationPolicy = CommunicationPhasePolicy | MinglePolicy;
export const minglePhaseSchema = exactObject({
  kind: { const: "mingle" }, phaseId: idSchema, policyId: idSchema, eligible: { ...idsSchema, minItems: 2 },
});

export const minglePolicySchema = {
  type: "object", additionalProperties: false,
  required: ["kind", "id", "maxOccurrences", "start", "maxActions", "totalBytes", "messageBytes"],
  properties: {
    kind: { const: "mingle" }, id: idSchema, maxOccurrences: positiveCountSchema, start: { enum: ["shared", "solo"] },
    maxActions: positiveCountSchema, totalBytes: positiveCountSchema, messageBytes: positiveCountSchema,
    tools: { type: "array", items: exactObject({ id: idSchema, label: idSchema, inputSchema: idSchema }) },
  },
};

const profileIds = ["single", "short", "medium", "long"] as const;
export const communicationPhasePolicySchema = exactObject({
  id: idSchema, maxOccurrences: positiveCountSchema,
  windows: { type: "array", minItems: 1, items: exactObject({ kind: { enum: ["lobby", "group", "whisper"] }, profile: { enum: profileIds } }) },
});

export const communicationPhaseSchema = {
  type: "object", additionalProperties: false, required: ["kind", "phaseId", "policyId", "windows"],
  properties: {
    kind: { const: "communication" }, phaseId: idSchema, policyId: idSchema,
    windows: {
      type: "array", minItems: 1,
      items: {
        type: "object", additionalProperties: false, required: ["window", "allocation"],
        properties: { window: windowPolicySchema, allocation: allocationPolicySchema, purpose: idSchema },
      },
    },
  },
};

const ajv = new Ajv({ strict: true });

export function assertMinglePolicy(value: unknown): asserts value is MinglePolicy {
  if (!ajv.validate<MinglePolicy>(minglePolicySchema, value)) throw new CommunicationError("invalid_policy", "Invalid Mingle policy schema");
  const names = new Set(["search_memory", "lookup"]);
  for (const tool of value.tools ?? []) {
    if (names.has(tool.id)) throw new CommunicationError("invalid_policy", "Duplicate or reserved Mingle tool ID " + tool.id);
    names.add(tool.id);
    try {
      const schema = parsePackageSchema(tool.inputSchema, { requireAllFields: true });
      if (!("type" in schema) || schema.type !== "object") throw new Error("Expected an object for tool arguments");
    } catch (error) {
      throw new CommunicationError("invalid_policy", `Invalid Mingle tool ${tool.id} input schema: ${error}`);
    }
  }
}

export function assertMinglePhaseMatchesPolicy(phase: MinglePhase, policy: CommunicationPolicy, roster: readonly string[]): asserts policy is MinglePolicy {
  assertMinglePolicy(policy);
  if (!ajv.validate(minglePhaseSchema, phase) || phase.policyId !== policy.id || phase.eligible.some(id => !roster.includes(id))) {
    throw new CommunicationError("invalid_policy", "Mingle requires its declared policy and at least two distinct eligible seats from the roster");
  }
  const minimumBytes = phase.eligible.length * policy.messageBytes;
  if (!Number.isSafeInteger(minimumBytes) || policy.maxActions < phase.eligible.length || policy.totalBytes < minimumBytes) {
    throw new CommunicationError("invalid_policy", `Mingle needs at least ${phase.eligible.length} actions and ${minimumBytes} bytes for every eligible player's opening`);
  }
}

export function assertCommunicationPhase(value: unknown, roster: readonly string[]): asserts value is CommunicationPhase {
  if (!ajv.validate<CommunicationPhase>(communicationPhaseSchema, value)) throw new CommunicationError("invalid_policy", "Invalid communication phase schema");

  const windowIds = new Set<string>();
  const allocations = new Map<string, string>();
  for (const { window, allocation } of value.windows) {
    assertWindowPolicy(window, roster);
    assertAllocationPolicy(allocation);
    if (window.channels.length !== 1 || allocation.id !== window.allocationId || windowIds.has(window.id)) {
      throw new CommunicationError("invalid_policy", "A phase needs distinct single-thread windows with matching allocations");
    }
    windowIds.add(window.id);

    const digest = hashCanonicalJson(allocation);
    const previous = allocations.get(allocation.id);
    if (previous && previous !== digest) throw new CommunicationError("invalid_policy", "Cannot redefine a phase allocation");
    allocations.set(allocation.id, digest);
  }
}

/** Match the package request to its sealed House schedule and cap its accounting. */
export function assertCommunicationPhaseMatchesPolicy(phase: CommunicationPhase, policy: CommunicationPolicy, roster: readonly string[]): asserts policy is CommunicationPhasePolicy {
  assertCommunicationPhase(phase, roster);
  if (!("windows" in policy) || phase.policyId !== policy.id || phase.windows.length !== policy.windows.length) {
    throw new CommunicationError("invalid_policy", "Communication phase differs from its frozen policy");
  }

  const usage = new Map<string, { turns: number; bytes: number; messageBytes: number; seats: Map<string, { turns: number; bytes: number }> }>();
  for (const [index, { window, allocation }] of phase.windows.entries()) {
    const planned = policy.windows[index]!;
    const profile = conversationProfile(planned.profile);
    if (window.channels[0]!.kind !== planned.kind || window.laps !== profile.opportunitiesPerParticipant
      || window.messageBytes !== profile.messageBytes || window.perSeatBytes !== profile.bytesPerParticipant
      || window.totalBytes !== window.order.length * profile.bytesPerParticipant) {
      throw new CommunicationError("invalid_policy", "Communication thread differs from its frozen profile");
    }

    let accounting = usage.get(allocation.id);
    if (!accounting) {
      accounting = { turns: 0, bytes: 0, messageBytes: 0, seats: new Map() };
      usage.set(allocation.id, accounting);
    }
    accounting.turns += window.order.length * window.laps;
    accounting.bytes += window.totalBytes;
    accounting.messageBytes = Math.max(accounting.messageBytes, window.messageBytes);
    for (const id of window.order) {
      const seat = accounting.seats.get(id) ?? { turns: 0, bytes: 0 };
      accounting.seats.set(id, { turns: seat.turns + window.laps, bytes: seat.bytes + window.perSeatBytes });
    }
  }
  for (const { allocation } of phase.windows) {
    const accounting = usage.get(allocation.id)!;
    const seats = [...accounting.seats.values()];
    if (allocation.maxTurns > accounting.turns || allocation.maxBytes > accounting.bytes
      || allocation.messageBytes > accounting.messageBytes || allocation.perSeatTurns > Math.max(...seats.map(seat => seat.turns))
      || allocation.perSeatBytes > Math.max(...seats.map(seat => seat.bytes))) {
      throw new CommunicationError("invalid_policy", "Communication allocation exceeds its frozen profile");
    }
  }
}

/** Select the first unfinished thread, checking that resumed windows still match the proposed phase. */
export function pendingCommunicationWindow(state: CommunicationDirectorState, phase: CommunicationPhase): CommunicationPhaseWindow | undefined {
  assertCommunicationPhase(phase, state.roster);
  let pending: CommunicationPhaseWindow | undefined;
  for (const planned of phase.windows) {
    const opened = state.windows.find(({ policy }) => policy.id === planned.window.id);
    if (opened && (pending || opened.policyDigest !== hashCanonicalJson(planned.window))) {
      throw new CommunicationError("conflict", "The communication phase changed after opening a thread");
    }
    const allocation = state.allocations.find(({ policy }) => policy.id === planned.allocation.id);
    if (allocation && hashCanonicalJson(allocation.policy) !== hashCanonicalJson(planned.allocation)) {
      throw new CommunicationError("conflict", "The communication phase changed an accepted allocation");
    }
    if (!opened?.closed) pending ??= planned;
  }
  return pending;
}

export function allocationForWindow(window: CommunicationWindowPolicy): CommunicationAllocationPolicy {
  return {
    id: window.allocationId, maxTurns: window.order.length * window.laps, maxBytes: window.totalBytes,
    perSeatTurns: window.laps, perSeatBytes: window.perSeatBytes, messageBytes: window.messageBytes,
  };
}

/** Convert a partition into serial threads without resetting its shared allowance. */
export function serialCommunicationWindows(window: CommunicationWindowPolicy, purpose?: string): CommunicationPhaseWindow[] {
  const allocation = allocationForWindow(window);
  if (window.channels.length === 1) return [{ window, allocation, ...(purpose && { purpose }) }];
  return window.channels.map((channel, index) => ({
    window: {
      ...window, id: `${window.id}:thread${index + 1}`, order: window.order.filter(id => channel.members.includes(id)),
      channels: [channel], totalBytes: Math.min(window.totalBytes, window.perSeatBytes * channel.members.length),
    },
    allocation,
    ...(purpose && { purpose }),
  }));
}

export interface CommunicationProfile {
  id: "single" | "short" | "medium" | "long";
  version: 1;
  opportunitiesPerParticipant: number;
  messageBytes: 320;
  bytesPerParticipant: number;
}

export const conversationProfiles: readonly CommunicationProfile[] = profileIds.map((id, index) => ({
  id, version: 1, opportunitiesPerParticipant: index + 1, messageBytes: 320, bytesPerParticipant: (index + 1) * 320,
}));

export function conversationProfile(id: CommunicationProfile["id"]): CommunicationProfile {
  const profile = conversationProfiles.find(item => item.id === id);
  if (!profile) throw new CommunicationError("invalid_policy", "Unsupported House conversation profile");
  return { ...profile };
}

/** One named thread with its own profile allowance. Use a distinct ID for every occurrence. */
export function profiledWindow(id: string, kind: CommunicationChannelPolicy["kind"], profileId: CommunicationProfile["id"],
  order: readonly string[], purpose?: string): CommunicationPhaseWindow {
  const profile = conversationProfile(profileId);
  const window: CommunicationWindowPolicy = {
    id, phase: id, allocationId: id, order: [...order], channels: [{ id, kind, members: [...order] }],
    laps: profile.opportunitiesPerParticipant, messageBytes: profile.messageBytes, perSeatBytes: profile.bytesPerParticipant,
    totalBytes: order.length * profile.bytesPerParticipant,
  };
  return { window, allocation: allocationForWindow(window), ...(purpose && { purpose }) };
}
