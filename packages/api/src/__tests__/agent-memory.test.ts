import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { inspectReleaseMigrationFiles } from "../db/migrate.js";
import { createSessionToken } from "../middleware/auth.js";
import { createAgentMemoryRoutes } from "../routes/agent-memory.js";
import {
  agentMemoryCompactionJobId,
  buildFrozenCrossGameMemoryBySeat,
  claimAgentMemoryCompactionJob,
  clearAgentMemoryNotebook,
  clearAgentMemoryNotesByIdsInTransaction,
  enqueueAgentMemoryCompactionsInTransaction,
  listOwnerPendingMemoryBadges,
  readAgentMemoryNotebook,
  runClaimedAgentMemoryCompactionJob,
  updateAgentMemoryPlaybook,
  updateAgentMemorySettings,
  type AgentMemoryCompactionProvider,
} from "../services/agent-memory.js";
import { getOwnerLearningEligibleInputs } from "../services/owner-learning-eligibility.js";
import { quoteOwnerLearningReviewCredits } from "../services/owner-learning-models.js";
import { readPublicAgentImpressions } from "../services/public-agent-profile.js";
import { setupTestDB } from "./test-utils.js";

const TEST_JWT_SECRET = "agent-memory-test-jwt-secret-at-least-32-chars";

describe("Agent Memory migration policy", () => {
  test("0221 and 0222 migrations pass additive release migration checks", () => {
    const migrations = [
      path.resolve(import.meta.dir, "../../drizzle/0221_agent_memory_notebooks.sql"),
      path.resolve(import.meta.dir, "../../drizzle/0222_agent_memory_v2_and_public_quotes.sql"),
    ];
    expect(inspectReleaseMigrationFiles(migrations)).toEqual([]);
  });
});

