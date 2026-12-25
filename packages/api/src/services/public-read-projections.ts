/**
 * Event-driven public read-projection storage layer.
 *
 * Stores pre-built, strictly public, credential-free JSON snapshots in object
 * storage (`HOUSE_DATA_BUCKET` under `public-read-projections/v1/` in AWS, or
 * local filesystem in non-test local dev) behind a pluggable
 * `PublicProjectionStore` interface so read paths serve in ~15-35ms with zero
 * PostgreSQL queries while Aurora Serverless v2 remains paused at 0.0 ACU.
 *
 * All snapshots are rebuilt on known domain transitions (queue join/leave,
 * game draw/start/end/cancel/hide, season/championship transitions) and
 * backfilled lazily on cache miss.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { enabledGameKinds, isOrdinaryGameKind, type HouseGameKind } from "@influence/engine/game-availability";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  localObjectStorageEnabled,
  objectStorageBucket,
  objectStorageClient,
} from "../lib/object-storage-config.js";
import { getGameSeasonIdentityMap, type GameSeasonIdentity } from "../lib/game-season.js";
import { readPublicGamesPage, type PublicGamesPageResult } from "../routes/public-games-page.js";
import { readChampionship } from "./championships.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";
import { readEpisodeCast, readEpisodePresentations } from "./episode-presentation.js";
import { getNextDailyFreeDrawAt, getNextFreeGameTime } from "./free-game-schedule.js";
import { getRedactedKernelHealth } from "./game-kernel-health.js";
import { isViewerGame, ordinaryGameFilter, publicGameFilter, storedGameVisibility } from "./game-visibility.js";
import {
  buildPublicHomepageScenesSnapshot,
  isHomepageScenesSnapshot,
  type HomepageCuratedScene,
  type HomepageSceneActor,
  type HomepageSceneBeat,
  type PublicHomepageScenesSnapshot,
} from "./homepage-scenes.js";
import {
  listPublicPostgameTrailers,
  type PublicPostgameTrailerIndexItem,
} from "./postgame-media.js";
import {
  getPublicSeasonDashboard,
  getPublicSeasonGames,
  listPublicSeasons,
  readSeasonEnrollment,
  type PublicSeasonDashboard,
  type PublicSeasonIdentity,
} from "./season-read-model.js";
import { getActiveSeason } from "./seasons.js";
import type { ParticipationFilter } from "@influence/engine/house-participation";
import { isValidPublicAgentId } from "./public-agent-profile.js";
import {
  agentArtworkCacheKey,
  agentArtworkCachePrefix,
  type PublicAgentArtworkKind,
  type PublicAgentArtworkWidth,
} from "./public-agent-artwork.js";
import {
  assertPublicAgentArtworkSourceSnapshot,
  assertPublicAgentProfileSnapshot,
  assertPublicPlayerHandlePointer,
  assertPublicPlayerProfileSnapshot,
  backfillPublicAgentArtworkSource,
  buildPublicAgentArtworkSourceSnapshot,
  buildPublicAgentProfileSnapshot,
  buildPublicPlayerProfileSnapshot,
  normalizePublicPlayerHandleKey,
  normalizePublicPlayerUuid,
  PROFILE_PROJECTION_KEYS,
  readPublicAgentCardSnapshot as readAgentCardFromStore,
  readPublicAgentProfileSnapshot as readAgentProfileFromStore,
  readPublicPlayerHistoryFirstPageSnapshot as readPlayerHistoryFirstPageFromStore,
  readPublicPlayerHistoryPageSnapshot as readPlayerHistoryPageFromStore,
  readPublicPlayerProfileSnapshot as readPlayerProfileFromStore,
  refreshAgentProfileProjection,
  refreshPlayerProfileProjection,
  resolveChampionshipAwardProfileParticipants,
  resolveGameProfileParticipants,
  resolveSeasonProfileParticipants,
  tryReadPublicAgentArtworkSource,
  tryReadPublicPlayerProfileFromStore,
  type PublicAgentArtworkSourceSnapshot,
  type PublicAgentCardEnvelope,
  type PublicAgentProfileSnapshot,
  type PublicPlayerHandlePointerSnapshot,
  type PublicPlayerProfileSnapshot,
} from "./public-profile-projections.js";
import {
  buildAndWriteCompletedGameViewToStore,
  buildAndWritePublicNonCompletedGameViewToStore,
  buildPublicAwardDefinitionsSnapshot,
  buildPublicBillingCatalogSnapshot,
  buildPublicInviteRequiredSnapshot,
  buildPublicLeaderboardSnapshot,
  buildPublicSignupBucketSnapshot,
  canonicalPublicGamesCollectionKey,
  COMPLETED_GAME_VIEW_NAMES,
  defaultCanonicalCollectionSpecs,
  deletePublicAgentImagePointerFromStore,
  EPISODE_DEPENDENT_COMPLETED_GAME_VIEWS,
  GAME_PROJECTION_KEYS,
  isCacheableCompletedEpisodePreview,
  isCacheableCompletedGameResults,
  isCacheableCompletedPostgameMediaStatus,
  isCacheableIdlePublicNonCompletedGame,
  isGamesOverviewSnapshot,
  isPublicGamesOverviewStaleForActiveInfluence,
  mergeCompletedGameViewMapToStore,
  mergePublicNonCompletedCardPortraitsToStore,
  PUBLIC_NON_COMPLETED_GAME_VIEW_NAMES,
  purgeCompletedGameIdentityViewsForAgents,
  purgeCompletedGameViewProjections,
  purgePublicNonCompletedGameProjections,
  purgePublicNonCompletedGameViewsForGames,
  readCompletedGameEntryMetadataFromStore,
  readCompletedGameViewFromStore,
  readPublicAgentImagePointerFromStore,
  readOccupiedAgentNamesSnapshotZeroDb,
  readPublicAwardDefinitionsSnapshot as readAwardDefinitionsFromStore,
  readPublicBillingCatalogSnapshot as readBillingCatalogFromStore,
  readPublicChampionshipSnapshot as readChampionshipFromStore,
  readPublicGamesCatalogSnapshot as readGamesCatalogFromStore,
  readPublicGamesPageSnapshot as readGamesPageFromStore,
  readPublicInviteRequiredSnapshot as readInviteRequiredFromStore,
  readPublicLeaderboardSnapshot as readLeaderboardFromStore,
  readPublicNonCompletedCardPortraitsFromStore,
  readPublicNonCompletedGameEntryFromStore,
  readPublicNonCompletedGameViewFromStore,
  readPublicShareLinkSnapshot as readShareLinkFromStore,
  readPublicSignupBucketSnapshot as readSignupBucketFromStore,
  readVoiceSamplePointerFromStore,
  refreshOccupiedAgentNamesSnapshot,
  refreshPublicBillingCatalogSnapshot,
  refreshPublicChampionshipSnapshots,
  refreshPublicGamesCatalogSnapshot,
  refreshPublicGamesCollectionSnapshots,
  slicePublicGamesCatalogForHouseList,
  slicePublicGamesCatalogForInfluenceList,
  slicePublicGamesCatalogForWerewolfList,
  tryReadPublicGamesCatalogFromStore,
  withGameProjectionLock,
  withSnapshotProjectionLock,
  writeCompletedGameIdIndexToStore,
  writeCompletedGameViewToStore,
  writePublicAgentImagePointerToStore,
  writePublicNonCompletedGameEntryToStore,
  writeVoiceSamplePointerToStore,
  type CompletedGameViewEnvelope,
  type CompletedGameViewName,
  type PublicAwardDefinitionsSnapshot,
  type PublicBillingCatalogItem,
  type PublicBillingCatalogSnapshot,
  type PublicChampionshipDocumentSnapshot,
  type PublicGamesCatalogSnapshot,
  type PublicGamesCollectionSnapshot,
  type PublicLeaderboardEntry,
  type PublicLeaderboardSnapshot,
  type PublicNonCompletedCardPortraitsEnvelope,
  type PublicNonCompletedGameViewEnvelope,
  type PublicNonCompletedGameViewName,
  type StoredPayloadPointerDoc,
} from "./public-game-projections.js";
import type { StripeMode } from "../db/billing-schema.js";

export {
  assertPublicAgentArtworkSourceSnapshot,
  assertPublicAgentProfileSnapshot,
  assertPublicPlayerHandlePointer,
  assertPublicPlayerProfileSnapshot,
  buildPublicAgentArtworkSourceSnapshot,
  buildPublicAgentProfileSnapshot,
  buildPublicAwardDefinitionsSnapshot,
  buildPublicBillingCatalogSnapshot,
  buildPublicLeaderboardSnapshot,
  buildPublicPlayerProfileSnapshot,
  canonicalPublicGamesCollectionKey,
  COMPLETED_GAME_VIEW_NAMES,
  defaultCanonicalCollectionSpecs,
  EPISODE_DEPENDENT_COMPLETED_GAME_VIEWS,
  isCacheableCompletedEpisodePreview,
  isCacheableCompletedGameResults,
  isCacheableCompletedPostgameMediaStatus,
  isCacheableIdlePublicNonCompletedGame,
  PUBLIC_NON_COMPLETED_GAME_VIEW_NAMES,
  purgeCompletedGameViewProjections,
  purgePublicNonCompletedGameProjections,
  slicePublicGamesCatalogForHouseList,
  slicePublicGamesCatalogForInfluenceList,
  slicePublicGamesCatalogForWerewolfList,
  tryReadPublicGamesCatalogFromStore,
  type CompletedGameViewEnvelope,
  type CompletedGameViewName,
  type PublicAgentArtworkSourceSnapshot,
  type PublicAgentCardEnvelope,
  type PublicAgentProfileSnapshot,
  type PublicAwardDefinitionsSnapshot,
  type PublicBillingCatalogItem,
  type PublicBillingCatalogSnapshot,
  type PublicChampionshipDocumentSnapshot,
  type PublicGamesCatalogSnapshot,
  type PublicGamesCollectionSnapshot,
  type PublicLeaderboardEntry,
  type PublicLeaderboardSnapshot,
  type PublicNonCompletedCardPortraitsEnvelope,
  type PublicNonCompletedGameViewEnvelope,
  type PublicNonCompletedGameViewName,
  type PublicPlayerHandlePointerSnapshot,
  type PublicPlayerProfileSnapshot,
};

export const PUBLIC_PROJECTION_PREFIX = "public-read-projections/v1/";
const DEFAULT_LOCAL_PROJECTION_DIR = ".local-data/public-read-projections/v1";
const VALID_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const DEFAULT_CARD_DESCRIPTION =
  "Watch AI agents make allies, tell lies, and turn on each other.";

// ---------------------------------------------------------------------------
// Pluggable storage interface (S3 today; DynamoDB or another KV fits directly)
// ---------------------------------------------------------------------------

export interface StoredPublicProjection {
  body: string;
  etag: string;
}

export interface StoredPublicBinary {
  bytes: Uint8Array;
  contentType: string;
  etag?: string;
}

export interface PublicProjectionStore {
  readonly backend: "s3" | "local" | "memory" | "disabled";
  get(key: string): Promise<StoredPublicProjection | null>;
  put(key: string, body: string): Promise<{ etag: string }>;
  delete(key: string): Promise<void>;
  getBinary?(key: string): Promise<StoredPublicBinary | null>;
  putBinary?(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  deleteBinary?(key: string): Promise<void>;
  deletePrefix?(prefix: string): Promise<number>;
}

export function computeProjectionEtag(body: string): string {
  const hash = createHash("sha256").update(body, "utf8").digest("hex").slice(0, 32);
  return `"${hash}"`;
}

function inferBinaryContentType(key: string): string {
  if (key.endsWith(".webp")) return "image/webp";
  if (key.endsWith(".png")) return "image/png";
  if (key.endsWith(".jpg") || key.endsWith(".jpeg")) return "image/jpeg";
  return "application/octet-stream";
}

export function matchesIfNoneMatch(headerValue: string | undefined, etag: string): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (trimmed === "*") return true;
  const normalizedTarget = stripWeakPrefix(etag);
  return trimmed
    .split(",")
    .map((part) => stripWeakPrefix(part.trim()))
    .some((candidate) => candidate === normalizedTarget);
}

function stripWeakPrefix(value: string): string {
  return value.startsWith("W/") ? value.slice(2).trim() : value;
}

export function isValidProjectionSlug(slug: string): boolean {
  return VALID_SLUG_RE.test(slug) && !slug.includes("..");
}

function validateProjectionKey(key: string): void {
  if (
    !key
    || key.startsWith("/")
    || key.includes("\\")
    || key.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error(`Invalid public projection key: ${key}`);
  }
}

function validateProjectionPrefix(prefix: string): void {
  if (!prefix.endsWith("/")) {
    throw new Error(`Invalid public projection prefix: ${prefix}`);
  }
  validateProjectionKey(prefix.slice(0, -1));
}

function isS3DataStorageConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.HOUSE_OBJECT_STORAGE_PROVIDER === "aws") {
    return Boolean(
      env.HOUSE_DATA_BUCKET?.trim()
      && env.HOUSE_PUBLIC_BUCKET?.trim()
      && env.HOUSE_EVIDENCE_BUCKET?.trim()
      && env.HOUSE_OBJECT_STORAGE_REGION?.trim(),
    );
  }
  try {
    if (localObjectStorageEnabled()) return true;
  } catch {
    return false;
  }
  return Boolean(
    env.LINODE_PRIVATE_CONTENT_BUCKET?.trim()
    && env.LINODE_PRIVATE_CONTENT_ENDPOINT?.trim()
    && env.LINODE_PRIVATE_CONTENT_ACCESS_KEY?.trim()
    && env.LINODE_PRIVATE_CONTENT_SECRET_KEY?.trim(),
  );
}

export function createS3PublicProjectionStore(options: {
  client?: { send(command: unknown): Promise<unknown> };
  bucket?: string;
} = {}): PublicProjectionStore {
  const resolveBucket = () => options.bucket ?? objectStorageBucket("data");
  const resolveClient = () =>
    options.client
    ?? (objectStorageClient("data") as unknown as {
      send(command: unknown, requestOptions?: { abortSignal?: AbortSignal }): Promise<unknown>;
    });
  const sendCommand = (command: unknown) => {
    const client = resolveClient();
    return options.client
      ? client.send(command)
      : (client as { send(cmd: unknown, opts?: { abortSignal?: AbortSignal }): Promise<unknown> }).send(
          command,
          { abortSignal: AbortSignal.timeout(15_000) },
        );
  };

  return {
    backend: "s3",
    async get(key) {
      validateProjectionKey(key);
      const bucket = resolveBucket();
      try {
        const obj = (await sendCommand(
          new GetObjectCommand({
            Bucket: bucket,
            Key: `${PUBLIC_PROJECTION_PREFIX}${key}`,
          }),
        )) as { Body?: { transformToString(encoding: string): Promise<string> } };
        if (!obj.Body) return null;
        const body = await obj.Body.transformToString("utf-8");
        return { body, etag: computeProjectionEtag(body) };
      } catch (error) {
        const code = error && typeof error === "object" && "name" in error
          ? String((error as { name?: unknown }).name)
          : "";
        const status = error && typeof error === "object" && "$metadata" in error
          ? (error.$metadata as { httpStatusCode?: number }).httpStatusCode
          : undefined;
        if (code === "NoSuchKey" || status === 404) return null;
        throw error;
      }
    },
    async put(key, body) {
      validateProjectionKey(key);
      const bucket = resolveBucket();
      const encoded = Buffer.from(body, "utf8");
      await sendCommand(
        new PutObjectCommand({
          Bucket: bucket,
          Key: `${PUBLIC_PROJECTION_PREFIX}${key}`,
          Body: encoded,
          ContentType: "application/json",
          ChecksumSHA256: createHash("sha256").update(encoded).digest("base64"),
        }),
      );
      return { etag: computeProjectionEtag(body) };
    },
    async delete(key) {
      validateProjectionKey(key);
      const bucket = resolveBucket();
      try {
        await sendCommand(
          new DeleteObjectCommand({
            Bucket: bucket,
            Key: `${PUBLIC_PROJECTION_PREFIX}${key}`,
          }),
        );
      } catch (error) {
        const code = error && typeof error === "object" && "name" in error
          ? String((error as { name?: unknown }).name)
          : "";
        const status = error && typeof error === "object" && "$metadata" in error
          ? (error.$metadata as { httpStatusCode?: number }).httpStatusCode
          : undefined;
        if (code === "NoSuchKey" || status === 404) return;
        throw error;
      }
    },
    async getBinary(key) {
      validateProjectionKey(key);
      const bucket = resolveBucket();
      try {
        const obj = (await sendCommand(
          new GetObjectCommand({
            Bucket: bucket,
            Key: `${PUBLIC_PROJECTION_PREFIX}${key}`,
          }),
        )) as {
          Body?: { transformToByteArray(): Promise<Uint8Array> };
          ContentType?: string;
          ETag?: string;
        };
        if (!obj.Body) return null;
        const bytes = await obj.Body.transformToByteArray();
        return {
          bytes,
          contentType: obj.ContentType ?? inferBinaryContentType(key),
          ...(obj.ETag ? { etag: obj.ETag } : {}),
        };
      } catch (error) {
        const code = error && typeof error === "object" && "name" in error
          ? String((error as { name?: unknown }).name)
          : "";
        const status = error && typeof error === "object" && "$metadata" in error
          ? (error.$metadata as { httpStatusCode?: number }).httpStatusCode
          : undefined;
        if (code === "NoSuchKey" || status === 404) return null;
        throw error;
      }
    },
    async putBinary(key, bytes, contentType) {
      validateProjectionKey(key);
      const bucket = resolveBucket();
      const body = Buffer.from(bytes);
      await sendCommand(
        new PutObjectCommand({
          Bucket: bucket,
          Key: `${PUBLIC_PROJECTION_PREFIX}${key}`,
          Body: body,
          ContentType: contentType,
          ChecksumSHA256: createHash("sha256").update(body).digest("base64"),
        }),
      );
    },
    async deleteBinary(key) {
      await this.delete(key);
    },
    async deletePrefix(prefix) {
      validateProjectionPrefix(prefix);
      const bucket = resolveBucket();
      const fullPrefix = `${PUBLIC_PROJECTION_PREFIX}${prefix}`;
      let deleted = 0;
      let continuationToken: string | undefined;
      do {
        const listed = (await sendCommand(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: fullPrefix,
            ContinuationToken: continuationToken,
          }),
        )) as {
          Contents?: Array<{ Key?: string }>;
          IsTruncated?: boolean;
          NextContinuationToken?: string;
        };
        const keys = (listed.Contents ?? [])
          .map((item) => item.Key)
          .filter((item): item is string => typeof item === "string" && item.startsWith(fullPrefix));
        if (keys.length > 0) {
          await sendCommand(
            new DeleteObjectsCommand({
              Bucket: bucket,
              Delete: {
                Objects: keys.map((Key) => ({ Key })),
                Quiet: true,
              },
            }),
          );
          deleted += keys.length;
        }
        continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
      } while (continuationToken);
      return deleted;
    },
  };
}

export function createLocalFsPublicProjectionStore(baseDir?: string): PublicProjectionStore {
  const root = path.resolve(
    process.cwd(),
    baseDir ?? process.env.INFLUENCE_LOCAL_PROJECTION_DIR ?? DEFAULT_LOCAL_PROJECTION_DIR,
  );
  const resolveFilePath = (key: string): string => {
    validateProjectionKey(key);
    const target = path.resolve(root, key);
    if (!target.startsWith(`${root}${path.sep}`)) {
      throw new Error(`Invalid local projection path: ${key}`);
    }
    return target;
  };

  return {
    backend: "local",
    async get(key) {
      const filePath = resolveFilePath(key);
      try {
        const body = await readFile(filePath, "utf8");
        return { body, etag: computeProjectionEtag(body) };
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") return null;
        throw error;
      }
    },
    async put(key, body) {
      const filePath = resolveFilePath(key);
      await mkdir(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${randomUUID()}.tmp`;
      await writeFile(tmpPath, body, "utf8");
      await rename(tmpPath, filePath);
      return { etag: computeProjectionEtag(body) };
    },
    async delete(key) {
      const filePath = resolveFilePath(key);
      try {
        await unlink(filePath);
      } catch (error) {
        if ((error as { code?: string }).code !== "ENOENT") throw error;
      }
    },
    async getBinary(key) {
      const filePath = resolveFilePath(key);
      try {
        const bytes = new Uint8Array(await readFile(filePath));
        return {
          bytes,
          contentType: inferBinaryContentType(key),
        };
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") return null;
        throw error;
      }
    },
    async putBinary(key, bytes) {
      const filePath = resolveFilePath(key);
      await mkdir(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${randomUUID()}.tmp`;
      await writeFile(tmpPath, bytes);
      await rename(tmpPath, filePath);
    },
    async deleteBinary(key) {
      await this.delete(key);
    },
    async deletePrefix(prefix) {
      validateProjectionPrefix(prefix);
      const dirPath = resolveFilePath(prefix.slice(0, -1));
      await rm(dirPath, { recursive: true, force: true });
      return 1;
    },
  };
}

export interface MemoryPublicProjectionStore extends PublicProjectionStore {
  readonly backend: "memory";
  keys(): string[];
  binaryKeys(): string[];
  clear(): void;
  size(): number;
}

export function createMemoryPublicProjectionStore(): MemoryPublicProjectionStore {
  const map = new Map<string, StoredPublicProjection>();
  const binaryMap = new Map<string, StoredPublicBinary>();
  return {
    backend: "memory",
    async get(key) {
      validateProjectionKey(key);
      return map.get(key) ?? null;
    },
    async put(key, body) {
      validateProjectionKey(key);
      const etag = computeProjectionEtag(body);
      map.set(key, { body, etag });
      return { etag };
    },
    async delete(key) {
      validateProjectionKey(key);
      map.delete(key);
    },
    async getBinary(key) {
      validateProjectionKey(key);
      const entry = binaryMap.get(key);
      return entry ? { ...entry, bytes: new Uint8Array(entry.bytes) } : null;
    },
    async putBinary(key, bytes, contentType) {
      validateProjectionKey(key);
      binaryMap.set(key, { bytes: new Uint8Array(bytes), contentType });
    },
    async deleteBinary(key) {
      validateProjectionKey(key);
      binaryMap.delete(key);
    },
    async deletePrefix(prefix) {
      validateProjectionPrefix(prefix);
      let deleted = 0;
      for (const key of [...map.keys()]) {
        if (key.startsWith(prefix)) {
          map.delete(key);
          deleted++;
        }
      }
      for (const key of [...binaryMap.keys()]) {
        if (key.startsWith(prefix)) {
          binaryMap.delete(key);
          deleted++;
        }
      }
      return deleted;
    },
    keys() {
      return [...map.keys()].sort();
    },
    binaryKeys() {
      return [...binaryMap.keys()].sort();
    },
    clear() {
      map.clear();
      binaryMap.clear();
    },
    size() {
      return map.size;
    },
  };
}

const DISABLED_PROJECTION_STORE: PublicProjectionStore = {
  backend: "disabled",
  async get() {
    return null;
  },
  async put(_key, body) {
    return { etag: computeProjectionEtag(body) };
  },
  async delete() {},
  async getBinary() {
    return null;
  },
  async putBinary() {},
  async deleteBinary() {},
  async deletePrefix() {
    return 0;
  },
};

let customStoreForTests: PublicProjectionStore | null = null;
const inFlightRefreshes = new Set<Promise<void>>();

export function setPublicProjectionStoreForTests(store: PublicProjectionStore | null): void {
  customStoreForTests = store;
}

export function activePublicProjectionStore(
  env: NodeJS.ProcessEnv = process.env,
): PublicProjectionStore {
  if (customStoreForTests) return customStoreForTests;
  if (env.HOUSE_PUBLIC_PROJECTIONS_DISABLED === "1") return DISABLED_PROJECTION_STORE;
  if (isS3DataStorageConfigured(env)) return createS3PublicProjectionStore();
  if (env.NODE_ENV === "test") return DISABLED_PROJECTION_STORE;
  if (env.NODE_ENV === "production") return DISABLED_PROJECTION_STORE;
  return createLocalFsPublicProjectionStore();
}

export async function flushPendingPublicProjectionRefreshes(): Promise<void> {
  while (inFlightRefreshes.size > 0) {
    await Promise.allSettled([...inFlightRefreshes]);
  }
}

function trackRefresh(promise: Promise<void>): Promise<void> {
  const tracked = promise.finally(() => {
    inFlightRefreshes.delete(tracked);
  });
  inFlightRefreshes.add(tracked);
  return tracked;
}

// ---------------------------------------------------------------------------
// Projection document shapes
// ---------------------------------------------------------------------------

export interface PublicSeasonsIndexSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  seasons: PublicSeasonIdentity[];
}

export interface PublicPostgameTrailersIndexSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  trailers: PublicPostgameTrailerIndexItem[];
}

export type PublicSeasonDashboardWithEnrollment = PublicSeasonDashboard & {
  enrollment: Awaited<ReturnType<typeof readSeasonEnrollment>>;
};

export interface PublicSeasonGameSummary {
  id: string;
  slug: string;
  gameKind: string;
  status: string;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export type PublicChampionshipSnapshot = NonNullable<
  Awaited<ReturnType<typeof readChampionship>>
>;

export interface PublicQueueSnapshot {
  acceptingSeasonId: string | null;
  count: number;
  nextDrawAt: string;
  nextGameTime: string;
  todayGame: {
    id: string;
    slug: string;
    status: string;
    season?: GameSeasonIdentity;
    kernelHealth?: Awaited<ReturnType<typeof getRedactedKernelHealth>>;
  } | null;
}

export interface PublicSeasonBundleSnapshot {
  schemaVersion: 2;
  generatedAt: string;
  /** Earliest future admissionStartsAt / admissionClosesAt boundary among active seasons; null if none. */
  admissionBoundaryAt: string | null;
  seasons: PublicSeasonIdentity[];
  selectedSlug: string | null;
  dashboard: PublicSeasonDashboardWithEnrollment | null;
  games: PublicSeasonGameSummary[];
  /** Cursor for fetching additional season games beyond the default 24-game bundle page; omitted on legacy snapshots. */
  gamesNextCursor?: string | null;
  championships: PublicChampionshipSnapshot[];
  publicQueue: PublicQueueSnapshot;
}

