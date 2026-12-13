import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, or, sql } from "drizzle-orm";
import {
  actorProviderManifest,
  buildDiaryHighlightId,
  createLlmProviderRuntimesFromEnv,
  diaryHighlightBudget,
  gameSafetyIdentifier,
  LLMHouseInterviewer,
  normalizeOpenAIRequestServiceTier,
  Phase,
  TemplateHouseInterviewer,
  type DiaryHighlightCandidate,
  type IHouseInterviewer,
} from "@influence/engine";
import { schema, type DrizzleDB } from "../db/index.js";
import type { DiaryHighlightPublicationSource, PublishedDiaryHighlightEntry } from "../db/schema.js";
import { providerRequestTimeoutMs } from "./provider-request-timeout.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";

export const PUBLISHED_DIARY_HIGHLIGHT_ID_OFFSET = 1_000_000_000;

export class DiaryHighlightCurationError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 503 = 400,
    readonly code: string = "invalid_diary_curation",
  ) {
    super(message);
  }
}

export class DiaryHighlightRevisionConflict extends DiaryHighlightCurationError {
  constructor(
    message: string,
    readonly current: DiaryHighlightCurationState,
  ) {
    super(message, 409, "revision_conflict");
  }
}

export interface DiaryExchangeRecord {
  /** Stable pair key `${questionTranscriptId}:${answerTranscriptId}`. */
  exchangeKey: string;
  highlightId: string;
  questionTranscriptId: number;
  answerTranscriptId: number;
  /** Synthetic transcript ID emitted into viewer/Studio when published. */
  publishedQuestionTranscriptId: number;
  publishedAnswerTranscriptId: number;
  /** Original emitted highlight transcript IDs if this exchange aired during gameplay. */
  originalQuestionTranscriptId: number | null;
  originalAnswerTranscriptId: number | null;
  playerId: string;
  playerName: string;
  isJuror: boolean;
  round: number;
  precedingPhase: Phase;
  exchangeIndex: number;
  questionText: string;
  answerText: string;
  thinking: string | null;
  timestamp: number;
  /** Whether this exchange originally aired during live gameplay. */
  defaultAired: boolean;
  /** Whether this exchange is currently live in the active canonical revision. */
  live: boolean;
}

export interface DiaryHighlightCurationState {
  gameId: string;
  slug: string;
  status: string;
  /** 0 = original gameplay highlights (no override publication yet). */
  revision: number;
  source: "original" | DiaryHighlightPublicationSource;
  publishedAt: string | null;
  publishedBy: string | null;
  totalExchanges: number;
  liveCount: number;
  exchanges: DiaryExchangeRecord[];
}

export interface HouseDiaryBackfillSuggestion {
  exchangeKeys: string[];
  notes: string[];
  sessionsEvaluated: number;
}

type TranscriptRowLike = typeof schema.transcripts.$inferSelect;
type PublicationRow = typeof schema.gameDiaryHighlightPublications.$inferSelect;

function parseToPlayerIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function normalizePhase(value: string): Phase {
  return Object.values(Phase).includes(value as Phase) ? (value as Phase) : Phase.FORMAT_RESOLVE;
}

interface SeatIdentity {
  id: string;
  name: string;
}

function resolveDiaryRowRoleAndPlayer(
  row: Pick<TranscriptRowLike, "fromPlayerId" | "speakerPlayerId" | "toPlayerIds">,
  seatsById: Map<string, SeatIdentity>,
  seatsByLowerName: Map<string, SeatIdentity>,
): { isQuestion: boolean; player: SeatIdentity; isJurorLabel: boolean } | null {
  const from = row.fromPlayerId?.trim() ?? null;
  const speaker = row.speakerPlayerId?.trim() ?? null;
  const toIds = parseToPlayerIds(row.toPlayerIds);
  const jurorSuffixPattern = /\s*\(juror\)$/i;
  const isJurorLabel = Boolean((from && jurorSuffixPattern.test(from)) || (speaker && jurorSuffixPattern.test(speaker)));

  const lookup = (token: string | null | undefined): SeatIdentity | null => {
    if (!token) return null;
    const direct = seatsById.get(token) ?? seatsByLowerName.get(token.toLowerCase());
    if (direct) return direct;
    const stripped = token.replace(jurorSuffixPattern, "").trim();
    if (stripped && stripped !== token) {
      return seatsById.get(stripped) ?? seatsByLowerName.get(stripped.toLowerCase()) ?? null;
    }
    return null;
  };

  if (from?.startsWith("House -> ")) {
    const targetName = from.slice("House -> ".length).trim();
    const player = lookup(toIds[0]) ?? lookup(targetName);
    return player ? { isQuestion: true, player, isJurorLabel } : null;
  }

  if (from === null && !speaker && toIds.length === 1) {
    const player = lookup(toIds[0]);
    return player ? { isQuestion: true, player, isJurorLabel } : null;
  }

  const player = lookup(speaker) ?? lookup(from);
  return player ? { isQuestion: false, player, isJurorLabel } : null;
}

