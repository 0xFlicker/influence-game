import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import {
  validateAudioClipDirection,
  type NormalizedAudioClipDirection,
} from "@influence/engine/audio-delivery";
import { microusdToMillicredits } from "@influence/engine/credit-metering";
import type { ProductionAudience } from "@influence/engine/production-moments";
import type {
  AudioClipActivateRequest,
  AudioClipActivateResponse,
  AudioClipRetakeRequest,
  AudioClipRetakeResponse,
  AudioClipTakeDirectionMeta,
  AudioClipTakeItem,
  AudioClipTakesResponse,
  AudioRetakeJobStatus,
  AudioRetakeProvider,
  AudioRetakeServiceTier,
} from "@influence/engine/production-studio-contracts";
import {
  GOOGLE_STOCK_VOICES,
  GOOGLE_TTS_MODEL,
  HOUSE_VOICE,
  HOUSE_VOICE_ID,
  VOICE_ASSIGNMENT_VERSION,
  VOICE_CATALOG_VERSION,
  XAI_STOCK_VOICES,
  stockVoiceById,
  type StockVoice,
  type StockVoiceId,
  type VoiceAssignment,
} from "@influence/engine/voice-catalog";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  audioCharacters,
  audioProviderReportsDispatch,
  AudioProviderFailure,
  generateClipAudio,
  InvalidAudioArtifactError,
  measureAudio,
  type AudioProvider,
} from "./audio-provider.js";
import { audioRecipe, audioSourceHash, readAudioSource, type AudioSourceLine } from "./audio-source.js";
import { AudioTrackConflict, estimateAudioAttemptCostMicrousd } from "./audio-tracks.js";
import { persistGameVoiceDefaults, previewGameVoices } from "./audio-voices.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";
import {
  audioRetakeHoldKey,
  estimateAudioClipsQuote,
  readStudioSessionSpend,
  releaseActiveCreditHoldForTarget,
  reserveCreditHold,
  settleActiveCreditHoldForTarget,
} from "./credit-metering.js";
import { operatorInspectionGameFilter } from "./game-visibility.js";
import { readJson, readPayload, storeBinary, storeFields, storeJson } from "./payload-storage.js";
import { StudioInputError } from "./production-export-selection.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import { sha256StableJson } from "./stable-hash.js";
import { WerewolfGameError } from "./werewolf-games.js";

const retakeJobs = schema.audioClipRetakeJobs;
const tracks = schema.gameAudioTracks;
const clips = schema.gameAudioClips;
const versions = schema.gameAudioVersions;
const attempts = schema.gameAudioAttempts;

const DEFAULT_RETAKE_MAX_WALL_MS = 600_000; // ~10 minutes: hand off safely below Lambda's 15-minute ceiling.
const RETAKE_LEASE_MS = 180_000;
const MAX_RETAKE_ATTEMPTS_PER_CLIP = 3;

export interface AudioClipRetakeItemState {
  momentId: string;
  lineMomentId: string;
  status: "pending" | "ready" | "failed";
  attemptsConsumed?: number;
  undispatchedAuthRetries?: number;
  versionId?: string;
  clipId?: string;
  costMicrousd?: number;
  error?: string;
}

export interface AudioClipRetakeJobPayload {
  version: 1;
  requestHash: string;
  audience?: ProductionAudience;
  items: AudioClipRetakeItemState[];
  direction?: NormalizedAudioClipDirection;
  provider?: AudioRetakeProvider;
  serviceTier?: AudioRetakeServiceTier;
  voiceId?: StockVoiceId;
  autoActivate: boolean;
}

function isPublishableRetakeTrack(track: typeof tracks.$inferSelect): boolean {
  return track.active && (track.mode === "live" || track.status === "ready" || track.coverage === "partial");
}

function mapDbRetakeStatus(status: typeof retakeJobs.$inferSelect.status): AudioRetakeJobStatus {
  if (status === "ready") return "succeeded";
  return status;
}

async function resolveProductionGame(db: Pick<DrizzleDB, "select">, idOrSlug: string) {
  const [game] = await db
    .select({
      id: schema.games.id,
      slug: schema.games.slug,
      gameKind: schema.games.gameKind,
      status: schema.games.status,
    })
    .from(schema.games)
    .where(
      and(
        operatorInspectionGameFilter(),
        or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)),
      ),
    )
    .limit(1);
  if (!game) throw new WerewolfGameError("Production game not found", 404);
  return game;
}

async function refreshOrdinaryGameProjections(db: DrizzleDB, gameId: string, gameKind?: string): Promise<void> {
  const kind = gameKind ?? (
    await db
      .select({ gameKind: schema.games.gameKind })
      .from(schema.games)
      .where(eq(schema.games.id, gameId))
      .limit(1)
  )[0]?.gameKind;
  if (kind && kind !== "puzzler") {
    await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId });
  }
}

function resolveLineForMoment(
  lines: readonly AudioSourceLine[],
  momentId: string,
  audience?: ProductionAudience,
): AudioSourceLine | null {
  const candidates = audience ? lines.filter(line => line.audiences.includes(audience)) : lines;
  return (
    candidates.find(line => line.momentId === momentId)
    ?? candidates.find(line => line.productionMomentId === momentId)
    ?? null
  );
}

function studioAudioUrlForTake(
  gameId: string,
  gameKind: string,
  line: AudioSourceLine,
  versionId: string,
  requestedAudience?: ProductionAudience,
): string {
  const audience: ProductionAudience =
    requestedAudience && line.audiences.includes(requestedAudience)
      ? requestedAudience
      : gameKind === "werewolf"
        ? (line.audiences.includes("omniscient") ? "omniscient" : "mystery")
        : gameKind === "puzzler"
          ? (line.context.endsWith("thinking") || !line.audiences.includes("public") ? "omniscient" : "public")
          : "public";
  const thinking = audience === "mystery" || (gameKind === "puzzler" && audience === "public")
    ? "off"
    : line.context.endsWith("thinking")
      ? "on"
      : "off";
  return `/api/admin/production/games/${encodeURIComponent(gameId)}/audio/${versionId}?audience=${audience}&thinking=${thinking}`;
}

async function resolveSpeakerName(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
  gameKind: string,
  speakerId: string | null,
): Promise<string> {
  if (!speakerId) return "The House";
  if (gameKind === "puzzler") {
    const [seat] = await db
      .select({ frozen: schema.puzzlerSeats.frozen })
      .from(schema.puzzlerSeats)
      .where(and(eq(schema.puzzlerSeats.gameId, gameId), eq(schema.puzzlerSeats.seatId, speakerId)))
      .limit(1);
    if (seat?.frozen) {
      const frozen = await readJson(seat.frozen);
      if (frozen && typeof frozen === "object" && "name" in frozen && typeof frozen.name === "string" && frozen.name.trim()) {
        return frozen.name.trim();
      }
    }
    return speakerId;
  }
  if (gameKind === "werewolf") {
    const [start] = await db
      .select({ event: schema.werewolfEvents.event })
      .from(schema.werewolfEvents)
      .where(eq(schema.werewolfEvents.gameId, gameId))
      .orderBy(asc(schema.werewolfEvents.sequence))
      .limit(1);
    if (start?.event.type === "werewolf.started") {
      const player = start.event.payload.players.find(p => p.id === speakerId);
      if (player?.name) return player.name;
    }
    return speakerId;
  }
  const [seat] = await db
    .select({ persona: schema.gamePlayers.persona })
    .from(schema.gamePlayers)
    .where(and(eq(schema.gamePlayers.gameId, gameId), eq(schema.gamePlayers.id, speakerId)))
    .limit(1);
  if (seat?.persona) {
    try {
      const parsed = JSON.parse(seat.persona) as { name?: unknown };
      if (typeof parsed.name === "string" && parsed.name.trim()) return parsed.name.trim();
    } catch {
      // fall through
    }
  }
  return speakerId;
}

