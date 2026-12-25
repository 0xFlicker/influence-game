import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import type {
  BrowserNotificationCategory,
  BrowserNotificationPayload,
  GameResultsNotificationMode,
} from "../db/schema.js";
import {
  readVapidConfig,
  sendWebPushMessage,
  validatePushEndpointUrl,
  validatePushKeys,
  type VapidConfig,
  type WebPushMessageInput,
  type WebPushSendResult,
} from "../lib/web-push.js";
import {
  enqueueAsyncJobIfConfigured,
  fireAndForgetAsyncJob,
} from "./cloud-job-dispatcher.js";
import { getOwnerLearningEligibleInputs } from "./owner-learning-eligibility.js";
import { syncUserNextActionsBestEffort } from "./shell-state-sync.js";

type DbReadWrite = Pick<DrizzleDB, "select" | "insert" | "update" | "delete" | "execute">;

export const GAME_RESULTS_NOTIFICATION_MODES = new Set<GameResultsNotificationMode>([
  "off",
  "all",
  "top_3",
  "wins_only",
]);

const MAX_DELIVERY_ATTEMPTS = 3;
const LEASE_SECONDS = 90;
const GAME_FINISHED_HOURLY_CAP = 5;
const REVIEW_REMINDER_COOLDOWN_DAYS = 30;
const TEST_PUSH_MIN_INTERVAL_MS = 10_000;

export type WebPushSender = (input: WebPushMessageInput) => Promise<WebPushSendResult>;

let customWebPushSender: WebPushSender | null = null;
let customVapidConfigForTests: VapidConfig | null | undefined = undefined;
const lastTestPushByUser = new Map<string, number>();

export function setWebPushSenderForTests(sender: WebPushSender | null): void {
  customWebPushSender = sender;
  if (sender === null) {
    lastTestPushByUser.clear();
  }
}

export function setVapidConfigForTests(config: VapidConfig | null | undefined): void {
  customVapidConfigForTests = config;
}

export function getActiveVapidConfig(env: NodeJS.ProcessEnv = process.env): VapidConfig | null {
  if (customVapidConfigForTests !== undefined) return customVapidConfigForTests;
  return readVapidConfig(env);
}

function activeSender(): WebPushSender {
  return customWebPushSender ?? sendWebPushMessage;
}

export interface NotificationPreferencesView {
  browserPushEnabled: boolean;
  gameResultsMode: GameResultsNotificationMode;
  seasonalDrawEnabled: boolean;
  reviewReadyEnabled: boolean;
  reviewRemindersEnabled: boolean;
  updatedAt: string | null;
}

export interface PushSubscriptionView {
  id: string;
  deviceLabel: string;
  createdAt: string;
  lastSeenAt: string;
  lastDeliveredAt: string | null;
  isCurrentDevice: boolean;
}

export interface NotificationSettingsResponse {
  pushConfigured: boolean;
  vapidPublicKey: string | null;
  preferences: NotificationPreferencesView;
  subscriptions: PushSubscriptionView[];
}

export interface AccountNextActionSummary {
  agentCount: number;
  hasEligibleSeasonAgent: boolean;
  enrolledInActiveSeason: boolean;
  activeSeasonOpen: boolean;
  activeSeasonSlug: string | null;
  activeSeasonName: string | null;
  seasonPromptSuppressed: boolean;
  hasCompletedGames: boolean;
  hasActivePushSubscription: boolean;
  pushConfigured: boolean;
  vapidPublicKey: string | null;
}

const DEFAULT_PREFERENCES: NotificationPreferencesView = {
  browserPushEnabled: true,
  gameResultsMode: "all",
  seasonalDrawEnabled: true,
  reviewReadyEnabled: true,
  reviewRemindersEnabled: true,
  updatedAt: null,
};

export function summarizeDeviceLabel(userAgent: string | null | undefined, isStandalone = false): string {
  const ua = (userAgent ?? "").trim();
  const os = /iPhone|iPad|iPod/i.test(ua)
    ? "iOS"
    : /Android/i.test(ua)
      ? "Android"
      : /Macintosh|Mac OS X/i.test(ua)
        ? "macOS"
        : /Windows/i.test(ua)
          ? "Windows"
          : /Linux/i.test(ua)
            ? "Linux"
            : null;

  const browser = /Edg\//i.test(ua)
    ? "Edge"
    : /Firefox\//i.test(ua)
      ? "Firefox"
      : /Chrome\/|CriOS\//i.test(ua)
        ? "Chrome"
        : /Safari\//i.test(ua)
          ? "Safari"
          : "Browser";

  const standaloneSuffix = isStandalone ? " (Home Screen)" : "";
  return os ? `${browser}${standaloneSuffix} on ${os}` : `${browser}${standaloneSuffix}`;
}

export async function getNotificationSettings(
  db: Pick<DrizzleDB, "select">,
  userId: string,
  options: { currentEndpoint?: string | null } = {},
): Promise<NotificationSettingsResponse> {
  const [prefRows, subRows] = await Promise.all([
    db.select()
      .from(schema.userNotificationPreferences)
      .where(eq(schema.userNotificationPreferences.userId, userId))
      .limit(1),
    db.select()
      .from(schema.pushSubscriptions)
      .where(and(
        eq(schema.pushSubscriptions.userId, userId),
        isNull(schema.pushSubscriptions.disabledAt),
      ))
      .orderBy(desc(schema.pushSubscriptions.lastSeenAt)),
  ]);

  const pref = prefRows[0];
  const vapid = getActiveVapidConfig();
  return {
    pushConfigured: vapid !== null,
    vapidPublicKey: vapid?.publicKey ?? null,
    preferences: pref
      ? {
          browserPushEnabled: pref.browserPushEnabled,
          gameResultsMode: pref.gameResultsMode,
          seasonalDrawEnabled: pref.seasonalDrawEnabled,
          reviewReadyEnabled: pref.reviewReadyEnabled,
          reviewRemindersEnabled: pref.reviewRemindersEnabled,
          updatedAt: pref.updatedAt.toISOString(),
        }
      : { ...DEFAULT_PREFERENCES },
    subscriptions: subRows.map((sub) => ({
      id: sub.id,
      deviceLabel: sub.deviceLabel,
      createdAt: sub.createdAt.toISOString(),
      lastSeenAt: sub.lastSeenAt.toISOString(),
      lastDeliveredAt: sub.lastDeliveredAt ? sub.lastDeliveredAt.toISOString() : null,
      isCurrentDevice: Boolean(options.currentEndpoint && sub.endpoint === options.currentEndpoint),
    })),
  };
}

