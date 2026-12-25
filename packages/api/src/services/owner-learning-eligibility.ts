import { currentReviewIdentity, werewolfReviewIdentity, type ReviewGameKind } from "./owner-learning-game.js";
import { isViewerGame } from "./game-visibility.js";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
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
  OWNER_LEARNING_EXTRA_BALANCED_CREDITS,
  OWNER_LEARNING_FLAGSHIP_CREDITS,
  OWNER_LEARNING_FREE_ROLLING_HOURS,
  OWNER_LEARNING_GAME_MASTER_ROLLING_HOURS,
  OWNER_LEARNING_HIGH_CRAFT_CREDITS,
  OWNER_LEARNING_PUBLIC_MODEL_TIERS,
  type OwnerLearningPublicModelTier,
} from "./owner-learning-models.js";
import { readHouseCreditWallet } from "./house-credits.js";
import { readGameMasterPassStatus } from "./stripe-billing.js";

const OWNER_LEARNING_ROLLING_START_MS = OWNER_LEARNING_FREE_ROLLING_HOURS * 60 * 60 * 1_000;
const OWNER_LEARNING_GAME_MASTER_ROLLING_START_MS = OWNER_LEARNING_GAME_MASTER_ROLLING_HOURS * 60 * 60 * 1_000;
const SUPPORTED_WEREWOLF_RULES_VERSIONS = new Set<number>([7, 8, 9, 10, 11, 12, 13, 14]);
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

export type OwnerLearningEligibleGameSummary =
  | {
      gameKind: "influence";
      outcome: "won" | "finalist" | "eliminated" | "completed";
      placement: number | null;
      playerCount: number | null;
      roundsPlayed: number | null;
      eliminatedRound: number | null;
    }
  | {
      gameKind: "werewolf";
      outcome: "won" | "lost" | "draw";
      role: "werewolf" | "villager" | "seer" | "doctor" | "hunter" | null;
      faction: "wolves" | "village" | null;
      survived: boolean | null;
      playerCount: number | null;
      daysPlayed: number | null;
      eliminationDay: number | null;
    };

