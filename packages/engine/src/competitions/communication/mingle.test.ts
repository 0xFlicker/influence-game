import { describe, expect, test } from "bun:test";
import {
  acceptContribution, acceptMingle, assertDirectorState, communicationOpportunityContract, createDirector, mingleNotices,
  nextMingleOpportunity, nextOpportunity, observeCommunication, openMingle, openWindow, profiledWindow, registerAllocation,
  type CommunicationDirectorState, type MingleDecision, type MinglePhase, type MinglePolicy,
} from "./index";
import { assertConcreteSchema } from "../schemas";
import { nativeCompetitionSchema } from "../provider-schema";

const yes = { kind: "vote", approve: true } as const;
const no = { kind: "vote", approve: false } as const;
const accept = { kind: "reply", accept: true } as const;
const decline = { kind: "reply", accept: false } as const;
const pass = { kind: "pass" } as const;
const say = (text: string, addressedPlayerId: string | null = null, whisperTo: string | null = null, replyTo: string | null = null) =>
  ({ kind: "speech", text, addressedPlayerId, whisperTo, replyTo } as const);
const policy: MinglePolicy = { kind: "mingle", id: "talk", maxOccurrences: 2, start: "shared", maxActions: 24, totalBytes: 3840, messageBytes: 320 };
const roster = ["p1", "p2", "p3", "p4"];
const phase: MinglePhase = { kind: "mingle", phaseId: "trade", policyId: policy.id, eligible: roster };
const visible = (state: CommunicationDirectorState, playerId: string) => observeCommunication(state, { kind: "seat", playerId });

/** Exercise real checkpoint round trips after every event, including free choices. */
function play(count = 4, limits: Partial<MinglePolicy> = {}, all = count) {
  let state = openMingle(createDirector(roster.slice(0, all)), { ...phase, eligible: roster.slice(0, count) }, { ...policy, ...limits }, "seed");
  const [a, b, c, d] = state.mingle!.waiting;
  function next() { return nextMingleOpportunity(state)!; }
  function input(decision: MingleDecision) {
    return { actorId: next().actorId, opportunityId: next().id, submissionId: `choice${state.revision}`, decision };
  }
  function act(decision: MingleDecision, actor = next().actorId) {
    expect(next().actorId).toBe(actor);
    const proposal = input(decision);
    const accepted = acceptMingle(state, proposal);
    state = JSON.parse(JSON.stringify(accepted));
    assertDirectorState(state);
    expect(acceptMingle(state, proposal)).toBe(state);
    return state;
  }
  return { a: a!, b: b!, c: c!, d: d!, next, input, act, get state() { return state; }, get m() { return state.mingle!; } };
}

