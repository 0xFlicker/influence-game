import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGeminiInteractionsSpeechPart,
  compileGeminiAudioDelivery,
} from "@influence/engine/audio-delivery";
import { fetchWithGeminiAuth, isGeminiAuthConfigured } from "@influence/engine/aws-oidc-auth";
import { GOOGLE_TTS_MODEL, type VoiceAssignment, type VoiceProvider } from "@influence/engine/voice-catalog";
import type { AudioClipRecipe, AudioSourceLine } from "./audio-source.js";

export const GEMINI_AUDIO_DELIVERY_MODES = ["flex", "flex_fallback", "standard", "batch"] as const;
export type GeminiAudioDeliveryMode = typeof GEMINI_AUDIO_DELIVERY_MODES[number];
export type GeminiAudioServiceTier = "flex" | "standard";

export function isGeminiAudioDeliveryMode(value: unknown): value is GeminiAudioDeliveryMode {
  return typeof value === "string" && (GEMINI_AUDIO_DELIVERY_MODES as readonly string[]).includes(value);
}

/** Published xAI price checked 2026-10-24. Estimates include markup conservatively. */
export const AUDIO_USD_PER_MILLION_CHARACTERS = 15;
/** Conservative Jan 1, 2027 Gemini 3.8 Flash TTS ceilings (25 audio tokens/sec, ~12 chars/sec worst-case). */
export const AUDIO_GEMINI_FLEX_USD_PER_MILLION_CHARACTERS = 20;
export const AUDIO_GEMINI_STANDARD_USD_PER_MILLION_CHARACTERS = 40;

const GOOGLE_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const GOOGLE_API_REVISION = "2026-05-20";

export const audioCharacters = (text: string) => Array.from(text).length;
export const audioEstimateUsd = (characters: number) => characters * AUDIO_USD_PER_MILLION_CHARACTERS / 1_000_000;

export function estimateAudioClipUsd(
  characters: number,
  provider: VoiceProvider,
  deliveryMode: GeminiAudioDeliveryMode = "flex",
): number {
  if (provider === "xai") return (characters * AUDIO_USD_PER_MILLION_CHARACTERS) / 1_000_000;
  const rate = deliveryMode === "standard"
    ? AUDIO_GEMINI_STANDARD_USD_PER_MILLION_CHARACTERS
    : AUDIO_GEMINI_FLEX_USD_PER_MILLION_CHARACTERS;
  return (characters * rate) / 1_000_000;
}

export function estimateAudioClipRetryBudgetUsd(
  characters: number,
  provider: VoiceProvider,
  deliveryMode: GeminiAudioDeliveryMode = "flex",
): number {
  if (provider === "xai") return (characters * AUDIO_USD_PER_MILLION_CHARACTERS * 3) / 1_000_000;
  if (deliveryMode === "flex_fallback") {
    // 2 Flex attempts + 1 Standard fallback attempt.
    return (characters * (AUDIO_GEMINI_FLEX_USD_PER_MILLION_CHARACTERS * 2 + AUDIO_GEMINI_STANDARD_USD_PER_MILLION_CHARACTERS)) / 1_000_000;
  }
  const rate = deliveryMode === "standard"
    ? AUDIO_GEMINI_STANDARD_USD_PER_MILLION_CHARACTERS
    : AUDIO_GEMINI_FLEX_USD_PER_MILLION_CHARACTERS;
  return (characters * rate * 3) / 1_000_000;
}

export function estimateAudioLinesUsd(
  lines: readonly Pick<AudioSourceLine, "speakerId" | "synthesisText">[],
  voices: Record<string, VoiceAssignment>,
  deliveryMode: GeminiAudioDeliveryMode = "flex",
) {
  let characters = 0;
  let geminiCharacters = 0;
  let xaiCharacters = 0;
  let estimateUsd = 0;
  let retryBudgetUsd = 0;
  for (const line of lines) {
    const voice = voices[line.speakerId ?? "house"];
    if (!voice) throw new Error("Audio speaker has no frozen game identity");
    const chars = audioCharacters(line.synthesisText);
    characters += chars;
    if (voice.provider === "google") geminiCharacters += chars;
    else xaiCharacters += chars;
    estimateUsd += estimateAudioClipUsd(chars, voice.provider, deliveryMode);
    retryBudgetUsd += estimateAudioClipRetryBudgetUsd(chars, voice.provider, deliveryMode);
  }
  return {
    characters,
    geminiCharacters,
    xaiCharacters,
    hasGeminiClips: geminiCharacters > 0,
    estimateUsd,
    retryBudgetUsd,
  };
}

