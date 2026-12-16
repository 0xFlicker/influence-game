import { loadPayloads } from "../services/payload-storage.js";
import onomaverse from "../data/onomaverse-v2026.10.json";
import { beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { ChatCompletion } from "openai/resources/chat/completions";
import { Hono } from "hono";
import { APIConnectionTimeoutError } from "openai";
import { FAILURE_HEADER, REQUEST_ID_HEADER, uuid } from "@influence/engine/operational-errors";
import { requestDiagnostics } from "../middleware/request-diagnostics.js";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import type { TextProviderAttempt } from "../services/text-provider-attempts.js";
import { runAnonymousText, readAnonymousAllowance } from "../services/anonymous-text-usage.js";
import { decodeAnonymousCreationTurn, type AnonymousCreationTurn } from "../services/anonymous-agent-creation.js";
import { createAnonymousAgentCreationRoutes } from "../routes/anonymous-agent-creation.js";
import { createAgentProfileRoutes } from "../routes/agent-profiles.js";
import {
  ANONYMOUS_CREATION_TURNSTILE_ACTION,
  mintSignedSignupProof,
  verifyAnonymousCreationHuman,
} from "../services/signup-admission.js";

const acceptAnyTurnstile = async (token: string) =>
  createHash("sha256").update(token).digest("hex");

const profile = { name: "Mira Vale", gender: "female", personaKey: "diplomat", backstory: "A former envoy.",
  personality: "Patient, warm, and suspicious of easy promises.", strategyStyle: "Build trust, at the risk of waiting too long.",
  performanceInstructions: "Quiet gestures.", visualDesign: "A blue coat.", werewolfStrategyStyle: "Test claims as village; bluff consistently as wolf.", introQuips: ["Trust takes time.", "I keep receipts.", "We can talk."] };
const turn = { reply: "Mira builds trust, but may hesitate to act. Does she feel right?", profile: { ...profile, gender: "female" as const } };
const naming = { shortlist: [profile.name], userText: [] };
const encodedProfile = { ...profile, name: { source: "shortlist", value: profile.name } };
const response: ChatCompletion = { id: "preview-response", object: "chat.completion", created: 0, model: "gpt-5.6-luna", choices: [],
  usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } };

