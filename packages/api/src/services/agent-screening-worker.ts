import { operationalError } from "@influence/engine/operational-errors";
import { AwsOidcAuthError } from "@influence/engine/aws-oidc-auth";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import sharp from "sharp";
import { schema, type DrizzleDB } from "../db/index.js";
import { loadPayloads, payloadHash, readJson, storeJson } from "./payload-storage.js";
import { prepareOwnerLearningDurableValue } from "./owner-learning-failure-evidence.js";
import { sha256StableJson } from "./stable-hash.js";
import { SCREENING_POLICY_VERSION, validateScreeningRecommendation, type PriorModeratorDecision } from "./agent-screening-policy.js";
import { publishScreenedAgent, reconcileScreenedAgents } from "./agent-screening-publication.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";
import { buildScreeningRequest, decodeScreeningResponse, safeScreeningErrorCode, safeScreeningHttpStatus, ScreeningFailure, type ScreeningImage, type ScreeningProvider, type ScreeningResponse, type ScreeningStage } from "./agent-screening-provider.js";
import { resolveUserProviderSafetyId } from "./provider-safety-id.js";

const jobs = schema.agentScreenings, attempts = schema.agentScreeningAttempts;
type Job = typeof jobs.$inferSelect;
const liveLease = (job: Job) => and(eq(jobs.id, job.id), eq(jobs.owner, job.owner!), eq(jobs.status, "running"), sql`${jobs.leaseUntil} > now()`);

export async function claimAgentScreening(db: DrizzleDB): Promise<Job | null> {
  return db.transaction(async tx => {
    const [job] = await tx.select().from(jobs).where(and(eq(jobs.policyVersion, SCREENING_POLICY_VERSION), or(
      eq(jobs.status, "pending"), and(eq(jobs.status, "running"), sql`${jobs.leaseUntil} < now()`),
    ))).orderBy(asc(jobs.createdAt), asc(jobs.id)).limit(1).for("update", { skipLocked: true });
    if (!job) return null;
    const [claimed] = await tx.update(jobs).set({ status: "running", owner: randomUUID(), leaseUntil: sql`now() + interval '5 minutes'` })
      .where(eq(jobs.id, job.id)).returning();
    return claimed!;
  });
}
async function assertLease(db: DrizzleDB, job: Job, signal: AbortSignal) {
  signal.throwIfAborted();
  const [row] = await db.select({ id: jobs.id }).from(jobs).where(liveLease(job));
  if (!row) throw new ScreeningFailure("lease_lost");
}
function sanitized(value: unknown) {
  // Reuse credential-only redaction, retaining content, usage and native reasoning.
  return JSON.parse(prepareOwnerLearningDurableValue(value).body) as Record<string, unknown>;
}
function retainedResponse(envelope: Record<string, unknown>): ScreeningResponse {
  const evidence = envelope.evidence as (Partial<ScreeningResponse> & {
    errorKind?: unknown;
    errorStatus?: unknown;
    errorCode?: unknown;
  }) | undefined;
  if (!evidence || typeof evidence.status !== "number" || typeof evidence.body !== "string") {
    const httpStatus = safeScreeningHttpStatus(evidence?.errorStatus);
    const providerCode = safeScreeningErrorCode(evidence?.errorCode);
    if (evidence?.errorKind === "provider_auth") {
      throw new ScreeningFailure("provider_auth_failed", false, httpStatus, providerCode);
    }
    throw new ScreeningFailure("transport_uncertain", false, httpStatus, providerCode);
  }
  return { status: evidence.status, body: evidence.body };
}

class PreDispatchScreeningRequeue extends Error {
  constructor() {
    super("pre_dispatch_requeued");
  }
}

type StageExecutionOptions = {
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  attemptTimeoutMs?: number;
};

function defaultBackoffSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new ScreeningFailure("interrupted"));
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new ScreeningFailure("interrupted")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function releaseUnusedAttempt(db: DrizzleDB, job: Job, attemptId: string, requeueJob: boolean): Promise<boolean> {
  return db.transaction(async tx => {
    await tx.delete(attempts).where(and(eq(attempts.id, attemptId), isNull(attempts.response), isNull(attempts.outcome)));
    if (!requeueJob) return false;
    const released = await tx.update(jobs)
      .set({ status: "pending", owner: null, leaseUntil: null })
      .where(liveLease(job))
      .returning({ id: jobs.id });
    return released.length > 0;
  });
}

