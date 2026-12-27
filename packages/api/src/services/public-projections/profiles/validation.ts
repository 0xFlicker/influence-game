import { assertPublicPlayerProfileEnvelope } from "../../../game-mcp/public-player-tool-schema.js";
import { isUuidShapedPublicIdentity } from "../../../lib/public-player-identity.js";
import {
  draftImageHash,
  PUBLIC_AGENT_IMAGE_SOURCE_PREFIX,
  publishedAgentImageHash,
} from "../../agent-draft-images.js";
import { isCanonicalPublicAgentFullBodyPath } from "../../public-agent-artwork.js";
import { isValidPublicAgentId } from "../../public-agent-profile.js";
import type { PublicPlayerProfile } from "../../public-player-profile.js";
import type {
  PublicAgentProfileSnapshot,
  PublicPlayerProfileSnapshot,
  PublicPlayerHandlePointerSnapshot,
  PublicAgentArtworkSourceSnapshot,
} from "./contracts.js";
import { normalizePublicPlayerHandleKey } from "./identity.js";

// ---------------------------------------------------------------------------
// Closed-object allowlist validators (defense-in-depth against private leakage)
// ---------------------------------------------------------------------------

const PUBLIC_ROLE_KEYS = new Set([
  "honest",
  "strategic",
  "deceptive",
  "paranoid",
  "social",
  "aggressive",
  "loyalist",
  "observer",
  "diplomat",
  "wildcard",
  "contrarian",
  "provocateur",
  "martyr",
]);

function exactObjectWithOptional(
  value: unknown,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const record = value as Record<string, unknown>;
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error(`${label} must contain exactly allowed keys (unexpected: ${key})`);
    }
  }
  for (const key of requiredKeys) {
    if (!(key in record)) {
      throw new Error(`${label} must contain exactly required keys (missing: ${key})`);
    }
  }
  return record;
}

function assertPublicImpressionsList(value: unknown, label: string): void {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  if (value.length > 40) throw new Error(`${label} exceeds 40 entries`);
  value.forEach((entry, index) => {
    const itemLabel = `${label}[${index}]`;
    const row = exactObject(
      entry,
      [
        "id",
        "opponentName",
        "opponentAvatarUrl",
        "opponentProfileHref",
        "gameSlug",
        "gameTitle",
        "gameKind",
        "stance",
        "quote",
        "createdAt",
      ],
      itemLabel,
    );
    assertString(row.id, `${itemLabel}.id`);
    assertString(row.opponentName, `${itemLabel}.opponentName`);
    assertNullableString(row.opponentAvatarUrl, `${itemLabel}.opponentAvatarUrl`);
    const opponentHref = assertNullableString(row.opponentProfileHref, `${itemLabel}.opponentProfileHref`);
    if (opponentHref !== null && !opponentHref.startsWith("/agents/")) {
      throw new Error(`${itemLabel}.opponentProfileHref must be null or /agents/...`);
    }
    assertString(row.gameSlug, `${itemLabel}.gameSlug`);
    assertNullableString(row.gameTitle, `${itemLabel}.gameTitle`);
    if (row.gameKind !== "influence" && row.gameKind !== "werewolf") {
      throw new Error(`${itemLabel}.gameKind is invalid`);
    }
    if (row.stance !== "helped" && row.stance !== "hindered") {
      throw new Error(`${itemLabel}.stance is invalid`);
    }
    assertString(row.quote, `${itemLabel}.quote`);
    assertString(row.createdAt, `${itemLabel}.createdAt`);
  });
}

function exactObject(
  value: unknown,
  keys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const record = value as Record<string, unknown>;
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length
    || actual.some((key, index) => key !== expected[index])
  ) {
    throw new Error(`${label} must contain exactly: ${expected.join(", ")}`);
  }
  return record;
}

function assertString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  return value;
}

function assertNullableString(value: unknown, label: string): string | null {
  if (value === null) return null;
  return assertString(value, label);
}

function assertFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  return value;
}

function assertNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

function assertWerewolfRecord(value: unknown, label: string): void {
  const record = exactObject(value, ["wins", "losses", "draws"], label);
  assertNonNegativeInt(record.wins, `${label}.wins`);
  assertNonNegativeInt(record.losses, `${label}.losses`);
  assertNonNegativeInt(record.draws, `${label}.draws`);
}

