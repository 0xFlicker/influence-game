import { afterEach, expect, test } from "bun:test";
import { unzipSync, strFromU8 } from "fflate";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { loadBuild } from "../services/competitions/authoring/build-store";
import { buildCharge } from "../services/competitions/authoring/build-provider";
import { storeJson } from "../services/payload-storage";
import { defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { schema } from "../db";
import { createSessionToken, type AuthEnv } from "../middleware/auth";
import { createPuzzlerRoutes } from "../routes/puzzler";
import { createPuzzlerLibraryRoutes } from "../routes/puzzler-library";
import { executeAsyncJob } from "../services/async-job-runner";
import { flushPendingCloudDispatches, setCloudJobTransportForTests } from "../services/cloud-job-dispatcher";
import { fixtureAudit, fixtureDesign } from "../services/competitions/authoring/test-fixtures";
import type { CompetitionDesignAudit } from "../services/competitions/authoring/types";
import { parsePortablePackage } from "../services/competitions/portable-package";
import { grantTestAuthority } from "./rbac-fixtures";
import { setupTestDB } from "./test-utils";

const testEnv = {
  JWT_SECRET: "puzzler-build-test", OPENAI_API_KEY: "fixture",
  HOUSE_GAME_LAUNCH_QUEUE_URL: "https://sqs.example.test/game-launch",
};
const prior = Object.fromEntries(Object.keys(testEnv).map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
afterEach(async () => {
  await flushPendingCloudDispatches();
  setCloudJobTransportForTests(null);
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const idea = { requestId: "test", brief: "Design a game about collecting tokens", seatCount: 4,
  backgroundId: defaultCompetitionBackgroundId, outcome: { kind: "ranking" }, maxBuildAttempts: 2 };
type Build = Awaited<ReturnType<typeof import("../services/competitions/authoring/build-store").readBuild>>;
interface ModelRequest {
  model: string;
  text: { format: { type: string; strict: boolean; schema: { properties: object } } };
  input: unknown;
}

// Exercise hosted session URLs, idempotency keys, the actual bundled workspace,
// and per-turn artifacts. No model or candidate code runs in the API process.
function hostedTransport(drafts: unknown[]) {
  const workspaces: { id: string; brief: Record<string, unknown>; files: string[] }[] = [];
  const messages: { session: string; key: string | null; body: string }[] = [];
  const closed: string[] = [];
  const turns = new Map<string, {id: string; session_id: string; status: string; usage: object}>();
  const results = new Map<string, unknown>();
  const page = (...data: object[]) => Response.json({ object: "list", data, has_more: false });
  const respond = async (req: Request) => {
    const url = new URL(req.url);
    const [, id, kind, artifact] = url.pathname.split("/agents/sessions")[1]!.split("/");
    if (req.method === "POST" && !id) {
      const { environment, agent, input } = await req.json() as {
        environment: { files: { data: string }[] }; agent: { instructions: string }; input?: unknown;
      };
      expect(input).toBeUndefined();
      expect(agent.instructions).toContain("./house submit");
      expect(environment).toMatchObject({ network: { access: "disabled" }, type: "openai_hosted" });
      const files = environment.files.map((f: { data: string }) => unzipSync(Buffer.from(f.data, "base64")));
      expect(Object.keys(files[0]!)).toContain("bin/house.js");
      expect(Object.keys(files[0]!)).toContain("bin/preview.js");
      const brief = JSON.parse(strFromU8(files[1]!["brief.json"]!));
      const session = { id: "session_" + workspaces.length, brief, files: Object.keys(files[1]!) };
      workspaces.push(session);
      return Response.json({ id: session.id });
    }
    if (!id) throw new Error("Expected a session ID");
    if (req.method === "DELETE") {
      closed.push(id);
      return Response.json({ deleted: true });
    }
    if (!kind) return Response.json({ status: "idle", agent: { model: "gpt-6.1-terra" }, spend_control: { consumed: null } });
    if (kind === "events") {
      messages.push({ session: id, key: req.headers.get("Idempotency-Key"), body: await req.text() });
      const turn = { id: "turn_" + messages.length, session_id: id, status: "completed",
        usage: { input_tokens: 160, input_tokens_details: {cached_tokens: 12}, output_tokens: 80, output_tokens_details: {reasoning_tokens: 20} } };
      turns.set(id, turn);
      results.set(turn.id, drafts.shift());
      return new Response(null, {status: 202});
    }
    const turn = turns.get(id);
    if (kind === "turns") return turn && url.searchParams.get("after") !== turn.id ? page(turn) : page();
    if (turn && kind === "artifacts") {
      if (artifact) return Response.json(results.get(artifact));
      return page({ id: turn.id, turn_id: turn.id, path: "/workspace/outputs/draft.json", size_bytes: 4000 });
    }
    throw new Error("Unexpected managed Codex endpoint");
  };
  return { workspaces, messages, closed, respond };
}

async function setup(answers: object[] = [], drafts: object[] = []) {
  const hosted = hostedTransport(drafts);
  const db = await setupTestDB();
  Object.assign(process.env, testEnv);
  const owner = crypto.randomUUID(), other = crypto.randomUUID(), guest = crypto.randomUUID();
  await db.insert(schema.users).values([{ id: owner }, { id: other }, { id: guest }]);
  await grantTestAuthority(db, owner, ["manage_competitions"]);
  await grantTestAuthority(db, other, ["manage_competitions"]);
  const app = new Hono<AuthEnv>().route("/", createPuzzlerLibraryRoutes(db)).route("/", createPuzzlerRoutes(db));
  const sent: object[] = [];
  setCloudJobTransportForTests({ async send({ body }) {
    sent.push(JSON.parse(body));
    return { messageId: String(sent.length) };
  } });
  const calls: ModelRequest[] = [];
  globalThis.fetch = Object.assign(async (input: Request | URL | string, options?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), options);
    if (req.url.includes("/agents/sessions")) return hosted.respond(req);
    const request = await req.json() as ModelRequest;
    const answer = answers[calls.length];
    calls.push(request);
    if (!answer || !req.url.endsWith("/responses")) throw new Error("Unexpected outbound request in authoring test");
    return Response.json({ id: "resp_" + calls.length, object: "response", model: request.model, status: "completed",
      output: [{ type: "message", id: "msg_" + calls.length, role: "assistant", status: "completed",
        content: [{ type: "output_text", text: JSON.stringify(answer), annotations: [] }] }],
      usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 0 },
        output_tokens: 100, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1100 },
    });
  }, { preconnect: originalFetch.preconnect });
  const request = async (path: string, body?: object, user: string | null = owner) => app.request("/api/admin/puzzler" + path, {
    headers: { ...(user && { Authorization: "Bearer " + await createSessionToken(user) }), "Content-Type": "application/json" },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
  const create = async (body: object) => {
    const response = await request("/builds", body);
    if (response.status !== 202) throw new Error("Failed to queue build " + response.status + " " + await response.text());
    const build = await response.json() as Build;
    await flushPendingCloudDispatches();
    expect(sent.at(-1)).toMatchObject({ schema: "house.fargate-job.v1", jobKind: "puzzler_build", targetId: build.id });
    return build;
  };
  const run = (id: string) => executeAsyncJob(db, { schema: "house.async-job.v1", kind: "puzzler_build", targetId: id }, { runtime: "fargate" });
  const read = async (id: string) => (await request("/builds/" + id)).json() as Promise<Build>;
  return { db, owner, other, guest, request, create, run, read, calls, sent, hosted };
}

test("Puzzler operators own their builds and can cancel them before a queued delivery", async () => {
  const { db, other, guest, request, create, run, calls, sent } = await setup();
  expect((await request("/builds", idea, null)).status).toBe(401);
  expect((await request("/builds", idea, guest)).status).toBe(403);
  for (const change of [{ maxBuildCostUsd: 0 }, { maxBuildCostUsd: null }, { maxBuildCostUsd: -1 }, { maxBuildAttempts: 4 },
    { brief: "  " }, { outcome: { kind: "selection", direction: "top", count: 5 } }]) {
    expect((await request("/builds", { ...idea, ...change })).status).toBe(400);
  }
  expect(sent).toHaveLength(0);
  const build = await create(idea);
  expect(build).toMatchObject({ stage: "designing", attempt: 0, estimatedCostUsd: 0 });
  expect(build).not.toHaveProperty("maxBuildCostUsd");
  expect(await create(idea)).toEqual(build);
  expect((await request("/builds", { ...idea, maxBuildCostUsd: 1 })).status).toBe(409);
  expect(await db.select().from(schema.competitionBuilds)).toHaveLength(1);
  const path = "/builds/" + build.id;
  expect((await request(path, undefined, guest)).status).toBe(403);
  expect((await request(path, undefined, other)).status).toBe(404);
  expect((await request(path + "/cancel", {}, other)).status).toBe(404);
  expect(await (await request("/builds", undefined, other)).json()).toMatchObject({ builds: [] });
  expect(await (await request(path + "/cancel", {})).json()).toMatchObject({ stage: "cancelled" });
  expect((await run(build.id)).status).toBe("cancelled");
  expect(await (await request("/builds", idea)).json()).toMatchObject({ id: build.id, stage: "cancelled" });
  expect(calls).toHaveLength(0);
  expect(await db.select().from(schema.games)).toHaveLength(0);
});

test("a build can cross a soft budget once and stops before the next call", async () => {
  const { db, create, read, run, calls } = await setup([fixtureDesign]);
  const maxBuildCostUsd = 0.000001;
  const { id } = await create({ ...idea, maxBuildCostUsd });
  await run(id);
  const stopped = await read(id);
  expect(stopped.stage).toBe("needs_revision");
  expect(stopped.diagnostic).toContain("budget");
  expect(stopped.estimatedCostUsd).toBeGreaterThan(maxBuildCostUsd);
  expect(stopped.attempt).toBe(0);
  expect((await run(id)).status).toBe(stopped.stage);
  expect(calls).toHaveLength(1);
  expect(await db.select().from(schema.competitionVersions)).toHaveLength(0);
  expect(await db.select().from(schema.games)).toHaveLength(0);
});

test("a reviewer veto stops before source generation without paying for another opinion", async () => {
  const objection = "Define what happens when two players tie.";
  const { create, run, calls, read } = await setup([fixtureDesign, {
    verdict: "needs_revision", findings: [objection], examples: [], fixtures: [], ruleIds: [],
  }]);
  const { id } = await create(idea);
  await run(id);
  expect(await read(id)).toMatchObject({ stage: "needs_revision", diagnostic: objection, attempt: 0 });
  expect(calls).toHaveLength(2);
});

test("a damaged build is retired and cannot prevent a second idea from loading", async () => {
  const { db, create, run, calls, request } = await setup();
  const { id } = await create(idea);
  const second = await create({ ...idea, requestId: "second" });
  await db.update(schema.competitionBuilds).set({ requestHash: "incorrect" }).where(eq(schema.competitionBuilds.id, id));
  expect((await run(id)).status).toBe("failed");
  expect(calls).toHaveLength(0);
  expect(await (await request("/builds")).json()).toMatchObject({ unreadable: 1, builds: [{ id: second.id }] });
});

test("authoring prices reported charges first and preserves unknown usage", () => {
  expect(buildCharge({ accounting: { actualCostMicrousd: 5400, usage: { promptTokens: 1, completionTokens: 1 } } })).toBe(0.0054);
  expect(buildCharge({ accounting: { usage: { promptTokens: 10 } } })).toBeUndefined();
  expect(buildCharge({})).toBeUndefined();
  expect(buildCharge({ accounting: { usage: { promptTokens: 300, completionTokens: 500, reasoningTokens: 150 } } })).toBeGreaterThan(0);
});

test("an expired build lease continues the saved phase without resetting attempts or replaying design", async () => {
  const { db, create, read, run, calls } = await setup([{}]);
  const { id } = await create(idea);
  const builds = schema.competitionBuilds;
  const [created] = await db.select().from(builds).where(eq(builds.id, id));
  const { progress } = await loadBuild(created!);
  progress.design = await storeJson(fixtureDesign);
  progress.calls.design = 1;
  progress.calls.audit = 1;
  progress.pending = "dispatched-before-worker-loss";
  progress.estimatedCostUsd = 0.5;
  await db.update(builds).set({ checkpoint: await storeJson(progress), stage: "specifying_tests",
    ownerEpoch: crypto.randomUUID(), leaseExpiresAt: new Date(Date.now() + 30_000) }).where(eq(builds.id, id));
  expect((await run(id)).status).toBe("specifying_tests");
  expect(calls).toHaveLength(0);
  await db.update(builds).set({ leaseExpiresAt: new Date(0) }).where(eq(builds.id, id));
  await run(id);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.text.format.schema.properties).toHaveProperty("fixtures");
  const stopped = await read(id);
  expect(stopped).toMatchObject({ stage: "needs_revision", unpricedAttempts: 1, attempt: 0 });
  expect(stopped.estimatedCostUsd).toBeGreaterThan(0.5);
  expect((await run(id)).status).toBe(stopped.stage);
  expect(calls).toHaveLength(1);
});

test("revoking access before the next build dispatch preserves spending without reserving another attempt", async () => {
  const { db, owner, create, run, calls, request } = await setup([fixtureDesign]);
  const { id } = await create(idea);
  const respond = globalThis.fetch;
  globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
    await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, owner));
    return respond(...args);
  }, { preconnect: originalFetch.preconnect });
  expect((await run(id)).status).toBe("failed");
  expect((await request("/builds/" + id)).status).toBe(403);
  const [record] = await db.select().from(schema.competitionBuilds).where(eq(schema.competitionBuilds.id, id));
  const { progress } = await loadBuild(record!);
  expect(progress.calls).toEqual({ design: 1, audit: 0, implement: 0 });
  expect(progress.pending).toBeUndefined();
  expect(progress.estimatedCostUsd).toBeGreaterThan(0);
  expect(calls).toHaveLength(1);
});

