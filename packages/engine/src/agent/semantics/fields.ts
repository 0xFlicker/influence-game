import type { StrategicDecisionMetadata } from "../../game-runner.types";
import { optionalPerformanceCue } from "../../performance-cue";

export const normalizeName = (s: string): string => s.trim().toLowerCase();

export function findByName<T extends { name: string }>(players: readonly T[], name: unknown): T | undefined {
  if (typeof name !== "string" || !name) return undefined;
  const n = normalizeName(name);
  return players.find((p) => normalizeName(p.name) === n);
}

export function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function normalizeNullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function normalizeRequiredString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function requireNonEmptyString(value: unknown, field: string): string | null {
  return typeof value === "string" && value.trim().length > 0 ? null : `${field} must be a non-empty string.`;
}

export function requireNullableNonEmptyString(value: unknown, field: string): string | null {
  return value === null || (typeof value === "string" && value.trim().length > 0)
    ? null
    : `${field} must be null or a non-empty string.`;
}

export function requireExactPlayerName(
  value: unknown,
  players: readonly { name: string }[],
  field: string,
): string | null {
  if (typeof value !== "string") return `${field} must name one legal player.`;
  return findByName(players, value) ? null : `${field} must name one legal player from the invocation context.`;
}

export function requireExactUniquePlayerNames(
  value: unknown,
  players: readonly { name: string }[],
  requiredCount: number,
  field: string,
): string | null {
  if (!Array.isArray(value) || value.length !== requiredCount) {
    return `${field} must contain exactly ${requiredCount} selection${requiredCount === 1 ? "" : "s"}.`;
  }
  const selected = value.map((entry) => (typeof entry === "string" ? findByName(players, entry) : undefined));
  if (selected.some((player) => player === undefined)) {
    return `${field} contains a player outside the legal invocation set.`;
  }
  const ids = selected.map((player) => normalizeName(player!.name));
  return new Set(ids).size === ids.length ? null : `${field} must not contain duplicate players.`;
}

export function requireTalkOrPass(message: unknown, pass: unknown, passField: "pass" | "noReply"): string | null {
  const normalizedMessage = normalizeNullableString(message);
  if (pass === true) {
    return message === null ? null : `${passField}=true requires message=null.`;
  }
  if (pass !== false) return `${passField} must be a boolean.`;
  return normalizedMessage ? null : `${passField}=false requires a non-empty message.`;
}

export function firstSemanticIssue(...issues: Array<string | null>): string | null {
  return issues.find((issue): issue is string => issue !== null) ?? null;
}

export function normalizeStrategicDecisionMetadata(record: Record<string, unknown>): StrategicDecisionMetadata {
  const decisionId = normalizeNullableString(record.decisionId);
  const posture =
    typeof record.posture === "string" ? record.posture.trim() : record.posture === null ? null : undefined;
  const tacticalNote =
    typeof record.tacticalNote === "string"
      ? record.tacticalNote.trim()
      : record.tacticalNote === null
        ? null
        : undefined;
  const beliefUpdates = Array.isArray(record.beliefUpdates)
    ? record.beliefUpdates.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const entry = item as Record<string, unknown>;
        return {
          ...entry,
          ...(typeof entry.player === "string" ? { player: entry.player.trim() } : {}),
          ...(typeof entry.commitment === "string" ? { commitment: entry.commitment.trim() } : {}),
          ...(typeof entry.threatRead === "string" ? { threatRead: entry.threatRead.trim() } : {}),
        };
      })
    : undefined;
  return {
    ...(Object.prototype.hasOwnProperty.call(record, "cue") ? { cue: optionalPerformanceCue(record.cue) } : {}),
    ...(Object.prototype.hasOwnProperty.call(record, "posture") ? { posture } : {}),
    ...(Object.prototype.hasOwnProperty.call(record, "tacticalNote") ? { tacticalNote } : {}),
    ...(Object.prototype.hasOwnProperty.call(record, "beliefUpdates") ? { beliefUpdates } : {}),
    ...(decisionId ? { decisionId } : {}),
  };
}
