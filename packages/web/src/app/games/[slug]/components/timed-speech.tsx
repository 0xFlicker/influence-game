"use client";
import {useSampledStage} from "@/components/watch/sampled-stage";
import {alignedPage} from "@/components/watch/speech-alignment";
import type {BubbleTypography} from "@/components/watch/bubble-typography";
import { useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { visualSpeechDurationMs, VISUAL_SPEECH_FADE_MS } from "@influence/engine/visual-speech";
import { cleanSpeechPage, paginateSpeech, speechPageIndex, speechPageStarts } from "./speech-pages";
import {WatchPageContext} from "@/components/watch/watch-page-context";

const MIN_READABLE_FONT_PX = 11;
const MIN_FALLBACK_FONT_PX = 6;
const LINE_HEIGHT_RATIO = 1.4;
const PAGE_COUNTER_HEIGHT_PX = 22;

export interface TimedSpeechLayoutPlan {
  effectiveHeight: number;
  showCounter: boolean;
}

/**
 * Fit copy to its container before paginating: never deduct page-counter space
 * for single-page text, rescale down to a readable floor to avoid unnecessary
 * pagination in short boxes, and guarantee at least one full line fits if a
 * long passage still needs pagination.
 */
export function fitTimedSpeechLayout({
  text,
  fullHeight,
  clientWidth,
  baseFontSize,
  growToLine,
  pageCounter,
  applySize,
  measureText,
}: {
  text: string;
  fullHeight: number;
  clientWidth: number;
  baseFontSize: number;
  growToLine: boolean;
  pageCounter: boolean;
  applySize: (size: number | null) => void;
  measureText: (candidate: string) => { scrollHeight: number; scrollWidth: number };
}): TimedSpeechLayoutPlan {
  applySize(null);
  const fitsWithin = (maxHeight: number) => measureText(text).scrollHeight <= maxHeight + 0.5;

  if (growToLine) {
    let low = baseFontSize;
    let high = Math.max(baseFontSize, Math.min(32, Math.floor(fullHeight / LINE_HEIGHT_RATIO)));
    const fitsSingleLine = (size: number) => {
      applySize(size);
      const measured = measureText(text);
      return measured.scrollHeight <= Math.min(fullHeight + 0.5, size * LINE_HEIGHT_RATIO + 1)
        && measured.scrollWidth <= clientWidth;
    };
    if (fitsSingleLine(baseFontSize)) {
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (fitsSingleLine(middle)) low = middle;
        else high = middle - 1;
      }
    }
    if (low > baseFontSize) {
      applySize(low);
      return { effectiveHeight: fullHeight, showCounter: false };
    }
    applySize(null);
  }

  if (fitsWithin(fullHeight)) {
    return { effectiveHeight: fullHeight, showCounter: false };
  }

  const minFloor = Math.min(baseFontSize, MIN_READABLE_FONT_PX);
  if (minFloor < baseFontSize) {
    applySize(minFloor);
    if (fitsWithin(fullHeight)) {
      let low = minFloor;
      let high = baseFontSize;
      for (let step = 0; step < 8; step++) {
        const mid = (low + high) / 2;
        applySize(mid);
        if (fitsWithin(fullHeight)) low = mid;
        else high = mid;
      }
      let fitted = Math.floor(low * 2) / 2;
      applySize(fitted);
      if (!fitsWithin(fullHeight) && fitted > minFloor) {
        fitted = Math.max(minFloor, fitted - 0.5);
        applySize(fitted);
      }
      return { effectiveHeight: fullHeight, showCounter: false };
    }
  }

  applySize(null);
  const baseLineHeight = measureText("Ag").scrollHeight;
  if (pageCounter && fullHeight >= baseLineHeight + PAGE_COUNTER_HEIGHT_PX) {
    return { effectiveHeight: Math.max(1, fullHeight - PAGE_COUNTER_HEIGHT_PX), showCounter: true };
  }
  if (!pageCounter && fullHeight >= baseLineHeight) {
    return { effectiveHeight: fullHeight, showCounter: false };
  }

  const canFitCounter = pageCounter && fullHeight >= MIN_READABLE_FONT_PX * LINE_HEIGHT_RATIO + PAGE_COUNTER_HEIGHT_PX;
  const targetBudget = canFitCounter ? fullHeight - PAGE_COUNTER_HEIGHT_PX : fullHeight;
  if (!canFitCounter && fullHeight >= baseLineHeight) {
    return { effectiveHeight: fullHeight, showCounter: false };
  }

  let candidate = Math.min(baseFontSize, Math.max(MIN_FALLBACK_FONT_PX, Math.floor((targetBudget / LINE_HEIGHT_RATIO) * 2) / 2));
  applySize(candidate);
  while (candidate > MIN_FALLBACK_FONT_PX && measureText("Ag").scrollHeight > targetBudget + 0.5) {
    candidate = Math.max(MIN_FALLBACK_FONT_PX, candidate - 0.5);
    applySize(candidate);
  }
  return { effectiveHeight: Math.max(1, targetBudget), showCounter: canFitCounter };
}