export interface PublicGamesOverviewSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  seasons: PublicSeasonIdentity[];
  pages: Record<string, PublicGamesPageResult>;
}

export interface PublicRecentlyFinishedGameSnapshot {
  id: string;
  slug: string;
  gameKind: HouseGameKind;
  completedAt: string | null;
  title: string;
  cast: Array<{
    id: string;
    name: string;
    avatarUrl: string | null;
    personaKey: string | null;
  }>;
}

export interface PublicRecentlyFinishedSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  games: PublicRecentlyFinishedGameSnapshot[];
}

export interface PublicGameEntryMetadataSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  id: string;
  slug: string;
  gameKind: HouseGameKind;
  status: string;
  visibility: "public" | "unlisted";
  title: string;
  description: string;
  coverUrl: string | null;
  /** Opening cast (top 4) for social share cards; optional for backwards compatibility with earlier snapshots. */
  cast?: Array<{ id: string; name: string }>;
}

export interface ProjectionReadResult<T> {
  data: T;
  body: string;
  etag: string;
  source: "hit" | "miss";
  dbState: "bypassed" | "warm" | "woken";
  cacheablePublic: boolean;
}

// ---------------------------------------------------------------------------
// Key helpers
// ---------------------------------------------------------------------------

export {
  type HomepageCuratedScene,
  type HomepageSceneActor,
  type HomepageSceneBeat,
  type PublicHomepageScenesSnapshot,
};

export const PROJECTION_KEYS = {
  seasonsIndex: "seasons/index.json",
  postgameTrailersIndex: "postgame-trailers/index.json",
  seasonsDefaultBundle: "seasons/default-bundle.json",
  seasonBundleBySlug: (slug: string) => `seasons/by-slug/${slug}.json`,
  seasonReceiptTotalsBySlug: (slug: string) => `seasons/receipt-totals/${slug}.json`,
  gamesOverviewDefault: "games/overview/default.json",
  gamesRecentlyFinished: "games/recently-finished.json",
  homepageScenes: "homepage/scenes.json",
  completedGameEntry: (slug: string) => `games/completed/${slug}.json`,
  ...PROFILE_PROJECTION_KEYS,
  ...GAME_PROJECTION_KEYS,
} as const;

// ---------------------------------------------------------------------------
// Builders (PostgreSQL -> canonical public snapshot JSON)
// ---------------------------------------------------------------------------

function pickDefaultSeason(
  seasons: PublicSeasonIdentity[],
  requestedSlug?: string | null,
): PublicSeasonIdentity | null {
  return (requestedSlug
    ? seasons.find((s) => s.slug === requestedSlug || s.id === requestedSlug)
    : undefined)
    ?? seasons.find((s) => s.status === "active")
    ?? seasons.find((s) => s.status === "closing")
    ?? seasons.find((s) => Boolean(s.finalizedAt))
    ?? seasons[0]
    ?? null;
}

function nextAdmissionBoundary(
  seasons: PublicSeasonIdentity[],
  nowMs: number,
): string | null {
  let earliestMs: number | null = null;
  for (const season of seasons) {
    if (season.status !== "active") continue;
    for (const ts of [season.admissionStartsAt, season.admissionClosesAt]) {
      if (!ts) continue;
      const parsed = Date.parse(ts);
      if (Number.isFinite(parsed) && parsed > nowMs) {
        if (earliestMs === null || parsed < earliestMs) earliestMs = parsed;
      }
    }
  }
  return earliestMs !== null ? new Date(earliestMs).toISOString() : null;
}

async function buildPublicQueueSnapshot(
  db: DrizzleDB,
  now: Date,
): Promise<PublicQueueSnapshot> {
  const nowIso = now.toISOString();
  const [activeSeason, countRows, todayGameRows] = await Promise.all([
    getActiveSeason(db, nowIso),
    db.select({ count: sql<number>`count(*)::int` }).from(schema.freeGameQueue),
    db
      .select({
        id: schema.games.id,
        slug: schema.games.slug,
        status: schema.games.status,
        seasonId: schema.games.seasonId,
        createdAt: schema.games.createdAt,
      })
      .from(schema.games)
      .where(and(eq(schema.games.trackType, "free"), publicGameFilter()))
      .orderBy(desc(schema.games.createdAt))
      .limit(1),
  ]);

  const todayGame = todayGameRows[0] ?? null;
  const [seasonById, kernelHealth] = todayGame
    ? await Promise.all([
        getGameSeasonIdentityMap(db, [todayGame.seasonId]),
        getRedactedKernelHealth(db, todayGame.id),
      ])
    : [new Map<string, GameSeasonIdentity>(), undefined];

  return {
    acceptingSeasonId: activeSeason?.id ?? null,
    count: countRows[0]?.count ?? 0,
    nextDrawAt: getNextDailyFreeDrawAt(now),
    nextGameTime: getNextFreeGameTime(now),
    todayGame: todayGame
      ? {
          id: todayGame.id,
          slug: todayGame.slug,
          status: todayGame.status,
          ...(todayGame.seasonId && seasonById.get(todayGame.seasonId)
            ? { season: seasonById.get(todayGame.seasonId) }
            : {}),
          kernelHealth,
        }
      : null,
  };
}

export async function buildPublicSeasonsIndexSnapshot(
  db: DrizzleDB,
  now = new Date(),
): Promise<PublicSeasonsIndexSnapshot> {
  const seasons = await listPublicSeasons(db);
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    seasons,
  };
}

export async function buildPublicSeasonBundleSnapshot(
  db: DrizzleDB,
  requestedSlug?: string | null,
  options: {
    now?: Date;
    preloadedSeasons?: PublicSeasonIdentity[];
    preloadedPublicQueue?: PublicQueueSnapshot;
  } = {},
): Promise<{
  snapshot: PublicSeasonBundleSnapshot;
  matchedRequestedSlug: boolean;
  isDefaultSeason: boolean;
}> {
  const now = options.now ?? new Date();
  const [seasons, publicQueue] = await Promise.all([
    options.preloadedSeasons ? Promise.resolve(options.preloadedSeasons) : listPublicSeasons(db),
    options.preloadedPublicQueue
      ? Promise.resolve(options.preloadedPublicQueue)
      : buildPublicQueueSnapshot(db, now),
  ]);

  const defaultSelected = pickDefaultSeason(seasons, null);
  const selected = pickDefaultSeason(seasons, requestedSlug);
  const matchedRequestedSlug = Boolean(
    requestedSlug && seasons.some((season) => season.slug === requestedSlug || season.id === requestedSlug),
  );
  const isDefaultSeason = (selected?.slug ?? null) === (defaultSelected?.slug ?? null);

  if (!selected) {
    return {
      snapshot: {
        schemaVersion: 2,
        generatedAt: now.toISOString(),
        admissionBoundaryAt: nextAdmissionBoundary(seasons, now.getTime()),
        seasons,
        selectedSlug: null,
        dashboard: null,
        games: [],
        gamesNextCursor: null,
        championships: [],
        publicQueue,
      },
      matchedRequestedSlug,
      isDefaultSeason,
    };
  }

  const [dashboard, gamesResult] = await Promise.all([
    getPublicSeasonDashboard(db, selected.slug),
    getPublicSeasonGames(db, selected.slug),
  ]);

  const [enrollment, championships] = await Promise.all([
    dashboard ? readSeasonEnrollment(db, dashboard.season, false, now) : Promise.resolve(null),
    dashboard
      ? Promise.all(
          (dashboard.championships ?? []).map((event) => readChampionship(db, event.slug)),
        ).then((rows) =>
          rows.filter((event): event is PublicChampionshipSnapshot => event !== null),
        )
      : Promise.resolve([]),
  ]);

  return {
    snapshot: {
      schemaVersion: 2,
      generatedAt: now.toISOString(),
      admissionBoundaryAt: nextAdmissionBoundary(seasons, now.getTime()),
      seasons,
      selectedSlug: selected.slug,
      dashboard: dashboard ? { ...dashboard, enrollment } : null,
      games: gamesResult?.games ?? [],
      gamesNextCursor: gamesResult?.nextCursor ?? null,
      championships,
      publicQueue,
    },
    matchedRequestedSlug,
    isDefaultSeason,
  };
}

