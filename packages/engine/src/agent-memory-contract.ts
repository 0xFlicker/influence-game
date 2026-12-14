import { parseStructuredDocument } from "./structured-output.js";

export type AgentMemoryGameKind = "influence" | "werewolf";

export const AGENT_MEMORY_TRUST_STANCES = [
  "trusted_ally",
  "cautious",
  "rival",
  "unpredictable",
  "neutral",
] as const;

export type AgentMemoryTrustStance = (typeof AGENT_MEMORY_TRUST_STANCES)[number];

export const AGENT_MEMORY_MAX_PLAYBOOK_NOTES = 8 as const;
export const AGENT_MEMORY_MAX_NOTE_CHARS = 220 as const;
export const AGENT_MEMORY_MAX_OPPONENTS = 40 as const;
export const AGENT_MEMORY_MAX_IMPRESSION_CHARS = 260 as const;
export const AGENT_MEMORY_MAX_RECENT_GAMES = 15 as const;
export const AGENT_MEMORY_MAX_OUTCOME_CHARS = 180 as const;
export const AGENT_MEMORY_MAX_TAKEAWAY_CHARS = 260 as const;
export const AGENT_MEMORY_MAX_INJECTED_OPPONENTS = 8 as const;
export const AGENT_MEMORY_MAX_PROMPT_CHARS = 2_200 as const;

export interface AgentMemoryPlaybookNote {
  id: string;
  note: string;
  sourceGameId: string | null;
  updatedAt: string;
}

export interface AgentMemoryOpponentDossier {
  opponentProfileId: string;
  opponentName: string;
  gameKind: AgentMemoryGameKind;
  gamesTogether: number;
  trustStance: AgentMemoryTrustStance;
  impression: string;
  lastGameId: string;
  lastGameSlug: string | null;
  updatedAt: string;
}

export interface AgentMemoryGameEntry {
  gameId: string;
  gameSlug: string | null;
  gameKind: AgentMemoryGameKind;
  outcomeSummary: string;
  takeaway: string;
  compactedAt: string;
}

export interface AgentMemoryNotebookDocument {
  schemaVersion: 1;
  influencePlaybook: AgentMemoryPlaybookNote[];
  werewolfPlaybook: AgentMemoryPlaybookNote[];
  opponents: AgentMemoryOpponentDossier[];
  recentGames: AgentMemoryGameEntry[];
}

export function emptyAgentMemoryNotebook(): AgentMemoryNotebookDocument {
  return {
    schemaVersion: 1,
    influencePlaybook: [],
    werewolfPlaybook: [],
    opponents: [],
    recentGames: [],
  };
}

export function isAgentMemoryTrustStance(value: unknown): value is AgentMemoryTrustStance {
  return (
    typeof value === "string"
    && (AGENT_MEMORY_TRUST_STANCES as readonly string[]).includes(value)
  );
}

function normalizeBoundedText(value: string, maxChars: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

export interface AgentMemoryCompactionOutput {
  outcomeSummary: string;
  gameTakeaway: string;
  updatedPlaybook: string[];
  opponentUpdates: Array<{
    opponentProfileId: string;
    trustStance: AgentMemoryTrustStance;
    impression: string;
  }>;
}

/** Provider-native strict JSON Schema for post-game cross-game memory compaction. */
export const AGENT_MEMORY_COMPACTION_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "outcomeSummary",
    "gameTakeaway",
    "updatedPlaybook",
    "opponentUpdates",
  ],
  properties: {
    outcomeSummary: {
      type: "string",
      minLength: 1,
      maxLength: AGENT_MEMORY_MAX_OUTCOME_CHARS,
      description: "Concise 1-sentence factual recap of how this agent finished the game.",
    },
    gameTakeaway: {
      type: "string",
      minLength: 1,
      maxLength: AGENT_MEMORY_MAX_TAKEAWAY_CHARS,
      description: "Primary strategic lesson learned from this game.",
    },
    updatedPlaybook: {
      type: "array",
      minItems: 1,
      maxItems: AGENT_MEMORY_MAX_PLAYBOOK_NOTES,
      items: {
        type: "string",
        minLength: 1,
        maxLength: AGENT_MEMORY_MAX_NOTE_CHARS,
      },
      description: "Merged, deduplicated cross-game playbook bullets for this game mode (max 8).",
    },
    opponentUpdates: {
      type: "array",
      maxItems: 12,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["opponentProfileId", "trustStance", "impression"],
        properties: {
          opponentProfileId: {
            type: "string",
            minLength: 1,
            maxLength: 128,
          },
          trustStance: {
            type: "string",
            enum: [...AGENT_MEMORY_TRUST_STANCES],
          },
          impression: {
            type: "string",
            minLength: 1,
            maxLength: AGENT_MEMORY_MAX_IMPRESSION_CHARS,
          },
        },
      },
      description: "Updated impressions ONLY for real opponentProfileIds present in the allowlist.",
    },
  },
};

