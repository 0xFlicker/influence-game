import { describe, expect, test } from "bun:test";
import { cutSource } from "../house-cuts/source";
import { cutInfluenceFixture, cutWerewolfFixture, cutFixtureReports } from "../house-cuts/fixtures";
import { influenceCutSource } from "../house-cuts/influence-source";
import { werewolfCutSource } from "../house-cuts/werewolf-source";
import { completedWerewolfResultsFixture } from "../fixtures/werewolf-results";

test("Mystery discovery excludes post-outcome retrospective evidence while Omniscient retains its exact chapter", async () => {
  const events = await completedWerewolfResultsFixture("village", "rt10-cut");
  const mystery = werewolfCutSource(events, "rt10-cut", "mystery"), omni = werewolfCutSource(events, "rt10-cut", "omniscient");
  expect(mystery.evidence.some(entry => entry.group === "retrospective")).toBeFalse();
  expect(omni.evidence.filter(entry => entry.group === "retrospective")).toHaveLength(6);
  expect(omni.evidence.filter(entry => entry.group === "retrospective").every(entry => entry.label === "Retrospective" && entry.replayHref?.includes("cursor="))).toBeTrue();
});
import { CUT_DISCOVERY_LIMITS, discoverCuts, editCutSelection, planCutDiscovery, validateCutProposals, type CutWindow, type CutProposalBatch } from "../house-cuts/editorial";
import { renderCutReview } from "../house-cuts/review-html";
import { projectWerewolfWatch } from "../werewolf/watch";
import { Phase, PlayerStatus } from "../types";
import type { CanonicalGameEvent } from "../canonical-events";
import type { InfluenceCutDialogueEntry } from "../house-cuts/influence-source";

