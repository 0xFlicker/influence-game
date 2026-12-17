import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { setSignedCookie } from "hono/cookie";
import sharp from "sharp";
import { schema } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { eq } from "drizzle-orm";
import { createAnonymousAgentCreationRoutes } from "../routes/anonymous-agent-creation.js";
import { createManagedAccountAuthentication } from "../services/account-authentication.js";
import {
  deriveAnonymousProviderSafetyId,
  HOUSE_PREVIEW_COOKIE,
  HOUSE_PREVIEW_COOKIE_PATH,
  LEGACY_HOUSE_PREVIEW_COOKIE_PATH,
  readAnonymousProviderSafetyIdCookie,
  USER_PROVIDER_SAFETY_ID_PATTERN,
} from "../services/provider-safety-id.js";
import { generateVisualImage, type VisualImageJournal } from "../services/visual-image-provider.js";
import { localizeVisualScene } from "../services/visual-scene-localization.js";
import { buildScreeningRequest } from "../services/agent-screening-provider.js";
import { buildOwnerLearningProviderRequest } from "../services/owner-learning-provider.js";

const originalFetch = globalThis.fetch;
const originalOpenai = process.env.OPENAI_API_KEY;
const originalGemini = process.env.GEMINI_API_KEY;
const originalJwtSecret = process.env.JWT_SECRET;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalOpenai === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = originalOpenai;
  if (originalGemini === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = originalGemini;
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwtSecret;
});

describe("visual image & localization safety_identifier", () => {
  let png: string;
  let journal: VisualImageJournal;
  let hashes: string[];

  beforeEach(async () => {
    process.env.OPENAI_API_KEY = "test-openai";
    process.env.GEMINI_API_KEY = "test-gemini";
    hashes = [];
    png = (await sharp({ create: { width: 16, height: 16, channels: 3, background: "#aaa" } }).png().toBuffer()).toString("base64");
    journal = {
      begin: async ({ requestHash }) => { hashes.push(requestHash); },
      finish: async () => {},
    };
  });

  test("attaches safety_identifier on OpenAI JSON generations and FormData edits without changing requestHash", async () => {
    const seenJson: Record<string, unknown>[] = [];
    const seenForm: FormData[] = [];
    globalThis.fetch = Object.assign(async (_url: unknown, init?: RequestInit) => {
      if (init?.body instanceof FormData) seenForm.push(init.body);
      else seenJson.push(JSON.parse(String(init?.body)));
      return Response.json({ data: [{ b64_json: png }], usage: { output_tokens: 10 } });
    }, { preconnect: originalFetch.preconnect });

    const req = {
      operation: "create" as const,
      background: "opaque" as const,
      prompt: "An empty lounge",
      width: 1024,
      height: 1024,
      references: [] as Uint8Array[],
      imageModel: "openai:gpt-image-2.6" as const,
    };
    const safetyId = "u_0123456789abcdef0123456789abcdef";

    await generateVisualImage(req, journal, undefined, false);
    await generateVisualImage(req, journal, undefined, false, undefined, safetyId);
    expect(hashes[0]).toBe(hashes[1]);
    expect(seenJson[0]!.safety_identifier).toBeUndefined();
    expect(seenJson[1]!.safety_identifier).toBe(safetyId);

    await generateVisualImage(
      { ...req, operation: "edit", references: [Buffer.from(png, "base64")] },
      journal,
      undefined,
      false,
      undefined,
      safetyId,
    );
    expect(seenForm[0]!.get("safety_identifier")).toBe(safetyId);
  });

  test("attaches labels.safety_identifier on Google v1beta (NB3) and omits on Google v1 (NB2.1)", async () => {
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = Object.assign(async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return Response.json({
        id: "int_img",
        status: "completed",
        steps: [{ type: "model_output", content: [{ type: "image", mime_type: "image/png", data: png }] }],
        usage: { total_input_tokens: 100, output_tokens_by_modality: [{ modality: "image", tokens: 1120 }] },
      });
    }, { preconnect: originalFetch.preconnect });

    const gameSafetyId = "g_550e8400-e29b-41d4-a716-446655440000";
    await generateVisualImage(
      { operation: "create", background: "opaque", prompt: "Room", width: 1024, height: 1024, references: [], imageModel: "google:gemini-nano-banana-3" },
      journal,
      undefined,
      false,
      undefined,
      gameSafetyId,
    );
    await generateVisualImage(
      { operation: "create", background: "opaque", prompt: "Room", width: 1024, height: 1024, references: [], imageModel: "google:gemini-nano-banana-2.1" },
      journal,
      undefined,
      false,
      undefined,
      gameSafetyId,
    );

    expect(seen[0]!.url).toContain("/v1beta/interactions");
    expect(seen[0]!.body.labels).toEqual({ safety_identifier: gameSafetyId });
    expect(seen[1]!.url).toContain("/v1/interactions");
    expect(seen[1]!.body.labels).toBeUndefined();
  });

  test("localizeVisualScene attaches safety_identifier on OpenAI Responses", async () => {
    const seen: Record<string, unknown>[] = [];
    globalThis.fetch = Object.assign(async (_url: unknown, init?: RequestInit) => {
      seen.push(JSON.parse(String(init?.body)));
      return Response.json({
        status: "completed",
        output: [{
          type: "message",
          content: [{
            type: "output_text",
            text: JSON.stringify({
              count: 1,
              anchors: [{
                playerId: "p1",
                label: 1,
                confidence: "clear",
                head: { x: 0.2, y: 0.1, width: 0.2, height: 0.2 },
              }],
            }),
          }],
        }],
        usage: { input_tokens: 10, output_tokens: 10 },
      });
    }, { preconnect: originalFetch.preconnect });

    const img = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#888" } }).png().toBuffer();
    const safetyId = "g_550e8400-e29b-41d4-a716-446655440000";
    await localizeVisualScene({
      scene: img,
      references: [{ image: img, players: [{ id: "p1", name: "Alice" }] }],
      apiKey: "test-openai",
      safetyIdentifier: safetyId,
    });
    expect(seen[0]!.safety_identifier).toBe(safetyId);
  });
});

