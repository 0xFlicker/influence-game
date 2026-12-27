import { afterEach, expect, test } from "bun:test";
import { hostedTransport } from "./puzzler-codex-fixture";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { strFromU8, unzipSync } from "fflate";
import sharp from "sharp";
import { counterDraft } from "../competition-authoring/workbench/test-counter";
import { loadBuild } from "../services/competitions/authoring/build-store";
import { buildCharge } from "../services/competitions/authoring/build-provider";
import { runAuthorBuild } from "../services/competitions/authoring/build-worker";
import { storeJson } from "../services/payload-storage";
import { defaultCompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { schema } from "../db";
import { createSessionToken, type AuthEnv } from "../middleware/auth";
import { createPuzzlerRoutes } from "../routes/puzzler";
import { createPuzzlerLibraryRoutes } from "../routes/puzzler-library";
import { executeAsyncJob } from "../services/async-job-runner";
import { flushPendingCloudDispatches, setCloudJobTransportForTests } from "../services/cloud-job-dispatcher";
import { fixtureAudit, fixtureDesign } from "../services/competitions/authoring/test-fixtures";
import { parsePortablePackage } from "../services/competitions/portable-package";
import { grantTestAuthority } from "./rbac-fixtures";
import { setupTestDB } from "./test-utils";

const testEnv = {
  JWT_SECRET: "puzzler-build-test", OPENAI_API_KEY: "fixture",
  OPENAI_PUZZLER_API_KEY: "puzzler-codex-fixture",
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

function typedCounterSource(increasing = true) {
  const initial = increasing ? "0" : "config.tokenValue";
  const final = increasing ? "2" : "0";
  return `
import { packageOperations } from "./competitions/package-contract";
import { CompetitionRuntimeError } from "./competitions/protocol";
import { objectSchema } from "./competitions/schemas";
const number = { type: "integer" };
const state = objectSchema({ tokens: number });
const action = objectSchema({ kind: { const: "take" } });
const empty = objectSchema({});
export const modules = packageOperations<
  { tokenValue: number },
  { tokens: number },
  { tokens: number },
  { kind: "take" },
  null,
  { tokens: number },
  { tokens: number },
  Record<string, never>,
  { tokens: number }
>({
  configSchema: objectSchema({ tokenValue: number }), stateSchema: state, observationSchema: state,
  eventSchema: state, actionSchema: action, automaticSchema: { type: "null" },
  lookupInputSchema: empty, lookupResultSchema: state,
  implement: {
    initialize: ({ config }) => ({ state: { tokens: ${initial} }, events: [{ tokens: ${initial} }] }),
    next: ({ state }) => ${increasing ? "!" : ""}state.tokens ? { kind: "decision", actorId: "p1", opportunityId: "turn", instructions: "Take", actionSchema: action,
      tools: [{ id: "peek", label: "Peek", inputSchema: empty }] } : { kind: "terminal" },
    propose: ({ command }) => {
      if (command.kind !== "action" || command.actorId !== "p1") throw new CompetitionRuntimeError("invalid_action", "Wrong actor");
      return { state: { tokens: ${final} }, events: [{ tokens: ${final} }] };
    },
    replay: ({ events }) => ({ state: events.at(-1)! }),
    observe: ({ state, audience }) => ({ observation: audience.kind === "seat" && audience.playerId === "p2" ? { tokens: -1 } : state }),
    context: ({ actorId }) => ({ system: "Take", user: actorId, compactableHistory: [] }),
    lookup: ({ observation }) => ({ data: observation }),
    present: ({ kind }) => {
      if (kind === "play") return [{ kind: "play", title: "Count", action: "Take" }];
      if (kind === "rules") return [{ kind: "rules", title: "Count", rules: ["Take"] }];
      if (kind === "conversation") return [{ kind: "conversation", title: "Count" }];
      return [{ kind: "results", title: "Count" }];
    },
    result: () => ({ orderedPlayerIds: ${increasing ? '["p1","p2","p3","p4"]' : '["p1","p2"]'} }),
  },
});
`;
}

function typedDraft(source = typedCounterSource(true)) {
  return counterDraft(source);
}

let cachedRoomPngBase64: string | null = null;
async function roomPngBase64() {
  if (!cachedRoomPngBase64) {
    const buf = await sharp({ create: { width: 32, height: 18, channels: 3, background: { r: 24, g: 32, b: 48 } } }).png().toBuffer();
    cachedRoomPngBase64 = buf.toString("base64");
  }
  return cachedRoomPngBase64;
}

const idea = { requestId: "test", brief: "Design a game about collecting tokens", seatCount: 4,
  backgroundId: defaultCompetitionBackgroundId, outcome: { kind: "ranking" }, maxBuildAttempts: 2 };
type Build = Awaited<ReturnType<typeof import("../services/competitions/authoring/build-store").readBuild>>;
interface ModelRequest {
  model: string;
  text: { format: { name?: string; type: string; strict: boolean; schema: { properties: object } } };
  input: string | Array<{ role: string; content: unknown }>;
}

function extractRequestUserText(request: ModelRequest): string {
  if (typeof request.input === "string") return request.input;
  const userMsg = request.input.find(item => item.role === "user");
  if (!userMsg) return "";
  if (typeof userMsg.content === "string") return userMsg.content;
  if (Array.isArray(userMsg.content)) {
    const textPart = userMsg.content.find(part => part && typeof part === "object" && "text" in part) as { text?: string } | undefined;
    return textPart?.text ?? "";
  }
  return "";
}

async function setup(
  answers: object[] = [],
  drafts: object[] = [],
  options: { criticAnswers?: object[]; failImages?: boolean } = {},
) {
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
  const criticCalls: ModelRequest[] = [];
  const sessionUpdates: { session: string; body: Record<string, unknown> }[] = [];
  const imageEdits: { url: string; prompt: string | null }[] = [];
  const providerRequests: { path: string; hasExpectedAuth: boolean }[] = [];
  const criticQueue = [...(options.criticAnswers ?? [])];
  const pngB64 = await roomPngBase64();
  globalThis.fetch = Object.assign(async (input: Request | URL | string, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const path = new URL(req.url).pathname;
    const expectedKey = path.includes("/agents/sessions") ? testEnv.OPENAI_PUZZLER_API_KEY : testEnv.OPENAI_API_KEY;
    providerRequests.push({ path, hasExpectedAuth: req.headers.get("authorization") === `Bearer ${expectedKey}` });
    if (req.url.includes("/v1/images/edits") || req.url.includes("/v1/images/generations")) {
      const form = req.headers.get("content-type")?.includes("multipart") ? await req.formData() : null;
      imageEdits.push({ url: req.url, prompt: form ? String(form.get("prompt") ?? "") : null });
      if (options.failImages) {
        return Response.json({ error: { message: "Image mock unavailable" } }, { status: 503 });
      }
      return Response.json({
        created: Math.floor(Date.now() / 1000),
        data: [{ b64_json: pngB64 }],
        usage: { input_tokens: 120, output_tokens: 400, total_tokens: 520, input_tokens_details: { text_tokens: 60, image_tokens: 60 } },
      });
    }
    if (req.url.includes("/agents/sessions")) {
      const url = new URL(req.url);
      const parts = url.pathname.split("/agents/sessions")[1]!.split("/");
      const [, id, kind] = parts;
      if (req.method === "POST" && id && !kind) {
        const body = await req.json() as Record<string, unknown>;
        sessionUpdates.push({ session: id, body });
        return Response.json({ id, status: "idle", agent: body.agent ?? { model: "gpt-6.3-astra" }, spend_control: { consumed: null } });
      }
      return hosted.respond(req);
    }
    const request = await req.json() as ModelRequest;
    const formatName = request.text?.format?.name ?? "";
    if (formatName === "puzzler_naming") {
      return Response.json({
        id: "resp_naming",
        object: "response",
        model: request.model,
        status: "completed",
        output: [{
          type: "message",
          id: "msg_naming",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: JSON.stringify({ title: "Token Vault Session" }), annotations: [] }],
        }],
        usage: {
          input_tokens: 120,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 12,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 132,
        },
      });
    }
    if (formatName === "puzzler_engine_critic" || formatName === "puzzler_visual_critic") {
      criticCalls.push(request);
      const nextCritic = criticQueue.shift() ?? { verdict: "approved", findings: [], repairInstructions: "" };
      return Response.json({
        id: "resp_critic_" + criticCalls.length,
        object: "response",
        model: request.model,
        status: "completed",
        output: [{
          type: "message",
          id: "msg_critic_" + criticCalls.length,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: JSON.stringify(nextCritic), annotations: [] }],
        }],
        usage: {
          input_tokens: 800,
          input_tokens_details: { cached_tokens: 100 },
          output_tokens: 80,
          output_tokens_details: { reasoning_tokens: 20 },
          total_tokens: 880,
        },
      });
    }
    const answer = answers[calls.length];
    calls.push(request);
    if (!answer || !req.url.endsWith("/responses")) throw new Error("Unexpected outbound request in authoring test: " + req.url);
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
  return { db, owner, other, guest, request, create, run, read, calls, criticCalls, sessionUpdates, imageEdits, sent, hosted, providerRequests };
}

