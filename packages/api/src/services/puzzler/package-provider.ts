import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, lt, lte, sql } from "drizzle-orm";
import {
  createExactStructuredOutputArtifact,
  createLlmProviderRuntimesFromEnv,
  EmbeddingBudgetAdmissionError,
  executeModelInvocation,
  extractMentionedPlayerIds,
  gameSafetyIdentifier,
  MEMORY_EMBEDDING_MODEL,
  MemoryReceiptPersistenceError,
  Phase,
  providerAcceptedDecisionId,
  ProviderExecutionCoordinator,
  rankSeatMemoryCandidates,
  tokenizeMemoryLexemes,
  type GeminiMemoryEmbedderOptions,
  type LlmProviderRuntime,
  type MemoryEmbedder,
  type ModelInvocation,
  type ModelInvocationMessage,
  type ModelReasoningEffort,
  type PrivateDecisionTrace,
  type ProviderCandidateValidation,
  type ProviderModelOutcome,
  type SeatMemoryRecord,
  type SeatMemoryRosterPlayer,
  type SeatMemorySearchQuery,
} from "@influence/engine";

type ModelToolExecutor = NonNullable<ModelInvocation["toolExecutor"]>;
type ModelToolDefinition = NonNullable<ModelInvocation["tools"]>[number];
import type { CommunicationDirectorState } from "@influence/engine/competitions/communication";
import type { PackageLookupResult, PackageObservation, PackageTool } from "@influence/engine/competitions/package-contract";
import { nativeCompetitionSchema } from "@influence/engine/competitions/provider-schema";
import { canonicalDigest, objectSchema, validateValue } from "@influence/engine/competitions/schemas";
import { CompetitionRuntimeError } from "@influence/engine/competitions/protocol";
import { schema, type DrizzleDB } from "../../db";
import { createHouseGameMemoryEmbedder } from "../game-memory-index";
import { readJson } from "../payload-storage";
import { BoundedLruCache } from "../production-snapshot-cache";
import { writePrivateDecisionTrace } from "../private-trace-writer";
import type { PrivateTraceStorageAdapter } from "../private-trace-storage";
import { createApiProviderExecutionHooks } from "../provider-call-journal";
import { estimateAttemptCostForBudget } from "../provider-cost-accounting";
import { providerRequestTimeoutMs } from "../provider-request-timeout";
import { sha256StableJson } from "../stable-hash";
import { formatPuzzlerCorrection, makePuzzlerCorrection } from "./correction";
import { assertDurableSoftProviderBudget } from "../durable-kernel/index.js";
import { PuzzlerBudgetError } from "./failure";
import { seatProviderRoutes } from "./journal";
import { PuzzlerTimeoutError, remainingExecutionTime } from "./execution-window";
import {
  frozenTurnContext,
  retainedLookup,
  retainedTurnAssistant,
  turnMessages,
  type HistoryEntry,
  type PriorTurnEntry,
} from "./turn-continuation";
import { readPackageBoardImage } from "./board-image";
import { consumesPuzzlerCorrection, PUZZLER_OUTPUT_ATTEMPTS } from "./provider-policy";
import { puzzlerCompactionCharacter, withPuzzlerPromptGuidance } from "./character";
import {
  callPackage,
  isPackageLookup,
  loadPackageMatch,
  packagePlanAtReadCount,
  readPackageEvent,
  validatePackageDecision,
  type PackageDecisionPlan,
  type PackageReadReceipt,
  type PackageRun,
  type PuzzlerReasoningEffort,
} from "./package-runtime";

export interface PackageProviderDecisionResult {
  decision: unknown;
  thinking: string;
}

interface Decision { decision: unknown; thinking: string }

const MAX_PRIOR_SEAT_TURNS = 8;
const MAX_PLUGIN_READS = 2;

const puzzlerDocumentEmbeddingCache = new BoundedLruCache<readonly number[]>(4096, 60 * 60_000);

export function clearPuzzlerMemoryEmbeddingCache(): void {
  puzzlerDocumentEmbeddingCache.clear();
}

function puzzlerDocumentCacheKey(scope: string, text: string): string {
  const digest = createHash("sha256").update(text).digest("hex");
  return `${scope}:${digest}`;
}

function rethrowFatalEmbeddingError(error: unknown, signal?: AbortSignal): void {
  if (signal?.aborted) throw error;
  if (error instanceof PuzzlerBudgetError || error instanceof PuzzlerTimeoutError) {
    throw error;
  }
  if (error instanceof MemoryReceiptPersistenceError) {
    if (error.cause instanceof PuzzlerBudgetError || error.cause instanceof PuzzlerTimeoutError) {
      throw error.cause;
    }
    throw error;
  }
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;

export function puzzlerPromptCacheKey(gameId: string, actorId: string): string {
  return `puzzler:${gameId}:${actorId}`;
}

export function resolvePuzzlerReasoningEffort(
  runtimes: readonly Pick<LlmProviderRuntime, "allowedReasoningEfforts">[],
  requested?: PuzzlerReasoningEffort,
): { effort: ModelReasoningEffort } | undefined {
  const preferred: ModelReasoningEffort = requested ?? "medium";
  const candidates: ModelReasoningEffort[] = preferred === "medium"
    ? ["medium", "low"]
    : [preferred, "medium", "low"];
  for (const candidate of candidates) {
    if (runtimes.length > 0 && runtimes.every(runtime => runtime.allowedReasoningEfforts?.includes(candidate))) {
      return { effort: candidate };
    }
  }
  return undefined;
}

export const PUZZLER_SEARCH_MEMORY_TOOL: ModelToolDefinition = {
  name: "search_memory",
  description:
    "Search earlier authorized dialogue (lobby, group, or whispers you participated in) and visible game events by topic, speaker, or mentioned player.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["query", "speaker", "mentions", "scope"],
    properties: {
      query: {
        type: "string",
        description:
          "Keywords, promise, claim, or topic to search for. May be empty only when speaker or mentions is non-null.",
      },
      speaker: {
        type: ["string", "null"],
        description: "Optional speaker name or seat ID (e.g. 'Aster' or 'p1'), or null for any speaker.",
      },
      mentions: {
        type: ["string", "null"],
        description: "Optional mentioned player name or seat ID, or null.",
      },
      scope: {
        type: "string",
        enum: ["all", "public", "private"],
        description: "Filter by public lobby dialogue, private group/whisper/events, or all authorized memory.",
      },
    },
  },
};

