import {createHash,randomBytes,randomUUID} from "node:crypto";
import {and,eq,inArray,sql} from "drizzle-orm";
import {renderExecutionConfig,studioRenderEnabled,renderWorkerDigest,type RenderExecution} from "@influence/engine/render-execution-config";
import {decodeRenderInput,type RenderFile,type RenderInput} from "@influence/engine/render-job";
import {decodeProductionExport,stableProductionJson,type ProductionExportDescriptor} from "@influence/engine/production-moments/export";
import {schema,type DrizzleDB} from "../db/index.js";
import {getPermissionsForUser} from "../db/rbac.js";
import {readJson,loadPayloads,presignBinaryPayloadDownload,storeJson,type StoredPayload} from "./payload-storage.js";
import {validateProductionSelection,StudioInputError} from "./production-export-selection.js";
import {readAudioPublication,readPublishedAudioBytes,resolveEligiblePublishedAudioVersions} from "./audio-publication.js";
import {decodeWerewolfProductionSnapshot,readWerewolfProductionMedia,readWerewolfProductionCharacter} from "./werewolf-production-source.js";
import {decodePuzzlerProductionSnapshot,readPuzzlerProductionMedia,PuzzlerProductionSourceError} from "./puzzler/production-source.js";
import {InfluenceProductionSourceError} from "./influence-production-source.js";
import {WerewolfGameError} from "./werewolf-games.js";
import {configuredAsyncJobsQueueUrl,fireAndForgetAsyncJob} from "./cloud-job-dispatcher.js";
import {createPreparingRenderJob,ordinaryRenderFilter,queueRenderJob,renderJob,renderJobView,RenderJobError} from "./render-jobs.js";
import {BoundedLruCache} from "./production-snapshot-cache.js";
import {
  estimateRenderOrderQuote,
  releaseActiveCreditHoldForTarget,
  renderJobHoldKey,
  reserveCreditHold,
} from "./credit-metering.js";

export const RENDER_PREPARE_LEASE_MS = 5 * 60_000;
export const MAX_RENDER_PREPARE_ATTEMPTS = 3;
export const CLAIM_INLINE_MEDIA_LIMIT = 64;
export const MAX_RENDER_MEDIA_PRESIGN_BATCH = 500;
const RENDER_PREPARE_HEARTBEAT_MS = 30_000;
const RENDER_MEDIA_PRESIGN_TTL_SECONDS = 900;
const RENDER_MEDIA_PRESIGN_CONCURRENCY = 16;

