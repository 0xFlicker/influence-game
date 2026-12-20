import { describe, expect, it } from "bun:test";
import {
  hydrateCompactGamePresentation,
  hydrateCompactReplayWatchFrames,
  type GameDetail,
  type GamePresentation,
  type GameWatchReplayFrame,
  type GameWatchState,
  type PhaseKey,
  type TranscriptEntry,
  type WsViewerEvent,
} from "../lib/api";
import { createEdgeSmokeDuskEvents, Phase, projectViewerDecisionEvent } from "@influence/engine";
import { createFormatKernelViewerScenario } from "@influence/engine/fixtures/format-kernel-viewer";
import { compileFormatPresentationPrefix } from "../app/games/[slug]/components/format-presentation-model";
import { formatSnapshotForPresentationCursor } from "../app/games/[slug]/components/dramatic-replay-viewer";
import type { FormatPresentationSnapshot } from "../app/games/[slug]/components/types";
import {
  PRESENTATION_HYDRATION_ATTEMPT_TIMEOUT_MS,
  advancePresentationHydrationFailure,
  applyStructuredPostVotePressureSummaries,
  applyWatchStateToGameDetail,
  buildMatchWatchModel,
  getGamePresentationRouteDecision,
  getMatchWatchRouteDecision,
  mergeGameWatchReplayFrames,
  shouldApplyWatchStateUpdate,
  withPresentationHydrationDeadline,
  watchStatusToPlayerState,
} from "../app/games/[slug]/components/match-watch-model";

function baseGame(): GameDetail {
  return {
    playerCount: 2,
    id: "game-1",
    slug: "public-game",
    status: "in_progress",
    currentRound: 1,
    maxRounds: 8,
    currentPhase: "INTRODUCTION",
    players: [
      {
        id: "p1",
        name: "Alice",
        persona: "strategic",
        status: "alive",
        shielded: false,
      },
      {
        id: "p2",
        name: "Bob",
        persona: "diplomat",
        status: "alive",
        shielded: false,
      },
    ],
    modelLabel: "OpenAI gpt-5-mini · Adaptive",
    visibility: "public",
    createdAt: "2026-06-20T00:00:00.000Z",
  };
}

function watchState(overrides: Partial<GameWatchState> = {}): GameWatchState {
  return {
    schemaVersion: 6,
    retrospective: { outcome: null, status: "unavailable", statementCount: 0, requiredStatements: 2, nextActorId: null },
    gameId: "game-1",
    slug: "public-game",
    status: "in_progress",
    source: "durable_projection",
    currentRound: 2,
    currentPhase: "VOTE",
    maxRounds: 8,
    eventCursor: {
      sequence: 12,
      source: "trusted_prefix",
      eventType: "phase_changed",
      createdAt: "2026-06-20T00:01:00.000Z",
    },
    projection: {
      availability: "available",
      eventLogStatus: "complete",
      projectionStatus: "complete",
      eventCount: 12,
      trustedEventCount: 12,
      validPrefixLength: 12,
      lastTrustedSequence: 12,
      diagnostics: [],
    },
    players: [
      {
        id: "p1",
        name: "Alice",
        persona: "Alice watches the table carefully.",
        personaKey: "observer",
        currentAgent: {
          name: "Current Alice",
          avatarUrl: "https://example.test/alice-current.png",
          role: {
            key: "observer",
            label: "Observer",
          },
          competition: {
            gamesPlayed: 7,
            wins: 2,
            winRate: 2 / 7,
          },
        },
        status: "alive",
        shielded: true,
        pressureStatus: "empowered",
      },
      {
        id: "p2",
        name: "Bob",
        persona: "diplomat",
        personaKey: "diplomat",
        status: "eliminated",
        shielded: false,
      },
    ],
    counts: {
      totalPlayers: 2,
      alivePlayers: 1,
      eliminatedPlayers: 1,
      unknownPlayers: 0,
    },
    final: {
      status: "not_final",
    },
    ...overrides,
  };
}

function transcriptEntry(overrides: Partial<TranscriptEntry> = {}): TranscriptEntry {
  return {
    id: 1,
    gameId: "game-1",
    round: 1,
    phase: "VOTE",
    fromPlayerId: null,
    fromPlayerName: null,
    scope: "system",
    toPlayerIds: null,
    text: "Voting is open.",
    timestamp: 1,
    ...overrides,
  };
}

function replayPressureMessages(phase: PhaseKey = "MINGLE"): TranscriptEntry[] {
  return [
    transcriptEntry({
      id: 1,
      text: "Alice votes: empower=Alice, expose=Bob",
    }),
    transcriptEntry({
      id: 2,
      text: "Bob votes: empower=Alice, expose=Cara",
    }),
    transcriptEntry({
      id: 3,
      text: "Cara votes: empower=Alice, expose=Bob",
    }),
    transcriptEntry({
      id: 4,
      text: "Dax votes: empower=Bob, expose=Dax",
    }),
    transcriptEntry({
      id: 5,
      text: "Empowered: Alice",
    }),
    transcriptEntry({
      id: 6,
      text: "Initial Council pair resolved before Mingle: Bob and Cara (exposure_bench)",
    }),
    transcriptEntry({
      id: 7,
      text: "Post-vote pressure: Alice is empowered. Council candidates: Bob (2), Cara (1). At-risk if a shield is granted: Dax (1).",
    }),
    transcriptEntry({
      id: 8,
      phase,
      text: "The room reacts to the vote.",
    }),
  ];
}

function replayFrame(
  players: GameWatchReplayFrame["players"],
  overrides: Partial<Omit<GameWatchReplayFrame, "players" | "counts">> = {},
): GameWatchReplayFrame {
  const alivePlayers = players.filter((player) => player.status === "alive").length;
  const eliminatedPlayers = players.filter((player) => player.status === "eliminated").length;
  return {
    schemaVersion: 2,
    gameId: "game-1",
    slug: "public-game",
    sequence: 1,
    eventType: "power.candidates_resolved",
    timestamp: 1,
    round: 1,
    phase: "MINGLE",
    ...overrides,
    players,
    counts: {
      totalPlayers: players.length,
      alivePlayers,
      eliminatedPlayers,
      unknownPlayers: players.length - alivePlayers - eliminatedPlayers,
    },
  };
}

