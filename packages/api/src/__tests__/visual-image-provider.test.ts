import { afterEach, beforeEach, expect, test } from "bun:test";
import sharp from "sharp";
import { resetAwsOidcTokenCacheForTests } from "@influence/engine/aws-oidc-auth";
import { generateVisualImage, type VisualImageJournal, type VisualImageReceipt } from "../services/visual-image-provider";
import { localizeVisualScene } from "../services/visual-scene-localization";
import { visualReceiptCostMicrousd } from "../services/visual-pricing";

const originalFetch = globalThis.fetch;
const originalOpenai = process.env.OPENAI_API_KEY;
const originalGemini = process.env.GEMINI_API_KEY;
let receipts: VisualImageReceipt[];
let begins: string[];
let journal: VisualImageJournal;
let png: string;
const request = { operation: "create" as const, background: "opaque" as const, prompt: "An empty lounge", width: 1024, height: 1024, references: [] };
const openAiRequest = { ...request, imageModel: "openai:gpt-image-2.6" as const };

beforeEach(async () => {
  receipts = []; begins = [];
  process.env.OPENAI_API_KEY = "test-openai";
  process.env.GEMINI_API_KEY = "test-gemini";
  png = (await sharp({ create: { width: 16, height: 16, channels: 3, background: "#aaa" } }).png().toBuffer()).toString("base64");
  journal = { begin: async ({ provider }) => { begins.push(provider); }, finish: async (receipt) => { receipts.push(receipt); } };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalOpenai === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = originalOpenai;
  if (originalGemini === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = originalGemini;
});
const success = () => Response.json({ data: [{ b64_json: png }], usage: { output_tokens: 10 } });
const googleSuccess = (data = png) => Response.json({
  id: "int_img_1",
  status: "completed",
  steps: [
    { type: "thought", content: [{ type: "image", mime_type: "image/png", data: "aW50ZXJpbQ==" }] },
    { type: "model_output", content: [{ type: "image", mime_type: "image/png", data }] },
  ],
  usage: {
    total_input_tokens: 500,
    total_thought_tokens: 200,
    output_tokens_by_modality: [{ modality: "image", tokens: 1680 }],
  },
});

test("default Nano Banana 3 dispatches v1beta PNG requests with native alpha and preserves transparency prompts", async () => {
  const seen: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const transparentPng = (await sharp({ create: { width: 16, height: 24, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([
    { input: await sharp({ create: { width: 8, height: 12, channels: 4, background: "#fff" } }).png().toBuffer(), top: 6, left: 4 },
  ]).png().toBuffer()).toString("base64");
  globalThis.fetch = Object.assign(async (url: unknown, init?: RequestInit) => {
    seen.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, body: JSON.parse(String(init?.body)) });
    return googleSuccess(transparentPng);
  }, { preconnect: originalFetch.preconnect });

  const result = await generateVisualImage({
    operation: "create",
    background: "transparent",
    prompt: "Create a full-body contestant, transparent background with real alpha, no scenery or floor.",
    width: 1024,
    height: 1536,
    references: [],
  }, journal);

  expect(begins).toEqual(["google"]);
  expect(seen[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
  expect(seen[0]!.headers["x-goog-api-key"]).toBe("test-gemini");
  expect(seen[0]!.headers["Api-Revision"]).toBe("2026-05-20");
  expect(seen[0]!.body).toMatchObject({
    model: "gemini-nano-banana-3",
    response_format: { type: "image", image_size: "2K", aspect_ratio: "2:3", mime_type: "image/png", background: "transparent" },
  });
  const sentPrompt = (seen[0]!.body.input as Array<{ content: Array<{ text?: string }> }>)[0]!.content[0]!.text!;
  expect(sentPrompt).toContain("transparent background with real alpha");
  expect(sentPrompt).not.toContain("#808080");
  expect((await sharp(result.image).stats()).isOpaque).toBe(false);
  const meta = await sharp(result.image).metadata();
  expect([meta.width, meta.height]).toEqual([1024, 1536]);

  // NB3 must reject an opaque image returned for a transparent request while retaining the raw source bytes.
  begins = []; receipts = [];
  const retained: Uint8Array[] = [];
  journal.finish = async (receipt, image) => { receipts.push(receipt); if (image) retained.push(image); };
  globalThis.fetch = Object.assign(async () => googleSuccess(png), { preconnect: originalFetch.preconnect });
  await expect(generateVisualImage({ ...request, background: "transparent", width: 1024, height: 1536 }, journal))
    .rejects.toThrow("Google (gemini-nano-banana-3) returned an opaque image for a transparent request");
  expect(retained).toHaveLength(1);
});

test("OpenAI GPT Image 2.6 uses Flare for create and Sunburst for edit with medium quality and transparent PNG", async () => {
  const bodies: FormData[] = [];
  png=(await sharp({create:{width:16,height:16,channels:4,background:{r:0,g:0,b:0,alpha:0}}}).composite([{input:await sharp({create:{width:8,height:8,channels:4,background:"#fff"}}).png().toBuffer(),top:4,left:4}]).png().toBuffer()).toString("base64");
  globalThis.fetch = Object.assign(async (_url: unknown, init?: RequestInit) => { bodies.push(init!.body as FormData); return success(); }, { preconnect: originalFetch.preconnect });
  await generateVisualImage({ ...openAiRequest, background: "transparent", references: [Buffer.from(png, "base64")] }, journal);
  await generateVisualImage({ ...openAiRequest, operation: "edit", background: "transparent", references: [Buffer.from(png, "base64")] }, journal);
  expect(bodies.map(body => body.get("model"))).toEqual(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]);
  expect(bodies.map(body => body.get("quality"))).toEqual(["medium", "medium"]);
  expect(bodies.map(body => body.get("background"))).toEqual(["transparent", "transparent"]);
  expect(bodies.map(body => body.get("output_format"))).toEqual(["png", "png"]);
});

test("native alpha survives normalization without opaque padding on both NB3 and OpenAI 2.6", async () => {
  const transparent = await sharp({create:{width:16,height:16,channels:4,background:{r:0,g:0,b:0,alpha:0}}}).png().toBuffer();
  png=(await sharp(transparent).composite([{input:await sharp({create:{width:8,height:8,channels:4,background:"#fff"}}).png().toBuffer(),top:4,left:4}]).png().toBuffer()).toString("base64");
  globalThis.fetch = Object.assign(async () => googleSuccess(png), { preconnect: originalFetch.preconnect });
  const nb3Result=await generateVisualImage({...request,background:"transparent",width:1024,height:1536},journal);
  expect((await sharp(nb3Result.image).stats()).isOpaque).toBe(false);

  globalThis.fetch = Object.assign(async () => success(), { preconnect: originalFetch.preconnect });
  const openAiResult=await generateVisualImage({...openAiRequest,background:"transparent",width:1024,height:1536},journal);
  expect((await sharp(openAiResult.image).stats()).isOpaque).toBe(false);
});

test("journals a successful default Google primary render without calling fallback", async () => {
  globalThis.fetch = Object.assign(async () => googleSuccess(), { preconnect: originalFetch.preconnect });
  const result = await generateVisualImage(request, journal);
  expect(begins).toEqual(["google"]);
  expect(receipts[0]?.model).toBe("gemini-nano-banana-3");
  expect(receipts[0]?.chargeUncertain).toBe(false);
  const metadata = await sharp(result.image).metadata();
  expect([metadata.width, metadata.height]).toEqual([1024, 1024]);
});

test("falls back once between default Nano Banana 3 and OpenAI GPT Image 2.6 on 503 outages and records both attempts", async () => {
  let calls = 0;
  globalThis.fetch = Object.assign(async () => ++calls === 1 ? new Response("Service unavailable", { status: 503 }) : success(), { preconnect: originalFetch.preconnect });
  await generateVisualImage(request, journal);
  expect(begins).toEqual(["google", "openai"]);
  expect(receipts.map((receipt) => receipt.status)).toEqual([503, 200]);
  expect(receipts[0]?.chargeUncertain).toBe(true);
  expect(receipts[0]?.model).toBe("gemini-nano-banana-3");
  expect(receipts[1]?.model).toBe("gpt-image-2.6-flare");

  begins = []; receipts = []; calls = 0;
  globalThis.fetch = Object.assign(async () => ++calls === 1 ? new Response("Service unavailable", { status: 503 }) : googleSuccess(), { preconnect: originalFetch.preconnect });
  await generateVisualImage(openAiRequest, journal);
  expect(begins).toEqual(["openai", "google"]);
  expect(receipts.map((receipt) => receipt.status)).toEqual([503, 200]);
  expect(receipts[0]?.chargeUncertain).toBe(true);
  expect(receipts[1]?.model).toBe("gemini-nano-banana-3");
  expect(receipts[1]?.requestId).toBe("int_img_1");
});

test("dispatches Google Nano Banana Interactions requests with aspect/size mapping and ignores interim thought images", async () => {
  const seen: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const wideJpeg = (await sharp({ create: { width: 2752, height: 1536, channels: 3, background: "#446688" } }).jpeg().toBuffer()).toString("base64");
  const webpRef = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#884466" } }).webp().toBuffer();
  globalThis.fetch = Object.assign(async (url: unknown, init?: RequestInit) => {
    seen.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, body: JSON.parse(String(init?.body)) });
    return googleSuccess(wideJpeg);
  }, { preconnect: originalFetch.preconnect });
  const ref = Buffer.from(png, "base64");
  // 16:9 scene (JPEG output normalized to PNG, WebP input reference retains image/webp MIME type)
  const single = await generateVisualImage({ ...request, width: 1536, height: 864, references: [webpRef], imageModel: "google:gemini-nano-banana-2.1" }, journal);
  const singleMeta = await sharp(single.image).metadata();
  expect([singleMeta.format, singleMeta.width, singleMeta.height]).toEqual(["png", 1536, 864]);
  // 2:1 harmonization edit pins 21:9 so Gemini cannot drift to ultra-wide ratios
  const edit = await generateVisualImage({ ...request, operation: "edit", width: 3072, height: 1536, references: [ref], imageModel: "google:gemini-3-pro-image" }, journal);
  const editMeta = await sharp(edit.image).metadata();
  expect([editMeta.format, editMeta.width, editMeta.height]).toEqual(["png", 2752, 1536]);
  // 2:1 empty panorama uses 21:9 + cover to fill exact 3072x1536
  const emptyPanorama = await generateVisualImage({ ...request, operation: "create", width: 3072, height: 1536, references: [], imageModel: "google:gemini-nano-banana-2.1" }, journal);
  const emptyMeta = await sharp(emptyPanorama.image).metadata();
  expect([emptyMeta.format, emptyMeta.width, emptyMeta.height]).toEqual(["png", 3072, 1536]);
  const emptyEdge = await sharp(emptyPanorama.image).raw().toBuffer({ resolveWithObject: true });
  expect(emptyEdge.data[0]).toBeGreaterThan(50);
  expect(emptyEdge.data[2]).toBeGreaterThan(110);

  expect(seen.map(call => call.url)).toEqual([
    "https://generativelanguage.googleapis.com/v1/interactions",
    "https://generativelanguage.googleapis.com/v1/interactions",
    "https://generativelanguage.googleapis.com/v1/interactions",
  ]);
  expect(seen[0]!.headers["x-goog-api-key"]).toBe("test-gemini");
  expect(seen[0]!.body).toMatchObject({
    model: "gemini-nano-banana-2.1",
    store: false,
    stream: false,
    background: false,
    input: [
      {
        type: "user_input",
        content: [
          { type: "text" },
          { type: "image", mime_type: "image/webp" },
        ],
      },
    ],
    response_format: { type: "image", image_size: "2K", aspect_ratio: "16:9" },
  });
  // Google Interactions v1 rejects response_format.mime_type="image/png" and response_format.delivery
  expect(seen[0]!.body.response_format).not.toHaveProperty("mime_type");
  expect(seen[0]!.body.response_format).not.toHaveProperty("delivery");
  expect(seen[0]!.body).not.toHaveProperty("service_tier");
  expect(seen[1]!.body).toMatchObject({
    model: "gemini-3-pro-image",
    input: [
      {
        type: "user_input",
        content: [
          { type: "text" },
          { type: "image", mime_type: "image/png" },
        ],
      },
    ],
    response_format: { type: "image", image_size: "2K", aspect_ratio: "21:9" },
  });
  expect(seen[1]!.body.response_format).not.toHaveProperty("mime_type");
  expect(seen[1]!.body.response_format).not.toHaveProperty("delivery");
  expect(seen[2]!.body.response_format).toMatchObject({ aspect_ratio: "21:9", image_size: "2K" });
});

test("Google opaque wide edits pin 21:9 and preserve natural aspect without baking #161616 letterbox bars", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const panorama21x9 = (await sharp({ create: { width: 2688, height: 1152, channels: 3, background: "#c8b89a" } }).png().toBuffer()).toString("base64");
  const ref = Buffer.from(png, "base64");
  globalThis.fetch = Object.assign(async (_url: unknown, init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return googleSuccess(panorama21x9);
  }, { preconnect: originalFetch.preconnect });

  const result = await generateVisualImage({
    operation: "edit",
    background: "opaque",
    prompt: "Harmonize wide lobby panels",
    width: 3072,
    height: 1536,
    references: [ref],
  }, journal);

  expect(seen[0]?.response_format).toMatchObject({
    type: "image",
    image_size: "2K",
    aspect_ratio: "21:9",
  });
  const meta = await sharp(result.image).metadata();
  expect([meta.width, meta.height]).toEqual([3072, 1317]);
  const { data, info } = await sharp(result.image).raw().toBuffer({ resolveWithObject: true });
  // Top row must contain scene pixels (#c8b89a), never #161616 letterbox bars.
  expect([data[0], data[1], data[2]]).toEqual([0xc8, 0xb8, 0x9a]);
  const bottomOffset = ((info.height - 1) * info.width) * info.channels;
  expect([data[bottomOffset], data[bottomOffset + 1], data[bottomOffset + 2]]).toEqual([0xc8, 0xb8, 0x9a]);

  // Referenced 768x1536 (1:2) portrait panel receiving 9:16 preserves natural aspect without #161616 bars.
  const panel9x16 = (await sharp({ create: { width: 1152, height: 2048, channels: 3, background: "#7799bb" } }).png().toBuffer()).toString("base64");
  globalThis.fetch = Object.assign(async () => googleSuccess(panel9x16), { preconnect: originalFetch.preconnect });
  const portraitPanel = await generateVisualImage({
    operation: "create",
    background: "opaque",
    prompt: "Populate narrow room panel",
    width: 768,
    height: 1536,
    references: [ref],
  }, journal);
  const panelMeta = await sharp(portraitPanel.image).metadata();
  expect([panelMeta.width, panelMeta.height]).toEqual([768, 1365]);
  const panelRaw = await sharp(portraitPanel.image).raw().toBuffer({ resolveWithObject: true });
  expect([panelRaw.data[0], panelRaw.data[1], panelRaw.data[2]]).toEqual([0x77, 0x99, 0xbb]);
  const panelBottom = ((panelRaw.info.height - 1) * panelRaw.info.width) * panelRaw.info.channels;
  expect([panelRaw.data[panelBottom], panelRaw.data[panelBottom + 1], panelRaw.data[panelBottom + 2]]).toEqual([0x77, 0x99, 0xbb]);

  // Opposite-orientation response (portrait returned for landscape) still uses contain into the requested box.
  const portraitMismatch = (await sharp({ create: { width: 512, height: 864, channels: 3, background: "#55aa77" } }).png().toBuffer()).toString("base64");
  globalThis.fetch = Object.assign(async () => googleSuccess(portraitMismatch), { preconnect: originalFetch.preconnect });
  const mismatched = await generateVisualImage({
    operation: "edit",
    background: "opaque",
    prompt: "Landscape scene",
    width: 1536,
    height: 864,
    references: [ref],
  }, journal);
  const mismatchMeta = await sharp(mismatched.image).metadata();
  expect([mismatchMeta.width, mismatchMeta.height]).toEqual([1536, 864]);
  const mismatchRaw = await sharp(mismatched.image).raw().toBuffer({ resolveWithObject: true });
  expect([mismatchRaw.data[0], mismatchRaw.data[1], mismatchRaw.data[2]]).toEqual([0x16, 0x16, 0x16]);
});

