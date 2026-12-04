/**
 * Werewolf V2 Contestant Belief Ledger & Tactical Continuity.
 *
 * Maintains structured, bounded per-seat social-deduction state across Days and Nights:
 * - Role-aware alignment reads (`unknown`, `lean_village`, `lean_wolf`, `confirmed_village`, `confirmed_wolf`)
 * - Claimed role tracking (`none`, `villager`, `seer`, `doctor`, `hunter`) authored by the seat itself
 *   (never inferred by House regexes over prose)
 * - Trust score (-2..2), compact claim summary, and behavioral/voting evidence read
 * - Overall faction `posture` + short rolling `tacticalNote` carry-forward across Night <-> Day turns
 */

export const WEREWOLF_SUSPECTED_ALIGNMENTS = [
  "unknown",
  "lean_village",
  "lean_wolf",
  "confirmed_village",
  "confirmed_wolf",
] as const;

export type WerewolfSuspectedAlignment = (typeof WEREWOLF_SUSPECTED_ALIGNMENTS)[number];

export const WEREWOLF_CLAIMED_ROLES = [
  "none",
  "villager",
  "seer",
  "doctor",
  "hunter",
] as const;

export type WerewolfClaimedRole = (typeof WEREWOLF_CLAIMED_ROLES)[number];

export type WerewolfTrustScore = -2 | -1 | 0 | 1 | 2;

export interface WerewolfPlayerBeliefEntry {
  targetPlayerId: string;
  targetPlayerName: string;
  suspectedAlignment: WerewolfSuspectedAlignment;
  claimedRole: WerewolfClaimedRole;
  trust: WerewolfTrustScore;
  claimSummary: string | null;
  evidenceRead: string | null;
  updatedDay: number;
}

export interface WerewolfBeliefLedger {
  version: 1;
  revision: number;
  posture: string | null;
  entries: WerewolfPlayerBeliefEntry[];
}

export interface WerewolfTacticalNote {
  day: number;
  phase: string;
  action: string;
  note: string;
}

export interface WerewolfBeliefUpdateInput {
  player: string;
  suspectedAlignment: WerewolfSuspectedAlignment;
  claimedRole: WerewolfClaimedRole;
  trust: number;
  claimSummary: string | null;
  evidenceRead: string | null;
}

export interface WerewolfCognitionCandidate {
  posture?: string | null;
  tacticalNote?: string | null;
  beliefUpdates?: WerewolfBeliefUpdateInput[];
}

export interface WerewolfSeatContinuityState {
  beliefLedger: WerewolfBeliefLedger;
  tacticalNotes: WerewolfTacticalNote[];
  lastAppliedSequence: number;
}

export const MAX_WEREWOLF_POSTURE_CHARS = 280;
export const MAX_WEREWOLF_TACTICAL_NOTE_CHARS = 240;
export const MAX_WEREWOLF_BELIEF_FIELD_CHARS = 220;
export const MAX_WEREWOLF_TACTICAL_NOTES = 6;
export const MAX_WEREWOLF_BELIEF_UPDATES_PER_TURN = 6;

export function buildWerewolfCognitionSchemaProperties(peerNames: readonly string[]): Record<string, unknown> {
  return {
    posture: {
      type: ["string", "null"],
      description:
        "Updated 1-2 sentence faction plan (cover story, priority target, reveal timing, or vote plan), or null to keep your current posture unchanged.",
    },
    tacticalNote: {
      type: ["string", "null"],
      description:
        "One short private carry-forward note for your next Day/Night turn (e.g. a contradiction to press, vote threshold check, or Night plan), or null if none.",
    },
    beliefUpdates: {
      type: "array",
      maxItems: MAX_WEREWOLF_BELIEF_UPDATES_PER_TURN,
      description:
        "Zero or more updates to your private reads on other contestants. Leave empty [] when no read changed on this turn.",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "player",
          "suspectedAlignment",
          "claimedRole",
          "trust",
          "claimSummary",
          "evidenceRead",
        ],
        properties: {
          player: {
            type: "string",
            ...(peerNames.length > 0 ? { enum: [...peerNames] } : {}),
            description: "Exact character name of the other contestant.",
          },
          suspectedAlignment: {
            type: "string",
            enum: [...WEREWOLF_SUSPECTED_ALIGNMENTS],
            description:
              "Your current alignment read (`confirmed_*` only for verified checks, known packmates, or confirmed dead flips).",
          },
          claimedRole: {
            type: "string",
            enum: [...WEREWOLF_CLAIMED_ROLES],
            description: "Role this player has publicly claimed or implied (`none` if unclaimed).",
          },
          trust: {
            type: "integer",
            minimum: -2,
            maximum: 2,
            description: "Trust score from -2 (urgent suspect / target) to +2 (trusted faction ally / cleared).",
          },
          claimSummary: {
            type: ["string", "null"],
            description: "Brief summary of their key claims, stated checks, or voting commitments, or null.",
          },
          evidenceRead: {
            type: ["string", "null"],
            description: "Brief behavioral, voting, or flip evidence supporting this read, or null.",
          },
        },
      },
    },
  };
}

