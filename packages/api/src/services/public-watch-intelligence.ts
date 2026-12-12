import { audioReadySequence, isCompletedGameAudioSettled } from "./audio-frontier.js";
import { Hydrated, loadPayloads } from "./payload-storage.js";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  like,
  lte,
  ne,
  not,
  or,
  sql,
} from "drizzle-orm";
import {
  buildRevealedRoundFacts,
  type RevealedRoundFactsRead,
} from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import type { GameStatus } from "../db/schema.js";
import { getPersistedGameEvents, type PersistedGameEventsRead } from "./game-event-read-model.js";
import { replayPersistedGameProjection } from "./game-projection-read-model.js";
import {
  buildGameWatchState,
  loadGameWatchPlayerIdentities,
  loadGameWatchTerminalResult,
} from "./game-watch-state.js";

type PublicWatchIntelligenceDB = Pick<DrizzleDB, "select">;
type ArtifactRow = Hydrated<typeof schema.gameCognitiveArtifacts.$inferSelect>;
type TranscriptRow = typeof schema.transcripts.$inferSelect;

export type PublicWatchIntelligenceSectionStatus =
  | "available"
  | "select_player"
  | "unavailable";

export type PublicWatchIntelligenceCardKind = "thinking" | "strategy";
export type PublicWatchIntelligenceCardSource = "cognitive_artifact" | "transcript";
export type PublicWatchIntelligenceCardContext = "current_phase" | "current_round" | "recent";

export interface PublicWatchIntelligenceCard {
  id: string;
  kind: PublicWatchIntelligenceCardKind;
  source: PublicWatchIntelligenceCardSource;
  actorPlayerId: string;
  title: string;
  text: string;
  context: PublicWatchIntelligenceCardContext;
  round?: number;
  phase?: string;
  action?: string;
  eventSequence?: number;
  createdAt?: string;
}

export interface PublicWatchIntelligenceSection {
  status: PublicWatchIntelligenceSectionStatus;
  cards: PublicWatchIntelligenceCard[];
  reason?: string;
}

export interface PublicWatchIntelligenceReceipts {
  status: "available" | "unavailable";
  canonicalGameFacts: RevealedRoundFactsRead;
  reason?: string;
}

export interface PublicWatchIntelligenceGame {
  id: string;
  slug: string;
  status: GameStatus;
}

export interface PublicWatchIntelligenceContext {
  selectedPlayerId?: string;
  selectedPlayerName?: string;
  round: number;
  phase: string;
  source: string;
}

export type PublicWatchIntelligenceResult =
  | {
      ok: true;
      schemaVersion: 1;
      game: PublicWatchIntelligenceGame;
      context: PublicWatchIntelligenceContext;
      intelligence: {
        thinking: PublicWatchIntelligenceSection;
        strategy: PublicWatchIntelligenceSection;
        receipts: PublicWatchIntelligenceReceipts;
      };
    }
  | {
      ok: false;
      status: "not_found";
      error: string;
    };

export interface PublicWatchIntelligenceParams {
  gameIdOrSlug: string;
  throughEventSequence?: number;
  throughTranscriptSequence?: number;
  actorPlayerId?: string;
  round?: number;
  phase?: string;
  limit?: number;
}

const DEFAULT_SECTION_CARD_LIMIT = 4;
const MAX_SECTION_CARD_LIMIT = 8;
const CARD_SCAN_MULTIPLIER = 12;
const MIN_CARD_SCAN_LIMIT = 48;
const PUBLIC_WATCH_PHASE_ORDER = [
  "INIT",
  "INTRODUCTION",
  "LOBBY",
  "MINGLE_I",
  "PRE_VOTE_HUDDLE",
  "VOTE",
  "MINGLE",
  "POST_VOTE_MINGLE",
  "WHISPER",
  "RUMOR",
  "POWER",
  "REVEAL",
  "PRE_COUNCIL_HUDDLE",
  "COUNCIL",
  "DIARY_ROOM",
  "PLEA",
  "ACCUSATION",
  "DEFENSE",
  "OPENING_STATEMENTS",
  "JURY_QUESTIONS",
  "CLOSING_ARGUMENTS",
  "JURY_VOTE",
  "SUSPENDED",
  "END",
] as const;

