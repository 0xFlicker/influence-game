import { Hydrated, loadPayloads } from "./payload-storage.js";
import { ordinaryGameFilter, publicGameFilter, isViewerGame } from "./game-visibility.js";
import { MAX_NEW_GAME_PLAYERS } from "@influence/engine";
import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { getNextDailyFreeDrawAt } from "./free-game-schedule.js";
import { dailyFreeDrawEligibility } from "./queue-enrollment.js";
import { publiclyVisibleAgentContent } from "./agent-content-eligibility.js";
import { readPublishedAgentImages, resolvePublicArtworkUrl } from "./agent-draft-images.js";
import { publicAgentFullBodyHref } from "./public-agent-preview.js";
import { readAgentTransparentArtwork } from "./agent-transparent-bodies.js";
import { computePublicArtworkVersion } from "./public-agent-artwork.js";
import { getActiveSeason } from "./seasons.js";
import {
  calculateArchitectScore,
  compareAgentStandings,
  compareArchitectStandings,
  earliestFinalTotalReachedAt,
} from "./season-policy.js";
import {
  getPublicPlayerIdentityMap,
  isImportedSyntheticPlayer,
  publicPlayerDisplayName,
  type PublicPlayerIdentityRef,
} from "./public-player-identity.js";

const DEFAULT_EXPORT_LIMIT = 1_000;
const MAX_EXPORT_LIMIT = 5_000;
export const PUBLIC_SEASON_GAME_PAGE_SIZE = 24;
export const PUBLIC_SEASON_GAMES_MAX_LIMIT = 100;

const SEASON_GAMES_CURSOR_VERSION = 1;
const SEASON_GAMES_QUERY_FIELDS = new Set(["limit", "cursor"]);
const UNPAIRED_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export class InvalidSeasonGamesQueryError extends Error {
  constructor(message = "Invalid season games query") {
    super(message);
    this.name = "InvalidSeasonGamesQueryError";
  }
}

export interface SeasonGamePosition {
  rank: number;
  createdAt: string;
  id: string;
}

function isValidSeasonGamePosition(value: unknown): value is SeasonGamePosition {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).sort().join(",") !== "createdAt,id,rank") return false;
  const row = value as Record<string, unknown>;
  if (!Number.isInteger(row.rank) || (row.rank as number) < 0 || (row.rank as number) > 3) return false;
  if (
    typeof row.createdAt !== "string"
    || !row.createdAt
    || Buffer.byteLength(row.createdAt) > 128
    || row.createdAt.includes("\0")
    || UNPAIRED_SURROGATE_RE.test(row.createdAt)
  ) {
    return false;
  }
  if (
    typeof row.id !== "string"
    || !row.id
    || Buffer.byteLength(row.id) > 4096
    || row.id.includes("\0")
    || UNPAIRED_SURROGATE_RE.test(row.id)
  ) {
    return false;
  }
  return true;
}

export function encodePublicSeasonGamesCursor(seasonId: string, position: SeasonGamePosition): string {
  if (!seasonId || Buffer.byteLength(seasonId) > 512 || seasonId.includes("\0") || !isValidSeasonGamePosition(position)) {
    throw new Error("Invalid season games cursor");
  }
  return Buffer.from(JSON.stringify([SEASON_GAMES_CURSOR_VERSION, seasonId, position])).toString("base64url");
}

export function decodePublicSeasonGamesCursorEnvelope(
  cursor: string,
): { seasonId: string; position: SeasonGamePosition } | null {
  if (!cursor || cursor.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) return null;
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (
      !Array.isArray(value)
      || value.length !== 3
      || value[0] !== SEASON_GAMES_CURSOR_VERSION
      || typeof value[1] !== "string"
      || !value[1]
      || Buffer.byteLength(value[1]) > 512
      || value[1].includes("\0")
      || !isValidSeasonGamePosition(value[2])
    ) {
      return null;
    }
    return { seasonId: value[1], position: value[2] };
  } catch {
    return null;
  }
}

export function decodePublicSeasonGamesCursor(seasonId: string, cursor: string): SeasonGamePosition | null {
  const envelope = decodePublicSeasonGamesCursorEnvelope(cursor);
  return envelope && envelope.seasonId === seasonId ? envelope.position : null;
}

export function parsePublicSeasonGamesQuery(
  query: URLSearchParams,
): { limit: number; cursor: string | null } {
  for (const key of query.keys()) {
    if (!SEASON_GAMES_QUERY_FIELDS.has(key) || query.getAll(key).length !== 1) {
      throw new InvalidSeasonGamesQueryError("Invalid season games query");
    }
  }
  const rawLimit = query.get("limit") ?? String(PUBLIC_SEASON_GAME_PAGE_SIZE);
  if (!/^[1-9][0-9]*$/.test(rawLimit)) {
    throw new InvalidSeasonGamesQueryError(
      `Invalid season games query: limit must be an integer between 1 and ${PUBLIC_SEASON_GAMES_MAX_LIMIT}`,
    );
  }
  const limit = Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PUBLIC_SEASON_GAMES_MAX_LIMIT) {
    throw new InvalidSeasonGamesQueryError(
      `Invalid season games query: limit must be an integer between 1 and ${PUBLIC_SEASON_GAMES_MAX_LIMIT}`,
    );
  }
  const cursor = query.get("cursor");
  if (cursor !== null && !decodePublicSeasonGamesCursorEnvelope(cursor)) {
    throw new InvalidSeasonGamesQueryError("Invalid season games cursor");
  }
  return { limit, cursor };
}

