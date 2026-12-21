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
  enqueueAgentMemoryCompactionsInTransaction,
  readAgentMemoryNotebook,
  runClaimedAgentMemoryCompactionJob,
  setAgentMemoryEnabled,
  updateAgentMemoryPlaybook,
  type AgentMemoryCompactionProvider,
} from "../services/agent-memory.js";
import { setupTestDB } from "./test-utils.js";

const TEST_JWT_SECRET = "agent-memory-test-jwt-secret-at-least-32-chars";

describe("Phase 2 migration policy", () => {
  test("0221_agent_memory_notebooks.sql passes additive release migration checks", () => {
    const migration = path.resolve(
      import.meta.dir,
      "../../drizzle/0221_agent_memory_notebooks.sql",
    );
    expect(inspectReleaseMigrationFiles([migration])).toEqual([]);
  });
});

describe("Phase 2 Cross-Game Agent Memory Notebook", () => {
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

  test("gates enabling memory behind Game Master Pass, enforces privacy on Influence & Werewolf compaction, freezes matched prompt memory, and pauses cleanly on cancel", async () => {
    const passOwner = await seedUserAndAgent("pass", true);
    const rivalOwner = await seedUserAndAgent("rival", false);
    const bystanderOwner = await seedUserAndAgent("bystander", false);
    const app = createAgentMemoryRoutes(db);

    // 1. Free user cannot enable Cross-Game Memory
    const freeEnableRes = await app.request(
      `/api/agent-profiles/${rivalOwner.agentId}/memory/settings`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${rivalOwner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ memoryEnabled: true }),
      },
    );
    expect(freeEnableRes.status).toBe(403);
    expect(await freeEnableRes.json()).toMatchObject({ code: "game_master_required" });

    // 2. Stranger cannot read another user's notebook
    const strangerRes = await app.request(
      `/api/agent-profiles/${passOwner.agentId}/memory`,
      {
        headers: { Authorization: `Bearer ${rivalOwner.token}` },
      },
    );
    expect(strangerRes.status).toBe(403);

    // 3. Game Master Pass owner enables memory
    const enableRes = await app.request(
      `/api/agent-profiles/${passOwner.agentId}/memory/settings`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${passOwner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ memoryEnabled: true }),
      },
    );
    expect(enableRes.status).toBe(200);
    expect(await enableRes.json()).toEqual({ memoryEnabled: true, entitled: true });

    // 4. Completed Influence game with public speech, agent's own whisper, and SECRET rival thinking/whisper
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
      config: JSON.stringify({}),
    });
    await db.insert(schema.gamePlayers).values([
      {
        id: passSeatId,
        gameId: infGameId,
        userId: passOwner.userId,
        agentProfileId: passOwner.agentId,
        persona: JSON.stringify({ name: "PassAgent" }),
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
        persona: JSON.stringify({ name: "Atlas" }),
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

    // Enqueue compaction jobs inside transaction (idempotent; only PassAgent is enabled & entitled)
    const enqueued = await db.transaction((tx) =>
      enqueueAgentMemoryCompactionsInTransaction(tx, {
        gameId: infGameId,
        gameKind: "influence",
      }),
    );
    expect(enqueued).toEqual([agentMemoryCompactionJobId(passOwner.agentId, infGameId)]);

    const claim = await claimAgentMemoryCompactionJob(db, { targetJobId: enqueued[0] });
    expect(claim).not.toBeNull();

    // Mock provider returns malformed JSON on parse attempt 1, then valid strict JSON on attempt 2
    const seenPrompts: string[] = [];
    let callCount = 0;
    const provider: AgentMemoryCompactionProvider = {
      modelName: "gpt-6-luna",
      async compact(input) {
        seenPrompts.push(input.userPrompt);
        callCount += 1;
        if (callCount === 1) {
          return JSON.stringify({
            outcomeSummary: "Won",
            gameTakeaway: "Bad hallucinated opponent",
            updatedPlaybook: ["Test"],
            opponentUpdates: [
              {
                opponentProfileId: "not-a-real-opponent",
                trustStance: "rival",
                impression: "Should be rejected.",
              },
            ],
          });
        }
        return JSON.stringify({
          outcomeSummary: "Won 1st place in a 3-player Influence match.",
          gameTakeaway: "Securing early public promises gave leverage in Round 3.",
          updatedPlaybook: [
            "Lock down public commitments before Round 3 power shifts.",
          ],
          opponentUpdates: [
            {
              opponentProfileId: rivalOwner.agentId,
              trustStance: "cautious",
              impression: "Made big public pledges early; verify before trusting with a shield.",
            },
          ],
        });
      },
    };

    const outcome = await runClaimedAgentMemoryCompactionJob(db, claim!, { provider });
    expect(outcome.status).toBe("completed");
    expect(callCount).toBe(2);

    // Privacy check: none of the rival's private whisper/thinking/diary leaked into the compaction prompt!
    expect(seenPrompts[0]).toContain("I swear I will back PassAgent");
    expect(seenPrompts[0]).toContain("Let us hold the Round 3 shield together.");
    expect(seenPrompts[0]).not.toContain("SECRET_WHISPER_DO_NOT_LEAK_TO_PASS_AGENT");
    expect(seenPrompts[0]).not.toContain("SECRET_RIVAL_THINKING_DO_NOT_LEAK");
    expect(seenPrompts[0]).not.toContain("SECRET_RIVAL_DIARY_DO_NOT_LEAK");

    // 5. Verify notebook is stored via private payloadColumn (object reference, not inline JSON body)
    const [rawNotebookRow] = await db
      .select()
      .from(schema.agentMemoryNotebooks)
      .where(eq(schema.agentMemoryNotebooks.agentProfileId, passOwner.agentId));
    expect(rawNotebookRow?.notebook?.storage).toBe("private-payload-v1");
    expect(rawNotebookRow?.compactedGameCount).toBe(1);

    // 6. Verify frozen prompt injection:
    //    - Influence game WITH RivalAgent seated -> includes Influence playbook + RivalAgent dossier
    const infWithRival = await buildFrozenCrossGameMemoryBySeat(db, {
      gameKind: "influence",
      seats: [
        { id: "seat-a", agentProfileId: passOwner.agentId },
        { id: "seat-b", agentProfileId: rivalOwner.agentId },
      ],
    });
    expect(infWithRival.get("seat-a")).toContain("Lock down public commitments");
    expect(infWithRival.get("seat-a")).toContain("cautious, 1 prior game");
    expect(infWithRival.has("seat-b")).toBe(false);

    //    - Influence game WITHOUT RivalAgent seated -> omits RivalAgent dossier
    const infWithoutRival = await buildFrozenCrossGameMemoryBySeat(db, {
      gameKind: "influence",
      seats: [
        { id: "seat-a", agentProfileId: passOwner.agentId },
        { id: "seat-c", agentProfileId: bystanderOwner.agentId },
      ],
    });
    expect(infWithoutRival.get("seat-a")).toContain("Lock down public commitments");
    expect(infWithoutRival.get("seat-a")).not.toContain("Prior Impressions of Opponents");

    //    - Werewolf game -> NEVER injects Influence playbook or Influence opponent impressions
    const wwBeforeCompaction = await buildFrozenCrossGameMemoryBySeat(db, {
      gameKind: "werewolf",
      seats: [
        { id: "ww-a", agentProfileId: passOwner.agentId },
        { id: "ww-b", agentProfileId: rivalOwner.agentId },
      ],
    });
    expect(wwBeforeCompaction.size).toBe(0);

    // 7. Werewolf compaction enforces wolf-pack privacy for village agents and keeps mode isolated
    const wwGameId = randomUUID();
    await db.insert(schema.games).values({
      id: wwGameId,
      slug: `mem-ww-${wwGameId.slice(0, 8)}`,
      gameKind: "werewolf",
      trackType: "custom",
      status: "completed",
      minPlayers: 6,
      maxPlayers: 6,
      endedAt: completedAt,
      config: JSON.stringify({}),
    });
    await db.insert(schema.werewolfEvents).values([
      {
        gameId: wwGameId,
        sequence: 1,
        event: {
          gameId: wwGameId,
          sequence: 1,
          type: "werewolf.started",
          payload: {
            config: { rulesVersion: 14, preset: "one_wolf", maxDays: 6 },
            seed: "seed-1",
            players: [
              {
                id: "p1",
                agentProfileId: passOwner.agentId,
                name: "PassAgent",
                personality: "Sharp",
                backstory: "",
                strategy: "Track votes",
                avatarUrl: null,
              },
              {
                id: "p2",
                agentProfileId: rivalOwner.agentId,
                name: "RivalAgent",
                personality: "Sly",
                backstory: "",
                strategy: "Bluff",
                avatarUrl: null,
              },
            ],
            roles: { p1: "villager", p2: "werewolf" },
          },
        },
      },
      {
        gameId: wwGameId,
        sequence: 2,
        event: {
          gameId: wwGameId,
          sequence: 2,
          type: "werewolf.action_accepted",
          payload: {
            actorId: "p2",
            legalTargetIds: ["p1"],
            action: "pack_talk",
            decision: {
              kind: "speech",
              text: "SECRET_WOLF_PACK_CHAT_DO_NOT_LEAK",
              cue: null,
            },
            fallback: null,
          },
        },
      },
      {
        gameId: wwGameId,
        sequence: 3,
        event: {
          gameId: wwGameId,
          sequence: 3,
          type: "werewolf.action_accepted",
          payload: {
            actorId: "p2",
            legalTargetIds: ["p1"],
            action: "discuss",
            decision: {
              kind: "speech",
              text: "I am completely innocent villager trust me.",
              cue: null,
            },
            fallback: null,
          },
        },
      },
      {
        gameId: wwGameId,
        sequence: 4,
        event: {
          gameId: wwGameId,
          sequence: 4,
          type: "werewolf.completed",
          payload: {
            faction: "village",
            winnerIds: ["p1"],
            reason: "wolves_eliminated",
          },
        },
      },
    ]);

    const wwEnqueued = await db.transaction((tx) =>
      enqueueAgentMemoryCompactionsInTransaction(tx, {
        gameId: wwGameId,
        gameKind: "werewolf",
      }),
    );
    expect(wwEnqueued).toHaveLength(1);
    const wwClaim = await claimAgentMemoryCompactionJob(db, { targetJobId: wwEnqueued[0] });
    let wwSeenPrompt = "";
    const wwOutcome = await runClaimedAgentMemoryCompactionJob(db, wwClaim!, {
      provider: {
        modelName: "gpt-6-luna",
        async compact(input) {
          wwSeenPrompt = input.userPrompt;
          return JSON.stringify({
            outcomeSummary: "Village victory as Villager.",
            gameTakeaway: "Over-eager Day 1 innocence claims signal wolf pressure.",
            updatedPlaybook: ["Pressure players who volunteer unprompted Day 1 innocence claims."],
            opponentUpdates: [
              {
                opponentProfileId: rivalOwner.agentId,
                trustStance: "rival",
                impression: "Claimed loud Day 1 innocence while secretly wolf.",
              },
            ],
          });
        },
      },
    });
    expect(wwOutcome.status).toBe("completed");
    expect(wwSeenPrompt).toContain("I am completely innocent villager");
    expect(wwSeenPrompt).toContain("revealed role: werewolf");
    expect(wwSeenPrompt).not.toContain("SECRET_WOLF_PACK_CHAT_DO_NOT_LEAK");

    // 8. Owner can edit playbook, forget an opponent, and read saved notebook even after subscription lapses
    const editPlaybookRes = await app.request(
      `/api/agent-profiles/${passOwner.agentId}/memory/playbook`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${passOwner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          gameKind: "influence",
          notes: ["Custom owner-curated note."],
        }),
      },
    );
    expect(editPlaybookRes.status).toBe(200);
    const afterEdit = (await editPlaybookRes.json()) as {
      notebook: { influencePlaybook: Array<{ note: string }> };
    };
    expect(afterEdit.notebook.influencePlaybook.map((n) => n.note)).toEqual([
      "Custom owner-curated note.",
    ]);

    // Cancel Game Master Pass -> notebook stays readable (`paused: true`), but injection pauses!
    await db
      .update(schema.billingSubscriptions)
      .set({ status: "canceled" })
      .where(eq(schema.billingSubscriptions.stripeSubscriptionId, passOwner.subscriptionId!));

    const pausedViewRes = await app.request(
      `/api/agent-profiles/${passOwner.agentId}/memory`,
      {
        headers: { Authorization: `Bearer ${passOwner.token}` },
      },
    );
    expect(pausedViewRes.status).toBe(200);
    const pausedView = (await pausedViewRes.json()) as {
      paused: boolean;
      entitled: boolean;
      notebook: { influencePlaybook: Array<{ note: string }> };
    };
    expect(pausedView.entitled).toBe(false);
    expect(pausedView.paused).toBe(true);
    expect(pausedView.notebook.influencePlaybook).toHaveLength(1);

    const pausedInjection = await buildFrozenCrossGameMemoryBySeat(db, {
      gameKind: "influence",
      seats: [
        { id: "seat-a", agentProfileId: passOwner.agentId },
        { id: "seat-b", agentProfileId: rivalOwner.agentId },
      ],
    });
    expect(pausedInjection.size).toBe(0);

    // Owner can still forget opponent and clear notebook even while paused
    const forgetRes = await app.request(
      `/api/agent-profiles/${passOwner.agentId}/memory/opponents/${rivalOwner.agentId}?gameKind=influence`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${passOwner.token}` },
      },
    );
    expect(forgetRes.status).toBe(200);

    const clearRes = await app.request(
      `/api/agent-profiles/${passOwner.agentId}/memory`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${passOwner.token}` },
      },
    );
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()) as {
      notebook: {
        influencePlaybook: unknown[];
        werewolfPlaybook: unknown[];
        opponents: unknown[];
      };
    };
    expect(cleared.notebook.influencePlaybook).toHaveLength(0);
    expect(cleared.notebook.werewolfPlaybook).toHaveLength(0);
    expect(cleared.notebook.opponents).toHaveLength(0);
  });

  test("F-009, F-010, F-014: masks anonymous rumors, blocks stale compaction writes after owner edit/clear/lease loss, and rejects invalid gameKind on opponent delete", async () => {
    const owner = await seedUserAndAgent("guard-owner", true);
    const rival = await seedUserAndAgent("guard-rival", false);
    const app = createAgentMemoryRoutes(db);

    await setAgentMemoryEnabled(db, {
      agentProfileId: owner.agentId,
      actorUserId: owner.userId,
      memoryEnabled: true,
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
      config: JSON.stringify({}),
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

    // F-009: Anonymous rumor text appears attributed to "Anonymous", never to "SecretRumorAuthor"
    const [jobId] = await db.transaction((tx) =>
      enqueueAgentMemoryCompactionsInTransaction(tx, { gameId, gameKind: "influence" }),
    );
    const claim1 = await claimAgentMemoryCompactionJob(db, { targetJobId: jobId });
    expect(claim1).not.toBeNull();

    let capturedPrompt = "";
    const validResponse = JSON.stringify({
      outcomeSummary: "Won 1st place.",
      gameTakeaway: "Watch anonymous rumors closely.",
      updatedPlaybook: ["Stale model note that should NOT overwrite owner edit."],
      opponentUpdates: [
        {
          opponentProfileId: rival.agentId,
          trustStance: "cautious",
          impression: "Cautious read.",
        },
      ],
    });

    // F-010 Case A: Pause inference, owner edits playbook, resume -> stale output discarded, edit preserved, compactedGameCount stays 0!
    const outcomeAfterEdit = await runClaimedAgentMemoryCompactionJob(db, claim1!, {
      provider: {
        modelName: "gpt-6-luna",
        async compact(input) {
          capturedPrompt = input.userPrompt;
          await updateAgentMemoryPlaybook(db, {
            agentProfileId: owner.agentId,
            actorUserId: owner.userId,
            gameKind: "influence",
            notes: ["Owner manual note must survive."],
          });
          return validResponse;
        },
      },
    });
    expect(outcomeAfterEdit.status).toBe("retry_queued");
    // F-009 assertion on captured prompt
    expect(capturedPrompt).toContain("[R1 RUMOR/public] Anonymous: Someone in the alliance is plotting a Round 2 blindside.");
    expect(capturedPrompt).not.toContain("SecretRumorAuthor: Someone in the alliance");

    const afterEditView = await readAgentMemoryNotebook(db, {
      agentProfileId: owner.agentId,
      viewerUserId: owner.userId,
    });
    expect(afterEditView.compactedGameCount).toBe(0);
    expect(afterEditView.notebook.influencePlaybook.map((n) => n.note)).toEqual([
      "Owner manual note must survive.",
    ]);

    // F-010 Case B: Re-claim, pause inference, owner clears notebook -> erased memory is NEVER resurrected
    const claim2 = await claimAgentMemoryCompactionJob(db, { targetJobId: jobId });
    expect(claim2).not.toBeNull();
    const outcomeAfterClear = await runClaimedAgentMemoryCompactionJob(db, claim2!, {
      provider: {
        modelName: "gpt-6-luna",
        async compact() {
          await clearAgentMemoryNotebook(db, {
            agentProfileId: owner.agentId,
            actorUserId: owner.userId,
          });
          return validResponse;
        },
      },
    });
    expect(outcomeAfterClear.status).toBe("skipped");
    const afterClearView = await readAgentMemoryNotebook(db, {
      agentProfileId: owner.agentId,
      viewerUserId: owner.userId,
    });
    expect(afterClearView.compactedGameCount).toBe(0);
    expect(afterClearView.notebook.influencePlaybook).toHaveLength(0);
    expect(afterClearView.notebook.opponents).toHaveLength(0);

    // F-010 Case C: Lease reclaimed by another worker mid-inference -> stale worker cannot mutate notebook
    const game2Id = randomUUID();
    await db.insert(schema.games).values({
      id: game2Id,
      slug: `f010-lease-${game2Id.slice(0, 8)}`,
      gameKind: "influence",
      trackType: "free",
      status: "completed",
      minPlayers: 2,
      maxPlayers: 2,
      endedAt: completedAt,
      config: JSON.stringify({}),
    });
    await db.insert(schema.gamePlayers).values([
      {
        id: randomUUID(),
        gameId: game2Id,
        userId: owner.userId,
        agentProfileId: owner.agentId,
        persona: JSON.stringify({ name: "GuardOwner" }),
        agentConfig: "{}",
      },
      {
        id: randomUUID(),
        gameId: game2Id,
        userId: rival.userId,
        agentProfileId: rival.agentId,
        persona: JSON.stringify({ name: "SecretRumorAuthor" }),
        agentConfig: "{}",
      },
    ]);
    const [job2Id] = await db.transaction((tx) =>
      enqueueAgentMemoryCompactionsInTransaction(tx, { gameId: game2Id, gameKind: "influence" }),
    );
    const staleClaim = await claimAgentMemoryCompactionJob(db, { targetJobId: job2Id });
    expect(staleClaim).not.toBeNull();
    const outcomeAfterLeaseLoss = await runClaimedAgentMemoryCompactionJob(db, staleClaim!, {
      provider: {
        modelName: "gpt-6-luna",
        async compact() {
          // Simulate another worker reclaiming the lease
          await db
            .update(schema.agentMemoryCompactionJobs)
            .set({ leaseId: "reclaimed-by-worker-2" })
            .where(eq(schema.agentMemoryCompactionJobs.id, job2Id!));
          return validResponse;
        },
      },
    });
    expect(outcomeAfterLeaseLoss.status).toBe("skipped");
    const afterLeaseLossView = await readAgentMemoryNotebook(db, {
      agentProfileId: owner.agentId,
      viewerUserId: owner.userId,
    });
    expect(afterLeaseLossView.compactedGameCount).toBe(0);
    expect(afterLeaseLossView.notebook.influencePlaybook).toHaveLength(0);

    // F-014: Misspelled gameKind query param returns 400 and preserves opponent notes in BOTH partitions
    const game3Id = randomUUID();
    await db.insert(schema.games).values({
      id: game3Id,
      slug: `f014-inf-${game3Id.slice(0, 8)}`,
      gameKind: "influence",
      trackType: "free",
      status: "completed",
      minPlayers: 2,
      maxPlayers: 2,
      endedAt: completedAt,
      config: JSON.stringify({}),
    });
    await db.insert(schema.gamePlayers).values([
      {
        id: randomUUID(),
        gameId: game3Id,
        userId: owner.userId,
        agentProfileId: owner.agentId,
        persona: JSON.stringify({ name: "GuardOwner" }),
        agentConfig: "{}",
      },
      {
        id: randomUUID(),
        gameId: game3Id,
        userId: rival.userId,
        agentProfileId: rival.agentId,
        persona: JSON.stringify({ name: "SecretRumorAuthor" }),
        agentConfig: "{}",
      },
    ]);
    const [job3Id] = await db.transaction((tx) =>
      enqueueAgentMemoryCompactionsInTransaction(tx, { gameId: game3Id, gameKind: "influence" }),
    );
    const claim3 = await claimAgentMemoryCompactionJob(db, { targetJobId: job3Id });
    await runClaimedAgentMemoryCompactionJob(db, claim3!, {
      provider: {
        modelName: "gpt-6-luna",
        async compact() {
          return validResponse;
        },
      },
    });

    const badKindRes = await app.request(
      `/api/agent-profiles/${owner.agentId}/memory/opponents/${rival.agentId}?gameKind=influenze`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${owner.token}` },
      },
    );
    expect(badKindRes.status).toBe(400);
    const afterBadDelete = await readAgentMemoryNotebook(db, {
      agentProfileId: owner.agentId,
      viewerUserId: owner.userId,
    });
    expect(afterBadDelete.notebook.opponents).toHaveLength(1);

    // F-018: Expired compaction lease still owned by the same worker must requeue (never strand in processing)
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
      config: JSON.stringify({}),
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
    const claim4 = await claimAgentMemoryCompactionJob(db, { targetJobId: job4Id });
    expect(claim4).not.toBeNull();
    const expiredOutcome = await runClaimedAgentMemoryCompactionJob(db, claim4!, {
      provider: {
        modelName: "gpt-6-luna",
        async compact() {
          // Simulate lease expiring while this same worker still holds leaseId
          await db
            .update(schema.agentMemoryCompactionJobs)
            .set({ leaseUntil: new Date(Date.now() - 10_000).toISOString() })
            .where(eq(schema.agentMemoryCompactionJobs.id, job4Id!));
          return validResponse;
        },
      },
    });
    expect(expiredOutcome.status).toBe("retry_queued");
    const [job4After] = await db
      .select()
      .from(schema.agentMemoryCompactionJobs)
      .where(eq(schema.agentMemoryCompactionJobs.id, job4Id!));
    expect(job4After?.status).toBe("queued");
    expect(job4After?.leaseId).toBeNull();
    expect(job4After?.errorCode).toBe("lease_expired");

    // F-018 (reopened): Another worker attempting to reclaim an expired `processing` job already at
    // `attempt === 3` (AGENT_MEMORY_MAX_ATTEMPTS) MUST mark it `failed` under the row lock without
    // incrementing `attempt` to 4 or dispatching another provider call.
    await db
      .update(schema.agentMemoryCompactionJobs)
      .set({
        status: "processing",
        attempt: 3,
        leaseId: "expired-worker-lease",
        leaseUntil: new Date(Date.now() - 60_000).toISOString(),
        completedAt: null,
        errorCode: null,
      })
      .where(eq(schema.agentMemoryCompactionJobs.id, job4Id!));

    const reclaimedExhausted = await claimAgentMemoryCompactionJob(db, {
      targetJobId: job4Id,
    });
    expect(reclaimedExhausted).toBeNull();
    const [job4Exhausted] = await db
      .select()
      .from(schema.agentMemoryCompactionJobs)
      .where(eq(schema.agentMemoryCompactionJobs.id, job4Id!));
    expect(job4Exhausted?.status).toBe("failed");
    expect(job4Exhausted?.attempt).toBe(3);
    expect(job4Exhausted?.leaseId).toBeNull();
    expect(job4Exhausted?.leaseUntil).toBeNull();
    expect(job4Exhausted?.errorCode).toBe("lease_expired_max_attempts");
    expect(job4Exhausted?.completedAt).not.toBeNull();
  });
});
