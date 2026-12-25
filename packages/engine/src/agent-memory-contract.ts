import { parseStructuredDocument } from "./structured-output.js";

export type AgentMemoryGameKind = "influence" | "werewolf";

export type AgentMemoryNoteStatus = "approved" | "pending";

export const AGENT_MEMORY_PUBLIC_QUOTE_STANCES = ["helped", "hindered"] as const;
export type AgentMemoryPublicQuoteStance = (typeof AGENT_MEMORY_PUBLIC_QUOTE_STANCES)[number];

export const AGENT_MEMORY_TRUST_STANCES = [
  "trusted_ally",
  "cautious",
  "rival",
  "unpredictable",
  "neutral",
] as const;

export type AgentMemoryTrustStance = (typeof AGENT_MEMORY_TRUST_STANCES)[number];

export const AGENT_MEMORY_MAX_PLAYBOOK_NOTES = 8 as const;
export const AGENT_MEMORY_MAX_PENDING_NOTES = 8 as const;
export const AGENT_MEMORY_MAX_NOTE_CHARS = 220 as const;
export const AGENT_MEMORY_MAX_OPPONENTS = 40 as const;
export const AGENT_MEMORY_MAX_PUBLIC_QUOTES = 40 as const;
export const AGENT_MEMORY_MAX_IMPRESSION_CHARS = 260 as const;
export const AGENT_MEMORY_MAX_PUBLIC_QUOTE_CHARS = 180 as const;
export const AGENT_MEMORY_MAX_IMPACT_REASON_CHARS = 160 as const;
export const AGENT_MEMORY_PUBLIC_QUOTE_MIN_IMPACT = 7 as const;
export const AGENT_MEMORY_MAX_QUOTES_PER_GAME = 2 as const;
export const AGENT_MEMORY_MAX_LESSONS_PER_GAME = 2 as const;
export const AGENT_MEMORY_MAX_RECENT_GAMES = 15 as const;
export const AGENT_MEMORY_MAX_OUTCOME_CHARS = 180 as const;
export const AGENT_MEMORY_MAX_TAKEAWAY_CHARS = 260 as const;
export const AGENT_MEMORY_MAX_INJECTED_OPPONENTS = 8 as const;
export const AGENT_MEMORY_MAX_PROMPT_CHARS = 2_200 as const;