const input = cutInfluenceFixture();
const source = influenceCutSource(input.events, input.dialogue, "fixture-influence");
const limits = { maxCalls: 100, maxInputBytesPerCall: 32_000, maxOutputTokensPerCall: 4_000 };
const window = planCutDiscovery(source, limits).windows[0]!;
const batch = (w: CutWindow = window): CutProposalBatch => ({ sourceHash: w.sourceHash, windowId: w.id, candidates: [{ id: "warm-audit", title: "A warm audit", context: "Trust meets a question.", angle: "An affectionate contradiction.", payoff: null,
  sourceRefs: w.evidence.slice(0, 2).map(e => e.id),
  quotes: w.evidence.slice(0, 2).map(e => ({ sourceRef: e.id, excerpt: e.content.kind === "dialogue" ? e.content.text : "" })), rationale: "A standalone exchange." }] });

 test("Influence adapter strips private fields and refuses guessed identity/replay positions", () => {
  const withSecrets = input.dialogue.map(e => ({ ...e, thinking: "PRIVATE_THINKING", reasoningContext: "RAW_REASONING" }));
  withSecrets.push({ ...withSecrets[0]!, scope: "thinking", text: "HIDDEN" });
  const projected = influenceCutSource(input.events, withSecrets, "fixture-influence");
  expect(JSON.stringify(projected)).not.toMatch(/PRIVATE_THINKING|RAW_REASONING|HIDDEN/);
  expect(projected.evidence[0]!.replayHref).toBeNull();
  expect(() => influenceCutSource(input.events, [{ ...input.dialogue[0]!, speakerPlayerId: undefined }], "fixture")).toThrow("stable speaker");
  expect(() => influenceCutSource(input.events.slice(1), input.dialogue, "fixture")).toThrow();
  expect(() => influenceCutSource(input.events.slice(0, input.events.findIndex(e => e.type === "jury.winner_determined")), [], "fixture")).toThrow("complete");
  const changed = structuredClone(input.dialogue); changed[0]!.text += "!";
  expect(influenceCutSource(input.events, changed, "fixture-influence").hash).not.toBe(source.hash);
 });

 test("Influence adapter resolves exact verified moment links for durable Lobby, formal speech, and format decision speech", () => {
  const roundStart = input.events.find(e => e.type === "round.started" && e.round === 1);
  expect(roundStart).toBeDefined();
  const durableLobby = [
    { ...input.dialogue[0]!, entrySequence: 366, firstDurableEventSequence: roundStart!.sequence, text: "Earlier lobby remark." },
    { ...input.dialogue[0]!, entrySequence: 367, firstDurableEventSequence: roundStart!.sequence, text: "I heard Maya planned to vote me." },
    { ...input.dialogue[1]!, entrySequence: 368, firstDurableEventSequence: roundStart!.sequence, text: "Let us ask directly." },
    { ...input.dialogue[0]!, entrySequence: 369, firstDurableEventSequence: null, text: "Historical unanchored remark." },
    { ...input.dialogue[0]!, entrySequence: 370, firstDurableEventSequence: 999999, text: "Unverified out-of-range sequence." },
  ];
  const projected = influenceCutSource(input.events, durableLobby, "fixture-influence", { gameKernel: "format" });
  expect(projected.evidence.find(e => e.id === "i:dialogue:366")?.replayHref)
    .toBe(`/games/fixture-influence/replay/${roundStart!.sequence}?cue=classic%3A366%3Adone`);
  expect(projected.evidence.find(e => e.id === "i:dialogue:367")?.replayHref)
    .toBe(`/games/fixture-influence/replay/${roundStart!.sequence}?cue=classic%3A367%3Adone`);
  expect(projected.evidence.find(e => e.id === "i:dialogue:368")?.replayHref)
    .toBe(`/games/fixture-influence/replay/${roundStart!.sequence}?cue=classic%3A368%3Adone`);
  expect(projected.evidence.find(e => e.id === "i:dialogue:369")?.replayHref).toBeNull();
  expect(projected.evidence.find(e => e.id === "i:dialogue:370")?.replayHref).toBeNull();

  // Format-kernel decisionSpeech (e.g. format-tiebreak), farewell, and unattached FORMAT_RESOLVE dialogue.
  const roster = input.events.find(e => e.type === "game.roster_initialized")!;
  const winner = input.events.find(e => e.type === "jury.winner_determined")!;
  const gameId = roster.gameId;
  const tiebreakerId = input.dialogue[0]!.speakerPlayerId!;
  const eliminatedId = input.dialogue[1]!.speakerPlayerId!;
  const formatResolved: import("../canonical-events").CanonicalGameEvent = {
    gameId,
    sequence: 2,
    round: 1,
    phase: "FORMAT_RESOLVE" as typeof input.dialogue[0]["phase"],
    timestamp: roster.timestamp,
    visibility: "public",
    source: "engine",
    payloadVersion: 2,
    sourcePointers: [],
    type: "format.resolved",
    payload: {
      formatId: "save_or_eliminate",
      empoweredId: tiebreakerId,
      eliminatedId,
      tiebreakerId,
      tiedPlayerIds: [eliminatedId],
      resolutionKind: "clear",
      aggregate: { capability: "sealed_polarity", savesReceived: {}, eliminateReceived: {}, nets: {} },
    },
  };
  const twoNamesPlea: import("../canonical-events").CanonicalGameEvent = {
    gameId,
    sequence: 3,
    round: 1,
    phase: "FORMAT_RESOLVE" as typeof input.dialogue[0]["phase"],
    timestamp: roster.timestamp,
    visibility: "public",
    source: "engine",
    payloadVersion: 1,
    sourcePointers: [],
    type: "format.two_names_plea_recorded",
    payload: {
      speakerId: eliminatedId,
      ordinal: 1,
      status: "accepted",
      text: "Keep me in the room.",
      absenceReason: null,
    },
  };
  const formalSpeech: import("../canonical-events").CanonicalGameEvent = {
    gameId,
    sequence: 4,
    round: 1,
    phase: "PLEA" as typeof input.dialogue[0]["phase"],
    timestamp: roster.timestamp,
    visibility: "public",
    source: "engine",
    payloadVersion: 1,
    sourcePointers: [{ kind: "transcript_entry", actorId: tiebreakerId, sequence: 160 }],
    type: "endgame.speech_recorded",
    payload: {
      speechKind: "plea",
      playerId: tiebreakerId,
      text: "My formal plea.",
      provenance: "agent",
      correlationKey: "endgame:plea:1:PLEA:lilith-voss",
    },
  };
  const minimalFormatEvents = [
    roster,
    formatResolved,
    twoNamesPlea,
    formalSpeech,
    { ...winner, sequence: 5, round: 1 },
  ];
  const formatSpeech = influenceCutSource(minimalFormatEvents, [{
    ...input.dialogue[0]!,
    round: 1,
    phase: "FORMAT_RESOLVE" as typeof input.dialogue[0]["phase"],
    entrySequence: 145,
    firstDurableEventSequence: 2,
    dialogueContext: { version: 1, decisionSpeech: { action: "format-tiebreak", actorId: tiebreakerId } },
  }, {
    ...input.dialogue[1]!,
    round: 1,
    phase: "FORMAT_RESOLVE" as typeof input.dialogue[1]["phase"],
    entrySequence: 148,
    firstDurableEventSequence: 3,
    text: "Keep me in the room.",
  }, {
    ...input.dialogue[1]!,
    round: 1,
    phase: "FORMAT_RESOLVE" as typeof input.dialogue[1]["phase"],
    entrySequence: 150,
    firstDurableEventSequence: 2,
    dialogueContext: { version: 1, presentationPurpose: "farewell" },
  }, {
    ...input.dialogue[0]!,
    round: 1,
    phase: "FORMAT_RESOLVE" as typeof input.dialogue[0]["phase"],
    entrySequence: 151,
    firstDurableEventSequence: 2,
  }, {
    ...input.dialogue[0]!,
    round: 1,
    phase: "PLEA" as typeof input.dialogue[0]["phase"],
    entrySequence: 160,
    firstDurableEventSequence: 4,
    text: "My formal plea.",
  }], "fixture-influence", { gameKernel: "format" });
  expect(formatSpeech.evidence.find(e => e.id === "i:dialogue:145")?.replayHref)
    .toBe(`/games/fixture-influence/replay/2?cue=${encodeURIComponent(`${gameId}:2:tiebreak`)}`);
  expect(formatSpeech.evidence.find(e => e.id === "i:dialogue:148")?.replayHref)
    .toBe(`/games/fixture-influence/replay/3?cue=${encodeURIComponent(`${gameId}:3:two-names-plea-1`)}`);
  expect(formatSpeech.evidence.find(e => e.id === "i:dialogue:150")?.replayHref)
    .toBe("/games/fixture-influence/replay/2?cue=classic%3A150%3Adone");
  // Non-farewell FORMAT_RESOLVE public dialogue without a matching Two Names plea is not rendered as a classic cue.
  expect(formatSpeech.evidence.find(e => e.id === "i:dialogue:151")?.replayHref).toBeNull();
  // Formal speech with transcript_entry pointer keeps its canonical sequence link.
  expect(formatSpeech.evidence.find(e => e.id === "i:dialogue:160")?.replayHref)
    .toBe("/games/fixture-influence/replay/4");
 });

 test("Werewolf projection keeps pack and resolved secrets out of Mystery, preserves exact cursors", () => {
  const events = cutWerewolfFixture();
  const mystery = werewolfCutSource(events, "fixture", "mystery"), omni = werewolfCutSource(events, "fixture", "omniscient");
  expect(JSON.stringify(mystery)).not.toContain("agree on a target quietly");
  expect(JSON.stringify(mystery)).not.toMatch(/PRIVATE_THINKING|PRIVATE_STRATEGY|protectedId|attackTargetId|investigation|winnerIds/);
  expect(JSON.stringify(omni)).toContain("agree on a target quietly");
  expect(JSON.stringify(omni)).not.toMatch(/PRIVATE_THINKING|PRIVATE_STRATEGY/);
  expect(mystery.hash).not.toBe(omni.hash);
  // Read replay windows once instead of replaying the full match for every fact.
  const moments = new Map<number, ReturnType<typeof projectWerewolfWatch>["moments"][number]>();
  const lastCursor = Math.max(...mystery.evidence.map(e => e.position));
  for (let cursor = 1; cursor <= lastCursor; cursor += 64) {
    for (const moment of projectWerewolfWatch(events, "mystery", cursor, 64).moments) moments.set(moment.cursor, moment);
  }
  for (const e of mystery.evidence) {
    const moment = moments.get(e.position)!;
    expect(moment.cursor).toBe(e.position);
    expect(e.replayHref).toBe(`/games/fixture/replay?audience=mystery&cursor=${e.position}`);
    if (e.content.kind === "dialogue" && moment.entry.kind === "discussion") expect(e.content.text).toBe(moment.entry.contribution.text!);
  }
  expect(() => werewolfCutSource(events.slice(0, -1), "fixture", "mystery")).toThrow("complete");
  const damaged = structuredClone(events); damaged[2]!.sequence += 1;
  expect(() => werewolfCutSource(damaged, "fixture", "mystery")).toThrow();
 });

 describe("strict candidate acceptance", () => {
  test("one dialogue-led moment with no payoff/alliance/elimination is valid; zero is valid", () => {
    expect(validateCutProposals(batch(), window).candidates).toHaveLength(1);
    expect(validateCutProposals({ ...batch(), candidates: [] }, window).candidates).toHaveLength(0);
  });
  for (const invalid of ["not JSON", "{}", "```json\n{}\n```", {}, { candidates: [] }, { ...batch(), extra: true }]) test(`reject malformed output ${JSON.stringify(invalid).slice(0, 45)}`, () => {
    expect(() => validateCutProposals(invalid, window)).toThrow("Invalid Cut output");
  });
  test("reject foreign references and malformed envelopes", () => {
    for (const mutate of [
      (b: CutProposalBatch) => { b.candidates[0]!.sourceRefs[0] = "another-game"; },
      (b: CutProposalBatch) => { b.candidates[0]!.quotes[0]!.sourceRef = "another-audience"; },
      (b: CutProposalBatch) => { b.sourceHash = "other-audience"; },
      (b: CutProposalBatch) => { b.windowId = "other-window"; },
      (b: CutProposalBatch) => { Object.assign(b.candidates[0]!, { invented: true }); },
      (b: CutProposalBatch) => { Reflect.deleteProperty(b.candidates[0]!, "payoff"); },
    ]) { const value = batch(); mutate(value); expect(() => validateCutProposals(value, window)).toThrow(); }
  });
  test("paraphrases and unordered sources work; invalid cards do not reject valid siblings", () => {
    const value = batch();
    value.candidates[0]!.quotes[0]!.excerpt = "Trust, with a little vote-counting on the side.";
    value.candidates[0]!.sourceRefs.reverse();
    value.candidates.push({ ...value.candidates[0]!, id: "bad", sourceRefs: ["foreign"] });
    const accepted = validateCutProposals(value, window);
    expect(accepted.candidates).toHaveLength(1);
    expect(accepted.candidates[0]!.sourceRefs).toEqual(batch().candidates[0]!.sourceRefs);
    expect(accepted.candidates[0]!.quotes[0]!.excerpt).toContain("vote-counting");
  });
 });

 test("preflight covers every allowed entry or rejects before invoking anything", async () => {
  const plan = planCutDiscovery(source, limits);
  expect(plan.coverage.includedEntries).toBe(source.evidence.length);
  expect(new Set(plan.windows.flatMap(w => w.evidence.map(e => e.id))).size).toBe(source.evidence.length);
  let calls = 0;
  await expect(discoverCuts(source, async () => { calls++; throw new Error("should not run"); }, { ...limits, maxCalls: 1 })).rejects.toThrow("No calls started");
  expect(calls).toBe(0);
  expect(() => planCutDiscovery(source, { ...limits, maxInputBytesPerCall: 2 })).toThrow("input budget");
  const mutated = structuredClone(source); mutated.cast[0]!.name = "Changed";
  expect(() => planCutDiscovery(mutated, limits)).toThrow("snapshot");
  const { hash: _hash, version: _version, ...original } = source;
  expect(() => cutSource({ ...original, evidence: [source.evidence[0]!, source.evidence[0]!] })).toThrow("reference");
 });

 test("runner supplies native schema and semantic validator; malformed value never yields accepted report", async () => {
  await expect(discoverCuts(source, async request => {
    expect(request.model).toBe("openai:gpt-6-luna");
    expect(request.schema.additionalProperties).toBe(false);
    expect(() => request.accept({})).toThrow();
    return { decoded: {}, kind: "fixture", costUsd: 0 };
  }, limits)).rejects.toThrow("Invalid Cut output");
 });

 test("local review allows overlapping stories and validates ranking", async () => {
  const report = await discoverCuts(source, async request => ({ decoded: request.window.id === window.id ? batch(request.window)
    : { sourceHash: request.window.sourceHash, windowId: request.window.id, candidates: [] }, kind: "fixture", costUsd: 0 }), limits);
  expect(editCutSelection(report, []).selected).toHaveLength(0);
  const first = report.candidates[0]!;
  const duplicate = { ...first, key: "alternate", proposal: { ...first.proposal, title: "Another angle" } };
  report.candidates.push(duplicate);
  const selection = editCutSelection(report, [first.key, duplicate.key]);
  expect(selection.selected).toHaveLength(2); expect(selection.rejected).toHaveLength(0);
  expect(() => editCutSelection(report, ["missing"])).toThrow();
  expect(() => editCutSelection(report, [first.key, first.key])).toThrow();
 });

 test("HTML review escapes hostile prose, labels fixtures/costs, includes source context and thin results", async () => {
  const reports = await cutFixtureReports();
  reports[0]!.candidates[0]!.proposal.title = '<script>alert("hi")</script>';
  reports[0]!.candidates[0]!.replayHref = "javascript:alert(1)";
  const html = renderCutReview(reports, [[reports[0]!.candidates[0]!.key], [], [], []]);
  expect(html).toContain("&lt;script&gt;"); expect(html).not.toContain("<script>"); expect(html).not.toContain("javascript:");
  expect(html).toContain("Synthetic fixture preview"); expect(html).toContain("No selected moment");
  expect(html).toContain("Original context"); expect(html).toContain("$0.0000");
  expect(html).toContain("grid-template-columns:1fr");
 });

 test("private pack dialogue changes do not alter Mystery source identity", () => {
  const events = cutWerewolfFixture(), changed = structuredClone(events);
  const pack = changed.find(e => e.type === "werewolf.action_accepted" && e.payload.action === "pack_talk");
  if (!pack || pack.type !== "werewolf.action_accepted" || pack.payload.decision.kind !== "speech") throw new Error("Missing fixture pack speech");
  pack.payload.decision.text = "A different secret conversation.";
  expect(werewolfCutSource(changed, "fixture", "mystery").hash).toBe(werewolfCutSource(events, "fixture", "mystery").hash);
  expect(werewolfCutSource(changed, "fixture", "omniscient").hash).not.toBe(werewolfCutSource(events, "fixture", "omniscient").hash);
 });

 test("night packets connect canonical choices and first morning; doctor saves are audience-safe seeds", () => {
  for (const outcome of ["save", "miss", "no_attack"] as const) {
    const events = cutWerewolfFixture(outcome);
    const omni = werewolfCutSource(events, "night-fixture", "omniscient");
    const mystery = werewolfCutSource(events, "night-fixture", "mystery");
    const packet = planCutDiscovery(omni, limits).windows.find(w => w.evidence[0]?.group === "night:1")!;
    expect(packet).toBeDefined();
    expect(packet.evidence.some(e => e.content.kind === "dialogue" && e.content.text.includes("quietly"))).toBe(true);
    expect(packet.evidence.some(e => e.content.kind === "dialogue" && e.content.text.includes("Who would you actually protect"))).toBe(true);
    expect(packet.evidence.filter(e => e.content.kind === "fact" && "kind" in e.content.value && e.content.value.kind === "night")).toHaveLength(1);
    expect(JSON.stringify(omni).includes('"doctorSave"')).toBe(outcome === "save");
    expect(JSON.stringify(mystery)).not.toMatch(/doctorSave|protectedId|attackTargetId|investigation|agree on a target quietly/);
    expect(new Set(planCutDiscovery(omni, limits).windows.flatMap(w => w.evidence.map(e => e.id))).size).toBe(omni.evidence.length);
    if (outcome === "save") {
      const fact = packet.evidence.find(e => e.content.kind === "fact" && "doctorSave" in e.content.value)!;
      expect(fact.content.kind).toBe("fact");
      if (fact.content.kind !== "fact" || !("doctorSave" in fact.content.value)) throw new Error("Missing save");
      const save = fact.content.value.doctorSave as { doctorId: string; targetId: string };
      expect(fact.participantIds).toContain(save.doctorId);
      expect(fact.participantIds).toContain(save.targetId);
    }
  }
 });

 test("anonymous fact-led Cut is valid without invented dialogue or participants", () => {
  const mystery = werewolfCutSource(cutWerewolfFixture("save"), "night-fixture", "mystery");
  const packet = planCutDiscovery(mystery, limits).windows.find(w => w.evidence[0]?.group === "night:1")!;
  const fact = packet.evidence.find(e => e.content.kind === "fact")!;
  expect(fact.participantIds).toEqual([]);
  const candidate = { ...batch().candidates[0]!, title: "Everyone made it to morning", sourceRefs: [fact.id], quotes: [] };
  expect(validateCutProposals({ sourceHash: packet.sourceHash, windowId: packet.id, candidates: [candidate] }, packet).candidates).toHaveLength(1);
  expect(validateCutProposals({ sourceHash: packet.sourceHash, windowId: packet.id, candidates: [candidate] }, packet).candidates[0]!.quotes).toHaveLength(0);
 });

 test("12-player 10-round Influence game groups into coherent chapter windows well under CUT_DISCOVERY_LIMITS", () => {
  const gameId = "twelve-player-game";
  const timestamp = "2026-11-28T00:00:00.000Z";
  const players = Array.from({ length: 12 }, (_, index) => ({
    id: `p${index + 1}`,
    name: `Player ${index + 1}`,
    status: PlayerStatus.ALIVE,
    shielded: false,
  }));
  const events: CanonicalGameEvent[] = [
    {
      gameId,
      sequence: 1,
      round: 0,
      phase: Phase.INTRODUCTION,
      timestamp,
      visibility: "public",
      source: "engine",
      payloadVersion: 1,
      sourcePointers: [],
      type: "game.roster_initialized",
      payload: { players },
    },
  ];
  const dialogue: InfluenceCutDialogueEntry[] = [];
  let seq = 2;
  let entrySeq = 1;
  const pushDialogue = (round: number, phase: Phase, speakerPlayerId: string, text: string) => {
    dialogue.push({
      entrySequence: entrySeq++,
      round,
      phase,
      timestamp: Date.now(),
      speakerPlayerId,
      from: speakerPlayerId,
      scope: "public",
      text,
    });
  };
  for (const player of players) pushDialogue(0, Phase.INTRODUCTION, player.id, `Hello from ${player.name}.`);
  for (let round = 1; round <= 9; round++) {
    const eliminatedId = players[12 - round]!.id;
    pushDialogue(round, Phase.LOBBY, players[0]!.id, `Round ${round} lobby pitch.`);
    pushDialogue(round, Phase.LOBBY, players[1]!.id, `Round ${round} lobby counter.`);
    if (round === 9) {
      pushDialogue(round, Phase.ACCUSATION, players[0]!.id, "Tribunal accusation.");
      pushDialogue(round, Phase.DEFENSE, eliminatedId, "Tribunal defense.");
      pushDialogue(round, Phase.VOTE, eliminatedId, "Tribunal farewell.");
    } else {
      pushDialogue(round, Phase.FORMAT_PICK, players[0]!.id, `Round ${round} format pick announcement.`);
      pushDialogue(round, Phase.FORMAT_RESOLVE, eliminatedId, `Round ${round} elimination farewell.`);
    }
    events.push({
      gameId,
      sequence: seq++,
      round,
      phase: round === 9 ? Phase.VOTE : Phase.FORMAT_RESOLVE,
      timestamp,
      visibility: "public",
      source: "engine",
      payloadVersion: 1,
      sourcePointers: [],
      type: "player.eliminated",
      payload: {
        playerId: eliminatedId,
        playerName: players[12 - round]!.name,
        eliminatedRound: round,
        juryMember: { playerId: eliminatedId, playerName: players[12 - round]!.name, eliminatedRound: round },
      },
    });
  }
  pushDialogue(10, Phase.OPENING_STATEMENTS, players[0]!.id, "Final opening statement.");
  pushDialogue(10, Phase.JURY_QUESTIONS, players[3]!.id, "Final jury question.");
  pushDialogue(10, Phase.CLOSING_ARGUMENTS, players[1]!.id, "Final closing argument.");
  events.push({
    gameId,
    sequence: seq++,
    round: 10,
    phase: Phase.JURY_VOTE,
    timestamp,
    visibility: "public",
    source: "engine",
    payloadVersion: 1,
    sourcePointers: [],
    type: "jury.winner_determined",
    payload: {
      winnerId: players[0]!.id,
      method: "majority",
      tally: { votes: {} },
      voteCounts: [
        { id: players[0]!.id, name: players[0]!.name, votes: 5 },
        { id: players[1]!.id, name: players[1]!.name, votes: 4 },
      ],
    },
  });
  pushDialogue(10, Phase.RETROSPECTIVE, players[0]!.id, "Postgame reflection.");

  const projected = influenceCutSource(events, dialogue, "twelve-player-slug");
  const plan = planCutDiscovery(projected, CUT_DISCOVERY_LIMITS);
  expect(plan.windows.length).toBeLessThan(CUT_DISCOVERY_LIMITS.maxCalls);
  expect(plan.windows.length).toBe(21);
  expect(plan.coverage.includedEntries).toBe(projected.evidence.length);

  // FORMAT_PICK, FORMAT_RESOLVE dialogue, and player.eliminated stay paired in round:1:resolution.
  const r1Resolution = projected.evidence.filter(e => e.group === "round:1:resolution");
  expect(r1Resolution.some(e => e.content.kind === "dialogue" && e.content.text.includes("format pick"))).toBe(true);
  expect(r1Resolution.some(e => e.content.kind === "dialogue" && e.content.text.includes("farewell"))).toBe(true);
  expect(r1Resolution.some(e => e.content.kind === "fact" && "type" in e.content.value && e.content.value.type === "player.eliminated")).toBe(true);

  // Tribunal accusation, defense, farewell, and elimination stay paired in round:9:tribunal.
  const r9Tribunal = projected.evidence.filter(e => e.group === "round:9:tribunal");
  expect(r9Tribunal).toHaveLength(4);
  expect(r9Tribunal.some(e => e.content.kind === "fact" && "type" in e.content.value && e.content.value.type === "player.eliminated")).toBe(true);

  // Judgment speeches and jury.winner_determined stay paired in round:10:judgment.
  const r10Judgment = projected.evidence.filter(e => e.group === "round:10:judgment");
  expect(r10Judgment).toHaveLength(4);
  expect(r10Judgment.some(e => e.content.kind === "fact" && "type" in e.content.value && e.content.value.type === "jury.winner_determined")).toBe(true);
 });

 test("planCutDiscovery auto-chunks oversized non-Mystery groups while preserving strict Mystery and single-entry limits", () => {
  const { hash: _h, version: _v, ...base } = source;
  const manyEntries = Array.from({ length: 18 }, (_, i) => ({
    id: `i:dialogue:${i + 1}`,
    group: "round:1:lobby",
    label: "Round 1",
    position: i + 1,
    participantIds: [source.cast[0]!.id],
    replayHref: null,
    content: { kind: "dialogue" as const, speakerId: source.cast[0]!.id, text: `Turn ${i + 1}: ${"strategy ".repeat(60)}` },
  }));
  const largePublic = cutSource({ ...base, evidence: manyEntries });
  const tightLimits = { maxCalls: 20, maxInputBytesPerCall: 8_000, maxOutputTokensPerCall: 4_000 };
  const plan = planCutDiscovery(largePublic, tightLimits);
  expect(plan.windows.length).toBeGreaterThan(1);
  expect(plan.coverage.includedEntries).toBe(manyEntries.length);
  expect(plan.windows.flatMap(w => w.evidence.map(e => e.id))).toEqual(manyEntries.map(e => e.id));

  // A single entry exceeding the per-call input budget still fails closed.
  const hugeEntry = cutSource({
    ...base,
    evidence: [{ ...manyEntries[0]!, content: { kind: "dialogue", speakerId: source.cast[0]!.id, text: "x".repeat(9_000) } }],
  });
  expect(() => planCutDiscovery(hugeEntry, tightLimits)).toThrow("Discovery group exceeds input budget");

  // Mystery audience never splits across a group boundary.
  const mysteryEvents = cutWerewolfFixture();
  const mysterySource = werewolfCutSource(mysteryEvents, "fixture", "mystery");
  const mysteryGroups = new Map<string, number>();
  for (const e of mysterySource.evidence) mysteryGroups.set(e.group, (mysteryGroups.get(e.group) ?? 0) + 1);
  const largestGroup = [...mysteryGroups.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  const mysteryGroupBytes = Buffer.byteLength(JSON.stringify(mysterySource.evidence.filter(e => e.group === largestGroup)));
  expect(() => planCutDiscovery(mysterySource, { maxCalls: 64, maxInputBytesPerCall: Math.max(100, mysteryGroupBytes), maxOutputTokensPerCall: 4_000 }))
    .toThrow("Discovery group exceeds input budget");
 });
