import { currentReviewIdentity, werewolfReviewIdentity, type ReviewGameKind } from "./owner-learning-game.js";
import { isViewerGame } from "./game-visibility.js";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { userHasAnyRole, userHasRole } from "../db/rbac.js";
import type { GameStatus } from "../db/schema.js";
import {
  OWNER_LEARNING_ELIGIBILITY_POLICY_VERSION,
  parseOwnerLearningGameIds,
  type OwnerLearningAnalysisStatus,
  type OwnerLearningAnalysisTrack,
  type OwnerLearningStage,
} from "./owner-learning-contracts.js";
import {
  OWNER_LEARNING_PUBLIC_MODEL_TIERS,
  type OwnerLearningPublicModelTier,
} from "./owner-learning-models.js";

const OWNER_LEARNING_ROLLING_START_MS = 24 * 60 * 60 * 1_000;
type OwnerLearningEligibilityDB = Pick<DrizzleDB, "select">;

export interface OwnerLearningGameEligibilityCandidate {
  gameId: string;
  status: GameStatus | string;
  trackType: string;
  completionAt: string | null;
  agentProfileId: string | null;
  analyticalRevisionId: string | null;
  gameKind: typeof schema.games.$inferSelect.gameKind;
}

export const ownerLearningGameEligibilityPolicy = Object.freeze({
  version: OWNER_LEARNING_ELIGIBILITY_POLICY_VERSION,
  admits<T extends OwnerLearningGameEligibilityCandidate>(candidate: T): candidate is T & { gameKind: ReviewGameKind } {
    return (candidate.gameKind === "influence" || candidate.gameKind === "werewolf")
      && candidate.status === "completed"
      && (candidate.gameKind === "werewolf" ? candidate.trackType === "custom" : candidate.trackType === "free")
      && candidate.completionAt != null
      && candidate.agentProfileId != null
      && candidate.analyticalRevisionId != null;
  },
});

export interface OwnerLearningCompletionCoordinate {
  gameId: string;
  completionAt: string;
}

export interface OwnerLearningEarnedCredit {
  balance: 0 | 1;
  latestEligibleCompletion: OwnerLearningCompletionCoordinate | null;
  refillCompletion: OwnerLearningCompletionCoordinate | null;
  qualifyingCompletionCount: number;
}

export function compareOwnerLearningCompletion(
  left: OwnerLearningCompletionCoordinate,
  right: OwnerLearningCompletionCoordinate,
): number {
  const timeComparison = left.completionAt.localeCompare(right.completionAt);
  return timeComparison !== 0 ? timeComparison : left.gameId.localeCompare(right.gameId);
}

export function deriveOwnerLearningCredit(
  completions: readonly OwnerLearningCompletionCoordinate[],
  consumedWatermark: OwnerLearningCompletionCoordinate | null,
): OwnerLearningEarnedCredit {
  const ordered = dedupeCompletionCoordinates(completions)
    .sort(compareOwnerLearningCompletion);
  const latestEligibleCompletion = ordered.at(-1) ?? null;
  const refillCompletion = ordered.find((completion) =>
    consumedWatermark == null || compareOwnerLearningCompletion(completion, consumedWatermark) > 0
  ) ?? null;
  return {
    balance: refillCompletion == null ? 0 : 1,
    latestEligibleCompletion,
    refillCompletion,
    qualifyingCompletionCount: ordered.length,
  };
}

export type OwnerLearningNarrativeCoverage = "rich" | "thin";

export interface OwnerLearningEvidenceClassificationInput {
  eliminatedRound: number | null;
  narrativeCoverage: OwnerLearningNarrativeCoverage;
}

export function classifyOwnerLearningEvidence(
  games: readonly OwnerLearningEvidenceClassificationInput[],
): OwnerLearningAnalysisTrack {
  if (games.length < 1 || games.length > 3) {
    throw new Error("Owner learning evidence classification requires one to three games");
  }
  const allEarlyExits = games.every((game) =>
    game.eliminatedRound === 1 || game.eliminatedRound === 2
  );
  if (games.length === 3 && allEarlyExits) return "strategy_health_check";
  if (games.length <= 2 && allEarlyExits && games.every((game) => game.narrativeCoverage === "thin")) {
    return "awaiting_evidence";
  }
  return "evidence_rich";
}

