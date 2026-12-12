import { describe, expect, test } from "bun:test";
import {
  acceptContribution, assertDirectorState, createDirector, grantTurnMessage, nextOpportunity,
  observeCommunication, observeCurrentChannel, openWindow, proposeTurnMessage, registerAllocation,
  assertCommunicationPhaseMatchesPolicy, communicationOpportunityContract, pendingCommunicationWindow, profiledWindow, serialCommunicationWindows,
  type CommunicationPhase, type CommunicationPhasePolicy,
  type CommunicationDecision, type CommunicationDirectorState, type CommunicationWindowPolicy,
  type ContributionSubmission, type TurnMessageSubmission,
} from "./index";
import { validateValue } from "../schemas";

const roster = ["A", "B", "C", "D", "E", "F"];
const speech = (text = "hello"): CommunicationDecision => ({ kind: "speech", text, addressedPlayerId: null, replyTo: null });
function windowPolicy(id = "lobby", groups: string[][] = [roster], laps = 1): CommunicationWindowPolicy {
  return {
    id, allocationId: id, phase: id, order: [...roster], laps, messageBytes: 320, perSeatBytes: 320 * laps,
    totalBytes: 1920 * laps,
    channels: groups.map((members, index) => ({ id: id + "-" + index, kind: groups.length === 1 ? "lobby" : members.length === 2 ? "whisper" : "group", members: [...members] })),
  };
}
function withWindow(state = createDirector(roster), policy = windowPolicy()): CommunicationDirectorState {
  return openWindow(registerAllocation(state, {
    id: policy.allocationId, maxTurns: policy.order.length * policy.laps, maxBytes: policy.totalBytes,
    perSeatTurns: policy.laps, perSeatBytes: policy.perSeatBytes, messageBytes: policy.messageBytes,
  }), policy);
}
function inputFor(state: CommunicationDirectorState, windowId: string, decision: CommunicationDecision): ContributionSubmission {
  const next = nextOpportunity(state, windowId)!;
  return { opportunityId: next.id, actorId: next.actorId, submissionId: "submission:" + next.id, decision };
}
function speak(state: CommunicationDirectorState, windowId: string, decision: CommunicationDecision = speech()) {
  return acceptContribution(state, inputFor(state, windowId, decision));
}
function finish(state: CommunicationDirectorState, windowId: string, decision: CommunicationDecision = speech()) {
  let next = state;
  while (nextOpportunity(next, windowId)) next = speak(next, windowId, decision);
  assertDirectorState(next);
  return next;
}
function grant(state: CommunicationDirectorState, actorId: string, opportunityId: string, allocationId = "messages") {
  return grantTurnMessage(state, { id: "grant:" + opportunityId, opportunityId, actorId, allocationId,
    allowedRecipientIds: roster.filter((id) => id !== actorId), defaultAudience: [...roster], defaultIsPublic: true });
}
function attachment(actorId = "A", opportunityId = "action:1"): TurnMessageSubmission {
  return { grantId: "grant:" + opportunityId, opportunityId, actorId, submissionId: "submit:" + opportunityId,
    actionDigest: "sha256:action", message: { recipientId: "B", text: "A bounded whisper" } };
}
function messages() {
  return registerAllocation(createDirector(roster), { id: "messages", maxTurns: 3, maxBytes: 960, perSeatTurns: 2, perSeatBytes: 640, messageBytes: 320 });
}

