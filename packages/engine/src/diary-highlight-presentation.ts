import type { Phase } from "./types";

/** Browser-safe viewer metadata for a House-curated Diary Room producer beat. */
export interface DiaryHighlightPresentation {
  /** Stable identifier pairing a curated House question with its contestant answer. */
  highlightId: string;
  role: "question" | "answer";
  playerId: string;
  isJuror?: boolean;
  precedingPhase: Phase;
  exchangeIndex: number;
}

/**
 * Maximum number of Diary Room Q&A highlights The House may air after a session.
 * Scales down as the cast shrinks; 0 is always legal when nothing stands out.
 */
export function diaryHighlightBudget(alivePlayerCount: number): number {
  if (!Number.isFinite(alivePlayerCount) || alivePlayerCount < 2) return 0;
  return alivePlayerCount >= 6 ? 2 : 1;
}
