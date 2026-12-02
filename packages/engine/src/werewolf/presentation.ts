import { werewolfVisualStaging } from "./visual-staging";
import { applyWerewolfEvent } from "./rules";
import { projectWerewolfEntry, projectWerewolfSnapshot, type WerewolfAudience, type WerewolfPublicEntry, type WerewolfView } from "./observation";
import type { WerewolfEvent, WerewolfState } from "./types";
import type { AcceptedVisualScene } from "../visual-mode";

export interface WerewolfPresentation {
  slug: string;
  status: string;
  latestCursor: number;
  publicationCutoff: string;
  view: WerewolfView;
  scene: AcceptedVisualScene | null;
}
/** Server-only staging coordinates. Public playback exposes audience-local cursors only. */
export function projectWerewolfPresentation(events: readonly WerewolfEvent[], audience: WerewolfAudience, cursor?: number) {
  if (audience !== "mystery" && audience !== "omniscient") throw new Error("Invalid Werewolf audience");
  if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 1)) throw new Error("Invalid replay position");
  let state: WerewolfState | null = null;
  let latestCursor = 0;
  const entries: WerewolfPublicEntry[] = [];
  let selected: {
    state: WerewolfState;
    before: WerewolfState;
    event: WerewolfEvent;
    cursor: number;
    narration: string | undefined;
  } | null = null;
  for (const event of events) {
    const before: WerewolfState | null = state;
    const prevHistoryLen = before?.history.length ?? 0;
    state = applyWerewolfEvent(state, event);
    const added = state.history.length - prevHistoryLen;
    if (added === 0) continue;
    let visible: WerewolfPublicEntry[];
    if (added === 1) {
      visible = projectWerewolfEntry(state.history[prevHistoryLen]!, audience);
    } else {
      visible = [];
      for (let i = prevHistoryLen; i < state.history.length; i++) {
        visible.push(...projectWerewolfEntry(state.history[i]!, audience));
      }
    }
    if (visible.length === 0) continue;
    // Current rules append at most one visible entry per accepted event. Never
    // silently skip a new entry if that contract changes in a future ruleset.
    if (visible.length > 1) throw new Error("Replay event requires explicit multi-entry staging");
    latestCursor++;
    if (selected && cursor !== undefined && latestCursor > cursor) continue;
    entries.push(visible[0]!);
    selected = {
      state,
      before: before ?? state,
      event,
      cursor: latestCursor,
      narration: event.houseNarration?.[audience]?.scene,
    };
  }
  if (!selected) throw new Error("Werewolf replay is empty");
  if (selected.narration) {
    entries[entries.length - 1] = { ...entries[entries.length - 1]!, houseSpeech: selected.narration };
  }
  const view: WerewolfView = { ...projectWerewolfSnapshot(selected.state, audience, selected.cursor), entries };
  const entry = entries[entries.length - 1]!;
  return { view, ...werewolfVisualStaging(selected.before, selected.event, entry), latestCursor };
}
