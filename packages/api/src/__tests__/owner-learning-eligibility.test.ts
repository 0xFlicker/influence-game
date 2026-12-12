import { storeFields } from "../services/payload-storage.js";
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  classifyOwnerLearningEvidence,
  deriveOwnerLearningCredit,
  getOwnerLearningEligibleInputs,
  ownerLearningGameEligibilityPolicy,
  validateOwnerLearningSelection,
} from "../services/owner-learning-eligibility.js";
import { setupTestDB } from "./test-utils.js";

describe("owner learning eligibility", () => {
  test("V3 preserves Influence Daily Free and explicitly admits Werewolf custom completions", () => {
    const base = {
      gameKind: "influence" as const,
      gameId: "game-1",
      agentProfileId: "profile-1",
      analyticalRevisionId: "revision-1",
      completionAt: "2026-08-04T01:00:00.000Z",
    };

    expect(ownerLearningGameEligibilityPolicy.admits({
      ...base,
      status: "completed",
      trackType: "free",
    })).toBe(true);
    expect(ownerLearningGameEligibilityPolicy.admits({
      ...base,
      status: "completed",
      trackType: "custom",
    })).toBe(false);
    expect(ownerLearningGameEligibilityPolicy.admits({ ...base, gameKind: "werewolf", status: "completed", trackType: "custom" })).toBe(true);
    expect(ownerLearningGameEligibilityPolicy.admits({ ...base, gameKind: "puzzler", status: "completed", trackType: "custom" })).toBe(false);
    expect(ownerLearningGameEligibilityPolicy.admits({ ...base, gameKind: "puzzler", status: "completed", trackType: "free" })).toBe(false);
    expect(ownerLearningGameEligibilityPolicy.admits({
      ...base,
      status: "in_progress",
      trackType: "free",
    })).toBe(false);
    expect(ownerLearningGameEligibilityPolicy.admits({
      ...base,
      status: "completed",
      trackType: "free",
      completionAt: null,
    })).toBe(false);
  });

  test("owner-wide credit caps at one and refills after the consumed watermark", () => {
    const completions = [
      { gameId: "game-b", completionAt: "2026-08-04T02:00:00.000Z" },
      { gameId: "game-a", completionAt: "2026-08-04T01:00:00.000Z" },
      { gameId: "game-c", completionAt: "2026-08-04T02:00:00.000Z" },
    ];

    expect(deriveOwnerLearningCredit(completions, null)).toEqual({
      balance: 1,
      latestEligibleCompletion: completions[2]!,
      refillCompletion: completions[1]!,
      qualifyingCompletionCount: 3,
    });
    expect(deriveOwnerLearningCredit(completions, completions[2]!)).toEqual({
      balance: 0,
      latestEligibleCompletion: completions[2]!,
      refillCompletion: null,
      qualifyingCompletionCount: 3,
    });
    expect(deriveOwnerLearningCredit([
      ...completions,
      { gameId: "game-d", completionAt: "2026-08-05T00:00:00.000Z" },
    ], completions[2]!).balance).toBe(1);
  });

  test("classifies thin early exits without weakening the three-game health check", () => {
    const thinEarlyExit = { eliminatedRound: 2, narrativeCoverage: "thin" as const };
    expect(classifyOwnerLearningEvidence([thinEarlyExit])).toBe("awaiting_evidence");
    expect(classifyOwnerLearningEvidence([thinEarlyExit, {
      eliminatedRound: 1,
      narrativeCoverage: "thin",
    }])).toBe("awaiting_evidence");
    expect(classifyOwnerLearningEvidence([
      thinEarlyExit,
      { eliminatedRound: 1, narrativeCoverage: "rich" },
    ])).toBe("evidence_rich");
    expect(classifyOwnerLearningEvidence([
      thinEarlyExit,
      { eliminatedRound: 1, narrativeCoverage: "thin" },
      { eliminatedRound: 2, narrativeCoverage: "thin" },
    ])).toBe("strategy_health_check");
    expect(classifyOwnerLearningEvidence([
      thinEarlyExit,
      { eliminatedRound: 1, narrativeCoverage: "thin" },
      { eliminatedRound: 3, narrativeCoverage: "thin" },
    ])).toBe("evidence_rich");
  });

  test("lists and reauthorizes owned Daily Free games from the current strategy family", async () => {
    const db = await setupTestDB();
    const fixture = await insertEligibilityFixture(db);
    const inputs = await getOwnerLearningEligibleInputs(db, {
      ownerUserId: fixture.ownerUserId,
      now: new Date("2026-08-06T00:00:00.000Z"),
    });

    expect(inputs.credit.balance).toBe(1);
    expect(inputs.credit.qualifyingCompletionCount).toBe(3);
    expect(inputs.credit).toMatchObject({ mode: "metered", balance: 1, nextAvailableAt: null });
    expect(inputs.profiles).toHaveLength(1);
    expect(inputs.profiles[0]!.games.map((game) => game.gameId)).toEqual([
      fixture.runtimeVariantGameId,
      fixture.currentFreeGameId,
    ]);
    expect(inputs.profiles[0]!.games[0]!.analyticalRevisionId).toBe(fixture.runtimeVariantRevisionId);
    expect(inputs.profiles[0]!.games[1]!.previouslyAnalyzed).toBe(true);

    const selection = await validateOwnerLearningSelection(db, {
      ownerUserId: fixture.ownerUserId,
      agentProfileId: fixture.agentProfileId,
      gameIds: [fixture.currentFreeGameId],
    });
    expect(selection.currentRevisionId).toBe(fixture.currentRevisionId);
    expect(selection.games[0]!.playerId).toBe(fixture.currentFreePlayerId);

    const runtimeSelection = await validateOwnerLearningSelection(db, {
      ownerUserId: fixture.ownerUserId,
      agentProfileId: fixture.agentProfileId,
      gameIds: [fixture.runtimeVariantGameId],
    });
    expect(runtimeSelection.currentRevisionId).toBe(fixture.currentRevisionId);
    expect(runtimeSelection.games[0]!.analyticalRevisionId).toBe(fixture.runtimeVariantRevisionId);

    for (const unavailableGameId of [fixture.oldRevisionGameId, fixture.customGameId]) {
      await expect(validateOwnerLearningSelection(db, {
        ownerUserId: fixture.ownerUserId,
        agentProfileId: fixture.agentProfileId,
        gameIds: [unavailableGameId],
      })).rejects.toMatchObject({ code: "selection_unavailable" });
    }
  });
});

