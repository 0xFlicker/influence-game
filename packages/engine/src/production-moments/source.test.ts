import { expect, test } from "bun:test";
import {
  buildInfluenceProductionSources,
  isInfluenceProductionStoryDialogue,
  type InfluenceProductionFrame,
} from "./influence-source";
import { buildWerewolfProductionSources } from "./werewolf-source";
import { assembleProductionCatalog, selectProductionMoments } from "./index";
import { createFormatKernelViewerScenario } from "../fixtures/format-kernel-viewer";
import { completedWerewolfResultsFixture, werewolfResultsFixture } from "../fixtures/werewolf-results";
import { werewolfThinkingActions } from "../werewolf/thinking";
import { projectWerewolfProductionProvenance, projectWerewolfWatch } from "../werewolf/watch";
import { Phase } from "../types";
import type { ViewerDecisionEvent } from "../viewer-decision-events";
import type { WerewolfWatchMoment } from "../werewolf/watch-contract";

test("silent and unavailable Werewolf discussion evidence never becomes editable playback thinking", async () => {
  const events = await werewolfResultsFixture("saved", "silent-source");
  const base = projectWerewolfWatch(events, "omniscient", 1, 64).moments[0]!;
  const moments: WerewolfWatchMoment[] = [null, "Unavailable speech", "Accepted speech"].map((text, index) => ({
    ...base, cursor: index + 1,
    entry: {kind: "discussion", day: 1, contribution: {thread: 1, openerId: "a", stage: "reply", recipientIds: [], replyToTurn: null, nextSpeakerId: null, turn: index + 1, publicHistoryPosition: index + 1, actorId: "a", text, cue: null, unavailable: index === 1}},
  }));
  const sources = buildWerewolfProductionSources({gameId: "silent-source", audience: "omniscient", moments,
    provenance: moments.map(moment => ({cursor: moment.cursor, eventSequence: moment.cursor})),
    thoughts: moments.map(moment => ({cursor: moment.cursor, eventSequence: moment.cursor, actorId: "a", day: 1, action: "discuss", thinking: `Evidence ${moment.cursor}`})), opening: false});
  const catalog = assembleProductionCatalog({gameId: "silent-source", gameKind: "werewolf", audience: "omniscient", sources});
  expect(catalog.moments.map(moment => moment.kind)).toEqual(["thinking", "speech"]);
  expect(catalog.moments.every(moment => moment.order.anchor === 3)).toBeTrue();
  expect(JSON.stringify(sources)).not.toContain("Evidence 1");
  expect(JSON.stringify(sources)).not.toContain("Evidence 2");
});

test("retrospectives are ordinary speech moments with canonical provenance and independent explicit cuts", async () => {
  const events = await completedWerewolfResultsFixture("village", "rt11-wolf");
  for (const audience of ["mystery", "omniscient"] as const) {
    const window = projectWerewolfWatch(events, audience), provenance = projectWerewolfProductionProvenance(events, audience);
    const catalog = assembleProductionCatalog({gameId: window.gameId, gameKind: "werewolf", audience,
      sources: buildWerewolfProductionSources({gameId: window.gameId, audience, moments: window.moments, provenance, thoughts: [], opening: false})});
    const retrospective = catalog.moments.filter(moment => moment.purpose === "retrospective"), result = catalog.moments.find(moment => moment.kind === "result")!;
    expect(retrospective).toHaveLength(6);
    expect(retrospective.every(moment => moment.kind === "speech" && moment.defaultIncluded && moment.order.anchor > result.order.anchor)).toBeTrue();
    expect(retrospective.map(moment => moment.retrospectiveSource!.ordinal)).toEqual([0,1,2,3,4,5]);
    const annotations = Object.fromEntries(retrospective.map(moment => [moment.id, {cut: "retrospective"}]));
    expect(selectProductionMoments(catalog, {mode: "tagged", thinking: false, predicate: {cut: "retrospective"}}, annotations)).toEqual(retrospective);
    expect(selectProductionMoments(catalog, {mode: "ids", thinking: false, ids: [...retrospective].reverse().map(moment => moment.id)})).toEqual(retrospective);
  }
  const transcripts = [{id: 10, timestamp: 10, round: 1, phase: "RETROSPECTIVE", scope: "public", fromPlayerId: "atlas", retrospectiveSource: {eventSequence: 10, ordinal: 0}}];
  const sources = buildInfluenceProductionSources({gameId: "rt11-influence", gameKernel: "format", frames: [], transcripts});
  const catalog = assembleProductionCatalog({gameId: "rt11-influence", gameKind: "influence", audience: "public", sources});
  expect(catalog.moments).toHaveLength(2); expect(catalog.moments[1]).toMatchObject({kind: "speech", purpose: "retrospective", actorId: "atlas", retrospectiveSource: {eventSequence: 10, ordinal: 0}});
  expect(() => buildInfluenceProductionSources({gameId: "rt11-influence", gameKernel: "format", frames: [], transcripts: [{...transcripts[0]!, retrospectiveSource: undefined}]})).toThrow("canonical provenance");
});