export interface OwnerLearningEligibleGame {
  gameId: string;
  slug: string;
  playerId: string;
  completionAt: string;
  analyticalRevisionId: string;
  transcriptCaptureVersion: number;
  cognitiveArtifactCaptureVersion: number;
  previouslyAnalyzed: boolean;
  olderThanLastReview?: boolean;
}

export interface OwnerLearningProfilePromptState {
  threshold: 1 | 3 | null;
  prominent: boolean;
  suppressedByDismissal: boolean;
  shouldSurfaceBanner: boolean;
  hasCompletedReviewOnRevision: boolean;
  freshGamesUntilNextNudge: number;
}

export interface OwnerLearningEligibleProfile {
  gameKind: ReviewGameKind;
  agentProfileId: string;
  name: string;
  currentRevisionId: string;
  strategyStyle: string | null;
  qualifyingGameCount: number;
  freshGameCount: number;
  games: OwnerLearningEligibleGame[];
  recommendedGameIds: string[];
  prompt: OwnerLearningProfilePromptState;
}

export interface OwnerLearningOpenReviewSummary {
  id: string;
  agentProfileId: string;
  analysisStatus: OwnerLearningAnalysisStatus;
  stage: OwnerLearningStage;
  analysisTrack: Exclude<OwnerLearningAnalysisTrack, "awaiting_evidence">;
}

export interface OwnerLearningEligibleInputs {
  eligibilityPolicyVersion: typeof OWNER_LEARNING_ELIGIBILITY_POLICY_VERSION;
  credit: OwnerLearningPublishedCredit;
  canSelectModelTier: boolean;
  modelTiers: readonly OwnerLearningPublicModelTier[];
  profiles: OwnerLearningEligibleProfile[];
  recommendedAgentProfileId: string | null;
  prompt: {
    threshold: 1 | 3 | null;
    prominent: boolean;
    suppressedByDismissal: boolean;
  };
  openReview: OwnerLearningOpenReviewSummary | null;
}

type OwnerLearningCreditDetails = Omit<OwnerLearningEarnedCredit, "balance">;

export type OwnerLearningPublishedCredit = OwnerLearningCreditDetails & (
  | { mode: "metered"; balance: 1; nextAvailableAt: null }
  | { mode: "metered"; balance: 0; nextAvailableAt: string | null }
  | { mode: "unlimited"; balance: null; nextAvailableAt: null }
);

export interface OwnerLearningValidatedSelection {
  gameKind: ReviewGameKind;
  ownerUserId: string;
  agentProfileId: string;
  agentProfileName: string;
  currentRevisionId: string;
  strategyStyle: string | null;
  games: OwnerLearningEligibleGame[];
}

export class OwnerLearningEligibilityError extends Error {
  constructor(
    readonly code: "profile_unavailable" | "selection_unavailable",
    message = "Owner learning input is unavailable",
  ) {
    super(message);
    this.name = "OwnerLearningEligibilityError";
  }
}

