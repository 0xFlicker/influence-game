/**
 * Seat-authorized Hybrid Memory Index (Dense Vectors + IDF-Weighted BM25 + Entity/Round Facets).
 *
 * Enforces hard seat-visibility boundaries BEFORE corpus statistics, lexical scoring,
 * or cosine similarity so foreign private Mingle rooms and Huddles never leak content,
 * scores, or IDF weights.
 */

import { GoogleGenAI } from "@google/genai";
import {
  GEMINI_WIF_SENTINEL_API_KEY,
  createGeminiOidcFetch,
  resolveGeminiOidcConfig,
} from "./aws-oidc-auth";
import type { ModelRateCard } from "./model-route-metadata";
import type { Phase, UUID } from "./types";
import type { TranscriptEntry } from "./game-runner.types";

export const MEMORY_EMBEDDING_MODEL = "gemini-embedding-2" as const;
export const MEMORY_EMBEDDING_CATALOG_ID = `google:${MEMORY_EMBEDDING_MODEL}` as const;
export const MEMORY_EMBEDDING_DIMENSIONS = 256 as const;

/** Published Paid-Tier Google Developer API rate card for gemini-embedding-2 ($0.20 / 1M input tokens). */
export const GEMINI_EMBEDDING_2_RATE_CARD: ModelRateCard = Object.freeze({
  version: "2026-12-03",
  catalogId: MEMORY_EMBEDDING_CATALOG_ID,
  serviceTier: "standard",
  source: "https://ai.google.dev/gemini-api/docs/pricing",
  rates: Object.freeze({
    inputPer1M: 0.20,
    cachedInputPer1M: 0.20,
    outputPer1M: 0,
  }),
});

export type SeatMemoryDialogueScope = "public" | "mingle" | "huddle";

export interface SeatMemoryRosterPlayer {
  readonly id: UUID;
  readonly name: string;
}

export interface SeatMemoryRecord {
  readonly entrySequence: number;
  readonly round: number;
  readonly phase: Phase;
  readonly scope: SeatMemoryDialogueScope;
  readonly speakerPlayerId: UUID | null;
  readonly speakerLabel: string;
  readonly dialogueText: string;
  /** Null for public dialogue; immutable participant snapshot for mingle/huddle. */
  readonly audiencePlayerIds: readonly UUID[] | null;
  readonly mentionedPlayerIds: readonly UUID[];
  readonly lexicalTerms: readonly string[];
  readonly embedding: readonly number[] | null;
}

export interface SeatMemorySearchQuery {
  /** Actor whose authorization lens must gate all candidates and IDF statistics. */
  readonly actorId: UUID;
  /** Free-text semantic/lexical query (e.g., active conversation + belief hypotheses or tool query). */
  readonly queryText: string;
  /** Optional precomputed query vector (256d L2-normalized); enables dense vector RRF lane. */
  readonly queryEmbedding?: readonly number[] | null;
  /** Optional current round for smooth recency bonus. */
  readonly currentRound?: number;
  /** Players currently sharing the room, huddle, nomination block, or target focus with actorId. */
  readonly priorityPlayerIds?: readonly UUID[];
  /** Optional roster player name stems damped in BM25 so 4-name greetings never beat tactical deals. */
  readonly entityNameTerms?: readonly string[];
  /** Optional hard filter: restrict to utterances spoken by this player ID. */
  readonly filterSpeakerPlayerId?: UUID;
  /** Optional hard filter: restrict to utterances mentioning at least one of these player IDs. */
  readonly filterMentionedPlayerIds?: readonly UUID[];
  /** Optional hard filter: restrict to a specific round. */
  readonly filterRound?: number;
  /** Optional hard filter: restrict to rounds strictly `< maxRoundExclusive` (e.g. completed prior days). */
  readonly maxRoundExclusive?: number;
  /** Optional hard filter: restrict to specific scopes. */
  readonly filterScopes?: readonly SeatMemoryDialogueScope[];
  /** Maximum ranked results to return (defaults to 24). */
  readonly limit?: number;
}

export interface ScoredSeatMemoryCandidate extends SeatMemoryRecord {
  readonly bm25Score: number;
  readonly vectorSimilarity: number | null;
  readonly facetScore: number;
  readonly rrfScore: number;
  readonly priorityInterlocutorMatch: boolean;
  readonly currentRoundMatch: boolean;
}

export type MemoryEmbeddingTask = "document" | "query";

export interface MemoryEmbeddingUsage {
  readonly promptTokens: number;
  readonly tokenCountSource: "provider_reported" | "estimated_chars";
  readonly latencyMs: number;
}