/**
 * Extract all paired raw `scope: "diary"` Q&A exchanges from immutable transcript rows,
 * inferring each session's preceding phase chronologically when not explicitly recorded.
 */
export function extractDiaryExchangesFromTranscriptRows(
  rows: readonly TranscriptRowLike[],
  seats: readonly SeatIdentity[],
  eliminatedBeforeTimestamp?: (playerId: string, timestamp: number) => boolean,
): Omit<DiaryExchangeRecord, "live">[] {
  const ordered = [...rows].sort((a, b) => a.timestamp - b.timestamp || a.id - b.id);
  const seatsById = new Map(seats.map((seat) => [seat.id, seat]));
  const seatsByLowerName = new Map(seats.map((seat) => [seat.name.toLowerCase(), seat]));

  // Map original emitted diaryHighlight rows so we know which exchanges aired by default
  const originalHighlightByHighlightId = new Map<string, { qId: number | null; aId: number | null; textQ?: string; textA?: string }>();
  const originalHighlightByPlayerRoundText = new Map<string, { highlightId: string; qId: number | null; aId: number | null }>();
  for (const row of ordered) {
    const hl = row.safeContext?.diaryHighlight;
    if (!hl) continue;
    const entry = originalHighlightByHighlightId.get(hl.highlightId) ?? { qId: null, aId: null };
    if (hl.role === "question") {
      entry.qId = row.id;
      entry.textQ = row.text;
    } else {
      entry.aId = row.id;
      entry.textA = row.text;
    }
    originalHighlightByHighlightId.set(hl.highlightId, entry);
  }
  for (const [highlightId, pair] of originalHighlightByHighlightId) {
    if (pair.textQ !== undefined && pair.textA !== undefined) {
      const firstRow = ordered.find((r) => r.id === pair.qId);
      const hl = firstRow?.safeContext?.diaryHighlight;
      if (hl) {
        originalHighlightByPlayerRoundText.set(`${firstRow!.round}:${hl.playerId}:${pair.textQ}\0${pair.textA}`, {
          highlightId,
          qId: pair.qId,
          aId: pair.aId,
        });
      }
    }
  }

  let lastNonDiaryPhase: Phase = Phase.OPENING_STATEMENTS;
  let lastRound = 0;

  // Pending unpaired questions per (round, precedingPhase, playerId) FIFO
  const pendingByKey = new Map<string, TranscriptRowLike[]>();
  const exchangeCountBySessionPlayer = new Map<string, number>();
  const extracted: Omit<DiaryExchangeRecord, "live">[] = [];

  for (const row of ordered) {
    if (row.round !== lastRound) {
      lastRound = row.round;
      lastNonDiaryPhase = row.round <= 1 ? Phase.OPENING_STATEMENTS : Phase.FORMAT_RESOLVE;
    }
    if (row.phase !== Phase.DIARY_ROOM && row.phase !== Phase.INIT) {
      lastNonDiaryPhase = normalizePhase(row.phase);
    }
    if (row.scope !== "diary") continue;

    const resolved = resolveDiaryRowRoleAndPlayer(row, seatsById, seatsByLowerName);
    if (!resolved) continue;

    const sessionPhase = lastNonDiaryPhase;
    const sessionPlayerKey = `${row.round}:${sessionPhase}:${resolved.player.id}`;
    if (resolved.isQuestion) {
      const queue = pendingByKey.get(sessionPlayerKey) ?? [];
      queue.push(row);
      pendingByKey.set(sessionPlayerKey, queue);
      continue;
    }

    const queue = pendingByKey.get(sessionPlayerKey);
    const questionRow = queue?.shift();
    if (!questionRow) continue;

    const nextIndex = (exchangeCountBySessionPlayer.get(sessionPlayerKey) ?? 0) + 1;
    exchangeCountBySessionPlayer.set(sessionPlayerKey, nextIndex);

    const exactOriginal = originalHighlightByPlayerRoundText.get(
      `${row.round}:${resolved.player.id}:${questionRow.text}\0${row.text}`,
    );
    const highlightId = exactOriginal?.highlightId
      ?? buildDiaryHighlightId(row.round, sessionPhase, `${resolved.player.id}:${nextIndex}`);
    const isJuror = (eliminatedBeforeTimestamp ? eliminatedBeforeTimestamp(resolved.player.id, row.timestamp) : false)
      || resolved.isJurorLabel
      || Boolean(questionRow.fromPlayerId && /\s*\(juror\)$/i.test(questionRow.fromPlayerId.trim()));

    const retainedOriginalPair = exactOriginal && exactOriginal.qId !== null && exactOriginal.aId !== null
      ? { qId: exactOriginal.qId, aId: exactOriginal.aId }
      : null;

    extracted.push({
      exchangeKey: `${questionRow.id}:${row.id}`,
      highlightId,
      questionTranscriptId: questionRow.id,
      answerTranscriptId: row.id,
      publishedQuestionTranscriptId: retainedOriginalPair?.qId ?? (PUBLISHED_DIARY_HIGHLIGHT_ID_OFFSET + questionRow.id),
      publishedAnswerTranscriptId: retainedOriginalPair?.aId ?? (PUBLISHED_DIARY_HIGHLIGHT_ID_OFFSET + row.id),
      originalQuestionTranscriptId: exactOriginal?.qId ?? null,
      originalAnswerTranscriptId: exactOriginal?.aId ?? null,
      playerId: resolved.player.id,
      playerName: resolved.player.name,
      isJuror,
      round: row.round,
      precedingPhase: sessionPhase,
      exchangeIndex: nextIndex,
      questionText: questionRow.text,
      answerText: row.text,
      thinking: row.thinking ?? null,
      timestamp: questionRow.timestamp,
      defaultAired: Boolean(exactOriginal),
    });
  }

  return extracted;
}

