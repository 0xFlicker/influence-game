import { describe, expect, test } from "bun:test";
import type { GoogleGenAI } from "@google/genai";
import { ContextBuilder } from "../context-builder";
import { defaultRecallPlanCompiler } from "../context-recall-plan";
import { GameState } from "../game-state";
import { TranscriptLogger } from "../transcript-logger";
import {
  extractSeatMemoryRecord,
  GeminiMemoryEmbedder,
  InMemorySeatMemoryIndex,
  isSeatAuthorizedForRecord,
  MEMORY_EMBEDDING_DIMENSIONS,
  MEMORY_EMBEDDING_MODEL,
  MemoryReceiptPersistenceError,
  type MemoryEmbeddingReceipt,
} from "../seat-memory-index";
import type { TranscriptEntry } from "../game-runner.types";
import { Phase, type UUID } from "../types";

const ROSTER = [
  { id: "atlas", name: "Atlas" },
  { id: "echo", name: "Echo" },
  { id: "mira", name: "Mira" },
  { id: "nyx", name: "Nyx" },
] as const;

function basisVector(axis: number, secondaryAxis?: number): number[] {
  const vec = new Array<number>(MEMORY_EMBEDDING_DIMENSIONS).fill(0);
  vec[axis] = 1;
  if (secondaryAxis !== undefined) {
    vec[secondaryAxis] = 0.5;
  }
  const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0));
  return vec.map((v) => v / norm);
}

