import { visualFailureEvidence, type VisualFailureEvidence } from "./visual-diagnostics.js";
import { createHash } from "node:crypto";
import {
  fetchWithGeminiAuth,
  fetchWithOpenAIAuth,
  isGeminiAuthConfigured,
  isOpenAIAuthConfigured,
} from "@influence/engine/aws-oidc-auth";
import sharp from "sharp";
import { hasCharacterTransparency } from "./character-transparency.js";
import type { VisualLocalization } from "@influence/engine/visual-localization";
import { normalizeProviderSafetyId } from "@influence/engine/provider-safety-id";
import {
  DEFAULT_VISUAL_IMAGE_MODEL,
  isVisualImageModelId,
  resolveVisualFallbackConfig,
  visualImageModelProvider,
  visualImageModelSupportsNativeAlpha,
  type VisualFallbackConfig,
  type VisualImageModelId,
} from "@influence/engine/visual-mode";

export type VisualImageProvider = "openai" | "xai" | "google";
export const GOOGLE_FALLBACK_IMAGE_MODEL = "gemini-nano-banana-3" as const;
const GOOGLE_V1BETA_API_REVISION = "2026-05-20" as const;

const OPAQUE_CUTOUT_BACKDROP =
  "solid flat uniform neutral mid-grey (#808080) studio cyclorama background, soft even edge lighting, no cast shadows on background, no scenery, no floor line, no checkerboard pattern";

/**
 * Opaque-only image models (such as Gemini Nano Banana) draw fake checkerboard
 * patterns if asked for a "transparent background with real alpha". Replace
 * transparency directives with a flat neutral cyclorama suited for BiRefNet cutout.
 */
export function adaptPromptForOpaqueProvider(prompt: string, background: "opaque" | "transparent"): string {
  if (background !== "transparent") return prompt;
  if (/transparent background with real alpha,\s*no scenery or floor/i.test(prompt)) {
    return prompt.replace(/transparent background with real alpha,\s*no scenery or floor/gi, OPAQUE_CUTOUT_BACKDROP);
  }
  return `${prompt}\nBackground: ${OPAQUE_CUTOUT_BACKDROP}.`;
}

export type VisualImageThinkingLevel = "minimal" | "medium" | "high";

export interface VisualImageRequest {
  operation: "create" | "edit";
  background: "opaque" | "transparent";
  prompt: string;
  width: number;
  height: number;
  references: readonly Uint8Array[];
  imageModel?: VisualImageModelId;
  imageSize?: "1K" | "2K";
  thinkingLevel?: VisualImageThinkingLevel;
}
export const VISUAL_IMAGE_QUALITY = "medium" as const;

export function savedVisualImageModel(request: Record<string, unknown> | null | undefined): VisualImageModelId | undefined {
  if (isVisualImageModelId(request?.imageModel)) return request.imageModel;
  if (typeof request?.model === "string") {
    if (request.model.startsWith("gpt-image-")) return "openai:gpt-image-2.6";
    const googleModel = `google:${request.model}`;
    if (isVisualImageModelId(googleModel)) return googleModel;
  }
  return undefined;
}

export function visualPrimaryProvider(request: Record<string, unknown> | null | undefined): "openai" | "google" {
  if (request?.provider === "google") return "google";
  if (request?.provider === "openai") return "openai";
  const savedModel = savedVisualImageModel(request);
  if (savedModel) return visualImageModelProvider(savedModel);
  // Pre-Google historical operations stored only { prompt, width, height, references } or null.
  return "openai";
}

export function visualImageSettings(request: Pick<VisualImageRequest, "operation" | "background" | "imageModel" | "imageSize" | "thinkingLevel">) {
  const effectiveModel = request.imageModel ?? DEFAULT_VISUAL_IMAGE_MODEL;
  if (visualImageModelProvider(effectiveModel) === "openai") {
    return { model: request.operation === "edit" ? "gpt-image-2.6-sunburst" : "gpt-image-2.6-flare", quality: VISUAL_IMAGE_QUALITY, background: request.background };
  }
  return {
    provider: "google" as const,
    model: effectiveModel.slice("google:".length),
    quality: (request.imageSize ?? "2K") as "1K" | "2K",
    ...(request.thinkingLevel ? { thinkingLevel: request.thinkingLevel } : {}),
    background: request.background,
  };
}
export interface VisualImageReceipt {
  provider: VisualImageProvider;
  model: string;
  requestHash: string;
  requestId: string | null;
  status: number | null;
  elapsedMs: number;
  usage: unknown;
  imageInputs?: number;
  chargeUncertain: boolean;
  availabilityFailure?: boolean;
  moderationBlocked?: boolean;
  aborted?: boolean;
  imageMeta?: {
    width: number;
    height: number;
    mimeType: "image/png" | "image/jpeg" | "image/webp";
  };
  failure?: VisualFailureEvidence;
}
export interface VisualImageJournal {
  /** Must durably reserve the attempt or reject it before any network dispatch. */
  begin(input: { provider: VisualImageProvider; model: string; requestHash: string }): Promise<void>;
  /** Must durably retain receipt and successful bytes before returning. */
  finish(receipt: VisualImageReceipt, image?: Uint8Array, localization?: VisualLocalization): Promise<void>;
}