/**
 * Read the latest published Diary Highlight revision for a game (optionally bounded by publicationCutoff).
 */
export async function readLatestDiaryHighlightPublication(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
  publicationCutoff?: string,
): Promise<PublicationRow | null> {
  const where = publicationCutoff
    ? and(
        eq(schema.gameDiaryHighlightPublications.gameId, gameId),
        sql`${schema.gameDiaryHighlightPublications.createdAt}::timestamptz <= ${publicationCutoff}::timestamptz`,
      )
    : eq(schema.gameDiaryHighlightPublications.gameId, gameId);
  const [row] = await db
    .select()
    .from(schema.gameDiaryHighlightPublications)
    .where(where)
    .orderBy(desc(schema.gameDiaryHighlightPublications.revision))
    .limit(1);
  return row ?? null;
}

/**
 * Apply an active Diary Highlight publication revision to immutable transcript rows in memory:
 * - When `publication` is null, returns `rows` unchanged (zero historical regression).
 * - When `publication` is non-null, replaces original emitted `diaryHighlight` rows with synthetic
 *   viewer-only rows backed by the referenced immutable raw `scope: "diary"` rows, preserving all
 *   raw `scope: "diary"` rows for the Inspector Diary tab.
 */
export function applyDiaryHighlightPublicationToTranscriptRows(
  rows: readonly TranscriptRowLike[],
  publication: Pick<PublicationRow, "entries"> | null,
  playerNameById?: ReadonlyMap<string, string>,
): TranscriptRowLike[] {
  if (!publication) return [...rows];

  const byId = new Map(rows.map((row) => [row.id, row]));
  // Index originally aired diaryHighlight pairs so retained exchanges keep their exact
  // original transcript IDs and entrySequence (preserving recorded audio & visual coordinates).
  type OriginalAiredPair = { highlightId: string; qRow: TranscriptRowLike; aRow: TranscriptRowLike };
  const originalPartials = new Map<string, { qRow?: TranscriptRowLike; aRow?: TranscriptRowLike }>();
  for (const row of rows) {
    const hl = row.safeContext?.diaryHighlight;
    if (!hl) continue;
    const partial = originalPartials.get(hl.highlightId) ?? {};
    if (hl.role === "question") partial.qRow = row;
    else partial.aRow = row;
    originalPartials.set(hl.highlightId, partial);
  }
  const originalByHighlightId = new Map<string, OriginalAiredPair>();
  const originalByPlayerRoundText = new Map<string, OriginalAiredPair>();
  for (const [highlightId, partial] of originalPartials) {
    if (!partial.qRow || !partial.aRow) continue;
    const hl = partial.qRow.safeContext?.diaryHighlight;
    if (!hl) continue;
    const pair: OriginalAiredPair = { highlightId, qRow: partial.qRow, aRow: partial.aRow };
    originalByHighlightId.set(highlightId, pair);
    originalByPlayerRoundText.set(
      `${partial.qRow.round}:${hl.playerId}:${partial.qRow.text}\0${partial.aRow.text}`,
      pair,
    );
  }
  const claimedOriginalHighlightIds = new Set<string>();
  const claimOriginalAiredPair = (
    entry: PublicationRow["entries"][number],
    qRow: TranscriptRowLike,
    aRow: TranscriptRowLike,
  ): OriginalAiredPair | null => {
    const direct = originalByHighlightId.get(entry.highlightId);
    if (
      direct
      && !claimedOriginalHighlightIds.has(direct.highlightId)
      && direct.qRow.safeContext?.diaryHighlight?.playerId === entry.playerId
      && direct.qRow.text === qRow.text
      && direct.aRow.text === aRow.text
    ) {
      claimedOriginalHighlightIds.add(direct.highlightId);
      return direct;
    }
    const byContent = originalByPlayerRoundText.get(
      `${entry.round}:${entry.playerId}:${qRow.text}\0${aRow.text}`,
    );
    if (byContent && !claimedOriginalHighlightIds.has(byContent.highlightId)) {
      claimedOriginalHighlightIds.add(byContent.highlightId);
      return byContent;
    }
    return null;
  };

  // Keep every non-highlight row (including all raw scope="diary" rows for Inspector)
  const baseRows = rows.filter((row) => !row.safeContext?.diaryHighlight);
  const synthesized: TranscriptRowLike[] = [];

  // Group published exchanges by session so parallel raw diary interviews never interleave
  // (e.g. Lyra Q, Sage Q, Lyra A, Sage A -> Lyra Q, Lyra A, Sage Q, Sage A) across viewer,
  // Studio Source, Studio Selected cut, and exports.
  type ValidPublishedPair = {
    entry: PublicationRow["entries"][number];
    qRow: TranscriptRowLike;
    aRow: TranscriptRowLike;
    sharedEventSeq: number | null;
    sessionKey: string;
  };
  const sessions = new Map<string, ValidPublishedPair[]>();
  for (const entry of publication.entries) {
    const qRow = byId.get(entry.questionTranscriptId);
    const aRow = byId.get(entry.answerTranscriptId);
    if (!qRow || !aRow || qRow.scope !== "diary" || aRow.scope !== "diary") continue;
    const sharedEventSeq = qRow.firstDurableEventSequence ?? aRow.firstDurableEventSequence;
    const sessionKey = `${entry.round}:${entry.precedingPhase}:${sharedEventSeq ?? "none"}`;
    const list = sessions.get(sessionKey) ?? [];
    list.push({ entry, qRow, aRow, sharedEventSeq, sessionKey });
    sessions.set(sessionKey, list);
  }

  for (const pairs of sessions.values()) {
    pairs.sort(
      (left, right) =>
        Math.min(left.qRow.timestamp, left.aRow.timestamp) - Math.min(right.qRow.timestamp, right.aRow.timestamp)
        || left.qRow.id - right.qRow.id,
    );
    const slotTimes = pairs
      .flatMap((pair) => [pair.qRow.timestamp, pair.aRow.timestamp])
      .sort((a, b) => a - b);
    let prevTs = -Infinity;

    for (const [pairIndex, { entry, qRow, aRow, sharedEventSeq }] of pairs.entries()) {
      const playerName = playerNameById?.get(entry.playerId) ?? aRow.fromPlayerId ?? entry.playerId;
      const rawQSlot = slotTimes[pairIndex * 2] ?? qRow.timestamp;
      const rawASlot = slotTimes[pairIndex * 2 + 1] ?? Math.max(rawQSlot + 1, aRow.timestamp);
      const questionTimestamp = pairIndex === 0 ? rawQSlot : Math.max(prevTs + 1, rawQSlot);
      const answerTimestamp = Math.max(questionTimestamp + 1, rawASlot);
      prevTs = answerTimestamp;
      const originalPair = claimOriginalAiredPair(entry, qRow, aRow);

      synthesized.push({
        ...qRow,
        id: originalPair?.qRow.id ?? (PUBLISHED_DIARY_HIGHLIGHT_ID_OFFSET + qRow.id),
        entrySequence: originalPair?.qRow.entrySequence ?? qRow.entrySequence,
        round: entry.round,
        phase: Phase.DIARY_ROOM,
        scope: "system",
        dialogueKind: "system_announcement",
        fromPlayerId: null,
        speakerPlayerId: null,
        toPlayerIds: null,
        audiencePlayerIds: [],
        firstDurableEventSequence: originalPair?.qRow.firstDurableEventSequence ?? sharedEventSeq,
        timestamp: questionTimestamp,
        thinking: null,
        safeContext: {
          version: 1,
          diaryHighlight: {
            highlightId: originalPair?.highlightId ?? entry.highlightId,
            role: "question",
            playerId: entry.playerId,
            precedingPhase: entry.precedingPhase,
            exchangeIndex: entry.exchangeIndex,
            ...(entry.isJuror ? { isJuror: true } : {}),
          },
        },
      });

      synthesized.push({
        ...aRow,
        id: originalPair?.aRow.id ?? (PUBLISHED_DIARY_HIGHLIGHT_ID_OFFSET + aRow.id),
        entrySequence: originalPair?.aRow.entrySequence ?? aRow.entrySequence,
        round: entry.round,
        phase: Phase.DIARY_ROOM,
        scope: "system",
        dialogueKind: "system_announcement",
        fromPlayerId: playerName,
        speakerPlayerId: entry.playerId,
        toPlayerIds: null,
        audiencePlayerIds: [],
        firstDurableEventSequence: originalPair?.aRow.firstDurableEventSequence ?? sharedEventSeq,
        timestamp: answerTimestamp,
        safeContext: {
          version: 1,
          diaryHighlight: {
            highlightId: originalPair?.highlightId ?? entry.highlightId,
            role: "answer",
            playerId: entry.playerId,
            precedingPhase: entry.precedingPhase,
            exchangeIndex: entry.exchangeIndex,
            ...(entry.isJuror ? { isJuror: true } : {}),
          },
        },
      });
    }
  }

  return [...baseRows, ...synthesized].sort((a, b) => a.timestamp - b.timestamp || a.id - b.id);
}

