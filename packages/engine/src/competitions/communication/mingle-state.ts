import { assertMinglePhaseMatchesPolicy, minglePhaseSchema, minglePolicySchema, type MinglePhase, type MinglePolicy } from "./phase";
import { CommunicationError, countSchema, exactObject, idSchema, idsSchema, nullableIdSchema } from "./policy";
import type { CommunicationDirectorState } from "./state";

export interface MingleRoom { id: string; members: string[] }
export interface MingleBallot {
  kind: "join" | "invite";
  from: string;
  playerId: string;
  groupId: string;
  voters: string[];
  answered: number;
  yes: number;
}
export interface MingleInvitation {
  kind: "group" | "breakaway" | "whisper";
  from: string;
  playerId: string;
  groupId: string | null;
}
export type MingleNotice = { audience: string[] } & (
  | { kind: "opening" }
  | { kind: "movement"; players: string[]; members: string[]; groupId: string }
  | { kind: "tally"; proposal: MingleBallot["kind"]; playerId: string; groupId: string; yes: number; no: number }
  | { kind: "invitation"; invitation: MingleInvitation }
  | { kind: "response"; invitation: MingleInvitation; accepted: boolean }
  | { kind: "closed"; from: string; playerId: string }
);

export interface MingleState {
  phase: MinglePhase;
  policy: MinglePolicy;
  seed: string;
  groups: MingleRoom[];
  whispers: MingleRoom[];
  actions: number;
  bytes: number;
  /** Ordered by last ordinary opportunity. A free vote/reply never moves a player. */
  waiting: string[];
  openings: string[];
  listening: string[];
  bypasses: number;
  priority: { actorId: string; senderId: string; channelId: string; direct: boolean }[];
  pending: MingleBallot | MingleInvitation | null;
  notices: (MingleNotice & { messageCount: number })[];
  endReason: "speech" | "actions" | "silence" | null;
}

const room = exactObject({ id: idSchema, members: { ...idsSchema, minItems: 1 } });
const proposal = { enum: ["join", "invite"] };
const invitation = exactObject({
  kind: { enum: ["group", "breakaway", "whisper"] }, from: idSchema, playerId: idSchema, groupId: nullableIdSchema,
});
const audience = { ...idsSchema, minItems: 1 };
export const mingleStateSchema = exactObject({
  phase: minglePhaseSchema, policy: minglePolicySchema, seed: idSchema,
  groups: { type: "array", items: room }, whispers: { type: "array", items: room },
  actions: countSchema, bytes: countSchema,
  waiting: idsSchema, openings: idsSchema, listening: idsSchema, bypasses: { ...countSchema, maximum: 3 },
  priority: { type: "array", items: exactObject({ actorId: idSchema, senderId: idSchema, channelId: idSchema, direct: { type: "boolean" } }) },
  pending: { oneOf: [
    exactObject({ kind: proposal, from: idSchema, playerId: idSchema, groupId: idSchema, voters: audience, answered: countSchema, yes: countSchema }),
    invitation, { type: "null" },
  ] },
  notices: { type: "array", items: { oneOf: [
    exactObject({ kind: { const: "opening" }, messageCount: countSchema, audience }),
    exactObject({ kind: { const: "movement" }, messageCount: countSchema, audience, players: audience, members: audience, groupId: idSchema }),
    exactObject({ kind: { const: "tally" }, messageCount: countSchema, audience, proposal, playerId: idSchema, groupId: idSchema, yes: countSchema, no: countSchema }),
    exactObject({ kind: { const: "invitation" }, messageCount: countSchema, audience, invitation }),
    exactObject({ kind: { const: "response" }, messageCount: countSchema, audience, invitation, accepted: { type: "boolean" } }),
    exactObject({ kind: { const: "closed" }, messageCount: countSchema, audience, from: idSchema, playerId: idSchema }),
  ] } },
  endReason: { enum: ["speech", "actions", "silence", null] },
});

export function endReason(m: MingleState): MingleState["endReason"] {
  if (m.pending) return null;
  if (m.actions >= m.policy.maxActions) return "actions";
  if (m.policy.totalBytes - m.bytes < m.policy.messageBytes) return "speech";
  return m.listening.length === m.phase.eligible.length ? "silence" : null;
}