test("classic historical prose subparts stay inside a stable transcript-backed moment", () => {
  const transcripts = [
    { id: 7, timestamp: 10, round: 1, phase: "VOTE", scope: "public", fromPlayerId: "speaker" },
    { id: 9, timestamp: 20, round: 1, phase: "VOTE", scope: "thinking", fromPlayerId: "speaker", thinking: "Archived thinking row" },
  ];
  const sources = buildInfluenceProductionSources({ gameId: "g", gameKernel: "classic", transcripts, frames: [] });
  const catalog = assembleProductionCatalog({ gameId: "g", gameKind: "influence", audience: "public", sources });
  expect(catalog.moments.map(m => m.part.kind)).toEqual(["opening", "speech"]);
  expect(catalog.moments[0]!.source).toEqual({kind:"opening",gameKind:"influence"});
  expect(catalog.moments[1]!.source).toEqual({ kind: "influence-transcript", transcriptId: "7" });
  const changed = buildInfluenceProductionSources({ gameId: "g", gameKernel: "classic", frames: [], transcripts: [{ ...transcripts[0]!, timestamp: 999, entrySequence: 300 }] });
  expect(assembleProductionCatalog({ gameId: "g", gameKind: "influence", audience: "public", sources: changed }).moments.map(m=>m.id)).toEqual(catalog.moments.map(m=>m.id));
});

test("sealed thought identity remains accepted-action provenance while reveal follows its voter presentation", () => {
  const scenario = createFormatKernelViewerScenario("majority_elimination_clear");
  const frames: InfluenceProductionFrame[] = scenario.decisions.map(event => ({ sequence: event.sequence, timestamp: Date.parse(event.timestamp), round: event.round, phase: event.phase ?? "INIT", players: scenario.roster, viewerDecisionEvent: event }));
  const action = scenario.decisions.find(event => event.type === "format.ballot_cast")!;
  if (action.type !== "format.ballot_cast") throw new Error("Ballot fixture required");
  const thought = { eventSequence: action.sequence, actorId: action.payload.voterId, thinking: "An accepted sealed decision", defaultThinking: false };
  const sources = buildInfluenceProductionSources({ gameId: "g", gameKernel: "format", transcripts: [], frames, thoughts: [thought] });
  const catalog = assembleProductionCatalog({ gameId: "g", gameKind: "influence", audience: "public", sources });
  const position = catalog.moments.findIndex(m => m.kind === "thinking");
  expect(catalog.moments[position]!.source).toEqual({ kind: "influence-event", eventSequence: action.sequence });
  expect(catalog.moments[position + 1]!.part).toMatchObject({ kind: "influence-presentation", presentation: { kind: "format_roll_call", voterId: action.payload.voterId } });
  expect(selectProductionMoments(catalog, { mode: "full", thinking: true }).some(m => m.kind === "thinking")).toBe(false);
  const prefix = buildInfluenceProductionSources({ gameId: "g", gameKernel: "format", transcripts: [], frames: frames.filter(frame => frame.sequence <= action.sequence), thoughts: [thought] });
  expect(assembleProductionCatalog({ gameId: "g", gameKind: "influence", audience: "public", sources: prefix }).moments.some(m => m.kind === "thinking")).toBe(false);
  expect(() => buildInfluenceProductionSources({ gameId: "g", gameKernel: "format", transcripts: [], frames, thoughts: [{ ...thought, revealEventSequence: action.sequence }] })).toThrow("permitted ballot reveal");
});

