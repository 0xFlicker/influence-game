import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, sql } from "drizzle-orm";
import {
  createEvaluationEmbeddingBudgetGuard,
  extractMentionedPlayerIds,
  extractSeatMemoryRecord,
  GEMINI_EMBEDDING_2_RATE_CARD,
  GeminiMemoryEmbedder,
  MEMORY_EMBEDDING_CATALOG_ID,
  MEMORY_EMBEDDING_MODEL,
  MemoryReceiptPersistenceError,
  rankSeatMemoryCandidates,
  reserveLocalTaskEmbedding,
  settleLocalTaskEmbedding,
  tokenizeMemoryLexemes,
  toPostgresTsVectorLiteral,
  type GeminiMemoryEmbedderOptions,
  type MemoryEmbedder,
  type MemoryEmbeddingDispatchIntent,
  type MemoryEmbeddingReceipt,
  type MemoryEmbeddingTask,
  type ScoredSeatMemoryCandidate,
  type SeatMemoryDialogueScope,
  type SeatMemoryRecord,
  type SeatMemoryRosterPlayer,
  type SeatMemorySearchQuery,
} from "@influence/engine";
import type { Phase, TranscriptEntry, UUID } from "@influence/engine";
import type { WerewolfEvent } from "@influence/engine/werewolf";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { recordProviderSpendForAttempt } from "./provider-cost-accounting.js";
import { sha256StableJson } from "./stable-hash.js";

type DbOrTx = Pick<DrizzleDB, "select" | "insert" | "delete" | "execute">;

export interface IndexGameDialogueOptions {
  readonly db: DrizzleDB;
  readonly gameId: string;
  readonly ownerEpoch?: string | null;
  readonly entries: readonly TranscriptEntry[];
  readonly roster: readonly SeatMemoryRosterPlayer[];
  readonly embedder?: MemoryEmbedder;
  readonly signal?: AbortSignal;
}

export interface SearchGameMemoryOptions {
  readonly db: DrizzleDB;
  readonly gameId: string;
  readonly ownerEpoch?: string | null;
  readonly roster: readonly SeatMemoryRosterPlayer[];
  readonly query: SeatMemorySearchQuery;
  readonly embedder?: MemoryEmbedder;
  readonly coordinateKey?: string;
  readonly signal?: AbortSignal;
}

/**
 * Create a House-owned Gemini embedder wired into `game_provider_spend_entries` cost accounting.
 */
