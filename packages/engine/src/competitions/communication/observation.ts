import type { CommunicationContribution, CommunicationDirectorState } from "./state";
import { CommunicationError, exactObject } from "./policy";
import type { CommunicationOpportunity } from "./transition";

export type CommunicationAudience = { kind: "public" } | { kind: "seat"; playerId: string } | { kind: "operator" };
export interface VisibleCommunication {
  id: string;
  speakerId: string;
  text: string;
  audience: string[];
  isPublic: boolean;
  channel: { id: string; kind: "lobby" | "group" | "whisper"; members: string[] } | null;
  addressedPlayerId: string | null;
  replyTo: string | null;
}

/** Authorization of operator/seat access belongs to the calling House service. */
export function visibleContributions(state: CommunicationDirectorState, viewer: CommunicationAudience): CommunicationContribution[] {
  if (viewer.kind === "seat" && !state.roster.includes(viewer.playerId)) {
    throw new CommunicationError("invalid_action", "Unknown communication audience");
  }
  return state.contributions.filter((entry) => viewer.kind === "operator" || entry.isPublic
    || (viewer.kind === "seat" && entry.audience.includes(viewer.playerId)));
}

/** Contiguous audience-local references never disclose private contributions or passes. */
export function observeCommunication(state: CommunicationDirectorState, viewer: CommunicationAudience): VisibleCommunication[] {
  const visible = visibleContributions(state, viewer);
  const refs = new Map(visible.map((entry, index) => [entry.id, `m${index + 1}`]));
  const channels = new Map<string, string>();
  return visible.map((entry) => {
    let channel: VisibleCommunication["channel"] = null;
    if (entry.windowId !== null && entry.channelId !== null) {
      const key = JSON.stringify([entry.mingleKind ?? null, entry.windowId, entry.channelId]);
      if (!channels.has(key)) channels.set(key, `c${channels.size + 1}`);
      const policy = entry.mingleKind ? { kind: entry.mingleKind, members: entry.audience }
        : state.windows.find((window) => window.policy.id === entry.windowId)?.policy.channels.find((c) => c.id === entry.channelId);
      if (!policy) throw new CommunicationError("invalid_state", "Accepted speech has no frozen channel");
      channel = { id: channels.get(key)!, kind: policy.kind, members: [...policy.members] };
    }
    return {
      id: refs.get(entry.id)!, speakerId: entry.actorId, text: entry.text, audience: [...entry.audience],
      isPublic: entry.isPublic, channel, addressedPlayerId: entry.addressedPlayerId,
      replyTo: entry.replyToContributionId === null ? null : refs.get(entry.replyToContributionId) ?? null,
    };
  });
}

/** Only the participant's channel; no foreign group IDs, counters or scheduling cursor. */
export function observeCurrentChannel(state: CommunicationDirectorState, playerId: string) {
  if (!state.roster.includes(playerId)) throw new CommunicationError("invalid_action", "Unknown communication audience");
  if (state.mingle?.endReason === null) {
    const group = state.mingle.groups.find(g => g.members.includes(playerId));
    return group ? { phase: state.mingle.phase.phaseId, kind: "group" as const, members: [...group.members] } : null;
  }
  const window = state.windows.find((w) => !w.closed);
  const channel = window?.policy.channels.find((c) => c.members.includes(playerId)
    && window.channels.some((active) => active.channelId === c.id && !active.closed));
  return channel && window ? { phase: window.policy.phase, kind: channel.kind, members: [...channel.members] } : null;
}

/** Freeze only audience-local references that this exact conversation may answer. */
export function communicationOpportunityContract(state: CommunicationDirectorState, opportunity: CommunicationOpportunity) {
  const replyIds = visibleContributions(state, { kind: "seat", playerId: opportunity.actorId }).flatMap((entry, index) =>
    !entry.mingleKind && entry.windowId === opportunity.windowId && entry.channelId === opportunity.channelId ? [`m${index + 1}`] : []);
  const addressedPlayerIds = [...opportunity.audience];
  return {
    maxBytes: opportunity.maxBytes, replyIds, addressedPlayerIds,
    schema: { oneOf: [
      exactObject({ kind: { type: "string", const: "speech" },
        text: { type: "string", minLength: 1, maxLength: opportunity.maxBytes,
          description: `One concise conversational move. At most ${opportunity.maxBytes} UTF-8 bytes; multibyte characters count as multiple bytes. Aim below the limit.` },
        addressedPlayerId: { type: ["string", "null"], enum: [...addressedPlayerIds, null], description: "Optional direct address within this audience; it does not make speech private." },
        replyTo: { type: ["string", "null"], enum: [...replyIds, null], description: "Null or a supplied message reference from this current conversation only." },
      }),
      exactObject({ kind: { type: "string", const: "pass" } }),
    ] },
  };
}