test.each(["majority_elimination_tie", "even_votes_tie", "safety_bounce_tie", "two_names_used_tie"] as const)("%s places tie-break thinking after ballots and aggregate, immediately before the tie-break", scenarioId => {
  const scenario = createFormatKernelViewerScenario(scenarioId);
  const frames: InfluenceProductionFrame[] = scenario.decisions.map(event => ({ sequence: event.sequence, timestamp: Date.parse(event.timestamp), round: event.round, phase: event.phase ?? "INIT", players: scenario.roster, viewerDecisionEvent: event }));
  const resolution = scenario.decisions.find(event => event.type === "format.resolved")!;
  if (resolution.type !== "format.resolved" || !resolution.payload.tiebreakerId) throw new Error("Tie fixture required");
  const actorId = resolution.payload.tiebreakerId;
  const ballot = scenario.decisions.find(event => event.type === "format.ballot_cast" && event.payload.voterId === actorId);
  const thoughts = [
    { eventSequence: resolution.sequence, actorId, thinking: "My deciding choice", defaultThinking: true },
    ...(ballot ? [{ eventSequence: ballot.sequence, actorId, thinking: "My regular ballot", defaultThinking: true }] : []),
  ];
  const sources = buildInfluenceProductionSources({ gameId: "g", gameKernel: "format", transcripts: [], frames, thoughts });
  const catalog = assembleProductionCatalog({ gameId: "g", gameKind: "influence", audience: "public", sources });
  const moments = selectProductionMoments(catalog, { mode: "full", thinking: true });
  const index = moments.findIndex(moment => moment.kind === "thinking" && moment.source.kind === "influence-event" && moment.source.eventSequence === resolution.sequence);
  expect(index).toBeGreaterThan(0);
  expect(moments[index - 1]!.part).toMatchObject({ presentation: { kind: "format_aggregate" } });
  expect(moments[index + 1]!.part).toMatchObject({ presentation: { kind: "format_tiebreak", actorId } });
  expect(moments[index + 2]!.part).toMatchObject({ presentation: { kind: "format_deciding_vote", actorId } });
  expect(moments.slice(index).some(moment => moment.kind === "ballot")).toBeFalse();
  if (ballot) {
    const regular = moments.findIndex(moment => moment.kind === "thinking" && moment.source.kind === "influence-event" && moment.source.eventSequence === ballot.sequence);
    expect(regular).toBeLessThan(index);
    expect(moments[regular + 1]!.part).toMatchObject({ presentation: { kind: "format_roll_call", voterId: actorId } });
  }
  expect(selectProductionMoments(catalog, { mode: "full", thinking: false }).some(moment => moment.kind === "thinking")).toBeFalse();
  const prefix = buildInfluenceProductionSources({ gameId: "g", gameKernel: "format", transcripts: [], frames: frames.filter(frame => frame.sequence < resolution.sequence), thoughts: ballot ? [thoughts[1]!] : [] });
  expect(prefix.some(source => source.kind === "influence-thinking")).toBeFalse();
});

test("source inventories reject ambiguous rows instead of accepting the last candidate", () => {
  const row = { id: 1, timestamp: 1, round: 1, phase: "INTRODUCTION", scope: "public", speakerPlayerId: "a" };
  expect(() => buildInfluenceProductionSources({ gameId: "g", gameKernel: "classic", frames: [], transcripts: [row, { ...row, timestamp: 2 }] })).toThrow("Ambiguous");
  const scenario = createFormatKernelViewerScenario("malformed_duplicate_ballot");
  const frames = scenario.decisions.map(event => ({ sequence: event.sequence, timestamp: Date.parse(event.timestamp), round: event.round, phase: event.phase ?? "INIT", players: scenario.roster, viewerDecisionEvent: event }));
  expect(() => buildInfluenceProductionSources({ gameId: "g", gameKernel: "format", frames, transcripts: [] })).toThrow("Ambiguous accepted format ballot");
});