export interface OwnerLearningEligibleGame {
  gameId: string;
  slug: string;
  title?: string;
  playerId: string;
  completionAt: string;
  analyticalRevisionId: string;
  transcriptCaptureVersion: number;
  cognitiveArtifactCaptureVersion: number;
  previouslyAnalyzed: boolean;
  olderThanLastReview?: boolean;
  summary?: OwnerLearningEligibleGameSummary | null;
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

export interface OwnerLearningReviewPricing {
  hasGameMasterPass: boolean;
  privileged: boolean;
  houseCreditBalance: number;
  rollingCooldownHours: number;
  tiers: {
    balanced: { includedWithEarned: boolean; extraReviewCredits: number };
    high_craft: { includedWithEarned: boolean; creditCost: number };
    flagship: { includedWithEarned: boolean; creditCost: number };
  };
}

export interface OwnerLearningEligibleInputs {
  eligibilityPolicyVersion: typeof OWNER_LEARNING_ELIGIBILITY_POLICY_VERSION;
  credit: OwnerLearningPublishedCredit;
  canSelectModelTier: boolean;
  modelTiers: readonly OwnerLearningPublicModelTier[];
  reviewPricing: OwnerLearningReviewPricing;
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

export interface OwnerLearningEligibleInputsCachedState {
  data: OwnerLearningEligibleInputs;
  /** Non-null when metered earned credit is currently waiting on rolling cooldown; flips to balance=1 at/after this ms with 0 DB queries. */
  cooldownExpiresAtMs: number | null;
  /** Non-null when Game Master access comes solely from a time-limited comp pass; revalidates once at/after expiry. */
  compPassExpiresAtMs: number | null;
}

export function projectOwnerLearningEligibleInputsAtTime(
  cached: OwnerLearningEligibleInputsCachedState,
  nowMs = Date.now(),
): { hit: true; data: OwnerLearningEligibleInputs } | { hit: false } {
  if (cached.compPassExpiresAtMs !== null && nowMs >= cached.compPassExpiresAtMs) {
    return { hit: false };
  }
  if (
    cached.cooldownExpiresAtMs === null
    || nowMs < cached.cooldownExpiresAtMs
    || cached.data.credit.mode !== "metered"
    || cached.data.credit.balance !== 0
    || cached.data.credit.nextAvailableAt === null
  ) {
    return { hit: true, data: cached.data };
  }

  const credit: OwnerLearningPublishedCredit = {
    ...cached.data.credit,
    mode: "metered",
    balance: 1,
    nextAvailableAt: null,
  };
  const profiles = cached.data.profiles.map((profile) => {
    const shouldSurfaceBanner =
      profile.prompt.threshold != null && !profile.prompt.suppressedByDismissal;
    const prominent =
      profile.prompt.threshold === 3 && !profile.prompt.suppressedByDismissal;
    return {
      ...profile,
      prompt: {
        ...profile.prompt,
        prominent,
        shouldSurfaceBanner,
      },
    };
  });
  const nudgeableProfile = profiles.find((profile) => profile.prompt.shouldSurfaceBanner) ?? null;
  const topFreshProfile = nudgeableProfile
    ?? profiles.find((profile) => profile.prompt.threshold != null)
    ?? null;
  return {
    hit: true,
    data: {
      ...cached.data,
      credit,
      profiles,
      recommendedAgentProfileId: nudgeableProfile?.agentProfileId ?? profiles[0]?.agentProfileId ?? null,
      prompt: {
        threshold: topFreshProfile?.prompt.threshold ?? cached.data.prompt.threshold,
        prominent: Boolean(nudgeableProfile?.prompt.prominent),
        suppressedByDismissal: topFreshProfile
          ? topFreshProfile.prompt.suppressedByDismissal
          : cached.data.prompt.suppressedByDismissal,
      },
    },
  };
}

export async function loadOwnerLearningEligibleInputsWithMeta(
  db: OwnerLearningEligibilityDB,
  input: { ownerUserId: string; now?: Date },
): Promise<OwnerLearningEligibleInputsCachedState> {
  const now = input.now ?? new Date();
  const [
    profileRows,
    seatRows,
    entitlementRows,
    profileDismissalRows,
    openReviewRows,
    successfulReviewGameRows,
    unlimited,
    privileged,
    gameMasterStatus,
    wallet,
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
    readGameMasterPassStatus(db, input.ownerUserId, undefined, now.toISOString()),
    readHouseCreditWallet(db, input.ownerUserId, { ledgerLimit: 0 }),
  ]);
  const hasGameMasterPass = gameMasterStatus.active;
  const canSelectModelTier = privileged || hasGameMasterPass;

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