async function runStage(db: DrizzleDB, job: Job, stage: ScreeningStage, request: Record<string, unknown>, snapshot: Record<string, unknown>, hashes: string[], provider: ScreeningProvider, signal: AbortSignal, stageOptions: StageExecutionOptions = {}) {
  // Accepted stages are reused after restart. Unknown dispatches never spend again automatically.
  let [attempt] = await db.select().from(attempts).where(and(eq(attempts.screeningId, job.id), eq(attempts.stage, stage)))
    .orderBy(desc(attempts.ordinal)).limit(1);
  const sleep = stageOptions.sleep ?? defaultBackoffSleep;
  const attemptTimeoutMs = stageOptions.attemptTimeoutMs ?? 90_000;
  for (;;) {
    await assertLease(db, job, signal);
    if (!attempt || attempt.outcome === "retryable") {
      const ordinal = (attempt?.ordinal ?? 0) + 1;
      if (ordinal > 3) throw new ScreeningFailure("retries_exhausted");
      if (ordinal > 1) {
        await sleep(1000 * 2 ** (ordinal - 2), signal);
        if (signal.aborted) throw new ScreeningFailure("interrupted");
      }
      const requestObject = await storeJson(sanitized(request));
      await db.transaction(async tx => {
        const [owned] = await tx.select({ id: jobs.id }).from(jobs).where(liveLease(job)).for("update");
        if (!owned || signal.aborted) throw new ScreeningFailure("lease_lost");
        [attempt] = await tx.insert(attempts).values({ id: randomUUID(), screeningId: job.id, stage, ordinal, request: requestObject }).returning();
      });
      try {
        await assertLease(db, job, signal);
      } catch (error) {
        const requeued = await releaseUnusedAttempt(db, job, attempt!.id, signal.aborted);
        if (requeued) throw new PreDispatchScreeningRequeue();
        throw error;
      }
      const deadlineSignal = AbortSignal.timeout(attemptTimeoutMs);
      let response: ScreeningResponse;
      try {
        response = await provider.invoke(stage, request, AbortSignal.any([signal, deadlineSignal]));
      } catch (error) {
        if (error instanceof AwsOidcAuthError) {
          if (error.aborted) {
            if (error.beforeProviderDispatch === true && signal.aborted && !deadlineSignal.aborted) {
              const requeued = await releaseUnusedAttempt(db, job, attempt!.id, true);
              if (requeued) throw new PreDispatchScreeningRequeue();
              throw new ScreeningFailure("lease_lost");
            }
            if (error.beforeProviderDispatch === true && deadlineSignal.aborted) {
              const evidence = await storeJson(sanitized({
                transportError: "Provider authentication timed out",
                errorKind: "provider_auth",
                errorStatus: null,
                errorCode: "timeout",
              }));
              await db.update(attempts).set({ response: evidence, outcome: "failed" }).where(and(eq(attempts.id, attempt!.id), isNull(attempts.response)));
              throw new ScreeningFailure("provider_auth_failed", false, null, "timeout");
            }
            const evidence = await storeJson(sanitized({ transportError: "Provider authentication aborted" }));
            await db.update(attempts).set({ response: evidence, outcome: "failed" }).where(and(eq(attempts.id, attempt!.id), isNull(attempts.response)));
            throw new ScreeningFailure("transport_uncertain");
          }
          const errorStatus = safeScreeningHttpStatus(error.status);
          const errorCode = safeScreeningErrorCode(error.code) ?? safeScreeningErrorCode(error.errorKind);
          const evidence = await storeJson(sanitized({
            transportError: "Provider authentication failed",
            errorKind: "provider_auth",
            errorStatus,
            errorCode,
          }));
          await db.update(attempts).set({ response: evidence, outcome: "failed" }).where(and(eq(attempts.id, attempt!.id), isNull(attempts.response)));
          throw new ScreeningFailure("provider_auth_failed", false, errorStatus, errorCode);
        }
        // Persist uncertainty before stopping; even a timeout may have incurred usage.
        const evidence = await storeJson(sanitized({ transportError: "Transport failed" }));
        await db.update(attempts).set({ response: evidence, outcome: "failed" }).where(and(eq(attempts.id, attempt!.id), isNull(attempts.response)));
        throw new ScreeningFailure("transport_uncertain");
      }
      // A storage failure stops the entire job before another call. Late evidence may be
      // appended to this attempt, but only the current lease can publish the assessment.
      const responseObject = await storeJson(sanitized(response));
      await db.update(attempts).set({ response: responseObject }).where(and(eq(attempts.id, attempt!.id), isNull(attempts.response)));
      attempt = { ...attempt!, response: responseObject };
    }
    if (!attempt.response) throw new ScreeningFailure("interrupted_dispatch");
    // Decode retained refusals again on recovery so the distinct fallback stage resumes.
    let value: ReturnType<typeof decodeScreeningResponse>;
    try {
      value = decodeScreeningResponse(stage, retainedResponse(await readJson(attempt.response)), snapshot, hashes);
    } catch (error) {
      if (!(error instanceof ScreeningFailure)) throw error;
      const outcome = error.retryable ? "retryable" as const : "failed" as const;
      await db.update(attempts).set({ outcome }).where(and(eq(attempts.id, attempt.id), isNull(attempts.outcome)));
      if (!error.retryable || attempt.ordinal >= 3) throw error;
      attempt = { ...attempt, outcome };
      continue;
    }
    // Losing a worker lease is not a provider failure. Leave the saved response
    // available for its successor instead of poisoning the attempt's outcome.
    await assertLease(db, job, signal);
    await db.update(attempts).set({ outcome: "accepted" }).where(and(eq(attempts.id, attempt.id), isNull(attempts.outcome)));
    return value;
  }
}