export function resolveGeminiAttemptTier(
  deliveryMode: GeminiAudioDeliveryMode,
  attempt: number,
): GeminiAudioServiceTier {
  if (deliveryMode === "standard") return "standard";
  if (deliveryMode === "flex_fallback" && attempt >= 2) return "standard";
  return "flex";
}

export interface AudioProviderOptions {
  geminiServiceTier?: GeminiAudioServiceTier;
  fetchImpl?: typeof fetch;
  onDispatchStart?: () => void;
}
export interface AudioProviderResult { bytes: Uint8Array; durationMs?: number; evidence: Record<string, unknown> }
export type AudioProvider = (recipe: AudioClipRecipe, signal?: AbortSignal, options?: AudioProviderOptions) => Promise<AudioProviderResult>;
export interface AudioProviderFailureOptions {
  retryAfterMs?: number;
  status?: number;
  dispatched?: boolean;
}
export class InvalidAudioArtifactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidAudioArtifactError";
  }
}

const LOCAL_IO_STDERR_RE = /no space left on device|disk quota exceeded|read-only file system|permission denied|cannot allocate memory|out of memory|input\/output error|no such file or directory|too many open files|resource temporarily unavailable|error while loading shared libraries|cannot open shared object|unknown encoder|encoder .* not found|dyld:/i;

export class AudioProviderFailure extends Error {
  readonly retryAfterMs?: number;
  readonly status?: number;
  readonly dispatched: boolean;
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly evidence: Record<string, unknown>,
    options?: AudioProviderFailureOptions,
  ) {
    super(message);
    this.retryAfterMs = options?.retryAfterMs;
    this.status = options?.status;
    this.dispatched = options?.dispatched ?? true;
  }
}

const MAX_RETRY_AFTER_MS = 900_000;
const RETRY_AFTER_CUSHION_MS = 1_500;

/** Extracts a concise, redacted operator-facing detail string from provider error bodies. */
export function extractAudioProviderErrorDetail(bodyText: string): string | null {
  const trimmed = bodyText.trim();
  if (!trimmed) return null;
  let detail: string | null = null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const nested = parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
        ? parsed.error as Record<string, unknown>
        : null;
      const status = typeof nested?.status === "string"
        ? nested.status.trim()
        : typeof parsed.code === "string"
          ? parsed.code.trim()
          : "";
      const message = typeof nested?.message === "string"
        ? nested.message.trim()
        : typeof parsed.message === "string"
          ? parsed.message.trim()
          : typeof parsed.error === "string"
            ? parsed.error.trim()
            : "";
      if (status && message) detail = `${status} — ${message}`;
      else if (message) detail = message;
      else if (status) detail = status;
    } catch {
      // Fall through to plain-text check.
    }
  }
  if (!detail && !trimmed.startsWith("<")) {
    detail = trimmed;
  }
  if (!detail) return null;
  const sanitized = detail
    .replace(/\s+/g, " ")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, "$1[redacted]")
    .trim();
  if (!sanitized) return null;
  return sanitized.length > 180 ? `${sanitized.slice(0, 177)}...` : sanitized;
}

export function parseRetryAfterMs(response: Pick<Response, "headers">, bodyText: string): number | undefined {
  const clamp = (ms: number) =>
    Math.min(MAX_RETRY_AFTER_MS, Math.max(1_000, Math.ceil(ms) + RETRY_AFTER_CUSHION_MS));

  const header = response.headers.get("retry-after")?.trim();
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds > 0) return clamp(seconds * 1_000);
    const parsedDate = Date.parse(header);
    if (Number.isFinite(parsedDate) && parsedDate > Date.now()) {
      return clamp(parsedDate - Date.now());
    }
  }

  const retryDelayMatch = bodyText.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (retryDelayMatch) {
    const seconds = Number(retryDelayMatch[1]);
    if (Number.isFinite(seconds) && seconds > 0) return clamp(seconds * 1_000);
  }

  const messageMatch = bodyText.match(/retry in\s+(?:(\d+)m\s*)?(\d+(?:\.\d+)?)s/i);
  if (messageMatch) {
    const mins = messageMatch[1] ? Number(messageMatch[1]) : 0;
    const secs = Number(messageMatch[2]);
    const totalSec = mins * 60 + secs;
    if (Number.isFinite(totalSec) && totalSec > 0) return clamp(totalSec * 1_000);
  }

  return undefined;
}