describe("screening and owner learning safety_identifier", () => {
  const userSafetyId = "u_abcdef0123456789abcdef0123456789";

  test("buildScreeningRequest attaches safety_identifier on moderation, luna, and luna_collusion", () => {
    const snapshot = { name: "Ada", personality: "Sharp", backstory: "Analyst", strategyStyle: "Calm", werewolfStrategyStyle: "Quiet", visualDesign: "Coat", performanceInstructions: "Measured" };
    expect(buildScreeningRequest("moderation", snapshot, null, undefined, userSafetyId).safety_identifier).toBe(userSafetyId);
    expect(buildScreeningRequest("luna", snapshot, null, null, userSafetyId).safety_identifier).toBe(userSafetyId);
    expect(buildScreeningRequest("luna_collusion", snapshot, null, null, userSafetyId).safety_identifier).toBe(userSafetyId);
    expect(buildScreeningRequest("moderation", snapshot, null).safety_identifier).toBeUndefined();
  });

  test("buildOwnerLearningProviderRequest attaches safety_identifier", () => {
    const req = buildOwnerLearningProviderRequest({
      input: { agent: "Ada" },
      responseSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
      safetyIdentifier: userSafetyId,
    }) as unknown as Record<string, unknown>;
    expect(req.safety_identifier).toBe(userSafetyId);
  });
});