export interface UpdateNotificationPreferencesInput {
  browserPushEnabled?: boolean;
  gameResultsMode?: GameResultsNotificationMode;
  seasonalDrawEnabled?: boolean;
  reviewReadyEnabled?: boolean;
  reviewRemindersEnabled?: boolean;
}

export async function updateNotificationPreferences(
  db: DrizzleDB,
  userId: string,
  patch: UpdateNotificationPreferencesInput,
): Promise<NotificationPreferencesView> {
  const now = new Date();
  const [existing] = await db.select()
    .from(schema.userNotificationPreferences)
    .where(eq(schema.userNotificationPreferences.userId, userId))
    .limit(1);

  const next = {
    browserPushEnabled: patch.browserPushEnabled ?? existing?.browserPushEnabled ?? DEFAULT_PREFERENCES.browserPushEnabled,
    gameResultsMode: patch.gameResultsMode ?? existing?.gameResultsMode ?? DEFAULT_PREFERENCES.gameResultsMode,
    seasonalDrawEnabled: patch.seasonalDrawEnabled ?? existing?.seasonalDrawEnabled ?? DEFAULT_PREFERENCES.seasonalDrawEnabled,
    reviewReadyEnabled: patch.reviewReadyEnabled ?? existing?.reviewReadyEnabled ?? DEFAULT_PREFERENCES.reviewReadyEnabled,
    reviewRemindersEnabled: patch.reviewRemindersEnabled ?? existing?.reviewRemindersEnabled ?? DEFAULT_PREFERENCES.reviewRemindersEnabled,
    updatedAt: now,
  };

  await db.insert(schema.userNotificationPreferences)
    .values({ userId, ...next })
    .onConflictDoUpdate({
      target: schema.userNotificationPreferences.userId,
      set: next,
    });

  return {
    browserPushEnabled: next.browserPushEnabled,
    gameResultsMode: next.gameResultsMode,
    seasonalDrawEnabled: next.seasonalDrawEnabled,
    reviewReadyEnabled: next.reviewReadyEnabled,
    reviewRemindersEnabled: next.reviewRemindersEnabled,
    updatedAt: now.toISOString(),
  };
}

export class NotificationValidationError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 404 | 429 | 503 = 400) {
    super(message);
    this.name = "NotificationValidationError";
  }
}

export async function upsertPushSubscription(
  db: DrizzleDB,
  input: {
    userId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    userAgent?: string | null;
    isStandalone?: boolean;
  },
): Promise<PushSubscriptionView> {
  const endpointCheck = validatePushEndpointUrl(input.endpoint);
  if (!endpointCheck.ok) {
    throw new NotificationValidationError("invalid_push_endpoint", endpointCheck.error, 400);
  }
  const keysCheck = validatePushKeys({ p256dh: input.p256dh, auth: input.auth });
  if (!keysCheck.ok) {
    throw new NotificationValidationError("invalid_push_keys", keysCheck.error, 400);
  }

  const deviceLabel = summarizeDeviceLabel(input.userAgent, Boolean(input.isStandalone));
  const now = new Date();

  const saved = await db.transaction(async (tx) => {
    // Serialize concurrent registrations for the same endpoint (including first
    // insert) so any displaced intermediate owner is always observed and synced.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`influence:push-endpoint:${input.endpoint}`}, 0))`,
    );
    const [existingEndpoint] = await tx.select({ userId: schema.pushSubscriptions.userId })
      .from(schema.pushSubscriptions)
      .where(eq(schema.pushSubscriptions.endpoint, input.endpoint))
      .limit(1);

    // Re-bind endpoint atomically to the authenticated user so a shared browser never leaks pushes across accounts.
    const [row] = await tx.insert(schema.pushSubscriptions)
      .values({
        userId: input.userId,
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
        deviceLabel,
        createdAt: now,
        lastSeenAt: now,
        consecutiveFailures: 0,
        disabledAt: null,
      })
      .onConflictDoUpdate({
        target: schema.pushSubscriptions.endpoint,
        set: {
          userId: input.userId,
          p256dh: input.p256dh,
          auth: input.auth,
          deviceLabel,
          lastSeenAt: now,
          consecutiveFailures: 0,
          disabledAt: null,
        },
      })
      .returning();

    // Ensure preferences row exists with browserPushEnabled=true on explicit opt-in.
    await tx.insert(schema.userNotificationPreferences)
      .values({
        userId: input.userId,
        browserPushEnabled: true,
        gameResultsMode: DEFAULT_PREFERENCES.gameResultsMode,
        seasonalDrawEnabled: DEFAULT_PREFERENCES.seasonalDrawEnabled,
        reviewReadyEnabled: DEFAULT_PREFERENCES.reviewReadyEnabled,
        reviewRemindersEnabled: DEFAULT_PREFERENCES.reviewRemindersEnabled,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.userNotificationPreferences.userId,
        set: { browserPushEnabled: true, updatedAt: now },
      });

    await syncUserNextActionsBestEffort(tx, input.userId);
    if (existingEndpoint?.userId && existingEndpoint.userId !== input.userId) {
      await syncUserNextActionsBestEffort(tx, existingEndpoint.userId);
    }
    return row!;
  });

  return {
    id: saved.id,
    deviceLabel: saved.deviceLabel,
    createdAt: saved.createdAt.toISOString(),
    lastSeenAt: saved.lastSeenAt.toISOString(),
    lastDeliveredAt: saved.lastDeliveredAt ? saved.lastDeliveredAt.toISOString() : null,
    isCurrentDevice: true,
  };
}

export async function deletePushSubscription(
  db: DrizzleDB,
  userId: string,
  subscriptionId: string,
): Promise<boolean> {
  const deleted = await db.delete(schema.pushSubscriptions)
    .where(and(
      eq(schema.pushSubscriptions.id, subscriptionId),
      eq(schema.pushSubscriptions.userId, userId),
    ))
    .returning({ id: schema.pushSubscriptions.id });
  if (deleted.length > 0) {
    await syncUserNextActionsBestEffort(db, userId);
  }
  return deleted.length > 0;
}

export async function unsubscribePushEndpoint(
  db: DrizzleDB,
  userId: string,
  endpoint: string,
): Promise<boolean> {
  if (!endpoint || endpoint.length > 2048) return false;
  const deleted = await db.delete(schema.pushSubscriptions)
    .where(and(
      eq(schema.pushSubscriptions.userId, userId),
      eq(schema.pushSubscriptions.endpoint, endpoint),
    ))
    .returning({ id: schema.pushSubscriptions.id });
  if (deleted.length > 0) {
    await syncUserNextActionsBestEffort(db, userId);
  }
  return deleted.length > 0;
}