/** Probe only. No resampling, normalization, filtering, speed or pitch changes. */
export async function measureAudio(bytes: Uint8Array): Promise<number> {
  const directory = await mkdtemp(join(tmpdir(), "house-audio-"));
  try {
    const path = join(directory, "clip.mp3");
    await writeFile(path, bytes);
    const child = Bun.spawn(["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_name,codec_type", "-of", "json", path], { stdout: "pipe", stderr: "pipe" });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 15_000);
    try {
      const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (status !== 0) {
        const message = `Audio probe failed: ${stderr.slice(0, 200)}`;
        if (timedOut || child.signalCode || status < 0 || status === 126 || status === 127 || LOCAL_IO_STDERR_RE.test(stderr)) {
          throw new Error(message);
        }
        throw new InvalidAudioArtifactError(message);
      }
      const value = JSON.parse(stdout) as { streams?: { codec_name?: string; codec_type?: string }[]; format?: { duration?: string } };
      const durationMs = Number(value.format?.duration) * 1000;
      if (value.streams?.length !== 1 || value.streams[0]?.codec_name !== "mp3" || value.streams[0]?.codec_type !== "audio" || !Number.isFinite(durationMs) || durationMs <= 0)
        throw new InvalidAudioArtifactError("Provider returned invalid MP3 audio");
      return durationMs;
    } finally { clearTimeout(timer); }
  } finally { await rm(directory, { recursive: true, force: true }); }
}

/** Codec-only transcode from WAV or raw 16-bit signed LE PCM to 44.1 kHz / 192 kbps MP3. No DSP. */
export async function transcodeAudioToMp3(
  bytes: Uint8Array,
  mimeType: string,
  sampleRate = 24000,
): Promise<Uint8Array> {
  if (!bytes.byteLength) throw new InvalidAudioArtifactError("Empty audio buffer for MP3 transcode");
  const normalizedMime = mimeType.toLowerCase();
  const isMp3 = normalizedMime.includes("audio/mpeg") || normalizedMime.includes("audio/mp3");
  if (isMp3) return bytes;

  const isWav =
    normalizedMime.includes("audio/wav")
    || normalizedMime.includes("audio/x-wav")
    || (bytes.byteLength >= 12
      && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45);
  const isRawPcm = normalizedMime.includes("audio/l16") || normalizedMime.includes("audio/pcm");
  if (!isWav && !isRawPcm) {
    throw new InvalidAudioArtifactError(`Unsupported Gemini audio mime type: ${mimeType}`);
  }

  const rateMatch = normalizedMime.match(/rate=(\d+)/);
  const effectiveSampleRate = rateMatch ? Number(rateMatch[1]) : sampleRate;
  const directory = await mkdtemp(join(tmpdir(), "house-audio-transcode-"));
  try {
    const inputPath = join(directory, isWav ? "input.wav" : "input.pcm");
    const outputPath = join(directory, "output.mp3");
    await writeFile(inputPath, bytes);
    const inputArgs = isWav
      ? ["-f", "wav", "-i", inputPath]
      : ["-f", "s16le", "-ar", String(effectiveSampleRate), "-ac", "1", "-i", inputPath];
    const child = Bun.spawn(
      ["ffmpeg", "-v", "error", "-y", ...inputArgs, "-codec:a", "libmp3lame", "-ar", "44100", "-b:a", "192k", "-f", "mp3", outputPath],
      { stdout: "pipe", stderr: "pipe" },
    );
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 30_000);
    try {
      const [stderr, status] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      if (status !== 0) {
        const message = `Audio MP3 transcode failed: ${stderr.slice(0, 300)}`;
        if (timedOut || child.signalCode || status < 0 || status === 126 || status === 127 || LOCAL_IO_STDERR_RE.test(stderr)) {
          throw new Error(message);
        }
        throw new InvalidAudioArtifactError(message);
      }
      const mp3Bytes = new Uint8Array(await Bun.file(outputPath).arrayBuffer());
      if (!mp3Bytes.byteLength) throw new InvalidAudioArtifactError("Audio MP3 transcode produced empty output");
      return mp3Bytes;
    } finally { clearTimeout(timer); }
  } finally { await rm(directory, { recursive: true, force: true }); }
}

