/**
 * Public agent & user (architect) profile read-projection builders, strict
 * allowlist validators, S3 read-through helpers, and visibility-safe refresh /
 * invalidation primitives.
 *
 * Canonical snapshots are keyed strictly by stable public ID:
 *   - Agent profile:  `agents/by-id/<agentId>.json`
 *   - Agent artwork:  `agents/art-sources/by-id/<agentId>.json` (internal-only)
 *   - Player profile: `players/by-id/<publicId>.json`
 *   - Handle alias:   `players/by-handle/<normalizedHandle>.json` -> `{ publicId }`
 *
 * Every document passes a closed-object allowlist validator before being
 * written to object storage and after being parsed back, guaranteeing that
 * private strategy prompts, drafts, owner-only fields, internal user IDs,
 * emails, wallets, and hidden/unlisted games can never enter the JSON.
 */

import { createHash } from "node:crypto";
import { and, eq, inArray, or } from "drizzle-orm";
import type {
  HouseParticipation,
  ParticipationFilter,
} from "@influence/engine/house-participation";
import { schema, type DrizzleDB } from "../db/index.js";
import { assertPublicPlayerProfileEnvelope } from "../game-mcp/public-player-tool-schema.js";
import { isUuidShapedPublicIdentity } from "../lib/public-player-identity.js";
import { publiclyVisibleAgentContent } from "./agent-content-eligibility.js";
import { draftImageHash } from "./agent-draft-images.js";
import { readAgentTransparentBodies } from "./agent-transparent-bodies.js";
import { publicAccountAwards, publicAgentAwards } from "./awards.js";
import { readHouseParticipation } from "./house-participation.js";
import {
  getPublicPlayerCompetitionFacts,
  getPublicReplayAgentPreviewsByProfileIds,
} from "./public-agent-preview.js";
import {
  assemblePublicAgentProfileData,
  isValidPublicAgentId,
  PUBLIC_AGENT_NOT_FOUND,
  readPublicAgentIdentity,
  type PublicAgentProfileData,
  type PublicAgentProfileEnvelope,
} from "./public-agent-profile.js";
import {
  isImportedSyntheticPlayer,
  parsePublicPlayerIdentifier,
  resolvePublicPlayer,
} from "./public-player-identity.js";
import {
  assemblePublicPlayerProfile,
  PUBLIC_PLAYER_NOT_FOUND,
  type PublicPlayerProfile,
  type PublicPlayerProfileEnvelope,
} from "./public-player-profile.js";
import type {
  ProjectionReadResult,
  PublicProjectionStore,
  PublicSeasonsIndexSnapshot,
} from "./public-read-projections.js";
import { getCurrentPublicSeasonDashboard } from "./season-read-model.js";

const SEASONS_INDEX_KEY = "seasons/index.json";
const MAX_SEASON_PARTICIPANT_REFRESH = 200;

export const PROFILE_PROJECTION_KEYS = {
  agentProfileById: (agentId: string) => `agents/by-id/${agentId}.json`,
  agentArtworkById: (agentId: string) => `agents/art-sources/by-id/${agentId}.json`,
  playerProfileByPublicId: (publicId: string) => `players/by-id/${publicId.toLowerCase()}.json`,
  playerHandlePointer: (handle: string) => `players/by-handle/${handle.toLowerCase()}.json`,
} as const;

export interface PublicAgentProfileSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  agentId: string;
  profile: PublicAgentProfileData;
  recentResultsByGameKind: {
    all: HouseParticipation[];
    influence: HouseParticipation[];
    werewolf: HouseParticipation[];
  };
}

export interface PublicAgentCardEnvelope {
  schemaVersion: 1;
  status: "found";
  profile: {
    name: string;
    avatarUrl: string | null;
    profileHref: string;
    awards: PublicAgentProfileData["awards"];
  };
}

export interface PublicAgentArtworkSourceSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  agentId: string;
  name: string;
  personaKey: string;
  contentRevisionId: string | null;
  portraitUrl: string | null;
  bodyUrl: string | null;
  fullBodyUrl: string | null;
}

export interface PublicPlayerProfileSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  publicId: string;
  profile: PublicPlayerProfile;
  recentResultsByGameKind: {
    all: HouseParticipation[];
    influence: HouseParticipation[];
    werewolf: HouseParticipation[];
  };
}

export interface PublicPlayerHandlePointerSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  handle: string;
  publicId: string;
}

