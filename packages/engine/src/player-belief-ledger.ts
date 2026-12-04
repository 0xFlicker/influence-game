/**
 * Structured Private Player Belief Ledger & Tactical Turn Continuity (V2).
 *
 * Replaces V1's free-form `CompactStrategyState` (`maximumDeltas: 8` + forced
 * post-eviction `action_repair` rewrites) and heuristic `AgentMemory` sets with:
 *   1. `PlayerBeliefLedger`: structured per-contestant stance, trust (-2..+2),
 *      concrete commitment read, concrete threat/jury read, and bounded win-path `posture`.
 *   2. `SceneTacticalNote`: concise cross-turn carry-forward notes within the active round.
 *
 * Canonical board facts always override fallible player beliefs on live eligibility/status.
 */

import type { Phase, UUID } from "./types";

export const PLAYER_BELIEF_LEDGER_VERSION = 1 as const;

export const COGNITION_LIMITS = Object.freeze({
  postureChars: 280,
  tacticalNoteChars: 240,
  fieldChars: 160,
  maxTacticalNotesPerRound: 6,
  maxBeliefUpdatesPerTurn: 6,
});

export const PLAYER_BELIEF_STANCES = [
  "trusted_ally",
  "working_ally",
  "neutral",
  "suspect",
  "primary_target",
] as const;

export type PlayerBeliefStance = (typeof PLAYER_BELIEF_STANCES)[number];

export const PLAYER_BELIEF_TRUST_VALUES = [-2, -1, 0, 1, 2] as const;
export type PlayerBeliefTrust = (typeof PLAYER_BELIEF_TRUST_VALUES)[number];

export interface PlayerBeliefEntry {
  readonly targetPlayerId: UUID;
  readonly targetPlayerName: string;
  readonly stance: PlayerBeliefStance;
  readonly trust: PlayerBeliefTrust;
  readonly commitment: string | null;
  readonly threatRead: string | null;
  readonly updatedRound: number;
}

export interface PlayerBeliefLedger {
  readonly version: typeof PLAYER_BELIEF_LEDGER_VERSION;
  /** Concise multi-round win-path / endgame thesis (<= 280 chars), or null when unset. */
  readonly posture: string | null;
  /** Deterministic targetPlayerId-sorted entries. */
  readonly entries: PlayerBeliefEntry[];
  /** Monotonic engine-owned revision incremented on accepted updates. */
  readonly revision: number;
}

export interface SceneTacticalNote {
  readonly round: number;
  readonly phase: Phase;
  readonly action: string;
  readonly note: string;
}

export interface BeliefUpdateItemCandidate {
  readonly player: string;
  readonly stance: PlayerBeliefStance;
  readonly trust: PlayerBeliefTrust;
  readonly commitment: string | null;
  readonly threatRead: string | null;
}

export interface CognitionTurnCandidate {
  readonly posture?: unknown;
  readonly tacticalNote?: unknown;
  readonly beliefUpdates?: unknown;
}

export interface CognitionTurnApplicationResult {
  readonly status: "updated" | "no_change";
  readonly previousRevision: number;
  readonly resultingRevision: number;
  readonly updatedPosture: string | null;
  readonly addedTacticalNote: SceneTacticalNote | null;
  readonly appliedBeliefUpdates: PlayerBeliefEntry[];
  readonly ledger: PlayerBeliefLedger;
  readonly sceneTacticalNotes: SceneTacticalNote[];
}

export const COGNITION_GUIDANCE =
  "Update private continuity selectively without repeating unchanged state: set `posture` only when your overall win-path or endgame thesis materially changes (otherwise null); set `tacticalNote` only when handing a concrete short-term instruction or observation to your next turn this round (otherwise null); populate `beliefUpdates` only for contestants whose stance, trust (-2..+2), commitment, or threat/jury read changed on this turn (otherwise `[]`).";

/**
 * Provider-portable strict JSON schema properties (100% compatible with OpenAI strict mode,
 * Anthropic native output_config.format, Google Interactions response_format, xAI, Meta-Muse, and Katana).
 * Note: `beliefUpdates` uses non-nullable `type: "array"` (`[]` when unchanged) because Anthropic
 * rejects nullable array unions (`type: ["array", "null"]`).
 */
