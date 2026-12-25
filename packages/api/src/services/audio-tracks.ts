import { reserveLocalTaskAudio } from "@influence/engine";
import type { ProductionAudience } from "@influence/engine/production-moments";
import type {
  AudioClipTakeDirectionMeta,
  SparseAudioGenerateResponse,
  StudioAudioCoverage,
} from "@influence/engine/production-studio-contracts";
import { GOOGLE_TTS_MODEL, type VoiceProvider } from "@influence/engine/voice-catalog";
import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { readAudioSource, audioRecipe, audioSourceHash, type AudioSourceLine } from "./audio-source.js";
import { previewGameVoices, persistGameVoiceDefaults } from "./audio-voices.js";
import { mapPayloadBatch, readJson, storeJson, storeBinary, readPayload } from "./payload-storage.js";
import { sha256StableJson } from "./stable-hash.js";
import {
  audioCharacters,
  audioProviderReportsDispatch,
  estimateAudioClipRetryBudgetUsd,
  estimateAudioClipUsd,
  estimateAudioLinesUsd,
  GEMINI_AUDIO_DELIVERY_MODES,
  generateClipAudio,
  isGeminiAudioDeliveryMode,
  measureAudio,
  resolveGeminiAttemptTier,
  transcodeAudioToMp3,
  AudioProviderFailure,
  InvalidAudioArtifactError,
  type AudioProvider,
  type GeminiAudioDeliveryMode,
} from "./audio-provider.js";
import {
  buildGeminiBatchJsonlLine,
  createGeminiBatchClient,
  extractGeminiBatchResponseAudio,
  nextBatchPollDelaySeconds,
  type GeminiAudioBatchState,
  type GeminiBatchClient,
  type GeminiBatchStatusResult,
} from "./audio-gemini-batch.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import {
  syncAudioTrackOwnerProductionTasksBestEffort,
  syncUserProductionTasksBestEffort,
} from "./shell-state-sync.js";
import {
  audioTrackHoldKey,
  computeFixedAudioUpgradeMillicredits,
  estimateAudioClipsQuote,
  findActiveCreditHoldForTarget,
  releaseCreditHold,
  reserveCreditHold,
  settleCreditHold,
  type CreditMeteringDb,
  type CreditMeteringTx,
} from "./credit-metering.js";
import { StudioInputError } from "./production-export-selection.js";

const tracks = schema.gameAudioTracks, clips = schema.gameAudioClips, versions = schema.gameAudioVersions;
export class AudioTrackConflict extends Error {}

export function estimateAudioAttemptCostMicrousd(
  characters: number,
  provider: VoiceProvider,
  serviceTier?: "flex" | "standard" | "batch" | null,
): number {
  if (characters <= 0) return 0;
  const deliveryMode: GeminiAudioDeliveryMode =
    serviceTier === "standard" ? "standard" : serviceTier === "batch" ? "batch" : "flex";
  return Math.ceil(estimateAudioClipUsd(characters, provider, deliveryMode) * 1_000_000);
}

async function finalizeAudioTrackMetering(
  tx: CreditMeteringTx,
  trackId: string,
  outcome: "ready" | "failed",
): Promise<void> {
  const activeHold = await findActiveCreditHoldForTarget(tx, "audio_track", trackId);
  if (!activeHold) return;
  const [agg] = await tx
    .select({
      totalCost: sql<string | null>`SUM(${schema.gameAudioAttempts.costMicrousd})::bigint`,
      pricedCount: sql<number>`COUNT(${schema.gameAudioAttempts.costMicrousd})::int`,
      billedAttemptCount: sql<number>`COUNT(*) FILTER (WHERE ${schema.gameAudioAttempts.billableCharacters} > 0)::int`,
      attemptCount: sql<number>`COUNT(*)::int`,
    })
    .from(schema.gameAudioAttempts)
    .innerJoin(clips, eq(clips.id, schema.gameAudioAttempts.clipId))
    .where(
      and(
        eq(clips.trackId, trackId),
        gte(schema.gameAudioAttempts.createdAt, activeHold.createdAt),
        sql`NOT EXISTS (SELECT 1 FROM audio_clip_retake_jobs rj WHERE rj.id = ${schema.gameAudioAttempts.leaseId})`,
      ),
    );
  const attemptCount = agg?.attemptCount ?? 0;
  const billedAttemptCount = agg?.billedAttemptCount ?? 0;
  const pricedCount = agg?.pricedCount ?? 0;
  const hasUnpricedAttempts = pricedCount < attemptCount;
  const totalCost = pricedCount > 0 ? Number(agg?.totalCost ?? 0) : null;
  const isFixedPlayerHold = activeHold.idempotencyKey.startsWith("fixed:");
  if (outcome === "failed" && (isFixedPlayerHold || attemptCount === 0 || billedAttemptCount === 0)) {
    const cogsRecord =
      isFixedPlayerHold && attemptCount > 0 && (billedAttemptCount > 0 || hasUnpricedAttempts)
        ? {
            providerCostMicrousd: totalCost,
            unpriced: hasUnpricedAttempts,
            pricingSource: "audio-provider-rates-2027-01",
          }
        : undefined;
    await releaseCreditHold(tx, {
      holdId: activeHold.id,
      ...(cogsRecord ? { cogsRecord } : {}),
    });
    return;
  }
  const providerCostMicrousd = attemptCount === 0 ? 0 : totalCost;
  await settleCreditHold(tx, {
    holdId: activeHold.id,
    providerCostMicrousd,
    unpriced: attemptCount > 0 && hasUnpricedAttempts,
    pricingSource: "audio-provider-rates-2027-01",
  });
}

export interface AudioTrackRunOptions {
  batchClient?: GeminiBatchClient;
  backoffMs?: (attempt: number, provider: "xai" | "google", retryAfterMs?: number) => number;
  batchPollDelaySeconds?: (pollCount: number) => number;
  leaseHeartbeatIntervalMs?: number;
  deferBackoffThresholdMs?: number;
  expectedBatchJobName?: string;
  prefetchedBatchStatus?: GeminiBatchStatusResult;
  ignoreBatchPollSchedule?: boolean;
}

export async function previewAudioTrack(db: DrizzleDB, gameId: string) {
  const existingRows = await db.select().from(tracks).where(eq(tracks.gameId, gameId));
  const stored = existingRows.find(track => track.active) ?? existingRows[0];
  const source = stored?.manifest ? await readJson(stored.manifest) : await readAudioSource(db, gameId);
  const voices = stored ? await readJson(stored.voices) : await previewGameVoices(db, gameId);
  for (const line of source.lines) if (!voices[line.speakerId ?? "house"]) throw new Error("Audio speaker has no frozen game identity");

  const defaultMode: GeminiAudioDeliveryMode = stored?.geminiDeliveryMode ?? "flex";
  const estimatesByMode = Object.fromEntries(
    GEMINI_AUDIO_DELIVERY_MODES.map((mode) => {
      const est = estimateAudioLinesUsd(source.lines, voices, mode);
      return [mode, { estimateUsd: est.estimateUsd, retryBudgetUsd: est.retryBudgetUsd }];
    }),
  ) as Record<GeminiAudioDeliveryMode, { estimateUsd: number; retryBudgetUsd: number }>;
  const defaultEstimate = estimateAudioLinesUsd(source.lines, voices, defaultMode);

  const clipCountRows = existingRows.length > 0
    ? await db
        .select({
          trackId: clips.trackId,
          total: sql<number>`count(*)::int`,
          ready: sql<number>`count(*) filter (where ${clips.activeVersionId} is not null)::int`,
          generating: sql<number>`count(*) filter (where ${clips.activeVersionId} is null and ${clips.status} = 'generating')::int`,
          failed: sql<number>`count(*) filter (where ${clips.activeVersionId} is null and ${clips.status} = 'failed')::int`,
          pending: sql<number>`count(*) filter (where ${clips.activeVersionId} is null and ${clips.status} = 'pending')::int`,
        })
        .from(clips)
        .where(inArray(clips.trackId, existingRows.map(row => row.id)))
        .groupBy(clips.trackId)
    : [];
  const clipCountsByTrackId = new Map(
    clipCountRows.map(({ trackId, total, ready, pending, generating, failed }) => [
      trackId,
      { total, ready, pending, generating, failed },
    ]),
  );

  const [game] = await db.select({ status: schema.games.status }).from(schema.games).where(eq(schema.games.id, gameId));
  const [owner] = await db.select({ epoch: schema.gameRunOwners.ownerEpoch, reason: schema.gameRunOwners.failureReason }).from(schema.gameRunOwners).where(eq(schema.gameRunOwners.gameId, gameId)).orderBy(desc(schema.gameRunOwners.createdAt)).limit(1);
  const resumeOwnerEpoch = game?.status === "suspended" && owner?.reason === "required_audio_failed" && stored?.mode === "live" && stored.status === "ready" ? owner.epoch : null;
  const existing = existingRows.map(({ id, status, active, error, reservedCharacters, mode, geminiDeliveryMode, geminiBatchState, retryAfterAt }) => ({
    id,
    status,
    active,
    error,
    reservedCharacters,
    geminiDeliveryMode,
    retryAfterAt: retryAfterAt ? retryAfterAt.toISOString() : null,
    clipCounts: clipCountsByTrackId.get(id) ?? { total: 0, ready: 0, pending: 0, generating: 0, failed: 0 },
    batchState: geminiBatchState
      ? {
          jobName: geminiBatchState.jobName,
          state: geminiBatchState.state,
          submittedAt: geminiBatchState.submittedAt,
          lastPolledAt: geminiBatchState.lastPolledAt,
          pollCount: geminiBatchState.pollCount,
        }
      : null,
    retryable: status === "failed" && (mode === "backfill" || active),
  }));
  const existingBackfillId = existingRows.length === 1 && game?.status === "completed" && stored?.mode === "backfill" && stored.coverage === "full" && stored.manifest ? stored.id : null;
  return {
    gameId,
    source,
    voices,
    existingBackfillId,
    resumeOwnerEpoch,
    characters: defaultEstimate.characters,
    hasGeminiClips: defaultEstimate.hasGeminiClips,
    estimateUsd: defaultEstimate.estimateUsd,
    retryBudgetUsd: defaultEstimate.retryBudgetUsd,
    estimatesByMode,
    previewHash: sha256StableJson({ source, voices }),
    existing,
  };
}

/** Exact preview comparison prevents changing the cast/source between approval and dispatch. */
export async function queueAudioBackfill(
  db: DrizzleDB,
  gameId: string,
  userId: string,
  previewHash: string,
  options?: { geminiDeliveryMode?: GeminiAudioDeliveryMode; studioSessionId?: string; isProducer?: boolean },
) {
  const deliveryMode: GeminiAudioDeliveryMode = options?.geminiDeliveryMode ?? "flex";
  if (!isGeminiAudioDeliveryMode(deliveryMode)) {
    throw new AudioTrackConflict("Choose a valid Gemini delivery mode (flex, batch, flex_fallback, or standard)");
  }
  const preview = await previewAudioTrack(db, gameId);
  if (preview.previewHash !== previewHash) throw new AudioTrackConflict("Source or voices changed. Review a fresh audio preview.");
  if (!preview.source.lines.length) throw new AudioTrackConflict("This source has no eligible spoken or thinking moments");
  // A matching frozen backfill already owns the receipt, even after a lost response.
  if (preview.existingBackfillId) return preview.existingBackfillId;
  const voices = await storeJson(preview.voices), manifest = await storeJson(preview.source);
  const recipes = await mapPayloadBatch(preview.source.lines, async line => {
    const recipe = audioRecipe(line, preview.voices[line.speakerId ?? "house"]!);
    return { momentId: line.momentId, sourceHash: audioSourceHash(line), recipeHash: sha256StableJson(recipe), recipe: await storeJson(recipe) };
  });
  const modeEstimate = estimateAudioLinesUsd(preview.source.lines, preview.voices, deliveryMode);
  const creditQuote = estimateAudioClipsQuote({
    clips: preview.source.lines.map(line => {
      const voice = preview.voices[line.speakerId ?? "house"]!;
      return {
        characters: audioCharacters(line.synthesisText),
        provider: voice.provider,
        deliveryMode,
      };
    }),
  });
  return db.transaction(async tx => {
    const [game] = await tx.select().from(schema.games).where(eq(schema.games.id, gameId)).for("update");
    if (!game || game.status !== "completed") throw new AudioTrackConflict("Historical audio requires a completed game");
    const [prior] = await tx.select().from(tracks).where(eq(tracks.gameId, gameId));
    if (prior?.mode === "backfill" && prior.coverage === "full" && prior.manifest?.sha256 === manifest.sha256 && prior.voices.sha256 === voices.sha256) return prior.id;
    if (prior) throw new AudioTrackConflict("A track already exists. Retry its missing clips; replacement is a separate producer action.");
    await persistGameVoiceDefaults(tx, gameId, preview.voices);
    const [track] = await tx.insert(tracks).values({
      gameId,
      mode: "backfill",
      coverage: "full",
      geminiDeliveryMode: deliveryMode,
      voices,
      manifest,
      budgetUsd: modeEstimate.retryBudgetUsd,
      throughEventSequence: preview.source.throughEventSequence,
      createdById: userId,
    }).returning();
    await tx.insert(clips).values(recipes.map(recipe => ({ ...recipe, trackId: track!.id })));
    await reserveCreditHold(tx, {
      idempotencyKey: audioTrackHoldKey(track!.id),
      userId,
      studioSessionId: options?.studioSessionId ?? null,
      gameId,
      operationKind: "audio_track",
      targetId: track!.id,
      holdMillicredits: creditQuote.maxHoldMillicredits,
      isProducer: options?.isProducer ?? true,
      preserveExistingBillingMode: true,
    });
    return track!.id;
  }).then((trackId) => {
    fireAndForgetAsyncJob("audio_track", trackId);
    return trackId;
  });
}

export interface QueueSparseAudioOptions {
  requestId: string;
  coverage: StudioAudioCoverage;
  momentIds?: readonly string[];
  /** Optional audience/thinking scope matching Studio Media Planner so shared productionMomentIds never over-expand across audiences. */
  audience?: ProductionAudience;
  thinking?: boolean;
  geminiDeliveryMode?: GeminiAudioDeliveryMode;
  studioSessionId?: string;
  isProducer?: boolean;
  bypassCreditEnforcement?: boolean;
  forceCreditEnforcement?: boolean;
  fixedPrice?: boolean;
  /**
   * When true and the target track is already `failed` (no active worker or open hold),
   * allows explicitly retrying clips left in `status = "generating"` from a hard crash.
   */
  allowResetInterruptedClips?: boolean;
  leaseFence?: { key: string; token: string };
}

