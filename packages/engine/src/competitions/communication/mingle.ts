import Ajv from "ajv";
import { hashCanonicalJson } from "@influence/prompt-lab-protocol";
import { currentMingleChoice, groupOf, mingleDecisionSchema, replyChoices, whisperWith, type MingleDecision } from "./mingle-choices";
import { endReason, isCurrentPriority, type MingleInvitation, type MingleNotice, type MingleState } from "./mingle-state";
import { assertMinglePhaseMatchesPolicy, type MinglePhase, type MinglePolicy } from "./phase";
import { CommunicationError, exactObject, idSchema } from "./policy";
import type { CommunicationDirectorState } from "./state";
import { validateText, wasAccepted } from "./transition";

export { mingleDecisionSchema, mingleInstructions, mingleNotices, nextMingleOpportunity, type MingleDecision } from "./mingle-choices";
export interface MingleSubmission {
  opportunityId: string;
  actorId: string;
  submissionId: string;
  decision: MingleDecision;
}
const submissionSchema = exactObject({ opportunityId: idSchema, actorId: idSchema, submissionId: idSchema, decision: mingleDecisionSchema });
const ajv = new Ajv({ strict: true });
function invalid(message: string): never { throw new CommunicationError("invalid_action", message); }

export function openMingle(state: CommunicationDirectorState, phase: MinglePhase, policy: MinglePolicy, seed: string): CommunicationDirectorState {
  assertMinglePhaseMatchesPolicy(phase, policy, state.roster);
  const prior = state.mingle;
  if (prior?.phase.phaseId === phase.phaseId) {
    if (hashCanonicalJson([phase, policy, seed]) !== hashCanonicalJson([prior.phase, prior.policy, prior.seed])) {
      throw new CommunicationError("conflict", "Cannot redefine a Mingle phase");
    }
    return state;
  }
  if (!seed || prior?.endReason === null || state.windows.some(w => !w.closed)) {
    throw new CommunicationError("conflict", "Mingle needs a tie-breaking seed and exclusive use of the floor");
  }
  const waiting = phase.eligible.map(id => ({ id, rank: hashCanonicalJson([seed, phase.phaseId, id]) }))
    .sort((a, b) => a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0).map(item => item.id);
  const groups = policy.start === "shared" ? [{ id: "g1", members: [...phase.eligible] }]
    : phase.eligible.map((id, i) => ({ id: `g${i + 1}`, members: [id] }));
  const next = structuredClone(state);
  const notices = next.mingle?.notices ?? [];
  notices.push({ kind: "opening", audience: [...phase.eligible], messageCount: next.contributions.length });
  next.mingle = {
    phase: structuredClone(phase), policy: structuredClone(policy), seed, groups, whispers: [],
    actions: 0, bytes: 0, waiting, openings: [...waiting], listening: [], bypasses: 0, priority: [],
    pending: null, notices, endReason: null,
  };
  next.revision++;
  return next;
}

