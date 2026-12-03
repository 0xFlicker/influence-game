import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  Phase,
  type PlayerContinuityCapsule,
  type PrivateDecisionTrace,
} from "@influence/engine";
import { eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { ProductionGameMcpReadModel } from "../game-mcp/read-model.js";
import { assertMatchCognitionPageResult, assertMatchNarrativePageResult } from "../game-mcp/contracts.js";
import {
  COGNITIVE_ARTIFACT_CAPTURE_VERSION,
  writeCognitiveArtifactsForTrace,
} from "../services/cognitive-artifact-writer.js";
import { assertDrainedForEngineCutover } from "../services/deployment-admission.js";
import { readMatchNarrativePage } from "../services/match-narrative-read-model.js";
import { getPublicWatchIntelligence } from "../services/public-watch-intelligence.js";
import { adoptInProgressDurableGamesOnStartup } from "../services/startup-durable-games.js";
import { initialGameTranscriptStateValues } from "../services/transcript-capture.js";
import {
  createCanonicalEventFixture,
  insertCanonicalEventRows,
  insertGame,
  insertOwner,
} from "./durable-run-test-utils.js";
import { setupTestDB } from "./test-utils.js";

const CURSOR_SECRET = "test-jwt-secret-v2-cutover-cognition-aaaa";

describe("V2 drained engine cutover guard and belief_update cognition read models", () => {
  let db: DrizzleDB;

  beforeEach(async () => {
    db = await setupTestDB();
    process.env.JWT_SECRET = CURSOR_SECRET;
  });

  test("assertDrainedForEngineCutover requires zero active in_progress games and owners", async () => {
    expect(await assertDrainedForEngineCutover(db)).toEqual({ ok: true });

    const gameId = await insertGame(db, { status: "in_progress" });
    const blocked = await assertDrainedForEngineCutover(db);
    expect(blocked).toMatchObject({
      ok: false,
      code: "active_games_remaining",
    });

    await db.update(schema.games).set({ status: "completed" }).where(eq(schema.games.id, gameId));
    expect(await assertDrainedForEngineCutover(db)).toEqual({ ok: true });
  });

  test("adoptInProgressDurableGamesOnStartup explicitly suspends unexpected pre-cutover version:2 games", async () => {
    const gameId = await insertGame(db, { status: "in_progress" });
    const priorOwnerEpoch = await insertOwner(db, gameId, {
      expiresAt: "2020-01-01T00:00:00.000Z",
    });
    await db.insert(schema.gameTranscriptStates).values(initialGameTranscriptStateValues(gameId));
    const legacyCapsules = [
      {
        version: 2,
        playerId: "atlas-id",
        playerName: "Atlas",
        compactStrategy: {
          lifecycle: "opening",
          baseline: null,
          deltas: [],
          priorEpoch: null,
          revision: 0,
        },
        notes: [],
        relationships: { allies: [], threats: [] },
        powerActionMemory: [],
        roundHistory: [],
      },
    ] as unknown as PlayerContinuityCapsule[];

    await db.insert(schema.gameExecutionStates).values({
      gameId,
      ownerEpoch: priorOwnerEpoch,
      status: "ready",
      committedTurnSequence: 1,
      eventHeadSequence: 1,
      eventHeadHash: `sha256:${"b".repeat(64)}`,
      dialogueHeadSequence: 0,
      publicationHeadSequence: 0,
      lastPresentationPhase: Phase.VOTE,
      nextPublicationAvailableAt: null,
      xstateSnapshot: { value: "vote" },
      executionCursor: { version: 1, kind: "phase_enter", actor: "vote" },
      playerContinuityCapsules: legacyCapsules,
      houseNarrativeContinuity: null,
      retryState: null,
    });

    let startCalled = false;
    const startup = await adoptInProgressDurableGamesOnStartup(db, {
      processId: "v2-worker",
      start: async () => {
        startCalled = true;
      },
    });

    expect(startCalled).toBe(false);
    expect(startup.adopted).toEqual([]);
    expect(startup.skipped).toEqual([
      expect.objectContaining({
        gameId,
        reason: "legacy_engine_drained_cutover",
      }),
    ]);

    const [gameRow] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
    expect(gameRow?.status).toBe("suspended");

    const [execRow] = await db
      .select()
      .from(schema.gameExecutionStates)
      .where(eq(schema.gameExecutionStates.gameId, gameId));
    expect(execRow?.status).toBe("repair_required");
  });

  test("projects both V2 stage:belief_update and historical stage:proposal cognitive artifacts cleanly", async () => {
    const userId = randomUUID();
    const agentProfileId = randomUUID();
    const playerId = "atlas";
    const peerId = "mira";
    const gameId = randomUUID();
    const slug = `v2-cognition-${gameId.slice(0, 8)}`;

    await db.insert(schema.users).values({ id: userId, displayName: "V2 Owner" });
    await db.insert(schema.agentProfiles).values({
      id: agentProfileId,
      userId,
      name: "Atlas Profile",
      personality: "strategic",
    });
    await db.insert(schema.games).values({
      id: gameId,
      slug,
      config: "{}",
      status: "completed",
      cognitiveArtifactCaptureVersion: COGNITIVE_ARTIFACT_CAPTURE_VERSION,
    });
    await db.insert(schema.gamePlayers).values([
      {
        id: playerId,
        gameId,
        userId,
        agentProfileId,
        persona: JSON.stringify({ name: "Atlas" }),
        agentConfig: "{}",
      },
      {
        id: peerId,
        gameId,
        persona: JSON.stringify({ name: "Mira" }),
        agentConfig: "{}",
      },
    ]);
    const ownerEpoch = await insertOwner(db, gameId);
    const events = createCanonicalEventFixture(gameId);
    await insertCanonicalEventRows(db, gameId, ownerEpoch, events);
    await db.insert(schema.gameTranscriptStates).values(initialGameTranscriptStateValues(gameId));

    // 1. Write a historical V1 `stage: "proposal"` trace to prove backward replay parity:
    const legacyTrace: PrivateDecisionTrace = {
      version: 2,
      decisionId: randomUUID(),
      gameId,
      action: "vote",
      actor: { id: playerId, name: "Atlas", role: "player" },
      phase: Phase.VOTE,
      round: 1,
      createdAt: "2026-12-03T11:59:00.000Z",
      model: {
        provider: "openai",
        providerProfileId: "openai",
        catalogId: "openai:gpt-5.6-luna",
        name: "gpt-5.6-luna",
      },
      prompt: { messages: [{ role: "user", content: "Vote" }] },
      request: {},
      response: { raw: {}, finishReason: "completed" },
      strategyCandidate: {
        operation: "delta",
        submittedValue: "Historical pre-cutover delta stays readable.",
      },
    };
    await writeCognitiveArtifactsForTrace(db, {
      gameId,
      trace: legacyTrace,
      captureVersion: COGNITIVE_ARTIFACT_CAPTURE_VERSION,
      eventSequence: events[2]?.sequence ?? 2,
    });

    // 2. Write a new V2 trace with `cognitionCandidate` + `toolExchangeHistory`:
    const v2Trace: PrivateDecisionTrace = {
      version: 2,
      decisionId: randomUUID(),
      gameId,
      action: "vote",
      actor: { id: playerId, name: "Atlas", role: "player" },
      phase: Phase.VOTE,
      round: 1,
      createdAt: "2026-12-03T12:00:00.000Z",
      model: {
        provider: "openai",
        providerProfileId: "openai",
        catalogId: "openai:gpt-5.6-luna",
        name: "gpt-5.6-luna",
      },
      prompt: { messages: [{ role: "user", content: "Vote" }] },
      request: {},
      response: { raw: {}, finishReason: "completed" },
      emittedThinking: "Simulate tally first, then empower Mira.",
      cognitionCandidate: {
        posture: "Anchor around Mira for Round 1.",
        tacticalNote: "Check Mira's format choice immediately.",
        beliefUpdates: [
          {
            player: "Mira",
            stance: "trusted_ally",
            trust: 2,
            commitment: "Mutual Round 1 empower",
            threatRead: null,
          },
        ],
      },
      toolExchangeHistory: [
        {
          round: 1,
          toolCallId: "call-1",
          toolName: "simulate_tally",
          arguments: { mode: "empower" },
          result: '{"ok":true}',
        },
      ],
    };
    await writeCognitiveArtifactsForTrace(db, {
      gameId,
      trace: v2Trace,
      captureVersion: COGNITIVE_ARTIFACT_CAPTURE_VERSION,
      eventSequence: events[3]?.sequence ?? 3,
    });

    // Verify MCP owned cognition read model + strict MCP output schema contract:
    const mcpReadModel = new ProductionGameMcpReadModel(db);
    const cognitionPage = await mcpReadModel.readOwnedMatchCognition(
      { gameIdOrSlug: gameId, artifactType: "strategy", limit: 10 },
      { userId, authProfile: "subject" },
    );
    expect(() => assertMatchCognitionPageResult(cognitionPage)).not.toThrow();
    expect(cognitionPage.ok).toBe(true);
    if (!cognitionPage.ok) throw new Error(cognitionPage.error);
    expect(cognitionPage.entries).toHaveLength(2);

    const legacyEntry = cognitionPage.entries.find((e) => e.strategyProse?.stage === "proposal");
    const v2Entry = cognitionPage.entries.find((e) => e.strategyProse?.stage === "belief_update");
    expect(legacyEntry?.strategyProse).toMatchObject({
      stage: "proposal",
      operation: "delta",
      submission: "value",
      value: "Historical pre-cutover delta stays readable.",
    });
    expect(v2Entry?.strategyProse).toMatchObject({
      stage: "belief_update",
      posture: "Anchor around Mira for Round 1.",
      tacticalNote: "Check Mira's format choice immediately.",
      toolCalls: ["simulate_tally"],
      beliefUpdates: [
        {
          playerName: "Mira",
          stance: "trusted_ally",
          trust: 2,
          commitment: "Mutual Round 1 empower",
          threatRead: null,
        },
      ],
    });

    // Verify Match Narrative read model + strict MCP output schema contract:
    const narrativePage = await readMatchNarrativePage(
      db,
      { gameIdOrSlug: gameId, preset: "strategic", detail: "full", limit: 10 },
      { surface: "subject_owner", subjectUserId: userId, cursorSecret: CURSOR_SECRET },
    );
    expect(() => assertMatchNarrativePageResult(narrativePage)).not.toThrow();
    expect(narrativePage.ok).toBe(true);

    // Verify Public Watch Intelligence postgame read model projects both without regression:
    const watchIntel = await getPublicWatchIntelligence(db, {
      gameIdOrSlug: slug,
      actorPlayerId: playerId,
      round: 1,
      phase: Phase.VOTE,
      limit: 10,
    });
    expect(watchIntel.ok).toBe(true);
    const strategyTexts = JSON.stringify(watchIntel);
    expect(strategyTexts).toContain("Check Mira's format choice immediately.");
    expect(strategyTexts).toContain("Historical pre-cutover delta stays readable.");
  });
});