export function selectSparseAudioSourceLines(
  lines: readonly AudioSourceLine[],
  options: Pick<QueueSparseAudioOptions, "coverage" | "momentIds" | "audience" | "thinking">,
): AudioSourceLine[] {
  const scopedLines =
    options.audience !== undefined
      ? lines.filter(
          line =>
            line.audiences.includes(options.audience!)
            && (options.thinking !== false || !line.context.endsWith("thinking")),
        )
      : lines;
  if (options.coverage === "full") {
    if (scopedLines.length === 0) {
      throw new AudioTrackConflict("This source has no eligible spoken or thinking moments");
    }
    return [...scopedLines];
  }
  const requestedMomentIds = Array.from(new Set(options.momentIds ?? []));
  const matchedLineIds = new Set<string>();
  for (const momentId of requestedMomentIds) {
    const matched = scopedLines.filter(
      line => line.momentId === momentId || line.productionMomentId === momentId,
    );
    if (matched.length === 0) {
      throw new StudioInputError(`Moment ${momentId} is not a speakable audio line for this game`);
    }
    for (const line of matched) matchedLineIds.add(line.momentId);
  }
  return scopedLines.filter(line => matchedLineIds.has(line.momentId));
}

function buildSparseAudioHoldIdentity(params: {
  gameId: string;
  requestId: string;
  coverage: StudioAudioCoverage;
  deliveryMode: GeminiAudioDeliveryMode;
  targetLines: readonly AudioSourceLine[];
  sourceThroughEventSequence: number;
}) {
  const requestIdDigest = sha256StableJson(params.requestId).replace(/^sha256:/, "").slice(0, 32);
  const sparseRequestHash = sha256StableJson({
    gameId: params.gameId,
    coverage: params.coverage,
    deliveryMode: params.deliveryMode,
    momentIds: params.targetLines.map(line => line.momentId).sort(),
    sourceThroughEventSequence: params.sourceThroughEventSequence,
  }).replace(/^sha256:/, "").slice(0, 16);
  const reqMatch = new RegExp(`^audio_track:[^:]+:req:${requestIdDigest}#[0-9a-f]{16}$`);

  return {
    requestIdDigest,
    sparseRequestHash,
    reqMatch,
    keysForTrack: (trackId: string) => ({
      prefix: `${audioTrackHoldKey(trackId)}:req:${requestIdDigest}#`,
      expected: `${audioTrackHoldKey(trackId)}:req:${requestIdDigest}#${sparseRequestHash}`,
      legacy: `${audioTrackHoldKey(trackId)}:${params.requestId}`,
      legacyPrefix: `${audioTrackHoldKey(trackId)}:${params.requestId}#`,
    }),
  };
}

function selectSparseAudioTargetTrack(
  existingRows: readonly (typeof tracks.$inferSelect)[],
  coverage: StudioAudioCoverage,
): typeof tracks.$inferSelect | null {
  const activeTrack = existingRows.find(row => row.active) ?? null;
  if (activeTrack) return activeTrack;
  // Never reuse an inactive failed/unfinished full backfill track for a partial request:
  // unselected pending/failed clips on that track would bill against this request's hold
  // or force failure, and `nextCoverage` would remain `full` with `active: false`.
  if (coverage === "partial") return null;
  return existingRows[0] ?? null;
}

async function assertNoActiveAudioGenerationOnTracks(
  dbOrTx: CreditMeteringDb,
  existingRows: readonly (typeof tracks.$inferSelect)[],
): Promise<void> {
  const nowMs = Date.now();
  for (const row of existingRows) {
    const hasUnexpiredRunningLease =
      row.status === "running"
      && row.leaseExpiresAt !== null
      && row.leaseExpiresAt.getTime() > nowMs;
    const openTrackHold = await findActiveCreditHoldForTarget(dbOrTx, "audio_track", row.id);
    if (hasUnexpiredRunningLease || row.status === "queued" || openTrackHold) {
      throw new AudioTrackConflict(
        "An audio generation request is already queued or running for this game. Wait for it to finish before queueing additional clips.",
      );
    }
  }
}

/**
 * Read-only preflight mirroring `queueSparseAudioGenerate`'s exact line selection, replay-key
 * validation, conflict checks, and billable clip quote so combined Studio enqueue rejects
 * predictable conflicts or insufficient credits BEFORE dispatching paid visual jobs.
 */
export async function preflightSparseAudioGenerate(
  db: DrizzleDB,
  gameId: string,
  userId: string,
  options: QueueSparseAudioOptions,
): Promise<{
  hasExactReplayHold: boolean;
  requiredMinMillicredits: number;
  requiredRawHoldMillicredits: number;
  expectedHoldSuffix: string;
}> {
  const deliveryMode: GeminiAudioDeliveryMode = options.geminiDeliveryMode ?? "flex";
  if (!isGeminiAudioDeliveryMode(deliveryMode)) {
    throw new StudioInputError("Choose a valid Gemini delivery mode (flex, batch, flex_fallback, or standard)");
  }
  if (options.coverage === "partial" && (!options.momentIds || options.momentIds.length === 0)) {
    throw new StudioInputError("Partial audio coverage requires at least one momentId");
  }

  const [gameRows, existingTracks, source, trackHolds] = await Promise.all([
    db.select({ id: schema.games.id, status: schema.games.status }).from(schema.games).where(eq(schema.games.id, gameId)).limit(1),
    db
      .select()
      .from(tracks)
      .where(eq(tracks.gameId, gameId))
      .orderBy(desc(tracks.active), desc(tracks.createdAt)),
    readAudioSource(db, gameId),
    db
      .select({
        idempotencyKey: schema.creditHolds.idempotencyKey,
        operationKind: schema.creditHolds.operationKind,
        targetId: schema.creditHolds.targetId,
        userId: schema.creditHolds.userId,
      })
      .from(schema.creditHolds)
      .where(
        and(
          eq(schema.creditHolds.operationKind, "audio_track"),
          eq(schema.creditHolds.gameId, gameId),
        ),
      ),
  ]);
  const game = gameRows[0];
  if (!game || game.status !== "completed") {
    throw new AudioTrackConflict("Selective audio generation requires a completed game");
  }

  const targetTrack = selectSparseAudioTargetTrack(existingTracks, options.coverage);
  const voiceSourceTrack = targetTrack ?? existingTracks[0] ?? null;
  const voices = voiceSourceTrack ? await readJson(voiceSourceTrack.voices) : await previewGameVoices(db, gameId);
  const targetLines = selectSparseAudioSourceLines(source.lines, options);
  for (const line of targetLines) {
    if (!voices[line.speakerId ?? "house"]) {
      throw new Error("Audio speaker has no frozen game identity");
    }
  }

  const identity = buildSparseAudioHoldIdentity({
    gameId,
    requestId: options.requestId,
    coverage: options.coverage,
    deliveryMode,
    targetLines,
    sourceThroughEventSequence: source.throughEventSequence,
  });

  if (!targetTrack) {
    // Reject if this requestId was already used on any track for this game (current or legacy key).
    const hasLegacyHoldMatch = (idempotencyKey: string) =>
      existingTracks.some((row) => {
        const k = identity.keysForTrack(row.id);
        return (
          idempotencyKey === k.legacy
          || (idempotencyKey.startsWith(k.legacyPrefix)
            && /^[0-9a-f]{16}$/.test(idempotencyKey.slice(k.legacyPrefix.length)))
        );
      });
    if (trackHolds.some(hold => {
      const k = hold.idempotencyKey.replace(/^(?:opexempt:|enforced:|fixed:)/, "");
      return identity.reqMatch.test(k) || hasLegacyHoldMatch(k);
    })) {
      throw new AudioTrackConflict("Audio generation requestId was already used for a different operation");
    }
    await assertNoActiveAudioGenerationOnTracks(db, existingTracks);

    const gameReadyVersions = existingTracks.length > 0
      ? await db
          .select({
            sourceHash: clips.sourceHash,
            recipeHash: versions.recipeHash,
          })
          .from(versions)
          .innerJoin(clips, eq(clips.id, versions.clipId))
          .innerJoin(tracks, eq(tracks.id, clips.trackId))
          .where(eq(tracks.gameId, gameId))
      : [];
    const readyPairKeys = new Set(gameReadyVersions.map(row => `${row.sourceHash}:${row.recipeHash}`));
    const billableLines: Array<{ characters: number; provider: VoiceProvider; deliveryMode: GeminiAudioDeliveryMode }> = [];
    for (const line of targetLines) {
      const recipe = audioRecipe(line, voices[line.speakerId ?? "house"]!);
      const sourceHash = audioSourceHash(line);
      const recipeHash = sha256StableJson(recipe);
      if (readyPairKeys.has(`${sourceHash}:${recipeHash}`)) continue;
      billableLines.push({
        characters: audioCharacters(recipe.synthesisText),
        provider: recipe.voice.provider,
        deliveryMode,
      });
    }
    const quote = estimateAudioClipsQuote({ clips: billableLines });
    return {
      hasExactReplayHold: false,
      requiredMinMillicredits: quote.minMillicredits,
      requiredRawHoldMillicredits: quote.maxHoldMillicredits,
      expectedHoldSuffix: `req:${identity.requestIdDigest}#${identity.sparseRequestHash}`,
    };
  }

  const keys = identity.keysForTrack(targetTrack.id);
  const existingRequestHold = trackHolds.find((hold) => {
    const k = hold.idempotencyKey.replace(/^(?:opexempt:|enforced:|fixed:)/, "");
    if (identity.reqMatch.test(k)) return true;
    return (
      k === keys.legacy
      || (k.startsWith(keys.legacyPrefix)
        && /^[0-9a-f]{16}$/.test(k.slice(keys.legacyPrefix.length)))
    );
  });
  if (existingRequestHold) {
    const normalizedExistingKey = existingRequestHold.idempotencyKey.replace(/^(?:opexempt:|enforced:|fixed:)/, "");
    if (
      existingRequestHold.operationKind !== "audio_track"
      || existingRequestHold.targetId !== targetTrack.id
      || existingRequestHold.userId !== userId
      || normalizedExistingKey !== keys.expected
    ) {
      throw new AudioTrackConflict("Audio generation requestId was already used for a different operation");
    }
    return {
      hasExactReplayHold: true,
      requiredMinMillicredits: 0,
      requiredRawHoldMillicredits: 0,
      expectedHoldSuffix: `req:${identity.requestIdDigest}#${identity.sparseRequestHash}`,
    };
  }

  const hasUnexpiredRunningLease =
    targetTrack.status === "running"
    && targetTrack.leaseExpiresAt !== null
    && targetTrack.leaseExpiresAt.getTime() > Date.now();
  const openTrackHold = await findActiveCreditHoldForTarget(db, "audio_track", targetTrack.id);
  if (hasUnexpiredRunningLease || targetTrack.status === "queued" || openTrackHold) {
    throw new AudioTrackConflict(
      "An audio generation request is already queued or running for this game. Wait for it to finish before queueing additional clips.",
    );
  }

  const [existingClips, gameReadyVersions] = await Promise.all([
    db.select().from(clips).where(eq(clips.trackId, targetTrack.id)),
    db
      .select({
        sourceHash: clips.sourceHash,
        recipeHash: versions.recipeHash,
      })
      .from(versions)
      .innerJoin(clips, eq(clips.id, versions.clipId))
      .innerJoin(tracks, eq(tracks.id, clips.trackId))
      .where(eq(tracks.gameId, gameId)),
  ]);
  const clipByMoment = new Map(existingClips.map(clip => [clip.momentId, clip]));
  const targetMomentIds = new Set(targetLines.map(line => line.momentId));
  const canResetInterrupted = Boolean(options.allowResetInterruptedClips) && targetTrack.status === "failed";
  // Even when retrying interrupted clips on a failed track, never allow an un-selected
  // generating clip to remain stuck (the worker rejects any generating clip on pickup).
  if (
    existingClips.some(
      clip =>
        clip.activeVersionId === null
        && clip.status === "generating"
        && (!canResetInterrupted || !targetMomentIds.has(clip.momentId)),
    )
  ) {
    throw new AudioTrackConflict("Prior audio dispatch has an unknown outcome. Inspect and explicitly retry.");
  }
  const readyPairKeys = new Set(gameReadyVersions.map(row => `${row.sourceHash}:${row.recipeHash}`));

  const billableLines: Array<{ characters: number; provider: VoiceProvider; deliveryMode: GeminiAudioDeliveryMode }> = [];
  for (const line of targetLines) {
    const voice = voices[line.speakerId ?? "house"]!;
    const recipe = audioRecipe(line, voice);
    const sourceHash = audioSourceHash(line);
    const recipeHash = sha256StableJson(recipe);
    const existing = clipByMoment.get(line.momentId);
    if (existing) {
      if (existing.activeVersionId !== null && existing.sourceHash === sourceHash) continue;
      if (existing.status === "generating" && !canResetInterrupted) {
        throw new AudioTrackConflict("Prior audio dispatch has an unknown outcome. Inspect and explicitly retry.");
      }
      if (readyPairKeys.has(`${sourceHash}:${recipeHash}`)) continue;
    } else if (readyPairKeys.has(`${sourceHash}:${recipeHash}`)) {
      continue;
    }
    billableLines.push({
      characters: audioCharacters(recipe.synthesisText),
      provider: recipe.voice.provider,
      deliveryMode,
    });
  }
  const quote = estimateAudioClipsQuote({ clips: billableLines });
  return {
    hasExactReplayHold: false,
    requiredMinMillicredits: quote.minMillicredits,
    requiredRawHoldMillicredits: quote.maxHoldMillicredits,
    expectedHoldSuffix: `req:${identity.requestIdDigest}#${identity.sparseRequestHash}`,
  };
}

/**
 * Sparse / selective or full completed-game audio generation.
 * - `coverage: "partial"` creates or extends an active partial track containing only requested speakable
 *   moment clips, reusing any already-ready `(sourceHash, recipeHash)` takes without regenerating or double-billing.
 * - Ready clips on partial tracks publish immediately without marking full-game audio settled.
 * - `coverage: "full"` backfills all remaining unvoiced lines and upgrades a partial track to full coverage.
 */