function pluginToolFunctionName(toolId: string): string {
  const sanitized = toolId.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) || "tool";
  return `lookup_${sanitized}`;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractSeatMentions(
  text: string,
  rosterPlayers: readonly SeatMemoryRosterPlayer[],
  extraIds: readonly (string | null | undefined)[] = [],
): string[] {
  const mentioned = new Set<string>(extractMentionedPlayerIds(text, rosterPlayers));
  for (const player of rosterPlayers) {
    if (new RegExp(`\\b${escapeRegExp(player.id)}\\b`, "i").test(text)) {
      mentioned.add(player.id);
    }
  }
  for (const id of extraIds) {
    if (id && rosterPlayers.some(player => player.id === id)) mentioned.add(id);
  }
  return [...mentioned];
}

export function buildPuzzlerSeatMemoryRecords(params: {
  actorId: string;
  roster: readonly string[];
  seats: readonly { id: string; name: string }[];
  director: CommunicationDirectorState;
  visibleEvents?: readonly unknown[];
}): SeatMemoryRecord[] {
  const { actorId, roster, seats, director, visibleEvents = [] } = params;
  const rosterPlayers: SeatMemoryRosterPlayer[] = seats.map(({ id, name }) => ({ id, name }));
  const seatNameById = new Map(seats.map(seat => [seat.id, seat.name] as const));
  const windowRoundById = new Map(director.windows.map((w, idx) => [w.policy.id, idx + 1] as const));
  const channelKindByKey = new Map<string, "lobby" | "group" | "whisper">();
  for (const w of director.windows) {
    for (const ch of w.policy.channels) {
      channelKindByKey.set(`${w.policy.id}:${ch.id}`, ch.kind);
    }
  }

  const records: SeatMemoryRecord[] = [];
  let seq = 0;

  for (const contribution of director.contributions) {
    // Hard seat-authorization boundary before any indexing or corpus statistics.
    if (!contribution.audience.includes(actorId)) continue;
    const text = contribution.text.trim();
    if (!text) continue;
    seq += 1;
    const channelKind = contribution.windowId
      ? (channelKindByKey.get(`${contribution.windowId}:${contribution.channelId}`) ?? "group")
      : "group";
    const isPublicLobby = channelKind === "lobby" && roster.every(seatId => contribution.audience.includes(seatId));
    records.push({
      entrySequence: seq,
      round: contribution.windowId ? (windowRoundById.get(contribution.windowId) ?? 1) : 1,
      phase: isPublicLobby ? Phase.LOBBY : Phase.MINGLE,
      scope: isPublicLobby ? "public" : "huddle",
      speakerPlayerId: contribution.actorId,
      speakerLabel: seatNameById.get(contribution.actorId) ?? contribution.actorId,
      dialogueText: text,
      audiencePlayerIds: isPublicLobby ? null : [...contribution.audience],
      mentionedPlayerIds: extractSeatMentions(text, rosterPlayers, [contribution.addressedPlayerId]),
      lexicalTerms: tokenizeMemoryLexemes(text),
      embedding: null,
    });
  }

  for (const event of visibleEvents) {
    const serialized = typeof event === "string" ? event.trim() : JSON.stringify(event);
    if (!serialized) continue;
    seq += 1;
    records.push({
      entrySequence: seq,
      round: Math.max(1, director.windows.length),
      phase: Phase.LOBBY,
      scope: "huddle",
      speakerPlayerId: null,
      speakerLabel: "event",
      dialogueText: serialized,
      audiencePlayerIds: [actorId],
      mentionedPlayerIds: extractSeatMentions(serialized, rosterPlayers),
      lexicalTerms: tokenizeMemoryLexemes(serialized),
      embedding: null,
    });
  }

  return records;
}

function resolveSeatByNameOrId(
  seats: readonly { id: string; name: string }[],
  raw: string,
): { id: string; name: string } | undefined {
  const needle = raw.trim().toLowerCase();
  if (!needle) return undefined;
  return seats.find(seat => seat.id.toLowerCase() === needle || seat.name.trim().toLowerCase() === needle);
}

