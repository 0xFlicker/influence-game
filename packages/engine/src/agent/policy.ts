import type { ModelReasoningEffort } from "../model-catalog";
import { REASONING_OUTPUT_TOKEN_FLOORS } from "../reasoning-output-budget";

export const AGENT_TOOL_SEMANTIC_ACTION_IDS = [
  "lobby",
  "retrospective-statement",
  "whispers",
  "mingle-intent",
  "alliance-action",
  "alliance-huddle-turn",
  "room-message",
  "mingle-turn",
  "rumor",
  "vote",
  "empower-revote",
  "candidate-selection",
  "power",
  "council-vote",
  "format-pick",
  "format-save-or-eliminate-ballot",
  "format-vote-bomb-ballot",
  "format-majority-elimination-ballot",
  "format-even-votes-ballot",
  "format-restricted-history-ballot",
  "format-two-names-initial-names",
  "format-two-names-override",
  "format-two-names-replacement",
  "format-two-names-ballot",
  "format-two-names-tiebreak",
  "format-two-names-plea",
  "bounce-pointer",
  "format-safety-bounce-vote",
  "format-tiebreak",
  "elimination-message",
  "elimination-vote",
  "reckoning-vote",
  "tribunal-vote",
  "tribunal-jury-tiebreaker-vote",
  "accusation",
  "jury-question",
  "jury-vote",
] as const;

const AGENT_TOOL_SEMANTIC_ACTION_SET = new Set<string>(AGENT_TOOL_SEMANTIC_ACTION_IDS);

export type ToolAction = (typeof AGENT_TOOL_SEMANTIC_ACTION_IDS)[number];

export interface ActionPolicy {
  readonly effort: ModelReasoningEffort;
  readonly toolRounds: 0 | 1 | 2;
  readonly cognition: boolean;
  readonly visualRoom?: boolean;
  readonly shortDialogue?: boolean;
  readonly outputFloor?: number;
}

const low = { effort: "low", toolRounds: 2, cognition: true } as const;
const medium = { ...low, effort: "medium" } as const;
const conversation = { ...medium, visualRoom: true, toolRounds: 1, shortDialogue: true } as const;
const speech = { ...medium, visualRoom: true } as const;

// Every action has an explicit policy. Keep the tool IDs stable for provider evidence.
// The specialized retrospective and Two Names plea retain their registered IDs.
const toolPolicies = {
  lobby: conversation,
  "retrospective-statement": { ...low, toolRounds: 0, cognition: false },
  whispers: {
    ...low,
    effort: "high",
    outputFloor: REASONING_OUTPUT_TOKEN_FLOORS.high,
    toolRounds: 1,
    cognition: false,
  },
  "mingle-intent": low,
  "alliance-action": low,
  "alliance-huddle-turn": conversation,
  "room-message": { ...speech, toolRounds: 1 },
  "mingle-turn": conversation,
  rumor: { ...low, toolRounds: 1 },
  vote: low,
  "empower-revote": low,
  "candidate-selection": medium,
  power: medium,
  "council-vote": low,
  "format-pick": low,
  "format-save-or-eliminate-ballot": low,
  "format-vote-bomb-ballot": low,
  "format-majority-elimination-ballot": low,
  "format-even-votes-ballot": low,
  "format-restricted-history-ballot": low,
  "format-two-names-initial-names": low,
  "format-two-names-override": low,
  "format-two-names-replacement": low,
  "format-two-names-ballot": low,
  "format-two-names-tiebreak": low,
  "format-two-names-plea": medium,
  "bounce-pointer": low,
  "format-safety-bounce-vote": low,
  "format-tiebreak": low,
  "elimination-message": { ...low, toolRounds: 0, cognition: false },
  "elimination-vote": low,
  "reckoning-vote": low,
  "tribunal-vote": low,
  "tribunal-jury-tiebreaker-vote": { ...low, cognition: false },
  accusation: speech,
  "jury-question": { ...speech, cognition: false },
  "jury-vote": { ...low, cognition: false },
} as const satisfies Record<ToolAction, ActionPolicy>;

const messagePolicies = {
  introduction: { ...low, toolRounds: 0 },
  "power-lobby": { ...low, toolRounds: 1 },
  diary: medium,
  plea: speech,
  "tribunal-defense": speech,
  "opening-statement": speech,
  "jury-answer": speech,
  "closing-argument": { ...speech, outputFloor: REASONING_OUTPUT_TOKEN_FLOORS.high },
  "format-two-names-plea": toolPolicies["format-two-names-plea"],
} as const satisfies Record<string, ActionPolicy>;

export type MessageAction = keyof typeof messagePolicies;
export function messagePolicy(action: MessageAction): ActionPolicy {
  return messagePolicies[action];
}

export function decisionPolicy(action: string): ActionPolicy {
  if (!AGENT_TOOL_SEMANTIC_ACTION_SET.has(action)) {
    throw new Error(`Agent tool action ${action} has no registered semantic decoder family.`);
  }

  return toolPolicies[action as ToolAction];
}
