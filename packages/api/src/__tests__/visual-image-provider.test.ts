import { afterEach, beforeEach, expect, test } from "bun:test";
import sharp from "sharp";
import { generateVisualImage, type VisualImageJournal, type VisualImageReceipt } from "../services/visual-image-provider";

const originalFetch = globalThis.fetch;
const originalOpenai = process.env.OPENAI_API_KEY;
const originalGemini = process.env.GEMINI_API_KEY;
let receipts: VisualImageReceipt[];
let begins: string[];
let journal: VisualImageJournal;
let png: string;
const request = { operation: "create" as const, background: "opaque" as const, prompt: "An empty lounge", width: 1024, height: 1024, references: [] };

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

test("new compositions with references still use Flare; targeted edits use Sunburst, medium, and transparent PNG", async () => {
  const bodies: FormData[] = [];
  png=(await sharp({create:{width:16,height:16,channels:4,background:{r:0,g:0,b:0,alpha:0}}}).composite([{input:await sharp({create:{width:8,height:8,channels:4,background:"#fff"}}).png().toBuffer(),top:4,left:4}]).png().toBuffer()).toString("base64");
  globalThis.fetch = Object.assign(async (_url: unknown, init?: RequestInit) => { bodies.push(init!.body as FormData); return success(); }, { preconnect: originalFetch.preconnect });
  await generateVisualImage({ ...request, background: "transparent", references: [Buffer.from(png, "base64")] }, journal);
  await generateVisualImage({ ...request, operation: "edit", background: "transparent", references: [Buffer.from(png, "base64")] }, journal);
  expect(bodies.map(body => body.get("model"))).toEqual(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]);
  expect(bodies.map(body => body.get("quality"))).toEqual(["medium", "medium"]);
  expect(bodies.map(body => body.get("background"))).toEqual(["transparent", "transparent"]);
  expect(bodies.map(body => body.get("output_format"))).toEqual(["png", "png"]);
});

test("native alpha survives normalization without opaque padding", async () => {
  const transparent = await sharp({create:{width:16,height:16,channels:4,background:{r:0,g:0,b:0,alpha:0}}}).png().toBuffer();
  png=(await sharp(transparent).composite([{input:await sharp({create:{width:8,height:8,channels:4,background:"#fff"}}).png().toBuffer(),top:4,left:4}]).png().toBuffer()).toString("base64");
  globalThis.fetch = Object.assign(async () => success(), { preconnect: originalFetch.preconnect });
  const result=await generateVisualImage({...request,background:"transparent",width:1024,height:1536},journal);
  expect((await sharp(result.image).stats()).isOpaque).toBe(false);
});

test("journals a successful primary render without calling fallback", async () => {
  globalThis.fetch = Object.assign(async () => success(), { preconnect: originalFetch.preconnect });
  const result = await generateVisualImage(request, journal);
  expect(begins).toEqual(["openai"]);
  expect(receipts[0]?.chargeUncertain).toBe(false);
  const metadata = await sharp(result.image).metadata();
  expect([metadata.width, metadata.height]).toEqual([1024, 1024]);
});

test("falls back once to Google Nano Banana for an OpenAI HTML service outage and records both attempts", async () => {
  let calls = 0;
  globalThis.fetch = Object.assign(async () => ++calls === 1 ? new Response("Service unavailable", { status: 503 }) : googleSuccess(), { preconnect: originalFetch.preconnect });
  await generateVisualImage(request, journal);
  expect(begins).toEqual(["openai", "google"]);
  expect(receipts.map((receipt) => receipt.status)).toEqual([503, 200]);
  expect(receipts[0]?.chargeUncertain).toBe(true);
  expect(receipts[1]?.model).toBe("gemini-nano-banana-2.1");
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
  // 2:1 harmonization edit omits aspect_ratio so Gemini can inherit the assembly ratio
  await generateVisualImage({ ...request, operation: "edit", width: 3072, height: 1536, references: [ref], imageModel: "google:gemini-3-pro-image" }, journal);
  // 2:1 empty panorama uses 21:9
  await generateVisualImage({ ...request, operation: "create", width: 3072, height: 1536, references: [], imageModel: "google:gemini-nano-banana-2.1" }, journal);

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
    response_format: { type: "image", image_size: "2K" },
  });
  expect(seen[1]!.body.response_format).not.toHaveProperty("mime_type");
  expect(seen[1]!.body.response_format).not.toHaveProperty("delivery");
  expect(seen[1]!.body.response_format).not.toHaveProperty("aspect_ratio");
  expect(seen[2]!.body.response_format).toMatchObject({ aspect_ratio: "21:9", image_size: "2K" });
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
  await expect(generateVisualImage(request, journal, undefined, true, { model: "none" })).rejects.toThrow("openai image response was not valid JSON (HTTP 503)");
  expect(begins).toEqual(["openai"]);

  begins = []; receipts = []; calls = 0;
  let googleModelSent: string | undefined;
  globalThis.fetch = Object.assign(async (_url: unknown, init?: RequestInit) => {
    if (++calls === 1) return Response.json({ error: { code: "moderation_blocked", message: "Rejected by the safety system" } }, { status: 400 });
    googleModelSent = (JSON.parse(String(init?.body)) as { model?: string }).model;
    return googleSuccess();
  }, { preconnect: originalFetch.preconnect });
  const customFallback = await generateVisualImage(request, journal, undefined, true, { model: "google:gemini-3-pro-image", trigger: "availability_and_moderation" });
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
  globalThis.fetch = Object.assign(async () => { if (++calls === 1) throw new TypeError("network"); return success(); }, { preconnect: originalFetch.preconnect });
  await expect(generateVisualImage(request, journal)).rejects.toThrow("payment outcome is uncertain");
  expect(begins).toEqual(["openai"]);
  expect(receipts[0]?.chargeUncertain).toBe(true);
  expect(receipts[0]?.failure).toMatchObject({ kind: "transport", name: "TypeError", message: "network" });
});

test("does not mask authentication failure or malformed successful output with fallback", async () => {
  for (const response of [Response.json({ error: "unauthorized" }, { status: 401 }), Response.json({ data: [] })]) {
    begins = []; receipts = [];
    globalThis.fetch = Object.assign(async () => response, { preconnect: originalFetch.preconnect });
    await expect(generateVisualImage(request, journal)).rejects.toThrow();
    expect(begins).toEqual(["openai"]);
    expect(receipts).toHaveLength(1);
  }
});

test("durable reservation failure prevents any network request", async () => {
  let calls = 0;
  globalThis.fetch = Object.assign(async () => { calls++; return success(); }, { preconnect: originalFetch.preconnect });
  await expect(generateVisualImage(request, { ...journal, begin: async () => { throw new Error("Already dispatched"); } })).rejects.toThrow("Already dispatched");
  expect(calls).toBe(0);
});

test.each(["opaque", "transparent"] as const)("retains a completed %s response and corrupt source when image decoding fails", async background => {
  const source = Buffer.from("not an image");
  const retained: Uint8Array[] = [];
  png = source.toString("base64");
  journal.finish = async (receipt, image) => { receipts.push(receipt); if (image) retained.push(image); };
  globalThis.fetch = Object.assign(async () => success(), { preconnect: originalFetch.preconnect });
  await expect(generateVisualImage({ ...request, background }, journal)).rejects.toThrow();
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