export const WEREWOLF_COGNITION_REQUIRED = [
  "posture",
  "tacticalNote",
  "beliefUpdates",
] as const;

export const WEREWOLF_COGNITION_GUIDANCE = `## Private Belief Ledger, Tactical Continuity & Seat Tools
- Your Private Belief Ledger and Recent Tactical Notes below carry your reads across Nights and Days.
- Only include entries in \`beliefUpdates\` when a player's claim, vote, flip, or private result actually changed your read; pass \`[]\` otherwise.
- Set \`posture\` only when your overall faction plan shifts; pass \`null\` to keep your existing posture.
- Set \`tacticalNote\` to hand off a specific point to your next turn (from Night to Day discussion, across discussion turns, or into the public vote); pass \`null\` if unneeded.
- When you need to verify an earlier quote, check a player's full voting record, inspect a prior Day's exact tally, or test sequential majority/parity math before committing, call \`search_memory\`, \`lookup_player_dossier\`, \`lookup_day_facts\`, or \`simulate_vote_majority\`. Do not call tools when the active board already answers your question.`;

export function createOpeningWerewolfBeliefLedger(): WerewolfBeliefLedger {
  return {
    version: 1,
    revision: 0,
    posture: null,
    entries: [],
  };
}

export function createInitialWerewolfSeatContinuity(): WerewolfSeatContinuityState {
  return {
    beliefLedger: createOpeningWerewolfBeliefLedger(),
    tacticalNotes: [],
    lastAppliedSequence: 0,
  };
}

export function cloneWerewolfBeliefLedger(ledger: WerewolfBeliefLedger): WerewolfBeliefLedger {
  return {
    version: 1,
    revision: ledger.revision,
    posture: ledger.posture,
    entries: ledger.entries.map((entry) => ({ ...entry })),
  };
}

export function cloneWerewolfSeatContinuity(
  state: WerewolfSeatContinuityState,
): WerewolfSeatContinuityState {
  return {
    beliefLedger: cloneWerewolfBeliefLedger(state.beliefLedger),
    tacticalNotes: state.tacticalNotes.map((note) => ({ ...note })),
    lastAppliedSequence: state.lastAppliedSequence,
  };
}