export function createHouseGameMemoryEmbedder(params: {
  db: DrizzleDB;
  gameId: string;
  ownerEpoch?: string | null;
  round?: number | null;
  phase?: string | null;
  /** Caller-unique batch/request coordinate so distinct embedder instances never collide on ordinal 1. */
  coordinateKey?: string;
  /** Selects `INFLUENCE_EVALUATION_BUDGET_*` vs `WEREWOLF_EVALUATION_BUDGET_*` when an evaluation cap is active. */
  evaluationGameKind?: "INFLUENCE" | "WEREWOLF";
  env?: NodeJS.ProcessEnv;
  apiKey?: string;
  client?: GeminiMemoryEmbedderOptions["client"];
  /** Optional caller-supplied pre-dispatch admission guard (e.g. durable match soft budget / execution window). */
  beforeDispatch?: (intent: MemoryEmbeddingDispatchIntent) => void | Promise<void>;
}): GeminiMemoryEmbedder {
  const coordinateKey = params.coordinateKey ?? `instance:${randomUUID()}`;
  const env = params.env ?? process.env;
  const evaluationGuard = createEvaluationEmbeddingBudgetGuard(
    env,
    params.evaluationGameKind ?? "INFLUENCE",
  );
  const allowImplicitEnvKey =
    env.NODE_ENV !== "test"
    || env.INFLUENCE_ENABLE_LIVE_MEMORY_EMBEDDINGS === "true";
  const effectiveApiKey =
    params.apiKey !== undefined
      ? params.apiKey
      : params.client !== undefined || allowImplicitEnvKey
        ? undefined
        : "";

  const computeCallIds = (task: MemoryEmbeddingTask, ordinal: number) => {
    const logicalCallId = sha256StableJson({
      domain: "influence.memory-embedding.call.v1",
      gameId: params.gameId,
      ownerEpoch: params.ownerEpoch ?? null,
      round: params.round ?? null,
      phase: params.phase ?? null,
      coordinateKey,
      task,
      ordinal,
    });
    const attemptId = sha256StableJson({
      domain: "influence.memory-embedding.attempt.v1",
      logicalCallId,
      attemptOrdinal: 1,
    });
    return { logicalCallId, attemptId };
  };

  return new GeminiMemoryEmbedder({
    ...(effectiveApiKey !== undefined && { apiKey: effectiveApiKey }),
    ...(params.client !== undefined && { client: params.client }),
    beforeDispatch: async (intent: MemoryEmbeddingDispatchIntent) => {
      if (params.beforeDispatch) {
        await params.beforeDispatch(intent);
      }
      const { attemptId } = computeCallIds(intent.task, intent.ordinal);
      const localHold = await reserveLocalTaskEmbedding({
        id: attemptId,
        gameId: params.gameId,
        catalogId: MEMORY_EMBEDDING_CATALOG_ID,
        texts: intent.texts,
        env,
      });
      if (evaluationGuard) {
        try {
          await evaluationGuard.reserveEmbedding({
            attemptId,
            catalogId: MEMORY_EMBEDDING_CATALOG_ID,
            texts: intent.texts,
          });
        } catch (evalErr) {
          await localHold.releaseOnAdmissionReject();
          throw evalErr;
        }
      }
    },
    onReceipt: async (receipt: MemoryEmbeddingReceipt) => {
      const { logicalCallId, attemptId } = computeCallIds(receipt.task, receipt.ordinal);
      await recordProviderSpendForAttempt(params.db, {
        id: attemptId,
        logicalCallId,
        gameId: params.gameId,
        ownerEpoch: params.ownerEpoch ?? null,
        attemptOrdinal: 1,
        actorName: "House",
        actorRole: "house",
        action: `memory-embedding-${receipt.task}`,
        phase: params.phase ?? null,
        round: params.round ?? null,
        transport: "google.embed_content",
        providerProfileId: "google",
        catalogId: MEMORY_EMBEDDING_CATALOG_ID,
        modelName: receipt.model,
        rateCard: GEMINI_EMBEDDING_2_RATE_CARD,
        completedAt: new Date().toISOString(),
        latencyMs: receipt.usage.latencyMs,
        outcomeKind: receipt.outcome,
        accounting: {
          usage: {
            promptTokens: receipt.usage.promptTokens,
            cachedTokens: 0,
            completionTokens: 0,
            reasoningTokens: 0,
            totalTokens: receipt.usage.promptTokens,
          },
          effectiveServiceTier: "standard",
        },
      });
      const settledPromptTokens =
        receipt.outcome === "usable" ? receipt.usage.promptTokens : undefined;
      await settleLocalTaskEmbedding({
        id: attemptId,
        promptTokens: settledPromptTokens,
        env,
      });
      if (evaluationGuard) {
        await evaluationGuard.settleEmbedding({
          attemptId,
          promptTokens: settledPromptTokens,
        });
      }
    },
  });
}

/**
 * Index accepted dialogue entries into `game_memory_index` (relational facets + tsvector + optional halfvec(256)).
 * Stores zero dialogue bodies in `game_memory_index`; text stays in `transcripts` / canonical storage.
 */
export async function indexGameDialogueEntries(
  options: IndexGameDialogueOptions,
): Promise<{ indexedCount: number; embeddedCount: number }> {
  const { db, gameId, entries, roster, signal } = options;
  signal?.throwIfAborted();
  const extracted: SeatMemoryRecord[] = [];
  for (const entry of entries) {
    const record = extractSeatMemoryRecord(entry, roster, null);
    if (record) extracted.push(record);
  }
  if (extracted.length === 0) {
    return { indexedCount: 0, embeddedCount: 0 };
  }

  const first = extracted[0]!;
  const latest = extracted.at(-1)!;
  const embedder =
    options.embedder
    ?? createHouseGameMemoryEmbedder({
      db,
      gameId,
      ownerEpoch: options.ownerEpoch ?? null,
      round: latest.round,
      phase: latest.phase,
      coordinateKey: `index-dialogue:${first.entrySequence}-${latest.entrySequence}:${extracted.length}`,
    });

  const texts = extracted.map(
    (rec) => `[R${rec.round}/${rec.phase}] ${rec.speakerLabel}: ${rec.dialogueText}`,
  );
  const embedResult = await embedder.embedBatch(texts, "document", signal);

  let indexedCount = 0;
  let embeddedCount = 0;

  for (let i = 0; i < extracted.length; i++) {
    const rec = extracted[i]!;
    const vector = embedResult.vectors[i] ?? null;
    const embeddingModel = vector ? embedResult.model || MEMORY_EMBEDDING_MODEL : null;
    const tsVectorLiteral = toPostgresTsVectorLiteral(`${rec.speakerLabel} ${rec.dialogueText}`);

    try {
      await db
        .insert(schema.gameMemoryIndex)
        .values({
          gameId,
          entrySequence: rec.entrySequence,
          round: rec.round,
          phase: rec.phase,
          scope: rec.scope,
          speakerPlayerId: rec.speakerPlayerId,
          audiencePlayerIds: rec.audiencePlayerIds ? [...rec.audiencePlayerIds] : null,
          mentionedPlayerIds: [...rec.mentionedPlayerIds],
          lexicalTokens: sql`${tsVectorLiteral}::tsvector` as unknown as string,
          embedding: vector ? [...vector] : null,
          embeddingModel,
        })
        .onConflictDoUpdate({
          target: [schema.gameMemoryIndex.gameId, schema.gameMemoryIndex.entrySequence],
          set: {
            round: rec.round,
            phase: rec.phase,
            scope: rec.scope,
            speakerPlayerId: rec.speakerPlayerId,
            audiencePlayerIds: rec.audiencePlayerIds ? [...rec.audiencePlayerIds] : null,
            mentionedPlayerIds: [...rec.mentionedPlayerIds],
            lexicalTokens: sql`${tsVectorLiteral}::tsvector` as unknown as string,
            ...(vector
              ? {
                  embedding: [...vector],
                  embeddingModel,
                }
              : {}),
          },
        });
      indexedCount += 1;
      if (vector) embeddedCount += 1;
    } catch (err: unknown) {
      const pgCode =
        (err as { code?: string }).code
        ?? (err as { cause?: { code?: string } }).cause?.code;
      // Ignore concurrent game deletion / test truncation FK violation
      if (pgCode === "23503") continue;
      throw err;
    }
  }

  return { indexedCount, embeddedCount };
}