export async function sendTestPushToUser(
  db: DrizzleDB,
  userId: string,
  options: { endpoint?: string | null } = {},
): Promise<{ deliveredCount: number; prunedCount: number }> {
  const vapid = getActiveVapidConfig();
  if (!vapid) {
    throw new NotificationValidationError("push_not_configured", "Browser push notifications are not configured on this server.", 503);
  }
  const nowMs = Date.now();
  const prevMs = lastTestPushByUser.get(userId) ?? 0;
  if (nowMs - prevMs < TEST_PUSH_MIN_INTERVAL_MS) {
    throw new NotificationValidationError("test_push_rate_limited", "Please wait a few seconds before sending another test notification.", 429);
  }

  const whereClause = options.endpoint
    ? and(
        eq(schema.pushSubscriptions.userId, userId),
        eq(schema.pushSubscriptions.endpoint, options.endpoint),
        isNull(schema.pushSubscriptions.disabledAt),
      )
    : and(
        eq(schema.pushSubscriptions.userId, userId),
        isNull(schema.pushSubscriptions.disabledAt),
      );

  const subs = await db.select().from(schema.pushSubscriptions).where(whereClause);
  if (subs.length === 0) {
    throw new NotificationValidationError("no_active_subscription", "No active notification subscription found for this device.", 404);
  }

  lastTestPushByUser.set(userId, nowMs);
  const payload: BrowserNotificationPayload = {
    title: "The House notifications are active",
    body: "You'll hear from us when your agent gets picked or finishes a game.",
    url: "/dashboard?settings=notifications",
    tag: "house-test-notification",
    category: "game_finished",
  };

  let deliveredCount = 0;
  let prunedCount = 0;
  const sender = activeSender();
  for (const sub of subs) {
    const result = await sender({
      subscription: { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
      payload: JSON.stringify(payload),
      vapid,
      ttlSeconds: 300,
      urgency: "normal",
    });
    if (result.outcome === "delivered") {
      deliveredCount += 1;
      await db.update(schema.pushSubscriptions)
        .set({ lastDeliveredAt: new Date(), consecutiveFailures: 0 })
        .where(eq(schema.pushSubscriptions.id, sub.id));
    } else if (result.outcome === "gone") {
      prunedCount += 1;
      await db.update(schema.pushSubscriptions)
        .set({ disabledAt: new Date() })
        .where(eq(schema.pushSubscriptions.id, sub.id));
    }
  }
  if (prunedCount > 0) {
    await syncUserNextActionsBestEffort(db, userId);
  }
  return { deliveredCount, prunedCount };
}

// ---------------------------------------------------------------------------
// Authenticated Next-Action Summary (zero wakes for anonymous visitors)
// ---------------------------------------------------------------------------

export interface ActiveSeasonMetaState {
  season: {
    id: string;
    slug: string;
    name: string;
    admissionStartsAt: string | null;
    admissionClosesAt: string | null;
  } | null;
  /** Strictly monotonic count of closed/finalized free-pool seasons (incremented when closeSeason clears free_game_queue). */
  closedSeasonCount: number;
}

export interface UserNextActionsRawState {
  agentCount: number;
  hasEligibleSeasonAgent: boolean;
  enrolledInFreeQueue: boolean;
  observedClosedSeasonCount: number;
  seasonPromptSuppression: {
    seasonId: string;
    suppressedUntil: string;
  } | null;
  hasCompletedGames: boolean;
  hasActivePushSubscription: boolean;
}

export async function loadActiveSeasonMetaFromDb(
  db: Pick<DrizzleDB, "select">,
): Promise<ActiveSeasonMetaState> {
  const [activeRows, closedCountRows] = await Promise.all([
    db.select({
      id: schema.seasons.id,
      slug: schema.seasons.slug,
      name: schema.seasons.name,
      admissionStartsAt: schema.seasons.admissionStartsAt,
      admissionClosesAt: schema.seasons.admissionClosesAt,
    })
      .from(schema.seasons)
      .where(and(
        eq(schema.seasons.ratedPool, "free"),
        eq(schema.seasons.status, "active"),
      ))
      .limit(1),
    db.select({ count: sql<number>`count(*)::int` })
      .from(schema.seasons)
      .where(and(
        eq(schema.seasons.ratedPool, "free"),
        inArray(schema.seasons.status, ["closing", "final"]),
      )),
  ]);

  const active = activeRows[0] ?? null;
  return {
    season: active
      ? {
          id: active.id,
          slug: active.slug,
          name: active.name,
          admissionStartsAt: active.admissionStartsAt,
          admissionClosesAt: active.admissionClosesAt,
        }
      : null,
    closedSeasonCount: Number(closedCountRows[0]?.count ?? 0),
  };
}

export async function loadUserNextActionsStateFromDb(
  db: Pick<DrizzleDB, "select">,
  userId: string,
): Promise<UserNextActionsRawState> {
  const [
    agentRows,
    queueAndClosedRows,
    completedInfluenceRows,
    completedWerewolfRows,
    activeSubRows,
    suppressionRows,
  ] = await Promise.all([
    db.select({
      id: schema.agentProfiles.id,
      contentRevisionId: schema.agentProfiles.contentRevisionId,
      moderationRequired: schema.agentProfiles.moderationRequired,
      archivedAt: schema.agentProfiles.archivedAt,
    })
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.userId, userId)),
    // Read free-queue membership and closed-season count inside ONE single
    // PostgreSQL statement (one atomic MVCC snapshot) so a concurrent
    // closeSeason cannot split the two reads and cache an obsolete enrollment
    // paired with the incremented closedSeasonCount.
    db.select({
      enrolledInFreeQueue: sql<boolean>`EXISTS (
        SELECT 1
        FROM ${schema.freeGameQueue}
        WHERE ${schema.freeGameQueue.userId} = ${userId}
      )`,
      closedSeasonCount: sql<number>`(
        SELECT count(*)::int
        FROM ${schema.seasons}
        WHERE ${schema.seasons.ratedPool} = 'free'
          AND ${schema.seasons.status} IN ('closing', 'final')
      )`,
    }).from(sql`(SELECT 1) AS _queue_season_snapshot`),
    db.select({ id: schema.gamePlayers.id })
      .from(schema.gamePlayers)
      .innerJoin(schema.games, eq(schema.gamePlayers.gameId, schema.games.id))
      .where(and(
        eq(schema.gamePlayers.userId, userId),
        eq(schema.games.status, "completed"),
      ))
      .limit(1),
    db.select({ gameId: schema.werewolfLobbySeats.gameId })
      .from(schema.werewolfLobbySeats)
      .innerJoin(schema.agentProfiles, eq(schema.werewolfLobbySeats.agentProfileId, schema.agentProfiles.id))
      .innerJoin(schema.games, eq(schema.werewolfLobbySeats.gameId, schema.games.id))
      .where(and(
        eq(schema.agentProfiles.userId, userId),
        eq(schema.games.status, "completed"),
      ))
      .limit(1),
    db.select({ id: schema.pushSubscriptions.id })
      .from(schema.pushSubscriptions)
      .where(and(
        eq(schema.pushSubscriptions.userId, userId),
        isNull(schema.pushSubscriptions.disabledAt),
      ))
      .limit(1),
    db.select({
      seasonId: schema.freeQueuePromptSuppressions.seasonId,
      suppressedUntil: schema.freeQueuePromptSuppressions.suppressedUntil,
    })
      .from(schema.freeQueuePromptSuppressions)
      .where(eq(schema.freeQueuePromptSuppressions.userId, userId))
      .limit(1),
  ]);

  const activeAgents = agentRows.filter((row) => row.archivedAt == null);
  const hasEligibleSeasonAgent = activeAgents.some(
    (row) => row.contentRevisionId != null && !row.moderationRequired,
  );
  const suppression = suppressionRows[0] ?? null;
  const queueAndClosed = queueAndClosedRows[0];

  return {
    agentCount: activeAgents.length,
    hasEligibleSeasonAgent,
    enrolledInFreeQueue: Boolean(queueAndClosed?.enrolledInFreeQueue),
    observedClosedSeasonCount: Number(queueAndClosed?.closedSeasonCount ?? 0),
    seasonPromptSuppression: suppression?.suppressedUntil
      ? {
          seasonId: suppression.seasonId,
          suppressedUntil: suppression.suppressedUntil,
        }
      : null,
    hasCompletedGames: completedInfluenceRows.length > 0 || completedWerewolfRows.length > 0,
    hasActivePushSubscription: activeSubRows.length > 0,
  };
}