test("cancelling an in-flight build keeps its receipt and blocks later stages", async () => {
  const { create, read, request, run, calls } = await setup([fixtureDesign]);
  const { id } = await create(idea);
  const respond = globalThis.fetch;
  globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
    expect((await request("/builds/" + id + "/cancel", {})).status).toBe(200);
    return respond(...args);
  }, { preconnect: originalFetch.preconnect });
  await run(id);
  const stopped = await read(id);
  expect(stopped).toMatchObject({ stage: "cancelled", unpricedAttempts: 0, attempt: 0 });
  expect(stopped.estimatedCostUsd).toBeGreaterThan(0);
  expect(calls).toHaveLength(1);
});

test("a worker can finish cancelling a pending Codex job after its first owner disappears", async () => {
  const { db, create, request, run, read, hosted } = await setup();
  const { id } = await create(idea);
  const builds = schema.competitionBuilds;
  const [row] = await db.select().from(builds).where(eq(builds.id, id));
  const { progress } = await loadBuild(row!);
  progress.design = await storeJson(fixtureDesign);
  progress.audit = await storeJson(fixtureAudit);
  progress.codex = { id: "idle_session", deadline: Date.now() + 60_000, pending: "request", accounted: 0, tokenEstimate: 0 };
  await db.update(builds).set({ checkpoint: await storeJson(progress), stage: "authoring",
    ownerEpoch: crypto.randomUUID(), leaseExpiresAt: new Date(Date.now() + 30_000) }).where(eq(builds.id, id));
  expect(await (await request("/builds/" + id + "/cancel", {})).json()).toMatchObject({ stage: "interrupted" });
  await run(id);
  expect(await read(id)).toMatchObject({ stage: "cancelled" });
  expect(hosted.messages).toHaveLength(0);
  expect(hosted.closed).toEqual(["idle_session"]);
  await run(id);
  expect(hosted.closed).toHaveLength(1);
});