describe("pre-signup anonymous cookie and signup adoption", () => {
  test("widens house_preview cookie to /api, forwards safetyId to preview, and adopts it on new account creation", async () => {
    process.env.JWT_SECRET = "test-jwt-secret-for-safety-id";
    const db = await setupTestDB();
    const seenSafetyIds: Array<string | undefined> = [];
    const app = createAnonymousAgentCreationRoutes(db, async (_input, _signal, _attempt, _names, safetyId) => {
      seenSafetyIds.push(safetyId);
      return { reply: "Tell me more about your strategist.", profile: null };
    }, { verifyAnonymousHuman: async token => createHash("sha256").update(token).digest("hex") });

    const previewRes = await app.request("/api/agent-profiles/anonymous", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "req-1",
      },
      body: JSON.stringify({ message: "A calm diplomat", creationTraitIds: [], turnstileToken: "safety-tok-1" }),
    });
    expect(previewRes.status).toBe(200);

    const setCookie = previewRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${HOUSE_PREVIEW_COOKIE}=`);
    expect(setCookie).toContain("Path=/api");
    expect(setCookie).not.toContain("Path=/api/agent-profiles/anonymous");

    const preSignupSafetyId = seenSafetyIds[0];
    expect(preSignupSafetyId).toBeDefined();
    expect(USER_PROVIDER_SAFETY_ID_PATTERN.test(preSignupSafetyId!)).toBe(true);

    const [op] = await db.select().from(schema.anonymousTextOperations);
    expect(op?.providerSafetyId).toBe(preSignupSafetyId);

    // Extract cookie pair and verify the auth route cookie reader recovers the exact same safety ID.
    const cookiePair = setCookie.split(";")[0]!;
    expect(cookiePair.startsWith(`${HOUSE_PREVIEW_COOKIE}=`)).toBe(true);

    // First account signing up with this pre-signup safety ID adopts it verbatim.
    const firstSignup = await createManagedAccountAuthentication(
      db,
      {
        provider: "clerk",
        subject: "clerk_user_1",
        owner: { kind: "email", normalizedEmail: "first@example.com" },
        productWalletAddress: null,
      },
      { preferredProviderSafetyId: preSignupSafetyId },
    );
    expect(firstSignup.status).toBe("authenticated");
    if (firstSignup.status !== "authenticated") throw new Error("Expected authenticated");
    const [firstUser] = await db
      .select({ providerSafetyId: schema.users.providerSafetyId })
      .from(schema.users)
      .where(eq(schema.users.id, firstSignup.user.id));
    expect(firstUser?.providerSafetyId).toBe(preSignupSafetyId);

    // A second account from the same browser gets a distinct fresh safety ID rather than colliding.
    const secondSignup = await createManagedAccountAuthentication(
      db,
      {
        provider: "clerk",
        subject: "clerk_user_2",
        owner: { kind: "email", normalizedEmail: "second@example.com" },
        productWalletAddress: null,
      },
      { preferredProviderSafetyId: preSignupSafetyId },
    );
    expect(secondSignup.status).toBe("authenticated");
    if (secondSignup.status !== "authenticated") throw new Error("Expected authenticated");
    const [secondUser] = await db
      .select({ providerSafetyId: schema.users.providerSafetyId })
      .from(schema.users)
      .where(eq(schema.users.id, secondSignup.user.id));
    expect(secondUser?.providerSafetyId).toMatch(USER_PROVIDER_SAFETY_ID_PATTERN);
    expect(secondUser?.providerSafetyId).not.toBe(preSignupSafetyId);

    // Deterministic derivation check.
    expect(deriveAnonymousProviderSafetyId("cookie-uuid", "secret-1")).toMatch(USER_PROVIDER_SAFETY_ID_PATTERN);
    expect(deriveAnonymousProviderSafetyId("cookie-uuid", "secret-1")).not.toBe(
      deriveAnonymousProviderSafetyId("cookie-uuid", "secret-2"),
    );
  });

  test("migrates legacy narrow-path house_preview cookie to /api, expires old path, and preserves safetyId", async () => {
    const secret = "test-jwt-secret-for-legacy-cookie";
    process.env.JWT_SECRET = secret;
    const db = await setupTestDB();
    const legacyIdentity = "11111111-2222-4333-8444-555555555555";
    const expectedSafetyId = deriveAnonymousProviderSafetyId(legacyIdentity, secret);

    // Mint a legacy unprefixed signed cookie as issued before this deployment.
    const issuer = new Hono();
    issuer.get("/mint", async (c) => {
      await setSignedCookie(c, HOUSE_PREVIEW_COOKIE, legacyIdentity, secret, {
        httpOnly: true,
        sameSite: "Lax",
        path: LEGACY_HOUSE_PREVIEW_COOKIE_PATH,
      });
      return c.text("ok");
    });
    const mintRes = await issuer.request("/mint");
    const legacyCookieHeader = mintRes.headers.get("set-cookie")!.split(";")[0]!;

    const seenSafetyIds: Array<string | undefined> = [];
    const app = createAnonymousAgentCreationRoutes(db, async (_input, _signal, _attempt, _names, safetyId) => {
      seenSafetyIds.push(safetyId);
      return { reply: "Legacy visitor preview.", profile: null };
    }, { verifyAnonymousHuman: async token => createHash("sha256").update(token).digest("hex") });

    const previewRes = await app.request("/api/agent-profiles/anonymous", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "legacy-req-1",
        Cookie: legacyCookieHeader,
      },
      body: JSON.stringify({ message: "A loyal ally", creationTraitIds: [], turnstileToken: "safety-tok-2" }),
    });
    expect(previewRes.status).toBe(200);
    expect(seenSafetyIds[0]).toBe(expectedSafetyId);

    const setCookies = previewRes.headers.getSetCookie();
    const wideCookie = setCookies.find(header => header.includes(`Path=${HOUSE_PREVIEW_COOKIE_PATH};`) || header.endsWith(`Path=${HOUSE_PREVIEW_COOKIE_PATH}`));
    const expiredLegacyCookie = setCookies.find(header => header.includes(`Path=${LEGACY_HOUSE_PREVIEW_COOKIE_PATH}`));
    expect(wideCookie).toBeDefined();
    expect(wideCookie).toContain(`${HOUSE_PREVIEW_COOKIE}=`);
    expect(expiredLegacyCookie).toBeDefined();
    expect(expiredLegacyCookie).toContain("Max-Age=0");

    // Auth route reading the migrated /api cookie recovers the exact same safetyId.
    const wideCookiePair = wideCookie!.split(";")[0]!;
    const authReader = new Hono();
    authReader.get("/api/auth/check", async (c) => c.json({ safetyId: await readAnonymousProviderSafetyIdCookie(c) }));
    const authRes = await authReader.request("/api/auth/check", {
      headers: { Cookie: wideCookiePair },
    });
    expect(await authRes.json()).toEqual({ safetyId: expectedSafetyId });

    // Replaying the already-migrated wide cookie preserves allowance (1 of 3 turns used) and refreshes its 30-day rolling TTL.
    const statusRes = await app.request("/api/agent-profiles/anonymous", {
      headers: { Cookie: wideCookiePair },
    });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({ used: false, count: 1, limit: 3, remaining: 2, humanSessionValid: false });
    const refreshedCookies = statusRes.headers.getSetCookie();
    expect(refreshedCookies).toHaveLength(1);
    expect(refreshedCookies[0]).toContain("Max-Age=2592000");
  });
});