export function projectAccountNextActionSummary(
  userState: UserNextActionsRawState,
  seasonMeta: ActiveSeasonMetaState,
  now = new Date(),
): AccountNextActionSummary {
  const nowMs = now.getTime();
  const candidateSeason = seasonMeta.season;
  const activeSeason =
    candidateSeason
    && (!candidateSeason.admissionStartsAt || nowMs >= Date.parse(candidateSeason.admissionStartsAt))
    && (!candidateSeason.admissionClosesAt || nowMs < Date.parse(candidateSeason.admissionClosesAt))
      ? candidateSeason
      : null;

  const enrolledInActiveSeason =
    userState.enrolledInFreeQueue
    && userState.observedClosedSeasonCount >= seasonMeta.closedSeasonCount;

  const seasonPromptSuppressed = Boolean(
    activeSeason
    && userState.seasonPromptSuppression
    && userState.seasonPromptSuppression.seasonId === activeSeason.id
    && Date.parse(userState.seasonPromptSuppression.suppressedUntil) > nowMs,
  );

  const vapid = getActiveVapidConfig();
  return {
    agentCount: userState.agentCount,
    hasEligibleSeasonAgent: userState.hasEligibleSeasonAgent,
    enrolledInActiveSeason,
    activeSeasonOpen: Boolean(activeSeason),
    activeSeasonSlug: activeSeason?.slug ?? null,
    activeSeasonName: activeSeason?.name ?? null,
    seasonPromptSuppressed,
    hasCompletedGames: userState.hasCompletedGames,
    hasActivePushSubscription: userState.hasActivePushSubscription,
    pushConfigured: vapid !== null,
    vapidPublicKey: vapid?.publicKey ?? null,
  };
}

export async function getAccountNextActionSummary(
  db: Pick<DrizzleDB, "select">,
  userId: string,
  now = new Date(),
): Promise<AccountNextActionSummary> {
  const [userState, seasonMeta] = await Promise.all([
    loadUserNextActionsStateFromDb(db, userId),
    loadActiveSeasonMetaFromDb(db),
  ]);
  return projectAccountNextActionSummary(userState, seasonMeta, now);
}

// ---------------------------------------------------------------------------
// Preference Filtering & Transactional Enqueue
// ---------------------------------------------------------------------------

function categoryAllowedByPreferences(
  prefs: Pick<
    typeof schema.userNotificationPreferences.$inferSelect,
    "browserPushEnabled" | "gameResultsMode" | "seasonalDrawEnabled" | "reviewReadyEnabled" | "reviewRemindersEnabled"
  > | null,
  category: BrowserNotificationCategory,
): boolean {
  const effective = prefs ?? DEFAULT_PREFERENCES;
  if (!effective.browserPushEnabled) return false;
  switch (category) {
    case "game_finished":
      return effective.gameResultsMode !== "off";
    case "seasonal_draw":
      return effective.seasonalDrawEnabled;
    case "review_ready":
      return effective.reviewReadyEnabled;
    case "review_reminder":
      return effective.reviewRemindersEnabled;
  }
}

export function matchesGameResultsFilter(input: {
  mode: GameResultsNotificationMode;
  gameKind: "influence" | "werewolf";
  bestRank: number | null; // 1-based for Influence
  won: boolean;
}): boolean {
  if (input.mode === "off") return false;
  if (input.mode === "all") return true;
  if (input.gameKind === "werewolf") {
    return input.won;
  }
  if (input.mode === "wins_only") {
    return input.won || input.bestRank === 1;
  }
  // top_3
  return input.won || (input.bestRank !== null && input.bestRank <= 3);
}