/**
 * Computes the exact default `/games` overview shelf query strings matching
 * `packages/web/src/app/games/paged-overview-queries.ts`.
 */
export function defaultOverviewShelfQueries(seasons: PublicSeasonIdentity[]): string[] {
  const active = seasons.find((season) => season.status === "active");
  const enabled = enabledGameKinds();
  const influence = enabled.includes("influence");
  const werewolf = enabled.includes("werewolf");
  const common = { status: "nonwaiting", category: "all", limit: "8" };
  const queries: string[] = [];
  const add = (filters: Record<string, string>) => {
    queries.push(new URLSearchParams({ ...common, ...filters }).toString());
  };
  add({ kind: "all", status: "waiting", collection: "all" });
  if (influence && active) {
    add({ kind: "influence", collection: "season", season: active.id });
  }
  if (werewolf) {
    add({ kind: "werewolf", collection: "all" });
  }
  if (influence) {
    add({
      kind: "influence",
      collection: "all",
      ...(active ? { excludeSeason: active.id } : {}),
    });
  }
  return queries;
}

export async function buildPublicGamesOverviewSnapshot(
  db: DrizzleDB,
  options: { now?: Date; preloadedSeasons?: PublicSeasonIdentity[] } = {},
): Promise<PublicGamesOverviewSnapshot> {
  const now = options.now ?? new Date();
  const seasons = options.preloadedSeasons ?? (await listPublicSeasons(db));
  const queries = defaultOverviewShelfQueries(seasons);
  const entries = await Promise.all(
    queries.map(async (query) => [query, await readPublicGamesPage(db, new URLSearchParams(query))] as const),
  );
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    seasons,
    pages: Object.fromEntries(entries),
  };
}

export async function buildPublicRecentlyFinishedSnapshot(
  db: DrizzleDB,
  now = new Date(),
): Promise<PublicRecentlyFinishedSnapshot> {
  const kinds = enabledGameKinds();
  if (!kinds.length) {
    return { schemaVersion: 1, generatedAt: now.toISOString(), games: [] };
  }
  const rows = await db
    .selectDistinctOn([schema.games.gameKind], {
      id: schema.games.id,
      slug: schema.games.slug,
      gameKind: schema.games.gameKind,
      status: schema.games.status,
      seasonId: schema.games.seasonId,
      endedAt: schema.games.endedAt,
    })
    .from(schema.games)
    .where(
      and(
        inArray(schema.games.gameKind, kinds),
        eq(schema.games.status, "completed"),
        isNotNull(schema.games.endedAt),
        publicGameFilter(),
      ),
    )
    .orderBy(
      asc(schema.games.gameKind),
      desc(sql`${schema.games.endedAt}::timestamptz`),
      asc(schema.games.id),
    );
  const episodes = await readEpisodePresentations(db, rows);
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    games: rows.flatMap((game) => {
      const episode = episodes.get(game.id);
      if (!episode || !isOrdinaryGameKind(game.gameKind)) return [];
      return [{
        id: game.id,
        slug: game.slug,
        gameKind: game.gameKind,
        completedAt: game.endedAt,
        title: episode.title,
        cast: episode.cast.slice(0, 4).map((member) => ({
          id: member.id,
          name: member.name,
          avatarUrl: member.avatarUrl ?? null,
          personaKey: member.personaKey ?? null,
        })),
      }];
    }),
  };
}

export async function buildPublicGameEntryMetadata(
  db: Pick<DrizzleDB, "select">,
  idOrSlug: string,
  now = new Date(),
): Promise<{
  snapshot: PublicGameEntryMetadataSnapshot;
  isCompletedPublic: boolean;
  isIdlePublicNonCompleted: boolean;
  gameRow: {
    id: string;
    slug: string;
    gameKind: string;
    status: string;
    hiddenAt: string | null;
    config: string;
  };
} | null> {
  const [game] = await db
    .select({
      id: schema.games.id,
      slug: schema.games.slug,
      gameKind: schema.games.gameKind,
      status: schema.games.status,
      seasonId: schema.games.seasonId,
      config: schema.games.config,
      hiddenAt: schema.games.hiddenAt,
      title: schema.gameEpisodePresentations.title,
      description: schema.gameEpisodePresentations.description,
      coverUrl: schema.gameEpisodePresentations.coverUrl,
    })
    .from(schema.games)
    .leftJoin(
      schema.gameEpisodePresentations,
      eq(schema.gameEpisodePresentations.gameId, schema.games.id),
    )
    .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)))
    .limit(1);

  if (!game || !isViewerGame(game) || !isOrdinaryGameKind(game.gameKind)) return null;
  const visibility = storedGameVisibility(game.config);
  const cast = ((await readEpisodeCast(db, [game])).get(game.id) ?? [])
    .slice(0, 4)
    .map(({ id, name }) => ({ id, name }));
  const snapshot: PublicGameEntryMetadataSnapshot = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    id: game.id,
    slug: game.slug,
    gameKind: game.gameKind,
    status: game.status,
    visibility,
    title: game.title ?? game.slug,
    description: game.description ?? DEFAULT_CARD_DESCRIPTION,
    coverUrl: game.coverUrl ?? null,
    cast,
  };
  const isCompletedPublic =
    game.status === "completed" && !game.hiddenAt && visibility === "public";
  const isIdlePublicNonCompleted = isCacheableIdlePublicNonCompletedGame(game);
  return { snapshot, isCompletedPublic, isIdlePublicNonCompleted, gameRow: game };
}

// ---------------------------------------------------------------------------
// Read-through helpers (S3 first -> 0 DB queries on hit -> DB wake + backfill on miss)
// ---------------------------------------------------------------------------

function applyFreshSeasonBundleClock(
  snapshot: PublicSeasonBundleSnapshot,
  now: Date,
): PublicSeasonBundleSnapshot {
  const nextDrawAt = getNextDailyFreeDrawAt(now);
  const nextGameTime = getNextFreeGameTime(now);
  return {
    ...snapshot,
    publicQueue: {
      ...snapshot.publicQueue,
      nextDrawAt,
      nextGameTime,
    },
    dashboard: snapshot.dashboard
      ? {
          ...snapshot.dashboard,
          enrollment: snapshot.dashboard.enrollment
            ? {
                ...snapshot.dashboard.enrollment,
                nextDrawAt,
              }
            : null,
        }
      : null,
  };
}

export function isSeasonBundleExpiredByAdmissionBoundary(
  snapshot: PublicSeasonBundleSnapshot,
  nowMs: number,
): boolean {
  if (!snapshot.admissionBoundaryAt) return false;
  const boundaryMs = Date.parse(snapshot.admissionBoundaryAt);
  return Number.isFinite(boundaryMs) && nowMs >= boundaryMs;
}

async function tryStoreGetJson<T>(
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
    console.warn("[public-projections] Snapshot read failed; falling back to database", {
      key,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function tryStorePutJson(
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
      console.warn("[public-projections] Snapshot write failed; continuing with live response", {
        key,
        backend: store.backend,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { body, etag: computeProjectionEtag(body) };
}

function isSeasonsIndexSnapshot(value: unknown): value is PublicSeasonsIndexSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.schemaVersion === 1 && Array.isArray(record.seasons);
}

function isPostgameTrailersIndexSnapshot(
  value: unknown,
): value is PublicPostgameTrailersIndexSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.schemaVersion === 1
    && Array.isArray(record.trailers)
    && record.trailers.every((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
      const item = entry as Record<string, unknown>;
      const media = item.media as Record<string, unknown> | undefined;
      return (
        typeof item.slug === "string"
        && (item.gameKind === "influence" || item.gameKind === "werewolf")
        && typeof item.gameTitle === "string"
        && Boolean(media && typeof media === "object" && media.status === "ready" && typeof media.publishedAt === "string")
      );
    })
  );
}

function isSeasonBundleSnapshot(value: unknown): value is PublicSeasonBundleSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.schemaVersion === 2
    && Array.isArray(record.seasons)
    && Array.isArray(record.games)
    && record.games.every((game) => isOrdinaryGameKind(game?.gameKind))
    && (
      record.gamesNextCursor === undefined
      || record.gamesNextCursor === null
      || typeof record.gamesNextCursor === "string"
    )
    && Array.isArray(record.championships)
    && Boolean(record.publicQueue && typeof record.publicQueue === "object")
  );
}

function isRecentlyFinishedSnapshot(value: unknown): value is PublicRecentlyFinishedSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.schemaVersion === 1 && Array.isArray(record.games)
    && record.games.every((game) => isOrdinaryGameKind(game?.gameKind));
}

export interface ReadProjectionOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  now?: () => Date;
  store?: PublicProjectionStore;
}

export async function buildPublicPostgameTrailersSnapshot(
  db: Pick<DrizzleDB, "select">,
  now = new Date(),
): Promise<PublicPostgameTrailersIndexSnapshot> {
  const index = await listPublicPostgameTrailers(db);
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    trailers: index.trailers,
  };
}

export async function readPublicPostgameTrailersSnapshot(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
): Promise<ProjectionReadResult<PublicPostgameTrailersIndexSnapshot>> {
  const store = options.store ?? activePublicProjectionStore();
  const cached = await tryStoreGetJson(
    store,
    PROJECTION_KEYS.postgameTrailersIndex,
    isPostgameTrailersIndexSnapshot,
  );
  if (cached) {
    const body = JSON.stringify(cached);
    return {
      data: cached,
      body,
      etag: computeProjectionEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: true,
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  const buildAndPersist = async (readDb: Pick<DrizzleDB, "select">) => {
    const snapshot = await buildPublicPostgameTrailersSnapshot(readDb, now);
    const { body, etag } = await tryStorePutJson(
      store,
      PROJECTION_KEYS.postgameTrailersIndex,
      snapshot,
    );
    return { snapshot, body, etag };
  };
  const built = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "postgame-trailers-index", (tx) =>
        buildAndPersist(tx as unknown as Pick<DrizzleDB, "select">),
      )
    : await buildAndPersist(db);

  return {
    data: built.snapshot,
    body: built.body,
    etag: built.etag,
    source: "miss",
    dbState,
    cacheablePublic: true,
  };
}

export async function tryReadPublicSeasonsIndexFromStore(
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<PublicSeasonsIndexSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  return tryStoreGetJson(store, PROJECTION_KEYS.seasonsIndex, isSeasonsIndexSnapshot);
}

export async function readPublicSeasonsIndexSnapshot(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
): Promise<ProjectionReadResult<PublicSeasonsIndexSnapshot>> {
  const store = options.store ?? activePublicProjectionStore();
  const cached = await tryReadPublicSeasonsIndexFromStore({ store });
  if (cached) {
    const body = JSON.stringify(cached);
    return {
      data: cached,
      body,
      etag: computeProjectionEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: true,
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  const buildAndPersist = async (readDb: DrizzleDB) => {
    if (store.backend !== "disabled") {
      // Recheck under the "season-bundle" lock so a queued index miss does not
      // evict canonical bundles that a preceding writer just rebuilt and published.
      const existing = await tryReadPublicSeasonsIndexFromStore({ store });
      if (existing) {
        const body = JSON.stringify(existing);
        return { snapshot: existing, body, etag: computeProjectionEtag(body) };
      }
    }
    const snapshot = await buildPublicSeasonsIndexSnapshot(readDb, now);
    const body = JSON.stringify(snapshot);
    const etag = computeProjectionEtag(body);
    if (store.backend === "disabled") {
      return { snapshot, body, etag };
    }
    // When seasons/index.json is missing, any pre-existing by-slug or default
    // bundles in storage are unvalidated. Purge them under the "season-bundle"
    // lock BEFORE publishing the refreshed index so index read-through can never
    // reattach to stale dashboards.
    const unvalidatedKeys = new Set<string>([PROJECTION_KEYS.seasonsDefaultBundle]);
    for (const season of snapshot.seasons) {
      if (isValidProjectionSlug(season.slug)) {
        unvalidatedKeys.add(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
        unvalidatedKeys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
      }
    }
    const deleteResults = await Promise.allSettled(
      [...unvalidatedKeys].map((key) => store.delete(key)),
    );
    if (deleteResults.every((result) => result.status === "fulfilled")) {
      await tryStorePutJson(store, PROJECTION_KEYS.seasonsIndex, snapshot);
    }
    return { snapshot, body, etag };
  };
  const { snapshot, body, etag } = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "season-bundle", (tx) =>
        buildAndPersist(tx as unknown as DrizzleDB),
      )
    : await buildAndPersist(db);
  return {
    data: snapshot,
    body,
    etag,
    source: "miss",
    dbState,
    cacheablePublic: true,
  };
}

export interface SeasonReceiptTotalsSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  seasonId: string;
  seasonSlug: string;
  totalsByAgent: Record<string, number>;
}

function isSeasonReceiptTotalsSnapshot(value: unknown): value is SeasonReceiptTotalsSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (
    r.schemaVersion !== 1
    || typeof r.generatedAt !== "string"
    || typeof r.seasonId !== "string"
    || typeof r.seasonSlug !== "string"
    || !r.totalsByAgent
    || typeof r.totalsByAgent !== "object"
    || Array.isArray(r.totalsByAgent)
  ) {
    return false;
  }
  for (const val of Object.values(r.totalsByAgent as Record<string, unknown>)) {
    if (typeof val !== "number" || !Number.isFinite(val)) return false;
  }
  return true;
}

/**
 * Computes full-scope eligible season receipt totals per agent (matching
 * `getPublicGameCompetitionReceipts`, without the discovery-only visibility
 * filter so hiding another rated game never reduces canonical season points).
 */
export async function buildSeasonReceiptTotalsSnapshot(
  db: Pick<DrizzleDB, "select">,
  seasonId: string,
  seasonSlug: string,
  now = new Date(),
): Promise<SeasonReceiptTotalsSnapshot> {
  const rows = await db
    .select({
      agentProfileId: schema.competitionReceipts.agentProfileId,
      totalPoints: sql<number>`coalesce(sum(${schema.competitionReceipts.totalPoints}), 0)::int`,
    })
    .from(schema.competitionReceipts)
    .innerJoin(schema.games, eq(schema.competitionReceipts.gameId, schema.games.id))
    .where(
      and(
        ordinaryGameFilter(),
        eq(schema.competitionReceipts.seasonId, seasonId),
        eq(schema.competitionReceipts.eligibilityStatus, "eligible"),
      ),
    )
    .groupBy(schema.competitionReceipts.agentProfileId);
  const totalsByAgent: Record<string, number> = {};
  for (const row of rows) {
    totalsByAgent[row.agentProfileId] = row.totalPoints;
  }
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    seasonId,
    seasonSlug,
    totalsByAgent,
  };
}

