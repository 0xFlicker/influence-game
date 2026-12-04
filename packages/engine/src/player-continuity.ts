/**
 * Versioned private player continuity validation for V2 engine checkpoint recovery.
 *
 * Pre-cutover V1/V2 capsules fail closed explicitly (`legacy_engine_drained_cutover`)
 * under the drained single-engine cutover contract.
 */

import {
  PLAYER_CONTINUITY_CAPSULE_VERSION,
  type PlayerContinuityCapsule,
} from "./game-runner.types";
import {
  cloneBeliefLedger,
  cloneSceneTacticalNotes,
  isValidPlayerBeliefLedger,
  isValidSceneTacticalNote,
} from "./player-belief-ledger";

export const LEGACY_ENGINE_DRAINED_CUTOVER_CODE = "legacy_engine_drained_cutover" as const;

export class LegacyEngineDrainedCutoverError extends Error {
  readonly code = LEGACY_ENGINE_DRAINED_CUTOVER_CODE;

  constructor(message = "Pre-cutover in-progress game continuity is unsupported after drained V2 engine cutover.") {
    super(message);
    this.name = "LegacyEngineDrainedCutoverError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function hasForbiddenPrivateFields(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasForbiddenPrivateFields);
  if (!isRecord(value)) return false;
  for (const [key, child] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (
      lower === "thinking"
      || lower === "reasoningcontext"
      || lower === "prompt"
      || lower === "response"
      || lower === "rawprompt"
      || lower === "rawresponse"
      || lower === "strategypacket"
      || lower === "compactstrategy"
      || lower === "decisionlog"
    ) {
      return true;
    }
    if (hasForbiddenPrivateFields(child)) return true;
  }
  return false;
}

const PLAYER_CONTINUITY_KEYS = new Set([
  "version",
  "playerId",
  "playerName",
  "beliefLedger",
  "sceneTacticalNotes",
  "passiveQueryText",
  "passiveQueryEmbedding",
  "passiveEmbeddedSequences",
]);

function isValidOptionalPassiveQueryText(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || (typeof value === "string" && value.length <= 2_000);
}

function isValidOptionalPassiveQueryEmbedding(
  value: unknown,
): value is readonly number[] | null | undefined {
  if (value === undefined || value === null) return true;
  if (!Array.isArray(value) || value.length === 0 || value.length > 1_024) return false;
  return value.every((item) => typeof item === "number" && Number.isFinite(item));
}

function isValidOptionalPassiveEmbeddedSequences(
  value: unknown,
): value is readonly number[] | null | undefined {
  if (value === undefined || value === null) return true;
  if (!Array.isArray(value) || value.length > 20_000) return false;
  return value.every((item) => typeof item === "number" && Number.isSafeInteger(item) && item >= 1);
}

export function isLegacyPreCutoverContinuityCapsule(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return value.version === 1 || value.version === 2 || "compactStrategy" in value;
}

/**
 * Structural validation for a single V2 (`version: 3`) player continuity capsule.
 */
export function parsePlayerContinuityCapsule(value: unknown): PlayerContinuityCapsule | null {
  if (!isRecord(value)) return null;
  if (value.version !== PLAYER_CONTINUITY_CAPSULE_VERSION) return null;
  if (!hasOnlyKeys(value, PLAYER_CONTINUITY_KEYS)) return null;
  if (typeof value.playerId !== "string" || value.playerId.length === 0) return null;
  if (typeof value.playerName !== "string" || value.playerName.length === 0) return null;
  if (!isValidPlayerBeliefLedger(value.beliefLedger)) return null;
  if (
    !Array.isArray(value.sceneTacticalNotes)
    || !value.sceneTacticalNotes.every(isValidSceneTacticalNote)
  ) {
    return null;
  }
  if (!isValidOptionalPassiveQueryText(value.passiveQueryText)) return null;
  if (!isValidOptionalPassiveQueryEmbedding(value.passiveQueryEmbedding)) return null;
  if (!isValidOptionalPassiveEmbeddedSequences(value.passiveEmbeddedSequences)) return null;
  if (hasForbiddenPrivateFields(value)) return null;

  return {
    version: PLAYER_CONTINUITY_CAPSULE_VERSION,
    playerId: value.playerId,
    playerName: value.playerName,
    beliefLedger: cloneBeliefLedger(value.beliefLedger),
    sceneTacticalNotes: cloneSceneTacticalNotes(value.sceneTacticalNotes),
    ...(value.passiveQueryText !== undefined && {
      passiveQueryText: value.passiveQueryText,
    }),
    ...(value.passiveQueryEmbedding !== undefined && {
      passiveQueryEmbedding: value.passiveQueryEmbedding
        ? [...value.passiveQueryEmbedding]
        : null,
    }),
    ...(value.passiveEmbeddedSequences !== undefined && {
      passiveEmbeddedSequences: value.passiveEmbeddedSequences
        ? [...value.passiveEmbeddedSequences]
        : null,
    }),
  };
}

export type PlayerContinuitySetValidation =
  | { ok: true; capsules: PlayerContinuityCapsule[] }
  | { ok: false; reason: string };

/**
 * Fail-closed validation of the complete active-player continuity set for recovery admission.
 * Pre-cutover V1/V2 capsules fail explicitly with `legacy_engine_drained_cutover`.
 */
export function validatePlayerContinuitySetForRecovery(params: {
  capsules: unknown;
  expectedPlayers: ReadonlyArray<{ id: string; name: string }>;
}): PlayerContinuitySetValidation {
  if (!Array.isArray(params.capsules)) {
    return { ok: false, reason: "player_continuity_missing" };
  }
  if (params.capsules.length === 0 && params.expectedPlayers.length > 0) {
    return { ok: false, reason: "player_continuity_missing" };
  }

  const parsed: PlayerContinuityCapsule[] = [];
  const seenIds = new Set<string>();
  for (const raw of params.capsules) {
    if (isLegacyPreCutoverContinuityCapsule(raw)) {
      return { ok: false, reason: LEGACY_ENGINE_DRAINED_CUTOVER_CODE };
    }
    if (isRecord(raw) && "version" in raw && raw.version !== PLAYER_CONTINUITY_CAPSULE_VERSION) {
      return { ok: false, reason: "player_continuity_unsupported_version" };
    }
    const capsule = parsePlayerContinuityCapsule(raw);
    if (!capsule) {
      return { ok: false, reason: "player_continuity_malformed" };
    }
    if (seenIds.has(capsule.playerId)) {
      return { ok: false, reason: "player_continuity_duplicate_player" };
    }
    seenIds.add(capsule.playerId);
    parsed.push(capsule);
  }

  for (const expected of params.expectedPlayers) {
    const matched = parsed.find((c) => c.playerId === expected.id);
    if (!matched) {
      return { ok: false, reason: `player_continuity_missing_player:${expected.id}` };
    }
    if (matched.playerName !== expected.name) {
      return { ok: false, reason: `player_continuity_name_mismatch:${expected.id}` };
    }
  }

  return { ok: true, capsules: parsed };
}