async function resolveGameAndSeats(
  db: Pick<DrizzleDB, "select">,
  idOrSlug: string,
) {
  const [game] = await db
    .select({
      id: schema.games.id,
      slug: schema.games.slug,
      gameKind: schema.games.gameKind,
      status: schema.games.status,
      config: schema.games.config,
    })
    .from(schema.games)
    .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)))
    .limit(1);

  if (!game || game.gameKind !== "influence") {
    throw new DiaryHighlightCurationError("Influence game not found", 404, "game_not_found");
  }

  const [playerRows, transcriptRows, eliminationEvents] = await Promise.all([
    db
      .select({ id: schema.gamePlayers.id, persona: schema.gamePlayers.persona })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, game.id))
      .orderBy(asc(schema.gamePlayers.joinedAt), asc(schema.gamePlayers.id)),
    db
      .select()
      .from(schema.transcripts)
      .where(eq(schema.transcripts.gameId, game.id))
      .orderBy(asc(schema.transcripts.timestamp), asc(schema.transcripts.id)),
    db
      .select({ envelope: schema.gameEvents.envelope })
      .from(schema.gameEvents)
      .where(and(eq(schema.gameEvents.gameId, game.id), eq(schema.gameEvents.eventType, "player.eliminated")))
      .orderBy(asc(schema.gameEvents.sequence)),
  ]);

  const seats: SeatIdentity[] = playerRows.map((seat) => {
    try {
      const parsed = JSON.parse(seat.persona) as { name?: unknown };
      return { id: seat.id, name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : seat.id };
    } catch {
      return { id: seat.id, name: seat.id };
    }
  });

  const eliminatedAtByPlayerId = new Map<string, number>();
  for (const row of eliminationEvents) {
    const env = row.envelope as { timestamp?: unknown; payload?: { playerId?: unknown } };
    const pid = typeof env.payload?.playerId === "string" ? env.payload.playerId : null;
    const ts = typeof env.timestamp === "string" ? Date.parse(env.timestamp) : NaN;
    if (pid && Number.isFinite(ts) && !eliminatedAtByPlayerId.has(pid)) {
      eliminatedAtByPlayerId.set(pid, ts);
    }
  }

  return { game, seats, transcriptRows, eliminatedAtByPlayerId };
}

