import {createHash} from "node:crypto";
import {and,eq} from "drizzle-orm";
import {renderExecutionConfig,studioRenderEnabled,renderWorkerDigest,type RenderExecution} from "@influence/engine/render-execution-config";
import {decodeRenderInput,type RenderFile} from "@influence/engine/render-job";
import {decodeProductionExport,stableProductionJson,type ProductionExportDescriptor} from "@influence/engine/production-moments/export";
import {schema,type DrizzleDB} from "../db/index.js";
import {getPermissionsForUser} from "../db/rbac.js";
import {readJson,loadPayloads,storeJson} from "./payload-storage.js";
import {validateProductionSelection,StudioInputError} from "./production-export-selection.js";
import {readAudioPublication,readPublishedAudioBytes} from "./audio-publication.js";
import {decodeWerewolfProductionSnapshot,readWerewolfProductionMedia,readWerewolfProductionCharacter} from "./werewolf-production-source.js";
import {decodePuzzlerProductionSnapshot,readPuzzlerProductionMedia,PuzzlerProductionSourceError} from "./puzzler/production-source.js";
import {InfluenceProductionSourceError} from "./influence-production-source.js";
import {WerewolfGameError} from "./werewolf-games.js";
import {configuredAsyncJobsQueueUrl,fireAndForgetAsyncJob} from "./cloud-job-dispatcher.js";
import {createPreparingRenderJob,ordinaryRenderFilter,queueRenderJob,renderJob,renderJobView,RenderJobError} from "./render-jobs.js";
import {
  estimateRenderOrderQuote,
  releaseActiveCreditHoldForTarget,
  renderJobHoldKey,
  reserveCreditHold,
} from "./credit-metering.js";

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
 * Durable async render preparation worker (`HouseJobWorker` 15m Lambda or local fallback).
 * Validates the complete selection, loads audio publication, persists the frozen
 * `preparation` input document via `payloadColumn`, and transitions `preparing` to
 * `uploading_inputs` (if local recording files are needed) or `queued` + `render_dispatch`.
 */
export async function prepareRenderOrderJob(
  db: DrizzleDB,
  jobId: string,
  options: { signal?: AbortSignal } = {},
): Promise<RenderPrepareOutcome> {
  const [row] = await db.select().from(schema.renderJobs).where(and(eq(schema.renderJobs.id, jobId), ordinaryRenderFilter(db)));
  if (!row || row.state !== "preparing" || !row.prepareInput) {
    return { outcome: "idle" };
  }
  const failJob = async (failure: string): Promise<RenderPrepareOutcome> => {
    await db.transaction(async tx => {
      const finishedAt = new Date();
      const [updated] = await tx.update(schema.renderJobs)
        .set({
          state: "failed",
          failure,
          finishedAt,
          costMicrousd: row.costMicrousd ?? 0,
          updatedAt: finishedAt.toISOString(),
        })
        .where(and(
          eq(schema.renderJobs.id, row.id),
          eq(schema.renderJobs.executionId, row.executionId),
          eq(schema.renderJobs.state, "preparing"),
        ))
        .returning({ id: schema.renderJobs.id });
      if (updated) {
        await releaseActiveCreditHoldForTarget(tx, "render_export", row.id);
      }
    });
    return { outcome: "failed", failure };
  };
  try {
    options.signal?.throwIfAborted();
    const prepareInput = await readJson(row.prepareInput);
    const { descriptor, source } = await validateProductionSelection(db, row.gameId, prepareInput.descriptor);
    options.signal?.throwIfAborted();
    if (!descriptor.momentIds.length) throw new RenderJobError("Selected cut is empty", 400);
    const files = prepareInput.files;
    const imports = descriptor.recordings.filter(r => !r.versionId);
    const hashes = new Set(imports.map(r => r.sha256));
    if (files.length !== hashes.size || files.some(f => f.path !== `assets/${f.sha256}` || !hashes.has(f.sha256))) {
      throw new RenderJobError("Upload files must match the selected imported recordings", 400);
    }
    const thinking = typeof descriptor.sourceSnapshot.thinking === "boolean"
      ? descriptor.sourceSnapshot.thinking
      : descriptor.selection.thinking;
    const audio = await readAudioPublication(
      db,
      row.gameId,
      descriptor.audience,
      thinking,
      true,
      descriptor.recordings.flatMap(r => r.versionId ? [r.versionId] : []),
    );
    options.signal?.throwIfAborted();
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
    const storedInput = await storeJson(input);
    options.signal?.throwIfAborted();
    const nextState = files.length > 0 ? "uploading_inputs" as const : "queued" as const;
    const [updated] = await db.update(schema.renderJobs)
      .set({ input: storedInput, state: nextState, failure: null, updatedAt: new Date().toISOString() })
      .where(and(
        eq(schema.renderJobs.id, row.id),
        eq(schema.renderJobs.executionId, row.executionId),
        eq(schema.renderJobs.state, "preparing"),
      ))
      .returning();
    if (!updated) {
      return { outcome: "idle" };
    }
    if (nextState === "queued") {
      fireAndForgetAsyncJob("render_dispatch", updated.id);
    }
    return { outcome: "prepared", state: nextState };
  } catch (error) {
    if (options.signal?.aborted) {
      return { outcome: "aborted" };
    }
    return failJob(sanitizePrepareFailure(error));
  }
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
      if(configuredAsyncJobsQueueUrl()) {
        fireAndForgetAsyncJob("render_prepare", existing.id);
        return renderJobView(existing);
      }
      await prepareRenderOrderJob(db, existing.id);
      return renderJobView(await renderJob(db, existing.id));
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
  if(configuredAsyncJobsQueueUrl()) {
    fireAndForgetAsyncJob("render_prepare", job.id);
    return renderJobView(job);
  }
  await prepareRenderOrderJob(db, job.id);
  return renderJobView(await renderJob(db, job.id));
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
/** A job capability can read only exact media references retained in its frozen input. */
export async function readProductionRenderMedia(db:DrizzleDB,descriptor:ProductionExportDescriptor,source:unknown,audio:unknown,path:string) {
  const allowed=mediaPaths(source);mediaPaths(audio,"","",allowed);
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