function extractFullBodyImageHash(snapshot: Record<string, unknown>): string | null {
  const reference = snapshot.fullBodyReferenceUrl;
  const assets = snapshot.assets;
  if (typeof reference !== "string" || !reference.trim() || !assets || typeof assets !== "object" || Array.isArray(assets)) {
    return null;
  }
  const hash = (assets as Record<string, unknown>)[reference];
  return typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash) ? hash : null;
}

const MAX_PRIOR_MODERATOR_DECISIONS = 5;

async function loadAgentScreeningHistory(
  db: DrizzleDB,
  revision: { id: string; agentProfileId: string },
  currentImageHash: string | null,
): Promise<{ skipImageModeration: boolean; priorModeratorDecisions: PriorModeratorDecision[] }> {
  const peerRows = await loadPayloads(
    db
      .select({
        revisionId: schema.agentContentRevisions.id,
        snapshot: schema.agentContentRevisions.snapshot,
        reviewId: schema.agentModerationReviews.id,
        reviewStatus: schema.agentModerationReviews.status,
        reviewDisposition: schema.agentModerationReviews.disposition,
        reviewHeld: schema.agentModerationReviews.held,
        reviewCycle: schema.agentModerationReviews.cycle,
        reviewVersion: schema.agentModerationReviews.version,
        screeningStatus: schema.agentScreenings.status,
        screeningRecommendation: schema.agentScreenings.recommendation,
        screeningResult: schema.agentScreenings.result,
      })
      .from(schema.agentContentRevisions)
      .leftJoin(
        schema.agentModerationReviews,
        eq(schema.agentModerationReviews.contentRevisionId, schema.agentContentRevisions.id),
      )
      .leftJoin(
        schema.agentScreenings,
        and(
          eq(schema.agentScreenings.contentRevisionId, schema.agentContentRevisions.id),
          eq(schema.agentScreenings.policyVersion, SCREENING_POLICY_VERSION),
        ),
      )
      .where(
        and(
          eq(schema.agentContentRevisions.agentProfileId, revision.agentProfileId),
          ne(schema.agentContentRevisions.id, revision.id),
        ),
      )
      .orderBy(desc(schema.agentContentRevisions.createdAt), desc(schema.agentContentRevisions.id))
      .limit(50),
  );
  if (peerRows.length === 0) {
    return { skipImageModeration: false, priorModeratorDecisions: [] };
  }

  const peerByReviewId = new Map<string, (typeof peerRows)[number]>();
  const reviewIds: string[] = [];
  for (const peer of peerRows) {
    if (peer.reviewId) {
      peerByReviewId.set(peer.reviewId, peer);
      reviewIds.push(peer.reviewId);
    }
  }

  const rawActions = reviewIds.length > 0
    ? await db
        .select({
          reviewId: schema.moderationActions.reviewId,
          kind: schema.moderationActions.kind,
          cycle: schema.moderationActions.cycle,
          reason: schema.moderationActions.reason,
          result: schema.moderationActions.result,
          createdAt: schema.moderationActions.createdAt,
        })
        .from(schema.moderationActions)
        .where(
          and(
            inArray(schema.moderationActions.reviewId, reviewIds),
            inArray(schema.moderationActions.kind, ["accept", "reject", "undo"]),
          ),
        )
        .orderBy(desc(schema.moderationActions.createdAt), desc(schema.moderationActions.id))
        .limit(50)
    : [];

  const individualActions = rawActions.filter(
    (action) =>
      action.result.bulkLegacyClear !== true
      && (action.result.disposition === "allowed" || action.result.disposition === "rejected"),
  );

  let imageClearedBefore = false;
  let imageRejectedBefore = false;
  if (currentImageHash) {
    for (const peer of peerRows) {
      const peerHash = extractFullBodyImageHash(peer.snapshot);
      if (peerHash !== currentImageHash) continue;
      if (peer.reviewDisposition === "rejected") {
        imageRejectedBefore = true;
        continue;
      }
      const peerLiveAllowed =
        peer.reviewStatus === "resolved"
        && peer.reviewDisposition === "allowed"
        && peer.reviewHeld === false;
      if (!peerLiveAllowed) continue;
      const peerHumanApproved = Boolean(
        peer.reviewId
        && individualActions.some(
          (action) =>
            action.reviewId === peer.reviewId
            && action.cycle === peer.reviewCycle
            && action.result.version === peer.reviewVersion
            && action.result.disposition === "allowed",
        ),
      );
      const peerAutoCleared =
        peer.screeningStatus === "completed"
        && peer.screeningRecommendation === "no_concern";
      if (peerHumanApproved || peerAutoCleared) {
        imageClearedBefore = true;
      }
    }
  }

  // Hydrate any historical-policy screening results for revisions that have human decisions.
  const fallbackRevisionIds = [
    ...new Set(
      individualActions
        .map((action) => peerByReviewId.get(action.reviewId))
        .filter((peer): peer is (typeof peerRows)[number] => Boolean(peer && !peer.screeningResult))
        .map((peer) => peer.revisionId),
    ),
  ];
  const fallbackResultByRevisionId = new Map<string, NonNullable<(typeof peerRows)[number]["screeningResult"]>>();
  if (fallbackRevisionIds.length > 0) {
    const fallbackRows = await loadPayloads(
      db
        .select({
          contentRevisionId: schema.agentScreenings.contentRevisionId,
          result: schema.agentScreenings.result,
        })
        .from(schema.agentScreenings)
        .where(inArray(schema.agentScreenings.contentRevisionId, fallbackRevisionIds))
        .orderBy(desc(schema.agentScreenings.createdAt), desc(schema.agentScreenings.id)),
    );
    for (const row of fallbackRows) {
      if (row.result && !fallbackResultByRevisionId.has(row.contentRevisionId)) {
        fallbackResultByRevisionId.set(row.contentRevisionId, row.result);
      }
    }
  }

  const priorDecisionsNewestFirst: PriorModeratorDecision[] = [];
  for (const action of individualActions) {
    if (priorDecisionsNewestFirst.length >= MAX_PRIOR_MODERATOR_DECISIONS) break;
    const peer = peerByReviewId.get(action.reviewId);
    const screeningResult = peer?.screeningResult ?? (peer ? fallbackResultByRevisionId.get(peer.revisionId) ?? null : null);
    const decision = action.result.disposition as "allowed" | "rejected";
    const comment = action.reason?.trim() ? action.reason.trim().slice(0, 400) : null;
    const priorFindings = (screeningResult?.findings ?? []).slice(0, 5).map((finding) => ({
      category: finding.category,
      source: finding.source,
      field: finding.field,
      explanation: finding.explanation.slice(0, 300),
    }));
    if (!comment && decision !== "rejected" && priorFindings.length === 0) continue;
    priorDecisionsNewestFirst.push({
      decision,
      decidedAt: action.createdAt,
      moderatorComment: comment,
      priorFlaggedSummary: screeningResult?.summary ? screeningResult.summary.slice(0, 400) : null,
      priorFindings,
    });
  }

  return {
    skipImageModeration: imageClearedBefore && !imageRejectedBefore,
    priorModeratorDecisions: priorDecisionsNewestFirst.reverse(),
  };
}

