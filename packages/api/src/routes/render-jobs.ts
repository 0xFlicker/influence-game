import { Hono } from "hono";
import { and, asc, eq, ne, isNull } from "drizzle-orm";
import { timingSafeEqual } from "node:crypto";
import { schema, type DrizzleDB } from "../db/index.js";
import { requireAuth, type AuthEnv } from "../middleware/auth.js";
import { getPermissionsForUser } from "../db/rbac.js";
import { renderDownload } from "../services/render-object-storage.js";
import {createPostgameMediaWorkerRoutes} from "./postgame-media-worker.js";
import {readJson} from "../services/payload-storage.js";
import {
  MAX_RENDER_MEDIA_PRESIGN_BATCH,
  presignProductionRenderMedia,
  readProductionRenderMediaByIndex,
  readTrailerRenderMedia,
  resolveProductionRenderMediaIndex,
} from "../services/production-render-order.js";
import {fireAndForgetAsyncJob} from "../services/cloud-job-dispatcher.js";
import {renderExecutionConfig,isLocalRenderExecution,localRendererDigest,type RenderExecution} from "@influence/engine/render-execution-config";
import {isAuthorizedPostgameMediaWorker} from "../services/postgame-media-worker-auth.js";
import {parseJsonBody} from "../lib/parse-json-body.js";
import {parseRenderMonitorQuery,readRenderMonitor} from "../services/render-job-monitor.js";
import {
  CreditAccountPausedError,
  CreditMeteringInputError,
  extractStudioSessionId,
  InsufficientCreditsError,
  STUDIO_SESSION_ID_HEADER,
} from "../services/credit-metering.js";
import { cancelRenderJob, claimRenderJob, computeRenderJobAttemptCostMicrousd, failRenderJob, finalizeRenderJobHold, heartbeatRenderJob, ordinaryRenderFilter,
  inputTargets, outputTarget, queueRenderJob, renderExecutionToken, renderJob, RenderJobError, renderJobView,retryRenderJob,requestRenderFinalization,verifyPendingRenderById } from "../services/render-jobs.js";

const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RENDER_EXECUTION_BEARER_RE = /^Bearer ([a-f0-9]{64})$/;