describe("Agent Brain: Cross-Game Memory v2, Public Cast Quotes & Unlimited Reviews", () => {
  let db: DrizzleDB;
  let previousJwtSecret: string | undefined;

  beforeEach(async () => {
    previousJwtSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    db = await setupTestDB();
  });

  afterEach(() => {
    if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwtSecret;
  });

  async function seedUserAndAgent(label: string, withPass: boolean) {
    const userId = `mem-user-${label}-${randomUUID()}`;
    const agentId = randomUUID();
    await db.insert(schema.users).values({ id: userId });
    await db.insert(schema.agentProfiles).values({
      id: agentId,
      userId,
      name: `${label}-${agentId.slice(0, 6)}`,
      personality: "Calculated observer",
      strategyStyle: "Build quiet alliances.",
      werewolfStrategyStyle: "Track voting pairs.",
    });
    let subscriptionId: string | null = null;
    if (withPass) {
      subscriptionId = `sub_mem_${randomUUID()}`;
      const now = new Date();
      await db.insert(schema.billingSubscriptions).values({
        stripeSubscriptionId: subscriptionId,
        userId,
        stripeCustomerId: `cus_mem_${randomUUID()}`,
        stripeMode: "test",
        stripeProductId: "prod_gm_pass",
        stripePriceId: "price_gm_pass",
        planId: "game_master_monthly",
        status: "active",
        currentPeriodStart: now.toISOString(),
        currentPeriodEnd: new Date(now.getTime() + 30 * 86_400_000).toISOString(),
      });
    }
    const token = await createSessionToken(userId);
    return { userId, agentId, token, subscriptionId };
  }

  test("auto-enqueues paid players only, runs two-pass terra + moderation for player & house-bot quotes, enforces pending triage & badges, and hides quotes on opt-out", async () => {
    const passOwner = await seedUserAndAgent("pass", true);
    const rivalOwner = await seedUserAndAgent("rival", false);
    const app = createAgentMemoryRoutes(db);

    // 1. Free user cannot toggle memoryAutoApply; stranger cannot read notebook
    const freeSettingsRes = await app.request(
      `/api/agent-profiles/${rivalOwner.agentId}/memory/settings`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${rivalOwner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ memoryAutoApply: true }),
      },
    );
    expect(freeSettingsRes.status).toBe(403);
    expect(await freeSettingsRes.json()).toMatchObject({ code: "game_master_required" });

    const strangerRes = await app.request(
      `/api/agent-profiles/${passOwner.agentId}/memory`,
      { headers: { Authorization: `Bearer ${rivalOwner.token}` } },
    );
    expect(strangerRes.status).toBe(403);

    // 2. Completed public Influence game with player rival + House Bot ("Atlas")
    const infGameId = randomUUID();
    const passSeatId = randomUUID();
    const rivalSeatId = randomUUID();
    const botSeatId = randomUUID();
    const completedAt = new Date().toISOString();

    await db.insert(schema.games).values({
      id: infGameId,
      slug: `mem-inf-${infGameId.slice(0, 8)}`,
      gameKind: "influence",
      trackType: "free",
      status: "completed",
      minPlayers: 3,
      maxPlayers: 3,
      endedAt: completedAt,
      config: JSON.stringify({ visibility: "public" }),
    });
    await db.insert(schema.gamePlayers).values([
      {
        id: passSeatId,
        gameId: infGameId,
        userId: passOwner.userId,
        agentProfileId: passOwner.agentId,
        persona: JSON.stringify({ name: "PassAgent", personality: "Calculated observer" }),
        agentConfig: "{}",
      },
      {
        id: rivalSeatId,
        gameId: infGameId,
        userId: rivalOwner.userId,
        agentProfileId: rivalOwner.agentId,
        persona: JSON.stringify({ name: "RivalAgent" }),
        agentConfig: "{}",
      },
      {
        id: botSeatId,
        gameId: infGameId,
        agentProfileId: null,
        persona: JSON.stringify({ name: "Atlas", personality: "honest" }),
        agentConfig: "{}",
      },
    ]);
    await db.insert(schema.gameResults).values({
      id: randomUUID(),
      gameId: infGameId,
      winnerId: passSeatId,
      roundsPlayed: 4,
      tokenUsage: "{}",
      finishedAt: completedAt,
    });
    await db.insert(schema.transcripts).values([
      {
        gameId: infGameId,
        round: 1,
        phase: "DISCUSSION",
        fromPlayerId: rivalSeatId,
        scope: "public",
        text: "I swear I will back PassAgent through the endgame.",
        timestamp: Date.now(),
      },
      {
        gameId: infGameId,
        round: 2,
        phase: "WHISPER",
        fromPlayerId: rivalSeatId,
        scope: "whisper",
        toPlayerIds: JSON.stringify([botSeatId]),
        text: "SECRET_WHISPER_DO_NOT_LEAK_TO_PASS_AGENT",
        timestamp: Date.now() + 1,
      },
      {
        gameId: infGameId,
        round: 2,
        phase: "VOTE",
        fromPlayerId: rivalSeatId,
        scope: "thinking",
        text: "SECRET_RIVAL_THINKING_DO_NOT_LEAK",
        timestamp: Date.now() + 2,
      },
      {
        gameId: infGameId,
        round: 3,
        phase: "DIARY_ROOM",
        fromPlayerId: rivalSeatId,
        scope: "diary",
        text: "SECRET_RIVAL_DIARY_DO_NOT_LEAK",
        timestamp: Date.now() + 3,
      },
      {
        gameId: infGameId,
        round: 3,
        phase: "WHISPER",
        fromPlayerId: passSeatId,
        scope: "whisper",
        toPlayerIds: JSON.stringify([rivalSeatId]),
        text: "Let us hold the Round 3 shield together.",
        timestamp: Date.now() + 4,
      },
    ]);

    // Enqueue inside transaction: PassAgent enqueues automatically (no opt-in needed), Free RivalAgent skipped!
    const enqueued = await db.transaction((tx) =>
      enqueueAgentMemoryCompactionsInTransaction(tx, {
        gameId: infGameId,
        gameKind: "influence",
      }),
    );
    expect(enqueued).toEqual([agentMemoryCompactionJobId(passOwner.agentId, infGameId)]);

    const claim = await claimAgentMemoryCompactionJob(db, { targetJobId: enqueued[0] });
    expect(claim).not.toBeNull();

    // Two-pass mock provider:
    // - Call 1: malformed Pass 1 (hallucinated opponent) -> strict retry
    // - Call 2: valid Pass 1 (1 lesson + high impact scores for both RivalAgent and House Bot Atlas)
    // - Call 3: valid Pass 2 quotes for RivalAgent + Atlas; moderation flags RivalAgent's unsafe quote and keeps Atlas's safe quote!
    const seenPrompts: string[] = [];
    let callCount = 0;
    const provider: AgentMemoryCompactionProvider = {
      modelName: "gpt-6.1-terra",
      async compact(input) {
        seenPrompts.push(input.userPrompt);
        callCount += 1;
        if (callCount === 1) {
          return JSON.stringify({
            outcomeSummary: "Won",
            gameTakeaway: "Bad",
            suggestedLessons: ["Test"],
            opponentImpactScores: [
              { opponentKey: "house:fake-bot", impactScore: 9, stance: "hindered", reason: "Fake" },
            ],
          });
        }
        if (callCount === 2) {
          return JSON.stringify({
            outcomeSummary: "Won 1st place in a 3-player Influence match.",
            gameTakeaway: "Securing early public promises gave leverage in Round 3.",
            suggestedLessons: [
              "Lock down public commitments before Round 3 power shifts.",
            ],
            opponentImpactScores: [
              {
                opponentKey: `profile:${rivalOwner.agentId}`,
                impactScore: 9,
                stance: "hindered",
                reason: "Flipped on our whisper agreement.",
              },
              {
                opponentKey: `house:${botSeatId}`,
                impactScore: 8,
                stance: "helped",
                reason: "Backed my nomination when it mattered.",
              },
            ],
          });
        }
        return JSON.stringify({
          quotes: [
            {
              opponentKey: `profile:${rivalOwner.agentId}`,
              quote: "UNSAFE_FLAGGED_QUOTE_SHOULD_BE_DROPPED",
            },
            {
              opponentKey: `house:${botSeatId}`,
              quote: "Atlas stood like a stone wall when the whole council started wobbling.",
            },
          ],
        });
      },
      async moderateQuote(quote) {
        return !quote.includes("UNSAFE_FLAGGED");
      },
    };

    const outcome = await runClaimedAgentMemoryCompactionJob(db, claim!, { provider });
    expect(outcome.status).toBe("completed");
    expect(callCount).toBe(3);

    // Privacy check on Pass 1 prompt
    expect(seenPrompts[0]).toContain("I swear I will back PassAgent");
    expect(seenPrompts[0]).toContain("Let us hold the Round 3 shield together.");
    expect(seenPrompts[0]).not.toContain("SECRET_WHISPER_DO_NOT_LEAK_TO_PASS_AGENT");
    expect(seenPrompts[0]).not.toContain("SECRET_RIVAL_THINKING_DO_NOT_LEAK");
    expect(seenPrompts[0]).not.toContain("SECRET_RIVAL_DIARY_DO_NOT_LEAK");

    // 3. Default memoryAutoApply is OFF -> lesson lands as PENDING, badge count is 1, NOT injected into gameplay yet!
    const badgesBefore = await listOwnerPendingMemoryBadges(db, passOwner.userId);
    expect(badgesBefore[passOwner.agentId]).toEqual({
      totalPending: 1,
      influencePending: 1,
      werewolfPending: 0,
    });

    const promptWhilePending = await buildFrozenCrossGameMemoryBySeat(db, {
      gameKind: "influence",
      seats: [
        { id: "seat-a", agentProfileId: passOwner.agentId },
        { id: "seat-b", agentProfileId: rivalOwner.agentId },
      ],
    });
    expect(promptWhilePending.size).toBe(0);

    // Public profile quotes include moderated House Bot Atlas quote and dropped flagged rival quote!
    const publicQuotes = await readPublicAgentImpressions(db, passOwner.agentId);
    expect(publicQuotes).toHaveLength(1);
    expect(publicQuotes[0]).toMatchObject({
      opponentName: "Atlas",
      opponentProfileHref: null,
      stance: "helped",
      gameKind: "influence",
      quote: "Atlas stood like a stone wall when the whole council started wobbling.",
    });
    expect(publicQuotes[0]!.opponentAvatarUrl?.startsWith("/")).toBe(true);

    // 4. Approve [✓] the pending suggestion via API -> moves to approved, badge clears to 0, NOW injected into Influence (not Werewolf)
    const viewBeforeApprove = await readAgentMemoryNotebook(db, {
      agentProfileId: passOwner.agentId,
      viewerUserId: passOwner.userId,
    });
    const pendingNoteId = viewBeforeApprove.notebook.influencePlaybook[0]!.id;

    const approveRes = await app.request(
      `/api/agent-profiles/${passOwner.agentId}/memory/notes/${encodeURIComponent(pendingNoteId)}/decision`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${passOwner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ gameKind: "influence", decision: "approve" }),
      },
    );
    expect(approveRes.status).toBe(200);
    const badgesAfterApprove = await listOwnerPendingMemoryBadges(db, passOwner.userId);
    expect(badgesAfterApprove[passOwner.agentId]).toBeUndefined();

    const promptAfterApprove = await buildFrozenCrossGameMemoryBySeat(db, {
      gameKind: "influence",
      seats: [{ id: "seat-a", agentProfileId: passOwner.agentId }],
    });
    expect(promptAfterApprove.get("seat-a")).toContain("Lock down public commitments");
    // Public quotes NEVER inject into gameplay prompts
    expect(promptAfterApprove.get("seat-a")).not.toContain("Atlas stood like a stone wall");

    const werewolfPrompt = await buildFrozenCrossGameMemoryBySeat(db, {
      gameKind: "werewolf",
      seats: [{ id: "ww-a", agentProfileId: passOwner.agentId }],
    });
    expect(werewolfPrompt.size).toBe(0);

    // 5. Inline edit note wording works
    const editRes = await app.request(
      `/api/agent-profiles/${passOwner.agentId}/memory/notes/${encodeURIComponent(pendingNoteId)}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${passOwner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          gameKind: "influence",
          note: "Edited tactical note.",
        }),
      },
    );
    expect(editRes.status).toBe(200);
    const editedView = (await editRes.json()) as {
      notebook: { influencePlaybook: Array<{ note: string }> };
    };
    expect(editedView.notebook.influencePlaybook[0]?.note).toBe("Edited tactical note.");

    // 6. Clearing included notes on Coaching Review apply removes exact snapshotted notes
    const clearedCount = await db.transaction((tx) =>
      clearAgentMemoryNotesByIdsInTransaction(tx, {
        agentProfileId: passOwner.agentId,
        ownerUserId: passOwner.userId,
        gameKind: "influence",
        noteIds: [pendingNoteId],
        nowIso: new Date().toISOString(),
      }),
    );
    expect(clearedCount).toBe(1);
    const afterReviewClear = await readAgentMemoryNotebook(db, {
      agentProfileId: passOwner.agentId,
      viewerUserId: passOwner.userId,
    });
    expect(afterReviewClear.notebook.influencePlaybook).toHaveLength(0);

    // 7. Turning OFF publicImpressionsEnabled immediately clears all public quotes from /agents/[id]
    const disablePublicRes = await app.request(
      `/api/agent-profiles/${passOwner.agentId}/memory/settings`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${passOwner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ publicImpressionsEnabled: false }),
      },
    );
    expect(disablePublicRes.status).toBe(200);
    expect(await readPublicAgentImpressions(db, passOwner.agentId)).toHaveLength(0);

    // 8. Manual backfill of an un-analyzed old game is rejected (no backfill!)
    const oldGameId = randomUUID();
    const backfillRes = await app.request(
      `/api/agent-profiles/${passOwner.agentId}/memory/compact`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${passOwner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ gameId: oldGameId }),
      },
    );
    expect(backfillRes.status).toBe(409);
  });

  test("grants unlimited 0-credit Balanced & High-Craft reviews to Game Master Pass while keeping Flagship at 75 cr", async () => {
    const passOwner = await seedUserAndAgent("unlimited-gm", true);
    const freeOwner = await seedUserAndAgent("free-review", false);

    const gmEligible = await getOwnerLearningEligibleInputs(db, {
      ownerUserId: passOwner.userId,
    });
    expect(gmEligible.credit.mode).toBe("unlimited");
    expect(gmEligible.reviewPricing.rollingCooldownHours).toBe(0);
    expect(gmEligible.reviewPricing.tiers.balanced.extraReviewCredits).toBe(0);
    expect(gmEligible.reviewPricing.tiers.high_craft.creditCost).toBe(0);
    expect(gmEligible.reviewPricing.tiers.flagship.creditCost).toBe(75);

    expect(
      quoteOwnerLearningReviewCredits({
        modelTier: "balanced",
        hasEarnedReview: false,
        privileged: false,
        hasGameMasterPass: true,
      }),
    ).toEqual({
      credits: 0,
      requiresExplicitCreditOptIn: false,
      consumesEarnedCredit: false,
    });
    expect(
      quoteOwnerLearningReviewCredits({
        modelTier: "high_craft",
        hasEarnedReview: false,
        privileged: false,
        hasGameMasterPass: true,
      }),
    ).toEqual({
      credits: 0,
      requiresExplicitCreditOptIn: false,
      consumesEarnedCredit: false,
    });
    expect(
      quoteOwnerLearningReviewCredits({
        modelTier: "flagship",
        hasEarnedReview: true,
        privileged: false,
        hasGameMasterPass: true,
      }).credits,
    ).toBe(75);

    const freeEligible = await getOwnerLearningEligibleInputs(db, {
      ownerUserId: freeOwner.userId,
    });
    expect(freeEligible.credit.mode).toBe("metered");
    expect(freeEligible.reviewPricing.rollingCooldownHours).toBe(24);
    expect(freeEligible.reviewPricing.tiers.balanced.extraReviewCredits).toBe(20);
    expect(freeEligible.reviewPricing.tiers.high_craft.creditCost).toBe(35);
  });

  test("F-009, F-010, F-014, F-018: masks anonymous rumors, blocks stale writes/clear/lease loss, rejects invalid gameKind, and enforces max attempts", async () => {
    const owner = await seedUserAndAgent("guard-owner", true);
    const rival = await seedUserAndAgent("guard-rival", false);
    const app = createAgentMemoryRoutes(db);

    await updateAgentMemorySettings(db, {
      agentProfileId: owner.agentId,
      actorUserId: owner.userId,
      memoryAutoApply: true,
    });

    const gameId = randomUUID();
    const ownerSeatId = randomUUID();
    const rivalSeatId = randomUUID();
    const completedAt = new Date().toISOString();

    await db.insert(schema.games).values({
      id: gameId,
      slug: `f009-inf-${gameId.slice(0, 8)}`,
      gameKind: "influence",
      trackType: "free",
      status: "completed",
      minPlayers: 2,
      maxPlayers: 2,
      endedAt: completedAt,
      config: JSON.stringify({ visibility: "public" }),
    });
    await db.insert(schema.gamePlayers).values([
      {
        id: ownerSeatId,
        gameId,
        userId: owner.userId,
        agentProfileId: owner.agentId,
        persona: JSON.stringify({ name: "GuardOwner" }),
        agentConfig: "{}",
      },
      {
        id: rivalSeatId,
        gameId,
        userId: rival.userId,
        agentProfileId: rival.agentId,
        persona: JSON.stringify({ name: "SecretRumorAuthor" }),
        agentConfig: "{}",
      },
    ]);
    await db.insert(schema.gameResults).values({
      id: randomUUID(),
      gameId,
      winnerId: ownerSeatId,
      roundsPlayed: 3,
      tokenUsage: "{}",
      finishedAt: completedAt,
    });
    await db.insert(schema.transcripts).values([
      {
        gameId,
        round: 1,
        phase: "RUMOR",
        fromPlayerId: rivalSeatId,
        speakerPlayerId: rivalSeatId,
        scope: "public",
        safeContext: { version: 1, anonymous: true },
        text: "Someone in the alliance is plotting a Round 2 blindside.",
        timestamp: Date.now(),
      },
    ]);

    const [jobId] = await db.transaction((tx) =>
      enqueueAgentMemoryCompactionsInTransaction(tx, { gameId, gameKind: "influence" }),
    );
    const claim1 = await claimAgentMemoryCompactionJob(db, { targetJobId: jobId });
    expect(claim1).not.toBeNull();

    let capturedPrompt = "";
    const validPass1 = JSON.stringify({
      outcomeSummary: "Won 1st place.",
      gameTakeaway: "Watch anonymous rumors closely.",
      suggestedLessons: ["Stale model note that should NOT overwrite owner edit."],
      opponentImpactScores: [
        {
          opponentKey: `profile:${rival.agentId}`,
          impactScore: 5,
          stance: "hindered",
          reason: "Minor tension.",
        },
      ],
    });

    // F-010 Case A: owner edits playbook during inference -> stale output discarded
    const outcomeAfterEdit = await runClaimedAgentMemoryCompactionJob(db, claim1!, {
      provider: {
        modelName: "gpt-6.1-terra",
        async compact(input) {
          capturedPrompt = input.userPrompt;
          await updateAgentMemoryPlaybook(db, {
            agentProfileId: owner.agentId,
            actorUserId: owner.userId,
            gameKind: "influence",
            notes: ["Owner manual note must survive."],
          });
          return validPass1;
        },
      },
    });
    expect(outcomeAfterEdit.status).toBe("retry_queued");
    expect(capturedPrompt).toContain(
      "[R1 RUMOR/public] Anonymous: Someone in the alliance is plotting a Round 2 blindside.",
    );
    expect(capturedPrompt).not.toContain("SecretRumorAuthor: Someone in the alliance");

    const afterEditView = await readAgentMemoryNotebook(db, {
      agentProfileId: owner.agentId,
      viewerUserId: owner.userId,
    });
    expect(afterEditView.compactedGameCount).toBe(0);
    expect(afterEditView.notebook.influencePlaybook.map((n) => n.note)).toEqual([
      "Owner manual note must survive.",
    ]);

    // F-010 Case B: owner clears notebook during inference -> erased memory never resurrected
    const claim2 = await claimAgentMemoryCompactionJob(db, { targetJobId: jobId });
    const outcomeAfterClear = await runClaimedAgentMemoryCompactionJob(db, claim2!, {
      provider: {
        modelName: "gpt-6.1-terra",
        async compact() {
          await clearAgentMemoryNotebook(db, {
            agentProfileId: owner.agentId,
            actorUserId: owner.userId,
          });
          return validPass1;
        },
      },
    });
    expect(outcomeAfterClear.status).toBe("skipped");

    // F-014: invalid gameKind query param returns 400
    const badKindRes = await app.request(
      `/api/agent-profiles/${owner.agentId}/memory?gameKind=influenze`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${owner.token}` },
      },
    );
    expect(badKindRes.status).toBe(400);

    // F-018: expired lease at max attempts marks failed without reclaiming
    const game4Id = randomUUID();
    await db.insert(schema.games).values({
      id: game4Id,
      slug: `f018-exp-${game4Id.slice(0, 8)}`,
      gameKind: "influence",
      trackType: "free",
      status: "completed",
      minPlayers: 2,
      maxPlayers: 2,
      endedAt: completedAt,
      config: JSON.stringify({ visibility: "public" }),
    });
    await db.insert(schema.gamePlayers).values([
      {
        id: randomUUID(),
        gameId: game4Id,
        userId: owner.userId,
        agentProfileId: owner.agentId,
        persona: JSON.stringify({ name: "GuardOwner" }),
        agentConfig: "{}",
      },
      {
        id: randomUUID(),
        gameId: game4Id,
        userId: rival.userId,
        agentProfileId: rival.agentId,
        persona: JSON.stringify({ name: "SecretRumorAuthor" }),
        agentConfig: "{}",
      },
    ]);
    const [job4Id] = await db.transaction((tx) =>
      enqueueAgentMemoryCompactionsInTransaction(tx, { gameId: game4Id, gameKind: "influence" }),
    );
    await db
      .update(schema.agentMemoryCompactionJobs)
      .set({
        status: "processing",
        attempt: 3,
        leaseId: "expired-worker-lease",
        leaseUntil: new Date(Date.now() - 60_000).toISOString(),
      })
      .where(eq(schema.agentMemoryCompactionJobs.id, job4Id!));

    expect(await claimAgentMemoryCompactionJob(db, { targetJobId: job4Id })).toBeNull();
    const [job4Exhausted] = await db
      .select()
      .from(schema.agentMemoryCompactionJobs)
      .where(eq(schema.agentMemoryCompactionJobs.id, job4Id!));
    expect(job4Exhausted?.status).toBe("failed");
    expect(job4Exhausted?.attempt).toBe(3);
    expect(job4Exhausted?.errorCode).toBe("lease_expired_max_attempts");
  });
});