export function createPuzzlerToolExecutor(params: {
  actorId: string;
  roster: readonly string[];
  seats: readonly { id: string; name: string }[];
  director: CommunicationDirectorState;
  tools: readonly PackageTool[];
  remainingPluginLookups: number;
  loadVisibleEvents?: () => Promise<readonly unknown[]>;
  executePluginLookup?: (tool: PackageTool, input: unknown) => Promise<PackageLookupResult>;
  embedder?: MemoryEmbedder;
  embeddingCacheScope?: string;
  signal?: AbortSignal;
}): ModelToolExecutor {
  const { actorId, roster, seats, director, tools, loadVisibleEvents, executePluginLookup, embedder, embeddingCacheScope, signal } = params;
  let remainingLookups = Math.max(0, params.remainingPluginLookups);
  let cachedRecords: SeatMemoryRecord[] | null = null;

  const pluginToolByFnName = new Map<string, PackageTool>();
  const toolDefinitions: ModelToolDefinition[] = [PUZZLER_SEARCH_MEMORY_TOOL];
  const usedNames = new Set<string>([PUZZLER_SEARCH_MEMORY_TOOL.name]);

  for (const tool of tools) {
    let fnName = pluginToolFunctionName(tool.id);
    if (usedNames.has(fnName)) {
      let suffix = 2;
      while (usedNames.has(`${fnName}_${suffix}`)) suffix++;
      fnName = `${fnName}_${suffix}`;
    }
    usedNames.add(fnName);
    pluginToolByFnName.set(fnName, tool);
    toolDefinitions.push({
      name: fnName,
      description: `${tool.label} (read-only game check; plugin tool "${tool.id}").`,
      parameters: nativeCompetitionSchema(tool.inputSchema) as Record<string, unknown>,
    });
  }

  async function ensureMemoryRecords(): Promise<SeatMemoryRecord[]> {
    if (cachedRecords) return cachedRecords;
    let visibleEvents: readonly unknown[] = [];
    if (loadVisibleEvents) {
      try {
        visibleEvents = await loadVisibleEvents();
      } catch {
        visibleEvents = [];
      }
    }
    const baseRecords = buildPuzzlerSeatMemoryRecords({
      actorId,
      roster,
      seats,
      director,
      visibleEvents,
    });
    if (embedder && baseRecords.length > 0) {
      try {
        const docTexts = baseRecords.map(item => `${item.speakerLabel}: ${item.dialogueText}`);
        const resolvedVectors: Array<readonly number[] | null> = new Array(baseRecords.length).fill(null);
        const missingIndices: number[] = [];
        const missingTexts: string[] = [];
        const missingCacheKeys: string[] = [];

        for (let idx = 0; idx < docTexts.length; idx++) {
          const text = docTexts[idx]!;
          if (embeddingCacheScope) {
            const cacheKey = puzzlerDocumentCacheKey(embeddingCacheScope, text);
            const cachedVector = puzzlerDocumentEmbeddingCache.get(cacheKey);
            if (cachedVector) {
              resolvedVectors[idx] = cachedVector;
              continue;
            }
            missingIndices.push(idx);
            missingTexts.push(text);
            missingCacheKeys.push(cacheKey);
          } else {
            missingIndices.push(idx);
            missingTexts.push(text);
          }
        }

        if (missingTexts.length > 0) {
          const batch = await embedder.embedBatch(missingTexts, "document", signal);
          for (let missIdx = 0; missIdx < missingIndices.length; missIdx++) {
            const targetIdx = missingIndices[missIdx]!;
            const vector = batch.vectors[missIdx] ?? null;
            resolvedVectors[targetIdx] = vector;
            if (vector && embeddingCacheScope) {
              puzzlerDocumentEmbeddingCache.set(missingCacheKeys[missIdx]!, vector);
            }
          }
        }

        cachedRecords = baseRecords.map((item, idx) => ({
          ...item,
          embedding: resolvedVectors[idx] ?? null,
        }));
        return cachedRecords;
      } catch (error) {
        rethrowFatalEmbeddingError(error, signal);
        // Fail open to lexical BM25 + facet ranking if embedding is unavailable.
      }
    }
    cachedRecords = baseRecords;
    return cachedRecords;
  }

  return {
    maxToolRounds: Math.min(4, Math.max(2, remainingLookups + 1)),
    tools: toolDefinitions,
    async executeTool(toolName: string, rawArguments: string): Promise<string> {
      let parsed: unknown;
      try {
        parsed = rawArguments.trim() ? JSON.parse(rawArguments) : {};
      } catch {
        return JSON.stringify({ ok: false, error: "Tool arguments must be valid JSON." });
      }

      if (toolName === PUZZLER_SEARCH_MEMORY_TOOL.name) {
        const args = record(parsed) ?? {};
        const queryText = typeof args.query === "string" ? args.query.trim().slice(0, 300) : "";
        const rawSpeaker = typeof args.speaker === "string" ? args.speaker.trim() : "";
        const rawMentions = typeof args.mentions === "string" ? args.mentions.trim() : "";
        const speakerSeat = rawSpeaker ? resolveSeatByNameOrId(seats, rawSpeaker) : undefined;
        if (rawSpeaker && !speakerSeat) {
          return JSON.stringify({
            ok: false,
            error: `Unknown speaker "${rawSpeaker}". Valid seats: ${seats.map(s => `${s.name} (${s.id})`).join(", ")}.`,
          });
        }
        const mentionedSeat = rawMentions ? resolveSeatByNameOrId(seats, rawMentions) : undefined;
        if (rawMentions && !mentionedSeat) {
          return JSON.stringify({
            ok: false,
            error: `Unknown mentions "${rawMentions}". Valid seats: ${seats.map(s => `${s.name} (${s.id})`).join(", ")}.`,
          });
        }
        if (!queryText && !speakerSeat && !mentionedSeat) {
          return JSON.stringify({
            ok: false,
            error: "Provide a non-empty topic query, speaker, or mentions filter.",
          });
        }
        const rawScope = args.scope === "public" || args.scope === "private" ? args.scope : "all";
        const filterScopes = rawScope === "public"
          ? (["public"] as const)
          : rawScope === "private"
            ? (["huddle", "mingle"] as const)
            : undefined;

        const records = await ensureMemoryRecords();
        let queryEmbedding: readonly number[] | null | undefined;
        if (embedder && queryText) {
          try {
            const batch = await embedder.embedBatch([queryText], "query", signal);
            queryEmbedding = batch.vectors[0] ?? null;
          } catch (error) {
            rethrowFatalEmbeddingError(error, signal);
            queryEmbedding = null;
          }
        }
        const searchQuery: SeatMemorySearchQuery = {
          actorId,
          queryText,
          ...(queryEmbedding && { queryEmbedding }),
          ...(filterScopes && { filterScopes }),
          ...(speakerSeat && { filterSpeakerPlayerId: speakerSeat.id }),
          ...(mentionedSeat && { filterMentionedPlayerIds: [mentionedSeat.id] }),
          entityNameTerms: seats.flatMap(s => tokenizeMemoryLexemes(s.name)),
          limit: 8,
        };
        const candidates = rankSeatMemoryCandidates(records, searchQuery);
        return JSON.stringify({
          ok: true,
          matchCount: candidates.length,
          matches: candidates.map(item => ({
            round: item.round,
            channel: item.scope === "public" ? "public" : item.speakerPlayerId === null ? "visible_event" : "private",
            speaker: item.speakerLabel,
            text: item.dialogueText,
          })),
        });
      }

      const pluginTool = pluginToolByFnName.get(toolName);
      if (pluginTool && executePluginLookup) {
        if (remainingLookups <= 0) {
          return JSON.stringify({
            ok: false,
            error: "Plugin lookup limit reached for this turn. Submit your final decision now.",
          });
        }
        try {
          validateValue(pluginTool.inputSchema, parsed, `lookup ${pluginTool.id}`);
        } catch (error) {
          return JSON.stringify({
            ok: false,
            error: error instanceof Error ? error.message : "Invalid lookup arguments.",
          });
        }
        try {
          const answer = await executePluginLookup(pluginTool, parsed);
          remainingLookups -= 1;
          return JSON.stringify({
            ok: true,
            toolId: pluginTool.id,
            data: answer.data,
            ...(answer.board && { board: answer.board }),
            remainingLookups,
          });
        } catch (error) {
          if (error instanceof CompetitionRuntimeError && error.code !== "package_defect") {
            return JSON.stringify({ ok: false, error: error.message });
          }
          throw error;
        }
      }

      return JSON.stringify({ ok: false, error: `Unknown tool "${toolName}".` });
    },
  };
}

