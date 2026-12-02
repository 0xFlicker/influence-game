import { describe, expect, it } from "bun:test";
import type { CanonicalGameEvent, CanonicalSourcePointer } from "../canonical-events";
import {
  buildCompletedGameResults,
  buildCompletedGameResultsRound,
  buildCompletedGameResultsSummary,
} from "../completed-game-results";
import { replayCanonicalEventsWithRounds } from "../revealed-round-facts";
import { GameState } from "../game-state";
import { Phase } from "../types";

function fixedClock(): () => number {
  let ticks = 0;
  return () => 1_700_100_000_000 + ticks++;
}

function sourcePointer(action: string, actorId: string): CanonicalSourcePointer {
  return {
    kind: "agent_turn",
    action,
    actorId,
    round: 1,
    phase: Phase.VOTE,
    file: "private-trace-source-pointer.jsonl",
  };
}

function createStandardRoundEvents(gameId = "completed-results-standard"): readonly CanonicalGameEvent[] {
  const state = new GameState(
    [
      { id: "alice", name: "Alice" },
      { id: "bob", name: "Bob" },
      { id: "charlie", name: "Charlie" },
      { id: "dave", name: "Dave" },
    ],
    { gameId, now: fixedClock() },
  );
  state.startRound();
  state.recordVote("alice", "bob", "charlie", [sourcePointer("vote", "alice")]);
  state.recordVote("bob", "alice", "charlie", [sourcePointer("vote", "bob")]);
  state.recordVote("charlie", "bob", "dave", [sourcePointer("vote", "charlie")]);
  state.recordVote("dave", "bob", "charlie", [sourcePointer("vote", "dave")]);
  const { empowered } = state.tallyEmpowerVotes();
  state.setPowerAction({ action: "protect", target: "charlie" }, [sourcePointer("power", empowered)]);
  const resolved = state.determineCandidates();
  const candidates = resolved.candidates;
  if (!candidates) throw new Error("Expected council candidates");
  state.recordCouncilVote("alice", candidates[0], [sourcePointer("council", "alice")]);
  state.recordCouncilVote("bob", candidates[1], [sourcePointer("council", "bob")]);
  state.recordCouncilVote("dave", candidates[0], [sourcePointer("council", "dave")]);
  const eliminated = state.tallyCouncilVotes(empowered);
  state.eliminatePlayer(eliminated);
  return state.getCanonicalEvents();
}

function createJuryGameEvents(): readonly CanonicalGameEvent[] {
  const state = new GameState(
    [
      { id: "alice", name: "Alice" },
      { id: "bob", name: "Bob" },
      { id: "charlie", name: "Charlie" },
      { id: "dave", name: "Dave" },
    ],
    { gameId: "completed-results-jury", now: fixedClock() },
  );

  state.startRound();
  state.recordVote("alice", "bob", "charlie");
  state.recordVote("bob", "alice", "charlie");
  state.recordVote("charlie", "bob", "dave");
  state.recordVote("dave", "bob", "charlie");
  state.tallyEmpowerVotes();
  state.eliminatePlayer("dave");

  state.setEndgameStage("reckoning");
  state.recordEndgameEliminationVote("alice", "charlie");
  state.recordEndgameEliminationVote("bob", "charlie");
  state.recordEndgameEliminationVote("charlie", "alice");
  const endgameEliminated = state.tallyEndgameEliminationVotes();
  state.eliminatePlayer(endgameEliminated);

  state.setEndgameStage("judgment");
  state.recordJuryVote("dave", "alice");
  state.recordJuryVote("charlie", "alice");
  const { winnerId } = state.tallyJuryVotes();
  const loserId = ["alice", "bob"].find((id) => id !== winnerId);
  if (!loserId) throw new Error("Expected losing finalist");
  state.eliminatePlayer(loserId);

  return state.getCanonicalEvents();
}