test("Google primary falls back to OpenAI on 503/429 and strips base64 from incomplete error evidence", async () => {
  let calls = 0;
  globalThis.fetch = Object.assign(async () => ++calls === 1 ? Response.json({ error: { message: "overloaded" } }, { status: 503 }) : success(), { preconnect: originalFetch.preconnect });
  const result = await generateVisualImage({ ...request, imageModel: "google:gemini-nano-banana-2.1" }, journal);
  expect(begins).toEqual(["google", "openai"]);
  expect(result.receipt.provider).toBe("openai");

  begins = []; receipts = [];
  globalThis.fetch = Object.assign(async () => Response.json({
    id: "int_bad",
    status: "completed",
    steps: [{ type: "thought", content: [{ type: "image", data: "SECRET_BASE64_SHOULD_NOT_LEAK" }] }],
    usage: { total_input_tokens: 10 },
  }), { preconnect: originalFetch.preconnect });
  await expect(generateVisualImage({ ...request, imageModel: "google:gemini-nano-banana-2.1" }, journal)).rejects.toThrow("google did not return exactly one image");
  expect(begins).toEqual(["google"]);
  expect(receipts[0]?.availabilityFailure).toBe(false);
  expect(JSON.stringify(receipts[0]?.failure)).not.toContain("SECRET_BASE64_SHOULD_NOT_LEAK");
});

