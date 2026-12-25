import { abortActiveOwnerLearningReview } from "./owner-learning-worker.js";
import { describeAgentMutationReceipt } from "./agent-profile-management.js";
import { recordAvatarChange } from "./avatar-change-events.js";
import { finalizePublishedLearning } from "./owner-learning-publication.js";
import { publishSubmittedVoice } from "./agent-submission-preferences.js";
import { normalizeModelPreference } from "@influence/engine/game-model-routing";
import { publishContentImages } from "./agent-draft-images.js";
import { Hydrated, loadPayloads } from "./payload-storage.js";
import { readAgentScreening } from "./agent-screening-read.js";
import { SCREENING_POLICY_VERSION } from "./agent-screening-policy.js";
import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, exists, inArray, gt, lte, not, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { containsEmailLike } from "../lib/display-name.js";
import { sha256StableJson } from "./stable-hash.js";
import { contentSnapshot, decodeContentSnapshot, ContentSubmissionConflict } from "./agent-content-submissions.js";
import { isReservedAgentProfileName } from "./agent-profile-names.js";
import { ensureActiveAgentRevisionInTransaction, resolveFreeTrackEffectiveRuntimeSnapshot } from "./agent-revisions.js";
import { findWaitingFollowerGames } from "./agent-profile-management.js";
import { lockRosterGamesInTransaction, reconcileOwnedProfileSeatsInLockedGame } from "./owned-seat-projection.js";
import { planModerationSelection } from "./moderation-selection.js";
import {
  currentPublishedModelPreference,
  resolvePublishedModelPreferenceFrontierAnchor,
} from "./model-lifecycle-settings.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import type { CloudUserAuthSnapshot } from "../lib/aws-dynamodb-auth-state.js";
import {
  deriveTransparentAvatarForAcceptedProfile,
  refreshWaitingGamesForAgents,
} from "./transparent-avatar-derivation.js";
import {
  syncModerationPendingCountBestEffort,
  syncUserShellAfterProfileMutationBestEffort,
} from "./shell-state-sync.js";

type Tx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];
type Reader = Pick<DrizzleDB, "select">;
type Review = typeof schema.agentModerationReviews.$inferSelect;
export type ModerationRoute = Review["route"];
const reviews = schema.agentModerationReviews;
const revisions = schema.agentContentRevisions;
const claims = schema.moderationClaims;
const actions = schema.moderationActions;
const LEASE_MS = 10 * 60 * 1000;
const MAX_LEASE_MS = 30 * 60 * 1000;

export class ModerationError extends Error {
  constructor(public code: string, message: string, public status: 400 | 403 | 404 | 409 = 409) {
    super(message);
  }
}

/** Resolve database authority on every request; token role claims are never moderation authority. */
export async function moderationAuthority(db: Reader, userId: string) {
  const rows = await db.select({ role: schema.roles.name, permission: schema.permissions.name })
    .from(schema.users)
    .innerJoin(schema.userRoles, eq(schema.users.id, schema.userRoles.userId))
    .innerJoin(schema.roles, eq(schema.roles.id, schema.userRoles.roleId))
    .innerJoin(schema.rolePermissions, eq(schema.rolePermissions.roleId, schema.roles.id))
    .innerJoin(schema.permissions, eq(schema.permissions.id, schema.rolePermissions.permissionId))
    .where(eq(schema.users.id, userId));
  if (!rows.some(r => r.permission === "review_agent_content")) {
    throw new ModerationError("moderation_forbidden", "Moderator access is required.", 403);
  }
  const admin = rows.some(r => r.role === "admin" || r.role === "sysop");
  return {
    canEscalateReview: admin && rows.some(r => r.permission === "review_moderation_escalations"),
    canUndo: admin && rows.some(r => r.permission === "undo_moderation"),
  };
}

function checkRoute(route: ModerationRoute, authority: Awaited<ReturnType<typeof moderationAuthority>>) {
  if (route === "escalated" && !authority.canEscalateReview) {
    throw new ModerationError("review_not_found", "Review not found.", 404);
  }
}

async function databaseTime(db: Reader): Promise<string> {
  const [row] = await db.select({ now: sql<string>`clock_timestamp()::text` }).from(sql`(SELECT 1) AS clock_source`);
  return new Date(row!.now).toISOString();
}

function validActionId(id: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new ModerationError("invalid_action", "A UUID action ID is required.", 400);
  }
}