/** Evaluate a single decision on a copy. Only the host can commit the resulting events and cursor. */
export function acceptMingle(state: CommunicationDirectorState, input: unknown): CommunicationDirectorState {
  if (!ajv.validate<MingleSubmission>(submissionSchema, input)) invalid("Expected exactly one typed Mingle decision");
  if (wasAccepted(state, input.submissionId, input)) return state;
  const current = currentMingleChoice(state);
  if (!current || input.actorId !== current.actorId || input.opportunityId !== current.id) invalid("No matching Mingle opportunity");
  const next = structuredClone(state);
  const m = next.mingle!;
  const { actorId, decision } = input;
  function notice(event: MingleNotice) {
    m.notices.push({ ...event, messageCount: next.contributions.length });
    m.listening = m.listening.filter(id => !event.audience.includes(id));
  }
  function invite(invitation: MingleInvitation) {
    m.pending = invitation;
    notice({ kind: "invitation", invitation, audience: [invitation.from, invitation.playerId] });
  }
  function move(players: string[], destination?: string) {
    for (const group of m.groups) group.members = group.members.filter(id => !players.includes(id));
    m.groups = m.groups.filter(group => group.members.length);
    let group = m.groups.find(g => g.id === destination);
    if (!group) {
      if (destination) throw new CommunicationError("invalid_state", "Missing Mingle destination");
      // Allocate from visible group history only. Hidden whispers never leave a gap.
      const initial = m.policy.start === "solo" ? m.phase.eligible.length : 1;
      const start = m.notices.findLastIndex(n => n.kind === "opening");
      const created = m.notices.slice(start).filter(n => n.kind === "movement" && n.members.length === n.players.length).length;
      group = { id: `g${initial + created + 1}`, members: [] };
      m.groups.push(group);
    }
    group.members.push(...players);
    // A newly admitted listener did not hear the original exchange. Do not resume
    // an interrupted reply in front of them, even if the group ID is unchanged.
    m.priority = m.priority.filter(entry => entry.channelId !== group.id);
    notice({ kind: "movement", players, groupId: group.id, members: [...group.members], audience: [...m.phase.eligible] });
    return group;
  }

  const p = m.pending;
  if (p && "voters" in p) {
    if (decision.kind !== "vote") invalid("Answer only the current ballot");
    p.answered++;
    if (decision.approve) p.yes++;
    if (p.answered === p.voters.length) {
      m.pending = null;
      notice({ kind: "tally", proposal: p.kind, groupId: p.groupId, playerId: p.playerId, yes: p.yes, no: p.answered - p.yes, audience: [p.from] });
      if (p.yes * 2 > p.answered) {
        if (p.kind === "join") move([p.playerId], p.groupId);
        else invite({ kind: "group", from: p.from, playerId: p.playerId, groupId: p.groupId });
      }
    }
  } else if (p) {
    if (decision.kind !== "reply") invalid("Answer only the current invitation");
    m.pending = null;
    const pair = [p.from, actorId];
    notice({ kind: "response", invitation: p, accepted: decision.accept, audience: pair });
    if (decision.accept) {
      if (p.kind === "group") move([actorId], p.groupId!);
      else {
        const room = p.kind === "breakaway" ? move(pair) : { id: hashCanonicalJson([m.phase.phaseId, current.id]), members: pair };
        if (p.kind === "whisper") m.whispers.push(room);
        m.priority.push({ actorId: p.from, senderId: actorId, channelId: room.id, direct: true });
      }
    }
  } else {
    if (decision.kind === "vote" || decision.kind === "reply") invalid("There is no pending question");
    const oldest = m.waiting.find(id => !m.listening.includes(id));
    m.bypasses = actorId === oldest ? 0 : m.bypasses + 1;
    m.waiting = [...m.waiting.filter(id => id !== actorId), actorId];
    m.openings = m.openings.filter(id => id !== actorId);
    m.priority = m.priority.filter(entry => entry.actorId !== actorId);
    m.actions++;
    const group = groupOf(m, actorId);
    if ("playerId" in decision && (actorId === decision.playerId || !m.phase.eligible.includes(decision.playerId))) {
      invalid("Choose another eligible player");
    }
    switch (decision.kind) {
      case "pass":
        m.listening.push(actorId);
        break;
      case "leave":
        if (group.members.length === 1) invalid("You already have a solo group");
        move([actorId]);
        break;
      case "join":
      case "invite": {
        const target = decision.kind === "join" ? m.groups.find(g => g.id === decision.groupId) : group;
        const playerId = decision.kind === "join" ? actorId : decision.playerId;
        if (!target || target.members.includes(playerId)) invalid("Select a current group the player has not joined");
        m.pending = { kind: decision.kind, from: actorId, playerId, groupId: target.id, voters: [...target.members], answered: 0, yes: 0 };
        m.listening = m.listening.filter(id => !target.members.includes(id));
        break;
      }
      case "breakaway":
      case "whisper":
        if (decision.kind === "whisper" && whisperWith(m, actorId, decision.playerId)) invalid("You already share a whisper");
        invite({ kind: decision.kind, from: actorId, playerId: decision.playerId, groupId: null });
        break;
      case "close_whisper": {
        const thread = whisperWith(m, actorId, decision.playerId);
        if (!thread) invalid("No such open whisper");
        m.whispers = m.whispers.filter(w => w !== thread);
        notice({ kind: "closed", from: actorId, playerId: decision.playerId, audience: [...thread.members] });
        break;
      }
      case "speech":
        speak(next, m, input, decision);
        break;
    }
  }
  m.priority = m.priority.filter(entry => isCurrentPriority(m, entry));
  m.endReason = endReason(m);
  next.receipts.push({ submissionId: input.submissionId, opportunityId: current.id, fingerprint: hashCanonicalJson(input) });
  next.revision++;
  return next;
}

function speak(state: CommunicationDirectorState, m: MingleState, input: MingleSubmission, line: Extract<MingleDecision, { kind: "speech" }>) {
  const { actorId, submissionId, opportunityId } = input;
  const room = line.whisperTo === null ? groupOf(m, actorId) : whisperWith(m, actorId, line.whisperTo);
  if (!room || room.members.length < 2) invalid("Choose an open conversation with another player");
  const addressed = line.addressedPlayerId;
  if (addressed !== null && (addressed === actorId || !room.members.includes(addressed))) invalid("Address another current participant");
  const reply = line.replyTo === null ? null : replyChoices(state, actorId, room).find(r => r.ref === line.replyTo);
  if (reply === undefined) invalid("Choose a listed reply reference in this conversation");
  const bytes = validateText(line.text, m.policy.messageBytes);
  m.bytes += bytes;
  const mingleKind = line.whisperTo === null ? "group" : "whisper";
  state.contributions.push({
    id: hashCanonicalJson({ submissionId, opportunityId }), kind: "speech", opportunityId, actorId,
    windowId: m.phase.phaseId, channelId: room.id, mingleKind, grantId: null,
    audience: [...room.members], isPublic: mingleKind === "group" && room.members.length === state.roster.length,
    text: line.text, addressedPlayerId: addressed, replyToContributionId: reply?.id ?? null, bytes,
  });
  m.listening = m.listening.filter(id => !room.members.includes(id));
  const direct = addressed ?? line.whisperTo;
  const recipient = direct ?? m.waiting.find(id => id !== actorId && room.members.includes(id))!;
  m.priority.push({ actorId: recipient, senderId: actorId, channelId: room.id, direct: direct !== null });
}