describe("buildCompletedGameResults", () => {
  it("rolls up standard round facts and elimination order without raw event fields", () => {
    const read = buildCompletedGameResults({ events: createStandardRoundEvents() });

    expect(read.source).toBe("durable_canonical_events");
    expect(read.schemaVersion).toBe(1);
    expect(read.availability.status).toBe("available");
    expect(read.rounds).toHaveLength(1);
    expect(read.rounds[0]?.canonicalFacts.roundFacts.standardVote.status).toBe("available");
    expect(read.rounds[0]?.canonicalFacts.roundFacts.power?.status).toBe("available");
    expect(read.rounds[0]?.canonicalFacts.roundFacts.council?.status).toBe("available");
    expect("formatRecap" in (read.rounds[0] ?? {})).toBe(false);
    expect(read.eliminationOrder).toHaveLength(1);
    expect(read.eliminationOrder[0]?.source).toBe("council");
    expect(read.players.some((player) => player.status === "eliminated")).toBe(true);

    const json = JSON.stringify(read);
    expect(json).not.toContain("sourcePointers");
    expect(json).not.toContain("payloadVersion");
    expect(json).not.toContain("private-trace-source-pointer");
  });

  it("uses stored kernel authority instead of switching completed result shapes", () => {
    const classicEvents = createStandardRoundEvents("completed-results-stored-format");
    const storedFormat = buildCompletedGameResults({
      events: classicEvents,
      gameKernel: "format",
    });
    expect(storedFormat.rounds[0]?.canonicalFacts.roundFacts.power).toBeUndefined();
    expect(storedFormat.rounds[0]?.canonicalFacts.roundFacts.council).toBeUndefined();
    expect(storedFormat.rounds[0]?.formatRecap).toBeUndefined();

    const formatState = new GameState(
      [
        { id: "alice", name: "Alice" },
        { id: "bob", name: "Bob" },
      ],
      { gameId: "completed-results-stored-classic", now: fixedClock() },
    );
    formatState.startRound();
    formatState.setEmpowered("alice", "initial");
    formatState.recordFormatMenu("alice", ["save_or_eliminate", "vote_bomb"]);
    const storedClassic = buildCompletedGameResults({
      events: formatState.getCanonicalEvents(),
      gameKernel: "classic",
    });
    expect(storedClassic.rounds[0]?.formatRecap).toBeUndefined();
    expect(storedClassic.rounds[0]?.canonicalFacts.roundFacts.power).toBeDefined();
    expect(storedClassic.rounds[0]?.canonicalFacts.roundFacts.council).toBeDefined();
  });

  it("maps format.resolved eliminations to source format with method stamp", () => {
    const state = new GameState(
      [
        { id: "alice", name: "Alice" },
        { id: "bob", name: "Bob" },
        { id: "charlie", name: "Charlie" },
        { id: "dave", name: "Dave" },
      ],
      { gameId: "completed-results-format", now: fixedClock() },
    );
    state.startRound();
    state.setEmpowered("alice", "initial");
    state.recordFormatMenu("alice", ["save_or_eliminate", "vote_bomb"]);
    state.recordFormatSelected("alice", "save_or_eliminate");
    state.recordFormatBallot({
      formatId: "save_or_eliminate",
      voterId: "alice",
      targetId: "bob",
      polarity: "eliminate",
    }, [sourcePointer("format-save-or-eliminate-ballot", "alice")]);
    state.recordFormatBallot({
      formatId: "save_or_eliminate",
      voterId: "bob",
      targetId: "dave",
      polarity: "save",
    });
    state.recordFormatBallot({
      formatId: "save_or_eliminate",
      voterId: "charlie",
      targetId: "bob",
      polarity: "eliminate",
    });
    state.recordFormatBallot({
      formatId: "save_or_eliminate",
      voterId: "dave",
      targetId: "bob",
      polarity: "eliminate",
    });
    state.recordFormatResolution({
      formatId: "save_or_eliminate",
      empoweredId: "alice",
      eliminatedId: "bob",
      resolutionKind: "clear",
      tiedPlayerIds: [],
      tiebreakerId: null,
      saveOrEliminate: {
        nets: { alice: 0, bob: -3, charlie: 0, dave: 1 },
        savesReceived: { alice: 0, bob: 0, charlie: 0, dave: 1 },
        eliminateReceived: { alice: 0, bob: 3, charlie: 0, dave: 0 },
      },
      voteBomb: null,
      safetyBounce: null,
    });
    state.eliminatePlayer("bob");

    const read = buildCompletedGameResults({ events: state.getCanonicalEvents() });
    expect(read.eliminationOrder).toHaveLength(1);
    expect(read.eliminationOrder[0]).toMatchObject({
      player: { id: "bob", name: "Bob" },
      source: "format",
      method: "save_or_eliminate:clear",
    });
    expect(read.rounds[0]?.canonicalFacts.roundFacts.power).toBeUndefined();
    expect(read.rounds[0]?.canonicalFacts.roundFacts.council).toBeUndefined();
    expect(read.rounds[0]?.canonicalFacts.roundFacts.format.status).toBe("available");
    expect(read.rounds[0]?.canonicalFacts.roundFacts.format.acceptedBallots).toHaveLength(4);
    expect(read.rounds[0]?.canonicalFacts.roundFacts.format.ballotPresentation).toEqual({
      status: "revealed",
      rollCall: [
      {
        voter: { id: "alice", name: "Alice" },
        target: { id: "bob", name: "Bob" },
        polarity: "eliminate",
      },
      {
        voter: { id: "bob", name: "Bob" },
        target: { id: "dave", name: "Dave" },
        polarity: "save",
      },
      {
        voter: { id: "charlie", name: "Charlie" },
        target: { id: "bob", name: "Bob" },
        polarity: "eliminate",
      },
      {
        voter: { id: "dave", name: "Dave" },
        target: { id: "bob", name: "Bob" },
        polarity: "eliminate",
      },
      ],
    });
    expect(read.rounds[0]?.formatRecap).toMatchObject({
      status: "available",
      offeredFormatIds: ["save_or_eliminate", "vote_bomb"],
      selectedFormatId: "save_or_eliminate",
      scoring: {
        kind: "save_or_eliminate",
        rows: [
          {
            player: { id: "alice", name: "Alice" },
            savesReceived: 0,
            eliminateReceived: 0,
            net: 0,
          },
          {
            player: { id: "bob", name: "Bob" },
            savesReceived: 0,
            eliminateReceived: 3,
            net: -3,
          },
          {
            player: { id: "charlie", name: "Charlie" },
            savesReceived: 0,
            eliminateReceived: 0,
            net: 0,
          },
          {
            player: { id: "dave", name: "Dave" },
            savesReceived: 1,
            eliminateReceived: 0,
            net: 1,
          },
        ],
      },
      eliminated: { id: "bob", name: "Bob" },
      ballotPresentation: {
        status: "revealed",
        rollCall: [
          {
            voter: { id: "alice", name: "Alice" },
            target: { id: "bob", name: "Bob" },
            polarity: "eliminate",
          },
          {
            voter: { id: "bob", name: "Bob" },
            target: { id: "dave", name: "Dave" },
            polarity: "save",
          },
          {
            voter: { id: "charlie", name: "Charlie" },
            target: { id: "bob", name: "Bob" },
            polarity: "eliminate",
          },
          {
            voter: { id: "dave", name: "Dave" },
            target: { id: "bob", name: "Bob" },
            polarity: "eliminate",
          },
        ],
      },
    });
    expect(read.votePatterns.find((pattern) => pattern.player.id === "alice")?.signature)
      .toContain("format=save_or_eliminate:eliminate:bob");
    expect(JSON.stringify(read)).not.toContain("sourcePointers");
  });

  it("preserves Vote Bomb zero-safe math and Safety Bounce chain evidence", () => {
    const voteBomb = new GameState(
      [
        { id: "alice", name: "Alice" },
        { id: "bob", name: "Bob" },
        { id: "charlie", name: "Charlie" },
        { id: "dave", name: "Dave" },
      ],
      { gameId: "completed-results-vote-bomb", now: fixedClock() },
    );
    voteBomb.startRound();
    voteBomb.setEmpowered("alice", "initial");
    voteBomb.recordFormatMenu("alice", ["vote_bomb", "save_or_eliminate"]);
    voteBomb.recordFormatSelected("alice", "vote_bomb");
    voteBomb.recordFormatBallot({ formatId: "vote_bomb", voterId: "alice", targetId: "bob" });
    voteBomb.recordFormatBallot({ formatId: "vote_bomb", voterId: "bob", targetId: "charlie" });
    voteBomb.recordFormatBallot({ formatId: "vote_bomb", voterId: "charlie", targetId: "bob" });
    voteBomb.recordFormatBallot({ formatId: "vote_bomb", voterId: "dave", targetId: "bob" });
    voteBomb.recordFormatResolution({
      formatId: "vote_bomb",
      empoweredId: "alice",
      eliminatedId: "charlie",
      resolutionKind: "auto",
      tiedPlayerIds: ["charlie"],
      tiebreakerId: null,
      saveOrEliminate: null,
      voteBomb: {
        totals: { alice: 0, bob: 3, charlie: 1, dave: 0 },
        zeroSafePlayerIds: ["alice", "dave"],
      },
      safetyBounce: null,
    });
    voteBomb.eliminatePlayer("charlie");

    const voteBombRead = buildCompletedGameResults({
      events: voteBomb.getCanonicalEvents(),
    });
    expect(voteBombRead.rounds[0]?.formatRecap?.scoring).toEqual({
      kind: "vote_bomb",
      rows: [
        { player: playerResult("alice", "Alice"), votes: 0, zeroSafe: true },
        { player: playerResult("bob", "Bob"), votes: 3, zeroSafe: false },
        { player: playerResult("charlie", "Charlie"), votes: 1, zeroSafe: false },
        { player: playerResult("dave", "Dave"), votes: 0, zeroSafe: true },
      ],
    });

    const bounce = new GameState(
      [
        { id: "alice", name: "Alice" },
        { id: "bob", name: "Bob" },
        { id: "charlie", name: "Charlie" },
        { id: "dave", name: "Dave" },
      ],
      { gameId: "completed-results-safety-bounce", now: fixedClock() },
    );
    bounce.startRound();
    bounce.setEmpowered("alice", "initial");
    bounce.recordFormatMenu("alice", ["safety_bounce", "vote_bomb"]);
    bounce.recordFormatSelected("alice", "safety_bounce");
    bounce.recordSafetyBounceStarted("alice");
    bounce.recordSafetyBouncePointer("alice", "bob", "vulnerable");
    bounce.recordSafetyBouncePointer("bob", "charlie", "safe");
    bounce.recordSafetyBouncePointer("charlie", "dave", "vulnerable");
    bounce.recordFormatBallot({ formatId: "safety_bounce", voterId: "alice", targetId: "bob" });
    bounce.recordFormatBallot({ formatId: "safety_bounce", voterId: "bob", targetId: "dave" });
    bounce.recordFormatBallot({ formatId: "safety_bounce", voterId: "charlie", targetId: "dave" });
    bounce.recordFormatBallot({ formatId: "safety_bounce", voterId: "dave", targetId: "bob" });
    bounce.recordFormatResolution({
      formatId: "safety_bounce",
      empoweredId: "alice",
      eliminatedId: "dave",
      resolutionKind: "clear",
      tiedPlayerIds: ["bob", "dave"],
      tiebreakerId: "alice",
      saveOrEliminate: null,
      voteBomb: null,
      safetyBounce: {
        starterId: "alice",
        safePlayerIds: ["alice", "charlie"],
        vulnerablePlayerIds: ["bob", "dave"],
        voteTotals: { bob: 2, dave: 2 },
      },
    });
    bounce.eliminatePlayer("dave");

    const bounceRead = buildCompletedGameResults({
      events: bounce.getCanonicalEvents(),
    });
    expect(bounceRead.rounds[0]?.formatRecap).toMatchObject({
      status: "available",
      selectedFormatId: "safety_bounce",
      scoring: {
        kind: "safety_bounce",
        rows: [
          { player: playerResult("bob", "Bob"), votes: 2 },
          { player: playerResult("dave", "Dave"), votes: 2 },
        ],
      },
      safetyBounce: {
        starter: playerResult("alice", "Alice"),
        pointers: [
          {
            actor: playerResult("alice", "Alice"),
            target: playerResult("bob", "Bob"),
            classification: "vulnerable",
          },
          {
            actor: playerResult("bob", "Bob"),
            target: playerResult("charlie", "Charlie"),
            classification: "safe",
          },
          {
            actor: playerResult("charlie", "Charlie"),
            target: playerResult("dave", "Dave"),
            classification: "vulnerable",
          },
        ],
        safe: [playerResult("alice", "Alice"), playerResult("charlie", "Charlie")],
        vulnerable: [playerResult("bob", "Bob"), playerResult("dave", "Dave")],
      },
    });
  });

  it("reports Majority Elimination plurality totals without zero-safe or Vulnerable fields", () => {
    const state = new GameState(
      [
        { id: "alice", name: "Alice" },
        { id: "bob", name: "Bob" },
        { id: "charlie", name: "Charlie" },
        { id: "dave", name: "Dave" },
      ],
      {
        gameId: "completed-results-majority-elimination",
        now: fixedClock(),
        formatManifest: ["majority_elimination"],
      },
    );
    state.startRound();
    state.setEmpowered("alice", "initial");
    state.recordFormatSelected("alice", "majority_elimination");
    state.recordFormatBallot({ formatId: "majority_elimination", voterId: "alice", targetId: "bob" });
    state.recordFormatBallot({ formatId: "majority_elimination", voterId: "bob", targetId: "charlie" });
    state.recordFormatBallot({ formatId: "majority_elimination", voterId: "charlie", targetId: "bob" });
    state.recordFormatBallot({ formatId: "majority_elimination", voterId: "dave", targetId: "bob" });
    state.recordFormatResolution({
      formatId: "majority_elimination",
      empoweredId: "alice",
      eliminatedId: "bob",
      resolutionKind: "auto",
      tiedPlayerIds: ["bob"],
      tiebreakerId: null,
      aggregate: {
        capability: "sealed_elim",
        totals: { alice: 0, bob: 3, charlie: 1, dave: 0 },
        eligiblePlayerIds: ["alice", "bob", "charlie", "dave"],
      },
    });
    state.eliminatePlayer("bob");

    const read = buildCompletedGameResults({ events: state.getCanonicalEvents() });
    expect(read.rounds[0]?.formatRecap).toMatchObject({
      status: "available",
      offeredFormatIds: null,
      selectedFormatId: "majority_elimination",
      eliminated: playerResult("bob", "Bob"),
      scoring: {
        kind: "majority_elimination",
        rows: [
          { player: playerResult("alice", "Alice"), votes: 0 },
          { player: playerResult("bob", "Bob"), votes: 3 },
          { player: playerResult("charlie", "Charlie"), votes: 1 },
          { player: playerResult("dave", "Dave"), votes: 0 },
        ],
      },
      safetyBounce: null,
    });
    expect(JSON.stringify(read.rounds[0]?.formatRecap)).not.toContain("zeroSafe");
    expect(JSON.stringify(read.rounds[0]?.formatRecap)).not.toContain("vulnerable");
  });

  it("reports Even Votes parity eligibility without relabeling odd totals as zero-safe", () => {
    const state = new GameState(
      [
        { id: "alice", name: "Alice" },
        { id: "bob", name: "Bob" },
        { id: "charlie", name: "Charlie" },
        { id: "dave", name: "Dave" },
      ],
      {
        gameId: "completed-results-even-votes",
        now: fixedClock(),
        formatManifest: ["even_votes"],
      },
    );
    state.startRound();
    state.setEmpowered("alice", "initial");
    state.recordFormatSelected("alice", "even_votes");
    state.recordFormatBallot({ formatId: "even_votes", voterId: "alice", targetId: "bob" });
    state.recordFormatBallot({ formatId: "even_votes", voterId: "bob", targetId: "charlie" });
    state.recordFormatBallot({ formatId: "even_votes", voterId: "charlie", targetId: "bob" });
    state.recordFormatBallot({ formatId: "even_votes", voterId: "dave", targetId: "charlie" });
    state.recordFormatResolution({
      formatId: "even_votes",
      empoweredId: "alice",
      eliminatedId: "bob",
      resolutionKind: "clear",
      tiedPlayerIds: ["bob", "charlie"],
      tiebreakerId: "alice",
      aggregate: {
        capability: "sealed_elim",
        totals: { alice: 0, bob: 2, charlie: 2, dave: 0 },
        eligiblePlayerIds: ["alice", "bob", "charlie", "dave"],
      },
    });
    state.eliminatePlayer("bob");

    const read = buildCompletedGameResults({ events: state.getCanonicalEvents() });
    expect(read.rounds[0]?.formatRecap).toMatchObject({
      selectedFormatId: "even_votes",
      eliminated: playerResult("bob", "Bob"),
      scoring: {
        kind: "even_votes",
        rows: [
          { player: playerResult("alice", "Alice"), votes: 0, evenEligible: true },
          { player: playerResult("bob", "Bob"), votes: 2, evenEligible: true },
          { player: playerResult("charlie", "Charlie"), votes: 2, evenEligible: true },
          { player: playerResult("dave", "Dave"), votes: 0, evenEligible: true },
        ],
      },
    });
    expect(JSON.stringify(read.rounds[0]?.formatRecap)).not.toContain("zeroSafe");
  });

  it("retains a partial format prefix without inventing scoring or elimination", () => {
    const state = new GameState(
      [
        { id: "alice", name: "Alice" },
        { id: "bob", name: "Bob" },
      ],
      { gameId: "completed-results-incomplete-format", now: fixedClock() },
    );
    state.startRound();
    state.setEmpowered("alice", "initial");
    state.recordFormatMenu("alice", ["save_or_eliminate", "vote_bomb"]);
    state.recordFormatSelected("alice", "save_or_eliminate");

    const read = buildCompletedGameResults({ events: state.getCanonicalEvents() });
    expect(read.rounds[0]?.formatRecap).toMatchObject({
      status: "incomplete",
      selectedFormatId: "save_or_eliminate",
      scoring: null,
      eliminated: null,
      ballotPresentation: { status: "sealed", rollCall: [] },
    });
  });

  it("does not present a contradicted format aggregate as a completed recap", () => {
    const state = new GameState(
      [
        { id: "alice", name: "Alice" },
        { id: "bob", name: "Bob" },
        { id: "charlie", name: "Charlie" },
      ],
      { gameId: "completed-results-contradicted-format", now: fixedClock() },
    );
    state.startRound();
    state.setEmpowered("alice", "initial");
    state.recordFormatMenu("alice", ["save_or_eliminate", "vote_bomb"]);
    state.recordFormatSelected("alice", "save_or_eliminate");
    state.recordFormatBallot({
      formatId: "save_or_eliminate",
      voterId: "alice",
      targetId: "bob",
      polarity: "eliminate",
    });
    state.recordFormatBallot({
      formatId: "save_or_eliminate",
      voterId: "alice",
      targetId: "bob",
      polarity: "eliminate",
    });
    state.recordFormatBallot({
      formatId: "save_or_eliminate",
      voterId: "bob",
      targetId: "charlie",
      polarity: "save",
    });
    state.recordFormatBallot({
      formatId: "save_or_eliminate",
      voterId: "charlie",
      targetId: "bob",
      polarity: "eliminate",
    });
    state.recordFormatResolution({
      formatId: "save_or_eliminate",
      empoweredId: "alice",
      eliminatedId: "bob",
      resolutionKind: "clear",
      tiedPlayerIds: [],
      tiebreakerId: null,
      saveOrEliminate: {
        nets: { alice: 0, bob: -2, charlie: 1 },
        savesReceived: { alice: 0, bob: 0, charlie: 1 },
        eliminateReceived: { alice: 0, bob: 2, charlie: 0 },
      },
      voteBomb: null,
      safetyBounce: null,
    });

    const read = buildCompletedGameResults({ events: state.getCanonicalEvents() });
    expect(read.rounds[0]?.formatRecap).toMatchObject({
      status: "incomplete",
      scoring: null,
      eliminated: null,
      ballotPresentation: { status: "unavailable", rollCall: [] },
    });
  });

  it("includes endgame elimination votes and final jury outcome", () => {
    const read = buildCompletedGameResults({
      events: createJuryGameEvents(),
      terminalResult: { winnerId: "alice", roundsPlayed: 1 },
    });

    expect(read.summary.winner).toEqual({ id: "alice", name: "Alice" });
    expect(read.summary.winnerMethod).toBe("majority");
    expect(read.summary.finalists.map((player) => player.id)).toEqual(["alice", "bob"]);
    expect(read.summary.rankedPlayerIds).toEqual(["alice", "bob", "charlie", "dave"]);
    expect(read.jury.status).toBe("available");
    expect(read.jury.ledger.map((entry) => entry.juror.id)).toEqual(["charlie", "dave"]);
    expect(read.jury.voteCounts).toEqual([
      { finalist: { id: "alice", name: "Alice" }, votes: 2 },
      { finalist: { id: "bob", name: "Bob" }, votes: 0 },
    ]);
    const endgameRounds = read.rounds.flatMap((round) => round.endgameEliminations);
    expect(endgameRounds).toHaveLength(1);
    expect(endgameRounds[0]?.ledger.map((entry) => entry.target.id)).toEqual(["charlie", "charlie", "alice"]);
    expect(read.eliminationOrder.map((entry) => entry.player.id)).toEqual(["dave", "charlie", "bob"]);
    expect(read.eliminationOrder.at(-1)).toMatchObject({
      player: { id: "bob", name: "Bob" },
      source: "jury",
      method: "majority",
    });
  });

  it("supplies stable vote pattern grouping keys without alliance labels", () => {
    const read = buildCompletedGameResults({ events: createStandardRoundEvents("completed-results-patterns") });
    const alice = read.votePatterns.find((pattern) => pattern.player.id === "alice");
    const dave = read.votePatterns.find((pattern) => pattern.player.id === "dave");

    expect(alice?.signature).toContain("empower=bob;expose=charlie");
    expect(dave?.signature).toContain("empower=bob;expose=charlie");
    expect(alice?.groupKey).toBe(dave?.groupKey);
    expect(JSON.stringify(read).toLowerCase()).not.toContain("alliance");
  });

  it("falls back to best-available terminal result when durable events are missing", () => {
    const read = buildCompletedGameResults({
      events: [],
      eventLogStatus: "empty",
      projectionStatus: "empty",
      terminalResult: { winnerId: "winner-player", roundsPlayed: 4 },
    });

    expect(read.source).toBe("best_available_terminal_result");
    expect(read.availability.status).toBe("degraded");
    expect(read.summary.winner).toEqual({ id: "winner-player", name: "winner-player" });
    expect(read.summary.roundsPlayed).toBe(4);
    expect(read.rounds).toEqual([]);
  });

  it("does not trust invalid canonical suffix facts", () => {
    const first = createStandardRoundEvents("completed-results-invalid")[0];
    if (!first) throw new Error("Expected first event");
    const invalid: CanonicalGameEvent = {
      ...first,
      sequence: 3,
      type: "round.started",
      payloadVersion: 1,
      round: 1,
      phase: Phase.LOBBY,
      payload: { round: 1 },
    };

    const read = buildCompletedGameResults({
      events: [first, invalid],
      eventLogStatus: "complete",
      projectionStatus: "complete",
      terminalResult: { winnerId: "alice", roundsPlayed: 1 },
    });

    expect(read.source).toBe("best_available_terminal_result");
    expect(read.availability.status).toBe("degraded");
    expect(read.availability.diagnostics.map((diagnostic) => diagnostic.code)).toContain("canonical_event_replay_failed");
    expect(read.rounds).toEqual([]);
  });

  it("reuses one validated replay across full, compact summary, and selected-round reads for 12-player format and classic games", () => {
    function build12PlayerCompleted(kernel: "format" | "classic"): readonly CanonicalGameEvent[] {
      const players = Array.from({ length: 12 }, (_, index) => ({
        id: `p${index + 1}`,
        name: `Contestant ${index + 1}`,
      }));
      const state = new GameState(players, {
        gameId: `max-cast-${kernel}`,
        now: fixedClock(),
      });
      for (let roundIndex = 0; roundIndex < 8; roundIndex++) {
        state.startRound();
        const alive = state.getAlivePlayers();
        const empoweredTarget = alive[0]!.id;
        const eliminateTarget = alive[alive.length - 1]!.id;
        for (const player of alive) {
          state.recordVote(
            player.id,
            player.id === empoweredTarget ? alive[1]!.id : empoweredTarget,
            player.id === eliminateTarget ? alive[1]!.id : eliminateTarget,
          );
        }
        const { empowered } = state.tallyEmpowerVotes();
        if (kernel === "format") {
          state.recordFormatMenu(empowered, ["majority_elimination", "vote_bomb"]);
          state.recordFormatSelected(empowered, "majority_elimination");
          const totals: Record<string, number> = {};
          for (const player of alive) totals[player.id] = 0;
          for (const player of alive) {
            const target = player.id === eliminateTarget ? alive[0]!.id : eliminateTarget;
            state.recordFormatBallot({
              formatId: "majority_elimination",
              voterId: player.id,
              targetId: target,
              polarity: null,
            });
            totals[target] = (totals[target] ?? 0) + 1;
          }
          state.recordFormatResolution({
            formatId: "majority_elimination",
            empoweredId: empowered,
            eliminatedId: eliminateTarget,
            resolutionKind: "clear",
            tiedPlayerIds: [],
            tiebreakerId: null,
            aggregate: {
              capability: "sealed_elim",
              totals,
              eligiblePlayerIds: alive.map((player) => player.id),
            },
          });
          state.eliminatePlayer(eliminateTarget);
        } else {
          state.setPowerAction({ action: "protect", target: alive[1]!.id });
          const resolved = state.determineCandidates();
          const candidates = resolved.candidates!;
          for (const player of alive) {
            if (candidates.includes(player.id)) continue;
            state.recordCouncilVote(player.id, candidates[0]!);
          }
          const eliminated = state.tallyCouncilVotes(empowered);
          state.eliminatePlayer(eliminated);
        }
      }
      for (const stage of ["reckoning", "tribunal"] as const) {
        state.startRound();
        state.setEndgameStage(stage);
        const alive = state.getAlivePlayers();
        const target = alive[alive.length - 1]!.id;
        for (const player of alive) {
          state.recordEndgameEliminationVote(player.id, player.id === target ? alive[0]!.id : target);
        }
        const eliminated = state.tallyEndgameEliminationVotes();
        state.eliminatePlayer(eliminated);
      }
      state.startRound();
      state.setEndgameStage("judgment");
      const finalists = state.getAlivePlayers();
      for (const juror of state.jury) {
        state.recordJuryVote(juror.playerId, finalists[0]!.id);
      }
      const { winnerId } = state.tallyJuryVotes();
      state.eliminatePlayer(finalists.find((player) => player.id !== winnerId)!.id);
      return state.getCanonicalEvents();
    }

    for (const kernel of ["format", "classic"] as const) {
      const events = build12PlayerCompleted(kernel);
      const validatedReplay = replayCanonicalEventsWithRounds(events);
      expect(validatedReplay.monotonicRounds).toBe(true);
      expect(validatedReplay.roundNumbers).toHaveLength(11);

      const fullDirect = buildCompletedGameResults({ events, gameKernel: kernel });
      const fullReused = buildCompletedGameResults({ events, gameKernel: kernel, validatedReplay });
      expect(fullReused).toEqual(fullDirect);
      expect(fullDirect.summary.playerCount).toBe(12);
      expect(fullDirect.rounds).toHaveLength(11);

      const summary = buildCompletedGameResultsSummary({ events, gameKernel: kernel, validatedReplay });
      expect(summary).toEqual({
        schemaVersion: 1,
        source: fullDirect.source,
        availability: fullDirect.availability,
        summary: fullDirect.summary,
        players: fullDirect.players,
        eliminationOrder: fullDirect.eliminationOrder,
        jury: {
          status: fullDirect.jury.status,
          voteCounts: fullDirect.jury.voteCounts,
          winner: fullDirect.jury.winner,
          method: fullDirect.jury.method,
        },
        rounds: fullDirect.rounds.map((round) => ({
          round: round.round,
          empowered: round.canonicalFacts.roundFacts.standardVote.empowered,
          format: round.formatRecap?.selectedFormatId ?? null,
          eliminations: fullDirect.eliminationOrder.filter((item) => item.round === round.round),
        })),
      });

      for (const expectedRound of fullDirect.rounds) {
        const roundRead = buildCompletedGameResultsRound({
          events,
          round: expectedRound.round,
          gameKernel: kernel,
          validatedReplay,
        });
        expect(roundRead.availability).toEqual(fullDirect.availability);
        expect(roundRead.round).toEqual(expectedRound);
        if (kernel === "format") {
          expect(roundRead.round?.canonicalFacts.roundFacts.power).toBeUndefined();
          expect(roundRead.round?.canonicalFacts.roundFacts.council).toBeUndefined();
        }
      }

      const missing = buildCompletedGameResultsRound({
        events,
        round: 99,
        gameKernel: kernel,
        validatedReplay,
      });
      expect(missing.round).toBeNull();
    }
  });

  it("matches degraded and unavailable handling across summary and round-detail builders", () => {
    const emptySummary = buildCompletedGameResultsSummary({
      events: [],
      eventLogStatus: "empty",
      projectionStatus: "empty",
    });
    const emptyRound = buildCompletedGameResultsRound({
      events: [],
      round: 1,
      eventLogStatus: "empty",
      projectionStatus: "empty",
    });
    expect(emptySummary.availability.status).toBe("unavailable");
    expect(emptySummary.rounds).toEqual([]);
    expect(emptyRound.availability.status).toBe("unavailable");
    expect(emptyRound.round).toBeNull();

    const invalidSummary = buildCompletedGameResultsSummary({
      events: createStandardRoundEvents("invalid-summary"),
      eventLogStatus: "invalid",
      projectionStatus: "failed",
    });
    const invalidRound = buildCompletedGameResultsRound({
      events: createStandardRoundEvents("invalid-round"),
      round: 1,
      eventLogStatus: "invalid",
      projectionStatus: "failed",
    });
    expect(invalidSummary.availability.status).toBe("unavailable");
    expect(invalidRound.availability.status).toBe("unavailable");
    expect(invalidRound.round).toBeNull();
  });
});

function playerResult(id: string, name: string) {
  return { id, name };
}