export interface MemoryEmbeddingReceipt {
  readonly ordinal: number;
  readonly model: string;
  readonly catalogId: string;
  readonly task: MemoryEmbeddingTask;
  readonly inputCount: number;
  readonly outcome: "usable" | "failed";
  readonly usage: MemoryEmbeddingUsage;
  readonly errorMessage?: string;
}

export interface MemoryEmbeddingDispatchIntent {
  readonly ordinal: number;
  readonly model: string;
  readonly catalogId: string;
  readonly task: MemoryEmbeddingTask;
  readonly texts: readonly string[];
}

export interface MemoryEmbedBatchResult {
  readonly vectors: Array<number[] | null>;
  readonly model: string;
  readonly usage: MemoryEmbeddingUsage;
  readonly degradedReason?: string;
}

export interface MemoryEmbedder {
  embedBatch(
    texts: readonly string[],
    task: MemoryEmbeddingTask,
    signal?: AbortSignal,
  ): Promise<MemoryEmbedBatchResult>;
}

export class EmbeddingBudgetAdmissionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "EmbeddingBudgetAdmissionError";
  }
}

/**
 * Thrown when a paid or attempted memory-embedding receipt fails local durable persistence.
 * Callers must stop further paid execution rather than treating persistence failure as provider degradation.
 */
export class MemoryReceiptPersistenceError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MemoryReceiptPersistenceError";
  }
}

// ---------------------------------------------------------------------------
// Tokenization, Salience & Entity Mention Extraction
// ---------------------------------------------------------------------------

const MEMORY_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "else", "when", "while",
  "of", "to", "for", "in", "on", "at", "by", "with", "from", "as", "is", "are",
  "was", "were", "be", "been", "being", "have", "has", "had", "do", "does", "did",
  "will", "would", "could", "should", "may", "might", "must", "shall", "can",
  "this", "that", "these", "those", "it", "its", "i", "me", "my", "we", "our",
  "you", "your", "he", "she", "they", "them", "their", "who", "what", "which",
  "not", "no", "yes", "so", "than", "too", "very", "just", "about", "into",
  "over", "after", "before", "out", "up", "down", "off", "again", "further",
  "once", "here", "there", "all", "each", "few", "more", "most", "other", "some",
  "such", "only", "own", "same", "both", "any", "how", "why", "now", "also",
  "get", "got", "let", "like", "make", "need", "still", "way", "well", "back",
  "even", "much", "really", "think", "know", "want", "going", "gonna", "yeah",
  "okay", "ok", "hey", "hi", "hello", "please", "thanks", "round", "phase",
  "player", "players", "game", "room",
]);

/** High-signal tactical commitment/betrayal stems that boost passive recall when lexical query is broad. */
const TACTICAL_SALIENCE_TERMS = new Set([
  "promise", "promised", "promises", "swear", "swore", "deal", "deals", "pact",
  "alliance", "ally", "allies", "trust", "trusted", "betray", "betrayed", "betrayal",
  "flip", "flipped", "flipping", "lie", "lied", "lying", "save", "saving",
  "protect", "protected", "protection", "shield", "shielded", "immunity",
  "target", "targeting", "targeted", "nominate", "nominat", "nomination",
  "expose", "exposed", "override", "bounce", "vulnerable", "safe", "parity",
  "tie", "tiebreak", "tiebreaker", "split", "splitting", "bloc", "commit",
  "committed", "commitment", "vote", "voting", "voted", "ballot", "eliminate",
  "blindside", "blindsided", "backstab", "swing", "majority",
  "exit", "snipe", "wolf", "wolves", "seer", "doctor", "claim", "claimed",
  "cover", "covering", "threat", "jury", "finalist", "plea", "accuse", "accused",
]);

/** Light suffix normalizer so "promised"/"promises"/"promise" and "voted"/"voting"/"vote" match in BM25. */
export function normalizeMemoryStem(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith("ies") && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith("ing") && token.length > 5) {
    const base = token.slice(0, -3);
    if (base.length >= 3 && base.at(-1) === base.at(-2)) return base.slice(0, -1);
    return base;
  }
  if (token.endsWith("ed") && token.length > 4) {
    const base = token.slice(0, -2);
    if (base.length >= 3 && base.at(-1) === base.at(-2)) return base.slice(0, -1);
    return base;
  }
  if (token.endsWith("es") && token.length > 4 && !token.endsWith("ses")) {
    return token.slice(0, -2);
  }
  if (token.endsWith("s") && !token.endsWith("ss") && token.length > 3) {
    return token.slice(0, -1);
  }
  return token;
}