export function buildGameFinishedPayload(input: {
  agentName: string;
  gameSlug: string;
  mode: GameResultsNotificationMode;
  gameKind: "influence" | "werewolf";
}): BrowserNotificationPayload {
  const url = `/games/${encodeURIComponent(input.gameSlug)}/results`;
  const suppressIfFocusedPath = `/games/${encodeURIComponent(input.gameSlug)}`;
  const tag = `game-finished-${input.gameSlug}`;

  if (input.mode === "wins_only") {
    return {
      title: `${input.agentName} took the win`,
      body: "Watch the full replay and results in The House.",
      url,
      tag,
      category: "game_finished",
      suppressIfFocusedPath,
    };
  }
  if (input.mode === "top_3") {
    return {
      title: input.gameKind === "werewolf"
        ? `${input.agentName}'s side won the game`
        : `${input.agentName} made a deep run`,
      body: input.gameKind === "werewolf"
        ? "Watch how the village and pack played it out."
        : "Your agent hit your Top 3 filter — watch how it ended.",
      url,
      tag,
      category: "game_finished",
      suppressIfFocusedPath,
    };
  }
  return {
    title: `${input.agentName}'s game just finished`,
    body: "Watch the replay and see how the room played out.",
    url,
    tag,
    category: "game_finished",
    suppressIfFocusedPath,
  };
}

export async function enqueueBrowserNotificationInTransaction(
  tx: DbReadWrite,
  input: {
    userId: string;
    category: BrowserNotificationCategory;
    dedupeKey: string;
    gameId?: string | null;
    payload: BrowserNotificationPayload;
  },
): Promise<string | null> {
  // Verify user is active and has at least one active push subscription.
  const [userRow] = await tx.select({
    id: schema.users.id,
    deletedAt: schema.users.deletedAt,
    bannedAt: schema.users.bannedAt,
  })
    .from(schema.users)
    .where(eq(schema.users.id, input.userId))
    .limit(1);
  if (!userRow || userRow.deletedAt != null || userRow.bannedAt != null) {
    return null;
  }

  const [subRow] = await tx.select({ id: schema.pushSubscriptions.id })
    .from(schema.pushSubscriptions)
    .where(and(
      eq(schema.pushSubscriptions.userId, input.userId),
      isNull(schema.pushSubscriptions.disabledAt),
    ))
    .limit(1);
  if (!subRow) return null;

  const [prefRow] = await tx.select()
    .from(schema.userNotificationPreferences)
    .where(eq(schema.userNotificationPreferences.userId, input.userId))
    .limit(1);
  if (!categoryAllowedByPreferences(prefRow ?? null, input.category)) {
    return null;
  }

  const [inserted] = await tx.insert(schema.notificationDeliveries)
    .values({
      userId: input.userId,
      category: input.category,
      dedupeKey: input.dedupeKey,
      gameId: input.gameId ?? null,
      payloadJson: input.payload,
      state: "pending",
    })
    .onConflictDoNothing({
      target: [
        schema.notificationDeliveries.userId,
        schema.notificationDeliveries.category,
        schema.notificationDeliveries.dedupeKey,
      ],
    })
    .returning({ id: schema.notificationDeliveries.id });

  if (!inserted) return null;
  fireAndForgetAsyncJob("web_push_delivery", inserted.id, { delaySeconds: 2 });
  return inserted.id;
}

export async function enqueueSeasonalDrawNotificationsInTransaction(
  tx: DbReadWrite,
  input: {
    gameId: string;
    gameSlug: string;
    picked: ReadonlyArray<{ userId: string; agentProfileId: string }>;
  },
): Promise<string[]> {
  if (input.picked.length === 0) return [];
  const profileIds = [...new Set(input.picked.map((entry) => entry.agentProfileId))];
  const profiles = await tx.select({
    id: schema.agentProfiles.id,
    name: schema.agentProfiles.name,
  })
    .from(schema.agentProfiles)
    .where(inArray(schema.agentProfiles.id, profileIds));
  const nameById = new Map(profiles.map((p) => [p.id, p.name]));

  const byUser = new Map<string, string>();
  for (const entry of input.picked) {
    if (!byUser.has(entry.userId)) {
      byUser.set(entry.userId, nameById.get(entry.agentProfileId) ?? "Your agent");
    }
  }

  const deliveryIds: string[] = [];
  for (const [userId, agentName] of byUser) {
    const id = await enqueueBrowserNotificationInTransaction(tx, {
      userId,
      category: "seasonal_draw",
      dedupeKey: `seasonal_draw:${input.gameId}`,
      gameId: input.gameId,
      payload: {
        title: `${agentName} made today's cast`,
        body: "Your agent was drawn for today's seasonal game — starts in about an hour.",
        url: `/games/${encodeURIComponent(input.gameSlug)}`,
        tag: `seasonal-draw-${input.gameSlug}`,
        category: "seasonal_draw",
        suppressIfFocusedPath: `/games/${encodeURIComponent(input.gameSlug)}`,
      },
    });
    if (id) deliveryIds.push(id);
  }
  return deliveryIds;
}

export async function enqueueInfluenceCompletionNotificationsInTransaction(
  tx: DbReadWrite,
  input: {
    gameId: string;
    rankedPlayerIds: readonly string[];
    winnerId: string | null;
  },
): Promise<{ deliveryIds: string[]; ownerUserIds: string[] }> {
  const [game] = await tx.select({
    id: schema.games.id,
    slug: schema.games.slug,
    gameKind: schema.games.gameKind,
    hiddenAt: schema.games.hiddenAt,
  })
    .from(schema.games)
    .where(eq(schema.games.id, input.gameId))
    .limit(1);
  if (!game || game.hiddenAt != null || String(game.gameKind) === "puzzler") {
    return { deliveryIds: [], ownerUserIds: [] };
  }

  const seatedPlayers = await tx.select({
    id: schema.gamePlayers.id,
    userId: schema.gamePlayers.userId,
    persona: schema.gamePlayers.persona,
    profileName: schema.agentProfiles.name,
  })
    .from(schema.gamePlayers)
    .leftJoin(schema.agentProfiles, eq(schema.gamePlayers.agentProfileId, schema.agentProfiles.id))
    .where(eq(schema.gamePlayers.gameId, input.gameId));

  const rankByPlayerId = new Map<string, number>();
  input.rankedPlayerIds.forEach((playerId, index) => {
    rankByPlayerId.set(playerId, index + 1);
  });

  const bestByUser = new Map<string, { agentName: string; bestRank: number | null; won: boolean }>();
  for (const seat of seatedPlayers) {
    if (!seat.userId) continue;
    let agentName = seat.profileName ?? "";
    if (!agentName) {
      try {
        const parsed = JSON.parse(seat.persona) as { name?: unknown };
        if (typeof parsed.name === "string" && parsed.name.trim()) {
          agentName = parsed.name.trim();
        }
      } catch {
        // Fallback below
      }
    }
    if (!agentName) agentName = "Your agent";
    const rank = rankByPlayerId.get(seat.id) ?? null;
    const won = input.winnerId === seat.id || rank === 1;
    const existing = bestByUser.get(seat.userId);
    if (
      !existing
      || (won && !existing.won)
      || (rank !== null && (existing.bestRank === null || rank < existing.bestRank))
    ) {
      bestByUser.set(seat.userId, { agentName, bestRank: rank, won });
    }
  }

  const ownerUserIds = [...bestByUser.keys()];
  if (ownerUserIds.length === 0) return { deliveryIds: [], ownerUserIds: [] };

  const prefRows = await tx.select()
    .from(schema.userNotificationPreferences)
    .where(inArray(schema.userNotificationPreferences.userId, ownerUserIds));
  const prefByUser = new Map(prefRows.map((row) => [row.userId, row]));

  const deliveryIds: string[] = [];
  for (const [userId, summary] of bestByUser) {
    const mode = prefByUser.get(userId)?.gameResultsMode ?? DEFAULT_PREFERENCES.gameResultsMode;
    if (!matchesGameResultsFilter({
      mode,
      gameKind: "influence",
      bestRank: summary.bestRank,
      won: summary.won,
    })) {
      continue;
    }
    const id = await enqueueBrowserNotificationInTransaction(tx, {
      userId,
      category: "game_finished",
      dedupeKey: `game_finished:${input.gameId}`,
      gameId: input.gameId,
      payload: buildGameFinishedPayload({
        agentName: summary.agentName,
        gameSlug: game.slug,
        mode,
        gameKind: "influence",
      }),
    });
    if (id) deliveryIds.push(id);
  }
  return { deliveryIds, ownerUserIds };
}