/** Small discovery projection: no transcripts, media, provider inputs or results spoilers. */
export async function getPublicSeasonGames(
  db: Pick<DrizzleDB, "select">,
  idOrSlug: string,
  options: { limit?: number; cursor?: string | null } = {},
) {
  const season = await resolveSeason(db, idOrSlug);
  if (!season) return null;
  let after: SeasonGamePosition | undefined;
  if (options.cursor) {
    const decoded = decodePublicSeasonGamesCursor(season.id, options.cursor);
    if (!decoded) {
      throw new InvalidSeasonGamesQueryError("Invalid season games cursor");
    }
    after = decoded;
  }
  const rawLimit = options.limit ?? PUBLIC_SEASON_GAME_PAGE_SIZE;
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > PUBLIC_SEASON_GAMES_MAX_LIMIT) {
    throw new InvalidSeasonGamesQueryError(
      `Invalid season games query: limit must be an integer between 1 and ${PUBLIC_SEASON_GAMES_MAX_LIMIT}`,
    );
  }
  const { games, nextPosition } = await readSeasonGamePage(
    db,
    season.id,
    after,
    undefined,
    undefined,
    rawLimit,
  );
  return {
    seasonId: season.id,
    games,
    nextCursor: nextPosition ? encodePublicSeasonGamesCursor(season.id, nextPosition) : null,
  };
}

export async function readSeasonGamePage(
  db: Pick<DrizzleDB, "select">,
  seasonId: string,
  after?: SeasonGamePosition,
  allowedGameIds?: string[],
  gameKinds?: ReadonlyArray<typeof schema.games.$inferSelect.gameKind>,
  limit = PUBLIC_SEASON_GAME_PAGE_SIZE,
) {
  const pageLimit = Math.max(1, Math.min(Math.trunc(limit), PUBLIC_SEASON_GAMES_MAX_LIMIT));
  const game = schema.games;
  const rank = sql<number>`CASE ${game.status} WHEN 'in_progress' THEN 0 WHEN 'completed' THEN 1 WHEN 'waiting' THEN 2 ELSE 3 END`;
  // Keep discovery's live status ordering and compare the exact stored sort values.
  const seek = after ? sql`(
    ${rank} > ${after.rank}
    OR (${rank} = ${after.rank} AND (${game.createdAt}, ${game.id}) < (${after.createdAt}, ${after.id}))
  )` : undefined;
  const rows = await db.select({
    id: game.id, slug: game.slug, gameKind: game.gameKind, status: game.status,
    createdAt: game.createdAt, startedAt: game.startedAt, endedAt: game.endedAt, rank,
  }).from(game).where(and(eq(game.seasonId, seasonId), publicGameFilter(),
    allowedGameIds ? inArray(game.id, allowedGameIds) : undefined,
    gameKinds ? inArray(game.gameKind, gameKinds) : undefined, seek))
    .orderBy(asc(rank), desc(game.createdAt), desc(game.id)).limit(pageLimit + 1);
  const page = rows.slice(0, pageLimit);
  const last = page.at(-1);
  return {
    games: page.map(({ rank: _rank, ...game }) => game),
    nextPosition: last && rows.length > pageLimit
      ? { rank: Number(last.rank), createdAt: last.createdAt, id: last.id }
      : null,
  };
}

export interface PublicSeasonIdentity {
  id: string;
  slug: string;
  name: string;
  status: typeof schema.seasons.$inferSelect.status;
  ratedPool: "free";
  admissionStartsAt: string | null;
  admissionClosesAt: string | null;
  finalizedAt: string | null;
}

export interface PublicAgentStanding {
  rank: number;
  agentId: string;
  agentName: string;
  owner: PublicPlayerIdentityRef | null;
  ownerName: string | null;
  totalPoints: number;
  gamesPlayed: number;
  wins: number;
  runnerUpFinishes: number;
  averageNormalizedPlacement: number;
}

export interface PublicArchitectContribution {
  agentId: string;
  agentName: string;
  sourcePoints: number;
  weightPercent: 100 | 50 | 25;
  weightedPointsHundredths: number;
}

export interface PublicArchitectStanding {
  rank: number;
  owner: PublicPlayerIdentityRef | null;
  ownerName: string | null;
  totalPointsHundredths: number;
  wins: number;
  contributions: PublicArchitectContribution[];
}

export interface PublicCompetitionReceipt {
  gameId: string;
  gameSlug: string | null;
  agentId: string;
  agentName: string;
  owner: PublicPlayerIdentityRef | null;
  ownerName: string | null;
  lobbySize: number;
  placement: number | null;
  basePoints: number;
  fieldBonus: number;
  totalPoints: number;
  eligibilityStatus: "eligible" | "ineligible";
  eligibilityReason: string | null;
  accountRatingDelta: number | null;
  earnedAt: string;
}

export interface PublicGameCompetitionReceipt extends PublicCompetitionReceipt {
  seasonTotalPoints: number;
}

interface PrivateCompetitionReceipt extends Omit<PublicCompetitionReceipt, "owner"> {
  ownerId: string;
}

export interface OwnedCompetitionReceipt extends PrivateCompetitionReceipt {
  revisionId: string;
}

interface SeasonOpeningQueue {
  eligibleAgents: number;
  agents: Array<{
    id: string;
    name: string;
    architectName: string;
    fullBodyImageUrl: string | null;
    avatarUrl: string | null;
  }>;
}

interface SeasonEnrollment {
  agentsEntered: number;
  seatsPerDraw: number;
  nextDrawAt: string;
}