export function tokenizeMemoryLexemes(text: string): string[] {
  const parts = text.toLowerCase().split(/[^a-z0-9]+/g);
  const out: string[] = [];
  for (const part of parts) {
    if (part.length < 2) continue;
    if (MEMORY_STOPWORDS.has(part)) continue;
    const stemmed = normalizeMemoryStem(part);
    if (stemmed.length < 2 || MEMORY_STOPWORDS.has(stemmed)) continue;
    out.push(stemmed);
  }
  return out;
}

/**
 * Format tokenized lexemes into a safe PostgreSQL tsvector literal (e.g. `'ally':1 'mira':2`).
 * Only `[a-z0-9]` tokens are emitted so SQL injection is impossible by construction.
 */
export function toPostgresTsVectorLiteral(text: string): string {
  const terms = tokenizeMemoryLexemes(text);
  if (terms.length === 0) return "";
  const positionsByTerm = new Map<string, number[]>();
  for (let i = 0; i < terms.length && i < 2048; i++) {
    const term = terms[i]!;
    if (!/^[a-z0-9]+$/.test(term)) continue;
    const list = positionsByTerm.get(term) ?? [];
    if (list.length < 32) list.push(i + 1);
    positionsByTerm.set(term, list);
  }
  return Array.from(positionsByTerm.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([term, positions]) => `'${term}':${positions.join(",")}`)
    .join(" ");
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Deterministic roster-name mention extractor (search index facet only, never game-state authority).
 */
export function extractMentionedPlayerIds(
  text: string,
  roster: readonly SeatMemoryRosterPlayer[],
): UUID[] {
  if (!text.trim() || roster.length === 0) return [];
  const mentioned: UUID[] = [];
  for (const player of roster) {
    const trimmed = player.name.trim();
    if (!trimmed) continue;
    const pattern = new RegExp(`\\b${escapeRegExp(trimmed)}\\b`, "i");
    if (pattern.test(text) && !mentioned.includes(player.id)) {
      mentioned.push(player.id);
    }
  }
  return mentioned;
}

// ---------------------------------------------------------------------------
// Vector Math
// ---------------------------------------------------------------------------

export function normalizeEmbeddingVector(
  raw: readonly number[] | null | undefined,
  expectedDimensions: number = MEMORY_EMBEDDING_DIMENSIONS,
): number[] | null {
  if (!Array.isArray(raw) || raw.length < expectedDimensions) return null;
  const slice = raw.slice(0, expectedDimensions);
  let sumSq = 0;
  for (let i = 0; i < expectedDimensions; i++) {
    const v = slice[i]!;
    if (typeof v !== "number" || !Number.isFinite(v)) return null;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm <= 1e-12) return null;
  return slice.map((v) => Number((v / norm).toFixed(6)));
}

export function cosineSimilarity(
  a: readonly number[] | null | undefined,
  b: readonly number[] | null | undefined,
): number | null {
  if (!a || !b || a.length === 0 || a.length !== b.length) return null;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom <= 1e-12) return null;
  return dot / denom;
}

// ---------------------------------------------------------------------------
// Authorization & Record Extraction
// ---------------------------------------------------------------------------

/**
 * Extract an indexable SeatMemoryRecord from a TranscriptEntry.
 * Fail-closed: excludes system/thinking/diary/whisper/house_summary and any private
 * row missing normalized speaker or audience snapshot metadata.
 */
