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
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type {
  HouseParticipation,
  ParticipationFilter,
} from "@influence/engine/house-participation";
import { schema, type DrizzleDB } from "../db/index.js";
import { assertPublicPlayerProfileEnvelope } from "../game-mcp/public-player-tool-schema.js";
import { isUuidShapedPublicIdentity } from "../lib/public-player-identity.js";
import { publiclyVisibleAgentContent } from "./agent-content-eligibility.js";
import {
  draftImageHash,
  PUBLIC_AGENT_IMAGE_SOURCE_PREFIX,
  publishedAgentImageHash,
  readPublishedAgentImages,
  resolvePublicArtworkUrl,
} from "./agent-draft-images.js";
import { readAgentTransparentArtwork } from "./agent-transparent-bodies.js";
import { publicAccountAwards, publicAgentAwards } from "./awards.js";
import {
  readHouseParticipation,
  readHouseParticipationInTransaction,
  readPublicHouseParticipationAllWithCursors,
  readPublicHouseParticipationAllWithCursorsInTransaction,
  slicePublicHouseParticipationEntries,
  type HistoryCursor,
  type PublicParticipationEntryWithCursor,
} from "./house-participation.js";
import {
  getPublicPlayerCompetitionFacts,
  getPublicReplayAgentPreviewsByProfileIds,
} from "./public-agent-preview.js";
import {
  agentArtworkCachePrefix,
  isCanonicalPublicAgentFullBodyPath,
  isPublicPrivatePayloadPointer,
  publicAgentImagePointerKey,
} from "./public-agent-artwork.js";
import {
  assemblePublicAgentProfileData,
  isValidPublicAgentId,
  PUBLIC_AGENT_NOT_FOUND,
  readPublicAgentIdentity,
  readPublicAgentImpressions,
  type PublicAgentProfileData,
  type PublicAgentProfileEnvelope,
} from "./public-agent-profile.js";
import {
  isImportedSyntheticPlayer,
  parsePublicPlayerIdentifier,
  resolvePublicPlayer,
  type PublicPlayerIdentityRef,
} from "./public-player-identity.js";
import {
  assemblePublicPlayerProfile,
  projectPlayerCurrentSeason,
  PUBLIC_PLAYER_NOT_FOUND,
  type PublicPlayerProfile,
  type PublicPlayerProfileEnvelope,
} from "./public-player-profile.js";
import type {
  ProjectionReadResult,
  PublicProjectionStore,
  PublicSeasonBundleSnapshot,
  PublicSeasonsIndexSnapshot,
} from "./public-read-projections.js";
import { getCurrentPublicSeasonDashboard } from "./season-read-model.js";

const SEASONS_INDEX_KEY = "seasons/index.json";
const SEASONS_DEFAULT_BUNDLE_KEY = "seasons/default-bundle.json";
const MAX_SEASON_PARTICIPANT_REFRESH = 200;

type ProfileProjectionTx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];
type ProfileProjectionReadDB = DrizzleDB | ProfileProjectionTx;

/**
 * Serializes all PostgreSQL-backed profile snapshot builds, backfills, refreshes,
 * and visibility purges for a single entity across processes/Lambdas.
 *
 * Ordinary S3 cache hits never enter this lock and never touch PostgreSQL.
 * Cache-miss backfills and post-commit mutation refreshes share the same
 * per-entity lock so an older reader or delayed background refresh can never
 * overwrite a completed visibility transition (archive, moderation rejection,
 * account deletion, or handle rename).
 */