export interface AgentMemoryPlaybookNote {
  id: string;
  note: string;
  /** Explicit status; approved notes live in *Playbook, pending suggestions live in pending*Playbook. */
  status?: AgentMemoryNoteStatus;
  sourceGameId: string | null;
  sourceGameSlug?: string | null;
  createdAt?: string;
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

export interface AgentMemoryPublicQuote {
  /** Opaque UUID safe for public profile snapshots (never embeds opponentProfileId). */
  id: string;
  opponentKey: string;
  opponentProfileId: string | null;
  opponentName: string;
  opponentAvatarUrl: string | null;
  gameId: string;
  gameSlug: string | null;
  gameTitle: string | null;
  gameKind: AgentMemoryGameKind;
  isPublicGame: boolean;
  impactScore: number;
  stance: AgentMemoryPublicQuoteStance;
  quote: string;
  createdAt: string;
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
  schemaVersion: 1 | 2;
  /** Strictly APPROVED Influence strategy notes (max 8) — safe for mixed-version readers. */
  influencePlaybook: AgentMemoryPlaybookNote[];
  /** Strictly APPROVED Werewolf strategy notes (max 8) — safe for mixed-version readers. */
  werewolfPlaybook: AgentMemoryPlaybookNote[];
  /** Unreviewed Influence strategy suggestions queued while auto-apply is OFF (max 8). */
  pendingInfluencePlaybook?: AgentMemoryPlaybookNote[];
  /** Unreviewed Werewolf strategy suggestions queued while auto-apply is OFF (max 8). */
  pendingWerewolfPlaybook?: AgentMemoryPlaybookNote[];
  /** Legacy opponent dossiers (paused from gameplay injection; preserved for backward compatibility). */
  opponents: AgentMemoryOpponentDossier[];
  /** Social-only public quotes about standout opponents (shown on /agents/[id], never injected into gameplay). */
  publicQuotes?: AgentMemoryPublicQuote[];
  recentGames: AgentMemoryGameEntry[];
}

export function normalizePlaybookNoteStatus(
  note: Pick<AgentMemoryPlaybookNote, "status">,
): AgentMemoryNoteStatus {
  return note.status === "pending" ? "pending" : "approved";
}

export function emptyAgentMemoryNotebook(): AgentMemoryNotebookDocument {
  return {
    schemaVersion: 2,
    influencePlaybook: [],
    werewolfPlaybook: [],
    pendingInfluencePlaybook: [],
    pendingWerewolfPlaybook: [],
    opponents: [],
    publicQuotes: [],
    recentGames: [],
  };
}

function splitApprovedAndPending(
  approvedInput: readonly AgentMemoryPlaybookNote[] | undefined,
  pendingInput: readonly AgentMemoryPlaybookNote[] | undefined,
): {
  approved: AgentMemoryPlaybookNote[];
  pending: AgentMemoryPlaybookNote[];
} {
  const approved: AgentMemoryPlaybookNote[] = [];
  const pending: AgentMemoryPlaybookNote[] = [];
  const seenIds = new Set<string>();

  for (const raw of approvedInput ?? []) {
    if (seenIds.has(raw.id)) continue;
    seenIds.add(raw.id);
    const status = normalizePlaybookNoteStatus(raw);
    const normalized: AgentMemoryPlaybookNote = {
      ...raw,
      status,
      sourceGameSlug: raw.sourceGameSlug ?? null,
      createdAt: raw.createdAt ?? raw.updatedAt,
    };
    if (status === "pending") {
      pending.push(normalized);
    } else {
      approved.push(normalized);
    }
  }
  for (const raw of pendingInput ?? []) {
    if (seenIds.has(raw.id)) continue;
    seenIds.add(raw.id);
    pending.push({
      ...raw,
      status: "pending",
      sourceGameSlug: raw.sourceGameSlug ?? null,
      createdAt: raw.createdAt ?? raw.updatedAt,
    });
  }

  return {
    approved: approved.slice(0, AGENT_MEMORY_MAX_PLAYBOOK_NOTES),
    pending: pending.slice(0, AGENT_MEMORY_MAX_PENDING_NOTES),
  };
}

export function normalizeAgentMemoryNotebook(
  doc: AgentMemoryNotebookDocument | null | undefined,
): AgentMemoryNotebookDocument {
  if (!doc) return emptyAgentMemoryNotebook();
  const inf = splitApprovedAndPending(doc.influencePlaybook, doc.pendingInfluencePlaybook);
  const ww = splitApprovedAndPending(doc.werewolfPlaybook, doc.pendingWerewolfPlaybook);
  return {
    schemaVersion: 2,
    influencePlaybook: inf.approved,
    werewolfPlaybook: ww.approved,
    pendingInfluencePlaybook: inf.pending,
    pendingWerewolfPlaybook: ww.pending,
    opponents: Array.isArray(doc.opponents) ? [...doc.opponents] : [],
    publicQuotes: Array.isArray(doc.publicQuotes) ? [...doc.publicQuotes] : [],
    recentGames: Array.isArray(doc.recentGames) ? [...doc.recentGames] : [],
  };
}

export function isAgentMemoryTrustStance(value: unknown): value is AgentMemoryTrustStance {
  return (
    typeof value === "string"
    && (AGENT_MEMORY_TRUST_STANCES as readonly string[]).includes(value)
  );
}

export function isAgentMemoryPublicQuoteStance(
  value: unknown,
): value is AgentMemoryPublicQuoteStance {
  return (
    typeof value === "string"
    && (AGENT_MEMORY_PUBLIC_QUOTE_STANCES as readonly string[]).includes(value)
  );
}

function normalizeBoundedText(value: string, maxChars: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

export interface AgentMemoryOpponentImpactScore {
  opponentKey: string;
  impactScore: number;
  stance: AgentMemoryPublicQuoteStance;
  reason: string;
}

export interface AgentMemoryPass1Output {
  outcomeSummary: string;
  gameTakeaway: string;
  suggestedLessons: string[];
}

export interface AgentMemoryPublicImpactOutput {
  opponentImpactScores: AgentMemoryOpponentImpactScore[];
}

export interface AgentMemoryPass2QuotesOutput {
  quotes: Array<{
    opponentKey: string;
    quote: string;
  }>;
}

/**
 * Provider-native strict JSON Schema for Pass 1: strictly private strategy lesson suggestions.
 * Completely isolated from public cast quote scoring so private evidence can never influence public outputs (F-001).
 */
export const AGENT_MEMORY_PASS1_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "outcomeSummary",
    "gameTakeaway",
    "suggestedLessons",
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
    suggestedLessons: {
      type: "array",
      minItems: 0,
      maxItems: AGENT_MEMORY_MAX_LESSONS_PER_GAME,
      items: {
        type: "string",
        minLength: 1,
        maxLength: AGENT_MEMORY_MAX_NOTE_CHARS,
      },
      description:
        "1 to 2 crisp, actionable, non-duplicate strategy suggestions distilled from this match (0 only if the match produced zero new signal).",
    },
  },
};

