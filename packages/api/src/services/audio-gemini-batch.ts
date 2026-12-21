import {
  buildGeminiBatchSpeechPart,
  compileGeminiAudioDelivery,
} from "@influence/engine/audio-delivery";
import { GOOGLE_TTS_MODEL } from "@influence/engine/voice-catalog";
import { fetchWithGeminiAuth, isGeminiAuthConfigured } from "@influence/engine/aws-oidc-auth";
import type { AudioClipRecipe } from "./audio-source.js";
import { AudioProviderFailure, extractAudioProviderErrorDetail, parseRetryAfterMs } from "./audio-provider.js";

export type GeminiBatchJobState =
  | "JOB_STATE_PENDING"
  | "JOB_STATE_RUNNING"
  | "JOB_STATE_SUCCEEDED"
  | "JOB_STATE_FAILED"
  | "JOB_STATE_CANCELLED"
  | "JOB_STATE_EXPIRED";

export interface GeminiAudioBatchState {
  jobName: string;
  inputFileName: string;
  state: GeminiBatchJobState;
  clipIds: string[];
  attemptIdsByClipId: Record<string, string>;
  submittedAt: string;
  lastPolledAt: string;
  nextPollAt?: string;
  pollCount: number;
  readRetries?: number;
}

export interface GeminiBatchStatusResult {
  name: string;
  state: GeminiBatchJobState;
  outputFileName?: string;
  inlinedResponses?: unknown[];
  error?: unknown;
  raw: Record<string, unknown>;
}

export interface GeminiBatchCreateOptions {
  onDispatchStart?: () => void;
}

export interface GeminiBatchClient {
  /** True when `createBatch` invokes `options.onDispatchStart` immediately before transmitting the authenticated request. */
  readonly reportsCreateBatchDispatch?: boolean;
  uploadJsonl(displayName: string, jsonl: string, signal?: AbortSignal): Promise<{ name: string; uri?: string }>;
  createBatch(
    input: { model: string; inputFileName: string; displayName: string },
    signal?: AbortSignal,
    options?: GeminiBatchCreateOptions,
  ): Promise<{ name: string; state: GeminiBatchJobState; raw: Record<string, unknown> }>;
  getBatch(jobName: string, signal?: AbortSignal): Promise<GeminiBatchStatusResult>;
  downloadFile(fileName: string, signal?: AbortSignal): Promise<string>;
}

async function awaitAbortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => undefined);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com";

export function buildGeminiBatchJsonlLine(clipId: string, recipe: AudioClipRecipe): {
  key: string;
  request: Record<string, unknown>;
} {
  if (recipe.voice.provider !== "google") {
    throw new Error("Gemini batch line requires a Google voice assignment");
  }
  const compiledSource = recipe.direction?.vocalCuesText
    ? (recipe.formalSpeechText ?? recipe.text)
    : recipe.synthesisText;
  const compiled = compileGeminiAudioDelivery(compiledSource, recipe.context, recipe.direction);
  const part = buildGeminiBatchSpeechPart(compiled);
  return {
    key: clipId,
    request: {
      contents: [{ role: "user", parts: [part] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: recipe.voice.providerVoiceId,
            },
          },
        },
      },
    },
  };
}