export function extractSeatMemoryRecord(
  entry: TranscriptEntry,
  roster: readonly SeatMemoryRosterPlayer[],
  embedding: readonly number[] | null = null,
): SeatMemoryRecord | null {
  if (entry.dialogueKind === "house_summary" || entry.dialogueContext?.diaryHighlight) return null;
  if (entry.scope !== "public" && entry.scope !== "mingle" && entry.scope !== "huddle") {
    return null;
  }
  if (typeof entry.text !== "string" || entry.text.trim().length === 0) return null;
  if (
    typeof entry.entrySequence !== "number"
    || !Number.isInteger(entry.entrySequence)
    || entry.entrySequence < 1
  ) {
    return null;
  }

  const playerByName = new Map(
    roster.map((p) => [p.name.trim().toLowerCase(), p.id] as const),
  );
  const resolvedSpeakerId =
    (typeof entry.speakerPlayerId === "string" && entry.speakerPlayerId.length > 0
      ? entry.speakerPlayerId
      : null)
    ?? playerByName.get(entry.from.trim().toLowerCase())
    ?? null;

  let audiencePlayerIds: UUID[] | null = null;
  if (entry.scope === "mingle") {
    if (typeof entry.speakerPlayerId !== "string" || entry.speakerPlayerId.length === 0) {
      return null;
    }
    if (!Array.isArray(entry.audiencePlayerIds)) return null;
    const set = new Set<UUID>([entry.speakerPlayerId, ...entry.audiencePlayerIds]);
    audiencePlayerIds = [...set];
  } else if (entry.scope === "huddle") {
    const sessionAudience = entry.dialogueContext?.sessionAudiencePlayerIds;
    if (
      !entry.dialogueContext?.sessionId
      || typeof entry.speakerPlayerId !== "string"
      || entry.speakerPlayerId.length === 0
      || !Array.isArray(sessionAudience)
      || !sessionAudience.includes(entry.speakerPlayerId)
      || !Array.isArray(entry.audiencePlayerIds)
    ) {
      return null;
    }
    const allowed = new Set<UUID>(
      sessionAudience.filter((id) => entry.audiencePlayerIds!.includes(id)),
    );
    if (allowed.size === 0) return null;
    audiencePlayerIds = [...allowed];
  }

  const mentionedPlayerIds = extractMentionedPlayerIds(entry.text, roster);
  const lexicalTerms = tokenizeMemoryLexemes(entry.text);

  return {
    entrySequence: entry.entrySequence,
    round: entry.round,
    phase: entry.phase,
    scope: entry.scope,
    speakerPlayerId: resolvedSpeakerId,
    speakerLabel: entry.from,
    dialogueText: entry.text,
    audiencePlayerIds,
    mentionedPlayerIds,
    lexicalTerms,
    embedding: embedding ? normalizeEmbeddingVector(embedding) : null,
  };
}

/**
 * Hard seat-authorization check. Foreign Mingle rooms and Huddles fail closed.
 */
export function isSeatAuthorizedForRecord(
  record: Pick<SeatMemoryRecord, "scope" | "audiencePlayerIds">,
  actorId: UUID,
): boolean {
  if (record.scope === "public") return record.audiencePlayerIds === null;
  if (!Array.isArray(record.audiencePlayerIds) || record.audiencePlayerIds.length === 0) {
    return false;
  }
  return record.audiencePlayerIds.includes(actorId);
}

// ---------------------------------------------------------------------------
// Hybrid RRF Ranking (BM25 + Dense Cosine + Entity/Round/Scope Facets)
// ---------------------------------------------------------------------------

const RRF_K = 60;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const MIN_VECTOR_SIMILARITY_FLOOR = 0.18;

const WEIGHT_BM25_RRF = 1.0;
const WEIGHT_VECTOR_RRF = 1.15;
const WEIGHT_FACET_RRF = 0.85;

/**
 * Authorize, filter, and rank SeatMemoryRecords using Reciprocal Rank Fusion (RRF).
 * Corpus statistics (IDF, avgdl) are computed strictly within `actorId`'s authorized set.
 */