async function turnHistory(db: DrizzleDB, gameId: string, packageDigest: string, plan: PackageDecisionPlan, catalogIds: readonly string[], images: boolean) {
  const calls = schema.providerLogicalCalls, attempts = schema.providerCallAttempts;
  const [queries, rows] = await Promise.all([
    db.select().from(schema.puzzlerQueries).where(and(eq(schema.puzzlerQueries.gameId, gameId), eq(schema.puzzlerQueries.slot, plan.slot))).orderBy(asc(schema.puzzlerQueries.ordinal)),
    db.select({ id: attempts.id, evidence: attempts.responseCapture, evidenceHash: attempts.responseCaptureHash, outcome: attempts.outcomeKind,
      reason: attempts.outcomeMessage, transport: attempts.transport, model: attempts.modelName, revision: attempts.contextRevision,
      accepted: calls.acceptedAttemptId, value: calls.acceptedValue, valueHash: calls.acceptedValueSha256, coordinate: calls.semanticCoordinate,
    }).from(attempts).innerJoin(calls, eq(calls.id, attempts.logicalCallId)).where(and(eq(calls.gameId, gameId), eq(calls.actorId, plan.actorId),
      eq(attempts.status, "terminal"), inArray(attempts.catalogId, [...catalogIds]), sql`${calls.semanticCoordinate}->>'slot' = ${plan.slot}`)).orderBy(asc(attempts.attemptOrdinal)),
  ]);
  if (queries.length !== plan.queryCount) throw new Error("Puzzler lookup history differs from its decision plan");
  const completed: HistoryEntry[] = [], repairs: HistoryEntry[] = [];
  let priorRejections = 0, rejections = 0;
  for (let step = 0; step <= plan.queryCount; step++) {
    const inputHash = canonicalDigest(packagePlanAtReadCount(plan, step));
    const query = queries[step];
    const receipt = query && await readJson(query.receipt) as PackageReadReceipt | undefined;
    if (query && (query.ordinal !== step + 1 || query.inputHash !== inputHash || receipt?.inputHash !== inputHash)) throw new Error("Puzzler lookup receipt has a different input");
    let sawLookup = false;
    for (const row of rows.filter(item => record(item.coordinate)?.subcallOrdinal === step)) {
      const coordinate = record(row.coordinate);
      if (coordinate?.packageDigest !== packageDigest || coordinate.inputHash !== inputHash) throw new Error("Puzzler provider history differs from its frozen input");
      const rejected = consumesPuzzlerCorrection(row.outcome);
      const lookup = receipt && row.accepted === row.id && row.outcome === "usable";
      if (!rejected && !lookup) continue;
      const evidence = row.evidence && await readJson(row.evidence);
      if (evidence && sha256StableJson(evidence) !== row.evidenceHash) throw new Error("Puzzler provider evidence hash changed");
      const response = record(evidence?.response);
      const assistant = retainedTurnAssistant(response, row.transport, row.model);
      const revision = row.revision ?? 0;
      if (lookup) {
        const accepted = row.value && await readJson(row.value) as Decision | null;
        if (sawLookup || !accepted || !assistant || sha256StableJson(accepted) !== row.valueHash || canonicalDigest(accepted.decision) !== canonicalDigest(receipt.candidate)) throw new Error("Puzzler lookup lacks matching accepted provider evidence");
        sawLookup = true;
        const preview = images && receipt.previewImage && await readPackageBoardImage(receipt.previewImage);
        completed.push(retainedLookup(assistant, revision, receipt, 1 - step, preview || undefined));
      } else {
        rejections++;
        if (step < plan.queryCount) priorRejections++;
        const correction = makePuzzlerCorrection(typeof response?.text === "string" ? response.text : "", row.reason ?? "Choose a valid decision under the exact schema.");
        const entries = step < plan.queryCount ? completed : repairs;
        entries.push({ assistant, revision, reply: { role: "user", content: formatPuzzlerCorrection(correction) } });
      }
    }
    if (receipt && !sawLookup) throw new Error("Puzzler lookup receipt is missing its accepted response");
  }
  return { completed, repairs, priorRejections, rejections };
}