export function extractGeminiBatchResponseAudio(entry: unknown):
  | { ok: true; key: string | null; bytes: Uint8Array; mimeType: string; usage?: Record<string, unknown> }
  | { ok: false; key: string | null; error: string; rawError: unknown } {
  if (!entry || typeof entry !== "object") {
    return { ok: false, key: null, error: "Invalid batch JSONL entry", rawError: entry };
  }
  const record = entry as Record<string, unknown>;
  const key = typeof record.key === "string" ? record.key : null;
  if (record.error || record.status) {
    const err = record.error ?? record.status;
    const message = err && typeof err === "object" && "message" in err && typeof (err as Record<string, unknown>).message === "string"
      ? (err as Record<string, unknown>).message as string
      : "Gemini batch item failed";
    return { ok: false, key, error: message, rawError: err };
  }
  const response = (record.response ?? record) as Record<string, unknown>;
  const usage = response.usageMetadata && typeof response.usageMetadata === "object"
    ? response.usageMetadata as Record<string, unknown>
    : undefined;
  const candidates = Array.isArray(response.candidates) ? response.candidates : [];
  for (const candidate of candidates) {
    const content = candidate && typeof candidate === "object" ? (candidate as Record<string, unknown>).content : null;
    const parts = content && typeof content === "object" && Array.isArray((content as Record<string, unknown>).parts)
      ? (content as Record<string, unknown>).parts as unknown[]
      : [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const inlineData = ((part as Record<string, unknown>).inlineData ?? (part as Record<string, unknown>).inline_data) as Record<string, unknown> | undefined;
      if (!inlineData || typeof inlineData.data !== "string" || !inlineData.data.length) continue;
      const mimeType = typeof inlineData.mimeType === "string"
        ? inlineData.mimeType
        : typeof inlineData.mime_type === "string"
          ? inlineData.mime_type
          : "audio/l16;rate=24000";
      const bytes = new Uint8Array(Buffer.from(inlineData.data, "base64"));
      if (bytes.byteLength > 0) {
        return { ok: true, key, bytes, mimeType, usage };
      }
    }
  }
  return { ok: false, key, error: "Gemini batch item contained no audio payload", rawError: response };
}

function normalizeBatchState(raw: Record<string, unknown>): GeminiBatchJobState {
  const metadata = raw.metadata && typeof raw.metadata === "object" ? raw.metadata as Record<string, unknown> : undefined;
  const state = (raw.state ?? metadata?.state) as string | undefined;
  if (
    state === "JOB_STATE_PENDING"
    || state === "JOB_STATE_RUNNING"
    || state === "JOB_STATE_SUCCEEDED"
    || state === "JOB_STATE_FAILED"
    || state === "JOB_STATE_CANCELLED"
    || state === "JOB_STATE_EXPIRED"
  ) {
    return state;
  }
  if (raw.done === true) return raw.error ? "JOB_STATE_FAILED" : "JOB_STATE_SUCCEEDED";
  return "JOB_STATE_PENDING";
}