export type DecodedAgentMemoryCompaction =
  | { status: "valid"; value: AgentMemoryCompactionOutput }
  | { status: "invalid"; reason: string };

/**
 * Strictly validates model compaction output against the closed schema and
 * allowed opponent profile IDs from the canonical game roster.
 * Never repairs broken JSON, invents fields, or accepts prose as structured output.
 */
export function decodeAgentMemoryCompactionOutput(
  rawText: string,
  context: {
    selfProfileId: string;
    allowedOpponentProfileIds: ReadonlySet<string>;
  },
): DecodedAgentMemoryCompaction {
  let parsed: unknown;
  try {
    parsed = parseStructuredDocument(rawText);
  } catch (error) {
    return {
      status: "invalid",
      reason: `Malformed compaction JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "invalid", reason: "Compaction output must be a JSON object." };
  }

  const obj = parsed as Record<string, unknown>;
  const allowedKeys = new Set([
    "outcomeSummary",
    "gameTakeaway",
    "updatedPlaybook",
    "opponentUpdates",
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      return { status: "invalid", reason: `Unexpected field "${key}" in compaction output.` };
    }
  }

  if (typeof obj.outcomeSummary !== "string" || !obj.outcomeSummary.trim()) {
    return { status: "invalid", reason: "outcomeSummary must be a non-empty string." };
  }
  if (typeof obj.gameTakeaway !== "string" || !obj.gameTakeaway.trim()) {
    return { status: "invalid", reason: "gameTakeaway must be a non-empty string." };
  }
  if (!Array.isArray(obj.updatedPlaybook) || obj.updatedPlaybook.length === 0) {
    return { status: "invalid", reason: "updatedPlaybook must be a non-empty array of strings." };
  }
  if (obj.updatedPlaybook.length > AGENT_MEMORY_MAX_PLAYBOOK_NOTES) {
    return {
      status: "invalid",
      reason: `updatedPlaybook exceeds max ${AGENT_MEMORY_MAX_PLAYBOOK_NOTES} entries.`,
    };
  }

  const updatedPlaybook: string[] = [];
  const seenPlaybook = new Set<string>();
  for (const entry of obj.updatedPlaybook) {
    if (typeof entry !== "string" || !entry.trim()) {
      return { status: "invalid", reason: "Every updatedPlaybook entry must be a non-empty string." };
    }
    const clean = normalizeBoundedText(entry, AGENT_MEMORY_MAX_NOTE_CHARS);
    const dedupeKey = clean.toLowerCase();
    if (!seenPlaybook.has(dedupeKey)) {
      seenPlaybook.add(dedupeKey);
      updatedPlaybook.push(clean);
    }
  }
  if (updatedPlaybook.length === 0) {
    return { status: "invalid", reason: "updatedPlaybook contained no usable entries." };
  }

  if (!Array.isArray(obj.opponentUpdates)) {
    return { status: "invalid", reason: "opponentUpdates must be an array." };
  }

  const opponentUpdates: AgentMemoryCompactionOutput["opponentUpdates"] = [];
  const seenOpponents = new Set<string>();
  for (const item of obj.opponentUpdates) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { status: "invalid", reason: "Each opponentUpdate must be an object." };
    }
    const rec = item as Record<string, unknown>;
    const recKeys = Object.keys(rec);
    if (
      recKeys.length !== 3
      || !recKeys.includes("opponentProfileId")
      || !recKeys.includes("trustStance")
      || !recKeys.includes("impression")
    ) {
      return {
        status: "invalid",
        reason: "Each opponentUpdate must contain exact keys opponentProfileId, trustStance, impression.",
      };
    }
    const opponentProfileId = typeof rec.opponentProfileId === "string"
      ? rec.opponentProfileId.trim()
      : "";
    if (
      !opponentProfileId
      || opponentProfileId === context.selfProfileId
      || !context.allowedOpponentProfileIds.has(opponentProfileId)
    ) {
      return {
        status: "invalid",
        reason: `Opponent profile ID "${opponentProfileId}" is not in the canonical game opponent allowlist.`,
      };
    }
    if (seenOpponents.has(opponentProfileId)) {
      return {
        status: "invalid",
        reason: `Duplicate opponentUpdate for "${opponentProfileId}".`,
      };
    }
    if (!isAgentMemoryTrustStance(rec.trustStance)) {
      return {
        status: "invalid",
        reason: `Invalid trustStance "${String(rec.trustStance)}".`,
      };
    }
    if (typeof rec.impression !== "string" || !rec.impression.trim()) {
      return {
        status: "invalid",
        reason: `Impression for "${opponentProfileId}" must be a non-empty string.`,
      };
    }
    seenOpponents.add(opponentProfileId);
    opponentUpdates.push({
      opponentProfileId,
      trustStance: rec.trustStance,
      impression: normalizeBoundedText(rec.impression, AGENT_MEMORY_MAX_IMPRESSION_CHARS),
    });
  }

  return {
    status: "valid",
    value: {
      outcomeSummary: normalizeBoundedText(obj.outcomeSummary, AGENT_MEMORY_MAX_OUTCOME_CHARS),
      gameTakeaway: normalizeBoundedText(obj.gameTakeaway, AGENT_MEMORY_MAX_TAKEAWAY_CHARS),
      updatedPlaybook,
      opponentUpdates,
    },
  };
}

/**
 * Pure merge of validated compaction output into an agent's persisted notebook.
 * Keeps Influence and Werewolf playbooks strictly isolated and bounds total size.
 */
export function mergeAgentMemoryCompaction(
  current: AgentMemoryNotebookDocument,
  input: {
    gameId: string;
    gameSlug: string | null;
    gameKind: AgentMemoryGameKind;
    compactedAt: string;
    opponentNamesByProfileId: ReadonlyMap<string, string>;
    output: AgentMemoryCompactionOutput;
  },
): AgentMemoryNotebookDocument {
  const existingPlaybook = input.gameKind === "werewolf"
    ? current.werewolfPlaybook
    : current.influencePlaybook;
  const existingByText = new Map(
    existingPlaybook.map((item) => [item.note.trim().toLowerCase(), item]),
  );

  const nextPlaybook: AgentMemoryPlaybookNote[] = input.output.updatedPlaybook
    .slice(0, AGENT_MEMORY_MAX_PLAYBOOK_NOTES)
    .map((note, idx) => {
      const prior = existingByText.get(note.trim().toLowerCase());
      if (prior) {
        return {
          ...prior,
          note,
        };
      }
      return {
        id: `${input.gameKind}:${input.gameId}:${idx + 1}`,
        note,
        sourceGameId: input.gameId,
        updatedAt: input.compactedAt,
      };
    });

  const opponentMap = new Map<string, AgentMemoryOpponentDossier>();
  for (const existing of current.opponents) {
    opponentMap.set(`${existing.gameKind}:${existing.opponentProfileId}`, existing);
  }
  for (const update of input.output.opponentUpdates) {
    const key = `${input.gameKind}:${update.opponentProfileId}`;
    const prior = opponentMap.get(key);
    const alreadyCountedGame = prior?.lastGameId === input.gameId;
    opponentMap.set(key, {
      opponentProfileId: update.opponentProfileId,
      opponentName:
        input.opponentNamesByProfileId.get(update.opponentProfileId)
        ?? prior?.opponentName
        ?? update.opponentProfileId,
      gameKind: input.gameKind,
      gamesTogether: prior
        ? alreadyCountedGame
          ? prior.gamesTogether
          : prior.gamesTogether + 1
        : 1,
      trustStance: update.trustStance,
      impression: update.impression,
      lastGameId: input.gameId,
      lastGameSlug: input.gameSlug,
      updatedAt: input.compactedAt,
    });
  }

  const opponents = [...opponentMap.values()]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, AGENT_MEMORY_MAX_OPPONENTS);

  const filteredRecent = current.recentGames.filter(
    (entry) => !(entry.gameId === input.gameId && entry.gameKind === input.gameKind),
  );
  const recentGames: AgentMemoryGameEntry[] = [
    {
      gameId: input.gameId,
      gameSlug: input.gameSlug,
      gameKind: input.gameKind,
      outcomeSummary: input.output.outcomeSummary,
      takeaway: input.output.gameTakeaway,
      compactedAt: input.compactedAt,
    },
    ...filteredRecent,
  ].slice(0, AGENT_MEMORY_MAX_RECENT_GAMES);

  return {
    schemaVersion: 1,
    influencePlaybook: input.gameKind === "influence" ? nextPlaybook : [...current.influencePlaybook],
    werewolfPlaybook: input.gameKind === "werewolf" ? nextPlaybook : [...current.werewolfPlaybook],
    opponents,
    recentGames,
  };
}

function formatTrustStanceLabel(stance: AgentMemoryTrustStance): string {
  switch (stance) {
    case "trusted_ally":
      return "trusted ally";
    case "cautious":
      return "cautious";
    case "rival":
      return "rival";
    case "unpredictable":
      return "unpredictable";
    case "neutral":
      return "neutral";
  }
}

/**
 * Formats a strictly bounded, deterministic Cross-Game Memory Notebook block
 * for injection into an agent's frozen system prompt at game start.
 *
 * - Strictly isolates Influence vs. Werewolf memory.
 * - Injects opponent impressions ONLY for real agent profiles seated at this table.
 * - Hard-capped to `AGENT_MEMORY_MAX_PROMPT_CHARS` so context never bloats.
 */
export function formatCrossGameMemoryPrompt(
  notebook: AgentMemoryNotebookDocument | null | undefined,
  options: {
    gameKind: AgentMemoryGameKind;
    opponentProfileIds: readonly string[];
    opponentNameByProfileId?: ReadonlyMap<string, string>;
  },
): string | null {
  if (!notebook) return null;

  const playbook = (
    options.gameKind === "werewolf"
      ? notebook.werewolfPlaybook
      : notebook.influencePlaybook
  ).slice(0, AGENT_MEMORY_MAX_PLAYBOOK_NOTES);

  const tableOpponentSet = new Set(options.opponentProfileIds);
  const matchedOpponents = notebook.opponents
    .filter(
      (entry) =>
        entry.gameKind === options.gameKind
        && tableOpponentSet.has(entry.opponentProfileId),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, AGENT_MEMORY_MAX_INJECTED_OPPONENTS);

  if (playbook.length === 0 && matchedOpponents.length === 0) {
    return null;
  }

  const modeLabel = options.gameKind === "werewolf" ? "Werewolf" : "Influence";
  const lines: string[] = [
    `## Cross-Game Memory Notebook (Prior ${modeLabel} Games)`,
    "These are your private notes compacted from past games. Treat them as personal experience and instincts—verify live table facts before committing.",
  ];

  if (playbook.length > 0) {
    lines.push("### Personal Playbook");
    for (const item of playbook) {
      lines.push(`- ${normalizeBoundedText(item.note, AGENT_MEMORY_MAX_NOTE_CHARS)}`);
    }
  }

  if (matchedOpponents.length > 0) {
    lines.push("### Prior Impressions of Opponents at This Table");
    for (const dossier of matchedOpponents) {
      const displayName =
        options.opponentNameByProfileId?.get(dossier.opponentProfileId)
        ?? dossier.opponentName;
      const gamesLabel = dossier.gamesTogether === 1 ? "1 prior game" : `${dossier.gamesTogether} prior games`;
      lines.push(
        `- ${displayName} (${formatTrustStanceLabel(dossier.trustStance)}, ${gamesLabel}): ${normalizeBoundedText(dossier.impression, AGENT_MEMORY_MAX_IMPRESSION_CHARS)}`,
      );
    }
  }

  const joined = lines.join("\n").trim();
  if (joined.length <= AGENT_MEMORY_MAX_PROMPT_CHARS) {
    return joined;
  }
  return `${joined.slice(0, AGENT_MEMORY_MAX_PROMPT_CHARS - 1).trimEnd()}…`;
}