export async function queueSparseAudioGenerate(
  db: DrizzleDB,
  gameId: string,
  userId: string,
  options: QueueSparseAudioOptions,
): Promise<Omit<SparseAudioGenerateResponse, "sessionSpend">> {
  const deliveryMode: GeminiAudioDeliveryMode = options.geminiDeliveryMode ?? "flex";
  if (!isGeminiAudioDeliveryMode(deliveryMode)) {
    throw new StudioInputError("Choose a valid Gemini delivery mode (flex, batch, flex_fallback, or standard)");
  }
  if (options.coverage === "partial" && (!options.momentIds || options.momentIds.length === 0)) {
    throw new StudioInputError("Partial audio coverage requires at least one momentId");
  }

  const existingPreviewTracks = await db
    .select()
    .from(tracks)
    .where(eq(tracks.gameId, gameId))
    .orderBy(desc(tracks.active), desc(tracks.createdAt));
  const previewTrack = existingPreviewTracks[0] ?? null;
  const source = await readAudioSource(db, gameId);
  const voices = previewTrack ? await readJson(previewTrack.voices) : await previewGameVoices(db, gameId);

  const targetLines = selectSparseAudioSourceLines(source.lines, options);

  for (const line of targetLines) {
    if (!voices[line.speakerId ?? "house"]) {
      throw new Error("Audio speaker has no frozen game identity");
    }
  }

  const voicesPayload = previewTrack ? previewTrack.voices : await storeJson(voices);
  const manifestPayload = await storeJson(source);
  const preparedLines = await mapPayloadBatch(targetLines, async line => {
    const voice = voices[line.speakerId ?? "house"]!;
    const recipe = audioRecipe(line, voice);
    const sourceHash = audioSourceHash(line);
    const recipeHash = sha256StableJson(recipe);
    return {
      line,
      recipe,
      sourceHash,
      recipeHash,
      storedRecipe: await storeJson(recipe),
    };
  });

  const holdIdentity = buildSparseAudioHoldIdentity({
    gameId,
    requestId: options.requestId,
    coverage: options.coverage,
    deliveryMode,
    targetLines,
    sourceThroughEventSequence: source.throughEventSequence,
  });
  const sparseHoldKeyForTrack = holdIdentity.keysForTrack;

  const outcome = await db.transaction(async tx => {
    if (options.leaseFence) {
      const [leaseRow] = await tx
        .select({ key: schema.appSettings.key })
        .from(schema.appSettings)
        .where(
          and(
            eq(schema.appSettings.key, options.leaseFence.key),
            sql`((${schema.appSettings.value})::jsonb->>'token') = ${options.leaseFence.token}`,
            sql`((${schema.appSettings.value})::jsonb->>'expiresAt')::timestamptz >= now()`,
          ),
        )
        .for("update");
      if (!leaseRow) {
        throw new AudioTrackConflict("Production lock expired or was superseded before audio admission.");
      }
    }
    const [game] = await tx.select().from(schema.games).where(eq(schema.games.id, gameId)).for("update");
    if (!game || game.status !== "completed") {
      throw new AudioTrackConflict("Selective audio generation requires a completed game");
    }
    const existingRows = await tx
      .select()
      .from(tracks)
      .where(eq(tracks.gameId, gameId))
      .orderBy(desc(tracks.active), desc(tracks.createdAt));
    const targetTrack = selectSparseAudioTargetTrack(existingRows, options.coverage);
    const initialIsProducer = options.isProducer ?? true;

    if (!targetTrack) {
      const priorTrackHolds = await tx
        .select({ idempotencyKey: schema.creditHolds.idempotencyKey })
        .from(schema.creditHolds)
        .where(
          and(
            eq(schema.creditHolds.operationKind, "audio_track"),
            eq(schema.creditHolds.gameId, gameId),
          ),
        );
      const hasLegacyHoldMatch = (idempotencyKey: string) =>
        existingRows.some((row) => {
          const k = sparseHoldKeyForTrack(row.id);
          return (
            idempotencyKey === k.legacy
            || (idempotencyKey.startsWith(k.legacyPrefix)
              && /^[0-9a-f]{16}$/.test(idempotencyKey.slice(k.legacyPrefix.length)))
          );
        });
      if (priorTrackHolds.some(hold => {
        const k = hold.idempotencyKey.replace(/^(?:opexempt:|enforced:|fixed:)/, "");
        return holdIdentity.reqMatch.test(k) || hasLegacyHoldMatch(k);
      })) {
        throw new AudioTrackConflict("Audio generation requestId was already used for a different operation");
      }
      await assertNoActiveAudioGenerationOnTracks(tx, existingRows);

      if (existingRows.length === 0) {
        await persistGameVoiceDefaults(tx, gameId, voices);
      }

      // Reuse already-synthesized versions from any prior (e.g. failed full backfill) track so
      // an isolated partial track neither re-bills ready clips nor inherits unrelated failed clips.
      const priorReadyVersions = existingRows.length > 0
        ? await tx
            .select({
              sourceHash: clips.sourceHash,
              recipeHash: versions.recipeHash,
              version: versions,
            })
            .from(versions)
            .innerJoin(clips, eq(clips.id, versions.clipId))
            .innerJoin(tracks, eq(tracks.id, clips.trackId))
            .where(eq(tracks.gameId, gameId))
            .orderBy(desc(versions.createdAt))
        : [];
      const reusableByPair = new Map<string, typeof versions.$inferSelect>();
      for (const row of priorReadyVersions) {
        const pairKey = `${row.sourceHash}:${row.recipeHash}`;
        if (!reusableByPair.has(pairKey)) reusableByPair.set(pairKey, row.version);
      }

      const reusableFromHistory: Array<{
        item: (typeof preparedLines)[number];
        priorVersion: typeof versions.$inferSelect;
      }> = [];
      const pendingLines: typeof preparedLines = [];
      for (const item of preparedLines) {
        const reusable = reusableByPair.get(`${item.sourceHash}:${item.recipeHash}`);
        if (reusable) {
          reusableFromHistory.push({ item, priorVersion: reusable });
        } else {
          pendingLines.push(item);
        }
      }

      const modeEstimate = estimateAudioLinesUsd(
        pendingLines.map(item => item.line),
        voices,
        deliveryMode,
      );
      const creditQuote = estimateAudioClipsQuote({
        clips: pendingLines.map(item => ({
          characters: audioCharacters(item.recipe.synthesisText),
          provider: item.recipe.voice.provider,
          deliveryMode,
        })),
      });
      const allReused = pendingLines.length === 0;
      const [track] = await tx.insert(tracks).values({
        gameId,
        mode: "backfill",
        coverage: options.coverage,
        geminiDeliveryMode: deliveryMode,
        status: allReused ? "ready" : "queued",
        active: options.coverage === "partial" || allReused,
        voices: voicesPayload,
        manifest: manifestPayload,
        budgetUsd: modeEstimate.retryBudgetUsd,
        throughEventSequence: source.throughEventSequence,
        readyEventSequence: options.coverage === "partial" || allReused ? source.throughEventSequence : 0,
        createdById: userId,
      }).returning();
      if (userId) await syncUserProductionTasksBestEffort(tx, userId);

      for (const { item, priorVersion } of reusableFromHistory) {
        const [insertedClip] = await tx.insert(clips).values({
          trackId: track!.id,
          momentId: item.line.momentId,
          sourceHash: item.sourceHash,
          recipeHash: item.recipeHash,
          recipe: item.storedRecipe,
        }).returning({ id: clips.id });
        const sanitizedDirectionMeta: AudioClipTakeDirectionMeta | null = priorVersion.directionMeta
          ? {
              ...(priorVersion.directionMeta.style ? { style: priorVersion.directionMeta.style } : {}),
              ...(priorVersion.directionMeta.vocalCuesApplied ? { vocalCuesApplied: true } : {}),
              ...(priorVersion.directionMeta.voiceId ? { voiceId: priorVersion.directionMeta.voiceId } : {}),
              ...(priorVersion.directionMeta.provider ? { provider: priorVersion.directionMeta.provider } : {}),
              ...(priorVersion.directionMeta.serviceTier ? { serviceTier: priorVersion.directionMeta.serviceTier } : {}),
            }
          : null;
        const [copiedVersion] = await tx.insert(versions).values({
          clipId: insertedClip!.id,
          recipeHash: priorVersion.recipeHash,
          recipe: priorVersion.recipe ?? item.storedRecipe,
          directionMeta: sanitizedDirectionMeta,
          costMicrousd: 0,
          unpriced: false,
          audio: priorVersion.audio,
          durationMs: priorVersion.durationMs,
          contentType: priorVersion.contentType,
        }).returning({ id: versions.id });
        await tx.update(clips).set({
          status: "ready",
          activeVersionId: copiedVersion!.id,
          error: null,
        }).where(eq(clips.id, insertedClip!.id));
      }

      if (pendingLines.length > 0) {
        await tx.insert(clips).values(
          pendingLines.map(item => ({
            trackId: track!.id,
            momentId: item.line.momentId,
            sourceHash: item.sourceHash,
            recipeHash: item.recipeHash,
            recipe: item.storedRecipe,
          })),
        );
      }

      const newTrackHoldMillicredits = allReused
        ? 0
        : options.fixedPrice
          ? computeFixedAudioUpgradeMillicredits(creditQuote.minMillicredits)
          : creditQuote.maxHoldMillicredits;
      const reserved = await reserveCreditHold(tx, {
        idempotencyKey: sparseHoldKeyForTrack(track!.id).expected,
        userId,
        studioSessionId: options.studioSessionId ?? null,
        gameId,
        operationKind: "audio_track",
        targetId: track!.id,
        holdMillicredits: newTrackHoldMillicredits,
        isProducer: initialIsProducer,
        preserveExistingBillingMode: true,
        bypassCreditEnforcement: options.bypassCreditEnforcement,
        forceCreditEnforcement: options.forceCreditEnforcement,
        fixedPrice: options.fixedPrice,
      });
      if (allReused && reserved.created) {
        await releaseCreditHold(tx, { holdId: reserved.hold.id });
      }
      return {
        trackId: track!.id,
        coverage: options.coverage,
        queuedClipCount: pendingLines.length,
        totalClipCount: preparedLines.length,
        reusedClipCount: reusableFromHistory.length,
        shouldDispatch: !allReused,
      };
    }

    const [lockedTrack] = await tx.select().from(tracks).where(eq(tracks.id, targetTrack.id)).for("update");
    const existingClips = await tx.select().from(clips).where(eq(clips.trackId, lockedTrack!.id));
    const clipByMoment = new Map(existingClips.map(clip => [clip.momentId, clip]));

    const keys = sparseHoldKeyForTrack(lockedTrack!.id);
    const trackHolds = await tx
      .select()
      .from(schema.creditHolds)
      .where(
        and(
          eq(schema.creditHolds.operationKind, "audio_track"),
          eq(schema.creditHolds.gameId, gameId),
        ),
      );
    const existingRequestHold = trackHolds.find((hold) => {
      const k = hold.idempotencyKey.replace(/^(?:opexempt:|enforced:|fixed:)/, "");
      if (holdIdentity.reqMatch.test(k)) return true;
      return (
        k === keys.legacy
        || (k.startsWith(keys.legacyPrefix)
          && /^[0-9a-f]{16}$/.test(k.slice(keys.legacyPrefix.length)))
      );
    });
    if (existingRequestHold) {
      const normalizedExistingKey = existingRequestHold.idempotencyKey.replace(/^(?:opexempt:|enforced:|fixed:)/, "");
      if (
        existingRequestHold.operationKind !== "audio_track"
        || existingRequestHold.targetId !== lockedTrack!.id
        || existingRequestHold.userId !== userId
        || normalizedExistingKey !== keys.expected
      ) {
        throw new AudioTrackConflict("Audio generation requestId was already used for a different operation");
      }
      const pendingCount = targetLines.filter(line => clipByMoment.get(line.momentId)?.activeVersionId == null).length;
      const readyCount = targetLines.length - pendingCount;
      return {
        trackId: lockedTrack!.id,
        coverage: lockedTrack!.coverage,
        queuedClipCount: pendingCount,
        totalClipCount: existingClips.length,
        reusedClipCount: readyCount,
        shouldDispatch: lockedTrack!.status === "queued",
      };
    }

    // Reject any concurrent mutation (including coverage/status promotion) while a worker is
    // queued/running or an audio_track credit hold has not yet reached a terminal settlement.
    const hasUnexpiredRunningLease =
      lockedTrack!.status === "running"
      && lockedTrack!.leaseExpiresAt !== null
      && lockedTrack!.leaseExpiresAt.getTime() > Date.now();
    const openTrackHold = await findActiveCreditHoldForTarget(tx, "audio_track", lockedTrack!.id);
    if (hasUnexpiredRunningLease || lockedTrack!.status === "queued" || openTrackHold) {
      throw new AudioTrackConflict(
        "An audio generation request is already queued or running for this game. Wait for it to finish before queueing additional clips.",
      );
    }

    // Index any ready versions across all tracks of this game by (sourceHash, recipeHash) for lossless reuse.
    const gameReadyVersions = await tx
      .select({
        sourceHash: clips.sourceHash,
        recipeHash: versions.recipeHash,
        version: versions,
      })
      .from(versions)
      .innerJoin(clips, eq(clips.id, versions.clipId))
      .innerJoin(tracks, eq(tracks.id, clips.trackId))
      .where(eq(tracks.gameId, gameId))
      .orderBy(desc(versions.createdAt));
    const reusableByPair = new Map<string, typeof versions.$inferSelect>();
    for (const row of gameReadyVersions) {
      const pairKey = `${row.sourceHash}:${row.recipeHash}`;
      if (!reusableByPair.has(pairKey)) reusableByPair.set(pairKey, row.version);
    }

    const reusedExisting: typeof preparedLines = [];
    const reusableFromHistory: Array<{
      item: (typeof preparedLines)[number];
      priorVersion: typeof versions.$inferSelect;
    }> = [];
    const toReset: Array<{ item: (typeof preparedLines)[number]; clip: typeof existingClips[number] }> = [];
    const toInsert: typeof preparedLines = [];

    const preparedMomentIds = new Set(preparedLines.map(item => item.line.momentId));
    const canResetInterrupted = Boolean(options.allowResetInterruptedClips) && lockedTrack!.status === "failed";
    if (
      existingClips.some(
        clip =>
          clip.activeVersionId === null
          && clip.status === "generating"
          && (!canResetInterrupted || !preparedMomentIds.has(clip.momentId)),
      )
    ) {
      throw new AudioTrackConflict("Prior audio dispatch has an unknown outcome. Inspect and explicitly retry.");
    }

    for (const item of preparedLines) {
      const existing = clipByMoment.get(item.line.momentId);
      if (existing) {
        if (existing.activeVersionId !== null && existing.sourceHash === item.sourceHash) {
          reusedExisting.push(item);
          continue;
        }
        if (existing.status === "generating" && !canResetInterrupted) {
          throw new AudioTrackConflict("Prior audio dispatch has an unknown outcome. Inspect and explicitly retry.");
        }
        const reusable = reusableByPair.get(`${item.sourceHash}:${item.recipeHash}`);
        if (reusable) {
          reusableFromHistory.push({ item, priorVersion: reusable });
        } else {
          toReset.push({ item, clip: existing });
        }
      } else {
        const reusable = reusableByPair.get(`${item.sourceHash}:${item.recipeHash}`);
        if (reusable) {
          reusableFromHistory.push({ item, priorVersion: reusable });
        } else {
          toInsert.push(item);
        }
      }
    }

    const queuedItems = [...toReset.map(entry => entry.item), ...toInsert];
    const nextCoverage: StudioAudioCoverage =
      lockedTrack!.coverage === "full" || options.coverage === "full" ? "full" : "partial";

    if (queuedItems.length === 0 && reusableFromHistory.length === 0) {
      let coverage = lockedTrack!.coverage;
      if (
        nextCoverage === "full"
        && lockedTrack!.coverage === "partial"
        && source.lines.every(line => clipByMoment.get(line.momentId)?.activeVersionId != null)
      ) {
        await tx.update(tracks).set({
          coverage: "full",
          status: "ready",
          active: true,
          manifest: manifestPayload,
          throughEventSequence: source.throughEventSequence,
          readyEventSequence: source.throughEventSequence,
          updatedAt: new Date(),
        }).where(eq(tracks.id, lockedTrack!.id));
        coverage = "full";
      }
      // Record zero-cost replay identity so mismatched replays of this requestId fail closed.
      const zeroHold = await reserveCreditHold(tx, {
        idempotencyKey: keys.expected,
        userId,
        studioSessionId: options.studioSessionId ?? null,
        gameId,
        operationKind: "audio_track",
        targetId: lockedTrack!.id,
        holdMillicredits: 0,
        isProducer: initialIsProducer,
        preserveExistingBillingMode: true,
        bypassCreditEnforcement: options.bypassCreditEnforcement,
        forceCreditEnforcement: options.forceCreditEnforcement,
        fixedPrice: options.fixedPrice,
      });
      if (zeroHold.created) {
        await releaseCreditHold(tx, { holdId: zeroHold.hold.id });
      }
      return {
        trackId: lockedTrack!.id,
        coverage,
        queuedClipCount: 0,
        totalClipCount: existingClips.length,
        reusedClipCount: reusedExisting.length,
        shouldDispatch: false,
      };
    }

    let addedClipRows = 0;
    for (const { item, priorVersion } of reusableFromHistory) {
      let clipId = clipByMoment.get(item.line.momentId)?.id;
      if (!clipId) {
        const [inserted] = await tx.insert(clips).values({
          trackId: lockedTrack!.id,
          momentId: item.line.momentId,
          sourceHash: item.sourceHash,
          recipeHash: item.recipeHash,
          recipe: item.storedRecipe,
        }).returning({ id: clips.id });
        clipId = inserted!.id;
        addedClipRows++;
      }
      const sanitizedDirectionMeta: AudioClipTakeDirectionMeta | null = priorVersion.directionMeta
        ? {
            ...(priorVersion.directionMeta.style ? { style: priorVersion.directionMeta.style } : {}),
            ...(priorVersion.directionMeta.vocalCuesApplied ? { vocalCuesApplied: true } : {}),
            ...(priorVersion.directionMeta.voiceId ? { voiceId: priorVersion.directionMeta.voiceId } : {}),
            ...(priorVersion.directionMeta.provider ? { provider: priorVersion.directionMeta.provider } : {}),
            ...(priorVersion.directionMeta.serviceTier ? { serviceTier: priorVersion.directionMeta.serviceTier } : {}),
          }
        : null;
      const [copiedVersion] = await tx.insert(versions).values({
        clipId,
        recipeHash: priorVersion.recipeHash,
        recipe: priorVersion.recipe ?? item.storedRecipe,
        directionMeta: sanitizedDirectionMeta,
        costMicrousd: 0,
        unpriced: false,
        audio: priorVersion.audio,
        durationMs: priorVersion.durationMs,
        contentType: priorVersion.contentType,
      }).returning({ id: versions.id });
      await tx.update(clips).set({
        status: "ready",
        activeVersionId: copiedVersion!.id,
        error: null,
      }).where(eq(clips.id, clipId));
    }

    if (toInsert.length > 0) {
      await tx.insert(clips).values(
        toInsert.map(item => ({
          trackId: lockedTrack!.id,
          momentId: item.line.momentId,
          sourceHash: item.sourceHash,
          recipeHash: item.recipeHash,
          recipe: item.storedRecipe,
        })),
      );
      addedClipRows += toInsert.length;
    }

    if (toReset.length > 0) {
      await tx.update(clips).set({
        status: "pending",
        attempts: 0,
        rateLimitRetries: 0,
        error: null,
      }).where(inArray(clips.id, toReset.map(entry => entry.clip.id)));
    }

    const totalClipCount = existingClips.length + addedClipRows;
    const reusedClipCount = reusedExisting.length + reusableFromHistory.length;

    if (queuedItems.length > 0) {
      const addedEstimate = estimateAudioLinesUsd(
        queuedItems.map(item => item.line),
        voices,
        deliveryMode,
      );
      const creditQuote = estimateAudioClipsQuote({
        clips: queuedItems.map(item => ({
          characters: audioCharacters(item.recipe.synthesisText),
          provider: item.recipe.voice.provider,
          deliveryMode,
        })),
      });
      const existingReservedFloorUsd = estimateAudioClipUsd(
        lockedTrack!.reservedCharacters,
        lockedTrack!.geminiDeliveryMode === "standard" ? "google" : "xai",
        lockedTrack!.geminiDeliveryMode,
      );
      await tx.update(tracks).set({
        coverage: nextCoverage,
        geminiDeliveryMode: deliveryMode,
        manifest: manifestPayload,
        status: "queued",
        active: nextCoverage === "partial" ? true : lockedTrack!.active,
        throughEventSequence: source.throughEventSequence,
        readyEventSequence: nextCoverage === "partial" ? source.throughEventSequence : lockedTrack!.readyEventSequence,
        geminiBatchState: null,
        retryAfterAt: null,
        error: null,
        leaseId: null,
        leaseExpiresAt: null,
        budgetUsd: Math.max(lockedTrack!.budgetUsd, existingReservedFloorUsd) + addedEstimate.retryBudgetUsd,
        updatedAt: new Date(),
      }).where(eq(tracks.id, lockedTrack!.id));

      const extendHoldMillicredits = options.fixedPrice
        ? computeFixedAudioUpgradeMillicredits(creditQuote.minMillicredits)
        : creditQuote.maxHoldMillicredits;
      await reserveCreditHold(tx, {
        idempotencyKey: keys.expected,
        userId,
        studioSessionId: options.studioSessionId ?? null,
        gameId,
        operationKind: "audio_track",
        targetId: lockedTrack!.id,
        holdMillicredits: extendHoldMillicredits,
        isProducer: initialIsProducer,
        preserveExistingBillingMode: true,
        bypassCreditEnforcement: options.bypassCreditEnforcement,
        forceCreditEnforcement: options.forceCreditEnforcement,
        fixedPrice: options.fixedPrice,
      });
      if (userId) await syncUserProductionTasksBestEffort(tx, userId);
    } else {
      await tx.update(tracks).set({
        coverage: nextCoverage,
        manifest: manifestPayload,
        status: "ready",
        active: true,
        throughEventSequence: source.throughEventSequence,
        readyEventSequence: source.throughEventSequence,
        updatedAt: new Date(),
      }).where(eq(tracks.id, lockedTrack!.id));
      if (userId) await syncUserProductionTasksBestEffort(tx, userId);
      // Record zero-cost history-reuse replay identity so mismatched replays fail closed.
      const zeroHold = await reserveCreditHold(tx, {
        idempotencyKey: keys.expected,
        userId,
        studioSessionId: options.studioSessionId ?? null,
        gameId,
        operationKind: "audio_track",
        targetId: lockedTrack!.id,
        holdMillicredits: 0,
        isProducer: initialIsProducer,
        preserveExistingBillingMode: true,
        bypassCreditEnforcement: options.bypassCreditEnforcement,
        forceCreditEnforcement: options.forceCreditEnforcement,
        fixedPrice: options.fixedPrice,
      });
      if (zeroHold.created) {
        await releaseCreditHold(tx, { holdId: zeroHold.hold.id });
      }
    }

    return {
      trackId: lockedTrack!.id,
      coverage: nextCoverage,
      queuedClipCount: queuedItems.length,
      totalClipCount,
      reusedClipCount,
      shouldDispatch: queuedItems.length > 0,
    };
  });

  if (outcome.shouldDispatch) {
    fireAndForgetAsyncJob("audio_track", outcome.trackId);
  } else if (outcome.reusedClipCount > 0) {
    const [reusedGame] = await db.select({ gameKind: schema.games.gameKind }).from(schema.games).where(eq(schema.games.id, gameId));
    if (reusedGame && reusedGame.gameKind !== "puzzler") {
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId,
        ...(outcome.coverage === "full" ? { rewarmCompleted: true } : {}),
      });
    }
  }

  return {
    trackId: outcome.trackId,
    coverage: outcome.coverage,
    queuedClipCount: outcome.queuedClipCount,
    totalClipCount: outcome.totalClipCount,
    reusedClipCount: outcome.reusedClipCount,
  };
}