/**
 * Provider-native strict JSON Schema for Public Impact Scoring:
 * Runs ONLY on public-only game highlights to score opponents 0-10 and determine public stance (F-001).
 */
export const AGENT_MEMORY_PUBLIC_IMPACT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["opponentImpactScores"],
  properties: {
    opponentImpactScores: {
      type: "array",
      maxItems: 16,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["opponentKey", "impactScore", "stance", "reason"],
        properties: {
          opponentKey: {
            type: "string",
            minLength: 1,
            maxLength: 128,
          },
          impactScore: {
            type: "integer",
            minimum: 0,
            maximum: 10,
            description:
              "0 = they had no public impact on my game, 10 = their public moves decisively shaped whether I won or lost.",
          },
          stance: {
            type: "string",
            enum: [...AGENT_MEMORY_PUBLIC_QUOTE_STANCES],
            description: "Whether this opponent's public play mainly helped or hindered my path to winning.",
          },
          reason: {
            type: "string",
            minLength: 1,
            maxLength: AGENT_MEMORY_MAX_IMPACT_REASON_CHARS,
            description: "Short factual reason anchored strictly in public game events.",
          },
        },
      },
      description:
        "Public impact score (0-10) for EVERY opponent present in the canonical opponent allowlist.",
    },
  },
};

/** Provider-native strict JSON Schema for Pass 2: short in-character public profile quotes for standout opponents. */
export const AGENT_MEMORY_PASS2_QUOTE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["quotes"],
  properties: {
    quotes: {
      type: "array",
      minItems: 1,
      maxItems: AGENT_MEMORY_MAX_QUOTES_PER_GAME,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["opponentKey", "quote"],
        properties: {
          opponentKey: {
            type: "string",
            minLength: 1,
            maxLength: 128,
          },
          quote: {
            type: "string",
            minLength: 1,
            maxLength: AGENT_MEMORY_MAX_PUBLIC_QUOTE_CHARS,
            description:
              "Short, punchy, PG-13 gameplay quote about how this opponent played in public (no quotation marks around the whole string, no slurs or personal attacks).",
          },
        },
      },
    },
  },
};

export type DecodedAgentMemoryPass1 =
  | { status: "valid"; value: AgentMemoryPass1Output }
  | { status: "invalid"; reason: string };

/**
 * Strictly validates private Pass 1 strategy compaction output against the closed schema.
 */
