"use client";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Group, Panel, Separator, type GroupImperativeHandle } from "react-resizable-panels";
import styles from "./workspace.module.css";

const LEFT_PREF = "house.studio.moments-width";
const RIGHT_PREF = "house.studio.inspector-width";

/**
 * 3-column desktop Neon Studio Deck (Chapters & Beats | Center Monitor | Contextual Inspector)
 * with responsive 2-column & mobile fallbacks. Keeps the same Player host across pane/breakpoint changes.
 */
export function StudioWorkspaceLayout({
  browser,
  monitor,
  properties,
  transport,
  mobilePanel,
  panelControls,
  resetSignal,
}: {
  browser: ReactNode;
  monitor: ReactNode;
  properties: ReactNode;
  transport: ReactNode;
  mobilePanel: string;
  panelControls: ReactNode;
  resetSignal: number;
}) {
  const [breakpoint, setBreakpoint] = useState<"narrow" | "medium" | "wide">("wide");
  const [previewShare, setPreviewShare] = useState(64);
  const group = useRef<GroupImperativeHandle>(null);

  useEffect(() => {
    const narrowQuery = matchMedia("(max-width:700px)");
    const mediumQuery = matchMedia("(max-width:1120px)");
    const update = () => {
      if (narrowQuery.matches) setBreakpoint("narrow");
      else if (mediumQuery.matches) setBreakpoint("medium");
      else setBreakpoint("wide");
    };
    update();
    narrowQuery.addEventListener("change", update);
    mediumQuery.addEventListener("change", update);
    return () => {
      narrowQuery.removeEventListener("change", update);
      mediumQuery.removeEventListener("change", update);
    };
  }, []);

  useEffect(() => {
    try {
      if (breakpoint === "narrow") {
        group.current?.setLayout(mobilePanel === "moments" ? { moments: 48, preview: 52 } : { moments: 0, preview: 100 });
        return;
      }
      const leftStored = Number(localStorage.getItem(LEFT_PREF));
      const rightStored = Number(localStorage.getItem(RIGHT_PREF));
      if (breakpoint === "wide") {
        const left = leftStored >= 18 && leftStored <= 40 ? leftStored : 27;
        const right = rightStored >= 18 && rightStored <= 40 ? rightStored : 26;
        const center = Math.max(30, 100 - left - right);
        group.current?.setLayout({ moments: left, preview: center, inspector: right });
      } else {
        const left = leftStored >= 20 && leftStored <= 48 ? leftStored : 34;
        group.current?.setLayout({ moments: left, preview: 100 - left });
      }
    } catch {
      /* Ignore transient layout mismatch during breakpoint transitions */
    }
  }, [breakpoint, mobilePanel, resetSignal]);

  const narrow = breakpoint === "narrow";
  const wide = breakpoint === "wide";

  const browserPane = (
    <Panel
      key="moments"
      id="moments"
      defaultSize={wide ? "27%" : "34%"}
      minSize={narrow ? (mobilePanel === "moments" ? "25%" : "0%") : "230px"}
      maxSize={narrow && mobilePanel === "properties" ? "0%" : undefined}
      className={styles.browserPane}
    >
      {browser}
    </Panel>
  );

  const previewPane = (
    <Panel
      key="preview"
      id="preview"
      defaultSize={wide ? "47%" : "66%"}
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
      defaultSize="26%"
      minSize="240px"
      className={styles.inspectorPane}
    >
      {properties}
    </Panel>
  );

  const leftSeparator = (
    <Separator
      key="sep-left"
      aria-label="Resize chapters and center stage"
      className={styles.paneSeparator}
      onDoubleClick={() => {
        localStorage.removeItem(LEFT_PREF);
        localStorage.removeItem(RIGHT_PREF);
        if (wide) group.current?.setLayout({ moments: 27, preview: 47, inspector: 26 });
        else group.current?.setLayout({ moments: 34, preview: 66 });
      }}
    />
  );

  const rightSeparator = (
    <Separator
      key="sep-right"
      aria-label="Resize center stage and inspector"
      className={styles.paneSeparator}
      onDoubleClick={() => {
        localStorage.removeItem(LEFT_PREF);
        localStorage.removeItem(RIGHT_PREF);
        group.current?.setLayout({ moments: 27, preview: 47, inspector: 26 });
      }}
    />
  );

  return (
    <div
      className={styles.workspace}
      data-mobile-panel={mobilePanel}
      data-deck-layout={breakpoint}
      style={{ "--studio-monitor-share": `${Math.max(44, Math.min(70, previewShare))}%` } as CSSProperties}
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
          if (typeof left === "number" && left > 0) localStorage.setItem(LEFT_PREF, String(left));
          if (wide && typeof right === "number" && right > 0) localStorage.setItem(RIGHT_PREF, String(right));
        }}
      >
        {narrow
          ? [previewPane, browserPane]
          : wide
            ? [browserPane, leftSeparator, previewPane, rightSeparator, inspectorPane]
            : [browserPane, leftSeparator, previewPane]}
      </Group>
      {transport}
    </div>
  );
}