test("classic sealed Empower thinking releases after canonical tally without expanding the full movie", () => {
  const players = [{ id: "a" }, { id: "b" }];
  const vote: ViewerDecisionEvent = { type: "vote.cast", sequence: 1, timestamp: new Date(10).toISOString(), round: 1, phase: Phase.VOTE, payload: { voterId: "a", empowerTarget: "b" } };
  const tally: ViewerDecisionEvent = { type: "vote.empower_tally_resolved", sequence: 2, timestamp: new Date(20).toISOString(), round: 1, phase: Phase.VOTE, payload: { counts: { b: 1 }, empowered: "b", tied: null, method: "plurality", cumulativeEmpowerVotes: { b: 1 } } };
  const frames = [vote, tally].map(viewerDecisionEvent => ({ sequence: viewerDecisionEvent.sequence, timestamp: Date.parse(viewerDecisionEvent.timestamp), round: 1, phase: "VOTE", players, viewerDecisionEvent }));
  const thought = { eventSequence: 1, actorId: "a", thinking: "Classic accepted ballot", defaultThinking: false };
  const catalog = (frames: InfluenceProductionFrame[]) => assembleProductionCatalog({ gameId: "classic", gameKind: "influence", audience: "public", sources: buildInfluenceProductionSources({ gameId: "classic", gameKernel: "classic", transcripts: [], frames, thoughts: [thought] }) });
  expect(catalog(frames.slice(0, 1)).moments).toHaveLength(0);
  expect(catalog(frames).moments).toHaveLength(1);
  expect(catalog(frames).moments[0]!.part).toEqual({ kind: "thinking", actorId: "a" });
  expect(selectProductionMoments(catalog(frames), { mode: "full", thinking: true })).toHaveLength(0);
});

test("producer-only Council, endgame and jury sealed slots remain absent until their exact resolution", () => {
  const players = [{ id: "a" }, { id: "b" }];
  const definitions: Array<{ ballot: NonNullable<InfluenceProductionFrame["productionBallot"]>; phase: Phase; resolution: ViewerDecisionEvent }> = [
    { ballot: { kind: "council", voterId: "a" }, phase: Phase.COUNCIL, resolution: { type: "council.elimination_resolved", sequence: 2, timestamp: new Date(20).toISOString(), round: 1, phase: Phase.COUNCIL, payload: { empoweredId: "b", candidates: ["a", "b"], tally: { votes: { a: "b" } }, eliminated: "b", method: "plurality" } } },
    { ballot: { kind: "eliminate", voterId: "a" }, phase: Phase.VOTE, resolution: { type: "endgame.elimination_resolved", sequence: 2, timestamp: new Date(20).toISOString(), round: 1, phase: Phase.VOTE, payload: { stage: "judgment", votes: { a: "b" }, juryTiebreakerVotes: {}, eliminatedId: "b" } } },
    { ballot: { kind: "winner", voterId: "a" }, phase: Phase.JURY_VOTE, resolution: { type: "jury.winner_determined", sequence: 2, timestamp: new Date(20).toISOString(), round: 1, phase: Phase.JURY_VOTE, payload: { votes: { a: "b" }, winnerId: "b" } } },
  ];
  for (const { ballot, phase, resolution } of definitions) {
    const frames: InfluenceProductionFrame[] = [{ sequence: 1, timestamp: 10, round: 1, phase, players, productionBallot: ballot }, { sequence: 2, timestamp: 20, round: 1, phase, players, viewerDecisionEvent: resolution }];
    const thought = { eventSequence: 1, actorId: "a", thinking: "Sealed accepted decision", defaultThinking: false };
    const catalog = (frames: InfluenceProductionFrame[]) => assembleProductionCatalog({ gameId: "classic", gameKind: "influence", audience: "public", sources: buildInfluenceProductionSources({ gameId: "classic", gameKernel: "classic", transcripts: [], frames, thoughts: [thought] }) });
    expect(catalog(frames.slice(0, 1)).moments.some(moment => moment.kind === "thinking")).toBe(false);
    expect(catalog(frames).moments.filter(moment => moment.kind === "thinking")).toHaveLength(1);
    expect(selectProductionMoments(catalog(frames), { mode: "full", thinking: true }).some(moment => moment.kind === "thinking")).toBe(false);
    expect(() => buildInfluenceProductionSources({ gameId: "classic", gameKernel: "classic", transcripts: [], frames, thoughts: [{ ...thought, actorId: "b" }] })).toThrow("accepted ballot");
  }
});