function voiceAssignmentFromStock(stock: StockVoice, seedIdentity: string, origin: VoiceAssignment["origin"]): VoiceAssignment {
  if (stock.provider === "google") {
    return Object.freeze({
      provider: "google",
      model: GOOGLE_TTS_MODEL,
      voiceId: stock.id,
      providerVoiceId: stock.providerVoiceId,
      catalogVersion: VOICE_CATALOG_VERSION,
      assignmentVersion: VOICE_ASSIGNMENT_VERSION,
      seedIdentity,
      origin,
    });
  }
  return Object.freeze({
    provider: "xai",
    voiceId: stock.id,
    catalogVersion: VOICE_CATALOG_VERSION,
    assignmentVersion: VOICE_ASSIGNMENT_VERSION,
    seedIdentity,
    origin,
  });
}

/**
 * Resolve the effective TTS voice for a retake clip while preserving speaker gender consistency
 * when switching providers without an explicit `voiceId` override.
 */
function resolveRetakeVoice(
  defaultVoice: VoiceAssignment,
  requestedProvider: AudioRetakeProvider | undefined,
  requestedVoiceId: StockVoiceId | undefined,
): VoiceAssignment {
  if (requestedVoiceId) {
    const stock = stockVoiceById(requestedVoiceId);
    if (!stock) throw new StudioInputError(`Unknown stock voice ID: ${requestedVoiceId}`);
    if (requestedProvider) {
      const expected = requestedProvider === "gemini" ? "google" : "xai";
      if (stock.provider !== expected) {
        throw new StudioInputError(`Voice ${requestedVoiceId} is incompatible with provider ${requestedProvider}`);
      }
    }
    return voiceAssignmentFromStock(stock, defaultVoice.seedIdentity, "selected");
  }

  if (!requestedProvider) return defaultVoice;
  const targetProvider = requestedProvider === "gemini" ? "google" : "xai";
  if (defaultVoice.provider === targetProvider) return defaultVoice;

  if (targetProvider === "xai" && defaultVoice.origin === "house") {
    return HOUSE_VOICE;
  }

  const defaultStock = stockVoiceById(defaultVoice.voiceId);
  const fullPool: readonly StockVoice[] =
    targetProvider === "google"
      ? GOOGLE_STOCK_VOICES
      : XAI_STOCK_VOICES.filter(voice => voice.id !== HOUSE_VOICE_ID);
  const genderPool = defaultStock
    ? fullPool.filter(voice => voice.gender === defaultStock.gender)
    : fullPool;
  const pool = genderPool.length > 0 ? genderPool : fullPool;
  const digest = createHash("sha256")
    .update(`retake-voice:${targetProvider}:${defaultVoice.seedIdentity}`)
    .digest();
  const index = digest.readUInt32BE(0) % pool.length;
  return voiceAssignmentFromStock(pool[index]!, defaultVoice.seedIdentity, defaultVoice.origin);
}

/**
 * `GET /api/admin/production/games/:id/audio/clips/:momentId/takes`
 * Returns canonical spoken text, speaker/voice defaults, all immutable takes matching `sourceHash`,
 * and any currently queued/running retake job for this moment.
 */
export async function readAudioClipTakes(
  db: DrizzleDB,
  gameIdOrSlug: string,
  momentId: string,
  options: { audience?: ProductionAudience } = {},
): Promise<AudioClipTakesResponse> {
  const game = await resolveProductionGame(db, gameIdOrSlug);
  const [source, existingTracks, activeRetakeRows] = await Promise.all([
    readAudioSource(db, game.id),
    db
      .select()
      .from(tracks)
      .where(eq(tracks.gameId, game.id))
      .orderBy(desc(tracks.active), desc(tracks.createdAt)),
    db
      .select({
        id: retakeJobs.id,
        status: retakeJobs.status,
        momentCount: retakeJobs.momentCount,
        primaryMomentId: retakeJobs.primaryMomentId,
        requestPayload: retakeJobs.requestPayload,
        createdAt: retakeJobs.createdAt,
      })
      .from(retakeJobs)
      .where(and(eq(retakeJobs.gameId, game.id), inArray(retakeJobs.status, ["queued", "running"])))
      .orderBy(desc(retakeJobs.createdAt))
      .limit(10),
  ]);

  const line = resolveLineForMoment(source.lines, momentId, options.audience);
  if (!line) {
    throw new WerewolfGameError("Speakable audio clip not found for this moment", 404);
  }

  const activeTrack = existingTracks.find(track => track.active) ?? existingTracks[0] ?? null;
  const [voices, speakerName] = await Promise.all([
    activeTrack ? readJson(activeTrack.voices) : previewGameVoices(db, game.id),
    resolveSpeakerName(db, game.id, game.gameKind, line.speakerId),
  ]);

  const defaultVoice = voices[line.speakerId ?? "house"] ?? null;
  const defaultVoiceId = defaultVoice?.voiceId ?? null;
  const defaultProvider: AudioRetakeProvider | null = defaultVoice
    ? defaultVoice.provider === "google"
      ? "gemini"
      : "xai"
    : null;

  const expectedSourceHash = audioSourceHash(line);
  let clipId: string | null = null;
  let activeVersionId: string | null = null;
  let takes: AudioClipTakeItem[] = [];

  if (activeTrack) {
    const [clip] = await db
      .select()
      .from(clips)
      .where(
        and(
          eq(clips.trackId, activeTrack.id),
          eq(clips.momentId, line.momentId),
          eq(clips.sourceHash, expectedSourceHash),
        ),
      )
      .limit(1);
    if (clip) {
      clipId = clip.id;
      activeVersionId = clip.activeVersionId;
      const versionRows = await db
        .select()
        .from(versions)
        .where(eq(versions.clipId, clip.id))
        .orderBy(asc(versions.createdAt), asc(versions.id));
      takes = await Promise.all(
        versionRows.map(async (version, index) => {
          let direction: AudioClipTakeDirectionMeta | null = version.directionMeta ?? null;
          if (direction?.vocalCuesApplied && !direction.vocalCuesText && version.recipe) {
            const storedRecipe = await readJson(version.recipe);
            if (storedRecipe.direction?.vocalCuesText) {
              direction = { ...direction, vocalCuesText: storedRecipe.direction.vocalCuesText };
            }
          }
          const hasDirectionOverrides = Boolean(direction?.style || direction?.vocalCuesApplied);
          return {
            versionId: version.id,
            clipId: clip.id,
            momentId,
            sourceHash: clip.sourceHash,
            active: clip.activeVersionId === version.id,
            isOriginal: index === 0 && !hasDirectionOverrides,
            createdAt: version.createdAt.toISOString(),
            durationMs: version.durationMs,
            contentType: version.contentType,
            audioUrl: studioAudioUrlForTake(game.id, game.gameKind, line, version.id, options.audience),
            direction,
            costMicrousd: version.costMicrousd ?? null,
            billedMillicredits:
              version.costMicrousd !== null && version.costMicrousd !== undefined
                ? microusdToMillicredits(version.costMicrousd)
                : null,
            unpriced: version.unpriced,
          };
        }),
      );
    }
  }

  let activeRetakeJob: AudioClipTakesResponse["activeRetakeJob"] = null;
  for (const job of activeRetakeRows) {
    if (job.requestPayload) {
      const payload = (await readJson(job.requestPayload)) as Partial<AudioClipRetakeJobPayload>;
      if (
        Array.isArray(payload.items)
        && payload.items.some(item => item.lineMomentId === line.momentId)
      ) {
        activeRetakeJob = {
          id: job.id,
          status: mapDbRetakeStatus(job.status),
          createdAt: job.createdAt.toISOString(),
        };
        break;
      }
      continue;
    }
    if (job.primaryMomentId === line.momentId || (!options.audience && job.primaryMomentId === momentId)) {
      activeRetakeJob = {
        id: job.id,
        status: mapDbRetakeStatus(job.status),
        createdAt: job.createdAt.toISOString(),
      };
      break;
    }
  }

  return {
    momentId,
    clipId,
    acceptedText: line.formalSpeechText ?? line.text,
    speakerName,
    defaultVoiceId,
    defaultProvider,
    activeVersionId,
    activeRetakeJob,
    takes,
  };
}