/**
 * Seat-fenced hybrid search over `game_memory_index` joined with `transcripts`.
 * Enforces audience membership in SQL before reading or scoring any row, uses pgvector
 * cosine distance when embeddings exist, and fuses via shared RRF ranking.
 */
export async function searchGameMemoryIndex(
  options: SearchGameMemoryOptions,
): Promise<ScoredSeatMemoryCandidate[]> {
  const { db, gameId, roster, query, signal } = options;
  let queryEmbedding: readonly number[] | null = query.queryEmbedding ?? null;

  if (queryEmbedding === null && query.queryText.trim().length > 0) {
    const embedder =
      options.embedder
      ?? createHouseGameMemoryEmbedder({
        db,
        gameId,
        ownerEpoch: options.ownerEpoch ?? null,
        round: query.filterRound ?? query.currentRound ?? null,
        phase: "SEARCH",
        coordinateKey: options.coordinateKey ?? `search:${query.actorId}:${randomUUID()}`,
      });
    const batch = await embedder.embedBatch([query.queryText], "query", signal);
    queryEmbedding = batch.vectors[0] ?? null;
  }

  const actorId = query.actorId;
  const conditions = [
    eq(schema.gameMemoryIndex.gameId, gameId),
    // Hard SQL seat-visibility fence: public OR actorId in snapshot audience
    sql`(
      ${schema.gameMemoryIndex.scope} = 'public'
      OR (
        ${schema.gameMemoryIndex.scope} IN ('mingle', 'huddle')
        AND ${actorId} = ANY(${schema.gameMemoryIndex.audiencePlayerIds})
      )
    )`,
  ];

  if (query.filterRound !== undefined) {
    conditions.push(eq(schema.gameMemoryIndex.round, query.filterRound));
  }
  if (query.maxRoundExclusive !== undefined) {
    conditions.push(lt(schema.gameMemoryIndex.round, query.maxRoundExclusive));
  }
  if (query.filterScopes && query.filterScopes.length > 0) {
    conditions.push(inArray(schema.gameMemoryIndex.scope, [...query.filterScopes]));
  }
  if (query.filterSpeakerPlayerId) {
    conditions.push(eq(schema.gameMemoryIndex.speakerPlayerId, query.filterSpeakerPlayerId));
  }
  if (query.filterMentionedPlayerIds && query.filterMentionedPlayerIds.length > 0) {
    const mentionArraySql = sql`ARRAY[${sql.join(
      query.filterMentionedPlayerIds.map((id) => sql`${id}`),
      sql`, `,
    )}]::text[]`;
    conditions.push(sql`${schema.gameMemoryIndex.mentionedPlayerIds} && ${mentionArraySql}`);
  }

  const vectorLiteral = queryEmbedding ? `[${queryEmbedding.join(",")}]` : null;

  const rows = await db
    .select({
      entrySequence: schema.gameMemoryIndex.entrySequence,
      round: schema.gameMemoryIndex.round,
      phase: schema.gameMemoryIndex.phase,
      scope: schema.gameMemoryIndex.scope,
      speakerPlayerId: schema.gameMemoryIndex.speakerPlayerId,
      audiencePlayerIds: schema.gameMemoryIndex.audiencePlayerIds,
      mentionedPlayerIds: schema.gameMemoryIndex.mentionedPlayerIds,
      embedding: schema.gameMemoryIndex.embedding,
      pgCosineSimilarity: vectorLiteral
        ? sql<number | null>`CASE WHEN ${schema.gameMemoryIndex.embedding} IS NULL THEN NULL ELSE (1 - (${schema.gameMemoryIndex.embedding} <=> ${vectorLiteral}::halfvec(256)))::double precision END`
        : sql<number | null>`NULL`,
      fromPlayerId: schema.transcripts.fromPlayerId,
      dialogueText: schema.transcripts.text,
    })
    .from(schema.gameMemoryIndex)
    .innerJoin(
      schema.transcripts,
      and(
        eq(schema.transcripts.gameId, schema.gameMemoryIndex.gameId),
        isNotNull(schema.transcripts.entrySequence),
        eq(schema.transcripts.entrySequence, schema.gameMemoryIndex.entrySequence),
      ),
    )
    .where(and(...conditions))
    .orderBy(asc(schema.gameMemoryIndex.entrySequence));

  if (rows.length === 0) return [];

  const nameById = new Map(roster.map((p) => [p.id, p.name] as const));
  const records: SeatMemoryRecord[] = [];

  for (const row of rows) {
    if (row.scope !== "public" && row.scope !== "mingle" && row.scope !== "huddle") continue;
    const speakerLabel =
      (row.speakerPlayerId ? nameById.get(row.speakerPlayerId) : undefined)
      ?? (row.fromPlayerId ? (nameById.get(row.fromPlayerId) ?? row.fromPlayerId) : "Unknown");
    records.push({
      entrySequence: row.entrySequence,
      round: row.round,
      phase: row.phase as Phase,
      scope: row.scope as SeatMemoryDialogueScope,
      speakerPlayerId: row.speakerPlayerId as UUID | null,
      speakerLabel,
      dialogueText: row.dialogueText,
      audiencePlayerIds: row.audiencePlayerIds,
      mentionedPlayerIds: row.mentionedPlayerIds ?? [],
      lexicalTerms: tokenizeMemoryLexemes(row.dialogueText),
      embedding: row.embedding ?? null,
    });
  }

  const rosterEntityStems = roster.flatMap((p) => tokenizeMemoryLexemes(p.name));
  return rankSeatMemoryCandidates(records, {
    ...query,
    entityNameTerms: [...(query.entityNameTerms ?? []), ...rosterEntityStems],
    queryEmbedding,
  });
}