export interface PublicSeasonDashboard {
  championships: Array<{ slug: string; name: string; status: string }>;
  schemaVersion: 2;
  season: PublicSeasonIdentity;
  agentStandings: PublicAgentStanding[];
  architectStandings: PublicArchitectStanding[];
  honors: null | {
    agentChampion: {
      agentId: string;
      agentName: string;
      owner: PublicPlayerIdentityRef | null;
      ownerName: string | null;
      points: number;
    };
    architectChampion: {
      owner: PublicPlayerIdentityRef | null;
      ownerName: string | null;
      pointsHundredths: number;
      contributions: Array<Record<string, unknown>>;
    };
  };
}

interface InternalAgentStanding extends Omit<PublicAgentStanding, "owner"> {
  ownerId: string;
}

interface InternalArchitectStanding extends Omit<PublicArchitectStanding, "owner"> {
  ownerId: string;
}

export async function listPublicSeasons(db: Pick<DrizzleDB, "select">): Promise<PublicSeasonIdentity[]> {
  const rows = await db.select({
    id: schema.seasons.id,
    slug: schema.seasons.slug,
    name: schema.seasons.name,
    status: schema.seasons.status,
    ratedPool: schema.seasons.ratedPool,
    admissionStartsAt: schema.seasons.admissionStartsAt,
    admissionClosesAt: schema.seasons.admissionClosesAt,
    finalizedAt: schema.seasons.finalizedAt,
  }).from(schema.seasons).orderBy(desc(schema.seasons.createdAt));
  return rows;
}

export async function getCurrentPublicSeasonDashboard(
  db: Pick<DrizzleDB, "select">,
): Promise<PublicSeasonDashboard | null> {
  const statusRank = sql<number>`CASE ${schema.seasons.status} WHEN 'active' THEN 0 WHEN 'closing' THEN 1 WHEN 'final' THEN 2 ELSE 3 END`;
  const [season] = await db.select()
    .from(schema.seasons)
    .where(inArray(schema.seasons.status, ["active", "closing", "final"]))
    .orderBy(asc(statusRank), desc(schema.seasons.createdAt), desc(schema.seasons.id))
    .limit(1);
  return season ? buildPublicSeasonDashboard(db, season) : null;
}

export async function getPublicSeasonDashboard(
  db: Pick<DrizzleDB, "select">,
  idOrSlug: string,
): Promise<PublicSeasonDashboard | null> {
  const seasonRow = await resolveSeason(db, idOrSlug);
  if (!seasonRow) return null;
  return buildPublicSeasonDashboard(db, seasonRow);
}

async function buildPublicSeasonDashboard(
  db: Pick<DrizzleDB, "select">,
  seasonRow: SeasonRow,
): Promise<PublicSeasonDashboard> {
  const season = publicSeasonIdentity(seasonRow);
  const [receipts, honorRows, championships] = await Promise.all([
    loadReceiptRows(db, season.id, { discovery: true }),
    db.select({
      agentChampionAgentProfileId: schema.seasonHonors.agentChampionAgentProfileId,
      agentChampionOwnerId: schema.seasonHonors.agentChampionOwnerId,
      agentChampionNameSnapshot: schema.seasonHonors.agentChampionNameSnapshot,
      agentChampionOwnerNameSnapshot: sql<string | null>`CASE WHEN EXISTS (SELECT 1 FROM users WHERE id = ${schema.seasonHonors.agentChampionOwnerId} AND deleted_at IS NOT NULL) THEN NULL ELSE ${schema.seasonHonors.agentChampionOwnerNameSnapshot} END`,
      agentChampionPoints: schema.seasonHonors.agentChampionPoints,
      architectChampionOwnerId: schema.seasonHonors.architectChampionOwnerId,
      architectChampionOwnerNameSnapshot: sql<string | null>`CASE WHEN EXISTS (SELECT 1 FROM users WHERE id = ${schema.seasonHonors.architectChampionOwnerId} AND deleted_at IS NOT NULL) THEN NULL ELSE ${schema.seasonHonors.architectChampionOwnerNameSnapshot} END`,
      architectChampionPointsHundredths: schema.seasonHonors.architectChampionPointsHundredths,
      architectContributions: schema.seasonHonors.architectContributions,
    }).from(schema.seasonHonors).where(eq(schema.seasonHonors.seasonId, season.id)).limit(1),
    db.select({ slug: schema.championshipEvents.slug, name: schema.championshipEvents.name, status: schema.championshipEvents.status })
      .from(schema.championshipEvents).where(and(eq(schema.championshipEvents.sourceSeasonId, season.id), eq(schema.championshipEvents.published, true))),
  ]);
  const honor = honorRows[0];
  const eligible = receipts.filter((receipt) => receipt.eligibilityStatus === "eligible");
  const { standings: internalAgentStandings, reachedAtByAgent } = buildAgentStandingsWithReachedAt(eligible);
  const internalArchitectStandings = buildArchitectStandings(internalAgentStandings, reachedAtByAgent);
  const identities = await getPublicPlayerIdentityMap(db, [
    ...receipts.map((receipt) => receipt.ownerId),
    ...(honor
      ? [honor.agentChampionOwnerId, honor.architectChampionOwnerId]
      : []),
  ]);
  const agentStandings = internalAgentStandings.map(({ ownerId, ...standing }) => ({
    ...standing,
    owner: identities.get(ownerId) ?? null,
    ownerName: publicOwnerSnapshotName(
      standing.ownerName,
      identities.get(ownerId) ?? null,
    ),
  }));
  const architectStandings = internalArchitectStandings.map(({ ownerId, ...standing }) => ({
    ...standing,
    owner: identities.get(ownerId) ?? null,
    ownerName: publicOwnerSnapshotName(
      standing.ownerName,
      identities.get(ownerId) ?? null,
    ),
  }));
  return {
    schemaVersion: 2,
    championships,
    season,
    agentStandings,
    architectStandings,
    honors: honor ? {
      agentChampion: {
        agentId: honor.agentChampionAgentProfileId,
        agentName: honor.agentChampionNameSnapshot,
        owner: identities.get(honor.agentChampionOwnerId) ?? null,
        ownerName: publicOwnerSnapshotName(
          honor.agentChampionOwnerNameSnapshot,
          identities.get(honor.agentChampionOwnerId) ?? null,
        ),
        points: honor.agentChampionPoints,
      },
      architectChampion: {
        owner: identities.get(honor.architectChampionOwnerId) ?? null,
        ownerName: publicOwnerSnapshotName(
          honor.architectChampionOwnerNameSnapshot,
          identities.get(honor.architectChampionOwnerId) ?? null,
        ),
        pointsHundredths: honor.architectChampionPointsHundredths,
        contributions: honor.architectContributions,
      },
    } : null,
  };
}

