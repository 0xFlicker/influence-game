import { werewolfTurnReminder, WEREWOLF_PACK_ATTEMPTS, werewolfPackOrder } from "./rules";
import { werewolfItemCatalog, type WerewolfItemDefinition } from "./items";
import { cloneConversation, cloneDayResult, cloneDiscussionTurn, cloneOutcome, clonePackVote } from "./clone";
import type { WerewolfDayResult, WerewolfDiscussionTurn, WerewolfTurnReminder, WerewolfFaction, WerewolfItemId, WerewolfItemUse, WerewolfOutcome, WerewolfPackVote, WerewolfRole, WerewolfSnipeResult, WerewolfState, WerewolfHistoryEntry } from "./types";

export type WerewolfAudience = "mystery" | "omniscient";

/** Live spectator telemetry only. Never part of contestant observations or replay entries. */
export interface WerewolfVoteProgress {
  kind: "day_vote";
  day: number;
  thread: number;
  total: number;
  ready: number;
  voteMode: "majority" | "plurality";
  requiredVotes: number | null;
}
export type WerewolfPublicEntry = { houseSpeech?: string } & (
  | { kind: "phase"; day: number; phase: "introduction" | "night" | "day" | "vote" }
  | ({ kind: "speech"; day: number; actorId: string; audience: "public" | "pack"; text: string | null; cue: string | null }
    & ({ purpose: "retrospective"; ordinal: number } | { purpose?: never; ordinal?: never }))
  | { kind: "discussion"; day: number; contribution: WerewolfDiscussionTurn }
  | { kind: "conversation"; day: number; id: number; actorId: string; text: string | null; cue: string | null; recipientId: string | null; replyToContributionId: number | null; unavailable: boolean; remainingBytes: number }
  | { kind: "ballot"; day: number; actorId: string; targetId: string | null; text: string | null; cue: string | null; unavailable: boolean; totals: Record<string, number>; requiredVotes: number; remainingVoterIds: string[] }
  | { kind: "proposal"; day: number; actorId: string; targetId: string | null; text: string | null; cue: string | null; unavailable: boolean; beat: number }
  | { kind: "pack_vote"; day: number; result: WerewolfPackVote }
  | { kind: "night"; day: number; killedId: string | null; snipeKilledId?: string | null; attackTargetId?: string | null; protectedId?: string | null; investigation?: { seerId: string; targetId: string; isWolf: boolean } | null; snipe?: WerewolfSnipeResult | null }
  | { kind: "vote"; day: number; result: WerewolfDayResult }
  | { kind: "result"; day: number; outcome: WerewolfOutcome });

export interface WerewolfView {
  gameId: string;
  rulesVersion: WerewolfState["config"]["rulesVersion"];
  preset: "one_wolf" | "two_wolves";
  setup?: import("./types").WerewolfSetup;
  audience: WerewolfAudience;
  day: number;
  maxDays: number;
  phase: "introduction" | "night" | "day" | "vote" | "retrospective" | "complete";
  discussion: { initiativeIds: string[]; thread: number; totalThreads: number; stage: "opening" | "reply" | "answer"; recipientIds: string[]; respondentIds: string[]; ended: boolean } | null;
  conversation?: WerewolfState["conversation"];
  /** Audience-local cursor; private action counts/coordinates never leave the server. */
  cursor: number;
  players: Array<{ id: string; name: string; avatarUrl: string | null; fullBodyReferenceUrl?: string | null; headRectangle?: import("../character-portrait").HeadRectangle; personaKey: string | null; alive: boolean; role?: WerewolfRole; alignment?: WerewolfFaction; items?: WerewolfItemId[]; elimination?: { day: number; kind: "night" | "vote" } | null }>;
  entries: WerewolfPublicEntry[];
  outcome: WerewolfOutcome | null;
}

/** Public allowlist, not a redacted copy of authoritative state. */
export function projectWerewolfView(state: WerewolfState, audience: WerewolfAudience): WerewolfView {
  if (audience !== "mystery" && audience !== "omniscient") throw new Error("Invalid Werewolf audience");
  const entries = state.history.flatMap(entry => projectWerewolfEntry(entry, audience));
  return { ...projectWerewolfSnapshot(state, audience, entries.length), entries };
}