const PUBLIC_WATCH_PHASE_RANKS = new Map(
  PUBLIC_WATCH_PHASE_ORDER.map((phase, index) => [phase, index]),
);

export async function getPublicWatchIntelligence(
  db: PublicWatchIntelligenceDB,
  params: PublicWatchIntelligenceParams,
): Promise<PublicWatchIntelligenceResult> {
  const game = (await db
    .select({
      id: schema.games.id,
      slug: schema.games.slug,
      config: schema.games.config,
      status: schema.games.status,
      gameKernel: schema.games.gameKernel,
    })
    .from(schema.games)
    .where(and(
      eq(schema.games.gameKind, "influence"),
      or(eq(schema.games.id, params.gameIdOrSlug), eq(schema.games.slug, params.gameIdOrSlug)),
    ))
    .limit(1))[0];
  if (!game) {
    return {
      ok: false,
      status: "not_found",
      error: "Game not found",
    };
  }

  const shouldLoadResult = game.status === "completed" || game.status === "cancelled";
  const [players, terminalResult, persistedEvents, audioReady] = await Promise.all([
    loadGameWatchPlayerIdentities(db, game.id, game.config),
    shouldLoadResult ? loadGameWatchTerminalResult(db, game.id) : Promise.resolve(null),
    getPersistedGameEvents(db, game.id),
    audioReadySequence(db, game.id, game.config),
  ]);
  const watchState = await buildGameWatchState(db, game, undefined, {
    players,
    terminalResult,
    persistedEvents,
    audioReady,
  });

  if (audioReady !== null) params = {...params,throughEventSequence:Math.min(params.throughEventSequence ?? audioReady,audioReady)};

  const selectedPlayer = params.actorPlayerId
    ? watchState.players.find((player) => player.id === params.actorPlayerId)
    : undefined;
  const contextRound = params.round ?? watchState.currentRound;
  const contextPhase = params.phase ?? watchState.currentPhase;
  const context: PublicWatchIntelligenceContext = {
    ...(params.actorPlayerId && { selectedPlayerId: params.actorPlayerId }),
    ...(selectedPlayer && { selectedPlayerName: selectedPlayer.name }),
    round: contextRound,
    phase: contextPhase,
    source: watchState.source,
  };

  const limit = normalizeLimit(params.limit);

  if (!params.actorPlayerId) {
    const receipts = buildPublicReceiptsFromEvents(persistedEvents, contextRound, params.throughEventSequence);
    return {
      ok: true,
      schemaVersion: 1,
      game: gameIdentity(watchState),
      context,
      intelligence: {
        thinking: selectPlayerSection(),
        strategy: selectPlayerSection(),
        receipts,
      },
    };
  }

  if (!selectedPlayer) {
    const receipts = buildPublicReceiptsFromEvents(persistedEvents, contextRound, params.throughEventSequence);
    const reason = "Selected player is not in this game.";
    return {
      ok: true,
      schemaVersion: 1,
      game: gameIdentity(watchState),
      context,
      intelligence: {
        thinking: unavailableSection(reason),
        strategy: unavailableSection(reason),
        receipts,
      },
    };
  }

  const cardsPromise = Promise.all([
    loadArtifactCards(db, {
      gameId: watchState.gameId,
      actorPlayerId: params.actorPlayerId,
      round: contextRound,
      phase: contextPhase,
      limit,
      throughEventSequence: params.throughEventSequence,
      throughTranscriptSequence: params.throughTranscriptSequence,
    }),
    loadTranscriptThinkingCards(db, {
      gameId: watchState.gameId,
      actorPlayerId: params.actorPlayerId,
      round: contextRound,
      phase: contextPhase,
      limit,
      throughEventSequence: params.throughEventSequence,
      throughTranscriptSequence: params.throughTranscriptSequence,
    }),
  ]);
  const receipts = buildPublicReceiptsFromEvents(persistedEvents, contextRound, params.throughEventSequence);
  const [artifactCards, transcriptCards] = await cardsPromise;

  const thinkingCards = rankCards(
    [
      ...artifactCards.filter((card) => card.kind === "thinking"),
      ...transcriptCards,
    ],
    contextRound,
    contextPhase,
  ).slice(0, limit);
  const strategyCards = rankCards(
    artifactCards.filter((card) => card.kind === "strategy"),
    contextRound,
    contextPhase,
  ).slice(0, limit);

  return {
    ok: true,
    schemaVersion: 1,
    game: gameIdentity(watchState),
    context,
    intelligence: {
      thinking: cardsSection(thinkingCards, "No public thinking has been captured for this player yet."),
      strategy: cardsSection(strategyCards, "No strategy deltas have been captured for this player at this point in the replay."),
      receipts,
    },
  };
}