/**
 * Load all persisted embeddings for a game by `entrySequence` so an active runner's
 * in-memory index can compile RecallPlans synchronously with full dense-vector support.
 */
export async function loadGameMemoryEmbeddingsBySequence(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
  throughSequence?: number,
): Promise<Map<number, readonly number[]>> {
  const rows = await db
    .select({
      entrySequence: schema.gameMemoryIndex.entrySequence,
      embedding: schema.gameMemoryIndex.embedding,
    })
    .from(schema.gameMemoryIndex)
    .where(
      and(
        eq(schema.gameMemoryIndex.gameId, gameId),
        sql`${schema.gameMemoryIndex.embedding} IS NOT NULL`,
        ...(throughSequence !== undefined
          ? [lte(schema.gameMemoryIndex.entrySequence, throughSequence)]
          : []),
      ),
    )
    .orderBy(asc(schema.gameMemoryIndex.entrySequence));

  const out = new Map<number, readonly number[]>();
  for (const row of rows) {
    if (row.embedding) out.set(row.entrySequence, row.embedding);
  }
  return out;
}

/**
 * Return all `entrySequence` coordinates already indexed in `game_memory_index` (including
 * rows whose embedding degraded to NULL) so startup recovery backfills only unindexed turns.
 */
export async function loadIndexedGameMemorySequences(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
): Promise<Set<number>> {
  const rows = await db
    .select({ entrySequence: schema.gameMemoryIndex.entrySequence })
    .from(schema.gameMemoryIndex)
    .where(eq(schema.gameMemoryIndex.gameId, gameId));
  return new Set(rows.map((row) => row.entrySequence));
}

interface ExtractedWerewolfDialogueCandidate {
  eventSequence: number;
  day: number;
  phase: string;
  scope: "public" | "huddle";
  speakerId: string;
  speakerLabel: string;
  text: string;
  audiencePlayerIds: readonly string[] | null;
  mentionedPlayerIds: string[];
}

