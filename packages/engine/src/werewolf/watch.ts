import {werewolfStepDurations} from "./watch-timing";
import {WOLF_TRANSFORM_MS, WOLF_STAGGER_MS} from "../visual-speech";
import { werewolfVisualStaging } from "./visual-staging";
import { applyWerewolfEvent } from "./rules";
import { projectWerewolfEntry, projectWerewolfSnapshot, type WerewolfAudience } from "./observation";
import type { WerewolfEvent, WerewolfState } from "./types";
import {werewolfNightSteps, isWerewolfPlayable, type WerewolfNightAction, type WerewolfWatchIdentity, type WerewolfWatchMoment, type WerewolfWatchIndex, type WerewolfWatchPosition, type WerewolfWatchWindow} from "./watch-contract";

/** Server-only staging coordinates never appear in the browser DTO. */
export type WerewolfWatchStaging = ReturnType<typeof werewolfVisualStaging>;
/** Explicit published presentation, never an input to the canonical reducer. */
export type WerewolfRetrospectivePresentation = Map<number, {id: string; actorId: string; speech: string}>;
export function projectWerewolfWatch(events: readonly WerewolfEvent[], audience: WerewolfAudience, fromCursor = 1, limit = 32, hasWolfForms?: (staging: WerewolfWatchStaging, cursor: number, ids: string[]) => boolean, retakes?: WerewolfRetrospectivePresentation) {
  if (!["mystery", "omniscient"].includes(audience) || !Number.isSafeInteger(fromCursor) || fromCursor < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 64) throw new Error("Invalid watch window");
  return projectWatchHistory(events, audience, fromCursor, limit, hasWolfForms, retakes);
}

/** Producer-only complete projection of an already bounded canonical prefix.
 * The caller materializes permitted media and paginates before serialization. */
export function projectWerewolfProductionWatch(events: readonly WerewolfEvent[], audience: WerewolfAudience, hasWolfForms?: (staging: WerewolfWatchStaging, cursor: number, ids: string[]) => boolean, retakes?: WerewolfRetrospectivePresentation) {
  if (audience !== "mystery" && audience !== "omniscient") throw new Error("Invalid Werewolf audience");
  return projectWatchHistory(events, audience, 1, Number.MAX_SAFE_INTEGER, hasWolfForms, retakes);
}