describe("match watch model", () => {
  it("retains saved model selections through watch hydration and live/replay cast cards", () => {
    const preference = { catalogId: "katana:gemma-4-31b" };
    const state = watchState({ players: baseGame().players.map((player, index) => ({
      ...player, ...(index === 0 ? { modelPreference: preference } : {}),
    })) });
    const game = applyWatchStateToGameDetail(baseGame(), state);
    expect(game.players[0]?.modelPreference).toEqual(preference);
    for (const live of [true, false]) {
      for (const withFrame of [true, false]) {
        const model = buildMatchWatchModel({ game, messages: [], live,
          playbackState: { round: 1, phase: "MINGLE", canonicalSequence: 1, players: game.players, visibleMessages: [] },
          replayFrames: withFrame ? [replayFrame(state.players)] : [],
        });
        expect(model.players.find(card => card.player.id === "p1")?.player.modelPreference).toEqual(preference);
        expect(model.players.find(card => card.player.id === "p2")?.player.modelPreference).toBeUndefined();
      }
    }
    const cleared = applyWatchStateToGameDetail(game, watchState({ players: baseGame().players }));
    expect(cleared.players[0]?.modelPreference).toBeUndefined();
  });
  it("accepts a projected edge-smoke-dusk classic decision in a v3 replay frame", () => {
    const edgePowerEvent = createEdgeSmokeDuskEvents("edge-smoke-dusk-web-proof").find(
      (event) => event.type === "power.action_set",
    );
    if (!edgePowerEvent) throw new Error("Expected edge-smoke-dusk Power event");
    const viewerDecisionEvent = projectViewerDecisionEvent(edgePowerEvent);
    if (!viewerDecisionEvent || viewerDecisionEvent.type !== "power.action_set") {
      throw new Error("Expected viewer-safe classic Power event");
    }
    const visibleMessage = transcriptEntry({
      round: viewerDecisionEvent.round,
      phase: "POWER",
      timestamp: Date.parse(viewerDecisionEvent.timestamp),
    });
    const frame = replayFrame(baseGame().players, {
      schemaVersion: 3,
      gameId: "edge-smoke-dusk-web-proof",
      slug: "edge-smoke-dusk",
      sequence: viewerDecisionEvent.sequence,
      timestamp: Date.parse(viewerDecisionEvent.timestamp),
      round: viewerDecisionEvent.round,
      phase: "POWER",
      viewerDecisionEvent,
    });

    const model = buildMatchWatchModel({
      game: baseGame(),
      messages: [visibleMessage],
      live: false,
      playbackState: {
        round: viewerDecisionEvent.round,
        phase: "POWER",
        players: baseGame().players,
        visibleMessages: [visibleMessage],
      },
      replayFrames: [frame],
    });

    expect(frame.viewerDecisionEvent).toEqual(viewerDecisionEvent);
    expect(model.phase).toBe("POWER");
    expect(JSON.stringify(frame)).not.toContain("sourcePointers");
  });

  it("accepts v3 replay frames and live format decision events", () => {
    const liveEvent: Extract<WsViewerEvent, { type: "viewer_decision_event" }> = {
      type: "viewer_decision_event",
      gameId: "game-1",
      event: {
        sequence: 13,
        timestamp: "2026-07-26T00:00:00.000Z",
        round: 1,
        phase: Phase.FORMAT_RESOLVE,
        type: "format.safety_bounce_pointer",
        payload: {
          actorId: "p1",
          targetId: "p2",
          classification: "safe",
        },
      },
    };
    const frame = replayFrame(watchState().players, {
      schemaVersion: 3,
      phase: "FORMAT_RESOLVE",
      viewerDecisionEvent: liveEvent.event,
    });

    expect(frame.viewerDecisionEvent).toEqual(liveEvent.event);
    expect(frame.phase).toBe("FORMAT_RESOLVE");

  });

  it("applies watch state as the authoritative shell state", () => {
    const next = applyWatchStateToGameDetail(baseGame(), watchState());

    expect(next.currentRound).toBe(2);
    expect(next.currentPhase).toBe("VOTE");
    expect(next.players.find((player) => player.id === "p1")?.shielded).toBe(true);
    expect(next.players.find((player) => player.id === "p1")).toMatchObject({
      persona: "Alice watches the table carefully.",
      personaKey: "observer",
      pressureStatus: "empowered",
      currentAgent: {
        name: "Current Alice",
        avatarUrl: "https://example.test/alice-current.png",
      },
    });
    expect(next.players.find((player) => player.id === "p2")?.status).toBe("eliminated");
    expect(next.watchState?.eventCursor.sequence).toBe(12);
  });

  it("guards stale watch state cursors", () => {
    const state = watchState();

    expect(shouldApplyWatchStateUpdate(13, state, "in_progress", "not_final")).toBe(false);
    expect(shouldApplyWatchStateUpdate(12, state, "in_progress", "not_final")).toBe(false);
    expect(shouldApplyWatchStateUpdate(11, state, "in_progress", "not_final")).toBe(true);
  });

  it("applies same-cursor terminal status transitions", () => {
    const state = watchState({
      status: "completed",
      currentPhase: "END",
      final: {
        status: "final",
        winner: {
          id: "p1",
          name: "Alice",
          source: "durable_projection",
        },
      },
      winner: {
        id: "p1",
        name: "Alice",
      },
    });

    expect(shouldApplyWatchStateUpdate(12, state, "in_progress", "not_final")).toBe(true);
    expect(shouldApplyWatchStateUpdate(12, state, "completed", "final")).toBe(false);
  });

  it("keeps unknown watch status from inventing a player transition", () => {
    expect(watchStatusToPlayerState("unknown", "eliminated")).toBe("eliminated");
    expect(watchStatusToPlayerState("unknown")).toBe("unknown");
  });

  it("clears stale pressure fields when the newest watch state omits them", () => {
    const next = applyWatchStateToGameDetail(
      {
        ...baseGame(),
        players: baseGame().players.map((player) => ({
          ...player,
          pressureStatus: "locked_at_risk" as const,
          exposeScore: 2,
        })),
      },
      watchState({
        players: [
          {
            id: "p1",
            name: "Alice",
            persona: "strategic",
            status: "alive",
            shielded: false,
          },
          {
            id: "p2",
            name: "Bob",
            persona: "diplomat",
            status: "alive",
            shielded: false,
          },
        ],
      }),
    );

    expect(next.players.some((player) => player.pressureStatus || player.exposeScore !== undefined)).toBe(false);
  });

  it("preserves current agent data from older watch states and honors explicit unavailable state", () => {
    const currentAgent = watchState().players[0]!.currentAgent;
    const game = {
      ...baseGame(),
      players: baseGame().players.map((player) => (
        player.id === "p1" ? { ...player, currentAgent } : player
      )),
    };
    const olderState = watchState({
      schemaVersion: 6,
      players: watchState().players.map((player) => {
        const olderPlayer = { ...player };
        delete olderPlayer.currentAgent;
        return olderPlayer;
      }),
    });
    const unavailableState = watchState({
      players: watchState().players.map((player) => (
        player.id === "p1" ? { ...player, currentAgent: null } : player
      )),
    });

    expect(applyWatchStateToGameDetail(game, olderState).players[0]?.currentAgent)
      .toEqual(currentAgent);
    expect(applyWatchStateToGameDetail(game, unavailableState).players[0]?.currentAgent)
      .toBeNull();
  });

  it("preserves historical replay copy while applying current agent data through reconstruction", () => {
    const baselineCurrentAgent = watchState().players[0]!.currentAgent;
    const players = baseGame().players.map((player) => (
      player.id === "p1" ? { ...player, currentAgent: baselineCurrentAgent } : player
    ));
    const frame = replayFrame([
      {
        ...players[0]!,
        name: "Historical Frame Alice",
        currentAgent: {
          ...baselineCurrentAgent!,
          name: "Alice After Edit",
          avatarUrl: "https://example.test/alice-after-edit.png",
        },
      },
      { ...players[1]!, currentAgent: null },
    ]);

    const model = buildMatchWatchModel({
      game: { ...baseGame(), players },
      messages: [],
      live: false,
      playbackState: {
        round: 1,
        phase: "MINGLE",
        players,
        visibleMessages: [],
      },
      replayFrames: [frame],
    });
    const alice = model.players.find((card) => card.player.id === "p1")?.player;

    expect(alice?.name).toBe("Alice");
    expect(alice?.persona).toBe("strategic");
    expect(alice?.currentAgent).toMatchObject({
      name: "Alice After Edit",
      avatarUrl: "https://example.test/alice-after-edit.png",
    });
  });

  it("keeps repairable visual pauses on the live presentation route", () => {
    const paused = { ...baseGame(), status: "suspended" as const, visualMode: true, visualPaused: true };
    expect(getMatchWatchRouteDecision(paused, [])).toEqual({ eligible: true, mode: "live", reason: "live_game" });
    expect(getMatchWatchRouteDecision({ ...paused, visualPaused: false }, []).eligible).toBe(false);
    expect(getMatchWatchRouteDecision({ ...paused, status: "in_progress", visualPaused: false }, []).mode).toBe("live");
  });

  it("routes live games and explicit completed transcript replays into the shell", () => {
    const liveDecision = getMatchWatchRouteDecision(baseGame(), []);
    expect(liveDecision).toEqual({
      eligible: true,
      mode: "live",
      reason: "live_game",
    });

    const completedGame = {
      ...baseGame(),
      status: "completed" as const,
      currentPhase: "END" as const,
    };
    const replayTranscript = [
      {
        id: 1,
        gameId: "game-1",
        round: 1,
        phase: "END" as const,
        fromPlayerId: null,
        fromPlayerName: null,
        scope: "system" as const,
        toPlayerIds: null,
        text: "Game over.",
        timestamp: 1,
      },
    ];

    expect(getMatchWatchRouteDecision(completedGame, replayTranscript)).toEqual({
      eligible: false,
      mode: null,
      reason: "completed_choice",
    });

    const replayDecision = getMatchWatchRouteDecision(completedGame, replayTranscript, "replay");

    expect(replayDecision).toEqual({
      eligible: true,
      mode: "replay",
      reason: "replay_transcript",
    });
  });

  it("routes stored and inferred kernels without overriding a stored contradiction", () => {
    expect(getGamePresentationRouteDecision({
      ...baseGame(),
      gameKernel: "format",
      gameKernelSource: "stored",
      gameKernelDiagnostics: [],
    })).toEqual({
      route: "format",
      source: "stored",
      incomplete: false,
      diagnostics: [],
    });

    expect(getGamePresentationRouteDecision({
      ...baseGame(),
      gameKernel: "classic",
      gameKernelSource: "stored",
      gameKernelDiagnostics: [{
        code: "stored_kernel_event_contradiction",
        message: "Stored classic kernel contradicts trusted format evidence.",
        storedKernel: "classic",
        evidenceKernel: "format",
        eventType: "format.menu_offered",
        sequence: 12,
      }],
    })).toEqual({
      route: "classic",
      source: "stored",
      incomplete: true,
      diagnostics: [
        expect.objectContaining({ code: "stored_kernel_event_contradiction" }),
      ],
    });

    expect(getGamePresentationRouteDecision(baseGame())).toEqual({
      route: "classic",
      source: "inferred",
      incomplete: false,
      diagnostics: [],
    });
  });

  it("backfills lower trusted frames and replaces same-sequence synthetic frames", () => {
    const existing = replayFrame(baseGame().players, {
      sequence: 10,
      schemaVersion: 3,
    });
    const authoritative = { ...existing, eventType: "format.selected" };
    const lower = replayFrame(baseGame().players, {
      sequence: 9,
      schemaVersion: 3,
    });
    const sparseDecision = replayFrame(baseGame().players, {
      sequence: 14,
      schemaVersion: 3,
      viewerDecisionEvent: {
        sequence: 14,
        timestamp: "2026-07-26T00:00:00.000Z",
        round: 1,
        phase: Phase.FORMAT_PICK,
        type: "format.selected",
        payload: {
          empoweredId: "p1",
          formatId: "vote_bomb",
        },
      },
    });

    const merged = mergeGameWatchReplayFrames(
      [existing],
      [sparseDecision, lower, authoritative],
      "game-1",
    );

    expect(merged.map((frame) => frame.sequence)).toEqual([9, 10, 14]);
    expect(merged.find((frame) => frame.sequence === 10)).toBe(authoritative);
    expect(mergeGameWatchReplayFrames(merged, [lower, authoritative], "game-1")).toBe(
      merged,
    );
  });

  it("allows sufficient time for cold database wake and large presentation hydration", () => {
    expect(PRESENTATION_HYDRATION_ATTEMPT_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
  });

  it("rehydrates compact presentation frame players without leaking final watchState status", () => {
    const baseWatchState: GameWatchState = {
      schemaVersion: 6,
      gameId: "game-1",
      slug: "public-game",
      status: "completed",
      source: "durable_projection",
      eventCursor: { sequence: 10, source: "trusted_prefix", eventType: "format.resolved" },
      projection: {
        availability: "available",
        eventLogStatus: "complete",
        projectionStatus: "complete",
        eventCount: 10,
        trustedEventCount: 10,
        validPrefixLength: 10,
        lastTrustedSequence: 10,
        diagnostics: [],
      },
      currentRound: 2,
      currentPhase: "END",
      maxRounds: 8,
      final: { status: "final" },
      counts: { totalPlayers: 2, alivePlayers: 1, eliminatedPlayers: 1, unknownPlayers: 0 },
      players: [
        {
          id: "p1",
          name: "Alice",
          persona: "Long persona text for Alice",
          personaKey: "strategic",
          status: "eliminated",
          shielded: false,
          pressureStatus: "locked_at_risk",
          exposeScore: 3,
          avatarUrl: "/api/agent-profiles/images/alice",
          currentAgent: null,
        },
        {
          id: "p2",
          name: "Bob",
          persona: "Long persona text for Bob",
          personaKey: "loyal",
          status: "alive",
          shielded: true,
          avatarUrl: "/api/agent-profiles/images/bob",
          currentAgent: null,
        },
      ],
      retrospective: { status: "completed", statementCount: 2, requiredStatements: 2, nextActorId: null, outcome: null },
    };
    const compact: GamePresentation = {
      gameId: "game-1",
      throughSequence: 10,
      phaseStartSequence: 1,
      status: "completed",
      finished: true,
      watchState: baseWatchState,
      frames: [
        {
          schemaVersion: 3,
          gameId: "game-1",
          slug: "public-game",
          sequence: 1,
          eventType: "game.phase_entered",
          timestamp: 100,
          round: 1,
          phase: "INTRODUCTION",
          counts: { totalPlayers: 2, alivePlayers: 2, eliminatedPlayers: 0, unknownPlayers: 0 },
          players: [
            { id: "p1", name: "Alice", status: "alive", shielded: true } as GameWatchReplayFrame["players"][number],
            { id: "p2", name: "Bob", status: "alive", shielded: false, pressureStatus: "empowered", exposeScore: 1 } as GameWatchReplayFrame["players"][number],
          ],
        },
      ],
      messages: [],
    };
    const hydrated = hydrateCompactGamePresentation(compact);
    const framePlayers = hydrated.frames[0]!.players;
    expect(framePlayers[0]).toEqual({
      id: "p1",
      name: "Alice",
      persona: "Long persona text for Alice",
      personaKey: "strategic",
      status: "alive",
      shielded: true,
      avatarUrl: "/api/agent-profiles/images/alice",
      currentAgent: null,
    });
    expect("pressureStatus" in framePlayers[0]!).toBe(false);
    expect("exposeScore" in framePlayers[0]!).toBe(false);
    expect(framePlayers[1]).toEqual({
      id: "p2",
      name: "Bob",
      persona: "Long persona text for Bob",
      personaKey: "loyal",
      status: "alive",
      shielded: false,
      pressureStatus: "empowered",
      exposeScore: 1,
      avatarUrl: "/api/agent-profiles/images/bob",
      currentAgent: null,
    });
  });

  it("rehydrates compact replay watch frames from frame[0] without leaking frame[0] dynamic status", () => {
    const frames: GameWatchReplayFrame[] = [
      {
        schemaVersion: 3,
        gameId: "game-1",
        slug: "public-game",
        sequence: 1,
        eventType: "game.phase_entered",
        timestamp: 100,
        round: 1,
        phase: "INTRODUCTION",
        counts: { totalPlayers: 2, alivePlayers: 2, eliminatedPlayers: 0, unknownPlayers: 0 },
        players: [
          {
            id: "p1",
            name: "Alice",
            persona: "Long persona text for Alice",
            personaKey: "strategic",
            status: "alive",
            shielded: true,
            pressureStatus: "empowered",
            exposeScore: 2,
            avatarUrl: "/api/agent-profiles/images/alice",
            currentAgent: null,
          },
        ],
      },
      {
        schemaVersion: 3,
        gameId: "game-1",
        slug: "public-game",
        sequence: 2,
        eventType: "format.resolved",
        timestamp: 200,
        round: 1,
        phase: "FORMAT_RESOLVE",
        counts: { totalPlayers: 2, alivePlayers: 1, eliminatedPlayers: 1, unknownPlayers: 0 },
        players: [
          { id: "p1", name: "Alice", status: "eliminated", shielded: false } as GameWatchReplayFrame["players"][number],
        ],
      },
    ];
    const hydrated = hydrateCompactReplayWatchFrames(frames);
    expect(hydrated[1]!.players[0]).toEqual({
      id: "p1",
      name: "Alice",
      persona: "Long persona text for Alice",
      personaKey: "strategic",
      status: "eliminated",
      shielded: false,
      avatarUrl: "/api/agent-profiles/images/alice",
      currentAgent: null,
    });
    expect("pressureStatus" in hydrated[1]!.players[0]!).toBe(false);
    expect("exposeScore" in hydrated[1]!.players[0]!).toBe(false);
  });

  it("bounds each presentation hydration attempt with an aborting deadline", async () => {
    const generation = new AbortController();
    let attemptWasAborted = false;

    await expect(withPresentationHydrationDeadline(
      generation.signal,
      (signal) => {
        return new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            attemptWasAborted = signal.aborted;
            reject(signal.reason);
          }, { once: true });
        });
      },
      1,
    )).rejects.toMatchObject({ name: "TimeoutError" });
    expect(attemptWasAborted).toBe(true);
  });

  it("retries presentation hydration at most twice before becoming reloadable", () => {
    const first = advancePresentationHydrationFailure({
      status: "loading",
      retryCount: 0,
    });
    const second = advancePresentationHydrationFailure(first.state);
    const exhausted = advancePresentationHydrationFailure(second.state);

    expect(first).toMatchObject({ shouldRetry: true, state: { retryCount: 1 } });
    expect(second).toMatchObject({ shouldRetry: true, state: { retryCount: 2 } });
    expect(exhausted).toEqual({
      shouldRetry: false,
      state: {
        status: "unavailable",
        retryCount: 2,
      },
    });
  });

  it("allows completed format replay from typed frames without transcript prose", () => {
    const completedFormat = {
      ...baseGame(),
      status: "completed" as const,
      currentPhase: "END" as const,
      gameKernel: "format" as const,
      gameKernelSource: "stored" as const,
      gameKernelDiagnostics: [],
    };
    const typedFrame = replayFrame(baseGame().players, {
      sequence: 12,
      schemaVersion: 3,
      phase: "FORMAT_MENU",
      viewerDecisionEvent: {
        sequence: 12,
        timestamp: "2026-07-26T00:00:00.000Z",
        round: 1,
        phase: Phase.FORMAT_MENU,
        type: "format.menu_offered",
        payload: {
          empoweredId: "p1",
          offeredFormatIds: ["save_or_eliminate", "vote_bomb"],
        },
      },
    });

    expect(getMatchWatchRouteDecision(completedFormat, [], "replay", [typedFrame])).toEqual({
      eligible: true,
      mode: "replay",
      reason: "replay_typed_frames",
    });
  });

  it("keeps waiting, non-entry terminal, and empty completed replay games out of the shell", () => {
    expect(getMatchWatchRouteDecision({
      ...baseGame(),
      status: "waiting",
    }, [])).toEqual({
      eligible: false,
      mode: null,
      reason: "waiting",
    });

    expect(getMatchWatchRouteDecision({
      ...baseGame(),
      status: "completed",
      currentPhase: "END",
    }, [], "replay")).toEqual({
      eligible: false,
      mode: null,
      reason: "no_replay_transcript",
    });

    expect(getMatchWatchRouteDecision({
      ...baseGame(),
      status: "cancelled",
      currentPhase: "END",
    }, [transcriptEntry()])).toEqual({
      eligible: false,
      mode: null,
      reason: "non_entry_terminal",
    });
  });

  it("builds shell display state from watch state before transcript fallbacks", () => {
    const game = applyWatchStateToGameDetail(baseGame(), watchState());
    const model = buildMatchWatchModel({
      game,
      messages: [],
      live: true,
      connStatus: "live",
      selectedPlayerId: "p2",
    });

    expect(model.mode).toBe("live");
    expect(model.roundLabel).toBe("Round 2");
    expect(model.phase).toBe("VOTE");
    expect(model.phaseLabel).toBe("Voting");
    expect(model.counts).toEqual({
      totalPlayers: 2,
      alivePlayers: 1,
      eliminatedPlayers: 1,
      unknownPlayers: 0,
    });
    expect(model.selectedPlayer?.player.name).toBe("Bob");
    expect(model.selectedPlayer?.statusLabel).toBe("Out");
    expect(model.players.find((card) => card.player.id === "p1")?.statusTags.map((tag) => tag.label)).toEqual([
      "Empowered",
      "Shielded",
    ]);
    expect(model.sourceLabel).toBe("Durable Projection");
    expect(model.phaseSegments.find((segment) => segment.key === "VOTE")?.state).toBe("current");
    expect(model.phaseSegments.find((segment) => segment.key === "MINGLE_I")?.state).toBe("past");
    expect(model.phaseSegments.find((segment) => segment.key === "PRE_VOTE_HUDDLE")?.state).toBe("past");
  });

  it("builds pressure status tags for post-vote cast rows", () => {
    const model = buildMatchWatchModel({
      game: {
        ...baseGame(),
        currentPhase: "VOTE",
        players: [
          {
            id: "p1",
            name: "Alice",
            persona: "strategic",
            status: "alive",
            shielded: false,
            pressureStatus: "empowered",
          },
          {
            id: "p2",
            name: "Bob",
            persona: "diplomat",
            status: "alive",
            shielded: false,
            pressureStatus: "locked_at_risk",
            exposeScore: 2,
          },
        ],
      },
      messages: [],
      live: true,
      connStatus: "live",
    });

    expect(model.players.map((card) => card.detail)).toEqual(["Empowered", "Exposed x2"]);
    expect(model.players[0]?.statusTags[0]).toMatchObject({
      kind: "empowered",
      icon: "👑",
      label: "Empowered",
    });
    expect(model.players[1]?.statusTags[0]).toMatchObject({
      kind: "locked_at_risk",
      icon: "⚡",
      label: "Exposed x2",
      title: "2 expose votes locked this Council danger",
    });
  });

  it("suppresses classic pressure and shield tags only on the format route", () => {
    const players: GameDetail["players"] = [
      {
        ...baseGame().players[0]!,
        pressureStatus: "empowered",
        shielded: true,
      },
      {
        ...baseGame().players[1]!,
        pressureStatus: "locked_at_risk",
        exposeScore: 2,
        shielded: true,
      },
    ];
    const classic = buildMatchWatchModel({
      game: { ...baseGame(), currentPhase: "VOTE", players },
      messages: [],
      live: true,
      connStatus: "live",
    });
    const format = buildMatchWatchModel({
      game: {
        ...baseGame(),
        gameKernel: "format",
        gameKernelSource: "stored",
        currentPhase: "VOTE",
        players,
      },
      messages: [],
      live: true,
      connStatus: "live",
    });

    expect(classic.players.map((card) => card.statusTags.map((tag) => tag.label))).toEqual([
      ["Empowered", "Shielded"],
      ["Exposed x2", "Shielded"],
    ]);
    // Format roles wait for the staged snapshot, including Empowered.
    expect(format.players.map((card) => card.statusTags)).toEqual([[], []]);
    expect(format.phaseSegments.map((segment) => segment.key)).toEqual([
      "INTRODUCTION",
      "LOBBY",
      "VOTE",
      "FORMAT_MENU",
      "FORMAT_PICK",
      "FORMAT_MINGLE",
      "FORMAT_RESOLVE",
      "RETROSPECTIVE",
      "END",
    ]);
    expect(format.phaseSegments.some((segment) => segment.key === "COUNCIL")).toBe(false);
  });

  it("does not render duplicate life-state tags when no pressure applies", () => {
    const model = buildMatchWatchModel({
      game: baseGame(),
      messages: [],
      live: true,
      connStatus: "live",
    });

    expect(model.players.map((card) => card.statusLabel)).toEqual(["In", "In"]);
    expect(model.players.map((card) => card.statusTags)).toEqual([[], []]);
    expect(model.players.map((card) => card.detail)).toEqual(["", ""]);
  });

  it("renders replay pressure tags from structured replay watch frames", () => {
    const players = [
      ...baseGame().players,
      {
        id: "p3",
        name: "Cara",
        persona: "watchful",
        status: "alive" as const,
        shielded: false,
      },
      {
        id: "p4",
        name: "Dax",
        persona: "direct",
        status: "alive" as const,
        shielded: false,
      },
    ];
    const model = buildMatchWatchModel({
      game: {
        ...baseGame(),
        status: "completed",
        currentRound: 4,
        currentPhase: "END",
        players,
      },
      messages: [],
      live: false,
      connStatus: "replay",
      playbackState: {
        round: 1,
        phase: "MINGLE",
        players,
        visibleMessages: replayPressureMessages(),
      },
      replayFrames: [
        replayFrame([
          { ...players[0]!, pressureStatus: "empowered" },
          { ...players[1]!, pressureStatus: "locked_at_risk", exposeScore: 2 },
          { ...players[2]!, pressureStatus: "empowered_selected", exposeScore: 1 },
          { ...players[3]!, pressureStatus: "replacement_risk", exposeScore: 1 },
        ]),
      ],
    });

    expect(model.players.map((card) => [card.player.name, card.statusTags.map((tag) => tag.label)])).toEqual([
      ["Alice", ["Empowered"]],
      ["Bob", ["Exposed x2"]],
      ["Cara", ["Selected x1"]],
      ["Dax", ["Bench Risk x1"]],
    ]);
  });

  it("uses replay watch frames to keep tied exposed bench players selectable", () => {
    const players = [
      {
        id: "p1",
        name: "Arden",
        persona: "calm",
        status: "alive" as const,
        shielded: false,
      },
      {
        id: "p2",
        name: "Thane",
        persona: "strategic",
        status: "alive" as const,
        shielded: false,
      },
      {
        id: "p3",
        name: "Echo",
        persona: "loyal",
        status: "alive" as const,
        shielded: false,
      },
      {
        id: "p4",
        name: "Nyx",
        persona: "deceptive",
        status: "alive" as const,
        shielded: false,
      },
      {
        id: "p5",
        name: "Jace",
        persona: "honest",
        status: "alive" as const,
        shielded: false,
      },
      {
        id: "p6",
        name: "Mira",
        persona: "social",
        status: "alive" as const,
        shielded: false,
      },
      {
        id: "p7",
        name: "Atlas",
        persona: "paranoid",
        status: "alive" as const,
        shielded: false,
      },
      {
        id: "p8",
        name: "Vera",
        persona: "aggressive",
        status: "alive" as const,
        shielded: false,
      },
    ];
    const model = buildMatchWatchModel({
      game: {
        ...baseGame(),
        status: "completed",
        currentRound: 4,
        currentPhase: "END",
        players,
      },
      messages: [],
      live: false,
      connStatus: "replay",
      playbackState: {
        round: 1,
        phase: "POWER",
        players,
        visibleMessages: [
          transcriptEntry({ id: 1, text: "Mira votes: empower=Atlas, expose=Nyx" }),
          transcriptEntry({ id: 2, text: "Jace votes: empower=Nyx, expose=Atlas" }),
          transcriptEntry({ id: 3, text: "Thane votes: empower=Atlas, expose=Nyx" }),
          transcriptEntry({ id: 4, text: "Vera votes: empower=Atlas, expose=Jace" }),
          transcriptEntry({ id: 5, text: "Nyx votes: empower=Arden, expose=Vera" }),
          transcriptEntry({ id: 6, text: "Arden votes: empower=Atlas, expose=Nyx" }),
          transcriptEntry({ id: 7, text: "Atlas votes: empower=Mira, expose=Thane" }),
          transcriptEntry({ id: 8, text: "Echo votes: empower=Atlas, expose=Nyx" }),
          transcriptEntry({ id: 9, text: "Empowered: Atlas" }),
          transcriptEntry({
            id: 10,
            text: "Initial Council pair resolved before Mingle: Nyx and Vera (higher_votes_choice)",
          }),
          transcriptEntry({
            id: 11,
            text: "Post-vote pressure: Atlas is empowered. Council candidates: Nyx (4), Vera (1). At-risk if a shield is granted: Jace (1).",
          }),
        ],
      },
      replayFrames: [
        replayFrame([
          players[0]!,
          { ...players[1]!, pressureStatus: "selectable_exposed", exposeScore: 1 },
          players[2]!,
          { ...players[3]!, pressureStatus: "locked_at_risk", exposeScore: 4 },
          { ...players[4]!, pressureStatus: "replacement_risk", exposeScore: 1 },
          players[5]!,
          { ...players[6]!, pressureStatus: "empowered", exposeScore: 1 },
          { ...players[7]!, pressureStatus: "empowered_selected", exposeScore: 1 },
        ], { phase: "POWER" }),
      ],
    });

    expect(model.players.map((card) => [card.player.name, card.statusTags.map((tag) => tag.label)])).toEqual([
      ["Arden", []],
      ["Thane", ["Exposed"]],
      ["Echo", []],
      ["Nyx", ["Exposed x4"]],
      ["Jace", ["Bench Risk x1"]],
      ["Mira", []],
      ["Atlas", ["Empowered"]],
      ["Vera", ["Selected x1"]],
    ]);
  });

  it("marks exactly two exposed replay candidates as exposed and everyone else as fallback risk", () => {
    const players = [
      ...baseGame().players,
      {
        id: "p3",
        name: "Cara",
        persona: "watchful",
        status: "alive" as const,
        shielded: false,
      },
      {
        id: "p4",
        name: "Dax",
        persona: "direct",
        status: "alive" as const,
        shielded: false,
      },
    ];
    const model = buildMatchWatchModel({
      game: {
        ...baseGame(),
        status: "completed",
        currentRound: 4,
        currentPhase: "END",
        players,
      },
      messages: [],
      live: false,
      connStatus: "replay",
      playbackState: {
        round: 1,
        phase: "MINGLE",
        players,
        visibleMessages: [
          transcriptEntry({ id: 1, text: "Alice votes: empower=Alice, expose=Bob" }),
          transcriptEntry({ id: 2, text: "Bob votes: empower=Alice, expose=Cara" }),
          transcriptEntry({ id: 3, text: "Cara votes: empower=Alice, expose=Bob" }),
          transcriptEntry({ id: 4, text: "Dax votes: empower=Alice, expose=Bob" }),
          transcriptEntry({ id: 5, text: "Empowered: Alice" }),
          transcriptEntry({
            id: 6,
            text: "Initial Council pair resolved before Mingle: Bob and Cara (exposure_locked)",
          }),
          transcriptEntry({
            id: 7,
            text: "Post-vote pressure: Alice is empowered. Council candidates: Bob (3), Cara (1). At-risk if a shield is granted: none.",
          }),
        ],
      },
      replayFrames: [
        replayFrame([
          { ...players[0]!, pressureStatus: "empowered" },
          { ...players[1]!, pressureStatus: "locked_at_risk", exposeScore: 3 },
          { ...players[2]!, pressureStatus: "locked_at_risk", exposeScore: 1 },
          { ...players[3]!, pressureStatus: "fallback_risk" },
        ]),
      ],
    });

    expect(model.players.map((card) => [card.player.name, card.statusTags.map((tag) => tag.label)])).toEqual([
      ["Alice", ["Empowered"]],
      ["Bob", ["Exposed x3"]],
      ["Cara", ["Exposed"]],
      ["Dax", ["Fallback Risk"]],
    ]);
  });

  it("rewrites generated post-vote summary copy from structured replay frames", () => {
    const players = [
      ...baseGame().players,
      {
        id: "p3",
        name: "Cara",
        persona: "watchful",
        status: "alive" as const,
        shielded: false,
      },
      {
        id: "p4",
        name: "Dax",
        persona: "direct",
        status: "alive" as const,
        shielded: false,
      },
      {
        id: "p5",
        name: "Echo",
        persona: "quiet",
        status: "alive" as const,
        shielded: false,
      },
    ];
    const messages = [
      transcriptEntry({
        id: 7,
        text: "Post-vote pressure: Alice is empowered. Council candidates: Bob (3), Cara (1). At-risk if a shield is granted: none.",
      }),
    ];

    const corrected = applyStructuredPostVotePressureSummaries({
      messages,
      replayFrames: [
        replayFrame([
          { ...players[0]!, pressureStatus: "empowered" },
          { ...players[1]!, pressureStatus: "locked_at_risk", exposeScore: 3 },
          { ...players[2]!, pressureStatus: "locked_at_risk", exposeScore: 1 },
          { ...players[3]!, pressureStatus: "fallback_risk" },
          { ...players[4]!, pressureStatus: "fallback_risk" },
        ]),
      ],
    });

    expect(corrected[0]?.text).toBe(
      "Post-vote pressure: Alice is empowered. Council candidates: Bob (3), Cara (1). At-risk if a shield is granted: Dax (0), Echo (0).",
    );
  });

  it("keeps shield fallback pull-ups distinct from empowered-selected replay candidates", () => {
    const players = [
      ...baseGame().players,
      {
        id: "p3",
        name: "Cara",
        persona: "watchful",
        status: "alive" as const,
        shielded: false,
      },
      {
        id: "p4",
        name: "Dax",
        persona: "direct",
        status: "alive" as const,
        shielded: false,
      },
    ];
    const model = buildMatchWatchModel({
      game: {
        ...baseGame(),
        status: "completed",
        currentRound: 4,
        currentPhase: "END",
        players,
      },
      messages: [],
      live: false,
      connStatus: "replay",
      playbackState: {
        round: 1,
        phase: "REVEAL",
        players,
        visibleMessages: [
          transcriptEntry({ id: 1, text: "Alice votes: empower=Alice, expose=Bob" }),
          transcriptEntry({ id: 2, text: "Bob votes: empower=Alice, expose=Cara" }),
          transcriptEntry({ id: 3, text: "Cara votes: empower=Alice, expose=Bob" }),
          transcriptEntry({ id: 4, text: "Dax votes: empower=Alice, expose=Bob" }),
          transcriptEntry({ id: 5, text: "Empowered: Alice" }),
          transcriptEntry({
            id: 6,
            text: "Initial Council pair resolved before Mingle: Bob and Cara (exposure_locked)",
          }),
          transcriptEntry({
            id: 7,
            text: "Post-vote pressure: Alice is empowered. Council candidates: Bob (3), Cara (1). At-risk if a shield is granted: none.",
          }),
          transcriptEntry({ id: 8, phase: "POWER", text: "Alice power action: protect -> Bob" }),
          transcriptEntry({ id: 9, phase: "POWER", text: "Bob is protected (shield granted)" }),
          transcriptEntry({ id: 10, phase: "REVEAL", text: "=== REVEAL PHASE === Council candidates: Cara vs Dax" }),
        ],
      },
      replayFrames: [
        replayFrame([
          { ...players[0]!, pressureStatus: "empowered" },
          { ...players[1]!, shielded: true },
          { ...players[2]!, pressureStatus: "locked_at_risk", exposeScore: 1 },
          { ...players[3]!, pressureStatus: "fallback_risk" },
        ], { phase: "REVEAL" }),
      ],
    });

    expect(model.players.map((card) => [card.player.name, card.statusTags.map((tag) => tag.label)])).toEqual([
      ["Alice", ["Empowered"]],
      ["Bob", ["Shielded"]],
      ["Cara", ["Exposed"]],
      ["Dax", ["Fallback Risk"]],
    ]);
  });

  it("clears replay pressure outside the vote-to-council window", () => {
    const model = buildMatchWatchModel({
      game: baseGame(),
      messages: [],
      live: false,
      connStatus: "replay",
      playbackState: {
        round: 1,
        phase: "LOBBY",
        players: baseGame().players.map((player) => ({
          ...player,
          pressureStatus: "locked_at_risk" as const,
          exposeScore: 2,
        })),
        visibleMessages: replayPressureMessages("LOBBY"),
      },
    });

    expect(model.players.map((card) => card.statusTags)).toEqual([[], []]);
    expect(model.players.map((card) => card.detail)).toEqual(["", ""]);
  });

  it("uses replay playback state over terminal watch state for completed replay chrome", () => {
    const game = applyWatchStateToGameDetail(baseGame(), watchState({
      status: "completed",
      currentRound: 4,
      currentPhase: "END",
      players: [
        {
          id: "p1",
          name: "Alice",
          persona: "strategic",
          status: "alive",
          shielded: true,
        },
        {
          id: "p2",
          name: "Bob",
          persona: "diplomat",
          status: "eliminated",
          shielded: false,
        },
      ],
      counts: {
        totalPlayers: 2,
        alivePlayers: 1,
        eliminatedPlayers: 1,
        unknownPlayers: 0,
      },
      final: {
        status: "final",
        winner: {
          id: "p1",
          name: "Alice",
          source: "durable_projection",
        },
      },
    }));
    const model = buildMatchWatchModel({
      game,
      messages: [],
      live: false,
      connStatus: "replay",
      playbackState: {
        round: 1,
        phase: "LOBBY",
        players: baseGame().players,
        visibleMessages: [
          {
            id: 2,
            gameId: "game-1",
            round: 1,
            phase: "LOBBY",
            fromPlayerId: "p2",
            fromPlayerName: "Bob",
            scope: "public",
            toPlayerIds: null,
            text: "This is still the lobby.",
            timestamp: 2,
          },
        ],
      },
    });

    expect(model.roundLabel).toBe("Round 1");
    expect(model.phase).toBe("LOBBY");
    expect(model.phaseLabel).toBe("Public Lobby");
    expect(model.counts.alivePlayers).toBe(2);
    expect(model.counts.eliminatedPlayers).toBe(0);
    expect(model.selectedPlayer?.player.name).toBe("Alice");
    expect(model.selectedPlayer?.detail).toBe("");
    expect(model.selectedPlayer?.statusTags).toEqual([]);
    expect(model.latestPublicMessage?.text).toBe("This is still the lobby.");
    expect(model.phaseSegments.find((segment) => segment.key === "LOBBY")?.state).toBe("current");
    expect(model.phaseSegments.find((segment) => segment.key === "END")?.state).toBe("future");
  });

  it("keeps the phase rail current for diary and jury subphases", () => {
    const diaryModel = buildMatchWatchModel({
      game: {
        ...baseGame(),
        currentPhase: "DIARY_ROOM",
      },
      messages: [],
      live: true,
      connStatus: "live",
    });
    const juryModel = buildMatchWatchModel({
      game: {
        ...baseGame(),
        status: "completed",
        currentPhase: "JURY_QUESTIONS",
      },
      messages: [],
      live: false,
      connStatus: "replay",
    });

    expect(diaryModel.phase).toBe("DIARY_ROOM");
    expect(diaryModel.phaseLabel).toBe("Diary Room");
    expect(diaryModel.phaseSegments.find((segment) => segment.key === "LOBBY")?.state).toBe("current");
    expect(juryModel.phase).toBe("JURY_QUESTIONS");
    expect(juryModel.phaseLabel).toBe("Jury Questions");
    expect(juryModel.phaseSegments.find((segment) => segment.key === "END")?.state).toBe("current");
  });

  it("keeps historical whisper separate from current mingle in the watch rail", () => {
    const model = buildMatchWatchModel({
      game: {
        ...baseGame(),
        currentPhase: "WHISPER",
      },
      messages: [],
      live: false,
      connStatus: "replay",
    });

    expect(model.phase).toBe("WHISPER");
    expect(model.phaseLabel).toBe("Whisper");
    expect(model.phaseSegments.map((segment) => segment.key)).toContain("WHISPER");
    expect(model.phaseSegments.find((segment) => segment.key === "WHISPER")?.state).toBe("current");
    expect(model.phaseSegments.map((segment) => segment.key)).not.toContain("MINGLE");
  });
});

