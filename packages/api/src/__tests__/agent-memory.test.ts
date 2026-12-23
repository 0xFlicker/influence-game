import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { schema, type DrizzleDB } from "../db/index.js";
import { inspectReleaseMigrationFiles } from "../db/migrate.js";
import { PUBLIC_PLAYER_PROFILE_TOOL_OUTPUT_SCHEMA } from "../game-mcp/public-player-tool-schema.js";
import { createSessionToken } from "../middleware/auth.js";
import { createAgentMemoryRoutes } from "../routes/agent-memory.js";
import { createAgentProfileRoutes } from "../routes/agent-profiles.js";
import { createOwnerLearningRoutes } from "../routes/owner-learning.js";
import {
  agentMemoryCompactionJobId,
  buildFrozenCrossGameMemoryBySeat,
  claimAgentMemoryCompactionJob,
  clearAgentMemoryNotebook,
  editAgentMemoryNote,
  enqueueAgentMemoryCompactionsInTransaction,
  listOwnerPendingMemoryBadges,
  readAgentMemoryNotebook,
  runClaimedAgentMemoryCompactionJob,
  updateAgentMemoryPlaybook,
  updateAgentMemorySettings,
  type AgentMemoryCompactionProvider,
} from "../services/agent-memory.js";
import { fingerprintOwnerLearningValue } from "../services/owner-learning-contracts.js";
import { getOwnerLearningEligibleInputs } from "../services/owner-learning-eligibility.js";
import { quoteOwnerLearningReviewCredits } from "../services/owner-learning-models.js";
import { claimOwnerLearningReview, runClaimedOwnerLearningReview } from "../services/owner-learning-worker.js";
import { storeFields } from "../services/payload-storage.js";
import { readPublicAgentImpressions } from "../services/public-agent-profile.js";
import {
  readPublicAgentProfileSnapshot,
  refreshAgentProfileProjection,
} from "../services/public-profile-projections.js";
import {
  createMemoryPublicProjectionStore,
  refreshPublicProjectionsForTransition,
} from "../services/public-read-projections.js";
import {
  fakeOwnerLearningProjection,
  insertPlayedOwnerLearningAgent,
} from "./owner-learning-test-utils.js";
import { acceptTestAgent, applyAcceptedTestReview, setupTestDB } from "./test-utils.js";

const TEST_JWT_SECRET = "agent-memory-test-jwt-secret-at-least-32-chars";