function buildPublicReceiptsFromEvents(
  full: PersistedGameEventsRead,
  round: number,
  throughEventSequence?: number,
): PublicWatchIntelligenceReceipts {
  const events = throughEventSequence === undefined ? full : {...full, events: full.events.filter(event => event.sequence <= throughEventSequence)};
  const replayed = replayPersistedGameProjection(events, { collectRoundSnapshots: true });
  const roundReplay = replayed.roundReplay;
  const canonicalGameFacts = buildRevealedRoundFacts({
    events: events.events.map((event) => event.envelope),
    round,
    eventLogStatus: events.status,
    projectionStatus: replayed.status,
    latestProjection: replayed.projection ?? undefined,
    roundProjection: roundReplay?.monotonicRounds ? roundReplay.roundSnapshots.get(round) : undefined,
    roundEvents: round > 0 && roundReplay ? (roundReplay.roundEvents.get(round) ?? []) : undefined,
  });
  const available = canonicalGameFacts.availability.canonicalFactsStatus === "available";
  return {
    status: available ? "available" : "unavailable",
    canonicalGameFacts,
    ...(!available && { reason: "Canonical gameplay receipts are not available for this round yet." }),
  };
}

function gameIdentity(watchState: {
  gameId: string;
  slug: string;
  status: GameStatus;
}): PublicWatchIntelligenceGame {
  return {
    id: watchState.gameId,
    slug: watchState.slug,
    status: watchState.status,
  };
}

async function loadArtifactCards(
  db: PublicWatchIntelligenceDB,
  params: {
    gameId: string;
    actorPlayerId: string;
    round: number;
    phase: string;
    limit: number;
    throughEventSequence?: number;
    throughTranscriptSequence?: number;
  },
): Promise<PublicWatchIntelligenceCard[]> {
  // Scan each section independently so frequent thoughts cannot crowd out deltas.
  const sections = await Promise.all((["thinking", "strategy"] as const).map(async (artifactType) => {
    const cards: PublicWatchIntelligenceCard[] = [];
    const scanLimit = cardScanLimit(params.limit);
    let cursor: ArtifactRow | undefined;
    for (;;) {
      const rows = await loadPayloads(db
        .select()
        .from(schema.gameCognitiveArtifacts)
        .where(and(
          eq(schema.gameCognitiveArtifacts.gameId, params.gameId),
          params.throughEventSequence === undefined ? undefined : lte(schema.gameCognitiveArtifacts.eventSequence, params.throughEventSequence),
          eq(schema.gameCognitiveArtifacts.actorPlayerId, params.actorPlayerId),
          eq(schema.gameCognitiveArtifacts.visibilityStatus, "active"),
          eq(schema.gameCognitiveArtifacts.redactionStatus, "active"),
          eq(schema.gameCognitiveArtifacts.artifactType, artifactType),
          artifactType === "strategy" ? isNotNull(schema.gameCognitiveArtifacts.eventSequence) : undefined,
          cursor ? sql`(${schema.gameCognitiveArtifacts.eventSequence}, ${schema.gameCognitiveArtifacts.createdAt}, ${schema.gameCognitiveArtifacts.id}) < (${cursor.eventSequence}, ${cursor.createdAt}, ${cursor.id})` : undefined,
          inArray(schema.gameCognitiveArtifacts.actorRole, ["player", "juror"]),
          ne(schema.gameCognitiveArtifacts.action, "alliance-action"),
          not(like(schema.gameCognitiveArtifacts.action, "alliance-huddle-%")),
          // Ballot cognition stays private; the separate sanitized accepted-ballot
          // receipts remain operator-readable immediately through canonical facts.
          ne(schema.gameCognitiveArtifacts.action, "format-ballot"),
          ne(schema.gameCognitiveArtifacts.action, "format-save-or-eliminate-ballot"),
          ne(schema.gameCognitiveArtifacts.action, "format-vote-bomb-ballot"),
          ne(schema.gameCognitiveArtifacts.action, "format-majority-elimination-ballot"),
          ne(schema.gameCognitiveArtifacts.action, "format-even-votes-ballot"),
          ne(schema.gameCognitiveArtifacts.action, "format-safety-bounce-vote"),
          or(
            isNull(schema.gameCognitiveArtifacts.phase),
            and(
              ne(schema.gameCognitiveArtifacts.phase, "MINGLE_I"),
              ne(schema.gameCognitiveArtifacts.phase, "PRE_VOTE_HUDDLE"),
              ne(schema.gameCognitiveArtifacts.phase, "PRE_COUNCIL_HUDDLE"),
            ),
          ),
          or(isNull(schema.gameCognitiveArtifacts.round), lte(schema.gameCognitiveArtifacts.round, params.round)),
        ))
        .orderBy(desc(schema.gameCognitiveArtifacts.eventSequence), desc(schema.gameCognitiveArtifacts.createdAt), desc(schema.gameCognitiveArtifacts.id))
        .limit(scanLimit));
      cards.push(...rows
        .filter((row) => isAtOrBeforeReplayContext(row.round, row.phase, params.round, params.phase))
        .flatMap((row) => artifactCardsFromRow(row, params)));
      // Null/no-change candidates are common; continue to older delta pages.
      if (artifactType === "thinking" || cards.length >= params.limit || rows.length < scanLimit) break;
      // Keyset pagination remains stable when live capture inserts newer rows.
      cursor = rows.at(-1);
    }
    return cards;
  }));

  return sections.flat();
}