function clampText(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

function normalizeTrust(value: unknown): WerewolfTrustScore {
  const num = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 0;
  if (num <= -2) return -2;
  if (num === -1) return -1;
  if (num === 1) return 1;
  if (num >= 2) return 2;
  return 0;
}

function isSuspectedAlignment(value: unknown): value is WerewolfSuspectedAlignment {
  return typeof value === "string" && (WEREWOLF_SUSPECTED_ALIGNMENTS as readonly string[]).includes(value);
}

function isClaimedRole(value: unknown): value is WerewolfClaimedRole {
  return typeof value === "string" && (WEREWOLF_CLAIMED_ROLES as readonly string[]).includes(value);
}

export function validateWerewolfCognitionFields(
  record: Record<string, unknown>,
  peerNames?: readonly string[],
): { status: "valid"; candidate: WerewolfCognitionCandidate } | { status: "invalid"; message: string } {
  for (const key of WEREWOLF_COGNITION_REQUIRED) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      return { status: "invalid", message: `Missing required cognition field: ${key}.` };
    }
  }
  const { posture, tacticalNote, beliefUpdates } = record;
  if (posture !== null && typeof posture !== "string") {
    return { status: "invalid", message: "posture must be a string or null." };
  }
  if (tacticalNote !== null && typeof tacticalNote !== "string") {
    return { status: "invalid", message: "tacticalNote must be a string or null." };
  }
  if (!Array.isArray(beliefUpdates)) {
    return { status: "invalid", message: "beliefUpdates must be an array." };
  }
  if (beliefUpdates.length > MAX_WEREWOLF_BELIEF_UPDATES_PER_TURN) {
    return {
      status: "invalid",
      message: `beliefUpdates may contain at most ${MAX_WEREWOLF_BELIEF_UPDATES_PER_TURN} items.`,
    };
  }
  const allowedNames = peerNames ? new Set(peerNames) : null;
  const parsedUpdates: WerewolfBeliefUpdateInput[] = [];
  for (let i = 0; i < beliefUpdates.length; i++) {
    const item = beliefUpdates[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { status: "invalid", message: `beliefUpdates[${i}] must be an object.` };
    }
    const row = item as Record<string, unknown>;
    const keys = Object.keys(row);
    if (
      keys.length !== 6
      || typeof row.player !== "string"
      || !row.player.trim()
      || (allowedNames !== null && !allowedNames.has(row.player))
      || !isSuspectedAlignment(row.suspectedAlignment)
      || !isClaimedRole(row.claimedRole)
      || typeof row.trust !== "number"
      || !Number.isInteger(row.trust)
      || row.trust < -2
      || row.trust > 2
      || (row.claimSummary !== null && typeof row.claimSummary !== "string")
      || (row.evidenceRead !== null && typeof row.evidenceRead !== "string")
    ) {
      return {
        status: "invalid",
        message: `beliefUpdates[${i}] failed exact cognition validation.`,
      };
    }
    parsedUpdates.push({
      player: row.player,
      suspectedAlignment: row.suspectedAlignment,
      claimedRole: row.claimedRole,
      trust: row.trust,
      claimSummary: row.claimSummary,
      evidenceRead: row.evidenceRead,
    });
  }
  return {
    status: "valid",
    candidate: {
      posture,
      tacticalNote,
      beliefUpdates: parsedUpdates,
    },
  };
}

export function extractOptionalWerewolfCognition(
  record: Record<string, unknown>,
): { status: "absent" } | { status: "valid"; candidate: WerewolfCognitionCandidate } | { status: "invalid"; message: string } {
  const hasAny = WEREWOLF_COGNITION_REQUIRED.some((key) => Object.prototype.hasOwnProperty.call(record, key));
  if (!hasAny) return { status: "absent" };
  return validateWerewolfCognitionFields(record);
}

export function applyWerewolfCognitionUpdate(params: {
  current: WerewolfSeatContinuityState;
  candidate: WerewolfCognitionCandidate | undefined;
  selfId: string;
  roster: ReadonlyArray<{ id: string; name: string }>;
  day: number;
  phase: string;
  action: string;
  eventSequence: number;
}): WerewolfSeatContinuityState {
  const next = cloneWerewolfSeatContinuity(params.current);
  // Retain tactical notes from previous and current day so Night <-> Day handoffs stay intact.
  next.tacticalNotes = next.tacticalNotes.filter((n) => n.day >= Math.max(0, params.day - 1));
  if (params.eventSequence > next.lastAppliedSequence) {
    next.lastAppliedSequence = params.eventSequence;
  }
  if (!params.candidate) return next;

  let ledgerMutated = false;
  const posture = clampText(params.candidate.posture, MAX_WEREWOLF_POSTURE_CHARS);
  if (posture !== null && posture !== next.beliefLedger.posture) {
    next.beliefLedger.posture = posture;
    ledgerMutated = true;
  }

  const byNameLower = new Map<string, { id: string; name: string }>();
  for (const player of params.roster) {
    if (player.id === params.selfId) continue;
    byNameLower.set(player.name.trim().toLowerCase(), player);
  }

  const updates = Array.isArray(params.candidate.beliefUpdates) ? params.candidate.beliefUpdates : [];
  for (const raw of updates) {
    const resolved = byNameLower.get(raw.player.trim().toLowerCase());
    if (!resolved) continue;
    const existingIdx = next.beliefLedger.entries.findIndex(
      (entry) => entry.targetPlayerId === resolved.id,
    );
    const existing = existingIdx >= 0 ? next.beliefLedger.entries[existingIdx] : undefined;
    const claimSummary = clampText(raw.claimSummary, MAX_WEREWOLF_BELIEF_FIELD_CHARS);
    const evidenceRead = clampText(raw.evidenceRead, MAX_WEREWOLF_BELIEF_FIELD_CHARS);
    const updatedEntry: WerewolfPlayerBeliefEntry = {
      targetPlayerId: resolved.id,
      targetPlayerName: resolved.name,
      suspectedAlignment: raw.suspectedAlignment,
      claimedRole: raw.claimedRole,
      trust: normalizeTrust(raw.trust),
      claimSummary: claimSummary ?? existing?.claimSummary ?? null,
      evidenceRead: evidenceRead ?? existing?.evidenceRead ?? null,
      updatedDay: params.day,
    };
    if (existingIdx >= 0) {
      next.beliefLedger.entries[existingIdx] = updatedEntry;
    } else {
      next.beliefLedger.entries.push(updatedEntry);
    }
    ledgerMutated = true;
  }

  if (ledgerMutated) {
    next.beliefLedger.revision += 1;
  }

  const noteText = clampText(params.candidate.tacticalNote, MAX_WEREWOLF_TACTICAL_NOTE_CHARS);
  if (noteText !== null) {
    const duplicate = next.tacticalNotes.at(-1)?.note === noteText;
    if (!duplicate) {
      next.tacticalNotes.push({
        day: params.day,
        phase: params.phase,
        action: params.action,
        note: noteText,
      });
      if (next.tacticalNotes.length > MAX_WEREWOLF_TACTICAL_NOTES) {
        next.tacticalNotes = next.tacticalNotes.slice(-MAX_WEREWOLF_TACTICAL_NOTES);
      }
    }
  }

  return next;
}

