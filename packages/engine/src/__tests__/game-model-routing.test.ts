import { describe, expect, setSystemTime, test } from "bun:test";
import { actorProviderManifest, assertCurrentGameModelRouting, assertModelEntitlement, computeEarlyExitRebateCredits, contestantManifest, CUSTOM_GAME_RECOVERY_GRACE_HOURS, FREE_MODEL_CATALOG_IDS, FRONTIER_MODEL_CATALOG_IDS, frontierSeatCreditSchedule, gameModelPolicy, modelPricingTier, normalizeGameModelRouting, normalizeModelPreference, PRO_INCLUDED_MODEL_CATALOG_IDS, quoteCustomGameHostCredits, quoteFrontierSeatCredits, sealGameModelRouting, type ModelTierOverrides } from "../game-model-routing";
import { estimateCost } from "../token-tracker";
import { estimateRouteCost, modelRateCard } from "../model-route-metadata";
import { previewModelRoster } from "../mixed-model-simulate";
import { summarizeModelRouting } from "../model-routing-report";
import { modelCatalogEntryById } from "../model-catalog";
import { preferredClaudeCatalogId } from "../claude-routing";

const policy = () => normalizeGameModelRouting({ version: 1, defaultManifest: [{ catalogId: "openai:gpt-6-luna" }, { catalogId: "katana:deepseek-v4-flash", maxCallsPerGame: 5 }],
  houseManifest: [{ catalogId: "meta-muse:muse-ember-1.1" }, { catalogId: "katana:deepseek-v4-flash", maxCallsPerGame: 2 }], overrides: {}, excludedCatalogIds: [] });