function artifactCardsFromRow(
  row: ArtifactRow,
  context: {
    actorPlayerId: string;
    round: number;
    phase: string;
  },
): PublicWatchIntelligenceCard[] {
  if (row.artifactType === "strategy") {
    if (row.eventSequence === null) return [];
    if (
      row.payload.stage === "belief_update"
      && row.payload.cognitionCandidate
      && typeof row.payload.cognitionCandidate === "object"
      && !Array.isArray(row.payload.cognitionCandidate)
    ) {
      const candidate = row.payload.cognitionCandidate as Record<string, unknown>;
      const tacticalNote = normalizeText(candidate.tacticalNote);
      const posture = normalizeText(candidate.posture);
      const text =
        tacticalNote && tacticalNote !== "null"
          ? tacticalNote
          : posture && posture !== "null"
            ? posture
            : null;
      if (!text) return [];
      return [{
        id: row.id,
        kind: "strategy",
        source: "cognitive_artifact",
        actorPlayerId: context.actorPlayerId,
        title: `Tactical shift · ${actionTitle(row.action, "Decision")}`,
        text,
        context: contextPrecision(row.round, row.phase, context.round, context.phase),
        ...(row.round !== null && { round: row.round }),
        ...(row.phase && { phase: row.phase }),
        action: row.action,
        eventSequence: row.eventSequence,
        createdAt: row.createdAt,
      }];
    }
    // Legacy historical capture stores proposals, not the post-guard strategy application result.
    // Only project the delta text; never expose the private state or trace.
    const candidate = row.payload.strategyCandidate;
    if (row.payload.stage !== "proposal"
      || !candidate || typeof candidate !== "object" || Array.isArray(candidate)
      || !("operation" in candidate) || candidate.operation !== "delta"
      || !("submittedValue" in candidate)) return [];
    const text = normalizeText(candidate.submittedValue);
    if (!text || text === "null") return [];
    return [{
      id: row.id,
      kind: "strategy",
      source: "cognitive_artifact",
      actorPlayerId: context.actorPlayerId,
      title: `Proposed strategy delta · ${actionTitle(row.action, "Decision")}`,
      text,
      context: contextPrecision(row.round, row.phase, context.round, context.phase),
      ...(row.round !== null && { round: row.round }),
      ...(row.phase && { phase: row.phase }),
      action: row.action,
      eventSequence: row.eventSequence,
      createdAt: row.createdAt,
    }];
  }

  if (row.artifactType === "thinking") {
    const text = textFromPayloadField(row.payload, "thinking");
    if (!text) return [];
    return [{
      id: row.id,
      kind: "thinking",
      source: "cognitive_artifact",
      actorPlayerId: context.actorPlayerId,
      title: actionTitle(row.action, "Thinking"),
      text,
      context: contextPrecision(row.round, row.phase, context.round, context.phase),
      ...(row.round !== null && { round: row.round }),
      ...(row.phase && { phase: row.phase }),
      action: row.action,
      ...(row.eventSequence !== null && { eventSequence: row.eventSequence }),
      createdAt: row.createdAt,
    }];
  }

  return [];
}