export interface ProfileProjectionReadOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  now?: () => Date;
  store: PublicProjectionStore;
}

export interface ProfileRefreshMutationCounts {
  updatedKeys: string[];
  deletedKeys: string[];
}

function computeEtag(body: string): string {
  const hash = createHash("sha256").update(body, "utf8").digest("hex").slice(0, 32);
  return `"${hash}"`;
}

export function normalizePublicPlayerUuid(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return isUuidShapedPublicIdentity(trimmed) ? trimmed.toLowerCase() : null;
}

export function normalizePublicPlayerHandleKey(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = parsePublicPlayerIdentifier(value);
  return parsed?.kind === "handle" ? parsed.value : null;
}

function sanitizePublicArtworkUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  // Draft images are private owner assets and must never enter a public projection.
  if (draftImageHash(trimmed) !== null) return null;
  return trimmed;
}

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
  const entry = exactObject(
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
    label,
  );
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

  const profile = exactObject(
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
    && fullBodyImageUrl !== `/api/public${profileHref}/art?kind=full-body`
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
  }
}

function isPublicAgentProfileSnapshot(value: unknown): value is PublicAgentProfileSnapshot {
  try {
    assertPublicAgentProfileSnapshot(value);
    return true;
  } catch {
    return false;
  }
}

function isPublicPlayerProfileSnapshot(value: unknown): value is PublicPlayerProfileSnapshot {
  try {
    assertPublicPlayerProfileSnapshot(value);
    return true;
  } catch {
    return false;
  }
}

function isPublicPlayerHandlePointer(value: unknown): value is PublicPlayerHandlePointerSnapshot {
  try {
    assertPublicPlayerHandlePointer(value);
    return true;
  } catch {
    return false;
  }
}

function isPublicAgentArtworkSourceSnapshot(
  value: unknown,
): value is PublicAgentArtworkSourceSnapshot {
  try {
    assertPublicAgentArtworkSourceSnapshot(value);
    return true;
  } catch {
    return false;
  }
}

function isSeasonsIndexSnapshot(value: unknown): value is PublicSeasonsIndexSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.schemaVersion === 1 && Array.isArray(record.seasons);
}

// ---------------------------------------------------------------------------
// Store JSON helpers
// ---------------------------------------------------------------------------