export function decodeAgentMemoryPass1Output(
  rawText: string,
): DecodedAgentMemoryPass1 {
  let parsed: unknown;
  try {
    parsed = parseStructuredDocument(rawText);
  } catch (error) {
    return {
      status: "invalid",
      reason: `Malformed Pass 1 JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "invalid", reason: "Pass 1 output must be a JSON object." };
  }

  const obj = parsed as Record<string, unknown>;
  const allowedKeys = new Set([
    "outcomeSummary",
    "gameTakeaway",
    "suggestedLessons",
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      return { status: "invalid", reason: `Unexpected field "${key}" in Pass 1 output.` };
    }
  }

  if (typeof obj.outcomeSummary !== "string" || !obj.outcomeSummary.trim()) {
    return { status: "invalid", reason: "outcomeSummary must be a non-empty string." };
  }
  if (typeof obj.gameTakeaway !== "string" || !obj.gameTakeaway.trim()) {
    return { status: "invalid", reason: "gameTakeaway must be a non-empty string." };
  }
  if (!Array.isArray(obj.suggestedLessons)) {
    return { status: "invalid", reason: "suggestedLessons must be an array of strings." };
  }
  if (obj.suggestedLessons.length > AGENT_MEMORY_MAX_LESSONS_PER_GAME) {
    return {
      status: "invalid",
      reason: `suggestedLessons exceeds max ${AGENT_MEMORY_MAX_LESSONS_PER_GAME} entries.`,
    };
  }

  const suggestedLessons: string[] = [];
  const seenLessons = new Set<string>();
  for (const entry of obj.suggestedLessons) {
    if (typeof entry !== "string" || !entry.trim()) {
      return { status: "invalid", reason: "Every suggestedLessons entry must be a non-empty string." };
    }
    const clean = normalizeBoundedText(entry, AGENT_MEMORY_MAX_NOTE_CHARS);
    const key = clean.toLowerCase();
    if (!seenLessons.has(key)) {
      seenLessons.add(key);
      suggestedLessons.push(clean);
    }
  }

  return {
    status: "valid",
    value: {
      outcomeSummary: normalizeBoundedText(obj.outcomeSummary, AGENT_MEMORY_MAX_OUTCOME_CHARS),
      gameTakeaway: normalizeBoundedText(obj.gameTakeaway, AGENT_MEMORY_MAX_TAKEAWAY_CHARS),
      suggestedLessons,
    },
  };
}

export type DecodedAgentMemoryPublicImpact =
  | { status: "valid"; value: AgentMemoryPublicImpactOutput }
  | { status: "invalid"; reason: string };

/**
 * Strictly validates public-only opponent impact scoring output against the closed schema
 * and requires exact, complete coverage of every opponent key in the canonical roster.
 */
export function decodeAgentMemoryPublicImpactOutput(
  rawText: string,
  context: {
    selfOpponentKey: string;
    allowedOpponentKeys: ReadonlySet<string>;
  },
): DecodedAgentMemoryPublicImpact {
  let parsed: unknown;
  try {
    parsed = parseStructuredDocument(rawText);
  } catch (error) {
    return {
      status: "invalid",
      reason: `Malformed Public Impact JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "invalid", reason: "Public impact output must be a JSON object." };
  }

  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 1 || keys[0] !== "opponentImpactScores") {
    return {
      status: "invalid",
      reason: "Public impact output must contain only the opponentImpactScores field.",
    };
  }

  if (!Array.isArray(obj.opponentImpactScores)) {
    return { status: "invalid", reason: "opponentImpactScores must be an array." };
  }

  const opponentImpactScores: AgentMemoryOpponentImpactScore[] = [];
  const seenOpponents = new Set<string>();
  for (const item of obj.opponentImpactScores) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { status: "invalid", reason: "Each opponentImpactScores entry must be an object." };
    }
    const rec = item as Record<string, unknown>;
    const recKeys = Object.keys(rec);
    if (
      recKeys.length !== 4
      || !recKeys.includes("opponentKey")
      || !recKeys.includes("impactScore")
      || !recKeys.includes("stance")
      || !recKeys.includes("reason")
    ) {
      return {
        status: "invalid",
        reason:
          "Each opponentImpactScores entry must contain exact keys opponentKey, impactScore, stance, reason.",
      };
    }
    const opponentKey = typeof rec.opponentKey === "string" ? rec.opponentKey.trim() : "";
    if (
      !opponentKey
      || opponentKey === context.selfOpponentKey
      || !context.allowedOpponentKeys.has(opponentKey)
    ) {
      return {
        status: "invalid",
        reason: `Opponent key "${opponentKey}" is not in the canonical game opponent allowlist.`,
      };
    }
    if (seenOpponents.has(opponentKey)) {
      return {
        status: "invalid",
        reason: `Duplicate opponentImpactScores entry for "${opponentKey}".`,
      };
    }
    if (
      typeof rec.impactScore !== "number"
      || !Number.isInteger(rec.impactScore)
      || rec.impactScore < 0
      || rec.impactScore > 10
    ) {
      return {
        status: "invalid",
        reason: `impactScore for "${opponentKey}" must be an integer between 0 and 10.`,
      };
    }
    if (!isAgentMemoryPublicQuoteStance(rec.stance)) {
      return {
        status: "invalid",
        reason: `Invalid stance "${String(rec.stance)}" for "${opponentKey}".`,
      };
    }
    if (typeof rec.reason !== "string" || !rec.reason.trim()) {
      return {
        status: "invalid",
        reason: `reason for "${opponentKey}" must be a non-empty string.`,
      };
    }
    seenOpponents.add(opponentKey);
    opponentImpactScores.push({
      opponentKey,
      impactScore: rec.impactScore,
      stance: rec.stance,
      reason: normalizeBoundedText(rec.reason, AGENT_MEMORY_MAX_IMPACT_REASON_CHARS),
    });
  }

  for (const requiredKey of context.allowedOpponentKeys) {
    if (!seenOpponents.has(requiredKey)) {
      return {
        status: "invalid",
        reason: `Missing opponentImpactScores entry for "${requiredKey}".`,
      };
    }
  }

  return {
    status: "valid",
    value: { opponentImpactScores },
  };
}