/**
 * Read the complete Diary Room curation state for Studio / producer tools:
 * all raw `scope: "diary"` Q&A pairs plus which ones are currently live in the canonical revision.
 */
export async function readDiaryHighlightCurationState(
  db: Pick<DrizzleDB, "select">,
  idOrSlug: string,
): Promise<DiaryHighlightCurationState> {
  const { game, seats, transcriptRows, eliminatedAtByPlayerId } = await resolveGameAndSeats(db, idOrSlug);
  const latest = await readLatestDiaryHighlightPublication(db, game.id);
  const extracted = extractDiaryExchangesFromTranscriptRows(
    transcriptRows,
    seats,
    (playerId, ts) => {
      const elimTs = eliminatedAtByPlayerId.get(playerId);
      return elimTs !== undefined && elimTs <= ts;
    },
  );

  const liveKeys = latest
    ? new Set(latest.entries.map((entry) => `${entry.questionTranscriptId}:${entry.answerTranscriptId}`))
    : new Set(extracted.filter((item) => item.defaultAired).map((item) => item.exchangeKey));

  const exchanges: DiaryExchangeRecord[] = extracted.map((item) => ({
    ...item,
    live: liveKeys.has(item.exchangeKey),
  }));

  return {
    gameId: game.id,
    slug: game.slug,
    status: game.status,
    revision: latest?.revision ?? 0,
    source: latest?.source ?? "original",
    publishedAt: latest?.createdAt ?? null,
    publishedBy: latest?.createdBy ?? null,
    totalExchanges: exchanges.length,
    liveCount: exchanges.filter((e) => e.live).length,
    exchanges,
  };
}