export async function executeAgentScreening(
  db: DrizzleDB,
  job: Job,
  provider: ScreeningProvider,
  signal: AbortSignal = new AbortController().signal,
  options: { publish?: typeof publishScreenedAgent; sleep?: StageExecutionOptions["sleep"]; attemptTimeoutMs?: number } = {},
) {
  let finished = false;
  try {
    const [revision] = await loadPayloads(db.select().from(schema.agentContentRevisions).where(eq(schema.agentContentRevisions.id, job.contentRevisionId)));
    if (!revision) throw new ScreeningFailure("evidence_unavailable");
    if (sha256StableJson(revision.snapshot) !== revision.fingerprint) throw new ScreeningFailure("snapshot_integrity");
    const rawAssets = revision.snapshot.assets;
    if (!rawAssets || typeof rawAssets !== "object" || Array.isArray(rawAssets)) throw new ScreeningFailure("invalid_assets");
    // Screen the full-body source only; the headshot is a crop, not another input.
    // Profiles without a full-body reference receive text-only screening.
    const reference = revision.snapshot.fullBodyReferenceUrl;
    if (reference != null && (typeof reference !== "string" || !reference.trim())) throw new ScreeningFailure("invalid_assets");
    let imageHash: string | null = null;
    let imageBytes: Buffer | null = null;
    if (typeof reference === "string") {
      const hash = (rawAssets as Record<string, unknown>)[reference];
      if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new ScreeningFailure("invalid_assets");
      const [asset] = await loadPayloads(db.select().from(schema.agentContentAssets).where(eq(schema.agentContentAssets.hash, hash)));
      if (!asset || payloadHash(asset.bytes) !== hash) throw new ScreeningFailure("image_integrity");
      imageHash = hash;
      imageBytes = asset.bytes;
    }
    const history = await loadAgentScreeningHistory(db, revision, imageHash);
    const hashes: string[] = [];
    let image: ScreeningImage | null = null;
    if (imageHash && imageBytes && !history.skipImageModeration) {
      // Normalize retained pixels; never fetch mutable URLs or give providers storage credentials.
      const pixels = await sharp(imageBytes).rotate().png().toBuffer();
      image = { hash: imageHash, dataUrl: `data:image/png;base64,${pixels.toString("base64")}` };
      hashes.push(imageHash);
    }
    const ownerSafetyId = await resolveUserProviderSafetyId(db, revision.userId);
    let safety: unknown = null;
    let assessed: ReturnType<typeof decodeScreeningResponse>;
    let refused = false;
    const stageOptions: StageExecutionOptions = {
      ...(options.sleep ? { sleep: options.sleep } : {}),
      ...(options.attemptTimeoutMs !== undefined ? { attemptTimeoutMs: options.attemptTimeoutMs } : {}),
    };
    try {
      safety = await runStage(db, job, "moderation", buildScreeningRequest("moderation", revision.snapshot, image, undefined, ownerSafetyId), revision.snapshot, hashes, provider, signal, stageOptions);
      assessed = await runStage(db, job, "luna", buildScreeningRequest("luna", revision.snapshot, image, safety, ownerSafetyId, history.priorModeratorDecisions), revision.snapshot, hashes, provider, signal, stageOptions);
    } catch (error) {
      if (!(error instanceof ScreeningFailure) || error.code !== "refusal") throw error;
      refused = true;
      // A refusal requires human review even when the collusion-only assessment succeeds.
      await db.update(jobs).set({ recommendation: "review" }).where(liveLease(job));
      assessed = await runStage(db, job, "luna_collusion", buildScreeningRequest("luna_collusion", revision.snapshot, null, safety, ownerSafetyId, history.priorModeratorDecisions), revision.snapshot, [], provider, signal, stageOptions);
    }
    const result = validateScreeningRecommendation(assessed, revision.snapshot, refused ? [] : hashes);
    const stored = await storeJson(result);
    const safetyFlagged = safety !== null && typeof safety === "object" && "results" in safety
      && Array.isArray(safety.results) && safety.results.some((entry: unknown) => entry !== null && typeof entry === "object" && "flagged" in entry && entry.flagged === true);
    const completedRows = await db.update(jobs).set({ status: "completed", recommendation: refused || safetyFlagged ? "review" : result.recommendation, result: stored, finishedAt: sql`now()`, owner: null, leaseUntil: null, failureCode: null }).where(liveLease(job)).returning({ id: jobs.id });
    finished = completedRows.length > 0;
  } catch (error) {
    if (error instanceof PreDispatchScreeningRequeue) {
      console.warn("[agent-screening] Requeued after pre-dispatch cancellation", { screeningId: job.id });
      return;
    }
    const failureCode = error instanceof ScreeningFailure ? error.code : "evidence_or_execution_failed";
    const httpStatus = error instanceof ScreeningFailure ? safeScreeningHttpStatus(error.httpStatus) : null;
    const providerCode = error instanceof ScreeningFailure ? safeScreeningErrorCode(error.providerCode) : null;
    await db.update(jobs).set({ status: "incomplete", failureCode, finishedAt: sql`now()`, owner: null, leaseUntil: null }).where(liveLease(job));
    console.warn("[agent-screening] Assessment incomplete", {
      screeningId: job.id,
      failureCode,
      ...(httpStatus !== null ? { httpStatus } : {}),
      ...(providerCode !== null ? { providerCode } : {}),
      ...(!(error instanceof ScreeningFailure)
        ? { errorName: error instanceof Error && error.name ? error.name : "UnknownError" }
        : {}),
    });
    return;
  }

  if (finished) {
    const publish = options.publish ?? publishScreenedAgent;
    try {
      await publish(db, job.contentRevisionId);
    } catch (error) {
      await db
        .update(jobs)
        .set({
          failureCode: sql`coalesce(${jobs.failureCode}, 'publication_failed')`,
        })
        .where(eq(jobs.id, job.id));
      fireAndForgetAsyncJob("agent_screening", job.contentRevisionId, {
        delaySeconds: 15,
      });
      throw error;
    }
  }
}