/**
 * Load accepted prior turns strictly before `currentBaseHead` for the same seat
 * and model so cross-turn reasoning continuations and prefix layout stay
 * deterministic across retries and restarts.
 */
async function priorSeatTurns(
  db: DrizzleDB,
  gameId: string,
  plan: PackageDecisionPlan,
  currentBaseHead: number | undefined,
  catalogIds: readonly string[],
  expectedSystemPrompt: string,
): Promise<PriorTurnEntry[]> {
  if (currentBaseHead === undefined || currentBaseHead <= 0) return [];
  const priorTurnRows = await db
    .select({
      slot: schema.puzzlerTurns.slot,
      baseHead: schema.puzzlerTurns.baseHead,
      plan: schema.puzzlerTurns.plan,
    })
    .from(schema.puzzlerTurns)
    .where(
      and(
        eq(schema.puzzlerTurns.gameId, gameId),
        eq(schema.puzzlerTurns.status, "accepted"),
        lt(schema.puzzlerTurns.baseHead, currentBaseHead),
      ),
    )
    .orderBy(desc(schema.puzzlerTurns.baseHead));

  if (priorTurnRows.length === 0) return [];

  const calls = schema.providerLogicalCalls;
  const attempts = schema.providerCallAttempts;
  const acceptedAttempts = await db
    .select({
      evidence: attempts.responseCapture,
      evidenceHash: attempts.responseCaptureHash,
      transport: attempts.transport,
      model: attempts.modelName,
      revision: attempts.contextRevision,
      coordinate: calls.semanticCoordinate,
    })
    .from(attempts)
    .innerJoin(calls, eq(calls.id, attempts.logicalCallId))
    .where(
      and(
        eq(calls.gameId, gameId),
        eq(calls.actorId, plan.actorId),
        inArray(attempts.catalogId, [...catalogIds]),
        eq(attempts.status, "terminal"),
        eq(attempts.outcomeKind, "usable"),
        sql`${calls.acceptedAttemptId} = ${attempts.id}`,
      ),
    )
    .orderBy(asc(attempts.attemptOrdinal));

  const latestAttemptBySlot = new Map<string, { subcallOrdinal: number; row: (typeof acceptedAttempts)[number] }>();
  for (const row of acceptedAttempts) {
    const coord = record(row.coordinate);
    const slot = typeof coord?.slot === "string" ? coord.slot : undefined;
    const subcallOrdinal = typeof coord?.subcallOrdinal === "number" ? coord.subcallOrdinal : 0;
    if (!slot || slot === plan.slot) continue;
    const existing = latestAttemptBySlot.get(slot);
    if (!existing || subcallOrdinal >= existing.subcallOrdinal) {
      latestAttemptBySlot.set(slot, { subcallOrdinal, row });
    }
  }

  // Traverse newest-first and stop as soon as MAX_PRIOR_SEAT_TURNS compatible turns
  // are collected, keeping payload reads O(1) bounded on long matches.
  const entries: PriorTurnEntry[] = [];
  for (const turnRow of priorTurnRows) {
    if (entries.length >= MAX_PRIOR_SEAT_TURNS) break;
    const matched = latestAttemptBySlot.get(turnRow.slot);
    if (!matched) continue;
    const priorPlan = await readJson(turnRow.plan) as PackageDecisionPlan;
    if (priorPlan.actorId !== plan.actorId) continue;
    if (withPuzzlerPromptGuidance(priorPlan.context.system) !== expectedSystemPrompt) continue;
    const { row } = matched;
    const evidence = row.evidence && await readJson(row.evidence);
    if (!evidence || (row.evidenceHash && sha256StableJson(evidence) !== row.evidenceHash)) continue;
    const response = record(evidence.response);
    const assistant = retainedTurnAssistant(response, row.transport, row.model);
    if (!assistant) continue;
    entries.push({
      user: { role: "user", content: priorPlan.context.user },
      assistant,
      revision: row.revision ?? 0,
      ...(priorPlan.context.compactableHistory?.length && { compactableSpans: priorPlan.context.compactableHistory }),
    });
  }

  return entries.reverse();
}