/** Small-queue writes serialize briefly; no provider, image, or storage I/O occurs under this lock. */
async function write<T>(db: DrizzleDB, userId: string, run: (tx: Tx, now: string, authority: Awaited<ReturnType<typeof moderationAuthority>>) => Promise<T>) {
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('moderation-intake'))`);
    const authority = await moderationAuthority(tx, userId);
    return run(tx, await databaseTime(tx), authority);
  });
}

export interface ModerationClaim {
  token: string;
  acquiredAt: string;
  expiresAt: string;
}
export interface ModerationReceipt {
  reviewId: string;
  version: number;
  cycle: number;
  route: ModerationRoute;
  flagged: boolean;
  claim: ModerationClaim | null;
}

/** Read-only impact calculation. Decision writes must recheck this fingerprint
 * under the profile/roster locks; an inbox version alone cannot fence owner edits. */
export async function previewModerationDecision(db: DrizzleDB, userId: string, input: {
  reviewId: string; action: "accept" | "reject";
}) {
  if (!["accept", "reject"].includes(input.action)) throw new ModerationError("invalid_action", "Invalid decision.", 400);
  return db.transaction(tx => readDecisionPreview(tx, userId, input), { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function resolveModerationEffect(tx: Reader, profile: Profile, states: Parameters<Hydrated<typeof planModerationSelection>>[0]["states"], selection: ReturnType<Hydrated<typeof planModerationSelection>>) {
    let recovery: string | null = selection.unknownAncestry ? "Unknown historical ancestry; dependent snapshots require individual review." : null;
    let effectiveId = selection.effectiveId;
    let content: ReturnType<typeof contentSnapshot> | null = null;
    if (effectiveId && effectiveId !== profile.contentRevisionId) {
      const selected = states.find(s => s.revision.id === effectiveId)!;
      try { content = decodeContentSnapshot(selected.revision.snapshot, profile); }
      catch (error) { if (!(error instanceof ContentSubmissionConflict)) throw error; recovery = error.message; effectiveId = null; }
      if (content) {
        await requireRetainedEvidence(tx, selected.revision.snapshot);
        if (isReservedAgentProfileName(content.name)) {
          recovery = "The selected snapshot's name is reserved. Admin recovery is required.";
          effectiveId = null;
          content = null;
        } else {
          const [conflict] = await tx.select({ id: schema.agentProfiles.id }).from(schema.agentProfiles)
            .where(and(sql`lower(btrim(${schema.agentProfiles.name})) = lower(btrim(${content.name}))`, not(eq(schema.agentProfiles.id, profile.id))));
          if (conflict) { recovery = "The selected snapshot's name is in use. Admin recovery is required."; effectiveId = null; content = null; }
        }
      }
    }
    return { recovery, effectiveId, content };
}

/**
 * Returns revision IDs whose current resolved/allowed/unheld state is backed by an
 * explicit individual human decision (`accept`, `reject`, or `undo`) in `moderation_actions`
 * for the review's current `cycle` and `version`. Automated screening auto-publications
 * and bulk legacy clearances have no such action and are excluded.
 */
async function loadHumanApprovedRevisionIds(
  tx: Reader,
  states: Array<{
    revision: { id: string };
    review: { id: string; status: string; disposition: string; held: boolean; cycle: number; version: number };
  }>,
): Promise<Set<string>> {
  const candidates = states.filter(
    s => s.review.status === "resolved" && s.review.disposition === "allowed" && !s.review.held,
  );
  if (candidates.length === 0) return new Set();
  const reviewById = new Map(candidates.map(s => [s.review.id, s]));
  const rows = await tx
    .select({
      reviewId: actions.reviewId,
      cycle: actions.cycle,
      result: actions.result,
    })
    .from(actions)
    .where(and(
      inArray(actions.reviewId, candidates.map(s => s.review.id)),
      inArray(actions.kind, ["accept", "reject", "undo"]),
    ));
  const approved = new Set<string>();
  for (const row of rows) {
    const candidate = reviewById.get(row.reviewId);
    if (!candidate) continue;
    const isIndividualDecisionReceipt =
      row.result.bulkLegacyClear !== true
      && row.result.historicalMediaUnchanged === true
      && typeof row.result.profileVersion === "number";
    if (
      isIndividualDecisionReceipt
      && row.cycle === candidate.review.cycle
      && row.result.disposition === "allowed"
      && row.result.version === candidate.review.version
    ) {
      approved.add(candidate.revision.id);
    }
  }
  return approved;
}

async function readDecisionPreview(tx: Reader, userId: string, input: { reviewId: string; action: "accept" | "reject" }) {
    const authority = await moderationAuthority(tx, userId);
    const [target] = await loadPayloads(tx.select({ review: reviews, revision: revisions }).from(reviews)
      .innerJoin(revisions, eq(revisions.id, reviews.contentRevisionId)).where(eq(reviews.id, input.reviewId)));
    if (!target) throw new ModerationError("review_not_found", "Review not found.", 404);
    checkRoute(target.review.route, authority);
    const [profile] = await tx.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.id, target.revision.agentProfileId));
    if (!profile) throw new ModerationError("profile_unavailable", "The character is unavailable. Pass this review to an admin.");
    const states = await loadPayloads(tx.select({ revision: revisions, review: reviews }).from(revisions)
      .innerJoin(reviews, eq(reviews.contentRevisionId, revisions.id)).where(eq(revisions.agentProfileId, profile.id)));
    const humanApprovedRevisionIds = await loadHumanApprovedRevisionIds(tx, states);
    // Siblings in escalation must never be disclosed through an ordinary item.
    const disposition = input.action === "accept" ? target.review.disposition
      : target.review.disposition === "allowed" ? "rejected" : "allowed";
    const selection = planModerationSelection({ states, targetId: target.revision.id, disposition,
      latestId: profile.latestContentRevisionId, effectiveId: profile.contentRevisionId, humanApprovedRevisionIds });
    const effect = await resolveModerationEffect(tx, profile, states, selection);
    const afterId = profile.archivedAt ? null : effect.effectiveId;
    return {
      reviewId: target.review.id, action: input.action, reviewVersion: target.review.version,
      profileVersion: profile.moderationVersion, beforeDisposition: target.review.disposition, afterDisposition: disposition,
      beforeRevisionId: profile.contentRevisionId, afterRevisionId: afterId,
      recovery: effect.recovery,
      unavailable: afterId === null, archived: profile.archivedAt !== null,
      heldRevisionCount: selection.heldIds.length,
      unknownAncestry: selection.unknownAncestry,
      fingerprint: sha256StableJson({ recovery: effect.recovery, selectedId: effect.effectiveId, profileVersion: profile.moderationVersion, effectiveId: profile.contentRevisionId,
        latestId: profile.latestContentRevisionId, archivedAt: profile.archivedAt, action: input.action,
        states: states.map(s => ({ id: s.revision.id, version: s.review.version, disposition: s.review.disposition,
          held: s.review.held, route: s.review.route })).sort((a, b) => a.id.localeCompare(b.id)) }),
      scope: "Current profile and future games only. Historical artwork, trailers, and public image URLs remain unchanged.",
    };
}

async function replay(tx: Tx, userId: string, actionId: string, requestHash: string): Promise<ModerationReceipt | null> {
  const [prior] = await tx.select().from(actions).where(eq(actions.id, actionId));
  if (!prior) return null;
  if (prior.actorId !== userId || prior.requestHash !== requestHash) {
    throw new ModerationError("action_conflict", "This action ID was already used for another request.");
  }
  // The immutable receipt is our own encoded result, never client-supplied JSON.
  return prior.result as unknown as ModerationReceipt;
}

async function receipt(tx: Tx, userId: string, actionId: string, requestHash: string, kind: string, review: Review, claim: ModerationClaim | null, reason: string | null = null) {
  const result: ModerationReceipt = { reviewId: review.id, version: review.version, cycle: review.cycle, route: review.route, flagged: review.flagged, claim };
  await tx.insert(actions).values({ id: actionId, actorId: userId, reviewId: review.id, kind, cycle: review.cycle, requestHash, reason, result: { ...result } });
  return result;
}

export function moderationAuthorityFromSnapshot(
  snapshot: Pick<CloudUserAuthSnapshot, "roles" | "permissions">,
) {
  if (!snapshot.permissions.includes("review_agent_content")) {
    throw new ModerationError("moderation_forbidden", "Moderator access is required.", 403);
  }
  const admin = snapshot.roles.includes("admin") || snapshot.roles.includes("sysop");
  return {
    canEscalateReview: admin && snapshot.permissions.includes("review_moderation_escalations"),
    canUndo: admin && snapshot.permissions.includes("undo_moderation"),
  };
}

export interface RawModerationPendingCounts {
  ordinaryPendingCount: number;
  escalatedPendingCount: number;
  ordinaryFlaggedPendingCount: number;
  escalatedFlaggedPendingCount: number;
}

export async function loadModerationPendingCountsRaw(
  db: Reader,
): Promise<RawModerationPendingCounts> {
  const rows = await db
    .select({
      route: reviews.route,
      total: count(),
      flagged: sql<number>`count(*) FILTER (WHERE ${reviews.flagged})::int`,
    })
    .from(reviews)
    .where(eq(reviews.status, "pending"))
    .groupBy(reviews.route);

  let ordinaryPendingCount = 0;
  let escalatedPendingCount = 0;
  let ordinaryFlaggedPendingCount = 0;
  let escalatedFlaggedPendingCount = 0;
  for (const row of rows) {
    const total = Number(row.total ?? 0);
    const flagged = Number(row.flagged ?? 0);
    if (row.route === "escalated") {
      escalatedPendingCount += total;
      escalatedFlaggedPendingCount += flagged;
    } else {
      ordinaryPendingCount += total;
      ordinaryFlaggedPendingCount += flagged;
    }
  }
  return {
    ordinaryPendingCount,
    escalatedPendingCount,
    ordinaryFlaggedPendingCount,
    escalatedFlaggedPendingCount,
  };
}

export function projectModerationPendingCountResponse(
  counts: RawModerationPendingCounts,
  authority: { canEscalateReview: boolean },
  asOfIso: string,
) {
  const escalatedPendingCount = authority.canEscalateReview ? counts.escalatedPendingCount : 0;
  const flaggedPendingCount =
    counts.ordinaryFlaggedPendingCount
    + (authority.canEscalateReview ? counts.escalatedFlaggedPendingCount : 0);
  return {
    pendingCount: counts.ordinaryPendingCount + escalatedPendingCount,
    ordinaryPendingCount: counts.ordinaryPendingCount,
    escalatedPendingCount,
    flaggedPendingCount,
    scope: authority.canEscalateReview ? ("all_queues" as const) : ("ordinary" as const),
    asOf: asOfIso,
  };
}

export async function readModerationPendingCount(db: DrizzleDB, userId: string) {
  const authority = await moderationAuthority(db, userId);
  const [counts, asOf] = await Promise.all([
    loadModerationPendingCountsRaw(db),
    databaseTime(db),
  ]);
  return projectModerationPendingCountResponse(counts, authority, asOf);
}

/** Operational metadata only; never hydrate private screening or revision payloads. */
export async function readScreeningOverview(db: DrizzleDB, userId: string) {
  const authority = await moderationAuthority(db, userId);
  const screenings = schema.agentScreenings;
  const groups = await db.select({ status: screenings.status, recommendation: screenings.recommendation,
    failureCode: screenings.failureCode, count: count() }).from(screenings)
    .innerJoin(reviews, eq(reviews.contentRevisionId, screenings.contentRevisionId))
    .where(and(eq(screenings.policyVersion, SCREENING_POLICY_VERSION),
      authority.canEscalateReview ? undefined : eq(reviews.route, "ordinary")))
    .groupBy(screenings.status, screenings.recommendation, screenings.failureCode)
    .orderBy(asc(screenings.status), asc(screenings.recommendation), asc(screenings.failureCode));
  const statuses = { pending: 0, running: 0, completed: 0, incomplete: 0 };
  const recommendations = { no_concern: 0, review: 0, inconclusive: 0 };
  const failures = new Map<string, number>();
  for (const group of groups) {
    statuses[group.status] += group.count;
    if (group.recommendation) recommendations[group.recommendation] += group.count;
    if (group.failureCode) failures.set(group.failureCode, (failures.get(group.failureCode) ?? 0) + group.count);
  }
  return { scope: authority.canEscalateReview ? "all_queues" as const : "ordinary" as const,
    policyVersion: SCREENING_POLICY_VERSION, serverTime: await databaseTime(db),
    total: groups.reduce((sum, group) => sum + group.count, 0), statuses, recommendations,
    failures: [...failures].sort(([a], [b]) => a.localeCompare(b)).map(([code, count]) => ({ code, count })), groups };
}

export type ModerationQueueFilter = "all" | "available" | "mine" | "flagged" | "ai_review" | "screening_incomplete" | "legacy_unscreened";

export async function listModerationQueue(db: DrizzleDB, userId: string, options: {
  route?: ModerationRoute; filter?: ModerationQueueFilter; offset?: number;
} = {}) {
  const authority = await moderationAuthority(db, userId);
  const route = options.route ?? "ordinary";
  const filter = options.filter ?? "all";
  const offset = options.offset ?? 0;
  if (!["ordinary", "escalated"].includes(route) || !["all", "available", "mine", "flagged", "ai_review", "screening_incomplete", "legacy_unscreened"].includes(filter)
    || !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
    throw new ModerationError("invalid_filter", "Invalid queue filter or offset.", 400);
  }
  checkRoute(route, authority);
  const now = await databaseTime(db);
  const live = db.select({ id: claims.reviewId }).from(claims).where(and(eq(claims.reviewId, reviews.id), gt(claims.expiresAt, now)));
  const hasCurrentScreening = db.select({ id: schema.agentScreenings.id }).from(schema.agentScreenings)
    .where(and(eq(schema.agentScreenings.contentRevisionId, reviews.contentRevisionId), eq(schema.agentScreenings.policyVersion, SCREENING_POLICY_VERSION)));
  // Backfilled findings must be discoverable even when the human review is resolved.
  // Listing them does not reopen the review or change its decision.
  const where = and(eq(reviews.route, route), filter === "ai_review" || filter === "screening_incomplete" ? undefined : eq(reviews.status, "pending"),
    filter === "ai_review" ? eq(schema.agentScreenings.recommendation, "review") : undefined,
    filter === "screening_incomplete" ? eq(schema.agentScreenings.status, "incomplete") : undefined,
    filter === "flagged" ? eq(reviews.flagged, true) : undefined,
    filter === "available" ? not(exists(live)) : undefined,
    filter === "mine" ? exists(db.select({ id: claims.reviewId }).from(claims).where(and(eq(claims.reviewId, reviews.id), eq(claims.reviewerId, userId), gt(claims.expiresAt, now)))) : undefined,
    filter === "legacy_unscreened" ? and(eq(reviews.disposition, "allowed"), eq(reviews.held, false), eq(reviews.flagged, false), not(exists(hasCurrentScreening))) : undefined);
  const rows = await loadPayloads(db.select({ id: reviews.id, version: reviews.version, cycle: reviews.cycle, flagged: reviews.flagged,
    disposition: reviews.disposition, held: reviews.held, route: reviews.route, createdAt: reviews.createdAt,
    agentProfileId: revisions.agentProfileId, snapshot: revisions.snapshot,
    ownSubmission: sql<boolean>`${revisions.userId} = ${userId}`,
    isLatestSubmission: sql<boolean>`${schema.agentProfiles.latestContentRevisionId} = ${revisions.id}`,
    claimedBy: claims.reviewerId, expiresAt: claims.expiresAt,
    screeningStatus: schema.agentScreenings.status, aiRecommendation: schema.agentScreenings.recommendation, reviewStatus: reviews.status,
  }).from(reviews).innerJoin(revisions, eq(revisions.id, reviews.contentRevisionId))
    .leftJoin(schema.agentProfiles, eq(schema.agentProfiles.id, revisions.agentProfileId))
    .leftJoin(claims, and(eq(claims.reviewId, reviews.id), gt(claims.expiresAt, now)))
    .leftJoin(schema.agentScreenings, and(eq(schema.agentScreenings.contentRevisionId, reviews.contentRevisionId), eq(schema.agentScreenings.policyVersion, SCREENING_POLICY_VERSION)))
    .where(where).orderBy(desc(reviews.createdAt), desc(reviews.id)).limit(26).offset(offset));
  const [activeClaim] = await db.select({ reviewId: claims.reviewId, expiresAt: claims.expiresAt, route: reviews.route }).from(claims)
    .innerJoin(reviews, eq(reviews.id, claims.reviewId)).where(and(eq(claims.reviewerId, userId), gt(claims.expiresAt, now), authority.canEscalateReview ? undefined : eq(reviews.route, "ordinary")));
  const [legacyCountRow] = authority.canUndo
    ? await db.select({ count: count() }).from(reviews).where(and(
      eq(reviews.route, "ordinary"),
      eq(reviews.status, "pending"),
      eq(reviews.disposition, "allowed"),
      eq(reviews.held, false),
      eq(reviews.flagged, false),
      not(exists(hasCurrentScreening)),
    ))
    : [{ count: 0 }];
  return { activeClaim: activeClaim ?? null, items: rows.slice(0, 25).map(({ snapshot, ...row }) => ({ ...row, name: typeof snapshot.name === "string" ? snapshot.name : "Agent" })), nextOffset: rows.length > 25 ? offset + 25 : null, legacyUnscreenedCount: legacyCountRow?.count ?? 0, serverTime: now, ...authority };
}

export async function readModerationReview(db: DrizzleDB, userId: string, reviewId: string) {
  const authority = await moderationAuthority(db, userId);
  const [review] = await db.select().from(reviews).where(eq(reviews.id, reviewId));
  if (!review) throw new ModerationError("review_not_found", "Review not found.", 404);
  checkRoute(review.route, authority);
  const [revision] = await loadPayloads(db.select().from(revisions).where(eq(revisions.id, review.contentRevisionId)));
  const [parentRow] = revision?.parentRevisionId ? await loadPayloads(db.select({ revision: revisions, review: reviews }).from(revisions)
    .innerJoin(reviews, eq(reviews.contentRevisionId, revisions.id)).where(eq(revisions.id, revision.parentRevisionId))) : [];
  const parent = parentRow && (parentRow.review.route === "ordinary" || authority.canEscalateReview) ? parentRow.revision : null;
  const now = await databaseTime(db);
  const [claim] = await db.select().from(claims).where(and(eq(claims.reviewId, review.id), gt(claims.expiresAt, now)));
  const historyRows = await db.select({ result: actions.result, id: actions.id, kind: actions.kind, actorId: actions.actorId, cycle: actions.cycle, reason: actions.reason, createdAt: actions.createdAt })
    .from(actions).where(eq(actions.reviewId, review.id)).orderBy(asc(actions.createdAt), asc(actions.id));
  const history = historyRows.map(({ result, ...event }) => ({ ...event,
    ...(["accept", "reject", "undo"].includes(event.kind) ? { decisionVersion: result.version, beforeDisposition: result.beforeDisposition, disposition: result.disposition, unavailable: result.afterRevisionId === null } : {}),
  }));
  const [profile] = await db.select({
    archivedAt: schema.agentProfiles.archivedAt,
    latestContentRevisionId: schema.agentProfiles.latestContentRevisionId,
    contentRevisionId: schema.agentProfiles.contentRevisionId,
  }).from(schema.agentProfiles).where(eq(schema.agentProfiles.id, revision!.agentProfileId));
  let newerRevisionIsLive = false;
  let newerLiveRevisionHumanApproved = false;
  let allAncestryKnown = true;
  if (profile && !profile.archivedAt && profile.contentRevisionId && profile.contentRevisionId !== review.contentRevisionId) {
    const lineageRows = await db
      .select({ id: revisions.id, parentRevisionId: revisions.parentRevisionId, ancestryKnown: revisions.ancestryKnown })
      .from(revisions)
      .where(eq(revisions.agentProfileId, revision!.agentProfileId));
    allAncestryKnown = lineageRows.every(row => row.ancestryKnown);
    const parentById = new Map<string, string | null>(lineageRows.map(row => [row.id, row.parentRevisionId]));
    const visited = new Set<string>();
    let cursor: string | null = profile.contentRevisionId;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const nextParent: string | null = parentById.get(cursor) ?? null;
      if (nextParent === review.contentRevisionId) {
        newerRevisionIsLive = true;
        break;
      }
      cursor = nextParent;
    }
    if (newerRevisionIsLive) {
      const [liveReview] = await db
        .select()
        .from(reviews)
        .where(eq(reviews.contentRevisionId, profile.contentRevisionId));
      if (liveReview) {
        const approvedIds = await loadHumanApprovedRevisionIds(db, [
          { revision: { id: profile.contentRevisionId }, review: liveReview },
        ]);
        newerLiveRevisionHumanApproved = approvedIds.has(profile.contentRevisionId);
      }
    }
  }
  const rejectKeepsNewerLive =
    newerRevisionIsLive
    && newerLiveRevisionHumanApproved
    && allAncestryKnown
    && review.held
    && review.status === "pending"
    && review.cycle === 1;
  const [ownerRow] = authority.canUndo && revision?.userId
    ? await db.select({
      publicId: schema.users.publicId,
      handle: schema.users.handle,
      displayName: schema.users.displayName,
      bannedAt: schema.users.bannedAt,
      deletedAt: schema.users.deletedAt,
    }).from(schema.users).where(eq(schema.users.id, revision.userId))
    : [];
  const owner = ownerRow ? {
    publicId: ownerRow.publicId,
    handle: ownerRow.handle,
    displayName: containsEmailLike(ownerRow.displayName) ? null : ownerRow.displayName?.trim() || null,
    bannedAt: ownerRow.bannedAt,
    deletedAt: ownerRow.deletedAt,
  } : null;
  const screening = await readAgentScreening(db, review.contentRevisionId);
  return { review, revision, parent: parent ?? null, archived: Boolean(profile?.archivedAt), history, serverTime: now,
    owner,
    screening,
    isLatestSubmission: profile?.latestContentRevisionId === review.contentRevisionId,
    newerRevisionIsLive,
    newerLiveRevisionHumanApproved,
    rejectKeepsNewerLive,
    claim: claim ? { reviewerId: claim.reviewerId, acquiredAt: claim.acquiredAt, expiresAt: claim.expiresAt,
      ...(claim.reviewerId === userId ? { token: claim.token } : {}) } : null, ...authority };
}

/** Only return retained bytes referenced by this authorized review, never arbitrary asset hashes. */
export async function readModerationEvidence(db: DrizzleDB, userId: string, reviewId: string, hash: string) {
  const { revision, parent } = await readModerationReview(db, userId, reviewId);
  const referenced = [revision, parent].some(r => {
    const assets = r?.snapshot.assets;
    return assets && typeof assets === "object" && !Array.isArray(assets) && Object.values(assets).includes(hash);
  });
  if (!referenced) throw new ModerationError("evidence_not_found", "Evidence not found.", 404);
  const [asset] = await loadPayloads(db.select().from(schema.agentContentAssets).where(eq(schema.agentContentAssets.hash, hash)));
  if (!asset) throw new ModerationError("evidence_unavailable", "Retained evidence is unavailable.");
  return asset.bytes;
}

export async function claimModerationReview(db: DrizzleDB, userId: string, input: { actionId: string; reviewId?: string; route?: ModerationRoute }) {
  validActionId(input.actionId);
  const route = input.route ?? "ordinary";
  if (!["ordinary", "escalated"].includes(route)) throw new ModerationError("invalid_route", "Invalid queue route.", 400);
  const hash = sha256StableJson({ kind: "claim", route, reviewId: input.reviewId ?? null });
  return write(db, userId, async (tx, now, authority) => {
    checkRoute(route, authority);
    const prior = await replay(tx, userId, input.actionId, hash);
    if (prior) return prior;
    const [own] = await tx.select().from(claims).where(and(eq(claims.reviewerId, userId), gt(claims.expiresAt, now)));
    if (own) throw new ModerationError("already_claimed", "Finish or release your current review before taking another.");
    await tx.delete(claims).where(lte(claims.expiresAt, now));
    const eligible = and(eq(reviews.status, "pending"), eq(reviews.route, route),
      input.reviewId ? eq(reviews.id, input.reviewId) : undefined,
      not(exists(tx.select({ id: claims.reviewId }).from(claims).where(eq(claims.reviewId, reviews.id)))),
      authority.canUndo ? undefined : sql`${revisions.userId} <> ${userId}`,
      input.reviewId ? undefined : not(exists(tx.select({ id: actions.id }).from(actions).where(and(
        eq(actions.reviewId, reviews.id), eq(actions.actorId, userId), eq(actions.kind, "flag"), eq(actions.cycle, reviews.cycle))))));
    const [selected] = await tx.select({ review: reviews }).from(reviews).innerJoin(revisions, eq(revisions.id, reviews.contentRevisionId))
      .where(eligible).orderBy(desc(reviews.createdAt), desc(reviews.id)).limit(1).for("update", { of: reviews });
    if (!selected) throw new ModerationError("claim_unavailable", "No eligible review is available to claim.");
    const claim = { token: randomUUID(), acquiredAt: now, expiresAt: new Date(new Date(now).getTime() + LEASE_MS).toISOString() };
    await tx.insert(claims).values({ reviewerId: userId, reviewId: selected.review.id, ...claim });
    return receipt(tx, userId, input.actionId, hash, "claim", selected.review, claim);
  });
}

export type ModerationTriageAction = "extend" | "release" | "flag" | "pass" | "return";
export async function triageModerationReview(db: DrizzleDB, userId: string, input: {
  actionId: string; reviewId: string; action: ModerationTriageAction; token: string; version: number; reason?: string;
}) {
  validActionId(input.actionId);
  if (!["extend", "release", "flag", "pass", "return"].includes(input.action) || !Number.isSafeInteger(input.version) || input.version < 0 || typeof input.token !== "string") {
    throw new ModerationError("invalid_action", "Invalid moderation action.", 400);
  }
  if (input.reason !== undefined && typeof input.reason !== "string") throw new ModerationError("invalid_reason", "Reason must be text.", 400);
  const reason = input.reason?.trim() || null;
  if ((["flag", "pass", "return"].includes(input.action) && !reason) || (reason?.length ?? 0) > 2000) {
    throw new ModerationError("invalid_reason", "Provide a reason of at most 2000 characters.", 400);
  }
  const hash = sha256StableJson({ ...input, reason });
  return write(db, userId, async (tx, now, authority) => {
    const prior = await replay(tx, userId, input.actionId, hash);
    if (prior) return prior;
    const [review] = await tx.select().from(reviews).where(eq(reviews.id, input.reviewId)).for("update");
    if (!review) throw new ModerationError("review_not_found", "Review not found.", 404);
    checkRoute(review.route, authority);
    if (review.status !== "pending" || review.version !== input.version) throw new ModerationError("review_conflict", "The review changed. Refresh before acting.");
    const [claim] = await tx.select().from(claims).where(and(eq(claims.reviewId, review.id), eq(claims.reviewerId, userId), eq(claims.token, input.token), gt(claims.expiresAt, now)));
    if (!claim) throw new ModerationError("lease_expired", "Your claim expired or was reassigned. Refresh before acting.");
    if (input.action === "extend") {
      const expiresAt = new Date(Math.min(new Date(now).getTime() + LEASE_MS, new Date(claim.acquiredAt).getTime() + MAX_LEASE_MS)).toISOString();
      if (new Date(expiresAt).getTime() <= new Date(claim.expiresAt).getTime()) throw new ModerationError("lease_limit", "The claim cannot be extended further. Release it when ready.");
      await tx.update(claims).set({ expiresAt }).where(eq(claims.reviewerId, userId));
      return receipt(tx, userId, input.actionId, hash, input.action, review, { token: claim.token, acquiredAt: claim.acquiredAt, expiresAt });
    }
    if ((input.action === "pass" && review.route !== "ordinary") || (input.action === "return" && review.route !== "escalated")) {
      throw new ModerationError("invalid_route", "This action is not available in this queue.");
    }
    const route = input.action === "pass" ? "escalated" : input.action === "return" ? "ordinary" : review.route;
    const [updated] = await tx.update(reviews).set({ route, flagged: review.flagged || input.action === "flag", version: review.version + 1 })
      .where(eq(reviews.id, review.id)).returning();
    await tx.delete(claims).where(eq(claims.reviewId, review.id));
    if (input.action === "flag" || input.action === "pass" || input.action === "return") {
      await syncModerationPendingCountBestEffort(tx);
    }
    return receipt(tx, userId, input.actionId, hash, input.action, updated!, null, reason);
  });
}

type Profile = typeof schema.agentProfiles.$inferSelect;


async function requireRetainedEvidence(tx: Reader, snapshot: Record<string, unknown>) {
  const assets = snapshot.assets;
  if (!assets || typeof assets !== "object" || Array.isArray(assets)) throw new ModerationError("evidence_unavailable", "Evidence is unavailable. Flag or pass this review.");
  const refs = assets as Record<string, unknown>;
  const crop = snapshot.portraitCrop as Profile["portraitCrop"];
  const urls = [snapshot.avatarUrl, snapshot.fullBodyReferenceUrl, crop?.sourceUrl].filter((url): url is string => typeof url === "string" && url.length > 0);
  for (const url of urls) {
    const hash = refs[url];
    if (typeof hash !== "string") throw new ModerationError("evidence_unavailable", "Evidence is unavailable. Flag or pass this review.");
    const [asset] = await tx.select({ hash: schema.agentContentAssets.hash }).from(schema.agentContentAssets).where(eq(schema.agentContentAssets.hash, hash));
    if (!asset) throw new ModerationError("evidence_unavailable", "Evidence is unavailable. Flag or pass this review.");
  }
}

export async function decideModerationReview(db: DrizzleDB, userId: string, input: {
  actionId: string; reviewId: string; action: "accept" | "reject"; token: string;
  version: number; previewFingerprint: string; expectedDisposition: "allowed" | "rejected";
  disposition: "allowed" | "rejected"; reason?: string;
  undoActionId?: string;
}) {
  validActionId(input.actionId);
  if (input.reason !== undefined && typeof input.reason !== "string") throw new ModerationError("invalid_reason", "Reason must be text.", 400);
  const reason = input.reason?.trim() || null;
  if (!["accept", "reject"].includes(input.action) || !Number.isSafeInteger(input.version)
    || !["allowed", "rejected"].includes(input.expectedDisposition) || !["allowed", "rejected"].includes(input.disposition)
    || (input.action === "reject" && !reason) || (reason?.length ?? 0) > 2000) {
    throw new ModerationError("invalid_action", "Provide a valid decision and a reason for rejecting a disposition.", 400);
  }
  const hash = sha256StableJson({ ...input, reason });
  let resolvedReviewId:string|null=null;
  const postCommit: {
    transition: { kind: "agent_profile_updated" | "agent_visibility_changed"; agentId: string; ownerUserId: string } | null;
  } = { transition: null };
  const result=await write(db, userId, async (tx, _now, authority) => {
    const prior = await replay(tx, userId, input.actionId, hash);
    if (prior) return prior;
    const [target] = await loadPayloads(tx.select({ review: reviews, revision: revisions }).from(reviews)
      .innerJoin(revisions, eq(revisions.id, reviews.contentRevisionId)).where(eq(reviews.id, input.reviewId)));
    if (!target) throw new ModerationError("review_not_found", "Review not found.", 404);
    checkRoute(target.review.route, authority);
    if (target.revision.userId === userId && !authority.canUndo) throw new ModerationError("self_review", "You cannot review your own submission.", 403);
    if (input.undoActionId) {
      if (!authority.canUndo) throw new ModerationError("moderation_forbidden", "Admin recovery access is required.", 403);
      const [original] = await tx.select().from(actions).where(eq(actions.id, input.undoActionId));
      if (!original || original.reviewId !== input.reviewId || original.kind !== "reject" || original.result.version !== target.review.version
        || original.result.disposition !== input.expectedDisposition || original.result.beforeDisposition !== input.disposition
        || input.action !== "reject" || !reason) throw new ModerationError("undo_conflict", "This decision cannot be undone in its current state.");
    }
    // Match owner mutations: games, then profile. Never lock a profile before a game.
    const candidates = await findWaitingFollowerGames(tx, target.revision.agentProfileId);
    const games = await lockRosterGamesInTransaction(tx, candidates.map(g => g.id));
    await tx.execute(sql`SELECT id FROM agent_profiles WHERE id = ${target.revision.agentProfileId} FOR UPDATE`);
    const [profile] = await tx.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.id, target.revision.agentProfileId));
    if (!profile) throw new ModerationError("profile_unavailable", "The character is unavailable.");
    const currentGames = await findWaitingFollowerGames(tx, profile.id);
    if (currentGames.some(g => !candidates.some(c => c.id === g.id))) throw new ModerationError("roster_conflict", "Game enrollment changed. Refresh the preview.");
    const now = await databaseTime(tx); // Lock waits must not extend an expired lease.
    const currentAuthority = await moderationAuthority(tx, userId);
    checkRoute(target.review.route, currentAuthority);
    if (input.undoActionId && !currentAuthority.canUndo) throw new ModerationError("moderation_forbidden", "Admin recovery access is required.", 403);
    const [claim] = await tx.select().from(claims).where(and(eq(claims.reviewId, input.reviewId), eq(claims.reviewerId, userId), eq(claims.token, input.token), gt(claims.expiresAt, now)));
    if (!claim && !input.undoActionId) throw new ModerationError("lease_expired", "Your claim expired or was reassigned. Refresh before acting.");
    const preview = await readDecisionPreview(tx, userId, input);
    if ((!input.undoActionId && target.review.status !== "pending") || preview.reviewVersion !== input.version || preview.fingerprint !== input.previewFingerprint
      || preview.beforeDisposition !== input.expectedDisposition || preview.afterDisposition !== input.disposition) {
      throw new ModerationError("review_conflict", "The review or character changed. Refresh the preview before deciding.");
    }
    await requireRetainedEvidence(tx, target.revision.snapshot);
    const states = await loadPayloads(tx.select({ revision: revisions, review: reviews }).from(revisions)
      .innerJoin(reviews, eq(reviews.contentRevisionId, revisions.id)).where(eq(revisions.agentProfileId, profile.id)));
    const humanApprovedRevisionIds = await loadHumanApprovedRevisionIds(tx, states);
    const selection = planModerationSelection({ states, targetId: target.revision.id, disposition: input.disposition,
      latestId: profile.latestContentRevisionId, effectiveId: profile.contentRevisionId, humanApprovedRevisionIds });
    const { recovery, effectiveId, content } = await resolveModerationEffect(tx, profile, states, selection);
    for (const state of selection.states) {
      if (!selection.heldIds.includes(state.revision.id)) continue;
      const reopened = state.review.status !== "pending";
      const [held] = await tx.update(reviews).set({ held: true, status: "pending", version: state.review.version + 1,
        cycle: state.review.cycle + (reopened ? 1 : 0) }).where(eq(reviews.id, state.review.id)).returning();
      await tx.delete(claims).where(eq(claims.reviewId, state.review.id));
      await receipt(tx, userId, randomUUID(), hash, reopened ? "dependent_reopen" : "dependent_hold", held!, null, `Dependent on decision ${input.actionId}`);
    }
    const [updated] = await tx.update(reviews).set({ disposition: input.disposition, held: false,
      status: recovery ? "pending" : "resolved", route: recovery ? "escalated" : target.review.route,
      version: target.review.version + 1 }).where(eq(reviews.id, input.reviewId)).returning();
    const [effective] = await tx.update(schema.agentProfiles).set({ ...(effectiveId && content ? content : {}),
      contentRevisionId: effectiveId, moderationVersion: profile.moderationVersion + 1,
      moderationRequired: profile.moderationRequired || input.disposition === "rejected", updatedAt: now,
    }).where(eq(schema.agentProfiles.id, profile.id)).returning();
    if (effectiveId && effectiveId !== profile.contentRevisionId) {
      const selectedRevision = states.find(state => state.revision.id === effectiveId)!.revision;
      const selectedSnapshot = selectedRevision.snapshot;
      await publishContentImages(tx, selectedSnapshot);
      await publishSubmittedVoice(tx,effective!,selectedSnapshot);
      if(profile.avatarUrl!==effective!.avatarUrl)await recordAvatarChange(tx,{userId:profile.userId,agentProfileId:profile.id,source:selectedRevision.avatarChangeSource??"mcp_update",status:"completed",previousAvatarUrl:profile.avatarUrl,newAvatarUrl:effective!.avatarUrl});
      if(selectedSnapshot.modelPreference!==undefined){
        const submittedModelPreference = normalizeModelPreference(selectedSnapshot.modelPreference);
        const publishedModelPreference = await currentPublishedModelPreference(
          tx,
          profile.modelPreference,
          submittedModelPreference,
          selectedRevision.createdAt,
        );
        const publishedAnchor = resolvePublishedModelPreferenceFrontierAnchor({
          savedPreference: profile.modelPreference,
          savedAnchor: profile.modelPreferenceMaxFrontierAnchor,
          submittedPreference: submittedModelPreference,
          publishedPreference: publishedModelPreference,
          snapshotAnchor:
            typeof (selectedSnapshot as Record<string, unknown>).modelPreferenceMaxFrontierAnchor === "number"
              ? ((selectedSnapshot as Record<string, unknown>).modelPreferenceMaxFrontierAnchor as number)
              : undefined,
        });
        await tx.update(schema.agentProfiles).set({
          modelPreference: publishedModelPreference,
          modelPreferenceMaxFrontierAnchor: publishedAnchor,
        }).where(eq(schema.agentProfiles.id,profile.id));
      }
      // Archive controls availability, not which competitive revision describes the profile.
      const activeRevision = await ensureActiveAgentRevisionInTransaction(tx, { profile: effective!, effectiveRuntimeSnapshot: resolveFreeTrackEffectiveRuntimeSnapshot(effective!), trigger: "moderation" });
      for (const game of games) {
        const [competition] = await tx.select({ id: schema.championshipMatchAttempts.gameId }).from(schema.championshipMatchAttempts).where(eq(schema.championshipMatchAttempts.gameId, game.id));
        if (!competition && !profile.archivedAt && game.status === "waiting" && !game.startedAt) await reconcileOwnedProfileSeatsInLockedGame(tx, { game, userId: profile.userId, agentProfileId: profile.id });
      }
      const [published]=await tx.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.id,profile.id));
      resolvedReviewId=await finalizePublishedLearning(tx,profile,published!,effectiveId,selectedSnapshot,{...await describeAgentMutationReceipt(tx,published!,activeRevision),publication:"published",contentRevisionId:effectiveId,moderationRecordId:updated!.id});
    }
    await tx.delete(claims).where(eq(claims.reviewId, input.reviewId));
    const result = { reviewId: updated!.id, version: updated!.version, cycle: updated!.cycle, route: updated!.route,
      flagged: updated!.flagged, claim: null, beforeDisposition: target.review.disposition, disposition: input.disposition,
      beforeRevisionId: profile.contentRevisionId, afterRevisionId: profile.archivedAt ? null : effectiveId, profileVersion: profile.moderationVersion + 1,
      heldRevisionIds: selection.heldIds, recovery, historicalMediaUnchanged: true, undoActionId: input.undoActionId ?? null };
    await tx.insert(actions).values({ id: input.actionId, actorId: userId, reviewId: input.reviewId, kind: input.undoActionId ? "undo" : input.action,
      cycle: updated!.cycle, requestHash: hash, reason, result });
    postCommit.transition = {
      kind: result.afterRevisionId === null ? "agent_visibility_changed" : "agent_profile_updated",
      agentId: profile.id,
      ownerUserId: profile.userId,
    };
    await syncModerationPendingCountBestEffort(tx);
    await syncUserShellAfterProfileMutationBestEffort(tx, profile.userId);
    return result;
  });
  if(resolvedReviewId)abortActiveOwnerLearningReview(resolvedReviewId);
  if (postCommit.transition) {
    const derivedPortrait =
      postCommit.transition.kind === "agent_profile_updated"
        ? await deriveTransparentAvatarForAcceptedProfile(db, postCommit.transition.agentId)
        : false;
    await refreshPublicProjectionsBestEffort(db, postCommit.transition);
    if (derivedPortrait && postCommit.transition.kind === "agent_profile_updated") {
      await refreshWaitingGamesForAgents(db, [postCommit.transition.agentId]);
    }
  }
  return result;
}

/** Explicit recovery starts another review cycle; ordinary readers cannot reopen history. */
export async function reopenModerationReview(db: DrizzleDB, userId: string, input: {
  actionId: string; reviewId: string; version: number; reason: string;
}) {
  validActionId(input.actionId);
  if (typeof input.reason !== "string") throw new ModerationError("invalid_reason", "Reason must be text.", 400);
  const reason = input.reason.trim();
  if (!reason || reason.length > 2000 || !Number.isSafeInteger(input.version)) throw new ModerationError("invalid_action", "Provide a reason and current review version.", 400);
  const hash = sha256StableJson({ ...input, reason, kind: "reopen" });
  return write(db, userId, async (tx, now, authority) => {
    if (!authority.canUndo) throw new ModerationError("moderation_forbidden", "Admin recovery access is required.", 403);
    const prior = await replay(tx, userId, input.actionId, hash);
    if (prior) return prior;
    const [target] = await loadPayloads(tx.select({ review: reviews, revision: revisions }).from(reviews)
      .innerJoin(revisions, eq(revisions.id, reviews.contentRevisionId)).where(eq(reviews.id, input.reviewId)));
    if (!target) throw new ModerationError("review_not_found", "Review not found.", 404);
    if (target.review.version !== input.version || !["resolved", "superseded"].includes(target.review.status)) throw new ModerationError("review_conflict", "Only unchanged closed work can be reopened.");
    await tx.execute(sql`SELECT id FROM agent_profiles WHERE id = ${target.revision.agentProfileId} FOR UPDATE`);
    if (!(await moderationAuthority(tx, userId)).canUndo) throw new ModerationError("moderation_forbidden", "Admin recovery access is required.", 403);
    const [review] = await tx.update(reviews).set({ status: "pending", cycle: target.review.cycle + 1, version: target.review.version + 1 })
      .where(eq(reviews.id, input.reviewId)).returning();
    await tx.update(schema.agentProfiles).set({ moderationVersion: sql`${schema.agentProfiles.moderationVersion} + 1`, updatedAt: now })
      .where(eq(schema.agentProfiles.id, target.revision.agentProfileId));
    await tx.delete(claims).where(eq(claims.reviewId, input.reviewId));
    await syncModerationPendingCountBestEffort(tx);
    return receipt(tx, userId, input.actionId, hash, "reopen", review!, null, reason);
  });
}

/** An actor may recover their own committed response after network loss, never another actor's lease. */
export async function readModerationReceipt(db: DrizzleDB, userId: string, actionId: string) {
  const authority = await moderationAuthority(db, userId);
  const [action] = await db.select().from(actions).where(and(eq(actions.id, actionId), eq(actions.actorId, userId)));
  if (!action) throw new ModerationError("receipt_not_found", "Receipt not found.", 404);
  const [review] = await db.select().from(reviews).where(eq(reviews.id, action.reviewId));
  if (!review) throw new ModerationError("review_not_found", "Review not found.", 404);
  if (action.kind === "pass" && review.route === "escalated" && !authority.canEscalateReview) return { reviewId: review.id, kind: "pass", recorded: true };
  checkRoute(review.route, authority);
  return { reviewId: review.id, kind: action.kind, recorded: true, result: action.result };
}

/** Minimal admin recovery inventory; no claim tokens or arbitrary audit JSON. */
export async function listModerationRecovery(db: DrizzleDB, userId: string, offset = 0) {
  if (!(await moderationAuthority(db, userId)).canUndo) throw new ModerationError("moderation_forbidden", "Admin recovery access is required.", 403);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) throw new ModerationError("invalid_input", "Invalid offset.", 400);
  const resolved = await loadPayloads(db.select({ id: reviews.id, version: reviews.version, disposition: reviews.disposition, status: reviews.status,
    createdAt: reviews.createdAt, snapshot: revisions.snapshot, profileId: revisions.agentProfileId })
    .from(reviews).innerJoin(revisions, eq(revisions.id, reviews.contentRevisionId)).where(inArray(reviews.status, ["resolved", "superseded"]))
    .orderBy(desc(reviews.createdAt), desc(reviews.id)).limit(26).offset(offset));
  const archived = await db.select({ id: schema.agentProfiles.id, name: schema.agentProfiles.name, version: schema.agentProfiles.moderationVersion,
    archivedAt: schema.agentProfiles.archivedAt }).from(schema.agentProfiles).where(sql`${schema.agentProfiles.archivedAt} IS NOT NULL`)
    .orderBy(desc(schema.agentProfiles.archivedAt), desc(schema.agentProfiles.id)).limit(26).offset(offset);
  return { resolved: resolved.slice(0, 25).map(({ snapshot, ...row }) => ({ ...row, name: typeof snapshot.name === "string" ? snapshot.name : "Agent" })), archived: archived.slice(0, 25), nextOffset: resolved.length > 25 || archived.length > 25 ? offset + 25 : null };
}

/** Admin-only cleanup: resolve pre-AI legacy unscreened reviews that are already live/allowed, unflagged, and unheld. */
export async function bulkApproveLegacyModerationQueue(db: DrizzleDB, userId: string, reason = "Bulk cleared pre-AI allowed legacy queue") {
  const trimmedReason = reason.trim() || "Bulk cleared pre-AI allowed legacy queue";
  if (trimmedReason.length > 2000) throw new ModerationError("invalid_reason", "Reason must be at most 2000 characters.", 400);
  return write(db, userId, async (tx, _now, authority) => {
    if (!authority.canUndo) throw new ModerationError("moderation_forbidden", "Admin access is required.", 403);
    const hasCurrentScreening = tx.select({ id: schema.agentScreenings.id }).from(schema.agentScreenings)
      .where(and(eq(schema.agentScreenings.contentRevisionId, reviews.contentRevisionId), eq(schema.agentScreenings.policyVersion, SCREENING_POLICY_VERSION)));
    const targets = await tx.select().from(reviews).where(and(
      eq(reviews.route, "ordinary"),
      eq(reviews.status, "pending"),
      eq(reviews.disposition, "allowed"),
      eq(reviews.held, false),
      eq(reviews.flagged, false),
      not(exists(hasCurrentScreening)),
    )).for("update");
    if (targets.length === 0) return { clearedCount: 0 };
    const targetIds = targets.map(item => item.id);
    await tx.delete(claims).where(inArray(claims.reviewId, targetIds));
    for (const target of targets) {
      const [updated] = await tx.update(reviews)
        .set({ status: "resolved", version: target.version + 1 })
        .where(eq(reviews.id, target.id))
        .returning();
      const actionId = randomUUID();
      const requestHash = sha256StableJson({ kind: "bulk_approve_legacy", reviewId: target.id, version: target.version, actionId });
      await tx.insert(actions).values({
        id: actionId,
        actorId: userId,
        reviewId: target.id,
        kind: "accept",
        cycle: updated!.cycle,
        requestHash,
        reason: trimmedReason,
        result: {
          reviewId: updated!.id,
          version: updated!.version,
          cycle: updated!.cycle,
          route: updated!.route,
          flagged: updated!.flagged,
          claim: null,
          beforeDisposition: "allowed",
          disposition: "allowed",
          bulkLegacyClear: true,
        },
      });
    }
    await syncModerationPendingCountBestEffort(tx);
    return { clearedCount: targets.length };
  });
}

export async function hasModerationAccess(db: Reader, userId: string): Promise<boolean> {
  try { await moderationAuthority(db, userId); return true; }
  catch (error) { if (error instanceof ModerationError && error.status === 403) return false; throw error; }
}