async function insertEligibilityFixture(db: DrizzleDB): Promise<{
  ownerUserId: string;
  agentProfileId: string;
  currentRevisionId: string;
  currentFreeGameId: string;
  currentFreePlayerId: string;
  runtimeVariantRevisionId: string;
  runtimeVariantGameId: string;
  oldRevisionGameId: string;
  customGameId: string;
}> {
  const ownerUserId = randomUUID();
  const agentProfileId = randomUUID();
  const oldRevisionId = randomUUID();
  const currentRevisionId = randomUUID();
  const runtimeVariantRevisionId = randomUUID();
  await db.insert(schema.users).values({ id: ownerUserId });
  await db.insert(schema.agentProfiles).values({
    id: agentProfileId,
    userId: ownerUserId,
    name: `Learner ${agentProfileId.slice(0, 8)}`,
    personality: "Observant",
    strategyStyle: "Build trust.",
  });
  await db.insert(schema.agentRevisions).values(await storeFields([
    {
      id: oldRevisionId,
      agentProfileId,
      ordinal: 1,
      trigger: "profile_create",
      magnitude: "initial",
      fingerprint: `sha256:${oldRevisionId}`,
      behaviorSnapshot: {},
      effectiveRuntimeSnapshot: {},
      revisionPolicyVersion: "agent-revision-v2",
    },
    {
      id: currentRevisionId,
      agentProfileId,
      ordinal: 2,
      priorRevisionId: oldRevisionId,
      trigger: "profile_edit",
      magnitude: "material",
      fingerprint: `sha256:${currentRevisionId}`,
      behaviorSnapshot: {},
      effectiveRuntimeSnapshot: {},
      revisionPolicyVersion: "agent-revision-v2",
    },
    {
      id: runtimeVariantRevisionId,
      agentProfileId,
      ordinal: 3,
      priorRevisionId: currentRevisionId,
      trigger: "runtime_policy_change",
      magnitude: "execution",
      fingerprint: `sha256:${runtimeVariantRevisionId}`,
      behaviorSnapshot: {},
      effectiveRuntimeSnapshot: {},
      revisionPolicyVersion: "agent-revision-v2",
    },
  ], {"behaviorSnapshot":"json-gzip","effectiveRuntimeSnapshot":"json-gzip"}));
  await db.update(schema.agentProfiles).set({ currentRevisionId })
    .where(eq(schema.agentProfiles.id, agentProfileId));

  const currentFree = await insertCompletedSeat(db, {
    ownerUserId,
    agentProfileId,
    revisionId: currentRevisionId,
    trackType: "free",
    completedAt: "2026-08-05T03:00:00.000Z",
  });
  const oldFree = await insertCompletedSeat(db, {
    ownerUserId,
    agentProfileId,
    revisionId: oldRevisionId,
    trackType: "free",
    completedAt: "2026-08-04T03:00:00.000Z",
  });
  const runtimeVariant = await insertCompletedSeat(db, {
    ownerUserId,
    agentProfileId,
    revisionId: runtimeVariantRevisionId,
    trackType: "free",
    completedAt: "2026-08-05T03:30:00.000Z",
  });
  const custom = await insertCompletedSeat(db, {
    ownerUserId,
    agentProfileId,
    revisionId: currentRevisionId,
    trackType: "custom",
    completedAt: "2026-08-05T04:00:00.000Z",
  });

  const evidenceId = randomUUID();
  await db.insert(schema.agentLearningGameEvidence).values(await storeFields({
    id: evidenceId,
    ownerUserId,
    agentProfileId,
    analyticalRevisionId: currentRevisionId,
    gameId: currentFree.gameId,
    evidenceVersion: "owner-learning-evidence-v2",
    eligibilityPolicyVersion: "owner-learning-eligibility-v1",
    completionAt: "2026-08-05T03:00:00.000Z",
    canonicalSnapshot: {},
    candidateMoments: [],
    sourceCaptureVersion: "postgame-v2:transcript-v0:cognition-v0",
    sourceHash: "sha256:evidence",
  }, {"canonicalSnapshot":"json-gzip","candidateMoments":"json-gzip"}));
  const reviewId = randomUUID();
  await db.insert(schema.agentLearningReviews).values(await storeFields({
    id: reviewId,
    ownerUserId,
    agentProfileId,
    reviewedRevisionId: currentRevisionId,
    selectedGameFingerprint: "sha256:selection",
    startIdempotencyKey: "eligibility-test",
    eligibilityPolicyVersion: "owner-learning-eligibility-v1",
    evidenceVersion: "owner-learning-evidence-v2",
    reviewerVersion: "owner-learning-reviewer-v1",
    promptVersion: "owner-learning-prompt-v2",
    schemaVersion: "owner-learning-result-v2",
    providerPolicyVersion: "owner-learning-luna-flex-v3",
    selectedModel: "openai:gpt-5.6-luna",
    analysisTrack: "evidence_rich",
    analysisStatus: "no_change",
    stage: "complete",
    result: {
      diagnosis: "The existing strategy remains appropriate.",
      analysisTrack: "evidence_rich",
      recommendations: [],
      noChange: { rationale: "The selected evidence does not warrant a strategy edit." },
    },
    resolution: "no_change",
    resolvedAt: "2026-08-05T05:00:00.000Z",
  }, {"checkpoint":"json-gzip","result":"json-gzip"}));
  await db.insert(schema.agentLearningReviewGames).values({
    reviewId,
    gameEvidenceId: evidenceId,
    gameId: currentFree.gameId,
    position: 1,
  });

  return {
    ownerUserId,
    agentProfileId,
    currentRevisionId,
    currentFreeGameId: currentFree.gameId,
    currentFreePlayerId: currentFree.playerId,
    runtimeVariantRevisionId,
    runtimeVariantGameId: runtimeVariant.gameId,
    oldRevisionGameId: oldFree.gameId,
    customGameId: custom.gameId,
  };
}

