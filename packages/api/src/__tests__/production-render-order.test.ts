import {afterEach,beforeEach,expect,test} from "bun:test";
import {Hono} from "hono";
import {eq} from "drizzle-orm";
import {createProductionStudioRoutes} from "../routes/production-studio";
import {createRenderJobRoutes} from "../routes/render-jobs";
import {createMcpRoutes} from "../routes/mcp";
import {createProductionGameMcpServer} from "../game-mcp/server";
import {setupTestDB} from "./test-utils";
import {seedProductionStudioFixture} from "./production-studio-fixtures";
import {schema,type DrizzleDB} from "../db";
import {readFile} from "node:fs/promises";
import {readJson,setPayloadObjectStoreForTests,storeImage,type PayloadObjectStore} from "../services/payload-storage";
import {testPayloadStore} from "./payload-test-store";
import {previewAudioTrack,queueAudioBackfill,runAudioTrack} from "../services/audio-tracks";
import {readAudioPublication,readPublishedAudioBytes,resolveEligiblePublishedAudioVersions} from "../services/audio-publication";
import {createRenderJob,queueRenderJob,renderExecutionToken,renderJob} from "../services/render-jobs";
import {
  allowedProductionRenderMediaPaths,
  CLAIM_INLINE_MEDIA_LIMIT,
  clearRenderMediaIndexCache,
  MAX_RENDER_MEDIA_PRESIGN_BATCH,
  MAX_RENDER_PREPARE_ATTEMPTS,
  prepareRenderOrderJob,
  presignProductionRenderMedia,
  registerLocalRenderPrepareDispatcher,
  RENDER_PREPARE_LEASE_MS,
  resolveProductionRenderMediaIndex,
  sweepStalePreparingRenderJobs,
} from "../services/production-render-order";
import {acceptVisualScene,prepareVisualScene,storeVisualArtifact} from "../services/visual-scene-store";
import {planVisualScene} from "@influence/engine/visual-scene-plan";
import {Phase} from "@influence/engine";
import {sql} from "drizzle-orm";
import sharp from "sharp";
import {dispatchRenderJobs} from "../services/render-job-dispatch";
import {parseAsyncJobEnvelope} from "../services/async-job-runner";
import {setCloudJobTransportForTests} from "../services/cloud-job-dispatcher";
import {ensureCreditAccount,renderJobHoldKey} from "../services/credit-metering";
import {setRenderObjectStorageForTests} from "../services/render-object-storage";
import {createSessionToken,type AuthEnv} from "../middleware/auth";
import {MCP_OAUTH_CLIENT_ID,MCP_OAUTH_AUDIENCE,MCP_OAUTH_PURPOSE,hashOpaqueSecret} from "../services/mcp-oauth";
import {CURRENT_PRIVACY_VERSION,CURRENT_TERMS_VERSION} from "../services/legal-acceptance";
import {freezeProductionSelection} from "../services/production-export-selection";
import {localRendererDigest,type RenderExecution} from "@influence/engine/render-execution-config";
import {assembleProductionCatalog} from "@influence/engine/production-moments";
import {buildInfluenceProductionSources,type InfluenceProductionFrame,type InfluenceProductionThought,type InfluenceProductionTranscript} from "@influence/engine/production-moments/influence-source";
import type {ProductionExportDescriptor} from "@influence/engine/production-moments/export";
const execution:RenderExecution={environment:"staging",mode:"remote",network:"direct",configDigest:`sha256:${"a".repeat(64)}`,targets:{trailer:"aws-batch","studio-export":"aws-batch"}};
const settings={width:640,height:360,fps:24,reducedMotion:false,music:false,volume:1,profile:{ending:"finish-score" as const,overrides:{}}};
const saved={JWT_SECRET:process.env.JWT_SECRET,RENDER_JOB_SECRET:process.env.RENDER_JOB_SECRET,RENDER_JOB_WORKER_DIGEST:process.env.RENDER_JOB_WORKER_DIGEST,MCP_OAUTH_RESOURCE_URI:process.env.MCP_OAUTH_RESOURCE_URI,POSTGAME_MEDIA_WORKER_TOKEN:process.env.POSTGAME_MEDIA_WORKER_TOKEN};
let db:DrizzleDB,f:Awaited<ReturnType<typeof seedProductionStudioFixture>>,app:Hono<AuthEnv>,token:string;
beforeEach(async()=> {
  db=await setupTestDB();process.env.JWT_SECRET="render-order-test";process.env.RENDER_JOB_SECRET="render-order-test-32-character-secret";
  process.env.RENDER_JOB_WORKER_DIGEST=`sha256:${"a".repeat(64)}`;process.env.MCP_OAUTH_RESOURCE_URI="http://127.0.0.1:3000/mcp";
  f=await seedProductionStudioFixture(db);token=await createSessionToken(f.producer.userId);
  app=new Hono<AuthEnv>();app.route("/",createProductionStudioRoutes(db,{execution}));app.route("/",createRenderJobRoutes(db,{execution}));
  setRenderObjectStorageForTests({upload:async()=>({url:"https://storage.invalid/upload",headers:{}}),download:async()=>"https://storage.invalid/download",verify:async()=>{}});
});
afterEach(()=>{setRenderObjectStorageForTests(undefined);for(const [k,v] of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v;});
const root=()=>`/api/admin/production/games/${f.influence.id}`;
function request(path:string,body?:unknown,bearer=token) {return app.request(path,{method:body===undefined?"GET":"POST",headers:{Authorization:`Bearer ${bearer}`,"Content-Type":"application/json"},...(body!==undefined?{body:JSON.stringify(body)}:{})});}
async function frozen(momentIds: string[] = [f.influence.speechId]) {
  const page=await (await request(`${root()}/source?audience=public&thinking=on&limit=256`)).json() as {snapshot:unknown};
  return freezeProductionSelection(db,f.influence.id,{snapshot:page.snapshot,audience:"public",thinking:true,selection:{mode:"ids",thinking:true,ids:momentIds},
    expectedMomentIds:momentIds,settings,copy:{},recordings:[]});
}
test("localhost orders and retries use native source identity; competing workers claim exactly once",async()=> {
  const descriptor=await frozen(),local:RenderExecution={environment:"development",mode:"local",network:"direct",configDigest:execution.configDigest};
  process.env.POSTGAME_MEDIA_WORKER_TOKEN="local-order-worker";delete process.env.RENDER_JOB_WORKER_DIGEST;
  app=new Hono<AuthEnv>();app.route("/",createProductionStudioRoutes(db,{execution:local}));app.route("/",createRenderJobRoutes(db,{execution:local}));
  const ordered=await request(`${root()}/render-orders`,{descriptor,requestKey:"native-order",files:[]});expect(ordered.status).toBe(202);
  const job=await ordered.json() as {id:string;executionId:string};
  const obsolete=await createRenderJob(db,{gameId:f.influence.id,userId:f.producer.userId,requestKey:"old-local-source",rendererDigest:`sha256:${"f".repeat(64)}`,
    input:{version:1,workload:"studio-export",selectionHash:descriptor.hash,files:[{path:"manifest.json",byteLength:1,sha256:"c".repeat(64)}]}});await queueRenderJob(db,obsolete.id);
  const path="/api/internal/local-renders/assignment",body={rendererDigest:localRendererDigest()};
  expect((await request(path,body)).status).toBe(401);
  expect((await request(path,{},"local-order-worker")).status).toBe(400);
  expect((await request(path,{rendererDigest:`sha256:${"f".repeat(64)}`},"local-order-worker")).status).toBe(409);
  const assignment=await (await request(path,body,"local-order-worker")).json() as {assignment:{jobId:string;executionId:string;token:string;rendererDigest:string}};
  expect(assignment.assignment).toMatchObject({jobId:job.id,executionId:job.executionId,rendererDigest:body.rendererDigest});
  expect(await renderJob(db,obsolete.id)).toMatchObject({state:"failed",failure:"renderer_unavailable"});
  expect((await renderJob(db,job.id)).state).toBe("queued");
  const claim=()=>request(`/api/internal/renders/${job.id}/claim`,{workerId:crypto.randomUUID(),rendererDigest:body.rendererDigest,executionId:job.executionId},assignment.assignment.token);
  const competing=await Promise.all([claim(),claim()]);expect(competing.map(r=>r.status).sort()).toEqual([200,409]);
  expect((await renderJob(db,job.id)).attempt).toBe(1);
  await request(`/api/admin/renders/${job.id}/cancel`,{});
  expect((await request(`/api/admin/renders/${job.id}/retry`,{executionId:job.executionId})).status).toBe(200);
  expect((await request(`/api/internal/renders/${job.id}/status`,{},assignment.assignment.token)).status).toBe(401);
  expect((await request(`http://remote.invalid${path}`,body,"local-order-worker")).status).toBe(404);
});
test("deployed renderer routes never expose local assignment or implicitly enable exports",async()=> {
  process.env.POSTGAME_MEDIA_WORKER_TOKEN="local-order-worker";
  const body={rendererDigest:localRendererDigest()},path="/api/internal/local-renders/assignment";
  expect((await request(path,body,"local-order-worker")).status).toBe(404);
  const descriptor=await frozen();
  for(const environment of ["staging","prod"] as const) {
    const deployed={...execution,environment,mode:"local" as const,targets:undefined};
    app=new Hono<AuthEnv>();app.route("/",createProductionStudioRoutes(db,{execution:deployed}));app.route("/",createRenderJobRoutes(db,{execution:deployed}));
    expect((await request(path,body,"local-order-worker")).status).toBe(404);
    expect((await request(`${root()}/render-orders`,{descriptor,requestKey:`disabled-${environment}`,files:[]})).status).toBe(409);
  }
});
test("browser orders a frozen selection without local preparation; exact replay and changed-key conflict",async()=> {
  const descriptor=await frozen(),body={descriptor,requestKey:"browser-order",files:[]};
  const response=await request(`${root()}/render-orders`,body);expect(response.status).toBe(202);
  const job=await response.json() as {id:string;state:string};expect(job.state).toBe("queued");
  const input=await readJson((await renderJob(db,job.id)).input!);expect("preparation" in input).toBe(true);
  if(!("preparation" in input))throw new Error("Missing frozen preparation");
  expect(input.preparation.descriptor.hash).toBe(descriptor.hash);expect(input.preparation.source.snapshot).toEqual(descriptor.sourceSnapshot);
  expect((await request(`${root()}/renders`,{descriptor,input,requestKey:"forged-source"})).status).toBe(400);
  expect((await (await request(`${root()}/render-orders`,body)).json() as {id:string}).id).toBe(job.id);
  expect((await request(`${root()}/render-orders`,{...body,files:[{path:`assets/${"b".repeat(64)}`,sha256:"b".repeat(64),byteLength:1}]})).status).toBe(409);
  expect(await db.select().from(schema.renderJobs)).toHaveLength(1);
  const original=await renderJob(db,job.id);
  await request(`/api/admin/renders/${job.id}/cancel`,{});
  const retry=await request(`/api/admin/renders/${job.id}/retry`,{executionId:original.executionId});expect(retry.status).toBe(200);
  const retried=await renderJob(db,job.id);expect(retried.state).toBe("queued");expect(retried.executionId).not.toBe(original.executionId);
  await db.update(schema.renderJobs).set({state:"failed"}).where(eq(schema.renderJobs.id,job.id));
  expect((await request(`/api/admin/renders/${job.id}/retry`,{executionId:original.executionId})).status).toBe(200);
  expect(await renderJob(db,job.id)).toMatchObject({state:"failed",executionId:retried.executionId});
  await db.delete(schema.userRoles).where(eq(schema.userRoles.userId,f.producer.userId));
  expect((await request(`${root()}/render-orders`,body)).status).toBe(403);
});
test("assigned selection worker gets private frozen source and only referenced media while leased",async()=> {
  const pngBytes=Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082","hex");
  const avatarRef=await storeImage(pngBytes);
  const unreferencedRef=await storeImage(Buffer.concat([pngBytes,Buffer.from([0])]));
  await db.insert(schema.agentContentAssets).values([
    {hash:avatarRef.sha256,bytes:avatarRef,isPublic:false},
    {hash:unreferencedRef.sha256,bytes:unreferencedRef,isPublic:true},
  ]);
  const [seat]=await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId,f.influence.id)).limit(1);
  const avatarPath=`/api/agent-profiles/images/${avatarRef.sha256}`;
  await db.update(schema.gamePlayers).set({persona:JSON.stringify({...JSON.parse(seat!.persona),avatarUrl:avatarPath})}).where(eq(schema.gamePlayers.id,seat!.id));
  const descriptor=await frozen([f.influence.roomSpeechId]),job=await (await request(`${root()}/render-orders`,{descriptor,requestKey:"media",files:[]})).json() as {id:string};
  const row=await renderJob(db,job.id),bearer=renderExecutionToken(row.id,row.executionId);
  const claim=await request(`/api/internal/renders/${job.id}/claim`,{workerId:"assigned",executionId:row.executionId,rendererDigest:row.rendererDigest},bearer);
  expect(claim.status).toBe(200);const value=await claim.json() as {input?:unknown;inputDownload?:unknown};expect(value.input).toBeUndefined();expect(value.inputDownload).toBeDefined();
  const source=await readJson(row.input!);if(!("preparation" in source))throw new Error("Missing input");
  const visual=source.preparation.source.visual as {scenes:Array<{imageUrl:string}>;fullBodies:Record<string,string>;portraits:Record<string,string>};
  const path=visual.scenes[0]!.imageUrl;
  expect((await request(`/api/internal/renders/${job.id}/media?path=${encodeURIComponent(path)}`,undefined,bearer)).status).toBe(200);
  const avatarRes=await request(`/api/internal/renders/${job.id}/media?path=${encodeURIComponent(avatarPath)}`,undefined,bearer);
  expect(avatarRes.status).toBe(200);
  expect(avatarRes.headers.get("content-type")).toBe("image/png");
  expect((await request(`/api/internal/renders/${job.id}/media?path=${encodeURIComponent(`/api/agent-profiles/images/${unreferencedRef.sha256}`)}`,undefined,bearer)).status).toBe(404);
  for(const reference of [...Object.values(visual.fullBodies),...Object.values(visual.portraits)])if(reference.startsWith("/api/"))
    expect((await request(`/api/internal/renders/${job.id}/media?path=${encodeURIComponent(reference)}`,undefined,bearer)).status).toBe(200);
  expect((await request(`/api/internal/renders/${job.id}/media?path=${encodeURIComponent("/api/admin/production/games/other/visual/artifacts/secret")}`,undefined,bearer)).status).toBe(404);
  await request(`/api/admin/renders/${job.id}/cancel`,{});
  expect((await request(`/api/internal/renders/${job.id}/media?path=${encodeURIComponent(path)}`,undefined,bearer)).status).toBe(409);
});
test("HTTP MCP render consent is separate from tags; orders survive exact replay and revoke access immediately",async()=> {
  await db.update(schema.users).set({walletAddress:"0xrender"}).where(eq(schema.users.id,f.producer.userId));
  await db.insert(schema.legalAcceptances).values({userId:f.producer.userId,termsVersion:CURRENT_TERMS_VERSION,privacyVersion:CURRENT_PRIVACY_VERSION,deploymentSha:"0123456789abcdef0123456789abcdef01234567",source:"existing_account"});
  async function access(scope:string) {const raw=crypto.randomUUID();await db.insert(schema.mcpOauthAccessTokens).values({id:crypto.randomUUID(),tokenHash:hashOpaqueSecret(raw),userId:f.producer.userId,walletAddress:"0xrender",clientId:MCP_OAUTH_CLIENT_ID,resourceUri:"http://127.0.0.1:3000/mcp",scope,audience:MCP_OAUTH_AUDIENCE,purpose:MCP_OAUTH_PURPOSE,expiresAt:"2099-01-01T00:00:00.000Z"});return raw;}
  const read=await access("producer producer:edit"),render=await access("producer producer:render");
  const mcp=createMcpRoutes(db,{server:createProductionGameMcpServer(db,undefined,execution),auditLogger:()=>undefined,ownerLearningConnectionRecorder:async()=>undefined});
  async function rpc(bearer:string,name:string,args:unknown) {const response=await mcp.request("http://127.0.0.1:3000/mcp",{method:"POST",headers:{Authorization:`Bearer ${bearer}`,"Content-Type":"application/json",Accept:"application/json, text/event-stream"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})});return {status:response.status,body:await response.json() as {error?:unknown;result?:{isError?:boolean;structuredContent?:{status:string;job:{id:string;state:string}}}}};}
  const descriptor:ProductionExportDescriptor=await frozen();
  const args={gameIdOrSlug:f.influence.id,audience:"public",thinking:true,snapshot:descriptor.sourceSnapshot,momentIds:descriptor.momentIds,settings,copy:{},requestKey:"mcp-order"};
  expect((await rpc(read,"order_production_render",args)).body.result?.isError).toBe(true);
  const first=await rpc(render,"order_production_render",args);expect(first.status).toBe(200);expect(first.body.result?.structuredContent?.status).toBe("ok");
  const job=first.body.result!.structuredContent!.job;expect(job.state).toBe("queued");
  await db.update(schema.renderJobs).set({state:"uploading_inputs"}).where(eq(schema.renderJobs.id,job.id));
  expect((await rpc(render,"order_production_render",args)).body.result?.structuredContent?.job.id).toBe(job.id);
  expect((await renderJob(db,job.id)).state).toBe("queued");
  expect((await rpc(render,"cancel_production_render",{jobId:job.id})).body.result?.structuredContent?.job.state).toBe("cancelled");
  await db.delete(schema.userRoles).where(eq(schema.userRoles.userId,f.producer.userId));
  const denied=await rpc(render,"retry_production_render",{jobId:job.id,executionId:(await renderJob(db,job.id)).executionId});expect(denied.status===401||Boolean(denied.body.error)).toBe(true);
  expect((await renderJob(db,job.id)).state).toBe("cancelled");
});

