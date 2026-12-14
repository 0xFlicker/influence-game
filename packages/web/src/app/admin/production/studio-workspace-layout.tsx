"use client";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Group, Panel, Separator, type GroupImperativeHandle } from "react-resizable-panels";
import styles from "./workspace.module.css";

export const STUDIO_LEFT_PREF = "house.studio.moments-width";
export const STUDIO_RIGHT_PREF = "house.studio.inspector-width";
export const STUDIO_TIMELINE_PREF = "house.studio.timeline-height";

export const STUDIO_ASPECT_RATIOS = ["16:9", "1:1", "9:16"] as const;
export type StudioAspectRatio = (typeof STUDIO_ASPECT_RATIOS)[number];

export function studioAspectRatio(width: number, height: number): StudioAspectRatio {
  return width === height ? "1:1" : width < height ? "9:16" : "16:9";
}

/** Shared output geometry calculation for Monitor header switcher and Publishing & Ops drawer. */
export function studioGeometry(ratio: string, longest: number): { width: number; height: number } {
  const short = Math.round(((longest * 9) / 16) / 2) * 2;
  return ratio === "1:1"
    ? { width: longest, height: longest }
    : ratio === "9:16"
      ? { width: short, height: longest }
      : { width: longest, height: short };
}

type DeckBreakpoint = "narrow" | "medium" | "wide" | "ultrawide";

/**
 * 3-column desktop Neon Studio Deck (Chapters & Beats | Center Monitor | Contextual Inspector)
 * wrapped in a vertical Group with the bottom Multi-Lane Timeline so large screens maximize
 * 16:9 stage height or expand timeline lanes cleanly. Keeps the exact same Player host across
 * pane collapse/expand, splitter drag, and responsive breakpoint changes.
 */