/**
 * `POST /api/admin/production/games/:id/audio/clips/retake`
 * Enforces canonical spoken-word lock on every requested clip, computes pre-flight quote,
 * transactionally persists durable `audio_clip_retake_jobs` + credit hold, and dispatches
 * durable async worker `"audio_clip_retake"`.
 */
export async function enqueueAudioClipRetake(
  db: DrizzleDB,
  gameIdOrSlug: string,
  operatorId: string,
  request: AudioClipRetakeRequest,
  options: { studioSessionId?: string; isProducer?: boolean } = {},
): Promise<AudioClipRetakeResponse> {
  const game = await resolveProductionGame(db, gameIdOrSlug);
  if (game.status !== "completed") {
    throw new AudioTrackConflict("Audio clip retakes require a completed game");
  }

  const [source, existingTracks] = await Promise.all([
    readAudioSource(db, game.id),
    db
      .select()
      .from(tracks)
      .where(eq(tracks.gameId, game.id))
      .orderBy(desc(tracks.active), desc(tracks.createdAt)),
  ]);
  const publishableTrack = existingTracks.find(isPublishableRetakeTrack) ?? null;
  const voiceSourceTrack = publishableTrack ?? existingTracks.find(track => track.active) ?? existingTracks[0] ?? null;
  const voices = voiceSourceTrack ? await readJson(voiceSourceTrack.voices) : await previewGameVoices(db, game.id);

  const effectiveVoiceOverride = request.voiceId ?? request.direction?.voiceId;
  const resolvedItems: Array<{
    momentId: string;
    line: AudioSourceLine;
    voice: VoiceAssignment;
    direction: NormalizedAudioClipDirection | undefined;
    provider: AudioRetakeProvider;
    serviceTier: AudioRetakeServiceTier;
  }> = [];

  for (const momentId of request.momentIds) {
    const line = resolveLineForMoment(source.lines, momentId, request.audience);
    if (!line) {
      throw new StudioInputError(`Moment ${momentId} is not a speakable audio line for this game`);
    }
    let normalizedDirection: NormalizedAudioClipDirection | undefined;
    try {
      normalizedDirection = validateAudioClipDirection(
        request.direction,
        line.formalSpeechText ?? line.text,
      );
    } catch (error) {
      throw new StudioInputError(error instanceof Error ? error.message : "Invalid voice direction");
    }
    const defaultVoice = voices[line.speakerId ?? "house"];
    if (!defaultVoice) {
      throw new StudioInputError("Audio speaker has no frozen game voice");
    }
    const voice = resolveRetakeVoice(defaultVoice, request.provider, effectiveVoiceOverride);
    const provider: AudioRetakeProvider = voice.provider === "google" ? "gemini" : "xai";
    const serviceTier: AudioRetakeServiceTier =
      provider === "gemini" ? (request.serviceTier ?? "standard") : "standard";
    resolvedItems.push({
      momentId,
      line,
      voice,
      direction: normalizedDirection,
      provider,
      serviceTier,
    });
  }

  const quote = estimateAudioClipsQuote({
    clips: resolvedItems.map(item => {
      const recipe = audioRecipe(item.line, item.voice, item.direction);
      return {
        characters: audioCharacters(recipe.synthesisText),
        provider: item.provider,
        serviceTier: item.serviceTier,
      };
    }),
  });

  const autoActivate = request.autoActivate ?? true;
  const sharedDirection = resolvedItems[0]?.direction;
  const requestHash = sha256StableJson({
    momentIds: request.momentIds,
    ...(request.audience ? { audience: request.audience } : {}),
    direction: sharedDirection ?? null,
    provider: request.provider ?? null,
    serviceTier: request.serviceTier ?? null,
    voiceId: effectiveVoiceOverride ?? null,
    autoActivate,
  });

  const payload: AudioClipRetakeJobPayload = {
    version: 1,
    requestHash,
    ...(request.audience ? { audience: request.audience } : {}),
    items: resolvedItems.map(item => ({
      momentId: item.momentId,
      lineMomentId: item.line.momentId,
      status: "pending",
    })),
    ...(sharedDirection ? { direction: sharedDirection } : {}),
    ...(request.provider ? { provider: request.provider } : {}),
    ...(request.serviceTier ? { serviceTier: request.serviceTier } : {}),
    ...(effectiveVoiceOverride ? { voiceId: effectiveVoiceOverride } : {}),
    autoActivate,
  };

  const storedValues = await storeFields(
    {
      gameId: game.id,
      trackId: publishableTrack?.id ?? null,
      operatorId,
      requestId: request.requestId,
      studioSessionId: options.studioSessionId ?? null,
      status: "queued" as const,
      momentCount: resolvedItems.length,
      primaryMomentId: resolvedItems.length === 1 ? resolvedItems[0]!.momentId : null,
      completedCount: 0,
      failedCount: 0,
      provider: request.provider ?? resolvedItems[0]?.provider ?? null,
      serviceTier: request.serviceTier ?? resolvedItems[0]?.serviceTier ?? null,
      autoActivate,
      requestPayload: payload as unknown as Record<string, unknown>,
    },
    { requestPayload: "json-gzip" },
  );

  const txResult = await db.transaction(async tx => {
    await tx.select({ id: schema.games.id }).from(schema.games).where(eq(schema.games.id, game.id)).for("update");
    const [existing] = await tx
      .select()
      .from(retakeJobs)
      .where(
        and(
          eq(retakeJobs.gameId, game.id),
          eq(retakeJobs.operatorId, operatorId),
          eq(retakeJobs.requestId, request.requestId),
        ),
      )
      .limit(1);
    if (existing) {
      if (existing.requestPayload) {
        const priorPayload = (await readJson(existing.requestPayload)) as Partial<AudioClipRetakeJobPayload>;
        if (priorPayload.requestHash && priorPayload.requestHash !== requestHash) {
          throw new AudioTrackConflict("Retake requestId was already used with different inputs");
        }
      }
      return { job: existing, created: false };
    }

    const [inserted] = await tx.insert(retakeJobs).values(storedValues).returning();
    await reserveCreditHold(tx, {
      idempotencyKey: audioRetakeHoldKey(inserted!.id),
      userId: operatorId,
      studioSessionId: options.studioSessionId ?? null,
      gameId: game.id,
      operationKind: "audio_clip_retake",
      targetId: inserted!.id,
      holdMillicredits: quote.maxHoldMillicredits,
      isProducer: options.isProducer ?? true,
      preserveExistingBillingMode: true,
    });
    return { job: inserted!, created: true };
  });

  if (txResult.created) {
    fireAndForgetAsyncJob("audio_clip_retake", txResult.job.id);
  }

  const sessionSpend = options.studioSessionId
    ? await readStudioSessionSpend(db, operatorId, options.studioSessionId)
    : undefined;

  return {
    jobId: txResult.job.id,
    status: mapDbRetakeStatus(txResult.job.status),
    momentIds: request.momentIds,
    quote,
    ...(sessionSpend ? { sessionSpend } : {}),
  };
}