/**
 * Publish a new canonical Diary Room highlight revision (optimistically fenced by `expectedRevision`).
 * Never mutates immutable `transcripts` rows; invalidates cached public viewer projections immediately.
 */
export async function publishDiaryHighlightRevision(
  db: DrizzleDB,
  idOrSlug: string,
  userId: string,
  input: {
    expectedRevision: number;
    source: DiaryHighlightPublicationSource;
    exchangeKeys: readonly string[];
  },
): Promise<DiaryHighlightCurationState> {
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
    throw new DiaryHighlightCurationError("expectedRevision must be a non-negative integer", 400);
  }
  if (!Array.isArray(input.exchangeKeys) || input.exchangeKeys.some((k) => typeof k !== "string")) {
    throw new DiaryHighlightCurationError("exchangeKeys must be an array of strings", 400);
  }
  const dedupedKeys = [...new Set(input.exchangeKeys)];

  const { gameId } = await db.transaction(async (tx) => {
    const [gameRow] = await tx
      .select({ id: schema.games.id, status: schema.games.status, gameKind: schema.games.gameKind })
      .from(schema.games)
      .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)))
      .for("update");

    if (!gameRow || gameRow.gameKind !== "influence") {
      throw new DiaryHighlightCurationError("Influence game not found", 404, "game_not_found");
    }
    if (gameRow.status !== "completed") {
      throw new DiaryHighlightCurationError(
        "Diary Room highlight revisions can only be published for completed games",
        409,
        "game_not_completed",
      );
    }

    const current = await readDiaryHighlightCurationState(tx, gameRow.id);
    if (current.revision !== input.expectedRevision) {
      throw new DiaryHighlightRevisionConflict(
        `Diary Room highlights were updated to revision ${current.revision}. Reload and review before publishing.`,
        current,
      );
    }

    const byKey = new Map(current.exchanges.map((ex) => [ex.exchangeKey, ex]));
    const selectedEntries: PublishedDiaryHighlightEntry[] = [];
    for (const key of dedupedKeys) {
      const exchange = byKey.get(key);
      if (!exchange) {
        throw new DiaryHighlightCurationError(`Unknown Diary Room exchange key: ${key}`, 400, "unknown_exchange");
      }
      selectedEntries.push({
        highlightId: exchange.highlightId,
        questionTranscriptId: exchange.questionTranscriptId,
        answerTranscriptId: exchange.answerTranscriptId,
        playerId: exchange.playerId,
        round: exchange.round,
        precedingPhase: exchange.precedingPhase,
        exchangeIndex: exchange.exchangeIndex,
        ...(exchange.isJuror ? { isJuror: true } : {}),
      });
    }

    // Preserve canonical chronological order regardless of checkbox toggle order
    selectedEntries.sort((a, b) => {
      const exA = byKey.get(`${a.questionTranscriptId}:${a.answerTranscriptId}`)!;
      const exB = byKey.get(`${b.questionTranscriptId}:${b.answerTranscriptId}`)!;
      return exA.timestamp - exB.timestamp || exA.questionTranscriptId - exB.questionTranscriptId;
    });

    await tx.insert(schema.gameDiaryHighlightPublications).values({
      id: randomUUID(),
      gameId: gameRow.id,
      revision: current.revision + 1,
      source: input.source,
      createdBy: userId,
      entries: selectedEntries,
      createdAt: new Date().toISOString(),
    });

    return { gameId: gameRow.id };
  });

  await refreshPublicProjectionsBestEffort(db, {
    kind: "game_changed",
    gameId,
    views: ["transcript", "presentation", "visual"],
  });

  return readDiaryHighlightCurationState(db, gameId);
}