function extractWerewolfDialogueCandidates(
  events: readonly WerewolfEvent[],
  onlyEventSequences?: ReadonlySet<number>,
): ExtractedWerewolfDialogueCandidate[] {
  const start = events.find((e) => e.type === "werewolf.started");
  if (!start || start.type !== "werewolf.started") {
    return [];
  }
  const roster: SeatMemoryRosterPlayer[] = start.payload.players.map((p) => ({
    id: p.id,
    name: p.name,
  }));
  const nameById = new Map(roster.map((p) => [p.id, p.name] as const));
  const wolfIds = start.payload.players
    .filter((p) => start.payload.roles[p.id] === "werewolf")
    .map((p) => p.id);

  let currentDay = 0;
  let currentPhase = "INTRODUCTION";
  const candidates: ExtractedWerewolfDialogueCandidate[] = [];

  for (const event of events) {
    if (event.type === "werewolf.phase_started") {
      currentDay = event.payload.day;
      currentPhase = event.payload.phase.toUpperCase();
      continue;
    }
    if (event.type !== "werewolf.action_accepted") continue;
    if (onlyEventSequences && !onlyEventSequences.has(event.sequence)) continue;
    const payload = event.payload;
    if ("solo" in payload && payload.solo) continue;
    const d = payload.decision;
    if (d.kind === "solo_target" || d.kind === "item_use" || d.kind === "speaking_priority" || d.kind === "target") {
      continue;
    }
    const text = typeof d.text === "string" ? d.text.trim() : "";
    if (!text) continue;

    const isPack = payload.action === "pack_propose" || payload.action === "pack_talk";
    const speakerLabel = nameById.get(payload.actorId) ?? payload.actorId;
    candidates.push({
      eventSequence: event.sequence,
      day: currentDay,
      phase: currentPhase,
      scope: isPack ? "huddle" : "public",
      speakerId: payload.actorId,
      speakerLabel,
      text,
      audiencePlayerIds: isPack ? wolfIds : null,
      mentionedPlayerIds: extractMentionedPlayerIds(text, roster),
    });
  }

  return candidates;
}

/**
 * Index spoken Werewolf canonical events into `game_memory_index` without duplicating text.
 * Indexes only contestant-visible speech (public speeches/ballots and multi-wolf pack speech;
 * never silent passes or omniscient-only solo night asides).
 */
export async function indexWerewolfDialogueEvents(options: {
  readonly db: DrizzleDB;
  readonly gameId: string;
  readonly ownerEpoch?: string | null;
  readonly events: readonly WerewolfEvent[];
  readonly onlyEventSequences?: ReadonlySet<number>;
  readonly embedder?: MemoryEmbedder;
  readonly signal?: AbortSignal;
}): Promise<{ indexedCount: number; embeddedCount: number }> {
  const candidates = extractWerewolfDialogueCandidates(options.events, options.onlyEventSequences);
  if (candidates.length === 0) {
    return { indexedCount: 0, embeddedCount: 0 };
  }

  const first = candidates[0]!;
  const latest = candidates.at(-1)!;
  const embedder =
    options.embedder
    ?? createHouseGameMemoryEmbedder({
      db: options.db,
      gameId: options.gameId,
      ownerEpoch: options.ownerEpoch ?? null,
      round: latest.day,
      phase: latest.phase,
      coordinateKey: `index-werewolf:${first.eventSequence}-${latest.eventSequence}:${candidates.length}`,
      evaluationGameKind: "WEREWOLF",
    });

  const texts = candidates.map(
    (c) => `[D${c.day}/${c.phase}] ${c.speakerLabel}: ${c.text}`,
  );
  const embedResult = await embedder.embedBatch(texts, "document", options.signal);

  let indexedCount = 0;
  let embeddedCount = 0;
  for (let i = 0; i < candidates.length; i++) {
    const rec = candidates[i]!;
    const vector = embedResult.vectors[i] ?? null;
    const embeddingModel = vector ? embedResult.model || MEMORY_EMBEDDING_MODEL : null;
    const tsVectorLiteral = toPostgresTsVectorLiteral(`${rec.speakerLabel} ${rec.text}`);

    try {
      await options.db
        .insert(schema.gameMemoryIndex)
        .values({
          gameId: options.gameId,
          entrySequence: rec.eventSequence,
          round: rec.day,
          phase: rec.phase,
          scope: rec.scope,
          speakerPlayerId: rec.speakerId,
          audiencePlayerIds: rec.audiencePlayerIds ? [...rec.audiencePlayerIds] : null,
          mentionedPlayerIds: [...rec.mentionedPlayerIds],
          lexicalTokens: sql`${tsVectorLiteral}::tsvector` as unknown as string,
          embedding: vector ? [...vector] : null,
          embeddingModel,
        })
        .onConflictDoUpdate({
          target: [schema.gameMemoryIndex.gameId, schema.gameMemoryIndex.entrySequence],
          set: {
            round: rec.day,
            phase: rec.phase,
            scope: rec.scope,
            speakerPlayerId: rec.speakerId,
            audiencePlayerIds: rec.audiencePlayerIds ? [...rec.audiencePlayerIds] : null,
            mentionedPlayerIds: [...rec.mentionedPlayerIds],
            lexicalTokens: sql`${tsVectorLiteral}::tsvector` as unknown as string,
            ...(vector
              ? {
                  embedding: [...vector],
                  embeddingModel,
                }
              : {}),
          },
        });
      indexedCount += 1;
      if (vector) embeddedCount += 1;
    } catch (err: unknown) {
      const pgCode =
        (err as { code?: string }).code
        ?? (err as { cause?: { code?: string } }).cause?.code;
      if (pgCode === "23503") continue;
      throw err;
    }
  }

  return { indexedCount, embeddedCount };
}