describe("Anonymous preview pool", () => {
  let db: DrizzleDB;
  beforeEach(async () => { db = await setupTestDB(); process.env.JWT_SECRET = "anonymous-preview-test-secret"; });
  const input = (visitorHash = randomUUID()) => ({ visitorHash, requestKey: randomUUID(), model: "test", payload: { idea: "diplomat" } });
  const reopenMinute = () => db.execute(sql`UPDATE anonymous_text_operations SET created_at = clock_timestamp() - interval '61 seconds'`);

  test("racing visitors share one global slot; denial does not spend the loser's message", async () => {
    let calls = 0;
    const visitors = [input(), input()];
    const results = await Promise.allSettled(visitors.map(value => runAnonymousText(db, value, async attempt => {
      calls++; await attempt(async () => response); return turn;
    })));
    expect(calls).toBe(1);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const loser = results.findIndex(result => result.status === "rejected");
    const denied = results[loser];
    expect(denied?.status === "rejected" && denied.reason).toMatchObject({ code: "anonymous_pool_busy", status: 429 });
    expect(await readAnonymousAllowance(db, visitors[loser]!.visitorHash)).toEqual({ used: false });
    await reopenMinute();
    await runAnonymousText(db, visitors[loser]!, async () => turn);
    expect(await loadPayloads(db.select().from(schema.anonymousTextOperations))).toHaveLength(2);
  });

  test("response-loss replay is free; a second request requires signup even after the minute", async () => {
    const value = input(); let calls = 0;
    const run = async (attempt: TextProviderAttempt) => { calls++; await attempt(async () => response); return turn; };
    expect(await runAnonymousText(db, value, run)).toEqual(turn);
    expect(await runAnonymousText(db, value, run)).toEqual(turn);
    expect(calls).toBe(1);
    await expect(runAnonymousText(db, { ...value, payload: { idea: "changed" } }, run)).rejects.toMatchObject({ code: "request_conflict" });
    await reopenMinute();
    await expect(runAnonymousText(db, { ...value, requestKey: randomUUID() }, run)).rejects.toMatchObject({ code: "anonymous_signup_required", status: 403 });
    const [operation] = await loadPayloads(db.select().from(schema.anonymousTextOperations));
    expect(operation).toMatchObject({ state: "succeeded", promptTokens: 20, completionTokens: 10, providerRequestId: response.id });
    expect(operation!.estimatedCostMicrousd).not.toBeNull();
  });

  test("malformed output is not accepted, retains cost evidence, and can be retried after the minute", async () => {
    const value = input();
    await expect(runAnonymousText(db, value, async attempt => {
      await attempt(async () => response); return decodeAnonymousCreationTurn("{}", naming);
    })).rejects.toThrow("Invalid House preview fields");
    expect(await readAnonymousAllowance(db, value.visitorHash)).toEqual({ used: false });
    const [operation] = await loadPayloads(db.select().from(schema.anonymousTextOperations));
    expect(operation).toMatchObject({ state: "failed", result: null, promptTokens: 20 });
    await reopenMinute();
    expect(await runAnonymousText(db, { ...value, requestKey: randomUUID() }, async () => turn)).toEqual(turn);
  });

  test("unknown transport outcome reserves the visitor's message and cannot dispatch again", async () => {
    const value = input();
    await expect(runAnonymousText(db, value, attempt => attempt(async () => { throw new Error("connection lost"); }))).rejects.toThrow("connection lost");
    expect(await readAnonymousAllowance(db, value.visitorHash)).toEqual({ used: true });
    await reopenMinute();
    await expect(runAnonymousText(db, { ...value, requestKey: randomUUID() }, async () => turn)).rejects.toMatchObject({ code: "anonymous_signup_required" });
    expect((await loadPayloads(db.select().from(schema.anonymousTextOperations)))[0]!.state).toBe("uncertain");
  });

  test("public session, cookie replay and admission errors work without a user row; private writes remain gated", async () => {
    let calls = 0;
    const app = new Hono().route("/", createAnonymousAgentCreationRoutes(db, async (_body, _signal, attempt) => {
      calls++; await attempt(async () => response); return structuredClone(turn) as AnonymousCreationTurn;
    }, { verifyAnonymousHuman: acceptAnyTurnstile })).route("/", createAgentProfileRoutes(db));
    const status = await app.request("/api/agent-profiles/anonymous");
    expect(await status.json()).toEqual({ used: false });
    expect(status.headers.get("Cache-Control")).toBe("private, no-store");
    const cookie = status.headers.get("Set-Cookie")!;
    expect(cookie).toContain("HttpOnly"); expect(cookie).toContain("SameSite=Lax");
    // Unauthenticated GET to an agent ID still requires auth while /anonymous stays public.
    expect((await app.request(`/api/agent-profiles/${randomUUID()}`)).status).toBe(401);
    const key = randomUUID();
    const headers = { "Content-Type": "application/json", "Idempotency-Key": key, Cookie: cookie.split(";")[0]! };
    const makeBody = (turnstileToken: string) => JSON.stringify({ message: "A quiet diplomat", creationTraitIds: [], turnstileToken });
    const request = (requestHeaders = headers, token = "valid-turnstile-token") =>
      app.request("/api/agent-profiles/anonymous", { method: "POST", headers: requestHeaders, body: makeBody(token) });
    // Missing Turnstile token is rejected with 403 before invoking the LLM.
    expect((await app.request("/api/agent-profiles/anonymous", {
      method: "POST",
      headers,
      body: JSON.stringify({ message: "A quiet diplomat", creationTraitIds: [] }),
    })).status).toBe(403);
    expect(calls).toBe(0);
    expect((await request()).status).toBe(200); expect((await request()).status).toBe(200); expect(calls).toBe(1);
    expect((await db.select().from(schema.users))).toHaveLength(0);
    expect(await (await app.request("/api/agent-profiles/anonymous", { headers })).json()).toEqual({ used: true });
    const exhausted = await request({ ...headers, "Idempotency-Key": randomUUID() }, "fresh-turnstile-2");
    expect(exhausted.status).toBe(403); expect(await exhausted.json()).toMatchObject({ code: "anonymous_signup_required" });
    const busy = await request({ ...headers, Cookie: "", "Idempotency-Key": randomUUID() }, "fresh-turnstile-3");
    expect(busy.status).toBe(429); expect(Number(busy.headers.get("Retry-After"))).toBeGreaterThan(0);
    for (const path of ["/api/agent-profiles/generate", "/api/agent-profiles/creation-assistant", "/api/agent-profiles/visual-reference", "/api/agent-profiles"]) {
      expect((await app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status).toBe(401);
    }
  });

  test("anonymous warm endpoint verifies Turnstile, wakes DB asynchronously, mints single-use hap1 proof, and rejects replay or signup proofs", async () => {
    let wakeCalls = 0;
    let dbState: "warm" | "cold" = "cold";
    let llmCalls = 0;
    const app = createAnonymousAgentCreationRoutes(db, async (_body, _signal, attempt) => {
      llmCalls++;
      await attempt(async () => response);
      return structuredClone(turn) as AnonymousCreationTurn;
    }, {
      verifyAnonymousHuman: acceptAnyTurnstile,
      getDatabaseWakeStatus: () => ({ db: dbState }),
      ensureDatabaseReady: async () => {
        wakeCalls++;
        dbState = "warm";
        return "woken";
      },
    });

    // Rejects missing Turnstile token without waking DB.
    const unverified = await app.request("/api/agent-profiles/anonymous", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ message: "A quiet diplomat", creationTraitIds: [] }),
    });
    expect(unverified.status).toBe(403);
    expect(await unverified.json()).toMatchObject({ code: "human_verification_required" });
    expect(wakeCalls).toBe(0);

    // Rejects a signup proof (`hsp1.`) substituted into anonymous creation.
    const signupProof = mintSignedSignupProof(createHash("sha256").update("signup-only").digest("hex"));
    const swapped = await app.request("/api/agent-profiles/anonymous", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ message: "A quiet diplomat", creationTraitIds: [], turnstileToken: signupProof }),
    });
    expect(swapped.status).toBe(403);
    expect(await swapped.json()).toMatchObject({ code: "human_verification_required" });
    expect(wakeCalls).toBe(0);

    // Warm verifies Turnstile, kicks off DB wake, and mints `hap1.` proof.
    const warmRes = await app.request("/api/agent-profiles/anonymous/warm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnstileToken: "fresh-widget-token" }),
    });
    expect(warmRes.status).toBe(200);
    const warmBody = await warmRes.json() as { verified: boolean; anonymousProof: string; db: string };
    expect(warmBody.verified).toBe(true);
    expect(warmBody.anonymousProof.startsWith("hap1.")).toBe(true);
    expect(warmBody.db).toBe("waking");
    expect(wakeCalls).toBe(1);

    // Warmed proof admits the first anonymous preview.
    const first = await app.request("/api/agent-profiles/anonymous", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ message: "A quiet diplomat", creationTraitIds: [], turnstileToken: warmBody.anonymousProof }),
    });
    expect(first.status).toBe(200);
    expect(llmCalls).toBe(1);

    // Replaying the same `hap1.` proof from another visitor after the minute cooldown is rejected.
    await reopenMinute();
    const replay = await app.request("/api/agent-profiles/anonymous", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ message: "Another character", creationTraitIds: [], turnstileToken: warmBody.anonymousProof }),
    });
    expect(replay.status).toBe(403);
    expect(await replay.json()).toMatchObject({ code: "human_verification_required" });
    expect(llmCalls).toBe(1);
  });

  test("pre-verification rate limit ignores malformed probes, isolates CloudFront viewers, and bounds aggregate ingress despite forwarding-header rotation", async () => {
    let verifyCalls = 0;
    const app = createAnonymousAgentCreationRoutes(db, async () => structuredClone(turn) as AnonymousCreationTurn, {
      verifyAnonymousHuman: async () => {
        verifyCalls++;
        throw new Error("should reject before hitting verifier once limited");
      },
    });
    // Malformed /warm probes must be rejected (400/403) without consuming verification quota.
    for (let i = 0; i < 20; i++) {
      const bad = await app.request(
        "/api/agent-profiles/anonymous/warm",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "cloudfront-viewer-address": "203.0.113.5:41000",
          },
          body: JSON.stringify({ wrong: "shape" }),
        },
        { clientAddress: "127.0.0.1" },
      );
      expect(bad.status).toBe(400);
    }
    expect(verifyCalls).toBe(0);

    // Per-viewer CloudFront limit caps a single viewer at 10/min without blocking another viewer on the same ingress.
    for (let i = 0; i < 10; i++) {
      await app.request(
        "/api/agent-profiles/anonymous/warm",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "cloudfront-viewer-address": "203.0.113.5:41000",
          },
          body: JSON.stringify({ turnstileToken: `viewer1-${randomUUID()}` }),
        },
        { clientAddress: "127.0.0.1" },
      );
    }
    expect(verifyCalls).toBe(10);
    const viewer1Limited = await app.request(
      "/api/agent-profiles/anonymous/warm",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "cloudfront-viewer-address": "203.0.113.5:41000",
        },
        body: JSON.stringify({ turnstileToken: `viewer1-extra-${randomUUID()}` }),
      },
      { clientAddress: "127.0.0.1" },
    );
    expect(viewer1Limited.status).toBe(429);
    expect(verifyCalls).toBe(10);

    // A second legitimate viewer on the same ingress is unaffected by viewer 1's cap.
    const viewer2 = await app.request(
      "/api/agent-profiles/anonymous/warm",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "cloudfront-viewer-address": "203.0.113.99:52000",
        },
        body: JSON.stringify({ turnstileToken: `viewer2-${randomUUID()}` }),
      },
      { clientAddress: "127.0.0.1" },
    );
    expect(viewer2.status).toBe(502);
    expect(verifyCalls).toBe(11);

    // Rotating caller-controlled forwarding headers cannot bypass the 600/min aggregate ingress circuit breaker.
    const sendRaw = (i: number) =>
      app.request(
        "/api/agent-profiles/anonymous",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": randomUUID(),
            "cf-connecting-ip": `198.51.100.${i % 250}`,
            "x-forwarded-for": `203.0.113.${i % 250}`,
          },
          body: JSON.stringify({
            message: "A quiet diplomat",
            creationTraitIds: [],
            turnstileToken: `raw-${randomUUID()}`,
          }),
        },
        { clientAddress: "127.0.0.1" },
      );
    for (let i = 0; i < 589; i++) {
      await sendRaw(i);
    }
    expect(verifyCalls).toBe(600);
    const limitedRaw = await sendRaw(999);
    expect(limitedRaw.status).toBe(429);
    expect(Number(limitedRaw.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await limitedRaw.json()).toMatchObject({ code: "rate_limited" });
    expect(verifyCalls).toBe(600);
  });

  test("verifyAnonymousCreationHuman checks action house_anonymous_create and hostname against siteverify", async () => {
    const prevSecret = process.env.TURNSTILE_SECRET_KEY;
    const prevWebUrl = process.env.WEB_BASE_URL;
    const originalFetch = globalThis.fetch;
    process.env.TURNSTILE_SECRET_KEY = "fixture-secret";
    process.env.WEB_BASE_URL = "https://thehouse.game";
    try {
      globalThis.fetch = Object.assign(
        async () => Response.json({ success: true, hostname: "thehouse.game", action: ANONYMOUS_CREATION_TURNSTILE_ACTION }),
        { preconnect: originalFetch.preconnect },
      );
      expect(await verifyAnonymousCreationHuman("tok-1")).toBe(createHash("sha256").update("tok-1").digest("hex"));

      // Wrong action (signup token) must be rejected.
      globalThis.fetch = Object.assign(
        async () => Response.json({ success: true, hostname: "thehouse.game", action: "house_signup" }),
        { preconnect: originalFetch.preconnect },
      );
      await expect(verifyAnonymousCreationHuman("tok-2")).rejects.toMatchObject({ code: "SIGNUP_VERIFICATION_REQUIRED" });

      // Wrong hostname must be rejected.
      globalThis.fetch = Object.assign(
        async () => Response.json({ success: true, hostname: "evil.example", action: ANONYMOUS_CREATION_TURNSTILE_ACTION }),
        { preconnect: originalFetch.preconnect },
      );
      await expect(verifyAnonymousCreationHuman("tok-3")).rejects.toMatchObject({ code: "SIGNUP_VERIFICATION_REQUIRED" });
    } finally {
      globalThis.fetch = originalFetch;
      if (prevSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
      else process.env.TURNSTILE_SECRET_KEY = prevSecret;
      if (prevWebUrl === undefined) delete process.env.WEB_BASE_URL;
      else process.env.WEB_BASE_URL = prevWebUrl;
    }
  });

  test("a malformed signed cookie is replaced without leaking it or failing session initialization", async () => {
    const app = createAnonymousAgentCreationRoutes(db, async () => turn);
    const status = await app.request("/api/agent-profiles/anonymous", {
      headers: { Cookie: "house_preview=invalid%ZZ." + "!".repeat(43) + "=" },
    });
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ used: false });
    expect(status.headers.get("Set-Cookie")).toContain("HttpOnly");
    expect(status.headers.get("Set-Cookie")).not.toContain("invalid");
  });

  test("the real preview handler requests an eight-name enum and rejects a name outside it", async () => {
    const app = createAnonymousAgentCreationRoutes(db, undefined, { verifyAnonymousHuman: acceptAnyTurnstile });
    const originalFetch = globalThis.fetch, originalKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "provider-free";
    let offeredNames: string[] = [];
    let returnOutsideName = false;
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input.toString(), init);
      const body = await request.json() as {
        response_format: { json_schema: { name: string; strict: boolean; schema: { properties: { profile: { anyOf: [{
          properties: { name: { anyOf: [{ properties: { value: { enum: string[] } } }] } };
        }] } } } } };
      };
      if (body.response_format.json_schema.name === "agent_naming_cues") {
        expect(body.response_format.json_schema.strict).toBe(true);
        return Response.json({ ...response, id: "preview-cues", choices: [{ index: 0, finish_reason: "stop", message: {
          role: "assistant", content: JSON.stringify({ cues: [{ country: "PL", quote: "Polish-speaking family" }] }),
        } }] });
      }
      const profileSchema = body.response_format.json_schema.schema.properties.profile.anyOf[0];
      offeredNames = profileSchema.properties.name.anyOf[0].properties.value.enum;
      const name = { source: "shortlist", value: returnOutsideName ? "First9 Last9" : offeredNames[0] };
      return Response.json({ ...response, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant",
        content: JSON.stringify({ ...turn, profile: { ...profile, name } }) } }] });
    }, { preconnect: originalFetch.preconnect });
    const preview = () => app.request("/api/agent-profiles/anonymous", {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ message: "A quiet diplomat raised in a Polish-speaking family", creationTraitIds: [], turnstileToken: randomUUID() }),
    });
    try {
      const valid = await preview();
      expect(valid.status).toBe(200);
      expect(offeredNames).toHaveLength(8);
      const polishPool = onomaverse.find(pool => pool.country === "PL")!;
      expect(offeredNames.filter(candidate => polishPool.givenNames.some(given =>
        candidate.startsWith(given + " ") && polishPool.surnames.includes(candidate.slice(given.length + 1)),
      )).length).toBeGreaterThanOrEqual(6);
      expect(await valid.json()).toMatchObject({ profile: { name: offeredNames[0] } });
      const [operation] = await loadPayloads(db.select().from(schema.anonymousTextOperations));
      expect(operation).toMatchObject({ state: "succeeded", promptTokens: 40, completionTokens: 20, providerRequestId: response.id });
      await reopenMinute();
      returnOutsideName = true;
      expect((await preview()).status).toBe(502);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalKey;
    }
  });

  test("the anonymous route returns controlled diagnostics for an observed upstream timeout", async () => {
    const app = new Hono().use("*", requestDiagnostics).route("/", createAnonymousAgentCreationRoutes(db, async () => {
      throw new APIConnectionTimeoutError({ message: "private provider detail" });
    }, { verifyAnonymousHuman: acceptAnyTurnstile }));
    const result = await app.request("/api/agent-profiles/anonymous", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ message: "A quiet diplomat", creationTraitIds: [], turnstileToken: "timeout-tok" }),
    });
    expect(result.status).toBe(502);
    expect(result.headers.get(FAILURE_HEADER)).toBe("upstream_timeout");
    expect(uuid(result.headers.get(REQUEST_ID_HEADER))).toBeDefined();
    expect(await result.text()).not.toContain("private provider detail");
  });

  test("oversized requests and reference/refinement fields cannot enter the pool", async () => {
    const app = createAnonymousAgentCreationRoutes(db, async () => turn);
    for (const body of [{ message: "x".repeat(2001), creationTraitIds: [] }, { message: "hello", creationTraitIds: ["unknown"] },
      { message: "hello", creationTraitIds: [], fullBodyReferenceUrl: "https://example.test" }]) {
      expect((await app.request("/api/agent-profiles/anonymous", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() }, body: JSON.stringify(body) })).status).toBe(400);
    }
    expect(await loadPayloads(db.select().from(schema.anonymousTextOperations))).toHaveLength(0);
  });
});

describe("strict House preview output", () => {
  test("a game question can be answered without inventing a character", () => {
    expect(decodeAnonymousCreationTurn(JSON.stringify({ reply: "Empowerment is not immunity. Would you seek it?", profile: null }), naming).profile).toBeNull();
  });
  test.each(["not JSON", "{}", "```json\n{}\n```", 'Here is {"profile":null}', JSON.stringify({ reply: "", profile: null }),
    JSON.stringify({ reply: "Hi", profile: null, command: "generate_image" }), JSON.stringify({ reply: "Hi" }),
    JSON.stringify({ reply: "Hi", profile: {} }), JSON.stringify({ reply: "Hi", profile: { ...encodedProfile, gender: "unknown" } }),
    JSON.stringify({ reply: "Hi", profile: { ...encodedProfile, visualDesign: undefined } })])("rejects malformed preview: %s", content => {
    expect(() => decodeAnonymousCreationTurn(content, naming)).toThrow();
  });
});