/** Project only the new history entry; window reads never copy a history prefix. */
export function projectWerewolfEntry(entry: WerewolfHistoryEntry, audience: WerewolfAudience): WerewolfPublicEntry[] {
  const omniscient = audience === "omniscient";
    switch (entry.kind) {
      case "phase": return [{ kind: "phase", day: entry.day, phase: entry.phase }];
      case "speech": {
        if (entry.audience !== "public" && !omniscient) return [];
        const speech = { kind: "speech" as const, day: entry.day, actorId: entry.actorId, audience: entry.audience, text: entry.text, cue: entry.cue };
        return [entry.purpose === "retrospective" ? { ...speech, purpose: entry.purpose, ordinal: entry.ordinal } : speech];
      }
      case "discussion": return [{ kind: "discussion", day: entry.day, contribution: cloneDiscussionTurn(entry.contribution) }];
      case "conversation": return [{ ...entry }];
      case "ballot": return [{ ...entry, totals: { ...entry.totals }, remainingVoterIds: [...entry.remainingVoterIds] }];
      case "proposal": return omniscient ? [{ ...entry }] : [];
      case "pack_vote": return omniscient ? [{ kind: "pack_vote", day: entry.day, result: clonePackVote(entry.result) }] : [];
      case "night": return [{ kind: "night", day: entry.day, killedId: entry.result.killedId,
        ...(entry.result.snipe !== undefined ? { snipeKilledId: entry.result.snipe?.killedId ?? null } : {}),
        ...(omniscient ? {
          attackTargetId: entry.result.attackTargetId, protectedId: entry.result.protectedId,
          investigation: entry.result.investigation ? { ...entry.result.investigation } : null,
          ...(entry.result.snipe !== undefined ? { snipe: entry.result.snipe ? { ...entry.result.snipe } : null } : {}),
        } : {}),
      }];
      case "vote": return [{ kind: "vote", day: entry.day, result: cloneDayResult(entry.result) }];
      case "result": return [{ kind: "result", day: entry.day, outcome: cloneOutcome(entry.outcome) }];
    }

}

export function projectWerewolfSnapshot(state: WerewolfState, audience: WerewolfAudience, cursor: number): Omit<WerewolfView, "entries"> {
  const omniscient = audience === "omniscient";
  const alive = new Set(state.aliveIds);
  let eliminations: Map<string, { day: number; kind: "night" | "vote" }> | null = null;
  if (state.outcome) {
    eliminations = new Map();
    for (let i = 0; i < state.history.length; i++) {
      const entry = state.history[i]!;
      if (entry.kind === "night") {
        const killedId = entry.result.killedId;
        if (killedId && !eliminations.has(killedId)) eliminations.set(killedId, { day: entry.day, kind: "night" });
        const snipeKilledId = entry.result.snipe?.killedId;
        if (snipeKilledId && !eliminations.has(snipeKilledId)) eliminations.set(snipeKilledId, { day: entry.day, kind: "night" });
      } else if (entry.kind === "vote" && entry.result.eliminatedId) {
        if (!eliminations.has(entry.result.eliminatedId)) eliminations.set(entry.result.eliminatedId, { day: entry.day, kind: "vote" });
      }
    }
  }
  return {
    gameId: state.gameId, rulesVersion: state.config.rulesVersion, preset: state.config.preset, ...(state.config.setup ? { setup: state.config.setup } : {}), audience,
    day: state.day, maxDays: state.config.maxDays,
    phase: state.phase === "pack" ? "night" : state.phase,
    ...(state.config.rulesVersion >= 9 ? { conversation: state.conversation ? cloneConversation(state.conversation) : null } : {}),
    discussion: state.discussion ? {
      initiativeIds: [...state.discussion.initiativeIds], thread: state.phase === "vote" ? state.discussion.threadIndex : Math.min(state.discussion.threadIndex + 1, state.discussion.initiativeIds.length), totalThreads: state.discussion.initiativeIds.length,
      stage: state.discussion.stage, recipientIds: [...state.discussion.recipientIds], respondentIds: [...state.discussion.respondentIds], ended: state.discussion.ended,
    } : null,
    cursor,
    players: state.players.map((p) => {
      const isAlive = alive.has(p.id);
      return {
        id: p.id, name: p.name, avatarUrl: p.avatarUrl, personaKey: p.personaKey ?? null, alive: isAlive,
        ...(state.config.rulesVersion >= 14 && !isAlive ? { alignment: state.roles[p.id] === "werewolf" ? "wolves" as const : "village" as const } : {}),
        ...(omniscient || state.outcome ? { role: state.roles[p.id]! } : {}),
        ...(omniscient && state.config.rulesVersion >= 12 ? { items: [...(state.items[p.id] ?? [])] } : {}),
        ...(eliminations ? { elimination: eliminations.get(p.id) ?? null } : {}),
      };
    }), outcome: state.outcome ? cloneOutcome(state.outcome) : null,
  };
}

