import { beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import {
  GeminiMemoryEmbedder,
  MEMORY_EMBEDDING_DIMENSIONS,
  Phase,
  type GeminiMemoryEmbedderOptions,
  type TranscriptEntry,
} from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import {
  createHouseGameMemoryEmbedder,
  indexGameDialogueEntries,
  loadGameMemoryEmbeddingsBySequence,
  purgeGameMemoryIndex,
  searchGameMemoryIndex,
} from "../services/game-memory-index.js";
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
});