export async function getOwnerLearningEligibleInputs(
  db: OwnerLearningEligibilityDB,
  input: { ownerUserId: string; now?: Date },
): Promise<OwnerLearningEligibleInputs> {
  const now = input.now ?? new Date();
  const [
    profileRows,
    seatRows,
    entitlementRows,
    profileDismissalRows,
    openReviewRows,
    successfulReviewGameRows,
    unlimited,
    canSelectModelTier,
  ] = await Promise.all([
    db.select().from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.userId, input.ownerUserId)),
    loadOwnedEligibleSeatRows(db, input.ownerUserId),
    db.select().from(schema.agentLearningReviewEntitlements)
      .where(eq(schema.agentLearningReviewEntitlements.ownerUserId, input.ownerUserId))
      .limit(1),
    db.select().from(schema.agentLearningPromptDismissals)
      .where(eq(schema.agentLearningPromptDismissals.ownerUserId, input.ownerUserId)),
    db.select({
      id: schema.agentLearningReviews.id,
      agentProfileId: schema.agentLearningReviews.agentProfileId,
      analysisStatus: schema.agentLearningReviews.analysisStatus,
      stage: schema.agentLearningReviews.stage,
      analysisTrack: schema.agentLearningReviews.analysisTrack,
    }).from(schema.agentLearningReviews)
      .where(and(
        eq(schema.agentLearningReviews.ownerUserId, input.ownerUserId),
        sql`${schema.agentLearningReviews.resolvedAt} IS NULL`,
      ))
      .limit(1),
    db.select({
      gameId: schema.agentLearningReviewGames.gameId,
      agentProfileId: schema.agentLearningReviews.agentProfileId,
      gameKind: schema.agentLearningReviews.gameKind,
      reviewedRevisionId: schema.agentLearningReviews.reviewedRevisionId,
      completionAt: sql<string | null>`coalesce(${schema.games.endedAt}, ${schema.gameResults.finishedAt})`,
    })
      .from(schema.agentLearningReviewGames)
      .innerJoin(
        schema.agentLearningReviews,
        eq(schema.agentLearningReviewGames.reviewId, schema.agentLearningReviews.id),
      )
      .innerJoin(schema.games, eq(schema.agentLearningReviewGames.gameId, schema.games.id))
      .leftJoin(schema.gameResults, eq(schema.gameResults.gameId, schema.games.id))
      .where(and(
        eq(schema.agentLearningReviews.ownerUserId, input.ownerUserId),
        inArray(schema.agentLearningReviews.analysisStatus, ["ready", "no_change"]),
      )),
    userHasRole(db, input.ownerUserId, "sysop"),
    userHasAnyRole(db, input.ownerUserId, ["admin", "sysop"]),
  ]);

  const werewolfRows = await loadOwnedWerewolfSeatRows(db, input.ownerUserId);
  const admittedRows = [...seatRows, ...werewolfRows].filter(ownerLearningGameEligibilityPolicy.admits);
  const uniqueCompletions = dedupeCompletionCoordinates(admittedRows.map((row) => ({
    gameId: row.gameId,
    completionAt: row.completionAt!,
  })));
  const entitlement = entitlementRows[0] ?? null;
  const consumedWatermark = entitlement?.consumedCompletionAt && entitlement.consumedGameId
    ? { completionAt: entitlement.consumedCompletionAt, gameId: entitlement.consumedGameId }
    : null;
  const earnedCredit = deriveOwnerLearningCredit(uniqueCompletions, consumedWatermark);
  const analyzedGameIds = new Set(successfulReviewGameRows.map((row) => `${row.agentProfileId}:${row.gameId}`));

  // Track the latest reviewed game per (agentProfileId, gameKind, reviewedRevisionId).
  // Any game completed at or before that watermark will never re-trigger nudges or auto-fill recommendations.
  const reviewedWatermarkByProfileRevision = new Map<string, OwnerLearningCompletionCoordinate>();
  for (const row of successfulReviewGameRows) {
    if (!row.completionAt) continue;
    const key = `${row.agentProfileId}:${row.gameKind}:${row.reviewedRevisionId}`;
    const candidate: OwnerLearningCompletionCoordinate = {
      gameId: row.gameId,
      completionAt: row.completionAt,
    };
    const existing = reviewedWatermarkByProfileRevision.get(key);
    if (!existing || compareOwnerLearningCompletion(candidate, existing) > 0) {
      reviewedWatermarkByProfileRevision.set(key, candidate);
    }
  }

  const dismissalByProfileKey = new Map<string, OwnerLearningCompletionCoordinate>();
  for (const row of profileDismissalRows) {
    dismissalByProfileKey.set(`${row.agentProfileId}:${row.gameKind}`, {
      gameId: row.dismissedGameId,
      completionAt: row.dismissedCompletionAt,
    });
  }
  const legacyGlobalDismissalWatermark = entitlement?.dismissedCompletionAt && entitlement.dismissedGameId
    ? { completionAt: entitlement.dismissedCompletionAt, gameId: entitlement.dismissedGameId }
    : null;

  const lastStartMs = entitlement?.lastPaidReviewStartedAt
    ? Date.parse(entitlement.lastPaidReviewStartedAt)
    : Number.NaN;
  const nextEligibleMs = Number.isFinite(lastStartMs)
    ? lastStartMs + OWNER_LEARNING_ROLLING_START_MS
    : null;
  const nextAvailableAt = nextEligibleMs != null && now.getTime() < nextEligibleMs
    ? new Date(nextEligibleMs).toISOString()
    : null;
  let credit: OwnerLearningPublishedCredit;
  if (unlimited) {
    credit = { ...earnedCredit, mode: "unlimited", balance: null, nextAvailableAt: null };
  } else if (earnedCredit.balance === 0) {
    credit = { ...earnedCredit, mode: "metered", balance: 0, nextAvailableAt: null };
  } else if (nextAvailableAt) {
    credit = { ...earnedCredit, mode: "metered", balance: 0, nextAvailableAt };
  } else {
    credit = { ...earnedCredit, mode: "metered", balance: 1, nextAvailableAt: null };
  }
  const creditAllowsStart = credit.mode === "unlimited" || credit.balance === 1;

  const currentProfileRows = new Map(profileRows.flatMap((profile) =>
    profile.currentRevisionId == null ? [] : [[profile.id, profile] as const]
  ));
  const gamesByProfile = new Map<string, OwnerLearningEligibleGame[]>();

  for (const row of admittedRows) {
    const profile = currentProfileRows.get(row.agentProfileId!);
    if (!profile || !belongsToCurrentStrategyFamily(row, currentReviewIdentity(row.gameKind, profile)!)) continue;
    const games = gamesByProfile.get(`${row.agentProfileId}:${row.gameKind}`) ?? [];
    if (games.some((game) => game.gameId === row.gameId)) continue;
    games.push({
      gameId: row.gameId,
      slug: row.slug,
      playerId: row.playerId,
      completionAt: row.completionAt!,
      analyticalRevisionId: row.analyticalRevisionId!,
      transcriptCaptureVersion: row.transcriptCaptureVersion,
      cognitiveArtifactCaptureVersion: row.cognitiveArtifactCaptureVersion,
      previouslyAnalyzed: analyzedGameIds.has(`${row.agentProfileId}:${row.gameId}`),
    });
    gamesByProfile.set(`${row.agentProfileId}:${row.gameKind}`, games);
  }

  const profiles = profileRows.flatMap((profile) => (["influence", "werewolf"] as const).flatMap((gameKind): OwnerLearningEligibleProfile[] => {
    if (profile.currentRevisionId == null) return [];
    const rawGames = (gamesByProfile.get(`${profile.id}:${gameKind}`) ?? [])
      .sort((left, right) => -compareOwnerLearningCompletion(left, right));
    if (rawGames.length === 0) return [];
    const currentRevisionId = currentReviewIdentity(gameKind, profile)!;
    const reviewedWatermark = reviewedWatermarkByProfileRevision.get(
      `${profile.id}:${gameKind}:${currentRevisionId}`,
    ) ?? null;
    const games = rawGames.map((game) => ({
      ...game,
      olderThanLastReview: reviewedWatermark != null
        && compareOwnerLearningCompletion(game, reviewedWatermark) <= 0,
    }));
    const freshGames = games.filter((game) => !game.olderThanLastReview);
    const freshGameCount = freshGames.length;
    const hasCompletedReviewOnRevision = reviewedWatermark != null;
    const profileThreshold: 1 | 3 | null = hasCompletedReviewOnRevision
      ? (freshGameCount >= 3 ? 3 : null)
      : (freshGameCount >= 3 ? 3 : freshGameCount >= 1 ? 1 : null);
    const latestFresh = freshGames[0] ?? null;
    const profileDismissalWatermark = dismissalByProfileKey.get(`${profile.id}:${gameKind}`) ?? null;
    const suppressedByProfileDismissal = latestFresh != null
      && profileDismissalWatermark != null
      && compareOwnerLearningCompletion(latestFresh, profileDismissalWatermark) <= 0;
    const suppressedByGlobalDismissal = latestFresh != null
      && legacyGlobalDismissalWatermark != null
      && compareOwnerLearningCompletion(latestFresh, legacyGlobalDismissalWatermark) <= 0;
    const suppressedByDismissal = latestFresh != null
      && (suppressedByProfileDismissal || suppressedByGlobalDismissal);
    const shouldSurfaceBanner = profileThreshold != null
      && creditAllowsStart
      && !suppressedByDismissal;
    const freshGamesUntilNextNudge = hasCompletedReviewOnRevision
      ? Math.max(0, 3 - freshGameCount)
      : (freshGameCount >= 1 ? 0 : 1);

    return [{
      agentProfileId: profile.id,
      gameKind,
      name: profile.name,
      currentRevisionId,
      strategyStyle: gameKind === "werewolf" ? profile.werewolfStrategyStyle : profile.strategyStyle,
      qualifyingGameCount: games.length,
      freshGameCount,
      games,
      // Auto-recommend only games completed after the last finished review on this revision.
      recommendedGameIds: freshGames.slice(0, 3).map((game) => game.gameId),
      prompt: {
        threshold: profileThreshold,
        prominent: profileThreshold === 3 && creditAllowsStart && !suppressedByDismissal,
        suppressedByDismissal,
        shouldSurfaceBanner,
        hasCompletedReviewOnRevision,
        freshGamesUntilNextNudge,
      },
    }];
  })).sort((left, right) =>
    -compareOwnerLearningCompletion(left.games[0]!, right.games[0]!)
  );

  const nudgeableProfile = profiles.find((profile) => profile.prompt.shouldSurfaceBanner) ?? null;
  const topFreshProfile = nudgeableProfile
    ?? profiles.find((profile) => profile.prompt.threshold != null)
    ?? null;
  const globalSuppressedByDismissal = topFreshProfile
    ? topFreshProfile.prompt.suppressedByDismissal
    : (earnedCredit.latestEligibleCompletion != null
      && legacyGlobalDismissalWatermark != null
      && compareOwnerLearningCompletion(earnedCredit.latestEligibleCompletion, legacyGlobalDismissalWatermark) <= 0);

  return {
    eligibilityPolicyVersion: OWNER_LEARNING_ELIGIBILITY_POLICY_VERSION,
    credit,
    canSelectModelTier,
    modelTiers: OWNER_LEARNING_PUBLIC_MODEL_TIERS,
    profiles,
    recommendedAgentProfileId: nudgeableProfile?.agentProfileId ?? profiles[0]?.agentProfileId ?? null,
    prompt: {
      threshold: topFreshProfile?.prompt.threshold ?? null,
      prominent: Boolean(nudgeableProfile?.prompt.prominent),
      suppressedByDismissal: globalSuppressedByDismissal,
    },
    openReview: openReviewRows[0] ?? null,
  };
}