test("many-to-one canonical jury resolution keeps each juror's thought identity independent", () => {
  const resolution: ViewerDecisionEvent = { type: "endgame.elimination_resolved", sequence: 2, timestamp: new Date(20).toISOString(), round: 1, phase: Phase.VOTE, payload: { stage: "tribunal", votes: {}, juryTiebreakerVotes: { a: "target", b: "target" }, eliminatedId: "target" } };
  const frames = [{ sequence: 2, timestamp: 20, round: 1, phase: "VOTE", players: [{ id: "a" }, { id: "b" }, { id: "target" }], viewerDecisionEvent: resolution }];
  const thoughts = ["a", "b"].map(actorId => ({ eventSequence: 2, actorId, thinking: `${actorId}'s accepted tie ballot`, defaultThinking: false }));
  const catalog = assembleProductionCatalog({ gameId: "classic", gameKind: "influence", audience: "public", sources: buildInfluenceProductionSources({ gameId: "classic", gameKernel: "classic", transcripts: [], frames, thoughts }) });
  const moments = catalog.moments.filter(moment => moment.kind === "thinking");
  expect(moments).toHaveLength(2); expect(new Set(moments.map(moment => moment.id)).size).toBe(2);
  expect(moments.map(moment => moment.part)).toEqual([{ kind: "thinking", actorId: "a" }, { kind: "thinking", actorId: "b" }]);
  expect(selectProductionMoments(catalog, { mode: "full", thinking: true }).some(moment => moment.kind === "thinking")).toBe(false);
  expect(() => buildInfluenceProductionSources({ gameId: "classic", gameKernel: "classic", transcripts: [], frames, thoughts: [thoughts[0]!, thoughts[0]!] })).toThrow("ambiguous production moment");
});

test("Werewolf source keeps each released thought and never serializes Mystery private sources", async () => {
  const events = await werewolfResultsFixture("saved", "source-inventory");
  const thoughts = werewolfThinkingActions(events, 99999).flatMap(row => row.event.payload.decision.kind === "target" ? [{ eventSequence: row.event.sequence, cursor: row.cursor, day: row.day, actorId: row.event.payload.actorId, action: row.event.payload.action, thinking: row.event.payload.decision.thinking }] : []);
  const watch = projectWerewolfWatch(events, "omniscient", 1, 64);
  const sources = buildWerewolfProductionSources({ gameId: "source-inventory", audience: "omniscient", moments: watch.moments, provenance: projectWerewolfProductionProvenance(events, "omniscient"), thoughts, opening: true });
  const catalog = assembleProductionCatalog({ gameId: "source-inventory", gameKind: "werewolf", audience: "omniscient", sources });
  expect(catalog.moments.filter(m => m.kind === "thinking")).toHaveLength(thoughts.length);
  expect(selectProductionMoments(catalog, { mode: "full", thinking: true }).some(m => m.kind === "thinking")).toBe(false);
  const mystery = projectWerewolfWatch(events, "mystery", 1, 64);
  const publicSources = buildWerewolfProductionSources({ gameId: "source-inventory", audience: "mystery", moments: mystery.moments, provenance: projectWerewolfProductionProvenance(events, "mystery"), thoughts, opening: true });
  expect(JSON.stringify(publicSources)).not.toContain("SECRET_THINKING");
  expect(publicSources.some(s => s.kind === "werewolf-action" || s.kind === "werewolf-event" && s.entry.kind === "pack_vote")).toBe(false);
  expect(() => buildWerewolfProductionSources({ gameId: "source-inventory", audience: "omniscient", moments: watch.moments, provenance: [], thoughts: [], opening: true })).toThrow("lacks accepted provenance");
});