describe("frozen game model routing", () => {
  test("retirement blocks new selections and sealing on the UTC cutoff while existing routes remain authoritative", () => {
    const id = "openai:gpt-5-mini-2025-08-07";
    const selection = { catalogId: id };
    const routing = normalizeGameModelRouting({
      ...policy(),
      defaultManifest: [{ catalogId: "openai:gpt-6-luna" }, { ...selection, maxCallsPerGame: 5 }],
      houseManifest: [selection],
      overrides: { seat: selection },
    });
    const error = /retired on 2026-12-11.*openai:gpt-6.1-terra/;
    try {
      setSystemTime(new Date("2026-12-10T23:59:59.999Z"));
      assertModelEntitlement(selection, true);
      const sealed = sealGameModelRouting(routing, [{ id: "seat" }]);
      const config = JSON.parse(JSON.stringify({ modelRouting: sealed }));
      setSystemTime(new Date("2026-12-11T00:00:00.000Z"));
      expect(() => assertModelEntitlement(selection, true)).toThrow(error);
      expect(() => assertCurrentGameModelRouting(routing)).toThrow(error);
      expect(() => sealGameModelRouting(policy(), [{ id: "seat", preference: selection }])).toThrow(error);
      for (const field of ["defaultManifest", "houseManifest", "overrides"] as const) {
        expect(() => sealGameModelRouting({ ...policy(), [field]: routing[field] }, [{ id: "seat" }])).toThrow(error);
      }
      expect(actorProviderManifest(config, { id: "seat", role: "player" })).toEqual(config.modelRouting.frozenRoutes.contestants.seat);
      expect(actorProviderManifest(config, { role: "house" })).toEqual(config.modelRouting.frozenRoutes.house);
      expect(gameModelPolicy(config)).toBe(config.modelRouting);
      expect(gameModelPolicy({ providerManifest: [selection] }).houseManifest[0]?.catalogId).toBe(id);
    } finally {
      setSystemTime();
    }
  });

  test("retired Meta Muse Spark 1.3 Contributor blocks new selections while frozen routes remain authoritative", () => {
    const retired = { catalogId: "meta-muse:muse-spark-1.3-contributor" };
    const error = /retired on 2026-12-16.*meta-muse:muse-spark-1.3/;
    try {
      setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
      expect(() => assertModelEntitlement(retired, false)).toThrow(error);
      expect(() => assertModelEntitlement(retired, true)).toThrow(error);
      expect(() => assertCurrentGameModelRouting(normalizeGameModelRouting({ ...policy(), houseManifest: [retired] }))).toThrow(error);
      expect(() => sealGameModelRouting(policy(), [{ id: "seat", preference: retired }])).toThrow(error);
    } finally {
      setSystemTime();
    }
    const historical = sealGameModelRouting(policy(), [{ id: "seat", preference: "default" }]);
    const route = historical.frozenRoutes!.contestants.seat![0]!;
    const model = modelCatalogEntryById(retired.catalogId)!;
    historical.frozenRoutes!.contestants.seat = [{
      ...route,
      catalogId: retired.catalogId,
      modelId: model.modelId,
      model,
      providerProfile: { ...route.providerProfile, id: model.providerProfileId },
    }];
    expect(actorProviderManifest({ modelRouting: historical }, { id: "seat", role: "player" })[0]!.catalogId).toBe(retired.catalogId);
    expect(gameModelPolicy({ modelRouting: historical })).toBe(historical);
  });

  test("new Claude choices require the latest native family while historical routes remain readable", () => {
    for (const [old, current] of [["katana:claude-haiku-4-5", "anthropic:claude-haiku-5-5"], ["anthropic:claude-sonnet-4-6", "anthropic:claude-sonnet-5-5"],
      ["katana:claude-opus-4-8", "anthropic:claude-opus-5-5"], ["katana:claude-fable-5", "anthropic:claude-fable-5-1"]] as const) {
      expect(preferredClaudeCatalogId(old)).toBe(current);
      expect(preferredClaudeCatalogId(current)).toBe(current);
      expect(() => assertModelEntitlement({ catalogId: old }, true)).toThrow(current);
      expect(() => assertModelEntitlement({ catalogId: current }, true)).not.toThrow();
      expect(() => sealGameModelRouting(policy(), [{ id: "seat", preference: { catalogId: old } }])).toThrow(current);
      // Old persisted runtimes are authoritative even after current selection policy changes.
      const historical = sealGameModelRouting(policy(), [{ id: "seat", preference: "default" }]);
      const route = historical.frozenRoutes!.contestants.seat![0]!;
      const model = modelCatalogEntryById(old)!;
      historical.frozenRoutes!.contestants.seat = [{ ...route, catalogId: old, modelId: model.modelId, model,
        providerProfile: { ...route.providerProfile, id: model.providerProfileId } }];
      expect(actorProviderManifest({ modelRouting: historical }, { id: "seat", role: "player" })[0]!.catalogId).toBe(old);
      expect(gameModelPolicy({ modelRouting: historical })).toBe(historical);
    }
    expect(preferredClaudeCatalogId("katana:deepseek-v4-flash")).toBe("katana:deepseek-v4-flash");
  });
  test("explicit preferences retain the game default first with a bounded shared allowance", () => {
    const routing = { ...policy(), defaultModelMaxFallbackCalls: 7 };
    const preferred = { catalogId: "katana:glm-5-3-flash-private" };
    expect(contestantManifest(routing, preferred)).toEqual([
      expect.objectContaining(preferred),
      { ...routing.defaultManifest[0]!, maxCallsPerGame: 7 },
      routing.defaultManifest[1]!,
    ]);
    expect(contestantManifest(routing, "default")).toEqual(routing.defaultManifest);
    expect(contestantManifest(routing, routing.defaultManifest[0]!)).toEqual(routing.defaultManifest);
    for (const value of [0, -1, 1.5, 10001, "7"]) {
      expect(() => normalizeGameModelRouting({ ...routing, defaultModelMaxFallbackCalls: value })).toThrow("fallback calls");
    }
  });
  test("free selections allow the three approved routes plus Default; GLM and experimental models require admin access", () => {
    for (const catalogId of FREE_MODEL_CATALOG_IDS) expect(() => assertModelEntitlement(normalizeModelPreference({ catalogId }), false)).not.toThrow();
    expect(() => assertModelEntitlement("default", false)).not.toThrow();
    const glm = normalizeModelPreference({ catalogId: "katana:glm-5-3-flash-private" });
    expect(() => assertModelEntitlement(glm, false)).toThrow("admins");
    expect(() => assertModelEntitlement(glm, true)).not.toThrow();
    const experimental = normalizeModelPreference({ catalogId: "meta-muse:future-text-model" });
    expect(() => assertModelEntitlement(experimental, false)).toThrow("admins");
    expect(() => assertModelEntitlement(experimental, true)).not.toThrow();
    expect(() => normalizeModelPreference({ catalogId: "https://attacker.example:model" })).toThrow();
    expect(() => normalizeModelPreference({ catalogId: "meta-muse:muse-image-1.0" })).toThrow();
  });
  test("explicit Default override beats the enrollment, absent override inherits, and House is independent", () => {
    const routing = policy(); routing.overrides.a = "default";
    const preference = { catalogId: "katana:glm-5-3-flash-private" };
    const sealed = sealGameModelRouting(routing, [{ id: "a", preference }, { id: "b", preference }]);
    preference.catalogId = "openai:changed-after-enrollment";
    const config = { modelRouting: sealed };
    expect(actorProviderManifest(config, { id: "a", role: "player" })[0]!.catalogId).toBe("openai:gpt-6-luna");
    expect(actorProviderManifest(config, { id: "b", role: "juror" })[0]!.catalogId).toBe("katana:glm-5-3-flash-private");
    expect(actorProviderManifest(config, { role: "house" })[0]!.catalogId).toBe("meta-muse:muse-ember-1.1");
    expect(() => actorProviderManifest(config, { id: "outsider", role: "player" })).toThrow("Corrupt");
    expect(() => sealGameModelRouting(sealed, [])).toThrow("already sealed");
  });
  test("eight provider-qualified models remain distinct through serialization and resume", () => {
    const ids = ["openai:gpt-6-luna", "katana:glm-5-3-flash-private", "katana:deepseek-v4-flash", "meta-muse:muse-ember-1.1", "openai:gpt-6.1-terra", "xai:grok-4.6", "katana:q-naifu-a3b", "custom-openai-compatible:experimental"];
    const sealed = sealGameModelRouting(policy(), ids.map((catalogId, i) => ({ id: `seat-${i}`, preference: { catalogId } })));
    const config = JSON.parse(JSON.stringify({ modelRouting: sealed }));
    ids.forEach((catalogId, i) => expect(actorProviderManifest(config, { id: `seat-${i}`, role: "player" })[0]!.catalogId).toBe(catalogId));
    expect(config.modelRouting.contestants["seat-2"].map((entry: { catalogId: string }) => entry.catalogId)).toEqual(["katana:deepseek-v4-flash", "openai:gpt-6-luna"]);
    expect(config.modelRouting.houseManifest[1].maxCallsPerGame).toBe(2);
  });
  test("exclusions reject models while visual games preserve text-only primaries and recovery", () => {
    expect(() => normalizeGameModelRouting({ ...policy(), excludedCatalogIds: ["katana:deepseek-v4-flash"] })).toThrow("excluded");
    expect(contestantManifest(policy(), { catalogId: "katana:deepseek-v4-flash" }, true)[0]!.catalogId).toBe("katana:deepseek-v4-flash");
    expect(contestantManifest(policy(), "default", true)).toEqual(contestantManifest(policy(), "default", false));
    expect(() => contestantManifest(policy(), { catalogId: "katana:gpt-6-luna" })).toThrow("Flex");
    expect(() => sealGameModelRouting({ ...policy(), overrides: { ghost: "default" } }, [])).toThrow("missing cast");
    expect(gameModelPolicy({ providerManifest: [{ catalogId: "openai:gpt-5-mini" }] }).houseManifest).toHaveLength(1);
  });
  test("visual input is optional when sealing and resuming an entirely text-only cast", () => {
    const routing = normalizeGameModelRouting({ ...policy(), defaultManifest: [
      { catalogId: "katana:deepseek-v4-flash" },
      { catalogId: "katana:deepseek-v4-pro", maxCallsPerGame: 7 },
    ] });
    const seats = [{ id: "default-seat", preference: "default" as const },
      { id: "preferred-seat", preference: { catalogId: "katana:deepseek-v4-flash" } }];
    const visual = sealGameModelRouting(routing, seats, true);
    expect(visual.contestants).toEqual(sealGameModelRouting(routing, seats, false).contestants);
    const saved = JSON.parse(JSON.stringify({ modelRouting: visual }));
    for (const seat of seats) {
      const route = actorProviderManifest(saved, { id: seat.id, role: "player" });
      expect(route.map(entry => entry.catalogId)).toEqual(routing.defaultManifest.map(entry => entry.catalogId));
      expect(route.every(entry => !entry.model.capabilities.supportsImageInput)).toBe(true);
      expect(route[1]!.maxCallsPerGame).toBe(7);
    }
  });
  test("offline simulation uses the production resolver and rejects seat-count mismatch", () => {
    const roster = { policy: policy(), seats: [{ id: "one", preference: "default" as const }] };
    expect(() => previewModelRoster(roster, 8)).toThrow("exactly 8");
    expect(previewModelRoster(roster, 1).policy.contestants?.one?.[0]!.catalogId).toBe("openai:gpt-6-luna");
  });
  test("catalog capability changes cannot rewrite or prevent reading a sealed game", () => {
    const config = JSON.parse(JSON.stringify({ modelRouting: sealGameModelRouting(policy(), [{ id: "seat", preference: "default" }]) }));
    const capabilities = modelCatalogEntryById("openai:gpt-6-luna")!.capabilities;
    const original = capabilities.supportsStructuredOutput;
    try {
      capabilities.supportsStructuredOutput = false;
      expect(gameModelPolicy(config)).toEqual(config.modelRouting);
      expect(actorProviderManifest(config, { id: "seat", role: "player" })[0]!.model.capabilities.supportsStructuredOutput).toBeTrue();
      expect(() => policy()).toThrow("incompatible");
    } finally { capabilities.supportsStructuredOutput = original; }
  });
});