export function startAgentScreeningWorker(db: DrizzleDB, provider: ScreeningProvider, canClaim: () => boolean) {
  let stopped = false, running: Promise<void> | null = null;
  let controller: AbortController | null = null;
  const tick = () => {
    if (stopped || running || !canClaim()) return;
    running = (async () => {
      await reconcileScreenedAgents(db);
      const job = await claimAgentScreening(db);
      if (!job) return;
      if (stopped || !canClaim()) {
        await db.update(jobs).set({ status: "pending", owner: null, leaseUntil: null }).where(liveLease(job)); return;
      }
      const current = new AbortController(); controller = current;
      const heartbeat = setInterval(() => {
        if (!canClaim()) { current.abort(); return; }
        void db.update(jobs).set({ leaseUntil: sql`now() + interval '5 minutes'` }).where(liveLease(job)).returning({ id: jobs.id })
          .then(rows => { if (!rows.length) current.abort(); })
          .catch(() => current.abort());
      }, 15_000);
      try { await executeAgentScreening(db, job, provider, current.signal); }
      finally { clearInterval(heartbeat); controller = null; }
    })().catch(error => console.error("[worker-error]", operationalError("agent-screening-worker", "screening_iteration_failed", "The screening worker iteration failed.", error))).finally(() => { running = null; });
  };
  const timer = setInterval(tick, 3000); timer.unref(); tick();
  return { async stop() { stopped = true; clearInterval(timer); controller?.abort(); await running; } };
}