describe("House communication director", () => {
  test("the exact turn contract exposes only current-channel reply refs and permitted addresses", () => {
    let state = finish(withWindow(), "lobby");
    const privatePolicy = { ...windowPolicy("private", [["A", "B", "C"], ["D", "E", "F"]], 2), order: ["A", "D", "B", "E", "C", "F"] };
    state = withWindow(state, privatePolicy);
    expect(communicationOpportunityContract(state, nextOpportunity(state, "private")!).replyIds).toEqual([]);
    state = speak(state, "private", speech("A private message"));
    state = speak(state, "private", speech("Another group, invisible to B"));
    const opportunity = nextOpportunity(state, "private")!;
    expect(opportunity.actorId).toBe("B");
    const contract = communicationOpportunityContract(state, opportunity);
    expect(contract.replyIds).toEqual(["m7"]);
    expect(contract.addressedPlayerIds).toEqual(["A", "B", "C"]);
    expect(() => validateValue(contract.schema, { ...speech("answer"), replyTo: "m7", addressedPlayerId: "A" })).not.toThrow();
    expect(() => validateValue(contract.schema, { ...speech("answer"), replyTo: "m1" })).toThrow();
    expect(() => validateValue(contract.schema, { ...speech("answer"), addressedPlayerId: "D" })).toThrow();
    expect(() => validateValue(contract.schema, speech("a".repeat(321)))).toThrow();
    expect(JSON.stringify(contract)).not.toContain("invisible to B");
  });
  test("strict envelopes reject invented fields and policies cannot overlap members", () => {
    const state = withWindow();
    const input = inputFor(state, "lobby", speech());
    expect(() => acceptContribution(state, { ...input, decision: { ...input.decision, note: "secret" } })).toThrow("envelope");
    expect(() => openWindow(createDirector(roster), { ...windowPolicy(), channels: [
      { id: "a", kind: "group", members: ["A", "B", "C"] }, { id: "b", kind: "group", members: ["A", "E", "F"] },
    ] })).toThrow("partition");
    expect(() => assertDirectorState({ ...state, surprise: true })).toThrow("checkpoint schema");
  });

  test("one rotated lobby lap charges exact original UTF-8 text and never rewrites it", () => {
    let state = withWindow(undefined, { ...windowPolicy(), order: ["C", "D", "E", "F", "A", "B"] });
    expect(nextOpportunity(state, "lobby")?.actorId).toBe("C");
    const initial = JSON.stringify(state);
    expect(() => speak(state, "lobby", speech("🙂".repeat(81)))).toThrow("320 UTF-8");
    expect(JSON.stringify(state)).toBe(initial);
    state = speak(state, "lobby", speech("🙂".repeat(80)));
    expect(state.contributions[0]?.bytes).toBe(320);
    state = speak(state, "lobby", speech("  hi  "));
    expect(observeCommunication(state, { kind: "public" })[1]?.text).toBe("  hi  ");
    expect(state.allocations[0]?.bytes).toBe(326);
    state = finish(state, "lobby");
    expect(state.windows[0]?.turns).toBe(6);
    expect(nextOpportunity(state, "lobby")).toBeNull();
  });

  test("all-pass closes a channel independently with no visible pass entry", () => {
    let state = withWindow(undefined, windowPolicy("bargaining", [["A", "C", "E"], ["B", "D", "F"]], 2));
    const spoken: string[] = [];
    while (nextOpportunity(state, "bargaining")) {
      const actor = nextOpportunity(state, "bargaining")!.actorId;
      const decision = ["A", "C", "E"].includes(actor) ? { kind: "pass" } as const : speech(actor);
      spoken.push(actor);
      state = speak(state, "bargaining", decision);
    }
    expect(spoken).toEqual(["A", "B", "C", "D", "E", "F", "B", "D", "F"]);
    expect(state.windows[0]?.turns).toBe(9);
    expect(state.contributions).toHaveLength(6);
    expect(observeCommunication(state, { kind: "seat", playerId: "A" })).toEqual([]);
    expect(observeCommunication(state, { kind: "public" })).toEqual([]);
    assertDirectorState(state);
  });

  test("speech resets pass-since-speech before later all-pass closure", () => {
    const pair = ["A", "B"];
    const policy = { ...windowPolicy("pair", [pair], 4), order: pair, channels: [{ id: "pair", kind: "whisper" as const, members: pair }] };
    let state = withWindow(undefined, policy);
    state = speak(state, "pair", { kind: "pass" });
    state = speak(state, "pair", speech());
    state = speak(state, "pair", { kind: "pass" });
    expect(nextOpportunity(state, "pair")?.actorId).toBe("B");
    state = speak(state, "pair", { kind: "pass" });
    expect(nextOpportunity(state, "pair")).toBeNull();
    expect(state.windows[0]?.turns).toBe(4);
  });

  test("directed group speech stays group-visible and replies use local spoken references", () => {
    let state = withWindow(undefined, windowPolicy("groups", [["A", "B", "C"], ["D", "E", "F"]], 2));
    state = speak(state, "groups", { kind: "speech", text: "B, deal?", addressedPlayerId: "B", replyTo: null });
    expect(observeCommunication(state, { kind: "seat", playerId: "C" })[0]?.text).toBe("B, deal?");
    expect(observeCommunication(state, { kind: "seat", playerId: "D" })).toEqual([]);
    state = speak(state, "groups", { kind: "speech", text: "Maybe", addressedPlayerId: "A", replyTo: "m1" });
    expect(observeCommunication(state, { kind: "seat", playerId: "B" })[1]?.replyTo).toBe("m1");
    state = speak(state, "groups", { kind: "pass" });
    expect(() => speak(state, "groups", { kind: "speech", text: "leak", addressedPlayerId: "A", replyTo: null })).toThrow("outside this channel");
    expect(() => speak(state, "groups", { kind: "speech", text: "leak", addressedPlayerId: null, replyTo: "m1" })).toThrow("outside this conversation");
  });

  test("public references hide private gaps and later membership grants no old recall", () => {
    let state = finish(withWindow(undefined, windowPolicy("private", [["A", "B"], ["C", "D"], ["E", "F"]], 1)), "private");
    const priorA = observeCommunication(state, { kind: "seat", playerId: "A" });
    expect(priorA.map((m) => m.id)).toEqual(["m1", "m2"]);
    state = finish(withWindow(state, windowPolicy("public")), "public");
    expect(observeCommunication(state, { kind: "public" }).map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
    state = withWindow(state, windowPolicy("regroup", [["A", "C"], ["B", "D"], ["E", "F"]], 1));
    expect(observeCurrentChannel(state, "A")?.members).toEqual(["A", "C"]);
    expect(observeCommunication(state, { kind: "seat", playerId: "A" }).filter((m) => !m.isPublic)).toEqual(priorA);
  });

  test("accepted delivery and recovery debit once; retries and wrong actors debit nothing", () => {
    const state = withWindow();
    const input = inputFor(state, "lobby", speech());
    expect(() => acceptContribution(state, { ...input, actorId: "B" })).toThrow("No matching");
    const accepted = acceptContribution(state, input);
    const restored: unknown = JSON.parse(JSON.stringify(accepted));
    assertDirectorState(restored);
    expect(acceptContribution(restored, input)).toBe(restored);
    expect(restored.allocations[0]?.turns).toBe(1);
    expect(() => acceptContribution(restored, { ...input, decision: speech("different") })).toThrow("reused");
    expect(() => acceptContribution(restored, { ...input, submissionId: "new-duplicate" })).toThrow("No matching");
    expect(nextOpportunity(restored, "lobby")).toEqual(nextOpportunity(accepted, "lobby"));
  });

  test("policy tampering and inconsistent accounting in checkpoints fail", () => {
    const state = speak(withWindow(), "lobby");
    const changedPolicy = structuredClone(state);
    changedPolicy.windows[0]!.policy.laps = 2;
    expect(() => assertDirectorState(changedPolicy)).toThrow("window checkpoint");
    const changedCount = structuredClone(state);
    changedCount.allocations[0]!.turns = 2;
    expect(() => assertDirectorState(changedCount)).toThrow("accounting");
  });

  test("a sealed phase closes each thread before opening the next, with one shared allocation", () => {
    const window = windowPolicy("negotiation", [["A", "C", "E"], ["B", "D", "F"]], 2);
    const phase: CommunicationPhase = { kind: "communication", phaseId: window.id, policyId: "bargain", windows: serialCommunicationWindows(window) };
    const policy: CommunicationPhasePolicy = { id: "bargain", maxOccurrences: 1, windows: [{ kind: "group", profile: "short" }, { kind: "group", profile: "short" }] };
    assertCommunicationPhaseMatchesPolicy(phase, policy, roster);
    const [first, second] = phase.windows;
    let state = createDirector(roster);
    expect(pendingCommunicationWindow(state, phase)).toEqual(first);
    state = openWindow(registerAllocation(state, first!.allocation), first!.window);
    state = speak(state, first!.window.id, speech("The first thread."));
    expect(nextOpportunity(state, first!.window.id)?.actorId).toBe("C");
    expect(observeCurrentChannel(state, "B")).toBeNull();
    expect(observeCommunication(state, { kind: "seat", playerId: "B" })).toEqual([]);
    expect(() => openWindow(state, second!.window)).toThrow("remains open");
    expect(() => pendingCommunicationWindow(state, { ...phase, windows: [second!, first!] })).toThrow("changed after opening");
    state = finish(state, first!.window.id);
    expect(pendingCommunicationWindow(state, phase)).toEqual(second);
    state = finish(openWindow(state, second!.window), second!.window.id);
    expect(pendingCommunicationWindow(state, phase)).toBeUndefined();
    expect(state.allocations.map(entry => entry.turns)).toEqual([12]);
    const tampered = { ...phase, windows: phase.windows.map(item => ({ ...item, allocation: { ...item.allocation, maxTurns: 13 } })) };
    expect(() => assertCommunicationPhaseMatchesPolicy(tampered, policy, roster)).toThrow("exceeds");
  });

  test("partial lobbies cannot mark a conversation visible to unrelated seats, and exhausted speakers are skipped", () => {
    const partial = { ...windowPolicy(), order: ["A", "B"], channels: [{ id: "lobby", kind: "lobby" as const, members: ["A", "B"] }] };
    expect(() => withWindow(undefined, partial)).toThrow("partition");
    let state = withWindow(undefined, { ...windowPolicy("limited", [roster], 2), perSeatBytes: 320 });
    state = speak(state, "limited", speech("x".repeat(320)));
    for (let turn = 0; turn < 5; turn++) state = speak(state, "limited");
    expect(nextOpportunity(state, "limited")?.actorId).toBe("B");
    expect(nextOpportunity(state, "limited")?.maxBytes).toBeGreaterThan(0);
  });

  test("Exchange four rounds have exactly 72 maximum communication decisions", () => {
    let state = createDirector(roster);
    for (let round = 1; round <= 4; round++) {
      state = finish(withWindow(state, windowPolicy("lobby:" + round)), "lobby:" + round);
      const groups = round % 2 ? [["A", "B", "C"], ["D", "E", "F"]] : [["A", "B"], ["C", "D"], ["E", "F"]];
      state = finish(withWindow(state, windowPolicy("bargaining:" + round, groups, 2)), "bargaining:" + round);
    }
    expect(state.windows.reduce((sum, w) => sum + w.turns, 0)).toBe(72);
    expect(state.receipts).toHaveLength(72);
  });
});

describe("bounded optional gameplay messages", () => {
  test("one message on every granted turn needs no window and creates no replies", () => {
    let state = messages();
    for (const [i, actorId] of ["A", "B", "A"].entries()) {
      const op = "action:" + i;
      state = grant(state, actorId, op);
      const input = attachment(actorId, op);
      input.message = { recipientId: actorId === "A" ? "B" : "A", text: "hello" };
      state = proposeTurnMessage(state, input);
    }
    expect(state.windows).toHaveLength(0);
    expect(state.turnGrants).toHaveLength(3);
    expect(state.turnGrants.every((g) => g.consumed)).toBe(true);
    expect(observeCommunication(state, { kind: "seat", playerId: "A" })).toHaveLength(3);
    expect(observeCommunication(state, { kind: "seat", playerId: "C" })).toEqual([]);
    expect(observeCommunication(state, { kind: "public" })).toEqual([]);
    assertDirectorState(state);
  });

  test("null consumes no allowance and cannot later become a message on that turn", () => {
    let state = grant(messages(), "A", "action:1");
    const input = { ...attachment(), message: null };
    state = proposeTurnMessage(state, input);
    expect(state.contributions).toHaveLength(0);
    expect(state.allocations[0]?.turns).toBe(0);
    expect(proposeTurnMessage(state, input)).toBe(state);
    expect(() => proposeTurnMessage(state, { ...attachment(), submissionId: "again" })).toThrow("No matching");
  });

  test("pure proposals let the host reject either part without accepting anything", () => {
    const state = grant(messages(), "A", "action:1");
    const before = JSON.stringify(state);
    expect(() => proposeTurnMessage(state, { ...attachment(), message: { recipientId: "unknown", text: "hi" } })).toThrow("not permitted");
    expect(() => proposeTurnMessage(state, { ...attachment(), message: { recipientId: "B", text: "🙂".repeat(81) } })).toThrow("320 UTF-8");
    const validProposal = proposeTurnMessage(state, attachment());
    // The coordinator discards this proposal if action validation fails.
    expect(validProposal.contributions).toHaveLength(1);
    expect(JSON.stringify(state)).toBe(before);
  });

  test("queries, retries and recipient changes cannot replenish aggregate allocation", () => {
    let state = grant(messages(), "A", "action:1");
    state = proposeTurnMessage(state, attachment());
    state = grant(state, "A", "action:2");
    state = proposeTurnMessage(state, attachment("A", "action:2"));
    state = grant(state, "A", "action:3");
    expect(() => proposeTurnMessage(state, { ...attachment("A", "action:3"), message: { recipientId: "C", text: "more" } })).toThrow("No remaining");
    expect(() => registerAllocation(state, { ...state.allocations[0]!.policy, maxTurns: 20 })).toThrow("redefine");
    expect(registerAllocation(state, state.allocations[0]!.policy).allocations[0]?.turns).toBe(2);
  });

  test("window and attachment share a finite parent allocation", () => {
    const policy = { ...windowPolicy(), allocationId: "shared" };
    let state = registerAllocation(createDirector(roster), { id: "shared", maxTurns: 6, maxBytes: 1920, perSeatTurns: 1, perSeatBytes: 320, messageBytes: 320 });
    state = grant(state, "A", "action:1", "shared");
    state = proposeTurnMessage(state, attachment());
    state = finish(openWindow(state, policy), "lobby");
    expect(state.allocations[0]?.turns).toBe(6);
    expect(state.windows[0]?.turns).toBe(5);
  });

  test("default audience is explicit and public delivery is not inferred from prose", () => {
    const state = grant(messages(), "A", "action:1");
    const accepted = proposeTurnMessage(state, { ...attachment(), message: { recipientId: null, text: "private whisper allegedly" } });
    expect(observeCommunication(accepted, { kind: "public" })).toHaveLength(1);
    expect(accepted.contributions[0]?.audience).toEqual(roster);
    const noDefault = grantTurnMessage(messages(), { id: "grant:action:1", opportunityId: "action:1", actorId: "A", allocationId: "messages", allowedRecipientIds: ["B"], defaultAudience: null, defaultIsPublic: false });
    expect(() => proposeTurnMessage(noDefault, { ...attachment(), message: { recipientId: null, text: "hi" } })).toThrow("needs a recipient");
  });
});

test("authored profile windows give each thread its own allowance and ordered audience", () => {
  const threads = [
    profiledWindow("gallery", "whisper", "single", ["F", "C"], "Agree a price"),
    profiledWindow("hall", "group", "short", ["B", "A", "D", "E"]),
  ];
  const policy: CommunicationPhasePolicy = { id: "trade", maxOccurrences: 1, windows: [
    { kind: "whisper", profile: "single" }, { kind: "group", profile: "short" },
  ] };
  assertCommunicationPhaseMatchesPolicy({ kind: "communication", phaseId: "trade", policyId: "trade", windows: threads }, policy, roster);
  expect(threads.map(thread => [thread.window.order, thread.allocation.id, thread.allocation.maxTurns])).toEqual([
    [["F", "C"], "gallery", 2], [["B", "A", "D", "E"], "hall", 8],
  ]);
});