/** Measured pages use the existing beat's reading position, never their own timer. */
export function TimedSpeech({ text, elapsedMs, className = "", typography, progress, progressDurationMs, progressClock = "content", advancePart, growToLine = false, pageCounter = true, literal = false }: { literal?:boolean; pageCounter?:boolean; growToLine?:boolean; progress?:number; progressDurationMs?:number; progressClock?:"content"|"timeline"; advancePart?:"thinking"|"speech"; typography?: BubbleTypography | null; text: string; elapsedMs: number; className?: string; onNaturalHeight?: (height: number) => void }) {
  const sampled = useSampledStage();
  const director = useContext(WatchPageContext);
  const pageOwner = useRef(Symbol("speech pages"));
  const frame = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const frozenPages = sampled?.pages;
  const capturePages = sampled?.capturePages;
  const [pagination, setPagination] = useState({ text, pages: [text], showCounter: pageCounter, ready:false });
  useLayoutEffect(() => {
    if (typography) return;
    const container = frame.current, probe = measure.current;
    if (!container || !probe) return;
    let active = true;
    const update = () => {
      if (!active) return;
      if (!container.clientWidth || !container.clientHeight) return;
      const fullHeight = container.clientHeight;
      container.style.removeProperty("font-size");
      container.style.removeProperty("line-height");
      const base = getComputedStyle(container);
      const baseFontSize = parseFloat(base.fontSize) || 14;
      const applySize = (size: number | null) => {
        if (size === null) {
          container.style.removeProperty("font-size");
          container.style.removeProperty("line-height");
        } else {
          container.style.fontSize = `${size}px`;
          container.style.lineHeight = `${Math.round(size * LINE_HEIGHT_RATIO * 10) / 10}px`;
        }
      };
      const measureText = (candidate: string) => {
        probe.textContent = candidate;
        return { scrollHeight: probe.scrollHeight, scrollWidth: probe.scrollWidth };
      };
      const { effectiveHeight, showCounter } = fitTimedSpeechLayout({
        text,
        fullHeight,
        clientWidth: container.clientWidth,
        baseFontSize,
        growToLine,
        pageCounter,
        applySize,
        measureText,
      });
      const style = getComputedStyle(container);
      const key = JSON.stringify([text,container.clientWidth,effectiveHeight,style.fontSize,style.lineHeight,style.fontFamily]);
      if (frozenPages?.[key]) {probe.textContent = ""; setPagination({text,pages:frozenPages[key],showCounter,ready:true});return;}
      probe.textContent = text;
      const pages = paginateSpeech(text, (candidate) => {
        probe.textContent = candidate;
        return probe.scrollHeight <= effectiveHeight + 0.5;
      });
      probe.textContent = "";
      capturePages?.(key,pages);
      setPagination({ text, pages, showCounter, ready:true });
    };
    const observer = new ResizeObserver(update);
    observer.observe(container);
    update();
    void document.fonts?.ready.then(update);
    return () => { active = false; observer.disconnect(); };
  }, [text, typography, frozenPages, capturePages, growToLine, pageCounter]);
  const pages = useMemo(() => typography?.pages ?? (pagination.text === text ? pagination.pages : [text]), [typography, pagination, text]);
  const readingDuration = visualSpeechDurationMs(text) - 2 * VISUAL_SPEECH_FADE_MS;
  const cueKey = director?.getActiveCue()?.key;
  useLayoutEffect(() => {
    if (!director || !cueKey || !advancePart || progress !== undefined && !progressDurationMs) return;
    const contentMs = director.getSpeechElapsedBaseMs();
    return director.registerPages(pageOwner.current, {cueKey, part:advancePart, starts:speechPageStarts(pages), ready:Boolean(typography || pagination.text === text && pagination.ready),
      contentOffsetMs:contentMs - elapsedMs, readingDurationMs:readingDuration, fadeMs:VISUAL_SPEECH_FADE_MS,
      ...(progress !== undefined && progressDurationMs ? {progress:{value:progress,timelineMs:director.getTimelineElapsedBaseMs(),contentMs,durationMs:progressDurationMs,clock:progressClock}} : {})});
  }, [director,cueKey,advancePart,pages,elapsedMs,readingDuration,progress,progressDurationMs,progressClock,typography,pagination,text]);
  const page = progress !== undefined ? speechPageIndex(pages,progress)
    : sampled?.speech?.text === text ? alignedPage(pages,text,sampled.speech.alignment,sampled.speech.elapsedMs)
    : speechPageIndex(pages, (elapsedMs - VISUAL_SPEECH_FADE_MS) / readingDuration);
  const renderPageCounter = (typography ? pageCounter : pageCounter && pagination.showCounter) && pages.length > 1;
  return <div ref={frame} className={`relative min-h-0 flex-1 ${className}`} style={typography ? {fontSize:typography.fontSize,lineHeight:typography.lineHeight} : undefined}>
    <div ref={measure} aria-hidden="true" className="pointer-events-none invisible absolute inset-x-0 top-0 whitespace-pre-wrap [overflow-wrap:anywhere]" />
    <div data-speech-page-copy data-speech-page={page} data-speech-page-count={pages.length} className="whitespace-pre-wrap [overflow-wrap:anywhere]">{literal ? pages[page] ?? "" : cleanSpeechPage(pages, page)}</div>
    {renderPageCounter && <div aria-label={`Page ${page + 1} of ${pages.length}`} className="absolute right-0 text-xs leading-5 text-white/50" style={typography && typography.footerHeight === 0 ? {top:-typography.headerHeight} : {bottom:0}}>{page + 1} / {pages.length}</div>}
  </div>;
}
