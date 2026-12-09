"use client";
import {useSampledStage} from "./sampled-stage";
import {useLayoutEffect, useState, type CSSProperties, type RefObject} from "react";
import {BUBBLE_BORDER_INSET, bubbleChromeMetrics, bubbleFontRange, fitBubbleText, type BubbleTypography} from "./bubble-typography";
import type {SceneFrame} from "@/app/games/[slug]/components/visual-scene-layout";

export type BubbleHeaderPart = string | { kind: "items"; items: readonly string[] };
export type BubbleHeaderInput = string | readonly (BubbleHeaderPart | null | undefined)[];

function normalizeHeaderParts(header?: BubbleHeaderInput): readonly BubbleHeaderPart[] | undefined {
  if (header === undefined) return undefined;
  const parts: BubbleHeaderPart[] = [];
  for (const part of typeof header === "string" ? [header] : header) {
    if (!part) continue;
    if (typeof part === "string") {
      const trimmed = part.trim();
      if (trimmed) parts.push(trimmed);
    } else if (part.items.length > 0) {
      parts.push({ kind: "items", items: [...part.items] });
    }
  }
  return parts.length > 0 ? parts : undefined;
}

/** Measure before speech is shown; time/page changes cannot resize the bubble. */
export function useBubbleTypography(frame: RefObject<HTMLElement | null>, text: string, box: SceneFrame, kind: "speech" | "thought", compact: boolean, headerHeight?: number, headerText?: BubbleHeaderInput, headerInset = 0) {
  const sampled = useSampledStage();
  const {width, height} = box;
  const metrics = bubbleChromeMetrics(width, height, compact);
  const {padding, headerFontSize, headerLineHeight, headerMarginBottom} = metrics;
  const fallbackHeaderHeight = headerHeight ?? (kind === "thought" ? headerLineHeight : headerLineHeight + headerMarginBottom);
  const chrome = padding * 2 + BUBBLE_BORDER_INSET + fallbackHeaderHeight;
  const {minFont, maxFont} = bubbleFontRange(width, compact, height);
  const headerPartsKey = JSON.stringify(normalizeHeaderParts(headerText) ?? null);
  const key = JSON.stringify([text, width, height, kind, compact, padding, headerFontSize, headerLineHeight, headerMarginBottom, fallbackHeaderHeight, minFont, maxFont, ...(headerPartsKey !== "null" ? [headerPartsKey] : []), ...(headerInset ? [headerInset] : [])]);
  const frozen = sampled?.layouts?.[key];
  const capture = sampled?.captureLayout;
  const [measured, setMeasured] = useState<{key:string; value:BubbleTypography} | null>(null);
  useLayoutEffect(() => {
    if (frozen) return;
    const element = frame.current;
    if (!element || width <= padding * 2 + BUBBLE_BORDER_INSET || height <= padding * 2 + BUBBLE_BORDER_INSET) return;
    const headerParts = JSON.parse(headerPartsKey) as readonly BubbleHeaderPart[] | null;
    const probe = document.createElement("div");
    probe.setAttribute("aria-hidden", "true");
    Object.assign(probe.style, {position:"fixed", left:"-10000px", top:"0", visibility:"hidden", pointerEvents:"none",
      whiteSpace:"pre-wrap", overflowWrap:"anywhere", fontFamily:getComputedStyle(element).fontFamily, fontWeight:"400", lineHeight:"1.4"});
    document.body.append(probe);
    let active = true;
    const measureHeader = (inset: number) => {
      if (!headerParts) return {chrome, minWidth: undefined as number | undefined};
      const container = document.createElement("div");
      Object.assign(container.style, {
        display: "flex",
        flexWrap: "nowrap",
        alignItems: "center",
        columnGap: "8px",
        width: "max-content",
        fontSize: `${headerFontSize}px`,
        fontWeight: "600",
        lineHeight: `${headerLineHeight}px`,
        overflowWrap: "anywhere",
      });
      for (const part of headerParts) {
        if (typeof part === "string") {
          const span = document.createElement("span");
          span.style.minWidth = "0";
          span.style.overflowWrap = "anywhere";
          span.textContent = part;
          container.append(span);
        } else {
          // Mirror ItemBadges' rendered icon, uppercase label, padding and border so wrapping matches DOM layout.
          const group = document.createElement("span");
          Object.assign(group.style, {
            display: "inline-flex",
            flexShrink: "0",
            alignItems: "center",
            columnGap: "4px",
            verticalAlign: "middle",
          });
          for (const item of part.items) {
            const badge = document.createElement("span");
            Object.assign(badge.style, {
              display: "inline-flex",
              alignItems: "center",
              columnGap: "4px",
              border: "1px solid transparent",
              padding: "1px 6px",
              fontSize: "10px",
              fontWeight: "600",
              textTransform: "uppercase",
              letterSpacing: "0.025em",
              whiteSpace: "nowrap",
              boxSizing: "border-box",
            });
            const icon = document.createElement("span");
            Object.assign(icon.style, {display: "inline-block", width: "12px", height: "12px", flexShrink: "0"});
            badge.append(icon, document.createTextNode(item));
            group.append(badge);
          }
          container.append(group);
        }
      }
      probe.replaceChildren(container);
      probe.style.width = "max-content";
      probe.style.whiteSpace = "pre";
      const naturalWidth = Math.ceil(container.getBoundingClientRect().width);
      const minWidth = Math.min(width, Math.max(240, naturalWidth + padding * 2 + BUBBLE_BORDER_INSET + inset));
      const wrapWidth = Math.max(1, minWidth - padding * 2 - BUBBLE_BORDER_INSET - inset);
      container.style.flexWrap = "wrap";
      container.style.width = `${wrapWidth}px`;
      probe.style.width = `${wrapWidth}px`;
      probe.style.whiteSpace = "pre-wrap";
      const measuredHeight = Math.max(headerLineHeight, Math.ceil(container.getBoundingClientRect().height));
      probe.replaceChildren();
      Object.assign(probe.style, {fontWeight:"400", lineHeight:"1.4", whiteSpace:"pre-wrap"});
      const headerRoom = Math.max(headerHeight ?? 0, measuredHeight + headerMarginBottom);
      return {
        minWidth,
        chrome: padding * 2 + BUBBLE_BORDER_INSET + headerRoom,
      };
    };
    const measure = () => {
      if (!active) return;
      const measureCopy = (copy: string, contentWidth: number, fontSize: number) => {
        probe.style.width = `${contentWidth}px`;
        probe.style.fontSize = `${fontSize}px`;
        probe.textContent = copy || " ";
        return probe.getBoundingClientRect().height;
      };
      const initialHeader = measureHeader(headerInset);
      let value = fitBubbleText(text, {width, height, chrome: initialHeader.chrome, padding, maxFont, minFont, minWidth: initialHeader.minWidth}, measureCopy);
      // When pagination moves the page counter into the header (pr-12 = 48px),
      // re-measure the header with that inset so a newly wrapped line cannot clip.
      if (headerParts && value.pages.length > 1 && value.footerHeight === 0) {
        const counterHeader = measureHeader(headerInset + 48);
        if (counterHeader.chrome > initialHeader.chrome) {
          value = fitBubbleText(text, {width, height, chrome: counterHeader.chrome, padding, maxFont, minFont, minWidth: counterHeader.minWidth}, measureCopy);
        }
      }
      capture?.(key, value);
      setMeasured({key, value});
    };
    measure(); void document.fonts.ready.then(measure);
    return () => {active = false; probe.remove();};
  }, [frame, key, text, width, height, padding, headerFontSize, headerLineHeight, headerMarginBottom, headerHeight, chrome, maxFont, minFont, frozen, capture, headerPartsKey, headerInset]);
  const headerStyle: CSSProperties = {fontSize: headerFontSize, lineHeight: `${headerLineHeight}px`, marginBottom: headerMarginBottom};
  return {typography: frozen ?? (measured?.key === key ? measured.value : null), padding, headerStyle};
}
