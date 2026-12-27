import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { schema } from "../db";
import type { GameMcpAuthContext } from "../game-mcp/auth";
import type { PuzzlerToolName } from "../game-mcp/puzzler-contracts";
import type { editorLibrary, editorRecordings } from "../game-mcp/puzzler-editor";
import type { McpOAuthScope } from "../services/mcp-scope-policy";
import { counterDraft } from "../competition-authoring/workbench/test-counter";
import { executeAsyncJob } from "../services/async-job-runner";
import { flushPendingCloudDispatches, setCloudJobTransportForTests } from "../services/cloud-job-dispatcher";
import { fixtureDesign, fixtureAudit } from "../services/competitions/authoring/test-fixtures";
import { builds, checkpointBuild, lease, loadBuild } from "../services/competitions/authoring/build-store";
import { packAuthorDraft } from "../services/competitions/authoring/author-contract";
import { parsePortablePackage } from "../services/competitions/portable-package";
import { competitionRepositoryRoot, compileAndInstall } from "../services/competitions/portable-jobs";
import { storeJson, storePayload } from "../services/payload-storage";
import { loadPackageAdmission } from "../services/puzzler/package-runtime";
import { claimPuzzler } from "../services/puzzler/journal";
import { interruptPuzzlerMatch } from "../services/puzzler/failure";
import { createRecordedGame } from "./puzzler-presenter-fixture";
import { grantTestAuthority } from "./rbac-fixtures";
import { setupTestDB } from "./test-utils";