function projectWatchHistory(events: readonly WerewolfEvent[], audience: WerewolfAudience, fromCursor: number, limit: number, hasWolfForms?: (staging: WerewolfWatchStaging, cursor: number, ids: string[]) => boolean, retakes?: WerewolfRetrospectivePresentation) {
  let state: WerewolfState | null = null, cursor = 0;
  const moments: Array<WerewolfWatchMoment & { staging: WerewolfWatchStaging }> = [];
  const navigation: WerewolfWatchIndex[] = [];
  const playback: WerewolfWatchWindow["playback"] = [];
  let dayBallots: NonNullable<WerewolfWatchMoment["dayBallots"]> = [];
  let ballotDay = -1;
  const introducedWolves = new Set<string>();
  let sceneId = "introduction", chapterId = "introduction", packAttempt = 1;
  for (const frame of walkWerewolfHistory(events, audience)) {
    const { event, before } = frame;
    let entry = frame.entry;
    const retake = retakes?.get(event.sequence);
    if (retake) {
      if (event.type !== "werewolf.retrospective_statement_recorded" || entry?.kind !== "speech" || entry.purpose !== "retrospective" || entry.actorId !== retake.actorId) throw new Error("Retake must match its original retrospective speaker");
      entry = {...entry, text: retake.speech};
    }
    state = frame.state;
    cursor = frame.cursor;
    if (entry) {
      chapterId = entry.kind === "result" ? "ending" : entry.day === 0 ? "introduction" : `cycle:${entry.day}`;
      if (entry.kind === "phase") {
        if (entry.phase === "introduction") { sceneId = "introduction"; chapterId = "introduction"; }
        if (entry.phase === "night") { introducedWolves.clear(); packAttempt = 1; sceneId = `cycle:${entry.day}:pack:1`; }
      } else if (entry.kind === "discussion") sceneId = `${chapterId}:thread:${entry.contribution.thread}`;
      else if (entry.kind === "conversation") sceneId = `${chapterId}:conversation`;
      else if (entry.kind === "ballot") sceneId = `${chapterId}:ballot`;
      else if (entry.kind === "proposal") sceneId = `${chapterId}:pack:proposal`;
      else if (entry.kind === "vote") sceneId = `${chapterId}:checkpoint:${entry.result.thread}`;
      else if (entry.kind === "speech" && entry.audience === "pack") sceneId = `${chapterId}:pack:${packAttempt}`;
      else if (entry.kind === "pack_vote") { sceneId = `${chapterId}:pack:${entry.result.attempt}`; packAttempt = entry.result.attempt + 1; }
      else if (entry.kind === "night") sceneId = `${chapterId}:dawn`;
      else if (entry.kind === "result") sceneId = "ending";
      else if (entry.kind === "speech") { chapterId = entry.purpose === "retrospective" ? "retrospective" : "introduction"; sceneId = chapterId; }
      const staging = before ?? state;
      const nightActions = resolvedNightActions(staging, entry, audience);
      const narration = event.houseNarration?.[audience];
      if (narration?.scene) entry = {...entry, houseSpeech: narration.scene};
      for (const action of nightActions) {
        const speech = narration?.[action.kind];
        if (speech) action.houseSpeech = speech;
      }
      const nightSteps = werewolfNightSteps(nightActions);
      if (entry.kind === "ballot") {
        if (ballotDay !== entry.day) {dayBallots = []; ballotDay = entry.day;}
        dayBallots.push({voterId: entry.actorId, targetId: entry.targetId, unavailable: entry.unavailable});
      }
      if (isWerewolfPlayable(entry) && navigation.at(-1)?.sceneId !== sceneId) {
        const label = entry.kind === "discussion" ? `Day ${entry.day} · Thread ${entry.contribution.thread}` : entry.kind === "conversation" ? `Day ${entry.day} · Conversation` : entry.kind === "ballot" ? `Day ${entry.day} · Public ballot` : entry.kind === "proposal" ? `Night ${entry.day} · ${state.config.rulesVersion >= 13 ? "Pack conversation" : "Pack proposal"}` : entry.kind === "vote" ? `Day ${entry.day} · Vote` : chapterId === "introduction" ? "Introductions" : chapterId === "retrospective" ? "Retrospective" : chapterId === "ending" ? "Ending" : `Cycle ${entry.day} · ${entry.kind === "night" ? "Dawn" : "Pack"}`;
        for (const [step, {action}] of nightSteps.entries()) {
          if (step > 0 && nightSteps[step - 1]!.action === action) continue;
          const roleLabel = action.kind === "protect" ? "Doctor" : action.kind === "investigate" ? "Seer" : action.kind === "snipe" ? "Snipe" : "Hunt";
          navigation.push({cursor, step, chapterId, sceneId: `${chapterId}:${action.kind}`, label: `Night ${entry.day} · ${roleLabel}`});
        }
        navigation.push({ cursor, step: nightSteps.length, chapterId, sceneId, label });
      }
      const firstPackSpeech = (entry.kind === "proposal" || entry.kind === "speech" && entry.audience === "pack") && isWerewolfPlayable(entry);
      const hunt = nightActions.find(action => action.kind === "hunt");
      const appearingWolves = audience === "omniscient" ? firstPackSpeech ? staging.aliveIds.filter(id => staging.roles[id] === "werewolf") : hunt?.wolfIds ?? [] : [];
      const transformWolfIds = appearingWolves.filter(id => !introducedWolves.has(id));
      for (const id of transformWolfIds) introducedWolves.add(id);
      const inWindow = cursor >= fromCursor && cursor < fromCursor + limit;
      let visualStaging: WerewolfWatchStaging | undefined;
      if (isWerewolfPlayable(entry)) {
        const durationsMs = werewolfStepDurations(entry, state.players, nightActions, state.config.rulesVersion);
        if (transformWolfIds.length && hasWolfForms) {
          visualStaging = werewolfVisualStaging(staging, event, entry);
          if (hasWolfForms(visualStaging, cursor, transformWolfIds)) {
            const step = nightActions.length ? nightSteps.findIndex(({action}) => action.kind === "hunt") : 0;
            if (step >= 0) durationsMs[step]! += WOLF_TRANSFORM_MS + (transformWolfIds.length - 1) * WOLF_STAGGER_MS;
          }
        }
        const keys = buildCueKeys(state.gameId, audience, cursor, entry, state.config.rulesVersion, nightSteps);
        playback.push({cursor, steps: durationsMs.length, durationsMs, keys});
      }
      if (!inWindow) continue;
      moments.push({ cursor, entry, ...(entry.kind === "ballot" ? {dayBallots: dayBallots.map(ballot => ({...ballot}))} : {}), ...(transformWolfIds.length ? { transformWolfIds } : {}), snapshot: projectWerewolfSnapshot(state, audience, cursor), chapterId, sceneId, mediaKey: null,
        ...(retake ? {retrospectiveRetakeId: retake.id} : {}),
        ...(nightActions.length ? { night: { actions: nightActions, before: projectWerewolfSnapshot(staging, audience, cursor) } } : {}), staging: visualStaging ?? werewolfVisualStaging(staging, event, entry) });
    }
  }
  if (!state) throw new Error("Werewolf replay is empty");
  const players: WerewolfWatchIdentity[] = state.players.map(p => ({ id: p.id, name: p.name, avatarUrl: p.avatarUrl, personaKey: p.personaKey ?? null, personality: p.personality, backstory: p.backstory }));
  return { gameId: state.gameId, rulesVersion: state.config.rulesVersion, latestCursor: cursor, fromCursor, throughCursor: moments.at(-1)?.cursor ?? Math.min(cursor, fromCursor - 1), players, moments, navigation, playback };
}

