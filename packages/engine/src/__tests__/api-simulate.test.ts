import { describe, expect, it } from "bun:test";
import {
  buildGameCreateBody,
  catalogIdFromProviderAndModel,
  defaultApiSimulationMaxRounds,
  parseArgs,
} from "../api-simulate";
import { computeMaxRounds, MAX_NEW_GAME_PLAYERS, MIN_NEW_GAME_PLAYERS } from "../types";

describe("API-backed simulation config", () => {
  it("routes the xAI convenience flag to native Grok without changing generations", () => {
    const args = parseArgs(["--provider", "xai"], {});
    expect(args.provider).toBe("xai");
    expect(catalogIdFromProviderAndModel(args.provider, args.model)).toBe("xai:grok-4.3");
    expect(catalogIdFromProviderAndModel("xai", "grok-4.6")).toBe("xai:grok-4.6");
    expect(catalogIdFromProviderAndModel("katana", undefined)).toBe("katana:deepseek-v4-flash");
  });
  it("routes the Anthropic convenience flag to native Haiku 5.5", () => {
    const args = parseArgs(["--provider", "anthropic"], {});
    expect(args.provider).toBe("anthropic");
    expect(catalogIdFromProviderAndModel(args.provider, args.model)).toBe("anthropic:claude-haiku-5-5");
    expect(catalogIdFromProviderAndModel("anthropic", "claude-sonnet-5-5")).toBe("anthropic:claude-sonnet-5-5");
  });
  it("routes the Google convenience flag to native Gemini 3.5 Flash-Lite", () => {
    const args = parseArgs(["--provider", "google"], {});
    expect(args.provider).toBe("google");
    expect(catalogIdFromProviderAndModel(args.provider, args.model)).toBe("google:gemini-3.5-flash-lite");
    expect(catalogIdFromProviderAndModel("google", "gemini-4-hydrogen")).toBe("google:gemini-4-hydrogen");
  });
  it("routes the Meta Muse convenience flag to Meta Muse Ember 1.1", () => {
    const args = parseArgs(["--provider", "meta-muse"], {});
    expect(args.provider).toBe("meta-muse");
    expect(catalogIdFromProviderAndModel(args.provider, args.model)).toBe("meta-muse:muse-ember-1.1");
    expect(catalogIdFromProviderAndModel("meta-muse", "muse-spark-1.3")).toBe("meta-muse:muse-spark-1.3");
  });

  it("defaults new API simulation games to the shared six-player minimum", () => {
    const args = parseArgs([], {});

    expect(args.players).toBe(MIN_NEW_GAME_PLAYERS);
    expect(args.maxRounds).toBe(7);
    const body = buildGameCreateBody(args, "openai:gpt-6-luna");
    expect(body).not.toHaveProperty("viewerMode");
    expect(body).not.toHaveProperty("timingPreset");
  });

  it("rejects non-integer or out-of-range API simulation player counts", () => {
    const expectedError =
      `integer between ${MIN_NEW_GAME_PLAYERS} and ${MAX_NEW_GAME_PLAYERS}`;

    expect(() => parseArgs(["--players", "5"], {})).toThrow(expectedError);
    expect(() => parseArgs(["--players", "6.5"], {})).toThrow(expectedError);
    expect(() => parseArgs(["--players", "13"], {})).toThrow(expectedError);
    expect(() => parseArgs(["--players", "not-a-number"], {})).toThrow(expectedError);
    expect(() => parseArgs([], { INFLUENCE_API_SIM_PLAYERS: "5" })).toThrow(expectedError);
    expect(() => parseArgs([], { INFLUENCE_API_SIM_PLAYERS: "6.5" })).toThrow(expectedError);
    expect(() => parseArgs([], { INFLUENCE_API_SIM_PLAYERS: "13" })).toThrow(expectedError);
  });

  it("defaults short smoke games to player-scaled max rounds", () => {
    expect(defaultApiSimulationMaxRounds(4)).toBe(5);
    expect(defaultApiSimulationMaxRounds(8)).toBe(9);
    expect(defaultApiSimulationMaxRounds(10)).toBe(11);
  });

  it("derives default max rounds after CLI player args are parsed", () => {
    const args = parseArgs(["--players", "6", "--provider", "katana", "--model", "q-naifu-a3b"], {});

    expect(args.players).toBe(6);
    expect(args.maxRounds).toBe(7);
  });

  it("preserves explicit max rounds from env or CLI args", () => {
    expect(parseArgs(["--players", "6"], { INFLUENCE_API_SIM_MAX_ROUNDS: "7" }).maxRounds).toBe(7);
    expect(parseArgs(["--players", "6", "--max-rounds", "auto"], {}).maxRounds).toBe("auto");
    expect(buildGameCreateBody(parseArgs(["--players", "6", "--max-rounds", "1"], {}), "openai:gpt-5.6-luna").maxRounds).toBe(1);
    expect(parseArgs(["--players", "6", "--max-rounds", "6"], {}).maxRounds).toBe(6);
    expect(parseArgs(["--players", "6", "--max-rounds", "16"], {}).maxRounds).toBe(16);
    expect(() => parseArgs(["--max-rounds", "17"], {})).toThrow("--max-rounds cannot exceed the new-game API limit of 16");
    expect(() => parseArgs([], { INFLUENCE_API_SIM_MAX_ROUNDS: "17" })).toThrow("--max-rounds cannot exceed the new-game API limit of 16");
  });

  it("defaults API-backed games to Flex and forwards the standard opt-out", () => {
    const flex = parseArgs([], {});
    const standard = parseArgs(["--no-flex"], {});

    expect(catalogIdFromProviderAndModel("openai", undefined)).toBe("openai:gpt-6-luna");
    expect(flex.serviceTier).toBe("flex");
    expect(standard.serviceTier).toBe("auto");
    expect(buildGameCreateBody(standard, "openai:gpt-5-nano").serviceTier).toBe("auto");
  });

  it("forwards a validated format subset to API game creation", () => {
    const args = parseArgs(["--formats", "vote_bomb,majority_elimination"], {});
    expect(args.formatManifest).toEqual(["vote_bomb", "majority_elimination"]);
    expect(buildGameCreateBody(args, "openai:gpt-5.6-luna").formatManifest)
      .toEqual(["vote_bomb", "majority_elimination"]);
    expect(() => parseArgs(["--formats", "vote_bomb,vote_bomb"], {})).toThrow("duplicate");
  });

  it("accepts an ordered provider manifest with adaptive reasoning and fallback caps", () => {
    const args = parseArgs([
      "--provider-entry", "openai:gpt-5.6-luna,reasoning=action-policy",
      "--provider-entry", "katana:grok-4-5,reasoning=medium,max-calls=12",
      "--provider-entry", "katana:glm-5-2,reasoning=action-policy,max-calls=24",
    ], {});

    expect(args.providerManifest).toEqual([
      { catalogId: "openai:gpt-5.6-luna", reasoningPolicy: "action-policy" },
      { catalogId: "katana:grok-4-5", reasoningPolicy: "medium", maxCallsPerGame: 12 },
      { catalogId: "katana:glm-5-2", reasoningPolicy: "action-policy", maxCallsPerGame: 24 },
    ]);
    expect(buildGameCreateBody(args).providerManifest).toEqual(args.providerManifest!);
  });

  it("rejects invalid provider-entry manifests before making an API call", () => {
    expect(() => parseArgs([
      "--provider-entry", "openai:gpt-5.6-luna",
      "--provider-entry", "katana:grok-4-5",
    ], {})).toThrow("maxCallsPerGame");
    expect(() => parseArgs([
      "--provider-entry", "openai:gpt-5.6-luna",
      "--provider-entry", "openai:gpt-5.6-luna,max-calls=1",
    ], {})).toThrow("duplicate");
  });

  it("lets explicit legacy CLI model flags override an environment manifest", () => {
    const args = parseArgs(["--model-catalog", "openai:gpt-5-nano"], {
      INFLUENCE_API_SIM_PROVIDER_MANIFEST: JSON.stringify([
        { catalogId: "katana:grok-4-5" },
      ]),
    });

    expect(args.providerManifest).toBeUndefined();
    expect(buildGameCreateBody(args).providerManifest).toEqual([
      { catalogId: "openai:gpt-5-nano", reasoningPolicy: "medium" },
    ]);
  });

  it("rejects mixing provider-entry with legacy model flags", () => {
    expect(() => parseArgs([
      "--provider-entry", "openai:gpt-5.6-luna",
      "--model-catalog", "openai:gpt-5-nano",
    ], {})).toThrow("Do not combine");
  });
});

describe("engine max-round scaling", () => {
  it("does not force 4-player games back up to the default public cap", () => {
    expect(computeMaxRounds(4)).toBe(5);
  });
});
