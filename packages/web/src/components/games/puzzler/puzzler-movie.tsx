import { createElement, useLayoutEffect, useMemo, useState } from "react";
import { cancelRender, continueRender, delayRender, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import type { PuzzlerSource } from "../../../lib/puzzler-api";
import { resolveApiUrl } from "../../../lib/api";
import { resolvePublicMediaUrl } from "../../../lib/public-media-delivery";
import { usePublicMediaDelivery } from "../../../lib/public-media-delivery-context";
import { loadPuzzlerRenderer, readPuzzlerBytes, type PuzzlerRenderer } from "./load-renderer";

export type ViewedMoment = { momentId: string; sourceDigest: string };
export type PuzzlerMovieProps = {
  source: PuzzlerSource; selectedIds?: string[]; rendererUrl: string; rendererDigest: string;
  onMoment?: (moment: ViewedMoment | null) => void;
};
export function PuzzlerMovie({ source, selectedIds, rendererUrl, rendererDigest, onMoment }: PuzzlerMovieProps) {
  const frame = useCurrentFrame(); const { width, height, fps } = useVideoConfig();
  const publicDelivery = usePublicMediaDelivery();
  const identity = `${rendererUrl}:${rendererDigest}:${source.sourceDigest}:${JSON.stringify(publicDelivery ?? null)}`;
  const [loaded, setLoaded] = useState<{identity: string; renderer: PuzzlerRenderer; assets: Record<string, string>; handle: number} | null>(null);
  const renderer = loaded?.identity === identity ? loaded.renderer : null;
  const frozenAssetUrls = loaded?.identity === identity ? loaded.assets : null;
  useLayoutEffect(() => {
    const handle = delayRender("Loading pinned Puzzler renderer");
    const controller = new AbortController();
    let active = true;
    const objectUrls: string[] = [];
    const releaseImages = () => { for (const url of objectUrls.splice(0)) URL.revokeObjectURL(url); };
    const url = rendererUrl.startsWith("assets/") ? staticFile(rendererUrl) : rendererUrl;
    loadPuzzlerRenderer(url, rendererDigest).then(async value => {
      if (!active) return;
      const urls = new Set(source.seats.flatMap(seat => [seat.avatarUrl, seat.fullBodyReferenceUrl, seat.portraitCrop?.sourceUrl, seat.headPosition?.sourceUrl].filter((value): value is string => Boolean(value))));
      await Promise.all([...urls].map(async sourceUrl => { const image = new Image(); image.src = sourceUrl.startsWith("assets/") ? staticFile(sourceUrl) : resolvePublicMediaUrl(sourceUrl, publicDelivery); await image.decode(); }));
      const frozen: Record<string, string> = {};
      for (const asset of source.assets ?? []) {
        if (!active) return;
        const url = asset.url.startsWith("assets/") ? staticFile(asset.url) : resolveApiUrl(asset.url);
        const bytes = await readPuzzlerBytes(url, controller.signal);
        const digest = `sha256:${Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).map(value => value.toString(16).padStart(2, "0")).join("")}`;
        if (digest !== asset.sha256 || bytes.byteLength !== asset.byteLength) throw new Error("Pinned game image integrity failed");
        if (!active) return;
        const objectUrl = URL.createObjectURL(new Blob([bytes], {type: asset.mimeType})); objectUrls.push(objectUrl);
        const image = new Image(); image.src = objectUrl; await image.decode(); frozen[asset.id] = objectUrl;
      }
      if (active) setLoaded({identity, renderer: value, assets: frozen, handle});
    }).catch(error => { releaseImages(); if (active) cancelRender(error); });
    return () => { active = false; controller.abort(); releaseImages(); continueRender(handle); };
  }, [rendererUrl, rendererDigest, source.seats, source.assets, identity, publicDelivery]);
  useLayoutEffect(() => { if (loaded?.identity === identity) continueRender(loaded.handle); }, [loaded, identity]);
  const localized = useMemo(() => ({ ...source, ...(source.assets ? {assets: source.assets.map(asset => ({...asset, url: frozenAssetUrls?.[asset.id] ?? asset.url}))} : {}), seats: source.seats.map(seat => {
    const image = (url: string | null) => url ? (url.startsWith("assets/") ? staticFile(url) : resolvePublicMediaUrl(url, publicDelivery)) : url;
    return { ...seat, avatarUrl: image(seat.avatarUrl), fullBodyReferenceUrl: image(seat.fullBodyReferenceUrl), headPosition: seat.headPosition ? { ...seat.headPosition, sourceUrl: image(seat.headPosition.sourceUrl)! } : null, portraitCrop: seat.portraitCrop ? { ...seat.portraitCrop, sourceUrl: image(seat.portraitCrop.sourceUrl)! } : null };
  }) }), [source, frozenAssetUrls, publicDelivery]);
  const timeline = useMemo(() => renderer && renderer.preparePuzzlerTimeline(localized, width, height, selectedIds), [renderer, localized, width, height, selectedIds]);
  // The editor handoff follows the committed picture, including isolated cuts
  // and seeks. A requested frame may still be waiting on the pinned media.
  const elapsedMs = frame / fps * 1000;
  const momentId = onMoment && renderer && timeline && renderer.samplePuzzler(timeline, elapsedMs).page?.momentId;
  useLayoutEffect(() => {
    if (!onMoment || !momentId) return;
    onMoment({momentId, sourceDigest: source.sourceDigest});
    return () => onMoment(null);
  }, [onMoment, momentId, source.sourceDigest]);
  if (!renderer || !timeline) return null;
  return createElement(renderer.PuzzlerStage, { timeline, elapsedMs });
}