function createHouseInterviewerForBackfill(
  gameId: string,
  gameConfig: Record<string, unknown>,
): IHouseInterviewer {
  if (process.env.INFLUENCE_API_TEST_MOCK_RUNNER === "true") {
    return new TemplateHouseInterviewer();
  }
  const manifest = actorProviderManifest(gameConfig, { role: "house" });
  const runtimes = createLlmProviderRuntimesFromEnv(manifest, process.env, {
    openAIServiceTier: normalizeOpenAIRequestServiceTier(gameConfig.serviceTier) ?? "flex",
    timeout: providerRequestTimeoutMs(process.env),
    safetyIdentifier: gameSafetyIdentifier(gameId),
  });
  const primary = runtimes?.[0];
  const resolved = manifest[0];
  if (!runtimes || !primary || !resolved) {
    throw new DiaryHighlightCurationError(
      "House LLM provider is not configured for Diary Room backfill",
      503,
      "provider_unavailable",
    );
  }
  return new LLMHouseInterviewer(primary.adapter, resolved.modelId, {
    gameId,
    providerProfileId: resolved.providerProfile.id,
    catalogId: resolved.catalogId,
    modelCapabilities: resolved.model.capabilities,
    reasoningPolicy: resolved.reasoningPolicy,
    providerManifest: runtimes,
    structuredOutputTimeoutMs: providerRequestTimeoutMs(process.env),
    houseSummaryTimeoutMs: providerRequestTimeoutMs(process.env),
  });
}

/**
 * Run The House's discerning producer selection across every raw Diary Room session in a completed game.
 * - `publish: false` returns the House's suggested `exchangeKeys` + notes so a producer can review/tweak in Studio.
 * - `publish: true` immediately publishes the House's picks as a new canonical `house_backfill` revision.
 */