describe("Agent Memory migration policy", () => {
  test("0221, 0222, and 0223 migrations pass additive release migration checks", () => {
    const migrations = [
      path.resolve(import.meta.dir, "../../drizzle/0221_agent_memory_notebooks.sql"),
      path.resolve(import.meta.dir, "../../drizzle/0222_agent_memory_v2_and_public_quotes.sql"),
      path.resolve(import.meta.dir, "../../drizzle/0223_agent_memory_public_quote_opponents.sql"),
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
    await db.insert(schema.users).values({
      id: userId,
      walletAddress: `0x${randomUUID().replace(/-/g, "").slice(0, 40)}`,
    });
    await db.insert(schema.agentProfiles).values({
      id: agentId,
      userId,
      name: `${label}-${agentId.slice(0, 6)}`,
      personality: "PRIVATE_PERSONALITY_MARKER_DO_NOT_LEAK_PUBLIC",
      strategyStyle: "Build quiet alliances.",
      werewolfStrategyStyle: "Track voting pairs.",
    });
    await acceptTestAgent(db, agentId);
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

  test("F-001, F-002, F-006, F-008, F-009: isolates public Pass 2 inputs, invalidates cached quoting snapshots on opponent visibility change, exposes unshadowed badges, separates pending arrays, and rejects legacy settings", async () => {
    const passOwner = await seedUserAndAgent("pass", true);
    const rivalOwner = await seedUserAndAgent("rival", false);

    // Mount in exact production order from index.ts to verify badge route is never shadowed (F-006).
    const composedApp = new Hono();
    composedApp.route("/", createAgentProfileRoutes(db));
    composedApp.route("/", createAgentMemoryRoutes(db));

    // F-009: legacy memoryEnabled requests are rejected with 400 and never mutate settings
    for (const legacyVal of [true, false]) {
      const legacyRes = await composedApp.request(
        `/api/agent-profiles/${passOwner.agentId}/memory/settings`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${passOwner.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ memoryEnabled: legacyVal }),
        },
      );
      expect(legacyRes.status).toBe(400);
    }

    // Free user cannot toggle memoryAutoApply; stranger cannot read notebook
    const freeSettingsRes = await composedApp.request(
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

    const strangerRes = await composedApp.request(
      `/api/agent-profiles/${passOwner.agentId}/memory`,
      { headers: { Authorization: `Bearer ${rivalOwner.token}` } },
    );
    expect(strangerRes.status).toBe(403);

    // Seed an existing private playbook bullet so we can verify it NEVER leaks into Pass 2 (F-001)
    await updateAgentMemoryPlaybook(db, {
      agentProfileId: passOwner.agentId,
      actorUserId: passOwner.userId,
      gameKind: "influence",
      notes: ["PRIVATE_PLAYBOOK_MARKER_SECRET_RULE"],
    });

    // Completed public Influence game with player rival + House Bot ("Atlas")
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
        persona: JSON.stringify({ name: "PassAgent", personality: "PRIVATE_PERSONALITY_MARKER_DO_NOT_LEAK_PUBLIC" }),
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
        text: "PUBLIC_FLOOR_SPEECH_I_WILL_BACK_PASSAGENT.",
        timestamp: Date.now(),
      },
      {
        gameId: infGameId,
        round: 2,
        phase: "WHISPER",
        fromPlayerId: rivalSeatId,
        scope: "whisper",
        toPlayerIds: JSON.stringify([botSeatId]),
        text: "SECRET_RIVAL_WHISPER_DO_NOT_LEAK",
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
        fromPlayerId: passSeatId,
        scope: "diary",
        text: "PRIVATE_SELF_DIARY_MARKER_NEVER_PUBLIC",
        timestamp: Date.now() + 3,
      },
      {
        gameId: infGameId,
        round: 3,
        phase: "WHISPER",
        fromPlayerId: passSeatId,
        scope: "whisper",
        toPlayerIds: JSON.stringify([rivalSeatId]),
        text: "PRIVATE_SELF_WHISPER_MARKER_NEVER_PUBLIC",
        timestamp: Date.now() + 4,
      },
    ]);

    const enqueued = await db.transaction((tx) =>
      enqueueAgentMemoryCompactionsInTransaction(tx, {
        gameId: infGameId,
        gameKind: "influence",
      }),
    );
    expect(enqueued).toEqual([agentMemoryCompactionJobId(passOwner.agentId, infGameId)]);

    const claim = await claimAgentMemoryCompactionJob(db, { targetJobId: enqueued[0] });
    expect(claim).not.toBeNull();

    const capturedPass1Prompts: string[] = [];
    const capturedPass2Prompts: Array<{ system: string; user: string }> = [];
    let callCount = 0;
    const provider: AgentMemoryCompactionProvider = {
      modelName: "gpt-6.1-terra",
      async compact(input) {
        callCount += 1;
        if (input.schemaName === "agent_memory_pass1") {
          capturedPass1Prompts.push(input.userPrompt);
          if (callCount === 1) {
            // Partial opponent coverage rejected by F-012
            return JSON.stringify({
              outcomeSummary: "Won",
              gameTakeaway: "Partial",
              suggestedLessons: ["Test"],
              opponentImpactScores: [
                {
                  opponentKey: `profile:${rivalOwner.agentId}`,
                  impactScore: 9,
                  stance: "hindered",
                  reason: "Missing Atlas",
                },
              ],
            });
          }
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
                reason: "PRIVATE_PASS1_REASON_ABOUT_WHISPER_BETRAYAL",
              },
              {
                opponentKey: `house:${botSeatId}`,
                impactScore: 8,
                stance: "helped",
                reason: "PRIVATE_PASS1_REASON_ABOUT_ALLIANCE",
              },
            ],
          });
        }
        capturedPass2Prompts.push({ system: input.systemPrompt, user: input.userPrompt });
        return JSON.stringify({
          quotes: [
            {
              opponentKey: `profile:${rivalOwner.agentId}`,
              quote: "Made loud floor promises then pivoted the moment votes locked.",
            },
            {
              opponentKey: `house:${botSeatId}`,
              quote: "Atlas stood like a stone wall when the whole council started wobbling.",
            },
          ],
        });
      },
      async moderateQuote() {
        return true;
      },
    };

    const outcome = await runClaimedAgentMemoryCompactionJob(db, claim!, { provider });
    expect(outcome.status).toBe("completed");
    expect(callCount).toBe(3);

    // F-001: Pass 1 receives player-visible excerpts (not rival secrets); Pass 2 receives ONLY strictly public excerpts!
    expect(capturedPass1Prompts[0]).toContain("PRIVATE_SELF_WHISPER_MARKER_NEVER_PUBLIC");
    expect(capturedPass1Prompts[0]).not.toContain("SECRET_RIVAL_WHISPER_DO_NOT_LEAK");
    expect(capturedPass1Prompts[0]).not.toContain("SECRET_RIVAL_THINKING_DO_NOT_LEAK");

    expect(capturedPass2Prompts).toHaveLength(1);
    const pass2Combined = `${capturedPass2Prompts[0]!.system}\n${capturedPass2Prompts[0]!.user}`;
    expect(pass2Combined).toContain("PUBLIC_FLOOR_SPEECH_I_WILL_BACK_PASSAGENT");
    expect(pass2Combined).not.toContain("PRIVATE_SELF_WHISPER_MARKER_NEVER_PUBLIC");
    expect(pass2Combined).not.toContain("PRIVATE_SELF_DIARY_MARKER_NEVER_PUBLIC");
    expect(pass2Combined).not.toContain("PRIVATE_PLAYBOOK_MARKER_SECRET_RULE");
    expect(pass2Combined).not.toContain("PRIVATE_PASS1_REASON_ABOUT_WHISPER_BETRAYAL");
    expect(pass2Combined).not.toContain("PRIVATE_PERSONALITY_MARKER_DO_NOT_LEAK_PUBLIC");

    // F-008: Pending lesson lives in pendingInfluencePlaybook (NOT influencePlaybook!)
    const afterCompaction = await readAgentMemoryNotebook(db, {
      agentProfileId: passOwner.agentId,
      viewerUserId: passOwner.userId,
    });
    expect(afterCompaction.notebook.influencePlaybook.map((n) => n.note)).toEqual([
      "PRIVATE_PLAYBOOK_MARKER_SECRET_RULE",
    ]);
    expect(afterCompaction.notebook.pendingInfluencePlaybook?.map((n) => n.note)).toEqual([
      "Lock down public commitments before Round 3 power shifts.",
    ]);

    // F-006: Composed router serves /api/agent-memory/badges without being shadowed by /api/agent-profiles/:id!
    const badgeRes = await composedApp.request("/api/agent-memory/badges", {
      headers: { Authorization: `Bearer ${passOwner.token}` },
    });
    expect(badgeRes.status).toBe(200);
    expect(await badgeRes.json()).toEqual({
      badges: {
        [passOwner.agentId]: {
          totalPending: 1,
          influencePending: 1,
          werewolfPending: 0,
        },
      },
    });

    // F-002: Warm quoting agent's cached public projection, check opaque IDs, then archive rival and verify cached snapshot purges rival!
    const store = createMemoryPublicProjectionStore();
    await refreshAgentProfileProjection(db, store, passOwner.agentId, new Date());
    const cachedBefore = await readPublicAgentProfileSnapshot(db, passOwner.agentId, "all", { store });
    expect(cachedBefore.data.status).toBe("found");
    if (cachedBefore.data.status === "found") {
      const impressions = cachedBefore.data.profile.publicImpressions ?? [];
      expect(impressions).toHaveLength(2);
      // Quote IDs are opaque UUIDs — never contain opponentProfileId
      for (const q of impressions) {
        expect(q.id).not.toContain(rivalOwner.agentId);
      }
      expect(impressions.some((q) => q.opponentProfileHref === `/agents/${rivalOwner.agentId}`)).toBe(true);
    }

    // Archive rival agent and trigger agent_visibility_changed -> quoting agent's cached snapshot must drop rival completely!
    await db
      .update(schema.agentProfiles)
      .set({ archivedAt: new Date().toISOString() })
      .where(eq(schema.agentProfiles.id, rivalOwner.agentId));
    await refreshPublicProjectionsForTransition(
      db,
      {
        kind: "agent_visibility_changed",
        agentId: rivalOwner.agentId,
        ownerUserId: rivalOwner.userId,
      },
      { store },
    );

    const cachedAfter = await readPublicAgentProfileSnapshot(db, passOwner.agentId, "all", { store });
    expect(cachedAfter.data.status).toBe("found");
    if (cachedAfter.data.status === "found") {
      const impressions = cachedAfter.data.profile.publicImpressions ?? [];
      expect(impressions).toHaveLength(1);
      expect(impressions[0]?.opponentName).toBe("Atlas");
      expect(JSON.stringify(impressions)).not.toContain(rivalOwner.agentId);
      expect(JSON.stringify(impressions)).not.toContain("rival-");
    }

    // Also verify prompt injection never includes pending suggestions or public quotes
    const frozenPrompt = await buildFrozenCrossGameMemoryBySeat(db, {
      gameKind: "influence",
      seats: [{ id: "s1", agentProfileId: passOwner.agentId }],
    });
    expect(frozenPrompt.get("s1")).toContain("PRIVATE_PLAYBOOK_MARKER_SECRET_RULE");
    expect(frozenPrompt.get("s1")).not.toContain("Lock down public commitments");
    expect(frozenPrompt.get("s1")).not.toContain("Atlas stood like a stone wall");
  });

  test("F-003 & F-004: preserves concurrent partial settings PATCHes and restricts manual retry strictly to failed jobs", async () => {
    const owner = await seedUserAndAgent("concurrency", true);
    const app = createAgentMemoryRoutes(db);

    // F-003: Run simultaneous partial PATCHes toggling different switches
    const [resA, resB] = await Promise.all([
      app.request(`/api/agent-profiles/${owner.agentId}/memory/settings`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${owner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ memoryAutoApply: true }),
      }),
      app.request(`/api/agent-profiles/${owner.agentId}/memory/settings`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${owner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ publicImpressionsEnabled: false }),
      }),
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const afterBoth = await readAgentMemoryNotebook(db, {
      agentProfileId: owner.agentId,
      viewerUserId: owner.userId,
    });
    expect(afterBoth.memoryAutoApply).toBe(true);
    expect(afterBoth.publicImpressionsEnabled).toBe(false);

    // F-004: Seed completed, skipped, processing, and failed compaction jobs
    const makeJob = async (status: "completed" | "skipped" | "processing" | "failed") => {
      const gameId = randomUUID();
      await db.insert(schema.games).values({
        id: gameId,
        slug: `retry-${status}-${gameId.slice(0, 6)}`,
        gameKind: "influence",
        trackType: "free",
        status: "completed",
        minPlayers: 2,
        maxPlayers: 2,
        endedAt: new Date().toISOString(),
        config: JSON.stringify({ visibility: "public" }),
      });
      const jobId = agentMemoryCompactionJobId(owner.agentId, gameId);
      await db.insert(schema.agentMemoryCompactionJobs).values({
        id: jobId,
        agentProfileId: owner.agentId,
        ownerUserId: owner.userId,
        gameId,
        gameKind: "influence",
        status,
        attempt: status === "failed" ? 3 : 1,
        leaseId: status === "processing" ? "active-worker-lease" : null,
        leaseUntil: status === "processing" ? new Date(Date.now() + 60_000).toISOString() : null,
        errorCode: status === "skipped" ? "notebook_cleared" : null,
      });
      return { gameId, jobId };
    };

    const completedJob = await makeJob("completed");
    const skippedJob = await makeJob("skipped");
    const processingJob = await makeJob("processing");
    const failedJob = await makeJob("failed");

    const postCompact = (gameId: string) =>
      app.request(`/api/agent-profiles/${owner.agentId}/memory/compact`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${owner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ gameId }),
      });

    expect((await postCompact(completedJob.gameId)).status).toBe(409);
    expect((await postCompact(skippedJob.gameId)).status).toBe(409);
    expect((await postCompact(processingJob.gameId)).status).toBe(409);

    // Active lease on processing job must remain untouched!
    const [procRow] = await db
      .select()
      .from(schema.agentMemoryCompactionJobs)
      .where(eq(schema.agentMemoryCompactionJobs.id, processingJob.jobId));
    expect(procRow?.leaseId).toBe("active-worker-lease");

    // Failed job transitions once to queued; a second concurrent retry gets 409!
    const [retry1, retry2] = await Promise.all([
      postCompact(failedJob.gameId),
      postCompact(failedJob.gameId),
    ]);
    expect([retry1.status, retry2.status].sort()).toEqual([202, 409]);
  });

  test("F-005 & F-013: full coaching review lifecycle delivers snapshotted memory notes to worker, preserves mid-flight edited notes, and clears unchanged included notes on apply", async () => {
    const fixture = await insertPlayedOwnerLearningAgent(db);
    // Grant active Game Master Pass to the fixture owner
    const now = new Date();
    await db.insert(schema.billingSubscriptions).values({
      stripeSubscriptionId: `sub_review_${randomUUID()}`,
      userId: fixture.ownerUserId,
      stripeCustomerId: `cus_review_${randomUUID()}`,
      stripeMode: "test",
      stripeProductId: "prod_gm_pass",
      stripePriceId: "price_gm_pass",
      planId: "game_master_monthly",
      status: "active",
      currentPeriodStart: now.toISOString(),
      currentPeriodEnd: new Date(now.getTime() + 30 * 86_400_000).toISOString(),
    });
    const token = await createSessionToken(fixture.ownerUserId);

    // Seed 2 approved notes + 1 pending note into the agent's Influence notebook
    await updateAgentMemoryPlaybook(db, {
      agentProfileId: fixture.agentProfileId,
      actorUserId: fixture.ownerUserId,
      gameKind: "influence",
      notes: ["Approved note that will stay unchanged.", "Approved note that owner will edit mid-review."],
    });
    const pendingGameId = randomUUID();
    await db.insert(schema.games).values({
      id: pendingGameId,
      slug: `pending-src-${pendingGameId.slice(0, 6)}`,
      gameKind: "influence",
      trackType: "free",
      status: "completed",
      minPlayers: 2,
      maxPlayers: 2,
      endedAt: now.toISOString(),
      config: JSON.stringify({ visibility: "public" }),
    });
    await db.insert(schema.gamePlayers).values({
      id: randomUUID(),
      gameId: pendingGameId,
      userId: fixture.ownerUserId,
      agentProfileId: fixture.agentProfileId,
      persona: JSON.stringify({ name: "FixtureAgent" }),
      agentConfig: "{}",
    });
    const [pendingJobId] = await db.transaction((tx) =>
      enqueueAgentMemoryCompactionsInTransaction(tx, { gameId: pendingGameId, gameKind: "influence" }),
    );
    const pendingClaim = await claimAgentMemoryCompactionJob(db, { targetJobId: pendingJobId });
    await runClaimedAgentMemoryCompactionJob(db, pendingClaim!, {
      provider: {
        modelName: "gpt-6.1-terra",
        async compact() {
          return JSON.stringify({
            outcomeSummary: "Completed test game.",
            gameTakeaway: "Pending tactical lesson.",
            suggestedLessons: ["Pending lesson included in review."],
            opponentImpactScores: [],
          });
        },
      },
    });

    const beforeReview = await readAgentMemoryNotebook(db, {
      agentProfileId: fixture.agentProfileId,
      viewerUserId: fixture.ownerUserId,
    });
    expect(beforeReview.notebook.influencePlaybook).toHaveLength(2);
    expect(beforeReview.notebook.pendingInfluencePlaybook).toHaveLength(1);
    const noteToEdit = beforeReview.notebook.influencePlaybook.find((n) =>
      n.note.includes("owner will edit"),
    )!;
    const unchangedApproved = beforeReview.notebook.influencePlaybook.find((n) =>
      n.note.includes("stay unchanged"),
    )!;
    const pendingNote = beforeReview.notebook.pendingInfluencePlaybook![0]!;

    // Start Coaching Review via HTTP route with includePendingMemory: true
    const projector = async (
      _db: DrizzleDB,
      selection: Parameters<typeof fakeOwnerLearningProjection>[0],
    ) => fakeOwnerLearningProjection(selection, new Map([[fixture.gameId, fixture.gameEvidenceId]]));
    const learningRoutes = createOwnerLearningRoutes(db, {
      generationEnabled: true,
      projector,
    });
    const startRes = await learningRoutes.request("/api/agent-learning/reviews", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        agentProfileId: fixture.agentProfileId,
        gameIds: [fixture.gameId],
        idempotencyKey: `mem-lifecycle-${randomUUID()}`,
        includePendingMemory: true,
      }),
    });
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as { status: string; reviewId: string };
    expect(started.status).toBe("started");

    // Verify persisted includedMemoryNoteIds contains all 3 notes
    const [reviewRow] = await db
      .select({ includedMemoryNoteIds: schema.agentLearningReviews.includedMemoryNoteIds })
      .from(schema.agentLearningReviews)
      .where(eq(schema.agentLearningReviews.id, started.reviewId));
    expect(reviewRow?.includedMemoryNoteIds?.sort()).toEqual(
      [unchangedApproved.id, noteToEdit.id, pendingNote.id].sort(),
    );

    // Run worker and capture provider request to verify memoryNotes are delivered to the coach!
    const claimedReview = await claimOwnerLearningReview(db, {
      targetReviewId: started.reviewId,
      now,
    });
    expect(claimedReview).not.toBeNull();
    let capturedProviderPayload = "";
    await runClaimedOwnerLearningReview(db, claimedReview!, {
      projector,
      provider: {
        async invoke(request) {
          capturedProviderPayload = JSON.stringify(request.input);
          return {
            effectiveTier: "auto",
            providerResponseId: "resp_mem_1",
            outputText: JSON.stringify({
              selectedMomentIds: [],
              provisionalThemes: [],
              findings: [],
              finalResult: {
                outcome: "no_change",
                diagnosis: "Strong play.",
                scorecard: [
                  { dimension: "Positioning", rating: "strong", summary: "Held table position.", evidenceRefs: ["g1:s"] },
                  { dimension: "Alliances", rating: "solid", summary: "Built trust.", evidenceRefs: ["g1:s"] },
                  { dimension: "Endgame", rating: "solid", summary: "Closed cleanly.", evidenceRefs: ["g1:s"] },
                ],
                strengths: [
                  { title: "Patient opener", summary: "Avoided early heat.", evidenceRefs: ["g1:s"] },
                ],
                recommendations: [],
                proposal: null,
              },
            }),
            tokenReceipt: {
              inputTokens: 100,
              cachedInputTokens: 0,
              outputTokens: 50,
              reasoningTokens: 0,
              totalTokens: 150,
            },
            costReceipt: {
              costSource: "estimated",
              estimatedCostMicrousd: 1000,
            },
          };
        },
      },
    });
    expect(capturedProviderPayload).toContain("Approved note that will stay unchanged.");
    expect(capturedProviderPayload).toContain("Pending lesson included in review.");

    // Now owner edits one of the included notes AFTER the review ran (F-005)
    await editAgentMemoryNote(db, {
      agentProfileId: fixture.agentProfileId,
      actorUserId: fixture.ownerUserId,
      gameKind: "influence",
      noteId: noteToEdit.id,
      note: "OWNER_EDITED_TEXT_MUST_SURVIVE_APPLY",
    });

    // Mark review ready with a real strategy proposal and apply through applyOwnedOwnerLearningReview
    const [profileRow] = await db
      .select()
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, fixture.agentProfileId));
    const beforeStrategy = profileRow!.strategyStyle ?? "";
    const afterStrategy = `${beforeStrategy}\nFolded memory lessons into durable strategy.`;
    const proposal = {
      field: "strategyStyle" as const,
      before: beforeStrategy,
      after: afterStrategy,
    };
    const result = {
      diagnosis: "Fold memory lessons into strategy.",
      analysisTrack: "evidence_rich" as const,
      recommendations: [
        {
          id: "rec-1",
          disposition: "change" as const,
          title: "Fold lessons",
          confidence: "high" as const,
          rationale: "Formalizing memory keeps play consistent.",
          evidenceRefs: [],
        },
      ],
      proposal,
    };
    const proposalFingerprint = fingerprintOwnerLearningValue(proposal);
    await db
      .update(schema.agentLearningReviews)
      .set({
        analysisStatus: "ready",
        stage: "complete",
        resolution: null,
        resolvedAt: null,
        proposalFingerprint,
        ...(await storeFields({ result }, { result: "json-gzip" })),
      })
      .where(eq(schema.agentLearningReviews.id, started.reviewId));

    const applied = await applyAcceptedTestReview(db, {
      ownerUserId: fixture.ownerUserId,
      reviewId: started.reviewId,
      proposalFingerprint,
    });
    expect(applied.receipt.publication).toBe("published");

    // Verify unchanged approved note + included pending note were CLEARED, while owner-edited note SURVIVED!
    const afterApply = await readAgentMemoryNotebook(db, {
      agentProfileId: fixture.agentProfileId,
      viewerUserId: fixture.ownerUserId,
    });
    expect(afterApply.notebook.influencePlaybook.map((n) => n.note)).toEqual([
      "OWNER_EDITED_TEXT_MUST_SURVIVE_APPLY",
    ]);
    expect(afterApply.notebook.pendingInfluencePlaybook).toHaveLength(0);
    expect(await listOwnerPendingMemoryBadges(db, fixture.ownerUserId)).toEqual({});
  });

  test("F-011 & unlimited reviews: MCP result schema advertises mediaProduction and Game Master Pass has unlimited Balanced/High-Craft reviews", async () => {
    // F-011: Verify exported MCP schema includes mediaProduction on both Influence & Werewolf results
    const schemaText = JSON.stringify(PUBLIC_PLAYER_PROFILE_TOOL_OUTPUT_SCHEMA);
    expect(schemaText).toContain('"mediaProduction"');
    expect(schemaText).toContain('"visualsReady"');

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
        modelTier: "high_craft",
        hasEarnedReview: false,
        privileged: false,
        hasGameMasterPass: true,
      }).credits,
    ).toBe(0);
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
  });

  test("F-009, F-010, F-014, F-018: masks anonymous rumors, blocks stale writes/clear/lease loss, and enforces max attempts", async () => {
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

    const badKindRes = await app.request(
      `/api/agent-profiles/${owner.agentId}/memory?gameKind=influenze`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${owner.token}` },
      },
    );
    expect(badKindRes.status).toBe(400);

    // Unlisted game skips Pass 2 quote generation completely (F-001)
    const unlistedGameId = randomUUID();
    await db.insert(schema.games).values({
      id: unlistedGameId,
      slug: `unlisted-${unlistedGameId.slice(0, 6)}`,
      gameKind: "influence",
      trackType: "custom",
      status: "completed",
      minPlayers: 2,
      maxPlayers: 2,
      endedAt: completedAt,
      config: JSON.stringify({ visibility: "unlisted" }),
    });
    await db.insert(schema.gamePlayers).values([
      {
        id: randomUUID(),
        gameId: unlistedGameId,
        userId: owner.userId,
        agentProfileId: owner.agentId,
        persona: JSON.stringify({ name: "GuardOwner" }),
        agentConfig: "{}",
      },
      {
        id: randomUUID(),
        gameId: unlistedGameId,
        userId: rival.userId,
        agentProfileId: rival.agentId,
        persona: JSON.stringify({ name: "Rival" }),
        agentConfig: "{}",
      },
    ]);
    const [unlistedJobId] = await db.transaction((tx) =>
      enqueueAgentMemoryCompactionsInTransaction(tx, { gameId: unlistedGameId, gameKind: "influence" }),
    );
    const unlistedClaim = await claimAgentMemoryCompactionJob(db, { targetJobId: unlistedJobId });
    let pass2CalledForUnlisted = false;
    await runClaimedAgentMemoryCompactionJob(db, unlistedClaim!, {
      provider: {
        modelName: "gpt-6.1-terra",
        async compact(input) {
          if (input.schemaName === "agent_memory_pass2_quotes") {
            pass2CalledForUnlisted = true;
          }
          return JSON.stringify({
            outcomeSummary: "Finished unlisted game.",
            gameTakeaway: "Lesson from unlisted game.",
            suggestedLessons: ["Private lesson from unlisted game."],
            opponentImpactScores: [
              { opponentKey: `profile:${rival.agentId}`, impactScore: 10, stance: "hindered", reason: "High impact" },
            ],
          });
        },
      },
    });
    expect(pass2CalledForUnlisted).toBe(false);
    expect(await readPublicAgentImpressions(db, owner.agentId)).toHaveLength(0);
  });
});