/**
 * `POST /api/admin/production/games/:id/audio/clips/:momentId/activate`
 * Atomically hot-swaps `game_audio_clips.active_version_id` without mutating `recipe_hash` or
 * prior `game_audio_versions`, keeping all historical frozen exports pin-safe.
 */
export async function activateAudioClipTake(
  db: DrizzleDB,
  gameIdOrSlug: string,
  momentId: string,
  request: AudioClipActivateRequest,
  options: { operatorId: string; studioSessionId?: string },
): Promise<AudioClipActivateResponse> {
  const game = await resolveProductionGame(db, gameIdOrSlug);
  const source = await readAudioSource(db, game.id);
  const line = resolveLineForMoment(source.lines, momentId, request.audience);
  if (!line) {
    throw new WerewolfGameError("Speakable audio clip not found for this moment", 404);
  }
  const expectedSourceHash = audioSourceHash(line);

  const activated = await db.transaction(async tx => {
    const [row] = await tx
      .select({
        versionId: versions.id,
        durationMs: versions.durationMs,
        clipId: clips.id,
        clipMomentId: clips.momentId,
        clipSourceHash: clips.sourceHash,
        trackId: tracks.id,
        trackGameId: tracks.gameId,
      })
      .from(versions)
      .innerJoin(clips, eq(clips.id, versions.clipId))
      .innerJoin(tracks, eq(tracks.id, clips.trackId))
      .where(and(eq(versions.id, request.versionId), eq(tracks.gameId, game.id)))
      .limit(1);

    if (!row) {
      throw new WerewolfGameError("Audio version not found for this game", 404);
    }
    if (row.clipMomentId !== line.momentId) {
      throw new StudioInputError("Audio version does not belong to this moment");
    }
    if (row.clipSourceHash !== expectedSourceHash) {
      throw new StudioInputError("Audio version source hash does not match canonical text");
    }

    // Update ONLY active_version_id (never clobber clip.recipeHash or prior versions!).
    await tx
      .update(clips)
      .set({
        activeVersionId: row.versionId,
        status: "ready",
        error: null,
      })
      .where(eq(clips.id, row.clipId));

    await tx
      .update(tracks)
      .set({ updatedAt: new Date() })
      .where(eq(tracks.id, row.trackId));

    return row;
  });

  await refreshOrdinaryGameProjections(db, game.id, game.gameKind);

  const sessionSpend = options.studioSessionId
    ? await readStudioSessionSpend(db, options.operatorId, options.studioSessionId)
    : undefined;

  return {
    momentId,
    clipId: activated.clipId,
    activeVersionId: activated.versionId,
    publicationVersion: `${activated.trackId}:${activated.versionId}`,
    audioUrl: studioAudioUrlForTake(game.id, game.gameKind, line, activated.versionId, request.audience),
    durationMs: activated.durationMs,
    ...(sessionSpend ? { sessionSpend } : {}),
  };
}

// ============================================================================
// Durable `audio_clip_retake` Worker
// ============================================================================

export type ClaimedAudioClipRetakeJob = typeof retakeJobs.$inferSelect & {
  hydratedPayload: AudioClipRetakeJobPayload;
};

export async function claimAudioClipRetakeJob(
  db: DrizzleDB,
  owner: string,
  onlyJobId?: string,
): Promise<ClaimedAudioClipRetakeJob | null> {
  const claimed = await db.transaction(async tx => {
    const [next] = await tx
      .select()
      .from(retakeJobs)
      .where(
        and(
          onlyJobId ? eq(retakeJobs.id, onlyJobId) : undefined,
          sql`${retakeJobs.status} = 'queued' OR (${retakeJobs.status} = 'running' AND (${retakeJobs.leaseUntil} IS NULL OR ${retakeJobs.leaseUntil} <= now()))`,
        ),
      )
      .orderBy(asc(retakeJobs.createdAt), asc(retakeJobs.id))
      .for("update", { skipLocked: true })
      .limit(1);
    if (!next) return null;
    const now = new Date();
    const [updated] = await tx
      .update(retakeJobs)
      .set({
        status: "running",
        owner,
        leaseUntil: new Date(now.getTime() + RETAKE_LEASE_MS),
        updatedAt: now,
      })
      .where(eq(retakeJobs.id, next.id))
      .returning();
    return updated ?? null;
  });
  if (!claimed) return null;
  if (!claimed.requestPayload) {
    throw new Error(`Audio clip retake job ${claimed.id} is missing its request payload`);
  }
  const hydratedPayload = (await readJson(claimed.requestPayload)) as unknown as AudioClipRetakeJobPayload;
  return { ...claimed, hydratedPayload };
}

class RequeueRetakeJob extends Error {
  constructor(readonly delaySeconds: number, message: string) {
    super(message);
  }
}

export interface RunAudioClipRetakeOptions {
  onlyJobId?: string;
  provider?: AudioProvider;
  signal?: AbortSignal;
  maxWallMs?: number;
  leaseHeartbeatIntervalMs?: number;
  backoffMs?: (attempt: number, provider: "xai" | "google", retryAfterMs?: number) => number;
}

function defaultRetakeBackoffMs(attempt: number, provider: "xai" | "google", retryAfterMs?: number): number {
  const base = provider === "google" ? 2_000 * 2 ** attempt : 1_000 * 2 ** attempt;
  return Math.min(30_000, Math.max(base, retryAfterMs ?? 0));
}

async function ensureRetakeTrackAndVoices(
  db: DrizzleDB,
  gameId: string,
  operatorId: string,
  source: Awaited<ReturnType<typeof readAudioSource>>,
): Promise<{ trackId: string; voices: Record<string, VoiceAssignment> }> {
  const existing = await db
    .select()
    .from(tracks)
    .where(eq(tracks.gameId, gameId))
    .orderBy(desc(tracks.active), desc(tracks.createdAt));
  const current = existing.find(isPublishableRetakeTrack) ?? null;
  if (current) {
    const voices = await readJson(current.voices);
    const needsManifestRefresh =
      !current.manifest
      || (current.coverage === "partial" && current.throughEventSequence < source.throughEventSequence);
    if (needsManifestRefresh) {
      const manifest = await storeJson(source);
      await db
        .update(tracks)
        .set({
          manifest,
          throughEventSequence: source.throughEventSequence,
          ...(current.coverage === "partial" ? { readyEventSequence: source.throughEventSequence } : {}),
          updatedAt: new Date(),
        })
        .where(eq(tracks.id, current.id));
    }
    return { trackId: current.id, voices };
  }

  // Preserve frozen voices from any existing (e.g. failed inactive full backfill) track so
  // speaker identities remain consistent while creating a publishable active partial track.
  const voiceSource = existing[0] ?? null;
  const voices = voiceSource ? await readJson(voiceSource.voices) : await previewGameVoices(db, gameId);
  const [voicesPayload, manifestPayload] = await Promise.all([storeJson(voices), storeJson(source)]);
  const created = await db.transaction(async tx => {
    await tx.select({ id: schema.games.id }).from(schema.games).where(eq(schema.games.id, gameId)).for("update");
    const [raceActive] = await tx
      .select()
      .from(tracks)
      .where(and(eq(tracks.gameId, gameId), eq(tracks.active, true)))
      .limit(1);
    if (raceActive) {
      if (isPublishableRetakeTrack(raceActive)) {
        return { trackId: raceActive.id, raceVoices: raceActive.voices, needsManifest: !raceActive.manifest };
      }
      if (raceActive.status === "failed") {
        await tx
          .update(tracks)
          .set({ active: false, updatedAt: new Date() })
          .where(eq(tracks.id, raceActive.id));
      } else {
        throw new AudioTrackConflict("An audio generation track is currently running for this game");
      }
    }
    if (existing.length === 0) {
      await persistGameVoiceDefaults(tx, gameId, voices);
    }
    const [inserted] = await tx
      .insert(tracks)
      .values({
        gameId,
        mode: "backfill",
        coverage: "partial",
        geminiDeliveryMode: "flex",
        status: "ready",
        active: true,
        voices: voicesPayload,
        manifest: manifestPayload,
        budgetUsd: 0,
        throughEventSequence: source.throughEventSequence,
        readyEventSequence: source.throughEventSequence,
        createdById: operatorId,
      })
      .returning({ id: tracks.id });
    return { trackId: inserted!.id, raceVoices: null, needsManifest: false };
  });
  if (created.raceVoices) {
    if (created.needsManifest) {
      await db
        .update(tracks)
        .set({
          manifest: manifestPayload,
          throughEventSequence: source.throughEventSequence,
          updatedAt: new Date(),
        })
        .where(eq(tracks.id, created.trackId));
    }
    return { trackId: created.trackId, voices: await readJson(created.raceVoices) };
  }
  return { trackId: created.trackId, voices };
}