test("unknown pricing is not Luna pricing, provider identity matters, and Katana minimum/tier charges are applied", () => {
  const usage = { promptTokens: 100, cachedTokens: 0, completionTokens: 10, reasoningTokens: 0, totalTokens: 110, callCount: 1, emptyResponses: 0 };
  expect(estimateCost(usage, "unpriced-future-model")).toBeNull();
  expect(modelRateCard("custom-openai-compatible:gpt-6-luna")).toBeNull();
  expect(estimateRouteCost(usage, modelRateCard("katana:deepseek-v4-flash")!)).toBeCloseTo(0.00052, 8);
  expect(modelRateCard("katana:grok-4-6")!.rates.tiers?.[0]?.minPromptTokens).toBe(200000);
  expect(modelRateCard("openai:gpt-6-luna", "flex")!.rates.outputPer1M).toBe(0.25);
});

test("Sol accounting uses published cache and long-context rates for each service tier", () => {
  for (const [serviceTier, scale] of [["default", 1], ["flex", 0.5]] as const) {
    const card = modelRateCard("openai:gpt-6.1-sol", serviceTier)!;
    expect(card.rates).toMatchObject({ inputPer1M: 2 * scale, cachedInputPer1M: 0.1 * scale,
      cacheWriteInputPer1M: 2.5 * scale, outputPer1M: 10 * scale });
    for (const promptTokens of [272_000, 272_001]) {
      const long = promptTokens > 272_000;
      const expected = (((promptTokens - 30_000) * 2 + 20_000 * 0.1 + 10_000 * 2.5) * (long ? 2 : 1)
        + 1000 * 10 * (long ? 1.5 : 1)) * scale / 1_000_000;
      expect(estimateRouteCost({ promptTokens, cachedTokens: 20_000, cacheWriteTokens: 10_000,
        completionTokens: 1000, totalTokens: promptTokens + 1000 }, card)).toBeCloseTo(expected, 10);
    }
  }
  expect(modelRateCard("katana:gpt-6.1-sol")).toBeNull();
});