export class VisualImageFailure extends Error {
  constructor(message: string, readonly availabilityFailure: boolean, readonly moderationBlocked = false) {
    super(message);
    this.name = "VisualImageFailure";
  }
}

/** One attempt per provider. The caller owns durable retries and uncertain-attempt recovery. */
export async function generateVisualImage(
  request: VisualImageRequest,
  journal: VisualImageJournal,
  signal?: AbortSignal,
  allowFallback = true,
  fallback?: Partial<VisualFallbackConfig>,
  safetyIdentifier?: string,
) {
  if (!["create", "edit"].includes(request.operation) || !["opaque", "transparent"].includes(request.background)
    || (request.operation === "edit" && !request.references.length) || !request.prompt.trim() || request.references.length > 5
    || ![request.width, request.height].every((v) => Number.isInteger(v) && v >= 16 && v <= 3840 && v % 16 === 0)
    || request.width * request.height < 655360 || request.width * request.height > 8294400
    || Math.max(request.width, request.height) > 3 * Math.min(request.width, request.height)) {
    throw new VisualImageFailure("Invalid visual image request", false);
  }
  const primaryModel: VisualImageModelId = request.imageModel ?? DEFAULT_VISUAL_IMAGE_MODEL;
  const fallbackConfig = resolveVisualFallbackConfig({
    visualImageModel: primaryModel,
    visualFallbackImageModel: fallback?.model,
    visualFallbackTrigger: fallback?.trigger,
  });
  const targets: VisualImageModelId[] = !allowFallback || fallbackConfig.model === "none"
    ? [primaryModel]
    : [primaryModel, fallbackConfig.model];
  for (const [index, targetModel] of targets.entries()) {
    try {
      return await attempt(targetModel, request, journal, signal, safetyIdentifier);
    } catch (error) {
      const canFallback = index === 0
        && targets.length > 1
        && !signal?.aborted
        && error instanceof VisualImageFailure
        && (error.availabilityFailure || (fallbackConfig.trigger === "availability_and_moderation" && error.moderationBlocked));
      if (!canFallback) throw error;
    }
  }
  throw new VisualImageFailure("Image providers unavailable", true);
}

export function googleImageFormat(
  request: Pick<VisualImageRequest, "width" | "height" | "imageSize"> & {
    references?: VisualImageRequest["references"];
    background?: "opaque" | "transparent";
  },
  model?: string,
): {
  type: "image";
  image_size: "1K" | "2K";
  aspect_ratio?: string;
  mime_type?: "image/png";
  background?: "opaque" | "transparent";
} {
  const { width, height } = request;
  const image_size: "1K" | "2K" = request.imageSize ?? (width <= 1024 && height <= 1024 ? "1K" : "2K");
  const ratio = width / height;
  let aspect_ratio: string | undefined;
  if (width === height) aspect_ratio = "1:1";
  else if (Math.abs(ratio - 16 / 9) < 0.03) aspect_ratio = "16:9";
  else if (Math.abs(ratio - 2 / 3) < 0.03) aspect_ratio = "2:3";
  else if (Math.abs(ratio - 3 / 2) < 0.03) aspect_ratio = "3:2";
  else if (Math.abs(ratio - 2) < 0.03) {
    // 3072x1536 (2:1): Gemini has no 2:1 enum value; omitting aspect_ratio on
    // multi-reference edits lets it drift to ~3:1+, so pin 21:9 for all wide
    // panoramas and edits.
    aspect_ratio = "21:9";
  } else if (Math.abs(ratio - 0.5) < 0.03) aspect_ratio = "9:16";
  else aspect_ratio = ratio > 1 ? "16:9" : "2:3";
  const nativeAlpha = model === "gemini-nano-banana-3";
  return {
    type: "image",
    image_size,
    ...(aspect_ratio && { aspect_ratio }),
    ...(nativeAlpha && { mime_type: "image/png" as const }),
    ...(nativeAlpha && request.background && { background: request.background }),
  };
}