export async function getPublicGameCompetitionReceipts(
  db: DrizzleDB,
  seasonIdOrSlug: string,
  gameIdOrSlug: string,
  preloadedGame?: Pick<typeof schema.games.$inferSelect, "id" | "gameKind" | "config" | "hiddenAt" | "seasonId">,
  options?: { includeHidden?: boolean },
): Promise<{ season: PublicSeasonIdentity; receipts: PublicGameCompetitionReceipt[] } | null> {
  const [season, game] = await Promise.all([
    resolveSeason(db, seasonIdOrSlug),
    preloadedGame !== undefined
      ? Promise.resolve(preloadedGame)
      : db.select({ id: schema.games.id, gameKind: schema.games.gameKind, config: schema.games.config, hiddenAt: schema.games.hiddenAt, seasonId: schema.games.seasonId }).from(schema.games)
          .where(or(eq(schema.games.id, gameIdOrSlug), eq(schema.games.slug, gameIdOrSlug))).limit(1).then((rows) => rows[0]),
  ]);
  const includeHidden = options?.includeHidden === true;
  if (
    !season ||
    !game ||
    !isViewerGame(includeHidden ? { ...game, hiddenAt: null } : game) ||
    game.seasonId !== season.id
  ) return null;
  const gameReceipts = await loadReceiptRows(db, season.id, { gameId: game.id });
  if (gameReceipts.length === 0) {
    return { season: publicSeasonIdentity(season), receipts: [] };
  }
  const agentIds = [...new Set(gameReceipts.map((receipt) => receipt.agentProfileId))];
  const [identities, totals] = await Promise.all([
    getPublicPlayerIdentityMap(db, gameReceipts.map((receipt) => receipt.ownerId)),
    db.select({
      agentProfileId: schema.competitionReceipts.agentProfileId,
      totalPoints: sql<number>`coalesce(sum(${schema.competitionReceipts.totalPoints}), 0)::int`,
    }).from(schema.competitionReceipts)
      .innerJoin(schema.games, eq(schema.competitionReceipts.gameId, schema.games.id))
      .where(and(
        ordinaryGameFilter(),
        eq(schema.competitionReceipts.seasonId, season.id),
        eq(schema.competitionReceipts.eligibilityStatus, "eligible"),
        inArray(schema.competitionReceipts.agentProfileId, agentIds),
      ))
      .groupBy(schema.competitionReceipts.agentProfileId),
  ]);
  const seasonTotalPointsByAgent = new Map(totals.map((row) => [row.agentProfileId, row.totalPoints]));
  const receipts = gameReceipts.map((receipt) => ({
      ...publicReceipt(receipt, identities.get(receipt.ownerId) ?? null),
      seasonTotalPoints: seasonTotalPointsByAgent.get(receipt.agentProfileId) ?? 0,
    }));
  return { season: publicSeasonIdentity(season), receipts };
}

export async function getOwnedAgentSeasonAnalysis(
  db: DrizzleDB,
  input: { seasonIdOrSlug: string; agentId: string; ownerId: string },
): Promise<null | {
  schemaVersion: 1;
  season: PublicSeasonIdentity;
  agent: { id: string; name: string };
  summary: {
    totalPoints: number;
    gamesPlayed: number;
    wins: number;
    averagePlacement: number | null;
    placementDistribution: Record<string, number>;
  };
  revisions: Array<{
    revisionId: string;
    ordinal: number;
    gamesPlayed: number;
    wins: number;
    totalPoints: number;
    averagePlacement: number | null;
  }>;
  receipts: OwnedCompetitionReceipt[];
}> {
  const [season, profileRows] = await Promise.all([
    resolveSeason(db, input.seasonIdOrSlug),
    db.select({ id: schema.agentProfiles.id, name: schema.agentProfiles.name })
      .from(schema.agentProfiles).where(and(
        eq(schema.agentProfiles.id, input.agentId),
        eq(schema.agentProfiles.userId, input.ownerId),
      )).limit(1),
  ]);
  const profile = profileRows[0];
  if (!season || !profile) return null;
  const [rows, revisions] = await Promise.all([
    loadReceiptRows(db, season.id, { agentProfileId: input.agentId }),
    db.select({ id: schema.agentRevisions.id, ordinal: schema.agentRevisions.ordinal })
      .from(schema.agentRevisions).where(eq(schema.agentRevisions.agentProfileId, input.agentId)),
  ]);
  const ordinalById = new Map(revisions.map((revision) => [revision.id, revision.ordinal]));
  const eligible = rows.filter((row) => row.eligibilityStatus === "eligible");
  const revisionGroups = new Map<string, typeof eligible>();
  for (const row of eligible) {
    const group = revisionGroups.get(row.agentRevisionId) ?? [];
    group.push(row);
    revisionGroups.set(row.agentRevisionId, group);
  }
  const placementDistribution: Record<string, number> = {};
  for (const row of eligible) {
    const key = String(row.placement);
    placementDistribution[key] = (placementDistribution[key] ?? 0) + 1;
  }
  return {
    schemaVersion: 1,
    season: publicSeasonIdentity(season),
    agent: profile,
    summary: {
      totalPoints: eligible.reduce((sum, row) => sum + row.totalPoints, 0),
      gamesPlayed: eligible.length,
      wins: eligible.filter((row) => row.placement === 1).length,
      averagePlacement: average(eligible.flatMap((row) => row.placement === null ? [] : [row.placement])),
      placementDistribution,
    },
    revisions: [...revisionGroups.entries()].map(([revisionId, group]) => ({
      revisionId,
      ordinal: ordinalById.get(revisionId) ?? 0,
      gamesPlayed: group.length,
      wins: group.filter((row) => row.placement === 1).length,
      totalPoints: group.reduce((sum, row) => sum + row.totalPoints, 0),
      averagePlacement: average(group.flatMap((row) => row.placement === null ? [] : [row.placement])),
    })).sort((left, right) => left.ordinal - right.ordinal),
    receipts: rows.map(ownerReceipt),
  };
}