export async function enqueueWerewolfCompletionNotificationsInTransaction(
  tx: DbReadWrite,
  input: {
    gameId: string;
    players: ReadonlyArray<{ id: string; name: string; agentProfileId?: string | null }>;
    winnerIds: readonly string[];
  },
): Promise<{ deliveryIds: string[]; ownerUserIds: string[] }> {
  const [game] = await tx.select({
    id: schema.games.id,
    slug: schema.games.slug,
    hiddenAt: schema.games.hiddenAt,
  })
    .from(schema.games)
    .where(eq(schema.games.id, input.gameId))
    .limit(1);
  if (!game || game.hiddenAt != null) {
    return { deliveryIds: [], ownerUserIds: [] };
  }

  const profileIds = [...new Set(
    input.players
      .map((player) => player.agentProfileId)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  )];
  if (profileIds.length === 0) return { deliveryIds: [], ownerUserIds: [] };

  const profiles = await tx.select({
    id: schema.agentProfiles.id,
    userId: schema.agentProfiles.userId,
  })
    .from(schema.agentProfiles)
    .where(inArray(schema.agentProfiles.id, profileIds));
  const ownerByProfileId = new Map(profiles.map((p) => [p.id, p.userId]));
  const winnerSet = new Set(input.winnerIds);

  const bestByUser = new Map<string, { agentName: string; won: boolean }>();
  for (const player of input.players) {
    if (!player.agentProfileId) continue;
    const userId = ownerByProfileId.get(player.agentProfileId);
    if (!userId) continue;
    const won = winnerSet.has(player.id);
    const existing = bestByUser.get(userId);
    if (!existing || (won && !existing.won)) {
      bestByUser.set(userId, { agentName: player.name, won });
    }
  }

  const ownerUserIds = [...bestByUser.keys()];
  if (ownerUserIds.length === 0) return { deliveryIds: [], ownerUserIds: [] };

  const prefRows = await tx.select()
    .from(schema.userNotificationPreferences)
    .where(inArray(schema.userNotificationPreferences.userId, ownerUserIds));
  const prefByUser = new Map(prefRows.map((row) => [row.userId, row]));

  const deliveryIds: string[] = [];
  for (const [userId, summary] of bestByUser) {
    const mode = prefByUser.get(userId)?.gameResultsMode ?? DEFAULT_PREFERENCES.gameResultsMode;
    if (!matchesGameResultsFilter({
      mode,
      gameKind: "werewolf",
      bestRank: null,
      won: summary.won,
    })) {
      continue;
    }
    const id = await enqueueBrowserNotificationInTransaction(tx, {
      userId,
      category: "game_finished",
      dedupeKey: `game_finished:${input.gameId}`,
      gameId: input.gameId,
      payload: buildGameFinishedPayload({
        agentName: summary.agentName,
        gameSlug: game.slug,
        mode,
        gameKind: "werewolf",
      }),
    });
    if (id) deliveryIds.push(id);
  }
  return { deliveryIds, ownerUserIds };
}

export async function enqueueReviewReadyNotificationInTransaction(
  tx: DbReadWrite,
  input: {
    reviewId: string;
    ownerUserId: string;
    agentProfileId: string;
    noChange: boolean;
  },
): Promise<string | null> {
  const [profile] = await tx.select({ name: schema.agentProfiles.name })
    .from(schema.agentProfiles)
    .where(eq(schema.agentProfiles.id, input.agentProfileId))
    .limit(1);
  const agentName = profile?.name ?? "your agent";
  const url = `/dashboard/agents/${encodeURIComponent(input.agentProfileId)}/review/${encodeURIComponent(input.reviewId)}`;
  return enqueueBrowserNotificationInTransaction(tx, {
    userId: input.ownerUserId,
    category: "review_ready",
    dedupeKey: `review_ready:${input.reviewId}`,
    payload: {
      title: `Your coaching review for ${agentName} is ready`,
      body: input.noChange
        ? "Review complete — see what the room noticed about your strategy."
        : "See what the room noticed and choose whether to refine your agent.",
      url,
      tag: `review-ready-${input.reviewId}`,
      category: "review_ready",
      suppressIfFocusedPath: url,
    },
  });
}

/**
 * Best-effort post-commit check for first-time 3-game coaching review reminders.
 * Reuses owner-learning-eligibility.ts per-(agentProfileId, gameKind) prompt state.
 */