export async function runHouseDiaryHighlightBackfill(
  db: DrizzleDB,
  idOrSlug: string,
  userId: string,
  options: {
    expectedRevision: number;
    publish: boolean;
    houseInterviewer?: IHouseInterviewer;
  },
): Promise<{
  suggestion: HouseDiaryBackfillSuggestion;
  state: DiaryHighlightCurationState;
}> {
  const { game, seats, transcriptRows, eliminatedAtByPlayerId } = await resolveGameAndSeats(db, idOrSlug);
  if (game.status !== "completed") {
    throw new DiaryHighlightCurationError(
      "Diary Room House backfill requires a completed game",
      409,
      "game_not_completed",
    );
  }

  const current = await readDiaryHighlightCurationState(db, game.id);
  if (current.revision !== options.expectedRevision) {
    throw new DiaryHighlightRevisionConflict(
      `Diary Room highlights were updated to revision ${current.revision}. Reload before running House backfill.`,
      current,
    );
  }

  const gameConfig = (() => {
    try {
      const parsed = JSON.parse(game.config) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  })();

  const house = options.houseInterviewer ?? createHouseInterviewerForBackfill(game.id, gameConfig);
  if (!house.selectDiaryHighlights) {
    throw new DiaryHighlightCurationError(
      "Configured House interviewer does not support Diary Room highlight selection",
      503,
      "provider_unavailable",
    );
  }

  // Group exchanges by (round, precedingPhase) session in chronological order
  const sessions = new Map<string, { round: number; precedingPhase: Phase; exchanges: DiaryExchangeRecord[] }>();
  for (const exchange of current.exchanges) {
    const key = `${exchange.round}:${exchange.precedingPhase}`;
    const existing = sessions.get(key) ?? {
      round: exchange.round,
      precedingPhase: exchange.precedingPhase,
      exchanges: [],
    };
    existing.exchanges.push(exchange);
    sessions.set(key, existing);
  }

  const selectedKeys: string[] = [];
  const notes: string[] = [];
  const priorSelectedHighlights: Array<{
    round: number;
    playerId: string;
    playerName: string;
    question: string;
    answer: string;
  }> = [];
  let sessionsEvaluated = 0;

  for (const session of sessions.values()) {
    const firstTs = session.exchanges[0]?.timestamp ?? 0;
    const alivePlayerCount = Math.max(
      0,
      seats.length - [...eliminatedAtByPlayerId.values()].filter((elimTs) => elimTs <= firstTs).length,
    );
    const maxSelections = diaryHighlightBudget(alivePlayerCount);
    if (maxSelections <= 0 || session.exchanges.length === 0) continue;

    sessionsEvaluated++;
    const candidateById = new Map<string, DiaryExchangeRecord>();
    const candidates: DiaryHighlightCandidate[] = session.exchanges.map((ex) => {
      candidateById.set(ex.exchangeKey, ex);
      return {
        exchangeId: ex.exchangeKey,
        playerId: ex.playerId,
        playerName: ex.playerName,
        isJuror: ex.isJuror,
        exchangeIndex: ex.exchangeIndex,
        question: ex.questionText,
        answer: ex.answerText,
        ...(ex.thinking ? { thinking: ex.thinking } : {}),
      };
    });

    const canonicalHead = transcriptRows.reduce(
      (max, row) => Math.max(max, row.firstDurableEventSequence ?? 0),
      0,
    );
    const dialogueHead = transcriptRows.reduce(
      (max, row) => Math.max(max, row.entrySequence ?? 0),
      0,
    );
    const playersSnapshot = seats.map((seat) => {
      const elimTs = eliminatedAtByPlayerId.get(seat.id);
      return {
        id: seat.id,
        name: seat.name,
        status: elimTs !== undefined && elimTs <= firstTs ? "eliminated" : "alive",
        gender: null,
      };
    });

    const decision = await house.selectDiaryHighlights({
      round: session.round,
      precedingPhase: session.precedingPhase,
      alivePlayerCount,
      maxSelections,
      canonicalHead,
      dialogueHead,
      players: playersSnapshot,
      candidates,
      priorSelectedHighlights: [...priorSelectedHighlights],
    });

    if (!decision) {
      notes.push(`Round ${session.round} (${session.precedingPhase}): House skipped selection.`);
      continue;
    }

    const pickedInSession = new Set<string>();
    for (const pick of decision.selected.slice(0, maxSelections)) {
      if (!candidateById.has(pick.exchangeId) || pickedInSession.has(pick.exchangeId)) continue;
      pickedInSession.add(pick.exchangeId);
      selectedKeys.push(pick.exchangeId);
      const ex = candidateById.get(pick.exchangeId)!;
      priorSelectedHighlights.push({
        round: session.round,
        playerId: ex.playerId,
        playerName: ex.playerName,
        question: ex.questionText,
        answer: ex.answerText,
      });
      if (pick.reason.trim()) {
        notes.push(`R${session.round} ${ex.playerName}: ${pick.reason.trim()}`);
      }
    }
  }

  const suggestion: HouseDiaryBackfillSuggestion = {
    exchangeKeys: selectedKeys,
    notes,
    sessionsEvaluated,
  };

  const state = options.publish
    ? await publishDiaryHighlightRevision(db, game.id, userId, {
        expectedRevision: options.expectedRevision,
        source: "house_backfill",
        exchangeKeys: selectedKeys,
      })
    : current;

  return { suggestion, state };
}