describe("SeatMemoryIndex & GeminiMemoryEmbedder", () => {
  test("enforces fail-closed seat visibility across public, mingle, and huddle scopes without foreign IDF leakage", () => {
    const entries: TranscriptEntry[] = [
      {
        entrySequence: 1,
        round: 1,
        phase: Phase.LOBBY,
        timestamp: 1_000,
        from: "Atlas",
        speakerPlayerId: "atlas",
        audiencePlayerIds: [],
        scope: "public",
        text: "Everyone should watch how the votes land tonight.",
      },
      {
        entrySequence: 2,
        round: 1,
        phase: Phase.MINGLE,
        timestamp: 2_000,
        from: "Atlas",
        speakerPlayerId: "atlas",
        to: ["Mira"],
        audiencePlayerIds: ["mira"],
        scope: "mingle",
        text: "Mira, obsidian shield pact between just the two of us.",
      },
      {
        entrySequence: 3,
        round: 1,
        phase: Phase.PRE_VOTE_HUDDLE,
        timestamp: 3_000,
        from: "Echo",
        speakerPlayerId: "echo",
        to: ["Nyx"],
        audiencePlayerIds: ["echo", "nyx"],
        dialogueContext: {
          version: 1,
          sessionId: "huddle-1",
          sessionAudiencePlayerIds: ["echo", "nyx"],
        },
        scope: "huddle",
        text: "Nyx, obsidian blindside against Atlas after council.",
      },
      // Malformed private entry missing normalized audiencePlayerIds must fail closed on extraction
      {
        entrySequence: 4,
        round: 1,
        phase: Phase.MINGLE,
        timestamp: 4_000,
        from: "Atlas",
        speakerPlayerId: "atlas",
        scope: "mingle",
        text: "Unscoped secret leak.",
      },
    ];

    expect(extractSeatMemoryRecord(entries[3]!, ROSTER)).toBeNull();

    const index = new InMemorySeatMemoryIndex(ROSTER);
    index.ingestEntries(entries);
    expect(index.size).toBe(3);

    // Nyx cannot see Atlas+Mira's private mingle (#2), only public (#1) and Echo+Nyx huddle (#3)
    const nyxResults = index.search({
      actorId: "nyx",
      queryText: "obsidian",
      limit: 10,
    });
    expect(nyxResults.map((r) => r.entrySequence)).toEqual([3]);

    // Mira sees Atlas+Mira's private mingle (#2) and never sees Echo+Nyx's huddle (#3)
    const miraResults = index.search({
      actorId: "mira",
      queryText: "obsidian",
      limit: 10,
    });
    expect(miraResults.map((r) => r.entrySequence)).toEqual([2]);

    // Unrelated words spoken by Mira do not contaminate lexical tokens with speaker label "mira"
    const publicUnrelated: TranscriptEntry = {
      entrySequence: 5,
      round: 1,
      phase: Phase.LOBBY,
      timestamp: 5_000,
      from: "Mira",
      scope: "public",
      text: "Zebra xylophone quasar.",
    };
    const rec = extractSeatMemoryRecord(publicUnrelated, ROSTER)!;
    expect(isSeatAuthorizedForRecord(rec, "atlas")).toBe(true);
    expect(rec.lexicalTerms).not.toContain("mira");
  });

  test("hybrid IDF Okapi BM25 + dense vector RRF beats multi-name small talk and retrieves zero-overlap paraphrases", () => {
    const entries: TranscriptEntry[] = [
      {
        entrySequence: 1,
        round: 1,
        phase: Phase.LOBBY,
        timestamp: 1_000,
        from: "Echo",
        speakerPlayerId: "echo",
        audiencePlayerIds: [],
        scope: "public",
        text: "Good morning Atlas, Echo, Mira, and Nyx! Nice room today Atlas and Mira!",
      },
      {
        entrySequence: 2,
        round: 1,
        phase: Phase.MINGLE,
        timestamp: 2_000,
        from: "Atlas",
        speakerPlayerId: "atlas",
        to: ["Mira"],
        audiencePlayerIds: ["mira"],
        scope: "mingle",
        text: "I will use my save protection shield on you if Echo nominates you.",
      },
      {
        entrySequence: 3,
        round: 2,
        phase: Phase.MINGLE,
        timestamp: 3_000,
        from: "Nyx",
        speakerPlayerId: "nyx",
        to: ["Mira"],
        audiencePlayerIds: ["mira"],
        scope: "mingle",
        // Zero lexical overlap with "vote council immunity promise"
        text: "You are untouchable at the chopping block tonight; my hand stays off your lantern.",
      },
    ];

    const embeddings = new Map<number, readonly number[]>([
      [1, basisVector(0)],
      [2, basisVector(1, 2)],
      [3, basisVector(2)], // Semantically aligned with protection/immunity query on axis 2
    ]);

    const index = new InMemorySeatMemoryIndex(ROSTER);
    index.ingestEntries(entries, embeddings);

    // 1. Lexical + tactical salience beats 4-name small talk (#1)
    const lexicalRanked = index.search({
      actorId: "mira",
      queryText: "Atlas Mira protection nominates",
      priorityPlayerIds: ["atlas", "echo"],
      limit: 3,
    });
    expect(lexicalRanked[0]!.entrySequence).toBe(2);

    // 2. Pure semantic vector match surfaces #3 despite zero shared words
    const semanticRanked = index.search({
      actorId: "mira",
      queryText: "immunity promise council vote",
      queryEmbedding: basisVector(2),
      limit: 3,
    });
    expect(semanticRanked[0]!.entrySequence).toBe(3);
    expect(semanticRanked[0]!.bm25Score).toBe(0);
    expect(semanticRanked[0]!.vectorSimilarity).toBeGreaterThan(0.99);
  });

  test("GeminiMemoryEmbedder normalizes 256d vectors, emits cost receipts, and degrades non-fatally when unconfigured or offline", async () => {
    // Unconfigured fallback
    const unconfigured = new GeminiMemoryEmbedder({ apiKey: "" });
    expect(unconfigured.isConfigured).toBe(false);
    const emptyBatch = await unconfigured.embedBatch(["hello world"], "document");
    expect(emptyBatch.degradedReason).toBe("unconfigured");
    expect(emptyBatch.vectors).toEqual([null]);

    // Configured stub client success + receipt verification
    const receipts: MemoryEmbeddingReceipt[] = [];
    let capturedTaskType: string | undefined;
    let capturedDim: number | undefined;
    const rawValues = new Array<number>(MEMORY_EMBEDDING_DIMENSIONS).fill(0);
    rawValues[0] = 3;
    rawValues[1] = 4; // L2 norm = 5 -> normalized [0.6, 0.8, 0, ...]

    const mockClient = {
      models: {
        embedContent: async (params: {
          model: string;
          contents: string[];
          config?: { outputDimensionality?: number; taskType?: string };
        }) => {
          capturedTaskType = params.config?.taskType;
          capturedDim = params.config?.outputDimensionality;
          return {
            embeddings: [
              {
                values: rawValues,
                statistics: { tokenCount: 14 },
              },
            ],
          };
        },
      },
    } as unknown as GoogleGenAI;

    const configured = new GeminiMemoryEmbedder({
      client: mockClient,
      onReceipt: (r) => {
        receipts.push(r);
      },
    });
    expect(configured.isConfigured).toBe(true);
    const okBatch = await configured.embedBatch(["protect Mira at tribunal"], "query");
    expect(capturedTaskType).toBe("RETRIEVAL_QUERY");
    expect(capturedDim).toBe(256);
    expect(okBatch.model).toBe(MEMORY_EMBEDDING_MODEL);
    expect(okBatch.usage.promptTokens).toBe(14);
    expect(okBatch.usage.tokenCountSource).toBe("provider_reported");
    expect(okBatch.vectors[0]?.[0]).toBeCloseTo(0.6, 5);
    expect(okBatch.vectors[0]?.[1]).toBeCloseTo(0.8, 5);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.outcome).toBe("usable");

    // Offline / provider rejection degrades cleanly without throwing
    const failingClient = {
      models: {
        embedContent: async () => {
          throw new Error("503 Service Unavailable");
        },
      },
    } as unknown as GoogleGenAI;
    const errorReceipts: MemoryEmbeddingReceipt[] = [];
    const failing = new GeminiMemoryEmbedder({
      client: failingClient,
      onReceipt: (r) => {
        errorReceipts.push(r);
      },
    });
    const failedBatch = await failing.embedBatch(["fallback test"], "document");
    expect(failedBatch.degradedReason).toContain("503 Service Unavailable");
    expect(failedBatch.vectors).toEqual([null]);
    expect(errorReceipts).toHaveLength(1);
    expect(errorReceipts[0]?.outcome).toBe("failed");

    // Local receipt-persistence failure MUST throw MemoryReceiptPersistenceError (never degrade to [null])
    const receiptFailSuccess = new GeminiMemoryEmbedder({
      client: mockClient,
      onReceipt: async () => {
        throw new Error("spend ledger write ECONNRESET");
      },
    });
    await expect(
      receiptFailSuccess.embedBatch(["protect Mira"], "query"),
    ).rejects.toBeInstanceOf(MemoryReceiptPersistenceError);

    const receiptFailAfterProviderError = new GeminiMemoryEmbedder({
      client: failingClient,
      onReceipt: async () => {
        throw new Error("spend ledger write ECONNRESET");
      },
    });
    await expect(
      receiptFailAfterProviderError.embedBatch(["protect Mira"], "document"),
    ).rejects.toBeInstanceOf(MemoryReceiptPersistenceError);
  });

  test("ContextBuilder compiles hybrid vector recall and delivers non-starved recall on Endgame & Round 2+ turns", () => {
    const state = new GameState(
      ROSTER.map((p) => ({ id: p.id, name: p.name })),
      { gameId: "game-hybrid-ctx" },
    );
    state.startRound(); // Round 1
    const logger = new TranscriptLogger(state);

    // Seed a foreign Mingle line FIRST (entrySequence=1) so Mira's actor-local numbering shifts!
    logger.logMingleMessage("echo", ["nyx"], "Secret Echo-Nyx chatter that Mira cannot see.");
    // Seed Mira's early Round 1 private mingle commitment (canonical entrySequence=2 -> Mira's local #1)
    logger.logMingleMessage("atlas", ["mira"], "My shield stays over your head when blades come out.");
    // Add 14 filler public lines so entry #2 ages out of the 8-line recentTranscript tail
    for (let i = 0; i < 14; i++) {
      logger.logPublic("echo", `General house chatter item ${i}`, Phase.LOBBY);
    }

    state.startRound(); // Round 2
    const mingleInbox = new Map<UUID, Array<{ from: string; text: string }>>();
    const builder = new ContextBuilder(state, logger, mingleInbox, 4);

    const embeddings = new Map<number, readonly number[]>([
      [1, basisVector(19)], // Foreign Echo-Nyx vector
      [2, basisVector(7)],  // Canonical entrySequence=2 -> Mira's private promise
    ]);
    builder.setMemoryEmbeddings(embeddings);
    builder.setActorQueryEmbedding("mira", basisVector(7));

    // Endgame PLEA turn (previously starved to maxEntries: 0 under ordinary_speech!)
    const pleaCtx = builder.buildPhaseContextForAgentCall({
      agentId: "mira",
      phase: Phase.PLEA,
      promptClass: "strategic_decision",
    });

    expect(defaultRecallPlanCompiler.policyDigest).toBe("compileRecallPlan/v2-hybrid-rrf");
    expect(pleaCtx.recallPlan?.receipt.promptClass).toBe("strategic_decision");
    expect(pleaCtx.recallPlan?.budget.historyBudgetChars).toBeGreaterThan(0);
    const historyEvidence = pleaCtx.recallPlan?.history.dialogueEvidence ?? [];
    expect(
      historyEvidence.some((e) => e.dialogueText.includes("shield stays over your head")),
    ).toBe(true);
    // Actor-local sequence numbering has no foreign gap (starts at 1 for Mira)
    expect(historyEvidence[0]?.entrySequence).toBe(1);
  });
});