function buildCueKeys(
  gameId: string,
  audience: WerewolfAudience,
  cursor: number,
  entry: import("./observation").WerewolfPublicEntry,
  rulesVersion: WerewolfState["config"]["rulesVersion"],
  nightSteps: ReturnType<typeof werewolfNightSteps>,
): string[] {
  const key = `${gameId}:${audience}:${cursor}`;
  if (entry.kind === "vote" && entry.result.ballots.length) {
    if (rulesVersion < 9) {
      const rank = (ballot: {targetId: string | null; unavailable: boolean}) => ballot.targetId ? 0 : ballot.unavailable ? 1 : 2;
      return [...[...entry.result.ballots].sort((a, b) => rank(a) - rank(b)).map(ballot => `${key}:ballot:${ballot.voterId}`), `${key}:tally`, key];
    }
    return [`${key}:tally`, key];
  }
  return [...nightSteps.map(({action, decision}) => `${key}:${action.kind}${decision ? ":decision" : ""}`), key];
}

function projectNewHistoryEntry(state: WerewolfState, prevHistoryLen: number, audience: WerewolfAudience) {
  const added = state.history.length - prevHistoryLen;
  if (added === 0) return undefined;
  let visible: import("./observation").WerewolfPublicEntry[];
  if (added === 1) {
    visible = projectWerewolfEntry(state.history[prevHistoryLen]!, audience);
  } else {
    visible = [];
    for (let i = prevHistoryLen; i < state.history.length; i++) {
      visible.push(...projectWerewolfEntry(state.history[i]!, audience));
    }
  }
  if (visible.length > 1) throw new Error("Watch event requires explicit multi-entry staging");
  return visible[0];
}

/** Internal traversal: one validated authority for audience-local source positions.
 * Frames include private reducer state and must never be serialized to clients.
 */
