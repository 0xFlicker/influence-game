import { beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import {
  GeminiMemoryEmbedder,
  MEMORY_EMBEDDING_DIMENSIONS,
  MemoryReceiptPersistenceError,
  Phase,
  type GeminiMemoryEmbedderOptions,
  type TranscriptEntry,
} from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import {
  createHouseGameMemoryEmbedder,
  indexGameDialogueEntries,
  indexWerewolfDialogueEvents,
  loadGameMemoryEmbeddingsBySequence,
  loadIndexedGameMemorySequences,
  purgeGameMemoryIndex,
  resolveWerewolfTurnRecall,
  searchGameMemoryIndex,
  searchWerewolfMemoryIndex,
} from "../services/game-memory-index.js";
import {
  COGNITIVE_ARTIFACT_CAPTURE_VERSION,
  writeCognitiveArtifactsForTrace,
} from "../services/cognitive-artifact-writer.js";
import { canReadCognitiveArtifact } from "../services/cognitive-artifact-policy.js";
import { loadWerewolfSeatContinuity } from "../services/werewolf-runtime.js";
import { storeJson } from "../services/payload-storage.js";
import { sha256StableJson } from "../services/stable-hash.js";
import { startWerewolf, werewolfConfig, werewolfEvent, replayWerewolf, type WerewolfEvent } from "@influence/engine/werewolf";
import { insertGame, insertOwner } from "./durable-run-test-utils.js";
import { setupTestDB } from "./test-utils.js";

const ROSTER = [
  { id: "atlas", name: "Atlas" },
  { id: "echo", name: "Echo" },
  { id: "mira", name: "Mira" },
  { id: "nyx", name: "Nyx" },
] as const;

function semanticAxisVector(axis: number): number[] {
  const out = new Array<number>(MEMORY_EMBEDDING_DIMENSIONS).fill(0);
  out[axis] = 1;
  return out;
}

let db: DrizzleDB;

beforeAll(async () => {
  db = await setupTestDB();
});

async function seedDialogueTranscriptRows(
  gameId: string,
  entries: readonly (TranscriptEntry & { fromPlayerId: string })[],
): Promise<void> {
  await db.insert(schema.gamePlayers).values(
    ROSTER.map((p) => ({
      id: p.id,
      gameId,
      persona: JSON.stringify({ name: p.name }),
      agentConfig: JSON.stringify({}),
    })),
  ).onConflictDoNothing();

  for (const entry of entries) {
    await db.insert(schema.transcripts).values({
      gameId,
      round: entry.round,
      phase: entry.phase,
      fromPlayerId: entry.fromPlayerId,
      scope: entry.scope,
      toPlayerIds: entry.to ? JSON.stringify(entry.to) : null,
      text: entry.text,
      entrySequence: entry.entrySequence ?? null,
      timestamp: entry.timestamp,
    });
  }
}

describe("game_memory_index PostgreSQL pgvector + seat privacy + lifecycle purge", () => {
  test("stores zero prose columns, enforces SQL audience fencing, retrieves pgvector paraphrases, and logs House spend", async () => {
    const gameId = "gmi-pgvector-privacy-1";
    const ownerEpoch = "epoch-gmi-1";
    await insertGame(db, { id: gameId, slug: "gmi-pgvector-privacy-1", status: "in_progress" });
    await insertOwner(db, gameId, { ownerEpoch });

    // Verify schema guardrail: game_memory_index has NO raw text/prose body column
    const columns = await db.execute<{ column_name: string; udt_name: string }>(sql`
      SELECT column_name, udt_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'game_memory_index'
      ORDER BY ordinal_position
    `);
    const columnNames = columns.map((c) => c.column_name);
    expect(columnNames).not.toContain("text");
    expect(columnNames).not.toContain("body");
    expect(columnNames).not.toContain("content");
    expect(columns.find((c) => c.column_name === "embedding")?.udt_name).toBe("halfvec");
    expect(columns.find((c) => c.column_name === "lexical_tokens")?.udt_name).toBe("tsvector");

    const entries: Array<TranscriptEntry & { fromPlayerId: string }> = [
      {
        entrySequence: 1,
        round: 1,
        phase: Phase.LOBBY,
        timestamp: 1_000,
        from: "Atlas",
        fromPlayerId: "atlas",
        speakerPlayerId: "atlas",
        audiencePlayerIds: [],
        scope: "public",
        text: "Welcome to the House everyone.",
      },
      {
        entrySequence: 2,
        round: 1,
        phase: Phase.MINGLE,
        timestamp: 2_000,
        from: "Atlas",
        fromPlayerId: "atlas",
        speakerPlayerId: "atlas",
        to: ["Mira"],
        audiencePlayerIds: ["mira"],
        scope: "mingle",
        // Paraphrase on semantic axis 11 (protection pact)
        text: "My lantern shields your seat when the tribunal gavel falls.",
      },
      {
        entrySequence: 3,
        round: 1,
        phase: Phase.PRE_VOTE_HUDDLE,
        timestamp: 3_000,
        from: "Echo",
        fromPlayerId: "echo",
        speakerPlayerId: "echo",
        to: ["Nyx"],
        audiencePlayerIds: ["echo", "nyx"],
        dialogueContext: {
          version: 1,
          sessionId: "huddle-gmi-1",
          sessionAudiencePlayerIds: ["echo", "nyx"],
        },
        scope: "huddle",
        text: "We strike Atlas together at the midnight vote.",
      },
    ];
    await seedDialogueTranscriptRows(gameId, entries);

    // Deterministic stub GoogleGenAI client assigning axis 11 to entry #2
    const stubGoogleClient = {
      models: {
        embedContent: async (req: { contents: string[] }) => ({
          embeddings: req.contents.map((content) => ({
            values: content.includes("lantern shields")
              ? semanticAxisVector(11)
              : content.includes("strike Atlas")
                ? semanticAxisVector(22)
                : semanticAxisVector(3),
            statistics: { tokenCount: 25 },
          })),
        }),
      },
    } as unknown as NonNullable<GeminiMemoryEmbedderOptions["client"]>;

    const embedder = createHouseGameMemoryEmbedder({
      db,
      gameId,
      ownerEpoch,
      round: 1,
      phase: Phase.PRE_VOTE_HUDDLE,
      apiKey: "stub-gemini-key",
      client: stubGoogleClient,
    });

    const indexed = await indexGameDialogueEntries({
      db,
      gameId,
      ownerEpoch,
      entries,
      roster: ROSTER,
      embedder,
    });
    expect(indexed).toEqual({ indexedCount: 3, embeddedCount: 3 });

    // Verify House cost accounting row was recorded in game_provider_spend_entries
    const spendRows = await db
      .select()
      .from(schema.gameProviderSpendEntries)
      .where(eq(schema.gameProviderSpendEntries.gameId, gameId));
    expect(spendRows).toHaveLength(1);
    expect(spendRows[0]?.actorRole).toBe("house");
    expect(spendRows[0]?.action).toBe("memory-embedding-document");
    expect(spendRows[0]?.catalogId).toBe("google:gemini-embedding-2");
    expect(spendRows[0]?.promptTokens).toBe(75);
    expect(spendRows[0]?.estimatedCostMicrousd).toBeGreaterThan(0);

    // Verify persisted halfvec(256) round-trips via loadGameMemoryEmbeddingsBySequence
    const loadedVectors = await loadGameMemoryEmbeddingsBySequence(db, gameId);
    expect(loadedVectors.size).toBe(3);
    expect(loadedVectors.get(2)?.[11]).toBeCloseTo(1, 3);

    // 1. SQL audience privacy fence: Nyx CANNOT retrieve Atlas->Mira private mingle (#2)
    // even when querying with the exact semantic vector of #2!
    const nyxAttempt = await searchGameMemoryIndex({
      db,
      gameId,
      roster: ROSTER,
      query: {
        actorId: "nyx",
        queryText: "protection immunity promise",
        queryEmbedding: semanticAxisVector(11),
        filterScopes: ["mingle"],
        limit: 5,
      },
    });
    expect(nyxAttempt).toHaveLength(0);

    // 2. Mira retrieves #2 via semantic 256d vector similarity despite zero lexical overlap
    const miraSemantic = await searchGameMemoryIndex({
      db,
      gameId,
      roster: ROSTER,
      query: {
        actorId: "mira",
        queryText: "protection immunity promise",
        queryEmbedding: semanticAxisVector(11),
        limit: 5,
      },
    });
    expect(miraSemantic[0]?.entrySequence).toBe(2);
    expect(miraSemantic[0]?.bm25Score).toBe(0);
    expect(miraSemantic[0]?.vectorSimilarity).toBeGreaterThan(0.99);

    // 3. Mira CANNOT see Echo+Nyx's huddle (#3), while Echo CAN
    const miraHuddleAttempt = await searchGameMemoryIndex({
      db,
      gameId,
      roster: ROSTER,
      query: {
        actorId: "mira",
        queryText: "strike Atlas midnight vote",
        queryEmbedding: semanticAxisVector(22),
        filterScopes: ["huddle"],
        limit: 5,
      },
    });
    expect(miraHuddleAttempt).toHaveLength(0);

    const echoHuddle = await searchGameMemoryIndex({
      db,
      gameId,
      roster: ROSTER,
      query: {
        actorId: "echo",
        queryText: "strike Atlas midnight vote",
        queryEmbedding: semanticAxisVector(22),
        filterScopes: ["huddle"],
        limit: 5,
      },
    });
    expect(echoHuddle.map((r) => r.entrySequence)).toEqual([3]);
  });

  test("degrades automatically to BM25 + facet search when unconfigured and purges cleanly at terminal settlement", async () => {
    const gameA = "gmi-purge-target";
    const gameB = "gmi-keep-active";
    await insertGame(db, { id: gameA, slug: "gmi-purge-target", status: "in_progress" });
    await insertGame(db, { id: gameB, slug: "gmi-keep-active", status: "in_progress" });

    const sampleA: Array<TranscriptEntry & { fromPlayerId: string }> = [
      {
        entrySequence: 1,
        round: 2,
        phase: Phase.LOBBY,
        timestamp: 10_000,
        from: "Mira",
        fromPlayerId: "mira",
        scope: "public",
        text: "Echo broke the alliance pact last round.",
      },
    ];
    const sampleB: Array<TranscriptEntry & { fromPlayerId: string }> = [
      {
        entrySequence: 1,
        round: 1,
        phase: Phase.LOBBY,
        timestamp: 11_000,
        from: "Nyx",
        fromPlayerId: "nyx",
        scope: "public",
        text: "Active game dialogue stays indexed until settlement.",
      },
    ];

    await seedDialogueTranscriptRows(gameA, sampleA);
    await db.insert(schema.gamePlayers).values({
      id: "nyx-b",
      gameId: gameB,
      persona: JSON.stringify({ name: "Nyx" }),
      agentConfig: JSON.stringify({}),
    });
    await db.insert(schema.transcripts).values({
      gameId: gameB,
      round: 1,
      phase: Phase.LOBBY,
      fromPlayerId: "nyx-b",
      scope: "public",
      text: sampleB[0]!.text,
      entrySequence: 1,
      timestamp: 11_000,
    });

    // Also seed a legacy agent_memories row on gameA to prove purge cleans both tables
    await db.insert(schema.agentMemories).values({
      id: "legacy-mem-purge-1",
      gameId: gameA,
      agentId: "mira",
      round: 2,
      memoryType: "betrayal",
      subject: "Echo",
      content: "Echo broke our pact",
    });

    const offlineEmbedder = new GeminiMemoryEmbedder({ apiKey: "" });
    const indexedA = await indexGameDialogueEntries({
      db,
      gameId: gameA,
      entries: sampleA,
      roster: ROSTER,
      embedder: offlineEmbedder,
    });
    expect(indexedA).toEqual({ indexedCount: 1, embeddedCount: 0 });

    await indexGameDialogueEntries({
      db,
      gameId: gameB,
      entries: sampleB,
      roster: [{ id: "nyx-b", name: "Nyx" }],
      embedder: offlineEmbedder,
    });

    // Offline lexical BM25 fallback still finds tactical match in gameA
    const lexicalFallback = await searchGameMemoryIndex({
      db,
      gameId: gameA,
      roster: ROSTER,
      query: {
        actorId: "atlas",
        queryText: "Echo alliance betrayal broke",
        filterRound: 2,
      },
    });
    expect(lexicalFallback).toHaveLength(1);
    expect(lexicalFallback[0]?.entrySequence).toBe(1);

    // Purge gameA at settlement -> gameA index + agent_memories cleared; gameB untouched
    await purgeGameMemoryIndex(db, gameA);

    const remainingA = await db
      .select()
      .from(schema.gameMemoryIndex)
      .where(eq(schema.gameMemoryIndex.gameId, gameA));
    const remainingMemoriesA = await db
      .select()
      .from(schema.agentMemories)
      .where(eq(schema.agentMemories.gameId, gameA));
    const remainingB = await db
      .select()
      .from(schema.gameMemoryIndex)
      .where(eq(schema.gameMemoryIndex.gameId, gameB));

    expect(remainingA).toHaveLength(0);
    expect(remainingMemoriesA).toHaveLength(0);
    expect(remainingB).toHaveLength(1);
  });

  test("indexes Werewolf public + pack speech without solo leaks, enforces SQL wolf fence, recovers V2 belief continuity, and gates artifacts to seat owner", async () => {
    const gameId = "gmi-werewolf-v2-1";
    const ownerEpoch = "epoch-ww-gmi-1";
    await insertGame(db, {
      id: gameId,
      slug: "gmi-werewolf-v2-1",
      status: "in_progress",
    });
    await db
      .update(schema.games)
      .set({ gameKind: "werewolf", gameKernel: null })
      .where(eq(schema.games.id, gameId));
    await insertOwner(db, gameId, { ownerEpoch });

    const wwPlayers = [
      { id: "ww-0", name: "Atlas", personality: "Calm", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-1", name: "Mira", personality: "Warm", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-2", name: "Vera", personality: "Sharp", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-3", name: "Sage", personality: "Quiet", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-4", name: "Kael", personality: "Bold", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-5", name: "Lyra", personality: "Alert", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-6", name: "Jace", personality: "Direct", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-7", name: "Wren", personality: "Patient", backstory: "", strategy: "", avatarUrl: null },
    ];
    const start = startWerewolf(gameId, wwPlayers, werewolfConfig("two_wolves"), "ww-gmi-seed");
    const base = replayWerewolf([start]);
    const wolfIds = wwPlayers.filter((p) => base.roles[p.id] === "werewolf").map((p) => p.id);
    const seerId = wwPlayers.find((p) => base.roles[p.id] === "seer")!.id;
    const villagerId = wwPlayers.find((p) => base.roles[p.id] === "villager")!.id;

    const events: WerewolfEvent[] = [start];
    let cur = base;
    const appendEv = (data: Parameters<typeof werewolfEvent>[1]) => {
      const ev = werewolfEvent(cur, data);
      events.push(ev);
      cur = replayWerewolf(events);
    };

    for (const id of cur.aliveIds) {
      appendEv({
        type: "werewolf.action_accepted",
        payload: {
          actorId: id,
          action: "introduce",
          legalTargetIds: [],
          decision: {
            kind: "speech",
            text: id === seerId ? "I watch voting patterns carefully." : null,
            cue: null,
          },
          fallback: null,
        },
      });
    }
    appendEv({ type: "werewolf.phase_started", payload: { phase: "pack", day: 1 } });
    const { nextWerewolfStep } = await import("@influence/engine/werewolf");
    const firstPackStep = nextWerewolfStep(cur);
    if (firstPackStep.kind !== "action" || firstPackStep.request.action !== "pack_propose") {
      throw new Error("Expected pack_propose");
    }
    appendEv({
      type: "werewolf.action_accepted",
      payload: {
        ...firstPackStep.request,
        decision: {
          kind: "spoken_target",
          targetId: villagerId,
          text: "SECRET_WOLF_LAIR_QUOTE: frame Atlas at dawn.",
          cue: null,
          thinking: "Coordinate pack push.",
        },
        fallback: null,
      },
    });
    const packEventSeq = cur.sequence;

    for (const ev of events) {
      await db.insert(schema.werewolfEvents).values({
        gameId,
        sequence: ev.sequence,
        event: ev,
      });
    }

    const stubClient = {
      models: {
        embedContent: async (req: { contents: string[] }) => ({
          embeddings: req.contents.map((c) => ({
            values: c.includes("SECRET_WOLF_LAIR_QUOTE") ? semanticAxisVector(77) : semanticAxisVector(5),
            statistics: { tokenCount: 18 },
          })),
        }),
      },
    } as unknown as NonNullable<GeminiMemoryEmbedderOptions["client"]>;

    const embedder = createHouseGameMemoryEmbedder({
      db,
      gameId,
      ownerEpoch,
      round: 1,
      phase: "PACK",
      apiKey: "stub-key",
      client: stubClient,
    });

    const indexed = await indexWerewolfDialogueEvents({
      db,
      gameId,
      ownerEpoch,
      events,
      embedder,
    });
    // Only the 1 non-null public intro + 1 spoken pack proposal were indexed
    expect(indexed).toEqual({ indexedCount: 2, embeddedCount: 2 });

    const roster = wwPlayers.map((p) => ({ id: p.id, name: p.name }));

    // Villager CANNOT retrieve wolf pack quote even with exact axis-77 vector + keywords
    const villagerLeakCheck = await searchWerewolfMemoryIndex({
      db,
      gameId,
      roster,
      query: {
        actorId: villagerId,
        queryText: "SECRET_WOLF_LAIR_QUOTE frame Atlas",
        queryEmbedding: semanticAxisVector(77),
        limit: 5,
      },
    });
    expect(villagerLeakCheck.some((r) => r.dialogueText.includes("SECRET_WOLF_LAIR_QUOTE"))).toBe(false);

    // Both wolves CAN retrieve the pack quote
    for (const wolfId of wolfIds) {
      const wolfSearch = await searchWerewolfMemoryIndex({
        db,
        gameId,
        roster,
        query: {
          actorId: wolfId,
          queryText: "frame Atlas dawn",
          queryEmbedding: semanticAxisVector(77),
          filterScopes: ["huddle"],
          limit: 5,
        },
      });
      expect(wolfSearch).toHaveLength(1);
      expect(wolfSearch[0]?.entrySequence).toBe(packEventSeq);
      expect(wolfSearch[0]?.dialogueText).toContain("SECRET_WOLF_LAIR_QUOTE");
    }

    // Durable V2 belief continuity recovery from provider_logical_calls:
    const acceptedPayload = {
      kind: "spoken_target",
      targetId: villagerId,
      text: "SECRET_WOLF_LAIR_QUOTE: frame Atlas at dawn.",
      cue: null,
      thinking: "Coordinate pack push.",
      posture: "Frame Atlas if night kill lands.",
      tacticalNote: "Let partner speak first on Day 1.",
      beliefUpdates: [
        {
          player: "Atlas",
          suspectedAlignment: "confirmed_village",
          claimedRole: "none",
          trust: -2,
          claimSummary: null,
          evidenceRead: "Easy mislynch target for tomorrow.",
        },
      ],
    };
    const semanticCoord = { version: 1 as const, kind: "werewolf_action" as const, eventSequence: packEventSeq };
    await db.insert(schema.providerLogicalCalls).values({
      id: "ww-logical-call-pack-1",
      gameId,
      actorId: firstPackStep.request.actorId,
      actorName: wwPlayers.find((p) => p.id === firstPackStep.request.actorId)!.name,
      actorRole: "player",
      action: "werewolf.pack_propose",
      round: 1,
      semanticCoordinate: semanticCoord,
      semanticCoordinateHash: sha256StableJson(semanticCoord),
      acceptedAttemptId: "ww-attempt-1",
      acceptedCatalogId: "openai:gpt-5-nano",
      acceptedAt: new Date().toISOString(),
      acceptedValue: await storeJson(acceptedPayload),
      acceptedValueSha256: sha256StableJson(acceptedPayload),
    });

    const recovered = await loadWerewolfSeatContinuity(db, gameId, events);
    const wolfContinuity = recovered.get(firstPackStep.request.actorId);
    expect(wolfContinuity?.beliefLedger.posture).toBe("Frame Atlas if night kill lands.");
    expect(wolfContinuity?.tacticalNotes[0]?.note).toBe("Let partner speak first on Day 1.");
    expect(wolfContinuity?.tacticalNotes[0]?.phase).toBe("night");
    expect(wolfContinuity?.beliefLedger.entries[0]?.targetPlayerName).toBe("Atlas");

    // Cognitive artifact write works without a game_players row and enforces owner-only read policy!
    const writeRes = await writeCognitiveArtifactsForTrace(db, {
      gameId,
      captureVersion: COGNITIVE_ARTIFACT_CAPTURE_VERSION,
      eventSequence: packEventSeq,
      trace: {
        version: 2,
        gameId,
        ownerEpoch,
        decisionId: "ww-dec-1",
        action: "werewolf.pack_propose",
        actor: { id: firstPackStep.request.actorId, name: "Wolf", role: "player" },
        round: 1,
        createdAt: new Date().toISOString(),
        model: { provider: "openai", providerProfileId: "openai", catalogId: "openai:gpt-5-nano", name: "gpt-5-nano" },
        reasoningPolicy: "low",
        prompt: { messages: [] },
        request: { providerProfileId: "openai", catalogId: "openai:gpt-5-nano", model: "gpt-5-nano", messages: [], reasoningPolicy: "low" },
        response: { transport: "openai.responses", raw: {}, finishReason: "completed", content: "{}" },
        emittedThinking: "Coordinate pack push.",
        cognitionCandidate: {
          posture: "Frame Atlas if night kill lands.",
          tacticalNote: "Let partner speak first on Day 1.",
          beliefUpdates: [],
        },
      },
    });
    expect(writeRes.ok).toBe(true);
    expect(writeRes.artifactIds.length).toBe(2); // thinking + strategy (belief_update)

    // Non-owner participant in the same Werewolf match CANNOT read another seat's Werewolf strategy/thinking!
    expect(
      canReadCognitiveArtifact(
        {
          userId: "other-user",
          authProfile: "subject",
          surfaceCapability: "participant_web",
          claims: {
            joinedGameIds: new Set([gameId]),
            playerIds: new Set([villagerId]),
            agentProfileIds: new Set(),
          } as unknown as import("../game-mcp/claims.js").GamesMcpClaims,
        },
        {
          gameId,
          artifactType: "strategy",
          actorRole: "player",
          action: "werewolf.pack_propose",
          actorUserId: "wolf-owner-user",
        },
      ),
    ).toBe(false);

    // Purge cleans Werewolf game_memory_index to 0 rows
    await purgeGameMemoryIndex(db, gameId);
    const leftAfterPurge = await db
      .select()
      .from(schema.gameMemoryIndex)
      .where(eq(schema.gameMemoryIndex.gameId, gameId));
    expect(leftAfterPurge).toHaveLength(0);
  });

  test("gives separate dialogue batches and search embedders distinct spend rows and preserves tool-loop checkpoint spend across owner loss", async () => {
    const gameId = crypto.randomUUID();
    const ownerEpoch = `epoch-${crypto.randomUUID()}`;
    await insertGame(db, { id: gameId, slug: gameId, status: "in_progress" });
    await insertOwner(db, gameId, { ownerEpoch });

    const stubGoogleClient = {
      models: {
        embedContent: async (req: { contents: string[] }) => ({
          embeddings: req.contents.map(() => ({
            values: semanticAxisVector(9),
            statistics: { tokenCount: 20 },
          })),
        }),
      },
    } as unknown as NonNullable<GeminiMemoryEmbedderOptions["client"]>;

    // Two distinct dialogue batches in the EXACT SAME (gameId, ownerEpoch, round=1, phase=MINGLE)
    await indexGameDialogueEntries({
      db,
      gameId,
      ownerEpoch,
      roster: ROSTER,
      entries: [
        {
          entrySequence: 10,
          round: 1,
          phase: Phase.MINGLE,
          scope: "mingle",
          from: "Atlas",
          speakerPlayerId: "atlas",
          audiencePlayerIds: ["atlas", "mira"],
          text: "First mingle turn batch.",
          timestamp: 1000,
        },
      ],
      embedder: createHouseGameMemoryEmbedder({
        db,
        gameId,
        ownerEpoch,
        round: 1,
        phase: Phase.MINGLE,
        coordinateKey: "index-dialogue:10-10:1",
        apiKey: "stub-key",
        client: stubGoogleClient,
      }),
    });

    await indexGameDialogueEntries({
      db,
      gameId,
      ownerEpoch,
      roster: ROSTER,
      entries: [
        {
          entrySequence: 11,
          round: 1,
          phase: Phase.MINGLE,
          scope: "mingle",
          from: "Mira",
          speakerPlayerId: "mira",
          audiencePlayerIds: ["atlas", "mira"],
          text: "Second mingle turn batch in the same round and phase.",
          timestamp: 2000,
        },
      ],
      embedder: createHouseGameMemoryEmbedder({
        db,
        gameId,
        ownerEpoch,
        round: 1,
        phase: Phase.MINGLE,
        coordinateKey: "index-dialogue:11-11:1",
        apiKey: "stub-key",
        client: stubGoogleClient,
      }),
    });

    // Two separate search embedder instances in the same (gameId, ownerEpoch, round=null, phase="SEARCH") without explicit coordinateKey
    await searchGameMemoryIndex({
      db,
      gameId,
      ownerEpoch,
      roster: ROSTER,
      query: { actorId: "atlas", queryText: "first query", limit: 3 },
      embedder: createHouseGameMemoryEmbedder({
        db,
        gameId,
        ownerEpoch,
        round: null,
        phase: "SEARCH",
        apiKey: "stub-key",
        client: stubGoogleClient,
      }),
    });
    await searchGameMemoryIndex({
      db,
      gameId,
      ownerEpoch,
      roster: ROSTER,
      query: { actorId: "mira", queryText: "second query", limit: 3 },
      embedder: createHouseGameMemoryEmbedder({
        db,
        gameId,
        ownerEpoch,
        round: null,
        phase: "SEARCH",
        apiKey: "stub-key",
        client: stubGoogleClient,
      }),
    });

    const spendRows = await db
      .select()
      .from(schema.gameProviderSpendEntries)
      .where(eq(schema.gameProviderSpendEntries.gameId, gameId));
    // All 4 distinct embedding requests MUST record separate spend entries (zero ordinal-1 collisions)!
    expect(spendRows).toHaveLength(4);
    expect(spendRows.reduce((sum, r) => sum + r.promptTokens, 0)).toBe(80);

    // Bounded sequence loading + indexed-sequence tracking (including degraded null-embedding rows)
    await indexGameDialogueEntries({
      db,
      gameId,
      ownerEpoch,
      roster: ROSTER,
      entries: [
        {
          entrySequence: 12,
          round: 1,
          phase: Phase.MINGLE,
          scope: "mingle",
          from: "Atlas",
          speakerPlayerId: "atlas",
          audiencePlayerIds: ["atlas", "mira"],
          text: "Degraded offline entry at sequence 12.",
          timestamp: 3000,
        },
      ],
      embedder: new GeminiMemoryEmbedder({ apiKey: "" }),
    });
    const indexedSeqs = await loadIndexedGameMemorySequences(db, gameId);
    expect([...indexedSeqs].sort((a, b) => a - b)).toEqual([10, 11, 12]);
    const boundedThrough10 = await loadGameMemoryEmbeddingsBySequence(db, gameId, 10);
    expect([...boundedThrough10.keys()]).toEqual([10]);

    // Receipt persistence failure (e.g. non-existent FK gameId on spend write) MUST throw MemoryReceiptPersistenceError
    // instead of silently degrading searchGameMemoryIndex to lexical BM25!
    const missingFkGameId = crypto.randomUUID();
    const brokenReceiptEmbedder = createHouseGameMemoryEmbedder({
      db,
      gameId: missingFkGameId,
      ownerEpoch: "orphan-epoch",
      round: 1,
      phase: "SEARCH",
      apiKey: "stub-key",
      client: stubGoogleClient,
    });
    await expect(
      searchGameMemoryIndex({
        db,
        gameId,
        ownerEpoch,
        roster: ROSTER,
        query: { actorId: "atlas", queryText: "must fail on receipt persistence", limit: 3 },
        embedder: brokenReceiptEmbedder,
      }),
    ).rejects.toBeInstanceOf(MemoryReceiptPersistenceError);
  });

  test("freezes Werewolf pre-turn recall coordinates on werewolf_turns so unfinished retries keep identical contextSourceHash", async () => {
    const {
      ContextSourceConflictError,
      createProviderAdapter,
      modelCatalogEntryById,
    } = await import("@influence/engine");
    const {
      WerewolfModelAgent,
      nextWerewolfStep,
      observeWerewolf,
      werewolfFallback,
    } = await import("@influence/engine/werewolf");
    const OpenAICtor = (await import("openai")).default;

    const gameId = crypto.randomUUID();
    const ownerEpoch = `epoch-${crypto.randomUUID()}`;
    await insertGame(db, { id: gameId, slug: gameId, status: "in_progress" });
    await db
      .update(schema.games)
      .set({ gameKind: "werewolf", gameKernel: null })
      .where(eq(schema.games.id, gameId));
    await insertOwner(db, gameId, { ownerEpoch });

    const wwPlayers = [
      { id: "ww-r0", name: "Atlas", personality: "Calm", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-r1", name: "Mira", personality: "Warm", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-r2", name: "Vera", personality: "Sharp", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-r3", name: "Sage", personality: "Quiet", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-r4", name: "Kael", personality: "Bold", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-r5", name: "Lyra", personality: "Alert", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-r6", name: "Jace", personality: "Direct", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-r7", name: "Wren", personality: "Patient", backstory: "", strategy: "", avatarUrl: null },
    ];
    const start = startWerewolf(gameId, wwPlayers, werewolfConfig("two_wolves"), "ww-freeze-seed");
    let cur = replayWerewolf([start]);
    const events: WerewolfEvent[] = [start];
    const appendEv = (data: Parameters<typeof werewolfEvent>[1]) => {
      const ev = werewolfEvent(cur, data);
      events.push(ev);
      cur = replayWerewolf(events);
    };

    // Day 0 introductions: Mira utters a zero-lexical-overlap semantic quote on axis 44
    for (const id of cur.aliveIds) {
      appendEv({
        type: "werewolf.action_accepted",
        payload: {
          actorId: id,
          action: "introduce",
          legalTargetIds: [],
          decision: {
            kind: "speech",
            text:
              id === "ww-r1"
                ? "FROZEN_SEMANTIC_QUOTE: silver owl perches on the clocktower."
                : "Glad to meet the village.",
            cue: null,
          },
          fallback: null,
        },
      });
    }
    // Advance into Day 1 conversation (past speaking_priority) so decideV2 runs resolveTurnRecall
    while (true) {
      const step = nextWerewolfStep(cur);
      if (
        cur.day >= 1
        && cur.phase === "day"
        && step.kind === "action"
        && step.request.action !== "speaking_priority"
      ) {
        break;
      }
      if (step.kind === "event") {
        appendEv(step.event);
      } else if (step.kind === "action") {
        appendEv({
          type: "werewolf.action_accepted",
          payload: {
            ...step.request,
            decision: werewolfFallback(cur, step.request),
            fallback: "provider_unavailable",
          },
        });
      } else {
        break;
      }
    }

    for (const ev of events) {
      await db.insert(schema.werewolfEvents).values({
        gameId,
        sequence: ev.sequence,
        event: ev,
      });
    }

    let queryEmbedCallCount = 0;
    const workingEmbedClient = {
      models: {
        embedContent: async (req: { contents: string[]; config?: { taskType?: string } }) => {
          if (req.config?.taskType === "RETRIEVAL_QUERY") queryEmbedCallCount += 1;
          return {
            embeddings: req.contents.map((c) => ({
              values:
                req.config?.taskType === "RETRIEVAL_QUERY" || c.includes("FROZEN_SEMANTIC_QUOTE")
                  ? semanticAxisVector(44)
                  : semanticAxisVector(3),
              statistics: { tokenCount: 15 },
            })),
          };
        },
      },
    } as unknown as NonNullable<GeminiMemoryEmbedderOptions["client"]>;

    await indexWerewolfDialogueEvents({
      db,
      gameId,
      ownerEpoch,
      events,
      embedder: createHouseGameMemoryEmbedder({
        db,
        gameId,
        ownerEpoch,
        round: 0,
        phase: "INTRODUCTION",
        apiKey: "stub-key",
        client: workingEmbedClient,
      }),
    });

    const dayStep = nextWerewolfStep(cur);
    if (dayStep.kind !== "action") throw new Error("Expected Day 1 action step");
    const actionSlot = cur.sequence + 1;
    const observation = observeWerewolf(cur, dayStep.request.actorId);
    await db.insert(schema.werewolfTurns).values({
      gameId,
      sequence: actionSlot,
      request: dayStep.request,
      observationHash: sha256StableJson(observation),
    });

    const roster = wwPlayers.map((p) => ({ id: p.id, name: p.name }));
    const reservedHashes = new Map<number, string>();
    let failFirstHttpAttempt = true;

    const entry = modelCatalogEntryById("katana:glm-5-2")!;
    const makeWerewolfAgent = (embedClient: NonNullable<GeminiMemoryEmbedderOptions["client"]>) => {
      const llmClient = new OpenAICtor({
        apiKey: "test-key",
        baseURL: "https://example.invalid/v1",
        maxRetries: 0,
        fetch: async () => {
          if (failFirstHttpAttempt) {
            failFirstHttpAttempt = false;
            return new Response(
              JSON.stringify({ error: { message: "503 Service Unavailable" } }),
              { status: 503, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              id: "ww-freeze-ok",
              choices: [
                {
                  index: 0,
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    content: JSON.stringify({
                      thinking: "pass",
                      text: null,
                      cue: null,
                      recipientId: null,
                      replyToContributionId: null,
                      posture: null,
                      tacticalNote: null,
                      beliefUpdates: [],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 150, completion_tokens: 20, total_tokens: 170 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });

      return new WerewolfModelAgent({
        runtimes: [
          {
            adapter: createProviderAdapter("katana", llmClient),
            catalogId: entry.id,
            providerProfileId: "katana",
            modelId: entry.modelId,
            modelCapabilities: entry.capabilities,
            reasoningPolicy: "low",
            position: 0,
            role: "primary",
          },
        ],
        ownerEpoch,
        hooks: {
          onReserve: (intent) => {
            if (!intent.context) return;
            const prev = reservedHashes.get(actionSlot);
            if (prev !== undefined && prev !== intent.context.sourceHash) {
              throw new ContextSourceConflictError([prev], intent.context.sourceHash);
            }
            reservedHashes.set(actionSlot, intent.context.sourceHash);
          },
        },
        v2Engine: {
          enabled: true,
          seatToolsEnabled: false,
          resolveTurnRecall: ({ actionSlot: slot, actorId, currentDay, query, signal }) =>
            resolveWerewolfTurnRecall({
              db,
              gameId,
              ownerEpoch,
              roster,
              actionSlot: slot,
              actorId,
              currentDay,
              query,
              embedder: createHouseGameMemoryEmbedder({
                db,
                gameId,
                ownerEpoch,
                round: currentDay,
                phase: "TURN_RECALL",
                coordinateKey: `test-recall:${slot}`,
                apiKey: "stub-key",
                client: embedClient,
              }),
              signal,
            }),
        },
      });
    };

    // Attempt 1: computes recall via workingEmbedClient, freezes sequences on werewolf_turns, locks contextSourceHash, then fails HTTP 503!
    const agent1 = makeWerewolfAgent(workingEmbedClient);
    // Use maxAttempts=1 behaviour by exhausting 3 quick 503s on agent1:
    failFirstHttpAttempt = false;
    let firstAttemptCalls = 0;
    const failingHttpAgent = new WerewolfModelAgent({
      runtimes: [
        {
          adapter: createProviderAdapter(
            "katana",
            new OpenAICtor({
              apiKey: "test-key",
              baseURL: "https://example.invalid/v1",
              maxRetries: 0,
              fetch: async () => {
                firstAttemptCalls += 1;
                return new Response(JSON.stringify({ error: { message: "503" } }), {
                  status: 503,
                  headers: { "content-type": "application/json" },
                });
              },
            }),
          ),
          catalogId: entry.id,
          providerProfileId: "katana",
          modelId: entry.modelId,
          modelCapabilities: entry.capabilities,
          reasoningPolicy: "low",
          position: 0,
          role: "primary",
        },
      ],
      ownerEpoch,
      hooks: {
        onReserve: (intent) => {
          if (!intent.context) return;
          const prev = reservedHashes.get(actionSlot);
          if (prev !== undefined && prev !== intent.context.sourceHash) {
            throw new ContextSourceConflictError([prev], intent.context.sourceHash);
          }
          reservedHashes.set(actionSlot, intent.context.sourceHash);
        },
      },
      v2Engine: {
        enabled: true,
        seatToolsEnabled: false,
        resolveTurnRecall: ({ actionSlot: slot, actorId, currentDay, query, signal }) =>
          resolveWerewolfTurnRecall({
            db,
            gameId,
            ownerEpoch,
            roster,
            actionSlot: slot,
            actorId,
            currentDay,
            query,
            embedder: createHouseGameMemoryEmbedder({
              db,
              gameId,
              ownerEpoch,
              round: currentDay,
              phase: "TURN_RECALL",
              coordinateKey: `test-recall:${slot}`,
              apiKey: "stub-key",
              client: workingEmbedClient,
            }),
            signal,
          }),
      },
    });
    void agent1;

    await expect(
      failingHttpAgent.decide({
        gameId,
        actionSlot,
        request: dayStep.request,
        observation,
      }),
    ).rejects.toThrow();
    expect(firstAttemptCalls).toBeGreaterThan(0);
    expect(queryEmbedCallCount).toBe(1);
    expect(reservedHashes.has(actionSlot)).toBe(true);

    const [persistedTurn] = await db
      .select()
      .from(schema.werewolfTurns)
      .where(eq(schema.werewolfTurns.gameId, gameId));
    expect(persistedTurn?.recalledMode).toBe("external");
    expect((persistedTurn?.recalledEventSequences ?? []).length).toBeGreaterThan(0);

    // Attempt 2 (simulating process restart): Gemini embedding API is completely down (throws 503) AND game_memory_index is wiped!
    // Frozen `werewolf_turns.recalled_event_sequences` MUST still rebuild the exact same prompt & contextSourceHash with ZERO embed calls!
    await db.delete(schema.gameMemoryIndex).where(eq(schema.gameMemoryIndex.gameId, gameId));
    const brokenEmbedClient = {
      models: {
        embedContent: async () => {
          queryEmbedCallCount += 1;
          throw new Error("503 Gemini Embeddings Down");
        },
      },
    } as unknown as NonNullable<GeminiMemoryEmbedderOptions["client"]>;

    const resumedAgent = makeWerewolfAgent(brokenEmbedClient);
    const decision = await resumedAgent.decide({
      gameId,
      actionSlot,
      request: dayStep.request,
      observation,
    });
    expect(decision.kind).toBe("conversation");
    // Zero new query embedding calls occurred on restart!
    expect(queryEmbedCallCount).toBe(1);
  });

  test("enforces local task and evaluation budgets on createHouseGameMemoryEmbedder before dispatching Gemini requests", async () => {
    const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const gameId = "gmi-embed-budget-1";
    await insertGame(db, { id: gameId, slug: gameId, status: "in_progress" });

    const dir = await mkdtemp(join(tmpdir(), "house-embed-budget-"));
    try {
      const taskLedgerPath = join(dir, "task-ledger.json");
      const evalLedgerPath = join(dir, "eval-ledger.json");
      await writeFile(
        taskLedgerPath,
        JSON.stringify({
          version: 1,
          limits: {
            openaiUsd: 10,
            katanaCredits: 0,
            xaiUsd: 0,
            metaUsd: 0,
            anthropicUsd: 0,
            googleUsd: 0,
          },
          prior: {
            openaiUsd: 0,
            katanaCredits: 0,
            xaiUsd: 0,
            metaUsd: 0,
            anthropicUsd: 0,
            googleUsd: 0,
          },
          allowedGameIds: [gameId],
          entries: [],
        }),
      );

      let sdkCalls = 0;
      const stubClient = {
        models: {
          embedContent: async () => {
            sdkCalls += 1;
            const values = new Array(256).fill(0);
            values[0] = 1;
            return { embeddings: [{ values, statistics: { tokenCount: 500 } }] };
          },
        },
      } as unknown as NonNullable<GeminiMemoryEmbedderOptions["client"]>;

      // 1. googleUsd: 0 blocks SDK call before dispatch and writes zero DB spend rows
      const zeroGoogleEmbedder = createHouseGameMemoryEmbedder({
        db,
        gameId,
        round: 1,
        phase: "LOBBY",
        coordinateKey: "budget-zero-google",
        apiKey: "stub-key",
        client: stubClient,
        env: { INFLUENCE_LOCAL_TASK_BUDGET: taskLedgerPath },
      });
      const blocked = await zeroGoogleEmbedder.embedBatch(["secret alliance pact"], "document");
      expect(sdkCalls).toBe(0);
      expect(blocked.vectors).toEqual([null]);
      expect(blocked.degradedReason).toContain("googleUsd allowance exhausted");

      const zeroSpendRows = await db
        .select()
        .from(schema.gameProviderSpendEntries)
        .where(eq(schema.gameProviderSpendEntries.gameId, gameId));
      expect(zeroSpendRows).toHaveLength(0);

      // 2. Funded googleUsd + INFLUENCE_EVALUATION_BUDGET_USD reserves, dispatches, and settles both ledgers + Postgres
      await writeFile(
        taskLedgerPath,
        JSON.stringify({
          version: 1,
          limits: {
            openaiUsd: 10,
            katanaCredits: 0,
            xaiUsd: 0,
            metaUsd: 0,
            anthropicUsd: 0,
            googleUsd: 1,
          },
          prior: {
            openaiUsd: 0,
            katanaCredits: 0,
            xaiUsd: 0,
            metaUsd: 0,
            anthropicUsd: 0,
            googleUsd: 0,
          },
          allowedGameIds: [gameId],
          entries: [],
        }),
      );

      const fundedEmbedder = createHouseGameMemoryEmbedder({
        db,
        gameId,
        round: 1,
        phase: "LOBBY",
        coordinateKey: "budget-funded-google",
        apiKey: "stub-key",
        client: stubClient,
        env: {
          INFLUENCE_LOCAL_TASK_BUDGET: taskLedgerPath,
          INFLUENCE_EVALUATION_BUDGET_LEDGER: evalLedgerPath,
          INFLUENCE_EVALUATION_BUDGET_USD: "0.50",
        },
      });
      const funded = await fundedEmbedder.embedBatch(["secret alliance pact"], "document");
      expect(sdkCalls).toBe(1);
      expect(funded.vectors[0]?.[0]).toBe(1);

      const taskLedger = JSON.parse(await readFile(taskLedgerPath, "utf8"));
      expect(taskLedger.entries).toHaveLength(1);
      expect(taskLedger.entries[0]).toMatchObject({
        currency: "googleUsd",
        state: "settled",
      });

      const evalLedger = JSON.parse(await readFile(evalLedgerPath, "utf8"));
      expect(evalLedger.entries).toHaveLength(1);
      expect(evalLedger.entries[0]).toMatchObject({
        catalogId: "google:gemini-embedding-2",
        status: "settled",
      });

      const dbSpendRows = await db
        .select()
        .from(schema.gameProviderSpendEntries)
        .where(eq(schema.gameProviderSpendEntries.gameId, gameId));
      expect(dbSpendRows).toHaveLength(1);
      expect(dbSpendRows[0]?.promptTokens).toBe(500);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("filters Werewolf historical recall to round < currentDay before ranking and limit truncation", async () => {
    const { nextWerewolfStep, werewolfFallback } = await import("@influence/engine/werewolf");
    const gameId = crypto.randomUUID();
    const ownerEpoch = `epoch-${crypto.randomUUID()}`;
    await insertGame(db, { id: gameId, slug: gameId, status: "in_progress" });
    await db
      .update(schema.games)
      .set({ gameKind: "werewolf", gameKernel: null })
      .where(eq(schema.games.id, gameId));
    await insertOwner(db, gameId, { ownerEpoch });

    const wwPlayers = [
      { id: "ww-h0", name: "Atlas", personality: "Calm", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-h1", name: "Mira", personality: "Warm", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-h2", name: "Vera", personality: "Sharp", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-h3", name: "Sage", personality: "Quiet", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-h4", name: "Kael", personality: "Bold", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-h5", name: "Lyra", personality: "Alert", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-h6", name: "Jace", personality: "Direct", backstory: "", strategy: "", avatarUrl: null },
      { id: "ww-h7", name: "Wren", personality: "Patient", backstory: "", strategy: "", avatarUrl: null },
    ];
    const roster = wwPlayers.map((p) => ({ id: p.id, name: p.name }));
    const offlineEmbedder = new GeminiMemoryEmbedder({ apiKey: "" });

    const start = startWerewolf(gameId, wwPlayers, werewolfConfig("two_wolves"), "ww-hist-limit-seed");
    let cur = replayWerewolf([start]);
    const events: WerewolfEvent[] = [start];
    const appendEv = (data: Parameters<typeof werewolfEvent>[1]) => {
      const ev = werewolfEvent(cur, data);
      events.push(ev);
      cur = replayWerewolf(events);
    };

    // Day 0: Mira utters 1 historical public quote
    for (const id of cur.aliveIds) {
      appendEv({
        type: "werewolf.action_accepted",
        payload: {
          actorId: id,
          action: "introduce",
          legalTargetIds: [],
          decision: {
            kind: "speech",
            text:
              id === "ww-h1"
                ? "DAY0_HISTORICAL_CLAIM: Mira claims seer and clears Vera."
                : null,
            cue: null,
          },
          fallback: null,
        },
      });
    }

    // Advance into Day 1 discussion and emit 10 higher-scoring Day 1 speeches (> limit: 8)
    let day1Speeches = 0;
    while (day1Speeches < 10) {
      const step = nextWerewolfStep(cur);
      if (step.kind === "event") {
        appendEv(step.event);
      } else if (step.kind === "action") {
        if (cur.day === 1 && cur.phase === "day" && step.request.action === "conversation") {
          day1Speeches += 1;
          appendEv({
            type: "werewolf.action_accepted",
            payload: {
              ...step.request,
              decision: {
                kind: "conversation",
                text: `DAY1_CHATTER_${day1Speeches}: Mira seer claim suspect vote Mira seer claim.`,
                cue: null,
                recipientId: null,
                replyToContributionId: null,
              },
              fallback: null,
            },
          });
        } else {
          appendEv({
            type: "werewolf.action_accepted",
            payload: {
              ...step.request,
              decision: werewolfFallback(cur, step.request),
              fallback: "provider_unavailable",
            },
          });
        }
      } else {
        break;
      }
    }

    for (const ev of events) {
      await db.insert(schema.werewolfEvents).values({
        gameId,
        sequence: ev.sequence,
        event: ev,
      });
    }

    await indexWerewolfDialogueEvents({
      db,
      gameId,
      ownerEpoch,
      events,
      embedder: offlineEmbedder,
    });

    const recalled = await resolveWerewolfTurnRecall({
      db,
      gameId,
      ownerEpoch,
      actionSlot: cur.sequence + 1,
      actorId: "ww-h0",
      currentDay: 1,
      roster,
      query: {
        actorId: "ww-h0",
        queryText: "Mira seer claim suspect vote",
        filterScopes: ["public"],
        maxRoundExclusive: 1,
        limit: 8,
      },
      embedder: offlineEmbedder,
    });

    expect(recalled).toBeDefined();
    expect(recalled).toHaveLength(1);
    expect(recalled![0]!.round).toBe(0);
    expect(recalled![0]!.dialogueText).toContain("DAY0_HISTORICAL_CLAIM");
  });
});