export async function validateOwnerLearningSelection(
  db: OwnerLearningEligibilityDB,
  input: { ownerUserId: string; agentProfileId: string; gameIds: unknown },
): Promise<OwnerLearningValidatedSelection> {
  const gameIds = parseOwnerLearningGameIds(input.gameIds);
  const profile = (await db.select().from(schema.agentProfiles).where(and(
    eq(schema.agentProfiles.id, input.agentProfileId),
    eq(schema.agentProfiles.userId, input.ownerUserId),
  )).limit(1))[0];
  if (!profile?.currentRevisionId) throw new OwnerLearningEligibilityError("profile_unavailable");
  const candidates = [...await loadOwnedEligibleSeatRows(db, input.ownerUserId, gameIds),
    ...await loadOwnedWerewolfSeatRows(db, input.ownerUserId, gameIds)].filter(ownerLearningGameEligibilityPolicy.admits);
  const kinds = new Set(candidates.map(row => row.gameKind));
  if (kinds.size !== 1) throw new OwnerLearningEligibilityError("selection_unavailable");
  const gameKind = candidates[0]!.gameKind;
  const currentRevisionId = currentReviewIdentity(gameKind, profile)!;
  const rows = candidates.filter((row) =>
      row.agentProfileId === profile.id
      && belongsToCurrentStrategyFamily(row, currentRevisionId)
    );
  const rowByGameId = new Map(rows.map((row) => [row.gameId, row]));
  if (rowByGameId.size !== gameIds.length) {
    throw new OwnerLearningEligibilityError("selection_unavailable");
  }

  return {
    ownerUserId: input.ownerUserId,
    gameKind,
    agentProfileId: profile.id,
    agentProfileName: profile.name,
    currentRevisionId,
    strategyStyle: gameKind === "werewolf" ? profile.werewolfStrategyStyle : profile.strategyStyle,
    games: gameIds.map((gameId) => {
      const row = rowByGameId.get(gameId);
      if (!row) throw new OwnerLearningEligibilityError("selection_unavailable");
      return {
        gameId: row.gameId,
        slug: row.slug,
        playerId: row.playerId,
        completionAt: row.completionAt!,
        analyticalRevisionId: row.analyticalRevisionId!,
        transcriptCaptureVersion: row.transcriptCaptureVersion,
        cognitiveArtifactCaptureVersion: row.cognitiveArtifactCaptureVersion,
        previouslyAnalyzed: false,
      };
    }),
  };
}