test("Google HTTP 200 transient failed interactions mark availabilityFailure and fall back, while safety and in_progress follow fallback policy", async () => {
  let calls = 0;
  globalThis.fetch = Object.assign(async () => ++calls === 1
    ? Response.json({ id: "int_busy", status: "failed", errors: [{ code: "RESOURCE_EXHAUSTED", message: "Overloaded" }] })
    : success(), { preconnect: originalFetch.preconnect });
  const fallbackResult = await generateVisualImage({ ...request, imageModel: "google:gemini-nano-banana-2.1" }, journal);
  expect(begins).toEqual(["google", "openai"]);
  expect(fallbackResult.receipt.provider).toBe("openai");
  expect(receipts[0]).toMatchObject({ provider: "google", status: 200, chargeUncertain: false, availabilityFailure: true, moderationBlocked: false });

  // Under availability_only, safety refusal (even mentioning "internal" policy) never falls back.
  begins = []; receipts = [];
  globalThis.fetch = Object.assign(async () => Response.json({
    id: "int_safety",
    status: "failed",
    errors: [{ code: "SAFETY", message: "Blocked by internal safety policy" }],
  }), { preconnect: originalFetch.preconnect });
  await expect(generateVisualImage(
    { ...request, imageModel: "google:gemini-nano-banana-2.1" },
    journal,
    undefined,
    true,
    { model: "openai:gpt-image-2.6", trigger: "availability_only" },
  )).rejects.toThrow("google image interaction failed");
  expect(begins).toEqual(["google"]);
  expect(receipts[0]).toMatchObject({ provider: "google", status: 200, chargeUncertain: false, availabilityFailure: false, moderationBlocked: true });

  // Under availability_and_moderation (default), Google HTTP 400 prohibited_content falls back once to OpenAI.
  begins = []; receipts = []; calls = 0;
  globalThis.fetch = Object.assign(async () => ++calls === 1
    ? Response.json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "Request rejected: prohibited_content" } }, { status: 400 })
    : success(), { preconnect: originalFetch.preconnect });
  const moderationFallback = await generateVisualImage(
    { ...request, imageModel: "google:gemini-nano-banana-2.1" },
    journal,
    undefined,
    true,
    { model: "openai:gpt-image-2.6", trigger: "availability_and_moderation" },
  );
  expect(begins).toEqual(["google", "openai"]);
  expect(moderationFallback.receipt.provider).toBe("openai");
  expect(receipts[0]).toMatchObject({ provider: "google", status: 400, chargeUncertain: false, availabilityFailure: false, moderationBlocked: true });

  // Non-moderation HTTP 400 INVALID_ARGUMENT never falls back, even under availability_and_moderation.
  begins = []; receipts = [];
  globalThis.fetch = Object.assign(async () => Response.json({
    error: { code: 400, status: "INVALID_ARGUMENT", message: "Unsupported response_format parameter" },
  }, { status: 400 }), { preconnect: originalFetch.preconnect });
  await expect(generateVisualImage(
    { ...request, imageModel: "google:gemini-nano-banana-2.1" },
    journal,
    undefined,
    true,
    { model: "openai:gpt-image-2.6", trigger: "availability_and_moderation" },
  )).rejects.toThrow("google image HTTP 400");
  expect(begins).toEqual(["google"]);
  expect(receipts[0]).toMatchObject({ provider: "google", status: 400, availabilityFailure: false, moderationBlocked: false });

  // fallback model "none" disables fallback even on 503 outages; explicit google:gemini-3-pro-image fallback uses that model.
  begins = []; receipts = [];
  globalThis.fetch = Object.assign(async () => new Response("Service unavailable", { status: 503 }), { preconnect: originalFetch.preconnect });
  await expect(generateVisualImage(openAiRequest, journal, undefined, true, { model: "none" })).rejects.toThrow("openai image response was not valid JSON (HTTP 503)");
  expect(begins).toEqual(["openai"]);

  begins = []; receipts = []; calls = 0;
  let googleModelSent: string | undefined;
  globalThis.fetch = Object.assign(async (_url: unknown, init?: RequestInit) => {
    if (++calls === 1) return Response.json({ error: { code: "moderation_blocked", message: "Rejected by the safety system" } }, { status: 400 });
    googleModelSent = (JSON.parse(String(init?.body)) as { model?: string }).model;
    return googleSuccess();
  }, { preconnect: originalFetch.preconnect });
  const customFallback = await generateVisualImage(openAiRequest, journal, undefined, true, { model: "google:gemini-3-pro-image", trigger: "availability_and_moderation" });
  expect(begins).toEqual(["openai", "google"]);
  expect(googleModelSent).toBe("gemini-3-pro-image");
  expect(customFallback.receipt.model).toBe("gemini-3-pro-image");
  expect(receipts[0]).toMatchObject({ provider: "openai", status: 400, moderationBlocked: true });

  // in_progress leaves chargeUncertain=true and never falls back.
  begins = []; receipts = [];
  globalThis.fetch = Object.assign(async () => Response.json({
    id: "int_running",
    status: "in_progress",
    errors: [{ code: "UNAVAILABLE", message: "Still running" }],
  }), { preconnect: originalFetch.preconnect });
  await expect(generateVisualImage({ ...request, imageModel: "google:gemini-nano-banana-2.1" }, journal)).rejects.toThrow("google image interaction in_progress");
  expect(begins).toEqual(["google"]);
  expect(receipts[0]).toMatchObject({ provider: "google", status: 200, chargeUncertain: true, availabilityFailure: false, moderationBlocked: false });
});

