import { describe, expect, it } from "bun:test";
import {
  buildSimulationConfig,
  computeAggregateStats,
  formatAgentTurnTrace,
  formatOperatorActionLine,
  formatRoomAllocationOperatorLine,
  isOperatorHouseSystemLine,
  parseArgs,
  renderMarkdownSummary,
  serializeAgentTurnEvent,
  serializeCanonicalGameEvent,
  type GameResult,
} from "../simulate";
import type { AgentTurnEvent } from "../game-runner";
import type { IAgent } from "../game-runner.types";
import type { CanonicalGameEvent } from "../canonical-events";
import { GameState } from "../game-state";
import { replayCanonicalEvents } from "../game-projection";
import { instrumentGame } from "../simulation-instrumentation";
import { transcriptThinkingFor } from "../phases/phase-runner-context";
import { CURRENT_INFLUENCE_GAME_SCHEMA_VERSION } from "../influence-game-schema";
import { resolveFormatManifest } from "../formats";
import { DEFAULT_CONFIG, MIN_NEW_GAME_PLAYERS, Phase } from "../types";
import type { ServiceTierUsage, TokenUsage } from "../token-tracker";

const ZERO_USAGE: TokenUsage = {
  promptTokens: 0,
  cachedTokens: 0,
  completionTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  callCount: 0,
  emptyResponses: 0,
};

const ZERO_SERVICE_TIER_USAGE: ServiceTierUsage = {};

function gameResult(overrides: Partial<GameResult>): GameResult {
  return {
    gameNumber: 1,
    status: "completed",
    winnerName: "Atlas",
    winnerPersona: "strategic",
    rounds: 2,
    eliminationOrder: [],
    endgameType: "normal",
    playerPersonas: { Atlas: "strategic" },
    durationMs: 100,
    transcriptPath: "game-1.txt",
    jsonPath: "game-1.json",
    progressPath: "game-1-progress.jsonl",
    turnsPath: "game-1-turns.jsonl",
    eventsPath: "game-1-events.jsonl",
    tokenUsage: {
      perAgent: {},
      total: ZERO_USAGE,
      byServiceTier: ZERO_SERVICE_TIER_USAGE,
    },
    instrumentation: instrumentGame([], {}, {}),
    ...overrides,
  };
}

