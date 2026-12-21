import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { computeRenderCostMicrousd, type CreditQuote } from "@influence/engine/credit-metering";
import { decodeRenderInput, type RenderInput } from "@influence/engine/render-job";
import { stableProductionJson } from "@influence/engine/production-moments/export";
import {renderExecutionConfig,isLocalRenderExecution,studioRenderEnabled,renderWorkerDigest,type RenderExecution} from "@influence/engine/render-execution-config";
import { schema, type DrizzleDB } from "../db/index.js";
import { getPermissionsForUser } from "../db/rbac.js";
import type { RenderPrepareInput } from "../db/schema.js";
import { readJson, storeJson } from "./payload-storage.js";
import { renderDownload, renderUpload, verifyRenderObject,RenderObjectIntegrityError } from "./render-object-storage.js";
import { claimPostgameMedia } from "./postgame-media-worker.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import { postgameMediaPublicArtifactLocations, postgameMediaPublicStorageIdentity } from "./postgame-media-uploads.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";
import { operatorInspectionGameFilter, ordinaryGameFilter } from "./game-visibility.js";
import {
  estimateRenderOrderQuote,
  releaseCreditHold,
  renderJobHoldKey,
  reserveCreditHold,
  settleCreditHold,
  type CreditMeteringDb,
  type CreditMeteringTx,
} from "./credit-metering.js";
type JobDB=Pick<DrizzleDB,"select"|"insert"|"update">;

const RENDER_PRICING_SOURCE = "aws-fargate-s3-2026-12";

export function renderJobOperationKind(workload: "trailer" | "studio-export") {
  return workload === "trailer" ? ("render_trailer" as const) : ("render_export" as const);
}

export function computeRenderJobAttemptCostMicrousd(
  row: Pick<typeof schema.renderJobs.$inferSelect, "claimedAt" | "outputBytes">,
  finishedAt: Date,
): number {
  if (!row.claimedAt) return 0;
  const wallSeconds = Math.max(0, (finishedAt.getTime() - row.claimedAt.getTime()) / 1_000);
  const egressBytes = typeof row.outputBytes === "number" && Number.isFinite(row.outputBytes) && row.outputBytes > 0
    ? row.outputBytes
    : 0;
  return computeRenderCostMicrousd({ wallSeconds, egressBytes });
}

async function findOpenRenderExecutionHold(
  dbOrTx: CreditMeteringDb,
  opKind: ReturnType<typeof renderJobOperationKind>,
  jobId: string,
  executionId: string,
) {
  const candidateKeys = [renderJobHoldKey(jobId, executionId), renderJobHoldKey(jobId)];
  const rows = await dbOrTx
    .select()
    .from(schema.creditHolds)
    .where(
      and(
        eq(schema.creditHolds.operationKind, opKind),
        eq(schema.creditHolds.targetId, jobId),
        inArray(schema.creditHolds.idempotencyKey, candidateKeys),
        inArray(schema.creditHolds.state, ["held", "uncertain"]),
      ),
    );
  return (
    rows.find((hold) => hold.idempotencyKey === candidateKeys[0])
    ?? rows.find((hold) => hold.idempotencyKey === candidateKeys[1])
    ?? null
  );
}

export async function finalizeRenderJobHold(
  dbOrTx: CreditMeteringDb,
  row: Pick<typeof schema.renderJobs.$inferSelect, "id" | "executionId" | "workload" | "claimedAt" | "outputBytes">,
  outcome: "succeeded" | "failed" | "cancelled",
  finishedAt: Date,
): Promise<number> {
  const opKind = renderJobOperationKind(row.workload);
  const activeHold = await findOpenRenderExecutionHold(dbOrTx, opKind, row.id, row.executionId);
  if (!row.claimedAt) {
    if (activeHold) {
      await releaseCreditHold(dbOrTx, { holdId: activeHold.id });
    }
    return 0;
  }
  const attemptCostMicrousd = computeRenderJobAttemptCostMicrousd(row, finishedAt);
  if (activeHold) {
    if (outcome === "succeeded") {
      await settleCreditHold(dbOrTx, {
        holdId: activeHold.id,
        providerCostMicrousd: attemptCostMicrousd,
        pricingSource: RENDER_PRICING_SOURCE,
      });
    } else {
      await settleCreditHold(dbOrTx, {
        holdId: activeHold.id,
        providerCostMicrousd: attemptCostMicrousd,
        pricingSource: RENDER_PRICING_SOURCE,
        maxBilledMillicredits: activeHold.heldMillicredits,
      });
    }
  }
  return attemptCostMicrousd;
}