test("adapts transparent character prompts to a flat neutral studio backdrop for Google without altering OpenAI prompts", async () => {
  const seenPrompts: string[] = [];
  const portrait = (await sharp({ create: { width: 1696, height: 2528, channels: 3, background: "#808080" } }).png().toBuffer()).toString("base64");
  globalThis.fetch = Object.assign(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { input: Array<{ type: string; content: Array<{ type: string; text?: string }> }> };
    seenPrompts.push(body.input[0]!.content[0]!.text!);
    return googleSuccess(portrait);
  }, { preconnect: originalFetch.preconnect });

  const result = await generateVisualImage({
    operation: "edit",
    background: "transparent",
    prompt: "Create a full-body werewolf form. Entire body visible, transparent background with real alpha, no scenery or floor.",
    width: 1024,
    height: 1536,
    references: [Buffer.from(png, "base64")],
    imageModel: "google:gemini-nano-banana-2.1",
  }, journal);

  expect(seenPrompts[0]).not.toContain("transparent background");
  expect(seenPrompts[0]).toContain("solid flat uniform neutral mid-grey (#808080) studio cyclorama background");
  expect(seenPrompts[0]).toContain("no checkerboard pattern");
  const meta = await sharp(result.image).metadata();
  expect([meta.width, meta.height]).toEqual([1024, 1536]);
});