export function* walkWerewolfHistory(events: readonly WerewolfEvent[], audience: WerewolfAudience) {
  let state: WerewolfState | null = null, cursor = 0;
  for (const event of events) {
    const before: WerewolfState | null = state;
    const prevHistoryLen = before?.history.length ?? 0;
    state = applyWerewolfEvent(state, event);
    const entry = projectNewHistoryEntry(state, prevHistoryLen, audience);
    if (entry) cursor++;
    yield { event, before, state, entry, cursor };
  }
}

/** Producer-only join to canonical provenance. Keep this separate from public
 * watch DTOs: a private sequence gap is never a spectator position or tag ID. */
export function projectWerewolfProductionProvenance(events: readonly WerewolfEvent[], audience: WerewolfAudience, throughCursor?: number) {
  if (audience !== "mystery" && audience !== "omniscient") throw new Error("Invalid Werewolf audience");
  if (throughCursor !== undefined && (!Number.isSafeInteger(throughCursor) || throughCursor < 1)) throw new Error("Invalid production source prefix");
  const provenance: Array<{ cursor: number; eventSequence: number }> = [];
  for (const frame of walkWerewolfHistory(events, audience)) {
    if (frame.entry) {
      provenance.push({ cursor: frame.cursor, eventSequence: frame.event.sequence });
      if (frame.cursor === throughCursor) break;
    }
  }
  if (throughCursor !== undefined && provenance.at(-1)?.cursor !== throughCursor) throw new Error("Unavailable production source prefix");
  return provenance;
}

interface AudienceCueIndex {
  audience: WerewolfAudience;
  cursor: number;
  lastEntry: import("./observation").WerewolfPublicEntry | undefined;
  events: Array<{cursor: number; eventSequence: number}>;
  eventSequenceByCursor: Map<number, number>;
  cursorByEventSequence: Map<number, number>;
  playback: Array<{cursor: number; keys: string[]}>;
  playbackByCursor: Map<number, {cursor: number; keys: string[]}>;
}

function createAudienceCueIndex(audience: WerewolfAudience): AudienceCueIndex {
  return {
    audience,
    cursor: 0,
    lastEntry: undefined,
    events: [],
    eventSequenceByCursor: new Map(),
    cursorByEventSequence: new Map(),
    playback: [],
    playbackByCursor: new Map(),
  };
}

function recordAudienceCueEvent(
  index: AudienceCueIndex,
  before: WerewolfState | null,
  state: WerewolfState,
  prevHistoryLen: number,
  eventSequence: number,
): void {
  const entry = projectNewHistoryEntry(state, prevHistoryLen, index.audience);
  if (!entry) return;
  index.cursor++;
  index.lastEntry = entry;
  index.events.push({ cursor: index.cursor, eventSequence });
  index.eventSequenceByCursor.set(index.cursor, eventSequence);
  index.cursorByEventSequence.set(eventSequence, index.cursor);
  if (isWerewolfPlayable(entry)) {
    const nightSteps = entry.kind === "night" && index.audience === "omniscient"
      ? werewolfNightSteps(resolvedNightActions(before ?? state, entry, index.audience))
      : [];
    const keys = buildCueKeys(state.gameId, index.audience, index.cursor, entry, state.config.rulesVersion, nightSteps);
    const row = { cursor: index.cursor, keys };
    index.playback.push(row);
    index.playbackByCursor.set(index.cursor, row);
  }
}

export interface SerializedWerewolfAudienceCueIndex {
  events: Array<{ cursor: number; eventSequence: number }>;
  playback: Array<{ cursor: number; keys: string[] }>;
  lastEntryIsRetrospective: boolean;
}

export interface WerewolfWatchPositionIndex {
  gameId: string;
  hasRetrospectiveCompleted: boolean;
  mystery: SerializedWerewolfAudienceCueIndex;
  omniscient: SerializedWerewolfAudienceCueIndex;
}

function serializeAudienceCueIndex(index: AudienceCueIndex): SerializedWerewolfAudienceCueIndex {
  return {
    events: index.events,
    playback: index.playback,
    lastEntryIsRetrospective: index.lastEntry?.kind === "speech" && index.lastEntry.purpose === "retrospective",
  };
}