test("R37: claim presigns media in batch, media endpoints do zero row.input reads and enforce 404 scope isolation",async()=> {
  const prevQueue = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  clearRenderMediaIndexCache();
  let inputGetCount = 0;
  let trackedInputKey = "";
  const presignedKeys: string[] = [];
  const spyStore: PayloadObjectStore = {
    putIfAbsent: (key, bytes, contentType) => testPayloadStore.putIfAbsent(key, bytes, contentType),
    get: async (key) => {
      if (trackedInputKey && key === trackedInputKey) inputGetCount++;
      return testPayloadStore.get(key);
    },
    presignDownload: async (key, options) => {
      presignedKeys.push(key);
      return { url: `https://s3.r37.invalid/${encodeURIComponent(key)}`, expiresInSeconds: options.expiresInSeconds ?? 900 };
    },
  };
  setPayloadObjectStoreForTests(spyStore);
  try {
    const descriptor = await frozen();
    const orderRes = await request(`${root()}/render-orders`, { descriptor, requestKey: "r37-zero-input-reads", files: [] });
    expect(orderRes.status).toBe(202);
    const job = (await orderRes.json()) as { id: string };
    const row = await renderJob(db, job.id);
    trackedInputKey = row.input!.key;
    const bearer = renderExecutionToken(row.id, row.executionId);

    // Clear cache before claim to verify claim populates it once and subsequent media endpoints read row.input 0 times.
    clearRenderMediaIndexCache();
    inputGetCount = 0;
    const claimRes = await request(
      `/api/internal/renders/${job.id}/claim`,
      { workerId: "r37-worker", executionId: row.executionId, rendererDigest: row.rendererDigest },
      bearer,
    );
    expect(claimRes.status).toBe(200);
    const claimBody = (await claimRes.json()) as {
      mediaDownloads?: Record<string, { url?: string; contentType?: string; sha256?: string }>;
    };
    expect(inputGetCount).toBe(1); // claim itself read row.input once
    expect(claimBody.mediaDownloads).toBeDefined();
    const signedEntries = Object.entries(claimBody.mediaDownloads!).filter(([, value]) => Boolean(value.url));
    expect(signedEntries.length).toBeGreaterThan(0);
    expect(presignedKeys.length).toBeGreaterThan(0);

    // Reset counter: ALL subsequent media-urls + media proxy calls must do ZERO row.input S3 reads!
    inputGetCount = 0;
    const samplePath = signedEntries[0]![0];
    const batchRes = await request(`/api/internal/renders/${job.id}/media-urls`, { paths: [samplePath] }, bearer);
    expect(batchRes.status).toBe(200);
    const batchBody = (await batchRes.json()) as { downloads: Record<string, { url?: string }> };
    expect(batchBody.downloads[samplePath]?.url).toStartWith("https://s3.r37.invalid/");

    // Repeated GET /media calls also perform zero row.input reads.
    for (let i = 0; i < 4; i++) {
      expect((await request(`/api/internal/renders/${job.id}/media?path=${encodeURIComponent(samplePath)}`, undefined, bearer)).status).toBe(200);
    }
    expect(inputGetCount).toBe(0);

    // Out-of-cut paths are strictly rejected 404 on both batch /media-urls and /media.
    const secretPath = "/api/admin/production/games/other/visual/artifacts/secret";
    expect((await request(`/api/internal/renders/${job.id}/media-urls`, { paths: [secretPath] }, bearer)).status).toBe(404);
    expect((await request(`/api/internal/renders/${job.id}/media?path=${encodeURIComponent(secretPath)}`, undefined, bearer)).status).toBe(404);
    expect(inputGetCount).toBe(0);
  } finally {
    setPayloadObjectStoreForTests(testPayloadStore);
    clearRenderMediaIndexCache();
    if (prevQueue === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueue;
  }
});

test("R37: preparing lease fences duplicate SQS deliveries with zero orphan objects, recovers stale SIGKILL leases, and supports non-blocking local dispatch",async()=> {
  const prevQueue = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  const sent: Array<{ body: string; delaySeconds: number }> = [];
  process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/r37-test";
  setCloudJobTransportForTests({
    async send(spec) {
      sent.push({ body: spec.body, delaySeconds: spec.delaySeconds ?? 0 });
      return { messageId: `msg-${sent.length}` };
    },
  });
  let putCount = 0;
  const spyStore: PayloadObjectStore = {
    putIfAbsent: async (key, bytes, contentType) => {
      putCount++;
      return testPayloadStore.putIfAbsent(key, bytes, contentType);
    },
    get: (key) => testPayloadStore.get(key),
  };
  setPayloadObjectStoreForTests(spyStore);
  try {
    const descriptor = await frozen();
    // 1. Duplicate SQS render_prepare deliveries race while worker #1 holds lease -> worker #2 exits idle with zero orphan S3 puts!
    const orderRes = await request(`${root()}/render-orders`, { descriptor, requestKey: "r37-lease-fence", files: [] });
    expect(orderRes.status).toBe(202);
    const job = (await orderRes.json()) as { id: string; state: string };
    expect(job.state).toBe("preparing");
    await new Promise((resolve) => setTimeout(resolve, 15));
    const envelopes = sent.map((m) => ({ env: parseAsyncJobEnvelope(m.body), delaySeconds: m.delaySeconds }));
    expect(envelopes.some((e) => e.env?.kind === "render_prepare" && e.env.targetId === job.id)).toBe(true);
    expect(envelopes.some((e) => e.env?.kind === "render_dispatch" && e.env.targetId === job.id && e.delaySeconds >= 300)).toBe(true);

    putCount = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    let enteredBarrier!: () => void;
    const atBarrier = new Promise<void>((resolve) => { enteredBarrier = resolve; });

    const worker1 = prepareRenderOrderJob(db, job.id, {
      beforeStore: async () => {
        enteredBarrier();
        await barrier;
      },
    });
    await atBarrier;
    const worker2Outcome = await prepareRenderOrderJob(db, job.id);
    expect(worker2Outcome).toEqual({ outcome: "idle" });
    releaseBarrier();
    const worker1Outcome = await worker1;
    expect(worker1Outcome).toEqual({ outcome: "prepared", state: "queued" });
    expect(putCount).toBe(1); // Only the single winning worker persisted row.input
    const preparedRow = await renderJob(db, job.id);
    expect(preparedRow.state).toBe("queued");
    expect(preparedRow.attempt).toBe(0); // Reset for render execution attempts
    expect(preparedRow.leaseHash).toBeNull();
    expect(preparedRow.leaseExpiresAt).toBeNull();

    // 2. SIGKILL stale-preparing recovery: expired lease with remaining attempts re-queues render_prepare;
    //    exhausted attempts fail closed and release credit hold.
    await ensureCreditAccount(db, f.producer.userId, { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", grantMillicredits: 200_000, purchasedMillicredits: 0, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, f.producer.userId));
    const staleRes = await request(`${root()}/render-orders`, { descriptor, requestKey: "r37-stale-prep", files: [] });
    expect(staleRes.status).toBe(202);
    const staleJob = (await staleRes.json()) as { id: string; executionId: string };
    sent.length = 0;

    // Simulate SIGKILL on attempt 1 with expired lease.
    await db.update(schema.renderJobs).set({
      attempt: 1,
      workerId: "prepare:dead-worker",
      leaseHash: "dead-lease",
      leaseExpiresAt: new Date(Date.now() - RENDER_PREPARE_LEASE_MS).toISOString(),
    }).where(eq(schema.renderJobs.id, staleJob.id));

    await dispatchRenderJobs(db);
    await new Promise((resolve) => setTimeout(resolve, 15));
    const recoveredRow = await renderJob(db, staleJob.id);
    expect(recoveredRow.state).toBe("preparing");
    expect(recoveredRow.leaseHash).toBeNull();
    expect(recoveredRow.leaseExpiresAt).toBeNull();
    expect(sent.map((m) => parseAsyncJobEnvelope(m.body)).some((e) => e?.kind === "render_prepare" && e.targetId === staleJob.id)).toBe(true);

    // Simulate SIGKILL on final attempt -> dispatchRenderJobs fails closed & releases hold!
    await db.update(schema.renderJobs).set({
      attempt: MAX_RENDER_PREPARE_ATTEMPTS,
      workerId: "prepare:dead-final",
      leaseHash: "dead-lease-final",
      leaseExpiresAt: new Date(Date.now() - 10_000).toISOString(),
    }).where(eq(schema.renderJobs.id, staleJob.id));

    await dispatchRenderJobs(db);
    const exhaustedRow = await renderJob(db, staleJob.id);
    expect(exhaustedRow.state).toBe("failed");
    expect(exhaustedRow.failure).toBe("prepare_lease_expired");
    const [hold] = await db.select().from(schema.creditHolds).where(eq(schema.creditHolds.idempotencyKey, renderJobHoldKey(staleJob.id, staleJob.executionId)));
    expect(hold?.state).toBe("released");

    // 3. Non-blocking local handoff when SQS is unset and a local dispatcher is registered.
    delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    const triggered: string[] = [];
    registerLocalRenderPrepareDispatcher((id) => {
      triggered.push(id);
    });
    const localAsyncRes = await request(`${root()}/render-orders`, { descriptor, requestKey: "r37-local-async", files: [] });
    expect(localAsyncRes.status).toBe(202);
    const localJob = (await localAsyncRes.json()) as { id: string; state: string };
    expect(localJob.state).toBe("preparing");
    expect(triggered).toEqual([localJob.id]);
    const localPrep = await prepareRenderOrderJob(db, localJob.id);
    expect(localPrep).toEqual({ outcome: "prepared", state: "queued" });
  } finally {
    registerLocalRenderPrepareDispatcher(null);
    setCloudJobTransportForTests(null);
    setPayloadObjectStoreForTests(testPayloadStore);
    if (prevQueue === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueue;
  }
});

test("R37: prepareRenderOrderJob prunes audio.clips to selected moments and excludes unselected clip URLs from job capability",async()=> {
  const prevQueue = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  try {
    const preview = await previewAudioTrack(db, f.influence.id);
    const trackId = await queueAudioBackfill(db, f.influence.id, f.producer.userId, preview.previewHash, { isProducer: true });
    const mp3Bytes = await readFile(new URL("../../../web/public/visual/werewolf/opening-v1/door-effects.mp3", import.meta.url));
    await runAudioTrack(db, async () => ({ bytes: mp3Bytes, evidence: { fixture: true } }), undefined, trackId);

    const fullAudio = await readAudioPublication(db, f.influence.id, "public", true, true);
    expect(fullAudio).not.toBeNull();
    expect(fullAudio!.clips.length).toBeGreaterThanOrEqual(2);
    const selectedClip = fullAudio!.clips.find((c) => c.momentId === f.influence.speechId);
    const unselectedClip = fullAudio!.clips.find((c) => c.momentId !== f.influence.speechId);
    expect(selectedClip).toBeDefined();
    expect(unselectedClip).toBeDefined();

    const page = await (await request(`${root()}/source?audience=public&thinking=on&limit=256`)).json() as { snapshot: unknown };
    const descriptor = await freezeProductionSelection(db, f.influence.id, {
      snapshot: page.snapshot,
      audience: "public",
      thinking: true,
      selection: { mode: "ids", thinking: true, ids: [f.influence.speechId] },
      expectedMomentIds: [f.influence.speechId],
      settings,
      copy: {},
      recordings: [{
        momentId: selectedClip!.momentId,
        messageId: selectedClip!.momentId,
        speakerId: selectedClip!.speakerId,
        textHash: selectedClip!.textHash,
        sha256: selectedClip!.sha256,
        durationMs: selectedClip!.durationMs,
        versionId: selectedClip!.versionId,
      }],
    });

    const orderRes = await request(`${root()}/render-orders`, { descriptor, requestKey: "r37-pruned-audio", files: [] });
    expect(orderRes.status).toBe(202);
    const job = (await orderRes.json()) as { id: string };
    const row = await renderJob(db, job.id);
    const input = await readJson(row.input!);
    if (!("preparation" in input)) throw new Error("Missing preparation");
    expect(input.preparation.audio?.clips.map((c) => c.momentId)).toEqual([f.influence.speechId]);

    const bearer = renderExecutionToken(row.id, row.executionId);
    const claimRes = await request(
      `/api/internal/renders/${job.id}/claim`,
      { workerId: "r37-prune-worker", executionId: row.executionId, rendererDigest: row.rendererDigest },
      bearer,
    );
    expect(claimRes.status).toBe(200);
    // Selected clip is authorized; unselected clip from the same game is strictly 404.
    expect((await request(`/api/internal/renders/${job.id}/media?path=${encodeURIComponent(selectedClip!.url)}`, undefined, bearer)).status).toBe(200);
    expect((await request(`/api/internal/renders/${job.id}/media?path=${encodeURIComponent(unselectedClip!.url)}`, undefined, bearer)).status).toBe(404);
  } finally {
    if (prevQueue === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueue;
  }
});

test("R37 (F-006): same-game selective cut excludes unselected visual scenes from claim, /media-urls, and /media", async () => {
  const prevQueue = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  clearRenderMediaIndexCache();
  const spyStore: PayloadObjectStore = {
    putIfAbsent: (key, bytes, contentType) => testPayloadStore.putIfAbsent(key, bytes, contentType),
    get: (key) => testPayloadStore.get(key),
    presignDownload: async (key, options) => ({
      url: `https://s3.isolation.invalid/${encodeURIComponent(key)}`,
      expiresInSeconds: options.expiresInSeconds ?? 900,
    }),
  };
  setPayloadObjectStoreForTests(spyStore);
  try {
    // Seed a SECOND distinct visual scene (scene B) and lobby message in the SAME Influence game.
    const [assets] = await db.select().from(schema.visualGameAssets).where(eq(schema.visualGameAssets.gameId, f.influence.id));
    const pngB = await sharp({ create: { width: 32, height: 32, channels: 4, background: "#334455" } }).png().toBuffer();
    const artifactB = await storeVisualArtifact(db, f.influence.id, pngB);
    const existingTranscripts = await db.select({ entrySequence: schema.transcripts.entrySequence }).from(schema.transcripts).where(eq(schema.transcripts.gameId, f.influence.id));
    const nextEntrySeq = Math.max(0, ...existingTranscripts.map((t) => t.entrySequence ?? 0)) + 1;
    const planB = planVisualScene({ roomId: "tribunal", backgroundArtifactId: artifactB, cast: assets!.cast.slice(0, 2) });
    const plannedB = await prepareVisualScene(db, { gameId: f.influence.id, boundarySequence: 1, afterDialogueSequence: nextEntrySeq - 1, plan: planB });
    const anchorsB = plannedB.plan.cast.map((member, index) => ({
      playerId: member.id,
      label: index + 1,
      confidence: "clear" as const,
      head: { x: 0.25 + index * 0.35, y: 0.3, width: 0.1, height: 0.15 },
    }));
    const sceneB = await acceptVisualScene(db, {
      sceneId: plannedB.id,
      planHash: plannedB.planHash,
      imageArtifactId: artifactB,
      anchors: anchorsB,
      verifiedParticipantIds: plannedB.plan.cast.map(m => m.id),
    });
    const atlas = assets!.cast[0]!.id;
    await db.insert(schema.transcripts).values({
      gameId: f.influence.id,
      round: 1,
      phase: Phase.ACCUSATION,
      scope: "public",
      fromPlayerId: atlas,
      speakerPlayerId: atlas,
      entrySequence: nextEntrySeq,
      captureVersion: 1,
      audiencePlayerIds: [],
      firstDurableEventSequence: 1,
      safeContext: { version: 1, visualScene: { id: sceneB.id, roomId: "tribunal" } },
      text: "Scene B should not leak into a Scene A selective cut.",
      thinking: null,
      timestamp: Date.now(),
    });

    // Freeze a cut selecting ONLY roomSpeechId (bound to scene A, NOT scene B).
    const descriptor = await frozen([f.influence.roomSpeechId]);
    const orderRes = await request(`${root()}/render-orders`, { descriptor, requestKey: "r37-scene-isolation", files: [] });
    expect(orderRes.status).toBe(202);
    const job = (await orderRes.json()) as { id: string };
    const row = await renderJob(db, job.id);
    const input = await readJson(row.input!);
    if (!("preparation" in input)) throw new Error("Missing preparation");
    const visual = input.preparation.source.visual as { scenes: Array<{ id: string; imageUrl: string }> };
    const sceneAEntry = visual.scenes.find((s) => s.id === f.influence.sceneId)!;
    const sceneBEntry = visual.scenes.find((s) => s.id === sceneB.id)!;
    expect(sceneAEntry).toBeDefined();
    expect(sceneBEntry).toBeDefined();
    expect(sceneAEntry.imageUrl).not.toBe(sceneBEntry.imageUrl);

    const bearer = renderExecutionToken(row.id, row.executionId);
    const claimRes = await request(
      `/api/internal/renders/${job.id}/claim`,
      { workerId: "scene-iso-worker", executionId: row.executionId, rendererDigest: row.rendererDigest },
      bearer,
    );
    expect(claimRes.status).toBe(200);
    const claimBody = (await claimRes.json()) as { mediaDownloads?: Record<string, { url?: string }> };
    // Scene A is included in claim downloads; Scene B is strictly absent.
    expect(claimBody.mediaDownloads?.[sceneAEntry.imageUrl]?.url).toStartWith("https://s3.isolation.invalid/");
    expect(claimBody.mediaDownloads?.[sceneBEntry.imageUrl]).toBeUndefined();

    // POST /media-urls and GET /media allow Scene A (200) and reject Scene B (404).
    expect((await request(`/api/internal/renders/${job.id}/media-urls`, { paths: [sceneAEntry.imageUrl] }, bearer)).status).toBe(200);
    expect((await request(`/api/internal/renders/${job.id}/media-urls`, { paths: [sceneBEntry.imageUrl] }, bearer)).status).toBe(404);
    expect((await request(`/api/internal/renders/${job.id}/media?path=${encodeURIComponent(sceneAEntry.imageUrl)}`, undefined, bearer)).status).toBe(200);
    expect((await request(`/api/internal/renders/${job.id}/media?path=${encodeURIComponent(sceneBEntry.imageUrl)}`, undefined, bearer)).status).toBe(404);
  } finally {
    setPayloadObjectStoreForTests(testPayloadStore);
    clearRenderMediaIndexCache();
    if (prevQueue === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueue;
  }
});

test("R37 (F-007): direct audio signing enforces identical recipe sourceHash, audience, and thinking eligibility as proxy delivery", async () => {
  const prevQueue = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  clearRenderMediaIndexCache();
  const spyStore: PayloadObjectStore = {
    putIfAbsent: (key, bytes, contentType) => testPayloadStore.putIfAbsent(key, bytes, contentType),
    get: (key) => testPayloadStore.get(key),
    presignDownload: async (key, options) => ({
      url: `https://s3.audio-parity.invalid/${encodeURIComponent(key)}`,
      expiresInSeconds: options.expiresInSeconds ?? 900,
    }),
  };
  setPayloadObjectStoreForTests(spyStore);
  try {
    const preview = await previewAudioTrack(db, f.influence.id);
    const trackId = await queueAudioBackfill(db, f.influence.id, f.producer.userId, preview.previewHash, { isProducer: true });
    const mp3Bytes = await readFile(new URL("../../../web/public/visual/werewolf/opening-v1/door-effects.mp3", import.meta.url));
    await runAudioTrack(db, async () => ({ bytes: mp3Bytes, evidence: { fixture: true } }), undefined, trackId);

    const fullAudio = await readAudioPublication(db, f.influence.id, "public", true, true);
    const speechClip = fullAudio!.clips.find((c) => c.momentId === f.influence.speechId)!;
    const thoughtClip = fullAudio!.clips.find((c) => c.momentId === f.influence.thoughtId)!;
    expect(speechClip).toBeDefined();
    expect(thoughtClip).toBeDefined();

    // 1. Thinking clip exclusion parity: thinking=false rejects both proxy and direct eligibility!
    expect(await readPublishedAudioBytes(db, f.influence.id, thoughtClip.versionId, "public", false, true)).toBeNull();
    expect((await resolveEligiblePublishedAudioVersions(db, f.influence.id, [thoughtClip.versionId], "public", false, true)).size).toBe(0);
    // Audience mismatch parity: Influence clips are never eligible for "mystery" audience.
    expect(await readPublishedAudioBytes(db, f.influence.id, speechClip.versionId, "mystery", false, true)).toBeNull();
    expect((await resolveEligiblePublishedAudioVersions(db, f.influence.id, [speechClip.versionId], "mystery", false, true)).size).toBe(0);

    // 2. Historical recipe sourceHash mismatch parity between direct signing and proxy.
    const page = await (await request(`${root()}/source?audience=public&thinking=on&limit=256`)).json() as { snapshot: unknown };
    const descriptor = await freezeProductionSelection(db, f.influence.id, {
      snapshot: page.snapshot,
      audience: "public",
      thinking: true,
      selection: { mode: "ids", thinking: true, ids: [f.influence.speechId] },
      expectedMomentIds: [f.influence.speechId],
      settings,
      copy: {},
      recordings: [{
        momentId: speechClip.momentId,
        messageId: speechClip.momentId,
        speakerId: speechClip.speakerId,
        textHash: speechClip.textHash,
        sha256: speechClip.sha256,
        durationMs: speechClip.durationMs,
        versionId: speechClip.versionId,
      }],
    });
    const orderRes = await request(`${root()}/render-orders`, { descriptor, requestKey: "r37-audio-parity", files: [] });
    expect(orderRes.status).toBe(202);
    const job = (await orderRes.json()) as { id: string };
    const row = await renderJob(db, job.id);
    const index = (await resolveProductionRenderMediaIndex(row.input!))!;

    // While valid, direct signing returns a presigned URL.
    const beforeMutate = await presignProductionRenderMedia(db, index, [speechClip.url]);
    expect(beforeMutate[speechClip.url]?.url).toStartWith("https://s3.audio-parity.invalid/");

    // Corrupt clip sourceHash (simulating historical recipe drift): BOTH proxy and direct signing reject it!
    const [versionRow] = await db.select({ clipId: schema.gameAudioVersions.clipId }).from(schema.gameAudioVersions).where(eq(schema.gameAudioVersions.id, speechClip.versionId));
    await db.update(schema.gameAudioClips).set({ sourceHash: "stale-mismatch-hash" }).where(eq(schema.gameAudioClips.id, versionRow!.clipId));

    expect(await readPublishedAudioBytes(db, f.influence.id, speechClip.versionId, "public", true, true)).toBeNull();
    const afterMutate = await presignProductionRenderMedia(db, index, [speechClip.url]);
    expect(afterMutate[speechClip.url]).toBeUndefined();
  } finally {
    setPayloadObjectStoreForTests(testPayloadStore);
    clearRenderMediaIndexCache();
    if (prevQueue === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueue;
  }
});

test("R37 (F-008 & F-009): expired preparing leases cannot renew or finalize, live exhausted leases are not prematurely failed, and fresh unclaimed jobs are never swept stale", async () => {
  const prevQueue = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/r37-lease-test";
  setCloudJobTransportForTests({
    async send() {
      return { messageId: "msg-lease" };
    },
  });
  let putCount = 0;
  const spyStore: PayloadObjectStore = {
    putIfAbsent: async (key, bytes, contentType) => {
      putCount++;
      return testPayloadStore.putIfAbsent(key, bytes, contentType);
    },
    get: (key) => testPayloadStore.get(key),
  };
  setPayloadObjectStoreForTests(spyStore);
  try {
    const descriptor = await frozen();
    // 1. F-009: Fresh unclaimed preparing job (both ISO updatedAt and Postgres now()::text space-separated format)
    //    must NOT be treated as stale seconds after admission.
    const freshRes = await request(`${root()}/render-orders`, { descriptor, requestKey: "r37-fresh-unclaimed", files: [] });
    expect(freshRes.status).toBe(202);
    const freshJob = (await freshRes.json()) as { id: string };
    const freshRow = await renderJob(db, freshJob.id);
    expect(freshRow.updatedAt).toContain("T"); // Explicitly ISO-8601 on insert
    expect(await sweepStalePreparingRenderJobs(db, new Date(Date.now() + 2000))).toEqual({ requeued: [], failed: [] });

    // Even if a legacy/manual row used PostgreSQL's `now()::text` space separator, timestamptz cast prevents false stale detection!
    await db.update(schema.renderJobs).set({ updatedAt: sql`now()::text` }).where(eq(schema.renderJobs.id, freshJob.id));
    expect(await sweepStalePreparingRenderJobs(db, new Date(Date.now() + 2000))).toEqual({ requeued: [], failed: [] });

    // 2. F-008: Paused worker returning after its lease expires (before any sweep or second worker runs)
    //    cannot store row.input, cannot renew its lease, and cannot finalize the job.
    putCount = 0;
    const pausedOutcome = await prepareRenderOrderJob(db, freshJob.id, {
      leaseMs: 60,
      heartbeatIntervalMs: 5000,
      beforeStore: async () => {
        await new Promise((resolve) => setTimeout(resolve, 140));
      },
    });
    expect(pausedOutcome).toEqual({ outcome: "idle" });
    expect(putCount).toBe(0);
    const afterExpiredPause = await renderJob(db, freshJob.id);
    expect(afterExpiredPause.state).toBe("preparing");
    expect(afterExpiredPause.input).toBeNull();

    // 3. F-008: A live lease on attempt === MAX_RENDER_PREPARE_ATTEMPTS must NOT be failed by a concurrent caller
    //    while its lease has not expired.
    await db.update(schema.renderJobs).set({
      attempt: MAX_RENDER_PREPARE_ATTEMPTS,
      workerId: "prepare:still-alive",
      leaseHash: "live-lease-hash",
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    }).where(eq(schema.renderJobs.id, freshJob.id));
    expect(await prepareRenderOrderJob(db, freshJob.id)).toEqual({ outcome: "idle" });
    expect((await renderJob(db, freshJob.id)).state).toBe("preparing");

    // Once that final attempt lease actually expires, a caller atomically fails closed.
    await db.update(schema.renderJobs).set({
      leaseExpiresAt: new Date(Date.now() - 5_000).toISOString(),
    }).where(eq(schema.renderJobs.id, freshJob.id));
    expect(await prepareRenderOrderJob(db, freshJob.id)).toEqual({ outcome: "failed", failure: "prepare_attempts_exhausted" });
    expect((await renderJob(db, freshJob.id)).state).toBe("failed");
  } finally {
    setCloudJobTransportForTests(null);
    setPayloadObjectStoreForTests(testPayloadStore);
    if (prevQueue === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueue;
  }
});

test("R37 (F-010): large manifests keep /claim bounded and resolve presigned URLs via chunked POST /media-urls", async () => {
  const prevQueue = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  clearRenderMediaIndexCache();
  let presignCalls = 0;
  const spyStore: PayloadObjectStore = {
    putIfAbsent: (key, bytes, contentType) => testPayloadStore.putIfAbsent(key, bytes, contentType),
    get: (key) => testPayloadStore.get(key),
    presignDownload: async (key, options) => {
      presignCalls++;
      return {
        url: `https://s3.large-manifest.invalid/${encodeURIComponent(key)}`,
        expiresInSeconds: options.expiresInSeconds ?? 900,
      };
    },
  };
  setPayloadObjectStoreForTests(spyStore);
  try {
    const descriptor = await frozen([f.influence.roomSpeechId]);
    const orderRes = await request(`${root()}/render-orders`, { descriptor, requestKey: "r37-large-claim", files: [] });
    expect(orderRes.status).toBe(202);
    const job = (await orderRes.json()) as { id: string };
    const row = await renderJob(db, job.id);
    const input = await readJson(row.input!);
    if (!("preparation" in input)) throw new Error("Missing preparation");

    // Inject 225 synthetic authorized agent image assets (> CLAIM_INLINE_MEDIA_LIMIT = 64) into the cached media index
    // and insert matching agentContentAssets rows to verify bounded claim + chunked /media-urls continuation.
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
      "base64",
    );
    const syntheticPaths: string[] = [];
    const assetRows: Array<typeof schema.agentContentAssets.$inferInsert> = [];
    for (let i = 0; i < CLAIM_INLINE_MEDIA_LIMIT + 161; i++) {
      const ref = await storeImage(Buffer.concat([pngBytes, Buffer.from([i & 0xff, (i >> 8) & 0xff])]));
      assetRows.push({ hash: ref.sha256, bytes: ref, isPublic: false });
      syntheticPaths.push(`/api/agent-profiles/images/${ref.sha256}`);
    }
    await db.insert(schema.agentContentAssets).values(assetRows);

    const mediaIndex = (await resolveProductionRenderMediaIndex(row.input!, input))!;
    const mutableAllowed = mediaIndex.allowed as Set<string>;
    for (const path of syntheticPaths) mutableAllowed.add(path);

    const bearer = renderExecutionToken(row.id, row.executionId);
    presignCalls = 0;
    const claimRes = await request(
      `/api/internal/renders/${job.id}/claim`,
      { workerId: "large-manifest-worker", executionId: row.executionId, rendererDigest: row.rendererDigest },
      bearer,
    );
    expect(claimRes.status).toBe(200);
    const claimBody = (await claimRes.json()) as {
      mediaDownloads?: Record<string, { url?: string }>;
      mediaDownloadsTruncated?: boolean;
    };
    expect(claimBody.mediaDownloadsTruncated).toBe(true);
    expect(claimBody.mediaDownloads).toEqual({});
    expect(presignCalls).toBe(0); // /claim performed ZERO unbounded signing

    // Over-limit batch (> MAX_RENDER_MEDIA_PRESIGN_BATCH) is rejected 400.
    const tooMany = Array.from({ length: MAX_RENDER_MEDIA_PRESIGN_BATCH + 1 }, (_, i) => syntheticPaths[i % syntheticPaths.length]!);
    expect((await request(`/api/internal/renders/${job.id}/media-urls`, { paths: tooMany }, bearer)).status).toBe(400);

    // Bounded chunked resolution (200 + 25) succeeds and signs all 225 paths cleanly.
    const chunk1Res = await request(`/api/internal/renders/${job.id}/media-urls`, { paths: syntheticPaths.slice(0, 200) }, bearer);
    expect(chunk1Res.status).toBe(200);
    const chunk1 = (await chunk1Res.json()) as { downloads: Record<string, { url?: string }> };
    expect(Object.keys(chunk1.downloads)).toHaveLength(200);

    const chunk2Res = await request(`/api/internal/renders/${job.id}/media-urls`, { paths: syntheticPaths.slice(200) }, bearer);
    expect(chunk2Res.status).toBe(200);
    const chunk2 = (await chunk2Res.json()) as { downloads: Record<string, { url?: string }> };
    expect(Object.keys(chunk2.downloads)).toHaveLength(syntheticPaths.length - 200);
    expect(presignCalls).toBe(syntheticPaths.length);
  } finally {
    setPayloadObjectStoreForTests(testPayloadStore);
    clearRenderMediaIndexCache();
    if (prevQueue === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueue;
  }
});

test("R37 (F-006): media allowlist matches exact selected presentation framing across Influence actor-only thoughts, Safety Bounce lobby cuts, Werewolf nonplayable pass thoughts, ballot thoughts, and closing reprise", async () => {
  const hashOf = (ch: string) => ch.repeat(64);
  const img = (ch: string) => `/api/agent-profiles/images/${hashOf(ch)}`;
  const art = (gameId: string, id: string) => `/api/admin/production/games/${gameId}/visual/artifacts/${id}`;

  // 1. Build REAL Influence catalog via `assembleProductionCatalog(buildInfluenceProductionSources(...))`
  //    so `part` carries the exact `{ kind: "influence-presentation", presentation: { kind: ... } }` envelope.
  const infGameId = "00000000-0000-4000-8000-000000000101";
  const infBaseDescriptor = (momentIds: string[]): ProductionExportDescriptor => ({
    schema: "house.production-selection",
    version: 1,
    gameId: infGameId,
    gameKind: "influence",
    audience: "public",
    selection: { mode: "ids", thinking: true, ids: momentIds },
    sourceSnapshot: { gameId: infGameId, gameKind: "influence", audience: "public", thinking: true, sourceHash: `sha256:${"1".repeat(64)}` },
    momentIds,
    annotations: [],
    recordings: [],
    settings,
    copy: {},
    hash: `sha256:${"2".repeat(64)}`,
  });
  const infFrames: InfluenceProductionFrame[] = [
    {
      sequence: 5,
      timestamp: 5000,
      round: 1,
      phase: "LOBBY",
      players: [
        { id: "p1", name: "Aria", status: "alive" },
        { id: "p2", name: "Bram", status: "alive" },
        { id: "p3", name: "Cora", status: "alive" },
        { id: "p4", name: "Dax", status: "alive" },
      ],
    },
    {
      sequence: 11,
      timestamp: 11000,
      round: 1,
      phase: "FORMAT_RESOLVE",
      players: [
        { id: "p1", name: "Aria", status: "alive" },
        { id: "p2", name: "Bram", status: "alive" },
        { id: "p3", name: "Cora", status: "alive" },
        { id: "p4", name: "Dax", status: "alive" },
      ],
      viewerDecisionEvent: {
        sequence: 11,
        timestamp: 11000,
        round: 1,
        phase: "FORMAT_RESOLVE",
        type: "format.safety_bounce_pointer",
        payload: {
          formatId: "safety_bounce",
          actorId: "p1",
          targetId: "p2",
          classification: "vulnerable",
          pointerIndex: 1,
        },
      } as unknown as InfluenceProductionFrame["viewerDecisionEvent"],
    },
    {
      sequence: 12,
      timestamp: 12000,
      round: 1,
      phase: "FORMAT_RESOLVE",
      players: [
        { id: "p1", name: "Aria", status: "alive" },
        { id: "p2", name: "Bram", status: "alive" },
        { id: "p3", name: "Cora", status: "eliminated" },
        { id: "p4", name: "Dax", status: "alive" },
      ],
      viewerDecisionEvent: {
        sequence: 12,
        timestamp: 12000,
        round: 1,
        phase: "FORMAT_RESOLVE",
        type: "format.resolved",
        payload: {
          formatId: "safety_bounce",
          empoweredId: "p1",
          eliminatedId: "p3",
          resolutionKind: "clear",
          tiedPlayerIds: [],
          tiebreakerId: null,
          aggregate: { capability: "public_chain", starterId: "p1", safePlayerIds: ["p1", "p4"], vulnerablePlayerIds: ["p2", "p3"], pointers: [], finalBallotCounts: {} },
        },
      } as unknown as InfluenceProductionFrame["viewerDecisionEvent"],
    },
    {
      sequence: 13,
      timestamp: 13000,
      round: 1,
      phase: "FORMAT_RESOLVE",
      players: [
        { id: "p1", name: "Aria", status: "alive" },
        { id: "p2", name: "Bram", status: "alive" },
        { id: "p3", name: "Cora", status: "alive" },
        { id: "p4", name: "Dax", status: "alive" },
      ],
      viewerDecisionEvent: {
        sequence: 13,
        timestamp: 13000,
        round: 1,
        phase: "FORMAT_RESOLVE",
        type: "format.resolved",
        payload: {
          formatId: "safety_bounce",
          empoweredId: "p1",
          eliminatedId: "p3",
          resolutionKind: "clear",
          tiedPlayerIds: ["p2", "p3"],
          tiebreakerId: "p1",
          aggregate: { capability: "public_chain", starterId: "p1", safePlayerIds: ["p1", "p4"], vulnerablePlayerIds: ["p2", "p3"], pointers: [], finalBallotCounts: {} },
        },
      } as unknown as InfluenceProductionFrame["viewerDecisionEvent"],
    },
  ];
  const infMessages: InfluenceProductionTranscript[] = [
    { id: 101, timestamp: 2000, round: 1, phase: "INTRODUCTION", scope: "public", entrySequence: 2, firstDurableEventSequence: 5, speakerPlayerId: "p1", thinking: "My intro strategy" },
    { id: 102, timestamp: 6000, round: 1, phase: "LOBBY", scope: "public", entrySequence: 10, firstDurableEventSequence: 5, speakerPlayerId: "p2" },
    // Real games attach `safety_bounce_pointer` thinking via `decisionSpeech: { action: "bounce-pointer" }` so
    // `assembleProductionCatalog` emits the thinking moment immediately before the `safety_bounce_pointer` event.
    { id: 104, timestamp: 11000, round: 1, phase: "FORMAT_RESOLVE", scope: "public", entrySequence: 11, firstDurableEventSequence: 11, speakerPlayerId: "p1", decisionSpeech: { action: "bounce-pointer", actorId: "p1" }, thinking: "Pointing to Bram" },
    { id: 103, timestamp: 18000, round: 2, phase: "LOBBY", scope: "public", entrySequence: 20, firstDurableEventSequence: 18, speakerPlayerId: "p1" },
  ];
  const infThoughts: InfluenceProductionThought[] = [
    { eventSequence: 13, actorId: "p1", thinking: "Breaking tie between Bram and Cora", defaultThinking: true },
  ];
  const realInfCatalog = assembleProductionCatalog({
    gameId: infGameId,
    gameKind: "influence",
    audience: "public",
    sources: buildInfluenceProductionSources({
      gameId: infGameId,
      gameKernel: "format",
      transcripts: infMessages,
      frames: infFrames,
      thoughts: infThoughts,
    }),
  });
  const introThink = realInfCatalog.moments.find((m) => m.kind === "thinking" && m.source.kind === "influence-transcript" && m.source.transcriptId === "101")!;
  const pointerThink = realInfCatalog.moments.find((m) => m.kind === "thinking" && m.source.kind === "influence-event" && m.source.eventSequence === 11)!;
  const tiebreakThink = realInfCatalog.moments.find((m) => m.kind === "thinking" && m.source.kind === "influence-event" && m.source.eventSequence === 13)!;
  const sbAggMoment = realInfCatalog.moments.find((m) => m.source.kind === "influence-event" && m.source.eventSequence === 12 && m.part.kind === "influence-presentation" && m.part.presentation.kind === "format_aggregate")!;
  const sbTieChooserMoment = realInfCatalog.moments.find((m) => m.source.kind === "influence-event" && m.source.eventSequence === 13 && m.part.kind === "influence-presentation" && m.part.presentation.kind === "format_tiebreak")!;
  // Synthetic fall-through tiebreak carrying the exact real engine `influence-presentation` shape.
  const sbTieFallthroughMoment = {
    ...sbTieChooserMoment,
    id: `${sbTieChooserMoment.id}:fallthrough`,
    source: { kind: "influence-event", eventSequence: 12 },
  };
  expect(introThink).toBeDefined();
  expect(pointerThink).toBeDefined();
  expect(tiebreakThink).toBeDefined();
  expect(sbAggMoment).toBeDefined();
  expect(sbTieChooserMoment).toBeDefined();

  const infSource = {
    game: {
      id: infGameId,
      slug: "f006-inf",
      gameKernel: "format",
      players: [
        { id: "p1", name: "Aria", avatarUrl: img("1") },
        { id: "p2", name: "Bram", avatarUrl: img("2") },
        { id: "p3", name: "Cora", avatarUrl: img("3") },
        { id: "p4", name: "Dax", avatarUrl: img("4") },
      ],
    },
    visual: {
      portraits: { p1: img("a"), p2: img("b"), p3: img("c"), p4: img("7") },
      fullBodies: { p1: img("d"), p2: img("e"), p3: img("f"), p4: img("8") },
      bindings: { "10": "scene-r1-lobby", "20": "scene-r2-lobby" },
      scenes: [
        { id: "scene-r1-lobby", roomId: "lobby", afterDialogueSequence: 1, version: 1, participantIds: ["p1", "p2", "p3", "p4"], imageUrl: art(infGameId, "r1-lobby") },
        { id: "scene-r2-lobby", roomId: "lobby", afterDialogueSequence: 15, version: 1, participantIds: ["p1", "p2", "p4"], imageUrl: art(infGameId, "r2-lobby") },
      ],
    },
    frames: infFrames,
    messages: infMessages.map((m) => ({ ...m, text: "Line" })),
    catalog: {
      ...realInfCatalog,
      moments: [...realInfCatalog.moments, sbTieFallthroughMoment],
    },
  };

  // (1a) Actor-only portrait thought: includes ONLY p1 art; excludes p2/p3/p4 art and all lobby scenes!
  const actorOnlyAllowed = allowedProductionRenderMediaPaths(infBaseDescriptor([introThink.id]), infSource, null);
  expect(actorOnlyAllowed.has(img("1"))).toBe(true);
  expect(actorOnlyAllowed.has(img("a"))).toBe(true);
  expect(actorOnlyAllowed.has(img("d"))).toBe(true);
  expect(actorOnlyAllowed.has(img("2"))).toBe(false);
  expect(actorOnlyAllowed.has(img("b"))).toBe(false);
  expect(actorOnlyAllowed.has(img("e"))).toBe(false);
  expect(actorOnlyAllowed.has(img("4"))).toBe(false);
  expect(actorOnlyAllowed.has(art(infGameId, "r1-lobby"))).toBe(false);
  expect(actorOnlyAllowed.has(art(infGameId, "r2-lobby"))).toBe(false);

  // (1b) Isolated `safety_bounce_pointer` thought (framed by real engine `influence-presentation` part)
  //      MUST include the full chain roster (`p1..p4` portraits + fullBodies)!
  const pointerThinkAllowed = allowedProductionRenderMediaPaths(infBaseDescriptor([pointerThink.id]), infSource, null);
  expect(pointerThinkAllowed.has(img("a"))).toBe(true);
  expect(pointerThinkAllowed.has(img("b"))).toBe(true);
  expect(pointerThinkAllowed.has(img("c"))).toBe(true);
  expect(pointerThinkAllowed.has(img("7"))).toBe(true);
  expect(pointerThinkAllowed.has(img("8"))).toBe(true);

  // (1c) Isolated `format_tiebreak` (`nominee-selection`) thought MUST include chooser p1 (with fullBody)
  //      and tied nominees p2/p3 portraits, while EXCLUDING untied player p4 and nominees' fullBodies!
  const tiebreakThinkAllowed = allowedProductionRenderMediaPaths(infBaseDescriptor([tiebreakThink.id]), infSource, null);
  expect(tiebreakThinkAllowed.has(img("a"))).toBe(true); // chooser p1 portrait
  expect(tiebreakThinkAllowed.has(img("d"))).toBe(true); // chooser p1 fullBody
  expect(tiebreakThinkAllowed.has(img("b"))).toBe(true); // nominee p2 portrait
  expect(tiebreakThinkAllowed.has(img("c"))).toBe(true); // nominee p3 portrait
  expect(tiebreakThinkAllowed.has(img("e"))).toBe(false); // nominee p2 fullBody excluded
  expect(tiebreakThinkAllowed.has(img("7"))).toBe(false); // untied p4 portrait excluded
  expect(tiebreakThinkAllowed.has(img("8"))).toBe(false); // untied p4 fullBody excluded

  // (1d) Isolated Safety Bounce `format_aggregate` cut (real engine catalog part!) MUST include round 1 lobby scene!
  const sbAggAllowed = allowedProductionRenderMediaPaths(infBaseDescriptor([sbAggMoment.id]), infSource, null);
  expect(sbAggAllowed.has(art(infGameId, "r1-lobby"))).toBe(true);
  expect(sbAggAllowed.has(art(infGameId, "r2-lobby"))).toBe(false);

  // (1e) Isolated Safety Bounce fall-through `format_tiebreak` includes round 1 lobby scene,
  //      whereas chooser `format_tiebreak` renders `nominee-selection` and excludes the lobby scene.
  const sbTieFallthrough = allowedProductionRenderMediaPaths(infBaseDescriptor([sbTieFallthroughMoment.id]), infSource, null);
  expect(sbTieFallthrough.has(art(infGameId, "r1-lobby"))).toBe(true);
  const sbTieChooser = allowedProductionRenderMediaPaths(infBaseDescriptor([sbTieChooserMoment.id]), infSource, null);
  expect(sbTieChooser.has(art(infGameId, "r1-lobby"))).toBe(false);

  // 2. Werewolf isolated cuts:
  //    (a) legacyPassThought at a nonplayable cursor resolves to nearest playable cursor and includes its scene media,
  //    (b) ballot thought excludes ballot cursor's village scene media and unrelated players,
  //    (c) pack thought (no scene) includes ONLY live werewolves (not villagers),
  //    (d) final retrospective (closing reprise) excludes an earlier `result` cursor's mediaKey!
  const wwGameId = "00000000-0000-4000-8000-000000000202";
  const wwDescriptor = (momentIds: string[]): ProductionExportDescriptor => ({
    schema: "house.production-selection",
    version: 1,
    gameId: wwGameId,
    gameKind: "werewolf",
    audience: "omniscient",
    selection: { mode: "ids", thinking: true, ids: momentIds },
    sourceSnapshot: { gameId: wwGameId, gameKind: "werewolf", audience: "omniscient", thinking: true, sourceHash: `sha256:${"3".repeat(64)}` },
    momentIds,
    annotations: [],
    recordings: [],
    settings,
    copy: {},
    hash: `sha256:${"4".repeat(64)}`,
  });
  const wwPlayers = [
    { id: "w1", name: "Wolf One", alive: true, role: "werewolf", avatarUrl: img("1"), fullBodyReferenceUrl: img("4") },
    { id: "w2", name: "Wolf Two", alive: true, role: "werewolf", avatarUrl: img("2"), fullBodyReferenceUrl: img("5") },
    { id: "v1", name: "Villager", alive: true, role: "villager", avatarUrl: img("3"), fullBodyReferenceUrl: img("6") },
  ];
  const wwSource = {
    window: {
      gameId: wwGameId,
      slug: "f006-ww",
      audience: "omniscient",
      players: wwPlayers,
      media: {
        "scene-playable-disc": { id: "scene-playable-disc", imageUrl: art(wwGameId, "playable-disc") },
        "scene-ballot-village": { id: "scene-ballot-village", imageUrl: art(wwGameId, "ballot-village") },
        "scene-earlier-result": { id: "scene-earlier-result", imageUrl: art(wwGameId, "earlier-result") },
        "scene-final-retro": { id: "scene-final-retro", imageUrl: art(wwGameId, "final-retro") },
      },
      moments: [
        // Cursor 10: NONPLAYABLE silent pass entry (legacyPassThoughts target!)
        { cursor: 10, entry: { kind: "conversation", day: 1, actorId: "v1", text: null, unavailable: false }, snapshot: { players: wwPlayers } },
        // Cursor 11: Nearest PLAYABLE cursor after cursor 10 (has required visual scene!)
        { cursor: 11, mediaKey: "scene-playable-disc", entry: { kind: "conversation", day: 1, actorId: "w1", text: "Let's talk", unavailable: false }, snapshot: { players: wwPlayers } },
        // Cursor 12: Pack speech with NO visual scene -> portrait room with live werewolves only!
        { cursor: 12, entry: { kind: "proposal", day: 1, beat: 1, actorId: "w1", targetId: "v1", text: "Target v1", unavailable: false }, snapshot: { players: wwPlayers } },
        // Cursor 13: Ballot cursor with a village mediaKey -> ballot thought MUST drop scene!
        { cursor: 13, mediaKey: "scene-ballot-village", entry: { kind: "ballot", day: 1, actorId: "v1", targetId: "w1", text: "Voting w1", unavailable: false }, snapshot: { players: wwPlayers } },
        // Cursor 14: Earlier result cursor with its own mediaKey (MUST NOT leak into final retrospective!)
        { cursor: 14, mediaKey: "scene-earlier-result", entry: { kind: "result", day: 1, outcome: { faction: "werewolf", winnerIds: ["w1", "w2"] } }, snapshot: { players: wwPlayers } },
        // Cursor 15: Final retrospective speech (triggers closing reprise by cloning cursor 15, NOT cursor 14!)
        { cursor: 15, mediaKey: "scene-final-retro", entry: { kind: "speech", day: 1, purpose: "retrospective", actorId: "w1", text: "We won!" }, snapshot: { players: wwPlayers } },
      ],
    },
    provenance: [
      { eventSequence: 100, cursor: 10 },
      { eventSequence: 101, cursor: 11 },
      { eventSequence: 102, cursor: 12 },
      { eventSequence: 103, cursor: 13 },
      { eventSequence: 104, cursor: 14 },
      { eventSequence: 105, cursor: 15 },
    ],
    thoughts: [
      { eventSequence: 100, cursor: 10, actorId: "v1", thinking: "Passing silently" },
      { eventSequence: 102, cursor: 12, actorId: "w1", thinking: "Pack plan" },
      { eventSequence: 103, cursor: 13, actorId: "v1", thinking: "Voting carefully" },
    ],
    catalog: {
      moments: [
        { id: "ww-pass-thought", kind: "thinking", actorId: "v1", source: { kind: "werewolf-action", eventSequence: 100 } },
        { id: "ww-pack-thought", kind: "thinking", actorId: "w1", source: { kind: "werewolf-action", eventSequence: 102 } },
        { id: "ww-ballot-thought", kind: "thinking", actorId: "v1", source: { kind: "werewolf-action", eventSequence: 103 } },
        { id: "ww-final-retro", kind: "speech", purpose: "retrospective", actorId: "w1", source: { kind: "werewolf-event", eventSequence: 105 } },
      ],
    },
  };

  // (a) Historical legacyPassThought on nonplayable cursor 10 resolves to playable cursor 11's scene!
  const wwPassAllowed = allowedProductionRenderMediaPaths(wwDescriptor(["ww-pass-thought"]), wwSource, null);
  expect(wwPassAllowed.has(img("3"))).toBe(true); // actor v1 avatar
  expect(wwPassAllowed.has(img("6"))).toBe(true); // actor v1 fullBody
  expect(wwPassAllowed.has(art(wwGameId, "playable-disc"))).toBe(true); // cursor 11's required scene!
  expect(wwPassAllowed.has(img("1"))).toBe(false); // unrelated w1 excluded when scene is present
  expect(wwPassAllowed.has(art(wwGameId, "ballot-village"))).toBe(false);

  // (b) Ballot thought excludes ballot cursor's scene media and unrelated players!
  const wwBallotAllowed = allowedProductionRenderMediaPaths(wwDescriptor(["ww-ballot-thought"]), wwSource, null);
  expect(wwBallotAllowed.has(img("3"))).toBe(true);
  expect(wwBallotAllowed.has(img("6"))).toBe(true);
  expect(wwBallotAllowed.has(art(wwGameId, "ballot-village"))).toBe(false);
  expect(wwBallotAllowed.has(img("1"))).toBe(false);
  expect(wwBallotAllowed.has(img("2"))).toBe(false);

  // (c) Pack thought without visual scene includes ONLY live werewolves (w1 + w2), excluding villager v1!
  const wwPackAllowed = allowedProductionRenderMediaPaths(wwDescriptor(["ww-pack-thought"]), wwSource, null);
  expect(wwPackAllowed.has(img("1"))).toBe(true);
  expect(wwPackAllowed.has(img("2"))).toBe(true);
  expect(wwPackAllowed.has(img("3"))).toBe(false); // villager excluded from pack portrait room!

  // (d) Final retrospective (closing reprise) includes final retro scene and EXCLUDES earlier result scene!
  const wwRetroAllowed = allowedProductionRenderMediaPaths(wwDescriptor(["ww-final-retro"]), wwSource, null);
  expect(wwRetroAllowed.has(art(wwGameId, "final-retro"))).toBe(true);
  expect(wwRetroAllowed.has(art(wwGameId, "earlier-result"))).toBe(false);
});

test("R37 (F-008): lock-first clock_timestamp() prevents finalization when a row lock holds a pre-expiry transaction past lease expiry", async () => {
  const prevQueue = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/r37-lock-contention";
  setCloudJobTransportForTests({
    async send() {
      return { messageId: "msg-lock-test" };
    },
  });
  let putCount = 0;
  const spyStore: PayloadObjectStore = {
    putIfAbsent: async (key, bytes, contentType) => {
      putCount++;
      return testPayloadStore.putIfAbsent(key, bytes, contentType);
    },
    get: (key) => testPayloadStore.get(key),
  };
  setPayloadObjectStoreForTests(spyStore);
  try {
    const descriptor = await frozen();
    const orderRes = await request(`${root()}/render-orders`, { descriptor, requestKey: "r37-lock-clock-timestamp", files: [] });
    expect(orderRes.status).toBe(202);
    const job = (await orderRes.json()) as { id: string };

    let releaseHolder!: () => void;
    const holderDone = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let holderAcquired!: () => void;
    const holderReady = new Promise<void>((resolve) => {
      holderAcquired = resolve;
    });
    let lockTxPromise: Promise<void> | null = null;

    putCount = 0;
    const outcome = await prepareRenderOrderJob(db, job.id, {
      leaseMs: 300,
      heartbeatIntervalMs: 10_000,
      beforeStore: async () => {
        // Acquire a row lock on a concurrent DB connection BEFORE lease expiry, then let prepareRenderOrderJob
        // store input and enter its finalization transaction (which blocks on FOR UPDATE) and hold the lock PAST expiry!
        lockTxPromise = db.transaction(async (tx) => {
          await tx.execute(sql`SELECT id FROM render_jobs WHERE id = ${job.id} FOR UPDATE`);
          holderAcquired();
          await holderDone;
        });
        await holderReady;
        setTimeout(() => releaseHolder(), 420);
      },
    });
    if (lockTxPromise) await lockTxPromise;

    // Pre-store check and storeJson ran BEFORE expiry (`putCount === 1`), so the finalization transaction
    // opened BEFORE expiry and waited behind the FOR UPDATE lock past expiry; `clock_timestamp()` rejects
    // finalization after lock acquisition -> returns idle without committing `row.input` or queuing!
    expect(putCount).toBe(1);
    expect(outcome).toEqual({ outcome: "idle" });
    const afterRow = await renderJob(db, job.id);
    expect(afterRow.state).toBe("preparing");
    expect(afterRow.input).toBeNull();
  } finally {
    setCloudJobTransportForTests(null);
    setPayloadObjectStoreForTests(testPayloadStore);
    if (prevQueue === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueue;
  }
});

test("R37 (F-022): production stale-lease sweep uses PostgreSQL clock_timestamp() for both active-lease preservation and expiry recovery", async () => {
  const prevQueue = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/r37-sweep-clock";
  setCloudJobTransportForTests({
    async send() {
      return { messageId: "msg-sweep-clock" };
    },
  });
  try {
    await ensureCreditAccount(db, f.producer.userId, { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", grantMillicredits: 200_000, purchasedMillicredits: 0, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, f.producer.userId));
    const descriptor = await frozen();
    const orderRes = await request(`${root()}/render-orders`, { descriptor, requestKey: "r37-sweep-db-clock", files: [] });
    expect(orderRes.status).toBe(202);
    const job = (await orderRes.json()) as { id: string; executionId: string };

    // Simulate a live worker lease expiring 60s in the future according to PostgreSQL `clock_timestamp()`.
    await db
      .update(schema.renderJobs)
      .set({
        workerId: "live-worker",
        leaseHash: "live-lease-hash",
        attempt: 1,
        leaseExpiresAt: sql`to_char((clock_timestamp() + interval '60 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      })
      .where(eq(schema.renderJobs.id, job.id));

    // Omitting `now` (production path used by dispatchRenderJobs) compares against DB clock_timestamp()
    // and MUST NOT revoke the live lease.
    const liveSweep = await sweepStalePreparingRenderJobs(db);
    expect(liveSweep.requeued).not.toContain(job.id);
    expect(liveSweep.failed).not.toContain(job.id);
    const stillLeased = await renderJob(db, job.id);
    expect(stillLeased.state).toBe("preparing");
    expect(stillLeased.workerId).toBe("live-worker");

    // Once DB `clock_timestamp()` passes `leaseExpiresAt`, omitting `now` requeues cleanly.
    await db
      .update(schema.renderJobs)
      .set({
        leaseExpiresAt: sql`to_char((clock_timestamp() - interval '5 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      })
      .where(eq(schema.renderJobs.id, job.id));

    const expiredSweep = await sweepStalePreparingRenderJobs(db);
    expect(expiredSweep.requeued).toContain(job.id);
    expect(expiredSweep.failed).not.toContain(job.id);
    const afterRequeue = await renderJob(db, job.id);
    expect(afterRequeue.state).toBe("preparing");
    expect(afterRequeue.workerId).toBeNull();
    expect(afterRequeue.leaseExpiresAt).toBeNull();

    // At final attempt (`attempt === MAX_RENDER_PREPARE_ATTEMPTS`) with expired DB lease,
    // omitting `now` fails the job with DB `clock_timestamp()` finishedAt and releases its credit hold.
    await db
      .update(schema.renderJobs)
      .set({
        workerId: "final-worker",
        leaseHash: "final-lease-hash",
        attempt: MAX_RENDER_PREPARE_ATTEMPTS,
        leaseExpiresAt: sql`to_char((clock_timestamp() - interval '5 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      })
      .where(eq(schema.renderJobs.id, job.id));

    const terminalSweep = await sweepStalePreparingRenderJobs(db);
    expect(terminalSweep.failed).toContain(job.id);
    const afterFail = await renderJob(db, job.id);
    expect(afterFail.state).toBe("failed");
    expect(afterFail.finishedAt).toBeInstanceOf(Date);
    const [hold] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.idempotencyKey, renderJobHoldKey(job.id, job.executionId)));
    expect(hold?.state).toBe("released");
  } finally {
    setCloudJobTransportForTests(null);
    if (prevQueue === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueue;
  }
});
