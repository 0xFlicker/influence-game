import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema } from "../db";
import { setCloudJobTransportForTests } from "../services/cloud-job-dispatcher";
import { readJson, storeJson } from "../services/payload-storage";
import { cancelPresentationFeedback, createPresentationFeedback, listPresentationFeedback,
  readPresentationFeedback, runFeedbackJob } from "../services/puzzler/feedback";
import { runNamedPuzzlerLibraryJob } from "../services/puzzler/library-worker";
import { listPresentationRevisions } from "../services/puzzler/revisions";
import { createRecordedGame, updatedDraft } from "./puzzler-presenter-fixture";
import { hostedTransport } from "./puzzler-codex-fixture";
import { grantTestAuthority } from "./rbac-fixtures";
import { setupTestDB } from "./test-utils";

const settings = { OPENAI_API_KEY: "fixture", HOUSE_GAME_LAUNCH_QUEUE_URL: "https://sqs.example.test/game-launch" };
const prior = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  setCloudJobTransportForTests(null);
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const kind = "puzzler_presentation_feedback";
async function setup() {
  const db = await setupTestDB();
  const actorId = crypto.randomUUID();
  await db.insert(schema.users).values({ id: actorId });
  await grantTestAuthority(db, actorId, ["manage_competitions"]);
  const { gameId, versionDigest, source, draft } = await createRecordedGame(db, actorId);
  const input = { requestId: "edit-1", gameId, versionDigest, sourceDigest: source.sourceDigest,
    momentId: source.moments[0]!.id, feedback: "Show the token count in the title.", baseRevision: "original" };
  Object.assign(process.env, settings);
  const messages: object[] = [];
  setCloudJobTransportForTests({ async send({ body }) {
    messages.push(JSON.parse(body));
    return { messageId: String(messages.length) };
  } });
  const drafts: unknown[] = [];
  const hosted = hostedTransport(drafts);
  const hooks: { submitted: () => void | Promise<void> } = { submitted: () => {} };
  globalThis.fetch = Object.assign(async (url: Request | URL | string, options?: RequestInit) => {
    const req = url instanceof Request ? url : new Request(String(url), options);
    if (!req.url.includes("/agents/sessions")) throw new Error("No contestant or other model requests are permitted");
    const response = await hosted.respond(req);
    if (req.url.endsWith("/events")) await hooks.submitted();
    return response;
  }, { preconnect: originalFetch.preconnect });
  const create = (patch: object = {}) => createPresentationFeedback(db, actorId, { ...input, ...patch });
  const run = (id: string, signal?: AbortSignal) => runNamedPuzzlerLibraryJob(db, kind, id, signal);
  const read = (id: string) => readPresentationFeedback(db, id);
  const cancel = (id: string) => cancelPresentationFeedback(db, actorId, id);
  return { actorId, db, input, drafts, draft, hosted, hooks, messages, create, run, read, cancel };
}

test("feedback pins the exact recording before enqueue and rejects stale, blank or expanded input without charges", async () => {
  const { db, create, cancel, run, input, messages, hosted } = await setup();
  for (const change of [{ feedback: " " }, { hidden: true }, { baseRevision: "published" }, { audience: "operator" },
    { audience: "public" }, { gameId: "different" }, { momentId: "absent" }, { sourceDigest: input.versionDigest },
    { versionDigest: input.sourceDigest }, { maxBuildCostUsd: 0 }]) {
    await expect(create(change)).rejects.toThrow();
  }
  expect(messages).toHaveLength(0);
  const job = await create();
  expect(await create({ audience: "combined" })).toEqual(job);
  await expect(create({ feedback: "something else" })).rejects.toThrow("already used");
  expect(messages).toMatchObject([{ jobKind: kind, targetId: job.id }]);
  expect(await cancel(job.id)).toMatchObject({ status: "cancelled", submissions: 0 });
  expect(await cancel(job.id)).toMatchObject({ status: "cancelled" });
  await run(job.id);
  expect(hosted.workspaces).toHaveLength(0);
  expect(await db.select().from(schema.puzzlerVersionPresenters)).toHaveLength(0);
});