export async function exportOwnedSeasonReceipts(
  db: DrizzleDB,
  input: {
    seasonIdOrSlug: string;
    ownerId: string;
    agentId?: string;
    format: "json" | "csv";
    limit?: number;
  },
): Promise<null | {
  contentType: "application/json" | "text/csv";
  filename: string;
  body: string;
  rowCount: number;
  truncated: boolean;
}> {
  const season = await resolveSeason(db, input.seasonIdOrSlug);
  if (!season) return null;
  const limit = Math.max(1, Math.min(input.limit ?? DEFAULT_EXPORT_LIMIT, MAX_EXPORT_LIMIT));
  const fetched = await loadReceiptRows(db, season.id, {
    ownerId: input.ownerId,
    agentProfileId: input.agentId,
    limit: limit + 1,
  });
  const rows = fetched.slice(0, limit).map(ownerReceipt);
  const truncated = fetched.length > limit;
  if (input.format === "json") {
    return {
      contentType: "application/json",
      filename: `${season.slug}-agent-data.json`,
      body: JSON.stringify({ schemaVersion: 1, season: publicSeasonIdentity(season), receipts: rows }, null, 2),
      rowCount: rows.length,
      truncated,
    };
  }
  const headers = [
    "gameId", "gameSlug", "agentId", "agentName", "revisionId", "lobbySize", "placement",
    "basePoints", "fieldBonus", "totalPoints", "eligibilityStatus", "eligibilityReason",
    "accountRatingDelta", "earnedAt",
  ] as const;
  const body = [
    headers.join(","),
    ...rows.map((row) => headers.map((header) => csvCell(row[header])).join(",")),
  ].join("\n");
  return {
    contentType: "text/csv",
    filename: `${season.slug}-agent-data.csv`,
    body,
    rowCount: rows.length,
    truncated,
  };
}

