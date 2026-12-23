import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { Phase } from "@influence/engine";
import {
  isOpenAIAuthConfigured,
  resetAwsOidcTokenCacheForTests,
} from "@influence/engine/aws-oidc-auth";
import { Hono } from "hono";
import { schema, type DrizzleDB } from "../db/index.js";
import { executeAsyncJob } from "../services/async-job-runner.js";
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
  createOpenAIAgentMemoryCompactionProvider,
  editAgentMemoryNote,
  enqueueAgentMemoryCompactionsInTransaction,
  listOwnerPendingMemoryBadges,
  readAgentMemoryNotebook,
  runClaimedAgentMemoryCompactionJob,
  startAgentMemoryCompactionWorker,
  updateAgentMemoryPlaybook,
  updateAgentMemorySettings,
  type AgentMemoryCompactionProvider,
} from "../services/agent-memory.js";
import { getOwnerLearningEligibleInputs } from "../services/owner-learning-eligibility.js";
import { quoteOwnerLearningReviewCredits } from "../services/owner-learning-models.js";
import { claimOwnerLearningReview, runClaimedOwnerLearningReview } from "../services/owner-learning-worker.js";
import { readPublicAgentImpressions } from "../services/public-agent-profile.js";
import {
  readPublicAgentProfileSnapshot,
  refreshAgentProfileProjection,
} from "../services/public-profile-projections.js";
import {
  createMemoryPublicProjectionStore,
  PROJECTION_KEYS,
  refreshPublicProjectionsBestEffort,
  refreshPublicProjectionsForTransition,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import {
  fakeOwnerLearningProjection,
  insertPlayedOwnerLearningAgent,
} from "./owner-learning-test-utils.js";
import { acceptTestAgent, applyAcceptedTestReview, setupTestDB } from "./test-utils.js";

const TEST_JWT_SECRET = "agent-memory-test-jwt-secret-at-least-32-chars";

describe("Agent Memory migration policy", () => {
  test("0221, 0222, 0223, and 0224 migrations pass additive release migration checks", () => {
    const migrations = [
      path.resolve(import.meta.dir, "../../drizzle/0221_agent_memory_notebooks.sql"),
      path.resolve(import.meta.dir, "../../drizzle/0222_agent_memory_v2_and_public_quotes.sql"),
      path.resolve(import.meta.dir, "../../drizzle/0223_agent_memory_public_quote_opponents.sql"),
      path.resolve(import.meta.dir, "../../drizzle/0224_agent_memory_v2_writer_fence.sql"),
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
    const capturedPublicImpactPrompts: Array<{ system: string; user: string }> = [];
    const capturedPass2Prompts: Array<{ system: string; user: string }> = [];
    let callCount = 0;
    let publicImpactAttempts = 0;
    const provider: AgentMemoryCompactionProvider = {
      modelName: "gpt-6.1-terra",
      async compact(input) {
        callCount += 1;
        if (input.schemaName === "agent_memory_pass1") {
          capturedPass1Prompts.push(input.userPrompt);
          return JSON.stringify({
            outcomeSummary: "Won 1st place in a 3-player Influence match.",
            gameTakeaway: "Securing early public promises gave leverage in Round 3.",
            suggestedLessons: [
              "Lock down public commitments before Round 3 power shifts.",
            ],
          });
        }
        if (input.schemaName === "agent_memory_public_impact") {
          publicImpactAttempts += 1;
          capturedPublicImpactPrompts.push({ system: input.systemPrompt, user: input.userPrompt });
          if (publicImpactAttempts === 1) {
            // Partial opponent coverage rejected by F-012
            return JSON.stringify({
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
            opponentImpactScores: [
              {
                opponentKey: `profile:${rivalOwner.agentId}`,
                impactScore: 9,
                stance: "hindered",
                reason: "Publicly pivoted at the council vote.",
              },
              {
                opponentKey: `house:${botSeatId}`,
                impactScore: 8,
                stance: "helped",
                reason: "Backed the public floor coalition.",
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
    expect(callCount).toBe(4);

    // F-001: Pass 1 receives player-visible excerpts (not rival secrets);
    // BOTH Public Impact Scoring AND Pass 2 Quote Writing receive ONLY strictly public excerpts!
    expect(capturedPass1Prompts[0]).toContain("PRIVATE_SELF_WHISPER_MARKER_NEVER_PUBLIC");
    expect(capturedPass1Prompts[0]).not.toContain("SECRET_RIVAL_WHISPER_DO_NOT_LEAK");
    expect(capturedPass1Prompts[0]).not.toContain("SECRET_RIVAL_THINKING_DO_NOT_LEAK");

    expect(capturedPublicImpactPrompts).toHaveLength(2);
    expect(capturedPass2Prompts).toHaveLength(1);
    for (const captured of [capturedPublicImpactPrompts[0]!, capturedPass2Prompts[0]!]) {
      const combined = `${captured.system}\n${captured.user}`;
      expect(combined).toContain("PUBLIC_FLOOR_SPEECH_I_WILL_BACK_PASSAGENT");
      expect(combined).not.toContain("PRIVATE_SELF_WHISPER_MARKER_NEVER_PUBLIC");
      expect(combined).not.toContain("PRIVATE_SELF_DIARY_MARKER_NEVER_PUBLIC");
      expect(combined).not.toContain("PRIVATE_PLAYBOOK_MARKER_SECRET_RULE");
      expect(combined).not.toContain("PRIVATE_PERSONALITY_MARKER_DO_NOT_LEAK_PUBLIC");
    }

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
    const quotedRival = await seedUserAndAgent("review-quoted-rival", false);
    const fixtureSeatId = randomUUID();
    const rivalSeatId = randomUUID();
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
    await db.insert(schema.gamePlayers).values([
      {
        id: fixtureSeatId,
        gameId: pendingGameId,
        userId: fixture.ownerUserId,
        agentProfileId: fixture.agentProfileId,
        persona: JSON.stringify({ name: "FixtureAgent" }),
        agentConfig: "{}",
      },
      {
        id: rivalSeatId,
        gameId: pendingGameId,
        userId: quotedRival.userId,
        agentProfileId: quotedRival.agentId,
        persona: JSON.stringify({ name: "QuotedRival" }),
        agentConfig: "{}",
      },
    ]);
    await db.insert(schema.transcripts).values({
      gameId: pendingGameId,
      round: 1,
      phase: "DISCUSSION",
      fromPlayerId: rivalSeatId,
      scope: "public",
      text: "Public table rivalry statement for F-021 quote seeding.",
      timestamp: Date.now(),
    });
    const [pendingJobId] = await db.transaction((tx) =>
      enqueueAgentMemoryCompactionsInTransaction(tx, { gameId: pendingGameId, gameKind: "influence" }),
    );
    const pendingClaim = await claimAgentMemoryCompactionJob(db, { targetJobId: pendingJobId });
    await runClaimedAgentMemoryCompactionJob(db, pendingClaim!, {
      provider: {
        modelName: "gpt-6.1-terra",
        async compact(input) {
          if (input.schemaName === "agent_memory_pass1") {
            return JSON.stringify({
              outcomeSummary: "Completed test game.",
              gameTakeaway: "Pending tactical lesson.",
              suggestedLessons: ["Pending lesson included in review."],
            });
          }
          if (input.schemaName === "agent_memory_public_impact") {
            return JSON.stringify({
              opponentImpactScores: [
                {
                  opponentKey: `profile:${quotedRival.agentId}`,
                  impactScore: 9,
                  stance: "hindered",
                  reason: "Publicly challenged my coalition.",
                },
              ],
            });
          }
          return JSON.stringify({
            quotes: [
              {
                opponentKey: `profile:${quotedRival.agentId}`,
                quote: "Kept the pressure on across the floor.",
              },
            ],
          });
        },
        async moderateQuote() {
          return true;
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

    // Run worker and have the provider return a genuine change proposal so the worker itself
    // transitions the review to `ready` with a real server-authored proposalFingerprint (F-013)!
    const claimedReview = await claimOwnerLearningReview(db, {
      targetReviewId: started.reviewId,
      now,
    });
    expect(claimedReview).not.toBeNull();
    let capturedProviderPayload = "";
    const workerCompleted = await runClaimedOwnerLearningReview(db, claimedReview!, {
      projector,
      now: () => new Date(now.getTime() + 1_000),
      provider: {
        async invoke(request) {
          capturedProviderPayload = JSON.stringify(request.input);
          await request.observer.onDispatchIntent({
            transportOrdinal: 1,
            attemptedTier: "auto",
            dispatchedAtMs: now.getTime() + 200,
          });
          await request.observer.onTerminalOutcome({
            transportOrdinal: 1,
            attemptedTier: "auto",
            httpStatus: 200,
            latencyMs: 120,
            providerRequestId: "req-mem-lifecycle",
            completedAtMs: now.getTime() + 320,
          });
          const turnOutput = {
            provisionalThemes: ["Fold cross-game commitments into durable strategy"],
            selectedMomentHandles: [],
            findings: [],
            finalResult: {
              diagnosis: "Cross-game notes show the agent needs an explicit commitment check before voting.",
              analysisTrack: "evidence_rich",
              strategyHealthClassification: null,
              scorecard: [
                { dimension: "Positioning", rating: "strong", summary: "Held table position." },
                { dimension: "Alliances", rating: "solid", summary: "Built trust cleanly." },
                { dimension: "Endgame", rating: "mixed", summary: "Needs explicit commitment checkpoints." },
              ],
              strengths: [],
              profileConflicts: [],
              recommendations: [
                {
                  title: "Fold cross-game memory into commitment rule",
                  disposition: "change",
                  confidence: "high",
                  rationale: "Durable strategy should encode explicit commitment verification before votes.",
                  keepGuidance: null,
                  evidenceHandles: ["g1:s"],
                  proof: null,
                },
              ],
              proposal: {
                after: "Build trust before committing, and verify ally voting commitments before locking targets.",
              },
              noChange: null,
            },
          };
          return {
            effectiveTier: "auto",
            providerResponseId: "resp_mem_1",
            output: turnOutput,
            outputText: JSON.stringify(turnOutput),
            tokenReceipt: {
              inputTokens: 100,
              cachedInputTokens: 0,
              outputTokens: 80,
              reasoningTokens: 0,
              totalTokens: 180,
            },
            costReceipt: {
              costSource: "estimated",
              estimatedCostMicrousd: 1000,
            },
          };
        },
      },
    });
    expect(workerCompleted).toBe(true);
    expect(capturedProviderPayload).toContain("Approved note that will stay unchanged.");
    expect(capturedProviderPayload).toContain("Pending lesson included in review.");

    // Assert the worker itself persisted `analysisStatus: "ready"` and a real proposalFingerprint!
    const [readyRow] = await db
      .select({
        analysisStatus: schema.agentLearningReviews.analysisStatus,
        resolution: schema.agentLearningReviews.resolution,
        proposalFingerprint: schema.agentLearningReviews.proposalFingerprint,
      })
      .from(schema.agentLearningReviews)
      .where(eq(schema.agentLearningReviews.id, started.reviewId));
    expect(readyRow?.analysisStatus).toBe("ready");
    expect(readyRow?.resolution).toBeNull();
    expect(readyRow?.proposalFingerprint).toBeTruthy();

    // First edit one of the included notes AFTER the review became ready (F-005), minting a new ID
    const afterFirstEdit = await editAgentMemoryNote(db, {
      agentProfileId: fixture.agentProfileId,
      actorUserId: fixture.ownerUserId,
      gameKind: "influence",
      noteId: noteToEdit.id,
      note: "OWNER_EDITED_TEXT_INITIAL",
    });
    const editedNote = afterFirstEdit.notebook.influencePlaybook.find(
      (n) => n.note === "OWNER_EDITED_TEXT_INITIAL",
    )!;
    expect(editedNote).toBeDefined();
    expect(afterFirstEdit.notebook.publicQuotes).toHaveLength(1);

    // F-015 & F-021: Run concurrent settings update, note mutation (while an existing public quote
    // referencing a rival agent is present in agent_memory_public_quote_opponents), AND coaching
    // review application on the exact same profile — must serialize cleanly with zero deadlocks!
    const [settingsOutcome, editOutcome, applied] = await Promise.all([
      updateAgentMemorySettings(db, {
        agentProfileId: fixture.agentProfileId,
        actorUserId: fixture.ownerUserId,
        memoryAutoApply: true,
        publicImpressionsEnabled: false,
      }),
      editAgentMemoryNote(db, {
        agentProfileId: fixture.agentProfileId,
        actorUserId: fixture.ownerUserId,
        gameKind: "influence",
        noteId: editedNote.id,
        note: "OWNER_EDITED_TEXT_MUST_SURVIVE_APPLY",
      }),
      applyAcceptedTestReview(db, {
        ownerUserId: fixture.ownerUserId,
        reviewId: started.reviewId,
        proposalFingerprint: readyRow!.proposalFingerprint!,
      }),
    ]);
    expect(settingsOutcome.memoryAutoApply).toBe(true);
    expect(settingsOutcome.publicImpressionsEnabled).toBe(false);
    expect(editOutcome.agentProfileId).toBe(fixture.agentProfileId);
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
    expect(afterApply.notebook.publicQuotes).toHaveLength(0);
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
    let publicPipelineCalledForUnlisted = false;
    await runClaimedAgentMemoryCompactionJob(db, unlistedClaim!, {
      provider: {
        modelName: "gpt-6.1-terra",
        async compact(input) {
          if (
            input.schemaName === "agent_memory_public_impact"
            || input.schemaName === "agent_memory_pass2_quotes"
          ) {
            publicPipelineCalledForUnlisted = true;
          }
          return JSON.stringify({
            outcomeSummary: "Finished unlisted game.",
            gameTakeaway: "Lesson from unlisted game.",
            suggestedLessons: ["Private lesson from unlisted game."],
          });
        },
      },
    });
    expect(publicPipelineCalledForUnlisted).toBe(false);
    expect(await readPublicAgentImpressions(db, owner.agentId)).toHaveLength(0);
  });

  test("F-001, F-002 & F-014: isolates public quote pipeline from private assessments, hides banned opponents & purges stale caches on failed refresh, and fences legacy v1 writers", async () => {
    const owner = await seedUserAndAgent("iso-owner", true);
    const rival = await seedUserAndAgent("iso-rival", false);
    const completedAt = new Date().toISOString();

    const runScenario = async (privateWhisperText: string, privatePlaybookNote: string) => {
      await updateAgentMemoryPlaybook(db, {
        agentProfileId: owner.agentId,
        actorUserId: owner.userId,
        gameKind: "influence",
        notes: [privatePlaybookNote],
      });
      const gameId = randomUUID();
      const ownerSeatId = randomUUID();
      const rivalSeatId = randomUUID();
      await db.insert(schema.games).values({
        id: gameId,
        slug: `iso-${gameId.slice(0, 8)}`,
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
          persona: JSON.stringify({ name: "IsoOwner" }),
          agentConfig: "{}",
        },
        {
          id: rivalSeatId,
          gameId,
          userId: rival.userId,
          agentProfileId: rival.agentId,
          persona: JSON.stringify({ name: "IsoRival" }),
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
          phase: "DISCUSSION",
          fromPlayerId: rivalSeatId,
          scope: "public",
          text: "IDENTICAL_PUBLIC_FLOOR_STATEMENT.",
          timestamp: Date.now(),
        },
        {
          gameId,
          round: 1,
          phase: "ELIMINATION",
          fromPlayerId: null,
          scope: "system",
          entrySequence: 1,
          audiencePlayerIds: [],
          captureVersion: 1,
          dialogueKind: "system_elimination",
          safeContext: { version: 1 },
          text: "AUTHORIZED_SYSTEM_ELIMINATION_BANNER.",
          timestamp: Date.now() + 1,
        },
        {
          gameId,
          round: 1,
          phase: "DIARY_ROOM",
          fromPlayerId: null,
          scope: "system",
          entrySequence: 2,
          audiencePlayerIds: [],
          captureVersion: 1,
          dialogueKind: "system_announcement",
          safeContext: {
            version: 1,
            diaryHighlight: {
              highlightId: "diary:1:DISCUSSION:rival:1",
              role: "answer",
              playerId: rivalSeatId,
              precedingPhase: Phase.FORMAT_MINGLE,
              exchangeIndex: 1,
            },
          },
          text: `SYSTEM_DIARY_HIGHLIGHT_SECRET_${privateWhisperText}`,
          timestamp: Date.now() + 2,
        },
        {
          gameId,
          round: 1,
          phase: "ALLIANCE",
          fromPlayerId: null,
          scope: "system",
          entrySequence: 3,
          audiencePlayerIds: [],
          captureVersion: 1,
          dialogueKind: "system_announcement",
          safeContext: {
            version: 1,
            allianceIntroduction: {
              sessionId: "hud-1",
              allianceId: "al-1",
              allianceName: "Secret Pact",
              memberIds: [ownerSeatId, rivalSeatId],
              beforeEntrySequence: 4,
            },
          },
          text: `SYSTEM_ALLIANCE_INTRO_SECRET_${privateWhisperText}`,
          timestamp: Date.now() + 3,
        },
        {
          gameId,
          round: 1,
          phase: "SYSTEM",
          fromPlayerId: null,
          scope: "system",
          captureVersion: null,
          dialogueKind: null,
          text: `UNVERSIONED_SYSTEM_ROW_SECRET_${privateWhisperText}`,
          timestamp: Date.now() + 4,
        },
        {
          gameId,
          round: 2,
          phase: "WHISPER",
          fromPlayerId: rivalSeatId,
          scope: "whisper",
          toPlayerIds: JSON.stringify([ownerSeatId]),
          text: privateWhisperText,
          timestamp: Date.now() + 5,
        },
      ]);

      const [jobId] = await db.transaction((tx) =>
        enqueueAgentMemoryCompactionsInTransaction(tx, { gameId, gameKind: "influence" }),
      );
      const claim = await claimAgentMemoryCompactionJob(db, { targetJobId: jobId });
      const captured: Record<string, { system: string; user: string }> = {};
      await runClaimedAgentMemoryCompactionJob(db, claim!, {
        provider: {
          modelName: "gpt-6.1-terra",
          async compact(input) {
            captured[input.schemaName ?? "unknown"] = {
              system: input.systemPrompt,
              user: input.userPrompt,
            };
            if (input.schemaName === "agent_memory_pass1") {
              return JSON.stringify({
                outcomeSummary: "Won",
                gameTakeaway: privateWhisperText.slice(0, 60),
                suggestedLessons: [`Lesson from ${privateWhisperText.slice(0, 20)}`],
              });
            }
            if (input.schemaName === "agent_memory_public_impact") {
              return JSON.stringify({
                opponentImpactScores: [
                  {
                    opponentKey: `profile:${rival.agentId}`,
                    impactScore: 8,
                    stance: "hindered",
                    reason: "Opposed on the public floor.",
                  },
                ],
              });
            }
            return JSON.stringify({
              quotes: [
                {
                  opponentKey: `profile:${rival.agentId}`,
                  quote: "Challenged me openly on the floor.",
                },
              ],
            });
          },
          async moderateQuote() {
            return true;
          },
        },
      });
      return { captured, gameId };
    };

    // F-001: Identical public evidence + opposite private whispers, playbooks, AND system-shaped
    // diaryHighlight / allianceIntroduction / unversioned system rows must feed byte-for-byte
    // identical prompts into BOTH public impact scoring AND public quote writing!
    const runA = await runScenario(
      "SECRET_ALLY_WHISPER_I_AM_PROTECTING_YOU_PRIVATELY",
      "PRIVATE_NOTE_RIVAL_IS_MY_SECRET_ALLY",
    );
    const runB = await runScenario(
      "SECRET_BETRAYAL_WHISPER_I_WILL_ELIMINATE_YOU_NEXT",
      "PRIVATE_NOTE_RIVAL_IS_MY_MORTAL_ENEMY",
    );
    expect(runA.captured.agent_memory_pass1?.user).not.toBe(runB.captured.agent_memory_pass1?.user);
    expect(runA.captured.agent_memory_public_impact).toEqual(runB.captured.agent_memory_public_impact);
    expect(runA.captured.agent_memory_pass2_quotes).toEqual(runB.captured.agent_memory_pass2_quotes);
    for (const stage of [runA.captured.agent_memory_public_impact, runA.captured.agent_memory_pass2_quotes]) {
      expect(stage?.user).toContain("IDENTICAL_PUBLIC_FLOOR_STATEMENT.");
      expect(stage?.user).toContain("AUTHORIZED_SYSTEM_ELIMINATION_BANNER.");
      expect(stage?.user).not.toContain("SYSTEM_DIARY_HIGHLIGHT_SECRET_");
      expect(stage?.user).not.toContain("SYSTEM_ALLIANCE_INTRO_SECRET_");
      expect(stage?.user).not.toContain("UNVERSIONED_SYSTEM_ROW_SECRET_");
    }

    // F-002 (ban + failed refresh): Both scenarios produced a quote for `rival` (2 total).
    const backingStore = createMemoryPublicProjectionStore();
    await refreshAgentProfileProjection(db, backingStore, owner.agentId, new Date());
    const beforeBan = await readPublicAgentProfileSnapshot(db, owner.agentId, "all", {
      store: backingStore,
    });
    expect(beforeBan.data.status).toBe("found");
    if (beforeBan.data.status === "found") {
      expect(beforeBan.data.profile.publicImpressions).toHaveLength(2);
      expect(beforeBan.data.profile.publicImpressions?.[0]?.opponentProfileHref).toBe(`/agents/${rival.agentId}`);
    }

    const failingWriteStore: PublicProjectionStore = {
      backend: backingStore.backend,
      get: (key) => backingStore.get(key),
      put: async () => {
        throw new Error("simulated_projection_store_write_failure");
      },
      delete: (key) => backingStore.delete(key),
    };
    const quotingCacheKey = PROJECTION_KEYS.agentProfileById(owner.agentId);

    // F-002 (failed refresh on agent_visibility_changed): stale quoting snapshot must be purged even when writes fail
    expect(await backingStore.get(quotingCacheKey)).not.toBeNull();
    await refreshPublicProjectionsBestEffort(
      db,
      {
        kind: "agent_visibility_changed",
        agentId: rival.agentId,
        ownerUserId: rival.userId,
      },
      { store: failingWriteStore },
    );
    expect(await backingStore.get(quotingCacheKey)).toBeNull();

    // Re-warm quoting snapshot, then ban rival's owner and verify failed refresh on player_visibility_changed purges it too
    await refreshAgentProfileProjection(db, backingStore, owner.agentId, new Date());
    expect(await backingStore.get(quotingCacheKey)).not.toBeNull();
    await db
      .update(schema.users)
      .set({ bannedAt: new Date().toISOString() })
      .where(eq(schema.users.id, rival.userId));

    await refreshPublicProjectionsBestEffort(
      db,
      {
        kind: "player_visibility_changed",
        userId: rival.userId,
        agentIds: [rival.agentId],
      },
      { store: failingWriteStore },
    );
    // Cached snapshot for the quoting agent was purged despite the write failure!
    expect(await backingStore.get(quotingCacheKey)).toBeNull();
    // Fresh read-through excludes the banned owner's agent completely (no name, link, or artwork)
    const afterBan = await readPublicAgentProfileSnapshot(db, owner.agentId, "all", {
      store: backingStore,
    });
    expect(afterBan.data.status).toBe("found");
    if (afterBan.data.status === "found") {
      expect(afterBan.data.profile.publicImpressions ?? []).toHaveLength(0);
    }

    // F-014: DB trigger fences legacy v1 writers (which omit v2_write_seq) from overwriting v2 rows!
    const snapshotBeforeLegacy = await readAgentMemoryNotebook(db, {
      agentProfileId: owner.agentId,
      viewerUserId: owner.userId,
    });
    expect(snapshotBeforeLegacy.lastCompactedGameId).toBe(runB.gameId);

    const expectLegacyWriterRejected = async (fn: () => Promise<unknown>) => {
      let caught: unknown = null;
      try {
        await fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).not.toBeNull();
      const errObj = caught as { message?: string; cause?: { message?: string } };
      const combined = `${errObj.message ?? ""} ${errObj.cause?.message ?? ""}`;
      expect(combined).toContain("agent_memory_v2_writer_required");
    };

    await expectLegacyWriterRejected(async () => {
      await db.execute(sql`
        UPDATE agent_memory_notebooks
        SET version = version + 1, updated_at = NOW()
        WHERE agent_profile_id = ${owner.agentId}
      `);
    });

    // F-018: Untouched legacy v1 rows (v2_write_seq = 0) remain writable during migration-first rollout
    // before v2 compute takes over so in-flight v1 compaction jobs do not exhaust retries.
    const freshAgent = await seedUserAndAgent("legacy-rollout", true);
    await db
      .update(schema.agentProfiles)
      .set({ memoryEnabled: true })
      .where(eq(schema.agentProfiles.id, freshAgent.agentId));
    await db.execute(sql`
      INSERT INTO agent_memory_notebooks (agent_profile_id, owner_user_id, version, compacted_game_count)
      VALUES (${freshAgent.agentId}, ${freshAgent.userId}, 1, 1)
    `);
    await db.execute(sql`
      UPDATE agent_memory_notebooks
      SET version = version + 1, updated_at = NOW()
      WHERE agent_profile_id = ${freshAgent.agentId}
    `);

    // F-020: Once an owner disables memoryAutoApply via the v2 API during a mixed-version rollout
    // (both on an untouched v2_write_seq=0 notebook AND on an agent with no notebook row yet),
    // legacy v1 compactors are fenced by memoryEnabled=false, version advance, AND trigger 0224
    // so no statusless legacy lesson can slip into gameplay prompts!
    const noNotebookLegacyAgent = await seedUserAndAgent("legacy-no-row", true);
    await db
      .update(schema.agentProfiles)
      .set({ memoryEnabled: true })
      .where(eq(schema.agentProfiles.id, noNotebookLegacyAgent.agentId));

    for (const target of [freshAgent, noNotebookLegacyAgent]) {
      const beforeDisable = await readAgentMemoryNotebook(db, {
        agentProfileId: target.agentId,
        viewerUserId: target.userId,
      });
      const app = createAgentMemoryRoutes(db);
      const patchRes = await app.request(`/api/agent-profiles/${target.agentId}/memory/settings`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${target.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ memoryAutoApply: false }),
      });
      expect(patchRes.status).toBe(200);

      const [profileAfterDisable] = await db
        .select({
          memoryEnabled: schema.agentProfiles.memoryEnabled,
          memoryAutoApply: schema.agentProfiles.memoryAutoApply,
        })
        .from(schema.agentProfiles)
        .where(eq(schema.agentProfiles.id, target.agentId));
      expect(profileAfterDisable).toEqual({ memoryEnabled: false, memoryAutoApply: false });

      const afterDisable = await readAgentMemoryNotebook(db, {
        agentProfileId: target.agentId,
        viewerUserId: target.userId,
      });
      expect(afterDisable.version).toBeGreaterThan(beforeDisable.version);

      // Simulated resumed legacy v1 write omitting v2_write_seq is rejected by trigger 0224
      await expectLegacyWriterRejected(async () => {
        await db.execute(sql`
          UPDATE agent_memory_notebooks
          SET version = version + 1, updated_at = NOW()
          WHERE agent_profile_id = ${target.agentId}
        `);
      });

      // Zero unapproved lessons reach gameplay prompt injection
      const frozenAfter = await buildFrozenCrossGameMemoryBySeat(db, {
        gameKind: "influence",
        seats: [{ id: "seat-check", agentProfileId: target.agentId }],
      });
      expect(frozenAfter.get("seat-check")).toBeUndefined();
    }

    // F-017: Deleting a game referenced by last_compacted_game_id succeeds via ON DELETE SET NULL
    // without tripping the writer fence, preserving the notebook with lastCompactedGameId = null!
    await db.delete(schema.transcripts).where(eq(schema.transcripts.gameId, runB.gameId));
    await db.delete(schema.gameResults).where(eq(schema.gameResults.gameId, runB.gameId));
    await db.delete(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, runB.gameId));
    await db.delete(schema.games).where(eq(schema.games.id, runB.gameId));
    const snapshotAfterGameDelete = await readAgentMemoryNotebook(db, {
      agentProfileId: owner.agentId,
      viewerUserId: owner.userId,
    });
    expect(snapshotAfterGameDelete.lastCompactedGameId).toBeNull();
    expect(snapshotAfterGameDelete.version).toBe(snapshotBeforeLegacy.version);
    expect(snapshotAfterGameDelete.notebook.pendingInfluencePlaybook).toEqual(
      snapshotBeforeLegacy.notebook.pendingInfluencePlaybook,
    );
    expect(snapshotAfterGameDelete.notebook.publicQuotes).toEqual(
      snapshotBeforeLegacy.notebook.publicQuotes,
    );
  });

  test("startAgentMemoryCompactionWorker respects canClaim, backs off on transient failure, drains consecutive jobs immediately, and enforces pre-dispatch/in-flight/lease-loss cancellation", async () => {
    const owner = await seedUserAndAgent("worker-loop", true);
    const rival = await seedUserAndAgent("worker-rival", false);

    async function seedSimpleGame(label: string) {
      const gameId = randomUUID();
      const ownerSeatId = randomUUID();
      const rivalSeatId = randomUUID();
      const completedAt = new Date().toISOString();
      await db.insert(schema.games).values({
        id: gameId,
        slug: `mem-${label}-${gameId.slice(0, 8)}`,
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
          persona: JSON.stringify({ name: "WorkerAgent" }),
          agentConfig: "{}",
        },
        {
          id: rivalSeatId,
          gameId,
          userId: rival.userId,
          agentProfileId: rival.agentId,
          persona: JSON.stringify({ name: "RivalWorker" }),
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
      await db.insert(schema.transcripts).values({
        gameId,
        round: 1,
        phase: Phase.LOBBY,
        scope: "public",
        fromPlayerId: ownerSeatId,
        text: `Let us coordinate the vote cleanly in ${label}.`,
        timestamp: Date.now(),
      });
      await db.transaction(async (tx) => {
        await enqueueAgentMemoryCompactionsInTransaction(tx, {
          gameId,
          gameKind: "influence",
        });
      });
      return { gameId, jobId: agentMemoryCompactionJobId(owner.agentId, gameId) };
    }

    // 1. Pre-dispatch cancellation/drain AFTER preparation reads on final attempt (attempt=3):
    //    entry check passes (so profile/evidence/notebook DB reads run), then admission closes
    //    and signal aborts right before first provider call -> 0 provider calls, re-queued with attempt=2.
    const preAbortGame = await seedSimpleGame("preabort");
    await db
      .update(schema.agentMemoryCompactionJobs)
      .set({ attempt: 2 })
      .where(eq(schema.agentMemoryCompactionJobs.id, preAbortGame.jobId));
    const finalClaim = await claimAgentMemoryCompactionJob(db, { targetJobId: preAbortGame.jobId });
    expect(finalClaim?.attempt).toBe(3);
    let preAbortCalls = 0;
    let canDispatchChecks = 0;
    const preAbortController = new AbortController();
    const preAbortOutcome = await runClaimedAgentMemoryCompactionJob(db, finalClaim!, {
      provider: {
        modelName: "test-preabort",
        async compact() {
          preAbortCalls += 1;
          return "{}";
        },
      },
      signal: preAbortController.signal,
      canDispatch: () => {
        canDispatchChecks += 1;
        // 1st check (at entry) allows preparation reads to run; 2nd check (post-prep, pre-dispatch) closes admission.
        return canDispatchChecks === 1;
      },
    });
    expect(preAbortOutcome.status).toBe("skipped");
    expect(canDispatchChecks).toBe(2);
    expect(preAbortCalls).toBe(0);
    const [afterPreAbort] = await db
      .select({
        status: schema.agentMemoryCompactionJobs.status,
        attempt: schema.agentMemoryCompactionJobs.attempt,
        leaseId: schema.agentMemoryCompactionJobs.leaseId,
      })
      .from(schema.agentMemoryCompactionJobs)
      .where(eq(schema.agentMemoryCompactionJobs.id, preAbortGame.jobId));
    expect(afterPreAbort).toEqual({ status: "queued", attempt: 2, leaseId: null });
    // Also verify signal aborting during preparation (after entry check passes) refunds attempt=3 -> 2.
    const finalClaim2 = await claimAgentMemoryCompactionJob(db, { targetJobId: preAbortGame.jobId });
    expect(finalClaim2?.attempt).toBe(3);
    let prepSignalChecks = 0;
    const midPrepController = new AbortController();
    const midPrepOutcome = await runClaimedAgentMemoryCompactionJob(db, finalClaim2!, {
      provider: {
        modelName: "test-preabort-signal",
        async compact() {
          preAbortCalls += 1;
          return "{}";
        },
      },
      signal: midPrepController.signal,
      canDispatch: () => {
        prepSignalChecks += 1;
        if (prepSignalChecks === 1) {
          // Abort right after entry check passes so preparation finishes with an aborted signal.
          midPrepController.abort();
        }
        return true;
      },
    });
    expect(midPrepOutcome.status).toBe("skipped");
    expect(preAbortCalls).toBe(0);
    const [afterMidPrepAbort] = await db
      .select({
        status: schema.agentMemoryCompactionJobs.status,
        attempt: schema.agentMemoryCompactionJobs.attempt,
        leaseId: schema.agentMemoryCompactionJobs.leaseId,
      })
      .from(schema.agentMemoryCompactionJobs)
      .where(eq(schema.agentMemoryCompactionJobs.id, preAbortGame.jobId));
    expect(afterMidPrepAbort).toEqual({ status: "queued", attempt: 2, leaseId: null });
    // Clear preAbort job before worker tests below.
    await db
      .update(schema.agentMemoryCompactionJobs)
      .set({ status: "skipped", completedAt: new Date().toISOString() })
      .where(eq(schema.agentMemoryCompactionJobs.id, preAbortGame.jobId));

    // 2. Deterministic backoff on transient failure + immediate drain of consecutive ready jobs
    //    (using a long pollIntervalMs=60_000 + explicit trigger() so timing proves both invariants!).
    const gameA = await seedSimpleGame("drain-a");
    // Ensure distinct createdAt ordering so gameA claims before gameB.
    await new Promise((r) => setTimeout(r, 15));
    const gameB = await seedSimpleGame("drain-b");

    let allowClaim = false;
    let pass1Calls = 0;
    const provider: AgentMemoryCompactionProvider = {
      modelName: "test-worker-model",
      async compact(input) {
        if (input.schemaName === "agent_memory_pass1") {
          pass1Calls += 1;
          if (pass1Calls === 1) throw new Error("transient_503");
          return JSON.stringify({
            outcomeSummary: "Won 1st place in a 2-player Influence match.",
            gameTakeaway: "Early vote coordination carried cleanly to the finale.",
            suggestedLessons: [
              pass1Calls === 2
                ? "Lesson from game A."
                : "Lesson from game B.",
            ],
          });
        }
        if (input.schemaName === "agent_memory_public_impact") {
          return JSON.stringify({
            opponentImpactScores: [
              {
                opponentKey: `profile:${rival.agentId}`,
                impactScore: 8,
                stance: "hindered",
                reason: "Challenged every vote until the finale.",
              },
            ],
          });
        }
        return JSON.stringify({
          quotes: [
            {
              opponentKey: `profile:${rival.agentId}`,
              quote: "RivalWorker made every vote tense until the finale.",
            },
          ],
        });
      },
      async moderateQuote() {
        return true;
      },
    };

    const worker = startAgentMemoryCompactionWorker(db, provider, () => allowClaim, {
      pollIntervalMs: 60_000,
      heartbeatIntervalMs: 500,
    });
    try {
      // canClaim=false -> nothing claimed even when triggered explicitly
      worker.trigger();
      await new Promise((r) => setTimeout(r, 40));
      expect(pass1Calls).toBe(0);

      // Tick 1: gameA fails transiently (attempt=1) and MUST yield (NOT tight-loop or claim gameB!)
      allowClaim = true;
      worker.trigger();
      const waitForCondition = async (fn: () => Promise<boolean>, timeoutMs = 3_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await fn()) return;
          await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error("Timed out waiting for worker condition");
      };
      await waitForCondition(async () => {
        const [a] = await db
          .select({ status: schema.agentMemoryCompactionJobs.status, attempt: schema.agentMemoryCompactionJobs.attempt })
          .from(schema.agentMemoryCompactionJobs)
          .where(eq(schema.agentMemoryCompactionJobs.id, gameA.jobId));
        return a?.status === "queued" && a?.attempt === 1;
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(pass1Calls).toBe(1);
      const [bStillQueued] = await db
        .select({ status: schema.agentMemoryCompactionJobs.status, attempt: schema.agentMemoryCompactionJobs.attempt })
        .from(schema.agentMemoryCompactionJobs)
        .where(eq(schema.agentMemoryCompactionJobs.id, gameB.jobId));
      expect(bStillQueued).toEqual({ status: "queued", attempt: 0 });

      // Tick 2: gameA succeeds (attempt=2) AND immediately drains gameB WITHOUT another poll!
      worker.trigger();
      await waitForCondition(async () => {
        const [a] = await db
          .select({ status: schema.agentMemoryCompactionJobs.status })
          .from(schema.agentMemoryCompactionJobs)
          .where(eq(schema.agentMemoryCompactionJobs.id, gameA.jobId));
        const [b] = await db
          .select({ status: schema.agentMemoryCompactionJobs.status })
          .from(schema.agentMemoryCompactionJobs)
          .where(eq(schema.agentMemoryCompactionJobs.id, gameB.jobId));
        return a?.status === "completed" && b?.status === "completed";
      });
      expect(pass1Calls).toBe(3);
      const notebook = await readAgentMemoryNotebook(db, {
        agentProfileId: owner.agentId,
        viewerUserId: owner.userId,
      });
      expect((notebook.notebook.pendingInfluencePlaybook ?? []).map((n) => n.note)).toEqual([
        "Lesson from game B.",
        "Lesson from game A.",
      ]);
    } finally {
      await worker.stop();
    }

    // 3. In-flight stop() cancellation aborts provider signal, re-queues with bounded attempt=1,
    //    and prevents subsequent claims after stop().
    const stopGame = await seedSimpleGame("inflight-stop");
    let stopSignalAborted = false;
    let enteredStopProvider!: () => void;
    const stopProviderEntered = new Promise<void>((resolve) => {
      enteredStopProvider = resolve;
    });
    const stopWorker = startAgentMemoryCompactionWorker(
      db,
      {
        modelName: "test-stop-model",
        async compact(_input, callOptions) {
          enteredStopProvider();
          return new Promise<string>((_resolve, reject) => {
            callOptions?.signal?.addEventListener(
              "abort",
              () => {
                stopSignalAborted = true;
                reject(new Error("aborted_by_stop"));
              },
              { once: true },
            );
          });
        },
      },
      () => true,
      { pollIntervalMs: 60_000, heartbeatIntervalMs: 500 },
    );
    await stopProviderEntered;
    await stopWorker.stop();
    expect(stopSignalAborted).toBe(true);
    const [afterStop] = await db
      .select({
        status: schema.agentMemoryCompactionJobs.status,
        attempt: schema.agentMemoryCompactionJobs.attempt,
        leaseId: schema.agentMemoryCompactionJobs.leaseId,
      })
      .from(schema.agentMemoryCompactionJobs)
      .where(eq(schema.agentMemoryCompactionJobs.id, stopGame.jobId));
    expect(afterStop).toEqual({ status: "queued", attempt: 1, leaseId: null });
    // Triggering after stop() must not re-claim.
    stopWorker.trigger();
    await new Promise((r) => setTimeout(r, 30));
    const [afterPostStopTrigger] = await db
      .select({ status: schema.agentMemoryCompactionJobs.status, attempt: schema.agentMemoryCompactionJobs.attempt })
      .from(schema.agentMemoryCompactionJobs)
      .where(eq(schema.agentMemoryCompactionJobs.id, stopGame.jobId));
    expect(afterPostStopTrigger).toEqual({ status: "queued", attempt: 1 });

    // 4. Lease replacement detection via heartbeat aborts stale worker and preserves replacement lease.
    let leaseLostAborted = false;
    let enteredLeaseProvider!: () => void;
    const leaseProviderEntered = new Promise<void>((resolve) => {
      enteredLeaseProvider = resolve;
    });
    const leaseWorker = startAgentMemoryCompactionWorker(
      db,
      {
        modelName: "test-lease-model",
        async compact(_input, callOptions) {
          enteredLeaseProvider();
          return new Promise<string>((_resolve, reject) => {
            callOptions?.signal?.addEventListener(
              "abort",
              () => {
                leaseLostAborted = true;
                reject(new Error("aborted_by_lease_loss"));
              },
              { once: true },
            );
          });
        },
      },
      () => true,
      { pollIntervalMs: 60_000, heartbeatIntervalMs: 25 },
    );
    let replacementLeaseId = "";
    try {
      await leaseProviderEntered;
      replacementLeaseId = randomUUID();
      await db
        .update(schema.agentMemoryCompactionJobs)
        .set({ leaseId: replacementLeaseId })
        .where(eq(schema.agentMemoryCompactionJobs.id, stopGame.jobId));
      const deadline = Date.now() + 2_000;
      while (!leaseLostAborted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(leaseLostAborted).toBe(true);
    } finally {
      await leaseWorker.stop();
    }
    // Stale worker did NOT overwrite the replacement owner's leaseId or status!
    const [afterLeaseLoss] = await db
      .select({
        status: schema.agentMemoryCompactionJobs.status,
        leaseId: schema.agentMemoryCompactionJobs.leaseId,
      })
      .from(schema.agentMemoryCompactionJobs)
      .where(eq(schema.agentMemoryCompactionJobs.id, stopGame.jobId));
    expect(afterLeaseLoss).toEqual({ status: "processing", leaseId: replacementLeaseId });

    // 5. canClaim() turning false mid-flight triggers heartbeat abort and re-queues cleanly.
    const drainGame = await seedSimpleGame("drain-abort");
    let drainAllowClaim = true;
    let drainAborted = false;
    let enteredDrainProvider!: () => void;
    const drainProviderEntered = new Promise<void>((resolve) => {
      enteredDrainProvider = resolve;
    });
    const drainWorker = startAgentMemoryCompactionWorker(
      db,
      {
        modelName: "test-drain-model",
        async compact(_input, callOptions) {
          enteredDrainProvider();
          return new Promise<string>((_resolve, reject) => {
            callOptions?.signal?.addEventListener(
              "abort",
              () => {
                drainAborted = true;
                reject(new Error("aborted_by_drain"));
              },
              { once: true },
            );
          });
        },
      },
      () => drainAllowClaim,
      { pollIntervalMs: 60_000, heartbeatIntervalMs: 25 },
    );
    try {
      await drainProviderEntered;
      drainAllowClaim = false;
      const deadline = Date.now() + 2_000;
      while (!drainAborted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(drainAborted).toBe(true);
    } finally {
      await drainWorker.stop();
    }
    const [afterDrain] = await db
      .select({
        status: schema.agentMemoryCompactionJobs.status,
        attempt: schema.agentMemoryCompactionJobs.attempt,
        leaseId: schema.agentMemoryCompactionJobs.leaseId,
      })
      .from(schema.agentMemoryCompactionJobs)
      .where(eq(schema.agentMemoryCompactionJobs.id, drainGame.jobId));
    expect(afterDrain).toEqual({ status: "queued", attempt: 1, leaseId: null });

    // 6. Admission closing during the first provider request prevents any subsequent provider call
    //    (e.g. public-impact / Pass 2 / moderation) BEFORE the next heartbeat fires, while preserving
    //    bounded attempt accounting (attempt=2).
    let betweenAllowClaim = true;
    const betweenSchemas: string[] = [];
    const betweenWorker = startAgentMemoryCompactionWorker(
      db,
      {
        modelName: "test-between-calls-model",
        async compact(input) {
          betweenSchemas.push(input.schemaName ?? "unknown");
          // Close admission during Pass 1 before returning valid JSON (heartbeat is 60s away).
          betweenAllowClaim = false;
          return JSON.stringify({
            outcomeSummary: "Won 1st place.",
            gameTakeaway: "Held early leverage.",
            suggestedLessons: ["Should not trigger public-impact after drain closes."],
          });
        },
      },
      () => betweenAllowClaim,
      { pollIntervalMs: 60_000, heartbeatIntervalMs: 60_000 },
    );
    try {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const [row] = await db
          .select({ status: schema.agentMemoryCompactionJobs.status, attempt: schema.agentMemoryCompactionJobs.attempt })
          .from(schema.agentMemoryCompactionJobs)
          .where(eq(schema.agentMemoryCompactionJobs.id, drainGame.jobId));
        if (row?.status === "queued" && row?.attempt === 2) break;
        await new Promise((r) => setTimeout(r, 15));
      }
    } finally {
      await betweenWorker.stop();
    }
    expect(betweenSchemas).toEqual(["agent_memory_pass1"]);
    const [afterBetweenDrain] = await db
      .select({
        status: schema.agentMemoryCompactionJobs.status,
        attempt: schema.agentMemoryCompactionJobs.attempt,
        leaseId: schema.agentMemoryCompactionJobs.leaseId,
      })
      .from(schema.agentMemoryCompactionJobs)
      .where(eq(schema.agentMemoryCompactionJobs.id, drainGame.jobId));
    expect(afterBetweenDrain).toEqual({ status: "queued", attempt: 2, leaseId: null });

    // 7. Transport-level OpenAI SDK retry suppression: when admission closes on a retryable
    //    HTTP 503 response before the next heartbeat, the OpenAI provider dispatches ZERO hidden
    //    SDK retries (fetchCalls === 1) and hands retry control back to the durable job queue.
    const sdkRetryGame = await seedSimpleGame("sdk-no-retry");
    // Mark drainGame skipped so sdkRetryGame is the sole queued job.
    await db
      .update(schema.agentMemoryCompactionJobs)
      .set({ status: "skipped", completedAt: new Date().toISOString() })
      .where(eq(schema.agentMemoryCompactionJobs.id, drainGame.jobId));
    let sdkAllowClaim = true;
    let sdkFetchCalls = 0;
    const sdkProvider = createOpenAIAgentMemoryCompactionProvider({
      apiKey: "test-openai-key",
      fetch: (async () => {
        sdkFetchCalls += 1;
        sdkAllowClaim = false;
        return new Response(JSON.stringify({ error: { message: "overloaded" } }), {
          status: 503,
          headers: { "content-type": "application/json", "retry-after-ms": "1" },
        });
      }) as unknown as typeof fetch,
    });
    const sdkWorker = startAgentMemoryCompactionWorker(
      db,
      sdkProvider,
      () => sdkAllowClaim,
      { pollIntervalMs: 60_000, heartbeatIntervalMs: 60_000 },
    );
    try {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const [row] = await db
          .select({ status: schema.agentMemoryCompactionJobs.status, attempt: schema.agentMemoryCompactionJobs.attempt })
          .from(schema.agentMemoryCompactionJobs)
          .where(eq(schema.agentMemoryCompactionJobs.id, sdkRetryGame.jobId));
        if (row?.status === "queued" && row?.attempt === 1) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      await sdkWorker.stop();
    }
    expect(sdkFetchCalls).toBe(1);
    const [afterSdk503] = await db
      .select({
        status: schema.agentMemoryCompactionJobs.status,
        attempt: schema.agentMemoryCompactionJobs.attempt,
        leaseId: schema.agentMemoryCompactionJobs.leaseId,
      })
      .from(schema.agentMemoryCompactionJobs)
      .where(eq(schema.agentMemoryCompactionJobs.id, sdkRetryGame.jobId));
    expect(afterSdk503).toEqual({ status: "queued", attempt: 1, leaseId: null });
  });

  test("OpenAI OIDC auth resolution, precedence, 401 refresh, pre-dispatch auth abort refund, and executeAsyncJob dispatch", async () => {
    resetAwsOidcTokenCacheForTests();
    const envKeys = [
      "OPENAI_API_KEY",
      "OPENAI_IDENTITY_PROVIDER_ID",
      "OPENAI_SERVICE_ACCOUNT_ID",
      "OPENAI_OAUTH_TOKEN_URL",
      "OPENAI_BASE_URL",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
    ] as const;
    const savedEnv = new Map<string, string | undefined>(envKeys.map((k) => [k, process.env[k]]));
    const clearAuthEnv = () => {
      for (const k of envKeys) delete process.env[k];
      resetAwsOidcTokenCacheForTests();
    };

    const fakeAwsCreds = async () => ({
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      sessionToken: "session-token-fixture",
    });

    const owner = await seedUserAndAgent("oidc-owner", true);
    const rival = await seedUserAndAgent("oidc-rival", false);
    const gameId = randomUUID();
    const ownerSeatId = randomUUID();
    const rivalSeatId = randomUUID();
    const completedAt = new Date().toISOString();
    await db.insert(schema.games).values({
      id: gameId,
      slug: `mem-oidc-${gameId.slice(0, 8)}`,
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
        persona: JSON.stringify({ name: "OidcAgent" }),
        agentConfig: "{}",
      },
      {
        id: rivalSeatId,
        gameId,
        userId: rival.userId,
        agentProfileId: rival.agentId,
        persona: JSON.stringify({ name: "OidcRival" }),
        agentConfig: "{}",
      },
    ]);
    await db.insert(schema.gameResults).values({
      id: randomUUID(),
      gameId,
      winnerId: ownerSeatId,
      roundsPlayed: 2,
      tokenUsage: "{}",
      finishedAt: completedAt,
    });
    await db.insert(schema.transcripts).values({
      gameId,
      round: 1,
      phase: Phase.LOBBY,
      scope: "public",
      fromPlayerId: ownerSeatId,
      text: "OIDC compaction test speech.",
      timestamp: Date.now(),
    });
    const jobId = agentMemoryCompactionJobId(owner.agentId, gameId);
    await db.transaction(async (tx) => {
      await enqueueAgentMemoryCompactionsInTransaction(tx, { gameId, gameKind: "influence" });
    });

    try {
      // 1. Missing credentials -> provider throws & executeAsyncJob returns disabled_or_unconfigured without claiming.
      clearAuthEnv();
      expect(isOpenAIAuthConfigured()).toBe(false);
      expect(() => createOpenAIAgentMemoryCompactionProvider()).toThrow("OpenAI credentials are not configured");
      const disabledResult = await executeAsyncJob(db, {
        schema: "house.async-job.v1",
        kind: "agent_memory_compaction",
        targetId: jobId,
      });
      expect(disabledResult.status).toBe("disabled_or_unconfigured");
      const [afterDisabled] = await db
        .select({
          status: schema.agentMemoryCompactionJobs.status,
          attempt: schema.agentMemoryCompactionJobs.attempt,
          leaseId: schema.agentMemoryCompactionJobs.leaseId,
        })
        .from(schema.agentMemoryCompactionJobs)
        .where(eq(schema.agentMemoryCompactionJobs.id, jobId));
      expect(afterDisabled).toEqual({ status: "queued", attempt: 0, leaseId: null });

      // 2. Invalid OPENAI_OAUTH_TOKEN_URL with both OIDC IDs set -> executeAsyncJob fails BEFORE claiming! (F-002)
      process.env.OPENAI_IDENTITY_PROVIDER_ID = "idp_test";
      process.env.OPENAI_SERVICE_ACCOUNT_ID = "sa_test";
      process.env.OPENAI_OAUTH_TOKEN_URL = "http://not-https.invalid/token";
      expect(isOpenAIAuthConfigured()).toBe(true);
      await expect(
        executeAsyncJob(db, {
          schema: "house.async-job.v1",
          kind: "agent_memory_compaction",
          targetId: jobId,
        }),
      ).rejects.toThrow();
      const [afterBadConfig] = await db
        .select({
          status: schema.agentMemoryCompactionJobs.status,
          attempt: schema.agentMemoryCompactionJobs.attempt,
          leaseId: schema.agentMemoryCompactionJobs.leaseId,
        })
        .from(schema.agentMemoryCompactionJobs)
        .where(eq(schema.agentMemoryCompactionJobs.id, jobId));
      expect(afterBadConfig).toEqual({ status: "queued", attempt: 0, leaseId: null });

      // 3. Ambient OPENAI_API_KEY fallback (no OIDC) + explicit apiKey precedence over OIDC + env key.
      clearAuthEnv();
      process.env.OPENAI_API_KEY = "sk-env-fallback";
      const seenAuthHeaders: string[] = [];
      const envProvider = createOpenAIAgentMemoryCompactionProvider({
        fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
          const auth = new Headers(init?.headers).get("authorization") ?? "";
          seenAuthHeaders.push(auth);
          return Response.json({
            id: "chatcmpl-env",
            object: "chat.completion",
            created: 1,
            model: "gpt-6.1-terra",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "{}" } }],
          });
        }) as unknown as typeof fetch,
      });
      await envProvider.compact({ systemPrompt: "s", userPrompt: "u", jsonSchema: {} });
      expect(seenAuthHeaders).toEqual(["Bearer sk-env-fallback"]);

      process.env.OPENAI_IDENTITY_PROVIDER_ID = "idp_test";
      process.env.OPENAI_SERVICE_ACCOUNT_ID = "sa_test";
      seenAuthHeaders.length = 0;
      const explicitProvider = createOpenAIAgentMemoryCompactionProvider({
        apiKey: "sk-explicit-wins",
        fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
          seenAuthHeaders.push(new Headers(init?.headers).get("authorization") ?? "");
          return Response.json({
            id: "chatcmpl-exp",
            object: "chat.completion",
            created: 1,
            model: "gpt-6.1-terra",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "{}" } }],
          });
        }) as unknown as typeof fetch,
      });
      await explicitProvider.compact({ systemPrompt: "s", userPrompt: "u", jsonSchema: {} });
      expect(seenAuthHeaders).toEqual(["Bearer sk-explicit-wins"]);

      // 4. OIDC precedence over OPENAI_API_KEY, canonical destination enforcement, single 401 refresh,
      //    and both chat.completions + moderations endpoints.
      clearAuthEnv();
      process.env.OPENAI_IDENTITY_PROVIDER_ID = "idp_test";
      process.env.OPENAI_SERVICE_ACCOUNT_ID = "sa_test";
      process.env.OPENAI_API_KEY = "sk-env-must-not-be-used";
      process.env.OPENAI_BASE_URL = "https://evil.example.invalid/v1";
      let mintCount = 0;
      const oidcTokenFetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("sts.us-east-1.amazonaws.com") || url.includes("amazonaws.com")) {
          return new Response(
            `<GetWebIdentityTokenResponse><GetWebIdentityTokenResult><WebIdentityToken>eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig${mintCount + 1}</WebIdentityToken><Expiration>${new Date(Date.now() + 300_000).toISOString()}</Expiration></GetWebIdentityTokenResult></GetWebIdentityTokenResponse>`,
            { status: 200, headers: { "content-type": "text/xml" } },
          );
        }
        mintCount += 1;
        return Response.json({ access_token: `oidc-bearer-${mintCount}`, expires_in: 300 });
      }) as unknown as typeof fetch;

      const openaiRequests: Array<{ url: string; auth: string }> = [];
      let chatCalls = 0;
      const oidcProvider = createOpenAIAgentMemoryCompactionProvider({
        oidcRuntime: {
          env: { ...process.env },
          fetchFn: oidcTokenFetch,
          resolveCredentials: fakeAwsCreds,
        },
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const auth = new Headers(init?.headers).get("authorization") ?? "";
          openaiRequests.push({ url, auth });
          if (url.endsWith("/moderations")) {
            return Response.json({ id: "mod-1", model: "omni-moderation-latest", results: [{ flagged: false }] });
          }
          chatCalls += 1;
          if (chatCalls === 1) {
            return Response.json({ error: { message: "expired" } }, { status: 401 });
          }
          return Response.json({
            id: "chatcmpl-oidc",
            object: "chat.completion",
            created: 1,
            model: "gpt-6.1-terra",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "{\"ok\":true}" } }],
          });
        }) as unknown as typeof fetch,
      });

      const oidcRaw = await oidcProvider.compact({ systemPrompt: "s", userPrompt: "u", jsonSchema: {} });
      expect(oidcRaw).toBe("{\"ok\":true}");
      expect(await oidcProvider.moderateQuote!("Clean quote")).toBe(true);
      expect(mintCount).toBe(2);
      expect(openaiRequests).toEqual([
        { url: "https://api.openai.com/v1/chat/completions", auth: "Bearer oidc-bearer-1" },
        { url: "https://api.openai.com/v1/chat/completions", auth: "Bearer oidc-bearer-2" },
        { url: "https://api.openai.com/v1/moderations", auth: "Bearer oidc-bearer-2" },
      ]);

      // 5. F-001: Abort during initial OIDC token minting on final attempt (attempt=3) refunds attempt (3 -> 2)
      //    with zero OpenAI requests, while abort during 401 refresh AFTER first request sent retains attempt=3!
      resetAwsOidcTokenCacheForTests();
      delete process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_BASE_URL;
      await db
        .update(schema.agentMemoryCompactionJobs)
        .set({ attempt: 2 })
        .where(eq(schema.agentMemoryCompactionJobs.id, jobId));
      const claimBeforeMint = await claimAgentMemoryCompactionJob(db, { targetJobId: jobId });
      expect(claimBeforeMint?.attempt).toBe(3);

      let openaiDispatchesDuringPreAbort = 0;
      const preMintController = new AbortController();
      const preMintProvider = createOpenAIAgentMemoryCompactionProvider({
        oidcRuntime: {
          env: { ...process.env },
          resolveCredentials: fakeAwsCreds,
          fetchFn: (async (_input: string | URL | Request, init?: RequestInit) => {
            // Abort while initial OIDC token exchange is in flight (before any OpenAI request is sent).
            preMintController.abort();
            return new Promise<Response>((_resolve, reject) => {
              if (init?.signal?.aborted) {
                reject(new DOMException("Aborted", "AbortError"));
                return;
              }
              init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
                once: true,
              });
            });
          }) as unknown as typeof fetch,
        },
        fetch: (async () => {
          openaiDispatchesDuringPreAbort += 1;
          return Response.json({});
        }) as unknown as typeof fetch,
      });

      const preMintOutcome = await runClaimedAgentMemoryCompactionJob(db, claimBeforeMint!, {
        provider: preMintProvider,
        signal: preMintController.signal,
      });
      expect(preMintOutcome.status).toBe("skipped");
      expect(openaiDispatchesDuringPreAbort).toBe(0);
      const [afterPreMintAbort] = await db
        .select({
          status: schema.agentMemoryCompactionJobs.status,
          attempt: schema.agentMemoryCompactionJobs.attempt,
          leaseId: schema.agentMemoryCompactionJobs.leaseId,
        })
        .from(schema.agentMemoryCompactionJobs)
        .where(eq(schema.agentMemoryCompactionJobs.id, jobId));
      expect(afterPreMintAbort).toEqual({ status: "queued", attempt: 2, leaseId: null });

      // Now claim final attempt=3 again; first OpenAI request IS dispatched and returns 401;
      // abort fires during the 401 refresh -> attempt=3 IS consumed -> status="failed"!
      resetAwsOidcTokenCacheForTests();
      const claimAfter401 = await claimAgentMemoryCompactionJob(db, { targetJobId: jobId });
      expect(claimAfter401?.attempt).toBe(3);
      const refreshAbortController = new AbortController();
      let refreshMintCalls = 0;
      let post401OpenAICalls = 0;
      const post401Provider = createOpenAIAgentMemoryCompactionProvider({
        oidcRuntime: {
          env: { ...process.env },
          resolveCredentials: fakeAwsCreds,
          fetchFn: (async (input: string | URL | Request) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (url.includes("amazonaws.com")) {
              return new Response(
                `<GetWebIdentityTokenResponse><GetWebIdentityTokenResult><WebIdentityToken>eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sigr</WebIdentityToken><Expiration>${new Date(Date.now() + 300_000).toISOString()}</Expiration></GetWebIdentityTokenResult></GetWebIdentityTokenResponse>`,
                { status: 200, headers: { "content-type": "text/xml" } },
              );
            }
            refreshMintCalls += 1;
            if (refreshMintCalls === 1) {
              return Response.json({ access_token: "oidc-first", expires_in: 300 });
            }
            // Second mint is during 401 refresh AFTER first OpenAI request was already dispatched.
            refreshAbortController.abort();
            throw new DOMException("Aborted during 401 refresh", "AbortError");
          }) as unknown as typeof fetch,
        },
        fetch: (async () => {
          post401OpenAICalls += 1;
          return Response.json({ error: { message: "expired" } }, { status: 401 });
        }) as unknown as typeof fetch,
      });
      const post401Outcome = await runClaimedAgentMemoryCompactionJob(db, claimAfter401!, {
        provider: post401Provider,
        signal: refreshAbortController.signal,
      });
      expect(post401Outcome.status).toBe("failed");
      expect(post401OpenAICalls).toBe(1);
      const [afterPost401Abort] = await db
        .select({
          status: schema.agentMemoryCompactionJobs.status,
          attempt: schema.agentMemoryCompactionJobs.attempt,
          leaseId: schema.agentMemoryCompactionJobs.leaseId,
        })
        .from(schema.agentMemoryCompactionJobs)
        .where(eq(schema.agentMemoryCompactionJobs.id, jobId));
      expect(afterPost401Abort).toEqual({ status: "failed", attempt: 3, leaseId: null });

      // 6. executeAsyncJob with OIDC-only env (no OPENAI_API_KEY) passes the gate, constructs provider,
      //    claims the queued job, and dispatches to the OIDC provider!
      resetAwsOidcTokenCacheForTests();
      delete process.env.OPENAI_API_KEY;
      await db
        .update(schema.agentMemoryCompactionJobs)
        .set({ status: "queued", attempt: 0, leaseId: null, leaseUntil: null, completedAt: null })
        .where(eq(schema.agentMemoryCompactionJobs.id, jobId));
      const originalGlobalFetch = globalThis.fetch;
      let asyncOidcAttempted = false;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("amazonaws.com") || url.includes("auth.openai.com")) {
          asyncOidcAttempted = true;
          return new Response("oidc_stub_unavailable", { status: 503 });
        }
        return originalGlobalFetch(input);
      }) as typeof fetch;
      try {
        // Provide static AWS env creds so OIDC exchange reaches fetch without touching host metadata.
        process.env.AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
        process.env.AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
        const execResult = await executeAsyncJob(db, {
          schema: "house.async-job.v1",
          kind: "agent_memory_compaction",
          targetId: jobId,
        });
        expect(execResult.status).toBe("retry_queued");
        expect(asyncOidcAttempted).toBe(true);
      } finally {
        globalThis.fetch = originalGlobalFetch;
      }
    } finally {
      for (const k of envKeys) {
        const v = savedEnv.get(k);
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetAwsOidcTokenCacheForTests();
    }
  });
});