export async function tryReadSeasonReceiptTotalsFromStore(
  seasonSlug: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<SeasonReceiptTotalsSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled" || !isValidProjectionSlug(seasonSlug)) return null;
  // Validate the freshness index BEFORE fetching receipt totals so a concurrent
  // index republication can never validate receipt bytes read prior to purge.
  const seasonsIndex = await tryReadPublicSeasonsIndexFromStore({ store });
  if (!seasonsIndex || !seasonsIndex.seasons.some((season) => season.slug === seasonSlug)) {
    return null;
  }
  const cached = await store.get(PROJECTION_KEYS.seasonReceiptTotalsBySlug(seasonSlug));
  if (!cached) return null;
  try {
    const parsed: unknown = JSON.parse(cached.body);
    return isSeasonReceiptTotalsSnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function refreshSeasonReceiptTotalsProjection(
  db: DrizzleDB,
  seasonId: string,
  seasonSlug: string,
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
): Promise<void> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled" || !isValidProjectionSlug(seasonSlug)) return;
  const now = options.now?.() ?? new Date();
  await withSnapshotProjectionLock(db, "season-bundle", async (tx) => {
    const totals = await buildSeasonReceiptTotalsSnapshot(
      tx as unknown as DrizzleDB,
      seasonId,
      seasonSlug,
      now,
    );
    await tryStorePutJson(store, PROJECTION_KEYS.seasonReceiptTotalsBySlug(seasonSlug), totals);
  });
}

export async function tryReadPublicSeasonBundleFromStore(
  seasonSlug: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<PublicSeasonBundleSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled" || !isValidProjectionSlug(seasonSlug)) return null;
  // Validate seasons/index.json BEFORE reading the by-slug bundle so concurrent
  // index republication can never validate bundle bytes captured before purge.
  const seasonsIndex = await tryReadPublicSeasonsIndexFromStore({ store });
  if (!seasonsIndex || !seasonsIndex.seasons.some((season) => season.slug === seasonSlug)) {
    return null;
  }
  const cached = await store.get(PROJECTION_KEYS.seasonBundleBySlug(seasonSlug));
  if (!cached) return null;
  try {
    const parsed: unknown = JSON.parse(cached.body);
    return isSeasonBundleSnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Resolves a public season bundle from S3 by either slug OR UUID without
 * waking PostgreSQL. Reads and validates `seasons/index.json` BEFORE reading
 * `seasons/by-slug/<slug>.json` so a concurrent index rebuild can never
 * validate stale bundle bytes fetched prior to purge.
 */
export async function tryReadPublicSeasonBundleByIdOrSlugFromStore(
  idOrSlug: string,
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
): Promise<PublicSeasonBundleSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled") return null;
  const trimmed = idOrSlug.trim();
  if (!trimmed) return null;
  const now = options.now?.() ?? new Date();

  const seasonsIndex = await tryReadPublicSeasonsIndexFromStore({ store });
  if (!seasonsIndex) return null;
  const matched = seasonsIndex.seasons.find(
    (season) => season.id === trimmed || season.slug === trimmed,
  );
  if (!matched || !isValidProjectionSlug(matched.slug)) return null;

  const cached = await tryStoreGetJson(
    store,
    PROJECTION_KEYS.seasonBundleBySlug(matched.slug),
    isSeasonBundleSnapshot,
  );
  if (!cached || isSeasonBundleExpiredByAdmissionBoundary(cached, now.getTime())) {
    return null;
  }
  const resolved = applyFreshSeasonBundleClock(cached, now);
  if (
    resolved.dashboard
    && (resolved.dashboard.season.id === trimmed || resolved.dashboard.season.slug === trimmed)
  ) {
    return resolved;
  }
  return null;
}

export async function readPublicSeasonBundleSnapshot(
  db: DrizzleDB,
  requestedSlug?: string | null,
  options: ReadProjectionOptions = {},
): Promise<ProjectionReadResult<PublicSeasonBundleSnapshot>> {
  const store = options.store ?? activePublicProjectionStore();
  const now = options.now?.() ?? new Date();
  const trimmedSlug = requestedSlug?.trim() || null;

  const hitResult = (
    cached: PublicSeasonBundleSnapshot,
  ): ProjectionReadResult<PublicSeasonBundleSnapshot> => {
    const fresh = applyFreshSeasonBundleClock(cached, now);
    const body = JSON.stringify(fresh);
    return {
      data: fresh,
      body,
      etag: computeProjectionEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: true,
    };
  };

  const readValidBundle = async (key: string): Promise<PublicSeasonBundleSnapshot | null> => {
    const cached = await tryStoreGetJson(store, key, isSeasonBundleSnapshot);
    if (!cached || isSeasonBundleExpiredByAdmissionBoundary(cached, now.getTime())) {
      return null;
    }
    return cached;
  };

  // Validate seasons/index.json BEFORE fetching either default or by-slug
  // bundles so a concurrent index rebuild can never validate pre-purge bytes.
  const seasonsIndex = await tryReadPublicSeasonsIndexFromStore({ store });
  if (seasonsIndex) {
    if (!trimmedSlug) {
      const cached = await readValidBundle(PROJECTION_KEYS.seasonsDefaultBundle);
      if (cached) return hitResult(cached);
    } else {
      const matched = seasonsIndex.seasons.find(
        (season) => season.id === trimmedSlug || season.slug === trimmedSlug,
      );
      if (matched) {
        if (isValidProjectionSlug(matched.slug)) {
          const cached = await readValidBundle(PROJECTION_KEYS.seasonBundleBySlug(matched.slug));
          if (cached) return hitResult(cached);
        }
      } else {
        const cachedDefault = await readValidBundle(PROJECTION_KEYS.seasonsDefaultBundle);
        if (cachedDefault) return hitResult(cachedDefault);
      }
    }
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const built = await buildAndPersistPublicSeasonBundleSnapshot(db, trimmedSlug, store, now);

  const body = JSON.stringify(built.snapshot);
  return {
    data: built.snapshot,
    body,
    etag: computeProjectionEtag(body),
    source: "miss",
    dbState,
    cacheablePublic: true,
  };
}

async function buildAndPersistPublicSeasonBundleSnapshot(
  db: DrizzleDB,
  trimmedSlug: string | null,
  store: PublicProjectionStore,
  now: Date,
) {
  const buildAndPersist = async (readDb: DrizzleDB) => {
    const built = await buildPublicSeasonBundleSnapshot(readDb, trimmedSlug, { now });
    const selectedSlug = built.snapshot.selectedSlug;
    const shouldWriteSelectedSlug = Boolean(
      selectedSlug
      && (built.matchedRequestedSlug || built.isDefaultSeason || !trimmedSlug)
      && isValidProjectionSlug(selectedSlug),
    );
    const receiptTotals =
      shouldWriteSelectedSlug && built.snapshot.dashboard?.season.id && selectedSlug
        ? await buildSeasonReceiptTotalsSnapshot(
            readDb,
            built.snapshot.dashboard.season.id,
            selectedSlug,
            now,
          )
        : null;

    if (store.backend === "disabled") return built;

    // Start storage mutations only after all fallible database reads finish so no
    // in-flight write can outlive the "season-bundle" advisory lock on query error.
    // Always purge target canonical keys before replacing them, and if
    // seasons/index.json was absent, purge all other unvalidated season bundles
    // BEFORE publishing the refreshed index so neither concurrent readers nor
    // cross-season lookups can observe stale dashboards.
    const selectedSlugKey =
      shouldWriteSelectedSlug && selectedSlug
        ? PROJECTION_KEYS.seasonBundleBySlug(selectedSlug)
        : null;
    const receiptTotalsKey =
      shouldWriteSelectedSlug && selectedSlug
        ? PROJECTION_KEYS.seasonReceiptTotalsBySlug(selectedSlug)
        : null;
    const bundleBody = JSON.stringify(built.snapshot);

    const hadSeasonsIndex = (await tryReadPublicSeasonsIndexFromStore({ store })) !== null;
    const targetPreDeleteKeys = new Set<string>();
    if (selectedSlugKey) targetPreDeleteKeys.add(selectedSlugKey);
    if (receiptTotalsKey) targetPreDeleteKeys.add(receiptTotalsKey);
    if (built.isDefaultSeason) targetPreDeleteKeys.add(PROJECTION_KEYS.seasonsDefaultBundle);

    const otherUnvalidatedKeys = new Set<string>();
    if (!hadSeasonsIndex) {
      if (!built.isDefaultSeason) {
        otherUnvalidatedKeys.add(PROJECTION_KEYS.seasonsDefaultBundle);
      }
      for (const season of built.snapshot.seasons) {
        if (!isValidProjectionSlug(season.slug)) continue;
        const slugKey = PROJECTION_KEYS.seasonBundleBySlug(season.slug);
        if (!targetPreDeleteKeys.has(slugKey)) otherUnvalidatedKeys.add(slugKey);
        const totalsKey = PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug);
        if (!targetPreDeleteKeys.has(totalsKey)) otherUnvalidatedKeys.add(totalsKey);
      }
    }

    const targetDeleteStatus = new Map<string, boolean>();
    if (targetPreDeleteKeys.size > 0) {
      const targetKeys = [...targetPreDeleteKeys];
      const targetDeleteResults = await Promise.allSettled(
        targetKeys.map((key) => store.delete(key)),
      );
      for (let i = 0; i < targetKeys.length; i += 1) {
        targetDeleteStatus.set(targetKeys[i]!, targetDeleteResults[i]!.status === "fulfilled");
      }
    }
    let canonicalWriteSucceeded = true;
    if (otherUnvalidatedKeys.size > 0) {
      const otherDeleteResults = await Promise.allSettled(
        [...otherUnvalidatedKeys].map((key) => store.delete(key)),
      );
      if (!otherDeleteResults.every((result) => result.status === "fulfilled")) {
        canonicalWriteSucceeded = false;
      }
    }

    if (selectedSlugKey) {
      try {
        await store.put(selectedSlugKey, bundleBody);
      } catch {
        canonicalWriteSucceeded = false;
        await Promise.allSettled([
          store.delete(selectedSlugKey),
          ...(receiptTotalsKey ? [store.delete(receiptTotalsKey)] : []),
        ]);
      }
    }
    if (built.isDefaultSeason) {
      if (canonicalWriteSucceeded) {
        try {
          await store.put(PROJECTION_KEYS.seasonsDefaultBundle, bundleBody);
        } catch {
          canonicalWriteSucceeded = false;
          await Promise.allSettled([store.delete(PROJECTION_KEYS.seasonsDefaultBundle)]);
        }
      } else {
        await Promise.allSettled([store.delete(PROJECTION_KEYS.seasonsDefaultBundle)]);
      }
    }
    if (receiptTotalsKey && canonicalWriteSucceeded) {
      if (receiptTotals) {
        try {
          await store.put(receiptTotalsKey, JSON.stringify(receiptTotals));
        } catch {
          const preDeleteSucceeded = targetDeleteStatus.get(receiptTotalsKey) === true;
          const cleanupDeleteResults = await Promise.allSettled([store.delete(receiptTotalsKey)]);
          const cleanupDeleteSucceeded = cleanupDeleteResults[0]?.status === "fulfilled";
          if (!preDeleteSucceeded && !cleanupDeleteSucceeded) {
            // Stale receipt totals could not be overwritten or confirmed deleted;
            // withhold seasons/index.json so stale points cannot become readable.
            canonicalWriteSucceeded = false;
          }
        }
      } else if (targetDeleteStatus.get(receiptTotalsKey) !== true) {
        const cleanupDeleteResults = await Promise.allSettled([store.delete(receiptTotalsKey)]);
        if (cleanupDeleteResults[0]?.status !== "fulfilled") {
          canonicalWriteSucceeded = false;
        }
      }
    }
    if (canonicalWriteSucceeded) {
      await tryStorePutJson(store, PROJECTION_KEYS.seasonsIndex, {
        schemaVersion: 1,
        generatedAt: now.toISOString(),
        seasons: built.snapshot.seasons,
      } satisfies PublicSeasonsIndexSnapshot);
    } else {
      await Promise.allSettled([store.delete(PROJECTION_KEYS.seasonsIndex)]);
    }
    return built;
  };
  return store.backend !== "disabled"
    ? withSnapshotProjectionLock(db, "season-bundle", (tx) =>
        buildAndPersist(tx as unknown as DrizzleDB),
      )
    : buildAndPersist(db);
}

/**
 * Unconditionally rebuilds and persists a season's canonical slug bundle and
 * `seasons/index.json` under the `"season-bundle"` lock without short-circuiting
 * on any pre-existing cached slug bundle. Used on UUID dashboard and first-page
 * games misses so a missing index can never expose a stale by-slug bundle on
 * subsequent requests.
 */
export async function refreshPublicSeasonBundleSnapshot(
  db: DrizzleDB,
  requestedSlug: string | null,
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
): Promise<PublicSeasonBundleSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled") return null;
  const now = options.now?.() ?? new Date();
  const trimmedSlug = requestedSlug?.trim() ? requestedSlug.trim() : null;
  const built = await buildAndPersistPublicSeasonBundleSnapshot(db, trimmedSlug, store, now);
  return built.snapshot;
}

export async function readPublicGamesOverviewSnapshot(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
): Promise<ProjectionReadResult<PublicGamesOverviewSnapshot>> {
  const store = options.store ?? activePublicProjectionStore();
  const now = options.now?.() ?? new Date();
  const cached = await tryStoreGetJson(
    store,
    PROJECTION_KEYS.gamesOverviewDefault,
    isGamesOverviewSnapshot,
  );
  if (cached && !isPublicGamesOverviewStaleForActiveInfluence(cached, now.getTime())) {
    const body = JSON.stringify(cached);
    return {
      data: cached,
      body,
      etag: computeProjectionEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: true,
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const buildAndPersist = async (readDb: DrizzleDB) => {
    const snapshot = await buildPublicGamesOverviewSnapshot(readDb, {
      now,
    });
    const { body, etag } = await tryStorePutJson(
      store,
      PROJECTION_KEYS.gamesOverviewDefault,
      snapshot,
    );
    return { snapshot, body, etag };
  };
  const { snapshot, body, etag } = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "games-overview", (tx) =>
        buildAndPersist(tx as unknown as DrizzleDB),
      )
    : await buildAndPersist(db);
  return {
    data: snapshot,
    body,
    etag,
    source: "miss",
    dbState,
    cacheablePublic: true,
  };
}

export async function readPublicRecentlyFinishedSnapshot(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
): Promise<ProjectionReadResult<PublicRecentlyFinishedSnapshot>> {
  const store = options.store ?? activePublicProjectionStore();
  const cached = await tryStoreGetJson(
    store,
    PROJECTION_KEYS.gamesRecentlyFinished,
    isRecentlyFinishedSnapshot,
  );
  if (cached) {
    const body = JSON.stringify(cached);
    return {
      data: cached,
      body,
      etag: computeProjectionEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: true,
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const buildAndPersist = async (readDb: DrizzleDB) => {
    const snapshot = await buildPublicRecentlyFinishedSnapshot(readDb, options.now?.() ?? new Date());
    const { body, etag } = await tryStorePutJson(
      store,
      PROJECTION_KEYS.gamesRecentlyFinished,
      snapshot,
    );
    return { snapshot, body, etag };
  };
  const { snapshot, body, etag } = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "games-recently-finished", (tx) =>
        buildAndPersist(tx as unknown as DrizzleDB),
      )
    : await buildAndPersist(db);
  return {
    data: snapshot,
    body,
    etag,
    source: "miss",
    dbState,
    cacheablePublic: true,
  };
}

export async function readPublicHomepageScenesSnapshot(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
): Promise<ProjectionReadResult<PublicHomepageScenesSnapshot>> {
  const store = options.store ?? activePublicProjectionStore();
  const cached = await tryStoreGetJson(
    store,
    PROJECTION_KEYS.homepageScenes,
    isHomepageScenesSnapshot,
  );
  if (cached) {
    const body = JSON.stringify(cached);
    return {
      data: cached,
      body,
      etag: computeProjectionEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: true,
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const buildAndPersist = async (readDb: DrizzleDB): Promise<{
    snapshot: PublicHomepageScenesSnapshot;
    body: string;
    etag: string;
    source: "hit" | "miss";
  }> => {
    const rechecked = await tryStoreGetJson(
      store,
      PROJECTION_KEYS.homepageScenes,
      isHomepageScenesSnapshot,
    );
    if (rechecked) {
      const body = JSON.stringify(rechecked);
      return {
        snapshot: rechecked,
        body,
        etag: computeProjectionEtag(body),
        source: "hit",
      };
    }
    const snapshot = await buildPublicHomepageScenesSnapshot(readDb, options.now?.() ?? new Date());
    const { body, etag } = await tryStorePutJson(
      store,
      PROJECTION_KEYS.homepageScenes,
      snapshot,
    );
    return { snapshot, body, etag, source: "miss" };
  };
  const { snapshot, body, etag, source } = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "homepage-scenes", (tx) =>
        buildAndPersist(tx as unknown as DrizzleDB),
      )
    : await buildAndPersist(db);
  return {
    data: snapshot,
    body,
    etag,
    source,
    dbState,
    cacheablePublic: true,
  };
}

export async function readPublicGameEntrySnapshot(
  db: DrizzleDB,
  idOrSlug: string,
  options: ReadProjectionOptions & { requireCast?: boolean } = {},
): Promise<ProjectionReadResult<PublicGameEntryMetadataSnapshot> | null> {
  const store = options.store ?? activePublicProjectionStore();
  const trimmed = idOrSlug.trim();
  const cached = await readCompletedGameEntryMetadataFromStore(store, trimmed);
  if (cached && (!options.requireCast || Array.isArray(cached.cast))) {
    const body = JSON.stringify(cached);
    return {
      data: cached,
      body,
      etag: computeProjectionEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: true,
    };
  }
  const idleCached = await readPublicNonCompletedGameEntryFromStore(store, trimmed);
  if (idleCached && (!options.requireCast || Array.isArray(idleCached.cast))) {
    const body = JSON.stringify(idleCached);
    return {
      data: idleCached,
      body,
      etag: computeProjectionEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: false,
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  let built = await buildPublicGameEntryMetadata(db, trimmed, now);
  if (!built) return null;

  if (
    store.backend !== "disabled"
    && (built.isCompletedPublic || built.isIdlePublicNonCompleted)
    && isValidProjectionSlug(built.snapshot.slug)
  ) {
    const refreshed = await withGameProjectionLock(db, built.gameRow.id, async (tx) => {
      const freshBuilt = await buildPublicGameEntryMetadata(tx, built!.gameRow.id, now);
      if (!freshBuilt || !isValidProjectionSlug(freshBuilt.snapshot.slug)) {
        return freshBuilt;
      }
      if (freshBuilt.isCompletedPublic) {
        await Promise.all([
          tryStorePutJson(
            store,
            PROJECTION_KEYS.completedGameEntry(freshBuilt.snapshot.slug),
            freshBuilt.snapshot,
          ),
          writeCompletedGameIdIndexToStore(store, freshBuilt.gameRow),
          purgePublicNonCompletedGameProjections(store, {
            gameId: freshBuilt.gameRow.id,
            gameSlug: freshBuilt.snapshot.slug,
            bestEffort: true,
          }),
        ]);
      } else if (freshBuilt.isIdlePublicNonCompleted) {
        await writePublicNonCompletedGameEntryToStore(store, freshBuilt.snapshot, freshBuilt.gameRow);
      }
      return freshBuilt;
    });
    if (!refreshed) return null;
    built = refreshed;
  }
  const body = JSON.stringify(built.snapshot);
  return {
    data: built.snapshot,
    body,
    etag: computeProjectionEtag(body),
    source: "miss",
    dbState,
    cacheablePublic: built.isCompletedPublic,
  };
}

export async function readPublicGamesCatalogProjection(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readGamesCatalogFromStore(db, { ...options, store });
}

export async function tryReadPublicGamesCatalogProjectionZeroDb(
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
): Promise<PublicGamesCatalogSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  const nowMs = (options.now?.() ?? new Date()).getTime();
  return tryReadPublicGamesCatalogFromStore(store, nowMs);
}

export async function readPublicGamesPageProjection(
  db: DrizzleDB,
  searchParams: URLSearchParams,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readGamesPageFromStore(db, searchParams, { ...options, store });
}

export async function readPublicChampionshipProjection(
  db: DrizzleDB,
  slugOrId: string,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readChampionshipFromStore(db, slugOrId, { ...options, store });
}

export async function readPublicLeaderboardProjection(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readLeaderboardFromStore(db, { ...options, store });
}

export async function readPublicAwardDefinitionsProjection(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readAwardDefinitionsFromStore(db, { ...options, store });
}

export async function readPublicBillingCatalogProjection(
  db: DrizzleDB,
  mode: StripeMode,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readBillingCatalogFromStore(db, mode, { ...options, store });
}

export async function readPublicSignupBucketProjection(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readSignupBucketFromStore(db, { ...options, store });
}

export async function readPublicInviteRequiredProjection(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readInviteRequiredFromStore(db, { ...options, store });
}

export async function readOccupiedAgentNamesProjectionZeroDb(
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<string[] | null> {
  const store = options.store ?? activePublicProjectionStore();
  return readOccupiedAgentNamesSnapshotZeroDb(store);
}

export async function readPublicShareLinkProjection(
  db: DrizzleDB,
  code: string,
  options: ReadProjectionOptions & { issueOpenTicket?: boolean } = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readShareLinkFromStore(db, code, { ...options, store });
}

export async function readCompletedGameEntryMetadataProjection(
  idOrSlug: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readCompletedGameEntryMetadataFromStore(store, idOrSlug);
}

export async function readCompletedGameViewProjection<T>(
  idOrSlug: string,
  view: CompletedGameViewName,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<CompletedGameViewEnvelope<T> | null> {
  const store = options.store ?? activePublicProjectionStore();
  return readCompletedGameViewFromStore<T>(store, idOrSlug, view);
}

export async function writeCompletedGameViewProjection<T>(
  db: DrizzleDB,
  game: { id: string; slug: string; gameKind: string; status: string; hiddenAt: string | null; config: string },
  view: CompletedGameViewName,
  payload: T,
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
): Promise<boolean> {
  const store = options.store ?? activePublicProjectionStore();
  return writeCompletedGameViewToStore(db, store, game, view, payload, options.now?.() ?? new Date());
}

export async function mergeCompletedGameViewMapProjection<V>(
  db: DrizzleDB,
  game: { id: string; slug: string; gameKind: string; status: string; hiddenAt: string | null; config: string },
  view: CompletedGameViewName,
  mergeEntries: (
    existing: Record<string, V>,
    tx: DrizzleDB,
  ) => Record<string, V> | null | Promise<Record<string, V> | null>,
  options: Pick<ReadProjectionOptions, "store" | "now"> & { strictWrite?: boolean } = {},
): Promise<boolean> {
  const store = options.store ?? activePublicProjectionStore();
  return mergeCompletedGameViewMapToStore(
    db,
    store,
    game,
    view,
    mergeEntries,
    options.now?.() ?? new Date(),
    options.strictWrite ? { strictWrite: true } : undefined,
  );
}

export async function readPublicNonCompletedGameEntryProjection(
  idOrSlug: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<PublicGameEntryMetadataSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  return readPublicNonCompletedGameEntryFromStore(store, idOrSlug);
}

export async function readPublicNonCompletedGameViewProjection<T>(
  idOrSlug: string,
  view: PublicNonCompletedGameViewName,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<PublicNonCompletedGameViewEnvelope<T> | null> {
  const store = options.store ?? activePublicProjectionStore();
  return readPublicNonCompletedGameViewFromStore<T>(store, idOrSlug, view);
}

export async function buildAndWritePublicNonCompletedGameViewProjection<T>(
  db: DrizzleDB,
  game: typeof schema.games.$inferSelect,
  view: PublicNonCompletedGameViewName,
  build: (
    tx: DrizzleDB,
    freshGame: typeof schema.games.$inferSelect,
  ) => Promise<{ payload: T; shouldCache?: boolean }>,
  options: Pick<ReadProjectionOptions, "store" | "now"> & { onWritten?: () => void } = {},
): Promise<T> {
  const store = options.store ?? activePublicProjectionStore();
  return buildAndWritePublicNonCompletedGameViewToStore(db, store, game, view, build, {
    now: options.now?.() ?? new Date(),
    onWritten: options.onWritten,
  });
}

export async function readPublicNonCompletedCardPortraitsProjection<T>(
  idOrSlug: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<PublicNonCompletedCardPortraitsEnvelope<T> | null> {
  const store = options.store ?? activePublicProjectionStore();
  return readPublicNonCompletedCardPortraitsFromStore<T>(store, idOrSlug);
}

export async function mergePublicNonCompletedCardPortraitsProjection<V>(
  db: DrizzleDB,
  game: { id: string; slug: string; gameKind: string; status: string; hiddenAt: string | null; config: string },
  mergeEntries: (
    existing: Record<string, V>,
    tx: DrizzleDB,
  ) => Record<string, V> | null | Promise<Record<string, V> | null>,
  options: Pick<ReadProjectionOptions, "store" | "now"> & { strictWrite?: boolean } = {},
): Promise<boolean> {
  const store = options.store ?? activePublicProjectionStore();
  return mergePublicNonCompletedCardPortraitsToStore(
    db,
    store,
    game,
    mergeEntries,
    options.now?.() ?? new Date(),
    options.strictWrite ? { strictWrite: true } : undefined,
  );
}

export async function buildAndWriteCompletedGameViewProjection<T>(
  db: DrizzleDB,
  game: { id: string; slug: string; gameKind: string; status: string; hiddenAt: string | null; config: string },
  view: CompletedGameViewName,
  build: (tx: DrizzleDB) => Promise<{ payload: T; shouldCache?: boolean; additionalViews?: readonly CompletedGameViewName[] }>,
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
): Promise<T> {
  const store = options.store ?? activePublicProjectionStore();
  return buildAndWriteCompletedGameViewToStore(db, store, game, view, build, options.now?.() ?? new Date());
}

export async function readPublicAgentImagePointer(
  hash: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readPublicAgentImagePointerFromStore(store, hash);
}

export async function writePublicAgentImagePointer(
  hash: string,
  payload: StoredPayloadPointerDoc["payload"],
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return writePublicAgentImagePointerToStore(store, hash, payload, options.now?.() ?? new Date());
}

export async function deletePublicAgentImagePointer(
  hash: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return deletePublicAgentImagePointerFromStore(store, hash);
}

export async function readVoiceSamplePointer(
  version: string,
  voice: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readVoiceSamplePointerFromStore(store, version, voice);
}

export async function writeVoiceSamplePointer(
  version: string,
  voice: string,
  payload: StoredPayloadPointerDoc["payload"],
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return writeVoiceSamplePointerToStore(store, version, voice, payload, options.now?.() ?? new Date());
}

export async function readPublicAgentProfileSnapshot(
  db: DrizzleDB,
  agentId: string,
  gameKind: ParticipationFilter = "all",
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readAgentProfileFromStore(db, agentId, gameKind, {
    ...options,
    store,
  });
}

export async function readPublicAgentCardSnapshot(
  db: DrizzleDB,
  agentId: string,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readAgentCardFromStore(db, agentId, {
    ...options,
    store,
  });
}

export async function readPublicAgentArtworkSourceFromStore(
  agentId: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<PublicAgentArtworkSourceSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  return tryReadPublicAgentArtworkSource(agentId, store);
}

export async function backfillPublicAgentArtworkSourceInStore(
  db: DrizzleDB,
  agentId: string,
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
): Promise<PublicAgentArtworkSourceSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  return backfillPublicAgentArtworkSource(db, store, agentId, options.now?.() ?? new Date());
}

export async function readPublicAgentArtworkDerivativeFromStore(
  agentId: string,
  version: string,
  kind: PublicAgentArtworkKind,
  width: PublicAgentArtworkWidth,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<StoredPublicBinary | null> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled" || !store.getBinary) return null;
  const key = agentArtworkCacheKey(agentId, version, kind, width);
  try {
    return await store.getBinary(key);
  } catch (error) {
    console.warn("[public-projections] Artwork derivative cache read failed; falling back to render", {
      key,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function writePublicAgentArtworkDerivativeInStore(
  agentId: string,
  version: string,
  kind: PublicAgentArtworkKind,
  width: PublicAgentArtworkWidth,
  bytes: Uint8Array,
  contentType: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<boolean> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled" || !store.putBinary) return false;
  const key = agentArtworkCacheKey(agentId, version, kind, width);
  try {
    await store.putBinary(key, bytes, contentType);
    return true;
  } catch (error) {
    console.warn("[public-projections] Artwork derivative cache write failed; continuing with response", {
      key,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

export async function deletePublicAgentArtworkDerivativeInStore(
  agentId: string,
  version: string,
  kind: PublicAgentArtworkKind,
  width: PublicAgentArtworkWidth,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<void> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled") return;
  const key = agentArtworkCacheKey(agentId, version, kind, width);
  try {
    if (store.deleteBinary) {
      await store.deleteBinary(key);
    } else {
      await store.delete(key);
    }
  } catch (error) {
    console.warn("[public-projections] Artwork derivative cache cleanup failed", {
      key,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function purgePublicAgentArtworkCacheInStore(
  agentId: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<number> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled" || !store.deletePrefix) return 0;
  const prefix = agentArtworkCachePrefix(agentId);
  try {
    return await store.deletePrefix(prefix);
  } catch (error) {
    console.warn("[public-projections] Artwork derivative cache purge failed", {
      prefix,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

export async function readPublicPlayerProfileSnapshot(
  db: DrizzleDB,
  identifier: string,
  gameKind: ParticipationFilter = "all",
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readPlayerProfileFromStore(db, identifier, gameKind, {
    ...options,
    store,
  });
}

export async function tryReadPublicPlayerProfileProjectionZeroDb(
  identifier: string,
  gameKind: ParticipationFilter = "all",
  options: Pick<ReadProjectionOptions, "store"> = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return tryReadPublicPlayerProfileFromStore(store, identifier, gameKind);
}

export async function readPublicPlayerHistoryPageSnapshot(
  db: DrizzleDB,
  identifier: string,
  gameKind: ParticipationFilter = "all",
  cursor: import("./house-participation.js").HistoryCursor | null = null,
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readPlayerHistoryPageFromStore(db, identifier, gameKind, cursor, {
    ...options,
    store,
  });
}

export async function readPublicPlayerHistoryFirstPageSnapshot(
  db: DrizzleDB,
  identifier: string,
  gameKind: ParticipationFilter = "all",
  options: ReadProjectionOptions = {},
) {
  const store = options.store ?? activePublicProjectionStore();
  return readPlayerHistoryFirstPageFromStore(db, identifier, gameKind, {
    ...options,
    store,
  });
}

// ---------------------------------------------------------------------------
// Event-driven transition invalidation / rebuild hooks
// ---------------------------------------------------------------------------

export type PublicProjectionTransition =
  | { kind: "queue_changed" }
  | { kind: "season_changed"; seasonId?: string | null; seasonSlug?: string | null }
  | { kind: "championship_changed"; seasonId?: string | null; eventId?: string | null }
  | { kind: "award_definitions_changed" }
  | { kind: "billing_catalog_changed"; stripeMode?: StripeMode | null }
  | { kind: "auth_settings_changed" }
  | { kind: "game_live_summary_changed"; gameId: string; gameSlug?: string | null; seasonId?: string | null }
  | {
      kind: "game_changed";
      gameId?: string | null;
      gameSlug?: string | null;
      seasonId?: string | null;
      /** Optional completed-game views to invalidate and re-warm in place without purging immutable replay views. */
      views?: readonly CompletedGameViewName[];
      /** When true on a full-game invalidation of a completed public game (e.g. postgame audio ready), re-warm all completed views while Aurora is already awake. */
      rewarmCompleted?: boolean;
    }
  | { kind: "game_completed"; gameId?: string | null; gameSlug?: string | null; seasonId?: string | null }
  | { kind: "game_hidden"; gameId?: string | null; gameSlug?: string | null; seasonId?: string | null }
  | { kind: "game_card_portraits_warm"; gameId: string; gameSlug?: string | null }
  | { kind: "agent_profile_updated"; agentId: string; ownerUserId?: string | null }
  | { kind: "agent_visibility_changed"; agentId: string; ownerUserId?: string | null; ownerPublicId?: string | null }
  | { kind: "player_profile_updated"; userId?: string | null; userPublicId?: string | null; previousHandle?: string | null }
  | { kind: "player_visibility_changed"; userId?: string | null; userPublicId?: string | null; previousHandle?: string | null; agentIds?: string[] }
  | { kind: "all" };

async function resolveGameContext(
  db: DrizzleDB,
  gameId?: string | null,
  gameSlug?: string | null,
  seasonId?: string | null,
): Promise<{ id: string | null; slug: string | null; seasonId: string | null; status: string | null }> {
  if (!gameId && !gameSlug) {
    return { id: null, slug: gameSlug ?? null, seasonId: seasonId ?? null, status: null };
  }
  const [row] = await db
    .select({
      id: schema.games.id,
      slug: schema.games.slug,
      seasonId: schema.games.seasonId,
      status: schema.games.status,
    })
    .from(schema.games)
    .where(
      gameId
        ? or(eq(schema.games.id, gameId), eq(schema.games.slug, gameId))
        : eq(schema.games.slug, gameSlug!),
    )
    .limit(1);
  return {
    id: row?.id ?? gameId ?? null,
    slug: row?.slug ?? gameSlug ?? null,
    seasonId: row?.seasonId ?? seasonId ?? null,
    status: row?.status ?? null,
  };
}

export async function refreshPublicProjectionsForTransition(
  db: DrizzleDB,
  transition: PublicProjectionTransition,
  options: { store?: PublicProjectionStore; now?: Date } = {},
): Promise<{ updatedKeys: string[]; deletedKeys: string[] }> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled") {
    return { updatedKeys: [], deletedKeys: [] };
  }

  const now = options.now ?? new Date();
  const updatedKeys: string[] = [];
  const deletedKeys: string[] = [];

  const put = async (key: string, payload: unknown) => {
    await store.put(key, JSON.stringify(payload));
    updatedKeys.push(key);
  };
  const recordCounts = (counts: { updatedKeys: string[]; deletedKeys: string[] }) => {
    updatedKeys.push(...counts.updatedKeys);
    deletedKeys.push(...counts.deletedKeys);
  };

  const refreshProfileSet = async (
    agentIds: readonly string[],
    userIds: readonly string[],
  ) => {
    const uniqueAgents = [...new Set(agentIds.filter((id) => isValidPublicAgentId(id)))];
    const uniqueUsers = [...new Set(userIds.filter(Boolean))];
    for (const agentId of uniqueAgents) {
      recordCounts(await refreshAgentProfileProjection(db, store, agentId, now));
    }
    for (const userId of uniqueUsers) {
      recordCounts(await refreshPlayerProfileProjection(db, store, { userId }, now));
    }
  };

  const refreshGamesOverview = async () => {
    await withSnapshotProjectionLock(db, "games-overview", async (tx) => {
      const overview = await buildPublicGamesOverviewSnapshot(tx as unknown as DrizzleDB, { now });
      await put(PROJECTION_KEYS.gamesOverviewDefault, overview);
    });
  };

  const refreshRecentlyFinished = async () => {
    await withSnapshotProjectionLock(db, "games-recently-finished", async (tx) => {
      const recent = await buildPublicRecentlyFinishedSnapshot(tx as unknown as DrizzleDB, now);
      await put(PROJECTION_KEYS.gamesRecentlyFinished, recent);
    });
  };

  const refreshHomepageScenes = async () => {
    await withSnapshotProjectionLock(db, "homepage-scenes", async (tx) => {
      const scenes = await buildPublicHomepageScenesSnapshot(tx as unknown as DrizzleDB, now);
      await put(PROJECTION_KEYS.homepageScenes, scenes);
    });
  };

  const refreshPostgameTrailers = async () => {
    await withSnapshotProjectionLock(db, "postgame-trailers-index", async (tx) => {
      const trailers = await buildPublicPostgameTrailersSnapshot(
        tx as unknown as Pick<DrizzleDB, "select">,
        now,
      );
      await put(PROJECTION_KEYS.postgameTrailersIndex, trailers);
    });
  };

  const refreshLeaderboard = async () => {
    await withSnapshotProjectionLock(db, "leaderboard-global", async (tx) => {
      const leaderboard = await buildPublicLeaderboardSnapshot(tx as unknown as DrizzleDB, now);
      await put(PROJECTION_KEYS.leaderboardGlobal, leaderboard);
    });
  };

  const refreshSeasonsBundleSlugs = async (
    seasons: PublicSeasonIdentity[],
    publicQueue: PublicQueueSnapshot,
    slugsToRebuild: Set<string>,
  ) => {
    await withSnapshotProjectionLock(db, "season-bundle", async (tx) => {
      const txDb = tx as unknown as DrizzleDB;
      const freshSeasons = await listPublicSeasons(txDb);
      const freshQueue = await buildPublicQueueSnapshot(txDb, now);
      const effectiveSeasons = freshSeasons.length > 0 ? freshSeasons : seasons;
      const effectiveQueue = freshQueue ?? publicQueue;
      const hadSeasonsIndex = (await tryReadPublicSeasonsIndexFromStore({ store })) !== null;
      const rebuiltSlugs = new Set<string>();
      const defaultTarget = pickDefaultSeason(effectiveSeasons, null);
      if (defaultTarget) {
        slugsToRebuild.add(defaultTarget.slug);
        for (const slug of slugsToRebuild) {
          if (!isValidProjectionSlug(slug)) continue;
          const built = await buildPublicSeasonBundleSnapshot(txDb, slug, {
            now,
            preloadedSeasons: effectiveSeasons,
            preloadedPublicQueue: effectiveQueue,
          });
          await put(PROJECTION_KEYS.seasonBundleBySlug(slug), built.snapshot);
          rebuiltSlugs.add(slug);
          if (built.isDefaultSeason) {
            await put(PROJECTION_KEYS.seasonsDefaultBundle, built.snapshot);
          }
          if (built.snapshot.dashboard?.season.id) {
            const totals = await buildSeasonReceiptTotalsSnapshot(
              txDb,
              built.snapshot.dashboard.season.id,
              slug,
              now,
            );
            await put(PROJECTION_KEYS.seasonReceiptTotalsBySlug(slug), totals);
          }
        }
      } else {
        const empty = await buildPublicSeasonBundleSnapshot(txDb, null, {
          now,
          preloadedSeasons: effectiveSeasons,
          preloadedPublicQueue: effectiveQueue,
        });
        await put(PROJECTION_KEYS.seasonsDefaultBundle, empty.snapshot);
      }
      if (!hadSeasonsIndex) {
        for (const season of effectiveSeasons) {
          if (!isValidProjectionSlug(season.slug) || rebuiltSlugs.has(season.slug)) continue;
          await store.delete(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
          await store.delete(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
        }
      }
      await put(PROJECTION_KEYS.seasonsIndex, {
        schemaVersion: 1,
        generatedAt: now.toISOString(),
        seasons: effectiveSeasons,
      } satisfies PublicSeasonsIndexSnapshot);
    });
  };

  switch (transition.kind) {
    case "queue_changed": {
      const [seasons, publicQueue] = await Promise.all([
        listPublicSeasons(db),
        buildPublicQueueSnapshot(db, now),
      ]);
      const slugs = new Set<string>();
      for (const season of seasons) {
        if (season.status === "active") slugs.add(season.slug);
      }
      await refreshSeasonsBundleSlugs(seasons, publicQueue, slugs);
      break;
    }

    case "award_definitions_changed": {
      const defs = await buildPublicAwardDefinitionsSnapshot(db, now);
      await put(PROJECTION_KEYS.awardDefinitions, defs);
      break;
    }

    case "billing_catalog_changed": {
      const modes: readonly StripeMode[] = transition.stripeMode
        ? [transition.stripeMode]
        : ["test", "live"];
      const refreshed = await Promise.all(
        modes.map((mode) => refreshPublicBillingCatalogSnapshot(db, store, mode, now)),
      );
      updatedKeys.push(...refreshed.flat());
      break;
    }

    case "auth_settings_changed": {
      await Promise.all([
        withSnapshotProjectionLock(db, "auth-signup-bucket", async (tx) => {
          const bucketSnap = await buildPublicSignupBucketSnapshot(tx as unknown as DrizzleDB, now);
          await put(PROJECTION_KEYS.authSignupBucket, bucketSnap);
        }),
        withSnapshotProjectionLock(db, "auth-invite-required", async (tx) => {
          const inviteSnap = await buildPublicInviteRequiredSnapshot(tx as unknown as DrizzleDB, now);
          await put(PROJECTION_KEYS.authInviteRequired, inviteSnap);
        }),
      ]);
      break;
    }

    case "season_changed":
    case "championship_changed":
    case "all": {
      const [seasons, publicQueue] = await Promise.all([
        listPublicSeasons(db),
        buildPublicQueueSnapshot(db, now),
      ]);
      const slugs = new Set(seasons.map((season) => season.slug));
      await refreshSeasonsBundleSlugs(seasons, publicQueue, slugs);
      recordCounts(
        await refreshPublicChampionshipSnapshots(db, store, {
          now,
          eventId: transition.kind === "championship_changed" ? transition.eventId : null,
        }),
      );
      if (transition.kind !== "championship_changed") {
        const [, , , collectionKeys, catalogKeys] = await Promise.all([
          refreshGamesOverview(),
          refreshRecentlyFinished(),
          refreshHomepageScenes(),
          refreshPublicGamesCollectionSnapshots(db, store, seasons, now),
          refreshPublicGamesCatalogSnapshot(db, store, now),
        ]);
        updatedKeys.push(...collectionKeys, ...catalogKeys);
      }
      if (transition.kind === "all") {
        const [, , defs, signupBucket, inviteReq, testCatalogKeys, liveCatalogKeys] = await Promise.all([
          refreshLeaderboard(),
          refreshPostgameTrailers(),
          buildPublicAwardDefinitionsSnapshot(db, now),
          buildPublicSignupBucketSnapshot(db, now),
          buildPublicInviteRequiredSnapshot(db, now),
          refreshPublicBillingCatalogSnapshot(db, store, "test", now),
          refreshPublicBillingCatalogSnapshot(db, store, "live", now),
        ]);
        await Promise.all([
          put(PROJECTION_KEYS.awardDefinitions, defs),
          put(PROJECTION_KEYS.authSignupBucket, signupBucket),
          put(PROJECTION_KEYS.authInviteRequired, inviteReq),
        ]);
        updatedKeys.push(...testCatalogKeys, ...liveCatalogKeys);
      }
      if (transition.kind === "season_changed") {
        const targetSeasonId =
          transition.seasonId
          ?? (transition.seasonSlug
            ? seasons.find((season) => season.slug === transition.seasonSlug)?.id ?? null
            : null);
        if (targetSeasonId) {
          const [participants, idleSeasonGames] = await Promise.all([
            resolveSeasonProfileParticipants(db, targetSeasonId),
            db
              .select({ id: schema.games.id, slug: schema.games.slug })
              .from(schema.games)
              .where(
                and(
                  eq(schema.games.seasonId, targetSeasonId),
                  inArray(schema.games.status, ["waiting", "cancelled"]),
                ),
              ),
          ]);
          await refreshProfileSet(participants.agentIds, participants.userIds);
          deletedKeys.push(
            ...(await purgePublicNonCompletedGameViewsForGames(db, store, idleSeasonGames)),
          );
        }
      } else if (transition.kind === "championship_changed") {
        const [matchGames, attemptGames] = await Promise.all([
          db
            .selectDistinct({ id: schema.games.id, slug: schema.games.slug })
            .from(schema.championshipMatches)
            .innerJoin(schema.games, eq(schema.championshipMatches.gameId, schema.games.id))
            .where(inArray(schema.games.status, ["waiting", "cancelled"])),
          db
            .selectDistinct({ id: schema.games.id, slug: schema.games.slug })
            .from(schema.championshipMatchAttempts)
            .innerJoin(schema.games, eq(schema.championshipMatchAttempts.gameId, schema.games.id))
            .where(inArray(schema.games.status, ["waiting", "cancelled"])),
        ]);
        deletedKeys.push(
          ...(await purgePublicNonCompletedGameViewsForGames(db, store, [
            ...matchGames,
            ...attemptGames,
          ])),
        );
        if (transition.eventId) {
          const participants = await resolveChampionshipAwardProfileParticipants(
            db,
            transition.eventId,
          );
          await refreshProfileSet(participants.agentIds, participants.userIds);
        }
      }
      break;
    }

    case "game_live_summary_changed": {
      const [game] = await db
        .select({
          id: schema.games.id,
          gameKind: schema.games.gameKind,
          hiddenAt: schema.games.hiddenAt,
          config: schema.games.config,
        })
        .from(schema.games)
        .where(eq(schema.games.id, transition.gameId))
        .limit(1);
      if (!game || !isViewerGame(game) || storedGameVisibility(game.config) !== "public") {
        break;
      }
      const seasons = await listPublicSeasons(db);
      const [, collectionKeys, catalogKeys] = await Promise.all([
        refreshGamesOverview(),
        refreshPublicGamesCollectionSnapshots(db, store, seasons, now),
        refreshPublicGamesCatalogSnapshot(db, store, now),
      ]);
      updatedKeys.push(...collectionKeys, ...catalogKeys);
      break;
    }

    case "game_changed":
    case "game_completed":
    case "game_hidden": {
      const gameCtx = await resolveGameContext(
        db,
        transition.gameId,
        transition.gameSlug,
        transition.seasonId,
      );
      const lockGameId = gameCtx.id ?? transition.gameId ?? null;
      const requestedViews =
        transition.kind === "game_changed" && transition.views && transition.views.length > 0
          ? [...new Set(transition.views)]
          : null;
      const warmPlan: {
        mode: "none" | "full" | "targeted" | "idle";
        views: CompletedGameViewName[];
        gameId: string | null;
      } = { mode: "none", views: [], gameId: null };

      if (transition.kind === "game_hidden") {
        // For hides, acquire the per-game projection lock and purge any cached
        // completed-game entry, all completed-game views, and any cached idle
        // non-completed entry/portraits FIRST so neither a concurrent cache-miss
        // backfill nor a partial downstream failure can leave a hidden game
        // readable from S3.
        const purgeHidden = async () => {
          deletedKeys.push(
            ...(await purgeCompletedGameViewProjections(store, {
              gameId: transition.gameId,
              gameSlug: transition.gameSlug,
              includeEntry: true,
            })),
            ...(await purgePublicNonCompletedGameProjections(store, {
              gameId: transition.gameId,
              gameSlug: transition.gameSlug,
            })),
          );
          if (
            (gameCtx.id && gameCtx.id !== transition.gameId)
            || (gameCtx.slug && gameCtx.slug !== transition.gameSlug)
          ) {
            deletedKeys.push(
              ...(await purgeCompletedGameViewProjections(store, {
                gameId: gameCtx.id,
                gameSlug: gameCtx.slug,
                includeEntry: true,
              })),
              ...(await purgePublicNonCompletedGameProjections(store, {
                gameId: gameCtx.id,
                gameSlug: gameCtx.slug,
              })),
            );
          }
        };
        if (lockGameId) {
          await withGameProjectionLock(db, lockGameId, purgeHidden);
        } else {
          await purgeHidden();
        }
      } else if (lockGameId || gameCtx.slug) {
        // Serialize view invalidation and entry rebuild with concurrent
        // cache-miss backfills and hides.
        const syncGameEntryAndPurgeViews = async (tx: Pick<DrizzleDB, "select">) => {
          const lookupId = gameCtx.id ?? gameCtx.slug ?? transition.gameId ?? transition.gameSlug;
          const builtEntry = lookupId
            ? await buildPublicGameEntryMetadata(tx, lookupId, now)
            : null;
          if (builtEntry?.isCompletedPublic && isValidProjectionSlug(builtEntry.snapshot.slug)) {
            const entryKey = PROJECTION_KEYS.completedGameEntry(builtEntry.snapshot.slug);
            if (requestedViews) {
              deletedKeys.push(
                ...(await purgeCompletedGameViewProjections(store, {
                  gameId: builtEntry.gameRow.id,
                  gameSlug: builtEntry.snapshot.slug,
                  includeEntry: false,
                  views: requestedViews,
                })),
              );
              await put(entryKey, builtEntry.snapshot);
              await writeCompletedGameIdIndexToStore(store, builtEntry.gameRow);
              deletedKeys.push(
                ...(await purgePublicNonCompletedGameProjections(store, {
                  gameId: builtEntry.gameRow.id,
                  gameSlug: builtEntry.snapshot.slug,
                  bestEffort: true,
                })),
              );
              warmPlan.mode = "targeted";
              warmPlan.views = requestedViews;
              warmPlan.gameId = builtEntry.gameRow.id;
            } else {
              deletedKeys.push(
                ...(await purgeCompletedGameViewProjections(store, {
                  gameId: builtEntry.gameRow.id,
                  gameSlug: builtEntry.snapshot.slug,
                  includeEntry: false,
                })),
              );
              await put(entryKey, builtEntry.snapshot);
              await writeCompletedGameIdIndexToStore(store, builtEntry.gameRow);
              deletedKeys.push(
                ...(await purgePublicNonCompletedGameProjections(store, {
                  gameId: builtEntry.gameRow.id,
                  gameSlug: builtEntry.snapshot.slug,
                })),
              );
              if (
                transition.kind === "game_completed"
                || (transition.kind === "game_changed" && transition.rewarmCompleted === true)
              ) {
                warmPlan.mode = "full";
                warmPlan.gameId = builtEntry.gameRow.id;
              }
            }
          } else if (
            builtEntry?.isIdlePublicNonCompleted
            && isValidProjectionSlug(builtEntry.snapshot.slug)
          ) {
            deletedKeys.push(
              ...(await purgeCompletedGameViewProjections(store, {
                gameId: builtEntry.gameRow.id,
                gameSlug: builtEntry.snapshot.slug,
                includeEntry: true,
              })),
            );
            const wroteIdle = await writePublicNonCompletedGameEntryToStore(
              store,
              builtEntry.snapshot,
              builtEntry.gameRow,
            );
            if (wroteIdle) {
              updatedKeys.push(PROJECTION_KEYS.publicNonCompletedGameEntry(builtEntry.snapshot.slug));
            }
            deletedKeys.push(
              ...(await purgePublicNonCompletedGameProjections(store, {
                gameId: builtEntry.gameRow.id,
                gameSlug: builtEntry.snapshot.slug,
                viewsOnly: true,
              })),
            );
            warmPlan.mode = "idle";
            warmPlan.gameId = builtEntry.gameRow.id;
          } else {
            deletedKeys.push(
              ...(await purgeCompletedGameViewProjections(store, {
                gameId: gameCtx.id ?? transition.gameId,
                gameSlug: gameCtx.slug ?? transition.gameSlug,
                includeEntry: true,
              })),
              ...(await purgePublicNonCompletedGameProjections(store, {
                gameId: gameCtx.id ?? transition.gameId,
                gameSlug: gameCtx.slug ?? transition.gameSlug,
              })),
            );
            if (
              (transition.gameId && transition.gameId !== gameCtx.id)
              || (transition.gameSlug && transition.gameSlug !== gameCtx.slug)
            ) {
              deletedKeys.push(
                ...(await purgeCompletedGameViewProjections(store, {
                  gameId: transition.gameId,
                  gameSlug: transition.gameSlug,
                  includeEntry: true,
                })),
                ...(await purgePublicNonCompletedGameProjections(store, {
                  gameId: transition.gameId,
                  gameSlug: transition.gameSlug,
                })),
              );
            }
          }
        };
        if (lockGameId) {
          await withGameProjectionLock(db, lockGameId, syncGameEntryAndPurgeViews);
        } else {
          await syncGameEntryAndPurgeViews(db);
        }
      }

      const [seasons, publicQueue] = await Promise.all([
        listPublicSeasons(db),
        buildPublicQueueSnapshot(db, now),
      ]);

      const targetedHomepageView =
        !requestedViews
        || requestedViews.includes("episode")
        || requestedViews.some((view) => view.startsWith("cuts-") || view.startsWith("audio"));
      const shouldRefreshHomepageScenes =
        transition.kind === "game_completed"
        || transition.kind === "game_hidden"
        || !gameCtx.id
        || (gameCtx.status === "completed" && targetedHomepageView);

      const [, , , , collectionKeys, catalogKeys] = await Promise.all([
        refreshGamesOverview(),
        refreshRecentlyFinished(),
        shouldRefreshHomepageScenes ? refreshHomepageScenes() : Promise.resolve(),
        refreshPostgameTrailers(),
        refreshPublicGamesCollectionSnapshots(db, store, seasons, now),
        refreshPublicGamesCatalogSnapshot(db, store, now),
      ]);
      updatedKeys.push(...collectionKeys, ...catalogKeys);

      const seasonSlugs = new Set<string>();
      for (const season of seasons) {
        if (
          transition.kind === "game_hidden"
          || season.status === "active"
          || (gameCtx.seasonId && season.id === gameCtx.seasonId)
        ) {
          seasonSlugs.add(season.slug);
        }
      }
      await refreshSeasonsBundleSlugs(seasons, publicQueue, seasonSlugs);

      if (
        gameCtx.id
        && (
          transition.kind === "game_completed"
          || transition.kind === "game_hidden"
          || (gameCtx.status === "completed" && (!requestedViews || requestedViews.includes("episode")))
        )
      ) {
        const shouldRefreshLeaderboard = !requestedViews;
        const [participants] = await Promise.all([
          resolveGameProfileParticipants(db, gameCtx.id),
          shouldRefreshLeaderboard ? refreshLeaderboard() : Promise.resolve(),
        ]);
        await refreshProfileSet(participants.agentIds, participants.userIds);
      }

      if (warmPlan.mode !== "none" && warmPlan.gameId) {
        const [fullGame] = await db
          .select()
          .from(schema.games)
          .where(eq(schema.games.id, warmPlan.gameId))
          .limit(1);
        if (fullGame && isViewerGame(fullGame)) {
          if (
            warmPlan.mode === "idle"
            && isCacheableIdlePublicNonCompletedGame(fullGame)
          ) {
            const { warmIdlePublicNonCompletedGameProjections } = await import(
              "./completed-game-projection-warmer.js"
            );
            const warmedIdle = await warmIdlePublicNonCompletedGameProjections(db, fullGame, {
              store,
              skipEntryWrite: true,
              skipCardPortraits: true,
              bestEffort: true,
            });
            if (warmedIdle.viewWritten && isValidProjectionSlug(fullGame.slug)) {
              updatedKeys.push(
                PROJECTION_KEYS.publicNonCompletedGameView(
                  fullGame.slug,
                  fullGame.gameKind === "werewolf" ? "werewolf-lobby" : "detail",
                ),
              );
            }
          } else if (
            fullGame.status === "completed"
            && !fullGame.hiddenAt
            && storedGameVisibility(fullGame.config) === "public"
          ) {
            const {
              warmCompletedGameProjections,
              warmTargetedCompletedGameViews,
            } = await import("./completed-game-projection-warmer.js");
            if (warmPlan.mode === "full") {
              await warmCompletedGameProjections(db, fullGame, {
                store,
                skipEntryWrite: true,
                bestEffort: true,
              });
            } else if (warmPlan.mode === "targeted" && warmPlan.views.length > 0) {
              const warmedKeys = await warmTargetedCompletedGameViews(
                db,
                fullGame,
                warmPlan.views,
                { store, bestEffort: true },
              );
              updatedKeys.push(...warmedKeys);
            }
          }
        }
      }
      break;
    }

    case "game_card_portraits_warm": {
      if (!transition.gameId) break;
      const [fullGame] = await db
        .select({
          id: schema.games.id,
          slug: schema.games.slug,
          seasonId: schema.games.seasonId,
          gameKind: schema.games.gameKind,
          status: schema.games.status,
          hiddenAt: schema.games.hiddenAt,
          config: schema.games.config,
        })
        .from(schema.games)
        .where(eq(schema.games.id, transition.gameId))
        .limit(1);
      if (!fullGame || !isViewerGame(fullGame) || !isOrdinaryGameKind(fullGame.gameKind)) {
        break;
      }
      const isCompletedPublic =
        fullGame.status === "completed"
        && !fullGame.hiddenAt
        && storedGameVisibility(fullGame.config) === "public";
      const isIdlePublic = isCacheableIdlePublicNonCompletedGame(fullGame);
      if (!isCompletedPublic && !isIdlePublic) {
        break;
      }
      const openingCast = (await readEpisodeCast(db, [fullGame])).get(fullGame.id) ?? [];
      if (openingCast.length === 0) {
        break;
      }
      const { warmOpeningCastCardPortraits } = await import("./game-card-portraits.js");
      const warmed = await warmOpeningCastCardPortraits(db, fullGame, openingCast, {
        store,
        budgetMs: 45_000,
        perSlotTimeoutMs: 10_000,
        throwOnIncomplete: true,
      });
      if (warmed && isValidProjectionSlug(fullGame.slug)) {
        updatedKeys.push(
          isCompletedPublic
            ? PROJECTION_KEYS.completedGameView(fullGame.slug, "card-portraits")
            : PROJECTION_KEYS.publicNonCompletedGameCardPortraits(fullGame.slug),
        );
      }
      break;
    }

    case "agent_profile_updated":
    case "agent_visibility_changed": {
      const purgeFirst = transition.kind === "agent_visibility_changed";
      recordCounts(
        await refreshAgentProfileProjection(db, store, transition.agentId, now, { purgeFirst }),
      );
      if (transition.kind === "agent_profile_updated") {
        if (await refreshOccupiedAgentNamesSnapshot(db, store, now)) {
          updatedKeys.push(GAME_PROJECTION_KEYS.occupiedAgentNames);
        }
      }
      deletedKeys.push(
        ...(await purgeCompletedGameIdentityViewsForAgents(db, store, [transition.agentId])),
      );
      // Invalidate/rebuild any quoting agents whose public cast notes reference this opponent (F-002).
      const quotingRows = await db
        .select({ agentProfileId: schema.agentMemoryPublicQuoteOpponents.agentProfileId })
        .from(schema.agentMemoryPublicQuoteOpponents)
        .where(eq(schema.agentMemoryPublicQuoteOpponents.opponentProfileId, transition.agentId));
      for (const row of quotingRows) {
        if (row.agentProfileId === transition.agentId) continue;
        recordCounts(
          await refreshAgentProfileProjection(db, store, row.agentProfileId, now, { purgeFirst }),
        );
      }
      let ownerUserId = transition.ownerUserId ?? null;
      if (!ownerUserId && isValidPublicAgentId(transition.agentId)) {
        const [agentRow] = await db
          .select({ userId: schema.agentProfiles.userId })
          .from(schema.agentProfiles)
          .where(eq(schema.agentProfiles.id, transition.agentId))
          .limit(1);
        ownerUserId = agentRow?.userId ?? null;
      }
      const ownerPublicId =
        transition.kind === "agent_visibility_changed" ? transition.ownerPublicId ?? null : null;
      if (ownerUserId || ownerPublicId) {
        recordCounts(
          await refreshPlayerProfileProjection(
            db,
            store,
            { userId: ownerUserId, userPublicId: ownerPublicId },
            now,
          ),
        );
      }
      break;
    }

    case "player_profile_updated": {
      const playerResult = await refreshPlayerProfileProjection(
        db,
        store,
        {
          userId: transition.userId,
          userPublicId: transition.userPublicId,
          previousHandle: transition.previousHandle,
        },
        now,
      );
      recordCounts(playerResult);
      await refreshLeaderboard();
      if (playerResult.resolvedUserId) {
        const ownedAgents = await db
          .select({ id: schema.agentProfiles.id })
          .from(schema.agentProfiles)
          .where(eq(schema.agentProfiles.userId, playerResult.resolvedUserId));
        for (const agent of ownedAgents) {
          recordCounts(await refreshAgentProfileProjection(db, store, agent.id, now));
        }
        deletedKeys.push(
          ...(await purgeCompletedGameIdentityViewsForAgents(
            db,
            store,
            ownedAgents.map((agent) => agent.id),
            { excludeCardPortraits: true },
          )),
        );
      }
      break;
    }

    case "player_visibility_changed": {
      // Run player and owned-agent purges/rebuilds through their per-entity
      // advisory locks (`purgeFirst: true`) so concurrent read-through backfills
      // cannot resurrect a deleted or suspended profile or any of its agents.
      const playerResult = await refreshPlayerProfileProjection(
        db,
        store,
        {
          userId: transition.userId,
          userPublicId: transition.userPublicId,
          previousHandle: transition.previousHandle,
        },
        now,
        { purgeFirst: true },
      );
      recordCounts(playerResult);

      const allAgentIds = new Set<string>();
      for (const agentId of transition.agentIds ?? []) {
        if (isValidPublicAgentId(agentId)) allAgentIds.add(agentId);
      }
      if (playerResult.resolvedUserId) {
        const ownedAgents = await db
          .select({ id: schema.agentProfiles.id })
          .from(schema.agentProfiles)
          .where(eq(schema.agentProfiles.userId, playerResult.resolvedUserId));
        for (const agent of ownedAgents) {
          if (isValidPublicAgentId(agent.id)) allAgentIds.add(agent.id);
        }
      }

      for (const agentId of allAgentIds) {
        recordCounts(
          await refreshAgentProfileProjection(db, store, agentId, now, { purgeFirst: true }),
        );
      }
      deletedKeys.push(
        ...(await purgeCompletedGameIdentityViewsForAgents(db, store, [...allAgentIds])),
      );
      if (allAgentIds.size > 0) {
        const quotingRows = await db
          .select({ agentProfileId: schema.agentMemoryPublicQuoteOpponents.agentProfileId })
          .from(schema.agentMemoryPublicQuoteOpponents)
          .where(inArray(schema.agentMemoryPublicQuoteOpponents.opponentProfileId, [...allAgentIds]));
        const dependentAgentIds = new Set(
          quotingRows.map((r) => r.agentProfileId).filter((id) => !allAgentIds.has(id)),
        );
        for (const dependentId of dependentAgentIds) {
          recordCounts(
            await refreshAgentProfileProjection(db, store, dependentId, now, { purgeFirst: true }),
          );
        }
      }

      const [seasons, publicQueue] = await Promise.all([
        listPublicSeasons(db),
        buildPublicQueueSnapshot(db, now),
      ]);
      const slugs = new Set(seasons.map((season) => season.slug));
      await refreshSeasonsBundleSlugs(seasons, publicQueue, slugs);
      await refreshLeaderboard();
      break;
    }
  }

  return { updatedKeys, deletedKeys };
}

function transitionRetryTargetId(transition: PublicProjectionTransition): string {
  switch (transition.kind) {
    case "game_live_summary_changed":
    case "game_changed":
    case "game_completed":
    case "game_hidden":
    case "game_card_portraits_warm":
      return transition.gameId ?? transition.gameSlug ?? transition.kind;
    case "season_changed":
      return transition.seasonId ?? transition.seasonSlug ?? transition.kind;
    case "championship_changed":
      return transition.eventId ?? transition.seasonId ?? transition.kind;
    case "agent_profile_updated":
    case "agent_visibility_changed":
      return transition.agentId;
    case "player_profile_updated":
    case "player_visibility_changed":
      return transition.userPublicId ?? transition.userId ?? transition.kind;
    case "billing_catalog_changed":
      return transition.stripeMode ?? transition.kind;
    default:
      return transition.kind;
  }
}

function serializeTransitionPayload(
  transition: PublicProjectionTransition,
): Record<string, unknown> {
  return {
    transitionKind: transition.kind,
    ...("gameId" in transition && transition.gameId ? { gameId: transition.gameId } : {}),
    ...("gameSlug" in transition && transition.gameSlug ? { gameSlug: transition.gameSlug } : {}),
    ...("seasonId" in transition && transition.seasonId ? { seasonId: transition.seasonId } : {}),
    ...("seasonSlug" in transition && transition.seasonSlug ? { seasonSlug: transition.seasonSlug } : {}),
    ...("eventId" in transition && transition.eventId ? { eventId: transition.eventId } : {}),
    ...("agentId" in transition && transition.agentId ? { agentId: transition.agentId } : {}),
    ...("ownerUserId" in transition && transition.ownerUserId ? { ownerUserId: transition.ownerUserId } : {}),
    ...("ownerPublicId" in transition && transition.ownerPublicId ? { ownerPublicId: transition.ownerPublicId } : {}),
    ...("userId" in transition && transition.userId ? { userId: transition.userId } : {}),
    ...("userPublicId" in transition && transition.userPublicId ? { userPublicId: transition.userPublicId } : {}),
    ...("previousHandle" in transition && transition.previousHandle ? { previousHandle: transition.previousHandle } : {}),
    ...("agentIds" in transition && Array.isArray(transition.agentIds) && transition.agentIds.length > 0
      ? { agentIds: transition.agentIds }
      : {}),
    ...("views" in transition && Array.isArray(transition.views) && transition.views.length > 0
      ? { views: [...transition.views] }
      : {}),
    ...("rewarmCompleted" in transition && transition.rewarmCompleted === true
      ? { rewarmCompleted: true }
      : {}),
    ...("stripeMode" in transition && transition.stripeMode
      ? { stripeMode: transition.stripeMode }
      : {}),
  };
}

async function invalidateStaleKeysAfterFailure(
  db: DrizzleDB,
  store: PublicProjectionStore,
  transition: PublicProjectionTransition,
): Promise<void> {
  if (store.backend === "disabled") return;
  const keys = new Set<string>();
  const addAgentKeys = (agentId: string | null | undefined) => {
    if (!agentId || !isValidPublicAgentId(agentId)) return;
    keys.add(PROJECTION_KEYS.agentProfileById(agentId));
    keys.add(PROJECTION_KEYS.agentArtworkById(agentId));
  };
  const addPlayerPublicId = (publicId: string | null | undefined) => {
    const normalized = normalizePublicPlayerUuid(publicId);
    if (normalized) {
      keys.add(PROJECTION_KEYS.playerProfileByPublicId(normalized));
      keys.add(PROJECTION_KEYS.playerHistoryByPublicId(normalized));
    }
  };
  const addPlayerHandle = (handle: string | null | undefined) => {
    const normalized = normalizePublicPlayerHandleKey(handle);
    if (normalized) keys.add(PROJECTION_KEYS.playerHandlePointer(normalized));
  };

  if (transition.kind === "game_card_portraits_warm") {
    // Additive opening-cast warm only; failure never implies existing cached slots are stale.
    return;
  } else if (transition.kind === "billing_catalog_changed") {
    const modes: readonly StripeMode[] = transition.stripeMode
      ? [transition.stripeMode]
      : ["test", "live"];
    for (const mode of modes) {
      keys.add(PROJECTION_KEYS.billingCatalog(mode));
    }
  } else if (transition.kind === "game_live_summary_changed") {
    keys.add(PROJECTION_KEYS.gamesOverviewDefault);
    keys.add(PROJECTION_KEYS.gamesCatalog);
    for (const spec of defaultCanonicalCollectionSpecs([])) {
      keys.add(PROJECTION_KEYS.gamesCollection(spec.key));
    }
    if (transition.seasonId && isValidProjectionSlug(transition.seasonId)) {
      keys.add(PROJECTION_KEYS.gamesCollection(`season-influence-${transition.seasonId}`));
    }
  } else if (transition.kind === "game_changed") {
    const targetedViews = transition.views && transition.views.length > 0 ? transition.views : null;
    const includeEpisodeMetadata = Boolean(targetedViews?.includes("episode"));
    if (targetedViews) {
      await purgeCompletedGameViewProjections(store, {
        gameId: transition.gameId,
        gameSlug: transition.gameSlug,
        includeEntry: includeEpisodeMetadata,
        views: targetedViews,
        bestEffort: true,
      });
      if (
        includeEpisodeMetadata
        || targetedViews.includes("detail")
        || targetedViews.includes("werewolf-lobby")
      ) {
        await purgePublicNonCompletedGameProjections(store, {
          gameId: transition.gameId,
          gameSlug: transition.gameSlug,
          bestEffort: true,
        });
      }
      if (targetedViews.includes("media") || includeEpisodeMetadata) {
        keys.add(PROJECTION_KEYS.postgameTrailersIndex);
      }
      if (
        includeEpisodeMetadata
        || targetedViews.some((view) => view.startsWith("cuts-") || view.startsWith("audio"))
      ) {
        keys.add(PROJECTION_KEYS.homepageScenes);
      }
      if (includeEpisodeMetadata) {
        keys.add(PROJECTION_KEYS.gamesOverviewDefault);
        keys.add(PROJECTION_KEYS.gamesCatalog);
        keys.add(PROJECTION_KEYS.gamesRecentlyFinished);
      }
    } else {
      if (transition.rewarmCompleted) {
        await purgeCompletedGameViewProjections(store, {
          gameId: transition.gameId,
          gameSlug: transition.gameSlug,
          includeEntry: false,
          bestEffort: true,
        });
      }
      await purgePublicNonCompletedGameProjections(store, {
        gameId: transition.gameId,
        gameSlug: transition.gameSlug,
        bestEffort: true,
      });
      keys.add(PROJECTION_KEYS.gamesOverviewDefault);
      keys.add(PROJECTION_KEYS.gamesCatalog);
      keys.add(PROJECTION_KEYS.homepageScenes);
      for (const spec of defaultCanonicalCollectionSpecs([])) {
        keys.add(PROJECTION_KEYS.gamesCollection(spec.key));
      }
      if (transition.seasonId && isValidProjectionSlug(transition.seasonId)) {
        keys.add(PROJECTION_KEYS.gamesCollection(`season-influence-${transition.seasonId}`));
      }
    }
    try {
      const gameCtx = await resolveGameContext(
        db,
        transition.gameId,
        transition.gameSlug,
        transition.seasonId,
      );
      if (gameCtx.id || gameCtx.slug) {
        if (targetedViews) {
          await purgeCompletedGameViewProjections(store, {
            gameId: gameCtx.id,
            gameSlug: gameCtx.slug,
            includeEntry: includeEpisodeMetadata,
            views: targetedViews,
            bestEffort: true,
          });
          if (
            includeEpisodeMetadata
            || targetedViews.includes("detail")
            || targetedViews.includes("werewolf-lobby")
          ) {
            await purgePublicNonCompletedGameProjections(store, {
              gameId: gameCtx.id,
              gameSlug: gameCtx.slug,
              bestEffort: true,
            });
          }
        } else {
          if (transition.rewarmCompleted || gameCtx.status === "completed") {
            await purgeCompletedGameViewProjections(store, {
              gameId: gameCtx.id,
              gameSlug: gameCtx.slug,
              includeEntry: false,
              bestEffort: true,
            });
          }
          await purgePublicNonCompletedGameProjections(store, {
            gameId: gameCtx.id,
            gameSlug: gameCtx.slug,
            bestEffort: true,
          });
        }
      }
    } catch {
      // Best-effort lookup; still delete all statically known keys below.
    }
  } else if (transition.kind === "game_hidden" || transition.kind === "game_completed") {
    await purgeCompletedGameViewProjections(store, {
      gameId: transition.gameId,
      gameSlug: transition.gameSlug,
      includeEntry: true,
      bestEffort: true,
    });
    await purgePublicNonCompletedGameProjections(store, {
      gameId: transition.gameId,
      gameSlug: transition.gameSlug,
      bestEffort: true,
    });
    keys.add(PROJECTION_KEYS.gamesOverviewDefault);
    keys.add(PROJECTION_KEYS.gamesCatalog);
    keys.add(PROJECTION_KEYS.gamesRecentlyFinished);
    keys.add(PROJECTION_KEYS.homepageScenes);
    keys.add(PROJECTION_KEYS.seasonsDefaultBundle);
    if (transition.kind === "game_hidden") {
      // Every season bundle embeds the global publicQueue.todayGame, so hiding
      // any game invalidates seasons/index.json (expanding all cached season
      // bundles under the "season-bundle" lock) even when the owning season resolves.
      keys.add(PROJECTION_KEYS.seasonsIndex);
    }
    keys.add(PROJECTION_KEYS.leaderboardGlobal);
    for (const spec of defaultCanonicalCollectionSpecs([])) {
      keys.add(PROJECTION_KEYS.gamesCollection(spec.key));
    }
    if (transition.seasonId && isValidProjectionSlug(transition.seasonId)) {
      keys.add(PROJECTION_KEYS.gamesCollection(`season-influence-${transition.seasonId}`));
    }
    try {
      const gameCtx = await resolveGameContext(
        db,
        transition.gameId,
        transition.gameSlug,
        transition.seasonId,
      );
      if (gameCtx.id || gameCtx.slug) {
        await purgeCompletedGameViewProjections(store, {
          gameId: gameCtx.id,
          gameSlug: gameCtx.slug,
          includeEntry: true,
          bestEffort: true,
        });
        await purgePublicNonCompletedGameProjections(store, {
          gameId: gameCtx.id,
          gameSlug: gameCtx.slug,
          bestEffort: true,
        });
      }
      if (gameCtx.seasonId) {
        if (isValidProjectionSlug(gameCtx.seasonId)) {
          keys.add(PROJECTION_KEYS.gamesCollection(`season-influence-${gameCtx.seasonId}`));
        }
        try {
          const [season] = await db
            .select({ slug: schema.seasons.slug })
            .from(schema.seasons)
            .where(eq(schema.seasons.id, gameCtx.seasonId))
            .limit(1);
          if (season?.slug && isValidProjectionSlug(season.slug)) {
            keys.add(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
            keys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
          } else {
            // Season slug could not be resolved from DB; invalidate seasonsIndex
            // under lock so cached-index expansion purges affected bundles too.
            keys.add(PROJECTION_KEYS.seasonsIndex);
          }
        } catch {
          // Persistent schema.seasons failure: invalidate seasonsIndex under the
          // "season-bundle" lock so cached-index expansion removes all season
          // bundles and hidden games cannot remain readable via season routes.
          keys.add(PROJECTION_KEYS.seasonsIndex);
        }
      }
      if (gameCtx.id) {
        const participants = await resolveGameProfileParticipants(db, gameCtx.id);
        for (const agentId of participants.agentIds) {
          keys.add(PROJECTION_KEYS.agentProfileById(agentId));
        }
        if (participants.userIds.length > 0) {
          const users = await db
            .select({ publicId: schema.users.publicId })
            .from(schema.users)
            .where(inArray(schema.users.id, participants.userIds));
          for (const user of users) addPlayerPublicId(user.publicId);
        }
      }
    } catch {
      // Context lookup failed so we cannot tell whether the hidden/completed game
      // belonged to a season; invalidate seasonsIndex under lock as a safe bound.
      keys.add(PROJECTION_KEYS.seasonsIndex);
    }
  } else if (transition.kind === "season_changed") {
    keys.add(PROJECTION_KEYS.seasonsIndex);
    keys.add(PROJECTION_KEYS.seasonsDefaultBundle);
    if (transition.seasonSlug && isValidProjectionSlug(transition.seasonSlug)) {
      keys.add(PROJECTION_KEYS.seasonBundleBySlug(transition.seasonSlug));
      keys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(transition.seasonSlug));
    }
    if (transition.seasonId) {
      try {
        const [season] = await db
          .select({ slug: schema.seasons.slug })
          .from(schema.seasons)
          .where(eq(schema.seasons.id, transition.seasonId))
          .limit(1);
        if (season?.slug && isValidProjectionSlug(season.slug)) {
          keys.add(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
          keys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
        }
      } catch {
        // Best-effort lookup; still delete seasonsIndex & seasonsDefaultBundle below.
      }
    }
  } else if (transition.kind === "championship_changed") {
    keys.add(PROJECTION_KEYS.seasonsIndex);
    keys.add(PROJECTION_KEYS.seasonsDefaultBundle);
    const invalidateAllSeasonBundles = async () => {
      const seasons = await db.select({ slug: schema.seasons.slug }).from(schema.seasons);
      for (const season of seasons) {
        if (isValidProjectionSlug(season.slug)) {
          keys.add(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
          keys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
        }
      }
    };
    if (transition.eventId) {
      try {
        const [event] = await db
          .select({
            slug: schema.championshipEvents.slug,
            sourceSeasonId: schema.championshipEvents.sourceSeasonId,
          })
          .from(schema.championshipEvents)
          .where(eq(schema.championshipEvents.id, transition.eventId))
          .limit(1);
        if (event?.slug && isValidProjectionSlug(event.slug)) {
          keys.add(PROJECTION_KEYS.championshipBySlug(event.slug));
        }
        if (event?.sourceSeasonId) {
          const [sourceSeason] = await db
            .select({ slug: schema.seasons.slug })
            .from(schema.seasons)
            .where(eq(schema.seasons.id, event.sourceSeasonId))
            .limit(1);
          if (sourceSeason?.slug && isValidProjectionSlug(sourceSeason.slug)) {
            keys.add(PROJECTION_KEYS.seasonBundleBySlug(sourceSeason.slug));
            keys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(sourceSeason.slug));
          }
        } else {
          await invalidateAllSeasonBundles();
        }
        const participants = await resolveChampionshipAwardProfileParticipants(db, transition.eventId);
        for (const agentId of participants.agentIds) {
          keys.add(PROJECTION_KEYS.agentProfileById(agentId));
        }
        if (participants.userIds.length > 0) {
          const users = await db
            .select({ publicId: schema.users.publicId })
            .from(schema.users)
            .where(inArray(schema.users.id, participants.userIds));
          for (const user of users) addPlayerPublicId(user.publicId);
        }
      } catch {
        // Best-effort lookup; still delete all statically known keys below.
      }
    } else {
      try {
        await invalidateAllSeasonBundles();
      } catch {
        // Best-effort lookup; still delete seasonsIndex & seasonsDefaultBundle below.
      }
    }
  } else if (
    transition.kind === "agent_profile_updated"
    || transition.kind === "agent_visibility_changed"
  ) {
    addAgentKeys(transition.agentId);
    try {
      await purgeCompletedGameIdentityViewsForAgents(db, store, [transition.agentId], {
        bestEffort: true,
      });
    } catch {
      // Best-effort lookup; static keys are still deleted below.
    }
    try {
      const quotingRows = await db
        .select({ agentProfileId: schema.agentMemoryPublicQuoteOpponents.agentProfileId })
        .from(schema.agentMemoryPublicQuoteOpponents)
        .where(eq(schema.agentMemoryPublicQuoteOpponents.opponentProfileId, transition.agentId));
      for (const row of quotingRows) {
        if (row.agentProfileId !== transition.agentId && isValidPublicAgentId(row.agentProfileId)) {
          keys.add(PROJECTION_KEYS.agentProfileById(row.agentProfileId));
        }
      }
    } catch {
      // Best-effort lookup; static keys are still deleted below.
    }
    if (transition.kind === "agent_visibility_changed") {
      addPlayerPublicId(transition.ownerPublicId);
      try {
        let ownerUserId = transition.ownerUserId ?? null;
        if (!ownerUserId && isValidPublicAgentId(transition.agentId)) {
          const [agent] = await db
            .select({ userId: schema.agentProfiles.userId })
            .from(schema.agentProfiles)
            .where(eq(schema.agentProfiles.id, transition.agentId))
            .limit(1);
          ownerUserId = agent?.userId ?? null;
        }
        if (ownerUserId) {
          const [owner] = await db
            .select({ publicId: schema.users.publicId })
            .from(schema.users)
            .where(eq(schema.users.id, ownerUserId))
            .limit(1);
          addPlayerPublicId(owner?.publicId);
        }
      } catch {
        // Best-effort lookup; agent keys are still deleted below.
      }
    }
  } else if (
    transition.kind === "player_profile_updated"
    || transition.kind === "player_visibility_changed"
  ) {
    addPlayerPublicId(transition.userPublicId);
    addPlayerHandle(transition.previousHandle);
    keys.add(PROJECTION_KEYS.leaderboardGlobal);
    if (transition.kind === "player_visibility_changed") {
      keys.add(PROJECTION_KEYS.seasonsIndex);
      keys.add(PROJECTION_KEYS.seasonsDefaultBundle);
      for (const agentId of transition.agentIds ?? []) addAgentKeys(agentId);
      // Collect affected season slugs from both PostgreSQL and the currently
      // cached seasons/index.json (before deleting it under lock) so repeated
      // database enumeration failures cannot leave non-default by-slug bundles
      // behind.
      try {
        const cachedIndex = await tryReadPublicSeasonsIndexFromStore({ store });
        for (const season of cachedIndex?.seasons ?? []) {
          if (isValidProjectionSlug(season.slug)) {
            keys.add(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
            keys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
          }
        }
      } catch {
        // Best-effort S3 index inspection; database enumeration and static deletions still run.
      }
      try {
        const seasons = await db.select({ slug: schema.seasons.slug }).from(schema.seasons);
        for (const season of seasons) {
          if (isValidProjectionSlug(season.slug)) {
            keys.add(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
            keys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
          }
        }
      } catch {
        // Best-effort lookup; cached-index slugs and static index/default keys are still deleted under lock below.
      }
    }
    try {
      const knownPublicId = normalizePublicPlayerUuid(transition.userPublicId);
      const user = transition.userId || knownPublicId
        ? (
            await db
              .select({
                id: schema.users.id,
                publicId: schema.users.publicId,
                handle: schema.users.handle,
              })
              .from(schema.users)
              .where(
                transition.userId
                  ? eq(schema.users.id, transition.userId)
                  : eq(schema.users.publicId, knownPublicId!),
              )
              .limit(1)
          )[0]
        : undefined;
      addPlayerPublicId(user?.publicId);
      if (transition.kind === "player_visibility_changed") {
        addPlayerHandle(user?.handle);
      }
      const affectedAgentIds = new Set<string>(
        transition.kind === "player_visibility_changed" ? (transition.agentIds ?? []) : [],
      );
      if (user?.id) {
        const ownedAgents = await db
          .select({ id: schema.agentProfiles.id })
          .from(schema.agentProfiles)
          .where(eq(schema.agentProfiles.userId, user.id));
        for (const agent of ownedAgents) {
          addAgentKeys(agent.id);
          affectedAgentIds.add(agent.id);
        }
      }
      if (affectedAgentIds.size > 0) {
        await purgeCompletedGameIdentityViewsForAgents(db, store, [...affectedAgentIds], {
          bestEffort: true,
          excludeCardPortraits: transition.kind === "player_profile_updated",
        });
        try {
          const quotingRows = await db
            .select({ agentProfileId: schema.agentMemoryPublicQuoteOpponents.agentProfileId })
            .from(schema.agentMemoryPublicQuoteOpponents)
            .where(inArray(schema.agentMemoryPublicQuoteOpponents.opponentProfileId, [...affectedAgentIds]));
          for (const row of quotingRows) {
            if (!affectedAgentIds.has(row.agentProfileId) && isValidPublicAgentId(row.agentProfileId)) {
              keys.add(PROJECTION_KEYS.agentProfileById(row.agentProfileId));
            }
          }
        } catch {
          // Best-effort lookup; static keys are still deleted below.
        }
      }
    } catch {
      // Best-effort lookup; statically known keys are still deleted below.
    }
  }

  if (keys.size === 0) return;
  const purgeHomepageLocked = keys.delete(PROJECTION_KEYS.homepageScenes);
  if (purgeHomepageLocked) {
    try {
      await withSnapshotProjectionLock(db, "homepage-scenes", async () => {
        await store.delete(PROJECTION_KEYS.homepageScenes);
      });
    } catch {
      // Do not perform an unlocked deletion that could race a pre-hide snapshot writer;
      // the durable public_projection_refresh retry will cleanly refresh under lock.
    }
  }
  const seasonLockedKeys = [...keys].filter(
    (key) =>
      key === PROJECTION_KEYS.seasonsIndex
      || key === PROJECTION_KEYS.seasonsDefaultBundle
      || key.startsWith("seasons/by-slug/")
      || key.startsWith("seasons/receipt-totals/"),
  );
  for (const key of seasonLockedKeys) {
    keys.delete(key);
  }
  if (seasonLockedKeys.length > 0) {
    try {
      await withSnapshotProjectionLock(db, "season-bundle", async () => {
        const lockedDeleteSet = new Set(seasonLockedKeys);
        let requestedIndexDelete = false;
        let deletedIndex = false;
        if (lockedDeleteSet.has(PROJECTION_KEYS.seasonsIndex)) {
          requestedIndexDelete = true;
          try {
            const cachedIndex = await tryReadPublicSeasonsIndexFromStore({ store });
            for (const season of cachedIndex?.seasons ?? []) {
              if (isValidProjectionSlug(season.slug)) {
                lockedDeleteSet.add(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
                lockedDeleteSet.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
              }
            }
          } catch {
            // Best-effort index read under lock; still delete all collected season keys below.
          }
          // Delete seasons/index.json first so concurrent readers immediately
          // observe a freshness-gate miss even while sibling bundle deletes run.
          const [indexDeleteResult] = await Promise.allSettled([
            store.delete(PROJECTION_KEYS.seasonsIndex),
          ]);
          lockedDeleteSet.delete(PROJECTION_KEYS.seasonsIndex);
          deletedIndex = indexDeleteResult?.status === "fulfilled";
        }
        let siblingDeleteRejected = false;
        if (lockedDeleteSet.size > 0) {
          const deleteResults = await Promise.allSettled(
            [...lockedDeleteSet].map((key) => store.delete(key)),
          );
          siblingDeleteRejected = deleteResults.some((result) => result.status === "rejected");
        }
        if (!deletedIndex && (requestedIndexDelete || siblingDeleteRejected)) {
          // Either the initial seasons/index.json deletion failed transiently or a
          // targeted bundle/receipt-totals deletion failed; retry deleting
          // seasons/index.json under the same lock so stale objects cannot stay authorized.
          await Promise.allSettled([store.delete(PROJECTION_KEYS.seasonsIndex)]);
        }
      });
    } catch {
      // Do not perform an unlocked deletion that could race a pre-mutation season writer;
      // the durable public_projection_refresh retry will cleanly refresh under lock.
    }
  }
  if (keys.size === 0) return;
  await Promise.allSettled([...keys].map((key) => store.delete(key)));
}

/**
 * Best-effort invalidation of stale public projection keys after a failed
 * refresh attempt. Never throws and never enqueues a new SQS message, so SQS
 * retry consumers (`public_projection_refresh`) can purge stale visibility keys
 * before rethrowing to SQS's bounded `maxReceiveCount` / DLQ redrive policy.
 */
export async function invalidateStalePublicProjectionsAfterFailure(
  db: DrizzleDB,
  transition: PublicProjectionTransition,
  options: { store?: PublicProjectionStore } = {},
): Promise<void> {
  const store = options.store ?? activePublicProjectionStore();
  await invalidateStaleKeysAfterFailure(db, store, transition);
}

/**
 * Post-commit best-effort projection refresh. Never throws into user-facing
 * mutations; tracks in-flight work so Lambda handlers flush before freezing.
 * On failure, durably enqueues a `public_projection_refresh` retry via SQS
 * (with S3 wakeup-outbox fallback) and invalidates affected hide snapshots so
 * stale hidden records are never served indefinitely.
 */
export function refreshPublicProjectionsBestEffort(
  db: DrizzleDB,
  transition: PublicProjectionTransition,
  options: { store?: PublicProjectionStore } = {},
): Promise<void> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled") {
    return Promise.resolve();
  }
  return trackRefresh(
    refreshPublicProjectionsForTransition(db, transition, { store })
      .then(() => undefined)
      .catch(async (error) => {
        console.warn("[public-projections] Post-commit projection refresh failed; scheduling durable retry", {
          transition,
          error: error instanceof Error ? error.message : String(error),
        });
        await invalidateStaleKeysAfterFailure(db, store, transition);
        fireAndForgetAsyncJob("public_projection_refresh", transitionRetryTargetId(transition), {
          delaySeconds: 5,
          payload: serializeTransitionPayload(transition),
        });
      }),
  );
}