export function isCurrentPriority(m: MingleState, entry: MingleState["priority"][number]) {
  const room = m.groups.find(r => r.id === entry.channelId) ?? m.whispers.find(r => r.id === entry.channelId);
  return !!room && room.members.includes(entry.actorId) && room.members.includes(entry.senderId);
}

/** Only an eligible seat's own phase markers count toward its visible history. */
function assertNotices(state: CommunicationDirectorState, m: MingleState) {
  let eligible: string[] = [];
  let position = 0;
  for (const notice of m.notices) {
    if (notice.kind === "opening") eligible = notice.audience;
    if (notice.messageCount < position || notice.messageCount > state.contributions.length
      || notice.audience.some(id => !state.roster.includes(id) || !eligible.includes(id))) {
      throw new CommunicationError("invalid_state", "Invalid Mingle notice audience or ordering");
    }
    position = notice.messageCount;
    if (notice.kind === "opening" || notice.kind === "movement") {
      if (notice.audience.length !== eligible.length) throw new CommunicationError("invalid_state", "Incomplete Mingle directory update");
    } else if (notice.kind === "tally") {
      if (notice.audience.length !== 1 || (notice.proposal === "join" && notice.audience[0] !== notice.playerId)) {
        throw new CommunicationError("invalid_state", "Invalid Mingle tally audience");
      }
    } else {
      const pair = notice.kind === "closed" ? notice : notice.invitation;
      if (notice.audience.length !== 2 || !notice.audience.includes(pair.from) || !notice.audience.includes(pair.playerId)) {
        throw new CommunicationError("invalid_state", "Invalid Mingle invitation audience");
      }
    }
  }
  if (eligible.length !== m.phase.eligible.length || eligible.some(id => !m.phase.eligible.includes(id))) {
    throw new CommunicationError("invalid_state", "Mingle opening does not match its phase");
  }
}

/** The persisted checkpoint must still describe a partition and a resolvable next choice. */
export function assertMingleState(state: CommunicationDirectorState, m: MingleState) {
  assertMinglePhaseMatchesPolicy(m.phase, m.policy, state.roster);
  assertNotices(state, m);
  const eligible = m.phase.eligible;
  const seated = m.groups.flatMap(group => group.members);
  const rooms = [...m.groups, ...m.whispers];
  const pairs = new Set(m.whispers.map(thread => JSON.stringify([...thread.members].sort())));
  const speech = state.contributions.filter(c => c.mingleKind && c.windowId === m.phase.phaseId);
  if (seated.length !== eligible.length || eligible.some(id => !seated.includes(id) || !m.waiting.includes(id))
    || m.waiting.length !== eligible.length || new Set(rooms.map(room => room.id)).size !== rooms.length
    || pairs.size !== m.whispers.length || m.whispers.some(w => w.members.length !== 2 || w.members.some(id => !eligible.includes(id)))
    || m.openings.some(id => !eligible.includes(id) || m.listening.includes(id)) || m.listening.some(id => !eligible.includes(id))
    || m.priority.some(entry => !isCurrentPriority(m, entry))
    || m.actions + m.openings.length > m.policy.maxActions || m.actions + m.openings.length < eligible.length
    || m.bytes + m.openings.length * m.policy.messageBytes > m.policy.totalBytes
    || speech.length > m.actions || speech.reduce((sum, line) => sum + line.bytes, 0) !== m.bytes
    || speech.some(c => c.bytes > m.policy.messageBytes || c.audience.some(id => !eligible.includes(id)))
    || m.endReason !== endReason(m) || (!m.endReason && state.windows.some(w => !w.closed))) {
    throw new CommunicationError("invalid_state", "Inconsistent Mingle membership, scheduling or accounting");
  }
  const p = m.pending;
  if (!p) return;
  const group = m.groups.find(g => g.id === p.groupId);
  if (!eligible.includes(p.from) || !eligible.includes(p.playerId) || (p.from === p.playerId) !== (p.kind === "join")
    || (p.groupId !== null && (!group || group.members.includes(p.playerId) || (p.kind !== "join" && !group.members.includes(p.from))))
    || ("voters" in p && (!group || p.answered >= p.voters.length || p.yes > p.answered
      || p.voters.length !== group.members.length || p.voters.some((id, i) => id !== group.members[i])))
    || (!("voters" in p) && (p.kind === "group") !== !!group)) {
    throw new CommunicationError("invalid_state", "Invalid pending Mingle question");
  }
}