/** Build a compact, serializable audience cue-mapping index for a validated
 * Werewolf event prefix so completed games can resolve audience switches without
 * re-reading PostgreSQL. */
export function buildWerewolfWatchPositionIndex(events: readonly WerewolfEvent[]): WerewolfWatchPositionIndex {
  const mystery = createAudienceCueIndex("mystery");
  const omniscient = createAudienceCueIndex("omniscient");
  let state: WerewolfState | null = null;
  let hasRetrospectiveCompleted = false;
  for (const event of events) {
    const before = state;
    const prevHistoryLen = before?.history.length ?? 0;
    state = applyWerewolfEvent(state, event);
    if (event.type === "werewolf.retrospective_completed") hasRetrospectiveCompleted = true;
    if (state.history.length > prevHistoryLen) {
      recordAudienceCueEvent(mystery, before, state, prevHistoryLen, event.sequence);
      recordAudienceCueEvent(omniscient, before, state, prevHistoryLen, event.sequence);
    }
  }
  if (!state) throw new Error("Werewolf replay is empty");
  return {
    gameId: state.gameId,
    hasRetrospectiveCompleted,
    mystery: serializeAudienceCueIndex(mystery),
    omniscient: serializeAudienceCueIndex(omniscient),
  };
}

/** Resolve an audience-local cue mapping from a precomputed position index
 * without exposing event sequences or private reducer state to the caller. */
export function resolveWerewolfWatchPosition(
  index: WerewolfWatchPositionIndex,
  from: WerewolfAudience,
  to: WerewolfAudience,
  cursor: number,
  key: string,
): WerewolfWatchPosition {
  if ((from !== "mystery" && from !== "omniscient") || (to !== "mystery" && to !== "omniscient") || !Number.isSafeInteger(cursor) || cursor < 1) throw new Error("Invalid watch position");
  const source = index[from];
  const destination = index[to];
  const gameId = index.gameId;
  const sourceEventSequence = source.events.find(item => item.cursor === cursor)?.eventSequence;
  // A live hold may follow non-playable events, after the last cue has left
  // the client cache. Map that visible boundary without returning event IDs.
  if (key === `${gameId}:${from}:${cursor}:boundary`) {
    if (sourceEventSequence === undefined) throw new Error("Unavailable watch position");
    let boundary: {cursor: number; eventSequence: number} | undefined;
    for (let i = destination.events.length - 1; i >= 0; i--) {
      if (destination.events[i]!.eventSequence <= sourceEventSequence) { boundary = destination.events[i]!; break; }
    }
    let lastCue: {cursor: number; keys: string[]} | undefined;
    if (boundary) {
      for (let i = destination.playback.length - 1; i >= 0; i--) {
        if (destination.playback[i]!.cursor <= boundary.cursor) { lastCue = destination.playback[i]!; break; }
      }
    }
    return {cursor:lastCue?.cursor ?? null, key:lastCue?.keys.at(-1) ?? null, exact:false, boundaryCursor:boundary?.cursor ?? null};
  }
  const row = source.playback.find(item => item.cursor === cursor);
  const reprise = key === `${gameId}:${from}:${cursor}:reprise`
    && source.playback.at(-1)?.cursor === cursor
    && source.lastEntryIsRetrospective
    && index.hasRetrospectiveCompleted;
  if (!row?.keys.includes(key) && !reprise) throw new Error("Unavailable watch cue");
  if (sourceEventSequence === undefined) throw new Error("Unavailable watch position");
  const matchingCursor = destination.events.find(item => item.eventSequence === sourceEventSequence)?.cursor;
  const sourcePrefix = `${gameId}:${from}:${cursor}`;
  const suffix = key.slice(sourcePrefix.length);
  if (!key.startsWith(sourcePrefix) || suffix && !suffix.startsWith(":")) throw new Error("Invalid watch cue");
  const destinationPlaybackByCursor = new Map(destination.playback.map(item => [item.cursor, item]));
  const target = matchingCursor !== undefined ? destinationPlaybackByCursor.get(matchingCursor) : undefined;
  const mappedKey = target && `${gameId}:${to}:${target.cursor}${suffix}`;
  if (target && mappedKey && (target.keys.includes(mappedKey) || reprise && destination.playback.at(-1)?.cursor === target.cursor && destination.lastEntryIsRetrospective)) return {cursor:target.cursor, key:mappedKey, exact:true};
  for (let i = destination.events.length - 1; i >= 0; i--) {
    const item = destination.events[i]!;
    if (item.eventSequence >= sourceEventSequence) continue;
    const candidate = destinationPlaybackByCursor.get(item.cursor);
    if (candidate) return {cursor:candidate.cursor, key:candidate.keys.at(-1)!, exact:false};
  }
  return {cursor:null, key:null, exact:false};
}