async function loadOwnedEligibleSeatRows(
  db: OwnerLearningEligibilityDB,
  ownerUserId: string,
  gameIds?: readonly string[],
) {
  return db.select({
    gameKind: schema.games.gameKind,
    gameId: schema.games.id,
    slug: schema.games.slug,
    status: schema.games.status,
    trackType: schema.games.trackType,
    completionAt: sql<string | null>`coalesce(${schema.games.endedAt}, ${schema.gameResults.finishedAt})`,
    transcriptCaptureVersion: schema.games.transcriptCaptureVersion,
    cognitiveArtifactCaptureVersion: schema.games.cognitiveArtifactCaptureVersion,
    playerId: schema.gamePlayers.id,
    agentProfileId: schema.gamePlayers.agentProfileId,
    analyticalRevisionId: schema.gamePlayers.agentRevisionId,
    analyticalRevisionTrigger: schema.agentRevisions.trigger,
    analyticalRevisionPriorRevisionId: schema.agentRevisions.priorRevisionId,
  }).from(schema.gamePlayers)
    .innerJoin(schema.games, eq(schema.gamePlayers.gameId, schema.games.id))
    .innerJoin(schema.agentProfiles, eq(schema.gamePlayers.agentProfileId, schema.agentProfiles.id))
    .innerJoin(schema.agentRevisions, eq(schema.gamePlayers.agentRevisionId, schema.agentRevisions.id))
    .leftJoin(schema.gameResults, eq(schema.gameResults.gameId, schema.games.id))
    .where(and(
      eq(schema.agentProfiles.userId, ownerUserId),
      eq(schema.games.gameKind, "influence"),
      ...(gameIds ? [inArray(schema.games.id, [...gameIds])] : []),
    ))
    .orderBy(desc(schema.games.endedAt), desc(schema.gameResults.finishedAt), desc(schema.games.id));
}