async function withProfileProjectionLock<T>(
  db: DrizzleDB,
  scope: "agent" | "player",
  entityId: string,
  fn: (tx: ProfileProjectionTx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('public-profile-projection'), hashtext(${`${scope}:${entityId}`}))`,
    );
    return fn(tx);
  });
}

export const PROFILE_PROJECTION_KEYS = {
  agentProfileById: (agentId: string) => `agents/by-id/${agentId}.json`,
  agentArtworkById: (agentId: string) => `agents/art-sources/by-id/${agentId}.json`,
  agentArtworkCachePrefix: (agentId: string) => agentArtworkCachePrefix(agentId),
  playerProfileByPublicId: (publicId: string) => `players/by-id/${publicId.toLowerCase()}.json`,
  playerHistoryByPublicId: (publicId: string) => `players/history/${publicId.toLowerCase()}.json`,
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

export interface PublicPlayerHistoryPageData {
  items: HouseParticipation[];
  nextCursor: string | null;
}

export interface PublicPlayerHistorySnapshot {
  schemaVersion: 1;
  generatedAt: string;
  publicId: string;
  identity: PublicPlayerIdentityRef;
  pagesByGameKind: {
    all: PublicPlayerHistoryPageData;
    influence: PublicPlayerHistoryPageData;
    werewolf: PublicPlayerHistoryPageData;
  };
  allEntries?: PublicParticipationEntryWithCursor[];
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

async function warmPublicAgentImagePointers(
  store: PublicProjectionStore,
  pointers: ReadonlyMap<string, typeof schema.agentContentAssets.$inferSelect["bytes"]>,
  now: Date,
): Promise<void> {
  if (store.backend === "disabled" || pointers.size === 0) return;
  await Promise.all(
    Array.from(pointers.entries(), async ([hash, payload]) => {
      if (!isPublicPrivatePayloadPointer(payload)) return;
      await writeStoreJson(store, publicAgentImagePointerKey(hash), {
        schemaVersion: 1,
        generatedAt: now.toISOString(),
        payload,
      });
    }),
  );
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

function isSeasonDefaultBundleSnapshot(value: unknown): value is PublicSeasonBundleSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    record.schemaVersion !== 2
    || typeof record.generatedAt !== "string"
    || !Array.isArray(record.seasons)
  ) {
    return false;
  }
  if (record.dashboard === null) return true;
  if (!record.dashboard || typeof record.dashboard !== "object" || Array.isArray(record.dashboard)) {
    return false;
  }
  const dashboard = record.dashboard as Record<string, unknown>;
  return (
    Boolean(dashboard.season && typeof dashboard.season === "object" && !Array.isArray(dashboard.season))
    && Array.isArray(dashboard.architectStandings)
  );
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

async function deleteHandlePointerIfOwned(
  store: PublicProjectionStore,
  handle: string,
  expectedPublicId: string | null,
  del: (key: string) => Promise<void>,
): Promise<void> {
  const handleKey = PROFILE_PROJECTION_KEYS.playerHandlePointer(handle);
  if (expectedPublicId) {
    const existing = await readStoreJson(store, handleKey, isPublicPlayerHandlePointer);
    if (existing && existing.publicId !== expectedPublicId) {
      return;
    }
  }
  await del(handleKey);
}

// ---------------------------------------------------------------------------
// Builders (PostgreSQL -> canonical allowlisted JSON snapshot)
// ---------------------------------------------------------------------------

async function buildPublicAgentProfileSnapshotInternal(
  db: ProfileProjectionReadDB,
  agentId: string,
  now: Date,
  inTransaction: boolean,
): Promise<PublicAgentProfileSnapshot | null> {
  if (!isValidPublicAgentId(agentId)) return null;
  const identity = await readPublicAgentIdentity(db, agentId);
  if (!identity) return null;
  const preview = (await getPublicReplayAgentPreviewsByProfileIds(db, [agentId])).get(agentId);
  if (!preview?.profileHref) return null;

  const history = { agentProfileId: agentId, publicOnly: true, limit: 20 };
  const readHistory = (gameKind: ParticipationFilter) =>
    inTransaction
      ? readHouseParticipationInTransaction(db, identity.ownerId, { ...history, gameKind })
      : readHouseParticipation(db as DrizzleDB, identity.ownerId, { ...history, gameKind });

  const [awards, allHistory, influenceHistory, werewolfHistory, publicImpressions] = await Promise.all([
    publicAgentAwards(db, agentId),
    readHistory("all"),
    readHistory("influence"),
    readHistory("werewolf"),
    readPublicAgentImpressions(db, agentId),
  ]);

  const profile = assemblePublicAgentProfileData({
    id: agentId,
    preview: { ...preview, profileHref: preview.profileHref },
    fullBodyReferenceUrl: identity.fullBodyReferenceUrl,
    fullBodyVersion: identity.fullBodyVersion,
    awards,
    recentResults: allHistory,
    werewolfHistory,
    publicImpressions,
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

export async function buildPublicAgentProfileSnapshot(
  db: DrizzleDB,
  agentId: string,
  now = new Date(),
): Promise<PublicAgentProfileSnapshot | null> {
  return buildPublicAgentProfileSnapshotInternal(db, agentId, now, false);
}

async function buildPublicAgentArtworkSourceWithPointers(
  db: Pick<DrizzleDB, "select">,
  agentId: string,
  now = new Date(),
): Promise<{
  snapshot: PublicAgentArtworkSourceSnapshot;
  publicImagePointers: Map<string, typeof schema.agentContentAssets.$inferSelect["bytes"]>;
} | null> {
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
  const artwork = (await readAgentTransparentArtwork(db, [profile])).get(agentId);
  const transparent = artwork?.bodyUrl ?? null;
  const rawPortrait = artwork?.avatarUrl ?? profile.avatarUrl;
  const rawFullBody = transparent ?? profile.fullBodyReferenceUrl;
  const publishedImages = await readPublishedAgentImages(db, [
    rawPortrait,
    transparent,
    rawFullBody,
  ]);

  const snapshot: PublicAgentArtworkSourceSnapshot = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    agentId,
    name: profile.name,
    personaKey: profile.personaKey ?? "",
    contentRevisionId: profile.contentRevisionId,
    portraitUrl: resolvePublicArtworkUrl(rawPortrait, publishedImages),
    bodyUrl: resolvePublicArtworkUrl(transparent, publishedImages),
    fullBodyUrl: resolvePublicArtworkUrl(rawFullBody, publishedImages),
  };
  assertPublicAgentArtworkSourceSnapshot(snapshot);
  return { snapshot, publicImagePointers: publishedImages };
}

export async function buildPublicAgentArtworkSourceSnapshot(
  db: Pick<DrizzleDB, "select">,
  agentId: string,
  now = new Date(),
): Promise<PublicAgentArtworkSourceSnapshot | null> {
  return (await buildPublicAgentArtworkSourceWithPointers(db, agentId, now))?.snapshot ?? null;
}

async function buildPublicPlayerProfileSnapshotInternal(
  db: ProfileProjectionReadDB,
  identifier: string,
  now: Date,
  inTransaction: boolean,
): Promise<PublicPlayerProfileSnapshot | null> {
  const player = await resolvePublicPlayer(db, identifier);
  if (!player) return null;

  const readHistory = (gameKind: ParticipationFilter, limit: number) =>
    inTransaction
      ? readHouseParticipationInTransaction(db, player.internalUserId, { publicOnly: true, gameKind, limit })
      : readHouseParticipation(db as DrizzleDB, player.internalUserId, { publicOnly: true, gameKind, limit });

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
    readHistory("all", 5),
    readHistory("influence", 5),
    readHistory("werewolf", 20),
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

function isPublicPlayerHistoryPageData(value: unknown): value is PublicPlayerHistoryPageData {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const keys = Object.keys(r);
  if (keys.length !== 2 || !keys.includes("items") || !keys.includes("nextCursor")) return false;
  return (
    Array.isArray(r.items)
    && (r.nextCursor === null || typeof r.nextCursor === "string")
  );
}

function isPublicPlayerHistorySnapshot(value: unknown): value is PublicPlayerHistorySnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (
    r.schemaVersion !== 1
    || typeof r.generatedAt !== "string"
    || typeof r.publicId !== "string"
    || !isUuidShapedPublicIdentity(r.publicId)
    || !r.identity
    || typeof r.identity !== "object"
    || Array.isArray(r.identity)
    || !r.pagesByGameKind
    || typeof r.pagesByGameKind !== "object"
    || Array.isArray(r.pagesByGameKind)
  ) {
    return false;
  }
  const id = r.identity as Record<string, unknown>;
  const idKeys = Object.keys(id);
  if (
    idKeys.length !== 3
    || typeof id.publicId !== "string"
    || typeof id.displayName !== "string"
    || !(id.handle === null || typeof id.handle === "string")
  ) {
    return false;
  }
  const pages = r.pagesByGameKind as Record<string, unknown>;
  if (r.allEntries !== undefined && !Array.isArray(r.allEntries)) {
    return false;
  }
  return (
    isPublicPlayerHistoryPageData(pages.all)
    && isPublicPlayerHistoryPageData(pages.influence)
    && isPublicPlayerHistoryPageData(pages.werewolf)
  );
}

async function buildPublicPlayerHistorySnapshotInternal(
  db: ProfileProjectionReadDB,
  identifier: string,
  now: Date,
  inTransaction: boolean,
): Promise<PublicPlayerHistorySnapshot | null> {
  const player = await resolvePublicPlayer(db as DrizzleDB, identifier);
  if (!player) return null;
  const allEntries = inTransaction
    ? await readPublicHouseParticipationAllWithCursorsInTransaction(
        db as ProfileProjectionTx,
        player.internalUserId,
      )
    : await readPublicHouseParticipationAllWithCursors(
        db as DrizzleDB,
        player.internalUserId,
      );
  const allPage = slicePublicHouseParticipationEntries(allEntries, "all", null, 20);
  const influencePage = slicePublicHouseParticipationEntries(allEntries, "influence", null, 20);
  const werewolfPage = slicePublicHouseParticipationEntries(allEntries, "werewolf", null, 20);
  const snapshot: PublicPlayerHistorySnapshot = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    publicId: player.identity.publicId.toLowerCase(),
    identity: player.identity,
    pagesByGameKind: {
      all: allPage,
      influence: influencePage,
      werewolf: werewolfPage,
    },
    allEntries,
  };
  if (!isPublicPlayerHistorySnapshot(snapshot)) {
    throw new Error("Invalid public player history snapshot");
  }
  return snapshot;
}

export async function readPublicPlayerHistoryPageSnapshot(
  db: DrizzleDB,
  identifier: string,
  gameKind: ParticipationFilter = "all",
  cursor: HistoryCursor | null = null,
  options: ProfileProjectionReadOptions,
): Promise<
  | {
      status: "found";
      data: { identity: PublicPlayerIdentityRef; items: HouseParticipation[]; nextCursor: string | null };
      body: string;
      source: "hit" | "miss";
      dbState: "bypassed" | "warm" | "woken";
    }
  | {
      status: "not_found";
      source: "miss";
      dbState: "bypassed" | "warm" | "woken";
    }
> {
  const { store } = options;
  const parsed = parsePublicPlayerIdentifier(identifier);
  if (!parsed) {
    return { status: "not_found", source: "miss", dbState: "bypassed" };
  }

  let cached: PublicPlayerHistorySnapshot | null = null;
  if (store.backend !== "disabled") {
    if (parsed.kind === "public_id") {
      cached = await readStoreJson(
        store,
        PROFILE_PROJECTION_KEYS.playerHistoryByPublicId(parsed.value.toLowerCase()),
        isPublicPlayerHistorySnapshot,
      );
    } else {
      const handleKey = PROFILE_PROJECTION_KEYS.playerHandlePointer(parsed.value);
      const pointer = await readStoreJson(store, handleKey, isPublicPlayerHandlePointer);
      if (pointer && pointer.handle === parsed.value) {
        const candidate = await readStoreJson(
          store,
          PROFILE_PROJECTION_KEYS.playerHistoryByPublicId(pointer.publicId),
          isPublicPlayerHistorySnapshot,
        );
        if (candidate && candidate.identity.handle === parsed.value) {
          cached = candidate;
        } else if (candidate) {
          await deleteStoreKeyBestEffort(store, handleKey);
        }
      }
    }
  }

  if (cached) {
    if (cursor === null) {
      const data = { identity: cached.identity, ...cached.pagesByGameKind[gameKind] };
      return {
        status: "found",
        data,
        body: JSON.stringify(data),
        source: "hit",
        dbState: "bypassed",
      };
    }
    if (Array.isArray(cached.allEntries)) {
      const page = slicePublicHouseParticipationEntries(cached.allEntries, gameKind, cursor, 20);
      const data = { identity: cached.identity, ...page };
      return {
        status: "found",
        data,
        body: JSON.stringify(data),
        source: "hit",
        dbState: "bypassed",
      };
    }
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();

  const extractPage = (snapshot: PublicPlayerHistorySnapshot) =>
    cursor === null
      ? snapshot.pagesByGameKind[gameKind]
      : slicePublicHouseParticipationEntries(snapshot.allEntries ?? [], gameKind, cursor, 20);

  if (store.backend === "disabled") {
    const built = await buildPublicPlayerHistorySnapshotInternal(db, identifier, now, false);
    if (!built) return { status: "not_found", source: "miss", dbState };
    const data = { identity: built.identity, ...extractPage(built) };
    return {
      status: "found",
      data,
      body: JSON.stringify(data),
      source: "miss",
      dbState,
    };
  }

  const resolveTargetPublicId = async (): Promise<string | null> => {
    if (parsed.kind === "public_id") return parsed.value.toLowerCase();
    const [row] = await db
      .select({ publicId: schema.users.publicId })
      .from(schema.users)
      .where(eq(schema.users.handle, parsed.value))
      .limit(1);
    return row ? row.publicId.toLowerCase() : null;
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const targetPublicId = await resolveTargetPublicId();
    if (!targetPublicId) {
      if (parsed.kind === "handle") {
        await deleteStoreKeyBestEffort(store, PROFILE_PROJECTION_KEYS.playerHandlePointer(parsed.value));
      }
      return { status: "not_found", source: "miss", dbState };
    }

    const lockedOutcome = await withProfileProjectionLock(
      db,
      "player",
      targetPublicId,
      async (tx) => {
        const built = await buildPublicPlayerHistorySnapshotInternal(tx, targetPublicId, now, true);
        if (!built) {
          await deleteStoreKeyBestEffort(store, PROFILE_PROJECTION_KEYS.playerHistoryByPublicId(targetPublicId));
          if (parsed.kind === "handle") {
            await deleteHandlePointerIfOwned(store, parsed.value, targetPublicId, (key) =>
              deleteStoreKeyBestEffort(store, key),
            );
          }
          return { kind: "not_found" as const };
        }
        const currentHandle = normalizePublicPlayerHandleKey(built.identity.handle);
        if (parsed.kind === "handle" && currentHandle !== parsed.value) {
          await deleteHandlePointerIfOwned(store, parsed.value, targetPublicId, (key) =>
            deleteStoreKeyBestEffort(store, key),
          );
          return { kind: "handle_moved" as const };
        }
        const writes: Array<Promise<unknown>> = [
          writeStoreJson(store, PROFILE_PROJECTION_KEYS.playerHistoryByPublicId(built.publicId), built),
        ];
        if (currentHandle) {
          const pointer: PublicPlayerHandlePointerSnapshot = {
            schemaVersion: 1,
            generatedAt: built.generatedAt,
            handle: currentHandle,
            publicId: built.publicId,
          };
          assertPublicPlayerHandlePointer(pointer);
          writes.push(writeStoreJson(store, PROFILE_PROJECTION_KEYS.playerHandlePointer(currentHandle), pointer));
        }
        await Promise.all(writes);
        return { kind: "found" as const, snapshot: built };
      },
    );

    if (lockedOutcome.kind === "handle_moved") continue;
    if (lockedOutcome.kind === "not_found") return { status: "not_found", source: "miss", dbState };
    const data = { identity: lockedOutcome.snapshot.identity, ...extractPage(lockedOutcome.snapshot) };
    return {
      status: "found",
      data,
      body: JSON.stringify(data),
      source: "miss",
      dbState,
    };
  }

  return { status: "not_found", source: "miss", dbState };
}

export async function readPublicPlayerHistoryFirstPageSnapshot(
  db: DrizzleDB,
  identifier: string,
  gameKind: ParticipationFilter = "all",
  options: ProfileProjectionReadOptions,
) {
  return readPublicPlayerHistoryPageSnapshot(db, identifier, gameKind, null, options);
}

export async function buildPublicPlayerProfileSnapshot(
  db: DrizzleDB,
  identifier: string,
  now = new Date(),
): Promise<PublicPlayerProfileSnapshot | null> {
  return buildPublicPlayerProfileSnapshotInternal(db, identifier, now, false);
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

function expectedCurrentSeasonFromSeasons(
  seasons: PublicSeasonsIndexSnapshot["seasons"],
): { slug: string; name: string; status: "active" | "closing" | "final" } | null {
  const selected =
    seasons.find((s) => s.status === "active")
    ?? seasons.find((s) => s.status === "closing")
    ?? seasons.find((s) => s.status === "final")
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
  const expected = expectedCurrentSeasonFromSeasons(seasonsIndex.seasons);
  const actual = snapshot.profile.currentSeason?.season ?? null;
  if (expected === null && actual === null) return false;
  if (expected === null || actual === null) return true;
  return (
    expected.slug !== actual.slug
    || expected.name !== actual.name
    || expected.status !== actual.status
  );
}

function resolvePlayerSnapshotWithSeasonFreshness(
  cached: PublicPlayerProfileSnapshot,
  defaultBundle: PublicSeasonBundleSnapshot | null,
  seasonsIndex: PublicSeasonsIndexSnapshot | null,
): { status: "hit"; snapshot: PublicPlayerProfileSnapshot } | { status: "stale" } {
  if (defaultBundle) {
    const expectedSeason = expectedCurrentSeasonFromSeasons(defaultBundle.seasons);
    const bundleDashboard =
      expectedSeason
      && defaultBundle.dashboard
      && defaultBundle.dashboard.season.slug === expectedSeason.slug
      && defaultBundle.dashboard.season.status === expectedSeason.status
        ? defaultBundle.dashboard
        : null;

    if (expectedSeason && !bundleDashboard) {
      return { status: "stale" };
    }

    const projectedCurrentSeason = projectPlayerCurrentSeason(cached.publicId, bundleDashboard);
    if (
      JSON.stringify(cached.profile.currentSeason) === JSON.stringify(projectedCurrentSeason)
    ) {
      return { status: "hit", snapshot: cached };
    }

    const bundleMs = Date.parse(defaultBundle.generatedAt);
    const cachedMs = Date.parse(cached.generatedAt);
    if (Number.isFinite(bundleMs) && Number.isFinite(cachedMs) && bundleMs >= cachedMs) {
      const overlaid: PublicPlayerProfileSnapshot = {
        ...cached,
        profile: {
          ...cached.profile,
          currentSeason: projectedCurrentSeason,
        },
      };
      try {
        assertPublicPlayerProfileSnapshot(overlaid);
        return { status: "hit", snapshot: overlaid };
      } catch {
        return { status: "stale" };
      }
    }

    return { status: "stale" };
  }

  if (isPlayerSnapshotStaleForSeasonIndex(cached, seasonsIndex)) {
    return { status: "stale" };
  }
  return { status: "hit", snapshot: cached };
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
  const built = store.backend === "disabled"
    ? await buildPublicAgentProfileSnapshotInternal(db, agentId, now, false)
    : await withProfileProjectionLock(db, "agent", agentId, async (tx) => {
        const snapshot = await buildPublicAgentProfileSnapshotInternal(tx, agentId, now, true);
        if (!snapshot) {
          await Promise.all([
            deleteStoreKeyBestEffort(store, key),
            deleteStoreKeyBestEffort(store, PROFILE_PROJECTION_KEYS.agentArtworkById(agentId)),
          ]);
          if (store.deletePrefix) {
            await store.deletePrefix(PROFILE_PROJECTION_KEYS.agentArtworkCachePrefix(agentId)).catch(() => {});
          }
          return null;
        }
        const artworkBuilt = await buildPublicAgentArtworkSourceWithPointers(tx, agentId, now);
        const artwork = artworkBuilt?.snapshot ?? null;
        await Promise.all([
          writeStoreJson(store, key, snapshot),
          artwork
            ? writeStoreJson(store, PROFILE_PROJECTION_KEYS.agentArtworkById(agentId), artwork)
            : deleteStoreKeyBestEffort(store, PROFILE_PROJECTION_KEYS.agentArtworkById(agentId)),
          artworkBuilt
            ? warmPublicAgentImagePointers(store, artworkBuilt.publicImagePointers, now)
            : Promise.resolve(),
        ]);
        if (!artwork && store.deletePrefix) {
          await store.deletePrefix(PROFILE_PROJECTION_KEYS.agentArtworkCachePrefix(agentId)).catch(() => {});
        }
        return snapshot;
      });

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
  db: DrizzleDB,
  store: PublicProjectionStore,
  agentId: string,
  now = new Date(),
): Promise<PublicAgentArtworkSourceSnapshot | null> {
  if (!isValidPublicAgentId(agentId)) return null;
  if (store.backend === "disabled") {
    return buildPublicAgentArtworkSourceSnapshot(db, agentId, now);
  }
  const artKey = PROFILE_PROJECTION_KEYS.agentArtworkById(agentId);
  return withProfileProjectionLock(db, "agent", agentId, async (tx) => {
    const artworkBuilt = await buildPublicAgentArtworkSourceWithPointers(tx, agentId, now);
    if (!artworkBuilt) {
      await deleteStoreKeyBestEffort(store, artKey);
      if (store.deletePrefix) {
        await store.deletePrefix(PROFILE_PROJECTION_KEYS.agentArtworkCachePrefix(agentId)).catch(() => {});
      }
      return null;
    }
    await Promise.all([
      writeStoreJson(store, artKey, artworkBuilt.snapshot),
      warmPublicAgentImagePointers(store, artworkBuilt.publicImagePointers, now),
    ]);
    return artworkBuilt.snapshot;
  });
}

export async function tryReadPublicPlayerProfileFromStore(
  store: PublicProjectionStore,
  identifier: string,
  gameKind: ParticipationFilter = "all",
): Promise<
  | { status: "hit"; envelope: PublicPlayerProfileEnvelope }
  | { status: "invalid_identifier"; envelope: typeof PUBLIC_PLAYER_NOT_FOUND }
  | { status: "miss" }
> {
  const parsed = parsePublicPlayerIdentifier(identifier);
  if (!parsed) {
    return { status: "invalid_identifier", envelope: PUBLIC_PLAYER_NOT_FOUND };
  }
  if (store.backend === "disabled") {
    return { status: "miss" };
  }

  let cached: PublicPlayerProfileSnapshot | null = null;
  let defaultSeasonBundle: PublicSeasonBundleSnapshot | null = null;
  let seasonsIndex: PublicSeasonsIndexSnapshot | null = null;

  if (parsed.kind === "public_id") {
    const publicId = parsed.value.toLowerCase();
    [cached, defaultSeasonBundle] = await Promise.all([
      readStoreJson(
        store,
        PROFILE_PROJECTION_KEYS.playerProfileByPublicId(publicId),
        isPublicPlayerProfileSnapshot,
      ),
      readStoreJson(store, SEASONS_DEFAULT_BUNDLE_KEY, isSeasonDefaultBundleSnapshot),
    ]);
    if (cached && !defaultSeasonBundle) {
      seasonsIndex = await readStoreJson(store, SEASONS_INDEX_KEY, isSeasonsIndexSnapshot);
    }
  } else {
    const handleKey = PROFILE_PROJECTION_KEYS.playerHandlePointer(parsed.value);
    const pointer = await readStoreJson(store, handleKey, isPublicPlayerHandlePointer);
    if (pointer && pointer.handle === parsed.value) {
      const [candidate, bundle] = await Promise.all([
        readStoreJson(
          store,
          PROFILE_PROJECTION_KEYS.playerProfileByPublicId(pointer.publicId),
          isPublicPlayerProfileSnapshot,
        ),
        readStoreJson(store, SEASONS_DEFAULT_BUNDLE_KEY, isSeasonDefaultBundleSnapshot),
      ]);
      if (candidate && candidate.profile.identity.handle === parsed.value) {
        cached = candidate;
        defaultSeasonBundle = bundle;
        if (!defaultSeasonBundle) {
          seasonsIndex = await readStoreJson(store, SEASONS_INDEX_KEY, isSeasonsIndexSnapshot);
        }
      } else {
        // Stale pointer (user renamed or became hidden); purge pointer and fall back to DB.
        await deleteStoreKeyBestEffort(store, handleKey);
      }
    }
  }

  if (!cached) {
    return { status: "miss" };
  }

  const resolved = resolvePlayerSnapshotWithSeasonFreshness(
    cached,
    defaultSeasonBundle,
    seasonsIndex,
  );
  if (resolved.status !== "hit") {
    return { status: "miss" };
  }

  return {
    status: "hit",
    envelope: projectPlayerEnvelope(resolved.snapshot, gameKind),
  };
}

export async function readPublicPlayerProfileSnapshot(
  db: DrizzleDB,
  identifier: string,
  gameKind: ParticipationFilter = "all",
  options: ProfileProjectionReadOptions,
): Promise<ProjectionReadResult<PublicPlayerProfileEnvelope>> {
  const { store } = options;
  const parsed = parsePublicPlayerIdentifier(identifier);
  const storeRead = await tryReadPublicPlayerProfileFromStore(store, identifier, gameKind);
  if (storeRead.status === "invalid_identifier" || !parsed) {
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
  if (storeRead.status === "hit") {
    const body = JSON.stringify(storeRead.envelope);
    return {
      data: storeRead.envelope,
      body,
      etag: computeEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: false,
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();

  if (store.backend === "disabled") {
    const built = await buildPublicPlayerProfileSnapshotInternal(db, identifier, now, false);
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

  const resolveTargetPublicId = async (): Promise<string | null> => {
    if (parsed.kind === "public_id") return parsed.value.toLowerCase();
    const [row] = await db
      .select({ publicId: schema.users.publicId })
      .from(schema.users)
      .where(eq(schema.users.handle, parsed.value))
      .limit(1);
    return row ? row.publicId.toLowerCase() : null;
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const targetPublicId = await resolveTargetPublicId();
    if (!targetPublicId) {
      if (parsed.kind === "handle") {
        await deleteStoreKeyBestEffort(
          store,
          PROFILE_PROJECTION_KEYS.playerHandlePointer(parsed.value),
        );
      }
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

    const lockedOutcome = await withProfileProjectionLock(
      db,
      "player",
      targetPublicId,
      async (tx) => {
        const built = await buildPublicPlayerProfileSnapshotInternal(tx, targetPublicId, now, true);
        if (!built) {
          await deleteStoreKeyBestEffort(
            store,
            PROFILE_PROJECTION_KEYS.playerProfileByPublicId(targetPublicId),
          );
          if (parsed.kind === "handle") {
            await deleteHandlePointerIfOwned(store, parsed.value, targetPublicId, (key) =>
              deleteStoreKeyBestEffort(store, key),
            );
          }
          return { kind: "not_found" as const };
        }

        const currentHandle = normalizePublicPlayerHandleKey(built.profile.identity.handle);
        if (parsed.kind === "handle" && currentHandle !== parsed.value) {
          await deleteHandlePointerIfOwned(store, parsed.value, targetPublicId, (key) =>
            deleteStoreKeyBestEffort(store, key),
          );
          return { kind: "handle_moved" as const };
        }

        const writes: Array<Promise<unknown>> = [
          writeStoreJson(
            store,
            PROFILE_PROJECTION_KEYS.playerProfileByPublicId(built.publicId),
            built,
          ),
        ];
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
        return { kind: "found" as const, snapshot: built };
      },
    );

    if (lockedOutcome.kind === "handle_moved") {
      continue;
    }
    if (lockedOutcome.kind === "not_found") {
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

    const envelope = projectPlayerEnvelope(lockedOutcome.snapshot, gameKind);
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

export async function resolveChampionshipAwardProfileParticipants(
  db: DrizzleDB,
  eventId: string,
): Promise<{ agentIds: string[]; userIds: string[] }> {
  const allocations = await db
    .select({ id: schema.championshipAwardAllocations.id })
    .from(schema.championshipAwardAllocations)
    .where(eq(schema.championshipAwardAllocations.eventId, eventId));
  const allocationIds = allocations.map((row) => row.id);

  // Include revoked grants so former recipients whose championship awards were
  // superseded during a correction or pending replay have their cached profiles rebuilt.
  const grantPredicate = allocationIds.length > 0
    ? or(
        eq(schema.awardGrants.sourceEventId, eventId),
        inArray(schema.awardGrants.allocationId, allocationIds),
      )
    : eq(schema.awardGrants.sourceEventId, eventId);

  const grants = await db
    .select({
      agentId: schema.awardGrants.agentId,
      accountId: schema.awardGrants.accountId,
    })
    .from(schema.awardGrants)
    .where(grantPredicate);

  const agentIdSet = new Set<string>();
  const userIdSet = new Set<string>();
  for (const grant of grants) {
    if (grant.agentId) agentIdSet.add(grant.agentId);
    if (grant.accountId) userIdSet.add(grant.accountId);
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

export async function refreshAgentProfileProjection(
  db: DrizzleDB,
  store: PublicProjectionStore,
  agentId: string,
  now: Date,
  options: { purgeFirst?: boolean } = {},
): Promise<ProfileRefreshMutationCounts> {
  const updatedKeys: string[] = [];
  const deletedKeys: string[] = [];
  if (!isValidPublicAgentId(agentId) || store.backend === "disabled") {
    return { updatedKeys, deletedKeys };
  }

  const agentKey = PROFILE_PROJECTION_KEYS.agentProfileById(agentId);
  const artKey = PROFILE_PROJECTION_KEYS.agentArtworkById(agentId);
  const artCachePrefix = PROFILE_PROJECTION_KEYS.agentArtworkCachePrefix(agentId);
  const purgeArtCache = async () => {
    if (!store.deletePrefix) return;
    try {
      await store.deletePrefix(artCachePrefix);
    } catch (error) {
      console.warn("[public-projections] Artwork derivative cache purge failed", {
        prefix: artCachePrefix,
        backend: store.backend,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  await withProfileProjectionLock(db, "agent", agentId, async (tx) => {
    const previousArtwork = options.purgeFirst
      ? null
      : await readStoreJson(store, artKey, isPublicAgentArtworkSourceSnapshot);

    if (options.purgeFirst) {
      await Promise.all([store.delete(agentKey), store.delete(artKey)]);
      await purgeArtCache();
      deletedKeys.push(agentKey, artKey);
    }

    const [snapshot, artworkBuilt] = await Promise.all([
      buildPublicAgentProfileSnapshotInternal(tx, agentId, now, true),
      buildPublicAgentArtworkSourceWithPointers(tx, agentId, now),
    ]);
    const artwork = artworkBuilt?.snapshot ?? null;

    const artworkChanged = Boolean(
      previousArtwork
      && (
        !artwork
        || previousArtwork.contentRevisionId !== artwork.contentRevisionId
        || previousArtwork.portraitUrl !== artwork.portraitUrl
        || previousArtwork.bodyUrl !== artwork.bodyUrl
        || previousArtwork.fullBodyUrl !== artwork.fullBodyUrl
      ),
    );

    if (snapshot) {
      await store.put(agentKey, JSON.stringify(snapshot));
      updatedKeys.push(agentKey);
      if (artwork && artworkBuilt) {
        await Promise.all([
          store.put(artKey, JSON.stringify(artwork)),
          warmPublicAgentImagePointers(store, artworkBuilt.publicImagePointers, now),
        ]);
        updatedKeys.push(artKey);
        if (artworkChanged) await purgeArtCache();
      } else if (!options.purgeFirst) {
        await store.delete(artKey);
        await purgeArtCache();
        deletedKeys.push(artKey);
      }
    } else if (!options.purgeFirst) {
      await Promise.all([store.delete(agentKey), store.delete(artKey)]);
      await purgeArtCache();
      deletedKeys.push(agentKey, artKey);
    }
  });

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

  if (store.backend === "disabled") {
    return {
      updatedKeys,
      deletedKeys,
      resolvedUserId: target.userId ?? null,
      resolvedPublicId: knownPublicId,
      isPubliclyVisible: false,
    };
  }

  let lockPublicId = knownPublicId;
  if (!lockPublicId && target.userId) {
    const [lookup] = await db
      .select({ publicId: schema.users.publicId })
      .from(schema.users)
      .where(eq(schema.users.id, target.userId))
      .limit(1);
    lockPublicId = lookup ? lookup.publicId.toLowerCase() : null;
  }

  const executeLocked = async (tx: ProfileProjectionReadDB, inTransaction: boolean) => {
    const resolvedPublicId = lockPublicId;
    if (options.purgeFirst) {
      if (resolvedPublicId) {
        await delOnce(PROFILE_PROJECTION_KEYS.playerProfileByPublicId(resolvedPublicId));
        await delOnce(PROFILE_PROJECTION_KEYS.playerHistoryByPublicId(resolvedPublicId));
      }
      if (prevHandle) {
        await deleteHandlePointerIfOwned(store, prevHandle, resolvedPublicId, delOnce);
      }
    }

    let user: {
      id: string;
      publicId: string;
      handle: string | null;
      deletedAt: string | null;
      bannedAt: string | null;
      walletAddress: string | null;
    } | undefined;

    if (target.userId || resolvedPublicId) {
      const predicate = target.userId && resolvedPublicId
        ? or(eq(schema.users.id, target.userId), eq(schema.users.publicId, resolvedPublicId))
        : target.userId
          ? eq(schema.users.id, target.userId)
          : eq(schema.users.publicId, resolvedPublicId!);
      [user] = await tx
        .select({
          id: schema.users.id,
          publicId: schema.users.publicId,
          handle: schema.users.handle,
          deletedAt: schema.users.deletedAt,
          bannedAt: schema.users.bannedAt,
          walletAddress: schema.users.walletAddress,
        })
        .from(schema.users)
        .where(predicate)
        .limit(1);
    }

    const finalPublicId = user ? user.publicId.toLowerCase() : resolvedPublicId;
    const isVisible = Boolean(
      user && !user.deletedAt && !user.bannedAt && !isImportedSyntheticPlayer(user.walletAddress),
    );
    const currentHandle = isVisible ? normalizePublicPlayerHandleKey(user?.handle) : null;

    if (prevHandle && prevHandle !== currentHandle) {
      await deleteHandlePointerIfOwned(store, prevHandle, finalPublicId, delOnce);
    }

    if (isVisible && finalPublicId) {
      const snapshot = await buildPublicPlayerProfileSnapshotInternal(
        tx,
        finalPublicId,
        now,
        inTransaction,
      );
      if (snapshot) {
        const profileKey = PROFILE_PROJECTION_KEYS.playerProfileByPublicId(finalPublicId);
        const historySnapshot = await buildPublicPlayerHistorySnapshotInternal(
          tx,
          finalPublicId,
          now,
          inTransaction,
        );
        await store.put(profileKey, JSON.stringify(snapshot));
        updatedKeys.push(profileKey);
        if (historySnapshot) {
          const historyKey = PROFILE_PROJECTION_KEYS.playerHistoryByPublicId(finalPublicId);
          await store.put(historyKey, JSON.stringify(historySnapshot));
          updatedKeys.push(historyKey);
        }
        if (currentHandle) {
          const pointer: PublicPlayerHandlePointerSnapshot = {
            schemaVersion: 1,
            generatedAt: snapshot.generatedAt,
            handle: currentHandle,
            publicId: finalPublicId,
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
          resolvedPublicId: finalPublicId,
          isPubliclyVisible: true,
        };
      }
    }

    if (finalPublicId) {
      await delOnce(PROFILE_PROJECTION_KEYS.playerProfileByPublicId(finalPublicId));
      await delOnce(PROFILE_PROJECTION_KEYS.playerHistoryByPublicId(finalPublicId));
    }
    const dbHandle = normalizePublicPlayerHandleKey(user?.handle);
    if (dbHandle) {
      await deleteHandlePointerIfOwned(store, dbHandle, finalPublicId, delOnce);
    }

    return {
      updatedKeys,
      deletedKeys,
      resolvedUserId: user?.id ?? target.userId ?? null,
      resolvedPublicId: finalPublicId,
      isPubliclyVisible: false,
    };
  };

  if (lockPublicId) {
    return withProfileProjectionLock(db, "player", lockPublicId, (tx) => executeLocked(tx, true));
  }
  return executeLocked(db, false);
}