export function extractGeminiInteractionAudio(payload: unknown): {
  bytes: Uint8Array;
  mimeType: string;
  interactionId?: string;
  serviceTier?: string;
  usage?: Record<string, unknown>;
} {
  if (!payload || typeof payload !== "object") {
    throw new Error("Gemini audio response was not a JSON object");
  }
  const record = payload as Record<string, unknown>;
  const interactionId = typeof record.id === "string" ? record.id : undefined;
  const serviceTier = typeof record.service_tier === "string" ? record.service_tier : undefined;
  const usage = record.usage && typeof record.usage === "object" && !Array.isArray(record.usage)
    ? record.usage as Record<string, unknown>
    : undefined;

  const readAudioBlock = (block: unknown): { data: string; mimeType: string } | null => {
    if (!block || typeof block !== "object") return null;
    const item = block as Record<string, unknown>;
    if (typeof item.data === "string" && item.data.length > 0 && (item.type === undefined || item.type === "audio")) {
      const mimeType = typeof item.mime_type === "string"
        ? item.mime_type
        : typeof item.mimeType === "string"
          ? item.mimeType
          : "audio/wav";
      return { data: item.data, mimeType };
    }
    return null;
  };

  let found = readAudioBlock(record.output_audio);
  if (!found && Array.isArray(record.outputs)) {
    for (let i = record.outputs.length - 1; i >= 0; i--) {
      found = readAudioBlock(record.outputs[i]);
      if (found) break;
    }
  }
  if (!found && Array.isArray(record.steps)) {
    for (let i = record.steps.length - 1; i >= 0; i--) {
      const step = record.steps[i] as Record<string, unknown> | undefined;
      if (step?.type !== "model_output" || !Array.isArray(step.content)) continue;
      for (let j = step.content.length - 1; j >= 0; j--) {
        found = readAudioBlock(step.content[j]);
        if (found) break;
      }
      if (found) break;
    }
  }
  if (!found) {
    throw new Error("Gemini audio response contained no audio payload");
  }
  const bytes = new Uint8Array(Buffer.from(found.data, "base64"));
  if (!bytes.byteLength) {
    throw new Error("Gemini audio response decoded to empty bytes");
  }
  return { bytes, mimeType: found.mimeType, interactionId, serviceTier, usage };
}

export const generateXaiAudio: AudioProvider = async (recipe, signal, options) => {
  const key = process.env.XAI_API_KEY;
  if (!key) throw new AudioProviderFailure("XAI_API_KEY is unavailable", false, {});
  const fetchImpl = options?.fetchImpl ?? fetch;
  const request = { text: recipe.synthesisText, voice_id: recipe.voice.voiceId, language: "en",
    output_format: { codec: recipe.codec, sample_rate: recipe.sampleRate, bit_rate: recipe.bitRate } };
  let response: Response;
  try {
    options?.onDispatchStart?.();
    response = await fetchImpl("https://api.x.ai/v1/tts", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(request), signal: AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]) });
  } catch (error) {
    // A lost response can already have been billed. Require an explicit retry.
    throw new AudioProviderFailure("xAI audio response unavailable; inspect before retrying", false, { request, transport: error instanceof Error ? error.name : "unknown" });
  }
  const evidence = { provider: "xai", request, status: response.status, requestId: response.headers.get("x-request-id") };
  if (!response.ok) {
    const bodyText = (await response.text()).slice(0, 8000);
    const retryAfterMs = response.status === 429 || response.status === 503
      ? parseRetryAfterMs(response, bodyText)
      : undefined;
    const detail = extractAudioProviderErrorDetail(bodyText);
    throw new AudioProviderFailure(
      detail ? `xAI audio request failed (${response.status}): ${detail}` : `xAI audio request failed (${response.status})`,
      response.status === 429 || response.status >= 500,
      { ...evidence, response: bodyText, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) },
      { status: response.status, retryAfterMs },
    );
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { bytes, evidence };
};

