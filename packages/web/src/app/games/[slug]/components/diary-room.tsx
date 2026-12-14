"use client";

import { useState, useEffect, useRef } from "react";
import type { TranscriptEntry, GamePlayer } from "@/lib/api";
import { GamePlayerAvatarPreview } from "@/components/game-player-avatar-preview";
import { formatTime } from "./constants";
import type { GroupedMessage, DiaryRoomData } from "./types";

/** Extract the player name from a diary `fromPlayerId` field.
 *  House question format: "House -> Alice" or "House -> Alice (juror)"
 *  Player answer format:  "Alice" or "Alice (juror)"
 */
export function diaryPlayerName(fromPlayerId: string): string {
  return fromPlayerId.replace(/^House -> /, "").replace(/ \(juror\)$/, "");
}

export interface ResolvedDiaryIdentity {
  role: "question" | "answer";
  playerId: string | null;
  playerName: string;
  isJuror: boolean;
}

/**
 * Resolve canonical player identity for a `scope: "diary"` transcript entry.
 * Handles both live/presentation entries (where answers carry UUID `fromPlayerId` /
 * `speakerPlayerId` while questions carry `"House -> Name"` + `toPlayerIds`) and
 * historical name-valued transcript entries.
 */
export function resolveDiaryEntryIdentity(
  msg: TranscriptEntry,
  players: readonly Pick<GamePlayer, "id" | "name">[] = [],
): ResolvedDiaryIdentity | null {
  if (msg.scope !== "diary") return null;
  if (
    msg.fromPlayerId === "House" ||
    (msg.fromPlayerId === null && !msg.speakerPlayerId && !(msg.toPlayerIds && msg.toPlayerIds.length > 0))
  ) {
    return null;
  }

  const isQuestion = Boolean(
    msg.fromPlayerId?.startsWith("House ->") ||
    (msg.fromPlayerId === null && !msg.speakerPlayerId && msg.toPlayerIds && msg.toPlayerIds.length === 1),
  );
  const isJuror = Boolean(msg.fromPlayerId?.includes("(juror)"));

  if (isQuestion) {
    const recipientId = msg.toPlayerIds?.[0] ?? null;
    const byId = recipientId ? players.find((p) => p.id === recipientId) : undefined;
    const rawName = msg.fromPlayerId ? diaryPlayerName(msg.fromPlayerId) : null;
    const byName = !byId && rawName ? players.find((p) => p.name === rawName) : undefined;
    const player = byId ?? byName;
    const playerId = player?.id ?? recipientId;
    const playerName = player?.name ?? rawName ?? "Unknown";
    return { role: "question", playerId, playerName, isJuror };
  }

  const candidateId = msg.speakerPlayerId ?? msg.fromPlayerId ?? null;
  const byId = candidateId ? players.find((p) => p.id === candidateId) : undefined;
  const strippedFrom = msg.fromPlayerId ? diaryPlayerName(msg.fromPlayerId) : null;
  const byName = !byId && strippedFrom ? players.find((p) => p.name === strippedFrom) : undefined;
  const byFromName = !byId && !byName && msg.fromPlayerName
    ? players.find((p) => p.name === msg.fromPlayerName)
    : undefined;
  const player = byId ?? byName ?? byFromName;
  const playerId = player?.id ?? msg.speakerPlayerId ?? null;
  const playerName = player?.name ?? msg.fromPlayerName ?? strippedFrom ?? "Unknown";
  return { role: "answer", playerId, playerName, isJuror };
}

function diaryIdentityMatchKey(identity: ResolvedDiaryIdentity): string {
  return identity.playerId ? `id:${identity.playerId}` : `name:${identity.playerName}`;
}

/**
 * Groups diary entries into Q&A pairs by matching House questions with
 * player answers using canonical player IDs (with name fallback for legacy rows).
 * Handles parallel interleaving from Promise.all.
 */