async function loadTranscriptThinkingCards(
  db: PublicWatchIntelligenceDB,
  params: {
    gameId: string;
    actorPlayerId: string;
    round: number;
    phase: string;
    limit: number;
    throughEventSequence?: number;
    throughTranscriptSequence?: number;
  },
): Promise<PublicWatchIntelligenceCard[]> {
  const rows = await db
    .select()
    .from(schema.transcripts)
    .where(and(
      eq(schema.transcripts.gameId, params.gameId),
      params.throughTranscriptSequence !== undefined ? lte(schema.transcripts.entrySequence, params.throughTranscriptSequence)
        : params.throughEventSequence !== undefined ? lte(schema.transcripts.entrySequence, 0) : undefined,
      eq(schema.transcripts.fromPlayerId, params.actorPlayerId),
      isNotNull(schema.transcripts.thinking),
      ne(schema.transcripts.scope, "thinking"),
      ne(schema.transcripts.scope, "huddle"),
      lte(schema.transcripts.round, params.round),
    ))
    .orderBy(desc(schema.transcripts.timestamp), desc(schema.transcripts.id))
    .limit(cardScanLimit(params.limit));

  return rows
    .filter((row) => isAtOrBeforeReplayContext(row.round, row.phase, params.round, params.phase))
    .flatMap((row) => transcriptThinkingCardFromRow(row, params));
}

function transcriptThinkingCardFromRow(
  row: TranscriptRow,
  context: {
    actorPlayerId: string;
    round: number;
    phase: string;
  },
): PublicWatchIntelligenceCard[] {
  const text = normalizeText(row.thinking);
  if (!text) return [];
  return [{
    id: `transcript:${row.id}`,
    kind: "thinking",
    source: "transcript",
    actorPlayerId: context.actorPlayerId,
    title: "Message Thought",
    text,
    context: contextPrecision(row.round, row.phase, context.round, context.phase),
    round: row.round,
    phase: row.phase,
    action: "message",
    createdAt: row.createdAt,
  }];
}

function textFromPayloadField(payload: Record<string, unknown>, field: string): string | null {
  return normalizeText(payload[field]);
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 ? text : null;
}