const dbNowIsoSql = sql`to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const dbFutureIsoSql = (ms: number) =>
  sql`to_char((now() + (${ms} * interval '1 millisecond')) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

export interface RenderMediaDownload {
  url?: string;
  contentType?: string;
  sha256?: string;
  durationMs?: number;
}

export interface PreparedRenderMediaIndex {
  workload: "studio-export";
  descriptor: ProductionExportDescriptor;
  allowed: ReadonlySet<string>;
}

const renderMediaIndexCache = new BoundedLruCache<PreparedRenderMediaIndex>(64, 30 * 60_000);

export function clearRenderMediaIndexCache(): void {
  renderMediaIndexCache.clear();
}

let localRenderPrepareDispatcher: ((jobId: string) => void) | null = null;

/** Register a non-blocking local render-preparation dispatcher (used by local dev API server; tests run inline by default). */
export function registerLocalRenderPrepareDispatcher(dispatcher: ((jobId: string) => void) | null): void {
  localRenderPrepareDispatcher = dispatcher;
}

/** Start a bounded background render-preparation dispatcher for local dev (!configuredAsyncJobsQueueUrl()). */
export function startLocalRenderPrepareDispatcher(db: DrizzleDB) {
  const controller = new AbortController();
  const inFlight = new Map<string, Promise<void>>();
  const trigger = (jobId: string) => {
    if (controller.signal.aborted || inFlight.has(jobId)) return;
    const task = prepareRenderOrderJob(db, jobId, { signal: controller.signal })
      .then(() => undefined)
      .catch((error) => {
        if (!controller.signal.aborted) {
          console.error("[render-prepare] local background preparation failed", jobId, error instanceof Error ? error.message : error);
        }
      })
      .finally(() => {
        inFlight.delete(jobId);
      });
    inFlight.set(jobId, task);
  };
  registerLocalRenderPrepareDispatcher(trigger);
  return {
    trigger,
    async stop() {
      if (localRenderPrepareDispatcher === trigger) {
        registerLocalRenderPrepareDispatcher(null);
      }
      controller.abort();
      await Promise.allSettled([...inFlight.values()]);
    },
  };
}

/**
 * Dispatch durable `render_prepare` work:
 * - On AWS (SQS configured): enqueue `render_prepare` + a single bounded safety-net `render_dispatch`
 *   at `RENDER_PREPARE_LEASE_MS + 15s` so `SIGKILL`/OOM'd prep workers self-heal with zero idle Aurora wakeups.
 * - Locally with a registered background dispatcher (`dev:api`): kick off async prep immediately and return `preparing`.
 * - Locally without a dispatcher (deterministic Postgres tests): run inline synchronously and return the updated job view.
 */
export async function dispatchRenderPrepare(
  db: DrizzleDB,
  job: typeof schema.renderJobs.$inferSelect,
): Promise<ReturnType<typeof renderJobView>> {
  if (configuredAsyncJobsQueueUrl()) {
    fireAndForgetAsyncJob("render_prepare", job.id);
    fireAndForgetAsyncJob("render_dispatch", job.id, {
      delaySeconds: Math.ceil(RENDER_PREPARE_LEASE_MS / 1000) + 15,
    });
    return renderJobView(job);
  }
  if (localRenderPrepareDispatcher) {
    localRenderPrepareDispatcher(job.id);
    return renderJobView(job);
  }
  await prepareRenderOrderJob(db, job.id);
  return renderJobView(await renderJob(db, job.id));
}

export const renderOrderHash=(value:unknown)=>createHash("sha256").update(stableProductionJson(value)).digest("hex");
export async function findProductionRenderOrder(db:DrizzleDB,userId:string,requestKey:string,requestHash:string) {
  const [row]=await db.select().from(schema.renderJobs).where(and(ordinaryRenderFilter(db),eq(schema.renderJobs.requestedBy,userId),eq(schema.renderJobs.requestKey,requestKey)));
  if(!row)return null;
  if(row.input) {
    const input=await readJson(row.input);
    if(!("preparation" in input)||input.preparation.requestHash!==requestHash)throw new RenderJobError("Idempotency key already used for a different render");
    return row;
  }
  if(row.prepareInput) {
    const prepare=await readJson(row.prepareInput);
    if(prepare.requestHash!==requestHash)throw new RenderJobError("Idempotency key already used for a different render");
    return row;
  }
  throw new RenderJobError("Idempotency key already used for a different render");
}

function sanitizePrepareFailure(error: unknown): string {
  if (
    error instanceof StudioInputError
    || error instanceof WerewolfGameError
    || error instanceof InfluenceProductionSourceError
    || error instanceof PuzzlerProductionSourceError
    || error instanceof RenderJobError
  ) {
    return error.message.slice(0, 500) || "preparation_failed";
  }
  return "preparation_failed";
}

export type RenderPrepareOutcome =
  | { outcome: "idle" }
  | { outcome: "prepared"; state: "uploading_inputs" | "queued" }
  | { outcome: "aborted" }
  | { outcome: "failed"; failure: string };

/**
 * Durable async render preparation worker (`HouseJobWorker` 15m Lambda or local dispatcher).
 * - Atomically lease-fences `preparing` rows so duplicate SQS deliveries exit immediately
 *   with zero duplicate work and zero orphan S3 input objects.
 * - Runs selection validation and audio publication loading concurrently and prunes
 *   `audio.clips` strictly to selected moments before persisting `row.input`.
 * - Resets `attempt = 0` and clears preparation lease metadata on transition to
 *   `uploading_inputs` or `queued` + `render_dispatch`.
 */
export async function prepareRenderOrderJob(
  db: DrizzleDB,
  jobId: string,
  options: {
    signal?: AbortSignal;
    leaseMs?: number;
    heartbeatIntervalMs?: number;
    workerId?: string;
    beforeStore?: () => Promise<void>;
    onHeartbeatError?: (error: unknown) => void;
  } = {},
): Promise<RenderPrepareOutcome> {
  // Pre-claim abort must not consume a preparation attempt or acquire a lease.
  if (options.signal?.aborted) {
    return { outcome: "aborted" };
  }
  const workerId = options.workerId ?? `prepare:${randomUUID()}`;
  const leaseToken = randomBytes(32).toString("hex");
  const leaseHash = createHash("sha256").update(leaseToken).digest("hex");
  const leaseMs = options.leaseMs ?? RENDER_PREPARE_LEASE_MS;

  const [row] = await db.update(schema.renderJobs)
    .set({
      workerId,
      leaseHash,
      leaseExpiresAt: dbFutureIsoSql(leaseMs),
      attempt: sql`${schema.renderJobs.attempt} + 1`,
      updatedAt: dbNowIsoSql,
    })
    .where(and(
      eq(schema.renderJobs.id, jobId),
      ordinaryRenderFilter(db),
      eq(schema.renderJobs.state, "preparing"),
      sql`${schema.renderJobs.prepareInput} IS NOT NULL`,
      sql`(${schema.renderJobs.leaseExpiresAt} IS NULL OR (${schema.renderJobs.leaseExpiresAt})::timestamptz <= now())`,
      sql`${schema.renderJobs.attempt} < ${MAX_RENDER_PREPARE_ATTEMPTS}`,
    ))
    .returning();

  if (!row || !row.prepareInput) {
    // Atomically fail closed only if the expired preparing row still holds the exhausted attempt/lease.
    const [existing] = await db.select().from(schema.renderJobs).where(and(
      eq(schema.renderJobs.id, jobId),
      ordinaryRenderFilter(db),
      eq(schema.renderJobs.state, "preparing"),
    ));
    if (existing && existing.attempt >= MAX_RENDER_PREPARE_ATTEMPTS) {
      const exhausted = await db.transaction(async (tx) => {
        const finishedAt = new Date();
        const [failed] = await tx.update(schema.renderJobs)
          .set({
            state: "failed",
            failure: "prepare_attempts_exhausted",
            workerId: null,
            leaseHash: null,
            leaseExpiresAt: null,
            finishedAt,
            costMicrousd: existing.costMicrousd ?? 0,
            updatedAt: dbNowIsoSql,
          })
          .where(and(
            eq(schema.renderJobs.id, existing.id),
            eq(schema.renderJobs.executionId, existing.executionId),
            eq(schema.renderJobs.state, "preparing"),
            sql`${schema.renderJobs.attempt} >= ${MAX_RENDER_PREPARE_ATTEMPTS}`,
            existing.leaseHash === null
              ? sql`${schema.renderJobs.leaseHash} IS NULL`
              : eq(schema.renderJobs.leaseHash, existing.leaseHash),
            sql`(${schema.renderJobs.leaseExpiresAt} IS NULL OR (${schema.renderJobs.leaseExpiresAt})::timestamptz <= now())`,
          ))
          .returning({ id: schema.renderJobs.id });
        if (failed) {
          await releaseActiveCreditHoldForTarget(tx, "render_export", existing.id);
          return true;
        }
        return false;
      });
      if (exhausted) {
        return { outcome: "failed", failure: "prepare_attempts_exhausted" };
      }
    }
    return { outcome: "idle" };
  }

  const leaseGuard = and(
    eq(schema.renderJobs.id, row.id),
    eq(schema.renderJobs.executionId, row.executionId),
    eq(schema.renderJobs.state, "preparing"),
    eq(schema.renderJobs.leaseHash, leaseHash),
    sql`${schema.renderJobs.leaseExpiresAt} IS NOT NULL`,
    sql`(${schema.renderJobs.leaseExpiresAt})::timestamptz > now()`,
  );

  const leaseAbort = new AbortController();
  const effectiveSignal = options.signal
    ? AbortSignal.any([options.signal, leaseAbort.signal])
    : leaseAbort.signal;

  const heartbeatMs = options.heartbeatIntervalMs ?? RENDER_PREPARE_HEARTBEAT_MS;
  const heartbeat = setInterval(() => {
    if (effectiveSignal.aborted) return;
    void db.update(schema.renderJobs)
      .set({ leaseExpiresAt: dbFutureIsoSql(leaseMs), updatedAt: dbNowIsoSql })
      .where(leaseGuard)
      .returning({ id: schema.renderJobs.id })
      .then((renewed) => {
        if (renewed.length === 0) {
          clearInterval(heartbeat);
          leaseAbort.abort(new Error("Render preparation lease expired or lost"));
        }
      })
      .catch((error) => {
        console.warn("[render-prepare] lease heartbeat failed", row.id, error instanceof Error ? error.message : error);
        options.onHeartbeatError?.(error);
      });
  }, heartbeatMs);
  heartbeat.unref();

  const releaseLease = async () => {
    await db.update(schema.renderJobs)
      .set({
        workerId: null,
        leaseHash: null,
        leaseExpiresAt: null,
        updatedAt: dbNowIsoSql,
      })
      .where(leaseGuard)
      .catch(() => {});
  };

  const failJob = async (failure: string): Promise<RenderPrepareOutcome> => {
    const failed = await db.transaction(async tx => {
      const finishedAt = new Date();
      const [updated] = await tx.update(schema.renderJobs)
        .set({
          state: "failed",
          failure,
          workerId: null,
          leaseHash: null,
          leaseExpiresAt: null,
          finishedAt,
          costMicrousd: row.costMicrousd ?? 0,
          updatedAt: dbNowIsoSql,
        })
        .where(leaseGuard)
        .returning({ id: schema.renderJobs.id });
      if (updated) {
        await releaseActiveCreditHoldForTarget(tx, "render_export", row.id);
        return true;
      }
      return false;
    });
    return failed ? { outcome: "failed", failure } : { outcome: "idle" };
  };

  try {
    effectiveSignal.throwIfAborted();
    const prepareInput = await readJson(row.prepareInput);
    const prepDescriptor = prepareInput.descriptor;
    const prepThinking = typeof prepDescriptor.sourceSnapshot.thinking === "boolean"
      ? prepDescriptor.sourceSnapshot.thinking
      : prepDescriptor.selection.thinking;
    const prepVersionIds = prepDescriptor.recordings.flatMap(r => r.versionId ? [r.versionId] : []);

    // Run canonical selection validation and pinned audio publication read concurrently.
    const [{ descriptor, source }, loadedAudio] = await Promise.all([
      validateProductionSelection(db, row.gameId, prepDescriptor),
      prepVersionIds.length > 0
        ? readAudioPublication(db, row.gameId, prepDescriptor.audience, prepThinking, true, prepVersionIds)
        : Promise.resolve(null),
    ]);
    effectiveSignal.throwIfAborted();
    if (!descriptor.momentIds.length) throw new RenderJobError("Selected cut is empty", 400);
    const files = prepareInput.files;
    const imports = descriptor.recordings.filter(r => !r.versionId);
    const hashes = new Set(imports.map(r => r.sha256));
    if (files.length !== hashes.size || files.some(f => f.path !== `assets/${f.sha256}` || !hashes.has(f.sha256))) {
      throw new RenderJobError("Upload files must match the selected imported recordings", 400);
    }

    // Prune audio clips strictly to the selected cut and pinned versions so tiny selective cuts
    // never carry unselected full-game clip metadata into row.input.
    const selectedMomentIds = new Set(descriptor.momentIds);
    const pinnedVersionIds = new Set(descriptor.recordings.flatMap(r => r.versionId ? [r.versionId] : []));
    const audio = loadedAudio
      ? {
          ...loadedAudio,
          clips: loadedAudio.clips.filter(
            clip => selectedMomentIds.has(clip.momentId) && (pinnedVersionIds.size === 0 || pinnedVersionIds.has(clip.versionId)),
          ),
        }
      : null;

    // An internal complete page uses the same loader/compiler as the paged CLI.
    const page = source.snapshot.gameKind === "werewolf" && "window" in source
      ? { ...source, permittedMedia: undefined, annotations: [], nextCursor: null }
      : source.snapshot.gameKind === "puzzler" && "puzzlerSource" in source
        ? { ...source, annotations: [], nextOffset: null }
        : { ...source, annotations: [], nextSequence: null, nextMessageOffset: null, nextCatalogOffset: null, nextThoughtOffset: null, nextVisualOffset: null };
    const input = decodeRenderInput({
      version: 1,
      workload: "studio-export",
      selectionHash: descriptor.hash,
      files,
      preparation: { descriptor, source: page, audio, requestHash: prepareInput.requestHash },
    });

    if (options.beforeStore) {
      await options.beforeStore();
    }
    effectiveSignal.throwIfAborted();
    // Verify preparation lease is still active (unexpired) before writing the immutable S3 input object.
    const [stillOwned] = await db.select({ id: schema.renderJobs.id }).from(schema.renderJobs).where(leaseGuard).limit(1);
    if (!stillOwned) {
      return { outcome: "idle" };
    }

    const storedInput = await storeJson(input);
    effectiveSignal.throwIfAborted();
    const nextState = files.length > 0 ? "uploading_inputs" as const : "queued" as const;
    const [updated] = await db.update(schema.renderJobs)
      .set({
        input: storedInput,
        state: nextState,
        failure: null,
        attempt: 0,
        workerId: null,
        leaseHash: null,
        leaseExpiresAt: null,
        updatedAt: dbNowIsoSql,
      })
      .where(leaseGuard)
      .returning();
    if (!updated) {
      return { outcome: "idle" };
    }
    if ("preparation" in input) {
      cachePreparedRenderMediaIndex(storedInput.storedSha256, input.preparation);
    }
    if (nextState === "queued") {
      fireAndForgetAsyncJob("render_dispatch", updated.id);
    }
    return { outcome: "prepared", state: nextState };
  } catch (error) {
    if (leaseAbort.signal.aborted && !options.signal?.aborted) {
      return { outcome: "idle" };
    }
    if (options.signal?.aborted) {
      await releaseLease();
      return { outcome: "aborted" };
    }
    return failJob(sanitizePrepareFailure(error));
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * Sweep stale `preparing` jobs whose worker lease expired (e.g., `SIGKILL`/OOM) or that sat
 * unclaimed past `RENDER_PREPARE_LEASE_MS`. Runs inside `dispatchRenderJobs()` so recovery
 * stays purely event-driven with zero idle Aurora wakeups.
 */
export async function sweepStalePreparingRenderJobs(db: DrizzleDB, now = new Date()): Promise<{ requeued: string[]; failed: string[] }> {
  const nowIso = now.toISOString();
  const unclaimedCutoffIso = new Date(now.getTime() - RENDER_PREPARE_LEASE_MS).toISOString();
  const outcome = await db.transaction(async (tx) => {
    const stale = await tx
      .select()
      .from(schema.renderJobs)
      .where(and(
        ordinaryRenderFilter(tx),
        eq(schema.renderJobs.state, "preparing"),
        sql`((${schema.renderJobs.leaseExpiresAt} IS NOT NULL AND (${schema.renderJobs.leaseExpiresAt})::timestamptz <= ${nowIso}::timestamptz) OR (${schema.renderJobs.leaseExpiresAt} IS NULL AND (${schema.renderJobs.updatedAt})::timestamptz <= ${unclaimedCutoffIso}::timestamptz))`,
      ))
      .for("update");
    const requeued: string[] = [];
    const failed: string[] = [];
    for (const row of stale) {
      if (row.attempt >= MAX_RENDER_PREPARE_ATTEMPTS) {
        const [updated] = await tx.update(schema.renderJobs)
          .set({
            state: "failed",
            failure: "prepare_lease_expired",
            workerId: null,
            leaseHash: null,
            leaseExpiresAt: null,
            finishedAt: now,
            costMicrousd: row.costMicrousd ?? 0,
            updatedAt: nowIso,
          })
          .where(and(eq(schema.renderJobs.id, row.id), eq(schema.renderJobs.state, "preparing")))
          .returning({ id: schema.renderJobs.id });
        if (updated) {
          await releaseActiveCreditHoldForTarget(tx, "render_export", row.id);
          failed.push(row.id);
        }
      } else {
        const [updated] = await tx.update(schema.renderJobs)
          .set({
            workerId: null,
            leaseHash: null,
            leaseExpiresAt: null,
            updatedAt: nowIso,
          })
          .where(and(eq(schema.renderJobs.id, row.id), eq(schema.renderJobs.state, "preparing")))
          .returning({ id: schema.renderJobs.id });
        if (updated) {
          requeued.push(row.id);
        }
      }
    }
    return { requeued, failed };
  });
  for (const jobId of outcome.requeued) {
    if (configuredAsyncJobsQueueUrl()) {
      fireAndForgetAsyncJob("render_prepare", jobId);
    } else if (localRenderPrepareDispatcher) {
      localRenderPrepareDispatcher(jobId);
    }
  }
  return outcome;
}

/**
 * Admit a render order quickly in `preparing` state (avoiding 60s API Gateway
 * timeout on large games) and delegate heavy selection/audio preparation to the
 * durable `render_prepare` async worker (or run inline locally when SQS is not
 * configured).
 */
export async function orderProductionRender(db:DrizzleDB,userId:string,gameId:string,args:{descriptor:unknown;requestKey:string;files?:RenderFile[]},
  options:{execution?:RenderExecution;requestHash?:string;studioSessionId?:string}={}) {
  let descriptor: ProductionExportDescriptor;
  try { descriptor = decodeProductionExport(args.descriptor); }
  catch (error) { throw new RenderJobError(error instanceof Error ? error.message : "Invalid production selection", 400); }
  const access=await getPermissionsForUser(db,userId);
  const isProducer=access.roles.includes("producer");
  const hasCompetitions=access.permissions.includes("manage_competitions");
  if(descriptor.gameKind==="puzzler") {
    if(!hasCompetitions)throw new RenderJobError("Competition management permission required",404);
  } else if(!isProducer) {
    throw new RenderJobError("Current producer access required",404);
  }
  if(descriptor.gameId!==gameId)throw new RenderJobError("Selection belongs to another game",400);
  const requestHash=options.requestHash ?? renderOrderHash(args);
  const existing=await findProductionRenderOrder(db,userId,args.requestKey,requestHash);
  if(existing) {
    if(existing.state==="preparing") {
      return dispatchRenderPrepare(db, existing);
    }
    if(existing.state==="uploading_inputs" && existing.input) {
      const input=await readJson(existing.input);
      if(input.workload==="studio-export"&&!input.files.length)return queueRenderJob(db,existing.id,{userId,isProducer,studioSessionId:options.studioSessionId});
    }
    return renderJobView(existing);
  }
  const execution=options.execution ?? renderExecutionConfig();
  if(!studioRenderEnabled(execution))throw new RenderJobError("Cloud exports are not selected for this environment");
  const digest=renderWorkerDigest(execution);
  if(!digest)throw new RenderJobError("Render worker image has not been admitted");
  if(!descriptor.momentIds.length)throw new RenderJobError("Selected cut is empty",400);
  const files=args.files ?? [],imports=descriptor.recordings.filter(r=>!r.versionId);
  const hashes=new Set(imports.map(r=>r.sha256));
  if(files.length!==hashes.size||files.some(f=>f.path!==`assets/${f.sha256}`||!hashes.has(f.sha256)))throw new RenderJobError("Upload files must match the selected imported recordings",400);
  const quote = estimateRenderOrderQuote({ momentCount: descriptor.momentIds.length, workload: "studio-export" });
  const job = await db.transaction(async tx => {
    const created = await createPreparingRenderJob(tx,{
      gameId,
      userId,
      requestKey:args.requestKey,
      rendererDigest:digest,
      prepareInput:{version:1,descriptor,files,requestHash},
    });
    await reserveCreditHold(tx, {
      idempotencyKey: renderJobHoldKey(created.id, created.executionId),
      userId,
      studioSessionId: options.studioSessionId ?? null,
      gameId,
      operationKind: "render_export",
      targetId: created.id,
      holdMillicredits: quote.maxHoldMillicredits,
      isProducer,
      preserveExistingBillingMode: true,
    });
    return created;
  });
  return dispatchRenderPrepare(db, job);
}

function binaryImageContentType(bytes:Uint8Array) {
  return bytes[0]===0xff?"image/jpeg":Buffer.from(bytes.subarray(0,4)).toString("ascii")==="RIFF"?"image/webp":"image/png";
}

/** Collect structured media references using the renderer's typed URL traversal. */
function mediaPaths(value:unknown,key="",parent="",found=new Set<string>()):Set<string> {
  if(typeof value==="string"&&(/url$|^src$/i.test(key)||/wolfForms|portraits|fullBodies|fullBodyReferences|^backgroundImage$/.test(key)||/wolfForms|portraits|fullBodies|fullBodyReferences/.test(parent))) {
    if(value.startsWith("/api/"))found.add(value);
    else if(/^https?:\/\//.test(value)&&URL.canParse(value)) {
      const u=new URL(value);if(u.pathname.startsWith("/api/"))found.add(u.pathname+u.search);
    }
  }
  else if(Array.isArray(value))value.forEach(v=>mediaPaths(v,key,parent,found));
  else if(value&&typeof value==="object")Object.entries(value).forEach(([k,v])=>mediaPaths(v,k,key,found));
  return found;
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface CatalogMomentLike {
  id: string;
  kind?: string;
  purpose?: string;
  source?: Record<string, unknown>;
}

/**
 * Derive the exact media allowlist from ONLY the selected moments and their required framing
 * dependencies (never walking unselected scenes, wolf forms, room backgrounds, or audio clips).
 */
export function allowedProductionRenderMediaPaths(
  descriptor: ProductionExportDescriptor,
  source: unknown,
  audio: unknown,
): Set<string> {
  const allowed = new Set<string>();
  const selectedMomentIds = new Set(descriptor.momentIds);
  const pinnedVersionIds = new Set(descriptor.recordings.flatMap(r => r.versionId ? [r.versionId] : []));

  // 1. Pruned selected audio clips only.
  if (isRecordObject(audio) && Array.isArray(audio.clips)) {
    for (const clip of audio.clips) {
      if (!isRecordObject(clip)) continue;
      if (typeof clip.momentId === "string" && !selectedMomentIds.has(clip.momentId)) continue;
      if (pinnedVersionIds.size > 0 && typeof clip.versionId === "string" && !pinnedVersionIds.has(clip.versionId)) continue;
      mediaPaths(clip, "", "", allowed);
    }
  }

  if (!isRecordObject(source)) return allowed;
  const catalog = isRecordObject(source.catalog) ? source.catalog : null;
  const catalogMoments = catalog && Array.isArray(catalog.moments)
    ? catalog.moments.filter((m): m is CatalogMomentLike => isRecordObject(m) && typeof m.id === "string")
    : [];

  if (descriptor.gameKind === "influence") {
    // Influence cues attach the game roster to every compiled cue for portrait/stage layout.
    if (isRecordObject(source.game)) {
      mediaPaths(source.game.players, "", "", allowed);
    }
    const visual = isRecordObject(source.visual) ? source.visual : null;
    if (visual) {
      mediaPaths(visual.portraits, "portraits", "", allowed);
      mediaPaths(visual.fullBodies, "fullBodies", "", allowed);
    }

    // Selected thinking moments inherit framing from the nearest next (or else prior) non-thinking moment.
    const nextNonThinking: Array<CatalogMomentLike | undefined> = new Array(catalogMoments.length);
    let nextPicture: CatalogMomentLike | undefined;
    for (let i = catalogMoments.length - 1; i >= 0; i--) {
      nextNonThinking[i] = nextPicture;
      if (catalogMoments[i]!.kind !== "thinking") nextPicture = catalogMoments[i];
    }
    const activeMoments: CatalogMomentLike[] = [];
    const activeIds = new Set<string>();
    const addActive = (moment: CatalogMomentLike | undefined) => {
      if (!moment || activeIds.has(moment.id)) return;
      activeIds.add(moment.id);
      activeMoments.push(moment);
    };
    let priorPicture: CatalogMomentLike | undefined;
    for (let i = 0; i < catalogMoments.length; i++) {
      const moment = catalogMoments[i]!;
      if (selectedMomentIds.has(moment.id)) {
        addActive(moment);
        if (moment.kind === "thinking") {
          addActive(nextNonThinking[i] ?? priorPicture);
        }
      }
      if (moment.kind !== "thinking") priorPicture = moment;
    }

    const messagesById = new Map<string, Record<string, unknown>>();
    const messagesByEventSeq = new Map<number, Record<string, unknown>[]>();
    if (Array.isArray(source.messages)) {
      for (const msg of source.messages) {
        if (!isRecordObject(msg)) continue;
        if (msg.id !== undefined) messagesById.set(String(msg.id), msg);
        if (typeof msg.firstDurableEventSequence === "number") {
          const list = messagesByEventSeq.get(msg.firstDurableEventSequence) ?? [];
          list.push(msg);
          messagesByEventSeq.set(msg.firstDurableEventSequence, list);
        }
        if (isRecordObject(msg.houseResult) && typeof msg.houseResult.eventSequence === "number") {
          const list = messagesByEventSeq.get(msg.houseResult.eventSequence) ?? [];
          list.push(msg);
          messagesByEventSeq.set(msg.houseResult.eventSequence, list);
        }
      }
    }

    const bindings = visual && isRecordObject(visual.bindings) ? visual.bindings : null;
    const scenes = visual && Array.isArray(visual.scenes)
      ? visual.scenes.filter(isRecordObject)
      : [];
    const usedSceneIds = new Set<string>();
    const recordMessageScenes = (msg: Record<string, unknown>) => {
      const entrySeq = msg.entrySequence;
      const boundId = (typeof entrySeq === "number" || typeof entrySeq === "string") && bindings
        ? bindings[String(entrySeq)]
        : undefined;
      if (typeof boundId === "string" && boundId) {
        usedSceneIds.add(boundId);
      }
      if (isRecordObject(msg.visualScene) && typeof msg.visualScene.id === "string") {
        usedSceneIds.add(msg.visualScene.id);
      }
      const diaryPlayerId = isRecordObject(msg.diaryHighlight) && typeof msg.diaryHighlight.playerId === "string"
        ? msg.diaryHighlight.playerId
        : null;
      if (diaryPlayerId && typeof boundId !== "string") {
        const diaryScene = scenes.find(
          scene => scene.roomId === "diary"
            && Array.isArray(scene.participantIds)
            && scene.participantIds.length === 1
            && scene.participantIds[0] === diaryPlayerId,
        );
        if (diaryScene && typeof diaryScene.id === "string") {
          usedSceneIds.add(diaryScene.id);
        }
      }
    };

    for (const moment of activeMoments) {
      const mSource = moment.source;
      if (!mSource) continue;
      if (mSource.kind === "influence-transcript" && typeof mSource.transcriptId === "string") {
        const msg = messagesById.get(mSource.transcriptId);
        if (msg) recordMessageScenes(msg);
      } else if (mSource.kind === "influence-event" && typeof mSource.eventSequence === "number") {
        for (const msg of messagesByEventSeq.get(mSource.eventSequence) ?? []) {
          recordMessageScenes(msg);
        }
      }
    }

    for (const scene of scenes) {
      if (typeof scene.id === "string" && usedSceneIds.has(scene.id)) {
        mediaPaths(scene, "", "", allowed);
      }
    }
    return allowed;
  }

  if (descriptor.gameKind === "werewolf") {
    const win = isRecordObject(source.window) ? source.window : null;
    if (!win) return allowed;
    const windowMoments = Array.isArray(win.moments) ? win.moments.filter(isRecordObject) : [];
    const momentsByCursor = new Map<number, Record<string, unknown>>();
    for (const wm of windowMoments) {
      if (typeof wm.cursor === "number") momentsByCursor.set(wm.cursor, wm);
    }
    const allCursors = [...momentsByCursor.keys()].sort((a, b) => a - b);
    const provenanceByEvent = new Map<number, number>();
    if (Array.isArray(source.provenance)) {
      for (const row of source.provenance) {
        if (isRecordObject(row) && typeof row.eventSequence === "number" && typeof row.cursor === "number") {
          provenanceByEvent.set(row.eventSequence, row.cursor);
        }
      }
    }
    const thoughtCursorByEvent = new Map<number, number>();
    if (Array.isArray(source.thoughts)) {
      for (const thought of source.thoughts) {
        if (isRecordObject(thought) && typeof thought.eventSequence === "number" && typeof thought.cursor === "number") {
          thoughtCursorByEvent.set(thought.eventSequence, thought.cursor);
        }
      }
    }
    const framingCursorFor = (cursor: number): number | undefined => {
      if (momentsByCursor.has(cursor)) return cursor;
      let low = 0;
      let high = allCursors.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (allCursors[mid]! < cursor) low = mid + 1;
        else high = mid;
      }
      return allCursors[low] ?? allCursors.at(-1);
    };

    let hasOpening = false;
    const selectedCursors = new Set<number>();
    const lastMoment = catalogMoments.at(-1);
    for (const moment of catalogMoments) {
      if (!selectedMomentIds.has(moment.id)) continue;
      const mSource = moment.source;
      if (!mSource) continue;
      if (mSource.kind === "opening") {
        hasOpening = true;
      } else if (mSource.kind === "werewolf-event" && typeof mSource.eventSequence === "number") {
        const cursor = provenanceByEvent.get(mSource.eventSequence);
        if (cursor !== undefined) selectedCursors.add(cursor);
      } else if (mSource.kind === "werewolf-action" && typeof mSource.eventSequence === "number") {
        const thoughtCursor = thoughtCursorByEvent.get(mSource.eventSequence);
        if (thoughtCursor !== undefined) {
          const frameCursor = framingCursorFor(thoughtCursor);
          if (frameCursor !== undefined) selectedCursors.add(frameCursor);
        }
      }
      if (lastMoment && moment.id === lastMoment.id && moment.purpose === "retrospective" && catalog?.werewolfCatalogVersion !== 1) {
        for (const wm of windowMoments) {
          if (isRecordObject(wm.entry) && wm.entry.kind === "result" && typeof wm.cursor === "number") {
            selectedCursors.add(wm.cursor);
          }
        }
      }
    }

    if (hasOpening) {
      mediaPaths(win.players, "", "", allowed);
    }
    const winMedia = isRecordObject(win.media) ? win.media : null;
    for (const cursor of selectedCursors) {
      const wm = momentsByCursor.get(cursor);
      if (!wm) continue;
      mediaPaths(wm, "", "", allowed);
      if (typeof wm.mediaKey === "string" && winMedia && winMedia[wm.mediaKey]) {
        mediaPaths(winMedia[wm.mediaKey], "", "", allowed);
      }
    }
    return allowed;
  }

  if (descriptor.gameKind === "puzzler") {
    const puzzlerSource = isRecordObject(source.puzzlerSource) ? source.puzzlerSource : null;
    if (!puzzlerSource) return allowed;
    // Puzzler cues embed the seat roster on every frame.
    mediaPaths(puzzlerSource.seats, "", "", allowed);
    const sceneMoments = Array.isArray(puzzlerSource.moments) ? puzzlerSource.moments.filter(isRecordObject) : [];
    const sceneMomentsById = new Map<string, Record<string, unknown>>();
    for (const sm of sceneMoments) {
      if (typeof sm.id === "string") sceneMomentsById.set(sm.id, sm);
    }
    const assets = Array.isArray(puzzlerSource.assets) ? puzzlerSource.assets.filter(isRecordObject) : [];
    const assetIds = new Set(assets.flatMap(asset => typeof asset.id === "string" ? [asset.id] : []));
    const usedAssetIds = new Set<string>();
    let needsFallbackAsset = false;

    const selectedSceneMomentIds = new Set<string>();
    if (catalogMoments.length > 0) {
      for (const moment of catalogMoments) {
        if (!selectedMomentIds.has(moment.id)) continue;
        const mSource = moment.source;
        if (mSource?.kind === "puzzler-moment" && typeof mSource.momentId === "string") {
          selectedSceneMomentIds.add(mSource.momentId);
        }
      }
    } else {
      for (const id of descriptor.momentIds) {
        const baseId = id.replace(/:(?:thinking|narrator)$/, "");
        if (sceneMomentsById.has(baseId)) {
          selectedSceneMomentIds.add(baseId);
        }
      }
    }

    for (const sceneMomentId of selectedSceneMomentIds) {
      const sm = sceneMomentsById.get(sceneMomentId);
      if (!sm) continue;
      mediaPaths(sm, "", "", allowed);
      const bgId = isRecordObject(sm.scene) && typeof sm.scene.backgroundAssetId === "string"
        ? sm.scene.backgroundAssetId
        : undefined;
      if (bgId && assetIds.has(bgId)) {
        usedAssetIds.add(bgId);
      } else {
        needsFallbackAsset = true;
      }
    }
    for (let i = 0; i < assets.length; i++) {
      const asset = assets[i]!;
      if ((typeof asset.id === "string" && usedAssetIds.has(asset.id)) || (needsFallbackAsset && i === 0)) {
        mediaPaths(asset, "", "", allowed);
      }
    }
    return allowed;
  }

  return allowed;
}

export function cachePreparedRenderMediaIndex(
  inputStoredSha256: string,
  preparation: Extract<RenderInput, { preparation: unknown }>["preparation"],
): PreparedRenderMediaIndex {
  const existing = renderMediaIndexCache.get(inputStoredSha256);
  if (existing) return existing;
  const allowed = allowedProductionRenderMediaPaths(
    preparation.descriptor,
    preparation.source,
    preparation.audio,
  );
  const entry: PreparedRenderMediaIndex = {
    workload: "studio-export",
    descriptor: preparation.descriptor,
    allowed,
  };
  renderMediaIndexCache.set(inputStoredSha256, entry);
  return entry;
}

/**
 * Resolve the immutable media allowlist for a frozen `studio-export` job without re-reading
 * `row.input` from S3 or re-walking `source`/`audio` on every asset fetch.
 */
export async function resolveProductionRenderMediaIndex(
  inputRef: StoredPayload<RenderInput>,
  parsedInput?: RenderInput,
): Promise<PreparedRenderMediaIndex | null> {
  const cached = renderMediaIndexCache.get(inputRef.storedSha256);
  if (cached) return cached;
  const input = parsedInput ?? await readJson(inputRef);
  if (!("preparation" in input)) return null;
  return cachePreparedRenderMediaIndex(inputRef.storedSha256, input.preparation);
}

/**
 * Batch-resolve short-lived direct S3 presigned download URLs and verified storage metadata
 * for authorized media paths belonging to a frozen render job. Rejects any out-of-cut path
 * with HTTP 404 and applies full audio publication eligibility parity.
 */
export async function presignProductionRenderMedia(
  db: DrizzleDB,
  index: PreparedRenderMediaIndex,
  requestedPaths?: readonly string[],
): Promise<Record<string, RenderMediaDownload>> {
  const rawPaths = requestedPaths ?? [...index.allowed];
  const paths = [...new Set(rawPaths)];
  if (paths.length > MAX_RENDER_MEDIA_PRESIGN_BATCH) {
    throw new RenderJobError(`Media URL batch exceeds limit of ${MAX_RENDER_MEDIA_PRESIGN_BATCH}`, 400);
  }
  for (const path of paths) {
    if (!index.allowed.has(path)) {
      throw new RenderJobError("Media is outside this frozen render", 404);
    }
  }
  const { descriptor } = index;
  const thinking = typeof descriptor.sourceSnapshot.thinking === "boolean"
    ? descriptor.sourceSnapshot.thinking
    : descriptor.selection.thinking;
  const root = `/api/admin/production/games/${encodeURIComponent(descriptor.gameId)}`;
  const agentPathsByHash = new Map<string, string[]>();
  const visualPathsById = new Map<string, string[]>();
  const audioPathsByVersionId = new Map<string, string[]>();

  for (const path of paths) {
    const url = new URL(path, "http://render.invalid");
    const agentHash = url.search === "" ? /^\/api\/agent-profiles\/images\/([a-f0-9]{64})$/.exec(url.pathname)?.[1] : undefined;
    if (agentHash) {
      const list = agentPathsByHash.get(agentHash) ?? [];
      list.push(path);
      agentPathsByHash.set(agentHash, list);
      continue;
    }
    if (!url.pathname.startsWith(`${root}/`)) continue;
    const relative = url.pathname.slice(root.length);
    const id = decodeURIComponent(relative.split("/").at(-1)!);
    if (relative.startsWith("/visual/artifacts/")) {
      const list = visualPathsById.get(id) ?? [];
      list.push(path);
      visualPathsById.set(id, list);
    } else if (relative.startsWith("/audio/")) {
      const list = audioPathsByVersionId.get(id) ?? [];
      list.push(path);
      audioPathsByVersionId.set(id, list);
    }
  }

  const agentHashes = [...agentPathsByHash.keys()];
  const visualIds = [...visualPathsById.keys()];
  const audioVersionIds = [...audioPathsByVersionId.keys()];

  const [agentRows, visualRows, eligibleAudio] = await Promise.all([
    agentHashes.length
      ? db.select({ hash: schema.agentContentAssets.hash, bytes: schema.agentContentAssets.bytes })
          .from(schema.agentContentAssets)
          .where(inArray(schema.agentContentAssets.hash, agentHashes))
      : Promise.resolve([]),
    visualIds.length
      ? db.select({ id: schema.visualArtifacts.id, image: schema.visualArtifacts.image })
          .from(schema.visualArtifacts)
          .where(and(eq(schema.visualArtifacts.gameId, descriptor.gameId), inArray(schema.visualArtifacts.id, visualIds)))
      : Promise.resolve([]),
    audioVersionIds.length
      ? resolveEligiblePublishedAudioVersions(db, descriptor.gameId, audioVersionIds, descriptor.audience, thinking, true)
      : Promise.resolve(new Map()),
  ]);

  const downloads: Record<string, RenderMediaDownload> = {};
  const signOps: Array<() => Promise<void>> = [];

  for (const row of agentRows) {
    signOps.push(async () => {
      const signed = await presignBinaryPayloadDownload(row.bytes, {
        expiresInSeconds: RENDER_MEDIA_PRESIGN_TTL_SECONDS,
      });
      const entry: RenderMediaDownload = {
        sha256: row.bytes.sha256,
        ...(signed ? { url: signed.url } : {}),
      };
      for (const path of agentPathsByHash.get(row.hash) ?? []) {
        downloads[path] = entry;
      }
    });
  }

  for (const row of visualRows) {
    signOps.push(async () => {
      const signed = await presignBinaryPayloadDownload(row.image, {
        contentType: "image/png",
        expiresInSeconds: RENDER_MEDIA_PRESIGN_TTL_SECONDS,
      });
      const entry: RenderMediaDownload = {
        contentType: "image/png",
        sha256: row.image.sha256,
        ...(signed ? { url: signed.url } : {}),
      };
      for (const path of visualPathsById.get(row.id) ?? []) {
        downloads[path] = entry;
      }
    });
  }

  for (const [versionId, row] of eligibleAudio) {
    signOps.push(async () => {
      const signed = await presignBinaryPayloadDownload(row.audio, {
        contentType: "audio/mpeg",
        expiresInSeconds: RENDER_MEDIA_PRESIGN_TTL_SECONDS,
      });
      const entry: RenderMediaDownload = {
        contentType: "audio/mpeg",
        sha256: row.audio.sha256,
        durationMs: row.durationMs,
        ...(signed ? { url: signed.url } : {}),
      };
      for (const path of audioPathsByVersionId.get(versionId) ?? []) {
        downloads[path] = entry;
      }
    });
  }

  const concurrency = Math.min(RENDER_MEDIA_PRESIGN_CONCURRENCY, signOps.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < signOps.length) {
      await signOps[cursor++]!();
    }
  }));
  return downloads;
}