describe("format cast roles follow the presented snapshot", () => {
  const fixture = createFormatKernelViewerScenario("two_names_used_tie");
  const decisions = fixture.decisions.filter((event) => event.sequence <= 7).map((event) => {
    if (event.type === "format.two_names_setup") {
      return { ...event, payload: { ...event.payload, overrideHolderId: "lyra" } };
    }
    if (event.type === "format.two_names_override_used") {
      return { ...event, payload: { ...event.payload, overrideHolderId: "lyra" } };
    }
    return event;
  });
  const compilation = compileFormatPresentationPrefix({ gameId: "game-1", gameKernel: "format", roster: fixture.roster, decisions });
  const players = fixture.roster.map((player) => ({ ...player, persona: "strategic", status: "alive" as const, shielded: false }));
  const game = { ...baseGame(), gameKernel: "format" as const, players };
  function cards(snapshot: FormatPresentationSnapshot | null, round = 2, phase: PhaseKey = "FORMAT_MINGLE", live = false) {
    return buildMatchWatchModel({ game, messages: [], live, playbackState: { round, phase, players, visibleMessages: [], formatSnapshot: snapshot } }).players;
  }
  function labels(snapshot: FormatPresentationSnapshot | null, live = false) {
    return Object.fromEntries(cards(snapshot, 2, "FORMAT_MINGLE", live).map((card) => [card.player.id, card.statusTags.map((tag) => tag.label)]));
  }
  function snapshotAt(kind: string) {
    const cursor = compilation.cues.findIndex((cue) => cue.kind === kind);
    expect(cursor).toBeGreaterThanOrEqual(0);
    return formatSnapshotForPresentationCursor(compilation.cues, cursor, 2);
  }

  it("reveals nominees and Override separately even at the same canonical sequence, and rewinds", () => {
    expect(compilation.status).toBe("ready");
    for (const live of [false, true]) {
      expect(labels(snapshotAt("two_names_empowered_intro"), live)).toMatchObject({ atlas: ["Empowered"], lyra: [], echo: [] });
      expect(labels(snapshotAt("two_names_initial_names"), live)).toMatchObject({ atlas: ["Empowered"], lyra: ["Nominee"], echo: ["Nominee"] });
      expect(labels(snapshotAt("two_names_override_draw"), live)).toMatchObject({ atlas: ["Empowered"], lyra: ["Nominee", "Override"], echo: ["Nominee"] });
      expect(labels(snapshotAt("two_names_initial_names"), live).lyra).toEqual(["Nominee"]);
    }
  });

  it("removes a rescued nomination immediately and shows the replacement only when revealed", () => {
    expect(labels(snapshotAt("two_names_override_removed"))).toMatchObject({ lyra: ["Override"], echo: ["Nominee"], rex: [] });
    expect(labels(snapshotAt("two_names_replacement"))).toMatchObject({ lyra: ["Override"], echo: ["Nominee"], rex: ["Nominee"] });
    expect(cards(snapshotAt("two_names_replacement")).find((card) => card.player.id === "lyra")?.statusTags[0]?.title).toContain("used");
  });

  it("clears stale round and endgame roles and never invents roles without a snapshot", () => {
    const snapshot = snapshotAt("two_names_override_draw");
    expect(cards(snapshot, 3).every((card) => card.statusTags.length === 0)).toBe(true);
    expect(cards(snapshot, 2, "JURY_QUESTIONS").every((card) => card.statusTags.length === 0)).toBe(true);
    expect(cards(null).every((card) => card.statusTags.length === 0)).toBe(true);
  });

  it("labels only classified Safety Bounce players and supports Empowered plus Vulnerable", () => {
    const snapshot: FormatPresentationSnapshot = {
      ...compilation.snapshot, activeFormatId: "safety_bounce", twoNames: null,
      safetyBounce: { pointers: [], starterId: "lyra", currentActorId: "atlas", safePlayerIds: ["lyra"], vulnerablePlayerIds: ["atlas"], benchPlayerIds: ["echo", "rex", "nova"] },
    };
    expect(labels(snapshot)).toMatchObject({ atlas: ["Empowered", "Vulnerable"], lyra: ["Safe"], echo: [], rex: [] });
    expect(labels({ ...snapshot, safetyBounce: null })).toMatchObject({ atlas: ["Empowered"], lyra: [], echo: [] });
    expect(labels({ ...snapshot, activeFormatId: "vote_bomb" })).toMatchObject({ atlas: ["Empowered"], lyra: [], echo: [] });
  });
});