test("retains transport evidence and never repeats an uncertain paid request", async () => {
  let calls = 0;
  globalThis.fetch = Object.assign(async () => { if (++calls === 1) throw new TypeError("network"); return googleSuccess(); }, { preconnect: originalFetch.preconnect });
  await expect(generateVisualImage(request, journal)).rejects.toThrow("payment outcome is uncertain");
  expect(begins).toEqual(["google"]);
  expect(receipts[0]?.chargeUncertain).toBe(true);
  expect(receipts[0]?.failure).toMatchObject({ kind: "transport", name: "TypeError", message: "network" });
});

test("does not mask authentication failure or malformed successful output with fallback", async () => {
  for (const response of [Response.json({ error: "unauthorized" }, { status: 401 }), Response.json({ data: [] })]) {
    begins = []; receipts = [];
    globalThis.fetch = Object.assign(async () => response, { preconnect: originalFetch.preconnect });
    await expect(generateVisualImage(openAiRequest, journal)).rejects.toThrow();
    expect(begins).toEqual(["openai"]);
    expect(receipts).toHaveLength(1);
  }
});

test("durable reservation failure prevents any network request", async () => {
  let calls = 0;
  globalThis.fetch = Object.assign(async () => { calls++; return googleSuccess(); }, { preconnect: originalFetch.preconnect });
  await expect(generateVisualImage(request, { ...journal, begin: async () => { throw new Error("Already dispatched"); } })).rejects.toThrow("Already dispatched");
  expect(calls).toBe(0);
});

test.each(["opaque", "transparent"] as const)("retains a completed %s response and corrupt source when image decoding fails", async background => {
  const source = Buffer.from("not an image");
  const retained: Uint8Array[] = [];
  png = source.toString("base64");
  journal.finish = async (receipt, image) => { receipts.push(receipt); if (image) retained.push(image); };
  globalThis.fetch = Object.assign(async () => success(), { preconnect: originalFetch.preconnect });
  await expect(generateVisualImage({ ...openAiRequest, background }, journal)).rejects.toThrow();
  expect(begins).toEqual(["openai"]);
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toMatchObject({ status: 200, chargeUncertain: false, usage: { output_tokens: 10 } });
  expect(receipts[0]!.failure).toBeDefined();
  expect(Buffer.from(retained[0]!)).toEqual(source);
});


test("rejects invalid image dimensions before reserving a paid attempt", async () => {
  for (const [width, height] of [[512, 864], [1025, 1024], [4096, 1024], [3840, 3840], [3840, 768]]) {
    await expect(generateVisualImage({ ...request, width: width!, height: height! }, journal)).rejects.toThrow("Invalid visual image request");
  }
  expect(begins).toHaveLength(0);
});

test("google NB3 honors explicit 1K imageSize and minimal thinkingLevel when requested", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return googleSuccess();
    },
    { preconnect: originalFetch.preconnect },
  );

  await generateVisualImage(
    { ...request, width: 1024, height: 1536, background: "opaque", imageSize: "1K", thinkingLevel: "minimal" },
    journal,
  );
  await generateVisualImage(
    { ...request, width: 1024, height: 1536, background: "opaque" },
    journal,
  );

  expect(bodies[0]?.response_format).toMatchObject({
    type: "image",
    image_size: "1K",
    aspect_ratio: "2:3",
    mime_type: "image/png",
    background: "opaque",
  });
  expect(bodies[0]?.generation_config).toEqual({ thinking_level: "minimal" });

  expect(bodies[1]?.response_format).toMatchObject({
    type: "image",
    image_size: "2K",
    aspect_ratio: "2:3",
  });
  expect(bodies[1]?.generation_config).toBeUndefined();
});