// Keep playable source out of the repository. Exercise the real compiler and
// independent rules checks using an operator-supplied, already locked package.
const archivePath = process.env.PUZZLER_TEST_ZIP;
test.skipIf(!archivePath)("a Puzzler build repairs a broken draft against its original audit and exports a checked candidate", async () => {
  const { design, fixtures, catalog, brief, sourceFiles, entries } = parsePortablePackage(await Bun.file(archivePath!).bytes());
  const audit: CompetitionDesignAudit = {
    verdict: "supported", findings: [], ruleIds: design.rules.map(rule => rule.id),
    examples: [catalog.example, ...(catalog.additionalExamples ?? [])].map((example, i) => ({ ...example, id: "case-" + i })),
    fixtures: fixtures.fixtures,
  };
  const broken = sourceFiles.map(file => file.path === entries.rules ? { ...file, content: "export const broken = ;" } : file);
  const revised = structuredClone(design);
  revised.rules[0]!.text += " Review this rule before play.";
  const revisionAudit = structuredClone(audit);
  revisionAudit.fixtures[0]!.id = "opening-revised";
  const { db, guest, create, request, run, read, calls, hosted } = await setup([design, audit, revised, revisionAudit],
    [{ entries, sourceFiles: broken }, { entries, sourceFiles }, { entries, sourceFiles }]);
  const input = { ...idea, brief, outcome: catalog.outcome, seatCount: catalog.seatCount, backgroundId: catalog.backgroundId ?? defaultCompetitionBackgroundId };
  const { id } = await create(input);
  await run(id);
  const result = await read(id);
  expect(result).toMatchObject({ stage: "review_ready", title: design.title, attempt: 2, unpricedAttempts: 0 });
  expect(result.estimatedCostUsd).toBeGreaterThan(0);
  expect(result.versionDigest).toBeString();
  expect((await run(id)).status).toBe("review_ready");
  expect(calls).toHaveLength(2);
  for (const call of calls) expect(call.text.format).toMatchObject({ type: "json_schema", strict: true });
  expect(calls[0]!.text.format.schema.properties).toHaveProperty("rules");
  expect(calls[1]!.text.format.schema.properties).toHaveProperty("fixtures");
  expect(hosted.workspaces).toHaveLength(1);
  expect(hosted.workspaces[0]?.brief).toEqual({ brief, seatCount: input.seatCount, backgroundId: input.backgroundId,
    outcome: input.outcome, design, examples: audit.examples });
  expect(hosted.workspaces[0]?.files).not.toContain("fixtures.json");
  expect(hosted.messages.map(message => message.session)).toEqual(["session_0", "session_0"]);
  expect(hosted.messages[1]?.body).toContain("Independent diagnostic");
  expect(new Set(hosted.messages.map(message => message.key)).size).toBe(2);
  expect(hosted.closed).toEqual(["session_0"]);
  const version = "/versions/" + result.versionDigest;
  expect((await request(version + "/brief", undefined, guest)).status).toBe(403);
  expect(await (await request(version + "/brief")).json()).toEqual({
    brief, backgroundId: input.backgroundId, seatCount: input.seatCount, outcome: input.outcome, rules: design.rules.map(rule => rule.text),
  });
  const archive = parsePortablePackage(new Uint8Array(await (await request(version + "/export")).arrayBuffer()));
  expect(archive.design).toEqual(design);
  expect(archive.fixtures).toEqual(fixtures);
  expect(archive.sourceFiles).toEqual(sourceFiles);
  expect(await (await request("/library")).json()).toMatchObject({ versions: [{ digest: result.versionDigest, checked: true, status: "candidate" }] });
  const fork = await create({ ...input, requestId: "revision", brief: "Clarify the first rule", baseVersionDigest: result.versionDigest });
  await run(fork.id);
  const revision = await read(fork.id);
  expect(revision.stage).toBe("review_ready");
  expect(hosted.workspaces[1]?.files).toContain("source/" + entries.rules);
  expect(hosted.workspaces[1]?.brief).not.toHaveProperty("fixtures");
  expect(hosted.closed).toEqual(["session_0", "session_1"]);
  expect(revision.versionDigest).not.toEqual(result.versionDigest);
  expect(revision.changes).toEqual({ rules: [{ before: design.rules[0]!.text, after: revised.rules[0]!.text }],
    checks: { added: ["opening-revised"], changed: [], removed: [audit.fixtures[0]!.id] } });
  const versions = await db.select().from(schema.competitionVersions);
  expect(versions).toHaveLength(2);
  expect(new Set(versions.map(item => item.competitionId)).size).toBe(1);
  expect(versions.map(item => item.version).sort()).toEqual([1, 2]);
  const original = parsePortablePackage(new Uint8Array(await (await request(version + "/export")).arrayBuffer()));
  expect(original.design).toEqual(design);
  expect(original.sourceDigest).toBe(archive.sourceDigest);
  expect(await db.select().from(schema.games)).toHaveLength(0);
}, 90_000);