export function createGeminiBatchClient(
  apiKey?: string,
  fetchImpl: typeof fetch = fetch,
): GeminiBatchClient {
  const explicitKey = apiKey?.trim();
  const assertConfigured = () => {
    if (!explicitKey && !isGeminiAuthConfigured()) {
      throw new AudioProviderFailure("GEMINI_API_KEY is unavailable", false, { provider: "google", mode: "batch" }, { dispatched: false });
    }
  };
  const authedFetch = (url: string, init: RequestInit, baseFetch: typeof fetch = fetchImpl) => {
    assertConfigured();
    return fetchWithGeminiAuth(url, init, {
      ...(explicitKey ? { apiKey: explicitKey } : {}),
      baseFetch,
    });
  };

  return {
    reportsCreateBatchDispatch: true,
    async uploadJsonl(displayName, jsonl, signal) {
      assertConfigured();
      const bodyBytes = Buffer.from(jsonl, "utf8");
      try {
        const startRes = await awaitAbortable(
          authedFetch(`${GEMINI_API_BASE}/upload/v1beta/files`, {
            method: "POST",
            headers: {
              "X-Goog-Upload-Protocol": "resumable",
              "X-Goog-Upload-Command": "start",
              "X-Goog-Upload-Header-Content-Length": String(bodyBytes.byteLength),
              "X-Goog-Upload-Header-Content-Type": "application/jsonl",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ file: { display_name: displayName } }),
            signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]),
          }),
          signal,
        );
        if (!startRes.ok) {
          const bodyText = (await startRes.text()).slice(0, 4000);
          const retryAfterMs = startRes.status === 429 || startRes.status === 503 ? parseRetryAfterMs(startRes, bodyText) : undefined;
          const detail = extractAudioProviderErrorDetail(bodyText);
          throw new AudioProviderFailure(
            detail
              ? `Gemini batch file upload init failed (${startRes.status}): ${detail}`
              : `Gemini batch file upload init failed (${startRes.status})`,
            startRes.status === 429 || startRes.status >= 500,
            { provider: "google", mode: "batch", status: startRes.status, response: bodyText },
            { status: startRes.status, retryAfterMs },
          );
        }
        const uploadUrl = startRes.headers.get("x-goog-upload-url");
        if (!uploadUrl) {
          throw new AudioProviderFailure("Gemini batch file upload URL missing", false, { provider: "google", mode: "batch" });
        }
        const uploadRes = await fetchImpl(uploadUrl, {
          method: "POST",
          headers: {
            "Content-Length": String(bodyBytes.byteLength),
            "X-Goog-Upload-Offset": "0",
            "X-Goog-Upload-Command": "upload, finalize",
          },
          body: bodyBytes,
          signal: AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]),
        });
        if (!uploadRes.ok) {
          const bodyText = (await uploadRes.text()).slice(0, 4000);
          const retryAfterMs = uploadRes.status === 429 || uploadRes.status === 503 ? parseRetryAfterMs(uploadRes, bodyText) : undefined;
          const detail = extractAudioProviderErrorDetail(bodyText);
          throw new AudioProviderFailure(
            detail
              ? `Gemini batch file upload failed (${uploadRes.status}): ${detail}`
              : `Gemini batch file upload failed (${uploadRes.status})`,
            uploadRes.status === 429 || uploadRes.status >= 500,
            { provider: "google", mode: "batch", status: uploadRes.status, response: bodyText },
            { status: uploadRes.status, retryAfterMs },
          );
        }
        const payload = await uploadRes.json() as { file?: { name?: string; uri?: string }; name?: string; uri?: string };
        const name = payload.file?.name ?? payload.name;
        if (!name) throw new AudioProviderFailure("Gemini batch upload response missing file name", false, { provider: "google", mode: "batch", payload });
        return { name, uri: payload.file?.uri ?? payload.uri };
      } catch (error) {
        if (signal?.aborted || error instanceof AudioProviderFailure) throw error;
        throw new AudioProviderFailure(
          `Gemini batch file upload transport failed: ${error instanceof Error ? error.message : String(error)}`,
          true,
          { provider: "google", mode: "batch", transport: error instanceof Error ? error.name : "unknown" },
          { dispatched: false },
        );
      }
    },

    async createBatch({ model = GOOGLE_TTS_MODEL, inputFileName, displayName }, signal, options) {
      assertConfigured();
      signal?.throwIfAborted();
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

      let res: Response;
      try {
        res = await awaitAbortable(
          authedFetch(
            `${GEMINI_API_BASE}/v1beta/models/${encodeURIComponent(model)}:batchGenerateContent`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                batch: {
                  display_name: displayName,
                  input_config: { file_name: inputFileName },
                },
              }),
              signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]),
            },
            dispatchFetch,
          ),
          signal,
        );
      } catch (error) {
        if (!dispatched) {
          if (signal?.aborted) throw error;
          throw new AudioProviderFailure(
            "Gemini batch creation authentication failed before dispatch",
            true,
            {
              provider: "google",
              mode: "batch",
              stage: "auth",
              transport: error instanceof Error ? error.name : "unknown",
            },
            { dispatched: false },
          );
        }
        if (lastDispatchedStatus === 401) {
          throw new AudioProviderFailure(
            "Gemini batch creation authentication refresh failed after HTTP 401",
            false,
            {
              provider: "google",
              mode: "batch",
              stage: "auth",
              status: 401,
              transport: error instanceof Error ? error.name : "unknown",
            },
            { status: 401, dispatched: false },
          );
        }
        throw error;
      }
      if (!res.ok) {
        let bodyText = "";
        let bodyReadError: string | undefined;
        try {
          bodyText = (await res.text()).slice(0, 4000);
        } catch (readErr) {
          bodyReadError = readErr instanceof Error ? readErr.message : String(readErr);
        }
        const retryAfterMs = res.status === 429 || res.status === 503 ? parseRetryAfterMs(res, bodyText) : undefined;
        const detail = extractAudioProviderErrorDetail(bodyText);
        throw new AudioProviderFailure(
          detail
            ? `Gemini batch creation failed (${res.status}): ${detail}`
            : `Gemini batch creation failed (${res.status})`,
          res.status === 429 || res.status >= 500,
          {
            provider: "google",
            mode: "batch",
            status: res.status,
            response: bodyText,
            ...(bodyReadError ? { bodyReadError } : {}),
          },
          { status: res.status, retryAfterMs, ...(res.status === 401 ? { dispatched: false } : {}) },
        );
      }
      const raw = await res.json() as Record<string, unknown>;
      const name = typeof raw.name === "string" ? raw.name : undefined;
      if (!name) throw new AudioProviderFailure("Gemini batch creation missing job name", false, { provider: "google", mode: "batch", raw });
      return { name, state: normalizeBatchState(raw), raw };
    },

    async getBatch(jobName, signal) {
      assertConfigured();
      const normalized = jobName.replace(/^\/+/, "");
      let res: Response;
      let raw: Record<string, unknown>;
      try {
        res = await authedFetch(`${GEMINI_API_BASE}/v1beta/${normalized}`, {
          method: "GET",
          headers: {},
          signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]),
        });
        if (!res.ok) {
          const bodyText = (await res.text()).slice(0, 4000);
          const retryAfterMs = res.status === 429 || res.status === 503 ? parseRetryAfterMs(res, bodyText) : undefined;
          const detail = extractAudioProviderErrorDetail(bodyText);
          throw new AudioProviderFailure(
            detail
              ? `Gemini batch status check failed (${res.status}): ${detail}`
              : `Gemini batch status check failed (${res.status})`,
            res.status === 429 || res.status >= 500,
            { provider: "google", mode: "batch", jobName, status: res.status, response: bodyText },
            { status: res.status, retryAfterMs },
          );
        }
        raw = await res.json() as Record<string, unknown>;
      } catch (error) {
        if (signal?.aborted || error instanceof AudioProviderFailure) throw error;
        throw new AudioProviderFailure(
          `Gemini batch status transport failed: ${error instanceof Error ? error.message : String(error)}`,
          true,
          { provider: "google", mode: "batch", jobName, transport: error instanceof Error ? error.name : "unknown" },
        );
      }
      const responseObj = raw.response && typeof raw.response === "object" ? raw.response as Record<string, unknown> : undefined;
      const dest = (raw.dest ?? responseObj?.dest) as Record<string, unknown> | undefined;
      const outputFileName =
        (typeof dest?.fileName === "string" ? dest.fileName : undefined)
        ?? (typeof dest?.file_name === "string" ? dest.file_name : undefined)
        ?? (typeof responseObj?.responsesFile === "string" ? responseObj.responsesFile : undefined)
        ?? (typeof responseObj?.responses_file === "string" ? responseObj.responses_file : undefined);
      const inlinedResponses = Array.isArray(dest?.inlinedResponses)
        ? dest.inlinedResponses
        : Array.isArray(dest?.inlined_responses)
          ? dest.inlined_responses
          : undefined;
      return {
        name: typeof raw.name === "string" ? raw.name : jobName,
        state: normalizeBatchState(raw),
        outputFileName,
        inlinedResponses,
        error: raw.error,
        raw,
      };
    },

    async downloadFile(fileName, signal) {
      assertConfigured();
      const normalized = fileName.replace(/^\/+/, "");
      try {
        const res = await authedFetch(`${GEMINI_API_BASE}/download/v1beta/${normalized}:download?alt=media`, {
          method: "GET",
          headers: {},
          signal: AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]),
        });
        if (!res.ok) {
          const bodyText = (await res.text()).slice(0, 4000);
          const retryAfterMs = res.status === 429 || res.status === 503 ? parseRetryAfterMs(res, bodyText) : undefined;
          throw new AudioProviderFailure(
            `Gemini batch result download failed (${res.status})`,
            res.status === 429 || res.status >= 500,
            { provider: "google", mode: "batch", fileName, status: res.status, response: bodyText },
            { status: res.status, retryAfterMs },
          );
        }
        return await res.text();
      } catch (error) {
        if (signal?.aborted || error instanceof AudioProviderFailure) throw error;
        throw new AudioProviderFailure(
          `Gemini batch result download transport failed: ${error instanceof Error ? error.message : String(error)}`,
          true,
          { provider: "google", mode: "batch", fileName, transport: error instanceof Error ? error.name : "unknown" },
        );
      }
    },
  };
}

export function nextBatchPollDelaySeconds(pollCount: number): number {
  if (pollCount <= 1) return 60;
  if (pollCount <= 3) return 180;
  return 300;
}