test("the general provider credential alone cannot admit a new Codex build", async () => {
  const { db, request, sent, providerRequests } = await setup();
  expect(await (await request("/builds")).json()).toMatchObject({ available: true });
  process.env.OPENAI_PUZZLER_API_KEY = "   ";
  expect(await (await request("/builds")).json()).toMatchObject({ available: false });
  const rejected = await request("/builds", idea);
  expect(rejected.status).toBe(503);
  expect(await rejected.text()).toContain("OPENAI_PUZZLER_API_KEY");
  expect(await db.select().from(schema.competitionBuilds)).toHaveLength(0);
  expect(sent).toHaveLength(0);
  expect(providerRequests).toHaveLength(0);
});

test("a worker missing the Codex credential stops before spending on planning", async () => {
  const { create, run, read, providerRequests } = await setup();
  const { id } = await create(idea);
  delete process.env.OPENAI_PUZZLER_API_KEY;
  await run(id);
  const stopped = await read(id);
  expect(stopped).toMatchObject({ stage: "failed", attempt: 0, estimatedCostUsd: 0 });
  expect(stopped.diagnostic).toContain("OPENAI_PUZZLER_API_KEY");
  expect(providerRequests).toHaveLength(0);
});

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

const veto = { verdict: "needs_revision", findings: ["Define what happens when two players tie."], examples: [], fixtures: [], ruleIds: [] };