function belongsToCurrentStrategyFamily(
  row: {
    analyticalRevisionId: string | null;
    analyticalRevisionTrigger: string;
    analyticalRevisionPriorRevisionId: string | null;
  },
  currentRevisionId: string,
): boolean {
  return row.analyticalRevisionId === currentRevisionId
    || (
      row.analyticalRevisionTrigger === "runtime_policy_change"
      && row.analyticalRevisionPriorRevisionId === currentRevisionId
    );
}

function dedupeCompletionCoordinates(
  completions: readonly OwnerLearningCompletionCoordinate[],
): OwnerLearningCompletionCoordinate[] {
  const byGameId = new Map<string, OwnerLearningCompletionCoordinate>();
  for (const completion of completions) byGameId.set(completion.gameId, completion);
  return [...byGameId.values()];
}

async function loadOwnedWerewolfSeatRows(db: OwnerLearningEligibilityDB, ownerUserId: string, gameIds?: readonly string[]) {
  const profiles = await db.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.userId, ownerUserId));
  const owned = new Set(profiles.map(p => p.id));
  if (owned.size === 0) return [];
  const rows = await db.select({ game: schema.games, event: schema.werewolfEvents.event })
    .from(schema.games).innerJoin(schema.werewolfEvents, and(eq(schema.games.id, schema.werewolfEvents.gameId), eq(schema.werewolfEvents.sequence, 1)))
    .where(and(eq(schema.games.gameKind, "werewolf"), eq(schema.games.status, "completed"),
      ...(gameIds ? [inArray(schema.games.id, [...gameIds])] : [])));
  return rows.flatMap(({ game, event }) => {
    if (!isViewerGame(game) || !game.endedAt || event.type !== "werewolf.started") return [];
    return event.payload.players.flatMap(player => !player.agentProfileId || !owned.has(player.agentProfileId) ? [] : [{
      gameKind: "werewolf" as const, gameId: game.id, slug: game.slug, status: game.status, trackType: game.trackType,
      completionAt: game.endedAt, transcriptCaptureVersion: game.transcriptCaptureVersion,
      cognitiveArtifactCaptureVersion: game.cognitiveArtifactCaptureVersion, playerId: player.id,
      agentProfileId: player.agentProfileId, analyticalRevisionId: werewolfReviewIdentity(player),
      analyticalRevisionTrigger: "werewolf", analyticalRevisionPriorRevisionId: null,
    }]);
  });
}