export function StudioWorkspaceLayout({
  browser,
  monitor,
  properties,
  transport,
  mobilePanel,
  panelControls,
  resetSignal,
  leftCollapsed = false,
  rightCollapsed = false,
  onLeftCollapsedChange,
  onRightCollapsedChange,
}: {
  browser: ReactNode;
  monitor: ReactNode;
  properties: ReactNode;
  transport: ReactNode;
  mobilePanel: string;
  panelControls: ReactNode;
  resetSignal: number;
  leftCollapsed?: boolean;
  rightCollapsed?: boolean;
  onLeftCollapsedChange?: (collapsed: boolean) => void;
  onRightCollapsedChange?: (collapsed: boolean) => void;
}) {
  const [breakpoint, setBreakpoint] = useState<DeckBreakpoint>("ultrawide");
  const [previewShare, setPreviewShare] = useState(64);
  const group = useRef<GroupImperativeHandle>(null);
  const verticalGroup = useRef<GroupImperativeHandle>(null);

  useEffect(() => {
    const narrowQuery = matchMedia("(max-width:700px)");
    const mediumQuery = matchMedia("(max-width:1120px)");
    const wideQuery = matchMedia("(max-width:1439px)");
    const update = () => {
      if (narrowQuery.matches) setBreakpoint("narrow");
      else if (mediumQuery.matches) setBreakpoint("medium");
      else if (wideQuery.matches) setBreakpoint("wide");
      else setBreakpoint("ultrawide");
    };
    update();
    narrowQuery.addEventListener("change", update);
    mediumQuery.addEventListener("change", update);
    wideQuery.addEventListener("change", update);
    return () => {
      narrowQuery.removeEventListener("change", update);
      mediumQuery.removeEventListener("change", update);
      wideQuery.removeEventListener("change", update);
    };
  }, []);

  const narrow = breakpoint === "narrow";
  const wide = breakpoint === "wide" || breakpoint === "ultrawide";
  const defaultLeft = breakpoint === "ultrawide" ? 23 : breakpoint === "wide" ? 25 : 34;
  const defaultRight = breakpoint === "ultrawide" ? 23 : 25;

  // Apply horizontal rail proportions + collapse/expand states cleanly without remounting panels.
  // When minSize/maxSize props toggle for explicit rail collapse/restore, react-resizable-panels
  // re-registers Panel constraints in useLayoutEffect and commits updated Group derivedItemConstraints
  // on the follow-up render, so we re-apply on the next animation frame after constraints settle.
  useEffect(() => {
    const applyLayout = () => {
      try {
        if (narrow) {
          group.current?.setLayout(mobilePanel === "moments" ? { moments: 48, preview: 52 } : { moments: 0, preview: 100 });
          return;
        }
        const leftStored = Number(localStorage.getItem(STUDIO_LEFT_PREF));
        const rightStored = Number(localStorage.getItem(STUDIO_RIGHT_PREF));
        if (wide) {
          const leftOpen = leftStored >= 12 && leftStored <= 42 ? leftStored : defaultLeft;
          const rightOpen = rightStored >= 14 && rightStored <= 42 ? rightStored : defaultRight;
          const left = leftCollapsed ? 0 : leftOpen;
          const right = rightCollapsed ? 0 : rightOpen;
          const center = Math.max(30, 100 - left - right);
          group.current?.setLayout({ moments: left, preview: center, inspector: right });
        } else {
          const leftOpen = leftStored >= 16 && leftStored <= 48 ? leftStored : 34;
          const left = leftCollapsed ? 0 : leftOpen;
          group.current?.setLayout({ moments: left, preview: 100 - left });
        }
      } catch {
        /* Ignore transient layout mismatch during breakpoint transitions */
      }
    };
    applyLayout();
    const frame = window.requestAnimationFrame(applyLayout);
    return () => window.cancelAnimationFrame(frame);
  }, [narrow, wide, defaultLeft, defaultRight, mobilePanel, leftCollapsed, rightCollapsed, resetSignal]);

  // Apply vertical deck vs timeline split on desktop; keep compact intrinsic height on narrow mobile.
  useEffect(() => {
    const applyVertical = () => {
      try {
        if (narrow) {
          verticalGroup.current?.setLayout({ deck: 79, timeline: 21 });
          return;
        }
        const timelineStored = Number(localStorage.getItem(STUDIO_TIMELINE_PREF));
        const timeline = timelineStored >= 15 && timelineStored <= 55 ? timelineStored : 23;
        verticalGroup.current?.setLayout({ deck: 100 - timeline, timeline });
      } catch {
        /* Ignore transient layout mismatch during breakpoint transitions */
      }
    };
    applyVertical();
    const frame = window.requestAnimationFrame(applyVertical);
    return () => window.cancelAnimationFrame(frame);
  }, [narrow, resetSignal]);

  const resetHorizontalLayout = () => {
    localStorage.removeItem(STUDIO_LEFT_PREF);
    localStorage.removeItem(STUDIO_RIGHT_PREF);
    onLeftCollapsedChange?.(false);
    onRightCollapsedChange?.(false);
    if (wide) {
      group.current?.setLayout({
        moments: defaultLeft,
        preview: 100 - defaultLeft - defaultRight,
        inspector: defaultRight,
      });
    } else {
      group.current?.setLayout({ moments: 34, preview: 66 });
    }
  };

  const browserPane = (
    <Panel
      key="moments"
      id="moments"
      defaultSize={wide ? `${defaultLeft}%` : "34%"}
      minSize={narrow ? (mobilePanel === "moments" ? "25%" : "0%") : leftCollapsed ? "0%" : "200px"}
      maxSize={narrow && mobilePanel === "properties" ? "0%" : !narrow && leftCollapsed ? "0%" : undefined}
      className={styles.browserPane}
    >
      {browser}
    </Panel>
  );

  const previewPane = (
    <Panel
      key="preview"
      id="preview"
      defaultSize={wide ? `${100 - defaultLeft - defaultRight}%` : "66%"}
      minSize={narrow ? "35%" : "320px"}
      className={`${styles.previewPane} ${wide ? styles.previewPaneSolo : ""}`}
    >
      {monitor}
      {!wide && panelControls}
      {!wide && properties}
    </Panel>
  );

  const inspectorPane = (
    <Panel
      key="inspector"
      id="inspector"
      defaultSize={`${defaultRight}%`}
      minSize={rightCollapsed ? "0%" : "240px"}
      maxSize={rightCollapsed ? "0%" : undefined}
      className={styles.inspectorPane}
    >
      {properties}
    </Panel>
  );

  const leftSeparator = (
    <Separator
      key="sep-left"
      aria-label="Resize chapters and center stage"
      disabled={leftCollapsed}
      className={styles.paneSeparator}
      onDoubleClick={resetHorizontalLayout}
    />
  );

  const rightSeparator = (
    <Separator
      key="sep-right"
      aria-label="Resize center stage and inspector"
      disabled={rightCollapsed}
      className={styles.paneSeparator}
      onDoubleClick={resetHorizontalLayout}
    />
  );

  const verticalSeparator = (
    <Separator
      key="sep-vertical"
      aria-label="Resize workspace and timeline"
      className={styles.verticalSeparator}
      onDoubleClick={() => {
        localStorage.removeItem(STUDIO_TIMELINE_PREF);
        verticalGroup.current?.setLayout({ deck: 77, timeline: 23 });
      }}
    />
  );

  return (
    <div
      className={styles.workspace}
      data-mobile-panel={mobilePanel}
      data-deck-layout={narrow ? "narrow" : wide ? "wide" : "medium"}
      data-left-collapsed={leftCollapsed && !narrow ? "true" : undefined}
      data-right-collapsed={rightCollapsed && wide ? "true" : undefined}
      style={{ "--studio-monitor-share": `${Math.max(44, Math.min(72, previewShare))}%` } as CSSProperties}
    >
      <Group
        groupRef={verticalGroup}
        orientation="vertical"
        disabled={narrow}
        className={styles.verticalGroup}
        onLayoutChanged={(layout, meta) => {
          if (narrow || !meta.isUserInteraction) return;
          const tl = meta.requestedLayout?.timeline ?? layout.timeline;
          if (typeof tl === "number" && tl >= 15 && tl <= 55) {
            localStorage.setItem(STUDIO_TIMELINE_PREF, String(tl));
          }
        }}
      >
        <Panel
          key="deck"
          id="deck"
          defaultSize={narrow ? "79%" : "77%"}
          minSize={narrow ? "55%" : "40%"}
          groupResizeBehavior="preserve-relative-size"
          className={styles.deckPane}
        >
          <Group
            groupRef={group}
            orientation={narrow ? "vertical" : "horizontal"}
            disabled={narrow}
            className={styles.paneGroup}
            onLayoutChange={(layout) => setPreviewShare(layout.preview ?? 64)}
            onLayoutChanged={(layout, meta) => {
              if (narrow || !meta.isUserInteraction) return;
              const left = meta.requestedLayout?.moments ?? layout.moments;
              const right = meta.requestedLayout?.inspector ?? layout.inspector;
              if (!leftCollapsed && typeof left === "number" && left >= 10) {
                localStorage.setItem(STUDIO_LEFT_PREF, String(left));
              }
              if (wide && !rightCollapsed && typeof right === "number" && right >= 10) {
                localStorage.setItem(STUDIO_RIGHT_PREF, String(right));
              }
            }}
          >
            {narrow
              ? [previewPane, browserPane]
              : wide
                ? [browserPane, leftSeparator, previewPane, rightSeparator, inspectorPane]
                : [browserPane, leftSeparator, previewPane]}
          </Group>
        </Panel>
        {!narrow && verticalSeparator}
        <Panel
          key="timeline"
          id="timeline"
          defaultSize={narrow ? "160px" : "204px"}
          minSize={narrow ? "150px" : "180px"}
          maxSize={narrow ? "185px" : "55%"}
          groupResizeBehavior="preserve-pixel-size"
          className={styles.timelinePane}
        >
          {transport}
        </Panel>
      </Group>
    </div>
  );
}