/**
 * Seat-fenced hybrid search over `game_memory_index` joined with `werewolf_events`.
 * Enforces audience membership (`public` OR `actorId = ANY(audience_player_ids)`) in SQL.
 */
export async function searchWerewolfMemoryIndex(
  options: SearchGameMemoryOptions,
): Promise<ScoredSeatMemoryCandidate[]> {
  const { db, gameId, roster, query, signal } = options;
  let queryEmbedding: readonly number[] | null = query.queryEmbedding ?? null;

  if (queryEmbedding === null && query.queryText.trim().length > 0) {
    const embedder =
      options.embedder
      ?? createHouseGameMemoryEmbedder({
        db,
        gameId,
        ownerEpoch: options.ownerEpoch ?? null,
        round: query.filterRound ?? query.currentRound ?? null,
        phase: "SEARCH",
        coordinateKey: options.coordinateKey ?? `werewolf-search:${query.actorId}:${randomUUID()}`,
        evaluationGameKind: "WEREWOLF",
      });
    const batch = await embedder.embedBatch([query.queryText], "query", signal);
    queryEmbedding = batch.vectors[0] ?? null;
  }

  const actorId = query.actorId;
  const conditions = [
    eq(schema.gameMemoryIndex.gameId, gameId),
    sql`(
      ${schema.gameMemoryIndex.scope} = 'public'
      OR (
        ${schema.gameMemoryIndex.scope} = 'huddle'
        AND ${actorId} = ANY(${schema.gameMemoryIndex.audiencePlayerIds})
      )
    )`,
  ];

  if (query.filterRound !== undefined) {
    conditions.push(eq(schema.gameMemoryIndex.round, query.filterRound));
  }
  if (query.maxRoundExclusive !== undefined) {
    conditions.push(lt(schema.gameMemoryIndex.round, query.maxRoundExclusive));
  }
  if (query.filterScopes && query.filterScopes.length > 0) {
    conditions.push(inArray(schema.gameMemoryIndex.scope, [...query.filterScopes]));
  }
  if (query.filterSpeakerPlayerId) {
    conditions.push(eq(schema.gameMemoryIndex.speakerPlayerId, query.filterSpeakerPlayerId));
  }
  if (query.filterMentionedPlayerIds && query.filterMentionedPlayerIds.length > 0) {
    const mentionArraySql = sql`ARRAY[${sql.join(
      query.filterMentionedPlayerIds.map((id) => sql`${id}`),
      sql`, `,
    )}]::text[]`;
    conditions.push(sql`${schema.gameMemoryIndex.mentionedPlayerIds} && ${mentionArraySql}`);
  }

  const vectorLiteral = queryEmbedding ? `[${queryEmbedding.join(",")}]` : null;
  const rows = await db
    .select({
      entrySequence: schema.gameMemoryIndex.entrySequence,
      round: schema.gameMemoryIndex.round,
      phase: schema.gameMemoryIndex.phase,
      scope: schema.gameMemoryIndex.scope,
      speakerPlayerId: schema.gameMemoryIndex.speakerPlayerId,
      audiencePlayerIds: schema.gameMemoryIndex.audiencePlayerIds,
      mentionedPlayerIds: schema.gameMemoryIndex.mentionedPlayerIds,
      embedding: schema.gameMemoryIndex.embedding,
      pgCosineSimilarity: vectorLiteral
        ? sql<number | null>`CASE WHEN ${schema.gameMemoryIndex.embedding} IS NULL THEN NULL ELSE (1 - (${schema.gameMemoryIndex.embedding} <=> ${vectorLiteral}::halfvec(256)))::double precision END`
        : sql<number | null>`NULL`,
      event: schema.werewolfEvents.event,
    })
    .from(schema.gameMemoryIndex)
    .innerJoin(
      schema.werewolfEvents,
      and(
        eq(schema.werewolfEvents.gameId, schema.gameMemoryIndex.gameId),
        eq(schema.werewolfEvents.sequence, schema.gameMemoryIndex.entrySequence),
      ),
    )
    .where(and(...conditions))
    .orderBy(asc(schema.gameMemoryIndex.entrySequence));

  if (rows.length === 0) return [];

  const nameById = new Map(roster.map((p) => [p.id, p.name] as const));
  const records: SeatMemoryRecord[] = [];

  for (const row of rows) {
    if (row.scope !== "public" && row.scope !== "huddle") continue;
    const ev = row.event;
    if (ev.type !== "werewolf.action_accepted") continue;
    const d = ev.payload.decision;
    if (!("text" in d) || typeof d.text !== "string" || !d.text.trim()) continue;
    const speakerLabel =
      (row.speakerPlayerId ? nameById.get(row.speakerPlayerId) : undefined)
      ?? nameById.get(ev.payload.actorId)
      ?? ev.payload.actorId;
    records.push({
      entrySequence: row.entrySequence,
      round: row.round,
      phase: row.phase as Phase,
      scope: row.scope as SeatMemoryDialogueScope,
      speakerPlayerId: (row.speakerPlayerId ?? ev.payload.actorId) as UUID,
      speakerLabel,
      dialogueText: d.text.trim(),
      audiencePlayerIds: row.audiencePlayerIds,
      mentionedPlayerIds: row.mentionedPlayerIds ?? [],
      lexicalTerms: tokenizeMemoryLexemes(d.text),
      embedding: row.embedding ?? null,
    });
  }

  const rosterEntityStems = roster.flatMap((p) => tokenizeMemoryLexemes(p.name));
  return rankSeatMemoryCandidates(records, {
    ...query,
    entityNameTerms: [...(query.entityNameTerms ?? []), ...rosterEntityStems],
    queryEmbedding,
  });
}