/**
 * Claim and execute one durable `audio_clip_retake` job.
 * - Checkpoints progress in `audio_clip_retake_jobs` + S3 `request_payload` after every clip.
 * - Hands off cleanly via `delaySeconds: 1` re-enqueue if wall-clock exceeds `maxWallMs` (~10m).
 * - Preserves pin safety: inserts immutable `game_audio_versions` with S3 `recipe_object` +
 *   SQL `direction_meta` + `cost_microusd`, and only updates `active_version_id` when `autoActivate` is true.
 * - Settles or releases the `audioRetakeHoldKey` credit hold on terminal completion.
 */
export async function runAudioClipRetakeJob(
  db: DrizzleDB,
  options: RunAudioClipRetakeOptions = {},
): Promise<"idle" | "processed" | "requeued" | "interrupted"> {
  const signal = options.signal;
  if (signal?.aborted) return "interrupted";

  const owner = randomUUID();
  const job = await claimAudioClipRetakeJob(db, owner, options.onlyJobId);
  if (!job) return "idle";

  const guard = and(
    eq(retakeJobs.id, job.id),
    eq(retakeJobs.owner, owner),
    eq(retakeJobs.status, "running"),
  );
  const fence = async (tx: Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0]) => {
    const [owned] = await tx
      .select({ id: retakeJobs.id })
      .from(retakeJobs)
      .where(and(guard, sql`${retakeJobs.leaseUntil} > now()`))
      .for("update");
    if (!owned) throw new Error("Audio retake worker lease lost");
  };

  const heartbeatIntervalMs = options.leaseHeartbeatIntervalMs ?? 30_000;
  const heartbeat = setInterval(() => {
    if (signal?.aborted) return;
    void db
      .update(retakeJobs)
      .set({ leaseUntil: new Date(Date.now() + RETAKE_LEASE_MS), updatedAt: new Date() })
      .where(guard)
      .catch(() => {});
  }, heartbeatIntervalMs);
  heartbeat.unref();

  const provider = options.provider ?? generateClipAudio;
  const backoffFor = options.backoffMs ?? defaultRetakeBackoffMs;
  const maxWallMs = options.maxWallMs ?? DEFAULT_RETAKE_MAX_WALL_MS;
  const startedWallMs = Date.now();
  const payload: AudioClipRetakeJobPayload = {
    ...job.hydratedPayload,
    items: job.hydratedPayload.items.map(item => ({ ...item })),
  };

  let completedCount = payload.items.filter(item => item.status === "ready").length;
  let failedCount = payload.items.filter(item => item.status === "failed").length;
  let processedInThisRun = 0;
  let activatedAny = false;

  try {
    if (signal?.aborted) throw new RequeueRetakeJob(5, "Retake aborted before start");

    const [game] = await db
      .select({ status: schema.games.status })
      .from(schema.games)
      .where(eq(schema.games.id, job.gameId))
      .limit(1);
    if (!game || game.status === "cancelled") {
      throw new Error("Audio retake stopped because the game was cancelled");
    }

    const source = await readAudioSource(db, job.gameId);
    const { trackId, voices } = await ensureRetakeTrackAndVoices(db, job.gameId, job.operatorId, source);
    if (job.trackId !== trackId) {
      await db.update(retakeJobs).set({ trackId, updatedAt: new Date() }).where(guard);
    }

    for (let index = 0; index < payload.items.length; index++) {
      const item = payload.items[index]!;
      if (item.status !== "pending") continue;

      if (signal?.aborted) {
        throw new RequeueRetakeJob(5, "Retake aborted before next clip");
      }
      if (processedInThisRun > 0 && Date.now() - startedWallMs >= maxWallMs) {
        throw new RequeueRetakeJob(1, "Retake slice wall-time budget reached; handing off");
      }
      processedInThisRun++;

      const line =
        source.lines.find(row => row.momentId === item.lineMomentId)
        ?? resolveLineForMoment(source.lines, item.momentId, payload.audience);
      if (!line) {
        item.status = "failed";
        item.error = `Moment ${item.momentId} is no longer a speakable audio line`;
        failedCount++;
        const checkpointPayload = await storeJson(payload as unknown as Record<string, unknown>);
        await db.transaction(async tx => {
          await fence(tx);
          await tx
            .update(retakeJobs)
            .set({
              completedCount,
              failedCount,
              requestPayload: checkpointPayload,
              updatedAt: new Date(),
            })
            .where(guard);
        });
        continue;
      }

      const defaultVoice = voices[line.speakerId ?? "house"];
      if (!defaultVoice) {
        throw new Error(`No frozen voice for speaker ${line.speakerId ?? "house"}`);
      }
      const effectiveVoice = resolveRetakeVoice(
        defaultVoice,
        payload.provider,
        payload.voiceId ?? payload.direction?.voiceId,
      );
      const normalizedDirection = validateAudioClipDirection(
        payload.direction,
        line.formalSpeechText ?? line.text,
      );
      const directedRecipe = audioRecipe(line, effectiveVoice, normalizedDirection);
      const directedRecipeHash = sha256StableJson(directedRecipe);
      const directedRecipeObject = await storeJson(directedRecipe);
      const sourceHash = audioSourceHash(line);

      // Ensure a clip row exists on `trackId` (with baseline recipe untouched if it already exists).
      const baselineRecipe = audioRecipe(line, defaultVoice);
      const baselineRecipeHash = sha256StableJson(baselineRecipe);
      const baselineRecipeObject = await storeJson(baselineRecipe);

      const clipId = await db.transaction(async tx => {
        await fence(tx);
        const [existingClip] = await tx
          .select({ id: clips.id })
          .from(clips)
          .where(and(eq(clips.trackId, trackId), eq(clips.momentId, line.momentId)))
          .limit(1);
        if (existingClip) return existingClip.id;
        const [inserted] = await tx
          .insert(clips)
          .values({
            trackId,
            momentId: line.momentId,
            sourceHash,
            recipeHash: baselineRecipeHash,
            recipe: baselineRecipeObject,
            status: "pending",
          })
          .onConflictDoNothing()
          .returning({ id: clips.id });
        if (inserted) return inserted.id;
        const [raced] = await tx
          .select({ id: clips.id })
          .from(clips)
          .where(and(eq(clips.trackId, trackId), eq(clips.momentId, line.momentId)))
          .limit(1);
        return raced!.id;
      });

      const attemptProvider: AudioRetakeProvider = effectiveVoice.provider === "google" ? "gemini" : "xai";
      const attemptTier: AudioRetakeServiceTier =
        attemptProvider === "gemini" ? (payload.serviceTier ?? "standard") : "standard";
      const characters = audioCharacters(directedRecipe.synthesisText);

      // Count prior dispatched attempts by stable (job.id, line.momentId) across track replacements,
      // and combine with the item's durable checkpointed counter so active-track replacement never
      // resets the per-clip attempt allowance. Also check for an already-committed succeeded attempt
      // and its retained version so recovery never re-synthesizes or falsely fails a completed clip.
      const priorAttemptState = await db.transaction(async tx => {
        await fence(tx);
        const [agg] = await tx
          .select({ count: sql<number>`COUNT(*)::int` })
          .from(attempts)
          .innerJoin(clips, eq(clips.id, attempts.clipId))
          .where(
            and(
              eq(attempts.leaseId, job.id),
              eq(clips.momentId, line.momentId),
              sql`NOT (${attempts.status} = 'failed' AND ${attempts.billableCharacters} = 0 AND ${attempts.costMicrousd} = 0)`,
            ),
          );
        const [succeededAttempt] = await tx
          .select({
            attemptId: attempts.id,
            clipId: attempts.clipId,
            costMicrousd: attempts.costMicrousd,
            responseAudio: attempts.responseAudio,
          })
          .from(attempts)
          .innerJoin(clips, eq(clips.id, attempts.clipId))
          .where(
            and(
              eq(attempts.leaseId, job.id),
              eq(clips.momentId, line.momentId),
              eq(attempts.status, "succeeded"),
            ),
          )
          .orderBy(desc(attempts.createdAt), desc(attempts.id))
          .limit(1);
        let recoveredVersion: typeof versions.$inferSelect | null = null;
        if (succeededAttempt) {
          const responseSha = succeededAttempt.responseAudio?.sha256;
          if (!responseSha) {
            throw new Error(
              `Retake recovery found succeeded attempt ${succeededAttempt.attemptId} without retained response audio identity`,
            );
          }
          const [matchedVersion] = await tx
            .select()
            .from(versions)
            .where(
              and(
                eq(versions.clipId, succeededAttempt.clipId),
                eq(versions.recipeHash, directedRecipeHash),
                sql`${versions.audio}->>'sha256' = ${responseSha}`,
              ),
            )
            .orderBy(desc(versions.createdAt), desc(versions.id))
            .limit(1);
          if (!matchedVersion) {
            throw new Error(
              `Retake recovery found succeeded attempt ${succeededAttempt.attemptId} without its matching retained audio version`,
            );
          }
          recoveredVersion = matchedVersion;
        }
        return {
          dbConsumedAttempts: agg?.count ?? 0,
          succeededAttempt: succeededAttempt ?? null,
          recoveredVersion,
        };
      });
      const priorConsumedAttempts = Math.max(item.attemptsConsumed ?? 0, priorAttemptState.dbConsumedAttempts);
      item.attemptsConsumed = priorConsumedAttempts;

      if (priorAttemptState.succeededAttempt && priorAttemptState.recoveredVersion) {
        const recovered = priorAttemptState.recoveredVersion;
        const reuseSameClip = priorAttemptState.succeededAttempt.clipId === clipId;
        const recoveredVersionId = reuseSameClip ? recovered.id : randomUUID();
        const recoveredCostMicrousd =
          priorAttemptState.succeededAttempt.costMicrousd ?? recovered.costMicrousd ?? undefined;
        const recoveredItem: AudioClipRetakeItemState = {
          ...item,
          status: "ready",
          clipId,
          versionId: recoveredVersionId,
          ...(recoveredCostMicrousd !== undefined ? { costMicrousd: recoveredCostMicrousd } : {}),
          attemptsConsumed: priorConsumedAttempts,
        };
        const recoveredPayload: AudioClipRetakeJobPayload = {
          ...payload,
          items: payload.items.map((entry, idx) => (idx === index ? recoveredItem : entry)),
        };
        const checkpointPayload = await storeJson(recoveredPayload as unknown as Record<string, unknown>);
        await db.transaction(async tx => {
          await fence(tx);
          if (!reuseSameClip) {
            await tx.insert(versions).values({
              id: recoveredVersionId,
              clipId,
              recipeHash: recovered.recipeHash,
              recipe: recovered.recipe ?? directedRecipeObject,
              directionMeta: recovered.directionMeta,
              costMicrousd: 0,
              unpriced: recovered.unpriced,
              audio: recovered.audio,
              durationMs: recovered.durationMs,
              contentType: recovered.contentType,
            });
          }
          if (payload.autoActivate) {
            await tx
              .update(clips)
              .set({
                activeVersionId: recoveredVersionId,
                status: "ready",
                error: null,
              })
              .where(eq(clips.id, clipId));
            await tx
              .update(tracks)
              .set({ updatedAt: new Date() })
              .where(eq(tracks.id, trackId));
          }
          const [agg] = await tx
            .select({ totalCost: sql<string | null>`SUM(${attempts.costMicrousd})::bigint` })
            .from(attempts)
            .where(eq(attempts.leaseId, job.id));
          await tx
            .update(retakeJobs)
            .set({
              completedCount: completedCount + 1,
              failedCount,
              costMicrousd: agg?.totalCost !== null && agg?.totalCost !== undefined ? Number(agg.totalCost) : null,
              requestPayload: checkpointPayload,
              updatedAt: new Date(),
            })
            .where(guard);
        });
        payload.items[index] = recoveredItem;
        completedCount++;
        if (payload.autoActivate) activatedAny = true;
        continue;
      }

      let clipDone = false;
      let terminalFailureCommitted = false;
      let clipError: string | null =
        priorConsumedAttempts >= MAX_RETAKE_ATTEMPTS_PER_CLIP
          ? `Audio retake attempt allowance (${MAX_RETAKE_ATTEMPTS_PER_CLIP}) exhausted across worker interruptions`
          : null;
      let undispatchedAuthRetries = item.undispatchedAuthRetries ?? 0;
      const MAX_UNDISPATCHED_AUTH_RETRIES = 3;

      for (let attempt = priorConsumedAttempts; attempt < MAX_RETAKE_ATTEMPTS_PER_CLIP; attempt++) {
        if (signal?.aborted) {
          throw new RequeueRetakeJob(5, "Retake aborted before provider dispatch");
        }
        const requestEvidence = await storeJson({
          retakeJobId: job.id,
          recipeHash: directedRecipeHash,
          request: directedRecipe,
          requestedServiceTier: attemptTier,
        });
        const attemptId = await db.transaction(async tx => {
          await fence(tx);
          const [row] = await tx
            .insert(attempts)
            .values({
              clipId,
              leaseId: job.id,
              status: "dispatched",
              billableCharacters: characters,
              costMicrousd: null,
              provider: attemptProvider,
              serviceTier: attemptTier,
              evidence: requestEvidence,
            })
            .returning({ id: attempts.id });
          return row!.id;
        });

        let providerDispatched = false;
        let result;
        try {
          signal?.throwIfAborted();
          providerDispatched = !audioProviderReportsDispatch(provider);
          result = await provider(
            directedRecipe,
            signal,
            {
              ...(attemptProvider === "gemini" ? { geminiServiceTier: attemptTier } : {}),
              onDispatchStart: () => {
                providerDispatched = true;
              },
            },
          );
        } catch (error) {
          if (signal?.aborted) {
            const effectiveProviderDispatched = providerDispatched
              && !(error instanceof AudioProviderFailure && error.dispatched === false);
            if (!effectiveProviderDispatched) {
              // Confirmed pre-dispatch abort: remove the unused row so no attempt allowance is consumed.
              await db.transaction(async tx => {
                await fence(tx);
                await tx.delete(attempts).where(eq(attempts.id, attemptId));
              });
              throw new RequeueRetakeJob(5, "Retake aborted before provider dispatch; requeueing");
            }
            const abortEvidence = await storeJson({
              retakeJobId: job.id,
              aborted: true,
              dispatched: true,
              failure: error instanceof Error ? error.message : "Retake synthesis aborted",
            });
            item.attemptsConsumed = attempt + 1;
            const abortCheckpointPayload = await storeJson(payload as unknown as Record<string, unknown>);
            await db.transaction(async tx => {
              await fence(tx);
              await tx
                .update(attempts)
                .set({
                  status: "failed",
                  billableCharacters: characters,
                  costMicrousd: estimateAudioAttemptCostMicrousd(characters, effectiveVoice.provider, attemptTier),
                  evidence: abortEvidence,
                })
                .where(eq(attempts.id, attemptId));
              await tx
                .update(retakeJobs)
                .set({
                  requestPayload: abortCheckpointPayload,
                  updatedAt: new Date(),
                })
                .where(guard);
            });
            throw new RequeueRetakeJob(5, "Retake synthesis aborted; requeueing");
          }

          const isUnbilled429 = error instanceof AudioProviderFailure && error.retryable && error.status === 429;
          const isUndispatchedAuth = error instanceof AudioProviderFailure && error.dispatched === false;
          const isUnbilledFailure = isUnbilled429 || isUndispatchedAuth;
          const canRetryUndispatchedAuth =
            isUndispatchedAuth
            && error instanceof AudioProviderFailure
            && error.retryable
            && undispatchedAuthRetries < MAX_UNDISPATCHED_AUTH_RETRIES;
          const canRetry =
            canRetryUndispatchedAuth
            || (!isUndispatchedAuth && error instanceof AudioProviderFailure && error.retryable && attempt + 1 < MAX_RETAKE_ATTEMPTS_PER_CLIP);
          const failEvidence = await storeJson(
            error instanceof AudioProviderFailure
              ? error.evidence
              : { retakeJobId: job.id, failure: error instanceof Error ? error.message : "Audio retake failed" },
          );
          const clipFailureMessage = error instanceof Error ? error.message : "Audio retake failed";
          const authBackoffAttempt = undispatchedAuthRetries;
          if (canRetryUndispatchedAuth) {
            undispatchedAuthRetries++;
            item.undispatchedAuthRetries = undispatchedAuthRetries;
          } else if (!isUndispatchedAuth) {
            item.attemptsConsumed = attempt + 1;
          }
          const commitTerminalAuthFailure = isUndispatchedAuth && !canRetry;
          if (commitTerminalAuthFailure) {
            item.status = "failed";
            item.error = clipFailureMessage;
            failedCount++;
          }
          const failCheckpointPayload = await storeJson(payload as unknown as Record<string, unknown>);
          await db.transaction(async tx => {
            await fence(tx);
            await tx
              .update(attempts)
              .set({
                status: "failed",
                billableCharacters: isUnbilledFailure ? 0 : characters,
                costMicrousd: isUnbilledFailure
                  ? 0
                  : estimateAudioAttemptCostMicrousd(characters, effectiveVoice.provider, attemptTier),
                evidence: failEvidence,
              })
              .where(eq(attempts.id, attemptId));
            const costPatch = commitTerminalAuthFailure
              ? await tx
                  .select({ totalCost: sql<string | null>`SUM(${attempts.costMicrousd})::bigint` })
                  .from(attempts)
                  .where(eq(attempts.leaseId, job.id))
                  .then(([agg]) => ({
                    completedCount,
                    failedCount,
                    costMicrousd: agg?.totalCost !== null && agg?.totalCost !== undefined ? Number(agg.totalCost) : null,
                  }))
              : {};
            await tx
              .update(retakeJobs)
              .set({
                ...costPatch,
                requestPayload: failCheckpointPayload,
                updatedAt: new Date(),
              })
              .where(guard);
          });
          clipError = clipFailureMessage;
          if (commitTerminalAuthFailure) {
            terminalFailureCommitted = true;
          }
          if (!canRetry) break;
          const delayMs = backoffFor(
            canRetryUndispatchedAuth ? authBackoffAttempt : attempt,
            effectiveVoice.provider,
            error instanceof AudioProviderFailure ? error.retryAfterMs : undefined,
          );
          if (canRetryUndispatchedAuth) {
            attempt--;
          }
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(timer);
              reject(new RequeueRetakeJob(5, "Retake aborted during retry backoff"));
            };
            const timer = setTimeout(() => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            }, delayMs);
            if (signal?.aborted) {
              onAbort();
              return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
          });
          continue;
        }

        const effectiveTier: AudioRetakeServiceTier =
          attemptProvider === "gemini"
            ? result.evidence.effectiveServiceTier === "flex" || result.evidence.effectiveServiceTier === "standard"
              ? result.evidence.effectiveServiceTier
              : attemptTier
            : "standard";
        const attemptCostMicrousd = estimateAudioAttemptCostMicrousd(
          characters,
          effectiveVoice.provider,
          effectiveTier,
        );

        const recordInvalidArtifactFailure = async (failureMessage: string) => {
          const invalidEvidence = await storeJson({
            retakeJobId: job.id,
            providerEvidence: result.evidence,
            validationFailure: failureMessage,
          });
          item.attemptsConsumed = attempt + 1;
          const failCheckpointPayload = await storeJson(payload as unknown as Record<string, unknown>);
          await db.transaction(async tx => {
            await fence(tx);
            await tx
              .update(attempts)
              .set({
                status: "failed",
                billableCharacters: characters,
                costMicrousd: attemptCostMicrousd,
                provider: attemptProvider,
                serviceTier: effectiveTier,
                evidence: invalidEvidence,
              })
              .where(eq(attempts.id, attemptId));
            await tx
              .update(retakeJobs)
              .set({
                requestPayload: failCheckpointPayload,
                updatedAt: new Date(),
              })
              .where(guard);
          });
          clipError = failureMessage;
        };

        if (!result.bytes.byteLength) {
          await recordInvalidArtifactFailure("Empty audio provider artifact");
          break;
        }
        let durationMs: number;
        try {
          durationMs = result.durationMs ?? (await measureAudio(result.bytes));
        } catch (measureError) {
          if (measureError instanceof InvalidAudioArtifactError) {
            await recordInvalidArtifactFailure(measureError.message);
            break;
          }
          throw measureError;
        }
        if (!Number.isFinite(durationMs) || durationMs <= 0) {
          await recordInvalidArtifactFailure("Invalid audio provider duration");
          break;
        }
        const audio = await storeBinary(result.bytes);
        await readPayload(audio);
        const evidence = await storeJson(result.evidence);
        // Keep only operational direction flags and identifiers in Postgres SQL JSONB;
        // full vocal-cue text lives exclusively in the private payload recipe object.
        const directionMeta: AudioClipTakeDirectionMeta = {
          ...(normalizedDirection?.style ? { style: normalizedDirection.style } : {}),
          ...(normalizedDirection?.vocalCuesText ? { vocalCuesApplied: true } : {}),
          voiceId: effectiveVoice.voiceId,
          provider: attemptProvider,
          serviceTier: effectiveTier,
        };

        // Pre-allocate the immutable version ID and upload the updated checkpoint payload outside
        // the DB transaction so version creation, attempt completion, optional clip activation,
        // and retake job checkpointing commit in one atomic PostgreSQL transaction.
        const versionId = randomUUID();
        const completedItem: AudioClipRetakeItemState = {
          ...item,
          status: "ready",
          clipId,
          versionId,
          costMicrousd: attemptCostMicrousd,
          attemptsConsumed: attempt + 1,
        };
        const nextPayload: AudioClipRetakeJobPayload = {
          ...payload,
          items: payload.items.map((entry, idx) => (idx === index ? completedItem : entry)),
        };
        const checkpointPayload = await storeJson(nextPayload as unknown as Record<string, unknown>);

        await db.transaction(async tx => {
          await fence(tx);
          await tx.insert(versions).values({
            id: versionId,
            clipId,
            recipeHash: directedRecipeHash,
            recipe: directedRecipeObject,
            directionMeta,
            costMicrousd: attemptCostMicrousd,
            unpriced: false,
            audio,
            durationMs,
          });
          await tx
            .update(attempts)
            .set({
              status: "succeeded",
              costMicrousd: attemptCostMicrousd,
              provider: attemptProvider,
              serviceTier: effectiveTier,
              responseAudio: audio,
              evidence,
            })
            .where(eq(attempts.id, attemptId));
          if (payload.autoActivate) {
            // Leave clip.recipeHash untouched for pin-safe historical exports.
            await tx
              .update(clips)
              .set({
                activeVersionId: versionId,
                status: "ready",
                error: null,
              })
              .where(eq(clips.id, clipId));
            await tx
              .update(tracks)
              .set({ updatedAt: new Date() })
              .where(eq(tracks.id, trackId));
          }
          const [agg] = await tx
            .select({ totalCost: sql<string | null>`SUM(${attempts.costMicrousd})::bigint` })
            .from(attempts)
            .where(eq(attempts.leaseId, job.id));
          await tx
            .update(retakeJobs)
            .set({
              completedCount: completedCount + 1,
              failedCount,
              costMicrousd: agg?.totalCost !== null && agg?.totalCost !== undefined ? Number(agg.totalCost) : null,
              requestPayload: checkpointPayload,
              updatedAt: new Date(),
            })
            .where(guard);
        });

        payload.items[index] = completedItem;
        completedCount++;
        if (payload.autoActivate) activatedAny = true;

        clipDone = true;
        break;
      }

      if (!clipDone && !terminalFailureCommitted) {
        item.status = "failed";
        item.error = clipError ?? "Audio retake failed";
        failedCount++;
        const checkpointPayload = await storeJson(payload as unknown as Record<string, unknown>);
        await db.transaction(async tx => {
          await fence(tx);
          const [agg] = await tx
            .select({ totalCost: sql<string | null>`SUM(${attempts.costMicrousd})::bigint` })
            .from(attempts)
            .where(eq(attempts.leaseId, job.id));
          await tx
            .update(retakeJobs)
            .set({
              completedCount,
              failedCount,
              costMicrousd: agg?.totalCost !== null && agg?.totalCost !== undefined ? Number(agg.totalCost) : null,
              requestPayload: checkpointPayload,
              updatedAt: new Date(),
            })
            .where(guard);
        });
      }
    }

    // All items finished (ready or failed) — finalize job and settle/release hold cleanly.
    const finalStatus = failedCount === 0 ? "ready" : "failed";
    const firstFailure = payload.items.find(item => item.status === "failed")?.error ?? null;
    const failureMessage =
      failedCount === 0
        ? null
        : failedCount === 1 && firstFailure
          ? firstFailure
          : `${failedCount} of ${payload.items.length} retake clips failed${firstFailure ? `: ${firstFailure}` : ""}`;

    const finalPayload = await storeJson(payload as unknown as Record<string, unknown>);
    await db.transaction(async tx => {
      await fence(tx);
      const [agg] = await tx
        .select({
          totalCost: sql<string | null>`SUM(${attempts.costMicrousd})::bigint`,
          pricedCount: sql<number>`COUNT(${attempts.costMicrousd})::int`,
          billedCount: sql<number>`COUNT(*) FILTER (WHERE ${attempts.billableCharacters} > 0)::int`,
          attemptCount: sql<number>`COUNT(*)::int`,
        })
        .from(attempts)
        .where(eq(attempts.leaseId, job.id));
      const totalCostMicrousd = (agg?.pricedCount ?? 0) > 0 ? Number(agg?.totalCost ?? 0) : null;
      const now = new Date();
      await tx
        .update(retakeJobs)
        .set({
          status: finalStatus,
          completedCount,
          failedCount,
          costMicrousd: totalCostMicrousd,
          failure: failureMessage,
          requestPayload: finalPayload,
          owner: null,
          leaseUntil: null,
          finishedAt: now,
          updatedAt: now,
        })
        .where(guard);

      if (finalStatus === "failed" && ((agg?.attemptCount ?? 0) === 0 || (agg?.billedCount ?? 0) === 0)) {
        await releaseActiveCreditHoldForTarget(tx, "audio_clip_retake", job.id);
      } else {
        await settleActiveCreditHoldForTarget(tx, {
          operationKind: "audio_clip_retake",
          targetId: job.id,
          providerCostMicrousd: (agg?.attemptCount ?? 0) === 0 ? 0 : totalCostMicrousd,
          pricingSource: "audio-provider-rates-2027-01",
        });
      }
    });

    if (activatedAny) {
      await refreshOrdinaryGameProjections(db, job.gameId);
    }
    return "processed";
  } catch (error) {
    if (error instanceof RequeueRetakeJob) {
      const checkpointPayload = await storeJson(payload as unknown as Record<string, unknown>).catch(() => null);
      const requeued = await db
        .update(retakeJobs)
        .set({
          status: "queued",
          completedCount,
          failedCount,
          ...(checkpointPayload ? { requestPayload: checkpointPayload } : {}),
          owner: null,
          leaseUntil: null,
          updatedAt: new Date(),
        })
        .where(guard)
        .returning({ id: retakeJobs.id });
      if (requeued.length > 0) {
        fireAndForgetAsyncJob("audio_clip_retake", job.id, { delaySeconds: error.delaySeconds });
      }
      if (activatedAny) {
        await refreshOrdinaryGameProjections(db, job.gameId);
      }
      return signal?.aborted ? "interrupted" : "requeued";
    }

    const message = error instanceof Error ? error.message : "Audio clip retake failed";
    await db.transaction(async tx => {
      const [agg] = await tx
        .select({
          totalCost: sql<string | null>`SUM(${attempts.costMicrousd})::bigint`,
          pricedCount: sql<number>`COUNT(${attempts.costMicrousd})::int`,
          billedCount: sql<number>`COUNT(*) FILTER (WHERE ${attempts.billableCharacters} > 0)::int`,
          attemptCount: sql<number>`COUNT(*)::int`,
        })
        .from(attempts)
        .where(eq(attempts.leaseId, job.id));
      const totalCostMicrousd = (agg?.pricedCount ?? 0) > 0 ? Number(agg?.totalCost ?? 0) : null;
      const now = new Date();
      const [updated] = await tx
        .update(retakeJobs)
        .set({
          status: "failed",
          completedCount,
          failedCount,
          costMicrousd: totalCostMicrousd,
          failure: message,
          owner: null,
          leaseUntil: null,
          finishedAt: now,
          updatedAt: now,
        })
        .where(guard)
        .returning({ id: retakeJobs.id });
      if (updated) {
        if ((agg?.attemptCount ?? 0) === 0 || (agg?.billedCount ?? 0) === 0) {
          await releaseActiveCreditHoldForTarget(tx, "audio_clip_retake", job.id);
        } else {
          await settleActiveCreditHoldForTarget(tx, {
            operationKind: "audio_clip_retake",
            targetId: job.id,
            providerCostMicrousd: totalCostMicrousd,
            pricingSource: "audio-provider-rates-2027-01",
          });
        }
      }
    });
    if (activatedAny) {
      await refreshOrdinaryGameProjections(db, job.gameId);
    }
    return "processed";
  } finally {
    clearInterval(heartbeat);
  }
}
