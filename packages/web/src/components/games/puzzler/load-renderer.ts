import type {
  PuzzlerStage as TrustedPuzzlerStage,
  preparePuzzlerTimeline as prepareTrustedPuzzlerTimeline,
  renderPuzzlerFrameHtml as renderTrustedPuzzlerFrameHtml,
  samplePuzzler as sampleTrustedPuzzler,
} from "./trusted-scene-renderer-entry";
import { apiFetch, resolveApiUrl } from "../../../lib/api";

export interface PuzzlerRenderer {
  rendererProtocolVersion: 1;
  fontData: string;
  fontFamily: string;
  fontLicense: string;
  stylesheetCss?: string;
  PuzzlerStage: typeof TrustedPuzzlerStage;
  preparePuzzlerTimeline: typeof prepareTrustedPuzzlerTimeline;
  samplePuzzler: typeof sampleTrustedPuzzler;
  renderPuzzlerFrameHtml?: typeof renderTrustedPuzzlerFrameHtml;
}
/** Normal House session and staging gate for live assets. Exported files load entirely offline. */
export async function readPuzzlerBytes(url: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const target = new URL(url, window.location.href);
  const api = new URL(resolveApiUrl("/api/"), window.location.href);
  if (target.origin === api.origin && target.pathname.startsWith("/api/puzzler/")) {
    return apiFetch(target.href, { signal, cache: "no-store", redirect: "error" }, response => response.arrayBuffer());
  }
  const response = await fetch(target, { signal, credentials: "omit" });
  if (!response.ok) throw new Error(`Pinned file unavailable (${response.status})`);
  return response.arrayBuffer();
}

const verified = new Map<string, PuzzlerRenderer>();
const loading = new Map<string, Promise<PuzzlerRenderer>>();
/** Bytes are host-built and content-addressed; never import a generated package script. */
export function loadPuzzlerRenderer(url: string, digest: string): Promise<PuzzlerRenderer> {
  // Many authorized matches can share the same verified House code and font.
  // Cached modules contain no cast, moments, assets or credentials.
  const cached = verified.get(digest); if (cached) return Promise.resolve(cached);
  // An unauthorized or interrupted fetch for one URL cannot poison another.
  const key = `${url}:${digest}`;
  const existing = loading.get(key); if (existing) return existing;
  const pending = (async () => {
    const bytes = await readPuzzlerBytes(url);
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).map(value => value.toString(16).padStart(2, "0")).join("");
    if (`sha256:${hash}` !== digest) throw new Error("Pinned renderer integrity check failed");
    const objectUrl = URL.createObjectURL(new Blob([bytes], { type: "text/javascript" }));
    try {
      const retained: unknown = await import(/* webpackIgnore: true */ objectUrl);
      if (!retained || typeof retained !== "object" || !("rendererProtocolVersion" in retained) || retained.rendererProtocolVersion !== 1 || !("PuzzlerStage" in retained) || typeof retained.PuzzlerStage !== "function" || !("preparePuzzlerTimeline" in retained) || typeof retained.preparePuzzlerTimeline !== "function" || !("samplePuzzler" in retained) || typeof retained.samplePuzzler !== "function") throw new Error("Unsupported trusted Puzzler renderer");
      if (!("fontData" in retained) || typeof retained.fontData !== "string" || !retained.fontData.startsWith("data:font/woff2;base64,") || !("fontFamily" in retained) || retained.fontFamily !== "HousePuzzlerInterV2" || !("fontLicense" in retained) || typeof retained.fontLicense !== "string") throw new Error("Pinned Puzzler typography is missing");
      const font = new FontFace(retained.fontFamily, `url(${retained.fontData})`); await font.load(); document.fonts.add(font);
      const renderer = retained as PuzzlerRenderer;
      verified.set(digest, renderer);
      return renderer;
    } finally { URL.revokeObjectURL(objectUrl); }
  })().finally(() => loading.delete(key));
  loading.set(key, pending);
  return pending;
}