/** Map a playable audience-local cue through its canonical event without exposing
 * event sequences or private reducer state to the caller. */
export function mapWerewolfWatchCue(events: readonly WerewolfEvent[], from: WerewolfAudience, to: WerewolfAudience, cursor: number, key: string):WerewolfWatchPosition {
  if ((from !== "mystery" && from !== "omniscient") || (to !== "mystery" && to !== "omniscient") || !Number.isSafeInteger(cursor) || cursor < 1) throw new Error("Invalid watch position");
  return resolveWerewolfWatchPosition(buildWerewolfWatchPositionIndex(events), from, to, cursor, key);
}

/** One action list owns both scrub counts and scene expansion; public night entries remain empty. */
function resolvedNightActions(state: WerewolfState, entry: import("./observation").WerewolfPublicEntry, audience: WerewolfAudience): WerewolfNightAction[] {
  if (audience !== "omniscient" || entry.kind !== "night") return [];
  const actions: WerewolfNightAction[] = [];
  if (entry.protectedId) {
    const protection = state.actions.find(action => action.action === "protect" && (action.decision.kind === "target" || action.decision.kind === "solo_target") && action.decision.targetId === entry.protectedId);
    if (!protection) throw new Error("Resolved protection has no accepted doctor action");
    actions.push({kind: "protect", actorId: protection.actorId, targetId: entry.protectedId, ...nightSpeech(protection.decision)});
  }
  if (entry.investigation) {
    const investigation = state.actions.find(action => action.action === "investigate" && action.actorId === entry.investigation!.seerId);
    if (!investigation) throw new Error("Resolved investigation has no accepted seer action");
    actions.push({kind: "investigate", actorId: entry.investigation.seerId, targetId: entry.investigation.targetId, isWolf: entry.investigation.isWolf, ...nightSpeech(investigation.decision)});
  }
  const snipeAction = state.actions.find(action => action.action === "snipe" && action.decision.kind === "item_use");
  if (snipeAction && snipeAction.decision.kind === "item_use") {
    if (entry.snipe) {
      if (snipeAction.actorId !== entry.snipe.actorId) throw new Error("Resolved snipe has no accepted hunter action");
      actions.push({kind: "snipe", actorId: entry.snipe.actorId, targetId: entry.snipe.targetId, killedId: entry.snipe.killedId, itemId: entry.snipe.itemId, held: false, ...nightSpeech(snipeAction.decision)});
    } else if (snipeAction.decision.itemId === null) {
      // A held snipe is still the Hunter's night phase: Omniscient replay shows the decision, Mystery never does.
      actions.push({kind: "snipe", actorId: snipeAction.actorId, targetId: null, killedId: null, itemId: "snipe", held: true, ...nightSpeech(snipeAction.decision)});
    }
  } else if (entry.snipe) throw new Error("Resolved snipe has no accepted hunter action");
  if (entry.attackTargetId) actions.push({kind: "hunt", wolfIds: state.aliveIds.filter(id => state.roles[id] === "werewolf"), targetId: entry.attackTargetId});
  return actions;
}

function nightSpeech(decision: import("./types").WerewolfDecision) {
  return (decision.kind === "solo_target" || decision.kind === "item_use") && decision.text !== null ? {speech: {text: decision.text, cue: decision.cue}} : {};
}