test("Influence chapters derive strictly from canonical coordinates and curated Diary Room highlights carry DIARY_ROOM chapters while raw diary rows stay excluded", () => {
  const players = [{ id: "atlas", name: "Atlas" }, { id: "lyra", name: "Lyra" }];
  const frames: InfluenceProductionFrame[] = [
    { sequence: 1, timestamp: 10, round: 1, phase: "LOBBY", players },
    { sequence: 2, timestamp: 20, round: 3, phase: "FORMAT_MINGLE", players },
    { sequence: 3, timestamp: 30, round: 3, phase: "DIARY_ROOM", players },
    { sequence: 4, timestamp: 40, round: 4, phase: "LOBBY", players },
  ];
  const transcripts = [
    { id: 1, timestamp: 11, round: 1, phase: "LOBBY", scope: "public", speakerPlayerId: "atlas", fromPlayerId: "atlas", firstDurableEventSequence: 1 },
    { id: 2, timestamp: 21, round: 3, phase: "FORMAT_MINGLE", scope: "mingle", roomId: 2, speakerPlayerId: "atlas", fromPlayerId: "atlas", firstDurableEventSequence: 2 },
    { id: 3, timestamp: 22, round: 3, phase: "FORMAT_MINGLE", scope: "huddle", speakerPlayerId: "lyra", fromPlayerId: "lyra", firstDurableEventSequence: 2,
      allianceSession: { sessionId: "hud-r3", allianceId: "al-1", allianceName: "Night Shift", memberIds: ["atlas", "lyra"] } },
    { id: 4, timestamp: 25, round: 3, phase: "FORMAT_MINGLE", scope: "system", dialogueKind: "house_summary", speakerPlayerId: null, fromPlayerId: null, firstDurableEventSequence: 2 },
    { id: 5, timestamp: 31, round: 3, phase: "DIARY_ROOM", scope: "system", dialogueKind: "system_announcement", speakerPlayerId: null, fromPlayerId: null, firstDurableEventSequence: 3,
      diaryHighlight: { highlightId: "diary:3:FORMAT_MINGLE:atlas:1", role: "question" as const, playerId: "atlas", precedingPhase: Phase.FORMAT_MINGLE, exchangeIndex: 1 } },
    { id: 6, timestamp: 32, round: 3, phase: "DIARY_ROOM", scope: "system", dialogueKind: "system_announcement", speakerPlayerId: "atlas", fromPlayerId: "atlas", thinking: "My real target is Lyra.", firstDurableEventSequence: 3,
      diaryHighlight: { highlightId: "diary:3:FORMAT_MINGLE:atlas:1", role: "answer" as const, playerId: "atlas", precedingPhase: Phase.FORMAT_MINGLE, exchangeIndex: 1 } },
    { id: 7, timestamp: 33, round: 3, phase: "DIARY_ROOM", scope: "diary", speakerPlayerId: "lyra", fromPlayerId: "lyra", firstDurableEventSequence: 3 },
    { id: 8, timestamp: 41, round: 4, phase: "LOBBY", scope: "public", speakerPlayerId: "lyra", fromPlayerId: "lyra", firstDurableEventSequence: 4 },
  ];
  expect(isInfluenceProductionStoryDialogue(transcripts[4]!)).toBe(true);
  expect(isInfluenceProductionStoryDialogue(transcripts[5]!)).toBe(true);
  expect(isInfluenceProductionStoryDialogue(transcripts[6]!)).toBe(false);

  const currentSources = buildInfluenceProductionSources({ gameId: "g-chap", gameKernel: "format", transcripts, frames });
  const currentCatalog = assembleProductionCatalog({ gameId: "g-chap", gameKind: "influence", audience: "public", sources: currentSources });

  const legacySources = buildInfluenceProductionSources({ gameId: "g-chap", gameKernel: "format", transcripts, frames, includeChapters: false });
  const legacyCatalog = assembleProductionCatalog({ gameId: "g-chap", gameKind: "influence", audience: "public", sources: legacySources });

  // Full cuts and moment IDs are 100% identical to v11 (only canonical chapter metadata is added on v12).
  expect(currentCatalog.moments.map(m => m.id)).toEqual(legacyCatalog.moments.map(m => m.id));
  expect(legacyCatalog.moments.every(m => m.chapter === undefined)).toBe(true);
  expect(currentCatalog.moments.some(m => m.source.kind === "influence-transcript" && m.source.transcriptId === "7")).toBe(false);

  // Curated Diary Room Question -> scene (no actorId), Answer -> speech (actorId) + thinking.
  const diaryQuestion = currentCatalog.moments.find(m => m.source.kind === "influence-transcript" && m.source.transcriptId === "5")!;
  const diaryAnswer = currentCatalog.moments.find(m => m.source.kind === "influence-transcript" && m.source.transcriptId === "6" && m.kind === "speech")!;
  const diaryThought = currentCatalog.moments.find(m => m.source.kind === "influence-transcript" && m.source.transcriptId === "6" && m.kind === "thinking")!;
  expect(diaryQuestion).toMatchObject({ kind: "scene", defaultIncluded: true });
  expect(diaryQuestion.actorId).toBeUndefined();
  expect(diaryAnswer).toMatchObject({ kind: "speech", actorId: "atlas", defaultIncluded: true });
  expect(diaryThought).toMatchObject({ kind: "thinking", actorId: "atlas", defaultIncluded: true });

  // Canonical chapter coordinates are populated accurately across rooms, huddles, and diary.
  const roomMoment = currentCatalog.moments.find(m => m.source.kind === "influence-transcript" && m.source.transcriptId === "2")!;
  const huddleMoment = currentCatalog.moments.find(m => m.source.kind === "influence-transcript" && m.source.transcriptId === "3")!;
  expect(roomMoment.chapter).toEqual({ unit: "round", index: 3, phase: "FORMAT_MINGLE", roomId: "2", label: "Round 3 · Mingle · Room 2" });
  expect(huddleMoment.chapter).toEqual({ unit: "round", index: 3, phase: "FORMAT_MINGLE", huddleSessionId: "hud-r3", label: "Round 3 · Mingle · Night Shift" });
  expect(diaryAnswer.chapter).toEqual({ unit: "round", index: 3, phase: "DIARY_ROOM", label: "Round 3 · Diary Room" });

  // Scoped recipe for Round 3 Mingle + Round 3 Diary selects the exact requested cut.
  const r3Cut = selectProductionMoments(currentCatalog, {
    mode: "recipe",
    thinking: true,
    base: "full",
    policies: { thinking: { mode: "all" } },
    scopes: [{ unit: "round", index: 3, phase: "FORMAT_MINGLE" }, { unit: "round", index: 3, phase: "DIARY_ROOM" }],
  });
  expect(r3Cut.some(m => m.id === diaryQuestion.id)).toBe(true);
  expect(r3Cut.some(m => m.id === diaryAnswer.id)).toBe(true);
  expect(r3Cut.some(m => m.id === diaryThought.id)).toBe(true);
  expect(r3Cut.every(m => m.chapter?.index === 3)).toBe(true);
});