test("preferred-route share excludes failed attempts and zero denominators are explicit", () => {
  const report = summarizeModelRouting([
    { actorId: "a", preferredCatalogId: "preferred", actualCatalogId: "preferred", accepted: false, failure: "refusal" },
    { actorId: "a", preferredCatalogId: "preferred", actualCatalogId: "fallback", accepted: true },
    { actorId: "house", preferredCatalogId: "house-model", actualCatalogId: "house-model", accepted: false },
  ]);
  expect(report[0]).toMatchObject({ accepted: 1, preferredRouteShare: 0, failedAttempts: 1 });
  expect(report[1]).toMatchObject({ preferredRouteShare: null, preferredRouteShareLabel: "No accepted model decisions" });
});

test("3-tier model pricing classifies Free, Pro Included, Frontier, and Operator models and scales Frontier seat fees by player count", () => {
  for (const id of FREE_MODEL_CATALOG_IDS) {
    expect(modelPricingTier(id)).toBe("free");
    expect(quoteFrontierSeatCredits({ catalogId: id, gameKind: "influence", playerCount: 10 })).toBe(0);
    expect(() => assertModelEntitlement({ catalogId: id }, { privileged: false, hasGameMasterPass: false, allowFrontier: true })).not.toThrow();
  }

  for (const id of PRO_INCLUDED_MODEL_CATALOG_IDS) {
    expect(modelPricingTier(id)).toBe("pro_included");
    expect(quoteFrontierSeatCredits({ catalogId: id, gameKind: "influence", playerCount: 10 })).toBe(0);
    expect(() => assertModelEntitlement({ catalogId: id }, { privileged: false, hasGameMasterPass: false, allowFrontier: true })).toThrow("Game Master Pass");
    expect(() => assertModelEntitlement({ catalogId: id }, { privileged: false, hasGameMasterPass: true, allowFrontier: true })).not.toThrow();
  }

  for (const id of FRONTIER_MODEL_CATALOG_IDS) {
    expect(modelPricingTier(id)).toBe("frontier");
    expect(() => assertModelEntitlement({ catalogId: id }, { privileged: false, hasGameMasterPass: false, allowFrontier: true })).not.toThrow();
    expect(() => assertModelEntitlement({ catalogId: id }, { privileged: false, hasGameMasterPass: false, allowFrontier: false })).toThrow("House Credits");
  }

  expect(modelPricingTier("meta-muse:muse-ember-1.0")).toBe("operator");
  expect(modelPricingTier("katana:glm-5-2")).toBe("operator");
  expect(() => assertModelEntitlement({ catalogId: "meta-muse:muse-ember-1.0" }, { privileged: false, hasGameMasterPass: true, allowFrontier: true })).toThrow("admins and sysops only");
  expect(() => assertModelEntitlement({ catalogId: "meta-muse:muse-ember-1.0" }, { privileged: true })).not.toThrow();

  // Player-count and game-kind scaling for Frontier seats
  const opus6 = quoteFrontierSeatCredits({ catalogId: "anthropic:claude-opus-5-5", gameKind: "influence", playerCount: 6 });
  const opus10 = quoteFrontierSeatCredits({ catalogId: "anthropic:claude-opus-5-5", gameKind: "influence", playerCount: 10 });
  const opus12 = quoteFrontierSeatCredits({ catalogId: "anthropic:claude-opus-5-5", gameKind: "influence", playerCount: 12 });
  const opusWw8 = quoteFrontierSeatCredits({ catalogId: "anthropic:claude-opus-5-5", gameKind: "werewolf", playerCount: 8 });
  const opusWw12 = quoteFrontierSeatCredits({ catalogId: "anthropic:claude-opus-5-5", gameKind: "werewolf", playerCount: 12 });

  expect(opus6).toBe(45);
  expect(opus10).toBe(75);
  expect(opus12).toBe(100);
  expect(opusWw8).toBe(40);
  expect(opusWw12).toBe(65);
  expect(opus6).toBeLessThan(opus10);
  expect(opus10).toBeLessThan(opus12);
  expect(opusWw8).toBeLessThan(opusWw12);

  // 50% Early-Exit Rebate
  expect(computeEarlyExitRebateCredits(75)).toBe(37);
  expect(computeEarlyExitRebateCredits(100)).toBe(50);
  expect(computeEarlyExitRebateCredits(0)).toBe(0);

  // Self-serve custom game hosting quotes (player-count scaled)
  expect(CUSTOM_GAME_RECOVERY_GRACE_HOURS).toBe(24);
  expect(quoteCustomGameHostCredits({ gameKind: "influence", playerCount: 6 })).toBe(150);
  expect(quoteCustomGameHostCredits({ gameKind: "influence", playerCount: 8 })).toBe(200);
  expect(quoteCustomGameHostCredits({ gameKind: "influence", playerCount: 10 })).toBe(250);
  expect(quoteCustomGameHostCredits({ gameKind: "influence", playerCount: 12 })).toBe(325);
  expect(quoteCustomGameHostCredits({ gameKind: "werewolf", playerCount: 6 })).toBe(100);
  expect(quoteCustomGameHostCredits({ gameKind: "werewolf", playerCount: 7 })).toBe(115);
  expect(quoteCustomGameHostCredits({ gameKind: "werewolf", playerCount: 8 })).toBe(130);
});