async function hydrateWerewolfMemoryCandidatesBySequence(options: {
  readonly db: DrizzleDB;
  readonly gameId: string;
  readonly actorId: string;
  readonly currentDay: number;
  readonly sequences: readonly number[];
}): Promise<ScoredSeatMemoryCandidate[]> {
  if (options.sequences.length === 0) return [];
  const eventRows = await options.db
    .select({ event: schema.werewolfEvents.event })
    .from(schema.werewolfEvents)
    .where(eq(schema.werewolfEvents.gameId, options.gameId))
    .orderBy(asc(schema.werewolfEvents.sequence));
  const events = eventRows.map((row) => row.event);
  const extracted = extractWerewolfDialogueCandidates(events, new Set(options.sequences));
  const bySequence = new Map(extracted.map((item) => [item.eventSequence, item] as const));

  const hydrated: ScoredSeatMemoryCandidate[] = [];
  for (let i = 0; i < options.sequences.length; i++) {
    const seq = options.sequences[i]!;
    const rec = bySequence.get(seq);
    if (!rec || rec.day >= options.currentDay) continue;
    const authorized =
      rec.scope === "public"
      || (rec.scope === "huddle" && Boolean(rec.audiencePlayerIds?.includes(options.actorId)));
    if (!authorized) continue;
    hydrated.push({
      entrySequence: rec.eventSequence,
      round: rec.day,
      phase: rec.phase as Phase,
      scope: rec.scope,
      speakerPlayerId: rec.speakerId as UUID,
      speakerLabel: rec.speakerLabel,
      dialogueText: rec.text,
      audiencePlayerIds: rec.audiencePlayerIds ? [...rec.audiencePlayerIds] : null,
      mentionedPlayerIds: rec.mentionedPlayerIds,
      lexicalTerms: tokenizeMemoryLexemes(rec.text),
      embedding: null,
      bm25Score: 0,
      vectorSimilarity: null,
      facetScore: 0,
      rrfScore: Number((1 / (i + 1)).toFixed(6)),
      priorityInterlocutorMatch: false,
      currentRoundMatch: false,
    });
  }
  return hydrated;
}

/**
 * Resolve and durably freeze Werewolf pre-turn prompt recall coordinates on `werewolf_turns`.
 * Ensures retries after `ProviderDeferredError` or mid-call process restarts rebuild the exact
 * same `<recalled_verbatim_quotes>` section and `contextSourceHash` without re-querying Gemini.
 */