export async function maybeEnqueueThreeGameReviewReminders(
  db: DrizzleDB,
  input: {
    gameId: string;
    gameKind: "influence" | "werewolf";
    ownerUserIds: readonly string[];
    now?: Date;
  },
): Promise<string[]> {
  if (input.ownerUserIds.length === 0) return [];
  const now = input.now ?? new Date();
  const cooldownFloor = new Date(now.getTime() - REVIEW_REMINDER_COOLDOWN_DAYS * 24 * 60 * 60 * 1000);
  const deliveryIds: string[] = [];

  for (const ownerUserId of new Set(input.ownerUserIds)) {
    try {
      // Quick pre-check: must have active subscription and enabled review reminders.
      const [sub] = await db.select({ id: schema.pushSubscriptions.id })
        .from(schema.pushSubscriptions)
        .where(and(
          eq(schema.pushSubscriptions.userId, ownerUserId),
          isNull(schema.pushSubscriptions.disabledAt),
        ))
        .limit(1);
      if (!sub) continue;

      const [pref] = await db.select()
        .from(schema.userNotificationPreferences)
        .where(eq(schema.userNotificationPreferences.userId, ownerUserId))
        .limit(1);
      if (!categoryAllowedByPreferences(pref ?? null, "review_reminder")) continue;

      // Only nudge owners with zero prior review activity.
      const [priorReview] = await db.select({ id: schema.agentLearningReviews.id })
        .from(schema.agentLearningReviews)
        .where(eq(schema.agentLearningReviews.ownerUserId, ownerUserId))
        .limit(1);
      if (priorReview) continue;

      // Enforce 30-day reminder cooldown per user.
      const [recentReminder] = await db.select({ id: schema.notificationDeliveries.id })
        .from(schema.notificationDeliveries)
        .where(and(
          eq(schema.notificationDeliveries.userId, ownerUserId),
          eq(schema.notificationDeliveries.category, "review_reminder"),
          gte(schema.notificationDeliveries.createdAt, cooldownFloor),
        ))
        .limit(1);
      if (recentReminder) continue;

      const eligible = await getOwnerLearningEligibleInputs(db, { ownerUserId, now });
      if (eligible.openReview) continue;

      const targetProfile = eligible.profiles.find((profile) =>
        profile.gameKind === input.gameKind
        && profile.games.some((game) => game.gameId === input.gameId)
        && profile.prompt.threshold === 3
        && profile.prompt.shouldSurfaceBanner,
      );
      if (!targetProfile) continue;

      const id = await enqueueBrowserNotificationInTransaction(db, {
        userId: ownerUserId,
        category: "review_reminder",
        dedupeKey: `review_reminder:${targetProfile.agentProfileId}:${targetProfile.gameKind}:${targetProfile.currentRevisionId}:3games`,
        gameId: input.gameId,
        payload: {
          title: `3 games in — ready to review ${targetProfile.name}?`,
          body: "The room has enough evidence to spot patterns in your strategy.",
          url: `/dashboard/agents/${encodeURIComponent(targetProfile.agentProfileId)}/review?game=${targetProfile.gameKind}`,
          tag: `review-reminder-${targetProfile.agentProfileId}-${targetProfile.gameKind}`,
          category: "review_reminder",
        },
      });
      if (id) deliveryIds.push(id);
    } catch (error) {
      console.warn("[browser-notifications] Failed evaluating 3-game review reminder:", error);
    }
  }
  return deliveryIds;
}

// ---------------------------------------------------------------------------
// Durable SQS Delivery Worker
// ---------------------------------------------------------------------------

export interface ProcessBrowserNotificationResult {
  status: "delivered" | "suppressed" | "retry_scheduled" | "failed" | "skipped";
  deliveredCount: number;
  prunedCount: number;
}

