import { beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { resetAwsOidcTokenCacheForTests } from "@influence/engine/aws-oidc-auth";
import { assignPlayerVoice, HOUSE_VOICE, type VoiceAssignment } from "@influence/engine/voice-catalog";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { readJson, readPayload, storeBinary, storeJson } from "../services/payload-storage.js";
import { audioRecipe, audioSourceHash, type AudioSourceManifest } from "../services/audio-source.js";
import { sha256StableJson } from "../services/stable-hash.js";
import {
  AudioProviderFailure,
  estimateAudioClipRetryBudgetUsd,
  estimateAudioClipUsd,
  extractAudioProviderErrorDetail,
  generateGeminiAudio,
  measureAudio,
  parseRetryAfterMs,
  transcodeAudioToMp3,
} from "../services/audio-provider.js";
import { retryAudioTrack, runAudioTrack } from "../services/audio-tracks.js";
import { executeAsyncJob } from "../services/async-job-runner.js";
import { setCloudJobTransportForTests } from "../services/cloud-job-dispatcher.js";
import { prepareVoiceSamples, voiceSampleId } from "../services/voice-samples.js";
import { createGeminiBatchClient, type GeminiBatchClient } from "../services/audio-gemini-batch.js";

let db: DrizzleDB;
beforeEach(async () => { db = await setupTestDB(); });

function synthWavBytes(): Uint8Array {
  const res = Bun.spawnSync([
    "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.25",
    "-ar", "24000", "-ac", "1", "-f", "wav", "pipe:1",
  ], { stdout: "pipe", stderr: "pipe", timeout: 15_000 });
  if (res.exitCode !== 0) throw new Error("ffmpeg wav fixture failed");
  return new Uint8Array(res.stdout);
}

test("generateGeminiAudio calls Interactions API with flex tier, translates delivery tags, and transcodes WAV to MP3", async () => {
  const previousKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "provider-free-gemini-key";
  try {
    const wavBase64 = Buffer.from(synthWavBytes()).toString("base64");
    const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const mockFetch: typeof fetch = (async (input, init) => {
      calls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({
        id: "interaction-tts-1",
        service_tier: "flex",
        output_audio: { mime_type: "audio/wav", data: wavBase64 },
        usage: { input_tokens: 18, output_tokens: 8 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const voice = assignPlayerVoice("agent-gemini", "female", "google-zephyr");
    const recipe = audioRecipe(
      {
        momentId: "m-1",
        speakerId: "agent-gemini",
        text: "Stay quiet. Trust no one.",
        synthesisText: "<whisper>[sigh] Stay quiet.[pause] Trust no one.</whisper>",
        context: "night-speech",
        eventSequence: 10,
        audiences: ["omniscient"],
      },
      voice,
    );

    const result = await generateGeminiAudio(recipe, undefined, { geminiServiceTier: "flex", fetchImpl: mockFetch });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(calls[0]!.headers["x-goog-api-key"]).toBe("provider-free-gemini-key");
    expect(calls[0]!.body).toMatchObject({
      model: "gemini-3.8-flash-tts",
      service_tier: "flex",
      response_format: { type: "audio", mime_type: "audio/wav", sample_rate: 24000 },
      generation_config: { speech_config: [{ voice: "Zephyr" }] },
    });
    const inputContent = ((calls[0]!.body.input as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content[0])!;
    expect(inputContent.text).toBe("<sigh> Stay quiet. <short pause> Trust no one.");
    expect(inputContent.annotations).toEqual([{ type: "speech_metadata", style: "whispering urgently" }]);
    expect(result.evidence).toMatchObject({
      provider: "google",
      model: "gemini-3.8-flash-tts",
      requestedServiceTier: "flex",
      effectiveServiceTier: "flex",
      interactionId: "interaction-tts-1",
    });
    const durationMs = await measureAudio(result.bytes);
    expect(durationMs).toBeGreaterThan(200);
    expect(durationMs).toBeLessThan(600);
  } finally {
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  }
});

test("flex_fallback runs Flex on attempts 1-2 and automatically falls back to Standard on attempt 3", async () => {
  const gameId = "audio-flex-fallback";
  await db.insert(schema.games).values({ id: gameId, slug: gameId, gameKind: "werewolf", status: "in_progress", config: '{"audioMode":true}' });
  const googleVoice = assignPlayerVoice("agent-g", "male", "google-puck");
  const voices = { house: HOUSE_VOICE, player: googleVoice };
  const source: AudioSourceManifest = {
    version: 1,
    gameId,
    throughEventSequence: 5,
    lines: [{
      momentId: "clip-1",
      speakerId: "player",
      text: "Check the votes.",
      synthesisText: "Check the votes.",
      context: "speech",
      eventSequence: 5,
      audiences: ["mystery", "omniscient"],
    }],
  };
  const recipe = audioRecipe(source.lines[0]!, googleVoice);
  const [track] = await db.insert(schema.gameAudioTracks).values({
    gameId,
    mode: "live",
    geminiDeliveryMode: "flex_fallback",
    active: true,
    voices: await storeJson(voices),
    manifest: await storeJson(source),
    budgetUsd: estimateAudioClipRetryBudgetUsd(recipe.synthesisText.length, "google", "flex_fallback"),
    throughEventSequence: 5,
  }).returning();
  await db.insert(schema.gameAudioClips).values({
    trackId: track!.id,
    momentId: "clip-1",
    sourceHash: audioSourceHash(source.lines[0]!),
    recipeHash: sha256StableJson(recipe),
    recipe: await storeJson(recipe),
  });

  const tiers: string[] = [];
  const mp3 = await transcodeAudioToMp3(synthWavBytes(), "audio/wav", 24000);
  await runAudioTrack(
    db,
    async (_recipe, _signal, options) => {
      const tier = options?.geminiServiceTier ?? "unset";
      tiers.push(tier);
      if (tier === "flex") {
        throw new AudioProviderFailure("Gemini Flex capacity shed (503)", true, { status: 503, requestedServiceTier: "flex" });
      }
      return { bytes: mp3, durationMs: 260, evidence: { provider: "google", effectiveServiceTier: tier } };
    },
    undefined,
    track!.id,
    { backoffMs: () => 0 },
  );

  expect(tiers).toEqual(["flex", "flex", "standard"]);
  const [updated] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(updated!.status).toBe("ready");
  expect(await db.select().from(schema.gameAudioAttempts)).toHaveLength(3);
});

test("flex-only backfill never silently upgrades to Standard when Flex sheds capacity", async () => {
  const gameId = "audio-flex-only";
  await db.insert(schema.games).values({ id: gameId, slug: gameId, gameKind: "werewolf", status: "completed", config: "{}" });
  const googleVoice = assignPlayerVoice("agent-f", "female", "google-kore");
  const voices = { house: HOUSE_VOICE, player: googleVoice };
  const source: AudioSourceManifest = {
    version: 1,
    gameId,
    throughEventSequence: 5,
    lines: [{
      momentId: "clip-flex",
      speakerId: "player",
      text: "Hold steady.",
      synthesisText: "Hold steady.",
      context: "speech",
      eventSequence: 5,
      audiences: ["omniscient"],
    }],
  };
  const recipe = audioRecipe(source.lines[0]!, googleVoice);
  const [track] = await db.insert(schema.gameAudioTracks).values({
    gameId,
    mode: "backfill",
    geminiDeliveryMode: "flex",
    voices: await storeJson(voices),
    manifest: await storeJson(source),
    budgetUsd: estimateAudioClipRetryBudgetUsd(recipe.synthesisText.length, "google", "flex"),
    throughEventSequence: 5,
  }).returning();
  await db.insert(schema.gameAudioClips).values({
    trackId: track!.id,
    momentId: "clip-flex",
    sourceHash: audioSourceHash(source.lines[0]!),
    recipeHash: sha256StableJson(recipe),
    recipe: await storeJson(recipe),
  });

  const tiers: string[] = [];
  await runAudioTrack(
    db,
    async (_recipe, _signal, options) => {
      tiers.push(options?.geminiServiceTier ?? "unset");
      throw new AudioProviderFailure("Gemini Flex busy (429)", true, { status: 429 });
    },
    undefined,
    track!.id,
    { backoffMs: () => 0 },
  );

  expect(tiers).toEqual(["flex", "flex", "flex"]);
  const [failed] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(failed!.status).toBe("failed");

  // Producer can override delivery mode to Standard on retry.
  await retryAudioTrack(db, gameId, track!.id, { geminiDeliveryMode: "standard" });
  const retryTiers: string[] = [];
  const mp3 = await transcodeAudioToMp3(synthWavBytes(), "audio/wav", 24000);
  await runAudioTrack(
    db,
    async (_recipe, _signal, options) => {
      retryTiers.push(options?.geminiServiceTier ?? "unset");
      return { bytes: mp3, durationMs: 260, evidence: { provider: "google", effectiveServiceTier: options?.geminiServiceTier } };
    },
    undefined,
    track!.id,
    { backoffMs: () => 0 },
  );
  expect(retryTiers).toEqual(["standard"]);
  const [ready] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(ready!.status).toBe("ready");
  expect(ready!.geminiDeliveryMode).toBe("standard");
});

test("mixed xAI + Gemini batch backfill runs xAI synchronously, submits Gemini JSONL batch, polls asynchronously, and publishes all clips", async () => {
  const gameId = "audio-mixed-batch";
  await db.insert(schema.games).values({ id: gameId, slug: gameId, gameKind: "werewolf", status: "completed", config: "{}" });
  const googleVoice = assignPlayerVoice("agent-b", "female", "google-sulafat");
  const voices: Record<string, VoiceAssignment> = { house: HOUSE_VOICE, player: googleVoice };
  const source: AudioSourceManifest = {
    version: 1,
    gameId,
    throughEventSequence: 12,
    lines: [
      { momentId: "house-1", speakerId: null, text: "Night falls.", synthesisText: "Night falls.", context: "speech", eventSequence: 10, audiences: ["mystery", "omniscient"] },
      { momentId: "player-1", speakerId: "player", text: "Watch the quiet ones.", synthesisText: "<soft>Watch the quiet ones.</soft>", context: "night-speech", eventSequence: 12, audiences: ["omniscient"] },
    ],
  };
  const [track] = await db.insert(schema.gameAudioTracks).values({
    gameId,
    mode: "backfill",
    geminiDeliveryMode: "batch",
    voices: await storeJson(voices),
    manifest: await storeJson(source),
    budgetUsd: estimateAudioClipRetryBudgetUsd(12, "xai") + estimateAudioClipRetryBudgetUsd(34, "google", "batch"),
    throughEventSequence: 12,
  }).returning();
  const insertedClips: Array<typeof schema.gameAudioClips.$inferSelect> = [];
  for (const line of source.lines) {
    const voice = voices[line.speakerId ?? "house"]!;
    const recipe = audioRecipe(line, voice);
    const [row] = await db.insert(schema.gameAudioClips).values({
      trackId: track!.id,
      momentId: line.momentId,
      sourceHash: audioSourceHash(line),
      recipeHash: sha256StableJson(recipe),
      recipe: await storeJson(recipe),
    }).returning();
    insertedClips.push(row!);
  }

  const wavBase64 = Buffer.from(synthWavBytes()).toString("base64");
  const mp3 = await transcodeAudioToMp3(synthWavBytes(), "audio/wav", 24000);
  const xaiCalls: string[] = [];
  let uploadedJsonl = "";
  let pollStep = 0;

  const batchClient: GeminiBatchClient = {
    async uploadJsonl(_displayName, jsonl) {
      uploadedJsonl = jsonl;
      return { name: "files/batch-input-1" };
    },
    async createBatch() {
      return { name: "batches/job-1", state: "JOB_STATE_PENDING", raw: { name: "batches/job-1" } };
    },
    async getBatch(jobName) {
      pollStep++;
      if (pollStep === 1) {
        return { name: jobName, state: "JOB_STATE_RUNNING", raw: { state: "JOB_STATE_RUNNING" } };
      }
      return { name: jobName, state: "JOB_STATE_SUCCEEDED", outputFileName: "files/batch-output-1", raw: { state: "JOB_STATE_SUCCEEDED" } };
    },
    async downloadFile() {
      const playerClipId = insertedClips[1]!.id;
      return `${JSON.stringify({
        key: playerClipId,
        response: {
          candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/wav", data: wavBase64 } }] } }],
          usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 7 },
        },
      })}\n`;
    },
  };

  const syncProvider = async (recipe: ReturnType<typeof audioRecipe>) => {
    xaiCalls.push(recipe.voice.provider);
    return { bytes: mp3, durationMs: 260, evidence: { provider: recipe.voice.provider } };
  };

  // Pass 1: synthesizes xAI clip, uploads Gemini JSONL batch, releases lease as queued with future nextPollAt.
  await runAudioTrack(db, syncProvider, undefined, track!.id, { batchClient });
  expect(xaiCalls).toEqual(["xai"]);
  expect(uploadedJsonl).toContain(insertedClips[1]!.id);
  expect(uploadedJsonl).toContain("Sulafat");
  const uploadedLine = JSON.parse(uploadedJsonl.trim()) as {
    key: string;
    request: { contents: Array<{ parts: Array<{ text: string; speechMetadata?: { style?: string } }> }> };
  };
  expect(uploadedLine.request.contents[0]!.parts[0]!.text).toBe("Watch the quiet ones.");
  expect(uploadedLine.request.contents[0]!.parts[0]!.text).not.toContain("Speak in this style");
  expect(uploadedLine.request.contents[0]!.parts[0]!.speechMetadata?.style).toBe("soft, hushed, low volume");
  let [stateRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(stateRow!.status).toBe("queued");
  expect(stateRow!.geminiBatchState?.jobName).toBe("batches/job-1");
  expect(Date.parse(stateRow!.geminiBatchState?.nextPollAt ?? "")).toBeGreaterThan(Date.now());

  // Before nextPollAt elapses, neither localhost polling nor an early wakeup re-claims the track.
  const claimedEarly = await runAudioTrack(db, syncProvider, undefined, track!.id, { batchClient });
  expect(claimedEarly).toBe(false);
  expect(pollStep).toBe(0);

  // Fast-forward nextPollAt so Pass 2 is due.
  await db.update(schema.gameAudioTracks).set({
    geminiBatchState: { ...stateRow!.geminiBatchState!, nextPollAt: new Date(Date.now() - 1_000).toISOString() },
  }).where(eq(schema.gameAudioTracks.id, track!.id));

  // Pass 2: polls JOB_STATE_RUNNING -> stays queued without re-submitting.
  await runAudioTrack(db, syncProvider, undefined, track!.id, { batchClient, batchPollDelaySeconds: () => 0 });
  expect(xaiCalls).toEqual(["xai"]);
  [stateRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(stateRow!.status).toBe("queued");
  expect(stateRow!.geminiBatchState?.pollCount).toBe(1);

  // Pass 3: polls JOB_STATE_SUCCEEDED -> downloads JSONL, transcodes WAV->MP3, publishes track.
  await runAudioTrack(db, syncProvider, undefined, track!.id, { batchClient, batchPollDelaySeconds: () => 0 });
  [stateRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(stateRow!.status).toBe("ready");
  expect(stateRow!.active).toBe(true);
  expect(stateRow!.geminiBatchState).toBeNull();
  const versions = await db.select().from(schema.gameAudioVersions);
  expect(versions).toHaveLength(2);
  for (const version of versions) {
    expect((await readPayload(version.audio)).byteLength).toBeGreaterThan(0);
  }
  const attempts = await db.select().from(schema.gameAudioAttempts);
  expect(attempts).toHaveLength(2);
  const batchEvidence = await readJson(attempts.find(a => a.clipId === insertedClips[1]!.id)!.evidence!);
  expect(batchEvidence).toMatchObject({ provider: "google", mode: "batch", jobName: "batches/job-1" });
});

test("provider-aware pricing estimates reflect Flex/Batch 50% discount vs Standard", () => {
  expect(estimateAudioClipUsd(1_000_000, "xai")).toBe(15);
  expect(estimateAudioClipUsd(1_000_000, "google", "flex")).toBe(20);
  expect(estimateAudioClipUsd(1_000_000, "google", "batch")).toBe(20);
  expect(estimateAudioClipUsd(1_000_000, "google", "standard")).toBe(40);
  expect(estimateAudioClipRetryBudgetUsd(1_000_000, "google", "flex_fallback")).toBe(80);
});

test("parseRetryAfterMs extracts wait durations from Retry-After headers and Gemini 429 error bodies", () => {
  const emptyHeaders = { headers: new Headers() };
  expect(
    parseRetryAfterMs(
      emptyHeaders,
      '{"error":{"message":"Rate limit exceeded for model gemini-3.8-flash-tts (limit: 10 requests per minute on Tier 1). Please retry in 39s or upgrade your tier.","code":"too_many_requests"}}',
    ),
  ).toBe(40_500);
  expect(parseRetryAfterMs(emptyHeaders, '{"retryDelay":"12.5s"}')).toBe(14_000);
  expect(parseRetryAfterMs({ headers: new Headers({ "retry-after": "20" }) }, "")).toBe(21_500);
  expect(parseRetryAfterMs(emptyHeaders, "Please retry in 8m 0s.")).toBe(481_500);
  expect(parseRetryAfterMs(emptyHeaders, "Please retry in 30m 0s.")).toBe(900_000);
  expect(parseRetryAfterMs(emptyHeaders, "generic error")).toBeUndefined();

  expect(
    extractAudioProviderErrorDetail('{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded for metric\\nflex_tts"}}'),
  ).toBe("RESOURCE_EXHAUSTED — Quota exceeded for metric flex_tts");
  expect(
    extractAudioProviderErrorDetail("Bearer secret-token-123 failed on https://api.test?key=abc123"),
  ).toBe("Bearer [redacted] failed on https://api.test?key=[redacted]");
  expect(extractAudioProviderErrorDetail("<html><body>502 Bad Gateway</body></html>")).toBeNull();
});

test("runAudioTrack honors HTTP 429 Retry-After without burning billed attempts or prematurely escalating flex_fallback to Standard", async () => {
  const gameId = "audio-429-pacing";
  await db.insert(schema.games).values({ id: gameId, slug: gameId, gameKind: "werewolf", status: "in_progress", config: '{"audioMode":true}' });
  const googleVoice = assignPlayerVoice("agent-rl", "female", "google-despina");
  const voices = { house: HOUSE_VOICE, player: googleVoice };
  const source: AudioSourceManifest = {
    version: 1,
    gameId,
    throughEventSequence: 5,
    lines: [{
      momentId: "clip-429",
      speakerId: "player",
      text: "Wait a moment.",
      synthesisText: "Wait a moment.",
      context: "speech",
      eventSequence: 5,
      audiences: ["omniscient"],
    }],
  };
  const recipe = audioRecipe(source.lines[0]!, googleVoice);
  const [track] = await db.insert(schema.gameAudioTracks).values({
    gameId,
    mode: "live",
    geminiDeliveryMode: "flex_fallback",
    active: true,
    voices: await storeJson(voices),
    manifest: await storeJson(source),
    budgetUsd: estimateAudioClipRetryBudgetUsd(recipe.synthesisText.length, "google", "flex_fallback"),
    throughEventSequence: 5,
  }).returning();
  await db.insert(schema.gameAudioClips).values({
    trackId: track!.id,
    momentId: "clip-429",
    sourceHash: audioSourceHash(source.lines[0]!),
    recipeHash: sha256StableJson(recipe),
    recipe: await storeJson(recipe),
  });

  const tiers: string[] = [];
  const observedRetryAfters: (number | undefined)[] = [];
  const mp3 = await transcodeAudioToMp3(synthWavBytes(), "audio/wav", 24000);
  let calls = 0;
  await runAudioTrack(
    db,
    async (_recipe, _signal, options) => {
      tiers.push(options?.geminiServiceTier ?? "unset");
      if (++calls <= 3) {
        throw new AudioProviderFailure("Gemini audio request failed (429)", true, { status: 429 }, { status: 429, retryAfterMs: 39_500 });
      }
      return { bytes: mp3, durationMs: 260, evidence: { provider: "google", effectiveServiceTier: options?.geminiServiceTier } };
    },
    undefined,
    track!.id,
    {
      backoffMs: (_attempt, _provider, retryAfterMs) => {
        observedRetryAfters.push(retryAfterMs);
        return 0;
      },
    },
  );

  // All 4 dispatches stayed on Flex; the 3 unbilled 429s did not burn the 3-attempt cap or escalate to Standard.
  expect(tiers).toEqual(["flex", "flex", "flex", "flex"]);
  expect(observedRetryAfters).toEqual([39_500, 39_500, 39_500]);
  const [readyTrack] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(readyTrack!.status).toBe("ready");
  expect(readyTrack!.reservedCharacters).toBe(recipe.synthesisText.length);
  const attempts = await db.select().from(schema.gameAudioAttempts);
  expect(attempts).toHaveLength(4);
  expect(attempts.filter(a => a.status === "failed").every(a => a.billableCharacters === 0)).toBe(true);
});

test("prepareVoiceSamples retries HTTP 429 honoring retryAfterMs and safely resumes prior 429 needs_reconciliation rows", async () => {
  const mp3 = await transcodeAudioToMp3(synthWavBytes(), "audio/wav", 24000);
  // Seed a prior 429 needs_reconciliation row (as left by an interrupted Tier 1 run).
  const despinaId = voiceSampleId("google-despina");
  await db.insert(schema.voiceSamples).values({
    id: despinaId,
    status: "needs_reconciliation",
    evidence: await storeJson({ failure: { status: 429, response: "Rate limit exceeded" } }),
  });

  const sleeps: number[] = [];
  let despinaCalls = 0;
  await prepareVoiceSamples(db, {
    provider: "google",
    sleepMs: async (ms) => { sleeps.push(ms); },
    log: () => {},
    audioProvider: async (recipe) => {
      if (recipe.voice.voiceId === "google-despina" && ++despinaCalls === 1) {
        throw new AudioProviderFailure("Gemini audio request failed (429)", true, { status: 429 }, { status: 429, retryAfterMs: 41_000 });
      }
      return { bytes: mp3, evidence: { provider: "google", status: 200 } };
    },
  });

  expect(despinaCalls).toBe(2);
  expect(sleeps).toEqual([41_000]);
  const readySamples = await db.select().from(schema.voiceSamples).where(eq(schema.voiceSamples.status, "ready"));
  expect(readySamples).toHaveLength(30);
});

test("executeAsyncJob polls pending Gemini batch jobs with zero DB queries via stateless SQS payload and wakes DB once on completion", async () => {
  const prevQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/house-async-jobs";
  const sent: Array<{ delaySeconds: number; body: Record<string, unknown> }> = [];
  setCloudJobTransportForTests({
    async send(input) {
      sent.push({
        delaySeconds: input.delaySeconds ?? 0,
        body: JSON.parse(input.body) as Record<string, unknown>,
      });
      return { messageId: `msg-${sent.length}` };
    },
  });

  try {
    const [game] = await db.insert(schema.games).values({
      id: crypto.randomUUID(),
      slug: "gemini-batch-zero-db",
      status: "completed",
      config: JSON.stringify({ visibility: "public" }),
    }).returning();
    const googleVoice = assignPlayerVoice("zero-db-p1", "female", "google-sulafat");
    const voices: Record<string, VoiceAssignment> = { house: HOUSE_VOICE, p1: googleVoice };
    const source: AudioSourceManifest = {
      version: 1,
      gameId: game!.id,
      throughEventSequence: 5,
      lines: [
        { momentId: "m-google", eventSequence: 5, speakerId: "p1", context: "speech", text: "Hold the line.", synthesisText: "Hold the line.", audiences: ["public"] },
      ],
    };
    const [track] = await db.insert(schema.gameAudioTracks).values({
      gameId: game!.id,
      mode: "backfill",
      geminiDeliveryMode: "batch",
      active: false,
      status: "queued",
      voices: await storeJson(voices),
      manifest: await storeJson(source),
      budgetUsd: estimateAudioClipRetryBudgetUsd(14, "google", "batch"),
      throughEventSequence: 5,
    }).returning();
    const recipe = audioRecipe(source.lines[0]!, googleVoice);
    const [clip] = await db.insert(schema.gameAudioClips).values({
      trackId: track!.id,
      momentId: "m-google",
      sourceHash: audioSourceHash(source.lines[0]!),
      recipeHash: sha256StableJson(recipe),
      recipe: await storeJson(recipe),
    }).returning();

    const wavBase64 = Buffer.from(synthWavBytes()).toString("base64");
    let getBatchCalls = 0;
    const batchClient: GeminiBatchClient = {
      async uploadJsonl() { return { name: "files/zero-db-in" }; },
      async createBatch() { return { name: "batches/zero-db-1", state: "JOB_STATE_PENDING", raw: {} }; },
      async getBatch(jobName) {
        getBatchCalls++;
        if (getBatchCalls === 1) {
          return { name: jobName, state: "JOB_STATE_RUNNING", raw: { state: "JOB_STATE_RUNNING" } };
        }
        return { name: jobName, state: "JOB_STATE_SUCCEEDED", outputFileName: "files/zero-db-out", raw: { state: "JOB_STATE_SUCCEEDED" } };
      },
      async downloadFile() {
        return `${JSON.stringify({
          key: clip!.id,
          response: {
            candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/wav", data: wavBase64 } }] } }],
          },
        })}\n`;
      },
    };

    // Submit batch via executeAsyncJob -> enqueues stateless SQS payload with geminiBatchJobName.
    await executeAsyncJob(db, { schema: "house.async-job.v1", kind: "audio_track", targetId: track!.id }, {
      runtime: "lambda",
      geminiBatchClient: batchClient,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.delaySeconds).toBe(60);
    expect(sent[0]!.body.payload).toEqual({ geminiBatchJobName: "batches/zero-db-1", pollCount: 1 });

    // Poll while JOB_STATE_RUNNING with a throwing zero-DB proxy -> 0 Postgres calls, schedules next delayed SQS poll.
    const zeroDb = new Proxy({} as DrizzleDB, {
      get() { throw new Error("Aurora must not be woken during pending Gemini batch poll"); },
    });
    const pendingOutcome = await executeAsyncJob(zeroDb, {
      schema: "house.async-job.v1",
      kind: "audio_track",
      targetId: track!.id,
      payload: sent[0]!.body.payload as Record<string, unknown>,
    }, { runtime: "lambda", geminiBatchClient: batchClient });
    expect(pendingOutcome.status).toBe("batch_pending");
    expect(getBatchCalls).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.delaySeconds).toBe(180);
    expect(sent[1]!.body.payload).toEqual({ geminiBatchJobName: "batches/zero-db-1", pollCount: 2 });

    // Terminal JOB_STATE_SUCCEEDED -> wakes DB once, reuses prefetched status (still only 2 getBatch calls total), publishes track even though nextPollAt is still in the future.
    const completedOutcome = await executeAsyncJob(db, {
      schema: "house.async-job.v1",
      kind: "audio_track",
      targetId: track!.id,
      payload: sent[1]!.body.payload as Record<string, unknown>,
    }, { runtime: "lambda", geminiBatchClient: batchClient });
    expect(completedOutcome.status).toBe("processed");
    expect(getBatchCalls).toBe(2);
    const [readyTrack] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
    expect(readyTrack!.status).toBe("ready");
    expect(readyTrack!.active).toBe(true);
    expect(readyTrack!.geminiBatchState).toBeNull();

    // A stale SQS message for an abandoned batch jobName is safely ignored.
    const staleOutcome = await executeAsyncJob(db, {
      schema: "house.async-job.v1",
      kind: "audio_track",
      targetId: track!.id,
      payload: { geminiBatchJobName: "batches/stale-old-job", pollCount: 3 },
    }, {
      runtime: "lambda",
      geminiBatchClient: {
        ...batchClient,
        async getBatch(jobName) { return { name: jobName, state: "JOB_STATE_EXPIRED", raw: {} }; },
      },
    });
    expect(staleOutcome.status).toBe("idle");
  } finally {
    setCloudJobTransportForTests(null);
    if (prevQueueUrl === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
  }
});

test("Gemini batch requeues cleanly on pre-dispatch upload abort, renews lease during ingestion, and preserves already accepted clips on resume", async () => {
  const gameId = crypto.randomUUID();
  await db.insert(schema.games).values({ id: gameId, slug: "gemini-batch-preemption", status: "completed", config: "{}" });
  const googleVoice = assignPlayerVoice("preempt-p1", "female", "google-sulafat");
  const voices: Record<string, VoiceAssignment> = { house: HOUSE_VOICE, p1: googleVoice };
  const source: AudioSourceManifest = {
    version: 1,
    gameId,
    throughEventSequence: 20,
    lines: [
      { momentId: "m-1", eventSequence: 10, speakerId: "p1", context: "speech", text: "First line.", synthesisText: "First line.", audiences: ["public"] },
      { momentId: "m-2", eventSequence: 20, speakerId: "p1", context: "thinking", text: "Second line.", synthesisText: "Second line.", audiences: ["public"] },
    ],
  };
  const totalChars = source.lines.reduce((sum, l) => sum + l.synthesisText.length, 0);
  const [track] = await db.insert(schema.gameAudioTracks).values({
    gameId,
    mode: "backfill",
    geminiDeliveryMode: "batch",
    active: false,
    status: "queued",
    voices: await storeJson(voices),
    manifest: await storeJson(source),
    budgetUsd: estimateAudioClipRetryBudgetUsd(totalChars, "google", "batch"),
    throughEventSequence: 20,
  }).returning();
  const insertedClips: Array<typeof schema.gameAudioClips.$inferSelect> = [];
  for (const line of source.lines) {
    const recipe = audioRecipe(line, googleVoice);
    const [clip] = await db.insert(schema.gameAudioClips).values({
      trackId: track!.id,
      momentId: line.momentId,
      sourceHash: audioSourceHash(line),
      recipeHash: sha256StableJson(recipe),
      recipe: await storeJson(recipe),
    }).returning();
    insertedClips.push(clip!);
  }

  // 1. Pre-dispatch SIGTERM during uploadJsonl releases reservations, restores clip attempts/status, and requeues.
  const uploadAbort = new AbortController();
  let createBatchCalled = false;
  const abortingUploadClient: GeminiBatchClient = {
    async uploadJsonl() {
      uploadAbort.abort(new Error("SIGTERM"));
      throw new Error("aborted during upload");
    },
    async createBatch() {
      createBatchCalled = true;
      return { name: "batches/never", state: "JOB_STATE_PENDING", raw: {} };
    },
    async getBatch(jobName) { return { name: jobName, state: "JOB_STATE_PENDING", raw: {} }; },
    async downloadFile() { return ""; },
  };
  const uploadRes = await runAudioTrack(db, undefined, uploadAbort.signal, track!.id, { batchClient: abortingUploadClient });
  expect(uploadRes).toBe(false);
  expect(createBatchCalled).toBe(false);
  let [trackRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(trackRow!.status).toBe("queued");
  expect(trackRow!.reservedCharacters).toBe(0);
  expect(trackRow!.geminiBatchState).toBeNull();
  const clipsAfterUploadAbort = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.trackId, track!.id));
  expect(clipsAfterUploadAbort.every(c => c.status === "pending" && c.attempts === 0)).toBe(true);

  // 2. Submit batch cleanly.
  const wavBase64 = Buffer.from(synthWavBytes()).toString("base64");
  const jsonlOutput = insertedClips.map(c => JSON.stringify({
    key: c.id,
    response: { candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/wav", data: wavBase64 } }] } }] },
  })).join("\n") + "\n";

  const submitClient: GeminiBatchClient = {
    async uploadJsonl() { return { name: "files/in-preempt" }; },
    async createBatch() { return { name: "batches/preempt-1", state: "JOB_STATE_PENDING", raw: {} }; },
    async getBatch(jobName) { return { name: jobName, state: "JOB_STATE_SUCCEEDED", outputFileName: "files/out-preempt", raw: {} }; },
    async downloadFile() { return jsonlOutput; },
  };
  await runAudioTrack(db, undefined, undefined, track!.id, {
    batchClient: submitClient,
    batchPollDelaySeconds: () => 0,
  });

  // 3. SIGTERM during downloadFile requeues with geminiBatchState intact instead of failing.
  const downloadAbort = new AbortController();
  const abortingDownloadClient: GeminiBatchClient = {
    ...submitClient,
    async downloadFile() {
      downloadAbort.abort(new Error("SIGTERM"));
      throw new Error("aborted during download");
    },
  };
  const dlRes = await runAudioTrack(db, undefined, downloadAbort.signal, track!.id, {
    batchClient: abortingDownloadClient,
    ignoreBatchPollSchedule: true,
  });
  expect(dlRes).toBe(false);
  [trackRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(trackRow!.status).toBe("queued");
  expect(trackRow!.geminiBatchState?.jobName).toBe("batches/preempt-1");

  // 4. Simulate partial ingestion: clip 0 was already accepted before a worker died, then worker 2 resumes
  //    and heartbeats its lease during slow download/ingestion without marking clip 0 failed.
  const firstClip = insertedClips[0]!;
  const mp3 = await transcodeAudioToMp3(synthWavBytes(), "audio/wav", 24000);
  const firstAudio = await storeBinary(mp3);
  const [firstVersion] = await db.insert(schema.gameAudioVersions).values({
    clipId: firstClip.id,
    recipeHash: firstClip.recipeHash,
    audio: firstAudio,
    durationMs: 250,
  }).returning();
  await db.update(schema.gameAudioClips).set({ status: "ready", activeVersionId: firstVersion!.id, error: null }).where(eq(schema.gameAudioClips.id, firstClip.id));
  const firstAttemptId = trackRow!.geminiBatchState!.attemptIdsByClipId[firstClip.id]!;
  await db.update(schema.gameAudioAttempts).set({ status: "succeeded" }).where(eq(schema.gameAudioAttempts.id, firstAttemptId));
  expect(mp3.byteLength).toBeGreaterThan(0);

  let leaseDuringDownload: Date | null = null;
  let initialLease: Date | null = null;
  const slowResumeClient: GeminiBatchClient = {
    ...submitClient,
    async downloadFile() {
      const [before] = await db.select({ leaseExpiresAt: schema.gameAudioTracks.leaseExpiresAt }).from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
      initialLease = before!.leaseExpiresAt;
      await new Promise(resolve => setTimeout(resolve, 120));
      const [after] = await db.select({ leaseExpiresAt: schema.gameAudioTracks.leaseExpiresAt }).from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
      leaseDuringDownload = after!.leaseExpiresAt;
      return jsonlOutput;
    },
  };
  await runAudioTrack(db, undefined, undefined, track!.id, {
    batchClient: slowResumeClient,
    ignoreBatchPollSchedule: true,
    leaseHeartbeatIntervalMs: 30,
  });

  expect(initialLease).not.toBeNull();
  expect(leaseDuringDownload).not.toBeNull();
  expect(leaseDuringDownload!.getTime()).toBeGreaterThan(initialLease!.getTime());

  [trackRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(trackRow!.status).toBe("ready");
  expect(trackRow!.active).toBe(true);
  expect(trackRow!.geminiBatchState).toBeNull();

  const finalClips = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.trackId, track!.id));
  expect(finalClips).toHaveLength(2);
  expect(finalClips.every(c => c.status === "ready" && c.activeVersionId !== null)).toBe(true);
  expect(finalClips.find(c => c.id === firstClip.id)!.activeVersionId).toBe(firstVersion!.id);
  const [firstAttemptFinal] = await db.select().from(schema.gameAudioAttempts).where(eq(schema.gameAudioAttempts.id, firstAttemptId));
  expect(firstAttemptFinal!.status).toBe("succeeded");
});

test("Gemini batch recovers in-flight createBatch SIGTERM within bounded attempts and retries transient 503 downloadFile without resubmitting paid work", async () => {
  const gameId = crypto.randomUUID();
  await db.insert(schema.games).values({ id: gameId, slug: "gemini-batch-create-and-read-retry", status: "completed", config: "{}" });
  const googleVoice = assignPlayerVoice("retry-p1", "female", "google-sulafat");
  const voices: Record<string, VoiceAssignment> = { house: HOUSE_VOICE, p1: googleVoice };
  const source: AudioSourceManifest = {
    version: 1,
    gameId,
    throughEventSequence: 10,
    lines: [
      { momentId: "m-1", eventSequence: 10, speakerId: "p1", context: "speech", text: "Hold steady.", synthesisText: "Hold steady.", audiences: ["public"] },
    ],
  };
  const chars = source.lines[0]!.synthesisText.length;
  const [track] = await db.insert(schema.gameAudioTracks).values({
    gameId,
    mode: "backfill",
    geminiDeliveryMode: "batch",
    active: false,
    status: "queued",
    voices: await storeJson(voices),
    manifest: await storeJson(source),
    budgetUsd: estimateAudioClipRetryBudgetUsd(chars, "google", "batch"),
    throughEventSequence: 10,
  }).returning();
  const recipe = audioRecipe(source.lines[0]!, googleVoice);
  const [clip] = await db.insert(schema.gameAudioClips).values({
    trackId: track!.id,
    momentId: "m-1",
    sourceHash: audioSourceHash(source.lines[0]!),
    recipeHash: sha256StableJson(recipe),
    recipe: await storeJson(recipe),
  }).returning();

  // 1. In-flight SIGTERM during createBatch consumes 1 bounded attempt/spend and requeues instead of failing.
  const createAbort = new AbortController();
  const abortingCreateClient: GeminiBatchClient = {
    async uploadJsonl() { return { name: "files/in-create-abort" }; },
    async createBatch() {
      createAbort.abort(new Error("SIGTERM"));
      throw new Error("aborted during createBatch");
    },
    async getBatch(jobName) { return { name: jobName, state: "JOB_STATE_PENDING", raw: {} }; },
    async downloadFile() { return ""; },
  };
  const createAbortRes = await runAudioTrack(db, undefined, createAbort.signal, track!.id, { batchClient: abortingCreateClient });
  expect(createAbortRes).toBe(false);
  let [trackRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(trackRow!.status).toBe("queued");
  expect(trackRow!.reservedCharacters).toBe(chars);
  expect(trackRow!.geminiBatchState).toBeNull();
  const [clipAfterCreateAbort] = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.id, clip!.id));
  expect(clipAfterCreateAbort!.status).toBe("pending");
  expect(clipAfterCreateAbort!.attempts).toBe(1);

  // 2. Next worker submits batch cleanly (attempt 2).
  const wavBase64 = Buffer.from(synthWavBytes()).toString("base64");
  const jsonlOutput = `${JSON.stringify({
    key: clip!.id,
    response: { candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/wav", data: wavBase64 } }] } }] },
  })}\n`;
  let createCalls = 0;
  let downloadCalls = 0;
  const flakyDownloadClient: GeminiBatchClient = {
    async uploadJsonl() { return { name: "files/in-retry-dl" }; },
    async createBatch() {
      createCalls++;
      return { name: "batches/retry-dl-1", state: "JOB_STATE_PENDING", raw: {} };
    },
    async getBatch(jobName) {
      return { name: jobName, state: "JOB_STATE_SUCCEEDED", outputFileName: "files/out-retry-dl", raw: {} };
    },
    async downloadFile() {
      downloadCalls++;
      if (downloadCalls === 1) {
        throw new AudioProviderFailure("Gemini batch result download failed (503)", true, { status: 503 }, { status: 503, retryAfterMs: 15_000 });
      }
      return jsonlOutput;
    },
  };
  await runAudioTrack(db, undefined, undefined, track!.id, {
    batchClient: flakyDownloadClient,
    batchPollDelaySeconds: () => 0,
  });
  expect(createCalls).toBe(1);

  // 3. First downloadFile throws retryable 503 -> requeues with persisted jobName + readRetries=1 (no failure, no resubmit).
  await runAudioTrack(db, undefined, undefined, track!.id, {
    batchClient: flakyDownloadClient,
    ignoreBatchPollSchedule: true,
    batchPollDelaySeconds: () => 0,
  });
  expect(downloadCalls).toBe(1);
  [trackRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(trackRow!.status).toBe("queued");
  expect(trackRow!.geminiBatchState?.jobName).toBe("batches/retry-dl-1");
  expect(trackRow!.geminiBatchState?.readRetries).toBe(1);

  // 4. Second downloadFile succeeds -> publishes track without ever calling createBatch a second time.
  await runAudioTrack(db, undefined, undefined, track!.id, {
    batchClient: flakyDownloadClient,
    ignoreBatchPollSchedule: true,
    batchPollDelaySeconds: () => 0,
  });
  expect(createCalls).toBe(1);
  expect(downloadCalls).toBe(2);
  [trackRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(trackRow!.status).toBe("ready");
  expect(trackRow!.active).toBe(true);
  expect(trackRow!.geminiBatchState).toBeNull();
});

test("long HTTP 429 rate-limit backoffs defer via retryAfterAt + delayed SQS job and persist rateLimitRetries across invocations", async () => {
  const prevQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/house-async-jobs";
  const sent: Array<{ delaySeconds: number; body: Record<string, unknown> }> = [];
  setCloudJobTransportForTests({
    async send(input) {
      sent.push({
        delaySeconds: input.delaySeconds ?? 0,
        body: JSON.parse(input.body) as Record<string, unknown>,
      });
      return { messageId: `msg-rl-${sent.length}` };
    },
  });

  try {
    const gameId = crypto.randomUUID();
    await db.insert(schema.games).values({ id: gameId, slug: "gemini-429-defer", status: "completed", config: "{}" });
    const googleVoice = assignPlayerVoice("rl-defer-p1", "female", "google-sulafat");
    const voices: Record<string, VoiceAssignment> = { house: HOUSE_VOICE, p1: googleVoice };
    const source: AudioSourceManifest = {
      version: 1,
      gameId,
      throughEventSequence: 10,
      lines: [
        { momentId: "m-rl", eventSequence: 10, speakerId: "p1", context: "speech", text: "Wait your turn.", synthesisText: "Wait your turn.", audiences: ["public"] },
      ],
    };
    const chars = source.lines[0]!.synthesisText.length;
    const [track] = await db.insert(schema.gameAudioTracks).values({
      gameId,
      mode: "backfill",
      geminiDeliveryMode: "flex",
      active: false,
      status: "queued",
      voices: await storeJson(voices),
      manifest: await storeJson(source),
      budgetUsd: estimateAudioClipRetryBudgetUsd(chars, "google", "flex"),
      throughEventSequence: 10,
    }).returning();
    const recipe = audioRecipe(source.lines[0]!, googleVoice);
    const [clip] = await db.insert(schema.gameAudioClips).values({
      trackId: track!.id,
      momentId: "m-rl",
      sourceHash: audioSourceHash(source.lines[0]!),
      recipeHash: sha256StableJson(recipe),
      recipe: await storeJson(recipe),
    }).returning();

    let calls = 0;
    const always429 = async () => {
      calls++;
      throw new AudioProviderFailure("Gemini audio request failed (429)", true, { status: 429 }, { status: 429, retryAfterMs: 40_000 });
    };

    // 12 separate invocations (simulating delayed SQS deliveries on backfill): each defers immediately
    // without sleeping, persists rateLimitRetries, sets retryAfterAt, and climbs up to 900s (15 min).
    for (let i = 1; i <= 12; i++) {
      const started = Date.now();
      const claimed = await runAudioTrack(db, always429, undefined, track!.id);
      expect(claimed).toBe(true);
      expect(Date.now() - started).toBeLessThan(5_000);

      const [tRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
      expect(tRow!.status).toBe("queued");
      expect(tRow!.retryAfterAt).not.toBeNull();
      expect(tRow!.retryAfterAt!.getTime()).toBeGreaterThan(Date.now());
      expect(tRow!.reservedCharacters).toBe(0);

      const [cRow] = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.id, clip!.id));
      expect(cRow!.rateLimitRetries).toBe(i);
      expect(cRow!.attempts).toBe(0);

      // Early claim before retryAfterAt elapses must return false without invoking provider.
      const earlyClaim = await runAudioTrack(db, always429, undefined, track!.id);
      expect(earlyClaim).toBe(false);
      expect(calls).toBe(i);

      // Fast-forward retryAfterAt for the next simulated delivery.
      await db.update(schema.gameAudioTracks).set({ retryAfterAt: new Date(Date.now() - 1_000) }).where(eq(schema.gameAudioTracks.id, track!.id));
    }

    expect(sent.length).toBe(12);
    expect(sent[0]!.delaySeconds).toBe(40);
    expect(sent[4]!.delaySeconds).toBe(405);
    expect(sent[5]!.delaySeconds).toBe(900);
    expect(sent[11]!.delaySeconds).toBe(900);

    // 13th consecutive 429 exhausts the backfill unbilled 429 cap (12) and fails the track cleanly
    // WITHOUT burning billed attempts, charging reservedCharacters, or dropping backoff back to 5s.
    await runAudioTrack(db, always429, undefined, track!.id);
    const [trackAfter13th] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
    expect(trackAfter13th!.status).toBe("failed");
    expect(trackAfter13th!.reservedCharacters).toBe(0);
    const [clipAfter13th] = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.id, clip!.id));
    expect(clipAfter13th!.status).toBe("failed");
    expect(clipAfter13th!.rateLimitRetries).toBe(12);
    expect(clipAfter13th!.attempts).toBe(0);
    expect(calls).toBe(13);
  } finally {
    setCloudJobTransportForTests(null);
    if (prevQueueUrl === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
  }
});

test("createGeminiBatchClient wraps download/status transport failures as retryable AudioProviderFailure while preserving caller aborts", async () => {
  const transportClient = createGeminiBatchClient("test-key", (async () => {
    throw new Error("ECONNRESET");
  }) as unknown as typeof fetch);

  await expect(transportClient.downloadFile("files/out-1")).rejects.toMatchObject({
    name: "Error",
    retryable: true,
    message: expect.stringContaining("transport failed"),
  });
  await expect(transportClient.getBatch("batches/job-1")).rejects.toMatchObject({
    retryable: true,
    message: expect.stringContaining("transport failed"),
  });

  // Body read failure after 200 OK also wraps as retryable AudioProviderFailure.
  const brokenBodyClient = createGeminiBatchClient("test-key", (async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    async text() { throw new Error("socket closed mid-stream"); },
  }) as unknown as Response) as unknown as typeof fetch);
  let caughtBodyError: unknown;
  try {
    await brokenBodyClient.downloadFile("files/out-2");
  } catch (error) {
    caughtBodyError = error;
  }
  expect(caughtBodyError).toBeInstanceOf(AudioProviderFailure);
  expect((caughtBodyError as AudioProviderFailure).retryable).toBe(true);

  // Caller abort is preserved directly (not wrapped as AudioProviderFailure) so RequeueAbortedAudioTrack fires.
  const callerAbort = new AbortController();
  const abortClient = createGeminiBatchClient("test-key", (async () => {
    callerAbort.abort(new Error("SIGTERM"));
    throw new Error("caller aborted");
  }) as unknown as typeof fetch);
  let caughtAbortError: unknown;
  try {
    await abortClient.downloadFile("files/out-3", callerAbort.signal);
  } catch (error) {
    caughtAbortError = error;
  }
  expect(caughtAbortError).not.toBeInstanceOf(AudioProviderFailure);
});

test("transient pre-dispatch uploadJsonl 503 releases reservations, increments rateLimitRetries, defers via retryAfterAt, and succeeds on retry", async () => {
  const gameId = crypto.randomUUID();
  await db.insert(schema.games).values({ id: gameId, slug: "gemini-batch-upload-retry", status: "completed", config: "{}" });
  const googleVoice = assignPlayerVoice("upload-retry-p1", "female", "google-sulafat");
  const voices: Record<string, VoiceAssignment> = { house: HOUSE_VOICE, p1: googleVoice };
  const source: AudioSourceManifest = {
    version: 1,
    gameId,
    throughEventSequence: 10,
    lines: [
      { momentId: "m-up", eventSequence: 10, speakerId: "p1", context: "speech", text: "Upload cleanly.", synthesisText: "Upload cleanly.", audiences: ["public"] },
    ],
  };
  const chars = source.lines[0]!.synthesisText.length;
  const [track] = await db.insert(schema.gameAudioTracks).values({
    gameId,
    mode: "backfill",
    geminiDeliveryMode: "batch",
    active: false,
    status: "queued",
    voices: await storeJson(voices),
    manifest: await storeJson(source),
    budgetUsd: estimateAudioClipRetryBudgetUsd(chars, "google", "batch"),
    throughEventSequence: 10,
  }).returning();
  const recipe = audioRecipe(source.lines[0]!, googleVoice);
  const [clip] = await db.insert(schema.gameAudioClips).values({
    trackId: track!.id,
    momentId: "m-up",
    sourceHash: audioSourceHash(source.lines[0]!),
    recipeHash: sha256StableJson(recipe),
    recipe: await storeJson(recipe),
  }).returning();

  let uploadCalls = 0;
  let createCalls = 0;
  const flakyUploadClient: GeminiBatchClient = {
    async uploadJsonl() {
      uploadCalls++;
      if (uploadCalls === 1) {
        throw new AudioProviderFailure("Gemini batch file upload failed (503)", true, { status: 503 }, { status: 503, retryAfterMs: 20_000 });
      }
      return { name: "files/in-upload-ok" };
    },
    async createBatch() {
      createCalls++;
      if (createCalls === 1) {
        throw new AudioProviderFailure("Gemini batch creation failed (429)", true, { status: 429 }, { status: 429, retryAfterMs: 30_000 });
      }
      return { name: "batches/upload-ok-1", state: "JOB_STATE_PENDING", raw: {} };
    },
    async getBatch(jobName) { return { name: jobName, state: "JOB_STATE_PENDING", raw: {} }; },
    async downloadFile() { return ""; },
  };

  // Pass 1: uploadJsonl fails with retryable 503 -> releases reservation, restores clip to pending (attempts=0, rateLimitRetries=1), defers via retryAfterAt.
  await runAudioTrack(db, undefined, undefined, track!.id, { batchClient: flakyUploadClient });
  expect(uploadCalls).toBe(1);
  expect(createCalls).toBe(0);
  let [trackRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(trackRow!.status).toBe("queued");
  expect(trackRow!.reservedCharacters).toBe(0);
  expect(trackRow!.retryAfterAt).not.toBeNull();
  expect(trackRow!.retryAfterAt!.getTime()).toBeGreaterThan(Date.now());
  const [clipAfterUpload503] = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.id, clip!.id));
  expect(clipAfterUpload503!.status).toBe("pending");
  expect(clipAfterUpload503!.attempts).toBe(0);
  expect(clipAfterUpload503!.rateLimitRetries).toBe(1);

  // Pass 2: uploadJsonl succeeds, createBatch rejects with HTTP 429 -> releases unbilled reservation, increments rateLimitRetries=2, defers cleanly.
  await db.update(schema.gameAudioTracks).set({ retryAfterAt: new Date(Date.now() - 1_000) }).where(eq(schema.gameAudioTracks.id, track!.id));
  await runAudioTrack(db, undefined, undefined, track!.id, { batchClient: flakyUploadClient });
  expect(uploadCalls).toBe(2);
  expect(createCalls).toBe(1);
  [trackRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(trackRow!.status).toBe("queued");
  expect(trackRow!.reservedCharacters).toBe(0);
  expect(trackRow!.retryAfterAt).not.toBeNull();
  const [clipAfterCreate429] = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.id, clip!.id));
  expect(clipAfterCreate429!.status).toBe("pending");
  expect(clipAfterCreate429!.attempts).toBe(0);
  expect(clipAfterCreate429!.rateLimitRetries).toBe(2);

  // Fast-forward retryAfterAt -> Pass 3 uploads and submits the batch cleanly.
  await db.update(schema.gameAudioTracks).set({ retryAfterAt: new Date(Date.now() - 1_000) }).where(eq(schema.gameAudioTracks.id, track!.id));
  await runAudioTrack(db, undefined, undefined, track!.id, { batchClient: flakyUploadClient, batchPollDelaySeconds: () => 0 });
  expect(uploadCalls).toBe(3);
  expect(createCalls).toBe(2);
  [trackRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
  expect(trackRow!.status).toBe("queued");
  expect(trackRow!.geminiBatchState?.jobName).toBe("batches/upload-ok-1");
});

test("mixed backfill finishes xAI clips when Google is deferred on 429, and flex_fallback escalates to Standard after Flex 429 exhaustion", async () => {
  const mp3 = await transcodeAudioToMp3(synthWavBytes(), "audio/wav", 24000);

  // 1) Mixed track: Google clip 1 hits deferred 429 -> Google clip 2 skipped (pending), xAI clip STILL finishes before track defers.
  const mixedGameId = crypto.randomUUID();
  await db.insert(schema.games).values({ id: mixedGameId, slug: "mixed-429-isolation", status: "completed", config: "{}" });
  const googleVoice = assignPlayerVoice("mix-iso-p1", "female", "google-despina");
  const voices: Record<string, VoiceAssignment> = { house: HOUSE_VOICE, p1: googleVoice };
  const source: AudioSourceManifest = {
    version: 1,
    gameId: mixedGameId,
    throughEventSequence: 30,
    lines: [
      { momentId: "g-1", eventSequence: 10, speakerId: "p1", context: "speech", text: "Google first.", synthesisText: "Google first.", audiences: ["public"] },
      { momentId: "g-2", eventSequence: 20, speakerId: "p1", context: "speech", text: "Google second.", synthesisText: "Google second.", audiences: ["public"] },
      { momentId: "x-1", eventSequence: 30, speakerId: null, context: "speech", text: "House xAI line.", synthesisText: "House xAI line.", audiences: ["public"] },
    ],
  };
  const [mixedTrack] = await db.insert(schema.gameAudioTracks).values({
    gameId: mixedGameId,
    mode: "backfill",
    geminiDeliveryMode: "flex",
    active: false,
    status: "queued",
    voices: await storeJson(voices),
    manifest: await storeJson(source),
    budgetUsd: 5,
    throughEventSequence: 30,
  }).returning();
  for (const line of source.lines) {
    const voice = voices[line.speakerId ?? "house"]!;
    const recipe = audioRecipe(line, voice);
    await db.insert(schema.gameAudioClips).values({
      trackId: mixedTrack!.id,
      momentId: line.momentId,
      sourceHash: audioSourceHash(line),
      recipeHash: sha256StableJson(recipe),
      recipe: await storeJson(recipe),
    });
  }

  const calledMoments: string[] = [];
  await runAudioTrack(db, async (recipe) => {
    calledMoments.push(`${recipe.voice.provider}:${recipe.text}`);
    if (recipe.voice.provider === "google") {
      throw new AudioProviderFailure("Gemini audio request failed (429): RESOURCE_EXHAUSTED", true, { status: 429 }, { status: 429, retryAfterMs: 30_000 });
    }
    return { bytes: mp3, durationMs: 260, evidence: { provider: "xai" } };
  }, undefined, mixedTrack!.id);

  // Only 1 Google call was made (second Google clip was not hammered), while the xAI clip completed!
  expect(calledMoments.filter(m => m.startsWith("google:"))).toHaveLength(1);
  expect(calledMoments.filter(m => m.startsWith("xai:"))).toHaveLength(1);
  const [deferredTrack] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, mixedTrack!.id));
  expect(deferredTrack!.status).toBe("queued");
  expect(deferredTrack!.retryAfterAt).not.toBeNull();
  const mixedClips = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.trackId, mixedTrack!.id));
  expect(mixedClips.find(c => c.momentId === "x-1")?.status).toBe("ready");
  expect(mixedClips.find(c => c.momentId === "g-1")?.status).toBe("pending");
  expect(mixedClips.find(c => c.momentId === "g-2")?.status).toBe("pending");

  // 2) flex_fallback escalates to Standard after exhausting Flex 429s instead of failing without trying Standard.
  const fbGameId = crypto.randomUUID();
  await db.insert(schema.games).values({ id: fbGameId, slug: "flex-fb-429-standard", status: "in_progress", config: '{"audioMode":true}' });
  const fbSource: AudioSourceManifest = {
    version: 1,
    gameId: fbGameId,
    throughEventSequence: 5,
    lines: [{ momentId: "fb-1", eventSequence: 5, speakerId: "p1", context: "speech", text: "Fallback line.", synthesisText: "Fallback line.", audiences: ["public"] }],
  };
  const fbRecipe = audioRecipe(fbSource.lines[0]!, googleVoice);
  const [fbTrack] = await db.insert(schema.gameAudioTracks).values({
    gameId: fbGameId,
    mode: "live",
    geminiDeliveryMode: "flex_fallback",
    active: true,
    status: "queued",
    voices: await storeJson(voices),
    manifest: await storeJson(fbSource),
    budgetUsd: estimateAudioClipRetryBudgetUsd(fbRecipe.synthesisText.length, "google", "flex_fallback"),
    throughEventSequence: 5,
  }).returning();
  await db.insert(schema.gameAudioClips).values({
    trackId: fbTrack!.id,
    momentId: "fb-1",
    sourceHash: audioSourceHash(fbSource.lines[0]!),
    recipeHash: sha256StableJson(fbRecipe),
    recipe: await storeJson(fbRecipe),
  });

  const tiers: string[] = [];
  await runAudioTrack(db, async (_recipe, _signal, opts) => {
    const tier = opts?.geminiServiceTier ?? "unset";
    tiers.push(tier);
    if (tier === "flex") {
      throw new AudioProviderFailure("Gemini audio request failed (429)", true, { status: 429 }, { status: 429 });
    }
    return { bytes: mp3, durationMs: 260, evidence: { provider: "google", effectiveServiceTier: tier } };
  }, undefined, fbTrack!.id, { backoffMs: () => 0 });

  // 7 Flex attempts (initial + 6 unbilled retries for live mode) then 1 Standard fallback attempt that succeeds.
  expect(tiers.slice(0, -1).every(t => t === "flex")).toBe(true);
  expect(tiers.at(-1)).toBe("standard");
  const [readyFb] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, fbTrack!.id));
  expect(readyFb!.status).toBe("ready");
  expect(readyFb!.reservedCharacters).toBe(fbRecipe.synthesisText.length);

  // 3) When BOTH providers defer in the same mixed backfill pass, wait for the longest Retry-After
  // so the longer-limited provider is never retried early on wakeup.
  const prevQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";
  const sentBoth: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
  setCloudJobTransportForTests({
    async send(input) {
      sentBoth.push({ delaySeconds: input.delaySeconds, body: JSON.parse(input.body) as Record<string, unknown> });
      return { messageId: `both-${sentBoth.length}` };
    },
  });
  try {
    const bothGameId = crypto.randomUUID();
    await db.insert(schema.games).values({ id: bothGameId, slug: "mixed-both-429-max-delay", status: "completed", config: "{}" });
    const bothSource: AudioSourceManifest = {
      version: 1,
      gameId: bothGameId,
      throughEventSequence: 20,
      lines: [
        { momentId: "b-google", eventSequence: 10, speakerId: "p1", context: "speech", text: "Google long wait.", synthesisText: "Google long wait.", audiences: ["public"] },
        { momentId: "b-xai", eventSequence: 20, speakerId: null, context: "speech", text: "xAI short wait.", synthesisText: "xAI short wait.", audiences: ["public"] },
      ],
    };
    const [bothTrack] = await db.insert(schema.gameAudioTracks).values({
      gameId: bothGameId,
      mode: "backfill",
      geminiDeliveryMode: "flex",
      active: false,
      status: "queued",
      voices: await storeJson(voices),
      manifest: await storeJson(bothSource),
      budgetUsd: 5,
      throughEventSequence: 20,
    }).returning();
    for (const line of bothSource.lines) {
      const voice = voices[line.speakerId ?? "house"]!;
      const recipe = audioRecipe(line, voice);
      await db.insert(schema.gameAudioClips).values({
        trackId: bothTrack!.id,
        momentId: line.momentId,
        sourceHash: audioSourceHash(line),
        recipeHash: sha256StableJson(recipe),
        recipe: await storeJson(recipe),
      });
    }

    await runAudioTrack(db, async (recipe) => {
      if (recipe.voice.provider === "google") {
        throw new AudioProviderFailure("Gemini 429", true, { status: 429 }, { status: 429, retryAfterMs: 900_000 });
      }
      throw new AudioProviderFailure("xAI 429", true, { status: 429 }, { status: 429, retryAfterMs: 30_000 });
    }, undefined, bothTrack!.id);

    expect(sentBoth).toHaveLength(1);
    expect(sentBoth[0]!.delaySeconds).toBe(900);
  } finally {
    setCloudJobTransportForTests(null);
    if (prevQueueUrl === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
  }
});

test("pre-dispatch Gemini WIF audio auth failures do not trigger onDispatchStart or bill synthesis allowances", async () => {
  const prevAud = process.env.GEMINI_WIF_AUDIENCE;
  const prevProj = process.env.GEMINI_WIF_PROJECT_ID;
  const prevSaEmail = process.env.GEMINI_WIF_SERVICE_ACCOUNT_EMAIL;
  const prevAccess = process.env.AWS_ACCESS_KEY_ID;
  const prevSecret = process.env.AWS_SECRET_ACCESS_KEY;
  const prevApiKey = process.env.GEMINI_API_KEY;
  const prevFetch = globalThis.fetch;
  delete process.env.GEMINI_WIF_SERVICE_ACCOUNT_EMAIL;
  delete process.env.GEMINI_API_KEY;
  process.env.GEMINI_WIF_AUDIENCE = "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/a";
  process.env.GEMINI_WIF_PROJECT_ID = "proj-audio-test";
  process.env.AWS_ACCESS_KEY_ID = "ASIATEST";
  process.env.AWS_SECRET_ACCESS_KEY = "secret";
  resetAwsOidcTokenCacheForTests();
  try {
    globalThis.fetch = Object.assign(
      async () => new Response("<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>", { status: 403 }),
      { preconnect: prevFetch.preconnect },
    );

    const googleVoice = assignPlayerVoice("agent-auth-pre", "female", "google-sulafat");
    const recipe = audioRecipe(
      { momentId: "m-auth-1", speakerId: "player", text: "Hello world.", synthesisText: "Hello world.", context: "speech", eventSequence: 1, audiences: ["public"] },
      googleVoice,
    );
    let dispatchStarted = false;
    let synthFetchCalls = 0;
    let caught: unknown;
    try {
      await generateGeminiAudio(recipe, undefined, {
        geminiServiceTier: "flex",
        onDispatchStart: () => { dispatchStarted = true; },
        fetchImpl: (async () => {
          synthFetchCalls += 1;
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch,
      });
    } catch (error) {
      caught = error;
    }
    expect(dispatchStarted).toBe(false);
    expect(synthFetchCalls).toBe(0);
    expect(caught).toBeInstanceOf(AudioProviderFailure);
    expect((caught as AudioProviderFailure).retryable).toBe(true);
    expect((caught as AudioProviderFailure).dispatched).toBe(false);

    // In runAudioTrack, a pre-dispatch auth failure leaves costMicrousd=0, billableCharacters=0, and clip pending for retry
    const gameId = "audio-pre-dispatch-auth";
    await db.insert(schema.games).values({ id: gameId, slug: gameId, gameKind: "influence", status: "completed", config: "{}" });
    const voices = { house: HOUSE_VOICE, player: googleVoice };
    const source: AudioSourceManifest = {
      version: 1,
      gameId,
      throughEventSequence: 1,
      lines: [
        { momentId: "m-auth-1", speakerId: "player", text: "Hello world.", synthesisText: "Hello world.", context: "speech", eventSequence: 1, audiences: ["public"] },
      ],
    };
    const [track] = await db.insert(schema.gameAudioTracks).values({
      gameId,
      mode: "backfill",
      geminiDeliveryMode: "flex",
      voices: await storeJson(voices),
      manifest: await storeJson(source),
      budgetUsd: 5,
      throughEventSequence: 1,
    }).returning();
    const [clip] = await db.insert(schema.gameAudioClips).values({
      trackId: track!.id,
      momentId: "m-auth-1",
      sourceHash: audioSourceHash(source.lines[0]!),
      recipeHash: sha256StableJson(recipe),
      recipe: await storeJson(recipe),
    }).returning();

    let calls = 0;
    await runAudioTrack(db, async () => {
      calls += 1;
      if (calls <= 3) {
        throw new AudioProviderFailure("Gemini audio authentication failed before dispatch", true, { stage: "auth" }, { dispatched: false });
      }
      const mp3 = await transcodeAudioToMp3(synthWavBytes(), "audio/wav", 24000);
      return { bytes: mp3, durationMs: 250, evidence: { provider: "google" } };
    }, undefined, track!.id, { backoffMs: () => 0 });

    // 3 undispatched auth failures + 1 transmitted success must not exhaust the 3-attempt synthesis budget.
    const attemptRows = await db.select().from(schema.gameAudioAttempts).where(eq(schema.gameAudioAttempts.clipId, clip!.id));
    expect(attemptRows).toHaveLength(4);
    const failedAuthAttempts = attemptRows.filter((r) => r.status === "failed");
    expect(failedAuthAttempts).toHaveLength(3);
    expect(failedAuthAttempts.every((r) => r.billableCharacters === 0 && r.costMicrousd === 0)).toBe(true);
    const [finalClip] = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.id, clip!.id));
    expect(finalClip?.attempts).toBe(1);
    const [finalTrack] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
    expect(finalTrack?.status).toBe("ready");

    // Broken 401 body stream on generateGeminiAudio must still report status=401, retryable=false, dispatched=false.
    process.env.GEMINI_API_KEY = "provider-free-broken-401-key";
    delete process.env.GEMINI_WIF_AUDIENCE;
    delete process.env.GEMINI_WIF_PROJECT_ID;
    const broken401Stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("stream reset after 401 headers"));
      },
    });
    let broken401Err: unknown;
    try {
      await generateGeminiAudio(recipe, undefined, {
        geminiServiceTier: "flex",
        fetchImpl: (async () => new Response(broken401Stream, { status: 401 })) as unknown as typeof fetch,
      });
    } catch (error) {
      broken401Err = error;
    }
    expect(broken401Err).toBeInstanceOf(AudioProviderFailure);
    expect((broken401Err as AudioProviderFailure).status).toBe(401);
    expect((broken401Err as AudioProviderFailure).retryable).toBe(false);
    expect((broken401Err as AudioProviderFailure).dispatched).toBe(false);
  } finally {
    globalThis.fetch = prevFetch;
    resetAwsOidcTokenCacheForTests();
    if (prevAud === undefined) delete process.env.GEMINI_WIF_AUDIENCE; else process.env.GEMINI_WIF_AUDIENCE = prevAud;
    if (prevProj === undefined) delete process.env.GEMINI_WIF_PROJECT_ID; else process.env.GEMINI_WIF_PROJECT_ID = prevProj;
    if (prevSaEmail === undefined) delete process.env.GEMINI_WIF_SERVICE_ACCOUNT_EMAIL; else process.env.GEMINI_WIF_SERVICE_ACCOUNT_EMAIL = prevSaEmail;
    if (prevAccess === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = prevAccess;
    if (prevSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = prevSecret;
    if (prevApiKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevApiKey;
  }
});

test("Gemini batch createBatch tracks authenticated dispatch and releases reservations on pre-dispatch WIF failure or abort", async () => {
  const prevAud = process.env.GEMINI_WIF_AUDIENCE;
  const prevProj = process.env.GEMINI_WIF_PROJECT_ID;
  const prevSaEmail = process.env.GEMINI_WIF_SERVICE_ACCOUNT_EMAIL;
  const prevAccess = process.env.AWS_ACCESS_KEY_ID;
  const prevSecret = process.env.AWS_SECRET_ACCESS_KEY;
  const prevApiKey = process.env.GEMINI_API_KEY;
  const prevFetch = globalThis.fetch;
  delete process.env.GEMINI_WIF_SERVICE_ACCOUNT_EMAIL;
  delete process.env.GEMINI_API_KEY;
  process.env.GEMINI_WIF_AUDIENCE = "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/a";
  process.env.GEMINI_WIF_PROJECT_ID = "proj-batch-test";
  process.env.AWS_ACCESS_KEY_ID = "ASIATEST";
  process.env.AWS_SECRET_ACCESS_KEY = "secret";
  resetAwsOidcTokenCacheForTests();

  const awsStsOkXml = `
    <GetWebIdentityTokenResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
      <GetWebIdentityTokenResult>
        <WebIdentityToken>eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig</WebIdentityToken>
        <Expiration>2099-01-01T00:00:00Z</Expiration>
      </GetWebIdentityTokenResult>
    </GetWebIdentityTokenResponse>
  `;
  const googleStsOkJson = (token: string) =>
    JSON.stringify({ access_token: token, expires_in: 3600, token_type: "Bearer" });

  try {
    // 1) Unit: pre-dispatch WIF failure does not call onDispatchStart or fetchImpl and throws retryable dispatched=false
    globalThis.fetch = Object.assign(
      async () => new Response("<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>", { status: 403 }),
      { preconnect: prevFetch.preconnect },
    );
    let createFetchCalls = 0;
    let dispatchStarted = false;
    const preFailClient = createGeminiBatchClient(undefined, (async () => {
      createFetchCalls += 1;
      return new Response(JSON.stringify({ name: "batches/should-not-run" }), { status: 200 });
    }) as unknown as typeof fetch);
    expect(preFailClient.reportsCreateBatchDispatch).toBe(true);
    let preFailErr: unknown;
    try {
      await preFailClient.createBatch(
        { model: "gemini-3.8-flash-tts", inputFileName: "files/in-1", displayName: "batch-1" },
        undefined,
        { onDispatchStart: () => { dispatchStarted = true; } },
      );
    } catch (error) {
      preFailErr = error;
    }
    expect(dispatchStarted).toBe(false);
    expect(createFetchCalls).toBe(0);
    expect(preFailErr).toBeInstanceOf(AudioProviderFailure);
    expect((preFailErr as AudioProviderFailure).retryable).toBe(true);
    expect((preFailErr as AudioProviderFailure).dispatched).toBe(false);

    // 2) Unit: abort during WIF token exchange rejects immediately without calling onDispatchStart or fetchImpl
    resetAwsOidcTokenCacheForTests();
    let releaseSts!: () => void;
    const stsGate = new Promise<void>((resolve) => { releaseSts = resolve; });
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("sts.") && url.includes("amazonaws.com")) {
          await stsGate;
          return new Response(awsStsOkXml, { status: 200 });
        }
        return new Response(googleStsOkJson("gcp-after-abort"), { status: 200 });
      },
      { preconnect: prevFetch.preconnect },
    );
    const abortController = new AbortController();
    let abortDispatchStarted = false;
    let abortFetchCalls = 0;
    const abortBatchClient = createGeminiBatchClient(undefined, (async () => {
      abortFetchCalls += 1;
      return new Response(JSON.stringify({ name: "batches/should-not-run" }), { status: 200 });
    }) as unknown as typeof fetch);
    const pendingCreate = abortBatchClient.createBatch(
      { model: "gemini-3.8-flash-tts", inputFileName: "files/in-abort", displayName: "batch-abort" },
      abortController.signal,
      { onDispatchStart: () => { abortDispatchStarted = true; } },
    );
    abortController.abort(new Error("SIGTERM"));
    let abortErr: unknown;
    try {
      await pendingCreate;
    } catch (error) {
      abortErr = error;
    }
    releaseSts();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(abortErr).toBeInstanceOf(Error);
    expect(abortDispatchStarted).toBe(false);
    expect(abortFetchCalls).toBe(0);

    // 3) Unit: HTTP 401 followed by WIF refresh failure reports non-retryable dispatched=false status=401
    resetAwsOidcTokenCacheForTests();
    let stsCalls = 0;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("sts.") && url.includes("amazonaws.com")) {
          stsCalls += 1;
          if (stsCalls === 1) return new Response(awsStsOkXml, { status: 200 });
          return new Response("<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>", { status: 403 });
        }
        return new Response(googleStsOkJson("gcp-expired-token"), { status: 200 });
      },
      { preconnect: prevFetch.preconnect },
    );
    let post401FetchCalls = 0;
    const post401Client = createGeminiBatchClient(undefined, (async () => {
      post401FetchCalls += 1;
      return new Response(JSON.stringify({ error: { status: "UNAUTHENTICATED", message: "Invalid token" } }), { status: 401 });
    }) as unknown as typeof fetch);
    let post401Err: unknown;
    try {
      await post401Client.createBatch(
        { model: "gemini-3.8-flash-tts", inputFileName: "files/in-401", displayName: "batch-401" },
      );
    } catch (error) {
      post401Err = error;
    }
    expect(post401FetchCalls).toBe(1);
    expect(post401Err).toBeInstanceOf(AudioProviderFailure);
    expect((post401Err as AudioProviderFailure).retryable).toBe(false);
    expect((post401Err as AudioProviderFailure).status).toBe(401);
    expect((post401Err as AudioProviderFailure).dispatched).toBe(false);

    // 4) Integration: runAudioTrack with real createGeminiBatchClient releases reservations & attempts
    // on pre-dispatch WIF auth failure and pre-dispatch SIGTERM between uploadJsonl and createBatch.
    const gameId = crypto.randomUUID();
    await db.insert(schema.games).values({ id: gameId, slug: "gemini-batch-wif-pre-dispatch", status: "completed", config: "{}" });
    const googleVoice = assignPlayerVoice("wif-batch-p1", "female", "google-sulafat");
    const voices: Record<string, VoiceAssignment> = { house: HOUSE_VOICE, p1: googleVoice };
    const source: AudioSourceManifest = {
      version: 1,
      gameId,
      throughEventSequence: 10,
      lines: [
        { momentId: "m-wif-1", eventSequence: 10, speakerId: "p1", context: "speech", text: "Hold the line.", synthesisText: "Hold the line.", audiences: ["public"] },
      ],
    };
    const chars = source.lines[0]!.synthesisText.length;
    const [track] = await db.insert(schema.gameAudioTracks).values({
      gameId,
      mode: "backfill",
      geminiDeliveryMode: "batch",
      active: false,
      status: "queued",
      voices: await storeJson(voices),
      manifest: await storeJson(source),
      budgetUsd: estimateAudioClipRetryBudgetUsd(chars, "google", "batch"),
      throughEventSequence: 10,
    }).returning();
    const recipe = audioRecipe(source.lines[0]!, googleVoice);
    const [clip] = await db.insert(schema.gameAudioClips).values({
      trackId: track!.id,
      momentId: "m-wif-1",
      sourceHash: audioSourceHash(source.lines[0]!),
      recipeHash: sha256StableJson(recipe),
      recipe: await storeJson(recipe),
    }).returning();

    let wifPhase: "fail-create" | "abort-create" | "ok" = "fail-create";
    let batchCreateFetchCalls = 0;
    const trackAbort = new AbortController();
    let stsMode: "ok" | "fail" | "abort" = "ok";
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("sts.") && url.includes("amazonaws.com")) {
          if (stsMode === "fail") {
            return new Response("<ErrorResponse><Error><Code>ServiceUnavailable</Code></Error></ErrorResponse>", { status: 503 });
          }
          if (stsMode === "abort") {
            trackAbort.abort(new Error("SIGTERM"));
            return new Response(awsStsOkXml, { status: 200 });
          }
          return new Response(awsStsOkXml, { status: 200 });
        }
        return new Response(googleStsOkJson(`gcp-token-${wifPhase}`), { status: 200 });
      },
      { preconnect: prevFetch.preconnect },
    );

    const mockGeminiFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/upload/v1beta/files")) {
        return new Response("", { status: 200, headers: { "x-goog-upload-url": "https://upload.example.test/session-1" } });
      }
      if (url === "https://upload.example.test/session-1") {
        // Simulate WIF cache expiration between uploadJsonl and createBatch.
        resetAwsOidcTokenCacheForTests();
        stsMode = wifPhase === "fail-create" ? "fail" : wifPhase === "abort-create" ? "abort" : "ok";
        return new Response(JSON.stringify({ file: { name: "files/wif-uploaded-1" } }), { status: 200 });
      }
      if (url.includes(":batchGenerateContent")) {
        batchCreateFetchCalls += 1;
        return new Response(JSON.stringify({ name: "batches/wif-batch-ok-1", state: "JOB_STATE_PENDING" }), { status: 200 });
      }
      throw new Error(`Unexpected Gemini URL: ${url}`);
    }) as unknown as typeof fetch;

    const realWifBatchClient = createGeminiBatchClient(undefined, mockGeminiFetch);

    // Pass 1: uploadJsonl succeeds, WIF token refresh fails before createBatch transmits ->
    // track stays queued/deferred, reservation released, 0 attempts consumed, billableCharacters=0, costMicrousd=0.
    resetAwsOidcTokenCacheForTests();
    stsMode = "ok";
    wifPhase = "fail-create";
    await runAudioTrack(db, undefined, undefined, track!.id, { batchClient: realWifBatchClient });
    expect(batchCreateFetchCalls).toBe(0);
    let [trackRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
    expect(trackRow!.status).toBe("queued");
    expect(trackRow!.reservedCharacters).toBe(0);
    expect(trackRow!.retryAfterAt).not.toBeNull();
    expect(trackRow!.geminiBatchState).toBeNull();
    let [clipRow] = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.id, clip!.id));
    expect(clipRow!.status).toBe("pending");
    expect(clipRow!.attempts).toBe(0);
    expect(clipRow!.rateLimitRetries).toBe(1);
    let attemptRows = await db.select().from(schema.gameAudioAttempts).where(eq(schema.gameAudioAttempts.clipId, clip!.id));
    expect(attemptRows).toHaveLength(1);
    expect(attemptRows[0]!.status).toBe("failed");
    expect(attemptRows[0]!.billableCharacters).toBe(0);
    expect(attemptRows[0]!.costMicrousd).toBe(0);

    // Pass 2: uploadJsonl succeeds, SIGTERM fires during WIF token refresh before createBatch transmits ->
    // returns false (requeued), releases reservation, 0 attempts consumed, billableCharacters=0, costMicrousd=0.
    await db.update(schema.gameAudioTracks).set({ retryAfterAt: new Date(Date.now() - 1_000) }).where(eq(schema.gameAudioTracks.id, track!.id));
    resetAwsOidcTokenCacheForTests();
    stsMode = "ok";
    wifPhase = "abort-create";
    const abortRunResult = await runAudioTrack(db, undefined, trackAbort.signal, track!.id, { batchClient: realWifBatchClient });
    expect(abortRunResult).toBe(false);
    expect(batchCreateFetchCalls).toBe(0);
    [trackRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
    expect(trackRow!.status).toBe("queued");
    expect(trackRow!.reservedCharacters).toBe(0);
    expect(trackRow!.geminiBatchState).toBeNull();
    [clipRow] = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.id, clip!.id));
    expect(clipRow!.status).toBe("pending");
    expect(clipRow!.attempts).toBe(0);
    attemptRows = await db.select().from(schema.gameAudioAttempts).where(eq(schema.gameAudioAttempts.clipId, clip!.id));
    expect(attemptRows).toHaveLength(2);
    expect(attemptRows.every((r) => r.status === "failed" && r.billableCharacters === 0 && r.costMicrousd === 0)).toBe(true);

    // Pass 3: WIF token refresh succeeds, then real client receives HTTP 401 and SIGTERM fires during
    // post-401 refresh -> confirmed uncreated rejection: releases reservation, 0 attempts consumed, 0 billing.
    const post401Abort = new AbortController();
    let post401StsCalls = 0;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("sts.") && url.includes("amazonaws.com")) {
          post401StsCalls += 1;
          if (post401StsCalls === 2) {
            post401Abort.abort(new Error("SIGTERM during 401 refresh"));
          }
          return new Response(awsStsOkXml, { status: 200 });
        }
        return new Response(googleStsOkJson(`gcp-post401-${post401StsCalls}`), { status: 200 });
      },
      { preconnect: prevFetch.preconnect },
    );
    let post401CreateCalls = 0;
    const post401BatchClient = createGeminiBatchClient(undefined, (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/upload/v1beta/files")) {
        return new Response("", { status: 200, headers: { "x-goog-upload-url": "https://upload.example.test/session-401" } });
      }
      if (url === "https://upload.example.test/session-401") {
        return new Response(JSON.stringify({ file: { name: "files/wif-uploaded-401" } }), { status: 200 });
      }
      if (url.includes(":batchGenerateContent")) {
        post401CreateCalls += 1;
        return new Response(JSON.stringify({ error: { status: "UNAUTHENTICATED" } }), { status: 401 });
      }
      throw new Error(`Unexpected Gemini URL: ${url}`);
    }) as unknown as typeof fetch);
    resetAwsOidcTokenCacheForTests();
    const post401AbortResult = await runAudioTrack(db, undefined, post401Abort.signal, track!.id, { batchClient: post401BatchClient });
    expect(post401AbortResult).toBe(false);
    expect(post401CreateCalls).toBe(1);
    [trackRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
    expect(trackRow!.status).toBe("queued");
    expect(trackRow!.reservedCharacters).toBe(0);
    expect(trackRow!.geminiBatchState).toBeNull();
    [clipRow] = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.id, clip!.id));
    expect(clipRow!.status).toBe("pending");
    expect(clipRow!.attempts).toBe(0);
    attemptRows = await db.select().from(schema.gameAudioAttempts).where(eq(schema.gameAudioAttempts.clipId, clip!.id));
    expect(attemptRows).toHaveLength(3);
    expect(attemptRows.every((r) => r.status === "failed" && r.billableCharacters === 0 && r.costMicrousd === 0)).toBe(true);

    // Pass 4: Real client aborts INSIDE the authenticated batchGenerateContent fetch ->
    // proves onDispatchStart fired before transmission, so attempt=1 and reservation=chars are retained!
    const inFlightAbort = new AbortController();
    let inFlightOnDispatchCalls = 0;
    let inFlightCreateCalls = 0;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("sts.") && url.includes("amazonaws.com")) {
          return new Response(awsStsOkXml, { status: 200 });
        }
        return new Response(googleStsOkJson("gcp-inflight-token"), { status: 200 });
      },
      { preconnect: prevFetch.preconnect },
    );
    const rawInFlightClient = createGeminiBatchClient(undefined, (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/upload/v1beta/files")) {
        return new Response("", { status: 200, headers: { "x-goog-upload-url": "https://upload.example.test/session-inflight" } });
      }
      if (url === "https://upload.example.test/session-inflight") {
        return new Response(JSON.stringify({ file: { name: "files/wif-uploaded-inflight" } }), { status: 200 });
      }
      if (url.includes(":batchGenerateContent")) {
        inFlightCreateCalls += 1;
        // onDispatchStart must already have fired BEFORE fetchImpl executes.
        expect(inFlightOnDispatchCalls).toBe(1);
        inFlightAbort.abort(new Error("SIGTERM mid-batchGenerateContent"));
        throw new Error("aborted in-flight batchGenerateContent");
      }
      throw new Error(`Unexpected Gemini URL: ${url}`);
    }) as unknown as typeof fetch);
    const spyInFlightClient: GeminiBatchClient = {
      reportsCreateBatchDispatch: rawInFlightClient.reportsCreateBatchDispatch,
      uploadJsonl: (...args) => rawInFlightClient.uploadJsonl(...args),
      createBatch: (input, signal, opts) =>
        rawInFlightClient.createBatch(input, signal, {
          onDispatchStart: () => {
            inFlightOnDispatchCalls += 1;
            opts?.onDispatchStart?.();
          },
        }),
      getBatch: (...args) => rawInFlightClient.getBatch(...args),
      downloadFile: (...args) => rawInFlightClient.downloadFile(...args),
    };
    resetAwsOidcTokenCacheForTests();
    const inFlightResult = await runAudioTrack(db, undefined, inFlightAbort.signal, track!.id, { batchClient: spyInFlightClient });
    expect(inFlightResult).toBe(false);
    expect(inFlightCreateCalls).toBe(1);
    expect(inFlightOnDispatchCalls).toBe(1);
    [trackRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
    expect(trackRow!.status).toBe("queued");
    expect(trackRow!.reservedCharacters).toBe(chars);
    expect(trackRow!.geminiBatchState).toBeNull();
    [clipRow] = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.id, clip!.id));
    expect(clipRow!.status).toBe("pending");
    expect(clipRow!.attempts).toBe(1);
    attemptRows = await db.select().from(schema.gameAudioAttempts).where(eq(schema.gameAudioAttempts.clipId, clip!.id));
    expect(attemptRows).toHaveLength(4);
    expect(attemptRows.filter((r) => r.billableCharacters === chars)).toHaveLength(1);

    // Unit: broken 401 response stream on createBatch still preserves status=401, retryable=false, dispatched=false.
    const brokenBatch401Client = createGeminiBatchClient("explicit-test-key", (async () => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("broken 401 body stream"));
        },
      }),
      { status: 401 },
    )) as unknown as typeof fetch);
    let brokenBatch401Err: unknown;
    try {
      await brokenBatch401Client.createBatch({
        model: "gemini-3.8-flash-tts",
        inputFileName: "files/in-broken-401",
        displayName: "batch-broken-401",
      });
    } catch (error) {
      brokenBatch401Err = error;
    }
    expect(brokenBatch401Err).toBeInstanceOf(AudioProviderFailure);
    expect((brokenBatch401Err as AudioProviderFailure).status).toBe(401);
    expect((brokenBatch401Err as AudioProviderFailure).retryable).toBe(false);
    expect((brokenBatch401Err as AudioProviderFailure).dispatched).toBe(false);

    // Pass 5: WIF token refresh succeeds -> createBatch transmits cleanly and records batch state.
    resetAwsOidcTokenCacheForTests();
    stsMode = "ok";
    wifPhase = "ok";
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("sts.") && url.includes("amazonaws.com")) {
          return new Response(awsStsOkXml, { status: 200 });
        }
        return new Response(googleStsOkJson("gcp-token-ok"), { status: 200 });
      },
      { preconnect: prevFetch.preconnect },
    );
    await runAudioTrack(db, undefined, undefined, track!.id, { batchClient: realWifBatchClient, batchPollDelaySeconds: () => 0 });
    expect(batchCreateFetchCalls).toBe(1);
    [trackRow] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, track!.id));
    expect(trackRow!.status).toBe("queued");
    expect(trackRow!.reservedCharacters).toBe(chars * 2);
    expect(trackRow!.geminiBatchState?.jobName).toBe("batches/wif-batch-ok-1");
  } finally {
    globalThis.fetch = prevFetch;
    resetAwsOidcTokenCacheForTests();
    if (prevAud === undefined) delete process.env.GEMINI_WIF_AUDIENCE; else process.env.GEMINI_WIF_AUDIENCE = prevAud;
    if (prevProj === undefined) delete process.env.GEMINI_WIF_PROJECT_ID; else process.env.GEMINI_WIF_PROJECT_ID = prevProj;
    if (prevSaEmail === undefined) delete process.env.GEMINI_WIF_SERVICE_ACCOUNT_EMAIL; else process.env.GEMINI_WIF_SERVICE_ACCOUNT_EMAIL = prevSaEmail;
    if (prevAccess === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = prevAccess;
    if (prevSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = prevSecret;
    if (prevApiKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevApiKey;
  }
});