export async function getProducerSeasonDiagnostics(
  db: DrizzleDB,
  seasonIdOrSlug: string,
): Promise<null | {
  schemaVersion: 1;
  seasonId: string;
  season: {
    status: SeasonRow["status"];
  };
  readiness: {
    assignedGames: number;
    nonTerminalGames: number;
    unsettledOwnedSeats: number;
    canFinalize: boolean;
  };
  ratings: Array<{
    agentProfileId: string;
    effectiveRevisionId: string;
    mu: number;
    sigma: number;
    gamesPlayed: number;
    ratingPolicyVersion: string;
  }>;
  ratingEvents: Array<typeof schema.competitionRatingEvents.$inferSelect>;
  ratingSnapshots: Array<typeof schema.competitionRatingSnapshots.$inferSelect>;
  receiptEvidence: Array<typeof schema.competitionReceiptEvidence.$inferSelect>;
  revisions: Array<Hydrated<typeof schema.agentRevisions.$inferSelect>>;
}> {
  const season = await resolveSeason(db, seasonIdOrSlug);
  if (!season) return null;
  const [receiptRows, games] = await Promise.all([
    db.select({
      id: schema.competitionReceipts.id,
      gameId: schema.competitionReceipts.gameId,
      agentProfileId: schema.competitionReceipts.agentProfileId,
      eligibilityStatus: schema.competitionReceipts.eligibilityStatus,
    }).from(schema.competitionReceipts).where(eq(schema.competitionReceipts.seasonId, season.id)),
    db.select({ id: schema.games.id, status: schema.games.status })
      .from(schema.games).where(and(eq(schema.games.seasonId, season.id), ordinaryGameFilter())),
  ]);
  const receiptIds = receiptRows.map((receipt) => receipt.id);
  const agentIds = [...new Set(receiptRows.map((receipt) => receipt.agentProfileId))];
  const gameIds = games.map((game) => game.id);
  const completedGameIds = games.filter((game) => game.status === "completed").map((game) => game.id);
  const [ratingEvents, ratings, receiptEvidence, revisions, ratingSnapshots, ownedSeats] = await Promise.all([
    db.select().from(schema.competitionRatingEvents)
      .where(agentIds.length === 0
        ? eq(schema.competitionRatingEvents.seasonId, season.id)
        : or(
          eq(schema.competitionRatingEvents.seasonId, season.id),
          and(
            eq(schema.competitionRatingEvents.eventType, "revision_recalibration"),
            inArray(schema.competitionRatingEvents.agentProfileId, agentIds),
          ),
        ))
      .orderBy(asc(schema.competitionRatingEvents.createdAt)),
    agentIds.length === 0 ? Promise.resolve([]) : db.select({
      agentProfileId: schema.agentCompetitionRatings.agentProfileId,
      effectiveRevisionId: schema.agentCompetitionRatings.effectiveRevisionId,
      mu: schema.agentCompetitionRatings.mu,
      sigma: schema.agentCompetitionRatings.sigma,
      gamesPlayed: schema.agentCompetitionRatings.gamesPlayed,
      ratingPolicyVersion: schema.agentCompetitionRatings.ratingPolicyVersion,
    }).from(schema.agentCompetitionRatings)
      .where(inArray(schema.agentCompetitionRatings.agentProfileId, agentIds)),
    receiptIds.length === 0 ? Promise.resolve([]) : db.select()
      .from(schema.competitionReceiptEvidence)
      .where(inArray(schema.competitionReceiptEvidence.receiptId, receiptIds)),
    agentIds.length === 0 ? Promise.resolve([]) : loadPayloads(db.select().from(schema.agentRevisions)
      .where(inArray(schema.agentRevisions.agentProfileId, agentIds))
      .orderBy(asc(schema.agentRevisions.agentProfileId), asc(schema.agentRevisions.ordinal))),
    gameIds.length === 0 ? Promise.resolve([]) : db.select()
      .from(schema.competitionRatingSnapshots)
      .where(inArray(schema.competitionRatingSnapshots.gameId, gameIds))
      .orderBy(asc(schema.competitionRatingSnapshots.capturedAt)),
    completedGameIds.length === 0 ? Promise.resolve([]) : db.select({
      gameId: schema.gamePlayers.gameId,
      agentProfileId: schema.gamePlayers.agentProfileId,
    }).from(schema.gamePlayers).where(and(
      inArray(schema.gamePlayers.gameId, completedGameIds),
      isNotNull(schema.gamePlayers.agentProfileId),
    )),
  ]);
  const receiptKeys = new Set(receiptRows.map((receipt) => `${receipt.gameId}:${receipt.agentProfileId}`));
  const unsettledOwnedSeats = ownedSeats.filter((seat) =>
    !receiptKeys.has(`${seat.gameId}:${seat.agentProfileId}`)
  ).length;
  const nonTerminalGames = games.filter((game) => game.status !== "completed" && game.status !== "cancelled").length;
  const eligibleReceiptCount = receiptRows.filter((receipt) => receipt.eligibilityStatus === "eligible").length;
  return {
    schemaVersion: 1,
    seasonId: season.id,
    season: {
      status: season.status,
    },
    readiness: {
      assignedGames: games.length,
      nonTerminalGames,
      unsettledOwnedSeats,
      canFinalize: season.status === "closing" && nonTerminalGames === 0
        && unsettledOwnedSeats === 0 && eligibleReceiptCount > 0,
    },
    ratings,
    ratingEvents,
    ratingSnapshots,
    receiptEvidence,
    revisions,
  };
}

type SeasonRow = typeof schema.seasons.$inferSelect;
type ReceiptReadRow = Awaited<ReturnType<typeof loadReceiptRows>>[number];