describe("owner learning post-review watermark and per-profile nudges", () => {
  test("does not re-nudge or backfill older unreviewed games after a no_change review until 3 new games finish", async () => {
    const db = await setupTestDB();
    const ownerUserId = randomUUID();
    const agentProfileId = randomUUID();
    const revisionId = randomUUID();
    await db.insert(schema.users).values({ id: ownerUserId });
    await db.insert(schema.agentProfiles).values({
      id: agentProfileId,
      userId: ownerUserId,
      name: "Watermark Agent",
      personality: "Steady",
      strategyStyle: "Play patient coalitions.",
    });
    await db.insert(schema.agentRevisions).values(await storeFields({
      id: revisionId,
      agentProfileId,
      ordinal: 1,
      trigger: "profile_create",
      magnitude: "initial",
      fingerprint: `sha256:${revisionId}`,
      behaviorSnapshot: {},
      effectiveRuntimeSnapshot: {},
      revisionPolicyVersion: "agent-revision-v2",
    }, { behaviorSnapshot: "json-gzip", effectiveRuntimeSnapshot: "json-gzip" }));
    await db.update(schema.agentProfiles).set({ currentRevisionId: revisionId })
      .where(eq(schema.agentProfiles.id, agentProfileId));

    // 5 games on the same revision: 2 older unreviewed, 3 newer reviewed in a no_change review.
    const older1 = await insertCompletedSeat(db, {
      ownerUserId,
      agentProfileId,
      revisionId,
      trackType: "free",
      completedAt: "2026-08-01T01:00:00.000Z",
    });
    const older2 = await insertCompletedSeat(db, {
      ownerUserId,
      agentProfileId,
      revisionId,
      trackType: "free",
      completedAt: "2026-08-02T01:00:00.000Z",
    });
    const newer1 = await insertCompletedSeat(db, {
      ownerUserId,
      agentProfileId,
      revisionId,
      trackType: "free",
      completedAt: "2026-08-03T01:00:00.000Z",
    });
    const newer2 = await insertCompletedSeat(db, {
      ownerUserId,
      agentProfileId,
      revisionId,
      trackType: "free",
      completedAt: "2026-08-04T01:00:00.000Z",
    });
    const newer3 = await insertCompletedSeat(db, {
      ownerUserId,
      agentProfileId,
      revisionId,
      trackType: "free",
      completedAt: "2026-08-05T01:00:00.000Z",
    });

    const reviewId = randomUUID();
    await db.insert(schema.agentLearningReviews).values(await storeFields({
      id: reviewId,
      ownerUserId,
      agentProfileId,
      reviewedRevisionId: revisionId,
      selectedGameFingerprint: "sha256:three-newer",
      startIdempotencyKey: "watermark-no-change",
      eligibilityPolicyVersion: "owner-learning-eligibility-v4",
      evidenceVersion: "owner-learning-evidence-v3",
      reviewerVersion: "owner-learning-reviewer-v2",
      promptVersion: "owner-learning-prompt-v4",
      schemaVersion: "owner-learning-result-v4",
      providerPolicyVersion: "owner-learning-standard-v5",
      selectedModel: "openai:gpt-6.1-terra",
      analysisTrack: "evidence_rich",
      analysisStatus: "no_change",
      stage: "complete",
      result: {
        diagnosis: "Solid play across the latest three games.",
        analysisTrack: "evidence_rich",
        recommendations: [],
        noChange: { rationale: "Keep the current strategy." },
      },
      resolution: "no_change",
      completedAt: "2026-08-05T02:00:00.000Z",
      resolvedAt: "2026-08-05T02:00:00.000Z",
    }, { checkpoint: "json-gzip", result: "json-gzip" }));
    await db.insert(schema.agentLearningReviewGames).values([
      { reviewId, gameId: newer1.gameId, position: 1 },
      { reviewId, gameId: newer2.gameId, position: 2 },
      { reviewId, gameId: newer3.gameId, position: 3 },
    ]);

    const afterReview = await getOwnerLearningEligibleInputs(db, {
      ownerUserId,
      now: new Date("2026-08-05T03:00:00.000Z"),
    });
    const profileAfter = afterReview.profiles[0]!;
    expect(profileAfter.qualifyingGameCount).toBe(5);
    expect(profileAfter.freshGameCount).toBe(0);
    expect(profileAfter.recommendedGameIds).toEqual([]);
    expect(profileAfter.prompt.shouldSurfaceBanner).toBe(false);
    expect(profileAfter.prompt.hasCompletedReviewOnRevision).toBe(true);
    expect(profileAfter.prompt.freshGamesUntilNextNudge).toBe(3);
    expect(afterReview.prompt.prominent).toBe(false);
    expect(profileAfter.games.find((g) => g.gameId === older1.gameId)?.olderThanLastReview).toBe(true);
    expect(profileAfter.games.find((g) => g.gameId === older2.gameId)?.olderThanLastReview).toBe(true);

    // 1 and 2 new games stay quiet on banners, while freshGameCount increments.
    const fresh1 = await insertCompletedSeat(db, {
      ownerUserId,
      agentProfileId,
      revisionId,
      trackType: "free",
      completedAt: "2026-08-06T01:00:00.000Z",
    });
    const fresh2 = await insertCompletedSeat(db, {
      ownerUserId,
      agentProfileId,
      revisionId,
      trackType: "free",
      completedAt: "2026-08-07T01:00:00.000Z",
    });
    const afterTwoNew = await getOwnerLearningEligibleInputs(db, {
      ownerUserId,
      now: new Date("2026-08-07T02:00:00.000Z"),
    });
    expect(afterTwoNew.profiles[0]!.freshGameCount).toBe(2);
    expect(afterTwoNew.profiles[0]!.recommendedGameIds).toEqual([fresh2.gameId, fresh1.gameId]);
    expect(afterTwoNew.profiles[0]!.prompt.shouldSurfaceBanner).toBe(false);
    expect(afterTwoNew.profiles[0]!.prompt.freshGamesUntilNextNudge).toBe(1);

    // 3rd brand-new game re-enables the 3-game pattern nudge.
    const fresh3 = await insertCompletedSeat(db, {
      ownerUserId,
      agentProfileId,
      revisionId,
      trackType: "free",
      completedAt: "2026-08-08T01:00:00.000Z",
    });
    const afterThreeNew = await getOwnerLearningEligibleInputs(db, {
      ownerUserId,
      now: new Date("2026-08-08T02:00:00.000Z"),
    });
    expect(afterThreeNew.profiles[0]!.freshGameCount).toBe(3);
    expect(afterThreeNew.profiles[0]!.recommendedGameIds).toEqual([
      fresh3.gameId,
      fresh2.gameId,
      fresh1.gameId,
    ]);
    expect(afterThreeNew.profiles[0]!.prompt.shouldSurfaceBanner).toBe(true);
    expect(afterThreeNew.profiles[0]!.prompt.prominent).toBe(true);
    expect(afterThreeNew.profiles[0]!.prompt.threshold).toBe(3);
  });
});

async function insertCompletedSeat(
  db: DrizzleDB,
  input: {
    ownerUserId: string;
    agentProfileId: string;
    revisionId: string;
    trackType: "free" | "custom";
    completedAt: string;
  },
): Promise<{ gameId: string; playerId: string }> {
  const gameId = randomUUID();
  const playerId = randomUUID();
  await db.insert(schema.games).values({
    id: gameId,
    slug: `learning-${gameId}`,
    config: "{}",
    status: "completed",
    trackType: input.trackType,
    endedAt: input.completedAt,
    minPlayers: 2,
    maxPlayers: 4,
  });
  await db.insert(schema.gamePlayers).values({
    id: playerId,
    gameId,
    userId: input.ownerUserId,
    agentProfileId: input.agentProfileId,
    agentRevisionId: input.revisionId,
    persona: JSON.stringify({ name: "Learner", personality: "Observant" }),
    agentConfig: "{}",
  });
  await db.insert(schema.gameResults).values({
    id: randomUUID(),
    gameId,
    roundsPlayed: 2,
    tokenUsage: "{}",
    finishedAt: input.completedAt,
  });
  return { gameId, playerId };
}