export function groupMessages(
  messages: TranscriptEntry[],
  players: readonly Pick<GamePlayer, "id" | "name">[] = [],
): GroupedMessage[] {
  const result: GroupedMessage[] = [];
  let i = 0;

  while (i < messages.length) {
    const msg = messages[i];

    if (msg.scope !== "diary") {
      result.push({ kind: "msg", entry: msg });
      i++;
      continue;
    }

    // Collect a contiguous batch of diary entries
    const batch: TranscriptEntry[] = [];
    while (i < messages.length && messages[i].scope === "diary") {
      batch.push(messages[i]);
      i++;
    }

    const questions: Array<{ entry: TranscriptEntry; identity: ResolvedDiaryIdentity; key: string }> = [];
    const answers: Array<{ entry: TranscriptEntry; identity: ResolvedDiaryIdentity; key: string }> = [];
    for (const entry of batch) {
      const identity = resolveDiaryEntryIdentity(entry, players);
      if (!identity) continue;
      const item = { entry, identity, key: diaryIdentityMatchKey(identity) };
      if (identity.role === "question") questions.push(item);
      else answers.push(item);
    }

    const usedAnswerIndices = new Set<number>();

    for (const q of questions) {
      const matchIndex = answers.findIndex(
        (a, idx) =>
          !usedAnswerIndices.has(idx) &&
          (a.key === q.key || (a.identity.playerName !== "Unknown" && a.identity.playerName === q.identity.playerName)),
      );
      const match = matchIndex >= 0 ? answers[matchIndex]!.entry : null;
      if (matchIndex >= 0) usedAnswerIndices.add(matchIndex);
      result.push({ kind: "diary_pair", question: q.entry, answer: match, id: q.entry.id });
    }

    for (let idx = 0; idx < answers.length; idx++) {
      if (!usedAnswerIndices.has(idx)) {
        result.push({ kind: "diary_orphan_answer", answer: answers[idx]!.entry });
      }
    }
  }

  return result;
}