test("the designer corrects its example and then a review finding before the first Codex submission", async () => {
  const missingTie = { ...fixtureDesign, interfaceNotes: "Take gives two tokens. The first seat begins.",
    rules: fixtureDesign.rules.map(rule => rule.id === "ranking" ? { ...rule, text: "Most tokens wins." } : rule) };
  const first = { ...missingTie, interfaceNotes: "One Take action gives three tokens.", issues: ["The example should award two tokens."] };
  const { create, run, calls, read, hosted, db } = await setup([first, missingTie, veto, fixtureDesign, fixtureAudit], [typedDraft(), typedDraft()]);
  const { id } = await create({ ...idea, maxBuildAttempts: 1 });
  expect((await run(id)).status).toBe("review_ready");
  const inputs = calls.map(call => JSON.parse(extractRequestUserText(call)));
  expect(inputs).toHaveLength(5);
  for (const input of inputs) expect(input.brief).toBe(idea.brief);
  expect(inputs[1].proposal).toEqual(first);
  expect(inputs[2].design).toEqual(missingTie);
  expect(inputs[3]).toMatchObject({ proposal: missingTie, reviewFindings: veto.findings });
  expect(inputs[3]).not.toHaveProperty("fixtures");
  expect(inputs[4]).toMatchObject({ design: fixtureDesign, reviewFindings: veto.findings });
  expect(hosted.workspaces).toHaveLength(1);
  expect(hosted.workspaces[0]?.brief).toMatchObject({ design: fixtureDesign, examples: fixtureAudit.examples });
  expect(JSON.stringify(hosted.workspaces[0])).not.toContain(veto.findings[0]!);
  const [row] = await db.select().from(schema.competitionBuilds).where(eq(schema.competitionBuilds.id, id));
  const { progress } = await loadBuild(row!);
  expect(progress.calls).toEqual({ design: 3, audit: 2, implement: 1 });
  expect(progress.rejectedAudit).toBeUndefined();
  expect((await read(id)).diagnostic).toBeUndefined();
  expect(await db.select().from(schema.games)).toHaveLength(0);
}, 60_000);