test("an illegal gameplay edit gets a repair in the same isolated session, retaining the receipt and a reviewable proposal", async () => {
  const { db, create, run, read, input, draft, drafts, hosted, actorId } = await setup();
  const invalid = updatedDraft(structuredClone(draft), "Broken");
  invalid.sourceFiles[0]!.content += "\n// changed game";
  drafts.push(invalid, updatedDraft(draft, "Token count"));
  const job = await create();
  expect(await run(job.id)).toBe("ready");
  const result = await read(job.id);
  expect(result).toMatchObject({ revisionId: "r1", submissions: 2, unpricedAttempts: 0, failure: null });
  expect(result.estimatedCostUsd).toBeGreaterThan(0);
  expect(hosted.workspaces).toHaveLength(1);
  const workspace = hosted.workspaces[0]!;
  expect(workspace.instructions).toContain("./house example");
  expect(workspace.brief.brief).toBe(input.feedback);
  expect(workspace.files).toContain("source/presenter.ts");
  expect(workspace.files).not.toContain("fixtures.json");
  expect(workspace.example).toMatchObject({ previousScene: { kind: "rules" },
    request: { kind: "rules", observation: { tokens: 2 }, events: [] } });
  for (const forbidden of [actorId, input.gameId, input.sourceDigest, "ownerId", "agentProfileId", "cannot-steal-turn"]) {
    expect(JSON.stringify(workspace)).not.toContain(forbidden);
  }
  expect(hosted.messages[1]?.body).toContain("Repair the previous submission");
  expect(new Set(hosted.messages.map(m => m.key)).size).toBe(2);
  expect(hosted.closed).toEqual(["session_0"]);
  expect(await run(job.id)).toBe("ready");
  expect(hosted.messages).toHaveLength(2);
  const [row] = await db.select().from(schema.puzzlerPresentationFeedback);
  expect(await readJson(row!.evidence!)).toMatchObject({ history: [
    { receipt: expect.any(Object), diagnostic: expect.any(String) }, { receipt: expect.any(Object) },
  ] });
  const revisions = await listPresentationRevisions(db, input.gameId);
  expect(revisions.active).toBe("original");
  expect(revisions.generation).toBe(0);
  const base = revisions.revisions.find(r => r.id === result.revisionId)!;
  drafts.push(updatedDraft(draft, "Balances"));
  const edit = await create({ requestId: "edit-2", feedback: "Rename it.", baseRevision: base.id, sourceDigest: base.sourceDigest });
  expect(await run(edit.id)).toBe("ready");
  expect(hosted.workspaces[1]?.presenter).toContain("Token count");
  expect(await listPresentationFeedback(db, input.versionDigest)).toMatchObject({ jobs: [{ revisionId: "r2" }, { revisionId: "r1" }] });
  expect(await db.select().from(schema.puzzlerMatches)).toHaveLength(1);
  expect(await db.select().from(schema.puzzlerEvents)).toHaveLength(2);
  expect(await db.select().from(schema.puzzlerVersionPublications)).toHaveLength(0);
});

test("preemption after a paid submission reattaches instead of dispatching another turn", async () => {
  const { db, create, run, read, draft, drafts, hosted, hooks } = await setup();
  drafts.push(updatedDraft(draft, "Reconnected"));
  const { id } = await create();
  const stopped = new AbortController();
  hooks.submitted = () => stopped.abort();
  expect(await run(id, stopped.signal)).toBe("queued");
  expect(await read(id)).toMatchObject({ submissions: 1, status: "queued" });
  expect(hosted.closed).toHaveLength(0);
  expect(await run(id)).toBe("ready");
  expect(await read(id)).toMatchObject({ submissions: 1, revisionId: "r1" });
  expect(hosted.messages).toHaveLength(1);
  expect(hosted.workspaces).toHaveLength(1);
  expect(await runFeedbackJob(db, id)).toBe(false);
});

test("a cancelled in-flight request reconciles the charge and cannot publish its draft", async () => {
  const { db, create, run, read, cancel, draft, drafts, hosted, hooks } = await setup();
  drafts.push(updatedDraft(draft, "Unused"));
  const { id } = await create();
  const stopped = new AbortController();
  hooks.submitted = () => stopped.abort();
  await run(id, stopped.signal);
  expect(await cancel(id)).toMatchObject({ status: "running", cancelling: true });
  await run(id);
  const cancelled = await read(id);
  expect(cancelled).toMatchObject({ status: "cancelled", submissions: 1, cancelling: false, revisionId: null });
  expect(cancelled.estimatedCostUsd).toBeGreaterThan(0);
  expect(hosted.closed).toHaveLength(1);
  expect(hosted.messages).toHaveLength(1);
  expect(await db.select().from(schema.puzzlerVersionPresenters)).toHaveLength(0);
});

