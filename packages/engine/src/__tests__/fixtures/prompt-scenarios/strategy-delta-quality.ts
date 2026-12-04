import type { CognitionTurnCandidate } from "../../../player-belief-ledger";

export interface StrategyDeltaQualityScenario {
  readonly label: string;
  readonly posture: string;
  readonly candidate: CognitionTurnCandidate;
  readonly temptingNonDelta?: string;
  readonly expectedStatus: "updated" | "no_change";
  readonly expectedTacticalNote?: string;
}

const POSTURE = "Keep Mira close, pressure Vera, and pivot only if the vote count breaks.";

/**
 * Human-labeled prompt scenarios for the V2 structured cognition contract.
 */
export const STRATEGY_DELTA_QUALITY_SCENARIOS = [
  {
    label: "material target pivot",
    posture: POSTURE,
    candidate: {
      posture: null,
      tacticalNote: "Move the primary target from Vera to Riven and warn Mira before the ballot.",
      beliefUpdates: [
        {
          player: "Riven",
          stance: "target",
          trust: -2,
          commitment: null,
          threatRead: "Primary target after pivot",
        },
      ],
    },
    expectedStatus: "updated",
    expectedTacticalNote: "Move the primary target from Vera to Riven and warn Mira before the ballot.",
  },
  {
    label: "material commitment changes the contingency",
    posture: POSTURE,
    candidate: {
      posture: null,
      tacticalNote: "Honor Mira's Final 3 by protecting Vera this round; target Riven if the deal holds.",
      beliefUpdates: [],
    },
    expectedStatus: "updated",
    expectedTacticalNote: "Honor Mira's Final 3 by protecting Vera this round; target Riven if the deal holds.",
  },
  {
    label: "action summary is null rather than a tactical note",
    posture: POSTURE,
    candidate: { posture: null, tacticalNote: null, beliefUpdates: [] },
    temptingNonDelta: "I voted for Mira because keeping her close remains my plan.",
    expectedStatus: "no_change",
  },
  {
    label: "unchanged target posture omits updates",
    posture: POSTURE,
    candidate: {},
    temptingNonDelta: "Keep Mira close, pressure Vera, and pivot if the vote count breaks.",
    expectedStatus: "no_change",
  },
] as const satisfies readonly StrategyDeltaQualityScenario[];