describe("Mingle director", () => {
  test("seals the start, roster, tie order and both opening reserves", () => {
    const t = play();
    expect(t.m.groups).toEqual([{ id: "g1", members: roster }]);
    expect(t.m.waiting).toEqual(play().m.waiting);
    expect(t.next().actorId).toBe(t.a);
    expect(openMingle(t.state, phase, policy, "seed")).toBe(t.state);
    expect(() => openMingle(t.state, phase, policy, "other")).toThrow("redefine");
    expect(() => play(4, { maxActions: 3 })).toThrow("opening");
    expect(() => play(4, { totalBytes: 1279 })).toThrow("opening");
    expect(() => openMingle(t.state, { ...phase, phaseId: "other" }, policy, "seed")).toThrow("exclusive");
    const { allocation, window } = profiledWindow("other", "group", "short", roster);
    expect(() => openWindow(registerAllocation(t.state, allocation), window)).toThrow("remains open");
    const partial = play(2, {}, 3);
    partial.act(say("only here"));
    expect(observeCommunication(partial.state, { kind: "public" })).toEqual([]);
    expect(visible(partial.state, "p3")).toEqual([]);
    expect(partial.next().instructions).not.toContain("p3");
  });

  test("stable exact schema and legal current choices reject malformed, stale and out-of-scope submissions", () => {
    const { next, state, input, a, b, act } = play(3);
    const schema = next().schema;
    assertConcreteSchema(nativeCompetitionSchema(schema));
    const offer = input({ kind: "whisper", playerId: b });
    for (const decision of ["nonsense", null, {}, { kind: "speech" }, { ...pass, text: "ignore" }, { kind: "vote", approve: "no" },
      { kind: "invite", playerId: b }, { kind: "join", groupId: "g1" }, { kind: "breakaway", playerId: "p4" },
      { kind: "close_whisper", playerId: b }, say("wrong", a), say("secret", null, b), say("blank", b, null, "m1"),
      say("  "), yes, accept]) {
      expect(() => acceptMingle(state, { ...offer, decision })).toThrow();
    }
    expect(() => acceptMingle(state, { ...offer, actorId: b })).toThrow("opportunity");
    const pending = act(offer.decision);
    expect(next().schema).toEqual(schema);
    expect(JSON.parse(next().instructions).chooseOne).toEqual({ reply: { kind: "whisper", from: a, playerId: b, groupId: null } });
    expect(() => acceptMingle(pending, input(pass))).toThrow("invitation");
    expect(() => acceptMingle(pending, { ...offer, decision: pass })).toThrow("identity");
    expect(() => acceptMingle(pending, { ...offer, submissionId: "retry" })).toThrow("opportunity");
    expect(state.mingle!.actions).toBe(0);
  });

  test("breakaway, directed dialogue, a forced opening across rooms and the interrupted reply", () => {
    const t = play();
    const { a, b, c, d, act } = t;
    act({ kind: "breakaway", playerId: d }, a);
    expect(mingleNotices(t.state, b)).toEqual([]);
    act(accept, d);
    expect(t.m.openings).toContain(d);
    expect(t.m.groups).toEqual([{ id: "g1", members: roster.filter(id => id !== a && id !== d) }, { id: "g2", members: [a, d] }]);
    expect(mingleNotices(t.state, b)).toEqual([{ kind: "movement", players: [a, d], groupId: "g2", members: [a, d], afterMessages: 0, mingleNumber: 1 }]);
    act(say("What do I get?", d), a);
    act(say("The key.", a, null, "m1"), d);
    act(say("Agreed?", d), a);
    act(say("Who needs a spare?"), b);
    act(say("Deal."), d);
    expect(visible(t.state, c).map(line => line.text)).toEqual(["Who needs a spare?"]);
    expect(visible(t.state, d).map(line => line.text)).toEqual(["What do I get?", "The key.", "Agreed?", "Deal."]);
    expect(visible(t.state, a)[1]?.replyTo).toBe("m1");
    expect(t.next().actorId).toBe(c);
    expect(t.m.actions).toBe(6);
    expect(t.state.receipts).toHaveLength(7);
  });

  test("UTF-8 accounting preserves an unopened seat even against a direct address", () => {
    const t = play(3, { messageBytes: 8, totalBytes: 24 });
    const { a, b, c, act } = t;
    expect(() => act(say("🙂🙂x"))).toThrow("9");
    act(say("🙂🙂", b), a);
    act(say("🙂🙂", a), b);
    expect(t.next().instructions).not.toContain("totalBytes");
    act(say("✓"), c);
    expect(t.m.bytes).toBe(19);
    expect(t.m.endReason).toBe("speech");
    expect(t.next()).toBeUndefined();
  });

  test("an interrupted reply goes stale if the waiting speaker gains a new listener", () => {
    const t = play();
    const { a, b, c, d, act } = t;
    act(say("Anyone have a key?", b), a);
    act({ kind: "whisper", playerId: a }, b);
    act(accept, a);
    act(say("Offer", null, a), b);
    act({ kind: "breakaway", playerId: b }, a);
    act(accept, b);
    act(say("Pair only", b), a);
    act({ kind: "join", groupId: "g2" }, c);
    act(yes, a);
    act(yes, b);
    act(pass, d);
    expect(JSON.parse(t.next().instructions).chooseOne.speech.channels[0].replyTo).toEqual([null]);
    act(say("Welcome", c), b);
    expect(visible(t.state, c).map(line => line.text)).toEqual(["Anyone have a key?", "Welcome"]);
  });

  test("all voters decide even on the final action and a tie leaves membership untouched", () => {
    const t = play(3, { maxActions: 3 });
    const { a, b, c, act } = t;
    act({ kind: "breakaway", playerId: b }, a);
    act(accept, b);
    act(pass, b);
    const groups = t.m.groups;
    act({ kind: "join", groupId: "g2" }, c);
    const ballot = t.state;
    expect(t.m.endReason).toBeNull();
    expect(() => act(pass)).toThrow("ballot");
    const other = acceptMingle(ballot, t.input(no));
    act(yes, a);
    expect(t.next().instructions).toEqual(nextMingleOpportunity(other)!.instructions);
    expect(mingleNotices(t.state, b)).toEqual(mingleNotices(other, b));
    act(no, b);
    expect(t.m.groups).toEqual(groups);
    expect(t.m.endReason).toBe("actions");
    expect(t.m.bytes).toBe(0);
    expect(mingleNotices(t.state, c).at(-1)).toEqual({ kind: "tally", proposal: "join", playerId: c, groupId: "g2", yes: 1, no: 1, afterMessages: 0, mingleNumber: 1 });
    expect(mingleNotices(t.state, a).some(event => event.kind === "tally")).toBeFalse();
    expect(t.state.receipts).toHaveLength(6);
  });

  test("a majority-approved group invitation still requires consent after the action ceiling", () => {
    for (const reply of [decline, accept]) {
      const t = play(4, { maxActions: 4 });
      const { a, b, c, d, act } = t;
      act({ kind: "leave" }, a);
      act(pass, b);
      act(pass, c);
      act({ kind: "invite", playerId: a }, d);
      const groups = t.m.groups;
      const voters = groups[0]!.members;
      act(yes, voters[0]);
      act(yes, voters[1]);
      expect(mingleNotices(t.state, a).some(event => event.kind === "invitation")).toBeFalse();
      act(no, voters[2]);
      expect(t.m.groups).toEqual(groups);
      expect(t.next().actorId).toBe(a);
      expect(mingleNotices(t.state, d).find(event => event.kind === "tally")).toMatchObject({ yes: 2, no: 1 });
      act(reply, a);
      expect(t.m.groups).toEqual(reply.accept ? [{ id: "g1", members: [...voters, a] }] : groups);
      expect(t.m.endReason).toBe("actions");
      expect(t.m.actions).toBe(4);
      expect(t.state.receipts).toHaveLength(8);
    }
  });

  test("a successful direct switch freezes each audience, without prior history or later delivery", () => {
    const t = play();
    const { a, b, c, d, act } = t;
    act({ kind: "breakaway", playerId: b }, a);
    act(accept, b);
    act(say("prior", b), a);
    act(pass, b);
    act({ kind: "join", groupId: "g2" }, c);
    act(yes, a);
    act(yes, b);
    act(pass, d);
    expect(() => act(say("this would reveal a reference", c, null, "m1"), a)).toThrow("reply reference");
    act(say("together", c), a);
    act({ kind: "leave" }, c);
    act(say("later"), b);
    expect(visible(t.state, c).map(m => [m.id, m.text, m.audience])).toEqual([["m1", "together", [a, b, c]]]);
    expect(visible(t.state, a).map(m => m.channel?.members)).toEqual([[a, b], [a, b, c], [a, b]]);
    expect(visible(t.state, d)).toEqual([]);
    expect(mingleNotices(t.state, c).at(-1)).toMatchObject({ kind: "movement", afterMessages: 1 });
    expect(mingleNotices(t.state, a).at(-1)).toMatchObject({ kind: "movement", afterMessages: 2 });
  });

  test("a solo start makes everyone joinable and a failed proposal leaves both players in place", () => {
    const t = play(3, { start: "solo" });
    const { a, b, c, act } = t;
    const initial = t.m.groups;
    const groupId = initial.find(group => group.members.includes(b))!.id;
    expect(JSON.parse(t.next().instructions).chooseOne.speech).toBeUndefined();
    expect(() => act({ kind: "leave" })).toThrow("solo");
    expect(() => act(say("nobody"))).toThrow("another player");
    act({ kind: "join", groupId }, a);
    act(no, b);
    act({ kind: "breakaway", playerId: a }, b);
    act(decline, a);
    expect(t.m.groups).toEqual(initial);
    act({ kind: "invite", playerId: b }, c);
    act(no, c);
    expect(t.m.pending).toBeNull();
    expect(t.m.groups).toEqual(initial);
    expect(mingleNotices(t.state, b).find(n => n.kind === "invitation" && n.invitation.kind === "group")).toBeUndefined();
  });

  test("an unrelated private exchange leaves every outsider input unchanged", () => {
    const t = play(3), quiet = play(3);
    const { a, b, c, act } = t;
    act({ kind: "whisper", playerId: b }, a);
    act(accept, b);
    expect(() => act({ kind: "whisper", playerId: b })).toThrow("already");
    act(say("promise", null, b), a);
    act(pass, b);
    quiet.act(pass, a);
    quiet.act(pass, b);
    expect(t.next().actorId).toBe(c);
    expect(t.next().instructions).toEqual(quiet.next().instructions);
    expect(mingleNotices(t.state, c)).toEqual(mingleNotices(quiet.state, c));
    expect(visible(t.state, c)).toEqual([]);
    act({ kind: "leave" }, c);
    quiet.act({ kind: "leave" }, c);
    expect(mingleNotices(t.state, c)).toEqual(mingleNotices(quiet.state, c));
    expect(t.m.groups).toEqual(quiet.m.groups);
    expect(t.m.whispers).toHaveLength(1);
  });

  test("two-player whispers stay private across moves and closing and reopening starts a fresh thread", () => {
    const t = play(2);
    const { a, b, act } = t;
    act({ kind: "whisper", playerId: b }, a);
    act(accept, b);
    act(say("secret", null, b), a);
    act({ kind: "leave" }, b);
    act(say("still here", null, b, "m1"), a);
    act({ kind: "close_whisper", playerId: a }, b);
    expect(() => act(say("stale", null, b))).toThrow("open conversation");
    act({ kind: "whisper", playerId: b }, a);
    act(accept, b);
    expect(() => act(say("stale reply", null, b, "m2"))).toThrow("reply reference");
    act(say("later", null, b), a);
    expect(observeCommunication(t.state, { kind: "public" })).toEqual([]);
    expect(visible(t.state, b).map(c => c.channel?.id)).toEqual(["c1", "c1", "c2"]);
    expect(t.m.bytes).toBe(21);
  });

  test("multiple whispers per player never wake a listening outsider", () => {
    const t = play(4);
    const { a, b, c, d, act } = t;
    act(pass, a);
    act({ kind: "whisper", playerId: c }, b);
    act(accept, c);
    act({ kind: "whisper", playerId: d }, b);
    act(accept, d);
    act(say("private", null, c), b);
    expect(t.m.whispers).toHaveLength(2);
    expect(t.m.listening).toEqual([a]);
    act(pass, c);
    act(pass, d);
    act(pass, b);
    expect(t.m.endReason).toBe("silence");
  });

  test("every proposal can trigger a full ballot and reply without ever exceeding the shared ceiling", () => {
    const t = play(4, { maxActions: 12 });
    t.act({ kind: "leave" });
    while (t.next()) {
      const actor = t.next().actorId;
      const { vote, reply, invite, join } = JSON.parse(t.next().instructions).chooseOne;
      if (vote) t.act(yes);
      else if (reply) t.act(decline);
      else if (actor === t.a) t.act({ kind: "join", groupId: join.groupId[0] });
      else t.act({ kind: "invite", playerId: invite.playerId[0] });
      if (t.m.pending?.kind === "join") {
        for (const voter of t.m.pending.voters) t.act(no, voter);
      }
      expect(t.state.receipts.length).toBeLessThanOrEqual(12 * 5);
    }
    expect(t.m.endReason).toBe("actions");
    expect(t.m.actions).toBe(12);
    expect(t.m.openings).toEqual([]);
    expect(t.m.bytes).toBe(0);
  });

  test("recovery rejects impossible pending ballots, false audiences, and invalid budget accounting", () => {
    const t = play();
    t.act(say("Hello"));
    t.act({ kind: "leave" });
    t.act({ kind: "invite", playerId: t.b });
    const pending = t.m.pending!;
    if (!("voters" in pending)) throw new Error("Expected ballot");
    for (const patch of [{ pending: { ...pending, voters: [t.b] } }, { bytes: 0 }, { groups: [t.m.groups[0]] },
      { waiting: [t.a] }, { endReason: "silence" }]) {
      expect(() => assertDirectorState({ ...t.state, mingle: { ...t.m, ...patch } })).toThrow();
    }
    const bad = structuredClone(t.state);
    bad.contributions[0]!.mingleKind = "whisper";
    expect(() => assertDirectorState(bad)).toThrow("audience");
  });

  test("a final tally survives later phases while unseen events leave no gap in a seat's numbering", () => {
    const t = play(2, { start: "solo", maxActions: 2, maxOccurrences: 3 }, 4);
    t.act(pass, t.a);
    t.act({ kind: "join", groupId: t.m.groups.find(g => g.members.includes(t.a))!.id }, t.b);
    t.act(no, t.a);
    const tally = mingleNotices(t.state, t.b);
    expect(tally).toEqual([expect.objectContaining({ kind: "tally", yes: 0, no: 1, mingleNumber: 1 })]);
    const reopen = (state: CommunicationDirectorState, phaseId: string, eligible: string[]) =>
      openMingle(state, { ...phase, phaseId, eligible }, { ...policy, maxActions: 2, maxOccurrences: 3 }, "seed");
    let state = reopen(t.state, "other", ["p3", "p4"]);
    const take = (decision: MingleDecision) => {
      const next = nextMingleOpportunity(state)!;
      state = acceptMingle(state, { actorId: next.actorId, opportunityId: next.id, submissionId: next.id, decision });
      assertDirectorState(state);
    };
    take(say("hidden"));
    take({ kind: "leave" });
    expect(mingleNotices(state, t.b)).toEqual(tally);
    state = reopen(state, "reunion", [t.b, "p3"]);
    expect(JSON.parse(nextMingleOpportunity(state)!.instructions).mingleNumber).toBe(2);
    take({ kind: "leave" });
    expect(mingleNotices(state, t.b)).toEqual([...tally, expect.objectContaining({ kind: "movement", groupId: "g2", afterMessages: 0, mingleNumber: 2 })]);
    expect(mingleNotices(state, "p3").map(n => [n.mingleNumber, n.afterMessages])).toEqual([[1, 1], [2, 1]]);
    expect(mingleNotices(state, t.a)).toEqual([]);
  });

  test("fixed and dynamic rooms keep references distinct even when IDs coincide", () => {
    const t = play(2, { maxActions: 2 });
    t.act(say("Mingle"));
    t.act(pass);
    const { allocation, window } = profiledWindow("trade", "group", "short", roster.slice(0, 2));
    window.channels[0]!.id = "g1";
    const fixed = openWindow(registerAllocation(t.state, allocation), window);
    const next = nextOpportunity(fixed, window.id)!;
    expect(communicationOpportunityContract(fixed, next).replyIds).toEqual([]);
    const input = { actorId: next.actorId, submissionId: "fixed", opportunityId: next.id, decision: { kind: "speech", text: "fixed", addressedPlayerId: null, replyTo: "m1" } };
    expect(() => acceptContribution(fixed, input)).toThrow("outside this conversation");
    const final = acceptContribution(fixed, { ...input, decision: { ...input.decision, replyTo: null } });
    expect(visible(final, next.actorId).map(m => m.channel?.id)).toEqual(["c1", "c2"]);
    assertDirectorState(final);
  });
});