test("repairs stop at the optional soft spend threshold and the maximum number of submissions", async () => {
  const { db, create, run, read, draft, drafts, hosted } = await setup();
  drafts.push(draft, draft, draft, draft);
  const { id } = await create({ maxBuildCostUsd: 0.000001 });
  expect(await run(id)).toBe("failed");
  expect(await read(id)).toMatchObject({ failure: expect.stringContaining("budget"), submissions: 1 });
  const again = await create({ requestId: "again" });
  expect(await run(again.id)).toBe("failed");
  expect(await read(again.id)).toMatchObject({ submissions: 3 });
  expect(hosted.messages).toHaveLength(4);
  expect(hosted.workspaces).toHaveLength(2);
  expect(await db.select().from(schema.puzzlerVersionPresenters)).toHaveLength(0);
});

test("permission revocation before worker admission prevents creating a paid workspace", async () => {
  const { db, actorId, create, run, hosted } = await setup();
  const { id } = await create();
  await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, actorId));
  expect(await run(id)).toBe("failed");
  expect(hosted.workspaces).toHaveLength(0);
});

test("cancellation during a paid call fences the old owner before it can register a proposal", async () => {
  const { db, create, run, read, cancel, draft, drafts, hosted, hooks } = await setup();
  drafts.push(updatedDraft(draft, "Superseded"));
  const { id } = await create();
  hooks.submitted = async () => { await cancel(id); };
  expect(await run(id)).toBe("queued");
  expect(hosted.closed).toHaveLength(0);
  expect(await run(id)).toBe("failed");
  expect(await read(id)).toMatchObject({ status: "cancelled", submissions: 1, unpricedAttempts: 0, revisionId: null });
  expect(hosted.messages).toHaveLength(1);
  expect(hosted.closed).toHaveLength(1);
  expect(await db.select().from(schema.puzzlerVersionPresenters)).toHaveLength(0);
});

test("revocation during the first submission prevents a paid repair without reserving another attempt", async () => {
  const { db, actorId, create, run, read, draft, drafts, hosted, hooks } = await setup();
  drafts.push(draft);
  const { id } = await create();
  hooks.submitted = async () => { await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, actorId)); };
  expect(await run(id)).toBe("failed");
  expect(await read(id)).toMatchObject({ status: "failed", submissions: 1, unpricedAttempts: 0, revisionId: null });
  expect(hosted.messages).toHaveLength(1);
  expect(hosted.closed).toHaveLength(1);
});

test("a corrupt checkpoint cannot keep spending or prevent other requests from loading", async () => {
  const { db, input, create, run, hosted } = await setup();
  const broken = await create();
  const healthy = await create({ requestId: "another request" });
  const jobs = schema.puzzlerPresentationFeedback;
  await db.update(jobs).set({ evidence: null }).where(eq(jobs.id, broken.id));
  expect(await run(broken.id)).toBe("failed");
  expect(await runFeedbackJob(db, broken.id)).toBe(false);
  expect(hosted.workspaces).toHaveLength(0);
  expect(await listPresentationFeedback(db, input.versionDigest)).toMatchObject({ jobs: [healthy], unreadable: 1 });
});

test("an unreachable hosted workspace cannot cause infinite deliveries after the final reconciliation window", async () => {
  const { db, create, run, read, hosted } = await setup();
  const { id } = await create();
  const jobs = schema.puzzlerPresentationFeedback;
  const [job] = await db.select().from(jobs).where(eq(jobs.id,id));
  const progress = await readJson(job!.evidence!) as object;
  const codex = { id:"lost_session", pending:"outstanding", deadline:Date.now()-120_000, accounted:0, tokenEstimate:0 };
  await db.update(jobs).set({evidence:await storeJson({...progress,codex,calls:{implement:1}})}).where(eq(jobs.id,id));
  const respond = globalThis.fetch;
  globalThis.fetch = Object.assign(async (url:Request | URL | string, init?:RequestInit) => {
    const req = url instanceof Request ? url : new Request(String(url),init);
    if (new URL(req.url).pathname.endsWith("/turns")) {
      return Response.json({error:{message:"Unavailable"}},{status:503,headers:{"x-should-retry":"false"}});
    }
    return respond(req);
  }, { preconnect: originalFetch.preconnect });
  expect(await run(id)).toBe("failed");
  expect(await read(id)).toMatchObject({ submissions:1, unpricedAttempts:1, failure:expect.stringContaining("timed out") });
  expect(await runFeedbackJob(db,id)).toBe(false);
  expect(hosted.messages).toHaveLength(0);
  expect(hosted.closed).toEqual(["lost_session"]);
});