export const COGNITION_TURN_TOOL_PROPERTIES = {
  posture: {
    type: ["string", "null"],
    description:
      "Concise private win-path / endgame thesis (<= 280 chars) if it materially changed on this turn; otherwise JSON null.",
  },
  tacticalNote: {
    type: ["string", "null"],
    description:
      "Concise private tactical handoff note for your next turn in this round (<= 240 chars), e.g. what to verify, pitch, conceal, or watch; otherwise JSON null.",
  },
  beliefUpdates: {
    type: "array",
    description:
      "Contestants whose trust/stance/commitment/threat read changed on this turn (use [] when no read changed).",
    items: {
      type: "object",
      properties: {
        player: {
          type: "string",
          description: "Exact contestant name (never yourself).",
        },
        stance: {
          type: "string",
          enum: [...PLAYER_BELIEF_STANCES],
          description: "Your current strategic classification of this contestant.",
        },
        trust: {
          type: "integer",
          enum: [...PLAYER_BELIEF_TRUST_VALUES],
          description: "Trust score from -2 (confirmed betrayer/enemy) to +2 (locked core ally).",
        },
        commitment: {
          type: ["string", "null"],
          description: "Concrete deal, promise, or expected vote involving them (<= 160 chars), or null.",
        },
        threatRead: {
          type: ["string", "null"],
          description: "Concrete strategic danger, social leverage, or jury inclination (<= 160 chars), or null.",
        },
      },
      required: ["player", "stance", "trust", "commitment", "threatRead"],
      additionalProperties: false,
    },
  },
} as const;

export const COGNITION_TURN_REQUIRED = [
  "posture",
  "tacticalNote",
  "beliefUpdates",
] as const;

export function createOpeningBeliefLedger(): PlayerBeliefLedger {
  return {
    version: PLAYER_BELIEF_LEDGER_VERSION,
    posture: null,
    entries: [],
    revision: 0,
  };
}

export function cloneBeliefLedger(ledger: PlayerBeliefLedger): PlayerBeliefLedger {
  return {
    version: PLAYER_BELIEF_LEDGER_VERSION,
    posture: ledger.posture,
    entries: ledger.entries
      .map((entry) => ({
        targetPlayerId: entry.targetPlayerId,
        targetPlayerName: entry.targetPlayerName,
        stance: entry.stance,
        trust: entry.trust,
        commitment: entry.commitment,
        threatRead: entry.threatRead,
        updatedRound: entry.updatedRound,
      }))
      .sort((a, b) => a.targetPlayerId.localeCompare(b.targetPlayerId)),
    revision: ledger.revision,
  };
}