export async function resolveWerewolfTurnRecall(options: {
  readonly db: DrizzleDB;
  readonly gameId: string;
  readonly ownerEpoch?: string | null;
  readonly roster: readonly SeatMemoryRosterPlayer[];
  readonly actionSlot: number;
  readonly actorId: string;
  readonly currentDay: number;
  readonly query: SeatMemorySearchQuery;
  readonly embedder?: MemoryEmbedder;
  readonly coordinateKey?: string;
  readonly signal?: AbortSignal;
}): Promise<ScoredSeatMemoryCandidate[] | undefined> {
  if (options.currentDay <= 0) return [];

  const [existingTurn] = await options.db
    .select({
      sequence: schema.werewolfTurns.sequence,
      recalledMode: schema.werewolfTurns.recalledMode,
      recalledEventSequences: schema.werewolfTurns.recalledEventSequences,
    })
    .from(schema.werewolfTurns)
    .where(
      and(
        eq(schema.werewolfTurns.gameId, options.gameId),
        eq(schema.werewolfTurns.sequence, options.actionSlot),
      ),
    );

  if (existingTurn?.recalledMode === "local_fallback") {
    return undefined;
  }
  if (existingTurn?.recalledMode === "external" && existingTurn.recalledEventSequences) {
    return hydrateWerewolfMemoryCandidatesBySequence({
      db: options.db,
      gameId: options.gameId,
      actorId: options.actorId,
      currentDay: options.currentDay,
      sequences: existingTurn.recalledEventSequences,
    });
  }

  let mode: "external" | "local_fallback" = "external";
  let selectedSequences: number[] = [];
  const limit = options.query.limit ?? 8;
  try {
    const searchHits = await searchWerewolfMemoryIndex({
      db: options.db,
      gameId: options.gameId,
      ownerEpoch: options.ownerEpoch,
      roster: options.roster,
      query: {
        ...options.query,
        maxRoundExclusive: options.currentDay,
        limit,
      },
      embedder: options.embedder,
      coordinateKey:
        options.coordinateKey
        ?? `werewolf-turn-recall:slot-${options.actionSlot}:${options.actorId}`,
      signal: options.signal,
    });
    selectedSequences = searchHits
      .filter((item) => item.round < options.currentDay)
      .slice(0, limit)
      .map((item) => item.entrySequence);
  } catch (err) {
    if (err instanceof MemoryReceiptPersistenceError) throw err;
    mode = "local_fallback";
    selectedSequences = [];
  }

  if (existingTurn) {
    await options.db
      .update(schema.werewolfTurns)
      .set({
        recalledMode: mode,
        recalledEventSequences: selectedSequences,
      })
      .where(
        and(
          eq(schema.werewolfTurns.gameId, options.gameId),
          eq(schema.werewolfTurns.sequence, options.actionSlot),
          isNull(schema.werewolfTurns.recalledMode),
        ),
      );

    const [savedTurn] = await options.db
      .select({
        recalledMode: schema.werewolfTurns.recalledMode,
        recalledEventSequences: schema.werewolfTurns.recalledEventSequences,
      })
      .from(schema.werewolfTurns)
      .where(
        and(
          eq(schema.werewolfTurns.gameId, options.gameId),
          eq(schema.werewolfTurns.sequence, options.actionSlot),
        ),
      );

    if (savedTurn?.recalledMode === "local_fallback") {
      return undefined;
    }
    if (savedTurn?.recalledMode === "external" && savedTurn.recalledEventSequences) {
      return hydrateWerewolfMemoryCandidatesBySequence({
        db: options.db,
        gameId: options.gameId,
        actorId: options.actorId,
        currentDay: options.currentDay,
        sequences: savedTurn.recalledEventSequences,
      });
    }
  }

  if (mode === "local_fallback") return undefined;
  return hydrateWerewolfMemoryCandidatesBySequence({
    db: options.db,
    gameId: options.gameId,
    actorId: options.actorId,
    currentDay: options.currentDay,
    sequences: selectedSequences,
  });
}

/**
 * Purge transient per-game operational search index and legacy agent_memories rows.
 * Invoked on terminal completion settlement (`retrospective.completed`) and game cancellation.
 */
export async function purgeGameMemoryIndex(
  dbOrTx: Pick<DbOrTx, "delete">,
  gameId: string,
): Promise<void> {
  await dbOrTx
    .delete(schema.gameMemoryIndex)
    .where(eq(schema.gameMemoryIndex.gameId, gameId));
  await dbOrTx
    .delete(schema.agentMemories)
    .where(eq(schema.agentMemories.gameId, gameId));
}