test("a second veto stops before implementation without asking for another review", async () => {
  const revised = { ...fixtureDesign, interfaceNotes: "Resolve ties by seat order." };
  const objection = "The tie example is still inconsistent.";
  const { create, run, calls, read, hosted } = await setup([fixtureDesign, veto, revised, { ...veto, findings: [objection] }]);
  const { id } = await create(idea);
  await run(id);
  expect(await read(id)).toMatchObject({ stage: "needs_revision", diagnostic: objection, attempt: 0 });
  expect((await run(id)).status).toBe("needs_revision");
  expect(calls).toHaveLength(4);
  expect(hosted.workspaces).toHaveLength(0);
});

test("unresolved or unchanged proposals never reach approval, even after a worker handoff", async () => {
  const { db, create, run, calls, read, hosted } = await setup([fixtureDesign, { ...fixtureDesign, rationale: "Fixed." }]);
  const { id } = await create(idea);
  const [row] = await db.select().from(schema.competitionBuilds).where(eq(schema.competitionBuilds.id, id));
  const { progress } = await loadBuild(row!);
  progress.calls = { design: 1, audit: 1, implement: 0 };
  progress.design = await storeJson(fixtureDesign);
  const findings = ["Recheck the example. ".repeat(100), "Preserve this final finding."];
  progress.rejectedAudit = await storeJson({ ...veto, verdict: "needs_revision", findings });
  progress.diagnostic = findings[0]!.slice(0, 1600);
  await db.update(schema.competitionBuilds).set({ checkpoint: await storeJson(progress) }).where(eq(schema.competitionBuilds.id, id));
  await run(id);
  expect(await read(id)).toMatchObject({ stage: "needs_revision", attempt: 0 });
  expect(calls).toHaveLength(2);
  for (const call of calls) expect(JSON.parse(extractRequestUserText(call))).toMatchObject({ proposal: fixtureDesign, reviewFindings: findings });
  expect(hosted.workspaces).toHaveLength(0);
});

test("a self-reported error cannot start a repair after the build crosses its budget", async () => {
  const { create, run, calls, read } = await setup([{ ...fixtureDesign, issues: ["Recompute the last score."] }]);
  const { id } = await create({ ...idea, maxBuildCostUsd: 0.000001 });
  expect((await run(id)).status).toBe("needs_revision");
  expect((await read(id)).diagnostic).toContain("budget");
  expect(calls).toHaveLength(1);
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
  const { db, create, request, run, read, hosted, providerRequests } = await setup();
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
  delete process.env.OPENAI_PUZZLER_API_KEY;
  await run(id);
  const waiting = await read(id);
  expect(waiting.stage).toBe("interrupted");
  expect(waiting.diagnostic).toContain("OPENAI_PUZZLER_API_KEY");
  expect(await runAuthorBuild(db)).toBe(false);
  expect(providerRequests).toHaveLength(0);
  const [paused] = await db.select().from(builds).where(eq(builds.id, id));
  expect((await loadBuild(paused!)).progress.codex?.pending).toBe("request");
  process.env.OPENAI_PUZZLER_API_KEY = testEnv.OPENAI_PUZZLER_API_KEY;
  await db.update(builds).set({ leaseExpiresAt: new Date(0) }).where(eq(builds.id, id));
  await run(id);
  expect(await read(id)).toMatchObject({ stage: "cancelled" });
  expect(hosted.messages).toHaveLength(0);
  expect(hosted.closed).toEqual(["idle_session"]);
  await run(id);
  expect(hosted.closed).toHaveLength(1);
});