export function rankSeatMemoryCandidates(
  records: readonly SeatMemoryRecord[],
  query: SeatMemorySearchQuery,
): ScoredSeatMemoryCandidate[] {
  const authorized = records.filter((record) => isSeatAuthorizedForRecord(record, query.actorId));
  if (authorized.length === 0) return [];

  // Apply explicit hard filters (for tool calls such as search_memory({ speaker, round, scope }))
  const scopeSet = query.filterScopes?.length ? new Set(query.filterScopes) : null;
  const mentionFilterSet = query.filterMentionedPlayerIds?.length
    ? new Set(query.filterMentionedPlayerIds)
    : null;

  const filtered = authorized.filter((record) => {
    if (query.filterRound !== undefined && record.round !== query.filterRound) return false;
    if (query.maxRoundExclusive !== undefined && record.round >= query.maxRoundExclusive) {
      return false;
    }
    if (scopeSet && !scopeSet.has(record.scope)) return false;
    if (query.filterSpeakerPlayerId && record.speakerPlayerId !== query.filterSpeakerPlayerId) {
      return false;
    }
    if (
      mentionFilterSet
      && !record.mentionedPlayerIds.some((id) => mentionFilterSet.has(id))
    ) {
      return false;
    }
    return true;
  });

  if (filtered.length === 0) return [];

  // Build BM25 corpus stats over authorized candidates ONLY (no foreign IDF leakage)
  const docCount = authorized.length;
  let totalTerms = 0;
  const docFreq = new Map<string, number>();
  for (const record of authorized) {
    totalTerms += record.lexicalTerms.length;
    const unique = new Set(record.lexicalTerms);
    for (const term of unique) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }
  const avgDocLength = Math.max(1, totalTerms / docCount);

  const queryTerms = Array.from(new Set(tokenizeMemoryLexemes(query.queryText)));
  const entityTermSet = new Set(query.entityNameTerms ?? []);
  for (const record of authorized) {
    for (const stem of tokenizeMemoryLexemes(record.speakerLabel)) {
      entityTermSet.add(stem);
    }
  }
  const normalizedQueryVec = query.queryEmbedding
    ? normalizeEmbeddingVector(query.queryEmbedding)
    : null;
  const priorityIds = new Set(query.priorityPlayerIds ?? []);
  const hasExplicitFilters = Boolean(
    query.filterSpeakerPlayerId
    || query.filterMentionedPlayerIds?.length
    || query.filterRound !== undefined
    || query.filterScopes?.length,
  );

  type Intermediate = {
    record: SeatMemoryRecord;
    bm25Score: number;
    vectorSimilarity: number | null;
    facetScore: number;
    priorityInterlocutorMatch: boolean;
    currentRoundMatch: boolean;
  };

  const intermediates: Intermediate[] = [];

  for (const record of filtered) {
    // 1. BM25 score (IDF-weighted so ubiquitous player names get low weight, rare deals get high weight)
    let bm25Score = 0;
    if (queryTerms.length > 0 && record.lexicalTerms.length > 0) {
      const tfMap = new Map<string, number>();
      for (const t of record.lexicalTerms) {
        tfMap.set(t, (tfMap.get(t) ?? 0) + 1);
      }
      const docLen = record.lexicalTerms.length;
      for (const qTerm of queryTerms) {
        const tf = tfMap.get(qTerm) ?? 0;
        if (tf === 0) continue;
        const df = docFreq.get(qTerm) ?? 0;
        const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
        const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (docLen / avgDocLength));
        const termWeight = entityTermSet.has(qTerm) ? 0.35 : 1.0;
        bm25Score += termWeight * idf * ((tf * (BM25_K1 + 1)) / denom);
      }
    }

    // Tactical commitment salience bonus on content words so substantive promises beat small talk
    let salienceHits = 0;
    for (const term of record.lexicalTerms) {
      if (TACTICAL_SALIENCE_TERMS.has(term)) salienceHits += 1;
    }
    if (salienceHits > 0 && bm25Score > 0) {
      bm25Score += Math.min(0.6, salienceHits * 0.15);
    }

    // 2. Dense vector cosine similarity
    const rawCosine = normalizedQueryVec && record.embedding
      ? cosineSimilarity(normalizedQueryVec, record.embedding)
      : null;
    const vectorSimilarity =
      rawCosine !== null && rawCosine >= MIN_VECTOR_SIMILARITY_FLOOR ? rawCosine : null;

    // 3. Structured entity / room / recency facet score
    const speakerIsPriority = Boolean(
      record.speakerPlayerId && priorityIds.has(record.speakerPlayerId),
    );
    const mentionsPriority = record.mentionedPlayerIds.some((id) => priorityIds.has(id));
    const priorityInterlocutorMatch = speakerIsPriority || mentionsPriority;
    const currentRoundMatch =
      query.currentRound !== undefined && record.round === query.currentRound;

    let facetScore = 0;
    if (speakerIsPriority) facetScore += 3.0;
    if (mentionsPriority) facetScore += 2.0;
    // Private conversations with a current interlocutor carry higher strategic signal than public lobby chatter
    if ((record.scope === "mingle" || record.scope === "huddle") && priorityInterlocutorMatch) {
      facetScore += 2.5;
    } else if (record.scope === "huddle") {
      facetScore += 1.2;
    } else if (record.scope === "mingle") {
      facetScore += 0.6;
    }
    if (currentRoundMatch) {
      facetScore += 1.5;
    } else if (query.currentRound !== undefined && record.round < query.currentRound) {
      const roundsAgo = query.currentRound - record.round;
      facetScore += Math.max(0, 0.8 - roundsAgo * 0.15);
    }
    if (salienceHits > 0) {
      facetScore += Math.min(1.0, salienceHits * 0.25);
    }

    // Exclude completely unrelated zero-match items unless caller asked for explicit metadata facet browse
    if (bm25Score <= 0 && vectorSimilarity === null && !hasExplicitFilters) {
      continue;
    }

    intermediates.push({
      record,
      bm25Score,
      vectorSimilarity,
      facetScore,
      priorityInterlocutorMatch,
      currentRoundMatch,
    });
  }

  if (intermediates.length === 0) return [];

  // Rank lists for Reciprocal Rank Fusion
  const bm25Ranked = intermediates
    .filter((item) => item.bm25Score > 0)
    .sort((a, b) => b.bm25Score - a.bm25Score || b.record.entrySequence - a.record.entrySequence);
  const bm25RankBySeq = new Map<number, number>(
    bm25Ranked.map((item, index) => [item.record.entrySequence, index + 1]),
  );

  const vecRanked = intermediates
    .filter((item) => item.vectorSimilarity !== null)
    .sort(
      (a, b) =>
        (b.vectorSimilarity ?? -1) - (a.vectorSimilarity ?? -1)
        || b.record.entrySequence - a.record.entrySequence,
    );
  const vecRankBySeq = new Map<number, number>(
    vecRanked.map((item, index) => [item.record.entrySequence, index + 1]),
  );

  const facetRanked = intermediates
    .filter((item) => item.facetScore > 0)
    .sort((a, b) => b.facetScore - a.facetScore || b.record.entrySequence - a.record.entrySequence);
  const facetRankBySeq = new Map<number, number>(
    facetRanked.map((item, index) => [item.record.entrySequence, index + 1]),
  );

  const scored: ScoredSeatMemoryCandidate[] = intermediates.map((item) => {
    const seq = item.record.entrySequence;
    const bm25Rank = bm25RankBySeq.get(seq);
    const vecRank = vecRankBySeq.get(seq);
    const facetRank = facetRankBySeq.get(seq);

    let rrfScore = 0;
    if (bm25Rank !== undefined) rrfScore += WEIGHT_BM25_RRF / (RRF_K + bm25Rank);
    if (vecRank !== undefined) rrfScore += WEIGHT_VECTOR_RRF / (RRF_K + vecRank);
    if (facetRank !== undefined) rrfScore += WEIGHT_FACET_RRF / (RRF_K + facetRank);

    return {
      ...item.record,
      bm25Score: item.bm25Score,
      vectorSimilarity: item.vectorSimilarity,
      facetScore: item.facetScore,
      rrfScore,
      priorityInterlocutorMatch: item.priorityInterlocutorMatch,
      currentRoundMatch: item.currentRoundMatch,
    };
  });

  scored.sort((a, b) => {
    if (Math.abs(b.rrfScore - a.rrfScore) > 1e-9) return b.rrfScore - a.rrfScore;
    if ((b.vectorSimilarity ?? -1) !== (a.vectorSimilarity ?? -1)) {
      return (b.vectorSimilarity ?? -1) - (a.vectorSimilarity ?? -1);
    }
    if (b.bm25Score !== a.bm25Score) return b.bm25Score - a.bm25Score;
    return b.entrySequence - a.entrySequence;
  });

  const limit = Math.max(1, query.limit ?? 24);
  return scored.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Gemini Embedding Service (House Indexing Lane with Automatic Fallback)