function detectImageMimeType(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | "image/gif" {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  return "image/png";
}

function modelForProvider(provider: "openai" | "google", targetModel: VisualImageModelId, request: VisualImageRequest): string {
  if (provider === "openai") return request.operation === "edit" ? "gpt-image-2.6-sunburst" : "gpt-image-2.6-flare";
  if (targetModel.startsWith("google:")) return targetModel.slice("google:".length);
  return GOOGLE_FALLBACK_IMAGE_MODEL;
}

async function attempt(targetModel: VisualImageModelId, request: VisualImageRequest, journal: VisualImageJournal, signal?: AbortSignal, safetyIdentifier?: string) {
  const provider = visualImageModelProvider(targetModel);
  const configured = provider === "openai" ? isOpenAIAuthConfigured() : isGeminiAuthConfigured();
  if (!configured) throw new VisualImageFailure(`Missing ${provider} image credential`, false);
  const normalizedSafetyId = normalizeProviderSafetyId(safetyIdentifier);
  const settings = visualImageSettings({ ...request, imageModel: targetModel });
  const model = modelForProvider(provider, targetModel, request);
  const requestHash = createHash("sha256").update(JSON.stringify({ ...request, ...settings, provider, model,
    references: request.references.map((image) => createHash("sha256").update(image).digest("hex")),
  })).digest("hex");

  let url: string;
  const headers: Record<string, string> = {};
  let body: string | FormData;
  if (provider === "openai") {
    const route = request.references.length ? "edits" : "generations";
    url = `https://api.openai.com/v1/images/${route}`;
    if (request.references.length) {
      body = new FormData();
      for (const [name, value] of Object.entries({ model, prompt: request.prompt, n: "1", quality: VISUAL_IMAGE_QUALITY, background: request.background, output_format: "png", size: `${request.width}x${request.height}`, ...(normalizedSafetyId && { safety_identifier: normalizedSafetyId }) })) body.append(name, value);
      for (const [index, bytes] of request.references.entries()) body.append("image[]", new Blob([new Uint8Array(bytes)], { type: "image/png" }), `reference-${index}.png`);
    } else {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify({ model, prompt: request.prompt, n: 1, quality: VISUAL_IMAGE_QUALITY, background: request.background, output_format: "png", size: `${request.width}x${request.height}`, ...(normalizedSafetyId && { safety_identifier: normalizedSafetyId }) });
    }
  } else {
    const nativeAlpha = visualImageModelSupportsNativeAlpha(targetModel);
    const usesV1Beta = model === "gemini-nano-banana-3";
    url = usesV1Beta
      ? "https://generativelanguage.googleapis.com/v1beta/interactions"
      : "https://generativelanguage.googleapis.com/v1/interactions";
    headers["Content-Type"] = "application/json";
    if (usesV1Beta) {
      headers["Api-Revision"] = GOOGLE_V1BETA_API_REVISION;
    }
    body = JSON.stringify({
      model,
      input: [
        {
          type: "user_input",
          content: [
            { type: "text", text: nativeAlpha ? request.prompt : adaptPromptForOpaqueProvider(request.prompt, request.background) },
            ...request.references.map((bytes) => ({
              type: "image",
              mime_type: detectImageMimeType(bytes),
              data: Buffer.from(bytes).toString("base64"),
            })),
          ],
        },
      ],
      store: false,
      stream: false,
      background: false,
      ...(usesV1Beta && normalizedSafetyId && { labels: { safety_identifier: normalizedSafetyId } }),
      ...(request.thinkingLevel && { generation_config: { thinking_level: request.thinkingLevel } }),
      response_format: googleImageFormat(request, model),
    });
  }

  // Bind journal.begin immediately before the first authenticated HTTP transmission so:
  // - Pre-dispatch auth failures or cancellations never open a paid journal entry or trigger receipt-dependent fallback.
  // - Cancellation during journal persistence reconciles the attempt as confirmed unsent (status=0, chargeUncertain=false).
  // - Durable reservation failures prevent any provider HTTP transmission.
  // - A provider 401 followed by a failed/aborted WIF refresh closes the journal with chargeUncertain=false.
  signal?.throwIfAborted();
  let journalBeginStarted = false;
  let abortedDuringAuth = false;
  let abortedBeforeDispatch = false;
  let journalOpened = false;
  let reservationError: unknown = null;
  let lastDispatchedStatus: number | null = null;
  let start = Date.now();
  const abortedSignal = (
    reqInput: Parameters<typeof fetch>[0],
    reqInit?: Parameters<typeof fetch>[1],
  ): AbortSignal | null => {
    if (signal?.aborted) return signal;
    if (reqInit?.signal?.aborted) return reqInit.signal;
    if (reqInput instanceof Request && reqInput.signal?.aborted) return reqInput.signal;
    return null;
  };
  const dispatchFetch = (async (reqInput: Parameters<typeof fetch>[0], reqInit?: Parameters<typeof fetch>[1]) => {
    if (!journalOpened) {
      if (abortedDuringAuth) {
        throw signal?.reason ?? new DOMException("Aborted", "AbortError");
      }
      abortedSignal(reqInput, reqInit)?.throwIfAborted();
      journalBeginStarted = true;
      try {
        await journal.begin({ provider, model, requestHash });
      } catch (error) {
        reservationError = error;
        throw error;
      }
      journalOpened = true;
      start = Date.now();
    }
    if (abortedDuringAuth) {
      throw signal?.reason ?? new DOMException("Aborted", "AbortError");
    }
    const postBeginAbort = abortedSignal(reqInput, reqInit);
    if (postBeginAbort) {
      if (lastDispatchedStatus === null) {
        abortedBeforeDispatch = true;
      }
      postBeginAbort.throwIfAborted();
    }
    lastDispatchedStatus = null;
    const res = await fetch(reqInput, reqInit);
    lastDispatchedStatus = res.status;
    return res;
  }) as typeof fetch;

  let response: Response;
  try {
    const requestInit: RequestInit = {
      method: "POST", headers, body,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000),
    };
    const authFetchPromise = provider === "openai"
      ? fetchWithOpenAIAuth(url, requestInit, { baseFetch: dispatchFetch })
      : fetchWithGeminiAuth(url, requestInit, { baseFetch: dispatchFetch });
    response = await awaitAbortableDuringAuth(
      authFetchPromise,
      signal,
      () => !journalBeginStarted || lastDispatchedStatus === 401,
      () => { abortedDuringAuth = true; },
    );
  } catch (error) {
    if (reservationError !== null) throw reservationError;
    if (!journalOpened) {
      if (signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new VisualImageFailure(`Failed to authenticate ${provider} image request before dispatch: ${message}`, false);
    }
    if (abortedBeforeDispatch) {
      await journal.finish({
        provider, model, requestHash, requestId: null, status: 0,
        elapsedMs: Date.now() - start, usage: null, chargeUncertain: false,
        availabilityFailure: false, moderationBlocked: false,
        ...(signal?.aborted ? { aborted: true } : {}),
        failure: visualFailureEvidence(error, "transport"),
      });
      throw error;
    }
    if (lastDispatchedStatus === 401) {
      await journal.finish({
        provider, model, requestHash, requestId: null, status: 401,
        elapsedMs: Date.now() - start, usage: null, chargeUncertain: false,
        availabilityFailure: false, moderationBlocked: false,
        ...(signal?.aborted ? { aborted: true } : {}),
        failure: visualFailureEvidence(error, "http"),
      });
      if (signal?.aborted) throw error;
      throw new VisualImageFailure(`${provider} image authentication refresh failed after HTTP 401`, false);
    }
    await journal.finish({ provider, model, requestHash, requestId: null, status: null, elapsedMs: Date.now() - start, usage: null, chargeUncertain: true, availabilityFailure: false, moderationBlocked: false, ...(signal?.aborted ? { aborted: true } : {}), failure: visualFailureEvidence(error, "transport") });
    throw new VisualImageFailure(`${provider} image request did not return a response; payment outcome is uncertain`, false);
  }
  const receipt: VisualImageReceipt = { provider, model, requestHash, requestId: response.headers.get("x-request-id"), status: response.status,
    elapsedMs: Date.now() - start, usage: null, imageInputs: request.references.length, chargeUncertain: response.ok || response.status >= 500 };
  let raw: Record<string, unknown>;
  let responseBody = "";
  try {
    responseBody = await response.text();
    const decoded: unknown = JSON.parse(responseBody);
    if (!isRecord(decoded)) throw new Error("Invalid provider response");
    raw = decoded;
  } catch (error) {
    const availability = availabilityFailure(response.status);
    receipt.availabilityFailure = availability;
    receipt.moderationBlocked = false;
    const isDefinitiveClientRejection = response.status >= 400 && response.status < 500 && response.status !== 429;
    if (signal?.aborted && !isDefinitiveClientRejection) receipt.aborted = true;
    receipt.failure = visualFailureEvidence(error, response.ok ? "response" : "http", responseBody);
    receipt.elapsedMs = Date.now() - start;
    await journal.finish(receipt);
    throw new VisualImageFailure(`${provider} image response was not valid JSON (HTTP ${response.status})`, availability);
  }
  if (provider === "google" && !receipt.requestId && typeof raw.id === "string") receipt.requestId = raw.id;
  receipt.usage = raw.usage ?? null;
  if (!response.ok) {
    const availability = availabilityFailure(response.status);
    const sanitizedError = sanitizeRawError(raw, responseBody);
    const moderation = response.status === 400 && isModerationBlockPayload(raw, sanitizedError);
    receipt.availabilityFailure = availability;
    receipt.moderationBlocked = moderation;
    receipt.failure = visualFailureEvidence(new Error(`${provider} HTTP ${response.status}`), "http", sanitizedError);
    receipt.elapsedMs = Date.now() - start;
    await journal.finish(receipt);
    throw new VisualImageFailure(`${provider} image HTTP ${response.status}`, availability, moderation);
  }

  let source: Buffer;
  if (provider === "openai") {
    const data = Array.isArray(raw.data) ? raw.data.filter(isRecord) : [];
    if (data.length !== 1 || typeof data[0]?.b64_json !== "string") {
      receipt.availabilityFailure = false;
      receipt.moderationBlocked = false;
      receipt.failure = visualFailureEvidence(new Error("Expected exactly one image"), "response", JSON.stringify({ error: raw.error, dataCount: data.length, fields: Object.keys(raw) }));
      receipt.elapsedMs = Date.now() - start;
      await journal.finish(receipt);
      throw new VisualImageFailure(`${provider} did not return exactly one image`, false);
    }
    source = Buffer.from(data[0].b64_json, "base64");
  } else {
    if (raw.status !== "completed") {
      const transient = raw.status !== "in_progress" && isGoogleTransientInteractionError(raw);
      const moderation = raw.status !== "in_progress" && !transient && isModerationBlockPayload(raw);
      receipt.chargeUncertain = raw.status === "in_progress";
      receipt.availabilityFailure = transient;
      receipt.moderationBlocked = moderation;
      receipt.failure = visualFailureEvidence(new Error(`Google interaction stopped with status ${String(raw.status ?? "unknown")}`), "response", JSON.stringify({ id: raw.id, status: raw.status, errors: raw.errors, error: raw.error }));
      receipt.elapsedMs = Date.now() - start;
      await journal.finish(receipt);
      throw new VisualImageFailure(`google image interaction ${String(raw.status ?? "unknown")}`, transient, moderation);
    }
    const images = extractGoogleModelOutputImages(raw);
    if (images.length !== 1) {
      receipt.chargeUncertain = false;
      receipt.availabilityFailure = false;
      receipt.moderationBlocked = false;
      receipt.failure = visualFailureEvidence(new Error("Expected exactly one image"), "response", JSON.stringify({ id: raw.id, status: raw.status, imageCount: images.length, stepTypes: Array.isArray(raw.steps) ? raw.steps.map(step => isRecord(step) ? step.type : null) : null }));
      receipt.elapsedMs = Date.now() - start;
      await journal.finish(receipt);
      throw new VisualImageFailure("google did not return exactly one image", false);
    }
    source = Buffer.from(images[0]!, "base64");
  }

  let image: Buffer;
  const nativeAlpha = visualImageModelSupportsNativeAlpha(targetModel);
  try {
    if (nativeAlpha && request.background === "transparent" && !await hasCharacterTransparency(source)) {
      const label = provider === "openai" ? "OpenAI" : `Google (${model})`;
      throw new Error(`${label} returned an opaque image for a transparent request. The source is retained for inspection.`);
    }
    const meta = await sharp(source).metadata();
    const sourceRatio = meta.width && meta.height ? meta.width / meta.height : null;
    const targetRatio = request.width / request.height;
    const closeAspect = sourceRatio !== null && Math.abs(sourceRatio - targetRatio) / targetRatio <= 0.03;
    const useCover = provider === "google" && (
      closeAspect
      || (request.references.length === 0 && request.background === "opaque")
    );
    const sameOrientation = sourceRatio !== null && (sourceRatio >= 1) === (targetRatio >= 1);
    const preserveOpaqueAspect = provider === "google" && request.background === "opaque" && !useCover && sameOrientation;
    // Close aspect matches (<3%) and empty panoramas use cover to avoid border strips.
    // Opaque Google edits whose provider aspect ratio (e.g. 21:9 for 2:1 wide rooms)
    // differs from the requested box use fit: "inside" so we neither crop contestants
    // nor bake #161616 letterbox bars into the saved scene PNG.
    // Transparent-destined renders pad with transparent alpha or mid-grey (#808080)
    // matching the cyclorama so BiRefNet segmentation has clean edges.
    image = await sharp(source)
      .resize(request.width, request.height, {
        fit: useCover ? "cover" : preserveOpaqueAspect ? "inside" : "contain",
        ...(preserveOpaqueAspect
          ? {}
          : {
              background: request.background === "transparent"
                ? (nativeAlpha ? { r: 0, g: 0, b: 0, alpha: 0 } : "#808080")
                : "#161616",
            }),
      }).png().toBuffer();
  } catch (error) {
    // The provider completed its image response. Output validation cannot undo
    // that paid generation or discard the bytes and usage needed to audit it.
    receipt.chargeUncertain = false;
    receipt.availabilityFailure = false;
    receipt.moderationBlocked = false;
    receipt.failure = visualFailureEvidence(error, "response");
    receipt.elapsedMs = Date.now() - start;
    await journal.finish(receipt, source);
    throw new VisualImageFailure(error instanceof Error ? error.message : `${provider} returned an unreadable image`, false);
  }
  receipt.chargeUncertain = false;
  receipt.elapsedMs = Date.now() - start;
  await journal.finish(receipt, image);
  return { image, receipt };
}

function extractGoogleModelOutputImages(raw: Record<string, unknown>): string[] {
  const images: string[] = [];
  if (!Array.isArray(raw.steps)) return images;
  for (const step of raw.steps) {
    if (!isRecord(step) || step.type !== "model_output" || !Array.isArray(step.content)) continue;
    for (const part of step.content) {
      if (isRecord(part) && part.type === "image" && typeof part.data === "string" && part.data.length > 0) {
        images.push(part.data);
      }
    }
  }
  return images;
}

function isModerationBlockPayload(raw: Record<string, unknown>, fallbackText = ""): boolean {
  const text = `${JSON.stringify({ errors: raw.errors, error: raw.error })} ${fallbackText}`.toUpperCase();
  return /PROHIBITED_CONTENT|IMAGE_SAFETY|SAFETY_POLICY|HARM_CATEGORY|MODERATION_BLOCKED|CONTENT_POLICY_VIOLATION|SAFETY_SYSTEM|CONTENT_FILTER|BLOCKLIST|RECITATION|SPII|"CODE"\s*:\s*"SAFETY"|BLOCKED BY (?:INTERNAL )?SAFETY|SAFETY POLICY|CONTENT POLICY|REJECTED BY THE SAFETY SYSTEM/.test(text);
}

function isGoogleTransientInteractionError(raw: Record<string, unknown>): boolean {
  const text = JSON.stringify({ errors: raw.errors, error: raw.error }).toUpperCase();
  if (/SAFETY|POLICY|REFUS|PROHIBITED|RECITATION|BLOCKLIST|SPII|BLOCKED|UNAUTHENTICATED|PERMISSION_DENIED|INVALID_ARGUMENT|NOT_FOUND/.test(text)) {
    return false;
  }
  return /RESOURCE_EXHAUSTED|TOO_MANY_REQUESTS|RATE_LIMIT|UNAVAILABLE|OVERLOADED|CAPACITY|INTERNAL|SERVER_ERROR|BACKEND_ERROR|DEADLINE_EXCEEDED|TIMED_OUT|TIMEOUT/.test(text);
}

function sanitizeRawError(raw: Record<string, unknown>, fallbackBody: string): string {
  if ("steps" in raw || "data" in raw) {
    return JSON.stringify({ id: raw.id, status: raw.status, error: raw.error, errors: raw.errors });
  }
  return fallbackBody;
}

function availabilityFailure(status: number): boolean { return status === 429 || status >= 500 && status <= 599; }
export function awaitAbortableDuringAuth<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  canAbortNow: () => boolean,
  onAuthAbort: () => void,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted && canAbortNow()) {
    onAuthAbort();
    promise.catch(() => undefined);
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (!canAbortNow()) return;
      onAuthAbort();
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

function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