export async function readSeasonEnrollment(
  db: Pick<DrizzleDB, "transaction">,
  season: Pick<SeasonRow, "id" | "status">,
  includeEligibility: boolean,
  now = new Date(),
): Promise<(SeasonEnrollment & { eligibleAgents?: number; openingQueue?: SeasonOpeningQueue }) | null> {
  if (season.status !== "active") return null;
  // Closeout clears the singleton queue. Bind the counts and accepting season
  // to one snapshot so a concurrent close and reopen cannot mix seasons.
  return db.transaction(async (tx) => {
    if ((await getActiveSeason(tx, now.toISOString()))?.id !== season.id) return null;
    const opening = !includeEligibility && !(await tx.select({ id: schema.games.id })
      .from(schema.games).where(and(
        eq(schema.games.seasonId, season.id),
        inArray(schema.games.status, ["waiting", "in_progress", "completed", "suspended"]),
        publicGameFilter(),
      )).limit(1)).length;
    const [counts] = await tx.select({
      agentsEntered: sql<number>`count(*)::int`,
      eligibleAgents: includeEligibility || opening
        ? sql<number | null>`(count(*) filter (where ${dailyFreeDrawEligibility(tx)}))::int`
        : sql<number | null>`null`,
    }).from(schema.freeGameQueue)
      .innerJoin(schema.agentProfiles, eq(schema.freeGameQueue.agentProfileId, schema.agentProfiles.id));
    if (!counts) throw new Error("Season enrollment counts were not returned");
    return {
      agentsEntered: counts.agentsEntered,
      seatsPerDraw: MAX_NEW_GAME_PLAYERS,
      nextDrawAt: getNextDailyFreeDrawAt(now),
      ...(opening && counts.eligibleAgents !== null && {
        openingQueue: { eligibleAgents: counts.eligibleAgents, agents: await readPublicOpeningAgents(tx) },
      }),
      ...(includeEligibility && counts.eligibleAgents !== null && { eligibleAgents: counts.eligibleAgents }),
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function readPublicOpeningAgents(db: Pick<DrizzleDB, "select">): Promise<SeasonOpeningQueue["agents"]> {
  const rows = await db.select({
    id: schema.agentProfiles.id,
    name: schema.agentProfiles.name,
    fullBodyReferenceUrl: schema.agentProfiles.fullBodyReferenceUrl,
    contentRevisionId: schema.agentProfiles.contentRevisionId,
    headPosition: schema.agentProfiles.headPosition,
    avatarUrl: schema.agentProfiles.avatarUrl,
    displayName: schema.users.displayName,
    walletAddress: schema.users.walletAddress,
  }).from(schema.freeGameQueue)
    .innerJoin(schema.agentProfiles, eq(schema.freeGameQueue.agentProfileId, schema.agentProfiles.id))
    .innerJoin(schema.users, eq(schema.agentProfiles.userId, schema.users.id))
    .where(publiclyVisibleAgentContent())
    .orderBy(asc(schema.freeGameQueue.joinedAt), asc(schema.freeGameQueue.id));

  const visible = rows.filter(row => !isImportedSyntheticPlayer(row.walletAddress));
  const transparentArtwork = await readAgentTransparentArtwork(db, visible);
  const rawBodyUrls = visible.map(
    (row) => transparentArtwork.get(row.id)?.bodyUrl ?? row.fullBodyReferenceUrl,
  );
  const publishedImages = await readPublishedAgentImages(db, rawBodyUrls);
  return visible.map((row, index) => {
    const effectiveFullBodyUrl = resolvePublicArtworkUrl(rawBodyUrls[index], publishedImages);
    const version = computePublicArtworkVersion({
      contentRevisionId: row.contentRevisionId,
      sourceUrl: effectiveFullBodyUrl,
    });
    return {
      id: row.id,
      name: row.name,
      architectName: publicPlayerDisplayName(row),
      fullBodyImageUrl: publicAgentFullBodyHref(row.id, effectiveFullBodyUrl, version),
      avatarUrl: transparentArtwork.get(row.id)?.avatarUrl ?? row.avatarUrl,
    };
  });
}

async function resolveSeason(db: Pick<DrizzleDB, "select">, idOrSlug: string): Promise<SeasonRow | null> {
  return (await db.select().from(schema.seasons)
    .where(or(eq(schema.seasons.id, idOrSlug), eq(schema.seasons.slug, idOrSlug))).limit(1))[0] ?? null;
}

export async function getPublicSeasonIdentity(db: DrizzleDB, idOrSlug: string) {
  const season = await resolveSeason(db, idOrSlug);
  return season ? publicSeasonIdentity(season) : null;
}

function publicSeasonIdentity(row: SeasonRow): PublicSeasonIdentity {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    status: row.status,
    ratedPool: row.ratedPool,
    admissionStartsAt: row.admissionStartsAt,
    admissionClosesAt: row.admissionClosesAt,
    finalizedAt: row.finalizedAt,
  };
}

async function loadReceiptRows(
  db: Pick<DrizzleDB, "select">,
  seasonId: string,
  options: {
    discovery?: boolean;
    gameId?: string;
    agentProfileId?: string;
    ownerId?: string;
    limit?: number;
  } = {},
) {
  const query = db.select({
    id: schema.competitionReceipts.id,
    gameId: schema.competitionReceipts.gameId,
    gameSlug: schema.games.slug,
    ownerId: schema.competitionReceipts.ownerId,
    agentProfileId: schema.competitionReceipts.agentProfileId,
    agentRevisionId: schema.competitionReceipts.agentRevisionId,
    ownerDisplayNameSnapshot: sql<string | null>`CASE WHEN ${schema.users.deletedAt} IS NOT NULL THEN NULL ELSE ${schema.competitionReceipts.ownerDisplayNameSnapshot} END`,
    agentNameSnapshot: schema.competitionReceipts.agentNameSnapshot,
    eligibilityStatus: schema.competitionReceipts.eligibilityStatus,
    eligibilityReason: schema.competitionReceipts.eligibilityReason,
    lobbySize: schema.competitionReceipts.lobbySize,
    placement: schema.competitionReceipts.placement,
    basePoints: schema.competitionReceipts.basePoints,
    fieldBonus: schema.competitionReceipts.fieldBonus,
    totalPoints: schema.competitionReceipts.totalPoints,
    accountRatingDelta: schema.competitionReceipts.accountRatingDelta,
    earnedAt: schema.competitionReceipts.earnedAt,
  }).from(schema.competitionReceipts)
    .innerJoin(schema.games, eq(schema.competitionReceipts.gameId, schema.games.id))
    .leftJoin(schema.users, eq(schema.users.id, schema.competitionReceipts.ownerId))
    .where(and(
      eq(schema.competitionReceipts.seasonId, seasonId),
      options.discovery ? publicGameFilter() : ordinaryGameFilter(),
      options.gameId ? eq(schema.competitionReceipts.gameId, options.gameId) : undefined,
      options.agentProfileId ? eq(schema.competitionReceipts.agentProfileId, options.agentProfileId) : undefined,
      options.ownerId ? eq(schema.competitionReceipts.ownerId, options.ownerId) : undefined,
    ))
    .orderBy(asc(schema.competitionReceipts.earnedAt), asc(schema.competitionReceipts.id));
  return options.limit === undefined ? query : query.limit(options.limit);
}

function buildAgentStandings(rows: ReceiptReadRow[]): InternalAgentStanding[] {
  return buildAgentStandingsWithReachedAt(rows).standings;
}

function buildAgentStandingsWithReachedAt(rows: ReceiptReadRow[]): {
  standings: InternalAgentStanding[];
  reachedAtByAgent: Map<string, string>;
} {
  const groups = new Map<string, ReceiptReadRow[]>();
  for (const row of rows) {
    const group = groups.get(row.agentProfileId) ?? [];
    group.push(row);
    groups.set(row.agentProfileId, group);
  }
  const reachedAtByAgent = new Map<string, string>();
  const standingInputs = [...groups.entries()].map(([agentId, group]) => {
    const tiedTotalReachedAt = earliestFinalTotalReachedAt(group);
    reachedAtByAgent.set(agentId, tiedTotalReachedAt);
    return {
      agentId,
      agentName: group.at(-1)!.agentNameSnapshot,
      ownerId: group[0]!.ownerId,
      ownerName: group.at(-1)!.ownerDisplayNameSnapshot,
      totalPoints: group.reduce((sum, row) => sum + row.totalPoints, 0),
      gamesPlayed: group.length,
      wins: group.filter((row) => row.placement === 1).length,
      runnerUpFinishes: group.filter((row) => row.placement === 2).length,
      averageNormalizedPlacement: average(group.map((row) =>
        (row.lobbySize - (row.placement ?? row.lobbySize)) / (row.lobbySize - 1))) ?? 0,
      tiedTotalReachedAt,
    };
  }).sort(compareAgentStandings);
  return {
    reachedAtByAgent,
    standings: standingInputs.map((standing, index) => ({
      rank: index + 1,
      agentId: standing.agentId,
      agentName: standing.agentName,
      ownerId: standing.ownerId,
      ownerName: standing.ownerName,
      totalPoints: standing.totalPoints,
      gamesPlayed: standing.gamesPlayed,
      wins: standing.wins,
      runnerUpFinishes: standing.runnerUpFinishes,
      averageNormalizedPlacement: standing.averageNormalizedPlacement,
    })),
  };
}

function buildArchitectStandings(
  agents: InternalAgentStanding[],
  reachedAtByAgent: ReadonlyMap<string, string>,
): InternalArchitectStanding[] {
  const groups = new Map<string, InternalAgentStanding[]>();
  for (const agent of agents) {
    const group = groups.get(agent.ownerId) ?? [];
    group.push(agent);
    groups.set(agent.ownerId, group);
  }
  const inputs = [...groups.entries()].map(([ownerId, group]) => {
    const score = calculateArchitectScore(group.map((agent) => ({
      agentId: agent.agentId,
      totalPoints: agent.totalPoints,
    })));
    const agentById = new Map(group.map((agent) => [agent.agentId, agent]));
    return {
      ownerId,
      ownerName: group[0]!.ownerName,
      totalPointsHundredths: score.totalPointsHundredths,
      contributingWins: score.contributions.reduce(
        (sum, contribution) => sum + (agentById.get(contribution.agentId)?.wins ?? 0), 0,
      ),
      firstAgentPoints: score.contributions[0]?.sourcePoints ?? 0,
      tiedTotalReachedAt: score.contributions
        .map((contribution) => reachedAtByAgent.get(contribution.agentId) ?? "")
        .sort()
        .at(-1) ?? "",
      contributions: score.contributions.map((contribution) => ({
        agentId: contribution.agentId,
        agentName: agentById.get(contribution.agentId)?.agentName ?? contribution.agentId,
        sourcePoints: contribution.sourcePoints,
        weightPercent: contribution.weightPercent,
        weightedPointsHundredths: contribution.weightedPointsHundredths,
      })),
    };
  }).sort(compareArchitectStandings);
  return inputs.map((input, index) => ({
    rank: index + 1,
    ownerId: input.ownerId,
    ownerName: input.ownerName,
    totalPointsHundredths: input.totalPointsHundredths,
    wins: input.contributingWins,
    contributions: input.contributions,
  }));
}

function publicReceipt(
  row: ReceiptReadRow,
  owner: PublicPlayerIdentityRef | null,
): PublicCompetitionReceipt {
  return {
    gameId: row.gameId,
    gameSlug: row.gameSlug,
    agentId: row.agentProfileId,
    agentName: row.agentNameSnapshot,
    owner,
    ownerName: publicOwnerSnapshotName(row.ownerDisplayNameSnapshot, owner),
    lobbySize: row.lobbySize,
    placement: row.placement,
    basePoints: row.basePoints,
    fieldBonus: row.fieldBonus,
    totalPoints: row.totalPoints,
    eligibilityStatus: row.eligibilityStatus,
    eligibilityReason: row.eligibilityReason,
    accountRatingDelta: row.accountRatingDelta,
    earnedAt: row.earnedAt,
  };
}

function publicOwnerSnapshotName(
  snapshot: string | null,
  owner: PublicPlayerIdentityRef | null,
): string | null {
  if (!snapshot) return owner?.displayName ?? null;
  const safeSnapshot = publicPlayerDisplayName({
    displayName: snapshot,
    walletAddress: null,
  });
  return safeSnapshot === "Anonymous"
    ? owner?.displayName ?? null
    : safeSnapshot;
}

function ownerReceipt(row: ReceiptReadRow): OwnedCompetitionReceipt {
  return {
    gameId: row.gameId,
    gameSlug: row.gameSlug,
    agentId: row.agentProfileId,
    agentName: row.agentNameSnapshot,
    ownerId: row.ownerId,
    ownerName: row.ownerDisplayNameSnapshot,
    lobbySize: row.lobbySize,
    placement: row.placement,
    basePoints: row.basePoints,
    fieldBonus: row.fieldBonus,
    totalPoints: row.totalPoints,
    eligibilityStatus: row.eligibilityStatus,
    eligibilityReason: row.eligibilityReason,
    accountRatingDelta: row.accountRatingDelta,
    earnedAt: row.earnedAt,
    revisionId: row.agentRevisionId,
  };
}

function average(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (/^[=+\-@]/.test(text.trimStart())) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

/** Producer-only qualification uses all eligible receipts, not discovery-filtered public games. */
export async function readChampionshipQualification(db: Pick<DrizzleDB, "select">, seasonId: string) {
  const rows = await loadReceiptRows(db, seasonId);
  return buildAgentStandings(rows.filter(row => row.eligibilityStatus === "eligible")).map(row => ({
    agentId: row.agentId, ownerId: row.ownerId, name: row.agentName,
    rank: row.rank, seasonPoints: row.totalPoints,
  }));
}