export interface WerewolfObservation {
  board: Omit<WerewolfView, "players" | "conversation"> & {
    conversation?: { totalBytes: number; remainingBytes: number; messageBytes: number;
      mustRedirect: boolean; finalRecipientMustRedirect: boolean; voterIds?: string[] } | null;
    players: Array<{ id: string; name: string; gender?: import("../types").AgentGender | null; alive: boolean; alignment?: WerewolfFaction }>;
  };
  turnReminder: WerewolfTurnReminder | null;
  self: { id: string; role: WerewolfRole; faction: WerewolfFaction; personality: string; backstory: string; strategy: string; crossGameMemory?: string };
  packIds: string[];
  packDiscussion: Array<{ day: number; actorId: string; text: string | null; cue: string | null }>;
  packAttacks: Array<{ day: number; targetId: string | null }>;
  packNegotiation: { attempt: number; maxAttempts: number; speakerIds: string[]; stage: "propose" | "vote" | "strategy"; packTurn?: import("./types").WerewolfPackTurn } | null;
  packVotes: Array<{ day: number; result: WerewolfPackVote }>;
  packProposals?: Array<Extract<WerewolfHistoryEntry, { kind: "proposal" }>>;
  investigations: Array<{ day: number; targetId: string; isWolf: boolean }>;
  previousProtection: string | null;
  /** v12 item catalog. Absent in earlier frozen observation contracts. */
  itemCatalog?: WerewolfItemDefinition[];
  /** Private to this actor: current holdings, publicly seen uses, and their own uses. */
  items?: {
    owned: WerewolfItemId[];
    seen: Array<{ day: number; itemId: WerewolfItemId; targetId: string; killedId: string | null }>;
    ownUses: WerewolfItemUse[];
  };
}

