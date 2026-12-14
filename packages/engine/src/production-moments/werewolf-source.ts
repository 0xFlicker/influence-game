import type { WerewolfAudience } from "../werewolf/observation";
import type { WerewolfThinkingEntry } from "../werewolf/thinking";
import { isWerewolfPlayable, type WerewolfWatchMoment } from "../werewolf/watch-contract";
import { assembleProductionCatalog, type ProductionMomentChapter, type ProductionSource } from "./index";

export interface WerewolfProductionThought extends WerewolfThinkingEntry { eventSequence: number }

export function werewolfProductionChapter(
  moment: Pick<WerewolfWatchMoment, "snapshot" | "entry" | "chapterId" | "sceneId">,
): ProductionMomentChapter {
  const index = Number.isSafeInteger(moment.snapshot.day) && moment.snapshot.day >= 0 ? moment.snapshot.day : 0;
  const phase = moment.chapterId === "ending" || moment.entry.kind === "result"
    ? "ending"
    : moment.chapterId === "retrospective" || (moment.entry.kind === "speech" && moment.entry.purpose === "retrospective")
      ? "retrospective"
      : moment.chapterId === "introduction" || moment.snapshot.phase === "introduction"
        ? "introduction"
        : moment.snapshot.phase;
  const roomId = moment.sceneId.trim().length > 0 ? moment.sceneId.trim() : undefined;
  const label = phase === "introduction"
    ? "Introductions"
    : phase === "ending"
      ? "Ending"
      : phase === "retrospective"
        ? "Retrospective"
        : phase === "night"
          ? moment.sceneId.endsWith(":dawn")
            ? `Night ${index} · Dawn`
            : moment.sceneId.includes(":pack")
              ? `Night ${index} · Pack`
              : `Night ${index}`
          : phase === "day"
            ? moment.entry.kind === "discussion"
              ? `Day ${index} · Thread ${moment.entry.contribution.thread}`
              : `Day ${index}`
            : phase === "vote"
              ? `Day ${index} · Vote`
              : `Day ${index} · ${phase}`;
  return {
    unit: "day",
    index,
    phase,
    ...(roomId !== undefined ? { roomId } : {}),
    label,
  };
}

/** Producer-only provenance joins the unchanged audience projection. Every
 * accepted thought owns its source even when several share one reveal cursor. */
export function buildWerewolfProductionSources(input: {
  gameId: string; audience: WerewolfAudience;
  moments: readonly WerewolfWatchMoment[];
  provenance: readonly { cursor: number; eventSequence: number }[];
  thoughts: readonly WerewolfProductionThought[];
  opening: boolean;
  /** Only reconstruct an exact pre-versioned export; live catalogs omit passes. */
  legacyPassThoughts?: boolean;
  /** Historical frozen snapshots omit canonical chapter metadata from hashed catalogs. */
  includeChapters?: boolean;
}): ProductionSource[] {
  const includeChapters = input.includeChapters !== false;
  const refs = new Map<number, number>();
  for (const row of input.provenance) {
    if (!Number.isSafeInteger(row.cursor) || row.cursor < 1 || !Number.isSafeInteger(row.eventSequence) || row.eventSequence < 1 || refs.has(row.cursor)) throw new Error("Invalid or ambiguous Werewolf production provenance");
    refs.set(row.cursor, row.eventSequence);
  }
  const openingChapter: ProductionMomentChapter = { unit: "day", index: 0, phase: "opening", label: "Opening" };
  const sources: ProductionSource[] = input.opening
    ? [{ kind: "opening", gameKind: "werewolf", order: { anchor: 0, offset: 0 }, ...(includeChapters ? { chapter: openingChapter } : {}) }]
    : [];
  const thoughtsByCursor = new Map<number, WerewolfProductionThought[]>();
  if (input.audience === "omniscient") for (const thought of input.thoughts) {
    const group = thoughtsByCursor.get(thought.cursor) ?? [];
    group.push(thought); thoughtsByCursor.set(thought.cursor, group);
  }
  for (const group of thoughtsByCursor.values()) group.sort((a, b) => a.eventSequence - b.eventSequence);
  const cursors = new Set<number>();
  for (const moment of [...input.moments].sort((a, b) => a.cursor - b.cursor)) {
    if (moment.snapshot.gameId !== input.gameId || moment.snapshot.audience !== input.audience || cursors.has(moment.cursor)) throw new Error("Invalid or repeated Werewolf production row");
    const eventSequence = refs.get(moment.cursor);
    if (!eventSequence) throw new Error("Werewolf production row lacks accepted provenance");
    cursors.add(moment.cursor);
    // Silent/unavailable discussion turns remain diagnostic evidence, never editable playback moments.
    if (!isWerewolfPlayable(moment.entry) && !input.legacyPassThoughts) continue;
    const chapter = includeChapters ? werewolfProductionChapter(moment) : undefined;
    const actorId = !isWerewolfPlayable(moment.entry) ? undefined : moment.entry.kind === "speech" || moment.entry.kind === "conversation" || moment.entry.kind === "ballot" || moment.entry.kind === "proposal" ? moment.entry.actorId : moment.entry.kind === "discussion" ? moment.entry.contribution.actorId : undefined;
    const thoughts = thoughtsByCursor.get(moment.cursor) ?? [];
    for (const [index, thought] of thoughts.entries()) {
      if (thought.eventSequence > eventSequence) throw new Error("Werewolf thought cannot reveal before its accepted action");
      sources.push({ kind: "werewolf-action", eventSequence: thought.eventSequence, actorId: thought.actorId, action: thought.action, thinking: thought.thinking,
        defaultThinking: Boolean(actorId && actorId === thought.actorId), order: { anchor: moment.cursor, offset: index },
        ...(chapter ? { chapter } : {}) });
    }
    sources.push({ kind: "werewolf-event", eventSequence, entry: moment.entry, rulesVersion: moment.snapshot.rulesVersion,
      ...(input.audience === "omniscient" && moment.night ? { nightActions: moment.night.actions } : {}),
      order: { anchor: moment.cursor, offset: thoughts.length },
      ...(chapter ? { chapter } : {}) });
  }
  if (input.audience === "omniscient" && input.thoughts.some(thought => !cursors.has(thought.cursor))) throw new Error("Werewolf thinking is outside the fixed production prefix");
  assembleProductionCatalog({ gameId: input.gameId, gameKind: "werewolf", audience: input.audience, sources });
  return sources;
}