test("Werewolf chapters derive from canonical day, phase, chapterId, and sceneId and support scoped recipes", async () => {
  const events = await completedWerewolfResultsFixture("village", "wolf-chapters");
  const window = projectWerewolfWatch(events, "omniscient");
  const provenance = projectWerewolfProductionProvenance(events, "omniscient");
  const thoughts = werewolfThinkingActions(events, 99999).flatMap(row =>
    row.event.payload.decision.kind === "target"
      ? [{ eventSequence: row.event.sequence, cursor: row.cursor, day: row.day, actorId: row.event.payload.actorId, action: row.event.payload.action, thinking: row.event.payload.decision.thinking }]
      : []);
  const sources = buildWerewolfProductionSources({ gameId: window.gameId, audience: "omniscient", moments: window.moments, provenance, thoughts, opening: true });
  const catalog = assembleProductionCatalog({ gameId: window.gameId, gameKind: "werewolf", audience: "omniscient", sources });
  const legacySources = buildWerewolfProductionSources({ gameId: window.gameId, audience: "omniscient", moments: window.moments, provenance, thoughts, opening: true, includeChapters: false });
  const legacyCatalog = assembleProductionCatalog({ gameId: window.gameId, gameKind: "werewolf", audience: "omniscient", sources: legacySources });

  expect(catalog.moments.map(m => m.id)).toEqual(legacyCatalog.moments.map(m => m.id));
  expect(legacyCatalog.moments.every(m => m.chapter === undefined)).toBe(true);
  expect(catalog.moments.every(m => m.chapter?.unit === "day")).toBe(true);
  expect(catalog.moments[0]!.chapter).toEqual({ unit: "day", index: 0, phase: "opening", label: "Opening" });
  expect(catalog.moments.some(m => m.chapter?.phase === "introduction" && m.chapter.index === 0)).toBe(true);
  expect(catalog.moments.some(m => m.chapter?.phase === "night" && m.chapter.index === 1)).toBe(true);
  expect(catalog.moments.some(m => m.chapter?.phase === "vote" && m.chapter.index === 1)).toBe(true);
  expect(catalog.moments.find(m => m.kind === "result")?.chapter).toMatchObject({ unit: "day", phase: "ending", label: "Ending" });
  expect(catalog.moments.filter(m => m.purpose === "retrospective").every(m => m.chapter?.phase === "retrospective")).toBe(true);

  const night1Cut = selectProductionMoments(catalog, {
    mode: "recipe",
    thinking: true,
    base: "full",
    policies: {},
    scopes: [{ unit: "day", index: 1, phase: "night" }],
  });
  expect(night1Cut.length).toBeGreaterThan(0);
  expect(night1Cut.every(m => m.chapter?.unit === "day" && m.chapter.index === 1 && m.chapter.phase === "night")).toBe(true);
});