test("pre-dispatch WIF authentication failures abort without opening journal or triggering fallback, and 401->failed-refresh closes uncharged", async () => {
  const prevIdp = process.env.OPENAI_IDENTITY_PROVIDER_ID;
  const prevSa = process.env.OPENAI_SERVICE_ACCOUNT_ID;
  const prevAccess = process.env.AWS_ACCESS_KEY_ID;
  const prevSecret = process.env.AWS_SECRET_ACCESS_KEY;
  process.env.OPENAI_IDENTITY_PROVIDER_ID = "idp_test";
  process.env.OPENAI_SERVICE_ACCOUNT_ID = "sa_test";
  process.env.AWS_ACCESS_KEY_ID = "ASIATEST";
  process.env.AWS_SECRET_ACCESS_KEY = "test-secret";
  resetAwsOidcTokenCacheForTests();
  try {
    // 1. Pre-dispatch auth failure with fallback ENABLED must NOT open journal or fall back to secondary provider
    globalThis.fetch = Object.assign(
      async () => new Response("<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>", { status: 403 }),
      { preconnect: originalFetch.preconnect },
    );
    await expect(
      generateVisualImage(openAiRequest, journal, undefined, true, { model: "google:gemini-nano-banana-3", trigger: "availability_and_moderation" }),
    ).rejects.toThrow(/Failed to authenticate openai image request before dispatch/i);
    expect(begins).toHaveLength(0);
    expect(receipts).toHaveLength(0);

    // 2. First attempt reaches provider -> 401, then refresh STS call fails -> journal closes with chargeUncertain=false
    resetAwsOidcTokenCacheForTests();
    let stsCalls = 0;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
          stsCalls += 1;
          if (stsCalls === 1) {
            return new Response(
              `<?xml version="1.0"?><GetWebIdentityTokenResponse><GetWebIdentityTokenResult><WebIdentityToken>a.b.c</WebIdentityToken><Expiration>2027-01-01T00:05:00Z</Expiration></GetWebIdentityTokenResult></GetWebIdentityTokenResponse>`,
              { status: 200 },
            );
          }
          return new Response("<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>", { status: 403 });
        }
        if (url === "https://auth.openai.com/oauth/token") {
          return Response.json({ access_token: "oa-token-1", expires_in: 300 });
        }
        return new Response("unauthorized", { status: 401 });
      },
      { preconnect: originalFetch.preconnect },
    );
    await expect(
      generateVisualImage(openAiRequest, journal, undefined, true, { model: "google:gemini-nano-banana-3", trigger: "availability_and_moderation" }),
    ).rejects.toThrow(/authentication refresh failed after HTTP 401/i);
    expect(begins).toEqual(["openai"]);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      provider: "openai",
      status: 401,
      chargeUncertain: false,
      availabilityFailure: false,
    });

    // 3. Provider returns 401, then refresh STS call throws native TimeoutError -> still closes uncharged (no replay started)
    begins = [];
    receipts = [];
    resetAwsOidcTokenCacheForTests();
    stsCalls = 0;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
          stsCalls += 1;
          if (stsCalls === 1) {
            return new Response(
              `<?xml version="1.0"?><GetWebIdentityTokenResponse><GetWebIdentityTokenResult><WebIdentityToken>a.b.c</WebIdentityToken><Expiration>2027-01-01T00:05:00Z</Expiration></GetWebIdentityTokenResult></GetWebIdentityTokenResponse>`,
              { status: 200 },
            );
          }
          throw new DOMException("The operation timed out.", "TimeoutError");
        }
        if (url === "https://auth.openai.com/oauth/token") {
          return Response.json({ access_token: "oa-token-timeout-1", expires_in: 300 });
        }
        return new Response("unauthorized", { status: 401 });
      },
      { preconnect: originalFetch.preconnect },
    );
    await expect(
      generateVisualImage(openAiRequest, journal, undefined, true, { model: "google:gemini-nano-banana-3", trigger: "availability_and_moderation" }),
    ).rejects.toThrow(/authentication refresh failed after HTTP 401/i);
    expect(begins).toEqual(["openai"]);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      provider: "openai",
      status: 401,
      chargeUncertain: false,
      availabilityFailure: false,
    });
  } finally {
    resetAwsOidcTokenCacheForTests();
    if (prevIdp === undefined) delete process.env.OPENAI_IDENTITY_PROVIDER_ID; else process.env.OPENAI_IDENTITY_PROVIDER_ID = prevIdp;
    if (prevSa === undefined) delete process.env.OPENAI_SERVICE_ACCOUNT_ID; else process.env.OPENAI_SERVICE_ACCOUNT_ID = prevSa;
    if (prevAccess === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = prevAccess;
    if (prevSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = prevSecret;
  }
});