export async function retryAudioTrack(
  db: DrizzleDB,
  gameId: string,
  trackId: string,
  options?: {
    geminiDeliveryMode?: GeminiAudioDeliveryMode;
    userId?: string;
    studioSessionId?: string | null;
    isProducer?: boolean;
  },
) {
  if (options?.geminiDeliveryMode !== undefined && !isGeminiAudioDeliveryMode(options.geminiDeliveryMode)) {
    throw new AudioTrackConflict("Choose a valid Gemini delivery mode (flex, batch, flex_fallback, or standard)");
  }
  await db.transaction(async tx => {
    // Lock the game row first to match queueSparseAudioGenerate's lock order (games -> tracks -> credits)
    // and serialize retry admission against concurrent sparse partial-track publication.
    await tx.select({ id: schema.games.id }).from(schema.games).where(eq(schema.games.id, gameId)).for("update");
    const gameTracks = await tx.select().from(tracks).where(eq(tracks.gameId, gameId)).for("update");
    const track = gameTracks.find(row => row.id === trackId);
    if (!track || track.status !== "failed") throw new AudioTrackConflict("Only a failed audio track can be retried");
    if (track.mode === "live" && !track.active) throw new AudioTrackConflict("A superseded live track cannot be retried");
    const otherTracks = gameTracks.filter(row => row.id !== track.id);
    const otherActive = otherTracks.find(row => row.active);
    if (!track.active && otherActive && track.predecessorId !== otherActive.id) {
      throw new AudioTrackConflict("A superseded audio track cannot be retried after another track became active");
    }
    await assertNoActiveAudioGenerationOnTracks(tx, otherTracks);
    const [priorHold] = await tx
      .select({
        userId: schema.creditHolds.userId,
        studioSessionId: schema.creditHolds.studioSessionId,
      })
      .from(schema.creditHolds)
      .where(and(eq(schema.creditHolds.operationKind, "audio_track"), eq(schema.creditHolds.targetId, track.id)))
      .orderBy(desc(schema.creditHolds.createdAt))
      .limit(1);
    const isMeteredRetry = track.mode === "backfill" || track.coverage === "partial" || Boolean(priorHold);
    if (!isMeteredRetry && options?.geminiDeliveryMode === "batch") {
      throw new AudioTrackConflict("Gemini batch delivery requires a metered backfill or sparse audio track");
    }
    const nextDeliveryMode: GeminiAudioDeliveryMode =
      isMeteredRetry && options?.geminiDeliveryMode
        ? options.geminiDeliveryMode
        : track.geminiDeliveryMode;
    const missing = await tx.select().from(clips).where(and(eq(clips.trackId, trackId), sql`${clips.activeVersionId} IS NULL`));
    const missingRecipes = await mapPayloadBatch(missing, clip => readJson(clip.recipe));
    let missingBudgetUsd = 0;
    for (const recipe of missingRecipes) {
      const chars = audioCharacters(recipe.synthesisText);
      missingBudgetUsd += estimateAudioClipRetryBudgetUsd(chars, recipe.voice.provider, nextDeliveryMode);
    }
    const existingReservedFloorUsd = estimateAudioClipUsd(
      track.reservedCharacters,
      track.geminiDeliveryMode === "standard" ? "google" : "xai",
      track.geminiDeliveryMode,
    );
    if (isMeteredRetry && missingRecipes.length > 0) {
      const existingOpenHold = await findActiveCreditHoldForTarget(tx, "audio_track", track.id);
      if (!existingOpenHold) {
        const effectiveUserId = options?.userId ?? priorHold?.userId ?? track.createdById ?? null;
        if (effectiveUserId) {
          const effectiveStudioSessionId =
            options?.studioSessionId !== undefined
              ? options.studioSessionId
              : (priorHold?.userId === effectiveUserId ? priorHold.studioSessionId : null);
          const creditQuote = estimateAudioClipsQuote({
            clips: missingRecipes.map((recipe) => ({
              characters: audioCharacters(recipe.synthesisText),
              provider: recipe.voice.provider,
              deliveryMode: nextDeliveryMode,
            })),
          });
          await reserveCreditHold(tx, {
            idempotencyKey: `${audioTrackHoldKey(track.id)}:retry:${crypto.randomUUID()}`,
            userId: effectiveUserId,
            studioSessionId: effectiveStudioSessionId,
            gameId,
            operationKind: "audio_track",
            targetId: track.id,
            holdMillicredits: creditQuote.maxHoldMillicredits,
            isProducer: options?.isProducer ?? true,
            preserveExistingBillingMode: true,
          });
        } else if (track.coverage === "partial") {
          throw new AudioTrackConflict("Retrying a sparse audio track requires an operator account");
        }
      }
    }
    await tx.update(clips).set({ status: "pending", attempts: 0, rateLimitRetries: 0, error: null }).where(and(eq(clips.trackId, trackId), sql`${clips.activeVersionId} IS NULL`));
    await tx.update(tracks).set({
      status: "queued",
      geminiDeliveryMode: nextDeliveryMode,
      geminiBatchState: null,
      retryAfterAt: null,
      error: null,
      leaseId: null,
      leaseExpiresAt: null,
      budgetUsd: Math.max(track.budgetUsd, existingReservedFloorUsd) + missingBudgetUsd,
      updatedAt: new Date(),
    }).where(eq(tracks.id, trackId));
    await syncAudioTrackOwnerProductionTasksBestEffort(tx, trackId, track.createdById);
  });
  fireAndForgetAsyncJob("audio_track", trackId);
}

class RequeueAbortedAudioTrack extends Error {
  constructor(cause?: unknown) {
    super(cause instanceof Error ? cause.message : "Audio synthesis aborted", { cause });
  }
}

class RequeueBatchPollAudioTrack extends Error {
  constructor(
    readonly delaySeconds: number,
    readonly jobName: string,
    readonly pollCount: number,
  ) {
    super(`Gemini audio batch pending; polling again in ${delaySeconds}s`);
  }
}

class RequeueDelayedAudioTrack extends Error {
  constructor(readonly delaySeconds: number) {
    super(`Audio synthesis rate-limited or backing off; retrying in ${delaySeconds}s`);
  }
}

function defaultBackoffMs(attempt: number, provider: "xai" | "google", retryAfterMs?: number): number {
  const base = provider === "google"
    ? Math.min(900_000, 5_000 * 3 ** attempt)
    : Math.min(300_000, 1_000 * 2 ** attempt);
  return Math.min(900_000, Math.max(base, retryAfterMs ?? 0));
}