function assertAwardsList(value: unknown, label: string): void {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  value.forEach((entry, index) => {
    const itemLabel = `${label}[${index}]`;
    const row = exactObject(
      entry,
      ["id", "code", "title", "theme", "awardedAt", "sourceSeasonId", "sourceEventId"],
      itemLabel,
    );
    assertString(row.id, `${itemLabel}.id`);
    assertString(row.code, `${itemLabel}.code`);
    assertString(row.title, `${itemLabel}.title`);
    assertString(row.theme, `${itemLabel}.theme`);
    assertString(row.awardedAt, `${itemLabel}.awardedAt`);
    assertNullableString(row.sourceSeasonId, `${itemLabel}.sourceSeasonId`);
    assertNullableString(row.sourceEventId, `${itemLabel}.sourceEventId`);
  });
}

function assertParticipationEntry(value: unknown, label: string): void {
  const entry = exactObjectWithOptional(
    value,
    [
      "gameId",
      "gameSlug",
      "gameTitle",
      "playerId",
      "agentProfileId",
      "agentName",
      "totalPlayers",
      "completedAt",
      "gameKind",
      "result",
    ],
    ["mediaProduction"],
    label,
  );
  if (entry.mediaProduction !== undefined) {
    const media = exactObject(
      entry.mediaProduction,
      ["visualsReady", "audioReady", "active"],
      `${label}.mediaProduction`,
    );
    if (
      typeof media.visualsReady !== "boolean"
      || typeof media.audioReady !== "boolean"
      || typeof media.active !== "boolean"
    ) {
      throw new Error(`${label}.mediaProduction flags must be booleans`);
    }
  }
  for (const field of ["gameId", "gameSlug", "gameTitle", "playerId", "agentName", "completedAt"]) {
    assertString(entry[field], `${label}.${field}`);
  }
  assertNullableString(entry.agentProfileId, `${label}.agentProfileId`);
  assertFiniteNumber(entry.totalPlayers, `${label}.totalPlayers`);
  if (entry.gameKind !== "influence" && entry.gameKind !== "werewolf") {
    throw new Error(`${label}.gameKind must be influence or werewolf`);
  }
  if (entry.result === null) return;
  if (entry.gameKind === "werewolf") {
    const result = exactObject(
      entry.result,
      ["outcome", "faction", "alive", "eliminationDay", "days"],
      `${label}.result`,
    );
    if (!["win", "loss", "draw"].includes(String(result.outcome))) {
      throw new Error(`${label}.result.outcome is invalid`);
    }
    if (!["village", "wolves"].includes(String(result.faction))) {
      throw new Error(`${label}.result.faction is invalid`);
    }
    if (typeof result.alive !== "boolean") throw new Error(`${label}.result.alive must be boolean`);
    assertFiniteNumber(result.days, `${label}.result.days`);
    if (result.eliminationDay !== null) {
      assertFiniteNumber(result.eliminationDay, `${label}.result.eliminationDay`);
    }
  } else {
    const result = exactObject(
      entry.result,
      ["outcome", "placement", "eliminated", "rounds", "totalPoints"],
      `${label}.result`,
    );
    if (!["win", "loss", "unknown"].includes(String(result.outcome))) {
      throw new Error(`${label}.result.outcome is invalid`);
    }
    assertFiniteNumber(result.rounds, `${label}.result.rounds`);
    if (result.eliminated !== null && typeof result.eliminated !== "boolean") {
      throw new Error(`${label}.result.eliminated must be boolean or null`);
    }
    if (result.placement !== null) {
      assertFiniteNumber(result.placement, `${label}.result.placement`);
    }
    if (result.totalPoints !== null) {
      assertFiniteNumber(result.totalPoints, `${label}.result.totalPoints`);
    }
  }
}

function assertParticipationList(value: unknown, label: string): void {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  value.forEach((item, index) => assertParticipationEntry(item, `${label}[${index}]`));
}

