"use client";

import { useState } from "react";
import type { VisualShot, VisualShotPresentation } from "@influence/engine/visual-mode";
import { PANEL_TREATMENTS, type PanelTreatment, type SceneFrame } from "./visual-scene-layout";
import styles from "./stage-backdrop.module.css";

export const DEFAULT_ROOM_BACKDROP = "/visual/influence/rooms-v1/lobby.jpg";

/** Saved panel order supplies neighboring context; never fetch future scenes. */
export function sceneBackdropSources(imageUrl: string, shots?: VisualShotPresentation<VisualShot>) {
  const index = shots?.groups.findIndex(shot => shot.imageUrl === imageUrl) ?? -1;
  return {
    left: index > 0 ? shots!.groups[index - 1]!.imageUrl : imageUrl,
    right: index >= 0 && index < shots!.groups.length - 1 ? shots!.groups[index + 1]!.imageUrl : imageUrl,
  };
}

/** Decorative edge crops stay behind the complete, sharply framed playspace. */
export function StageBackdrop({ source, left = source, right = source, frame, panelTreatment = "separate" }: {
  source: string;
  left?: string;
  right?: string;
  frame?: SceneFrame;
  panelTreatment?: PanelTreatment;
}) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const usable = (url: string) => failed.has(url) ? failed.has(source) ? DEFAULT_ROOM_BACKDROP : source : url;
  return <div aria-hidden="true" data-stage-backdrop data-panel-treatment={panelTreatment} className={`${styles.backdrop} ${panelTreatment === "focal" ? styles.focal : ""}`}>
    {/* eslint-disable-next-line @next/next/no-img-element -- a dim defocused base fills beyond the compressed neighbors */}
    {panelTreatment === "focal" && <img src={usable(source)} alt="" draggable={false} className={styles.focalBase} onError={() => setFailed(previous => new Set([...previous, usable(source)]))} />}
    {(["left", "right"] as const).map(side => {
      const url = usable(side === "left" ? left : right);
      const kind = url === DEFAULT_ROOM_BACKDROP ? "room" : url === source ? "repeat" : "neighbor";
      const aligned = kind === "neighbor" && frame && frame.width > 0 && frame.height > 0;
      const overlap = aligned ? frame.width * (1 - PANEL_TREATMENTS[panelTreatment].spacing) : 0;
      return <div key={side} data-backdrop-side={side} data-backdrop-kind={kind}
        className={`${styles.half} ${styles[side]} ${styles[kind]} ${aligned ? styles.aligned : ""}`}
        style={aligned ? { width: side === "left" ? Math.max(0, frame.left + overlap) : `max(0px, calc(100% - ${frame.left + frame.width - overlap}px))` } : undefined}>
        {/* eslint-disable-next-line @next/next/no-img-element -- decorative crops of immutable saved media */}
        <img src={url} alt="" draggable={false}
          style={aligned ? { width: panelTreatment === "focal" ? frame.width : `max(100%, ${frame.width}px)`, height: frame.height, top: frame.top } : undefined}
          onError={() => setFailed(previous => new Set([...previous, url]))} />
      </div>;
    })}
  </div>;
}

export function RoomBackdrop({
  source,
  resilient = false,
  panRatio,
  panOverscan = 1,
  naturalRatio = 16 / 9,
  viewport,
}: {
  source: string;
  resilient?: boolean;
  /** Normalized horizontal camera pan in [0, 1] for panoramic room backdrops. */
  panRatio?: number;
  /** Minimum horizontal overscan multiplier when panning across a wide cast. */
  panOverscan?: number;
  /** Natural aspect ratio (width / height) of the backdrop image. */
  naturalRatio?: number;
  /** Full stage dimensions (width x height) so parallax fills edge-to-edge without black bars. */
  viewport?: { width: number; height: number };
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const url = resilient && failed === source ? DEFAULT_ROOM_BACKDROP : source;

  if (panRatio !== undefined && viewport && viewport.width > 0 && viewport.height > 0) {
    const safeRatio = naturalRatio > 0 ? naturalRatio : 16 / 9;
    const minWidth = viewport.width * Math.max(1, panOverscan);
    const coverHeight = Math.max(viewport.height, minWidth / safeRatio);
    const coverWidth = Math.max(minWidth, coverHeight * safeRatio);
    const extraX = Math.max(0, coverWidth - viewport.width);
    const clampedPan = Math.max(0, Math.min(1, panRatio));
    const left = -clampedPan * extraX;
    return (
      <div aria-hidden="true" data-room-backdrop={url} className="pointer-events-none absolute inset-0 overflow-hidden bg-black">
        {/* eslint-disable-next-line @next/next/no-img-element -- panoramic parallax room backdrop */}
        <img
          src={url}
          alt=""
          className="absolute max-w-none"
          style={{ left, top: 0, width: coverWidth, height: coverHeight }}
          onError={() => { if (resilient) setFailed(source); }}
        />
        <div className="absolute inset-0 bg-gradient-to-b from-black/12 to-black/42" />
      </div>
    );
  }

  if (!resilient) return <div aria-hidden="true" data-room-backdrop={source} className="pointer-events-none absolute inset-0 bg-cover bg-top"
    style={{backgroundImage: `linear-gradient(to bottom, rgba(0,0,0,.12), rgba(0,0,0,.42)), url("${source}")`}} />;
  return <div aria-hidden="true" data-room-backdrop={url} className="pointer-events-none absolute inset-0 overflow-hidden bg-amber-950">
    {/* eslint-disable-next-line @next/next/no-img-element -- bundled or accepted decorative scenery */}
    <img src={url} alt="" className="h-full w-full object-cover object-top" onError={() => setFailed(source)} />
    <div className="absolute inset-0 bg-gradient-to-b from-black/10 to-black/40" />
  </div>;
}