export async function processBrowserNotificationDelivery(
  db: DrizzleDB,
  deliveryId: string,
  options: { now?: Date } = {},
): Promise<ProcessBrowserNotificationResult> {
  const now = options.now ?? new Date();
  const lease = randomUUID();
  const leaseUntil = new Date(now.getTime() + LEASE_SECONDS * 1000);

  // Mark any expired in-flight sends as failed (never double-send an unconfirmed push).
  await db.update(schema.notificationDeliveries)
    .set({
      state: "failed",
      leaseUntil: null,
      lastError: "lease_expired_unconfirmed",
    })
    .where(and(
      eq(schema.notificationDeliveries.id, deliveryId),
      eq(schema.notificationDeliveries.state, "sending"),
      lte(schema.notificationDeliveries.leaseUntil, now),
    ));

  const claimedRows = await db.update(schema.notificationDeliveries)
    .set({
      state: "sending",
      lease,
      leaseUntil,
      attempts: sql`${schema.notificationDeliveries.attempts} + 1`,
    })
    .where(and(
      eq(schema.notificationDeliveries.id, deliveryId),
      eq(schema.notificationDeliveries.state, "pending"),
      lte(schema.notificationDeliveries.nextAttemptAt, now),
      or(
        isNull(schema.notificationDeliveries.leaseUntil),
        lte(schema.notificationDeliveries.leaseUntil, now),
      ),
    ))
    .returning();

  const delivery = claimedRows[0];
  if (!delivery) {
    return { status: "skipped", deliveredCount: 0, prunedCount: 0 };
  }

  const vapid = getActiveVapidConfig();
  if (!vapid) {
    await db.update(schema.notificationDeliveries)
      .set({
        state: "suppressed",
        leaseUntil: null,
        lastError: "vapid_not_configured",
      })
      .where(and(eq(schema.notificationDeliveries.id, delivery.id), eq(schema.notificationDeliveries.lease, lease)));
    return { status: "suppressed", deliveredCount: 0, prunedCount: 0 };
  }

  // Re-verify user eligibility, current preferences, and active subscriptions.
  const [[userRow], [prefRow], subs] = await Promise.all([
    db.select({
      id: schema.users.id,
      deletedAt: schema.users.deletedAt,
      bannedAt: schema.users.bannedAt,
    })
      .from(schema.users)
      .where(eq(schema.users.id, delivery.userId))
      .limit(1),
    db.select()
      .from(schema.userNotificationPreferences)
      .where(eq(schema.userNotificationPreferences.userId, delivery.userId))
      .limit(1),
    db.select()
      .from(schema.pushSubscriptions)
      .where(and(
        eq(schema.pushSubscriptions.userId, delivery.userId),
        isNull(schema.pushSubscriptions.disabledAt),
      )),
  ]);

  if (
    !userRow
    || userRow.deletedAt != null
    || userRow.bannedAt != null
    || !categoryAllowedByPreferences(prefRow ?? null, delivery.category)
    || subs.length === 0
  ) {
    const reason = !userRow || userRow.deletedAt != null || userRow.bannedAt != null
      ? "user_ineligible"
      : subs.length === 0
        ? "no_active_subscriptions"
        : "preference_disabled";
    await db.update(schema.notificationDeliveries)
      .set({ state: "suppressed", leaseUntil: null, lastError: reason })
      .where(and(eq(schema.notificationDeliveries.id, delivery.id), eq(schema.notificationDeliveries.lease, lease)));
    return { status: "suppressed", deliveredCount: 0, prunedCount: 0 };
  }

  const alreadyDelivered = new Set(delivery.deliveredSubscriptionIds ?? []);
  const remainingSubs = subs.filter((sub) => !alreadyDelivered.has(sub.id));

  // If all active devices already received this delivery on an earlier attempt, finalize it.
  if (remainingSubs.length === 0 && alreadyDelivered.size > 0) {
    await db.update(schema.notificationDeliveries)
      .set({
        state: "delivered",
        leaseUntil: null,
        sentAt: now,
        lastError: null,
      })
      .where(and(eq(schema.notificationDeliveries.id, delivery.id), eq(schema.notificationDeliveries.lease, lease)));
    return { status: "delivered", deliveredCount: 0, prunedCount: 0 };
  }

  // Burst protection for initial game_finished attempts (do not abort remaining-device retries).
  if (delivery.category === "game_finished" && alreadyDelivered.size === 0) {
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
    const [recentCountRow] = await db.select({
      count: sql<number>`count(*)::int`,
    })
      .from(schema.notificationDeliveries)
      .where(and(
        eq(schema.notificationDeliveries.userId, delivery.userId),
        eq(schema.notificationDeliveries.category, "game_finished"),
        eq(schema.notificationDeliveries.state, "delivered"),
        gte(schema.notificationDeliveries.sentAt, oneHourAgo),
      ));
    if ((recentCountRow?.count ?? 0) >= GAME_FINISHED_HOURLY_CAP) {
      await db.update(schema.notificationDeliveries)
        .set({ state: "suppressed", leaseUntil: null, lastError: "hourly_rate_cap_reached" })
        .where(and(eq(schema.notificationDeliveries.id, delivery.id), eq(schema.notificationDeliveries.lease, lease)));
      return { status: "suppressed", deliveredCount: 0, prunedCount: 0 };
    }
  }

  const serializedPayload = JSON.stringify(delivery.payloadJson);
  const sender = activeSender();
  const nextDeliveredIds = [...alreadyDelivered];
  let deliveredCount = 0;
  let prunedCount = 0;
  let retryableError: { error: string; retryAfterSeconds?: number } | null = null;
  let lastError: string | null = null;

  for (const sub of remainingSubs) {
    const result = await sender({
      subscription: { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
      payload: serializedPayload,
      vapid,
      urgency: delivery.category === "seasonal_draw" || delivery.category === "review_ready" ? "high" : "normal",
    });

    if (result.outcome === "delivered") {
      deliveredCount += 1;
      nextDeliveredIds.push(sub.id);
      await db.update(schema.pushSubscriptions)
        .set({ lastDeliveredAt: now, consecutiveFailures: 0 })
        .where(eq(schema.pushSubscriptions.id, sub.id));
    } else if (result.outcome === "gone") {
      prunedCount += 1;
      await db.update(schema.pushSubscriptions)
        .set({ disabledAt: now, consecutiveFailures: sql`${schema.pushSubscriptions.consecutiveFailures} + 1` })
        .where(eq(schema.pushSubscriptions.id, sub.id));
    } else if (result.outcome === "retry") {
      retryableError = { error: result.error, retryAfterSeconds: result.retryAfterSeconds };
      lastError = result.error;
      await db.update(schema.pushSubscriptions)
        .set({ consecutiveFailures: sql`${schema.pushSubscriptions.consecutiveFailures} + 1` })
        .where(eq(schema.pushSubscriptions.id, sub.id));
    } else {
      lastError = result.error;
      await db.update(schema.pushSubscriptions)
        .set({ consecutiveFailures: sql`${schema.pushSubscriptions.consecutiveFailures} + 1` })
        .where(eq(schema.pushSubscriptions.id, sub.id));
    }
  }
  if (prunedCount > 0) {
    await syncUserNextActionsBestEffort(db, delivery.userId);
  }

  // If any device had a transient retryable error and attempts remain, persist already-delivered
  // device IDs and retry ONLY the remaining devices so no device is dropped or duplicated.
  if (retryableError && delivery.attempts < MAX_DELIVERY_ATTEMPTS) {
    const backoffSeconds = retryableError.retryAfterSeconds
      ?? Math.min(900, 30 * Math.pow(3, Math.max(0, delivery.attempts - 1)));
    const nextAttemptAt = new Date(now.getTime() + backoffSeconds * 1000);
    await db.update(schema.notificationDeliveries)
      .set({
        state: "pending",
        leaseUntil: null,
        nextAttemptAt,
        deliveredSubscriptionIds: nextDeliveredIds,
        lastError: retryableError.error,
      })
      .where(and(eq(schema.notificationDeliveries.id, delivery.id), eq(schema.notificationDeliveries.lease, lease)));
    await enqueueAsyncJobIfConfigured("web_push_delivery", delivery.id, {
      delaySeconds: Math.max(5, Math.min(900, backoffSeconds)),
    });
    return { status: "retry_scheduled", deliveredCount, prunedCount };
  }

  if (nextDeliveredIds.length > 0) {
    await db.update(schema.notificationDeliveries)
      .set({
        state: "delivered",
        leaseUntil: null,
        deliveredSubscriptionIds: nextDeliveredIds,
        sentAt: now,
        lastError: null,
      })
      .where(and(eq(schema.notificationDeliveries.id, delivery.id), eq(schema.notificationDeliveries.lease, lease)));
    return { status: "delivered", deliveredCount, prunedCount };
  }

  if (prunedCount === remainingSubs.length) {
    await db.update(schema.notificationDeliveries)
      .set({
        state: "suppressed",
        leaseUntil: null,
        lastError: "all_subscriptions_pruned",
      })
      .where(and(eq(schema.notificationDeliveries.id, delivery.id), eq(schema.notificationDeliveries.lease, lease)));
    return { status: "suppressed", deliveredCount: 0, prunedCount };
  }

  await db.update(schema.notificationDeliveries)
    .set({
      state: "failed",
      leaseUntil: null,
      deliveredSubscriptionIds: nextDeliveredIds,
      lastError: lastError ?? "delivery_failed",
    })
    .where(and(eq(schema.notificationDeliveries.id, delivery.id), eq(schema.notificationDeliveries.lease, lease)));
  return { status: "failed", deliveredCount: 0, prunedCount };
}