export function safeUtf8TimingEqual(a: string, b: string): boolean {
  if (Buffer.byteLength(a, "utf8") !== Buffer.byteLength(b, "utf8")) {
    return false;
  }
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function createRenderJobRoutes(db:DrizzleDB,config:{execution?:RenderExecution}={}) {
  const app=new Hono<AuthEnv & { Variables: { renderIsProducer: boolean; renderHasCompetitions: boolean } }>();
  const trailers=createPostgameMediaWorkerRoutes(db);
  async function assertAdminRenderAccess(id:string,isProducer:boolean,hasCompetitions:boolean) {
    const row=await renderJob(db,id);
    const [game]=await db.select({gameKind:schema.games.gameKind}).from(schema.games).where(eq(schema.games.id,row.gameId));
    if (!game) throw new RenderJobError("Render job not found",404);
    if (game.gameKind === "puzzler") {
      if (!hasCompetitions) throw new RenderJobError("Competition management permission required",404);
    } else if (!isProducer) {
      throw new RenderJobError("Producer or Sysop role required",404);
    }
    return row;
  }
  app.onError((error,c)=> {
    if(error instanceof RenderJobError) return c.json({error:error.message},error.status);
    if(error instanceof CreditMeteringInputError) return c.json({error:error.message,code:"invalid_input"},400);
    if(error instanceof InsufficientCreditsError) return c.json({error:error.message,code:"insufficient_credits"},402);
    if(error instanceof CreditAccountPausedError) return c.json({error:error.message,code:"credit_account_paused"},403);
    console.error("[render-jobs] operation failed",error instanceof Error ? error.name : "unknown");
    return c.json({error:"Render operation failed"},500);
  });
  // Discovery does not reserve work: the shared execution claim remains the
  // atomic authority. A crash between discovery and claim leaves the job queued.
  app.post("/api/internal/local-renders/assignment",async c=> {
    const execution=config.execution??renderExecutionConfig(),host=new URL(c.req.url).hostname;
    c.header("Cache-Control","no-store");
    if(!isLocalRenderExecution(execution)||!["localhost","127.0.0.1","[::1]"].includes(host))return c.json({error:"Not found"},404);
    if(!isAuthorizedPostgameMediaWorker(c.req.header("Authorization")))return c.json({error:"Worker authentication required"},401);
    const body:unknown=await parseJsonBody(c,"local-render-assignment");
    if(!body||typeof body!=="object"||Object.keys(body).join()!=="rendererDigest"||!("rendererDigest" in body)||typeof body.rendererDigest!=="string")return c.json({error:"Invalid renderer identity"},400);
    if(body.rendererDigest!==localRendererDigest())return c.json({error:"Local renderer source identity differs"},409);
    const rendererDigest = body.rendererDigest;
    const obsoleteAt = new Date();
    await db.transaction(async (tx) => {
      const obsoleteRows = await tx.update(schema.renderJobs).set({state:"failed",failure:"renderer_unavailable",finishedAt:obsoleteAt,updatedAt:obsoleteAt.toISOString()}).where(and(
        ordinaryRenderFilter(tx),eq(schema.renderJobs.workload,"studio-export"),eq(schema.renderJobs.state,"queued"),isNull(schema.renderJobs.batchId),ne(schema.renderJobs.rendererDigest,rendererDigest))).returning();
      for (const obsolete of obsoleteRows) {
        await finalizeRenderJobHold(tx, obsolete, "failed", obsoleteAt);
      }
    });
    const [row]=await db.select().from(schema.renderJobs).where(and(ordinaryRenderFilter(db),eq(schema.renderJobs.workload,"studio-export"),eq(schema.renderJobs.state,"queued"),
      eq(schema.renderJobs.rendererDigest,body.rendererDigest),isNull(schema.renderJobs.batchId))).orderBy(asc(schema.renderJobs.createdAt),asc(schema.renderJobs.id)).limit(1);
    return c.json({assignment:row?{jobId:row.id,executionId:row.executionId,rendererDigest:row.rendererDigest,token:renderExecutionToken(row.id,row.executionId)}:null});
  });
  app.use("/api/admin/renders/*",requireAuth(db),async(c,next)=> {
    c.header("Cache-Control","private, no-store");
    const {roles,permissions}=await getPermissionsForUser(db,c.get("user").id);
    const isProducer=roles.includes("producer");
    const hasCompetitions=permissions.includes("manage_competitions");
    if(!isProducer && !hasCompetitions) return c.json({error:"Producer role required"},403);
    c.set("renderIsProducer",isProducer);
    c.set("renderHasCompetitions",hasCompetitions);
    await next();
  });
  app.get("/api/admin/renders/jobs",async c=> {
    return c.json(await readRenderMonitor(db,parseRenderMonitorQuery(c.req.query()),{
      includeOrdinary:c.get("renderIsProducer"),
      includePuzzler:c.get("renderHasCompetitions"),
    }));
  });
  app.get("/api/admin/renders/:id",async c=>c.json(renderJobView(await assertAdminRenderAccess(c.req.param("id"),c.get("renderIsProducer"),c.get("renderHasCompetitions")))));
  app.post("/api/admin/renders/:id/input-targets",async c=>{await assertAdminRenderAccess(c.req.param("id"),c.get("renderIsProducer"),c.get("renderHasCompetitions"));return c.json({files:await inputTargets(db,c.req.param("id"))});});
  app.post("/api/admin/renders/:id/queue",async c=>{await assertAdminRenderAccess(c.req.param("id"),c.get("renderIsProducer"),c.get("renderHasCompetitions"));const studioSessionId=extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));return c.json(await queueRenderJob(db,c.req.param("id"),{userId:c.get("user").id,isProducer:c.get("renderIsProducer"),studioSessionId}));});
  app.post("/api/admin/renders/:id/cancel",async c=>{await assertAdminRenderAccess(c.req.param("id"),c.get("renderIsProducer"),c.get("renderHasCompetitions"));return c.json(await cancelRenderJob(db,c.req.param("id")));});
  app.post("/api/admin/renders/:id/retry",async c=>{await assertAdminRenderAccess(c.req.param("id"),c.get("renderIsProducer"),c.get("renderHasCompetitions"));const body=await c.req.json();const studioSessionId=extractStudioSessionId(c.req.header(STUDIO_SESSION_ID_HEADER));return c.json(await retryRenderJob(db,c.req.param("id"),String(body.executionId),config.execution,{userId:c.get("user").id,isProducer:c.get("renderIsProducer"),studioSessionId}));});
  app.post("/api/admin/renders/:id/download",async c=> {
    const row=await assertAdminRenderAccess(c.req.param("id"),c.get("renderIsProducer"),c.get("renderHasCompetitions"));
    if(row.state!=="succeeded"||!row.outputKey) throw new RenderJobError("Render output is not ready");
    return c.json({url:await renderDownload(row.outputKey),expiresAt:new Date(Date.now()+900_000).toISOString(),sha256:row.outputHash,byteLength:row.outputBytes});
  });
  app.use("/api/internal/renders/:id/*",async(c,next)=> {
    c.header("Cache-Control","no-store");
    const id=c.req.param("id") ?? "";
    if(!CANONICAL_UUID_RE.test(id)) return c.json({error:"Invalid render job identifier"},400);
    const authMatch=RENDER_EXECUTION_BEARER_RE.exec(c.req.header("Authorization") ?? "");
    if(!authMatch) return c.json({error:"Execution authentication required"},401);
    const provided=authMatch[1]!;
    const row=await renderJob(db,id);
    const expected=renderExecutionToken(row.id,row.executionId);
    if(!safeUtf8TimingEqual(provided,expected)) return c.json({error:"Execution authentication required"},401);
    await next();
  });
  app.post("/api/internal/renders/:id/claim",async c=> {
    const body=await c.req.json();
    return c.json(await claimRenderJob(db,c.req.param("id"),String(body.workerId),String(body.rendererDigest),String(body.executionId)));
  });
  app.get("/api/internal/renders/:id/media",async c=> {
    const row=await renderJob(db,c.req.param("id"));
    if(!row.input)throw new RenderJobError("Render media lease is not active");
    const leaseActive = Boolean(row.leaseExpiresAt && Date.parse(row.leaseExpiresAt) > Date.now());
    if(row.workload==="trailer") {
      if(!["rendering","uploading"].includes(row.state)||!leaseActive)throw new RenderJobError("Render media lease is not active");
      const media=await readTrailerRenderMedia(db,row.gameId,row.sourceRenderVersion,c.req.query("path")??"");
      c.header("Content-Type",media.contentType);return c.body(media.bytes);
    }
    if(row.state!=="rendering"||!leaseActive)throw new RenderJobError("Render media lease is not active");
    const mediaIndex=await resolveProductionRenderMediaIndex(row.input);
    if(!mediaIndex)throw new RenderJobError("Render media lease is not active");
    const media=await readProductionRenderMediaByIndex(db,mediaIndex,c.req.query("path")??"");
    c.header("Content-Type",media.contentType);return c.body(media.bytes);
  });
  app.post("/api/internal/renders/:id/media-urls",async c=> {
    const row=await renderJob(db,c.req.param("id"));
    const leaseActive = Boolean(row.leaseExpiresAt && Date.parse(row.leaseExpiresAt) > Date.now());
    if(!row.input||row.workload!=="studio-export"||row.state!=="rendering"||!leaseActive) {
      throw new RenderJobError("Render media lease is not active");
    }
    const body=await parseJsonBody(c,"render-media-urls");
    if(!body||typeof body!=="object"||Array.isArray(body)||!("paths" in body)||!Array.isArray(body.paths)
      ||body.paths.length>MAX_RENDER_MEDIA_PRESIGN_BATCH||body.paths.some((item:unknown)=>typeof item!=="string"||!item.startsWith("/api/")||item.length>2048)) {
      throw new RenderJobError("Invalid media path list",400);
    }
    const mediaIndex=await resolveProductionRenderMediaIndex(row.input);
    if(!mediaIndex)throw new RenderJobError("Render media lease is not active");
    const downloads=await presignProductionRenderMedia(db,mediaIndex,body.paths as string[]);
    return c.json({downloads});
  });
  app.post("/api/internal/renders/:id/heartbeat",async c=> {
    const b=await c.req.json();await heartbeatRenderJob(db,c.req.param("id"),String(b.leaseToken),b.progress);return c.json({ok:true});
  });
  app.post("/api/internal/renders/:id/output",async c=> {
    const b=await c.req.json();return c.json(await outputTarget(db,c.req.param("id"),String(b.leaseToken),String(b.sha256),b.byteLength));
  });
  app.post("/api/internal/renders/:id/finalize",async c=> {
    const b=await c.req.json();
    if(!b.receipt||typeof b.receipt!=="object"||Array.isArray(b.receipt))throw new RenderJobError("Encoded output receipt required",400);
    const id=c.req.param("id");
    await requestRenderFinalization(db,id,String(b.leaseToken),b.receipt);
    await verifyPendingRenderById(db,id);
    const current=renderJobView(await renderJob(db,id));
    if(current.state==="verifying")fireAndForgetAsyncJob("render_dispatch",id,{delaySeconds:5});
    return c.json(current,current.state==="succeeded"?200:202);
  });
  app.post("/api/internal/renders/:id/status",async c=>c.json(renderJobView(await renderJob(db,c.req.param("id")))));
  app.post("/api/internal/renders/:id/failure",async c=> {
    const b=await c.req.json();await failRenderJob(db,c.req.param("id"),String(b.leaseToken));return c.json({ok:true});
  });
  app.post("/api/internal/renders/:id/trailer/:operation",async c=> {
    const row=await renderJob(db,c.req.param("id"));
    if(!row.input)throw new RenderJobError("Trailer execution is not active");
    const input=await readJson(row.input),operation=c.req.param("operation");
    if(input.workload!=="trailer"||!["rendering","uploading"].includes(row.state)||!row.leaseExpiresAt||row.leaseExpiresAt<new Date().toISOString()
      || !["heartbeat","progress","upload-targets","finalize","failure"].includes(operation)) throw new RenderJobError("Trailer execution is not active");
    const response=await trailers.request(new URL(`/api/internal/postgame-media/${encodeURIComponent(input.gameId)}/${operation}`,c.req.url),{
      method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${process.env.POSTGAME_MEDIA_WORKER_TOKEN}`},body:await c.req.text()});
    if(response.ok && operation==="finalize") {
      await db.transaction(async tx => {
        const finishedAt = new Date();
        const attemptCost = computeRenderJobAttemptCostMicrousd(row, finishedAt);
        const [updated] = await tx.update(schema.renderJobs).set({
          state:"succeeded",progress:100,leaseExpiresAt:null,finishedAt,
          costMicrousd:(row.costMicrousd ?? 0) + attemptCost,updatedAt:finishedAt.toISOString(),
        }).where(and(eq(schema.renderJobs.id,row.id),eq(schema.renderJobs.state,"rendering"))).returning();
        if (updated) {
          await finalizeRenderJobHold(tx, row, "succeeded", finishedAt);
        }
      });
    }
    return new Response(response.body,{status:response.status,headers:response.headers});
  });
  return app;
}