async function readProductionRenderMediaAllowed(db:DrizzleDB,descriptor:ProductionExportDescriptor,allowed:ReadonlySet<string>,path:string) {
  if(!allowed.has(path))throw new RenderJobError("Media is outside this frozen render",404);
  const url=new URL(path,"http://render.invalid");
  const agentImageHash=url.search===""?/^\/api\/agent-profiles\/images\/([a-f0-9]{64})$/.exec(url.pathname)?.[1]:undefined;
  if(agentImageHash) {
    const [asset]=await loadPayloads(db.select({bytes:schema.agentContentAssets.bytes}).from(schema.agentContentAssets).where(eq(schema.agentContentAssets.hash,agentImageHash)));
    if(!asset)throw new RenderJobError("Frozen media is unavailable",404);
    return {bytes:new Uint8Array(asset.bytes),contentType:binaryImageContentType(asset.bytes)};
  }
  const readPinnedPuzzlerMedia = async (assetId: string) => {
    try {
      return await readPuzzlerProductionMedia(db, descriptor.gameId, assetId, {
        snapshot: decodePuzzlerProductionSnapshot(descriptor.sourceSnapshot),
      });
    } catch (error) {
      if (error instanceof PuzzlerProductionSourceError) {
        throw new RenderJobError(error.message, error.status === 403 ? 404 : error.status);
      }
      throw error;
    }
  };
  if(descriptor.gameKind==="puzzler") {
    const puzzlerAssetPrefix=`/api/puzzler/${encodeURIComponent(descriptor.gameId)}/assets/`;
    if(url.pathname.startsWith(puzzlerAssetPrefix)) {
      const assetId=decodeURIComponent(url.pathname.slice(puzzlerAssetPrefix.length));
      return readPinnedPuzzlerMedia(assetId);
    }
  }
  const root=`/api/admin/production/games/${encodeURIComponent(descriptor.gameId)}`;
  if(!url.pathname.startsWith(`${root}/`))throw new RenderJobError("Media is outside this game",404);
  const relative=url.pathname.slice(root.length),id=decodeURIComponent(relative.split("/").at(-1)!);
  if(relative.startsWith("/visual/artifacts/")) {
    const [row]=await loadPayloads(db.select({image:schema.visualArtifacts.image}).from(schema.visualArtifacts)
      .where(and(eq(schema.visualArtifacts.gameId,descriptor.gameId),eq(schema.visualArtifacts.id,id))));
    if(row)return {bytes:new Uint8Array(row.image),contentType:"image/png"};
  } else if(relative.startsWith("/source/media/")) {
    if(descriptor.gameKind==="puzzler")return readPinnedPuzzlerMedia(id);
    return readWerewolfProductionMedia(db,descriptor.gameId,id,{snapshot:decodeWerewolfProductionSnapshot(descriptor.sourceSnapshot)});
  }
  else if(relative.startsWith("/source/characters/"))return readWerewolfProductionCharacter(db,descriptor.gameId,id,{snapshot:decodeWerewolfProductionSnapshot(descriptor.sourceSnapshot),image:url.searchParams.get("image")==="body"?"body":"portrait"});
  else if(relative.startsWith("/audio/")) {
    const thinking=typeof descriptor.sourceSnapshot.thinking==="boolean"?descriptor.sourceSnapshot.thinking:descriptor.selection.thinking;
    const bytes=await readPublishedAudioBytes(db,descriptor.gameId,id,descriptor.audience,thinking,true);
    if(bytes)return {bytes:new Uint8Array(bytes),contentType:"audio/mpeg"};
  }
  throw new RenderJobError("Frozen media is unavailable",404);
}

