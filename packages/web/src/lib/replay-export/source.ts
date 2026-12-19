import type {
  GameDetail,
  TranscriptEntry,
  GameWatchReplayFrame,
} from "../api";
import type { WerewolfWatchWindow } from "@influence/engine/werewolf/watch-contract";
import type { WerewolfThinking } from "@influence/engine/werewolf/thinking";
import type { PuzzlerSource } from "../puzzler-api";
import type { VisualWatchData } from "../../app/games/[slug]/components/visual-watch-model";

export type InfluenceExportGame = Pick<
  GameDetail,
  "id" | "slug" | "status" | "players" | "gameKernel" | "formatManifest" | "empowerRevoteVersion" | "gameSchemaVersion"
>;
export type ReplaySource =
  | {
      kind: "influence";
      projectionVersion?: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12;
      game: InfluenceExportGame;
      messages: TranscriptEntry[];
      frames: GameWatchReplayFrame[];
      visual: VisualWatchData;
      thoughts: Record<string, string>;
    }
  | {
      kind: "werewolf";
      title?: string;
      windows: WerewolfWatchWindow[];
      thoughts: WerewolfThinking["entries"];
    }
  | {
      kind: "puzzler";
      title?: string;
      puzzlerSource: PuzzlerSource;
    };
export interface ReadReplayJsonInit {
  method?: "GET" | "POST";
  body?: unknown;
}
export type ReadReplayJson = <T>(path: string, init?: ReadReplayJsonInit) => Promise<T>;

/**
 * Shared Werewolf Mystery privacy predicate enforced identically across source
 * windows, Canonical Presentation IR compilation, and serialized manifest checks.
 * Legitimate terminal post-outcome role reveals remain allowed.
 */
export function hasWerewolfMysteryPrivateEvidence(
  moment: WerewolfWatchWindow["moments"][number],
): boolean {
  return Boolean(
    moment.night ||
    (moment.wolfForms && Object.keys(moment.wolfForms).length > 0) ||
    moment.transformWolfIds?.length ||
    moment.entry.kind === "pack_vote" ||
    (moment.entry.kind === "speech" && moment.entry.audience === "pack") ||
    (moment.entry.kind === "night" &&
      (moment.entry.attackTargetId !== undefined ||
        moment.entry.protectedId !== undefined ||
        moment.entry.investigation !== undefined ||
        moment.entry.snipe !== undefined)) ||
    moment.snapshot.players.some((p) => Boolean(p.items?.length)) ||
    (!moment.snapshot.outcome &&
      moment.snapshot.players.some((p) => p.role !== undefined)),
  );
}

/** Defense in depth on the serialized boundary; terminal public cast roles remain allowed. */
export function assertMysteryWindow(window: WerewolfWatchWindow) {
  assertNoPrivateFields(window);
  for (const moment of window.moments) {
    if (hasWerewolfMysteryPrivateEvidence(moment))
      throw new Error("Mystery export contains private night or role evidence");
  }
}

export function assertNoPrivateFields(value: unknown): void {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (
      [
        "staging",
        "thinking",
        "reasoningContext",
        "strategy",
        "strategies",
      ].includes(key) &&
      child !== undefined
    )
      throw new Error("Mystery export contains private internal evidence");
    assertNoPrivateFields(child);
  }
}
