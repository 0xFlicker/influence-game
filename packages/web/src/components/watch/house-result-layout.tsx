"use client";
import {useLayoutEffect, useRef, useState, type ReactNode} from "react";
import {HouseMessage} from "./house-message";

/** Reserve readable narration space without covering the scene or shrinking its text. */
export function HouseResultLayout({children, text, elapsedMs = 0, progress, progressDurationMs, logoUrl, controlsInset = 0, backdrop, winner = false, grounded = false}: {
  children:ReactNode; text:string; elapsedMs?:number; progress?:number; progressDurationMs?:number; logoUrl?:string; controlsInset?:number; backdrop?:ReactNode; winner?:boolean; grounded?:boolean;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<"stacked" | "wide" | "compact">("stacked");
  const [winnerCaptionHeight, setWinnerCaptionHeight] = useState<number>();
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    const update = () => {
      const height = element.clientHeight - controlsInset;
      const wide = element.clientWidth >= 500 && height < 400 && element.clientWidth > height * 2;
      setLayout(wide ? "wide" : winner && height <= 260 ? "compact" : "stacked");
      if (winner && !wide && height > 260) {
        // Whole-pixel stage bounds keep the backdrop crop consistent in the Studio Player and export.
        const contentHeight = height - parseFloat(getComputedStyle(element).paddingTop);
        const portrait = element.clientWidth < height;
        setWinnerCaptionHeight(Math.max(86, Math.round(contentHeight * (portrait ? .17 : .28))));
      }
    };
    const observer = new ResizeObserver(update);
    observer.observe(element); update();
    return () => observer.disconnect();
  }, [controlsInset, winner]);
  const captionTrack = layout === "compact" ? "58px" : winner && winnerCaptionHeight ? `${winnerCaptionHeight}px` : "minmax(86px, 28%)";
  const captionAbove = grounded && layout !== "wide";
  const scene = <div className="relative flex min-h-0 min-w-0 flex-col overflow-hidden" data-house-result-scene>{children}</div>;
  const message = <HouseMessage text={text} elapsedMs={elapsedMs} progress={progress} progressDurationMs={progressDurationMs} logoUrl={logoUrl} compact={layout === "compact"} />;
  return <div ref={frame} data-house-result data-house-result-grounded={grounded || undefined} className="relative isolate grid min-h-0 flex-1 gap-2 p-2" style={{
    paddingBottom:controlsInset,
    gridTemplateColumns:layout === "wide" ? "minmax(0, 2fr) minmax(180px, 1fr)" : "minmax(0, 1fr)",
    gridTemplateRows:layout === "wide" ? "minmax(0, 1fr)" : captionAbove ? `${captionTrack} minmax(0, 1fr)` : `minmax(0, 1fr) ${captionTrack}`,
  }}>
    {backdrop}
    {captionAbove ? message : scene}
    {captionAbove ? scene : message}
  </div>;
}