test("cancellation during WIF token exchange or journal persistence never transmits or leaves chargeUncertain=true for visual image or scene localization", async () => {
  const prevIdp = process.env.OPENAI_IDENTITY_PROVIDER_ID;
  const prevSa = process.env.OPENAI_SERVICE_ACCOUNT_ID;
  const prevAccess = process.env.AWS_ACCESS_KEY_ID;
  const prevSecret = process.env.AWS_SECRET_ACCESS_KEY;
  const prevRegion = process.env.AWS_REGION;
  const prevTokenUrl = process.env.OPENAI_OAUTH_TOKEN_URL;
  process.env.OPENAI_IDENTITY_PROVIDER_ID = "idp_cancel_test";
  process.env.OPENAI_SERVICE_ACCOUNT_ID = "sa_cancel_test";
  process.env.AWS_ACCESS_KEY_ID = "ASIATEST";
  process.env.AWS_SECRET_ACCESS_KEY = "test-secret";
  process.env.AWS_REGION = "us-west-1";
  delete process.env.OPENAI_OAUTH_TOKEN_URL;
  resetAwsOidcTokenCacheForTests();

  const stsOkXml = `<?xml version="1.0"?><GetWebIdentityTokenResponse><GetWebIdentityTokenResult><WebIdentityToken>a.b.c</WebIdentityToken><Expiration>2099-01-01T00:05:00Z</Expiration></GetWebIdentityTokenResult></GetWebIdentityTokenResponse>`;
  const pngBytes = new Uint8Array(Buffer.from(png, "base64"));
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  try {
    // 1. generateVisualImage: cancellation during WIF token exchange -> 0 journal opens, 0 image HTTP calls
    let stsEntered!: () => void;
    const stsEnteredPromise = new Promise<void>((resolve) => { stsEntered = resolve; });
    let releaseSts!: () => void;
    const stsGate = new Promise<void>((resolve) => { releaseSts = resolve; });
    let markOauthSettled!: () => void;
    const oauthSettled = new Promise<void>((resolve) => { markOauthSettled = resolve; });
    let imageHttpCalls = 0;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
          stsEntered();
          await stsGate;
          return new Response(stsOkXml, { status: 200 });
        }
        if (url === "https://auth.openai.com/oauth/token") {
          markOauthSettled();
          return Response.json({ access_token: "oa-cancel-token", expires_in: 300 });
        }
        imageHttpCalls += 1;
        return success();
      },
      { preconnect: originalFetch.preconnect },
    );

    const imgWifAbort = new AbortController();
    const imgWifReason = new Error("SIGTERM during image WIF exchange");
    const imgWifPromise = generateVisualImage(openAiRequest, journal, imgWifAbort.signal);
    await Promise.race([
      stsEnteredPromise,
      imgWifPromise.then(
        () => { throw new Error("resolved before STS"); },
        (err) => { throw new Error(`rejected before STS: ${String(err)}`); },
      ),
    ]);
    imgWifAbort.abort(imgWifReason);
    let imgWifErr: unknown;
    try {
      await imgWifPromise;
    } catch (error) {
      imgWifErr = error;
    }
    releaseSts();
    await oauthSettled;
    await flushMicrotasks();
    expect(imgWifErr).toBe(imgWifReason);
    expect(begins).toHaveLength(0);
    expect(receipts).toHaveLength(0);
    expect(imageHttpCalls).toBe(0);

    // 2. generateVisualImage: cancellation DURING journal.begin -> 0 image HTTP calls, receipt closes status=0, chargeUncertain=false, aborted=true, cost=0
    begins = [];
    receipts = [];
    imageHttpCalls = 0;
    resetAwsOidcTokenCacheForTests();
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) return new Response(stsOkXml, { status: 200 });
        if (url === "https://auth.openai.com/oauth/token") return Response.json({ access_token: "oa-journal-cancel", expires_in: 300 });
        imageHttpCalls += 1;
        return success();
      },
      { preconnect: originalFetch.preconnect },
    );
    const imgJournalAbort = new AbortController();
    const imgJournalReason = new Error("SIGTERM during journal.begin");
    let markBeginEntered!: () => void;
    const beginEntered = new Promise<void>((resolve) => { markBeginEntered = resolve; });
    let releaseBegin!: () => void;
    const beginGate = new Promise<void>((resolve) => { releaseBegin = resolve; });
    const gatedJournal: VisualImageJournal = {
      async begin({ provider }) {
        begins.push(provider);
        markBeginEntered();
        await beginGate;
      },
      async finish(receipt) {
        receipts.push(receipt);
      },
    };
    const imgJournalPromise = generateVisualImage(openAiRequest, gatedJournal, imgJournalAbort.signal);
    await Promise.race([
      beginEntered,
      imgJournalPromise.then(
        () => { throw new Error("resolved before journal.begin"); },
        (err) => { throw new Error(`rejected before journal.begin: ${String(err)}`); },
      ),
    ]);
    imgJournalAbort.abort(imgJournalReason);
    releaseBegin();
    let imgJournalErr: unknown;
    try {
      await imgJournalPromise;
    } catch (error) {
      imgJournalErr = error;
    }
    expect(imgJournalErr).toBe(imgJournalReason);
    expect(imageHttpCalls).toBe(0);
    expect(begins).toEqual(["openai"]);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      provider: "openai",
      status: 0,
      chargeUncertain: false,
      aborted: true,
    });
    expect(visualReceiptCostMicrousd(receipts[0]!)).toBe(0);

    // 3. generateVisualImage: cancellation during gated post-401 refresh settles immediately, closes status=401/chargeUncertain=false/aborted=true/cost=0, and never replays
    begins = [];
    receipts = [];
    imageHttpCalls = 0;
    resetAwsOidcTokenCacheForTests();
    let img401StsCalls = 0;
    let markImgRefreshEntered!: () => void;
    const imgRefreshEntered = new Promise<void>((resolve) => { markImgRefreshEntered = resolve; });
    let releaseImgRefresh!: () => void;
    const imgRefreshGate = new Promise<void>((resolve) => { releaseImgRefresh = resolve; });
    let markImgRefreshOauthSettled!: () => void;
    const imgRefreshOauthSettled = new Promise<void>((resolve) => { markImgRefreshOauthSettled = resolve; });
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
          img401StsCalls += 1;
          if (img401StsCalls === 2) {
            markImgRefreshEntered();
            await imgRefreshGate;
          }
          return new Response(stsOkXml, { status: 200 });
        }
        if (url === "https://auth.openai.com/oauth/token") {
          if (img401StsCalls >= 2) markImgRefreshOauthSettled();
          return Response.json({ access_token: `oa-401-${img401StsCalls}`, expires_in: 300 });
        }
        imageHttpCalls += 1;
        return new Response("unauthorized", { status: 401 });
      },
      { preconnect: originalFetch.preconnect },
    );
    const img401Abort = new AbortController();
    const img401Reason = new Error("SIGTERM during image 401 refresh");
    const img401Promise = generateVisualImage(openAiRequest, journal, img401Abort.signal);
    await Promise.race([
      imgRefreshEntered,
      img401Promise.then(
        () => { throw new Error("resolved before 401 refresh"); },
        (err) => { throw new Error(`rejected before 401 refresh: ${String(err)}`); },
      ),
    ]);
    img401Abort.abort(img401Reason);
    let img401Err: unknown;
    try {
      await img401Promise;
    } catch (error) {
      img401Err = error;
    }
    // Must settle and finish the journal BEFORE the stalled refresh STS call is released.
    expect(img401Err).toBe(img401Reason);
    expect(begins).toEqual(["openai"]);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      provider: "openai",
      status: 401,
      chargeUncertain: false,
      aborted: true,
    });
    expect(visualReceiptCostMicrousd(receipts[0]!)).toBe(0);
    expect(imageHttpCalls).toBe(1);
    releaseImgRefresh();
    await imgRefreshOauthSettled;
    await flushMicrotasks();
    expect(imageHttpCalls).toBe(1);
    expect(receipts).toHaveLength(1);

    // 4. localizeVisualScene: cancellation during WIF token exchange -> 0 journal opens, 0 HTTP calls
    begins = [];
    receipts = [];
    resetAwsOidcTokenCacheForTests();
    let locStsEntered!: () => void;
    const locStsEnteredPromise = new Promise<void>((resolve) => { locStsEntered = resolve; });
    let releaseLocSts!: () => void;
    const locStsGate = new Promise<void>((resolve) => { releaseLocSts = resolve; });
    let markLocOauthSettled!: () => void;
    const locOauthSettled = new Promise<void>((resolve) => { markLocOauthSettled = resolve; });
    let locHttpCalls = 0;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
          locStsEntered();
          await locStsGate;
          return new Response(stsOkXml, { status: 200 });
        }
        if (url === "https://auth.openai.com/oauth/token") {
          markLocOauthSettled();
          return Response.json({ access_token: "oa-loc-cancel", expires_in: 300 });
        }
        locHttpCalls += 1;
        return Response.json({ status: "completed", output: [] });
      },
      { preconnect: originalFetch.preconnect },
    );
    const locWifAbort = new AbortController();
    const locWifReason = new Error("SIGTERM during localization WIF exchange");
    const locWifPromise = localizeVisualScene({
      scene: pngBytes,
      references: [{ image: pngBytes, players: [{ id: "p1", name: "Alice" }] }],
      signal: locWifAbort.signal,
      journal,
    });
    await Promise.race([
      locStsEnteredPromise,
      locWifPromise.then(
        () => { throw new Error("resolved before localization STS"); },
        (err) => { throw new Error(`rejected before localization STS: ${String(err)}`); },
      ),
    ]);
    locWifAbort.abort(locWifReason);
    let locWifErr: unknown;
    try {
      await locWifPromise;
    } catch (error) {
      locWifErr = error;
    }
    releaseLocSts();
    await locOauthSettled;
    await flushMicrotasks();
    expect(locWifErr).toBe(locWifReason);
    expect(begins).toHaveLength(0);
    expect(receipts).toHaveLength(0);
    expect(locHttpCalls).toBe(0);

    // 5. localizeVisualScene: cancellation DURING journal.begin -> 0 HTTP calls, receipt closes status=0, chargeUncertain=false, aborted=true, cost=0
    begins = [];
    receipts = [];
    locHttpCalls = 0;
    resetAwsOidcTokenCacheForTests();
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) return new Response(stsOkXml, { status: 200 });
        if (url === "https://auth.openai.com/oauth/token") return Response.json({ access_token: "oa-loc-journal-cancel", expires_in: 300 });
        locHttpCalls += 1;
        return Response.json({ status: "completed", output: [] });
      },
      { preconnect: originalFetch.preconnect },
    );
    const locJournalAbort = new AbortController();
    const locJournalReason = new Error("SIGTERM during localization journal.begin");
    let markLocBeginEntered!: () => void;
    const locBeginEntered = new Promise<void>((resolve) => { markLocBeginEntered = resolve; });
    let releaseLocBegin!: () => void;
    const locBeginGate = new Promise<void>((resolve) => { releaseLocBegin = resolve; });
    const gatedLocJournal: VisualImageJournal = {
      async begin({ provider }) {
        begins.push(provider);
        markLocBeginEntered();
        await locBeginGate;
      },
      async finish(receipt) {
        receipts.push(receipt);
      },
    };
    const locJournalPromise = localizeVisualScene({
      scene: pngBytes,
      references: [{ image: pngBytes, players: [{ id: "p1", name: "Alice" }] }],
      signal: locJournalAbort.signal,
      journal: gatedLocJournal,
    });
    await Promise.race([
      locBeginEntered,
      locJournalPromise.then(
        () => { throw new Error("resolved before localization journal.begin"); },
        (err) => { throw new Error(`rejected before localization journal.begin: ${String(err)}`); },
      ),
    ]);
    locJournalAbort.abort(locJournalReason);
    releaseLocBegin();
    let locJournalErr: unknown;
    try {
      await locJournalPromise;
    } catch (error) {
      locJournalErr = error;
    }
    expect(locJournalErr).toBe(locJournalReason);
    expect(locHttpCalls).toBe(0);
    expect(begins).toEqual(["openai"]);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      provider: "openai",
      status: 0,
      chargeUncertain: false,
      aborted: true,
    });
    expect(visualReceiptCostMicrousd(receipts[0]!)).toBe(0);

    // 6. localizeVisualScene: cancellation during gated post-401 refresh settles immediately, closes status=401/chargeUncertain=false/aborted=true/cost=0, and never replays
    begins = [];
    receipts = [];
    locHttpCalls = 0;
    resetAwsOidcTokenCacheForTests();
    let loc401StsCalls = 0;
    let markLocRefreshEntered!: () => void;
    const locRefreshEntered = new Promise<void>((resolve) => { markLocRefreshEntered = resolve; });
    let releaseLocRefresh!: () => void;
    const locRefreshGate = new Promise<void>((resolve) => { releaseLocRefresh = resolve; });
    let markLocRefreshOauthSettled!: () => void;
    const locRefreshOauthSettled = new Promise<void>((resolve) => { markLocRefreshOauthSettled = resolve; });
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("https://sts.us-west-1.amazonaws.com/")) {
          loc401StsCalls += 1;
          if (loc401StsCalls === 2) {
            markLocRefreshEntered();
            await locRefreshGate;
          }
          return new Response(stsOkXml, { status: 200 });
        }
        if (url === "https://auth.openai.com/oauth/token") {
          if (loc401StsCalls >= 2) markLocRefreshOauthSettled();
          return Response.json({ access_token: `oa-loc-401-${loc401StsCalls}`, expires_in: 300 });
        }
        locHttpCalls += 1;
        return new Response("unauthorized", { status: 401 });
      },
      { preconnect: originalFetch.preconnect },
    );
    const loc401Abort = new AbortController();
    const loc401Reason = new Error("SIGTERM during localization 401 refresh");
    const loc401Promise = localizeVisualScene({
      scene: pngBytes,
      references: [{ image: pngBytes, players: [{ id: "p1", name: "Alice" }] }],
      signal: loc401Abort.signal,
      journal,
    });
    await Promise.race([
      locRefreshEntered,
      loc401Promise.then(
        () => { throw new Error("resolved before localization 401 refresh"); },
        (err) => { throw new Error(`rejected before localization 401 refresh: ${String(err)}`); },
      ),
    ]);
    loc401Abort.abort(loc401Reason);
    let loc401Err: unknown;
    try {
      await loc401Promise;
    } catch (error) {
      loc401Err = error;
    }
    expect(loc401Err).toBe(loc401Reason);
    expect(begins).toEqual(["openai"]);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      provider: "openai",
      status: 401,
      chargeUncertain: false,
      aborted: true,
    });
    expect(visualReceiptCostMicrousd(receipts[0]!)).toBe(0);
    expect(locHttpCalls).toBe(1);
    releaseLocRefresh();
    await locRefreshOauthSettled;
    await flushMicrotasks();
    expect(locHttpCalls).toBe(1);
    expect(receipts).toHaveLength(1);
  } finally {
    resetAwsOidcTokenCacheForTests();
    if (prevIdp === undefined) delete process.env.OPENAI_IDENTITY_PROVIDER_ID; else process.env.OPENAI_IDENTITY_PROVIDER_ID = prevIdp;
    if (prevSa === undefined) delete process.env.OPENAI_SERVICE_ACCOUNT_ID; else process.env.OPENAI_SERVICE_ACCOUNT_ID = prevSa;
    if (prevAccess === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = prevAccess;
    if (prevSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = prevSecret;
    if (prevRegion === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = prevRegion;
    if (prevTokenUrl === undefined) delete process.env.OPENAI_OAUTH_TOKEN_URL; else process.env.OPENAI_OAUTH_TOKEN_URL = prevTokenUrl;
  }
});