const MAX_LIVE_RATE_LIMIT_RETRIES_PER_CLIP = 6;
const MAX_BACKFILL_RATE_LIMIT_RETRIES_PER_CLIP = 12;
const MAX_CONSECUTIVE_PROVIDER_FAILURES = 5;
const DEFAULT_DEFER_BACKOFF_THRESHOLD_MS = 10_000;

function isProviderAuthOrConfigFailure(error: unknown): boolean {
  if (!(error instanceof AudioProviderFailure)) return false;
  return error.status === 401 || error.status === 403 || /_API_KEY is unavailable/.test(error.message);
}

/** One fenced track, durable dispatch intent, three bounded attempts per clip.
 * SIGTERM preemptions re-queue automatically while bounded attempts (3) and
 * pre-allocated budgetUsd remain. Failed/ambiguous storage never triggers
 * more paid work. Ready clips are reused. */
export async function runAudioTrack(
  db: DrizzleDB,
  provider: AudioProvider = generateClipAudio,
  signal?: AbortSignal,
  onlyTrackId?: string,
  options?: AudioTrackRunOptions,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const track = await db.transaction(async tx => {
    const [next] = await tx.select().from(tracks).where(and(
      onlyTrackId ? eq(tracks.id, onlyTrackId) : undefined,
      options?.expectedBatchJobName
        ? sql`${tracks.geminiBatchState}->>'jobName' = ${options.expectedBatchJobName}`
        : undefined,
      options?.ignoreBatchPollSchedule
        ? sql`(${tracks.active} OR ${tracks.mode} = 'backfill')
          AND (
            (${tracks.status} = 'queued'
              AND (${tracks.retryAfterAt} IS NULL OR ${tracks.retryAfterAt} <= now()))
            OR (${tracks.status} = 'running' AND ${tracks.leaseExpiresAt} < now())
          )`
        : sql`(${tracks.active} OR ${tracks.mode} = 'backfill')
          AND (
            (${tracks.status} = 'queued'
              AND (${tracks.retryAfterAt} IS NULL OR ${tracks.retryAfterAt} <= now())
              AND (${tracks.geminiBatchState} IS NULL
                OR ${tracks.geminiBatchState}->>'nextPollAt' IS NULL
                OR (${tracks.geminiBatchState}->>'nextPollAt')::timestamptz <= now()))
            OR (${tracks.status} = 'running' AND ${tracks.leaseExpiresAt} < now())
          )`,
    )).orderBy(asc(tracks.createdAt)).for("update", { skipLocked: true }).limit(1);
    if (!next) return null;
    const [claimed] = await tx.update(tracks).set({ status: "running", leaseId: crypto.randomUUID(), leaseExpiresAt: new Date(Date.now() + 300_000), retryAfterAt: null, updatedAt: new Date() }).where(eq(tracks.id, next.id)).returning();
    await syncAudioTrackOwnerProductionTasksBestEffort(tx, claimed!.id, claimed!.createdById);
    return claimed!;
  });
  if (!track) return false;
  const guard = and(eq(tracks.id, track.id), eq(tracks.leaseId, track.leaseId!), eq(tracks.status, "running"));
  const fence = async (tx: Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0], allowCancelled = false) => {
    const [owned] = await tx.select({ id: tracks.id }).from(tracks).where(and(guard, sql`${tracks.leaseExpiresAt} > now()`)).for("update");
    if (!owned) throw new Error("Audio worker lease lost");
    const [game] = await tx.select({ status: schema.games.status }).from(schema.games).where(eq(schema.games.id, track.gameId));
    if (!game || !allowCancelled && game.status === "cancelled") throw new Error("Audio generation stopped because the game was cancelled");
  };
  const heartbeatIntervalMs = options?.leaseHeartbeatIntervalMs ?? 60_000;
  const startLeaseHeartbeat = () => {
    const timer = setInterval(() => {
      if (signal?.aborted) return;
      void db.update(tracks).set({ leaseExpiresAt: new Date(Date.now() + 300_000), updatedAt: new Date() }).where(guard).catch(() => {});
    }, heartbeatIntervalMs);
    timer.unref();
    return () => clearInterval(timer);
  };
  const backoffFor = options?.backoffMs ?? defaultBackoffMs;
  const batchPollDelayFor = options?.batchPollDelaySeconds ?? nextBatchPollDelaySeconds;
  const deferBackoffThresholdMs = options?.deferBackoffThresholdMs ?? DEFAULT_DEFER_BACKOFF_THRESHOLD_MS;

  try {
    const pending = await db.select().from(clips).where(and(eq(clips.trackId, track.id), sql`${clips.activeVersionId} IS NULL`)).orderBy(asc(clips.id));
    const loadedPending = await mapPayloadBatch(pending, async clip => {
      const recipe = await readJson(clip.recipe);
      if (sha256StableJson(recipe) !== clip.recipeHash) throw new Error("Audio recipe integrity mismatch");
      return { clip, recipe };
    });

    const isBackfill = track.mode === "backfill";
    const activeTrackHold = await findActiveCreditHoldForTarget(db, "audio_track", track.id);
    const isCompletedMeteredRun = isBackfill || track.coverage === "partial" || Boolean(activeTrackHold);
    const isPlayerAutoRecoverable = Boolean(
      activeTrackHold
      && (activeTrackHold.idempotencyKey.startsWith("fixed:")
        || activeTrackHold.idempotencyKey.startsWith("opexempt:")),
    );
    const maxRateLimitRetries = isCompletedMeteredRun
      ? MAX_BACKFILL_RATE_LIMIT_RETRIES_PER_CLIP
      : MAX_LIVE_RATE_LIMIT_RETRIES_PER_CLIP;
    const useGeminiBatch = isCompletedMeteredRun && track.geminiDeliveryMode === "batch";
    const syncQueue = useGeminiBatch
      ? loadedPending.filter(({ recipe }) => recipe.voice.provider !== "google")
      : loadedPending;
    const batchQueue = useGeminiBatch
      ? loadedPending.filter(({ recipe }) => recipe.voice.provider === "google")
      : [];

    for (const entry of syncQueue) {
      if (entry.clip.status === "generating") {
        if (!isPlayerAutoRecoverable) {
          throw new Error("Prior audio dispatch has an unknown outcome. Inspect and explicitly retry.");
        }
        // Player-funded fixed-price/exempt upgrades self-heal abandoned mid-clip crashes on lease
        // reclaim while preserving any retained provider response audio & evidence (resuming
        // validation/acceptance of stored audio before ever spending another paid attempt).
        const chars = audioCharacters(entry.recipe.synthesisText);
        const clipProvider = entry.recipe.voice.provider === "xai" ? "xai" : "google";
        const attemptTier: "flex" | "standard" =
          clipProvider === "google" && track.geminiDeliveryMode !== "standard" ? "flex" : "standard";
        const abandonedCostMicrousd = estimateAudioAttemptCostMicrousd(chars, clipProvider, attemptTier);
        const canRetryAbandoned = (entry.clip.attempts ?? 0) < 3;

        const dispatchedAttempts = await db
          .select({
            id: schema.gameAudioAttempts.id,
            responseAudio: schema.gameAudioAttempts.responseAudio,
            evidence: schema.gameAudioAttempts.evidence,
            costMicrousd: schema.gameAudioAttempts.costMicrousd,
            provider: schema.gameAudioAttempts.provider,
            serviceTier: schema.gameAudioAttempts.serviceTier,
          })
          .from(schema.gameAudioAttempts)
          .where(
            and(
              eq(schema.gameAudioAttempts.clipId, entry.clip.id),
              eq(schema.gameAudioAttempts.status, "dispatched"),
              ...(activeTrackHold ? [gte(schema.gameAudioAttempts.createdAt, activeTrackHold.createdAt)] : []),
              sql`NOT EXISTS (SELECT 1 FROM audio_clip_retake_jobs rj WHERE rj.id = ${schema.gameAudioAttempts.leaseId})`,
            ),
          )
          .orderBy(desc(schema.gameAudioAttempts.createdAt), desc(schema.gameAudioAttempts.id));

        const latestWithAudio = dispatchedAttempts.find((row) => row.responseAudio !== null) ?? null;
        let recoveredFromStoredAudio = false;
        if (latestWithAudio?.responseAudio) {
          try {
            const storedBytes = await readPayload(latestWithAudio.responseAudio);
            if (storedBytes.byteLength > 0) {
              const durationMs = await measureAudio(storedBytes);
              if (Number.isFinite(durationMs) && durationMs > 0) {
                const effectiveProvider: "gemini" | "xai" =
                  latestWithAudio.provider === "gemini" || latestWithAudio.provider === "xai"
                    ? latestWithAudio.provider
                    : clipProvider === "google"
                      ? "gemini"
                      : "xai";
                const storedEvidenceObj = latestWithAudio.evidence
                  ? await readJson(latestWithAudio.evidence)
                  : null;
                const evidenceServiceTier =
                  storedEvidenceObj?.effectiveServiceTier === "flex"
                  || storedEvidenceObj?.effectiveServiceTier === "standard"
                    ? storedEvidenceObj.effectiveServiceTier
                    : null;
                const effectiveServiceTier: "flex" | "standard" =
                  clipProvider === "google"
                    ? (evidenceServiceTier
                      ?? (latestWithAudio.serviceTier === "flex" || latestWithAudio.serviceTier === "standard"
                        ? latestWithAudio.serviceTier
                        : attemptTier))
                    : "standard";
                const directionMeta: AudioClipTakeDirectionMeta = {
                  voiceId: entry.recipe.voice.voiceId,
                  provider: effectiveProvider,
                  serviceTier: effectiveServiceTier,
                };
                const acceptedCost =
                  latestWithAudio.costMicrousd
                  ?? estimateAudioAttemptCostMicrousd(chars, clipProvider, effectiveServiceTier);
                await db.transaction(async (tx) => {
                  await fence(tx, true);
                  const [version] = await tx.insert(versions).values({
                    clipId: entry.clip.id,
                    recipeHash: entry.clip.recipeHash,
                    recipe: entry.clip.recipe,
                    directionMeta,
                    costMicrousd: acceptedCost,
                    unpriced: false,
                    audio: latestWithAudio.responseAudio!,
                    durationMs,
                  }).returning({ id: versions.id });
                  await tx.update(clips).set({
                    status: "ready",
                    activeVersionId: version!.id,
                    error: null,
                  }).where(and(eq(clips.id, entry.clip.id), sql`${clips.activeVersionId} IS NULL`));
                  // Preserve existing provider evidence & responseAudio untouched, and persist delivered tier/cost!
                  await tx.update(schema.gameAudioAttempts).set({
                    status: "succeeded",
                    provider: effectiveProvider,
                    serviceTier: effectiveServiceTier,
                    costMicrousd: acceptedCost,
                  }).where(eq(schema.gameAudioAttempts.id, latestWithAudio.id));
                  for (const other of dispatchedAttempts) {
                    if (other.id === latestWithAudio.id) continue;
                    await tx.update(schema.gameAudioAttempts).set({
                      status: "failed",
                      costMicrousd: other.costMicrousd ?? abandonedCostMicrousd,
                    }).where(eq(schema.gameAudioAttempts.id, other.id));
                  }
                });
                entry.clip.status = "ready";
                entry.clip.error = null;
                recoveredFromStoredAudio = true;
              }
            }
          } catch (probeErr) {
            // Only fall through to retry on invalid audio artifact; rethrow local IO/abort errors.
            if (!(probeErr instanceof InvalidAudioArtifactError)) {
              throw probeErr;
            }
          }
        }

        if (!recoveredFromStoredAudio) {
          const syntheticEvidence = await storeJson({
            provider: clipProvider,
            abandonedAfterLeaseExpiry: true,
            autoRecovered: canRetryAbandoned,
          });
          await db.transaction(async (tx) => {
            await fence(tx, true);
            for (const row of dispatchedAttempts) {
              // Preserve any already-stored provider evidence; only write synthetic abandonment
              // evidence when the attempt had no provider evidence yet.
              await tx.update(schema.gameAudioAttempts).set({
                status: "failed",
                costMicrousd: row.costMicrousd ?? abandonedCostMicrousd,
                ...(row.evidence === null ? { evidence: syntheticEvidence } : {}),
              }).where(eq(schema.gameAudioAttempts.id, row.id));
            }
            await tx.update(clips).set(
              canRetryAbandoned
                ? { status: "pending", error: null }
                : { status: "failed", error: "Audio clip exhausted its attempts" },
            ).where(and(eq(clips.id, entry.clip.id), sql`${clips.activeVersionId} IS NULL`));
          });
          entry.clip.status = canRetryAbandoned ? "pending" : "failed";
          if (!canRetryAbandoned) {
            entry.clip.error = "Audio clip exhausted its attempts";
          }
        }
      }
    }

    const clipFailures: string[] = [];
    const deferredProviderDelays = new Map<"xai" | "google", number>();
    const providerStoppedErrors = new Map<"xai" | "google", string>();
    const providerStoppedPermanent = new Set<"xai" | "google">();
    const providerStoppedDuringThisPickup = new Set<"xai" | "google">();
    const consecutiveProviderFailures: Record<"xai" | "google", number> = { xai: 0, google: 0 };

    if (isBackfill) {
      const failedSyncClips = syncQueue.filter(({ clip }) => clip.status === "failed");
      if (failedSyncClips.length > 0) {
        const providerByMomentId = new Map<string, "xai" | "google">();
        const [manifest, voices] = await Promise.all([
          track.manifest ? readJson(track.manifest) : Promise.resolve(null),
          readJson(track.voices),
        ]);
        for (const line of manifest?.lines ?? []) {
          const voice = voices[line.speakerId ?? "house"];
          if (voice) providerByMomentId.set(line.momentId, voice.provider);
        }
        const [readyRows, failedAttemptRows] = await Promise.all([
          db
            .select({
              id: clips.id,
              momentId: clips.momentId,
              recipe: clips.recipe,
              succeededAt: sql<string>`to_char(${versions.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
            })
            .from(clips)
            .innerJoin(versions, eq(clips.activeVersionId, versions.id))
            .where(eq(clips.trackId, track.id)),
          db
            .select({
              clipId: schema.gameAudioAttempts.clipId,
              lastAttemptAt: sql<string | null>`to_char(max(${schema.gameAudioAttempts.createdAt}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
            })
            .from(schema.gameAudioAttempts)
            .where(inArray(schema.gameAudioAttempts.clipId, failedSyncClips.map(({ clip }) => clip.id)))
            .groupBy(schema.gameAudioAttempts.clipId),
        ]);
        const missingProviderReadyRows = readyRows.filter(row => !providerByMomentId.has(row.momentId));
        if (missingProviderReadyRows.length > 0) {
          const fallbackRecipes = await mapPayloadBatch(missingProviderReadyRows, row => readJson(row.recipe));
          for (let i = 0; i < missingProviderReadyRows.length; i++) {
            providerByMomentId.set(missingProviderReadyRows[i]!.momentId, fallbackRecipes[i]!.voice.provider);
          }
        }
        const lastSuccessByProvider: Record<"xai" | "google", { at: string; clipId: string } | null> = {
          xai: null,
          google: null,
        };
        for (const row of readyRows) {
          const rowProvider = providerByMomentId.get(row.momentId);
          if (!rowProvider) continue;
          const prev = lastSuccessByProvider[rowProvider];
          if (!prev || row.succeededAt > prev.at || (row.succeededAt === prev.at && row.id > prev.clipId)) {
            lastSuccessByProvider[rowProvider] = { at: row.succeededAt, clipId: row.id };
          }
        }
        const lastAttemptAtByClipId = new Map(
          failedAttemptRows.flatMap(row => (row.lastAttemptAt ? [[row.clipId, row.lastAttemptAt] as const] : [])),
        );
        for (const { clip, recipe } of failedSyncClips) {
          const clipProvider = recipe.voice.provider;
          const lastSuccess = lastSuccessByProvider[clipProvider];
          const lastAttemptAt = lastAttemptAtByClipId.get(clip.id) ?? null;
          const failedAfterLastSuccess =
            !lastSuccess
            || (lastAttemptAt !== null
              ? (lastAttemptAt > lastSuccess.at || (lastAttemptAt === lastSuccess.at && clip.id > lastSuccess.clipId))
              : clip.id > lastSuccess.clipId);
          if (!failedAfterLastSuccess) continue;
          const clipErr = clip.error ?? "Audio generation failed";
          consecutiveProviderFailures[clipProvider] += 1;
          const isPermanentClipErr = /\((?:401|403)\)|_API_KEY is unavailable/.test(clipErr);
          const isExhaustedRateLimit = clip.rateLimitRetries >= maxRateLimitRetries;
          if (isPermanentClipErr || isExhaustedRateLimit) {
            providerStoppedPermanent.add(clipProvider);
            providerStoppedErrors.set(clipProvider, clipErr);
          } else if (isPlayerAutoRecoverable) {
            // Player-funded tracks allow ONE bounded cooldown probe after hitting
            // MAX_CONSECUTIVE_PROVIDER_FAILURES; if that probe also fails (count >= +1),
            // stop permanently so the track never requeues indefinitely.
            if (consecutiveProviderFailures[clipProvider] >= MAX_CONSECUTIVE_PROVIDER_FAILURES + 1) {
              providerStoppedPermanent.add(clipProvider);
              providerStoppedErrors.set(clipProvider, clipErr);
            }
          } else if (consecutiveProviderFailures[clipProvider] >= MAX_CONSECUTIVE_PROVIDER_FAILURES) {
            providerStoppedErrors.set(clipProvider, clipErr);
          }
        }
      }
    }

    for (const { clip, recipe } of syncQueue) {
      const clipProvider = recipe.voice.provider;
      if (clip.status === "ready") {
        continue;
      }
      if (isBackfill && clip.status === "failed") {
        clipFailures.push(clip.error ?? "Audio generation failed");
        continue;
      }
      if (isBackfill && (deferredProviderDelays.has(clipProvider) || providerStoppedErrors.has(clipProvider))) {
        continue;
      }
      const characters = audioCharacters(recipe.synthesisText);
      let succeeded = false;
      let handledNonFatalFailure = false;
      let attempt = clip.attempts;
      let rateLimitRetries = clip.rateLimitRetries;
      while (attempt < 3) {
        if (signal?.aborted) throw new RequeueAbortedAudioTrack(signal.reason);
        const geminiTier = clipProvider === "google"
          ? resolveGeminiAttemptTier(track.geminiDeliveryMode, attempt)
          : undefined;
        const attemptProvider = recipe.voice.provider === "google" ? "gemini" : "xai";
        const attemptTier = recipe.voice.provider === "google" ? geminiTier! : "standard";
        const requestEvidence = await storeJson({
          recipeHash: clip.recipeHash,
          request: recipe,
          ...(geminiTier ? { requestedServiceTier: geminiTier } : {}),
        });
        if (signal?.aborted) throw new RequeueAbortedAudioTrack(signal.reason);
        const attemptId = await db.transaction(async tx => {
          await fence(tx);
          const [budget] = await tx.select().from(tracks).where(eq(tracks.id, track.id));
          const minSpendAfter = estimateAudioClipUsd(budget!.reservedCharacters, "xai")
            + estimateAudioClipUsd(characters, clipProvider, geminiTier === "standard" ? "standard" : "flex");
          if (minSpendAfter > budget!.budgetUsd + 1e-8) throw new Error("Audio spending allowance exhausted");
          await tx.update(tracks).set({ reservedCharacters: sql`${tracks.reservedCharacters} + ${characters}`, leaseExpiresAt: new Date(Date.now() + 300_000), updatedAt: new Date() }).where(guard);
          await tx.update(clips).set({ status: "generating", attempts: attempt + 1 }).where(eq(clips.id, clip.id));
          const [row] = await tx.insert(schema.gameAudioAttempts).values({
            clipId: clip.id,
            leaseId: track.leaseId!,
            status: "dispatched",
            billableCharacters: characters,
            costMicrousd: null,
            provider: attemptProvider,
            serviceTier: attemptTier,
            evidence: requestEvidence,
            ...(activeTrackHold
              ? { createdAt: sql`GREATEST(NOW(), ${activeTrackHold.createdAt.toISOString()}::timestamptz)` }
              : {}),
          }).returning({ id: schema.gameAudioAttempts.id });
          return row!.id;
        });
        let result;
        let providerDispatched = false;
        const stopHeartbeat = startLeaseHeartbeat();
        try {
          signal?.throwIfAborted();
          await reserveLocalTaskAudio(attemptId, recipe.synthesisText, track.gameId, {
            provider: clipProvider,
            serviceTier: geminiTier,
          });
          signal?.throwIfAborted();
          providerDispatched = !audioProviderReportsDispatch(provider);
          result = await provider(recipe, signal, {
            ...(geminiTier ? { geminiServiceTier: geminiTier } : {}),
            onDispatchStart: () => {
              providerDispatched = true;
            },
          });
        } catch (error) {
          stopHeartbeat();
          if (signal?.aborted) {
            const effectiveProviderDispatched = providerDispatched
              && !(error instanceof AudioProviderFailure && error.dispatched === false);
            const exhausted = effectiveProviderDispatched && attempt + 1 >= 3;
            const evidence = await storeJson({
              failure: error instanceof Error ? error.message : "Audio synthesis aborted",
              aborted: true,
              dispatched: effectiveProviderDispatched,
            });
            await db.transaction(async tx => {
              await fence(tx, true);
              await tx.update(schema.gameAudioAttempts).set({
                status: "failed",
                billableCharacters: effectiveProviderDispatched ? characters : 0,
                costMicrousd: effectiveProviderDispatched
                  ? estimateAudioAttemptCostMicrousd(characters, recipe.voice.provider, attemptTier)
                  : 0,
                evidence,
              }).where(eq(schema.gameAudioAttempts.id, attemptId));
              if (!effectiveProviderDispatched) {
                await tx.update(tracks).set({
                  reservedCharacters: sql`${tracks.reservedCharacters} - ${characters}`,
                  updatedAt: new Date(),
                }).where(guard);
                await tx.update(clips).set({ status: "pending", attempts: attempt, error: null }).where(eq(clips.id, clip.id));
              } else if (!exhausted) {
                await tx.update(clips).set({ status: "pending", error: null }).where(eq(clips.id, clip.id));
              } else {
                await tx.update(clips).set({ status: "failed", error: "Audio clip exhausted its attempts" }).where(eq(clips.id, clip.id));
              }
            });
            if (exhausted) {
              throw new Error("Audio clip exhausted its attempts");
            }
            throw new RequeueAbortedAudioTrack(error);
          }
          const evidence = await storeJson(error instanceof AudioProviderFailure ? error.evidence : { failure: error instanceof Error ? error.message : "Audio generation failed" });
          const isRateLimit429 =
            error instanceof AudioProviderFailure
            && error.retryable
            && error.status === 429;
          const isUnbilledPreDispatchAuth =
            error instanceof AudioProviderFailure
            && error.dispatched === false;
          const isUnbilledFailure = isRateLimit429 || isUnbilledPreDispatchAuth;
          const canRetryRateLimit = isRateLimit429 && rateLimitRetries < maxRateLimitRetries;
          const canRetryPreDispatchAuth =
            isUnbilledPreDispatchAuth
            && error instanceof AudioProviderFailure
            && error.retryable
            && rateLimitRetries < maxRateLimitRetries;
          const canRetryUnbilled = canRetryRateLimit || canRetryPreDispatchAuth;
          const canFallbackFlex429ToStandard =
            isRateLimit429
            && !canRetryRateLimit
            && clipProvider === "google"
            && track.geminiDeliveryMode === "flex_fallback"
            && geminiTier === "flex"
            && attempt < 2;
          const canRetryOther =
            !isUnbilledFailure
            && error instanceof AudioProviderFailure
            && error.retryable
            && attempt < 2;
          const canRetry = canRetryUnbilled || canFallbackFlex429ToStandard || canRetryOther;
          const errMessage = error instanceof Error ? error.message : "Audio generation failed";
          await db.transaction(async tx => {
            await fence(tx, true);
            await tx.update(schema.gameAudioAttempts).set({
              status: "failed",
              ...(isUnbilledFailure ? { billableCharacters: 0 } : {}),
              costMicrousd: isUnbilledFailure
                ? 0
                : estimateAudioAttemptCostMicrousd(characters, clipProvider, attemptTier),
              evidence,
            }).where(eq(schema.gameAudioAttempts.id, attemptId));
            if (isUnbilledFailure) {
              await tx.update(tracks).set({
                reservedCharacters: sql`GREATEST(0, ${tracks.reservedCharacters} - ${characters})`,
                updatedAt: new Date(),
              }).where(guard);
            }
            await tx.update(clips).set({
              status: canRetry ? "pending" : "failed",
              ...(canRetryUnbilled
                ? { attempts: attempt, rateLimitRetries: rateLimitRetries + 1 }
                : canFallbackFlex429ToStandard
                  ? { attempts: 2, rateLimitRetries: 0 }
                  : isUnbilledFailure
                    ? { attempts: attempt }
                    : {}),
              error: errMessage,
            }).where(eq(clips.id, clip.id));
          });
          if (!canRetry) {
            const isIsolatableProviderOrArtifactFailure =
              error instanceof AudioProviderFailure || error instanceof InvalidAudioArtifactError;
            if (!isBackfill || !isIsolatableProviderOrArtifactFailure) throw error;
            clipFailures.push(errMessage);
            if (
              isRateLimit429
              || (error instanceof AudioProviderFailure && error.status === 429)
              || isProviderAuthOrConfigFailure(error)
            ) {
              providerStoppedErrors.set(clipProvider, errMessage);
              providerStoppedPermanent.add(clipProvider);
            } else {
              consecutiveProviderFailures[clipProvider] += 1;
              if (consecutiveProviderFailures[clipProvider] >= MAX_CONSECUTIVE_PROVIDER_FAILURES) {
                providerStoppedErrors.set(clipProvider, errMessage);
                if (
                  isPlayerAutoRecoverable
                  && consecutiveProviderFailures[clipProvider] === MAX_CONSECUTIVE_PROVIDER_FAILURES
                ) {
                  providerStoppedDuringThisPickup.add(clipProvider);
                } else if (isPlayerAutoRecoverable) {
                  providerStoppedPermanent.add(clipProvider);
                }
              }
            }
            handledNonFatalFailure = true;
            break;
          }
          if (canFallbackFlex429ToStandard) {
            attempt = 2;
            rateLimitRetries = 0;
            continue;
          }
          const retryAfterMs = error instanceof AudioProviderFailure ? error.retryAfterMs : undefined;
          const delayMs = backoffFor(canRetryUnbilled ? rateLimitRetries : attempt, clipProvider, retryAfterMs);
          if (canRetryUnbilled) {
            rateLimitRetries++;
          } else {
            attempt++;
          }
          if (delayMs >= deferBackoffThresholdMs) {
            const delaySeconds = Math.max(1, Math.min(900, Math.ceil(delayMs / 1000)));
            if (isBackfill) {
              deferredProviderDelays.set(clipProvider, delaySeconds);
              handledNonFatalFailure = true;
              break;
            }
            throw new RequeueDelayedAudioTrack(delaySeconds);
          }
          // Backoff is abortable and keeps the track lease alive during 429 Retry-After waits.
          const stopWaitHeartbeat = startLeaseHeartbeat();
          try {
            await new Promise<void>((resolve, reject) => {
              const abort = () => { clearTimeout(timer); reject(new RequeueAbortedAudioTrack(signal?.reason)); };
              const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, delayMs);
              if (signal?.aborted) { abort(); return; }
              signal?.addEventListener("abort", abort, { once: true });
            });
          } finally {
            stopWaitHeartbeat();
          }
          continue;
        }
        stopHeartbeat();
        const effectiveServiceTier: "flex" | "standard" =
          clipProvider === "google"
            ? (result.evidence.effectiveServiceTier === "standard" || result.evidence.effectiveServiceTier === "flex"
                ? result.evidence.effectiveServiceTier
                : attemptTier)
            : "standard";
        const attemptCostMicrousd = estimateAudioAttemptCostMicrousd(
          characters,
          clipProvider,
          effectiveServiceTier,
        );
        const directionMeta: AudioClipTakeDirectionMeta = {
          voiceId: recipe.voice.voiceId,
          provider: attemptProvider,
          serviceTier: effectiveServiceTier,
        };
        if (!result.bytes.byteLength) {
          const emptyMessage = "Empty audio provider artifact";
          if (!isBackfill) throw new Error(emptyMessage);
          await db.transaction(async tx => {
            await fence(tx, true);
            await tx.update(schema.gameAudioAttempts).set({
              status: "failed",
              costMicrousd: attemptCostMicrousd,
              provider: attemptProvider,
              serviceTier: effectiveServiceTier,
            }).where(eq(schema.gameAudioAttempts.id, attemptId));
            await tx.update(clips).set({ status: "failed", error: emptyMessage }).where(eq(clips.id, clip.id));
          });
          clipFailures.push(emptyMessage);
          consecutiveProviderFailures[clipProvider] += 1;
          if (consecutiveProviderFailures[clipProvider] >= MAX_CONSECUTIVE_PROVIDER_FAILURES) {
            providerStoppedErrors.set(clipProvider, emptyMessage);
          }
          handledNonFatalFailure = true;
          break;
        }
        // Storage failures must fail closed immediately and never trigger more paid work.
        const audio = await storeBinary(result.bytes);
        await readPayload(audio);
        const evidence = await storeJson(result.evidence);
        // Preserve every delivered provider body, evidence, effective tier, and cost atomically before probing.
        await db.transaction(async tx => {
          await fence(tx, true);
          await tx.update(schema.gameAudioAttempts).set({
            responseAudio: audio,
            evidence,
            provider: attemptProvider,
            serviceTier: effectiveServiceTier,
            costMicrousd: attemptCostMicrousd,
          }).where(eq(schema.gameAudioAttempts.id, attemptId));
        });
        let durationMs: number;
        try {
          durationMs = result.durationMs ?? await measureAudio(result.bytes);
          if (!Number.isFinite(durationMs) || durationMs <= 0) {
            throw new InvalidAudioArtifactError("Invalid audio provider duration");
          }
        } catch (probeError) {
          if (!isBackfill || signal?.aborted || !(probeError instanceof InvalidAudioArtifactError)) {
            throw probeError;
          }
          const probeMessage = probeError.message;
          await db.transaction(async tx => {
            await fence(tx, true);
            await tx.update(schema.gameAudioAttempts).set({
              status: "failed",
              costMicrousd: attemptCostMicrousd,
              provider: attemptProvider,
              serviceTier: effectiveServiceTier,
            }).where(eq(schema.gameAudioAttempts.id, attemptId));
            await tx.update(clips).set({ status: "failed", error: probeMessage }).where(eq(clips.id, clip.id));
          });
          clipFailures.push(probeMessage);
          consecutiveProviderFailures[clipProvider] += 1;
          if (consecutiveProviderFailures[clipProvider] >= MAX_CONSECUTIVE_PROVIDER_FAILURES) {
            providerStoppedErrors.set(clipProvider, probeMessage);
          }
          handledNonFatalFailure = true;
          break;
        }
        await db.transaction(async tx => {
          await fence(tx);
          const [version] = await tx.insert(versions).values({
            clipId: clip.id,
            recipeHash: clip.recipeHash,
            recipe: clip.recipe,
            directionMeta,
            costMicrousd: attemptCostMicrousd,
            unpriced: false,
            audio,
            durationMs,
          }).returning({ id: versions.id });
          await tx.update(clips).set({ status: "ready", activeVersionId: version!.id, error: null }).where(eq(clips.id, clip.id));
          await tx.update(schema.gameAudioAttempts).set({
            status: "succeeded",
            costMicrousd: attemptCostMicrousd,
            provider: attemptProvider,
            serviceTier: effectiveServiceTier,
            evidence,
          }).where(eq(schema.gameAudioAttempts.id, attemptId));
          await syncAudioTrackOwnerProductionTasksBestEffort(tx, track.id, track.createdById);
        });
        consecutiveProviderFailures[clipProvider] = 0;
        succeeded = true;
        break;
      }
      if (!succeeded && !handledNonFatalFailure) {
        if (!isBackfill) throw new Error("Audio clip exhausted its attempts");
        clipFailures.push("Audio clip exhausted its attempts");
      }
    }

    if (isPlayerAutoRecoverable && providerStoppedDuringThisPickup.size > 0) {
      // Query persisted pending clip IDs so completed/failed clips from this pickup never look pending.
      const pendingRows = await db
        .select({ id: clips.id })
        .from(clips)
        .where(and(eq(clips.trackId, track.id), eq(clips.status, "pending"), sql`${clips.attempts} < 3`));
      const persistedPendingIds = new Set(pendingRows.map((row) => row.id));
      for (const providerKey of providerStoppedDuringThisPickup) {
        if (providerStoppedPermanent.has(providerKey)) continue;
        const hasRemainingPendingForProvider = syncQueue.some(
          ({ clip, recipe }) =>
            (recipe.voice.provider === "xai" ? "xai" : "google") === providerKey
            && persistedPendingIds.has(clip.id),
        );
        if (hasRemainingPendingForProvider) {
          deferredProviderDelays.set(providerKey, Math.max(deferredProviderDelays.get(providerKey) ?? 0, 30));
        }
      }
    }

    if (deferredProviderDelays.size > 0) {
      throw new RequeueDelayedAudioTrack(Math.max(...deferredProviderDelays.values()));
    }

    if (batchQueue.length > 0 || track.geminiBatchState) {
      const batchClient = options?.batchClient ?? createGeminiBatchClient();
      const batchState = track.geminiBatchState;
      const stopBatchHeartbeat = startLeaseHeartbeat();
      try {
        if (!batchState) {
          if (signal?.aborted) throw new RequeueAbortedAudioTrack(signal.reason);
          for (const { clip } of batchQueue) {
            if (clip.status === "generating") {
              throw new Error("Prior audio dispatch has an unknown outcome. Inspect and explicitly retry.");
            }
          }
          const submittableBatchQueue = batchQueue.filter(({ clip }) => {
            if (clip.status === "failed") {
              clipFailures.push(clip.error ?? "Gemini batch clip failed");
              return false;
            }
            return true;
          });
          if (submittableBatchQueue.length > 0) {
          const totalChars = submittableBatchQueue.reduce((sum, { recipe }) => sum + audioCharacters(recipe.synthesisText), 0);
          const jsonlLines = submittableBatchQueue.map(({ clip, recipe }) => JSON.stringify(buildGeminiBatchJsonlLine(clip.id, recipe)));
          const jsonl = `${jsonlLines.join("\n")}\n`;
          const requestEvidence = await storeJson({
            mode: "batch",
            model: GOOGLE_TTS_MODEL,
            clipCount: submittableBatchQueue.length,
            clipIds: submittableBatchQueue.map(({ clip }) => clip.id),
          });
          if (signal?.aborted) throw new RequeueAbortedAudioTrack(signal.reason);
          const attemptIdsByClipId: Record<string, string> = {};
          await db.transaction(async tx => {
            await fence(tx);
            const [budget] = await tx.select().from(tracks).where(eq(tracks.id, track.id));
            const minSpendAfter = estimateAudioClipUsd(budget!.reservedCharacters, "xai")
              + estimateAudioClipUsd(totalChars, "google", "batch");
            if (minSpendAfter > budget!.budgetUsd + 1e-8) throw new Error("Audio spending allowance exhausted");
            await tx.update(tracks).set({
              reservedCharacters: sql`${tracks.reservedCharacters} + ${totalChars}`,
              leaseExpiresAt: new Date(Date.now() + 300_000),
              updatedAt: new Date(),
            }).where(guard);
            for (const { clip, recipe } of submittableBatchQueue) {
              const chars = audioCharacters(recipe.synthesisText);
              await tx.update(clips).set({ status: "generating", attempts: clip.attempts + 1 }).where(eq(clips.id, clip.id));
              const [row] = await tx.insert(schema.gameAudioAttempts).values({
                clipId: clip.id,
                leaseId: track.leaseId!,
                status: "dispatched",
                billableCharacters: chars,
                costMicrousd: null,
                provider: "gemini",
                serviceTier: "batch",
                evidence: requestEvidence,
                ...(activeTrackHold
                  ? { createdAt: sql`GREATEST(NOW(), ${activeTrackHold.createdAt.toISOString()}::timestamptz)` }
                  : {}),
              }).returning({ id: schema.gameAudioAttempts.id });
              attemptIdsByClipId[clip.id] = row!.id;
            }
          });
          let batchDispatched = false;
          let uploaded: { name: string; uri?: string };
          let created: { name: string; state: GeminiAudioBatchState["state"]; raw: Record<string, unknown> };
          try {
            signal?.throwIfAborted();
            for (const { clip, recipe } of submittableBatchQueue) {
              await reserveLocalTaskAudio(attemptIdsByClipId[clip.id]!, recipe.synthesisText, track.gameId, {
                provider: "google",
                serviceTier: "batch",
              });
            }
            signal?.throwIfAborted();
            const displayName = `house-audio-${track.gameId}-${track.id.slice(0, 8)}`;
            uploaded = await batchClient.uploadJsonl(displayName, jsonl, signal);
            signal?.throwIfAborted();
            if (batchClient.reportsCreateBatchDispatch !== true) {
              batchDispatched = true;
            }
            created = await batchClient.createBatch({
              model: GOOGLE_TTS_MODEL,
              inputFileName: uploaded.name,
              displayName,
            }, signal, {
              onDispatchStart: () => {
                batchDispatched = true;
              },
            });
          } catch (error) {
            const effectiveBatchDispatched = batchDispatched
              && !(error instanceof AudioProviderFailure && error.dispatched === false);
            if (signal?.aborted) {
              const exhausted = effectiveBatchDispatched && submittableBatchQueue.some(({ clip }) => clip.attempts + 1 >= 3);
              const abortedEvidence = await storeJson({
                provider: "google",
                mode: "batch",
                aborted: true,
                dispatched: effectiveBatchDispatched,
                failure: error instanceof Error ? error.message : "Gemini batch submission aborted",
              });
              const attemptIds = Object.values(attemptIdsByClipId);
              await db.transaction(async tx => {
                await fence(tx, true);
                if (attemptIds.length > 0) {
                  await tx.update(schema.gameAudioAttempts).set({
                    status: "failed",
                    ...(effectiveBatchDispatched ? {} : { billableCharacters: 0, costMicrousd: 0 }),
                    evidence: abortedEvidence,
                  }).where(inArray(schema.gameAudioAttempts.id, attemptIds));
                }
                if (!effectiveBatchDispatched) {
                  await tx.update(tracks).set({
                    reservedCharacters: sql`GREATEST(0, ${tracks.reservedCharacters} - ${totalChars})`,
                    updatedAt: new Date(),
                  }).where(guard);
                }
                for (const { clip } of submittableBatchQueue) {
                  await tx.update(clips).set(
                    !effectiveBatchDispatched
                      ? { status: "pending", attempts: clip.attempts, error: null }
                      : !exhausted
                        ? { status: "pending", error: null }
                        : { status: "failed", error: "Audio clip exhausted its attempts" },
                  ).where(and(eq(clips.id, clip.id), sql`${clips.activeVersionId} IS NULL`));
                }
              });
              if (exhausted) {
                throw new Error("Audio clip exhausted its attempts");
              }
              throw new RequeueAbortedAudioTrack(error);
            }
            const isUncreatedRejection = !effectiveBatchDispatched
              || (error instanceof AudioProviderFailure && error.retryable && error.status === 429);
            const isRetryableCreate5xx = effectiveBatchDispatched
              && error instanceof AudioProviderFailure
              && error.retryable
              && error.status !== undefined
              && error.status >= 500;
            if (isUncreatedRejection || isRetryableCreate5xx) {
              const priorRateLimitRetries = submittableBatchQueue.reduce((max, { clip }) => Math.max(max, clip.rateLimitRetries), 0);
              const maxAttemptsAfter = submittableBatchQueue.reduce((max, { clip }) => Math.max(max, clip.attempts + 1), 0);
              const canRetrySubmission = isUncreatedRejection
                ? (error instanceof AudioProviderFailure && error.retryable && priorRateLimitRetries < maxRateLimitRetries)
                : maxAttemptsAfter < 3;
              const submissionEvidence = await storeJson(
                error instanceof AudioProviderFailure
                  ? error.evidence
                  : { provider: "google", mode: "batch", dispatched: effectiveBatchDispatched, failure: error instanceof Error ? error.message : "Gemini batch submission failed" },
              );
              const attemptIds = Object.values(attemptIdsByClipId);
              await db.transaction(async tx => {
                await fence(tx, true);
                if (attemptIds.length > 0) {
                  await tx.update(schema.gameAudioAttempts).set({
                    status: "failed",
                    ...(isUncreatedRejection ? { billableCharacters: 0, costMicrousd: 0 } : {}),
                    evidence: submissionEvidence,
                  }).where(inArray(schema.gameAudioAttempts.id, attemptIds));
                }
                if (isUncreatedRejection) {
                  await tx.update(tracks).set({
                    reservedCharacters: sql`GREATEST(0, ${tracks.reservedCharacters} - ${totalChars})`,
                    updatedAt: new Date(),
                  }).where(guard);
                }
                for (const { clip } of submittableBatchQueue) {
                  await tx.update(clips).set({
                    status: canRetrySubmission ? "pending" : "failed",
                    ...(isUncreatedRejection ? { attempts: clip.attempts } : {}),
                    ...(isUncreatedRejection && canRetrySubmission ? { rateLimitRetries: clip.rateLimitRetries + 1 } : {}),
                    error: error instanceof Error ? error.message : "Gemini batch submission failed",
                  }).where(and(eq(clips.id, clip.id), sql`${clips.activeVersionId} IS NULL`));
                }
              });
              if (canRetrySubmission && error instanceof AudioProviderFailure) {
                const retryCount = isUncreatedRejection ? priorRateLimitRetries : Math.max(0, maxAttemptsAfter - 1);
                const retryAfterSeconds = error.retryAfterMs !== undefined ? Math.ceil(error.retryAfterMs / 1000) : 0;
                const defaultDelay = Math.min(900, 15 * 2 ** retryCount);
                const delaySeconds = options?.batchPollDelaySeconds
                  ? batchPollDelayFor(retryCount + 1)
                  : Math.min(900, Math.max(defaultDelay, retryAfterSeconds));
                throw new RequeueDelayedAudioTrack(Math.max(1, delaySeconds));
              }
            }
            throw error;
          }
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const delaySeconds = batchPollDelayFor(1);
          const nextBatchState: GeminiAudioBatchState = {
            jobName: created.name,
            inputFileName: uploaded.name,
            state: created.state,
            clipIds: submittableBatchQueue.map(({ clip }) => clip.id),
            attemptIdsByClipId,
            submittedAt: nowIso,
            lastPolledAt: nowIso,
            nextPollAt: new Date(nowMs + delaySeconds * 1000).toISOString(),
            pollCount: 0,
          };
          await db.transaction(async tx => {
            await fence(tx);
            await tx.update(tracks).set({ geminiBatchState: nextBatchState, updatedAt: new Date() }).where(guard);
          });
          throw new RequeueBatchPollAudioTrack(delaySeconds, created.name, 1);
          }
        } else if (batchQueue.length === 0) {
          await db.transaction(async tx => {
            await fence(tx, true);
            await tx.update(tracks).set({ geminiBatchState: null, updatedAt: new Date() }).where(guard);
          });
        } else {
          try {
            if (signal?.aborted) throw new RequeueAbortedAudioTrack(signal.reason);
            const status = options?.prefetchedBatchStatus && options.prefetchedBatchStatus.name === batchState.jobName
              ? options.prefetchedBatchStatus
              : await batchClient.getBatch(batchState.jobName, signal);
            if (signal?.aborted) throw new RequeueAbortedAudioTrack(signal.reason);
            const nowMs = Date.now();
            const nowIso = new Date(nowMs).toISOString();
            if (status.state === "JOB_STATE_PENDING" || status.state === "JOB_STATE_RUNNING") {
              const nextPollCount = batchState.pollCount + 1;
              const delaySeconds = batchPollDelayFor(nextPollCount);
              await db.transaction(async tx => {
                await fence(tx);
                await tx.update(tracks).set({
                  geminiBatchState: {
                    ...batchState,
                    state: status.state,
                    lastPolledAt: nowIso,
                    nextPollAt: new Date(nowMs + delaySeconds * 1000).toISOString(),
                    pollCount: nextPollCount,
                  },
                  updatedAt: new Date(),
                }).where(guard);
              });
              throw new RequeueBatchPollAudioTrack(delaySeconds, batchState.jobName, nextPollCount);
            }
            if (status.state !== "JOB_STATE_SUCCEEDED") {
              const failureEvidence = await storeJson({
                provider: "google",
                mode: "batch",
                jobName: batchState.jobName,
                state: status.state,
                error: status.error ?? null,
              });
              const attemptIds = Object.values(batchState.attemptIdsByClipId);
              await db.transaction(async tx => {
                await fence(tx, true);
                if (attemptIds.length > 0) {
                  await tx.update(schema.gameAudioAttempts).set({ status: "failed", evidence: failureEvidence }).where(and(inArray(schema.gameAudioAttempts.id, attemptIds), sql`${schema.gameAudioAttempts.status} <> 'succeeded'`));
                }
                if (batchState.clipIds.length > 0) {
                  await tx.update(clips).set({ status: "failed", error: `Gemini batch ${status.state}` }).where(and(eq(clips.trackId, track.id), inArray(clips.id, batchState.clipIds), sql`${clips.activeVersionId} IS NULL`));
                }
                await tx.update(tracks).set({ geminiBatchState: null, updatedAt: new Date() }).where(guard);
              });
              throw new Error(`Gemini audio batch ended with ${status.state}`);
            }

            const rawEntries: unknown[] = status.outputFileName
              ? (await batchClient.downloadFile(status.outputFileName, signal))
                  .split(/\r?\n/u)
                  .map(line => line.trim())
                  .filter(Boolean)
                  .map(line => JSON.parse(line) as unknown)
              : (status.inlinedResponses ?? []);

            const pendingByClipId = new Map(batchQueue.map(item => [item.clip.id, item]));
            const handledClipIds = new Set<string>();
            let failedCount = 0;

            for (let index = 0; index < rawEntries.length; index++) {
              if (signal?.aborted) throw new RequeueAbortedAudioTrack(signal.reason);
              const parsed = extractGeminiBatchResponseAudio(rawEntries[index]);
              const clipId = parsed.key ?? batchState.clipIds[index] ?? null;
              if (!clipId) continue;
              const target = pendingByClipId.get(clipId);
              if (!target) continue;
              handledClipIds.add(clipId);
              const attemptId = batchState.attemptIdsByClipId[clipId];
              if (!parsed.ok) {
                failedCount++;
                const errEvidence = await storeJson({
                  provider: "google",
                  mode: "batch",
                  jobName: batchState.jobName,
                  error: parsed.error,
                  rawError: parsed.rawError,
                });
                await db.transaction(async tx => {
                  await fence(tx, true);
                  if (attemptId) {
                    await tx.update(schema.gameAudioAttempts).set({ status: "failed", evidence: errEvidence }).where(and(eq(schema.gameAudioAttempts.id, attemptId), sql`${schema.gameAudioAttempts.status} <> 'succeeded'`));
                  }
                  await tx.update(clips).set({ status: "failed", error: parsed.error }).where(and(eq(clips.id, clipId), sql`${clips.activeVersionId} IS NULL`));
                });
                continue;
              }
              const mp3Bytes = await transcodeAudioToMp3(parsed.bytes, parsed.mimeType, 24000);
              const audio = await storeBinary(mp3Bytes);
              await readPayload(audio);
              const evidence = await storeJson({
                provider: "google",
                mode: "batch",
                jobName: batchState.jobName,
                sourceMimeType: parsed.mimeType,
                usage: parsed.usage ?? null,
              });
              if (attemptId) {
                await db.transaction(async tx => {
                  await fence(tx, true);
                  await tx.update(schema.gameAudioAttempts).set({ responseAudio: audio, evidence }).where(eq(schema.gameAudioAttempts.id, attemptId));
                });
              }
              const durationMs = await measureAudio(mp3Bytes);
              if (!Number.isFinite(durationMs) || durationMs <= 0) throw new Error("Invalid audio provider duration");
              const batchClipChars = audioCharacters(target.recipe.synthesisText);
              const batchCostMicrousd = estimateAudioAttemptCostMicrousd(batchClipChars, "google", "batch");
              const batchDirectionMeta: AudioClipTakeDirectionMeta = {
                voiceId: target.recipe.voice.voiceId,
                provider: "gemini",
                serviceTier: "batch",
              };
              await db.transaction(async tx => {
                await fence(tx);
                const [version] = await tx.insert(versions).values({
                  clipId: target.clip.id,
                  recipeHash: target.clip.recipeHash,
                  recipe: target.clip.recipe,
                  directionMeta: batchDirectionMeta,
                  costMicrousd: batchCostMicrousd,
                  unpriced: false,
                  audio,
                  durationMs,
                }).returning({ id: versions.id });
                await tx.update(clips).set({ status: "ready", activeVersionId: version!.id, error: null }).where(eq(clips.id, target.clip.id));
                if (attemptId) {
                  await tx.update(schema.gameAudioAttempts).set({
                    status: "succeeded",
                    costMicrousd: batchCostMicrousd,
                    provider: "gemini",
                    serviceTier: "batch",
                    evidence,
                  }).where(eq(schema.gameAudioAttempts.id, attemptId));
                }
                await syncAudioTrackOwnerProductionTasksBestEffort(tx, track.id, track.createdById);
              });
            }

            if (signal?.aborted) throw new RequeueAbortedAudioTrack(signal.reason);
            for (const clipId of batchState.clipIds) {
              if (handledClipIds.has(clipId) || !pendingByClipId.has(clipId)) continue;
              failedCount++;
              const attemptId = batchState.attemptIdsByClipId[clipId];
              const missingEvidence = await storeJson({
                provider: "google",
                mode: "batch",
                jobName: batchState.jobName,
                error: "Clip missing from Gemini batch output",
              });
              await db.transaction(async tx => {
                await fence(tx, true);
                if (attemptId) {
                  await tx.update(schema.gameAudioAttempts).set({ status: "failed", evidence: missingEvidence }).where(and(eq(schema.gameAudioAttempts.id, attemptId), sql`${schema.gameAudioAttempts.status} <> 'succeeded'`));
                }
                await tx.update(clips).set({ status: "failed", error: "Clip missing from Gemini batch output" }).where(and(eq(clips.id, clipId), sql`${clips.activeVersionId} IS NULL`));
              });
            }

            await db.transaction(async tx => {
              await fence(tx, true);
              await tx.update(tracks).set({ geminiBatchState: null, updatedAt: new Date() }).where(guard);
            });
            if (failedCount > 0) {
              throw new Error(`Gemini audio batch completed with ${failedCount} failed clip(s); retry missing clips`);
            }
          } catch (error) {
            if (error instanceof RequeueBatchPollAudioTrack || error instanceof RequeueAbortedAudioTrack) {
              throw error;
            }
            if (signal?.aborted) {
              throw new RequeueAbortedAudioTrack(error);
            }
            const MAX_BATCH_READ_RETRIES = 5;
            if (error instanceof AudioProviderFailure && error.retryable && (batchState.readRetries ?? 0) < MAX_BATCH_READ_RETRIES) {
              const nextReadRetries = (batchState.readRetries ?? 0) + 1;
              const defaultDelay = Math.min(300, 15 * 2 ** (nextReadRetries - 1));
              const retryAfterSeconds = error.retryAfterMs !== undefined ? Math.ceil(error.retryAfterMs / 1000) : 0;
              const delaySeconds = options?.batchPollDelaySeconds
                ? batchPollDelayFor(nextReadRetries)
                : Math.min(300, Math.max(defaultDelay, retryAfterSeconds));
              const nowMs = Date.now();
              const nowIso = new Date(nowMs).toISOString();
              await db.transaction(async tx => {
                await fence(tx);
                await tx.update(tracks).set({
                  geminiBatchState: {
                    ...batchState,
                    lastPolledAt: nowIso,
                    nextPollAt: new Date(nowMs + delaySeconds * 1000).toISOString(),
                    readRetries: nextReadRetries,
                  },
                  updatedAt: new Date(),
                }).where(guard);
              });
              throw new RequeueBatchPollAudioTrack(delaySeconds, batchState.jobName, Math.max(1, batchState.pollCount + 1));
            }
            throw error;
          }
        }
      } finally {
        stopBatchHeartbeat();
      }
    }

    if (clipFailures.length > 0) {
      throw new Error(
        clipFailures.length === 1
          ? clipFailures[0]!
          : `${clipFailures.length} audio clip(s) failed (first: ${clipFailures[0]})`,
      );
    }

    await db.transaction(async tx => {
      let lockedGameStatus: string | undefined;
      if (track.mode === "backfill" && track.predecessorId) {
        // Acquire the game row lock BEFORE locking tracks (fence) to preserve the global
        // games -> game_audio_tracks lock order shared with queue/retry admission.
        const [game] = await tx
          .select({ status: schema.games.status })
          .from(schema.games)
          .where(eq(schema.games.id, track.gameId))
          .for("update");
        lockedGameStatus = game?.status;
      }
      await fence(tx);
      const [missing] = await tx.select({ id: clips.id }).from(clips).where(and(eq(clips.trackId, track.id), sql`${clips.activeVersionId} IS NULL`)).limit(1);
      if (missing) throw new Error("Audio track still has missing clips");
      if (track.mode === "backfill" && track.predecessorId) {
        const [prior] = await tx.select().from(tracks).where(and(eq(tracks.gameId, track.gameId), eq(tracks.active, true))).for("update");
        if (lockedGameStatus !== "completed" || prior?.id !== track.predecessorId) throw new AudioTrackConflict("Audio refresh predecessor changed");
        await tx.update(tracks).set({ active: false, updatedAt: new Date() }).where(eq(tracks.id, prior.id));
      }
      await tx.update(tracks).set({ status: "ready", active: true, readyEventSequence: track.throughEventSequence, geminiBatchState: null, retryAfterAt: null, leaseId: null, leaseExpiresAt: null, updatedAt: new Date(), error: null }).where(guard);
      await tx.update(schema.productionRetrospectiveRetakes).set({ publishedAt: new Date() })
        .where(and(eq(schema.productionRetrospectiveRetakes.trackId, track.id), sql`${schema.productionRetrospectiveRetakes.publishedAt} IS NULL`));
      await finalizeAudioTrackMetering(tx, track.id, "ready");
      await syncAudioTrackOwnerProductionTasksBestEffort(tx, track.id, track.createdById);
    });
    const [completedGame] = await db.select({ gameKind: schema.games.gameKind }).from(schema.games).where(eq(schema.games.id, track.gameId));
    if (completedGame && completedGame.gameKind !== "puzzler") {
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId: track.gameId,
        ...(track.coverage === "full" ? { rewarmCompleted: true } : {}),
      });
    }
  } catch (error) {
    if (error instanceof RequeueDelayedAudioTrack) {
      const retryAfterAt = new Date(Date.now() + error.delaySeconds * 1000);
      const requeued = await db.update(tracks).set({
        status: "queued",
        leaseId: null,
        leaseExpiresAt: null,
        retryAfterAt,
        error: null,
        updatedAt: new Date(),
      }).where(guard).returning({ id: tracks.id });
      if (requeued.length > 0) {
        await syncAudioTrackOwnerProductionTasksBestEffort(db, track.id, track.createdById);
        fireAndForgetAsyncJob("audio_track", track.id, { delaySeconds: error.delaySeconds });
      }
      return true;
    }
    if (error instanceof RequeueBatchPollAudioTrack) {
      const requeued = await db.update(tracks).set({ status: "queued", leaseId: null, leaseExpiresAt: null, error: null, updatedAt: new Date() }).where(guard).returning({ id: tracks.id });
      if (requeued.length > 0) {
        await syncAudioTrackOwnerProductionTasksBestEffort(db, track.id, track.createdById);
        fireAndForgetAsyncJob("audio_track", track.id, {
          delaySeconds: error.delaySeconds,
          payload: {
            geminiBatchJobName: error.jobName,
            pollCount: error.pollCount,
          },
        });
      }
      return true;
    }
    if (error instanceof RequeueAbortedAudioTrack) {
      const requeued = await db.update(tracks).set({ status: "queued", leaseId: null, leaseExpiresAt: null, error: null, updatedAt: new Date() }).where(guard).returning({ id: tracks.id, geminiBatchState: tracks.geminiBatchState });
      const activeBatch = requeued[0]?.geminiBatchState;
      if (requeued.length > 0) {
        await syncAudioTrackOwnerProductionTasksBestEffort(db, track.id, track.createdById);
        fireAndForgetAsyncJob("audio_track", track.id, {
          delaySeconds: 5,
          ...(activeBatch?.jobName
            ? {
                payload: {
                  geminiBatchJobName: activeBatch.jobName,
                  pollCount: Math.max(1, (activeBatch.pollCount ?? 0) + 1),
                },
              }
            : {}),
        });
      }
      return false;
    }
    const failedRow = await db.transaction(async tx => {
      const [updated] = await tx.update(tracks).set({
        status: "failed",
        leaseId: null,
        leaseExpiresAt: null,
        updatedAt: new Date(),
        error: error instanceof Error ? error.message : "Audio generation failed",
      }).where(guard).returning({ id: tracks.id, coverage: tracks.coverage });
      if (updated) {
        await finalizeAudioTrackMetering(tx, track.id, "failed");
        await syncAudioTrackOwnerProductionTasksBestEffort(tx, track.id, track.createdById);
      }
      return updated ?? null;
    });
    if (failedRow?.coverage === "partial") {
      const [failedGame] = await db.select({ gameKind: schema.games.gameKind }).from(schema.games).where(eq(schema.games.id, track.gameId));
      if (failedGame && failedGame.gameKind !== "puzzler") {
        await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId: track.gameId });
      }
    }
  }
  return true;
}

export function startAudioWorker(db: DrizzleDB, canClaim: () => boolean) {
  const controller = new AbortController();
  let pending: Promise<unknown> | null = null;
  const tick = () => {
    if (controller.signal.aborted || pending || !canClaim()) return;
    pending = (async () => {
      const processedTrack = await runAudioTrack(db, generateClipAudio, controller.signal);
      if (!processedTrack && !controller.signal.aborted && canClaim()) {
        const { runAudioClipRetakeJob } = await import("./audio-clip-retake.js");
        await runAudioClipRetakeJob(db, { signal: controller.signal });
      }
    })().catch(error => console.error("[audio] Worker unavailable", error instanceof Error ? error.name : "unknown")).finally(() => { pending = null; });
  };
  const timer = setInterval(tick, 2000); timer.unref(); tick();
  return { async stop() { clearInterval(timer); controller.abort(); await pending; } };
}