function actionTitle(action: string, fallback: string): string {
  return action
    .split(/[_\s.-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ") || fallback;
}

function contextPrecision(
  rowRound: number | null,
  rowPhase: string | null,
  round: number,
  phase: string,
): PublicWatchIntelligenceCardContext {
  if (rowRound === round && rowPhase === phase) return "current_phase";
  if (rowRound === round) return "current_round";
  return "recent";
}

function isAtOrBeforeReplayContext(
  rowRound: number | null,
  rowPhase: string | null,
  contextRound: number,
  contextPhase: string,
): boolean {
  if (rowRound === null) return true;
  if (rowRound < contextRound) return true;
  if (rowRound > contextRound) return false;
  if (!rowPhase) return true;
  if (rowPhase === contextPhase) return true;

  const rowRank = phaseRank(rowPhase);
  const contextRank = phaseRank(contextPhase);
  if (rowRank === null || contextRank === null) return false;
  return rowRank <= contextRank;
}

function phaseRank(phase: string): number | null {
  return PUBLIC_WATCH_PHASE_RANKS.get(phase as typeof PUBLIC_WATCH_PHASE_ORDER[number]) ?? null;
}

function rankCards(
  cards: PublicWatchIntelligenceCard[],
  round: number,
  phase: string,
): PublicWatchIntelligenceCard[] {
  return [...cards].sort((a, b) => {
    const contextDiff = contextRank(a, round, phase) - contextRank(b, round, phase);
    if (contextDiff !== 0) return contextDiff;
    const sequenceDiff = (b.eventSequence ?? 0) - (a.eventSequence ?? 0);
    if (sequenceDiff !== 0) return sequenceDiff;
    return Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? "");
  });
}

function contextRank(
  card: PublicWatchIntelligenceCard,
  round: number,
  phase: string,
): number {
  if (card.round === round && card.phase === phase) return 0;
  if (card.round === round) return 1;
  return 2;
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_SECTION_CARD_LIMIT;
  return Math.max(1, Math.min(MAX_SECTION_CARD_LIMIT, Math.floor(limit)));
}

function cardScanLimit(limit: number): number {
  return Math.max(MIN_CARD_SCAN_LIMIT, limit * CARD_SCAN_MULTIPLIER);
}

function selectPlayerSection(): PublicWatchIntelligenceSection {
  return {
    status: "select_player",
    cards: [],
    reason: "Select a player to inspect their public thinking and strategy.",
  };
}

function unavailableSection(reason: string): PublicWatchIntelligenceSection {
  return {
    status: "unavailable",
    cards: [],
    reason,
  };
}

function cardsSection(
  cards: PublicWatchIntelligenceCard[],
  emptyReason: string,
): PublicWatchIntelligenceSection {
  return cards.length > 0
    ? {
        status: "available",
        cards,
      }
    : unavailableSection(emptyReason);
}

export interface SerializedWatchIntelligenceArtifactCard {
  id: string;
  kind: PublicWatchIntelligenceCardKind;
  actorPlayerId: string;
  title: string;
  text: string;
  round: number | null;
  phase: string | null;
  action: string;
  eventSequence: number | null;
  createdAt: string;
}

export interface SerializedWatchIntelligenceTranscriptCard {
  id: string;
  actorPlayerId: string;
  text: string;
  round: number;
  phase: string;
  entrySequence: number | null;
  createdAt: string;
}

export interface CompletedWatchIntelligencePlaybackProjection {
  game: PublicWatchIntelligenceGame;
  defaultRound: number;
  defaultPhase: string;
  source: string;
  players: Array<{ id: string; name: string }>;
  persistedEvents: PersistedGameEventsRead;
  /** Already filtered to active/unredacted public-safe artifacts, ordered desc by (eventSequence, createdAt, id). */
  artifactCards: SerializedWatchIntelligenceArtifactCard[];
  /** Already filtered to public non-huddle/non-thinking transcript thoughts, ordered desc by (timestamp, id). */
  transcriptCards: SerializedWatchIntelligenceTranscriptCard[];
}

export function evaluateCompletedWatchIntelligenceProjection(
  projection: CompletedWatchIntelligencePlaybackProjection,
  params: Omit<PublicWatchIntelligenceParams, "gameIdOrSlug"> = {},
): Extract<PublicWatchIntelligenceResult, { ok: true }> {
  const selectedPlayer = params.actorPlayerId
    ? projection.players.find((player) => player.id === params.actorPlayerId)
    : undefined;
  const contextRound = params.round ?? projection.defaultRound;
  const contextPhase = params.phase ?? projection.defaultPhase;
  const context: PublicWatchIntelligenceContext = {
    ...(params.actorPlayerId && { selectedPlayerId: params.actorPlayerId }),
    ...(selectedPlayer && { selectedPlayerName: selectedPlayer.name }),
    round: contextRound,
    phase: contextPhase,
    source: projection.source,
  };
  const limit = normalizeLimit(params.limit);
  const receipts = buildPublicReceiptsFromEvents(
    projection.persistedEvents,
    contextRound,
    params.throughEventSequence,
  );

  if (!params.actorPlayerId) {
    return {
      ok: true,
      schemaVersion: 1,
      game: projection.game,
      context,
      intelligence: {
        thinking: selectPlayerSection(),
        strategy: selectPlayerSection(),
        receipts,
      },
    };
  }

  if (!selectedPlayer) {
    const reason = "Selected player is not in this game.";
    return {
      ok: true,
      schemaVersion: 1,
      game: projection.game,
      context,
      intelligence: {
        thinking: unavailableSection(reason),
        strategy: unavailableSection(reason),
        receipts,
      },
    };
  }

  const artifactCards: PublicWatchIntelligenceCard[] = [];
  for (const card of projection.artifactCards) {
    if (card.actorPlayerId !== params.actorPlayerId) continue;
    if (params.throughEventSequence !== undefined && (card.eventSequence === null || card.eventSequence > params.throughEventSequence)) {
      continue;
    }
    if (card.round !== null && card.round > contextRound) continue;
    if (!isAtOrBeforeReplayContext(card.round, card.phase, contextRound, contextPhase)) continue;
    artifactCards.push({
      id: card.id,
      kind: card.kind,
      source: "cognitive_artifact",
      actorPlayerId: card.actorPlayerId,
      title: card.title,
      text: card.text,
      context: contextPrecision(card.round, card.phase, contextRound, contextPhase),
      ...(card.round !== null && { round: card.round }),
      ...(card.phase && { phase: card.phase }),
      action: card.action,
      ...(card.eventSequence !== null && { eventSequence: card.eventSequence }),
      createdAt: card.createdAt,
    });
  }

  const transcriptCards: PublicWatchIntelligenceCard[] = [];
  for (const card of projection.transcriptCards) {
    if (card.actorPlayerId !== params.actorPlayerId) continue;
    if (params.throughTranscriptSequence !== undefined) {
      if (card.entrySequence === null || card.entrySequence > params.throughTranscriptSequence) continue;
    } else if (params.throughEventSequence !== undefined) {
      if (card.entrySequence === null || card.entrySequence > 0) continue;
    }
    if (card.round > contextRound) continue;
    if (!isAtOrBeforeReplayContext(card.round, card.phase, contextRound, contextPhase)) continue;
    transcriptCards.push({
      id: card.id,
      kind: "thinking",
      source: "transcript",
      actorPlayerId: card.actorPlayerId,
      title: "Message Thought",
      text: card.text,
      context: contextPrecision(card.round, card.phase, contextRound, contextPhase),
      round: card.round,
      phase: card.phase,
      action: "message",
      createdAt: card.createdAt,
    });
  }

  const thinkingCards = rankCards(
    [
      ...artifactCards.filter((card) => card.kind === "thinking"),
      ...transcriptCards,
    ],
    contextRound,
    contextPhase,
  ).slice(0, limit);
  const strategyCards = rankCards(
    artifactCards.filter((card) => card.kind === "strategy"),
    contextRound,
    contextPhase,
  ).slice(0, limit);

  return {
    ok: true,
    schemaVersion: 1,
    game: projection.game,
    context,
    intelligence: {
      thinking: cardsSection(thinkingCards, "No public thinking has been captured for this player yet."),
      strategy: cardsSection(strategyCards, "No strategy deltas have been captured for this player at this point in the replay."),
      receipts,
    },
  };
}

/**
 * Builds the public-safe, cutoff-aware watch-intelligence playback projection
 * for a completed public Influence game so Show Thinking and the replay
 * inspector evaluate every cue directly from S3 with zero PostgreSQL queries.
 */
export async function buildCompletedWatchIntelligencePlaybackProjection(
  db: PublicWatchIntelligenceDB,
  gameIdOrSlug: string,
): Promise<{ payload: CompletedWatchIntelligencePlaybackProjection | null; shouldCache: boolean }> {
  const game = (await db
    .select({
      id: schema.games.id,
      slug: schema.games.slug,
      config: schema.games.config,
      status: schema.games.status,
      gameKind: schema.games.gameKind,
      gameKernel: schema.games.gameKernel,
      hiddenAt: schema.games.hiddenAt,
    })
    .from(schema.games)
    .where(or(eq(schema.games.id, gameIdOrSlug), eq(schema.games.slug, gameIdOrSlug)))
    .limit(1))[0];
  if (!game || game.gameKind !== "influence" || game.status !== "completed" || game.hiddenAt) {
    return { payload: null, shouldCache: false };
  }
  if (!(await isCompletedGameAudioSettled(db, game))) {
    return { payload: null, shouldCache: false };
  }

  const [players, terminalResult, persistedEvents, audioReady, rawArtifacts, rawTranscripts] = await Promise.all([
    loadGameWatchPlayerIdentities(db, game.id, game.config),
    loadGameWatchTerminalResult(db, game.id),
    getPersistedGameEvents(db, game.id),
    audioReadySequence(db, game.id, game.config),
    loadPayloads(
      db
        .select()
        .from(schema.gameCognitiveArtifacts)
        .where(and(
          eq(schema.gameCognitiveArtifacts.gameId, game.id),
          eq(schema.gameCognitiveArtifacts.visibilityStatus, "active"),
          eq(schema.gameCognitiveArtifacts.redactionStatus, "active"),
          inArray(schema.gameCognitiveArtifacts.artifactType, ["thinking", "strategy"]),
          inArray(schema.gameCognitiveArtifacts.actorRole, ["player", "juror"]),
          isNotNull(schema.gameCognitiveArtifacts.actorPlayerId),
          ne(schema.gameCognitiveArtifacts.action, "alliance-action"),
          not(like(schema.gameCognitiveArtifacts.action, "alliance-huddle-%")),
          ne(schema.gameCognitiveArtifacts.action, "format-ballot"),
          ne(schema.gameCognitiveArtifacts.action, "format-save-or-eliminate-ballot"),
          ne(schema.gameCognitiveArtifacts.action, "format-vote-bomb-ballot"),
          ne(schema.gameCognitiveArtifacts.action, "format-majority-elimination-ballot"),
          ne(schema.gameCognitiveArtifacts.action, "format-even-votes-ballot"),
          ne(schema.gameCognitiveArtifacts.action, "format-safety-bounce-vote"),
          or(
            isNull(schema.gameCognitiveArtifacts.phase),
            and(
              ne(schema.gameCognitiveArtifacts.phase, "MINGLE_I"),
              ne(schema.gameCognitiveArtifacts.phase, "PRE_VOTE_HUDDLE"),
              ne(schema.gameCognitiveArtifacts.phase, "PRE_COUNCIL_HUDDLE"),
            ),
          ),
        ))
        .orderBy(
          desc(schema.gameCognitiveArtifacts.eventSequence),
          desc(schema.gameCognitiveArtifacts.createdAt),
          desc(schema.gameCognitiveArtifacts.id),
        ),
    ),
    db
      .select({
        id: schema.transcripts.id,
        fromPlayerId: schema.transcripts.fromPlayerId,
        thinking: schema.transcripts.thinking,
        round: schema.transcripts.round,
        phase: schema.transcripts.phase,
        entrySequence: schema.transcripts.entrySequence,
        createdAt: schema.transcripts.createdAt,
      })
      .from(schema.transcripts)
      .where(and(
        eq(schema.transcripts.gameId, game.id),
        isNotNull(schema.transcripts.fromPlayerId),
        isNotNull(schema.transcripts.thinking),
        ne(schema.transcripts.scope, "thinking"),
        ne(schema.transcripts.scope, "huddle"),
      ))
      .orderBy(desc(schema.transcripts.timestamp), desc(schema.transcripts.id)),
  ]);

  const watchState = await buildGameWatchState(db, game, undefined, {
    players,
    terminalResult,
    persistedEvents,
    audioReady,
  });

  const artifactCards: SerializedWatchIntelligenceArtifactCard[] = [];
  for (const row of rawArtifacts) {
    if (!row.actorPlayerId) continue;
    const extracted = artifactCardsFromRow(row, {
      actorPlayerId: row.actorPlayerId,
      round: watchState.currentRound,
      phase: watchState.currentPhase,
    });
    for (const card of extracted) {
      artifactCards.push({
        id: card.id,
        kind: card.kind,
        actorPlayerId: row.actorPlayerId,
        title: card.title,
        text: card.text,
        round: row.round,
        phase: row.phase,
        action: row.action,
        eventSequence: row.eventSequence,
        createdAt: row.createdAt,
      });
    }
  }

  const transcriptCards: SerializedWatchIntelligenceTranscriptCard[] = [];
  for (const row of rawTranscripts) {
    if (!row.fromPlayerId) continue;
    const text = normalizeText(row.thinking);
    if (!text) continue;
    transcriptCards.push({
      id: `transcript:${row.id}`,
      actorPlayerId: row.fromPlayerId,
      text,
      round: row.round,
      phase: row.phase,
      entrySequence: row.entrySequence,
      createdAt: row.createdAt,
    });
  }

  const filteredPersistedEvents: PersistedGameEventsRead = audioReady === null
    ? persistedEvents
    : {
        ...persistedEvents,
        events: persistedEvents.events.filter((event) => event.sequence <= audioReady),
      };

  return {
    payload: {
      game: gameIdentity(watchState),
      defaultRound: watchState.currentRound,
      defaultPhase: watchState.currentPhase,
      source: watchState.source,
      players: watchState.players.map((player) => ({ id: player.id, name: player.name })),
      persistedEvents: filteredPersistedEvents,
      artifactCards,
      transcriptCards,
    },
    shouldCache: true,
  };
}