// ---------------------------------------------------------------------------

export interface GeminiMemoryEmbedderOptions {
  readonly apiKey?: string;
  readonly client?: GoogleGenAI;
  readonly model?: string;
  readonly dimensions?: number;
  readonly beforeDispatch?: (intent: MemoryEmbeddingDispatchIntent) => void | Promise<void>;
  readonly onReceipt?: (receipt: MemoryEmbeddingReceipt) => void | Promise<void>;
}

export class GeminiMemoryEmbedder implements MemoryEmbedder {
  private readonly client: GoogleGenAI | null;
  private readonly model: string;
  private readonly dimensions: number;
  private readonly beforeDispatch?: (intent: MemoryEmbeddingDispatchIntent) => void | Promise<void>;
  private readonly onReceipt?: (receipt: MemoryEmbeddingReceipt) => void | Promise<void>;
  private callOrdinal = 0;

  constructor(options: GeminiMemoryEmbedderOptions = {}) {
    if (options.client) {
      this.client = options.client;
    } else if (options.apiKey !== undefined) {
      const trimmed = options.apiKey.trim();
      this.client = trimmed ? new GoogleGenAI({ vertexai: false, apiKey: trimmed }) : null;
    } else {
      const geminiOidc = resolveGeminiOidcConfig(process.env);
      if (geminiOidc) {
        this.client = new GoogleGenAI({
          vertexai: false,
          apiKey: GEMINI_WIF_SENTINEL_API_KEY,
          apiVersion: "v1beta",
          httpOptions: {
            baseUrl: "https://generativelanguage.googleapis.com",
            apiVersion: "v1beta",
            fetch: createGeminiOidcFetch(geminiOidc, fetch),
          },
        });
      } else {
        const resolvedKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? "";
        this.client = resolvedKey.trim()
          ? new GoogleGenAI({ vertexai: false, apiKey: resolvedKey.trim() })
          : null;
      }
    }
    this.model = options.model ?? MEMORY_EMBEDDING_MODEL;
    this.dimensions = options.dimensions ?? MEMORY_EMBEDDING_DIMENSIONS;
    this.beforeDispatch = options.beforeDispatch;
    this.onReceipt = options.onReceipt;
  }