/** A job capability can read only exact media references required by its frozen selection. */
export async function readProductionRenderMedia(db:DrizzleDB,descriptor:ProductionExportDescriptor,source:unknown,audio:unknown,path:string) {
  const allowed=allowedProductionRenderMediaPaths(descriptor,source,audio);
  return readProductionRenderMediaAllowed(db,descriptor,allowed,path);
}

/** Read a single media path using a cached prepared media index (zero `row.input` re-download). */
export async function readProductionRenderMediaByIndex(db:DrizzleDB,index:PreparedRenderMediaIndex,path:string) {
  return readProductionRenderMediaAllowed(db,index.descriptor,index.allowed,path);
}

/** Assigned trailer workers can read public character images referenced by their frozen trailer snapshot. */
export async function readTrailerRenderMedia(db:DrizzleDB,gameId:string,sourceRenderVersion:number|null,path:string) {
  if(sourceRenderVersion===null)throw new RenderJobError("Trailer source identity is unavailable",404);
  const [postgame]=await loadPayloads(db.select({snapshot:schema.gamePostgameMedia.renderInputSnapshot,renderVersion:schema.gamePostgameMedia.renderVersion})
    .from(schema.gamePostgameMedia).where(eq(schema.gamePostgameMedia.gameId,gameId)));
  if(!postgame||postgame.renderVersion!==sourceRenderVersion||!postgame.snapshot)throw new RenderJobError("Media is outside this frozen render",404);
  const allowed=mediaPaths(postgame.snapshot);
  if(!allowed.has(path))throw new RenderJobError("Media is outside this frozen render",404);
  const url=new URL(path,"http://render.invalid");
  const agentImageHash=url.search===""?/^\/api\/agent-profiles\/images\/([a-f0-9]{64})$/.exec(url.pathname)?.[1]:undefined;
  if(agentImageHash) {
    const [asset]=await loadPayloads(db.select({bytes:schema.agentContentAssets.bytes,isPublic:schema.agentContentAssets.isPublic}).from(schema.agentContentAssets)
      .where(and(eq(schema.agentContentAssets.hash,agentImageHash),eq(schema.agentContentAssets.isPublic,true))));
    if(!asset)throw new RenderJobError("Frozen media is unavailable",404);
    return {bytes:new Uint8Array(asset.bytes),contentType:binaryImageContentType(asset.bytes)};
  }
  throw new RenderJobError("Frozen media is unavailable",404);
}