async function emitPuzzlerPrivateTrace(params: {
  db: DrizzleDB;
  gameId: string;
  ownerEpoch: string;
  eventSequence?: number;
  seat: { id: string; name: string };
  plan: PackageDecisionPlan;
  runtime: LlmProviderRuntime;
  acceptedAttemptId?: string;
  outcome: ProviderModelOutcome;
  initialMessages: readonly ModelInvocationMessage[];
  promptCacheKey: string;
  requestedReasoningEffort?: ModelReasoningEffort;
  decisionValue: Decision;
  traceStorage?: PrivateTraceStorageAdapter;
}): Promise<void> {
  const { db, gameId, ownerEpoch, eventSequence, seat, plan, runtime, acceptedAttemptId, outcome, initialMessages, promptCacheKey, requestedReasoningEffort, decisionValue, traceStorage } = params;
  const decisionRecord = record(decisionValue.decision);
  const action = isPackageLookup(decisionValue.decision)
    ? "puzzler.lookup"
    : plan.kind === "speech" && decisionRecord?.kind === "pass"
      ? "puzzler.pass"
      : `puzzler.${plan.kind}`;
  const finalMessages = (outcome.invocationMessages ?? initialMessages).map(m => ({
    role: m.role,
    content: m.content,
    ...(m.name && { name: m.name }),
    ...(m.toolCallId && { toolCallId: m.toolCallId }),
    ...(m.toolCalls?.length && {
      toolCalls: m.toolCalls.map(tc => ({
        ...(tc.id && { id: tc.id }),
        name: tc.name,
        arguments: tc.arguments,
      })),
    }),
  }));
  const usage = outcome.accounting?.usage
    ? {
        ...(outcome.accounting.usage.promptTokens !== undefined && { promptTokens: outcome.accounting.usage.promptTokens }),
        ...(outcome.accounting.usage.completionTokens !== undefined && { completionTokens: outcome.accounting.usage.completionTokens }),
        ...(outcome.accounting.usage.cachedTokens !== undefined && { cachedTokens: outcome.accounting.usage.cachedTokens }),
        ...(outcome.accounting.usage.cacheWriteTokens !== undefined && { cacheWriteTokens: outcome.accounting.usage.cacheWriteTokens }),
        ...(outcome.accounting.usage.reasoningTokens !== undefined && { reasoningTokens: outcome.accounting.usage.reasoningTokens }),
        ...(outcome.accounting.usage.totalTokens !== undefined && { totalTokens: outcome.accounting.usage.totalTokens }),
      }
    : undefined;
  const reasoningSummary = outcome.reasoning?.summary
    ? {
        provider: "openai_responses" as const,
        mode: outcome.reasoning.summary.mode,
        text: outcome.reasoning.summary.text,
        parts: [...outcome.reasoning.summary.parts],
        ...(outcome.reasoning.summary.outputItemIds?.length && {
          outputItemIds: [...outcome.reasoning.summary.outputItemIds],
        }),
      }
    : undefined;

  const trace: PrivateDecisionTrace = {
    version: 2,
    gameId,
    ownerEpoch,
    decisionId: acceptedAttemptId ? providerAcceptedDecisionId(acceptedAttemptId) : randomUUID(),
    action,
    actor: {
      id: seat.id,
      name: seat.name,
      role: "player",
    },
    createdAt: new Date().toISOString(),
    model: {
      provider: runtime.providerProfileId,
      providerProfileId: runtime.providerProfileId,
      catalogId: runtime.catalogId,
      name: runtime.modelId,
    },
    ...(requestedReasoningEffort && { requestedReasoningEffort }),
    reasoningPolicy: runtime.reasoningPolicy,
    prompt: { messages: finalMessages },
    request: {
      providerProfileId: runtime.providerProfileId,
      catalogId: runtime.catalogId,
      model: runtime.modelId,
      promptCacheKey,
      slot: plan.slot,
      subcallOrdinal: plan.queryCount,
      ...(eventSequence !== undefined && { expectedEventSequence: eventSequence }),
      ...(requestedReasoningEffort && { requestedReasoningEffort }),
      messages: finalMessages,
    },
    response: {
      transport: outcome.transport,
      raw: outcome.nativeResponse,
      ...(outcome.nativeExchangeResponses?.length && {
        rawExchanges: outcome.nativeExchangeResponses,
      }),
      finishReason: outcome.stopReason ?? outcome.status ?? null,
      content: outcome.text ?? null,
    },
    output: {
      decision: decisionValue.decision,
      thinking: decisionValue.thinking,
      ...(outcome.toolExchangeHistory?.length && {
        toolExchangeHistory: outcome.toolExchangeHistory,
      }),
    },
    ...(usage && Object.keys(usage).length > 0 && { usage }),
    ...(decisionValue.thinking && { emittedThinking: decisionValue.thinking }),
    ...(outcome.reasoning?.content && { reasoningContext: outcome.reasoning.content }),
    ...(reasoningSummary && { providerReasoningSummary: reasoningSummary }),
  };

  try {
    const result = await writePrivateDecisionTrace(
      db,
      {
        gameId,
        ownerEpoch,
        trace,
      },
      traceStorage ? { storage: traceStorage } : undefined,
    );
    if (!result.ok) {
      console.warn(`[puzzler] Private trace degraded for ${gameId}: ${result.error}`);
    }
  } catch (error) {
    console.warn(`[puzzler] Private trace sink failed for ${gameId}:`, error);
  }
}