describe("simulation variant config", () => {
  it("uses the shared six-player minimum for new simulator games", () => {
    expect(MIN_NEW_GAME_PLAYERS).toBe(6);
    expect(DEFAULT_CONFIG.minPlayers).toBe(MIN_NEW_GAME_PLAYERS);
    expect(parseArgs([]).players).toBe(MIN_NEW_GAME_PLAYERS);
  });

  it("rejects invalid or under-minimum simulator player counts", () => {
    expect(() => parseArgs(["--players", "5"])).toThrow("at least 6");
    expect(() => parseArgs(["--players", "6.5"])).toThrow("integer");
    expect(() => parseArgs(["--players", "not-a-number"])).toThrow("at least 6");
  });

  it("requires at least six explicitly requested personas", () => {
    expect(() => parseArgs(["--personas", "Atlas,Vera,Finn,Mira,Rex"])).toThrow("at least 6");
  });

  it("builds the byte-for-byte default normal gameplay simulator config without variant aliases", () => {
    const config = buildSimulationConfig();
    const expectedDefault = {
      ...DEFAULT_CONFIG,
      gameSchemaVersion: CURRENT_INFLUENCE_GAME_SCHEMA_VERSION,
      maxRounds: 10,
      formatManifest: resolveFormatManifest(undefined),
      diaryRoomAfterPhases: [],
      powerLobbyAfterVote: false,
      agentActionTimeoutMs: 90_000,
      enableHouseRoundSummaries: true,
      enableHouseLongFormSummaries: false,
    };

    expect(JSON.stringify(config)).toBe(JSON.stringify(expectedDefault));
    expect(config.powerLobbyAfterVote).toBe(false);
    expect(config.mingleSessionsPerRound).toBeUndefined();
    expect("minglePairCooldownRounds" in config).toBe(false);
  });

  it("applies simulator-only LLM call bounds", () => {
    const config = buildSimulationConfig();

    expect(config.maxDiaryFollowUps).toBeUndefined();
    expect(config.diaryRoomAfterPhases).toEqual([]);
    expect("enableStrategicReflections" in config).toBe(false);
    expect(config.agentActionTimeoutMs).toBe(90_000);
  });

  it("honors --max-rounds for pre-endgame format-kernel sims", () => {
    const args = parseArgs(["--players", "8", "--max-rounds", "2"]);
    expect(args.maxRounds).toBe(2);
    const config = buildSimulationConfig({ maxRounds: args.maxRounds });
    expect(config.maxRounds).toBe(2);
  });

  it("parses and freezes an explicit local format manifest", () => {
    const args = parseArgs(["--formats", "vote_bomb,majority_elimination"]);
    expect(args.formatManifest).toEqual(["vote_bomb", "majority_elimination"]);
    expect(buildSimulationConfig({ formatManifest: args.formatManifest }).formatManifest)
      .toEqual(["vote_bomb", "majority_elimination"]);
  });

  it("rejects malformed local format manifests", () => {
    expect(() => parseArgs(["--formats", ""])).toThrow("at least one");
    expect(() => parseArgs(["--formats", "vote_bomb,vote_bomb"])).toThrow("duplicate");
    expect(() => parseArgs(["--formats", "not_registered"])).toThrow("registered");
  });

  it("does not accept obsolete strategic-reflection flags", () => {
    const args = parseArgs(["--strategic-reflections"]);
    const config = buildSimulationConfig();

    expect("enableStrategicReflections" in args).toBe(false);
    expect("enableStrategicReflections" in config).toBe(false);
  });

  it("defaults to operator feed + House summaries without chatty", () => {
    const args = parseArgs([]);

    expect(args.chatty).toBe(false);
    expect(args.operatorFeed).toBe(true);
    expect(args.houseSummaries).toBe(true);
    expect(args.model).toBe("gpt-6-luna");
  });

  it("can disable operator feed and house summaries", () => {
    const args = parseArgs(["--quiet", "--no-house-summaries"]);

    expect(args.operatorFeed).toBe(false);
    expect(args.houseSummaries).toBe(false);
    expect(args.chatty).toBe(false);
  });

  it("formats operator action lines without thinking spam", () => {
    const voteLine = formatOperatorActionLine({
      type: "agent_turn",
      round: 1,
      phase: Phase.VOTE,
      timestamp: 1,
      action: "vote",
      actor: { id: "f", name: "Finn", role: "player" },
      visibility: "private",
      response: { empowerTarget: "lyra" },
      text: "Finn votes: empower=Lyra",
      thinking: "should not appear in operator feed",
    });
    expect(voteLine).toBe("  R1/VOTE: Finn votes: empower=Lyra");
    expect(voteLine).not.toContain("should not appear");

    const lobbyLine = formatOperatorActionLine({
      type: "agent_turn",
      round: 1,
      phase: Phase.LOBBY,
      timestamp: 1,
      action: "lobby-message",
      actor: { id: "r", name: "Rune", role: "player" },
      visibility: "public",
      response: { message: "I care about consistency." },
      text: "I care about consistency.",
    });
    expect(lobbyLine).toBe("  R1/LOBBY Rune: I care about consistency.");

    expect(isOperatorHouseSystemLine("FORMAT LOCKED: vote_bomb. Chosen by Sage.")).toBe(true);
    expect(isOperatorHouseSystemLine("Someone said hello in the lobby")).toBe(false);

    const seating = formatRoomAllocationOperatorLine({
      round: 1,
      phase: Phase.MINGLE_I,
      timestamp: 1,
      from: "House",
      scope: "system",
      text: "Turn 1: Room 1: Finn, Wren | Room 2: Lyra, Rune",
      roomMetadata: {
        rooms: [
          { roomId: 1, round: 1, beat: 1, playerIds: ["a", "b"] },
          { roomId: 2, round: 1, beat: 1, playerIds: ["c", "d"] },
        ],
        excluded: [],
      },
    });
    expect(seating).toContain("rooms — Turn 1: Room 1: Finn, Wren");
  });

  it("defaults hosted OpenAI simulations to Flex with a standard opt-out", () => {
    expect(parseArgs(["--flex"]).flex).toBe(true);
    expect(parseArgs([]).flex).toBe(true);
    expect(parseArgs(["--standard"]).flex).toBe(false);
    expect(parseArgs(["--no-flex"]).flex).toBe(false);
    expect(parseArgs(["--standard", "--flex"]).flex).toBe(true);
  });

  it("parses explicit model catalog and reasoning policy for router simulations", () => {
    const args = parseArgs([
      "--model-catalog",
      "katana:grok-4-3",
      "--reasoning-policy",
      "high",
    ]);

    expect(args.modelCatalogId).toBe("katana:grok-4-3");
    expect(args.reasoningPolicy).toBe("high");
  });

  it("parses the same ordered provider manifest as API-backed simulation", () => {
    const args = parseArgs([
      "--provider-entry", "openai:gpt-5.6-luna,reasoning=action-policy",
      "--provider-entry", "katana:grok-4-5,reasoning=medium,max-calls=12",
      "--provider-entry", "katana:glm-5-2,reasoning=action-policy,max-calls=24",
    ]);

    expect(args.providerManifest).toEqual([
      { catalogId: "openai:gpt-5.6-luna", reasoningPolicy: "action-policy" },
      { catalogId: "katana:grok-4-5", reasoningPolicy: "medium", maxCallsPerGame: 12 },
      { catalogId: "katana:glm-5-2", reasoningPolicy: "action-policy", maxCallsPerGame: 24 },
    ]);
    expect(args.modelCatalogId).toBe("openai:gpt-5.6-luna");
    expect(args.reasoningPolicy).toBe("action-policy");
  });

  it("lets explicit legacy model flags override an environment manifest", () => {
    const previousManifest = process.env.INFLUENCE_SIM_PROVIDER_MANIFEST;
    process.env.INFLUENCE_SIM_PROVIDER_MANIFEST = JSON.stringify([
      { catalogId: "katana:grok-4-5" },
    ]);
    try {
      const args = parseArgs(["--model-catalog", "openai:gpt-5-nano"]);
      expect(args.providerManifest).toBeUndefined();
      expect(args.modelCatalogId).toBe("openai:gpt-5-nano");
    } finally {
      if (previousManifest === undefined) {
        delete process.env.INFLUENCE_SIM_PROVIDER_MANIFEST;
      } else {
        process.env.INFLUENCE_SIM_PROVIDER_MANIFEST = previousManifest;
      }
    }
  });

  it("rejects mixing provider-entry with legacy model flags", () => {
    expect(() => parseArgs([
      "--model-catalog", "openai:gpt-5-nano",
      "--provider-entry", "openai:gpt-5.6-luna",
    ])).toThrow("Do not combine");
  });

  it("supports the short summaries alias and explicit disable flag", () => {
    expect(parseArgs(["--summaries"]).houseSummaries).toBe(true);
    expect(parseArgs(["--summaries", "--no-house-summaries"]).houseSummaries).toBe(false);
  });

  it("enables rich producer simulation mode from CLI args", () => {
    const args = parseArgs(["--rich-producer"]);
    const config = buildSimulationConfig({
      richProducer: args.richProducer,
      enableDiary: args.enableDiary,
    });

    expect(args.richProducer).toBe(true);
    expect(args.enableDiary).toBe(true);
    expect("enableStrategicReflections" in args).toBe(false);
    expect("enableStrategicReflections" in config).toBe(false);
    expect(config.maxDiaryFollowUps).toBeUndefined();
    expect(config.diaryRoomAfterPhases).toEqual([Phase.FORMAT_RESOLVE, Phase.COUNCIL]);
    expect(config.enableHouseRoundSummaries).toBe(true);
    expect(config.enableHouseLongFormSummaries).toBe(true);
  });

  it("can enable bounded diary sessions without rich producer packets", () => {
    const args = parseArgs(["--diary"]);
    const config = buildSimulationConfig({
      richProducer: args.richProducer,
      enableDiary: args.enableDiary,
    });

    expect(args.enableDiary).toBe(true);
    expect(args.richProducer).toBe(false);
    expect(config.diaryRoomAfterPhases).toEqual([Phase.FORMAT_RESOLVE, Phase.COUNCIL]);
    expect(config.enableHouseRoundSummaries).toBe(true);
    expect(config.enableHouseLongFormSummaries).toBe(false);
  });

  it("rejects the retired classic Power Lobby option before provider work", () => {
    expect(() => parseArgs(["--power-lobby-after-vote"])).toThrow("classic Power phase has been retired");
    expect(() => parseArgs(["--power-lobby-after-vote=true"])).toThrow("classic Power phase has been retired");
    expect(() => parseArgs(["--power-lobby"])).toThrow("classic Power phase has been retired");
    expect(() => parseArgs(["--power-lobby=true"])).toThrow("classic Power phase has been retired");
    expect(() => parseArgs(["--no-power-lobby-after-vote"])).toThrow("classic Power phase has been retired");
    expect(() => parseArgs(["--no-power-lobby-after-vote=false"])).toThrow("classic Power phase has been retired");
    expect(() => parseArgs(["--no-power-lobby"])).toThrow("classic Power phase has been retired");
    expect(() => parseArgs(["--no-power-lobby=false"])).toThrow("classic Power phase has been retired");

    const previous = process.env.INFLUENCE_SIM_POWER_LOBBY_AFTER_VOTE;
    process.env.INFLUENCE_SIM_POWER_LOBBY_AFTER_VOTE = "true";
    try {
      expect(() => parseArgs([])).toThrow("classic Power phase has been retired");
    } finally {
      if (previous === undefined) {
        delete process.env.INFLUENCE_SIM_POWER_LOBBY_AFTER_VOTE;
      } else {
        process.env.INFLUENCE_SIM_POWER_LOBBY_AFTER_VOTE = previous;
      }
    }
  });

  it("rejects removed --variant flags and INFLUENCE_SIM_VARIANT env var", () => {
    expect(() => parseArgs(["--variant", "mingle"])).toThrow("--variant has been removed");
    expect(() => parseArgs(["--variant=power-lobby-mingle"])).toThrow("--variant has been removed");

    const previous = process.env.INFLUENCE_SIM_VARIANT;
    process.env.INFLUENCE_SIM_VARIANT = "mingle";
    try {
      expect(() => parseArgs([])).toThrow("INFLUENCE_SIM_VARIANT has been removed");
    } finally {
      if (previous === undefined) {
        delete process.env.INFLUENCE_SIM_VARIANT;
      } else {
        process.env.INFLUENCE_SIM_VARIANT = previous;
      }
    }
  });

  it("computes partial aggregate stats from completed games only", () => {
    const metadata = {
      variant: "power-lobby-diversity-mingle",
      timestamp: "2026-04-26T00:00:00.000Z",
      command: "bun run simulate -- --games 2",
      cwd: "/repo",
      git: {
        branch: "feature",
        commitSha: "abcdef",
        commitShortSha: "abcdef",
        isDirty: false,
      },
      args: {
        games: 2,
        players: 6,
        personas: null,
        model: "gpt-5-nano",
        variant: "power-lobby-diversity-mingle",
        gameTimeoutMs: 600000,
        llmTimeoutMs: 45000,
      },
    };

    const stats = computeAggregateStats(
      [
        gameResult({ gameNumber: 1, endgameType: "tribunal" }),
        gameResult({
          gameNumber: 2,
          status: "failed",
          winnerName: undefined,
          winnerPersona: undefined,
          rounds: 0,
          endgameType: "error",
          error: "interrupted",
          tokenUsage: {
            perAgent: {},
            total: {
              ...ZERO_USAGE,
              promptTokens: 10,
              completionTokens: 5,
              totalTokens: 15,
              callCount: 1,
            },
            byServiceTier: {},
          },
        }),
      ],
      "gpt-5-nano",
      metadata,
      true,
    );

    expect(stats.requestedGames).toBe(2);
    expect(stats.attemptedGames).toBe(2);
    expect(stats.completedGames).toBe(1);
    expect(stats.failedGames).toBe(1);
    expect(stats.partial).toBe(true);
    expect(stats.totalGames).toBe(1);
    expect(stats.instrumentation.totalGames).toBe(1);
    expect(stats.tokenUsage.total.totalTokens).toBe(15);
    expect(stats.perEndgameType).toEqual({ tribunal: 1 });
    const summary = renderMarkdownSummary(stats, []);
    expect(summary).toContain("**Variant:** power-lobby-diversity-mingle");
    expect(summary).not.toContain("**Power Lobby after vote:**");
  });

  it("separates Flex spend from auto-tier fallbacks and projects Flex costs", () => {
    const flexUsage: TokenUsage = {
      ...ZERO_USAGE,
      promptTokens: 1_000,
      completionTokens: 500,
      totalTokens: 1_500,
      callCount: 1,
    };
    const autoUsage: TokenUsage = {
      ...ZERO_USAGE,
      promptTokens: 200,
      completionTokens: 100,
      totalTokens: 300,
      callCount: 1,
    };
    const metadata = {
      timestamp: "2026-07-24T00:00:00.000Z",
      command: "bun run simulate -- --flex",
      cwd: "/repo",
      git: { branch: "feature", commitSha: "abcdef", commitShortSha: "abcdef", isDirty: false },
      args: {
        games: 1,
        players: 8,
        personas: null,
        model: "gpt-5-mini",
        gameTimeoutMs: 600000,
        llmTimeoutMs: 900000,
        flex: true,
      },
    };

    const stats = computeAggregateStats(
      [gameResult({
        tokenUsage: {
          perAgent: {},
          total: {
            ...ZERO_USAGE,
            promptTokens: 1_200,
            completionTokens: 600,
            totalTokens: 1_800,
            callCount: 2,
          },
          byServiceTier: { flex: flexUsage, auto: autoUsage },
        },
      })],
      "gpt-5-mini",
      metadata,
    );

    expect(stats.tokenUsage.tierAwareCost?.totalCost).toBeCloseTo(0.000875, 10);
    expect(stats.tokenUsage.tierAwareCost?.fallbackCost).toBeCloseTo(0.00025, 10);
    expect(stats.tokenUsage.flexCostEstimates?.find((estimate) => estimate.model === "gpt-5-mini")?.totalCost).toBeCloseTo(0.00075, 10);
    const summary = renderMarkdownSummary(stats, []);
    expect(summary).not.toContain("**Power Lobby after vote:**");
    expect(summary).not.toContain("**Variant:**");
    expect(summary).toContain("## Flex Run Cost");
    expect(summary).toContain("- Flex: 1 calls, $0.0006 estimated.");
    expect(summary).toContain("- Auto/default fallback: 1 calls, $0.0003 estimated.");
    expect(summary).toContain("## Cost Estimates");
    expect(summary).toContain("| Reckoning stage events | 0 |");
    expect(summary).toContain("| Accepted jury questions | 0 |");
    expect(summary).toContain("| Accepted jury ballots | 0 |");
    expect(summary).toContain("| gpt-5-mini * | $0.0001 | $0.0006 | $0.0007 |");
    expect(summary).toContain("| grok-4-3 | $0.0016 | $0.0016 | $0.0033 |");
  });

  it("serializes agent turns as clean structured JSON records", () => {
    const event: AgentTurnEvent = {
      type: "agent_turn",
      round: 1,
      phase: Phase.VOTE,
      timestamp: 1_700_000_000_000,
      action: "vote",
      actor: { id: "atlas-id", name: "Atlas", role: "player" },
      visibility: "private",
      response: {
        empowerTarget: { id: "mira-id", name: "\x1b[33mMira\x1b[0m" },
        exposeTarget: { id: "vera-id", name: "Vera" },
      },
      thinking: "\x1b[2mMira is my ally.\x1b[0m",
      reasoningContext: "\x1b[36mHidden local reasoning.\x1b[0m",
      scope: "system",
      text: "\x1b[33mAtlas votes: empower=Mira, expose=Vera\x1b[0m",
    };

    const serialized = serializeAgentTurnEvent(2, 1_700_000_000_000, event, 1_700_000_001_234);
    const json = JSON.stringify(serialized);

    expect(serialized).toMatchObject({
      timestamp: "2023-11-14T22:13:21.234Z",
      elapsedMs: 1234,
      gameNumber: 2,
      type: "agent_turn",
      action: "vote",
      thinking: "Mira is my ally.",
      reasoningContext: "Hidden local reasoning.",
      text: "Atlas votes: empower=Mira, expose=Vera",
    });
    expect(json).not.toContain("\x1b");
  });

  it("formats private-only Mingle agent-turn traces for chatty live output", () => {
    const event: AgentTurnEvent = {
      type: "agent_turn",
      round: 1,
      phase: Phase.MINGLE,
      timestamp: 1_700_000_000_000,
      action: "mingle-turn",
      actor: { id: "atlas-id", name: "Atlas", role: "player" },
      visibility: "private",
      response: { action: "no_reply", messageDelivered: false },
      thinking: "Atlas should pressure Rune without sounding desperate.",
      reasoningContext: "Native trace about post-vote pressure.",
      scope: "mingle",
      to: ["Rune"],
      roomId: 2,
    };

    const formatted = formatAgentTurnTrace(event);

    expect(formatted).toContain("R1/MINGLE Atlas [trace:mingle-turn→Rune room=2]");
    expect(formatted).toContain("thinking: Atlas should pressure Rune without sounding desperate.");
    expect(formatted).toContain("reasoning: Native trace about post-vote pressure.");
    expect(formatted).toContain("\x1b[97mthinking:");
    expect(formatted).toContain("\x1b[96mreasoning:");
    expect(formatted).not.toContain("\x1b[2m\x1b[90mthinking:");
  });

  it("formats private exposure-bench choice traces without treating them as public transcript", () => {
    const event: AgentTurnEvent = {
      type: "agent_turn",
      round: 1,
      phase: Phase.VOTE,
      timestamp: 1_700_000_000_000,
      action: "candidate-selection",
      actor: { id: "mira-id", name: "Mira", role: "player" },
      visibility: "private",
      response: {
        eligibleChoices: [{ id: "nyx-id", name: "Nyx" }],
        selectedCandidates: [{ id: "nyx-id", name: "Nyx" }],
        fallbackApplied: false,
      },
      thinking: "Choosing Nyx creates debt I can cite later.",
      reasoningContext: "Native trace for accountable candidate choice.",
      scope: "system",
      text: "Mira privately resolved Council candidate ambiguity.",
    };

    const serialized = serializeAgentTurnEvent(1, 1_700_000_000_000, event, 1_700_000_000_500);
    const formatted = formatAgentTurnTrace(event);

    expect(serialized).toMatchObject({
      type: "agent_turn",
      action: "candidate-selection",
      visibility: "private",
      thinking: "Choosing Nyx creates debt I can cite later.",
      reasoningContext: "Native trace for accountable candidate choice.",
    });
    expect(formatted).toContain("R1/VOTE Mira [trace:candidate-selection]");
    expect(formatted).toContain("Mira privately resolved Council candidate ambiguity.");
    expect(formatted).toContain("thinking: Choosing Nyx creates debt I can cite later.");
    expect(formatted).toContain("reasoning: Native trace for accountable candidate choice.");
  });

  it("does not duplicate transcript-backed agent-turn traces in chatty live output", () => {
    const event: AgentTurnEvent = {
      type: "agent_turn",
      round: 1,
      phase: Phase.VOTE,
      timestamp: 1_700_000_000_000,
      action: "vote",
      actor: { id: "atlas-id", name: "Atlas", role: "player" },
      visibility: "private",
      response: { empower: "Mira", expose: "Vera" },
      thinking: "Vote math is already shown on the transcript entry.",
    };

    expect(formatAgentTurnTrace(event)).toBeNull();
  });

  it("keeps transcript thinking when an agent carries compact strategy", () => {
    const agent = {} as IAgent;

    expect(transcriptThinkingFor(agent, "Use the packet, but revise if needed.", "Native trace.")).toEqual({
      thinking: "Use the packet, but revise if needed.",
      reasoningContext: "Native trace.",
    });
  });

  it("serializes canonical game events as clean structured JSON records", () => {
    const event: CanonicalGameEvent = {
      sequence: 3,
      gameId: "game-fixed",
      round: 1,
      phase: Phase.VOTE,
      type: "vote.cast",
      timestamp: "2026-06-11T00:00:00.000Z",
      source: "engine",
      visibility: "producer",
      payloadVersion: 1,
      sourcePointers: [{ kind: "agent_turn", sequence: 9, action: "vote" }],
      payload: {
        voterId: "atlas-id",
        empowerTarget: "mira-id",
        exposeTarget: "vera-id",
      },
    };

    const serialized = serializeCanonicalGameEvent(2, 1_700_000_000_000, event, 1_700_000_001_234);

    expect(serialized).toMatchObject({
      timestamp: "2023-11-14T22:13:21.234Z",
      elapsedMs: 1234,
      gameNumber: 2,
      eventSequence: 3,
      eventType: "vote.cast",
      visibility: "producer",
      payloadVersion: 1,
    });
  });

  it("replays simulator JSONL records and API persisted envelopes through the same projection contract", () => {
    let tick = 0;
    const gameState = new GameState(
      [
        { id: "atlas-id", name: "Atlas" },
        { id: "mira-id", name: "Mira" },
        { id: "vera-id", name: "Vera" },
        { id: "rex-id", name: "Rex" },
      ],
      {
        gameId: "game-fixed",
        now: () => 1_700_000_000_000 + tick++,
      },
    );
    gameState.startRound();
    gameState.recordVote("atlas-id", "mira-id", "vera-id");
    const events = gameState.getCanonicalEvents();

    const simulatorJsonlEnvelopes = events.map((event) =>
      serializeCanonicalGameEvent(1, 1_700_000_000_000, event).canonicalEvent as CanonicalGameEvent
    );
    const apiPersistedEnvelopes = events.map((event) => ({
      sequence: event.sequence,
      eventType: event.type,
      envelope: event,
    }));

    expect(replayCanonicalEvents(simulatorJsonlEnvelopes)).toEqual(gameState.getDomainProjection());
    expect(replayCanonicalEvents(apiPersistedEnvelopes.map((row) => row.envelope))).toEqual(gameState.getDomainProjection());
  });

  it("accepts the configured max player count for CLI simulation runs", () => {
    const args = parseArgs(["--players", String(DEFAULT_CONFIG.maxPlayers)]);

    expect(args.players).toBe(DEFAULT_CONFIG.maxPlayers);
  });

  it("clamps CLI player count to configured max players", () => {
    const args = parseArgs(["--players", String(DEFAULT_CONFIG.maxPlayers + 4)]);

    expect(args.players).toBe(DEFAULT_CONFIG.maxPlayers);
  });

  it("parses bounded simulation timeout flags", () => {
    const args = parseArgs([
      "--game-timeout-sec",
      "30",
      "--llm-timeout-ms",
      "5000",
    ]);

    expect(args.gameTimeoutMs).toBe(30000);
    expect(args.llmTimeoutMs).toBe(5000);
  });

  it("defaults whole-game timeout to none unless the user opts in", () => {
    const previous = process.env.INFLUENCE_SIM_GAME_TIMEOUT_MS;
    delete process.env.INFLUENCE_SIM_GAME_TIMEOUT_MS;
    try {
      const args = parseArgs(["--players", "8"]);
      expect(args.gameTimeoutMs).toBeNull();
    } finally {
      if (previous === undefined) {
        delete process.env.INFLUENCE_SIM_GAME_TIMEOUT_MS;
      } else {
        process.env.INFLUENCE_SIM_GAME_TIMEOUT_MS = previous;
      }
    }
  });

  it("honors explicit large simulation timeout overrides", () => {
    const args = parseArgs(["--players", "8", "--game-timeout-ms", "1200000"]);

    expect(args.gameTimeoutMs).toBe(1200000);
  });

  it("honors INFLUENCE_SIM_GAME_TIMEOUT_MS when set", () => {
    const previous = process.env.INFLUENCE_SIM_GAME_TIMEOUT_MS;
    process.env.INFLUENCE_SIM_GAME_TIMEOUT_MS = "900000";
    try {
      const args = parseArgs(["--players", "6"]);
      expect(args.gameTimeoutMs).toBe(900000);
    } finally {
      if (previous === undefined) {
        delete process.env.INFLUENCE_SIM_GAME_TIMEOUT_MS;
      } else {
        process.env.INFLUENCE_SIM_GAME_TIMEOUT_MS = previous;
      }
    }
  });
});