test("live ModelTierOverrides reclassify models and rescale Frontier seat schedules", () => {
  const proModel = PRO_INCLUDED_MODEL_CATALOG_IDS[0]!;
  const freeModel = FREE_MODEL_CATALOG_IDS[0]!;
  const frontierModel = "anthropic:claude-opus-5-5";

  const overrides: ModelTierOverrides = {
    [proModel]: { tier: "free" },
    [freeModel]: { tier: "frontier", frontierAnchorCredits: 100 },
    [frontierModel]: { tier: "operator" },
  };

  expect(modelPricingTier(proModel, overrides)).toBe("free");
  expect(() =>
    assertModelEntitlement(
      { catalogId: proModel },
      { privileged: false, hasGameMasterPass: false, allowFrontier: false },
      undefined,
      overrides,
    ),
  ).not.toThrow();

  expect(modelPricingTier(freeModel, overrides)).toBe("frontier");
  expect(
    quoteFrontierSeatCredits({
      catalogId: freeModel,
      gameKind: "influence",
      playerCount: 10,
      overrides,
    }),
  ).toBe(100);
  expect(
    quoteFrontierSeatCredits({
      catalogId: freeModel,
      gameKind: "influence",
      playerCount: 6,
      overrides,
    }),
  ).toBe(60);
  expect(
    quoteFrontierSeatCredits({
      catalogId: freeModel,
      gameKind: "werewolf",
      playerCount: 8,
      overrides,
    }),
  ).toBe(50);
  const schedule = frontierSeatCreditSchedule(freeModel, overrides);
  expect(schedule?.influence10p).toBe(100);
  expect(schedule?.werewolf8p).toBe(50);

  expect(modelPricingTier(frontierModel, overrides)).toBe("operator");
  expect(() =>
    assertModelEntitlement(
      { catalogId: frontierModel },
      { privileged: false, hasGameMasterPass: true, allowFrontier: true },
      undefined,
      overrides,
    ),
  ).toThrow("admins and sysops only");
});