export function DiaryQACard({
  question,
  answer,
  players,
}: {
  question: TranscriptEntry;
  answer: TranscriptEntry | null;
  players: GamePlayer[];
}) {
  const [open, setOpen] = useState(true);

  const identity = resolveDiaryEntryIdentity(question, players);
  const targetName = identity?.playerName ?? (question.fromPlayerId ? diaryPlayerName(question.fromPlayerId) : null);
  const player = (identity?.playerId ? players.find((p) => p.id === identity.playerId) : null)
    ?? (targetName ? players.find((p) => p.name === targetName) : null);
  const isJuror = identity?.isJuror ?? (question.fromPlayerId?.includes("(juror)") ?? false);

  return (
    <div className="border border-purple-900/40 bg-purple-950/20 rounded-lg overflow-hidden text-xs">
      <div className="flex min-h-11 items-center gap-1 px-2">
        <span className="font-semibold text-purple-400/80 uppercase tracking-wider">
          📔 Diary Room
        </span>
        {player ? (
          <GamePlayerAvatarPreview player={player} size="6" />
        ) : null}
        <button
          type="button"
          aria-expanded={open}
          aria-label={`${open ? "Collapse" : "Expand"} ${targetName ?? "unknown player"} diary entry`}
          onClick={() => setOpen((value) => !value)}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-1 rounded px-1 text-left text-purple-300/60 transition-colors hover:bg-purple-900/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-purple-300/70"
        >
          {targetName ? (
            <span className={player ? "" : "text-purple-300/50"}>
              {targetName}{isJuror ? " (juror)" : ""}
            </span>
          ) : null}
          <span className="ml-auto text-purple-400/30">{open ? "▲" : "▼"}</span>
        </button>
      </div>

      {open && (
        <div className="px-3 pb-3 space-y-2">
          {/* House question */}
          <p className="text-purple-300/60 italic leading-relaxed">{question.text}</p>

          {/* Player answer */}
          {answer ? (
            <div className="ml-3 border-l-2 border-purple-700/40 pl-3">
              <div className="flex items-center gap-1.5 mb-0.5">
                {player ? <GamePlayerAvatarPreview player={player} size="6" /> : null}
                <span className="font-semibold text-white/70">{targetName}</span>
                <span className="text-white/20 ml-auto flex-shrink-0">
                  {formatTime(answer.timestamp)}
                </span>
              </div>
              <p className="text-white/60 leading-relaxed">{answer.text}</p>
            </div>
          ) : (
            <p className="ml-3 text-purple-400/30 italic">Awaiting response…</p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Card for a single voluntary diary reflection (no paired House question).
 */
export function DiaryEntryCard({
  entry,
  players,
}: {
  entry: TranscriptEntry;
  players: GamePlayer[];
}) {
  const [open, setOpen] = useState(true);
  const identity = resolveDiaryEntryIdentity(entry, players);
  const playerName = identity?.playerName
    ?? (entry.fromPlayerId ? entry.fromPlayerId.replace(/ \(juror\)$/, "") : "Unknown");
  const player = (identity?.playerId ? players.find((p) => p.id === identity.playerId) : null)
    ?? players.find((p) => p.name === playerName);
  const roundLabel = `Round ${entry.round}`;

  return (
    <div className="border border-purple-900/40 bg-purple-950/15 rounded-lg overflow-hidden text-xs">
      <div className="flex min-h-11 items-center gap-1 px-2">
        <span className="font-semibold uppercase tracking-wider text-purple-400/70">📔 Diary</span>
        {player ? (
          <GamePlayerAvatarPreview player={player} size="6" />
        ) : null}
        <button
          type="button"
          aria-expanded={open}
          aria-label={`${open ? "Collapse" : "Expand"} ${playerName} diary entry`}
          onClick={() => setOpen((value) => !value)}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-1 rounded px-1 text-left text-purple-300/60 transition-colors hover:bg-purple-900/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-purple-300/70"
        >
          <span className={player ? "" : "text-purple-300/50"}>{playerName}</span>
          <span className="ml-auto text-xs text-purple-400/35">{roundLabel}</span>
          <span className="ml-2 text-purple-400/30">{open ? "▲" : "▼"}</span>
        </button>
      </div>

      {open && (
        <div className="px-3 pb-3">
          <p className="text-white/55 leading-relaxed italic">{entry.text}</p>
        </div>
      )}
    </div>
  );
}

/**
 * Dedicated Diary Room panel — card-based confessional view.
 * Access-gated: anonymous viewers see a sign-in prompt.
 */
export function DiaryRoomPanel({
  messages,
  players,
  isAuthenticated,
  isReplay = false,
}: {
  messages: TranscriptEntry[];
  players: GamePlayer[];
  isAuthenticated: boolean;
  isReplay?: boolean;
}) {
  const diaryMessages = messages.filter((m) => m.scope === "diary");
  const grouped = groupMessages(diaryMessages, players);

  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [diaryMessages.length]);

  if (!isAuthenticated && !isReplay) {
    return (
      <div className="border border-purple-900/30 bg-purple-950/10 p-12 text-center flex-1 flex flex-col items-center justify-center">
        <p className="text-3xl mb-4">📓</p>
        <p className="text-white/60 font-medium mb-2">Diary Room is locked</p>
        <p className="text-white/30 text-xs leading-relaxed max-w-xs">
          Sign in to read uncensored agent confessions — every operative&apos;s true thoughts.
        </p>
      </div>
    );
  }

  if (diaryMessages.length === 0) {
    return (
      <div className="border border-purple-900/30 bg-purple-950/10 p-12 text-center text-purple-300/30 text-sm flex-1 flex items-center justify-center">
        No diary entries yet.
      </div>
    );
  }

  return (
    <div ref={scrollRef} className="border border-purple-900/30 bg-purple-950/10 flex-1 overflow-y-auto p-4 space-y-3">
      {grouped.map((item, idx) => {
        if (item.kind === "diary_pair") {
          return (
            <DiaryQACard
              key={item.id}
              question={item.question}
              answer={item.answer}
              players={players}
            />
          );
        }
        if (item.kind === "diary_orphan_answer") {
          return (
            <DiaryEntryCard
              key={`diary-${item.answer.id}-${idx}`}
              entry={item.answer}
              players={players}
            />
          );
        }
        return null;
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Diary Room Grid — simultaneous diary rooms (live DIARY_ROOM phase)
// ---------------------------------------------------------------------------

export function buildDiaryRooms(
  messages: TranscriptEntry[],
  players: GamePlayer[],
): DiaryRoomData[] {
  const diaryMsgs = messages.filter((m) => m.scope === "diary");
  const roomMap = new Map<string, DiaryRoomData>();

  for (const msg of diaryMsgs) {
    const identity = resolveDiaryEntryIdentity(msg, players);
    if (!identity) continue;
    const key = diaryIdentityMatchKey(identity);

    if (!roomMap.has(key)) {
      const player = (identity.playerId ? players.find((p) => p.id === identity.playerId) : undefined)
        ?? players.find((p) => p.name === identity.playerName);
      roomMap.set(key, {
        playerName: identity.playerName,
        player,
        entries: [],
      });
    }

    const room = roomMap.get(key)!;
    if (identity.role === "question") {
      room.entries.push({ question: msg, answer: null });
    } else {
      // Match answer to first unanswered question (FIFO chronological threading)
      const unanswered = room.entries.find((e) => e.answer === null);
      if (unanswered) {
        unanswered.answer = msg;
      } else {
        // Orphan answer — create a stub entry
        room.entries.push({ question: msg, answer: null });
      }
    }
  }

  return Array.from(roomMap.values());
}

export function DiaryRoomChat({
  room,
  showThinking,
}: {
  room: DiaryRoomData;
  showThinking?: boolean;
}) {
  return (
    <div className="rounded-2xl border border-purple-400/20 bg-black/30 flex flex-1 min-h-0 flex-col overflow-hidden">
      <div className="flex flex-shrink-0 items-center gap-2 px-4 py-2.5 border-b border-purple-900/20">
        {room.player ? <GamePlayerAvatarPreview player={room.player} size="6" /> : null}
        <p className="text-xs font-semibold text-white truncate">{room.playerName}</p>
        <span className="text-[9px] uppercase tracking-[0.2em] text-purple-300/45 ml-auto">Diary</span>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3 space-y-2">
        {room.entries.length === 0 ? (
          <p className="text-xs text-white/30 italic text-center py-6">Awaiting…</p>
        ) : (
          room.entries.map((entry, idx) => (
            <div key={idx} className="space-y-1.5">
              {/* House question — left side */}
              <div className="flex gap-2 justify-start animate-[fadeIn_0.25s_ease-out]">
                <div className="flex-shrink-0 mt-1">
                  <span className="w-6 h-6 rounded-full bg-purple-900/40 flex items-center justify-center text-[10px]">📔</span>
                </div>
                <div className="max-w-[85%]">
                  <p className="text-[10px] text-purple-300/50 mb-0.5">House</p>
                  <div className="bg-white/[0.06] border border-white/[0.08] rounded-2xl rounded-tl-sm px-3 py-2">
                    <p className="text-xs leading-relaxed text-purple-300/70 italic">{entry.question.text}</p>
                  </div>
                </div>
              </div>
              {/* Player answer — right side */}
              {entry.answer ? (
                <div className="flex gap-2 justify-end animate-[fadeIn_0.25s_ease-out]">
                  <div className="max-w-[85%]">
                    <p className="text-[10px] text-white/40 text-right mb-0.5">{room.playerName}</p>
                    {showThinking && entry.answer.thinking && (
                      <div className="mb-1 border-r-2 border-indigo-700/30 pr-2 py-0.5 text-right">
                        <p className="text-[10px] text-indigo-400/50 italic leading-relaxed">{entry.answer.thinking}</p>
                      </div>
                    )}
                    <div className="bg-purple-800/25 border border-purple-600/20 rounded-2xl rounded-tr-sm px-3 py-2">
                      <p className="text-xs leading-relaxed text-white/70">{entry.answer.text}</p>
                    </div>
                  </div>
                  <div className="flex-shrink-0 mt-1">
                    {room.player ? <GamePlayerAvatarPreview player={room.player} size="6" /> : <span className="w-6 h-6 rounded-full bg-purple-900/30 flex items-center justify-center text-[10px] text-purple-300/60">?</span>}
                  </div>
                </div>
              ) : (
                <div className="flex justify-end pr-8">
                  <p className="text-xs text-purple-400/30 italic animate-pulse">typing…</p>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

/** Sequential diary room view — shows one player's diary at a time with auto-advance. */
export function DiaryRoomGridView({
  messages,
  players,
}: {
  messages: TranscriptEntry[];
  players: GamePlayer[];
}) {
  const rooms = buildDiaryRooms(messages, players);
  const [activeRoomIndex, setActiveRoomIndex] = useState(0);
  const prevRoomCount = useRef(rooms.length);
  const scrollRef = useRef<HTMLDivElement>(null);

  // When a new room appears, auto-advance to it after a pause
  useEffect(() => {
    if (rooms.length > prevRoomCount.current) {
      const timer = window.setTimeout(() => {
        setActiveRoomIndex(rooms.length - 1);
      }, 4000);
      prevRoomCount.current = rooms.length;
      return () => window.clearTimeout(timer);
    }
    prevRoomCount.current = rooms.length;
  }, [rooms.length]);

  // Auto-scroll to bottom when new diary entries appear
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages.length, activeRoomIndex]);

  return (
    <div ref={scrollRef} data-controls className="flex-1 overflow-y-auto p-4 md:p-6">
      <div className="text-center mb-4">
        <p className="text-[11px] font-semibold uppercase tracking-[0.35em] text-purple-300/70 mb-1">
          Diary Rooms
        </p>
      </div>

      {rooms.length === 0 ? (
        <div className="flex items-center justify-center h-48">
          <p className="text-white/20 text-sm animate-pulse">Waiting for diary sessions…</p>
        </div>
      ) : (
        <>
          {/* Room selector — one player at a time */}
          <div className="flex flex-wrap items-center justify-center gap-1.5 mb-4">
            {rooms.map((room, idx) => (
              <div
                key={room.playerName}
                className={`rounded-full border px-2.5 py-1 text-[10px] uppercase tracking-[0.15em] transition-colors flex items-center gap-1 ${
                  idx === activeRoomIndex
                    ? "border-purple-300/50 bg-purple-300/15 text-white"
                    : "border-white/10 bg-white/5 text-white/50 hover:border-purple-300/30"
                }`}
              >
                {room.player ? <GamePlayerAvatarPreview player={room.player} size="6" /> : null}
                <button
                  type="button"
                  aria-pressed={idx === activeRoomIndex}
                  aria-label={`Select ${room.playerName} diary room`}
                  onClick={(event) => {
                    event.stopPropagation();
                    setActiveRoomIndex(idx);
                  }}
                  className="flex min-h-11 min-w-0 items-center gap-1 rounded px-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-purple-300/70"
                >
                  <span className="truncate max-w-[6rem]">{room.playerName}</span>
                  {room.entries.length > 0 && (
                    <span className="text-[8px] text-purple-300/40">{room.entries.length}</span>
                  )}
                </button>
              </div>
            ))}
          </div>

          {/* Single room display */}
          <div className="max-w-2xl mx-auto animate-[fadeIn_0.3s_ease-out]" key={activeRoomIndex}>
            {rooms[activeRoomIndex] && (
              <DiaryRoomChat room={rooms[activeRoomIndex]} />
            )}
          </div>

          {/* Progress indicator */}
          {rooms.length > 1 && (
            <div className="flex items-center justify-center gap-1.5 mt-4">
              {rooms.map((_, idx) => (
                <span
                  key={idx}
                  className={`w-1.5 h-1.5 rounded-full transition-colors ${
                    idx === activeRoomIndex ? "bg-purple-400/60" : "bg-white/10"
                  }`}
                />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