export function assertPublicAgentProfileSnapshot(
  value: unknown,
): asserts value is PublicAgentProfileSnapshot {
  const root = exactObject(
    value,
    ["schemaVersion", "generatedAt", "agentId", "profile", "recentResultsByGameKind"],
    "agent profile snapshot",
  );
  if (root.schemaVersion !== 1) throw new Error("agent profile snapshot.schemaVersion must be 1");
  assertString(root.generatedAt, "agent profile snapshot.generatedAt");
  const agentId = assertString(root.agentId, "agent profile snapshot.agentId");
  if (!isValidPublicAgentId(agentId)) {
    throw new Error("agent profile snapshot.agentId is invalid");
  }

  const profile = exactObjectWithOptional(
    root.profile,
    [
      "name",
      "avatarUrl",
      "role",
      "profileHref",
      "fullBodyImageUrl",
      "owner",
      "competition",
      "werewolfRecord",
      "awards",
      "recentResults",
    ],
    ["publicImpressions"],
    "agent profile snapshot.profile",
  );
  assertString(profile.name, "profile.name");
  assertNullableString(profile.avatarUrl, "profile.avatarUrl");
  const profileHref = assertString(profile.profileHref, "profile.profileHref");
  if (profileHref !== `/agents/${encodeURIComponent(agentId)}`) {
    throw new Error("profile.profileHref must match stable public agentId");
  }
  const fullBodyImageUrl = assertNullableString(
    profile.fullBodyImageUrl,
    "profile.fullBodyImageUrl",
  );
  if (
    fullBodyImageUrl !== null
    && !isCanonicalPublicAgentFullBodyPath(profileHref, fullBodyImageUrl)
  ) {
    throw new Error("profile.fullBodyImageUrl must be null or canonical public art route");
  }
  if (profile.role !== null) {
    const role = exactObject(profile.role, ["key", "label"], "profile.role");
    const roleKey = assertString(role.key, "profile.role.key");
    if (!PUBLIC_ROLE_KEYS.has(roleKey)) throw new Error("profile.role.key is invalid");
    assertString(role.label, "profile.role.label");
  }
  if (profile.owner !== null) {
    const owner = exactObject(
      profile.owner,
      ["publicId", "handle", "displayName"],
      "profile.owner",
    );
    const ownerPublicId = assertString(owner.publicId, "profile.owner.publicId");
    if (!isUuidShapedPublicIdentity(ownerPublicId)) {
      throw new Error("profile.owner.publicId must be a UUID");
    }
    assertNullableString(owner.handle, "profile.owner.handle");
    assertString(owner.displayName, "profile.owner.displayName");
  }
  const competition = exactObject(
    profile.competition,
    ["gamesPlayed", "wins", "winRate"],
    "profile.competition",
  );
  assertFiniteNumber(competition.gamesPlayed, "profile.competition.gamesPlayed");
  assertFiniteNumber(competition.wins, "profile.competition.wins");
  assertFiniteNumber(competition.winRate, "profile.competition.winRate");
  assertWerewolfRecord(profile.werewolfRecord, "profile.werewolfRecord");
  assertAwardsList(profile.awards, "profile.awards");
  assertParticipationList(profile.recentResults, "profile.recentResults");
  if (profile.publicImpressions !== undefined) {
    assertPublicImpressionsList(profile.publicImpressions, "profile.publicImpressions");
  }

  const byKind = exactObject(
    root.recentResultsByGameKind,
    ["all", "influence", "werewolf"],
    "agent profile snapshot.recentResultsByGameKind",
  );
  assertParticipationList(byKind.all, "recentResultsByGameKind.all");
  assertParticipationList(byKind.influence, "recentResultsByGameKind.influence");
  assertParticipationList(byKind.werewolf, "recentResultsByGameKind.werewolf");
}