export const generateGeminiAudio: AudioProvider = async (recipe, signal, options) => {
  if (!isGeminiAuthConfigured()) throw new AudioProviderFailure("GEMINI_API_KEY is unavailable", false, { provider: "google" });
  if (recipe.voice.provider !== "google") {
    throw new AudioProviderFailure("Gemini audio provider requires a Google voice assignment", false, { voice: recipe.voice });
  }
  const fetchImpl = options?.fetchImpl ?? fetch;
  const serviceTier: GeminiAudioServiceTier = options?.geminiServiceTier ?? "flex";
  const model = recipe.voice.model ?? GOOGLE_TTS_MODEL;
  const compiledSource = recipe.direction?.vocalCuesText
    ? (recipe.formalSpeechText ?? recipe.text)
    : recipe.synthesisText;
  const compiled = compileGeminiAudioDelivery(compiledSource, recipe.context, recipe.direction);
  const contentPart = buildGeminiInteractionsSpeechPart(compiled);
  const request: Record<string, unknown> = {
    model,
    ...(serviceTier === "flex" ? { service_tier: "flex" } : {}),
    input: [{ type: "user_input", content: [contentPart] }],
    response_format: { type: "audio", mime_type: "audio/wav", sample_rate: 24000 },
    generation_config: {
      speech_config: [{ voice: recipe.voice.providerVoiceId }],
    },
  };
  const timeoutMs = serviceTier === "flex" ? 240_000 : 120_000;
  let dispatched = false;
  let lastDispatchedStatus: number | null = null;
  const dispatchFetch = (async (reqInput: Parameters<typeof fetch>[0], reqInit?: Parameters<typeof fetch>[1]) => {
    signal?.throwIfAborted();
    reqInit?.signal?.throwIfAborted();
    if (!dispatched) {
      dispatched = true;
      options?.onDispatchStart?.();
    }
    lastDispatchedStatus = null;
    const res = await fetchImpl(reqInput, reqInit);
    lastDispatchedStatus = res.status;
    return res;
  }) as typeof fetch;

  let response: Response;
  try {
    response = await fetchWithGeminiAuth(
      GOOGLE_INTERACTIONS_URL,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Api-Revision": GOOGLE_API_REVISION,
        },
        body: JSON.stringify(request),
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      },
      { baseFetch: dispatchFetch },
    );
  } catch (error) {
    if (!dispatched) {
      if (signal?.aborted) throw error;
      throw new AudioProviderFailure(
        "Gemini audio authentication failed before dispatch",
        true,
        {
          provider: "google",
          model,
          requestedServiceTier: serviceTier,
          stage: "auth",
          transport: error instanceof Error ? error.name : "unknown",
        },
        { dispatched: false },
      );
    }
    if (lastDispatchedStatus === 401) {
      throw new AudioProviderFailure(
        "Gemini audio authentication refresh failed after HTTP 401",
        false,
        {
          provider: "google",
          model,
          requestedServiceTier: serviceTier,
          stage: "auth",
          status: 401,
          transport: error instanceof Error ? error.name : "unknown",
        },
        { status: 401, dispatched: false },
      );
    }
    throw new AudioProviderFailure(
      "Gemini audio response unavailable; inspect before retrying",
      false,
      { provider: "google", model, requestedServiceTier: serviceTier, request, transport: error instanceof Error ? error.name : "unknown" },
    );
  }
  const baseEvidence = {
    provider: "google",
    model,
    requestedServiceTier: serviceTier,
    request,
    status: response.status,
  };
  if (!response.ok) {
    let bodyText = "";
    let bodyReadError: string | undefined;
    try {
      bodyText = (await response.text()).slice(0, 8000);
    } catch (readErr) {
      bodyReadError = readErr instanceof Error ? readErr.message : String(readErr);
    }
    const retryAfterMs = response.status === 429 || response.status === 503
      ? parseRetryAfterMs(response, bodyText)
      : undefined;
    const detail = extractAudioProviderErrorDetail(bodyText);
    throw new AudioProviderFailure(
      detail ? `Gemini audio request failed (${response.status}): ${detail}` : `Gemini audio request failed (${response.status})`,
      response.status === 429 || response.status >= 500,
      {
        ...baseEvidence,
        response: bodyText,
        ...(bodyReadError ? { bodyReadError } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      },
      { status: response.status, retryAfterMs, ...(response.status === 401 ? { dispatched: false } : {}) },
    );
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new AudioProviderFailure(
      "Gemini audio response was invalid JSON",
      false,
      { ...baseEvidence, parseError: error instanceof Error ? error.message : "unknown" },
    );
  }
  let extracted: ReturnType<typeof extractGeminiInteractionAudio>;
  try {
    extracted = extractGeminiInteractionAudio(payload);
  } catch (error) {
    throw new AudioProviderFailure(
      error instanceof Error ? error.message : "Gemini audio payload extraction failed",
      false,
      { ...baseEvidence, responseKeys: payload && typeof payload === "object" ? Object.keys(payload as Record<string, unknown>) : [] },
    );
  }
  const mp3Bytes = await transcodeAudioToMp3(extracted.bytes, extracted.mimeType, 24000);
  return {
    bytes: mp3Bytes,
    evidence: {
      ...baseEvidence,
      interactionId: extracted.interactionId ?? null,
      effectiveServiceTier: extracted.serviceTier ?? serviceTier,
      sourceMimeType: extracted.mimeType,
      usage: extracted.usage ?? null,
      compiledDelivery: { text: compiled.text, style: compiled.style },
    },
  };
};

export const generateClipAudio: AudioProvider = async (recipe, signal, options) => {
  if (recipe.voice.provider === "google") {
    return generateGeminiAudio(recipe, signal, options);
  }
  return generateXaiAudio(recipe, signal, options);
};

export function audioProviderReportsDispatch(provider: AudioProvider): boolean {
  return provider === generateClipAudio || provider === generateGeminiAudio || provider === generateXaiAudio;
}
