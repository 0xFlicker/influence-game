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
import {
  decodeAnonymousCreationTurn,
  decodeAnonymousVisualDesign,
  type AnonymousCreationTurn,
} from "../services/anonymous-agent-creation.js";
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

  test("global rate cap bounds bursts while allowing normal concurrent visitors; denial does not spend the loser's messages", async () => {
    const prevLimit = process.env.ANONYMOUS_PREVIEW_GLOBAL_LIMIT_PER_MIN;
    process.env.ANONYMOUS_PREVIEW_GLOBAL_LIMIT_PER_MIN = "2";
    try {
      let calls = 0;
      const visitors = [input(), input(), input()];
      const results = await Promise.allSettled(visitors.map(value => runAnonymousText(db, value, async attempt => {
        calls++; await attempt(async () => response); return turn;
      })));
      expect(calls).toBe(2);
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(2);
      const loser = results.findIndex(result => result.status === "rejected");
      const denied = results[loser];
      expect(denied?.status === "rejected" && denied.reason).toMatchObject({ code: "anonymous_pool_busy", status: 429 });
      expect(await readAnonymousAllowance(db, visitors[loser]!.visitorHash)).toEqual({ used: false, count: 0, limit: 3, remaining: 3 });
      await reopenMinute();
      await runAnonymousText(db, visitors[loser]!, async () => turn);
      expect(await loadPayloads(db.select().from(schema.anonymousTextOperations))).toHaveLength(3);
    } finally {
      if (prevLimit === undefined) delete process.env.ANONYMOUS_PREVIEW_GLOBAL_LIMIT_PER_MIN;
      else process.env.ANONYMOUS_PREVIEW_GLOBAL_LIMIT_PER_MIN = prevLimit;
    }
  });

  test("response-loss replay is free; 3 free turns are allowed and the 4th requires signup", async () => {
    const value = input(); let calls = 0;
    const run = async (attempt: TextProviderAttempt) => { calls++; await attempt(async () => response); return turn; };
    expect(await runAnonymousText(db, value, run)).toEqual(turn);
    expect(await runAnonymousText(db, value, run)).toEqual(turn);
    expect(calls).toBe(1);
    await expect(runAnonymousText(db, { ...value, payload: { idea: "changed" } }, run)).rejects.toMatchObject({ code: "request_conflict" });
    // Turns 2 and 3 succeed within the 3-turn rolling allowance.
    expect(await runAnonymousText(db, { ...value, requestKey: randomUUID(), payload: { idea: "turn-2" } }, run)).toEqual(turn);
    expect(await runAnonymousText(db, { ...value, requestKey: randomUUID(), payload: { idea: "turn-3" } }, run)).toEqual(turn);
    expect(calls).toBe(3);
    expect(await readAnonymousAllowance(db, value.visitorHash)).toEqual({ used: true, count: 3, limit: 3, remaining: 0 });
    // Turn 4 requires signup even after the minute window reopens.
    await reopenMinute();
    await expect(runAnonymousText(db, { ...value, requestKey: randomUUID(), payload: { idea: "turn-4" } }, run)).rejects.toMatchObject({ code: "anonymous_signup_required", status: 403 });
    const operations = await loadPayloads(db.select().from(schema.anonymousTextOperations));
    expect(operations[0]).toMatchObject({ state: "succeeded", promptTokens: 20, completionTokens: 10, providerRequestId: response.id });
    expect(operations[0]!.estimatedCostMicrousd).not.toBeNull();
  });

  test("malformed output is not accepted, retains cost evidence, and does not consume a turn", async () => {
    const value = input();
    await expect(runAnonymousText(db, value, async attempt => {
      await attempt(async () => response); return decodeAnonymousCreationTurn("{}", naming);
    })).rejects.toThrow("Invalid House preview fields");
    expect(await readAnonymousAllowance(db, value.visitorHash)).toEqual({ used: false, count: 0, limit: 3, remaining: 3 });
    const [operation] = await loadPayloads(db.select().from(schema.anonymousTextOperations));
    expect(operation).toMatchObject({ state: "failed", result: null, promptTokens: 20 });
    await reopenMinute();
    expect(await runAnonymousText(db, { ...value, requestKey: randomUUID() }, async () => turn)).toEqual(turn);
  });

  test("unknown transport outcome consumes one turn slot and records uncertain state", async () => {
    const value = input();
    await expect(runAnonymousText(db, value, attempt => attempt(async () => { throw new Error("connection lost"); }))).rejects.toThrow("connection lost");
    expect(await readAnonymousAllowance(db, value.visitorHash)).toEqual({ used: false, count: 1, limit: 3, remaining: 2 });
    expect((await loadPayloads(db.select().from(schema.anonymousTextOperations)))[0]!.state).toBe("uncertain");
  });

  test("public session, 3-turn rolling cookie, 20-min human session, and admission errors work without a user row; private writes remain gated", async () => {
    const prevLimit = process.env.ANONYMOUS_PREVIEW_GLOBAL_LIMIT_PER_MIN;
    process.env.ANONYMOUS_PREVIEW_GLOBAL_LIMIT_PER_MIN = "3";
    try {
      let calls = 0;
      const app = new Hono().route("/", createAnonymousAgentCreationRoutes(db, async (_body, _signal, attempt) => {
        calls++; await attempt(async () => response); return structuredClone(turn) as AnonymousCreationTurn;
      }, { verifyAnonymousHuman: acceptAnyTurnstile })).route("/", createAgentProfileRoutes(db));
      const status = await app.request("/api/agent-profiles/anonymous");
      expect(await status.json()).toEqual({ used: false, count: 0, limit: 3, remaining: 3, humanSessionValid: false });
      expect(status.headers.get("Cache-Control")).toBe("private, no-store");
      const setCookies = status.headers.getSetCookie?.() ?? [status.headers.get("Set-Cookie")!];
      const visitorCookie = setCookies.find(c => c.startsWith("house_preview="))!;
      expect(visitorCookie).toContain("HttpOnly"); expect(visitorCookie).toContain("SameSite=Lax");
      expect(visitorCookie).toContain("Max-Age=2592000");
      // Unauthenticated GET to an agent ID still requires auth while /anonymous stays public.
      expect((await app.request(`/api/agent-profiles/${randomUUID()}`)).status).toBe(401);
      const key = randomUUID();
      const headers = { "Content-Type": "application/json", "Idempotency-Key": key, Cookie: visitorCookie.split(";")[0]! };
      const makeBody = (turnstileToken?: string, message = "A quiet diplomat") =>
        JSON.stringify({ message, creationTraitIds: [], ...(turnstileToken ? { turnstileToken } : {}) });
      // Missing Turnstile token and no human session cookie is rejected with 403 before invoking the LLM.
      expect((await app.request("/api/agent-profiles/anonymous", {
        method: "POST",
        headers,
        body: makeBody(),
      })).status).toBe(403);
      expect(calls).toBe(0);
      // Turn 1 with fresh Turnstile token succeeds, replays freely, and promotes to 20-min human session cookie.
      const first = await app.request("/api/agent-profiles/anonymous", { method: "POST", headers, body: makeBody("valid-turnstile-token") });
      expect(first.status).toBe(200);
      const firstCookies = first.headers.getSetCookie?.() ?? [];
      const humanCookie = firstCookies.find(c => c.startsWith("house_human_session="))?.split(";")[0]!;
      expect(humanCookie).toBeTruthy();
      expect((await app.request("/api/agent-profiles/anonymous", { method: "POST", headers, body: makeBody("valid-turnstile-token") })).status).toBe(200);
      expect(calls).toBe(1);
      expect((await db.select().from(schema.users))).toHaveLength(0);
      const authedCookies = `${visitorCookie.split(";")[0]!}; ${humanCookie}`;
      expect(await (await app.request("/api/agent-profiles/anonymous", { headers: { Cookie: authedCookies } })).json()).toEqual({
        used: false, count: 1, limit: 3, remaining: 2, humanSessionValid: true,
      });
      // Turns 2 and 3 work seamlessly with just the 20-min human session cookie (no second Turnstile token).
      const second = await app.request("/api/agent-profiles/anonymous", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID(), Cookie: authedCookies },
        body: makeBody(undefined, "Make her sharper"),
      });
      expect(second.status).toBe(200);
      const third = await app.request("/api/agent-profiles/anonymous", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID(), Cookie: authedCookies },
        body: makeBody(undefined, "Give her a tell"),
      });
      expect(third.status).toBe(200);
      expect(calls).toBe(3);
      expect(await (await app.request("/api/agent-profiles/anonymous", { headers: { Cookie: authedCookies } })).json()).toEqual({
        used: true, count: 3, limit: 3, remaining: 0, humanSessionValid: true,
      });
      // Turn 4 is rejected with anonymous_signup_required.
      const exhausted = await app.request("/api/agent-profiles/anonymous", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID(), Cookie: authedCookies },
        body: makeBody(undefined, "One more tweak"),
      });
      expect(exhausted.status).toBe(403); expect(await exhausted.json()).toMatchObject({ code: "anonymous_signup_required" });
      // Another visitor hits the global per-minute cap (set to 3 in this test).
      const busy = await app.request("/api/agent-profiles/anonymous", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
        body: makeBody("fresh-turnstile-other-visitor"),
      });
      expect(busy.status).toBe(429); expect(Number(busy.headers.get("Retry-After"))).toBeGreaterThan(0);
      for (const path of ["/api/agent-profiles/generate", "/api/agent-profiles/creation-assistant", "/api/agent-profiles/visual-reference", "/api/agent-profiles"]) {
        expect((await app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status).toBe(401);
      }
    } finally {
      if (prevLimit === undefined) delete process.env.ANONYMOUS_PREVIEW_GLOBAL_LIMIT_PER_MIN;
      else process.env.ANONYMOUS_PREVIEW_GLOBAL_LIMIT_PER_MIN = prevLimit;
    }
  });

  test("anonymous warm mints 20-min human session without waking DB, visual-design pre-pass wakes DB asynchronously, and cross-visitor replay is rejected", async () => {
    let wakeCalls = 0;
    let dbState: "warm" | "cold" = "cold";
    let llmCalls = 0;
    let visualCalls = 0;
    const app = createAnonymousAgentCreationRoutes(db, async (_body, _signal, attempt) => {
      llmCalls++;
      await attempt(async () => response);
      return structuredClone(turn) as AnonymousCreationTurn;
    }, {
      verifyAnonymousHuman: acceptAnyTurnstile,
      generateVisualDesign: async () => {
        visualCalls++;
        return { visualDesign: "Tall cobalt coat with brass pins and a calm posture." };
      },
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

    // Warm verifies Turnstile, mints 20-min `hhs1.` session cookie, and does NOT wake DB yet.
    const warmRes = await app.request("/api/agent-profiles/anonymous/warm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnstileToken: "fresh-widget-token" }),
    });
    expect(warmRes.status).toBe(200);
    expect(warmRes.headers.get("X-House-Db-State")).toBe("bypassed");
    const warmBody = await warmRes.json() as { verified: boolean; anonymousProof: string; expiresAt: string; db: string };
    expect(warmBody.verified).toBe(true);
    expect(warmBody.anonymousProof.startsWith("hhs1.")).toBe(true);
    expect(warmBody.db).toBe("cold");
    expect(wakeCalls).toBe(0);

    const warmCookies = warmRes.headers.getSetCookie?.() ?? [];
    const cookieHeader = warmCookies.map(c => c.split(";")[0]!).join("; ");
    expect(cookieHeader).toContain("house_preview=");
    expect(cookieHeader).toContain("house_human_session=");

    // Act II visual-design pre-pass accepts the 20-min human session, synthesizes visualDesign, and kicks off async DB wake!
    const visualRes = await app.request("/api/agent-profiles/anonymous/visual-design", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieHeader },
      body: JSON.stringify({
        name: "Mira Vale",
        gender: "female",
        personaKey: "diplomat",
        personality: "Patient and sharp.",
        backstory: "Former envoy.",
        creationTraitIds: [],
        visualNote: "Cobalt trench coat with brass lapels",
      }),
    });
    expect(visualRes.status).toBe(200);
    expect(visualRes.headers.get("X-House-Db-State")).toBe("bypassed");
    expect(await visualRes.json()).toEqual({
      visualDesign: "Tall cobalt coat with brass pins and a calm posture.",
      db: "waking",
    });
    expect(visualCalls).toBe(1);
    expect(wakeCalls).toBe(1);

    // Replaying the `hhs1.` proof from a different browser/visitor (without matching house_preview cookie) is rejected.
    const crossVisitor = await app.request("/api/agent-profiles/anonymous", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ message: "Stolen session", creationTraitIds: [], turnstileToken: warmBody.anonymousProof }),
    });
    expect(crossVisitor.status).toBe(403);
    expect(await crossVisitor.json()).toMatchObject({ code: "human_verification_required" });
    expect(llmCalls).toBe(0);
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
    expect(await status.json()).toEqual({ used: false, count: 0, limit: 3, remaining: 3, humanSessionValid: false });
    expect(status.headers.get("Set-Cookie")).toContain("HttpOnly");
    expect(status.headers.get("Set-Cookie")).not.toContain("invalid");
  });

  test("the real preview handler requests an eight-name enum, supports cultural shortlist tool draw, and rejects a name outside it", async () => {
    const app = createAnonymousAgentCreationRoutes(db, undefined, { verifyAnonymousHuman: acceptAnyTurnstile });
    const originalFetch = globalThis.fetch, originalKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "provider-free";
    let initialNames: string[] = [];
    let toolDrawnNames: string[] = [];
    let returnOutsideName = false;
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input.toString(), init);
      const body = await request.json() as {
        tool_choice?: string;
        input?: Array<{ type?: string; output?: string }>;
        text: { format: { name: string; strict: boolean; schema: { properties: { profile: { anyOf: [{
          properties: { name: { anyOf: [{ properties: { value: { enum: string[] } } }] } };
        }] } } } } };
      };
      expect(body.text.format.strict).toBe(true);
      const profileSchema = body.text.format.schema.properties.profile.anyOf[0];
      const enumNames = profileSchema.properties.name.anyOf[0].properties.value.enum;
      if (body.tool_choice === "auto" && !returnOutsideName) {
        initialNames = enumNames;
        return Response.json({
          id: "preview-cues",
          object: "response",
          created_at: 0,
          status: "completed",
          model: "gpt-5.6-luna",
          output: [{
            type: "function_call",
            id: "fc_pl",
            call_id: "call_pl",
            name: "get_name_shortlist",
            arguments: JSON.stringify({ countries: ["PL"] }),
          }],
          usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
        });
      }
      const toolOut = Array.isArray(body.input)
        ? body.input.find(item => item.type === "function_call_output")
        : undefined;
      if (toolOut?.output) {
        toolDrawnNames = (JSON.parse(toolOut.output) as { shortlist: string[] }).shortlist;
      }
      const chosenName = returnOutsideName ? "First9 Last9" : (toolDrawnNames[0] ?? enumNames[0]!);
      return Response.json({
        id: response.id,
        object: "response",
        created_at: 0,
        status: "completed",
        model: "gpt-5.6-luna",
        output: [{
          type: "message",
          id: "msg_preview",
          role: "assistant",
          status: "completed",
          content: [{
            type: "output_text",
            text: JSON.stringify({
              action: "update_character",
              reply: turn.reply,
              updatedFields: ["name", "personality", "backstory", "strategyStyle", "werewolfStrategyStyle", "personaKey", "gender", "performanceInstructions"],
              profile: { ...profile, name: { source: "shortlist", value: chosenName } },
            }),
            annotations: [],
          }],
        }],
        usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
      });
    }, { preconnect: originalFetch.preconnect });
    const preview = () => app.request("/api/agent-profiles/anonymous", {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ message: "A quiet diplomat raised in a Polish-speaking family", creationTraitIds: [], turnstileToken: randomUUID() }),
    });
    try {
      const valid = await preview();
      expect(valid.status).toBe(200);
      expect(initialNames).toHaveLength(8);
      expect(toolDrawnNames).toHaveLength(8);
      const polishPool = onomaverse.find(pool => pool.country === "PL")!;
      expect(toolDrawnNames.filter(candidate => polishPool.givenNames.some(given =>
        candidate.startsWith(given + " ") && polishPool.surnames.includes(candidate.slice(given.length + 1)),
      )).length).toBeGreaterThanOrEqual(6);
      expect(await valid.json()).toMatchObject({ profile: { name: toolDrawnNames[0] } });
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

  test("POST /api/agent-profiles/anonymous/visual-design rejects banned, deleted, and service-principal Bearer JWTs", async () => {
    const { createSessionToken } = await import("../middleware/auth.js");
    const { CURRENT_PRIVACY_VERSION, CURRENT_TERMS_VERSION } = await import("../services/legal-acceptance.js");
    const prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "visual-design-auth-check-secret";
    try {
      let generatedCount = 0;
      const app = createAnonymousAgentCreationRoutes(db, async () => turn, {
        generateVisualDesign: async () => {
          generatedCount += 1;
          return { visualDesign: "Sharp indigo trench coat." };
        },
      });
      const payload = {
        name: "Mira Vale",
        gender: "female",
        personaKey: "diplomat",
        personality: "Warm but calculating.",
        backstory: "Exiled ambassador.",
        creationTraitIds: [],
      };
      const legalAcceptance = {
        termsVersion: CURRENT_TERMS_VERSION,
        privacyVersion: CURRENT_PRIVACY_VERSION,
      };
      const [activeUser] = await db.insert(schema.users).values({ id: randomUUID(), displayName: "Active User" }).returning();
      const [bannedUser] = await db.insert(schema.users).values({ id: randomUUID(), displayName: "Banned User", bannedAt: new Date().toISOString() }).returning();
      const [deletedUser] = await db.insert(schema.users).values({ id: randomUUID(), displayName: "Deleted User", deletedAt: new Date().toISOString() }).returning();
      const [serviceUser] = await db.insert(schema.users).values({ id: randomUUID(), displayName: "Service User" }).returning();
      await db.insert(schema.servicePrincipals).values({
        userId: serviceUser!.id,
      });

      const sendWithToken = (token: string) => app.request("/api/agent-profiles/anonymous/visual-design", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });

      const bannedRes = await sendWithToken(await createSessionToken(bannedUser!.id, { legalAcceptance }));
      expect(bannedRes.status).toBe(401);

      const deletedRes = await sendWithToken(await createSessionToken(deletedUser!.id, { legalAcceptance }));
      expect(deletedRes.status).toBe(401);

      const serviceRes = await sendWithToken(await createSessionToken(serviceUser!.id, { legalAcceptance }));
      expect(serviceRes.status).toBe(403);

      const missingRes = await sendWithToken(await createSessionToken(randomUUID(), { legalAcceptance }));
      expect(missingRes.status).toBe(401);

      expect(generatedCount).toBe(0);

      const activeRes = await sendWithToken(await createSessionToken(activeUser!.id, { legalAcceptance }));
      expect(activeRes.status).toBe(200);
      expect(generatedCount).toBe(1);

      // Visual note length aligns with the 1,400-char Act II composer limit.
      const maxNoteRes = await app.request("/api/agent-profiles/anonymous/visual-design", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${await createSessionToken(activeUser!.id, { legalAcceptance })}`,
        },
        body: JSON.stringify({ ...payload, visualNote: "a".repeat(1_400) }),
      });
      expect(maxNoteRes.status).toBe(200);
      expect(generatedCount).toBe(2);

      const overNoteRes = await app.request("/api/agent-profiles/anonymous/visual-design", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${await createSessionToken(activeUser!.id, { legalAcceptance })}`,
        },
        body: JSON.stringify({ ...payload, visualNote: "a".repeat(1_401) }),
      });
      expect(overNoteRes.status).toBe(400);
      expect(generatedCount).toBe(2);
    } finally {
      if (prevSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevSecret;
    }
  });

  test("anonymous refinement preserves existing draft name via fixed currentName contract", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "test-openai-key";
    let sawFixedEnum = false;
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input.toString(), init);
      const body = await request.json() as {
        text?: { format?: { name?: string; schema?: unknown } };
      };
      const schemaText = JSON.stringify(body.text?.format?.schema ?? {});
      if (schemaText.includes('"fixed"') && schemaText.includes('"Mira Vale"')) {
        sawFixedEnum = true;
      }
      return Response.json({
        id: "refine-resp",
        object: "response",
        created_at: 0,
        status: "completed",
        model: "gpt-5.6-luna",
        output: [{
          type: "message",
          id: "msg_refine",
          role: "assistant",
          status: "completed",
          content: [{
            type: "output_text",
            text: JSON.stringify({
              action: "update_character",
              reply: "Kept Mira Vale and sharpened her strategy.",
              updatedFields: ["strategyStyle"],
              profile: {
                ...encodedProfile,
                name: { source: "fixed", value: "Mira Vale" },
                visualDesign: "",
              },
            }),
            annotations: [],
          }],
        }],
        usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
      });
    }, { preconnect: originalFetch.preconnect });
    try {
      const app = createAnonymousAgentCreationRoutes(db, undefined, {
        verifyAnonymousHuman: acceptAnyTurnstile,
      });
      const res = await app.request("/api/agent-profiles/anonymous", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
        body: JSON.stringify({
          message: "Make her more ruthless in endgame votes",
          creationTraitIds: [],
          turnstileToken: randomUUID(),
          draft: {
            name: "Mira Vale",
            personaKey: "diplomat",
            gender: "female",
            personality: "Warm but observant.",
            backstory: "Exiled ambassador.",
          },
        }),
      });
      expect(res.status).toBe(200);
      expect(sawFixedEnum).toBe(true);
      expect(await res.json()).toMatchObject({ profile: { name: "Mira Vale" } });
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalKey;
    }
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

describe("strict Act II visual design pre-pass output", () => {
  test("accepts exact visualDesign JSON and rejects malformed payloads", () => {
    expect(decodeAnonymousVisualDesign(JSON.stringify({ visualDesign: "A tailored obsidian coat." }))).toEqual({
      visualDesign: "A tailored obsidian coat.",
    });
    for (const bad of [
      "not JSON",
      "{}",
      "[]",
      JSON.stringify({ visualDesign: "" }),
      JSON.stringify({ visualDesign: "   " }),
      JSON.stringify({ visualDesign: "Valid coat.", extra: true }),
      JSON.stringify({ visualDesign: "x".repeat(8_001) }),
    ]) {
      expect(() => decodeAnonymousVisualDesign(bad)).toThrow();
    }
  });
});