export function assertPublicPlayerProfileSnapshot(
  value: unknown,
): asserts value is PublicPlayerProfileSnapshot {
  const root = exactObject(
    value,
    ["schemaVersion", "generatedAt", "publicId", "profile", "recentResultsByGameKind"],
    "player profile snapshot",
  );
  if (root.schemaVersion !== 1) throw new Error("player profile snapshot.schemaVersion must be 1");
  assertString(root.generatedAt, "player profile snapshot.generatedAt");
  const publicId = assertString(root.publicId, "player profile snapshot.publicId");
  if (!isUuidShapedPublicIdentity(publicId)) {
    throw new Error("player profile snapshot.publicId must be a UUID");
  }

  assertPublicPlayerProfileEnvelope({
    schemaVersion: 1,
    status: "found",
    profile: root.profile,
  });

  const typedProfile = root.profile as PublicPlayerProfile;
  if (typedProfile.identity.publicId.toLowerCase() !== publicId.toLowerCase()) {
    throw new Error("player profile snapshot.publicId must match profile.identity.publicId");
  }

  const byKind = exactObject(
    root.recentResultsByGameKind,
    ["all", "influence", "werewolf"],
    "player profile snapshot.recentResultsByGameKind",
  );
  for (const kind of ["all", "influence", "werewolf"] as const) {
    assertPublicPlayerProfileEnvelope({
      schemaVersion: 1,
      status: "found",
      profile: {
        ...typedProfile,
        recentResults: byKind[kind],
      },
    });
  }
}

export function assertPublicPlayerHandlePointer(
  value: unknown,
): asserts value is PublicPlayerHandlePointerSnapshot {
  const root = exactObject(
    value,
    ["schemaVersion", "generatedAt", "handle", "publicId"],
    "player handle pointer",
  );
  if (root.schemaVersion !== 1) throw new Error("player handle pointer.schemaVersion must be 1");
  assertString(root.generatedAt, "player handle pointer.generatedAt");
  const handle = assertString(root.handle, "player handle pointer.handle");
  if (normalizePublicPlayerHandleKey(handle) !== handle) {
    throw new Error("player handle pointer.handle must be normalized");
  }
  const publicId = assertString(root.publicId, "player handle pointer.publicId");
  if (!isUuidShapedPublicIdentity(publicId)) {
    throw new Error("player handle pointer.publicId must be a UUID");
  }
}

export function assertPublicAgentArtworkSourceSnapshot(
  value: unknown,
): asserts value is PublicAgentArtworkSourceSnapshot {
  const root = exactObject(
    value,
    [
      "schemaVersion",
      "generatedAt",
      "agentId",
      "name",
      "personaKey",
      "contentRevisionId",
      "portraitUrl",
      "bodyUrl",
      "fullBodyUrl",
    ],
    "agent artwork source snapshot",
  );
  if (root.schemaVersion !== 1) throw new Error("agent artwork source.schemaVersion must be 1");
  assertString(root.generatedAt, "agent artwork source.generatedAt");
  const agentId = assertString(root.agentId, "agent artwork source.agentId");
  if (!isValidPublicAgentId(agentId)) {
    throw new Error("agent artwork source.agentId is invalid");
  }
  assertString(root.name, "agent artwork source.name");
  assertString(root.personaKey, "agent artwork source.personaKey");
  assertNullableString(root.contentRevisionId, "agent artwork source.contentRevisionId");
  for (const field of ["portraitUrl", "bodyUrl", "fullBodyUrl"] as const) {
    const url = assertNullableString(root[field], `agent artwork source.${field}`);
    if (url !== null && draftImageHash(url) !== null) {
      throw new Error(`agent artwork source.${field} must not reference a private draft image`);
    }
    if (
      url !== null
      && url.startsWith(PUBLIC_AGENT_IMAGE_SOURCE_PREFIX)
      && publishedAgentImageHash(url) === null
    ) {
      throw new Error(`agent artwork source.${field} has invalid published image reference`);
    }
  }
}

export function isPublicAgentProfileSnapshot(value: unknown): value is PublicAgentProfileSnapshot {
  try {
    assertPublicAgentProfileSnapshot(value);
    return true;
  } catch {
    return false;
  }
}

export function isPublicPlayerProfileSnapshot(value: unknown): value is PublicPlayerProfileSnapshot {
  try {
    assertPublicPlayerProfileSnapshot(value);
    return true;
  } catch {
    return false;
  }
}

export function isPublicPlayerHandlePointer(value: unknown): value is PublicPlayerHandlePointerSnapshot {
  try {
    assertPublicPlayerHandlePointer(value);
    return true;
  } catch {
    return false;
  }
}

export function isPublicAgentArtworkSourceSnapshot(
  value: unknown,
): value is PublicAgentArtworkSourceSnapshot {
  try {
    assertPublicAgentArtworkSourceSnapshot(value);
    return true;
  } catch {
    return false;
  }
}