export async function executePackageProviderDecision(
  run: PackageRun,
  plan: PackageDecisionPlan,
  options?: {
    runtimes?: readonly LlmProviderRuntime[];
    embedder?: MemoryEmbedder;
    embeddingClient?: GeminiMemoryEmbedderOptions["client"];
    traceStorage?: PrivateTraceStorageAdapter;
  },
): Promise<PackageProviderDecisionResult> {
  const { db, gameId, epoch, artifact: competition, input, signal } = run;
  const seat = input.seats.find(item => item.id === plan.actorId);
  const seatRoutes = seat ? seatProviderRoutes(seat) : [];
  if (!seat || !seatRoutes.length || seatRoutes[0]?.catalogId !== seat.model) throw new Error("Missing frozen contestant route");
  const allowedCatalogIds = seatRoutes.map(route => route.catalogId);
  const allowedCatalogSet = new Set(allowedCatalogIds);
  const runtimes = options?.runtimes ?? createLlmProviderRuntimesFromEnv(seatRoutes, process.env, {
    timeout: providerRequestTimeoutMs(process.env), openAIServiceTier: "auto", safetyIdentifier: gameSafetyIdentifier(gameId),
  });
  if (!runtimes?.length) throw new Error("No configured runtime for the frozen model");
  const images = runtimes.some(runtime => runtime.modelCapabilities.supportsImageInput);
  const supportsNativeTools = runtimes.every(runtime => runtime.modelCapabilities.supportsTools);
  const reasoning = resolvePuzzlerReasoningEffort(runtimes, input.reasoningEffort);
  const promptCacheKey = puzzlerPromptCacheKey(gameId, seat.id);
  const systemPrompt = withPuzzlerPromptGuidance(plan.context.system);

  const [turnRow] = await db
    .select({ baseHead: schema.puzzlerTurns.baseHead })
    .from(schema.puzzlerTurns)
    .where(and(eq(schema.puzzlerTurns.gameId, gameId), eq(schema.puzzlerTurns.slot, plan.slot)));
  const currentBaseHead = turnRow?.baseHead;

  const base = createApiProviderExecutionHooks(db, { gameId, ownerEpoch: epoch, captureBeforeValidation: true });
  let inFlightCheckpointCost = { actualCostMicrousd: 0, estimatedCostMicrousd: 0, missingCostEvidenceCount: 0 };
  const resetInFlightCheckpointCost = () => {
    inFlightCheckpointCost = { actualCostMicrousd: 0, estimatedCostMicrousd: 0, missingCostEvidenceCount: 0 };
  };
  const assertPuzzlerAdmission = async () => {
    if (input.maxProviderCostUsd !== undefined) {
      // The final admitted call may cross the threshold. Include the current attempt's
      // cumulative checkpointed tool-round cost so embeddings and continuations never
      // bypass maxProviderCostUsd before onTerminal flushes the attempt into rollups.
      await assertDurableSoftProviderBudget(db, {
        gameId,
        maxProviderCostUsd: input.maxProviderCostUsd,
        pending: inFlightCheckpointCost,
        createError: () => new PuzzlerBudgetError(),
      });
    }
    remainingExecutionTime(run.deadline);
  };
  const call = new ProviderExecutionCoordinator({ hooks: { ...base,
    onReserve: async intent => {
      if (!intent.preparedRequest.catalogId || !allowedCatalogSet.has(intent.preparedRequest.catalogId)) throw new Error("Puzzler model route changed");
      resetInFlightCheckpointCost();
      await assertPuzzlerAdmission();
      await base.onReserve?.(intent);
    },
    onCheckpoint: async checkpoint => {
      await base.onCheckpoint?.(checkpoint);
      if (checkpoint.accounting) {
        inFlightCheckpointCost = estimateAttemptCostForBudget({
          providerProfileId: checkpoint.preparedRequest.providerProfileId,
          catalogId: checkpoint.preparedRequest.catalogId,
          modelName: checkpoint.preparedRequest.model,
          accounting: checkpoint.accounting,
        });
      }
    },
    onReserveContinuation: async continuation => {
      if (!continuation.preparedRequest.catalogId || !allowedCatalogSet.has(continuation.preparedRequest.catalogId)) throw new Error("Puzzler model route changed");
      await assertPuzzlerAdmission();
      await base.onReserveContinuation?.(continuation);
    },
    onTerminal: async record => {
      resetInFlightCheckpointCost();
      return base.onTerminal?.(record);
    },
  } }).startCall({ gameId, ownerEpoch: epoch, actor: { id: seat.id, name: seat.name, role: "player" }, action: `puzzler.${plan.kind}`,
    semantic: { version: 1, kind: "puzzler_action", packageDigest: competition.packageDigest, inputHash: canonicalDigest(plan), slot: plan.slot, subcallOrdinal: plan.queryCount } });

  const readHistory = () => turnHistory(db, gameId, competition.packageDigest, plan, allowedCatalogIds, images);
  let [history, priorTurns] = await Promise.all([
    readHistory(),
    priorSeatTurns(db, gameId, plan, currentBaseHead, allowedCatalogIds, systemPrompt),
  ]);

  let toolExecutor: ModelToolExecutor | undefined;
  if (supportsNativeTools) {
    const loadedMatch = await loadPackageMatch(db, gameId, input);
    const embedder = options?.embedder ?? createHouseGameMemoryEmbedder({
      db,
      gameId,
      ownerEpoch: epoch,
      round: loadedMatch.checkpoint.rule.revision,
      phase: `puzzler.${plan.kind}`,
      coordinateKey: `puzzler:${plan.slot}:${plan.queryCount}:${plan.actorId}:${randomUUID()}`,
      ...(options?.embeddingClient ? { client: options.embeddingClient } : {}),
      beforeDispatch: async () => {
        try {
          await assertPuzzlerAdmission();
        } catch (admissionError) {
          if (admissionError instanceof PuzzlerBudgetError || admissionError instanceof PuzzlerTimeoutError) {
            // Block paid embedding dispatch before calling Gemini; the intra-turn
            // onReserveContinuation hook enforces the same soft-budget / execution-window
            // stop after persisting prior LLM round accounting.
            throw new EmbeddingBudgetAdmissionError(admissionError.message);
          }
          throw admissionError;
        }
      },
    });
    toolExecutor = createPuzzlerToolExecutor({
      actorId: plan.actorId,
      roster: input.initialize.roster,
      seats: input.seats.map(({ id, name }) => ({ id, name })),
      director: loadedMatch.checkpoint.director,
      tools: plan.tools,
      remainingPluginLookups: Math.max(0, MAX_PLUGIN_READS - plan.queryCount),
      embedder,
      ...(!options?.embedder ? { embeddingCacheScope: `${gameId}:${MEMORY_EMBEDDING_MODEL}` } : {}),
      signal,
      loadVisibleEvents: async () => {
        const eventRows = await db
          .select()
          .from(schema.puzzlerEvents)
          .where(and(eq(schema.puzzlerEvents.gameId, gameId), lte(schema.puzzlerEvents.sequence, loadedMatch.row.head)))
          .orderBy(asc(schema.puzzlerEvents.sequence));
        const domainEvents: unknown[] = [];
        for (const eventRow of eventRows) {
          const { body } = await readPackageEvent(eventRow);
          if (body.kind === "initialized" || body.kind === "domain") {
            domainEvents.push(...body.events);
          }
        }
        if (domainEvents.length === 0) return [];
        const observed = await callPackage<PackageObservation>(competition, "observe", {
          state: loadedMatch.checkpoint.rule.packageState,
          audience: { kind: "seat", playerId: plan.actorId },
          events: domainEvents,
        });
        return observed.visibleEvents ?? [];
      },
      executePluginLookup: async (tool, toolInput) => {
        const answer = await callPackage<{ kind: "lookup"; value: PackageLookupResult }>(
          competition,
          "compose_context",
          {
            kind: "lookup",
            observation: plan.input.observation,
            actorId: plan.actorId,
            toolId: tool.id,
            input: toolInput,
          },
        );
        if (answer.kind !== "lookup") throw new Error("Package lookup operation returned a different variant");
        return answer.value;
      },
    });
  }

  // Native tool-capable routes expose plugin lookups + search_memory through ModelToolExecutor
  // and keep the final structured output schema clean (`plan.actionSchema`). Non-tool routes
  // retain the legacy `plan.schema` (`anyOf` lookup) fallback.
  const decisionSchema = supportsNativeTools ? plan.actionSchema : plan.schema;
  const exact = objectSchema({ decision: decisionSchema, thinking: { type: "string", minLength: 1 } });
  const decode = (value: unknown) => {
    try { return { status: "valid" as const, value: validateValue<Decision>(exact, value, "Puzzler decision") }; }
    catch { return { status: "invalid" as const, message: "Return the exact decision and thinking fields under the supplied schema" }; }
  };
  const artifact = createExactStructuredOutputArtifact<unknown, Decision>({
    action: `puzzler.${plan.kind}.${canonicalDigest(plan)}`,
    name: "puzzler_decision",
    schema: nativeCompetitionSchema(exact) as Record<string, unknown>,
    acceptedValueUsesProviderSchema: true,
    decodeProviderPayload: decode,
    decodeAcceptedValue: decode,
  });

  const initialUser: ModelInvocationMessage = { role: "user", content: plan.context.user };
  if (images && plan.boardImage) {
    initialUser.images = [await readPackageBoardImage(plan.boardImage)];
    initialUser.imageTextContext = plan.context.user;
  }
  const turnContext = frozenTurnContext(
    [{ role: "system", content: systemPrompt }, initialUser],
    plan.context.compactableHistory,
    history.completed,
    priorTurns,
  );

  const result = await executeModelInvocation<Decision, Decision>({
    call,
    runtimes,
    maxAttempts: Math.max(1, PUZZLER_OUTPUT_ATTEMPTS - history.priorRejections),
    cancellationSignal: signal,
    attemptRepairs: revision => turnMessages(history.repairs, revision > 0 || history.completed.some(entry => entry.revision > 0) || priorTurns.some(entry => entry.revision > 0)),
    onRetry: async () => { history = await readHistory(); },
    invocation: {
      ...turnContext,
      appendOnly: true,
      promptCache: { key: promptCacheKey, ttl: "30m" },
      ...(plan.character && { compactionCharacter: puzzlerCompactionCharacter(plan.character) }),
      ...(toolExecutor && { toolExecutor }),
      result: { kind: "structured", artifact, ...(runtimes.some(runtime => runtime.providerProfileId === "anthropic") && { fieldBounds: "host-validated" }) },
      outputTokenLimit: 4096,
      ...(reasoning && { reasoning }),
    },
    validate: (_outcome, value) => value ? { status: "usable", value } : { status: "unusable", kind: "malformed_output", message: "Missing exact Puzzler decision" },
    validateSemantic: async (value): Promise<ProviderCandidateValidation<Decision>> => {
      if (isPackageLookup(value.decision) && history.rejections >= PUZZLER_OUTPUT_ATTEMPTS - 1) return { status: "unusable", kind: "malformed_output", message: "Choose a final game action. Lookups are closed." };
      try { await validatePackageDecision(run, plan, value.decision); return { status: "usable", value }; }
      catch (error) {
        if (error instanceof CompetitionRuntimeError && error.code !== "package_defect") return { status: "unusable", kind: "malformed_output", message: error.message };
        throw error;
      }
    },
  });

  if (result.liveOutcome) {
    await emitPuzzlerPrivateTrace({
      db,
      gameId,
      ownerEpoch: epoch,
      eventSequence: currentBaseHead !== undefined ? currentBaseHead + 1 : undefined,
      seat: { id: seat.id, name: seat.name },
      plan,
      runtime: runtimes[result.manifestPosition]!,
      acceptedAttemptId: result.acceptedAttemptId,
      outcome: result.liveOutcome,
      initialMessages: turnContext.messages,
      promptCacheKey,
      requestedReasoningEffort: reasoning?.effort,
      decisionValue: result.value,
      ...(options?.traceStorage && { traceStorage: options.traceStorage }),
    });
  }

  return { decision: result.value.decision, thinking: result.value.thinking };
}