export class RenderJobError extends Error {
  constructor(message:string,readonly status:400|404|409=409) {super(message);}
}
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
const time=()=>new Date().toISOString();
const leaseEnd=()=>new Date(Date.now()+10*60_000).toISOString();
/** Local APIs share a domain-separated capability key without another dev secret. */
export function configureLocalRenderJobs(execution:RenderExecution) {
  if(!isLocalRenderExecution(execution))return;
  const secret=process.env.JWT_SECRET;
  if(!secret)throw new Error("JWT_SECRET is required for local render capabilities");
  process.env.RENDER_JOB_SECRET=createHmac("sha256",secret).update("house.local-render-capabilities.v1").digest("hex");
}
export function renderExecutionToken(id:string,executionId:string) {
  const secret=process.env.RENDER_JOB_SECRET;
  if(!secret || secret.length<32) throw new Error("RENDER_JOB_SECRET must contain at least 32 characters");
  return createHmac("sha256",secret).update(`render/v1/${id}/${executionId}`).digest("hex");
}
export const inputKey=(id:string,path:string)=>`renders/v1/${id}/inputs/${path}`;
/** Studio exports admit Influence, Werewolf, and operator-gated Puzzler; trailers stay ordinary-only. */
export function ordinaryRenderFilter(db: Pick<DrizzleDB, "select">) {
  return or(
    and(
      eq(schema.renderJobs.workload, "studio-export"),
      inArray(schema.renderJobs.gameId, db.select({ id: schema.games.id }).from(schema.games).where(operatorInspectionGameFilter())),
    ),
    and(
      eq(schema.renderJobs.workload, "trailer"),
      inArray(schema.renderJobs.gameId, db.select({ id: schema.games.id }).from(schema.games).where(ordinaryGameFilter())),
    ),
  )!;
}
export async function renderJob(db:DrizzleDB,id:string) {
  const [row]=await db.select().from(schema.renderJobs).where(and(eq(schema.renderJobs.id,id),ordinaryRenderFilter(db)));
  if(!row) throw new RenderJobError("Render job not found",404);
  return row;
}
export function renderJobView(row:typeof schema.renderJobs.$inferSelect) {
  return {id:row.id,executionId:row.executionId,gameId:row.gameId,workload:row.workload,state:row.state,progress:row.progress,
    attempt:row.attempt,rendererDigest:row.rendererDigest,failure:row.failure,
    createdAt:row.createdAt,updatedAt:row.updatedAt,output:row.state==="succeeded" ? {sha256:row.outputHash,byteLength:row.outputBytes}:null};
}
export async function createRenderJob(db:JobDB,args:{gameId:string;userId:string|null;requestKey:string;input:unknown;rendererDigest:string}) {
  if(!/^[A-Za-z0-9._:-]{1,128}$/.test(args.requestKey) || !/^sha256:[a-f0-9]{64}$/.test(args.rendererDigest)) throw new RenderJobError("Invalid render request identity",400);
  const input=decodeRenderInput(args.input);
  if(input.workload==="trailer"&&input.gameId!==args.gameId)throw new RenderJobError("Trailer game identity mismatch",400);
  const gameFilter = input.workload === "studio-export" ? operatorInspectionGameFilter() : ordinaryGameFilter();
  const [game]=await db.select({id:schema.games.id}).from(schema.games).where(and(eq(schema.games.id,args.gameId),gameFilter));
  if(!game)throw new RenderJobError("Render game not found",404);
  const requestHash=hash(stableProductionJson({gameId:args.gameId,input:"preparation" in input ? {requestHash:input.preparation.requestHash}:input,rendererDigest:args.rendererDigest}));
  const existing=await db.select().from(schema.renderJobs).where(and(args.userId===null?isNull(schema.renderJobs.requestedBy):eq(schema.renderJobs.requestedBy,args.userId),eq(schema.renderJobs.requestKey,args.requestKey)));
  if(existing[0]) {if(existing[0].requestHash!==requestHash) throw new RenderJobError("Idempotency key already used for a different render");return existing[0];}
  if(input.workload==="trailer") {
    const assigned=await db.select().from(schema.renderJobs).where(and(eq(schema.renderJobs.gameId,args.gameId),eq(schema.renderJobs.sourceRenderVersion,input.renderVersion)));
    if(assigned.length)throw new RenderJobError("This trailer version already has an execution");
  }
  const stored=await storeJson(input);
  const [row]=await db.insert(schema.renderJobs).values({gameId:args.gameId,requestedBy:args.userId,requestKey:args.requestKey,
    requestHash,workload:input.workload,sourceRenderVersion:input.workload==="trailer"?input.renderVersion:null,input:stored,rendererDigest:args.rendererDigest,updatedAt:time()})
    .onConflictDoNothing({target:[schema.renderJobs.requestedBy,schema.renderJobs.requestKey]}).returning();
  if(row) return row;
  return createRenderJob(db,args);
}
export async function createPreparingRenderJob(
  db: JobDB,
  args: { gameId: string; userId: string | null; requestKey: string; prepareInput: RenderPrepareInput; rendererDigest: string },
) {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(args.requestKey) || !/^sha256:[a-f0-9]{64}$/.test(args.rendererDigest)) {
    throw new RenderJobError("Invalid render request identity", 400);
  }
  const [game] = await db.select({ id: schema.games.id }).from(schema.games).where(and(eq(schema.games.id, args.gameId), operatorInspectionGameFilter()));
  if (!game) throw new RenderJobError("Render game not found", 404);
  const requestHash = hash(stableProductionJson({ gameId: args.gameId, input: { requestHash: args.prepareInput.requestHash }, rendererDigest: args.rendererDigest }));
  const existing = await db.select().from(schema.renderJobs).where(and(
    args.userId === null ? isNull(schema.renderJobs.requestedBy) : eq(schema.renderJobs.requestedBy, args.userId),
    eq(schema.renderJobs.requestKey, args.requestKey),
  ));
  if (existing[0]) {
    if (existing[0].requestHash !== requestHash) throw new RenderJobError("Idempotency key already used for a different render");
    return existing[0];
  }
  const storedPrepare = await storeJson(args.prepareInput);
  const [row] = await db.insert(schema.renderJobs).values({
    gameId: args.gameId,
    requestedBy: args.userId,
    requestKey: args.requestKey,
    requestHash,
    workload: "studio-export",
    sourceRenderVersion: null,
    input: null,
    prepareInput: storedPrepare,
    state: "preparing",
    rendererDigest: args.rendererDigest,
    updatedAt: time(),
  }).onConflictDoNothing({ target: [schema.renderJobs.requestedBy, schema.renderJobs.requestKey] }).returning();
  if (row) return row;
  return createPreparingRenderJob(db, args);
}
export async function inputTargets(db:DrizzleDB,id:string) {
  const row=await renderJob(db,id);
  if(row.state!=="uploading_inputs" || !row.input) throw new RenderJobError("Inputs are already sealed");
  const input=await readJson(row.input);
  if(input.workload!=="studio-export") return [];
  return Promise.all(input.files.map(async file=>({...file,...await renderUpload(inputKey(id,file.path),file.byteLength,file.sha256)})));
}
export async function queueRenderJob(
  db: DrizzleDB,
  id: string,
  options?: { userId?: string; isProducer?: boolean; studioSessionId?: string },
) {
  const row = await renderJob(db, id);
  if (row.state !== "uploading_inputs") return renderJobView(row);
  if (!row.input) throw new RenderJobError("Render input is not prepared");
  const input = await readJson(row.input);
  if (input.workload === "studio-export") {
    for (const file of input.files) await verifyRenderObject(inputKey(id, file.path), file);
  }
  // This durable queued row is also the submission outbox. Adapter admission is
  // fenced by its execution identity; never mark a cloud submission delivered on timeout.
  const transitioned = await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(schema.renderJobs)
      .where(and(eq(schema.renderJobs.id, id), ordinaryRenderFilter(tx)))
      .for("update");
    if (!current) throw new RenderJobError("Render job not found", 404);
    if (current.state !== "uploading_inputs") {
      return { queued: false as const, row: current };
    }
    if (options?.userId) {
      const opKind = renderJobOperationKind(current.workload);
      const existingHold = await findOpenRenderExecutionHold(tx, opKind, current.id, current.executionId);
      if (!existingHold) {
        const billingUserId = current.requestedBy ?? options.userId;
        const billingIsProducer = billingUserId === options.userId
          ? (options.isProducer ?? false)
          : (await getPermissionsForUser(tx, billingUserId)).roles.includes("producer");
        const quote = await resolveRetryRenderQuote(current, input, current.workload);
        await reserveCreditHold(tx, {
          idempotencyKey: renderJobHoldKey(current.id, current.executionId),
          userId: billingUserId,
          studioSessionId: options.studioSessionId ?? null,
          gameId: current.gameId,
          operationKind: opKind,
          targetId: current.id,
          holdMillicredits: quote.maxHoldMillicredits,
          isProducer: billingIsProducer,
          preserveExistingBillingMode: true,
        });
      }
    }
    const [updated] = await tx
      .update(schema.renderJobs)
      .set({ state: "queued", updatedAt: time() })
      .where(and(eq(schema.renderJobs.id, id), eq(schema.renderJobs.state, "uploading_inputs")))
      .returning();
    return { queued: Boolean(updated), row: updated ?? current };
  });
  if (transitioned.queued) {
    fireAndForgetAsyncJob("render_dispatch", id);
  }
  return renderJobView(transitioned.row);
}
export async function claimRenderJob(db:DrizzleDB,id:string,workerId:string,rendererDigest:string,executionId:string) {
  if(!/^[A-Za-z0-9._:-]{1,200}$/.test(workerId)) throw new RenderJobError("Invalid worker identity",400);
  const token=randomBytes(32).toString("hex");
  const claimedAt=new Date();
  const [row]=await db.update(schema.renderJobs).set({state:"rendering",workerId,leaseHash:hash(token),leaseExpiresAt:leaseEnd(),
    claimedAt,finishedAt:null,attempt:sql`${schema.renderJobs.attempt}+1`,updatedAt:claimedAt.toISOString()}).where(and(eq(schema.renderJobs.id,id),ordinaryRenderFilter(db),
    eq(schema.renderJobs.state,"queued"),eq(schema.renderJobs.executionId,executionId),eq(schema.renderJobs.rendererDigest,rendererDigest))).returning();
  if(!row) throw new RenderJobError("Execution is not claimable");
  if(!row.input) throw new RenderJobError("Render input is not prepared");
  const input:RenderInput=await readJson(row.input);
  const trailer=input.workload==="trailer" ? await claimPostgameMedia(db,workerId,new Date(),input) : null;
  if(input.workload==="trailer" && !trailer) {
    await failRenderJob(db,id,token);
    throw new RenderJobError("Assigned trailer version is unavailable");
  }
  const files=input.workload==="studio-export" ? await Promise.all(input.files.map(async f=>({...f,url:await renderDownload(inputKey(id,f.path))}))) : [];
  let mediaDownloads: Record<string, { url?: string; contentType?: string; sha256?: string; durationMs?: number }> | undefined;
  let mediaDownloadsTruncated = false;
  if (input.workload === "studio-export" && "preparation" in input) {
    const { CLAIM_INLINE_MEDIA_LIMIT, resolveProductionRenderMediaIndex, presignProductionRenderMedia } = await import("./production-render-order.js");
    const mediaIndex = await resolveProductionRenderMediaIndex(row.input, input);
    if (mediaIndex) {
      if (mediaIndex.allowed.size <= CLAIM_INLINE_MEDIA_LIMIT) {
        mediaDownloads = await presignProductionRenderMedia(db, mediaIndex);
      } else {
        // Keep /claim responses strictly bounded for large manifests; workers fetch presigned URLs in chunks via POST /media-urls.
        mediaDownloads = {};
        mediaDownloadsTruncated = true;
      }
    }
  }
  return {job:renderJobView(row),...("preparation" in input ? {inputDownload:{url:await renderDownload(row.input.key),sha256:row.input.storedSha256,byteLength:row.input.storedByteLength},...(mediaDownloads ? {mediaDownloads,mediaDownloadsTruncated} : {})}:{input}),files,leaseToken:token,leaseExpiresAt:row.leaseExpiresAt,
    trailer:trailer ? {...trailer,publicArtifacts:postgameMediaPublicArtifactLocations(trailer.gameId,trailer.artifactVersion),storage:postgameMediaPublicStorageIdentity()}:null};
}
function active(id:string,token:string) {
  return and(eq(schema.renderJobs.id,id),eq(schema.renderJobs.leaseHash,hash(token)),
    sql`${schema.renderJobs.state} IN ('rendering','uploading','verifying')`,sql`${schema.renderJobs.leaseExpiresAt} > ${time()}`);
}
export async function heartbeatRenderJob(db:DrizzleDB,id:string,token:string,progress:number) {
  if(!Number.isInteger(progress)||progress<0||progress>99) throw new RenderJobError("Invalid progress",400);
  const rows=await db.update(schema.renderJobs).set({leaseExpiresAt:leaseEnd(),progress:sql`greatest(${schema.renderJobs.progress},${progress})`,updatedAt:time()}).where(active(id,token)).returning({id:schema.renderJobs.id});
  if(!rows.length) throw new RenderJobError("Render lease lost");
}
export async function outputTarget(db:DrizzleDB,id:string,token:string,sha256:string,byteLength:number) {
  if(!/^[a-f0-9]{64}$/.test(sha256)||!Number.isSafeInteger(byteLength)||byteLength<=0) throw new RenderJobError("Invalid output declaration",400);
  const key=`renders/v1/${id}/attempts/${hash(token)}/video.mp4`;
  const [row]=await db.update(schema.renderJobs).set({state:"uploading",outputKey:key,outputHash:sha256,outputBytes:byteLength,updatedAt:time()})
    .where(and(active(id,token),sql`${schema.renderJobs.state} IN ('rendering','uploading')`,eq(schema.renderJobs.workload,"studio-export"),sql`(${schema.renderJobs.outputKey} IS NULL OR (${schema.renderJobs.outputHash}=${sha256} AND ${schema.renderJobs.outputBytes}=${byteLength}))`)).returning();
  if(!row) throw new RenderJobError("Stale lease or different output declaration");
  return renderUpload(key,byteLength,sha256);
}
/** Persist finalization intent before acknowledging; large verification runs outside HTTP. */
export async function requestRenderFinalization(db:DrizzleDB,id:string,token:string,receipt:Record<string,unknown>) {
  const row=await renderJob(db,id);
  if(row.leaseHash!==hash(token))throw new RenderJobError("Render lease lost");
  if(["verifying","succeeded"].includes(row.state))return renderJobView(row);
  if(row.state!=="uploading"||receipt.schema!=="house.replay-export-receipt"||receipt.outputHash!==row.outputHash||receipt.bytes!==row.outputBytes)
    throw new RenderJobError("Receipt does not match output",400);
  const stored=await storeJson(receipt);
  // Record the worker compute-end timestamp once on the uploading -> verifying transition so
  // concurrent finalization requests or verifier delays never overwrite or inflate compute charges.
  const finalizedAt = new Date();
  const [pending]=await db.update(schema.renderJobs).set({
    state:"verifying",
    receipt:stored,
    finishedAt:finalizedAt,
    updatedAt:finalizedAt.toISOString(),
  }).where(and(active(id,token),eq(schema.renderJobs.state,"uploading"))).returning();
  if(pending)return renderJobView(pending);
  const current=await renderJob(db,id);
  if(current.leaseHash===hash(token)&&["verifying","succeeded"].includes(current.state))return renderJobView(current);
  throw new RenderJobError("Render lease lost");
}
export async function verifyPendingRenderById(db:DrizzleDB,id:string) {
  const [job]=await db.select().from(schema.renderJobs).where(and(eq(schema.renderJobs.id,id),eq(schema.renderJobs.state,"verifying")));
  if(!job||!job.outputKey||!job.outputHash||!job.outputBytes||!job.receipt)return;
  const pending=and(eq(schema.renderJobs.id,job.id),eq(schema.renderJobs.state,"verifying"),eq(schema.renderJobs.executionId,job.executionId),eq(schema.renderJobs.leaseHash,job.leaseHash!));
  try {await verifyRenderObject(job.outputKey,{byteLength:job.outputBytes,sha256:job.outputHash});}
  catch(error) {
    if(error instanceof RenderObjectIntegrityError) {
      await db.transaction(async tx => {
        const verifiedAt = new Date();
        const computeEndedAt = job.finishedAt ?? verifiedAt;
        const attemptCost = computeRenderJobAttemptCostMicrousd(job, computeEndedAt);
        const [updated] = await tx.update(schema.renderJobs).set({
          state: "failed",
          failure: "output_integrity",
          leaseExpiresAt: null,
          finishedAt: computeEndedAt,
          costMicrousd: (job.costMicrousd ?? 0) + attemptCost,
          updatedAt: verifiedAt.toISOString(),
        }).where(pending).returning();
        if (updated) {
          await finalizeRenderJobHold(tx, job, "failed", computeEndedAt);
        }
      });
    }
    return; // transport failures retain durable verification intent
  }
  // Accepted finalization transfers ownership to the durable verifier. Worker
  // exit/lease expiry cannot discard uploaded output; cancel/retry still fence
  // completion through the current execution, state and lease identity.
  await db.transaction(async tx => {
    const verifiedAt = new Date();
    const computeEndedAt = job.finishedAt ?? verifiedAt;
    const attemptCost = computeRenderJobAttemptCostMicrousd(job, computeEndedAt);
    const [updated] = await tx.update(schema.renderJobs).set({
      state: "succeeded",
      progress: 100,
      leaseExpiresAt: null,
      finishedAt: computeEndedAt,
      costMicrousd: (job.costMicrousd ?? 0) + attemptCost,
      updatedAt: verifiedAt.toISOString(),
    }).where(pending).returning();
    if (updated) {
      await finalizeRenderJobHold(tx, job, "succeeded", computeEndedAt);
    }
  });
}
export async function verifyPendingRenders(db:DrizzleDB) {
  const jobs=await db.select({id:schema.renderJobs.id}).from(schema.renderJobs).where(eq(schema.renderJobs.state,"verifying")).limit(2);
  for(const job of jobs) await verifyPendingRenderById(db,job.id);
}
export async function cancelRenderJob(db:DrizzleDB,id:string) {
  let invalidatedGameId: string | null = null;
  await db.transaction(async tx=> {
    const [row]=await tx.select().from(schema.renderJobs).where(and(eq(schema.renderJobs.id,id),ordinaryRenderFilter(tx))).for("update");
    if(!row||["succeeded","failed","cancelled"].includes(row.state))return;
    const now = new Date();
    const computeEndedAt = row.finishedAt ?? now;
    const attemptCost = computeRenderJobAttemptCostMicrousd(row, computeEndedAt);
    if(row.workload==="trailer") {
      if(row.sourceRenderVersion===null)throw new RenderJobError("Trailer source identity is unavailable");
      const [media]=await tx.select().from(schema.gamePostgameMedia).where(eq(schema.gamePostgameMedia.gameId,row.gameId)).for("update");
      if(media?.renderVersion===row.sourceRenderVersion && media.status==="ready") {
        await tx.update(schema.renderJobs).set({
          state:"succeeded",progress:100,leaseExpiresAt:null,finishedAt:computeEndedAt,
          costMicrousd:(row.costMicrousd ?? 0) + attemptCost,updatedAt:now.toISOString(),
        }).where(eq(schema.renderJobs.id,id));
        await finalizeRenderJobHold(tx, row, "succeeded", computeEndedAt);
        return;
      }
      if(media?.renderVersion===row.sourceRenderVersion) {
        await tx.update(schema.gamePostgameMedia).set({status:"failed",failureCategory:"cancelled",failureMessage:"Render cancelled by producer",
          leaseTokenHash:null,leaseExpiresAt:null,workerIdHash:null,updatedAt:now.toISOString()}).where(eq(schema.gamePostgameMedia.gameId,row.gameId));
        invalidatedGameId = row.gameId;
      }
    }
    await tx.update(schema.renderJobs).set({
      state:"cancelled",leaseExpiresAt:null,finishedAt:computeEndedAt,
      costMicrousd:(row.costMicrousd ?? 0) + attemptCost,updatedAt:now.toISOString(),
    }).where(eq(schema.renderJobs.id,id));
    await finalizeRenderJobHold(tx, row, "cancelled", computeEndedAt);
  });
  if (invalidatedGameId) {
    await refreshPublicProjectionsBestEffort(db, {
      kind: "game_changed",
      gameId: invalidatedGameId,
      views: ["media", "episode"],
    });
  }
  return renderJobView(await renderJob(db,id));
}
export async function failRenderJob(db:DrizzleDB,id:string,token:string) {
  const rows = await db.transaction(async tx => {
    const matching = await tx.select().from(schema.renderJobs).where(active(id, token)).for("update");
    const updatedRows: Array<typeof schema.renderJobs.$inferSelect> = [];
    const now = new Date();
    for (const row of matching) {
      const computeEndedAt = row.finishedAt ?? now;
      const attemptCost = computeRenderJobAttemptCostMicrousd(row, computeEndedAt);
      const [updated] = await tx.update(schema.renderJobs).set({
        state: "failed",
        failure: "worker_failed",
        leaseExpiresAt: null,
        finishedAt: computeEndedAt,
        costMicrousd: (row.costMicrousd ?? 0) + attemptCost,
        updatedAt: now.toISOString(),
      }).where(eq(schema.renderJobs.id, row.id)).returning();
      if (updated) {
        await finalizeRenderJobHold(tx, row, "failed", computeEndedAt);
        updatedRows.push(updated);
      }
    }
    return updatedRows;
  });
  for(const row of rows)await failAssignedTrailer(db,row);
}
export async function failAssignedTrailer(db:DrizzleDB,row:typeof schema.renderJobs.$inferSelect) {
  if(row.workload!=="trailer"||row.sourceRenderVersion===null)return;
  const updated = await db.update(schema.gamePostgameMedia).set({status:"failed",failureCategory:"worker",failureMessage:"Assigned render execution ended before publication",
    leaseTokenHash:null,leaseExpiresAt:null,workerIdHash:null,updatedAt:time()})
    .where(and(eq(schema.gamePostgameMedia.gameId,row.gameId),eq(schema.gamePostgameMedia.renderVersion,row.sourceRenderVersion),
      sql`${schema.gamePostgameMedia.status} IN ('queued','claimed','rendering','composing','uploading')`))
    .returning({ gameId: schema.gamePostgameMedia.gameId });
  if (updated.length > 0) {
    await refreshPublicProjectionsBestEffort(db, {
      kind: "game_changed",
      gameId: row.gameId,
      views: ["media", "episode"],
    });
  }
}
async function resolveRetryRenderQuote(
  row: Pick<typeof schema.renderJobs.$inferSelect, "prepareInput">,
  loadedInput?: RenderInput,
  workload: "studio-export" | "trailer" = "studio-export",
): Promise<CreditQuote> {
  if (loadedInput && "preparation" in loadedInput) {
    return estimateRenderOrderQuote({
      momentCount: loadedInput.preparation.descriptor.momentIds.length,
      workload,
    });
  }
  if (row.prepareInput) {
    const prepareInput = await readJson(row.prepareInput);
    return estimateRenderOrderQuote({
      momentCount: prepareInput.descriptor.momentIds.length,
      workload,
    });
  }
  return estimateRenderOrderQuote({ workload });
}