export function cloneSceneTacticalNotes(
  notes: readonly SceneTacticalNote[],
): SceneTacticalNote[] {
  return notes.map((item) => ({
    round: item.round,
    phase: item.phase,
    action: item.action,
    note: item.note,
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((k, i) => k === expected[i]);
}

function isStance(value: unknown): value is PlayerBeliefStance {
  return typeof value === "string" && (PLAYER_BELIEF_STANCES as readonly string[]).includes(value);
}

function isTrust(value: unknown): value is PlayerBeliefTrust {
  return typeof value === "number" && (PLAYER_BELIEF_TRUST_VALUES as readonly number[]).includes(value);
}

function isOptionalBoundedText(value: unknown, maxChars: number): value is string | null {
  if (value === null) return true;
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxChars;
}

export function isValidPlayerBeliefEntry(value: unknown): value is PlayerBeliefEntry {
  if (!isRecord(value)) return false;
  if (
    !hasExactKeys(value, [
      "commitment",
      "stance",
      "targetPlayerId",
      "targetPlayerName",
      "threatRead",
      "trust",
      "updatedRound",
    ])
  ) {
    return false;
  }
  return (
    typeof value.targetPlayerId === "string"
    && value.targetPlayerId.length > 0
    && typeof value.targetPlayerName === "string"
    && value.targetPlayerName.length > 0
    && isStance(value.stance)
    && isTrust(value.trust)
    && isOptionalBoundedText(value.commitment, COGNITION_LIMITS.fieldChars)
    && isOptionalBoundedText(value.threatRead, COGNITION_LIMITS.fieldChars)
    && typeof value.updatedRound === "number"
    && Number.isInteger(value.updatedRound)
    && value.updatedRound >= 0
  );
}

export function isValidPlayerBeliefLedger(value: unknown): value is PlayerBeliefLedger {
  if (!isRecord(value)) return false;
  if (!hasExactKeys(value, ["entries", "posture", "revision", "version"])) return false;
  if (value.version !== PLAYER_BELIEF_LEDGER_VERSION) return false;
  if (!isOptionalBoundedText(value.posture, COGNITION_LIMITS.postureChars)) return false;
  if (typeof value.revision !== "number" || !Number.isInteger(value.revision) || value.revision < 0) {
    return false;
  }
  if (!Array.isArray(value.entries) || !value.entries.every(isValidPlayerBeliefEntry)) {
    return false;
  }
  const seen = new Set<string>();
  for (const entry of value.entries) {
    if (seen.has(entry.targetPlayerId)) return false;
    seen.add(entry.targetPlayerId);
  }
  return true;
}

export function isValidSceneTacticalNote(value: unknown): value is SceneTacticalNote {
  if (!isRecord(value)) return false;
  if (!hasExactKeys(value, ["action", "note", "phase", "round"])) return false;
  return (
    typeof value.round === "number"
    && Number.isInteger(value.round)
    && value.round >= 0
    && typeof value.phase === "string"
    && value.phase.length > 0
    && typeof value.action === "string"
    && value.action.length > 0
    && typeof value.note === "string"
    && value.note.trim().length > 0
    && value.note.length <= COGNITION_LIMITS.tacticalNoteChars
  );
}

function clampCleanString(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") return null;
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars).trimEnd();
}

/**
 * Validate raw model-emitted cognition fields at the structured-output boundary.
 * Returns `{ status: "valid" }` when well-typed, or `{ status: "invalid", message }`
 * if structurally malformed.
 */
export function validateRawCognitionFields(
  record: Record<string, unknown>,
): { status: "valid"; candidate: CognitionTurnCandidate } | { status: "invalid"; message: string } {
  if (record.posture !== undefined && record.posture !== null && typeof record.posture !== "string") {
    return { status: "invalid", message: "posture must be a string or null." };
  }
  if (
    record.tacticalNote !== undefined
    && record.tacticalNote !== null
    && typeof record.tacticalNote !== "string"
  ) {
    return { status: "invalid", message: "tacticalNote must be a string or null." };
  }
  if (record.beliefUpdates !== undefined) {
    if (!Array.isArray(record.beliefUpdates)) {
      return { status: "invalid", message: "beliefUpdates must be an array." };
    }
    for (let i = 0; i < record.beliefUpdates.length; i++) {
      const item = record.beliefUpdates[i];
      if (!isRecord(item)) {
        return { status: "invalid", message: `beliefUpdates[${i}] must be an object.` };
      }
      if (typeof item.player !== "string" || !item.player.trim()) {
        return { status: "invalid", message: `beliefUpdates[${i}].player must be a non-empty string.` };
      }
      if (!isStance(item.stance)) {
        return { status: "invalid", message: `beliefUpdates[${i}].stance is invalid.` };
      }
      if (!isTrust(item.trust)) {
        return { status: "invalid", message: `beliefUpdates[${i}].trust must be an integer in -2..2.` };
      }
      if (item.commitment !== null && typeof item.commitment !== "string") {
        return { status: "invalid", message: `beliefUpdates[${i}].commitment must be string or null.` };
      }
      if (item.threatRead !== null && typeof item.threatRead !== "string") {
        return { status: "invalid", message: `beliefUpdates[${i}].threatRead must be string or null.` };
      }
    }
  }
  return {
    status: "valid",
    candidate: {
      ...(record.posture !== undefined && { posture: record.posture }),
      ...(record.tacticalNote !== undefined && { tacticalNote: record.tacticalNote }),
      ...(record.beliefUpdates !== undefined && { beliefUpdates: record.beliefUpdates }),
    },
  };
}

export function hasCognitionCandidateContent(candidate?: CognitionTurnCandidate): boolean {
  if (!candidate) return false;
  if (typeof candidate.posture === "string" && candidate.posture.trim().length > 0) return true;
  if (typeof candidate.tacticalNote === "string" && candidate.tacticalNote.trim().length > 0) {
    return true;
  }
  if (Array.isArray(candidate.beliefUpdates) && candidate.beliefUpdates.length > 0) return true;
  return false;
}

/**
 * Deterministically apply an accepted turn's cognition update to `PlayerBeliefLedger`
 * and `sceneTacticalNotes`. Unknown or self player names in `beliefUpdates` are ignored
 * safely rather than failing a legal gameplay move.
 */
export function applyCognitionTurnUpdate(
  currentLedger: PlayerBeliefLedger,
  currentNotes: readonly SceneTacticalNote[],
  params: {
    readonly selfId: UUID;
    readonly round: number;
    readonly phase: Phase;
    readonly action: string;
    readonly roster: ReadonlyArray<{ id: UUID; name: string }>;
    readonly candidate?: CognitionTurnCandidate;
  },
): CognitionTurnApplicationResult {
  const previousRevision = currentLedger.revision;
  // Prune tactical notes from older rounds automatically (permanent reads live in beliefLedger).
  const activeRoundNotes = currentNotes
    .filter((item) => item.round === params.round)
    .map((item) => ({ ...item }));

  const candidate = params.candidate;
  if (!candidate) {
    const prunedChanged = activeRoundNotes.length !== currentNotes.length;
    return {
      status: prunedChanged ? "updated" : "no_change",
      previousRevision,
      resultingRevision: previousRevision,
      updatedPosture: null,
      addedTacticalNote: null,
      appliedBeliefUpdates: [],
      ledger: cloneBeliefLedger(currentLedger),
      sceneTacticalNotes: activeRoundNotes,
    };
  }

  const nextPostureCandidate = clampCleanString(candidate.posture, COGNITION_LIMITS.postureChars);
  const postureChanged =
    nextPostureCandidate !== null && nextPostureCandidate !== currentLedger.posture;
  const nextPosture = nextPostureCandidate !== null ? nextPostureCandidate : currentLedger.posture;

  const byName = new Map<string, { id: UUID; name: string }>();
  for (const player of params.roster) {
    if (player.id === params.selfId) continue;
    byName.set(player.name.trim().toLowerCase(), player);
  }

  const entriesById = new Map<UUID, PlayerBeliefEntry>(
    currentLedger.entries.map((entry) => [entry.targetPlayerId, { ...entry }]),
  );

  const appliedBeliefUpdates: PlayerBeliefEntry[] = [];
  if (Array.isArray(candidate.beliefUpdates)) {
    for (const rawItem of candidate.beliefUpdates.slice(0, COGNITION_LIMITS.maxBeliefUpdatesPerTurn)) {
      if (!isRecord(rawItem) || typeof rawItem.player !== "string") continue;
      const target = byName.get(rawItem.player.trim().toLowerCase());
      if (!target || !isStance(rawItem.stance) || !isTrust(rawItem.trust)) continue;
      const existing = entriesById.get(target.id);
      const commitment = clampCleanString(rawItem.commitment, COGNITION_LIMITS.fieldChars)
        ?? (rawItem.commitment === null ? null : existing?.commitment ?? null);
      const threatRead = clampCleanString(rawItem.threatRead, COGNITION_LIMITS.fieldChars)
        ?? (rawItem.threatRead === null ? null : existing?.threatRead ?? null);
      const updatedEntry: PlayerBeliefEntry = {
        targetPlayerId: target.id,
        targetPlayerName: target.name,
        stance: rawItem.stance,
        trust: rawItem.trust,
        commitment,
        threatRead,
        updatedRound: params.round,
      };
      entriesById.set(target.id, updatedEntry);
      appliedBeliefUpdates.push(updatedEntry);
    }
  }

  const rawNote = clampCleanString(candidate.tacticalNote, COGNITION_LIMITS.tacticalNoteChars);
  let addedTacticalNote: SceneTacticalNote | null = null;
  if (rawNote && activeRoundNotes.at(-1)?.note !== rawNote) {
    addedTacticalNote = {
      round: params.round,
      phase: params.phase,
      action: params.action,
      note: rawNote,
    };
    activeRoundNotes.push(addedTacticalNote);
    while (activeRoundNotes.length > COGNITION_LIMITS.maxTacticalNotesPerRound) {
      activeRoundNotes.shift();
    }
  }

  const materiallyChanged =
    postureChanged || appliedBeliefUpdates.length > 0 || addedTacticalNote !== null;
  const resultingRevision = materiallyChanged ? previousRevision + 1 : previousRevision;

  const nextLedger: PlayerBeliefLedger = {
    version: PLAYER_BELIEF_LEDGER_VERSION,
    posture: nextPosture,
    entries: [...entriesById.values()].sort((a, b) =>
      a.targetPlayerId.localeCompare(b.targetPlayerId),
    ),
    revision: resultingRevision,
  };

  return {
    status: materiallyChanged ? "updated" : "no_change",
    previousRevision,
    resultingRevision,
    updatedPosture: postureChanged ? nextPosture : null,
    addedTacticalNote,
    appliedBeliefUpdates,
    ledger: nextLedger,
    sceneTacticalNotes: activeRoundNotes,
  };
}

function formatTrust(trust: PlayerBeliefTrust): string {
  return trust > 0 ? `+${trust}` : `${trust}`;
}

function formatBeliefLine(entry: PlayerBeliefEntry): string {
  const parts = [`stance=${entry.stance}`, `trust=${formatTrust(entry.trust)}`, `R${entry.updatedRound}`];
  if (entry.commitment) parts.push(`commitment="${entry.commitment}"`);
  if (entry.threatRead) parts.push(`read="${entry.threatRead}"`);
  return `  - ${entry.targetPlayerName}: ${parts.join(" | ")}`;
}

/**
 * Render the structured belief ledger + current-round tactical notes into prompt Block C.
 * Automatically partitions entries into Living Contestant Reads vs Jury / Exited Reads
 * so eliminated players never masquerade as live targets while Jury reads remain intact!
 */
export function renderBeliefLedgerAndNotesSection(params: {
  readonly ledger: PlayerBeliefLedger;
  readonly sceneTacticalNotes: readonly SceneTacticalNote[];
  readonly currentRound: number;
  readonly alivePlayerIds: ReadonlySet<UUID>;
  readonly juryPlayerIds?: ReadonlySet<UUID>;
}): string {
  const { ledger, sceneTacticalNotes, currentRound, alivePlayerIds, juryPlayerIds } = params;
  const livingEntries = ledger.entries.filter((e) => alivePlayerIds.has(e.targetPlayerId));
  const juryEntries = ledger.entries.filter(
    (e) => !alivePlayerIds.has(e.targetPlayerId) && juryPlayerIds?.has(e.targetPlayerId),
  );
  const roundNotes = sceneTacticalNotes.filter((n) => n.round === currentRound);

  const lines: string[] = [
    "## Your Private Belief Ledger & Tactical Continuity",
    "Canonical override: Current Board Contract above is live truth; your private reads below are fallible hypotheses.",
    `- Win-path posture: ${ledger.posture ?? "opening posture — follow your character & strategy guidance"}`,
  ];

  if (livingEntries.length > 0) {
    lines.push("- Remaining contestant reads:");
    for (const entry of livingEntries) {
      lines.push(formatBeliefLine(entry));
    }
  } else {
    lines.push("- Remaining contestant reads: (none recorded yet)");
  }

  if (juryEntries.length > 0) {
    lines.push("- Active juror reads (exited from play; relevant for jury management/Judgment):");
    for (const entry of juryEntries) {
      lines.push(formatBeliefLine(entry));
    }
  }

  if (roundNotes.length > 0) {
    lines.push(`- Round ${currentRound} tactical carry-forward notes:`);
    for (const item of roundNotes) {
      lines.push(`  - [${item.phase}/${item.action}] ${item.note}`);
    }
  }

  return lines.join("\n");
}

/**
 * Build a compact semantic query string from structured beliefs for passive Hybrid RRF recall.
 * Uses only structured fields for priority interlocutors + current tactical notes.
 */
export function buildRecallQueryFromBeliefs(params: {
  readonly ledger: PlayerBeliefLedger;
  readonly sceneTacticalNotes: readonly SceneTacticalNote[];
  readonly priorityPlayerIds: ReadonlySet<UUID>;
}): string {
  const parts: string[] = [];
  if (params.ledger.posture) parts.push(params.ledger.posture);
  const latestNote = params.sceneTacticalNotes.at(-1);
  if (latestNote) parts.push(latestNote.note);
  for (const entry of params.ledger.entries) {
    if (!params.priorityPlayerIds.has(entry.targetPlayerId)) continue;
    if (entry.commitment) parts.push(`${entry.targetPlayerName} ${entry.commitment}`);
    if (entry.threatRead) parts.push(`${entry.targetPlayerName} ${entry.threatRead}`);
  }
  return parts.join(" ").trim();
}