export type DecodedAgentMemoryPass2Quotes =
  | { status: "valid"; value: AgentMemoryPass2QuotesOutput }
  | { status: "invalid"; reason: string };

/**
 * Strictly validates Pass 2 public quote output against the closed schema and
 * requires exact, complete coverage of all requested standout opponent keys.
 */
export function decodeAgentMemoryPass2QuotesOutput(
  rawText: string,
  context: {
    allowedOpponentKeys: ReadonlySet<string>;
  },
): DecodedAgentMemoryPass2Quotes {
  let parsed: unknown;
  try {
    parsed = parseStructuredDocument(rawText);
  } catch (error) {
    return {
      status: "invalid",
      reason: `Malformed Pass 2 JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "invalid", reason: "Pass 2 output must be a JSON object." };
  }

  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 1 || keys[0] !== "quotes") {
    return { status: "invalid", reason: "Pass 2 output must contain only the quotes field." };
  }
  if (
    !Array.isArray(obj.quotes)
    || obj.quotes.length === 0
    || obj.quotes.length > AGENT_MEMORY_MAX_QUOTES_PER_GAME
  ) {
    return {
      status: "invalid",
      reason: `quotes must contain 1 to ${AGENT_MEMORY_MAX_QUOTES_PER_GAME} entries.`,
    };
  }

  const quotes: AgentMemoryPass2QuotesOutput["quotes"] = [];
  const seen = new Set<string>();
  for (const item of obj.quotes) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { status: "invalid", reason: "Each quote entry must be an object." };
    }
    const rec = item as Record<string, unknown>;
    const recKeys = Object.keys(rec);
    if (
      recKeys.length !== 2
      || !recKeys.includes("opponentKey")
      || !recKeys.includes("quote")
    ) {
      return {
        status: "invalid",
        reason: "Each quote entry must contain exact keys opponentKey and quote.",
      };
    }
    const opponentKey = typeof rec.opponentKey === "string" ? rec.opponentKey.trim() : "";
    if (!opponentKey || !context.allowedOpponentKeys.has(opponentKey)) {
      return {
        status: "invalid",
        reason: `Quote opponentKey "${opponentKey}" is not in the standout allowlist.`,
      };
    }
    if (seen.has(opponentKey)) {
      return { status: "invalid", reason: `Duplicate quote for "${opponentKey}".` };
    }
    if (typeof rec.quote !== "string" || !rec.quote.trim()) {
      return { status: "invalid", reason: `Quote for "${opponentKey}" must be a non-empty string.` };
    }
    const unwrapped = rec.quote.trim().replace(/^["“”]+|["“”]+$/g, "").trim();
    if (!unwrapped) {
      return { status: "invalid", reason: `Quote for "${opponentKey}" was empty after trimming.` };
    }
    seen.add(opponentKey);
    quotes.push({
      opponentKey,
      quote: normalizeBoundedText(unwrapped, AGENT_MEMORY_MAX_PUBLIC_QUOTE_CHARS),
    });
  }

  for (const requiredKey of context.allowedOpponentKeys) {
    if (!seen.has(requiredKey)) {
      return {
        status: "invalid",
        reason: `Missing quote for requested standout opponent "${requiredKey}".`,
      };
    }
  }

  return { status: "valid", value: { quotes } };
}

/**
 * Selects up to `maxQuotes` standout opponents whose impact score meets the
 * hidden threshold (>= 7). Prefers highest impact, and when choosing a second
 * opponent at the same score prefers contrasting stance (helped vs hindered).
 */
export function selectStandoutOpponentsForQuotes(
  scores: readonly AgentMemoryOpponentImpactScore[],
  maxQuotes: number = AGENT_MEMORY_MAX_QUOTES_PER_GAME,
): AgentMemoryOpponentImpactScore[] {
  const qualifying = scores
    .filter((entry) => entry.impactScore >= AGENT_MEMORY_PUBLIC_QUOTE_MIN_IMPACT)
    .sort((a, b) => b.impactScore - a.impactScore);

  if (qualifying.length <= 1 || maxQuotes <= 1) {
    return qualifying.slice(0, Math.max(0, maxQuotes));
  }

  const picked: AgentMemoryOpponentImpactScore[] = [qualifying[0]!];
  const remaining = qualifying.slice(1);
  const topRemainingScore = remaining[0]!.impactScore;
  const contrastAtTop = remaining.find(
    (candidate) =>
      candidate.impactScore === topRemainingScore
      && candidate.stance !== picked[0]!.stance,
  );
  picked.push(contrastAtTop ?? remaining[0]!);
  return picked.slice(0, maxQuotes);
}

/**
 * Pure merge of validated Pass 1 output into an agent's persisted notebook.
 * - Keeps approved notes in `*Playbook` and pending suggestions in `pending*Playbook`
 *   so mixed-version legacy readers never inject pending notes into gameplay.
 * - Isolates Influence vs. Werewolf playbooks strictly.
 * - Caps approved notes at 8 and pending suggestions at 8 (newest kept).
 */
export function mergeAgentMemoryPass1(
  current: AgentMemoryNotebookDocument,
  input: {
    gameId: string;
    gameSlug: string | null;
    gameKind: AgentMemoryGameKind;
    compactedAt: string;
    autoApply: boolean;
    output: AgentMemoryPass1Output;
  },
): AgentMemoryNotebookDocument {
  const normalized = normalizeAgentMemoryNotebook(current);
  const existingApproved = input.gameKind === "werewolf"
    ? normalized.werewolfPlaybook
    : normalized.influencePlaybook;
  const existingPending = input.gameKind === "werewolf"
    ? (normalized.pendingWerewolfPlaybook ?? [])
    : (normalized.pendingInfluencePlaybook ?? []);

  // Replace any prior lessons generated from this exact same gameId on retry
  const retainedApproved = existingApproved.filter((item) => item.sourceGameId !== input.gameId);
  const retainedPending = existingPending.filter((item) => item.sourceGameId !== input.gameId);
  const existingTextSet = new Set(
    [...retainedApproved, ...retainedPending].map((item) => item.note.trim().toLowerCase()),
  );
  const status: AgentMemoryNoteStatus = input.autoApply ? "approved" : "pending";

  const added: AgentMemoryPlaybookNote[] = [];
  for (const [idx, rawLesson] of input.output.suggestedLessons.entries()) {
    const clean = normalizeBoundedText(rawLesson, AGENT_MEMORY_MAX_NOTE_CHARS);
    const dedupeKey = clean.toLowerCase();
    if (!clean || existingTextSet.has(dedupeKey)) continue;
    existingTextSet.add(dedupeKey);
    added.push({
      id: `${input.gameKind}:${input.gameId}:${idx + 1}`,
      note: clean,
      status,
      sourceGameId: input.gameId,
      sourceGameSlug: input.gameSlug,
      createdAt: input.compactedAt,
      updatedAt: input.compactedAt,
    });
  }

  const nextApproved = input.autoApply
    ? [...added, ...retainedApproved].slice(0, AGENT_MEMORY_MAX_PLAYBOOK_NOTES)
    : retainedApproved.slice(0, AGENT_MEMORY_MAX_PLAYBOOK_NOTES);
  const nextPending = input.autoApply
    ? retainedPending.slice(0, AGENT_MEMORY_MAX_PENDING_NOTES)
    : [...added, ...retainedPending].slice(0, AGENT_MEMORY_MAX_PENDING_NOTES);

  const filteredRecent = normalized.recentGames.filter(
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
    ...normalized,
    schemaVersion: 2,
    influencePlaybook: input.gameKind === "influence" ? nextApproved : normalized.influencePlaybook,
    werewolfPlaybook: input.gameKind === "werewolf" ? nextApproved : normalized.werewolfPlaybook,
    pendingInfluencePlaybook:
      input.gameKind === "influence" ? nextPending : (normalized.pendingInfluencePlaybook ?? []),
    pendingWerewolfPlaybook:
      input.gameKind === "werewolf" ? nextPending : (normalized.pendingWerewolfPlaybook ?? []),
    recentGames,
  };
}

/**
 * Prepends new social-only public opponent quotes, deduplicating by (opponentKey, gameId)
 * and capping the ledger at 40 newest entries.
 */
export function mergeAgentMemoryPublicQuotes(
  current: AgentMemoryNotebookDocument,
  newQuotes: readonly AgentMemoryPublicQuote[],
): AgentMemoryNotebookDocument {
  const normalized = normalizeAgentMemoryNotebook(current);
  if (newQuotes.length === 0) return normalized;

  const replaceKeys = new Set(newQuotes.map((q) => `${q.gameId}:${q.opponentKey}`));
  const retained = (normalized.publicQuotes ?? []).filter(
    (existing) => !replaceKeys.has(`${existing.gameId}:${existing.opponentKey}`),
  );
  const merged = [...newQuotes, ...retained]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, AGENT_MEMORY_MAX_PUBLIC_QUOTES);

  return {
    ...normalized,
    schemaVersion: 2,
    publicQuotes: merged,
  };
}

/**
 * Formats a strictly bounded, deterministic Cross-Game Memory Notebook block
 * for injection into an agent's frozen system prompt at game start.
 *
 * - Strictly isolates Influence vs. Werewolf memory.
 * - Injects ONLY approved strategy notes (never pending suggestions).
 * - Does NOT inject opponent dossiers or public quotes (social-only).
 * - Hard-capped to `AGENT_MEMORY_MAX_PROMPT_CHARS` so context never bloats.
 */
export function formatCrossGameMemoryPrompt(
  notebook: AgentMemoryNotebookDocument | null | undefined,
  options: {
    gameKind: AgentMemoryGameKind;
    opponentProfileIds?: readonly string[];
    opponentNameByProfileId?: ReadonlyMap<string, string>;
  },
): string | null {
  if (!notebook) return null;

  const normalized = normalizeAgentMemoryNotebook(notebook);
  const approvedPlaybook = (
    options.gameKind === "werewolf"
      ? normalized.werewolfPlaybook
      : normalized.influencePlaybook
  ).slice(0, AGENT_MEMORY_MAX_PLAYBOOK_NOTES);

  if (approvedPlaybook.length === 0) {
    return null;
  }

  const modeLabel = options.gameKind === "werewolf" ? "Werewolf" : "Influence";
  const lines: string[] = [
    `## Cross-Game Memory Notebook (Prior ${modeLabel} Games)`,
    "These are your approved strategic lessons from past games. Treat them as personal instincts—verify live table facts before committing.",
    "### Personal Playbook",
  ];

  for (const item of approvedPlaybook) {
    lines.push(`- ${normalizeBoundedText(item.note, AGENT_MEMORY_MAX_NOTE_CHARS)}`);
  }

  const joined = lines.join("\n").trim();
  if (joined.length <= AGENT_MEMORY_MAX_PROMPT_CHARS) {
    return joined;
  }
  return `${joined.slice(0, AGENT_MEMORY_MAX_PROMPT_CHARS - 1).trimEnd()}…`;
}