test("a missing key cannot keep a cancellation alive past the reconciliation window", async () => {
  const { db, create, request, run, read, providerRequests } = await setup();
  const { id } = await create(idea);
  const builds = schema.competitionBuilds;
  const [row] = await db.select().from(builds).where(eq(builds.id, id));
  const { progress } = await loadBuild(row!);
  progress.codex = { id: "old_session", deadline: Date.now() - 120_000, pending: "request", accounted: 0, tokenEstimate: 0 };
  await db.update(builds).set({ checkpoint: await storeJson(progress), stage: "authoring" }).where(eq(builds.id, id));
  await request("/builds/" + id + "/cancel", {});
  delete process.env.OPENAI_PUZZLER_API_KEY;
  await run(id);
  const stopped = await read(id);
  expect(stopped).toMatchObject({ stage: "cancelled", unpricedAttempts: 1 });
  expect(stopped.diagnostic).toContain("Cancellation could not be confirmed");
  expect(await runAuthorBuild(db)).toBe(false);
  expect(providerRequests).toHaveLength(0);
});

test("a Puzzler build repairs a broken draft against its original audit and exports a checked candidate", async () => {
  const { brief } = idea;
  const design = fixtureDesign;
  const audit = fixtureAudit;
  const { entries, sourceFiles } = typedDraft();
  const broken = sourceFiles.map(file => file.path === entries.rules ? { ...file, content: "export const broken = ;" } : file);
  const revised = structuredClone(design);
  revised.rules[0]!.text += " Review this rule before play.";
  const revisionAudit = structuredClone(audit);
  revisionAudit.fixtures[0]!.id = "opening-revised";
  const { db, guest, create, request, run, read, calls, hosted } = await setup([design, audit, revised, revisionAudit],
    [{ entries, sourceFiles: broken }, { entries, sourceFiles }, { entries, sourceFiles }, { entries, sourceFiles }, { entries, sourceFiles }]);
  const input = idea;
  const { id } = await create(input);
  await run(id);
  const result = await read(id);
  expect(result).toMatchObject({ stage: "review_ready", title: design.title, attempt: 2, unpricedAttempts: 0 });
  expect(result.checks?.[0]).toEqual({ id: "opening", rules: ["Take turns in roster order."], steps: ["initialize", "next"] });
  expect(JSON.stringify(result.checks)).not.toContain("test-seed");
  expect(result.estimatedCostUsd).toBeGreaterThan(0);
  expect(result.versionDigest).toBeString();
  expect((await run(id)).status).toBe("review_ready");
  expect(calls).toHaveLength(2);
  for (const call of calls) expect(call.text.format).toMatchObject({ type: "json_schema", strict: true });
  expect(calls[0]!.text.format.schema.properties).toHaveProperty("rules");
  expect(calls[1]!.text.format.schema.properties).toHaveProperty("fixtures");
  expect(hosted.workspaces).toHaveLength(1);
  expect(hosted.workspaces[0]?.brief).toMatchObject({ brief, seatCount: input.seatCount, backgroundId: input.backgroundId,
    outcome: input.outcome, design, examples: audit.examples });
  expect(hosted.workspaces[0]?.files).not.toContain("fixtures.json");
  expect(hosted.messages.map(message => message.session)).toEqual(["session_0", "session_0", "session_0"]);
  expect(hosted.messages[1]?.body).toContain("Independent diagnostic");
  expect(new Set(hosted.messages.map(message => message.key)).size).toBe(3);
  expect(hosted.closed).toEqual(["session_0"]);
  const version = "/versions/" + result.versionDigest;
  expect((await request(version + "/brief", undefined, guest)).status).toBe(403);
  expect(await (await request(version + "/brief")).json()).toEqual({
    brief, backgroundId: input.backgroundId, seatCount: input.seatCount, outcome: input.outcome, rules: design.rules.map(rule => rule.text),
  });
  const archive = parsePortablePackage(new Uint8Array(await (await request(version + "/export")).arrayBuffer()));
  expect(archive.design).toEqual(design);
  expect(archive.fixtures.fixtures).toEqual(audit.fixtures);
  expect(archive.sourceFiles).toEqual(sourceFiles);
  expect(archive.roomAssets?.[0]?.asset.provenance.kind).toBe("generated");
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

test("saved submissions are owner scoped, inspectable and repairable with the original sealed checks", async () => {
  const first = typedDraft("export const broken = ;");
  first.sourceFiles.push({ path: "old.ts", content: "export const old = 1;" });
  const second = typedDraft(typedCounterSource(false)); // compiles but fails the independent scoring check
  second.sourceFiles.push({ path: "new.ts", content: "export const fresh = 1;" });
  const { db, owner, create, request, run, calls, sent, hosted, other, guest, read } =
    await setup([fixtureDesign, fixtureAudit], [first, second, typedDraft(), typedDraft()]);
  const { id } = await create(idea);
  const path = "/builds/" + id + "/checkpoints";
  expect(await (await request(path)).json()).toEqual({ checkpoints: [] });
  expect((await run(id)).status).toBe("needs_revision");
  expect((await request(path, undefined, other)).status).toBe(404);
  expect((await request(path, undefined, guest)).status).toBe(403);
  expect((await request(path + "/1/download", undefined, null)).status).toBe(401);
  expect((await request(path + "/1/download", undefined, other)).status).toBe(404);
  expect((await request(path + "/3")).status).toBe(404);
  expect(await (await request(path)).json()).toMatchObject({ checkpoints: [
    { attempt: 1, changes: { changed: [], removed: [] } },
    { attempt: 2, changes: { added: ["source/new.ts"], changed: ["source/counter.ts"], removed: ["source/old.ts"] } },
  ] });
  const { files } = await (await request(path + "/1")).json() as {files: {path: string; content: string}[]};
  expect(files.map(file => file.path)).toEqual(["package.json", ...first.sourceFiles.map(file => "source/" + file.path)]);
  const download = await request(path + "/1/download");
  expect(download.headers.get("Content-Type")).toBe("application/zip");
  const zipped = unzipSync(new Uint8Array(await download.arrayBuffer()));
  expect(Object.keys(zipped)).toEqual(files.map(file => file.path));
  for (const { path, content } of files) expect(strFromU8(zipped[path]!)).toBe(content);
  const resume = path + "/1/resume";
  const settings = { requestId: "recover", maxBuildAttempts: 1, feedback: "Fix the syntax error." };
  expect((await request(resume, settings, other)).status).toBe(404);
  expect((await request(resume, { ...settings, fixtures: [] })).status).toBe(400);
  expect((await request(resume, { ...settings, maxBuildAttempts: 0 })).status).toBe(400);
  const response = await request(resume, settings);
  expect(response.status).toBe(202);
  const next = await response.json() as Build;
  expect(next.id).not.toBe(id);
  expect(next).toMatchObject({ stage: "authoring", attempt: 0, estimatedCostUsd: 0, resume: { buildId: id, attempt: 1 } });
  expect(await (await request(resume, settings)).json()).toEqual(next);
  expect((await request(path + "/2/resume", settings)).status).toBe(409);
  expect(sent).toHaveLength(2);
  expect((await run(next.id)).status).toBe("review_ready");
  expect((await read(id)).stage).toBe("needs_revision");
  expect((await request("/builds/" + next.id + "/checkpoints/1/resume", settings)).status).toBe(409);
  expect(calls).toHaveLength(2);
  expect(hosted.workspaces).toHaveLength(2);
  expect(hosted.workspaces[1]!.files).toContain("source/old.ts");
  expect(hosted.workspaces[1]!.files).not.toContain("source/new.ts");
  expect(hosted.messages.some(m => m.body.includes(settings.feedback))).toBe(true);
  expect(JSON.stringify(hosted.workspaces[1])).not.toContain(owner);
  const [before, after] = await Promise.all([id, next.id].map(async key => {
    const [row] = await db.select().from(schema.competitionBuilds).where(eq(schema.competitionBuilds.id, key));
    return (await loadBuild(row!)).progress;
  }));
  expect(after?.audit).toEqual(before?.audit);
  expect(after?.design).toEqual(before?.design);
  expect(await db.select().from(schema.games)).toHaveLength(0);
}, 60_000);

test("a new game can use only a released example and gets its source without sealed checks", async () => {
  const { create, run, request, db, hosted, read, calls } =
    await setup([fixtureDesign, fixtureAudit, fixtureDesign, fixtureAudit], [typedDraft(), typedDraft(), typedDraft(), typedDraft()]);
  const build = await create(idea);
  expect((await run(build.id)).status).toBe("review_ready");
  const digest = (await read(build.id)).versionDigest!;
  const next = { ...idea, requestId: "another", referenceVersionDigest: digest };
  expect((await request("/builds", next)).status).toBe(400);
  await db.update(schema.competitionVersions).set({ status: "qualified", qualification: await storeJson({fixture: true}) })
    .where(eq(schema.competitionVersions.digest, digest));
  expect((await request("/builds", { ...next, baseVersionDigest: digest })).status).toBe(400);
  const example = await create(next);
  expect(example.referenceVersionDigest).toBe(digest);
  expect((await run(example.id)).status).toBe("review_ready");
  expect(hosted.workspaces[1]!.files.filter(file => file.startsWith("reference/")).sort()).toEqual([
    "reference/package.json", ...typedDraft().sourceFiles.map(file => "reference/source/" + file.path),
  ]);
  expect(hosted.workspaces[1]!.files).not.toContain("package.json");
  expect(hosted.workspaces[1]!.instructions).toContain("reference/");
  expect(JSON.stringify(calls.slice(2))).not.toContain(digest);
  expect((await read(example.id)).versionDigest).not.toBe(digest);
}, 60_000);

test("4-role OpenAI 6+ builder routes via Option B sessions.update, runs critics, tracks per-phase costs, and supports room regen", async () => {
  const selectedModels = {
    planning: "openai:gpt-6.1-terra",
    engine: "openai:gpt-6.2-astra",
    rendering: "openai:gpt-6.3-astra",
    validator: "openai:gpt-6.2-sol",
  };
  const engineDraft = typedDraft();
  const polishedDraft = {
    ...engineDraft,
    sourceFiles: engineDraft.sourceFiles.map(file =>
      file.path === engineDraft.entries.presentation
        ? { ...file, content: file.content + "\n// polished presentation" }
        : file,
    ),
  };
  const polishedDraftV2 = {
    ...engineDraft,
    sourceFiles: engineDraft.sourceFiles.map(file =>
      file.path === engineDraft.entries.presentation
        ? { ...file, content: file.content + "\n// polished presentation v2 (higher header contrast)" }
        : file,
    ),
  };
  const { create, run, request, read, calls, criticCalls, sessionUpdates, imageEdits, providerRequests } = await setup(
    [fixtureDesign, fixtureAudit],
    [engineDraft, polishedDraft, polishedDraftV2],
    {
      criticAnswers: [
        { verdict: "approved", findings: [], repairInstructions: "" },
        { verdict: "needs_polish", findings: ["Increase contrast on header."], repairInstructions: "Adjust title formatting in presentation.ts." },
        { verdict: "approved", findings: [], repairInstructions: "" },
      ],
    },
  );

  // Builder models endpoint exposes only OpenAI 6+ tier models
  const modelsResp = await request("/builder-models");
  expect(modelsResp.status).toBe(200);
  const { models, defaults } = await modelsResp.json() as {
    models: Array<{ catalogId: string; modelId: string; providerProfileId: string }>;
    defaults: typeof selectedModels;
  };
  expect(models.length).toBeGreaterThanOrEqual(4);
  for (const m of models) {
    expect(m.providerProfileId).toBe("openai");
    expect(m.modelId).toMatch(/^gpt-(?:[6-9]|\d{2,})(?:\.|-|$)/);
  }
  expect(defaults.rendering).toBe("openai:gpt-6.3-astra");

  // Non-OpenAI or < gpt-6 models are rejected with 400
  expect((await request("/builds", { ...idea, requestId: "bad-tier", models: { ...selectedModels, engine: "openai:gpt-5-mini" } })).status).toBe(400);
  expect((await request("/builds", { ...idea, requestId: "bad-prov", models: { ...selectedModels, planning: "anthropic:claude-haiku-5-5" } })).status).toBe(400);

  const created = await create({ ...idea, requestId: "multi-role", models: selectedModels });
  expect(created.models).toEqual(selectedModels);
  expect((await run(created.id)).status).toBe("review_ready");

  // Verify 4-role model routing
  expect(calls.map(c => c.model)).toEqual(["gpt-6.1-terra", "gpt-6.1-terra"]);
  expect(sessionUpdates).toHaveLength(1);
  expect(sessionUpdates[0]!.body).toEqual({
    agent: { model: "gpt-6.3-astra", reasoning: { effort: "medium" } },
  });
  expect(criticCalls).toHaveLength(3);
  expect(criticCalls.every(c => c.model === "gpt-6.2-sol")).toBe(true);
  expect(imageEdits.length).toBeGreaterThanOrEqual(1);
  expect(imageEdits[0]!.prompt).toContain("empty wide room, zero people");

  // Verify itemized per-phase cost breakdown & generated rooms
  const finished = await read(created.id);
  expect(finished.models).toEqual(selectedModels);
  expect(finished.rooms?.[0]).toMatchObject({ id: "main_arena", provenance: { kind: "generated" } });
  const phases = new Set((finished.costBreakdown ?? []).map(entry => entry.phase));
  expect(phases.has("planning")).toBe(true);
  expect(phases.has("audit")).toBe(true);
  expect(phases.has("room_backgrounds")).toBe(true);
  expect(phases.has("engine")).toBe(true);
  expect(phases.has("engine_critic")).toBe(true);
  expect(phases.has("rendering")).toBe(true);
  expect(phases.has("visual_critic")).toBe(true);

  // Operator room regeneration endpoint works without altering version digest/rules
  const regenResp = await request(`/versions/${finished.versionDigest}/regenerate-rooms`, {});
  expect(regenResp.status).toBe(200);
  const regen = await regenResp.json() as { versionDigest: string; rooms: Array<{ id: string; provenance: { kind: string } }> };
  expect(regen.versionDigest).toBe(finished.versionDigest!);
  expect(regen.rooms[0]?.id).toBe("main_arena");
  expect(regen.rooms[0]?.provenance.kind).toBe("generated");
  expect(providerRequests.filter(req => !req.hasExpectedAuth)).toEqual([]);
}, 90_000);

test("rendering phase enforces bounded MAX_RENDER_ATTEMPTS and stops on repeated empty submissions", async () => {
  const { create, run, read, hosted } = await setup(
    [fixtureDesign, fixtureAudit],
    // Turn 1 (engine) submits a valid draft -> Gate 1 passes -> Rendering turns 1, 2, 3 submit no draft (undefined)
    [typedDraft()],
  );
  const { id } = await create({ ...idea, requestId: "bounded-render", maxBuildAttempts: 1 });
  expect((await run(id)).status).toBe("needs_revision");
  const stopped = await read(id);
  expect(stopped.stage).toBe("needs_revision");
  expect(stopped.authoringPhase).toBe("rendering");
  expect(stopped.diagnostic).toContain("No fresh outputs/draft.json");
  // Exactly 1 engine turn + 3 bounded rendering attempts = 4 total hosted messages
  expect(hosted.messages).toHaveLength(4);
}, 60_000);