function formatBeliefLine(
  entry: WerewolfPlayerBeliefEntry,
  confirmedDeadAlignment?: "wolves" | "village",
): string {
  const trustStr = entry.trust > 0 ? `+${entry.trust}` : `${entry.trust}`;
  const parts = [
    `${entry.targetPlayerName} [read: ${entry.suspectedAlignment}, claimed: ${entry.claimedRole}, trust: ${trustStr}, D${entry.updatedDay}]`,
  ];
  if (confirmedDeadAlignment) {
    parts.push(`confirmed flip: ${confirmedDeadAlignment}`);
  }
  if (entry.claimSummary) parts.push(`claims: ${entry.claimSummary}`);
  if (entry.evidenceRead) parts.push(`evidence: ${entry.evidenceRead}`);
  return `  - ${parts.join(" | ")}`;
}

export function renderWerewolfBeliefLedgerSection(params: {
  continuity: WerewolfSeatContinuityState;
  currentDay: number;
  players: ReadonlyArray<{
    id: string;
    name: string;
    alive: boolean;
    alignment?: "wolves" | "village";
  }>;
}): string {
  const { continuity, currentDay } = params;
  const playerMap = new Map(params.players.map((p) => [p.id, p] as const));
  const livingEntries: WerewolfPlayerBeliefEntry[] = [];
  const deadEntries: Array<{ entry: WerewolfPlayerBeliefEntry; alignment?: "wolves" | "village" }> = [];

  for (const entry of continuity.beliefLedger.entries) {
    const player = playerMap.get(entry.targetPlayerId);
    if (!player) continue;
    if (player.alive) {
      livingEntries.push(entry);
    } else {
      deadEntries.push({ entry, alignment: player.alignment });
    }
  }

  livingEntries.sort((a, b) => a.trust - b.trust || a.targetPlayerName.localeCompare(b.targetPlayerName));
  deadEntries.sort((a, b) => a.entry.targetPlayerName.localeCompare(b.entry.targetPlayerName));

  const recentNotes = continuity.tacticalNotes.filter(
    (n) => n.day >= Math.max(0, currentDay - 1),
  );

  const lines: string[] = [
    "## Your Private Belief Ledger & Tactical Continuity",
    "Canonical override: Current Board & Verified Role Dossier above are live truth and override stale beliefs here (including confirmed dead alignments when revealed).",
    `- Current posture: ${continuity.beliefLedger.posture ?? "(not set yet — establish your initial faction plan as evidence emerges)"}`,
  ];

  if (livingEntries.length > 0) {
    lines.push("- Living player reads (sorted most suspicious first):");
    for (const entry of livingEntries) {
      lines.push(formatBeliefLine(entry));
    }
  } else {
    lines.push("- Living player reads: (none recorded yet)");
  }

  if (deadEntries.length > 0) {
    lines.push("- Eliminated player reads (use flips to re-evaluate who defended or pushed them):");
    for (const { entry, alignment } of deadEntries) {
      lines.push(formatBeliefLine(entry, alignment));
    }
  }

  if (recentNotes.length > 0) {
    lines.push("- Recent tactical notes:");
    for (const note of recentNotes) {
      lines.push(`  - [D${note.day}/${note.phase}/${note.action}] ${note.note}`);
    }
  }

  return lines.join("\n");
}