async function readStoreJson<T>(
  store: PublicProjectionStore,
  key: string,
  validate: (parsed: unknown) => parsed is T,
): Promise<T | null> {
  if (store.backend === "disabled") return null;
  try {
    const entry = await store.get(key);
    if (!entry) return null;
    const parsed: unknown = JSON.parse(entry.body);
    return validate(parsed) ? parsed : null;
  } catch (error) {
    console.warn("[public-projections] Profile snapshot read failed; falling back to database", {
      key,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function writeStoreJson(
  store: PublicProjectionStore,
  key: string,
  payload: unknown,
): Promise<{ body: string; etag: string }> {
  const body = JSON.stringify(payload);
  if (store.backend !== "disabled") {
    try {
      const { etag } = await store.put(key, body);
      return { body, etag };
    } catch (error) {
      console.warn("[public-projections] Profile snapshot write failed; continuing with live response", {
        key,
        backend: store.backend,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { body, etag: computeEtag(body) };
}

async function deleteStoreKeyBestEffort(
  store: PublicProjectionStore,
  key: string,
): Promise<void> {
  if (store.backend === "disabled") return;
  try {
    await store.delete(key);
  } catch {
    // Best-effort cleanup of stale pointer.
  }
}

// ---------------------------------------------------------------------------
// Builders (PostgreSQL -> canonical allowlisted JSON snapshot)
// ---------------------------------------------------------------------------

export async function buildPublicAgentProfileSnapshot(
  db: DrizzleDB,
  agentId: string,
  now = new Date(),
): Promise<PublicAgentProfileSnapshot | null> {
  if (!isValidPublicAgentId(agentId)) return null;
  const identity = await readPublicAgentIdentity(db, agentId);
  if (!identity) return null;
  const preview = (await getPublicReplayAgentPreviewsByProfileIds(db, [agentId])).get(agentId);
  if (!preview?.profileHref) return null;

  const history = { agentProfileId: agentId, publicOnly: true, limit: 20 };
  const [awards, allHistory, influenceHistory, werewolfHistory] = await Promise.all([
    publicAgentAwards(db, agentId),
    readHouseParticipation(db, identity.ownerId, { ...history, gameKind: "all" }),
    readHouseParticipation(db, identity.ownerId, { ...history, gameKind: "influence" }),
    readHouseParticipation(db, identity.ownerId, { ...history, gameKind: "werewolf" }),
  ]);

  const profile = assemblePublicAgentProfileData({
    id: agentId,
    preview: { ...preview, profileHref: preview.profileHref },
    fullBodyReferenceUrl: identity.fullBodyReferenceUrl,
    awards,
    recentResults: allHistory,
    werewolfHistory,
  });

  const snapshot: PublicAgentProfileSnapshot = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    agentId,
    profile,
    recentResultsByGameKind: {
      all: allHistory,
      influence: influenceHistory,
      werewolf: werewolfHistory,
    },
  };
  assertPublicAgentProfileSnapshot(snapshot);
  return snapshot;
}

export async function buildPublicAgentArtworkSourceSnapshot(
  db: DrizzleDB,
  agentId: string,
  now = new Date(),
): Promise<PublicAgentArtworkSourceSnapshot | null> {
  if (!isValidPublicAgentId(agentId)) return null;
  const [row] = await db
    .select({
      profile: schema.agentProfiles,
      wallet: schema.users.walletAddress,
    })
    .from(schema.agentProfiles)
    .innerJoin(schema.users, eq(schema.agentProfiles.userId, schema.users.id))
    .where(and(eq(schema.agentProfiles.id, agentId), publiclyVisibleAgentContent()))
    .limit(1);

  if (!row || isImportedSyntheticPlayer(row.wallet)) return null;
  const profile = row.profile;
  const transparent = (await readAgentTransparentBodies(db, [profile])).get(agentId) ?? null;

  const snapshot: PublicAgentArtworkSourceSnapshot = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    agentId,
    name: profile.name,
    personaKey: profile.personaKey ?? "",
    contentRevisionId: profile.contentRevisionId,
    portraitUrl: sanitizePublicArtworkUrl(profile.avatarUrl),
    bodyUrl: sanitizePublicArtworkUrl(transparent),
    fullBodyUrl: sanitizePublicArtworkUrl(transparent ?? profile.fullBodyReferenceUrl),
  };
  assertPublicAgentArtworkSourceSnapshot(snapshot);
  return snapshot;
}

export async function buildPublicPlayerProfileSnapshot(
  db: DrizzleDB,
  identifier: string,
  now = new Date(),
): Promise<PublicPlayerProfileSnapshot | null> {
  const player = await resolvePublicPlayer(db, identifier);
  if (!player) return null;

  const [
    competition,
    currentSeasonDashboard,
    allRecentResults,
    influenceRecentResults,
    recentWerewolfResults,
    awards,
  ] = await Promise.all([
    getPublicPlayerCompetitionFacts(db, player.internalUserId),
    getCurrentPublicSeasonDashboard(db),
    readHouseParticipation(db, player.internalUserId, {
      publicOnly: true,
      gameKind: "all",
      limit: 5,
    }),
    readHouseParticipation(db, player.internalUserId, {
      publicOnly: true,
      gameKind: "influence",
      limit: 5,
    }),
    readHouseParticipation(db, player.internalUserId, {
      publicOnly: true,
      gameKind: "werewolf",
      limit: 20,
    }),
    publicAccountAwards(db, player.internalUserId),
  ]);

  const profile = assemblePublicPlayerProfile({
    player,
    competition,
    currentSeasonDashboard,
    recentResults: allRecentResults,
    recentWerewolfResults,
    awards,
  });

  const snapshot: PublicPlayerProfileSnapshot = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    publicId: player.identity.publicId.toLowerCase(),
    profile,
    recentResultsByGameKind: {
      all: allRecentResults,
      influence: influenceRecentResults,
      werewolf: recentWerewolfResults.slice(0, 5),
    },
  };
  assertPublicPlayerProfileSnapshot(snapshot);
  return snapshot;
}

// ---------------------------------------------------------------------------
// Read-through helpers (0 DB queries on hit; deferred wake + backfill on miss)
// ---------------------------------------------------------------------------

function projectAgentEnvelope(
  snapshot: PublicAgentProfileSnapshot,
  gameKind: ParticipationFilter,
): PublicAgentProfileEnvelope {
  return {
    schemaVersion: 1,
    status: "found",
    profile: {
      ...snapshot.profile,
      recentResults: snapshot.recentResultsByGameKind[gameKind],
    },
  };
}

function projectPlayerEnvelope(
  snapshot: PublicPlayerProfileSnapshot,
  gameKind: ParticipationFilter,
): PublicPlayerProfileEnvelope {
  return {
    schemaVersion: 1,
    status: "found",
    profile: {
      ...snapshot.profile,
      recentResults: snapshot.recentResultsByGameKind[gameKind],
    },
  };
}

function expectedCurrentSeasonFromIndex(
  index: PublicSeasonsIndexSnapshot,
): { slug: string; name: string; status: "active" | "closing" | "final" } | null {
  const selected =
    index.seasons.find((s) => s.status === "active")
    ?? index.seasons.find((s) => s.status === "closing")
    ?? index.seasons.find((s) => s.status === "final")
    ?? null;
  if (!selected) return null;
  return {
    slug: selected.slug,
    name: selected.name,
    status: selected.status,
  };
}

function isPlayerSnapshotStaleForSeasonIndex(
  snapshot: PublicPlayerProfileSnapshot,
  seasonsIndex: PublicSeasonsIndexSnapshot | null,
): boolean {
  if (!seasonsIndex) return false;
  const expected = expectedCurrentSeasonFromIndex(seasonsIndex);
  const actual = snapshot.profile.currentSeason?.season ?? null;
  if (expected === null && actual === null) return false;
  if (expected === null || actual === null) return true;
  return (
    expected.slug !== actual.slug
    || expected.name !== actual.name
    || expected.status !== actual.status
  );
}

export async function readPublicAgentProfileSnapshot(
  db: DrizzleDB,
  agentId: string,
  gameKind: ParticipationFilter = "all",
  options: ProfileProjectionReadOptions,
): Promise<ProjectionReadResult<PublicAgentProfileEnvelope>> {
  const { store } = options;
  if (!isValidPublicAgentId(agentId)) {
    const body = JSON.stringify(PUBLIC_AGENT_NOT_FOUND);
    return {
      data: PUBLIC_AGENT_NOT_FOUND,
      body,
      etag: computeEtag(body),
      source: "miss",
      dbState: "bypassed",
      cacheablePublic: false,
    };
  }

  const key = PROFILE_PROJECTION_KEYS.agentProfileById(agentId);
  const cached = await readStoreJson(store, key, isPublicAgentProfileSnapshot);
  if (cached) {
    const envelope = projectAgentEnvelope(cached, gameKind);
    const body = JSON.stringify(envelope);
    return {
      data: envelope,
      body,
      etag: computeEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: false,
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  const built = await buildPublicAgentProfileSnapshot(db, agentId, now);
  if (!built) {
    const body = JSON.stringify(PUBLIC_AGENT_NOT_FOUND);
    return {
      data: PUBLIC_AGENT_NOT_FOUND,
      body,
      etag: computeEtag(body),
      source: "miss",
      dbState,
      cacheablePublic: false,
    };
  }

  if (store.backend !== "disabled") {
    const artwork = await buildPublicAgentArtworkSourceSnapshot(db, agentId, now);
    await Promise.all([
      writeStoreJson(store, key, built),
      artwork
        ? writeStoreJson(store, PROFILE_PROJECTION_KEYS.agentArtworkById(agentId), artwork)
        : Promise.resolve(),
    ]);
  }

  const envelope = projectAgentEnvelope(built, gameKind);
  const body = JSON.stringify(envelope);
  return {
    data: envelope,
    body,
    etag: computeEtag(body),
    source: "miss",
    dbState,
    cacheablePublic: false,
  };
}

export async function readPublicAgentCardSnapshot(
  db: DrizzleDB,
  agentId: string,
  options: ProfileProjectionReadOptions,
): Promise<ProjectionReadResult<PublicAgentCardEnvelope | null>> {
  const { store } = options;
  if (!isValidPublicAgentId(agentId)) {
    return {
      data: null,
      body: "",
      etag: computeEtag(""),
      source: "miss",
      dbState: "bypassed",
      cacheablePublic: false,
    };
  }

  const key = PROFILE_PROJECTION_KEYS.agentProfileById(agentId);
  const cached = await readStoreJson(store, key, isPublicAgentProfileSnapshot);
  if (cached) {
    const card: PublicAgentCardEnvelope = {
      schemaVersion: 1,
      status: "found",
      profile: {
        name: cached.profile.name,
        avatarUrl: cached.profile.avatarUrl,
        profileHref: cached.profile.profileHref,
        awards: cached.profile.awards,
      },
    };
    const body = JSON.stringify(card);
    return {
      data: card,
      body,
      etag: computeEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: false,
    };
  }

  if (store.backend !== "disabled") {
    const full = await readPublicAgentProfileSnapshot(db, agentId, "all", options);
    if (full.data.status !== "found") {
      return {
        data: null,
        body: "",
        etag: computeEtag(""),
        source: full.source,
        dbState: full.dbState,
        cacheablePublic: false,
      };
    }
    const card: PublicAgentCardEnvelope = {
      schemaVersion: 1,
      status: "found",
      profile: {
        name: full.data.profile.name,
        avatarUrl: full.data.profile.avatarUrl,
        profileHref: full.data.profile.profileHref,
        awards: full.data.profile.awards,
      },
    };
    const body = JSON.stringify(card);
    return {
      data: card,
      body,
      etag: computeEtag(body),
      source: full.source,
      dbState: full.dbState,
      cacheablePublic: false,
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const row = await readPublicAgentIdentity(db, agentId);
  if (!row) {
    return {
      data: null,
      body: "",
      etag: computeEtag(""),
      source: "miss",
      dbState,
      cacheablePublic: false,
    };
  }
  const card: PublicAgentCardEnvelope = {
    schemaVersion: 1,
    status: "found",
    profile: {
      name: row.name,
      avatarUrl: row.avatarUrl,
      profileHref: `/agents/${encodeURIComponent(agentId)}`,
      awards: await publicAgentAwards(db, agentId),
    },
  };
  const body = JSON.stringify(card);
  return {
    data: card,
    body,
    etag: computeEtag(body),
    source: "miss",
    dbState,
    cacheablePublic: false,
  };
}

export async function tryReadPublicAgentArtworkSource(
  agentId: string,
  store: PublicProjectionStore,
): Promise<PublicAgentArtworkSourceSnapshot | null> {
  if (!isValidPublicAgentId(agentId)) return null;
  return readStoreJson(
    store,
    PROFILE_PROJECTION_KEYS.agentArtworkById(agentId),
    isPublicAgentArtworkSourceSnapshot,
  );
}

export async function backfillPublicAgentArtworkSource(
  store: PublicProjectionStore,
  snapshot: PublicAgentArtworkSourceSnapshot,
): Promise<void> {
  if (store.backend === "disabled") return;
  assertPublicAgentArtworkSourceSnapshot(snapshot);
  await writeStoreJson(
    store,
    PROFILE_PROJECTION_KEYS.agentArtworkById(snapshot.agentId),
    snapshot,
  );
}

export async function readPublicPlayerProfileSnapshot(
  db: DrizzleDB,
  identifier: string,
  gameKind: ParticipationFilter = "all",
  options: ProfileProjectionReadOptions,
): Promise<ProjectionReadResult<PublicPlayerProfileEnvelope>> {
  const { store } = options;
  const parsed = parsePublicPlayerIdentifier(identifier);
  if (!parsed) {
    const body = JSON.stringify(PUBLIC_PLAYER_NOT_FOUND);
    return {
      data: PUBLIC_PLAYER_NOT_FOUND,
      body,
      etag: computeEtag(body),
      source: "miss",
      dbState: "bypassed",
      cacheablePublic: false,
    };
  }

  let cached: PublicPlayerProfileSnapshot | null = null;
  let seasonsIndex: PublicSeasonsIndexSnapshot | null = null;

  if (store.backend !== "disabled") {
    if (parsed.kind === "public_id") {
      const publicId = parsed.value.toLowerCase();
      [cached, seasonsIndex] = await Promise.all([
        readStoreJson(
          store,
          PROFILE_PROJECTION_KEYS.playerProfileByPublicId(publicId),
          isPublicPlayerProfileSnapshot,
        ),
        readStoreJson(store, SEASONS_INDEX_KEY, isSeasonsIndexSnapshot),
      ]);
    } else {
      const handleKey = PROFILE_PROJECTION_KEYS.playerHandlePointer(parsed.value);
      const pointer = await readStoreJson(store, handleKey, isPublicPlayerHandlePointer);
      if (pointer && pointer.handle === parsed.value) {
        const [candidate, index] = await Promise.all([
          readStoreJson(
            store,
            PROFILE_PROJECTION_KEYS.playerProfileByPublicId(pointer.publicId),
            isPublicPlayerProfileSnapshot,
          ),
          readStoreJson(store, SEASONS_INDEX_KEY, isSeasonsIndexSnapshot),
        ]);
        if (candidate && candidate.profile.identity.handle === parsed.value) {
          cached = candidate;
          seasonsIndex = index;
        } else {
          // Stale pointer (user renamed or became hidden); purge pointer and fall back to DB.
          await deleteStoreKeyBestEffort(store, handleKey);
        }
      }
    }
  }

  if (cached && !isPlayerSnapshotStaleForSeasonIndex(cached, seasonsIndex)) {
    const envelope = projectPlayerEnvelope(cached, gameKind);
    const body = JSON.stringify(envelope);
    return {
      data: envelope,
      body,
      etag: computeEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: false,
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  const built = await buildPublicPlayerProfileSnapshot(db, identifier, now);
  if (!built) {
    const body = JSON.stringify(PUBLIC_PLAYER_NOT_FOUND);
    return {
      data: PUBLIC_PLAYER_NOT_FOUND,
      body,
      etag: computeEtag(body),
      source: "miss",
      dbState,
      cacheablePublic: false,
    };
  }

  if (store.backend !== "disabled") {
    const writes: Array<Promise<unknown>> = [
      writeStoreJson(
        store,
        PROFILE_PROJECTION_KEYS.playerProfileByPublicId(built.publicId),
        built,
      ),
    ];
    const currentHandle = normalizePublicPlayerHandleKey(built.profile.identity.handle);
    if (currentHandle) {
      const pointer: PublicPlayerHandlePointerSnapshot = {
        schemaVersion: 1,
        generatedAt: built.generatedAt,
        handle: currentHandle,
        publicId: built.publicId,
      };
      assertPublicPlayerHandlePointer(pointer);
      writes.push(
        writeStoreJson(store, PROFILE_PROJECTION_KEYS.playerHandlePointer(currentHandle), pointer),
      );
    }
    await Promise.all(writes);
  }

  const envelope = projectPlayerEnvelope(built, gameKind);
  const body = JSON.stringify(envelope);
  return {
    data: envelope,
    body,
    etag: computeEtag(body),
    source: "miss",
    dbState,
    cacheablePublic: false,
  };
}

// ---------------------------------------------------------------------------
// Participant discovery & targeted refresh / purge helpers
// ---------------------------------------------------------------------------

export async function resolveGameProfileParticipants(
  db: DrizzleDB,
  gameId: string,
): Promise<{ agentIds: string[]; userIds: string[] }> {
  const agentIdSet = new Set<string>();
  const userIdSet = new Set<string>();

  const [gamePlayers, receipts, werewolfOpening] = await Promise.all([
    db
      .select({
        userId: schema.gamePlayers.userId,
        agentProfileId: schema.gamePlayers.agentProfileId,
      })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, gameId)),
    db
      .select({
        ownerId: schema.competitionReceipts.ownerId,
        agentProfileId: schema.competitionReceipts.agentProfileId,
      })
      .from(schema.competitionReceipts)
      .where(eq(schema.competitionReceipts.gameId, gameId)),
    db
      .select({ event: schema.werewolfEvents.event })
      .from(schema.werewolfEvents)
      .where(
        and(
          eq(schema.werewolfEvents.gameId, gameId),
          eq(schema.werewolfEvents.sequence, 1),
        ),
      )
      .limit(1),
  ]);

  for (const row of gamePlayers) {
    if (row.userId) userIdSet.add(row.userId);
    if (row.agentProfileId) agentIdSet.add(row.agentProfileId);
  }
  for (const row of receipts) {
    if (row.ownerId) userIdSet.add(row.ownerId);
    if (row.agentProfileId) agentIdSet.add(row.agentProfileId);
  }

  const opening = werewolfOpening[0]?.event;
  if (opening?.type === "werewolf.started" && Array.isArray(opening.payload?.players)) {
    for (const player of opening.payload.players) {
      if (typeof player.agentProfileId === "string" && player.agentProfileId) {
        agentIdSet.add(player.agentProfileId);
      }
    }
  }

  if (agentIdSet.size > 0) {
    const owners = await db
      .select({ userId: schema.agentProfiles.userId })
      .from(schema.agentProfiles)
      .where(inArray(schema.agentProfiles.id, [...agentIdSet]));
    for (const row of owners) {
      if (row.userId) userIdSet.add(row.userId);
    }
  }

  return {
    agentIds: [...agentIdSet].sort(),
    userIds: [...userIdSet].sort(),
  };
}

export async function resolveSeasonProfileParticipants(
  db: DrizzleDB,
  seasonId: string,
): Promise<{ agentIds: string[]; userIds: string[] }> {
  const [honors, awards, receipts] = await Promise.all([
    db
      .select({
        agentChampionAgentProfileId: schema.seasonHonors.agentChampionAgentProfileId,
        agentChampionOwnerId: schema.seasonHonors.agentChampionOwnerId,
        architectChampionOwnerId: schema.seasonHonors.architectChampionOwnerId,
      })
      .from(schema.seasonHonors)
      .where(eq(schema.seasonHonors.seasonId, seasonId)),
    db
      .select({
        agentId: schema.awardGrants.agentId,
        accountId: schema.awardGrants.accountId,
      })
      .from(schema.awardGrants)
      .where(eq(schema.awardGrants.sourceSeasonId, seasonId))
      .limit(MAX_SEASON_PARTICIPANT_REFRESH),
    db
      .selectDistinct({
        ownerId: schema.competitionReceipts.ownerId,
        agentProfileId: schema.competitionReceipts.agentProfileId,
      })
      .from(schema.competitionReceipts)
      .where(eq(schema.competitionReceipts.seasonId, seasonId))
      .limit(MAX_SEASON_PARTICIPANT_REFRESH),
  ]);

  const agentIdSet = new Set<string>();
  const userIdSet = new Set<string>();

  for (const honor of honors) {
    if (honor.agentChampionAgentProfileId) agentIdSet.add(honor.agentChampionAgentProfileId);
    if (honor.agentChampionOwnerId) userIdSet.add(honor.agentChampionOwnerId);
    if (honor.architectChampionOwnerId) userIdSet.add(honor.architectChampionOwnerId);
  }
  for (const award of awards) {
    if (award.agentId) agentIdSet.add(award.agentId);
    if (award.accountId) userIdSet.add(award.accountId);
  }
  for (const receipt of receipts) {
    if (receipt.agentProfileId) agentIdSet.add(receipt.agentProfileId);
    if (receipt.ownerId) userIdSet.add(receipt.ownerId);
  }

  if (agentIdSet.size > 0) {
    const owners = await db
      .select({ userId: schema.agentProfiles.userId })
      .from(schema.agentProfiles)
      .where(inArray(schema.agentProfiles.id, [...agentIdSet]));
    for (const row of owners) {
      if (row.userId) userIdSet.add(row.userId);
    }
  }

  return {
    agentIds: [...agentIdSet].slice(0, MAX_SEASON_PARTICIPANT_REFRESH).sort(),
    userIds: [...userIdSet].slice(0, MAX_SEASON_PARTICIPANT_REFRESH).sort(),
  };
}

export async function refreshAgentProfileProjection(
  db: DrizzleDB,
  store: PublicProjectionStore,
  agentId: string,
  now: Date,
  options: { purgeFirst?: boolean } = {},
): Promise<ProfileRefreshMutationCounts> {
  const updatedKeys: string[] = [];
  const deletedKeys: string[] = [];
  if (!isValidPublicAgentId(agentId)) return { updatedKeys, deletedKeys };

  const agentKey = PROFILE_PROJECTION_KEYS.agentProfileById(agentId);
  const artKey = PROFILE_PROJECTION_KEYS.agentArtworkById(agentId);

  if (options.purgeFirst) {
    await Promise.all([store.delete(agentKey), store.delete(artKey)]);
    deletedKeys.push(agentKey, artKey);
  }

  const [snapshot, artwork] = await Promise.all([
    buildPublicAgentProfileSnapshot(db, agentId, now),
    buildPublicAgentArtworkSourceSnapshot(db, agentId, now),
  ]);

  if (snapshot) {
    await store.put(agentKey, JSON.stringify(snapshot));
    updatedKeys.push(agentKey);
    if (artwork) {
      await store.put(artKey, JSON.stringify(artwork));
      updatedKeys.push(artKey);
    } else if (!options.purgeFirst) {
      await store.delete(artKey);
      deletedKeys.push(artKey);
    }
  } else if (!options.purgeFirst) {
    await Promise.all([store.delete(agentKey), store.delete(artKey)]);
    deletedKeys.push(agentKey, artKey);
  }

  return { updatedKeys, deletedKeys };
}

export async function refreshPlayerProfileProjection(
  db: DrizzleDB,
  store: PublicProjectionStore,
  target: {
    userId?: string | null;
    userPublicId?: string | null;
    previousHandle?: string | null;
  },
  now: Date,
  options: { purgeFirst?: boolean } = {},
): Promise<
  ProfileRefreshMutationCounts & {
    resolvedUserId: string | null;
    resolvedPublicId: string | null;
    isPubliclyVisible: boolean;
  }
> {
  const updatedKeys: string[] = [];
  const deletedKeys: string[] = [];
  const deletedSet = new Set<string>();
  const delOnce = async (key: string) => {
    if (deletedSet.has(key)) return;
    await store.delete(key);
    deletedSet.add(key);
    deletedKeys.push(key);
  };

  const prevHandle = normalizePublicPlayerHandleKey(target.previousHandle);
  const knownPublicId = normalizePublicPlayerUuid(target.userPublicId);

  if (options.purgeFirst) {
    if (knownPublicId) {
      await delOnce(PROFILE_PROJECTION_KEYS.playerProfileByPublicId(knownPublicId));
    }
    if (prevHandle) {
      await delOnce(PROFILE_PROJECTION_KEYS.playerHandlePointer(prevHandle));
    }
  }

  let user: {
    id: string;
    publicId: string;
    handle: string | null;
    deletedAt: string | null;
    walletAddress: string | null;
  } | undefined;

  if (target.userId || knownPublicId) {
    const predicate = target.userId && knownPublicId
      ? or(eq(schema.users.id, target.userId), eq(schema.users.publicId, knownPublicId))
      : target.userId
        ? eq(schema.users.id, target.userId)
        : eq(schema.users.publicId, knownPublicId!);
    [user] = await db
      .select({
        id: schema.users.id,
        publicId: schema.users.publicId,
        handle: schema.users.handle,
        deletedAt: schema.users.deletedAt,
        walletAddress: schema.users.walletAddress,
      })
      .from(schema.users)
      .where(predicate)
      .limit(1);
  }

  const resolvedPublicId = user ? user.publicId.toLowerCase() : knownPublicId;
  const isVisible = Boolean(
    user && !user.deletedAt && !isImportedSyntheticPlayer(user.walletAddress),
  );
  const currentHandle = isVisible ? normalizePublicPlayerHandleKey(user?.handle) : null;

  if (prevHandle && prevHandle !== currentHandle) {
    await delOnce(PROFILE_PROJECTION_KEYS.playerHandlePointer(prevHandle));
  }

  if (isVisible && resolvedPublicId) {
    const snapshot = await buildPublicPlayerProfileSnapshot(db, resolvedPublicId, now);
    if (snapshot) {
      const profileKey = PROFILE_PROJECTION_KEYS.playerProfileByPublicId(resolvedPublicId);
      await store.put(profileKey, JSON.stringify(snapshot));
      updatedKeys.push(profileKey);
      if (currentHandle) {
        const pointer: PublicPlayerHandlePointerSnapshot = {
          schemaVersion: 1,
          generatedAt: snapshot.generatedAt,
          handle: currentHandle,
          publicId: resolvedPublicId,
        };
        assertPublicPlayerHandlePointer(pointer);
        const handleKey = PROFILE_PROJECTION_KEYS.playerHandlePointer(currentHandle);
        await store.put(handleKey, JSON.stringify(pointer));
        updatedKeys.push(handleKey);
      }
      return {
        updatedKeys,
        deletedKeys,
        resolvedUserId: user!.id,
        resolvedPublicId,
        isPubliclyVisible: true,
      };
    }
  }

  if (resolvedPublicId) {
    await delOnce(PROFILE_PROJECTION_KEYS.playerProfileByPublicId(resolvedPublicId));
  }
  const dbHandle = normalizePublicPlayerHandleKey(user?.handle);
  if (dbHandle) {
    await delOnce(PROFILE_PROJECTION_KEYS.playerHandlePointer(dbHandle));
  }

  return {
    updatedKeys,
    deletedKeys,
    resolvedUserId: user?.id ?? target.userId ?? null,
    resolvedPublicId,
    isPubliclyVisible: false,
  };
}