export async function retryRenderJob(
  db: DrizzleDB,
  id: string,
  executionId: string,
  execution: RenderExecution = renderExecutionConfig(),
  options?: { userId?: string; isProducer?: boolean; studioSessionId?: string },
) {
  if(!/^[a-f0-9-]{36}$/.test(executionId))throw new RenderJobError("Retry requires the inspected execution ID",400);
  const row=await renderJob(db,id);
  if(row.workload!=="studio-export")throw new RenderJobError("Use the game-owned trailer rerender operation");
  if(row.executionId!==executionId)return renderJobView(row);
  if(!studioRenderEnabled(execution))throw new RenderJobError("Cloud exports are not selected for this environment");
  if(row.rendererDigest!==renderWorkerDigest(execution))throw new RenderJobError("Pinned renderer is unavailable; prepare a new export");
  const reserveRetryHold = async (
    tx: CreditMeteringTx,
    retried: typeof schema.renderJobs.$inferSelect,
    quote: CreditQuote,
  ) => {
    const billingUserId = options?.userId ?? retried.requestedBy;
    if (!billingUserId) return;
    let studioSessionId = options?.studioSessionId ?? null;
    if (!studioSessionId) {
      const [priorHold] = await tx
        .select({ studioSessionId: schema.creditHolds.studioSessionId })
        .from(schema.creditHolds)
        .where(
          and(
            eq(schema.creditHolds.operationKind, "render_export"),
            eq(schema.creditHolds.targetId, retried.id),
            eq(schema.creditHolds.userId, billingUserId),
          ),
        )
        .orderBy(desc(schema.creditHolds.createdAt))
        .limit(1);
      studioSessionId = priorHold?.studioSessionId ?? null;
    }
    await reserveCreditHold(tx, {
      idempotencyKey: renderJobHoldKey(retried.id, retried.executionId),
      userId: billingUserId,
      studioSessionId,
      gameId: retried.gameId,
      operationKind: "render_export",
      targetId: retried.id,
      holdMillicredits: quote.maxHoldMillicredits,
      isProducer: options?.isProducer ?? true,
      preserveExistingBillingMode: true,
    });
  };
  if(!row.input) {
    if(!row.prepareInput)throw new RenderJobError("Frozen input files are unavailable; prepare a new render order");
    const retryQuote = await resolveRetryRenderQuote(row);
    const outcome = await db.transaction(async (tx) => {
      const [retried] = await tx.update(schema.renderJobs).set({
        state: "preparing",
        executionId: crypto.randomUUID(),
        attempt: 0,
        batchId: null,
        workerId: null,
        leaseHash: null,
        leaseExpiresAt: null,
        claimedAt: null,
        finishedAt: null,
        progress: 0,
        failure: null,
        outputKey: null,
        outputHash: null,
        outputBytes: null,
        receipt: null,
        updatedAt: time(),
      })
        .where(and(eq(schema.renderJobs.id, id), eq(schema.renderJobs.executionId, executionId), sql`${schema.renderJobs.state} IN ('failed','cancelled')`))
        .returning();
      if (!retried) {
        const [current] = await tx.select().from(schema.renderJobs).where(and(eq(schema.renderJobs.id, id), ordinaryRenderFilter(tx)));
        if (!current) throw new RenderJobError("Render job not found", 404);
        if (current.executionId !== executionId) return { transitioned: false as const, row: current };
        throw new RenderJobError("Only failed or cancelled exports can be retried");
      }
      await reserveRetryHold(tx, retried, retryQuote);
      return { transitioned: true as const, row: retried };
    });
    if (!outcome.transitioned) return renderJobView(outcome.row);
    const { dispatchRenderPrepare } = await import("./production-render-order.js");
    return dispatchRenderPrepare(db, outcome.row);
  }
  const input=await readJson(row.input);
  if(input.workload==="studio-export")try {
    for(const file of input.files)await verifyRenderObject(inputKey(id,file.path),file);
  }catch {throw new RenderJobError("Frozen input files are unavailable; prepare a new render order");}
  const retryQuote = await resolveRetryRenderQuote(row, input);
  const outcome = await db.transaction(async (tx) => {
    const [retried] = await tx.update(schema.renderJobs).set({
      state: "queued",
      executionId: crypto.randomUUID(),
      batchId: null,
      workerId: null,
      leaseHash: null,
      leaseExpiresAt: null,
      claimedAt: null,
      finishedAt: null,
      progress: 0,
      failure: null,
      outputKey: null,
      outputHash: null,
      outputBytes: null,
      receipt: null,
      updatedAt: time(),
    })
      .where(and(eq(schema.renderJobs.id, id), eq(schema.renderJobs.executionId, executionId), sql`${schema.renderJobs.state} IN ('failed','cancelled')`))
      .returning();
    if (!retried) {
      const [current] = await tx.select().from(schema.renderJobs).where(and(eq(schema.renderJobs.id, id), ordinaryRenderFilter(tx)));
      if (!current) throw new RenderJobError("Render job not found", 404);
      if (current.executionId !== executionId) return { transitioned: false as const, row: current };
      throw new RenderJobError("Only failed or cancelled exports can be retried");
    }
    await reserveRetryHold(tx, retried, retryQuote);
    return { transitioned: true as const, row: retried };
  });
  if (!outcome.transitioned) return renderJobView(outcome.row);
  fireAndForgetAsyncJob("render_dispatch", outcome.row.id);
  return renderJobView(outcome.row);
}