/** Contestants never receive spectator mode selection or the raw event ledger. */
export function observeWerewolf(state: WerewolfState, actorId: string): WerewolfObservation {
  const player = state.players.find((p) => p.id === actorId);
  const alive = new Set(state.aliveIds);
  if (!player || !alive.has(actorId) || state.outcome) throw new Error("Only living contestants in an active match can act");
  const role = state.roles[actorId]!;
  const packActive = role === "werewolf" && state.phase === "pack" && state.pack && !state.pack.ended;
  const order = packActive ? werewolfPackOrder(state) : [];
  const board = projectWerewolfView(state, "mystery");
  // Player coordinates count speech only. Never reveal silent opportunities via
  // history gaps, cursor counts, or the scheduler's bookkeeping.
  const entries = state.config.rulesVersion >= 9 ? (() => {
    const references = new Map<number, number>();
    let spokenCount = 0;
    const filtered: WerewolfPublicEntry[] = [];
    for (let i = 0; i < board.entries.length; i++) {
      const entry = board.entries[i]!;
      if (entry.kind !== "conversation") {
        filtered.push(entry);
        continue;
      }
      if (entry.text === null) continue;
      const ordinal = ++spokenCount;
      references.set(entry.id, ordinal);
      filtered.push({
        ...entry,
        id: ordinal,
        replyToContributionId: entry.replyToContributionId === null ? null : references.get(entry.replyToContributionId)!,
      });
    }
    return filtered;
  })() : board.entries;
  const conversation = state.conversation;
  return {
    board: {
      ...board, entries, cursor: entries.length,
      conversation: conversation ? { totalBytes: conversation.totalBytes, remainingBytes: conversation.remainingBytes, messageBytes: conversation.messageBytes,
        mustRedirect: conversation.handoffsUsed === conversation.maxHandoffs,
        finalRecipientMustRedirect: conversation.handoffsUsed === conversation.maxHandoffs - 1,
        ...(state.phase === "vote" ? { voterIds: [...conversation.voterIds] } : {}) } : null,
      // Stored gender is shared identity; private character notes and spectator visuals stay out.
      // Preserve absent fields in historical rosters: observation hashes fence durable plans.
      players: state.players.map(p => {
        const isAlive = alive.has(p.id);
        return { id: p.id, name: p.name, ...(p.gender !== undefined && { gender: p.gender }), alive: isAlive, ...(state.config.rulesVersion >= 14 && !isAlive ? { alignment: state.roles[p.id] === "werewolf" ? "wolves" as const : "village" as const } : {}) };
      }),
    },
    turnReminder: werewolfTurnReminder(state, actorId),
    self: {
      id: actorId,
      role,
      faction: role === "werewolf" ? "wolves" : "village",
      personality: player.personality,
      backstory: player.backstory,
      strategy: player.strategy,
      ...(player.crossGameMemory ? { crossGameMemory: player.crossGameMemory } : {}),
    },
    packIds: role === "werewolf" ? state.players.filter((p) => state.roles[p.id] === "werewolf").map((p) => p.id) : [],
    packDiscussion: role === "werewolf" ? state.history.flatMap((entry) => entry.kind === "speech" && entry.audience === "pack"
      ? [{ day: entry.day, actorId: entry.actorId, text: entry.text, cue: entry.cue }] : []) : [],
    packNegotiation: packActive ? {
      attempt: state.config.rulesVersion >= 9 ? Math.floor(state.actions.length / order.length) + 1 : state.pack!.attemptsCompleted + 1, maxAttempts: WEREWOLF_PACK_ATTEMPTS, speakerIds: order,
      stage: state.config.rulesVersion >= 9 || order.length > 1 && state.actions.length < order.length ? "propose" : "vote",
      ...(state.config.rulesVersion >= 13 && order.length > 1 ? {
        stage: state.pack!.targetId !== null ? "strategy" as const : "propose" as const,
        packTurn: { lockedTargetId: state.pack!.targetId, turn: Math.floor(state.actions.length / order.length) + 1, maxTurns: 3 as const },
      } : {}),
    } : null,
    ...(state.config.rulesVersion >= 9 ? { packProposals: role === "werewolf" ? state.history.flatMap(e => e.kind === "proposal" && e.day === state.day ? [{ ...e }] : []) : [] } : {}),
    packVotes: role === "werewolf" ? state.history.flatMap((entry) => entry.kind === "pack_vote"
      ? [{ day: entry.day, result: clonePackVote(entry.result) }] : []) : [],
    packAttacks: role === "werewolf" ? state.history.flatMap((entry) => entry.kind === "night"
      ? [{ day: entry.day, targetId: entry.result.attackTargetId }] : []) : [],
    investigations: role === "seer" ? state.investigations.filter((i) => i.seerId === actorId).map(({ day, targetId, isWolf }) => ({ day, targetId, isWolf })) : [],
    previousProtection: role === "doctor" ? state.previousProtection : null,
    ...(state.config.rulesVersion >= 12 ? { itemCatalog: werewolfItemCatalog(state.config.setup?.hunter === true),
    items: {
      owned: [...(state.items[actorId] ?? [])],
      seen: state.history.flatMap((entry) => entry.kind === "night" && entry.result.snipe && entry.result.snipe.killedId !== entry.result.killedId
        ? [{ day: entry.day, itemId: entry.result.snipe.itemId, targetId: entry.result.snipe.targetId, killedId: entry.result.snipe.killedId }] : []),
      ownUses: state.itemUses.filter((use) => use.actorId === actorId).map((use) => ({ ...use })),
    } } : {}),
  };
}