  get isConfigured(): boolean {
    return this.client !== null;
  }

  async embedBatch(
    texts: readonly string[],
    task: MemoryEmbeddingTask,
    signal?: AbortSignal,
  ): Promise<MemoryEmbedBatchResult> {
    if (texts.length === 0) {
      return {
        vectors: [],
        model: this.model,
        usage: { promptTokens: 0, tokenCountSource: "estimated_chars", latencyMs: 0 },
      };
    }
    if (!this.client) {
      return {
        vectors: texts.map(() => null),
        model: this.model,
        usage: { promptTokens: 0, tokenCountSource: "estimated_chars", latencyMs: 0 },
        degradedReason: "unconfigured",
      };
    }

    const ordinal = ++this.callOrdinal;
    const catalogId = `google:${this.model}`;
    if (this.beforeDispatch) {
      try {
        await this.beforeDispatch({
          ordinal,
          model: this.model,
          catalogId,
          task,
          texts,
        });
      } catch (admissionError) {
        if (admissionError instanceof EmbeddingBudgetAdmissionError) {
          return {
            vectors: texts.map(() => null),
            model: this.model,
            usage: { promptTokens: 0, tokenCountSource: "estimated_chars", latencyMs: 0 },
            degradedReason: admissionError.message,
          };
        }
        if (admissionError instanceof MemoryReceiptPersistenceError || signal?.aborted) {
          throw admissionError;
        }
        throw new MemoryReceiptPersistenceError(
          `Failed memory embedding budget admission before dispatch: ${admissionError instanceof Error ? admissionError.message : String(admissionError)}`,
          { cause: admissionError },
        );
      }
    }

    const startedAt = Date.now();
    const estimatedCharsTokens = texts.reduce(
      (sum, text) => sum + Math.max(1, Math.ceil(text.length / 4)),
      0,
    );

    try {
      const response = await this.client.models.embedContent({
        model: this.model,
        contents: [...texts],
        config: {
          outputDimensionality: this.dimensions,
          taskType: task === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT",
          ...(signal && { abortSignal: signal }),
        },
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const rawEmbeddings = response.embeddings ?? [];

      let reportedTokens = 0;
      let hasReportedTokens = false;
      const vectors: Array<number[] | null> = texts.map((_, index) => {
        const item = rawEmbeddings[index];
        if (typeof item?.statistics?.tokenCount === "number" && Number.isFinite(item.statistics.tokenCount)) {
          reportedTokens += Math.max(0, Math.round(item.statistics.tokenCount));
          hasReportedTokens = true;
        }
        return normalizeEmbeddingVector(item?.values, this.dimensions);
      });

      const usage: MemoryEmbeddingUsage = {
        promptTokens: hasReportedTokens ? reportedTokens : estimatedCharsTokens,
        tokenCountSource: hasReportedTokens ? "provider_reported" : "estimated_chars",
        latencyMs,
      };

      if (this.onReceipt) {
        try {
          await this.onReceipt({
            ordinal,
            model: this.model,
            catalogId,
            task,
            inputCount: texts.length,
            outcome: "usable",
            usage,
          });
        } catch (receiptError) {
          throw new MemoryReceiptPersistenceError(
            `Failed to persist usable memory embedding receipt: ${receiptError instanceof Error ? receiptError.message : String(receiptError)}`,
            { cause: receiptError },
          );
        }
      }

      return { vectors, model: this.model, usage };
    } catch (error) {
      if (error instanceof MemoryReceiptPersistenceError || signal?.aborted) throw error;
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const errorMessage = error instanceof Error ? error.message : String(error);
      const usage: MemoryEmbeddingUsage = {
        promptTokens: 0,
        tokenCountSource: "estimated_chars",
        latencyMs,
      };
      if (this.onReceipt) {
        try {
          await this.onReceipt({
            ordinal,
            model: this.model,
            catalogId,
            task,
            inputCount: texts.length,
            outcome: "failed",
            usage,
            errorMessage,
          });
        } catch (receiptError) {
          throw new MemoryReceiptPersistenceError(
            `Failed to persist failed memory embedding receipt: ${receiptError instanceof Error ? receiptError.message : String(receiptError)}`,
            { cause: receiptError },
          );
        }
      }
      return {
        vectors: texts.map(() => null),
        model: this.model,
        usage,
        degradedReason: errorMessage,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// In-Memory Operational SeatMemoryIndex (Simulations, ContextBuilder & Tests)
// ---------------------------------------------------------------------------

export class InMemorySeatMemoryIndex {
  private readonly recordsBySeq = new Map<number, SeatMemoryRecord>();

  constructor(private roster: readonly SeatMemoryRosterPlayer[] = []) {}

  setRoster(roster: readonly SeatMemoryRosterPlayer[]): void {
    this.roster = [...roster];
  }

  get size(): number {
    return this.recordsBySeq.size;
  }

  clear(): void {
    this.recordsBySeq.clear();
  }

  /** Synchronously upsert transcript entries (using precomputed embeddings if supplied). */
  ingestEntries(
    entries: readonly TranscriptEntry[],
    embeddingsBySeq?: ReadonlyMap<number, readonly number[] | null>,
  ): SeatMemoryRecord[] {
    const ingested: SeatMemoryRecord[] = [];
    for (const entry of entries) {
      if (typeof entry.entrySequence !== "number") continue;
      const existing = this.recordsBySeq.get(entry.entrySequence);
      const vec = embeddingsBySeq?.get(entry.entrySequence) ?? existing?.embedding ?? null;
      const record = extractSeatMemoryRecord(entry, this.roster, vec);
      if (!record) continue;
      this.recordsBySeq.set(record.entrySequence, record);
      ingested.push(record);
    }
    return ingested;
  }

  /** Asynchronously embed any un-embedded eligible entries and ingest them. */
  async indexEntriesWithEmbedder(
    entries: readonly TranscriptEntry[],
    embedder: MemoryEmbedder,
    signal?: AbortSignal,
  ): Promise<SeatMemoryRecord[]> {
    const pending: Array<{ entry: TranscriptEntry; record: SeatMemoryRecord }> = [];
    for (const entry of entries) {
      if (typeof entry.entrySequence !== "number") continue;
      const existing = this.recordsBySeq.get(entry.entrySequence);
      if (existing?.embedding) continue;
      const extracted = extractSeatMemoryRecord(entry, this.roster, null);
      if (extracted) pending.push({ entry, record: extracted });
    }
    if (pending.length === 0) {
      return this.ingestEntries(entries);
    }

    const texts = pending.map(
      ({ record }) => `[R${record.round}/${record.phase}] ${record.speakerLabel}: ${record.dialogueText}`,
    );
    const batch = await embedder.embedBatch(texts, "document", signal);
    const embeddingsBySeq = new Map<number, readonly number[] | null>();
    pending.forEach(({ record }, idx) => {
      embeddingsBySeq.set(record.entrySequence, batch.vectors[idx] ?? null);
    });
    return this.ingestEntries(entries, embeddingsBySeq);
  }

  /** Synchronous search (uses queryEmbedding when provided; otherwise BM25 + Facet RRF). */
  search(query: SeatMemorySearchQuery): ScoredSeatMemoryCandidate[] {
    const allRecords = Array.from(this.recordsBySeq.values()).sort(
      (a, b) => a.entrySequence - b.entrySequence,
    );
    const rosterEntityStems = this.roster.flatMap((p) => tokenizeMemoryLexemes(p.name));
    return rankSeatMemoryCandidates(allRecords, {
      ...query,
      entityNameTerms: [...(query.entityNameTerms ?? []), ...rosterEntityStems],
    });
  }

  /** Async search that embeds queryText via `embedder` before running Hybrid RRF. */
  async searchAsync(
    query: Omit<SeatMemorySearchQuery, "queryEmbedding">,
    embedder?: MemoryEmbedder,
    signal?: AbortSignal,
  ): Promise<ScoredSeatMemoryCandidate[]> {
    let queryEmbedding: number[] | null = null;
    if (embedder && query.queryText.trim()) {
      const embedded = await embedder.embedBatch([query.queryText], "query", signal);
      queryEmbedding = embedded.vectors[0] ?? null;
    }
    return this.search({ ...query, queryEmbedding });
  }
}