const env = {
  OPENAI_API_KEY: "fixture", WEB_BASE_URL: "http://localhost:3001",
  OPENAI_PUZZLER_API_KEY: "puzzler-codex-fixture",
  HOUSE_GAME_LAUNCH_QUEUE_URL: "https://sqs.example.test/game-launch",
};
const prior = Object.fromEntries(Object.keys(env).map(key => [key,process.env[key]]));
const originalFetch = globalThis.fetch;
afterEach(async () => {
  await flushPendingCloudDispatches();
  setCloudJobTransportForTests(null);
  globalThis.fetch = originalFetch;
  for (const [key,value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const brief = { brief: "Collect tokens.", seatCount: 4, backgroundId: defaultCompetitionBackgroundId, outcome: { kind: "ranking" } } as const;
const idea = { ...brief, requestId: "idea", maxBuildAttempts: 2 };
type Version = Awaited<ReturnType<typeof editorLibrary>>["versions"][number];
type Build = { buildRef:string; stage:string; brief:string; versionRef:string|null };
type Cast = { agents:{profileRef:string;name:string}[];models:string[] };

async function setup() {
  const db = await setupTestDB();
  Object.assign(process.env, env);
  const sent: object[] = [];
  setCloudJobTransportForTests({ async send({ body }) {
    sent.push(JSON.parse(body));
    return { messageId: String(sent.length) };
  }});
  const attempted: string[] = [];
  globalThis.fetch = Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
    const req = url instanceof Request ? url : new Request(String(url), init);
    if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) {
      return Response.json({object:"list", data:[{id:"gpt-6-luna", object:"model"}]});
    }
    attempted.push(req.method);
    throw new Error("No unplanned outbound requests in MCP tests");
  }, { preconnect: originalFetch.preconnect });
  const owner = crypto.randomUUID(), other = crypto.randomUUID(), guest = crypto.randomUUID();
  await db.insert(schema.users).values([{id:owner}, {id:other}, {id:guest}]);
  await grantTestAuthority(db,owner,["manage_competitions"]);
  await grantTestAuthority(db,other,["manage_competitions"]);
  const { executePuzzlerTool } = await import("../game-mcp/puzzler-actions");
  const invoke = (name:PuzzlerToolName,args:object = {},user=owner) => executePuzzlerTool(db,user,name,args);
  async function call<T extends object = object>(name:PuzzlerToolName,args:object = {},user=owner): Promise<T> {
    const reply = await invoke(name,args,user);
    if (reply.isError) throw new Error(name + " failed. " + reply.content[0]?.text);
    expect(reply.structuredContent).toBeDefined();
    const text = JSON.parse(reply.content[0]!.text);
    expect(text).toEqual(reply.structuredContent);
    return text;
  }
  const denied = async (name:PuzzlerToolName,args:object = {},user=owner) => {
    const reply = await invoke(name,args,user);
    expect(reply.isError).toBe(true);
    expect(reply).not.toHaveProperty("structuredContent");
  };
  const version = async () => (await call<{versions:Version[]}>("list_competition_library")).versions[0]!;
  return {db,owner,other,guest,call,denied,sent,attempted,version};
}

test("Puzzler MCP requires each capability in the token and current client envelope plus House competition access", async () => {
  const { resolveGameMcpToolInvocation } = await import("../game-mcp/tool-authorization");
  const { puzzlerToolNames } = await import("../game-mcp/puzzler-contracts");
  const all: McpOAuthScope[] = ["competitions:read","competitions:edit","competitions:run"];
  const auth = (scopes:McpOAuthScope[]): GameMcpAuthContext => ({
    clientId:"client",userId:"operator",resource:"https://example.com/mcp",authProfile:"subject",
    scope:scopes.join(" "),scopes,expiresAt:Date.now()+60_000,
  });
  const allowed = {hasCompetitionAccess:true,hasProducerRole:false,clientScopes:all};
  for (const name of puzzlerToolNames) {
    expect(resolveGameMcpToolInvocation(name,auth(all),allowed)).toEqual({outcome:"allowed"});
    expect(resolveGameMcpToolInvocation(name,auth(all),{...allowed,hasProducerRole:true,hasCompetitionAccess:false})).toEqual({outcome:"unavailable"});
    expect(resolveGameMcpToolInvocation(name,auth(all),{...allowed,clientScopes:[]})).toEqual({outcome:"unavailable"});
  }
  const read = auth(["competitions:read"]);
  const edit = auth(["competitions:read","competitions:edit"]);
  const run = auth(["competitions:read","competitions:run"]);
  expect(resolveGameMcpToolInvocation("read_competition_rules",read,allowed)).toEqual({outcome:"allowed"});
  expect(resolveGameMcpToolInvocation("qualify_competition_version",edit,allowed)).toEqual({outcome:"allowed"});
  for (const name of ["create_puzzler_match","run_puzzler_match","list_puzzler_cast"]) {
    expect(resolveGameMcpToolInvocation(name,run,allowed)).toEqual({outcome:"allowed"});
    expect(resolveGameMcpToolInvocation(name,edit,allowed)).toEqual({outcome:"unavailable"});
  }
  for (const token of [read,edit,run]) {
    expect(resolveGameMcpToolInvocation("create_competition_build",token,allowed)).toEqual({outcome:"unavailable"});
    expect(resolveGameMcpToolInvocation("resume_competition_build",token,allowed)).toEqual({outcome:"unavailable"});
  }
});

test("MCP build requests are strict, idempotent, owner-scoped and cancellable before spending", async () => {
  const {db,call,denied,owner,other,guest,attempted,sent} = await setup();
  await denied("create_competition_build",idea,guest);
  await denied("create_competition_build",{...idea,ownerId:owner});
  await denied("create_competition_build",{...idea,seatCount:13});
  await denied("create_competition_build",{...idea,maxBuildCostUsd:0});
  expect(sent).toHaveLength(0);
  const result = await call<Build>("create_competition_build",idea);
  expect(result).toMatchObject({stage:"designing",brief:idea.brief,attempt:0,versionRef:null,diagnostic:null,estimatedCostUsd:0,unpricedAttempts:0});
  expect(result.buildRef).toMatch(/^b[0-9a-f]{10}$/);
  expect(await call("create_competition_build",idea)).toEqual(result);
  expect(await call("list_competition_builds")).toEqual({builds:[result],available:true});
  expect(await call("list_competition_builds",{},other)).toEqual({builds:[],available:true});
  await denied("cancel_competition_build",{buildRef:result.buildRef},other);
  await denied("create_competition_build",{...idea,brief:"Changed"});
  expect(await call("cancel_competition_build",{buildRef:result.buildRef})).toMatchObject({stage:"cancelled"});
  await db.delete(schema.userRoles).where(eq(schema.userRoles.userId,owner));
  await denied("list_competition_builds");
  await flushPendingCloudDispatches();
  expect(sent).toHaveLength(1);
  expect(attempted).toHaveLength(0);
  expect(await db.select().from(schema.games)).toHaveLength(0);
});

test("MCP inspects only the owner's saved source and resumes a failed submission under a new paid job", async () => {
  const { db, owner, other, call, denied, attempted, sent } = await setup();
  const { buildRef } = await call<Build>("create_competition_build",idea);
  const [row] = await db.update(builds).set({ ownerEpoch:crypto.randomUUID(),leaseExpiresAt:lease })
    .where(eq(builds.ownerId,owner)).returning();
  const { progress } = await loadBuild(row!);
  const draft = counterDraft("export const broken = ;");
  progress.design = await storeJson(fixtureDesign);
  progress.audit = await storeJson(fixtureAudit);
  progress.draft = await storeJson(draft);
  progress.calls.implement = 1;
  const submitted = await db.transaction(tx => checkpointBuild(tx,row!,"compiling",progress));
  const target = {buildRef,attempt:1};
  const resume = {...target,requestId:"repair",maxBuildAttempts:2,feedback:"Repair the counter.",maxBuildCostUsd:1};
  await denied("resume_competition_build",resume);
  await db.transaction(tx => checkpointBuild(tx,submitted,"needs_revision",progress));
  await denied("list_competition_submissions",{buildRef},other);
  await denied("read_competition_submission",target,other);
  await denied("read_competition_submission",{...target,attempt:2});
  await denied("resume_competition_build",resume,other);
  await denied("resume_competition_build",{...resume,brief:"Inject another idea"});
  const files = ["package.json", ...draft.sourceFiles.map(file=>"source/"+file.path)];
  expect(await call("list_competition_submissions",{buildRef})).toMatchObject({
    checkpoints:[{attempt:1,createdAt:expect.any(String),files,changes:{added:files,changed:[],removed:[]}}],
  });
  const saved = await call<{files:{path:string;content:string}[]}>("read_competition_submission",target);
  expect(saved.files.map(file=>file.path)).toEqual(files);
  expect(saved.files.find(file=>file.path==="source/counter.ts")?.content).toBe("export const broken = ;");
  const next = await call<Build>("resume_competition_build",resume);
  expect(next).toMatchObject({attempt:0,stage:"authoring",brief:idea.brief});
  expect(next.buildRef).not.toBe(buildRef);
  expect(await call("resume_competition_build",resume)).toEqual(next);
  await flushPendingCloudDispatches();
  expect(sent).toHaveLength(2);
  expect(attempted).toHaveLength(0);
});

test("MCP qualification creates no games, then freezes the operator's cast and ordered p1 seats before a separate launch", async () => {
  const { db, owner, other, guest, call, denied, version, attempted } = await setup();
  const bytes = await packAuthorDraft(competitionRepositoryRoot,"test-counter",brief,fixtureDesign,fixtureAudit,counterDraft());
  const digest = await compileAndInstall(db,owner,parsePortablePackage(bytes),await storePayload<Buffer>(bytes,"binary"));
  const item = await version();
  expect(item).toMatchObject({title:fixtureDesign.title,version:1,playerCount:4,status:"candidate",checked:false});
  expect(item.versionRef).toMatch(/^v[0-9a-f]{10}$/);
  const ref = {versionRef:item.versionRef};
  await denied("read_competition_rules",{versionRef:digest});
  expect(await call("read_competition_rules",ref)).toEqual({...brief,rules:fixtureDesign.rules.map(r=>r.text)});
  await denied("qualify_competition_version",ref,guest);
  const check = await call<{jobId:string}>("qualify_competition_version",ref);
  expect(check).toMatchObject({stage:"queued",error:null});
  expect(await call("read_competition_package_job",{jobId:check.jobId})).toEqual(check);
  expect((await executeAsyncJob(db,{schema:"house.async-job.v1",kind:"puzzler_portable_package",targetId:check.jobId},
    {runtime:"fargate"})).status).toBe("ready");
  expect(await call("read_competition_package_job",{jobId:check.jobId})).toEqual({...check,stage:"ready"});
  expect(await version()).toMatchObject({...item,checked:true});
  expect(await db.select().from(schema.games)).toHaveLength(0);
  const profiles = ["Aster","Briar","Cinder","Dara"].map(name=>({id:crypto.randomUUID(),userId:owner,name,personality:"Thoughtful"}));
  await db.insert(schema.agentProfiles).values([...profiles,
    {...profiles[0]!,name:"Archived",id:crypto.randomUUID(),archivedAt:new Date().toISOString()},
    {...profiles[0]!,name:"Other",id:crypto.randomUUID(),userId:other},
  ]);
  const {agents,models} = await call<Cast>("list_puzzler_cast");
  expect(agents.map(a=>a.name).sort()).toEqual(profiles.map(p=>p.name));
  expect(models).toContain("openai:gpt-6-luna");
  const seats = profiles.map(profile=>({profileRef:agents.find(a=>a.name===profile.name)!.profileRef,model:"openai:gpt-6-luna"}));
  for (const seat of seats) expect(seat.profileRef).toMatch(/^a[0-9a-f]{10}$/);
  const input = {...ref,requestId:"first",seed:"sample",outcome:brief.outcome,seats};
  await denied("create_puzzler_match",input,other);
  await denied("create_puzzler_match",{...input,seats:seats.map(()=>seats[0])});
  await denied("create_puzzler_match",{...input,outcome:{kind:"selection",direction:"top",count:1}});
  const match = await call<{recordingRef:string}>("create_puzzler_match",input);
  expect(match.recordingRef).toMatch(/^g[0-9a-f]{10}$/);
  expect(await call("create_puzzler_match",input)).toEqual(match);
  const [record] = await db.select().from(schema.puzzlerMatches);
  const {row,input:frozen} = await loadPackageAdmission(db,record!.gameId);
  expect(row).toMatchObject({head:0,status:"ready"});
  expect(frozen.seats.map(s=>s.id)).toEqual(["p1","p2","p3","p4"]);
  expect(frozen.seats.map(s=>s.agentProfileId)).toEqual(profiles.map(p=>p.id));
  const recording = {...ref,...match};
  await denied("run_puzzler_match",recording,guest);
  await denied("read_puzzler_results",recording);
  await denied("release_competition_version",recording);
  expect(await call("run_puzzler_match",recording)).toEqual({status:"running"});
  expect(await call("list_puzzler_recordings",ref)).toMatchObject({matches:[{...match,status:"running",head:0,failure:null,failureCount:0,canRelease:false,resultsUrl:null}]});
  const epoch = await claimPuzzler(db, record!.gameId, { processId: "mcp-diag-worker" });
  await interruptPuzzlerMatch(db, record!.gameId, epoch, new Error("Initialize exploded"), "failure", { stage: "initialize" });
  await denied("read_puzzler_diagnostics", recording, guest);
  expect(await call("list_puzzler_recordings", ref)).toMatchObject({
    matches: [{ ...match, status: "interrupted", head: 0, failureCount: 1, failure: expect.stringContaining("Execution interrupted") }],
  });
  expect(await call("read_puzzler_diagnostics", recording)).toMatchObject({
    status: "interrupted",
    gameStatus: "suspended",
    head: 0,
    failures: [{ sourceHead: 0, reason: "failure", stage: "initialize", errorName: "Error", errorMessage: "Initialize exploded", evidenceUnavailable: false }],
    runOwners: [{ status: "closed", processId: "mcp-diag-worker", lastPersistedEventSequence: 0 }],
  });
  expect(attempted).toHaveLength(0);
});

test("MCP results use only the accepted ranking, and a synthetic recording cannot qualify a candidate", async () => {
  const {db,owner,guest,version,call,denied} = await setup();
  const { gameId } = await createRecordedGame(db,owner);
  const {versionRef} = await version();
  const {matches} = await call<Awaited<ReturnType<typeof editorRecordings>>>("list_puzzler_recordings",{versionRef});
  expect(matches).toHaveLength(1);
  expect(matches[0]).toMatchObject({status:"completed",canRelease:false,watchUrl:expect.stringContaining("http://localhost:3001"),
    resultsUrl:expect.stringContaining("http://localhost:3001")});
  const target = {versionRef,recordingRef:matches[0]!.recordingRef};
  await denied("read_puzzler_results",{versionRef,recordingRef:gameId});
  await denied("read_puzzler_results",target,guest);
  await denied("release_competition_version",target);
  const orderedPlayerIds = ["p1","p2","p3","p4"];
  expect(await call("read_puzzler_results",target)).toEqual({orderedPlayerIds,outcome:{kind:"ranking",orderedPlayerIds}});
});