  const rollingWindowMs = hasGameMasterPass
    ? OWNER_LEARNING_GAME_MASTER_ROLLING_START_MS
    : OWNER_LEARNING_ROLLING_START_MS;
  const lastStartMs = entitlement?.lastPaidReviewStartedAt
    ? Date.parse(entitlement.lastPaidReviewStartedAt)
    : Number.NaN;
  const nextEligibleMs = Number.isFinite(lastStartMs)
    ? lastStartMs + rollingWindowMs
    : null;
  const nextAvailableAt = nextEligibleMs != null && now.getTime() < nextEligibleMs
    ? new Date(nextEligibleMs).toISOString()
    : null;
  let credit: OwnerLearningPublishedCredit;
  if (unlimited || hasGameMasterPass) {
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
  const eligibleRows = admittedRows.filter((row) => {
    const profile = currentProfileRows.get(row.agentProfileId!);
    return Boolean(profile && belongsToCurrentStrategyFamily(row, currentReviewIdentity(row.gameKind, profile)!));
  });
  const eligibleGameIds = [...new Set(eligibleRows.map((row) => row.gameId))];
  const eligibleInfluenceGameIds = [...new Set(
    eligibleRows.filter((row) => row.gameKind === "influence").map((row) => row.gameId),
  )];

  const [episodeTitleRows, influencePlayerCountRows, influenceOutcomeEventRows] = await Promise.all([
    eligibleGameIds.length > 0
      ? db.select({
          gameId: schema.gameEpisodePresentations.gameId,
          title: schema.gameEpisodePresentations.title,
        })
          .from(schema.gameEpisodePresentations)
          .where(inArray(schema.gameEpisodePresentations.gameId, eligibleGameIds))
      : Promise.resolve([]),
    eligibleInfluenceGameIds.length > 0
      ? db.select({
          gameId: schema.gamePlayers.gameId,
          playerCount: sql<number>`count(*)::int`,
        })
          .from(schema.gamePlayers)
          .where(inArray(schema.gamePlayers.gameId, eligibleInfluenceGameIds))
          .groupBy(schema.gamePlayers.gameId)
      : Promise.resolve([]),
    eligibleInfluenceGameIds.length > 0
      ? db.select({
          gameId: schema.gameEvents.gameId,
          eventType: schema.gameEvents.eventType,
          envelope: schema.gameEvents.envelope,
        })
          .from(schema.gameEvents)
          .where(and(
            inArray(schema.gameEvents.gameId, eligibleInfluenceGameIds),
            inArray(schema.gameEvents.eventType, ["player.eliminated", "jury.winner_determined"]),
          ))
          .orderBy(asc(schema.gameEvents.gameId), asc(schema.gameEvents.sequence))
      : Promise.resolve([]),
  ]);

  const titleByGameId = new Map<string, string>();
  for (const row of episodeTitleRows) {
    const trimmed = row.title?.trim();
    if (trimmed) titleByGameId.set(row.gameId, trimmed);
  }
  const influencePlayerCountByGameId = new Map(
    influencePlayerCountRows.map((row) => [row.gameId, Number(row.playerCount)]),
  );
  const influenceEliminationsByGameId = new Map<string, Array<{ playerId: string; round: number | null }>>();
  const influenceJuryWinnerByGameId = new Map<string, string>();
  for (const row of influenceOutcomeEventRows) {
    const payload = row.envelope.payload && typeof row.envelope.payload === "object"
      ? row.envelope.payload as Record<string, unknown>
      : null;
    if (!payload) continue;
    if (row.eventType === "player.eliminated" && typeof payload.playerId === "string") {
      const list = influenceEliminationsByGameId.get(row.gameId) ?? [];
      if (!list.some((entry) => entry.playerId === payload.playerId)) {
        const eliminatedRound = typeof payload.eliminatedRound === "number"
          ? payload.eliminatedRound
          : typeof row.envelope.round === "number"
            ? row.envelope.round
            : null;
        list.push({ playerId: payload.playerId, round: eliminatedRound });
        influenceEliminationsByGameId.set(row.gameId, list);
      }
    } else if (row.eventType === "jury.winner_determined" && typeof payload.winnerId === "string") {
      influenceJuryWinnerByGameId.set(row.gameId, payload.winnerId);
    }
  }

  const gamesByProfile = new Map<string, OwnerLearningEligibleGame[]>();

  for (const row of eligibleRows) {
    const games = gamesByProfile.get(`${row.agentProfileId}:${row.gameKind}`) ?? [];
    if (games.some((game) => game.gameId === row.gameId)) continue;
    const summary: OwnerLearningEligibleGameSummary | null = row.gameKind === "werewolf"
      ? row.werewolfSummary
      : buildInfluenceEligibleSummary({
          playerId: row.playerId,
          winnerId: row.winnerId ?? influenceJuryWinnerByGameId.get(row.gameId) ?? null,
          roundsPlayed: row.roundsPlayed ?? null,
          playerCount: influencePlayerCountByGameId.get(row.gameId) ?? null,
          eliminations: influenceEliminationsByGameId.get(row.gameId) ?? [],
        });
    games.push({
      gameId: row.gameId,
      slug: row.slug,
      title: titleByGameId.get(row.gameId) ?? humanizeGameSlug(row.slug),
      playerId: row.playerId,
      completionAt: row.completionAt!,
      analyticalRevisionId: row.analyticalRevisionId!,
      transcriptCaptureVersion: row.transcriptCaptureVersion,
      cognitiveArtifactCaptureVersion: row.cognitiveArtifactCaptureVersion,
      previouslyAnalyzed: analyzedGameIds.has(`${row.agentProfileId}:${row.gameId}`),
      summary,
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

  const data: OwnerLearningEligibleInputs = {
    eligibilityPolicyVersion: OWNER_LEARNING_ELIGIBILITY_POLICY_VERSION,
    credit,
    canSelectModelTier,
    modelTiers: OWNER_LEARNING_PUBLIC_MODEL_TIERS,
    reviewPricing: {
      hasGameMasterPass,
      privileged,
      houseCreditBalance: wallet.totalCredits,
      rollingCooldownHours: hasGameMasterPass || privileged
        ? 0
        : OWNER_LEARNING_FREE_ROLLING_HOURS,
      tiers: {
        balanced: {
          includedWithEarned: true,
          extraReviewCredits: privileged || hasGameMasterPass ? 0 : OWNER_LEARNING_EXTRA_BALANCED_CREDITS,
        },
        high_craft: {
          includedWithEarned: privileged || hasGameMasterPass,
          creditCost: privileged || hasGameMasterPass ? 0 : OWNER_LEARNING_HIGH_CRAFT_CREDITS,
        },
        flagship: {
          includedWithEarned: privileged,
          creditCost: privileged ? 0 : OWNER_LEARNING_FLAGSHIP_CREDITS,
        },
      },
    },
    profiles,
    recommendedAgentProfileId: nudgeableProfile?.agentProfileId ?? profiles[0]?.agentProfileId ?? null,
    prompt: {
      threshold: topFreshProfile?.prompt.threshold ?? null,
      prominent: Boolean(nudgeableProfile?.prompt.prominent),
      suppressedByDismissal: globalSuppressedByDismissal,
    },
    openReview: openReviewRows[0] ?? null,
  };

  return {
    data,
    cooldownExpiresAtMs:
      credit.mode === "metered" && credit.balance === 0 && nextAvailableAt !== null
        ? nextEligibleMs
        : null,
    compPassExpiresAtMs: gameMasterStatus.compPassExpiresAtMs,
  };
}

export async function getOwnerLearningEligibleInputs(
  db: OwnerLearningEligibilityDB,
  input: { ownerUserId: string; now?: Date },
): Promise<OwnerLearningEligibleInputs> {
  return (await loadOwnerLearningEligibleInputsWithMeta(db, input)).data;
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
    winnerId: schema.gameResults.winnerId,
    roundsPlayed: schema.gameResults.roundsPlayed,
    werewolfSummary: sql<null>`null`,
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

function buildInfluenceEligibleSummary(input: {
  playerId: string;
  winnerId: string | null;
  roundsPlayed: number | null;
  playerCount: number | null;
  eliminations: ReadonlyArray<{ playerId: string; round: number | null }>;
}): Extract<OwnerLearningEligibleGameSummary, { gameKind: "influence" }> {
  const elimIndex = input.eliminations.findIndex((entry) => entry.playerId === input.playerId);
  const maxElimRound = input.eliminations.reduce((max, entry) => Math.max(max, entry.round ?? 0), 0);
  const roundsPlayed = input.roundsPlayed ?? (maxElimRound > 0 ? maxElimRound : null);
  if (elimIndex >= 0) {
    const placement = input.playerCount != null
      ? Math.max(2, input.playerCount - elimIndex)
      : null;
    return {
      gameKind: "influence",
      outcome: "eliminated",
      placement,
      playerCount: input.playerCount,
      roundsPlayed,
      eliminatedRound: input.eliminations[elimIndex]!.round,
    };
  }
  if (input.winnerId && input.winnerId === input.playerId) {
    return {
      gameKind: "influence",
      outcome: "won",
      placement: 1,
      playerCount: input.playerCount,
      roundsPlayed,
      eliminatedRound: null,
    };
  }
  if (
    input.winnerId
    && input.playerCount != null
    && input.eliminations.length >= Math.max(1, input.playerCount - 2)
  ) {
    return {
      gameKind: "influence",
      outcome: "finalist",
      placement: 2,
      playerCount: input.playerCount,
      roundsPlayed,
      eliminatedRound: null,
    };
  }
  return {
    gameKind: "influence",
    outcome: "completed",
    placement: null,
    playerCount: input.playerCount,
    roundsPlayed,
    eliminatedRound: null,
  };
}

function humanizeGameSlug(slug: string): string {
  const formatted = slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
  return formatted || slug;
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

  const candidateRows = rows.filter(({ game, event }) =>
    isViewerGame(game)
    && Boolean(game.endedAt)
    && event.type === "werewolf.started"
    && SUPPORTED_WEREWOLF_RULES_VERSIONS.has(event.payload.config.rulesVersion)
    && event.payload.players.some((player) => Boolean(player.agentProfileId && owned.has(player.agentProfileId))),
  );
  if (candidateRows.length === 0) return [];

  const candidateGameIds = candidateRows.map(({ game }) => game.id);
  const summaryEventRows = await db.select({
    gameId: schema.werewolfEvents.gameId,
    sequence: schema.werewolfEvents.sequence,
    event: schema.werewolfEvents.event,
  })
    .from(schema.werewolfEvents)
    .where(and(
      inArray(schema.werewolfEvents.gameId, candidateGameIds),
      sql`${schema.werewolfEvents.event}->>'type' IN ('werewolf.phase_started', 'werewolf.night_resolved', 'werewolf.day_vote_resolved', 'werewolf.completed', 'werewolf.retrospective_completed')`,
    ))
    .orderBy(asc(schema.werewolfEvents.gameId), asc(schema.werewolfEvents.sequence));

  const stateByGameId = new Map<string, {
    currentDay: number;
    daysPlayed: number;
    eliminations: Map<string, number>;
    completedFaction: "wolves" | "village" | null | undefined;
    hasRetrospectiveCompleted: boolean;
  }>();
  for (const row of summaryEventRows) {
    let entry = stateByGameId.get(row.gameId);
    if (!entry) {
      entry = {
        currentDay: 1,
        daysPlayed: 1,
        eliminations: new Map(),
        completedFaction: undefined,
        hasRetrospectiveCompleted: false,
      };
      stateByGameId.set(row.gameId, entry);
    }
    const ev = row.event;
    if (ev.type === "werewolf.phase_started") {
      entry.currentDay = ev.payload.day;
      entry.daysPlayed = Math.max(entry.daysPlayed, ev.payload.day);
    } else if (ev.type === "werewolf.night_resolved") {
      if (ev.payload.killedId && !entry.eliminations.has(ev.payload.killedId)) {
        entry.eliminations.set(ev.payload.killedId, entry.currentDay);
      }
      const snipeKilledId = ev.payload.snipe?.killedId ?? null;
      if (snipeKilledId && !entry.eliminations.has(snipeKilledId)) {
        entry.eliminations.set(snipeKilledId, entry.currentDay);
      }
    } else if (ev.type === "werewolf.day_vote_resolved") {
      if (ev.payload.eliminatedId && !entry.eliminations.has(ev.payload.eliminatedId)) {
        entry.eliminations.set(ev.payload.eliminatedId, entry.currentDay);
      }
    } else if (ev.type === "werewolf.completed") {
      entry.completedFaction = ev.payload.faction;
    } else if (ev.type === "werewolf.retrospective_completed") {
      entry.hasRetrospectiveCompleted = true;
    }
  }

  return candidateRows.flatMap(({ game, event }) => {
    if (event.type !== "werewolf.started") return [];
    const summaryState = stateByGameId.get(game.id);
    if (!summaryState || summaryState.completedFaction === undefined) return [];
    if (event.payload.config.rulesVersion >= 8 && !summaryState.hasRetrospectiveCompleted) return [];
    return event.payload.players.flatMap((player) => {
      if (!player.agentProfileId || !owned.has(player.agentProfileId)) return [];
      const role = event.payload.roles[player.id] ?? null;
      const faction = role === "werewolf" ? "wolves" as const : role ? "village" as const : null;
      const outcome = summaryState.completedFaction === null
        ? "draw" as const
        : faction && summaryState.completedFaction === faction
          ? "won" as const
          : "lost" as const;
      const eliminationDay = summaryState.eliminations.get(player.id) ?? null;
      const werewolfSummary: Extract<OwnerLearningEligibleGameSummary, { gameKind: "werewolf" }> = {
        gameKind: "werewolf",
        outcome,
        role,
        faction,
        survived: eliminationDay === null,
        playerCount: event.payload.players.length,
        daysPlayed: summaryState.daysPlayed,
        eliminationDay,
      };
      return [{
        gameKind: "werewolf" as const,
        gameId: game.id,
        slug: game.slug,
        status: game.status,
        trackType: game.trackType,
        completionAt: game.endedAt!,
        transcriptCaptureVersion: game.transcriptCaptureVersion,
        cognitiveArtifactCaptureVersion: game.cognitiveArtifactCaptureVersion,
        playerId: player.id,
        agentProfileId: player.agentProfileId,
        analyticalRevisionId: werewolfReviewIdentity(player),
        analyticalRevisionTrigger: "werewolf",
        analyticalRevisionPriorRevisionId: null,
        winnerId: null as string | null,
        roundsPlayed: null as number | null,
        werewolfSummary,
      }];
    });
  });
}
